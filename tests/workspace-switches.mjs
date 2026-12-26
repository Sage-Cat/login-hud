import assert from 'node:assert/strict';
import {loadSource} from './load-source.mjs';
import {runInNewContext} from 'node:vm';
import test from 'node:test';

const source = await loadSource();
const settled = () => new Promise(resolve => setImmediate(resolve));

class Actor {
    constructor(props = {}) {
        Object.assign(this, props);
        this.children = [];
        this.handlers = new Map();
        this.nextId = 0;
        this.clutter_text = {};
    }
    add_child(child) { this.children.push(child); }
    destroy_all_children() { this.children.length = 0; }
    connect(signal, callback) {
        const id = ++this.nextId;
        this.handlers.set(id, [signal, callback]);
        return id;
    }
    disconnect(id) { this.handlers.delete(id); }
    emit(signal, ...args) {
        let result;
        for (const [name, callback] of [...this.handlers.values()]) {
            if (name === signal)
                result = callback(this, ...args);
        }
        return result;
    }
    get handlerCount() { return this.handlers.size; }
}

// Model the GNOME 46 BarLevel property and Slider drag lifecycle. The
// production subclass provides snapping, keyboard and accessible behavior.
class NativeSlider extends Actor {
    constructor(value) {
        super({reactive: true, can_focus: true});
        this._accessible = {};
        this._dragging = false;
        this._value = 0;
        this.value = value;
    }
    get value() { return this._value; }
    set value(value) {
        value = Math.max(0, Math.min(1, value));
        if (value !== this._value) {
            this._value = value;
            this.emit('notify::value');
        }
    }
    get_accessible() { return this._accessible; }
    get_text_direction() { return this.textDirection ?? 'ltr'; }
    vfunc_key_press_event() { return false; }
    vfunc_key_release_event() { return false; }
    startDrag(value) {
        this._dragging = true;
        this.emit('drag-begin');
        this.value = value;
    }
    _endDragging() {
        if (this._dragging) {
            this._dragging = false;
            this.emit('drag-end');
        }
    }
}

function fixture({names = ['Alpha', 'Bravo', 'Charlie'], active = 0, spawnError = false, panelProfile = false} = {}) {
    const requests = [];
    const timers = new Map();
    const statusArea = {};
    const activated = [];
    const idles = new Map();
    const clock = {us: 1000};
    const session = new Actor({isLocked: false, isGreeter: false});
    // The top bar's left box: GNOME 46 starts it with Activities.
    const leftBox = new Actor({name: 'left box'});
    leftBox.get_children = () => [...leftBox.children];
    leftBox.insert_child_at_index = (child, index) => {
        leftBox.children.splice(index, 0, child);
        child.get_parent = () => leftBox;
    };
    leftBox.set_child_at_index = (child, index) => {
        leftBox.children.splice(leftBox.children.indexOf(child), 1);
        leftBox.children.splice(index, 0, child);
    };
    const activities = {container: new Actor({name: 'activities'})};
    leftBox.insert_child_at_index(activities.container, 0);
    const overview = new Actor({visible: false, deferHide: false});
    // The runtime directory's switch-status.json; reads complete at once.
    const status = {text: null, reads: 0, path: null};
    const statusFile = {
        load_contents_async(_cancellable, done) { status.reads++; done(statusFile, status.text); },
        load_contents_finish(text) {
            if (text === null)
                throw new Error('No such file');
            return [true, new TextEncoder().encode(text)];
        },
    };
    const monitors = [];
    overview.completeHide = () => { overview.visible = false; overview.emit('hidden'); };
    overview.hide = () => overview.completeHide();
    let nextTimerId = 0;
    let dialog = null;

    const gnome = {names: [...names], active, workspaces: []};
    const makeWorkspace = (name, windows = []) => {
        const workspace = new Actor();
        workspace.name = name;
        workspace.windows = windows;
        workspace.list_windows = () => workspace.windows;
        workspace.activate = time => {
            gnome.active = gnome.workspaces.indexOf(workspace);
            activated.push([workspace.name, time]);
            manager.emit('active-workspace-changed');
        };
        return workspace;
    };
    const manager = new Actor();
    manager.get_n_workspaces = () => gnome.workspaces.length;
    manager.get_active_workspace_index = () => gnome.active;
    manager.get_workspace_by_index = index => gnome.workspaces[index] ?? null;
    gnome.workspaces = names.map(name => makeWorkspace(name));
    const settings = new Actor();

    const apps = new Map();
    const iconCalls = {count: 0};
    const app = id => {
        if (!apps.has(id))
            apps.set(id, {get_id: () => id, create_icon_texture: size => { iconCalls.count++; return new Actor({icon: id, size}); }});
        return apps.get(id);
    };
    let sequence = 0;
    const window = (appId, changes = {}) => ({
        appId, seq: ++sequence, skip_taskbar: false, sticky: false, override: false,
        is_on_all_workspaces() { return this.sticky; },
        is_override_redirect() { return this.override; },
        get_stable_sequence() { return this.seq; },
        ...changes,
    });

    class Menu extends Actor {
        constructor() {
            super();
            this.items = [];
            this.actor = new Actor();
        }
        addMenuItem(item) { this.items.push(item); }
        removeAll() { this.items.length = 0; }
        close() { this.setOpen(false); }
        setOpen(open) {
            this.isOpen = open;
            this.emit('open-state-changed', open);
        }
    }
    class Button extends Actor {
        constructor() {
            super({visible: true});
            this.menu = new Menu();
            this.container = new Actor({name: 'workspace switches'});
        }
        destroy() {
            this.menu.setOpen(false);
            delete statusArea['workspace-switches'];
        }
    }
    class Dialog {
        constructor() {
            dialog = this;
            this.contentLayout = new Actor();
            this.buttons = [];
            this.isOpen = false;
            this.handlers = new Actor();
        }
        addButton(info) {
            const button = new Actor({label: info.label, action: info.action, key: info.key});
            this.buttons.push(button);
            return button;
        }
        connect(signal, callback) { return this.handlers.connect(signal, callback); }
        open() { this.isOpen = true; return true; }
        close() { this.isOpen = false; this.handlers.emit('closed'); }
        destroy() { this.destroyed = true; this.isOpen = false; this.handlers.emit('destroy'); }
    }
    const context = {
        Extension: class {},
        TextDecoder,
        TextEncoder,
        console: {warn() {}},
        GObject: {registerClass: (...args) => args.at(-1)},
        Slider: NativeSlider,
        Clutter: {
            ActorAlign: {CENTER: 'center', FILL: 'fill', START: 'start', END: 'end'},
            TextDirection: {LTR: 'ltr', RTL: 'rtl'},
            BinLayout: class {},
            ScrollDirection: {UP: 0, DOWN: 1, LEFT: 2, RIGHT: 3, SMOOTH: 4},
            KEY_Escape: 65307, KEY_1: 49, KEY_KP_1: 65457,
            KEY_Left: 65361, KEY_Right: 65363, KEY_Up: 65362, KEY_Down: 65364,
            KEY_Home: 65360, KEY_End: 65367, KEY_space: 32, KEY_Return: 65293, KEY_KP_Enter: 65421, KEY_ISO_Enter: 65076,
            EVENT_STOP: true, EVENT_PROPAGATE: false,
        },
        Gio: {
            Cancellable: class {cancel() { this.cancelled = true; }},
            Settings: class {constructor() { return settings; }},
            FileMonitorFlags: {WATCH_MOVES: 1},
            File: {new_for_path(path) {
                if (path.endsWith('/switch-status.json')) {
                    status.path = path;
                    return statusFile;
                }
                return {
                    query_exists: () => panelProfile,
                    monitor_directory() {
                        const monitor = new Actor();
                        monitor.path = path;
                        monitor.cancel = () => { monitor.cancelled = true; };
                        monitors.push(monitor);
                        return monitor;
                    },
                };
            }},
            SubprocessFlags: {STDOUT_PIPE: 1, STDERR_PIPE: 2},
            Subprocess: {new(argv) {
                if (spawnError)
                    throw new Error('Could not start Workspace State');
                const command = {
                    get_if_exited: () => command.code >= 0,
                    get_exit_status: () => command.code,
                    communicate_utf8_finish: result => {
                        if (result instanceof Error)
                            throw result;
                        return result;
                    },
                    communicate_utf8_async(_stdin, cancellable, done) {
                        requests.push({argv: Array.from(argv), cancellable,
                            reply(code, stdout = '', stderr = '') {
                                command.code = code;
                                done(null, [true, stdout, stderr]);
                                return settled();
                            },
                            fail() {
                                done(null, new Error('Could not read Workspace State'));
                                return settled();
                            }});
                    },
                };
                return command;
            }},
        },
        GLib: {
            PRIORITY_DEFAULT: 0, SOURCE_REMOVE: false, SOURCE_CONTINUE: true,
            get_monotonic_time: () => clock.us,
            idle_add(_priority, callback) {
                idles.set(++nextTimerId, callback);
                return nextTimerId;
            },
            get_home_dir: () => '/synthetic/home',
            get_user_data_dir: () => '/synthetic/data',
            get_user_config_dir: () => '/synthetic/config',
            get_user_runtime_dir: () => '/synthetic/runtime',
            build_filenamev: parts => parts.join('/'),
            timeout_add(_priority, _milliseconds, callback) {
                timers.set(++nextTimerId, callback);
                return nextTimerId;
            },
            timeout_add_seconds(_priority, _seconds, callback) {
                timers.set(++nextTimerId, callback);
                return nextTimerId;
            },
            Source: {remove: id => { timers.delete(id); idles.delete(id); }},
        },
        Meta: {prefs_get_workspace_name: index => gnome.names[index]},
        Shell: {WindowTracker: {get_default: () => ({get_window_app: win => app(win.appId)})}},
        global: {workspace_manager: manager, get_current_time: () => 4242},
        Main: {sessionMode: session, overview, panel: {statusArea: {activities}, addToStatusArea(name, button, position, box) {
            statusArea[name] = button;
            button.placement = {position, box};
            leftBox.insert_child_at_index(button.container, Math.min(position, leftBox.children.length));
        }}},
        St: {
            Widget: Actor, Icon: Actor, Label: Actor, BoxLayout: Actor, ScrollView: Actor, Button: Actor, Bin: Actor,
            PolicyType: {},
        },
        PanelMenu: {Button},
        PopupMenu: {
            PopupMenuSection: Menu, PopupSeparatorMenuItem: class extends Actor {separator = true},
            PopupBaseMenuItem: Actor,
            PopupImageMenuItem: class extends Actor {
                constructor(text, icon) { super({text, icon}); }
            },
            Switch: class {constructor(state) { this.state = state; }},
        },
        ModalDialog: {ModalDialog: Dialog},
    };
    const {WorkspaceSwitchMenu} = runInNewContext(source + '\n;({WorkspaceSwitchMenu});', context);
    const switches = new WorkspaceSwitchMenu();
    switches.install();
    const button = statusArea['workspace-switches'];
    const [list, , manage] = button.menu.items;
    const f = {
        switches, button, iconCalls, requests, timers, idles, clock, session, overview, statusArea, activated,
        gnome, manager, settings, list, manage, leftBox, activities, status, monitors,
        keys: context.Clutter,
        app, window,
        get dialog() { return dialog; },
        get rows() { return list.items; },
        get names() { return list.items.map(item => item.label.text); },
        get current() { return list.items.filter(item => item.style_class.includes('workspace-menu-current')); },
        get label() { return switches._label.text; },
        get icon() { return switches._icon; },
        // GNOME removes or inserts a workspace and renames the rest.
        setWorkspaces(newNames, newActive = gnome.active) {
            gnome.names = [...newNames];
            gnome.workspaces = newNames.map(name =>
                gnome.workspaces.find(workspace => workspace.name === name) ?? makeWorkspace(name));
            gnome.active = newActive;
            manager.emit('workspace-removed');
        },
        // Run the callbacks queued with idle_add, as the main loop would.
        flush() {
            for (const [id, callback] of [...idles]) {
                idles.delete(id);
                callback();
            }
        },
        // Fire the next pending timer, as GLib removes a source that returns SOURCE_REMOVE.
        fireTimer(id = timers.keys().next().value) {
            const callback = timers.get(id);
            if (!callback())
                timers.delete(id);
            return settled();
        },
        lifecycleReport(workspaces = SAMPLE, changes = {}) {
            return requests.at(-1).reply(0, JSON.stringify(listReport(workspaces, changes)));
        },
        async openManage(workspaces = SAMPLE, changes = {}) {
            manage.emit('activate');
            await f.lifecycleReport(workspaces, changes);
            return f.view;
        },
        get view() {
            const m = switches._manage;
            return {
                m, rows: m.controls, apply: m.applyButton, close: m.closeButton,
                message: m.message, progress: m.progressLabel, fill: m.fill,
                profile: id => m.profileControls.find(item => item.id === id).button,
                lines: style => m.report.children
                    .filter(label => !style || label.style_class === `workspace-manage-${style}`)
                    .map(label => label.text),
            };
        },
    };
    return f;
}

const plainJson = value => JSON.parse(JSON.stringify(value));
const row = (id, name, desired = 'active') => ({id, name, desired, open: desired !== 'parked',
    windows: 1, runtime: [], checkpoint: true});
const SAMPLE = [row('alpha', 'Alpha'), row('bravo', 'Bravo', 'background'), row('charlie', 'Charlie', 'parked')];
const MEMBERS = {professional: ['alpha'], gaming: ['bravo', 'charlie']};
const listReport = (workspaces, changes) => ({version: 2, enabled: true, busy: false, compact_workspaces: true,
    profiles: Object.keys(MEMBERS), profile_workspaces: MEMBERS, current_profile: null, last_save: null,
    workspaces, ...changes});
const stamp = offset => new Date(Math.floor(Date.now() / 1000 + offset) * 1000).toISOString();
const stage = (label, state = 'ready', notes = [], extra = {}) =>
    ({id: label.toLowerCase(), label, state, message: '', current: null, total: null, notes, ...extra});
const answer = (state, rows = [], changes = {}) => JSON.stringify({version: 1, state, message: '',
    profile: null, started_at: stamp(0), updated_at: stamp(0), rows, ...changes});
const choose = (view, index, target) =>
    view.rows[index].buttons.find(choice => choice.target === target).button.emit('clicked');
const applied = f => f.requests.filter(request => request.argv.includes('apply'))
    .map(request => request.argv.slice(request.argv.indexOf('apply') + 1));

async function start(changes = {}, workspaces = SAMPLE) {
    const f = fixture();
    const view = await f.openManage(workspaces, changes);
    return {f, view};
}

test('panel label follows the GNOME workspace, renames, insertions and removals', () => {
    const f = fixture();
    assert.equal(f.label, 'Alpha');
    assert.equal(f.button.accessible_name, 'Workspace Alpha');
    f.gnome.active = 1;
    f.manager.emit('active-workspace-changed');
    assert.equal(f.label, 'Bravo');
    assert.equal(f.button.accessible_name, 'Workspace Bravo');
    f.gnome.names[1] = 'Renamed';
    f.settings.emit('changed::workspace-names');
    assert.equal(f.label, 'Renamed');
    f.setWorkspaces(['Alpha', 'Charlie'], 1);
    assert.equal(f.label, 'Charlie');
    f.setWorkspaces(['Alpha', 'Delta', 'Charlie'], 2);
    assert.equal(f.label, 'Charlie');
    assert.equal(f.icon.visible, false);
});

test('menu lists live GNOME workspaces with numbers, current style and no wsctl', () => {
    const f = fixture({active: 1});
    assert.equal(f.rows.length, 0);
    f.button.menu.setOpen(true);
    assert.deepEqual(f.names, ['Alpha', 'Bravo', 'Charlie']);
    assert.deepEqual(f.rows.map(item => item.badge.text), ['1', '2', '3']);
    assert.equal(f.current.length, 1);
    assert.equal(f.current[0].label.text, 'Bravo');
    assert.match(f.current[0].label.style_class, /workspace-menu-name-current/);
    assert.match(f.current[0].badge.style_class, /workspace-menu-badge-current/);
    assert.doesNotMatch(f.rows[0].label.style_class, /current/);
    assert.equal(f.manage.icon, 'preferences-system-symbolic');
    assert.equal(f.manage.text, 'Manage…');
    assert.equal(f.requests.length, 0);

    // Removing and inserting workspaces renumbers and moves the highlight.
    f.setWorkspaces(['Alpha', 'Charlie'], 1);
    assert.deepEqual(f.rows.map(item => [item.badge.text, item.label.text]), [['1', 'Alpha'], ['2', 'Charlie']]);
    assert.equal(f.current[0].label.text, 'Charlie');
    f.setWorkspaces(['Alpha', 'Bravo', 'Charlie'], 0);
    assert.deepEqual(f.rows.map(item => item.badge.text), ['1', '2', '3']);
    assert.equal(f.current[0].label.text, 'Alpha');
});

test('activating a row switches to its current GNOME index', () => {
    const f = fixture();
    f.button.menu.setOpen(true);
    f.setWorkspaces(['Alpha', 'Charlie']);
    f.rows[1].emit('activate');
    // The menu closes first; the switch itself runs from an idle callback.
    assert.equal(f.button.menu.isOpen, false);
    assert.deepEqual(f.activated, []);
    f.flush();
    assert.deepEqual(f.activated, [['Charlie', 4242]]);
    assert.equal(f.label, 'Charlie');
    f.button.menu.setOpen(true);
    assert.equal(f.current[0].label.text, 'Charlie');
    assert.equal(f.idles.size, 0);
});

test('rows are built only while the menu is open', () => {
    const f = fixture();
    f.gnome.workspaces[0].windows = [f.window('a')];
    f.setWorkspaces(['Alpha', 'Bravo']);
    f.gnome.active = 1;
    f.manager.emit('active-workspace-changed');
    assert.equal(f.label, 'Bravo');
    assert.equal(f.rows.length, 0);
    assert.equal(f.iconCalls.count, 0);
    f.button.menu.setOpen(true);
    assert.deepEqual(f.names, ['Alpha', 'Bravo']);
    assert.equal(f.current[0].label.text, 'Bravo');
});

test('rows show unique application icons with a limit, +N and window filters', () => {
    const f = fixture();
    const [first] = f.gnome.workspaces;
    first.windows = [
        f.window('a'), f.window('a'), f.window('b'), f.window('skip', {skip_taskbar: true}),
        f.window('sticky', {sticky: true}), f.window('popup', {override: true}),
        f.window('c'), f.window('d'),
    ];
    f.gnome.workspaces[1].windows = [f.window('a'), f.window('b'), f.window('c'), f.window('d'),
        f.window('e'), f.window('f'), f.window('b')];
    f.button.menu.setOpen(true);
    const icons = item => item.apps.children.filter(child => child.icon).map(child => child.icon);
    assert.deepEqual(icons(f.rows[0]), ['a', 'b', 'c', 'd']);
    assert.equal(f.rows[0].more, undefined);
    assert.deepEqual(icons(f.rows[1]), ['a', 'b', 'c', 'd']);
    assert.equal(f.rows[1].more.text, '+2');
    assert.equal(f.rows[1].apps.children.at(-1), f.rows[1].more);
    assert.deepEqual(f.rows[2].apps.children, []);
    assert.equal(f.rows[0].apps.children[0].size, 16);
});

test('window handlers exist only while the menu is open and refresh icons', () => {
    const f = fixture();
    const [first] = f.gnome.workspaces;
    assert.equal(first.handlerCount, 0);
    f.button.menu.setOpen(true);
    assert.equal(first.handlerCount, 2);
    first.windows = [f.window('a')];
    first.emit('window-added');
    assert.deepEqual(f.rows[0].apps.children.map(child => child.icon), ['a']);
    f.setWorkspaces(['Alpha', 'Bravo']);
    assert.equal(f.gnome.workspaces[1].handlerCount, 2);
    f.button.menu.setOpen(false);
    assert.equal(first.handlerCount, 0);
    assert.equal(f.gnome.workspaces[1].handlerCount, 0);
});

test('scrolling steps between workspaces without wrapping', () => {
    const f = fixture({active: 0});
    let time = 1000;
    const scroll = (direction, delta) => {
        time += 500;
        return f.button.emit('scroll-event', {
            get_scroll_direction: () => direction, get_scroll_delta: () => delta ?? [0, 0],
            get_time: () => time,
        });
    };
    scroll(0);
    assert.equal(f.activated.length, 0);
    scroll(1);
    assert.equal(f.label, 'Bravo');
    scroll(3);
    assert.equal(f.label, 'Charlie');
    scroll(1);
    assert.equal(f.label, 'Charlie');
    scroll(4, [0, -1]);
    assert.equal(f.label, 'Bravo');
    scroll(2);
    assert.equal(f.label, 'Alpha');
    // Smooth-scroll bursts inside the interval cause one step only.
    const burst = f.button.emit('scroll-event', {
        get_scroll_direction: () => 1, get_scroll_delta: () => [0, 0], get_time: () => time + 10,
    });
    assert.equal(burst, true);
    assert.equal(f.label, 'Alpha');
    assert.equal(scroll(5), false);
});

test('keys 1 to 9 switch and close the menu', () => {
    const f = fixture();
    f.button.menu.setOpen(true);
    const press = symbol => f.button.menu.actor.emit('key-press-event', {get_key_symbol: () => symbol});
    assert.equal(press(50), true);
    f.flush();
    assert.equal(f.label, 'Bravo');
    assert.equal(f.button.menu.isOpen, false);
    f.button.menu.setOpen(true);
    assert.equal(press(65459), true);
    f.flush();
    assert.equal(f.label, 'Charlie');
    f.button.menu.setOpen(true);
    assert.equal(press(57), true);
    assert.equal(f.button.menu.isOpen, true);
    assert.equal(f.label, 'Charlie');
    assert.equal(press(65), false);
});

test('the workspace button sits on the left of the top bar after Activities', () => {
    const f = fixture();
    assert.deepEqual(plainJson(f.button.placement), {position: 1, box: 'left'});
    assert.deepEqual(f.leftBox.children, [f.activities.container, f.button.container]);
});

test('the workspace button returns after Activities when GNOME rebuilds the top bar', () => {
    const f = fixture();
    const other = new Actor({name: 'another extension'});
    f.leftBox.insert_child_at_index(other, 2);
    // After unlock, GNOME re-adds Activities after the items already present.
    f.leftBox.set_child_at_index(f.activities.container, f.leftBox.children.length - 1);
    f.session.emit('updated');
    assert.deepEqual(f.leftBox.children, [other, f.activities.container, f.button.container]);
    f.session.emit('updated');
    assert.deepEqual(f.leftBox.children, [other, f.activities.container, f.button.container]);
    f.switches.destroy();
    assert.equal([...f.session.handlers.values()].some(([name]) => name === 'updated'), false);
});

test('the panel names the current profile, and custom when none was chosen', async () => {
    const f = fixture({panelProfile: true});
    assert.equal(f.label, 'Checking profile…');
    await f.lifecycleReport(SAMPLE, {current_profile: 'gaming'});
    assert.equal(f.label, 'Gaming');
    assert.equal(f.button.accessible_name, 'Desktop profile Gaming');
    const lastSave = f.monitors.find(monitor => monitor.path.endsWith('/workspace-state/lifecycle'));
    lastSave.emit('changed', {get_basename: () => 'last-save.json'}, null);
    await f.fireTimer();
    await f.lifecycleReport([row('alpha', 'Alpha', 'parked'), row('bravo', 'Bravo', 'parked'),
        row('charlie', 'Charlie', 'parked')]);
    assert.equal(f.label, 'Custom workspaces');
    assert.equal(f.icon.visible, false);
});

test('an unusable list leaves Apply unavailable and shows why', async () => {
    for (const [code, stdout, message] of [
        [0, JSON.stringify({...listReport(SAMPLE), version: 1}), /invalid workspace list/],
        [0, JSON.stringify(listReport([row('alpha', 'Alpha', 'odd')])), /invalid workspace list/],
        [0, JSON.stringify(listReport(SAMPLE, {current_profile: 'missing'})), /invalid workspace list/],
        [0, 'not json', /JSON/],
        [0, JSON.stringify({version: 2, enabled: false, busy: false}), /not turned on/],
        [1, '', /synthetic list failure/],
        [127, '', /require Workspace State/],
        [124, '', /did not answer the workspace list in time/],
    ]) {
        const f = fixture();
        f.manage.emit('activate');
        await f.requests[0].reply(code, stdout, 'wsctl: synthetic list failure');
        assert.match(f.view.message.text, message);
        // Only wsctl failing or not answering is red.
        const neutral = /not turned on/.test(f.view.message.text);
        assert.equal(f.icon.visible, !neutral);
        assert.equal(f.icon.style_class.endsWith('workspace-result-critical'), !neutral);
        assert.equal(f.view.apply.reactive, false);
        assert.equal(f.view.rows.length, 0);
        f.view.apply.action();
        assert.equal(f.requests.length, 1);
        assert.equal(f.names.length, 0, 'the GNOME menu does not depend on wsctl');
    }
    const f = fixture({spawnError: true});
    f.manage.emit('activate');
    await settled();
    assert.match(f.view.message.text, /Could not start Workspace State/);
});

test('a workspace that cannot be read has no choice and the others keep theirs', async () => {
    const workspaces = [row('alpha', 'Alpha'), row('bravo', 'Bravo', 'unknown'), row('charlie', 'Charlie', 'parked')];
    const {f, view} = await start({}, workspaces);
    assert.deepEqual(plainJson(view.rows.map(control => control.workspace.id)), ['alpha', 'charlie']);
    assert.deepEqual(plainJson(view.m.rows.children[1].children.map(label => label.text)),
        ['Bravo', 'Its saved state cannot be read.']);
    choose(view, 1, 'active');
    view.apply.action();
    assert.deepEqual(applied(f), [['charlie=active']]);
    const other = await start({}, workspaces);
    other.view.profile('gaming').emit('clicked');
    other.view.apply.action();
    assert.deepEqual(applied(other.f), [['--profile', 'gaming']]);
    assert.deepEqual(plainJson(other.view.rows.map(control => control.workspace.desired)), ['parked', 'active']);
});

test('a list without named workspaces is neutral', async () => {
    const f = fixture();
    await f.openManage([], {profiles: [], profile_workspaces: {}});
    assert.match(f.view.message.text, /No named workspaces/);
    assert.equal(f.icon.visible, false);
});

test('Escape closes the dialog', async () => {
    const {f, view} = await start();
    assert.equal(view.close.key, f.keys.KEY_Escape);
    view.close.action();
    assert.equal(f.dialog.isOpen, false);
});

test('destroy cancels the monitors and a running list read', async () => {
    const f = fixture({panelProfile: true});
    assert.ok(f.monitors.length);
    const [pending] = f.requests;
    f.switches.destroy();
    assert.equal(pending.cancellable.cancelled, true);
    assert.ok(f.monitors.every(monitor => monitor.cancelled && monitor.handlerCount === 0));
    await pending.reply(0, JSON.stringify(listReport(SAMPLE, {})));
    assert.equal(f.requests.length, 1);
});

test('a stale list reply is ignored', async () => {
    const f = fixture();
    f.manage.emit('activate');
    const stale = f.requests[0];
    f.dialog.destroy();
    assert.equal(stale.cancellable.cancelled, true);
    f.manage.emit('activate');
    await stale.reply(0, JSON.stringify(listReport(SAMPLE, {current_profile: 'gaming'})));
    assert.equal(f.view.rows.length, 0);
    await f.lifecycleReport([SAMPLE[0]], {profile_workspaces: {professional: ['alpha'], gaming: []}});
    assert.equal(f.view.rows.length, 1);
    assert.equal(f.view.m.profileControls.some(item => item.current.visible), false);
});

test('sliders have three stops and submit nothing before Apply', async () => {
    const {f, view} = await start();
    assert.deepEqual(f.requests[0].argv.slice(-3), ['lifecycle', 'list', '--json']);
    assert.deepEqual(plainJson(view.rows.map(control => control.slider.value)), [0, .5, 1]);
    assert.equal(view.apply.reactive, false);
    const {slider} = view.rows[0];
    slider.value = .8;
    assert.equal(slider.value, 1);
    assert.equal(slider.accessible_name, 'Alpha: Parked');
    for (const [key, value] of [[f.keys.KEY_Home, 0], [f.keys.KEY_Right, .5], [f.keys.KEY_End, 1],
        [f.keys.KEY_Left, .5], [f.keys.KEY_Up, 1], [f.keys.KEY_Down, .5]]) {
        assert.equal(slider.vfunc_key_press_event({get_key_symbol: () => key}), true);
        assert.equal(slider.value, value);
    }
    assert.equal(slider.vfunc_key_release_event({get_key_symbol: () => f.keys.KEY_Return}), true);
    assert.equal(view.apply.reactive, true);
    assert.equal(f.requests.length, 1);
});

test('a drag chooses on release and closing the dialog cancels it', async () => {
    const {f, view} = await start();
    const {slider} = view.rows[0];
    slider.startDrag(1);
    assert.equal(view.apply.reactive, false);
    slider._endDragging();
    assert.equal(view.apply.reactive, true);
    slider.startDrag(0);
    view.close.action();
    assert.equal(slider._dragging, false);
    assert.equal(slider.value, 1);
    assert.equal(f.requests.length, 1);
});

test('several moved sliders make one apply command', async () => {
    const {f, view} = await start();
    choose(view, 0, 'parked');
    choose(view, 2, 'background');
    view.apply.action();
    assert.deepEqual(applied(f), [['alpha=parked', 'charlie=background']]);
    const command = f.requests.at(-1);
    assert.deepEqual(command.argv.slice(1, 4), ['--foreground', '--kill-after=5s', '420s']);
    assert.equal(f.requests.length, 2);
    assert.equal(view.apply.reactive, false, 'nothing new was chosen');
});

test('a profile is applied instead of single workspaces', async () => {
    const {f, view} = await start({current_profile: 'professional'});
    assert.equal(view.apply.reactive, false, 'the current profile is not a change');
    view.profile(null).emit('clicked');
    choose(view, 1, 'active');
    view.profile('gaming').emit('clicked');
    assert.deepEqual(view.m.profileMembers.children.map(label => label.text), ['Bravo', 'Charlie']);
    assert.equal(view.rows[1].slider.reactive, false);
    choose(view, 1, 'parked');
    view.apply.action();
    assert.deepEqual(applied(f), [['--profile', 'gaming']]);
});

test('the current profile can be applied again by choosing it', async () => {
    const {f, view} = await start({current_profile: 'professional'});
    view.profile('professional').emit('clicked');
    view.apply.action();
    assert.deepEqual(applied(f), [['--profile', 'professional']]);
});

test('a slider moved there and back is submitted', async () => {
    const {f, view} = await start();
    choose(view, 0, 'parked');
    choose(view, 0, 'active');
    view.apply.action();
    assert.deepEqual(applied(f), [['alpha=active']]);
});

test('Manage dismisses Overview', async () => {
    const f = fixture();
    f.overview.visible = true;
    await f.openManage();
    assert.equal(f.overview.visible, false);
});

test('a ready result closes the dialog and reads the list again', async () => {
    const {f, view} = await start();
    choose(view, 0, 'parked');
    view.apply.action();
    await f.requests.at(-1).reply(0, answer('ready', [stage('Alpha')]));
    assert.equal(f.dialog.isOpen, false);
    assert.equal(f.requests.at(-1).argv.at(-2), 'list');
    assert.equal(f.icon.visible, false);
    assert.equal(f.timers.size, 0);
});

test('a degraded result ends the switch and lists what did not happen in yellow', async () => {
    const {f, view} = await start();
    choose(view, 0, 'parked');
    choose(view, 2, 'active');
    view.apply.action();
    await f.requests.at(-1).reply(3, answer('degraded', [
        stage('Alpha', 'degraded', ['Viber did not close']), stage('Bravo', 'skipped'),
        stage('Charlie', 'degraded', ['Steam did not open', 'A Chrome window did not open'])]));
    assert.equal(f.dialog.isOpen, true);
    assert.deepEqual(f.view.lines('note'), ['Alpha: Viber did not close', 'Charlie: Steam did not open',
        'Charlie: A Chrome window did not open']);
    assert.deepEqual(f.view.lines('critical'), []);
    assert.equal(f.view.close.label, 'Cancel');
    await f.lifecycleReport();
    assert.equal(f.view.lines('note').length, 3, 'the list stays until the next Apply');
    assert.equal(applied(f).length, 1);
});

test('only the status of this run is shown as progress', async () => {
    const {f, view} = await start();
    choose(view, 0, 'parked');
    view.apply.action();
    assert.equal(f.status.path, '/synthetic/runtime/workspace-state/switch-status.json');
    assert.equal(view.progress.text, 'A running procedure has to end first…');
    f.status.text = answer('degraded', [stage('Alpha', 'degraded', ['Old note'])], {started_at: stamp(-30)});
    await f.fireTimer();
    assert.equal(view.progress.text, 'A running procedure has to end first…');
    assert.deepEqual(view.lines(), []);
    // Whole seconds: a switch started within the same second is this run.
    f.status.text = answer('running', [
        stage('Alpha', 'running', [], {current: 1, total: 4, message: '1 of 4 windows'}),
        stage('Bravo', 'skipped'), stage('Charlie', 'degraded', ['Viber did not open'])],
    {message: 'Switching workspaces'});
    await f.fireTimer();
    assert.equal(view.progress.text, 'Switching workspaces');
    assert.equal(view.fill.scale_x, .625);
    assert.deepEqual(view.lines(), view.lines('progress-line'), 'nothing is red or yellow while it runs');
    assert.deepEqual(view.lines(), ['Alpha: 1 of 4 windows', 'Charlie: done']);
    await f.requests.at(-1).reply(0, answer('ready'));
    assert.equal(f.timers.size, 0);
});

test('Apply stays available while a restore runs', async () => {
    const {f, view} = await start({busy: true});
    assert.match(view.message.text, /restore is running/);
    choose(view, 0, 'parked');
    assert.equal(view.apply.reactive, true);
    view.apply.action();
    assert.deepEqual(applied(f), [['alpha=parked']]);
});

async function applyTwice() {
    const {f, view} = await start();
    choose(view, 0, 'parked');
    view.apply.action();
    const first = f.requests.at(-1);
    assert.equal(view.rows[0].slider.value, 1);
    choose(view, 1, 'parked');
    assert.equal(view.apply.reactive, true);
    view.apply.action();
    assert.deepEqual(applied(f), [['alpha=parked'], ['bravo=parked']]);
    assert.equal(f.timers.size, 1);
    return {f, view, first, second: f.requests.at(-1)};
}

test('the answers of two commands make one result', async () => {
    const {f, view, first, second} = await applyTwice();
    await first.reply(3, answer('degraded', [stage('Alpha', 'degraded', ['Viber did not close']),
        stage('Bravo', 'skipped')]));
    assert.deepEqual(view.lines(), [], 'the switch still runs');
    assert.equal(view.close.label, 'Close');
    await second.reply(0, answer('ready', [stage('Alpha', 'skipped'), stage('Bravo')]));
    assert.equal(f.dialog.isOpen, true);
    assert.deepEqual(f.view.lines('note'), ['Alpha: Viber did not close']);
    assert.equal(f.timers.size, 0);
});

test('a later row replaces the earlier one of the same workspace', async () => {
    const {f, first, second} = await applyTwice();
    await first.reply(3, answer('degraded', [stage('Alpha', 'degraded', ['Viber did not close'])]));
    await second.reply(3, answer('degraded', [stage('Alpha'), stage('Bravo', 'degraded', ['Steam did not close'])]));
    assert.deepEqual(f.view.lines(), ['Bravo: Steam did not close']);
});

test('a failed first command is still shown after a clean second one', async () => {
    const {f, first, second} = await applyTwice();
    await first.reply(1, answer('failed', [], {message: 'GNOME Shell does not respond'}));
    await second.reply(0, answer('ready', [stage('Bravo')]));
    assert.equal(f.dialog.isOpen, true);
    assert.deepEqual(f.view.lines('critical'), ['The switch did not finish: GNOME Shell does not respond']);
});

test('a degraded answer without notes is yellow, never green', async () => {
    for (const [code, state, rows, message, line] of [
        [3, 'degraded', [stage('Alpha', 'degraded', [], {message: '4 of 5 windows'})], '', 'Alpha: 4 of 5 windows'],
        [3, 'degraded', [stage('Alpha', 'degraded')], '', 'Alpha: not everything was done'],
        [3, 'degraded', [], 'One workspace is incomplete', 'One workspace is incomplete'],
        [3, 'ready', [stage('Alpha')], '', 'Some steps of the switch did not happen.'],
    ]) {
        const {f, view} = await start();
        choose(view, 0, 'parked');
        view.apply.action();
        await f.requests.at(-1).reply(code, answer(state, rows, {message}));
        assert.equal(f.dialog.isOpen, true);
        assert.deepEqual(f.view.lines('note'), [line]);
    }
});

test('a command that is not a result gives one red sentence', async () => {
    for (const [code, stdout, stderr, sentence] of [
        [1, answer('failed', [], {message: 'GNOME Shell does not respond'}), '', 'GNOME Shell does not respond'],
        [1, '', 'progress\nwsctl: the saved state cannot be read\n', 'the saved state cannot be read'],
        [-1, '', '', 'wsctl ended without an answer'],
        [1, '', 'Restoring example windows\n', 'wsctl ended without an answer'],
        [0, '{', '', 'Workspace State returned an unreadable result.'],
        [3, '{"version":1}', '', 'Workspace State returned an unreadable result.'],
        [0, answer('failed', [], {message: 'wsctl ran out of time'}), '', 'wsctl ran out of time'],
        [124, '', '', 'Workspace State did not answer in time.'],
        [137, '', '', 'Workspace State did not answer in time.'],
    ]) {
        const {f, view} = await start();
        choose(view, 0, 'parked');
        view.apply.action();
        await f.requests.at(-1).reply(code, stdout, stderr);
        assert.deepEqual(f.view.lines(), [`The switch did not finish: ${sentence}`]);
        assert.deepEqual(f.view.lines(), f.view.lines('critical'));
        assert.equal(f.dialog.isOpen, true);
        assert.equal(applied(f).length, 1);
    }
    const {f, view} = await start();
    choose(view, 0, 'parked');
    view.apply.action();
    await f.requests.at(-1).fail();
    assert.deepEqual(f.view.lines('critical'), ['The switch did not finish: Could not read Workspace State']);
});

test('a red workspace is named and the yellow lines of all stay', async () => {
    const damaged = stage('Alpha', 'failed', [], {message: 'the saved state cannot be read'});
    const unsaved = stage('Bravo', 'failed', ['Viber was not read'], {message: 'Not saved, so it stays open'});
    const late = stage('Charlie', 'failed', ['Steam did not open'], {message: 'Not finished within 3 minutes'});
    for (const [rows, message, critical, notes] of [
        [[damaged, unsaved, stage('Charlie', 'degraded', ['Steam did not open'])], 'Finished',
            ['Alpha: the saved state cannot be read', 'Bravo: Not saved, so it stays open'],
            ['Bravo: Viber was not read', 'Charlie: Steam did not open']],
        [[damaged, late], late.message,
            ['The switch did not finish: Not finished within 3 minutes', 'Alpha: the saved state cannot be read'],
            ['Charlie: Steam did not open']],
    ]) {
        const {f, view} = await start();
        choose(view, 0, 'parked');
        view.apply.action();
        await f.requests.at(-1).reply(1, answer('failed', rows, {message}));
        assert.deepEqual(f.view.lines('critical'), critical);
        assert.deepEqual(f.view.lines('note'), notes);
    }
});

test('a result of a closed dialog marks the panel until it is seen', async () => {
    for (const [code, stdout, style, name] of [
        [3, answer('degraded', [stage('Alpha', 'degraded', ['Viber did not open'])]), 'note', /did not happen/],
        [1, '', 'critical', /The switch did not finish/],
    ]) {
        const {f, view} = await start();
        choose(view, 0, 'parked');
        view.apply.action();
        view.close.action();
        assert.equal(f.label, 'Updating profile…');
        await f.requests.at(-1).reply(code, stdout);
        await f.lifecycleReport();
        assert.equal(f.icon.visible, true);
        assert.match(f.icon.style_class, new RegExp(`workspace-result-${style}$`));
        assert.match(f.button.accessible_name, name);
        f.manage.emit('activate');
        assert.equal(f.icon.visible, false);
        assert.equal(f.view.lines(style).length, 1);
    }
});

test('the lines of the last save are yellow, and red when it was not written', async () => {
    const at = stamp(-60);
    const {view} = await start({last_save: {at, notes: ['Viber did not answer'], error: null}});
    assert.deepEqual(view.lines('note'), ['Last save: Viber did not answer']);
    assert.deepEqual(view.lines('critical'), []);
    const failed = await start({last_save: {at, notes: [], error: 'the disk is full'}});
    assert.deepEqual(failed.view.lines('critical'), ['The last save was not written: the disk is full']);
});

test('twenty long sentences stay wrapped in a scrolling list', async () => {
    const notes = Array.from({length: 20}, (_value, index) => `Window ${index} ${'did not open '.repeat(14)}`.trim());
    const {f, view} = await start();
    choose(view, 0, 'parked');
    view.apply.action();
    await f.requests.at(-1).reply(3, answer('degraded', [stage('Alpha', 'degraded', [...notes, 'one too many'])]));
    const labels = f.view.m.report.children;
    assert.equal(labels.length, 20);
    assert.equal(labels[19].text, `Alpha: ${notes[19]}`);
    assert.ok(labels.every(label => label.clutter_text.line_wrap && label.clutter_text.ellipsize === 0));
    assert.equal(f.view.m.reportScroll.child, f.view.m.report);
    assert.match(f.view.m.reportScroll.style, /max-height: \d+px/);
});

test('hiding the indicator closes the dialog and destroy detaches everything', async () => {
    const {f, view} = await start();
    choose(view, 0, 'parked');
    view.apply.action();
    f.switches.setVisible(false);
    assert.equal(f.dialog.isOpen, false);
    f.switches.destroy();
    assert.equal(f.timers.size, 0);
    assert.equal(f.dialog.destroyed, true);
    assert.equal(f.manager.handlerCount, 0);
    await f.requests.at(-1).reply(1);
    assert.equal(f.requests.length, 2);
});
