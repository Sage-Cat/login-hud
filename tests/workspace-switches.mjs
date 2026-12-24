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

function fixture({names = ['Alpha', 'Bravo', 'Charlie'], active = 0, legacy = true, spawnError = false,
    monitorUnavailable = false, panelProfile = false} = {}) {
    const requests = [];
    const probes = [];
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
    const profileIO = {queries: [], reads: [], monitors: [], paths: [], streams: []};
    const makeInfo = ({type = 'regular', size = 4096, inode = '12'} = {}) => ({
        get_file_type: () => type, get_size: () => size,
        get_attribute_as_string: attribute => attribute === 'unix::inode' ? inode : '1',
    });
    const profileFile = {
        query_info_async(_attributes, _flags, _priority, cancellable, done) {
            profileIO.queries.push({cancellable, reply(options = {}) {
                profileFile.info = makeInfo(options);
                done(profileFile, profileFile.info);
                return settled();
            }});
        },
        query_info_finish(result) { return result; },
        read_async(_priority, _cancellable, done) {
            let remaining = null;
            const info = profileIO.openedInfo ? makeInfo(profileIO.openedInfo) : profileFile.info;
            profileIO.openedInfo = null;
            const stream = {
                query_info_async(_attributes, _priority, _cancellable, callback) { callback(stream, info); },
                query_info_finish(result) { return result; },
                read_bytes_async(count, _priority, cancellable, callback) {
                    const giveBytes = () => {
                        const data = remaining.slice(0, count);
                        remaining = remaining.slice(data.length);
                        callback(stream, {get_size: () => data.length, get_data: () => data});
                    };
                    if (remaining === null) {
                        profileIO.reads.push({cancellable, count, reply(value) {
                            remaining = value instanceof Uint8Array ? value :
                                new TextEncoder().encode(JSON.stringify(value));
                            giveBytes();
                            return settled();
                        }});
                    } else {
                        giveBytes();
                    }
                },
                read_bytes_finish(result) { return result; },
                close_async(_priority, _cancellable, callback) {
                    stream.closed = true;
                    callback(stream, true);
                },
                close_finish(result) { return result; },
            };
            profileIO.streams.push(stream);
            done(profileFile, stream);
        },
        read_finish(result) { return result; },
    };
    overview.completeHide = () => { overview.visible = false; overview.emit('hidden'); };
    overview.hide = () => { if (!overview.deferHide) overview.completeHide(); };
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
            const button = new Actor({label: info.label, action: info.action});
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
            FileQueryInfoFlags: {NOFOLLOW_SYMLINKS: 1},
            FileType: {REGULAR: 'regular'},
            File: {new_for_path(path) {
                profileIO.paths.push(path);
                return {
                    query_exists: () => panelProfile,
                    get_child(name) {
                        profileIO.paths.push(name);
                        return profileFile;
                    },
                    monitor_directory() {
                        if (monitorUnavailable)
                            throw new Error('Monitor unavailable');
                        const monitor = new Actor();
                        monitor.path = path;
                        monitor.cancel = () => { monitor.cancelled = true; };
                        profileIO.monitors.push(monitor);
                        return monitor;
                    },
                };
            }},
            SubprocessFlags: {STDOUT_PIPE: 1, STDERR_PIPE: 2},
            Subprocess: {new(argv) {
                if (spawnError)
                    throw new Error('Could not start Workspace State');
                const command = {
                    get_if_exited: () => true,
                    get_exit_status: () => command.code,
                    communicate_utf8_finish: result => {
                        if (result instanceof Error)
                            throw result;
                        return result;
                    },
                    communicate_utf8_async(_stdin, cancellable, done) {
                        const request = {argv: Array.from(argv), cancellable, reply(code, stdout, stderr) {
                            command.code = code;
                            done(null, [true, stdout, stderr]);
                        }, fail() {
                            done(null, new Error('Could not read Workspace State'));
                        }};
                        // The unchanged legacy tests model an older wsctl. Keep
                        // its discovery probes separate from legacy commands.
                        if (legacy && argv[5] === 'lifecycle' && argv[6] === 'list') {
                            probes.push(request);
                            request.reply(2, '', "wsctl: error: argument command: invalid choice: 'lifecycle'");
                        } else {
                            requests.push(request);
                        }
                    },
                };
                return command;
            }},
        },
        GLib: {
            PRIORITY_DEFAULT: 0, SOURCE_REMOVE: false,
            get_monotonic_time: () => clock.us,
            idle_add(_priority, callback) {
                idles.set(++nextTimerId, callback);
                return nextTimerId;
            },
            get_home_dir: () => '/synthetic/home',
            get_user_data_dir: () => '/synthetic/data',
            get_user_config_dir: () => '/synthetic/config',
            uuid_string_random: () => '12345678-1234-1234-1234-123456789abc',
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
    const {WorkspaceSwitchMenu, normalizeWorkspaceList, workspaceChanges, normalizeLifecycleList} = runInNewContext(
        source + '\n;({WorkspaceSwitchMenu, normalizeWorkspaceList, workspaceChanges, normalizeLifecycleList});', context);
    const switches = new WorkspaceSwitchMenu();
    switches.install();
    const button = statusArea['workspace-switches'];
    const [list, , manage] = button.menu.items;
    const f = {
        switches, button, iconCalls, requests, probes, timers, idles, clock, session, overview, statusArea, activated, gnome, manager, settings, list, manage,
        leftBox, activities,
        keys: context.Clutter, profileIO,
        app, window, normalizeWorkspaceList, workspaceChanges, normalizeLifecycleList,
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
            timers.delete(id);
            callback();
        },
        async report(workspaces, busy = false) {
            await settled(); // let the compatibility probe schedule the legacy list
            requests.at(-1).reply(0, JSON.stringify({workspaces, busy}));
            return settled();
        },
        async lifecycleReport(workspaces, {busy = false, enabled = true, profiles = ['professional', 'gaming'],
            compactWorkspaces = true, profileWorkspaces, currentProfile, profileProgress,
            lastRequestedProfile, lastVerifiedProfile} = {}) {
            await settled();
            const report = {version: 1, workspaces, profiles, busy, enabled};
            if (compactWorkspaces !== null)
                report.compact_workspaces = compactWorkspaces;
            if (profileWorkspaces !== undefined)
                report.profile_workspaces = profileWorkspaces;
            if (currentProfile !== undefined)
                report.current_profile = currentProfile;
            if (profileProgress !== undefined)
                report.profile_progress = profileProgress;
            if (lastRequestedProfile !== undefined)
                report.last_requested_profile = lastRequestedProfile;
            if (lastVerifiedProfile !== undefined)
                report.last_verified_profile = lastVerifiedProfile;
            requests.at(-1).reply(0, JSON.stringify(report));
            return settled();
        },
        async openManage(workspaces, busy = false) {
            manage.emit('activate');
            await f.report(workspaces, busy);
            return f.manageView;
        },
        get manageView() {
            const m = switches._manage;
            return {
                m, rows: m.controls, apply: m.applyButton, close: m.closeButton,
                message: m.message, progress: m.progressLabel, fill: m.fill,
            };
        },
    };
    return f;
}

const plainJson = value => JSON.parse(JSON.stringify(value));
const state = (name, st, extra = {}) => ({name, state: st, ...extra});
const SAMPLE = [state('Alpha', 'on', {primary: true}), state('Bravo', 'on'), state('Charlie', 'off')];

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

test('changes are computed as offs first and then ons, and partial always needs a step', () => {
    const f = fixture();
    const rows = f.normalizeWorkspaceList({workspaces: [
        state('Alpha', 'on', {primary: true}), state('Bravo', 'on'), state('Charlie', 'off'),
        state('Delta', 'partial', {target: 'off'}), state('Echo', 'partial'), state('Foxtrot', 'on'),
    ]}).workspaces;
    assert.deepEqual(plainJson(f.workspaceChanges(rows, new Map())), [
        {target: 'off', name: 'Delta'}, {target: 'on', name: 'Echo'},
    ]);
    const desired = new Map([['Alpha', false], ['Bravo', false], ['Charlie', true], ['Delta', true], ['Echo', false]]);
    assert.deepEqual(plainJson(f.workspaceChanges(rows, desired)), [
        {target: 'off', name: 'Bravo'}, {target: 'off', name: 'Echo'},
        {target: 'on', name: 'Charlie'}, {target: 'on', name: 'Delta'},
    ]);
    // Without a primary flag the first row is primary and never turns off.
    const plain = f.normalizeWorkspaceList({workspaces: [state('Alpha', 'on'), state('Bravo', 'on')]}).workspaces;
    assert.deepEqual(plainJson(f.workspaceChanges(plain, new Map([['Alpha', false]]))), []);
});

test('Manage lists wsctl rows, toggles change only the wanted state and Apply stays idle', async () => {
    const f = fixture();
    const v = await f.openManage([...SAMPLE, state('Delta', 'partial', {target: 'off', detail: 'A window remains open'})]);
    assert.deepEqual(f.requests[0].argv.slice(-2), ['list', '--json']);
    assert.equal(f.dialog.isOpen, true);
    assert.deepEqual(plainJson(v.rows.map(row => [row.workspace.name, row.toggle.state])), [
        ['Alpha', true], ['Bravo', true], ['Charlie', false], ['Delta', false],
    ]);
    assert.equal(v.rows[0].button.reactive, false);
    assert.equal(v.rows[1].button.reactive, true);
    assert.deepEqual(v.m.rows.children[3].children.map(child => child.text), ['Delta', undefined]);
    // A partial row always needs a step, so Apply is available straight away.
    assert.equal(v.apply.reactive, true);
    v.rows[0].button.emit('clicked');
    assert.equal(v.rows[0].toggle.state, true);
    v.rows[3].button.emit('clicked');
    assert.equal(v.rows[3].toggle.state, true);
    v.rows[1].button.emit('clicked');
    assert.equal(v.rows[1].toggle.state, false);
    assert.equal(f.requests.length, 1);
});

test('Apply is inactive without changes and for a busy or failing backend', async () => {
    const f = fixture();
    let v = await f.openManage(SAMPLE);
    assert.equal(v.apply.reactive, false);
    v.apply.action();
    assert.equal(f.requests.length, 1);
    v.rows[2].button.emit('clicked');
    assert.equal(v.apply.reactive, true);
    v.rows[2].button.emit('clicked');
    assert.equal(v.apply.reactive, false);
    f.dialog.buttons[0].action();
    assert.equal(f.dialog.isOpen, false);

    f.manage.emit('activate');
    await f.report(SAMPLE, true);
    v = f.manageView;
    assert.match(v.message.text, /in progress/);
    assert.equal(v.apply.reactive, false);
    assert.equal(v.rows[1].button.reactive, false);
    assert.equal(f.timers.size, 1);
    assert.equal(f.icon.visible, true);
    assert.equal(f.icon.icon_name, 'content-loading-symbolic');
    f.fireTimer();
    await f.report(SAMPLE, false);
    assert.equal(f.manageView.apply.reactive, false);
    assert.equal(f.icon.visible, false);
    assert.equal(f.timers.size, 0);
});

test('Apply runs offs then ons in order with progress, continuing after a failure', async () => {
    const f = fixture();
    const name = '--example $(touch "fixture")';
    const v = await f.openManage([state('Alpha', 'on', {primary: true}), state(name, 'on'),
        state('Charlie', 'off'), state('Delta', 'on')]);
    v.rows[1].button.emit('clicked');
    v.rows[2].button.emit('clicked');
    v.rows[3].button.emit('clicked');
    assert.equal(f.requests.length, 1);
    v.apply.action();
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.requests[1].argv, [
        '/usr/bin/timeout', '--foreground', '--kill-after=5s', '180s',
        '/synthetic/home/.local/bin/wsctl', 'workspace', 'off', '--', name,
    ]);
    assert.equal(f.requests[1].cancellable, null);
    assert.equal(v.progress.visible, true);
    assert.equal(v.progress.text, `Turning off ${name} (1/3)…`);
    assert.equal(v.fill.scale_x, 0.5 / 3);
    assert.equal(v.close.label, 'Close');
    assert.equal(v.rows[3].button.reactive, false);
    assert.equal(v.apply.reactive, false);
    assert.equal(f.icon.icon_name, 'content-loading-symbolic');
    v.apply.action();
    assert.equal(f.requests.length, 2);

    f.requests[1].reply(3, '', 'A window remains open');
    await settled();
    assert.equal(f.requests.length, 3);
    assert.deepEqual(f.requests[2].argv.slice(-3), ['off', '--', 'Delta']);
    assert.equal(v.progress.text, 'Turning off Delta (2/3)…');
    assert.equal(v.fill.scale_x, 1.5 / 3);
    f.requests[2].reply(1, '', 'boom');
    await settled();
    assert.deepEqual(f.requests[3].argv.slice(-3), ['on', '--', 'Charlie']);
    assert.equal(v.progress.text, 'Turning on Charlie (3/3)…');
    assert.equal(v.fill.scale_x, 2.5 / 3);
    f.requests[3].reply(0, '', '');
    await settled();
    assert.deepEqual(f.requests[4].argv.slice(-2), ['list', '--json']);
    assert.equal(v.fill.scale_x, 1);
    assert.match(v.message.text, /was incomplete\. Could not turn off Delta\. boom/);
    assert.equal(v.progress.visible, false);
    assert.equal(v.close.label, 'Cancel');
    // The dialog is open, so the user has seen the summary.
    assert.equal(f.icon.visible, false);
    await f.report([state('Alpha', 'on', {primary: true}), state(name, 'partial', {target: 'off'}),
        state('Charlie', 'on'), state('Delta', 'on')]);
    assert.equal(f.manageView.rows[1].toggle.state, false);
    assert.match(f.manageView.message.text, /incomplete/);
});

test('a successful Apply closes the dialog and clears the error icon', async () => {
    const f = fixture();
    const v = await f.openManage(SAMPLE);
    v.rows[2].button.emit('clicked');
    v.apply.action();
    f.requests[1].reply(0, '', '');
    await settled();
    assert.equal(f.dialog.isOpen, false);
    assert.equal(v.message.visible, false);
    await f.report([...SAMPLE.slice(0, 2), state('Charlie', 'on')]);
    assert.equal(f.icon.visible, false);
    assert.equal(f.manageView.apply.reactive, false);
    // Opening it again shows no stale summary.
    f.manage.emit('activate');
    await f.report([...SAMPLE.slice(0, 2), state('Charlie', 'on')]);
    assert.equal(f.dialog.isOpen, true);
    assert.equal(f.manageView.message.visible, false);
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

test('Close hides the dialog while the queue continues and Manage shows the same progress', async () => {
    const f = fixture();
    const v = await f.openManage(SAMPLE);
    v.rows[1].button.emit('clicked');
    v.rows[2].button.emit('clicked');
    v.apply.action();
    v.close.action();
    assert.equal(f.dialog.isOpen, false);
    assert.equal(f.icon.visible, true);
    assert.equal(f.icon.icon_name, 'content-loading-symbolic');
    assert.match(f.button.accessible_name, /Turning off Bravo \(1\/2\)/);
    f.manage.emit('activate');
    assert.equal(f.dialog.isOpen, true);
    assert.equal(f.requests.length, 2);
    assert.equal(f.manageView.progress.text, 'Turning off Bravo (1/2)…');
    f.requests[1].reply(0, '', '');
    await settled();
    assert.equal(f.requests.length, 3);
    assert.deepEqual(f.requests[2].argv.slice(-3), ['on', '--', 'Charlie']);
    f.manage.emit('activate');
    assert.equal(f.requests.length, 3);
});

test('without wsctl the menu still switches and Manage reports the error', async () => {
    const f = fixture({legacy: false});
    f.manage.emit('activate');
    await settled();
    f.requests[0].reply(127, '', 'wsctl missing');
    await settled();
    assert.equal(f.requests.length, 1);
    const v = f.manageView;
    assert.match(v.message.text, /require Workspace State/);
    assert.equal(v.rows.length, 0);
    assert.equal(v.apply.reactive, false);
    assert.equal(f.icon.icon_name, 'dialog-warning-symbolic');
    assert.equal(f.icon.visible, true);
    f.button.menu.setOpen(true);
    f.rows[2].emit('activate');
    f.flush();
    assert.equal(f.label, 'Charlie');
    assert.deepEqual(f.names, ['Alpha', 'Bravo', 'Charlie']);
});

test('malformed lists leave Apply unavailable', async () => {
    const f = fixture();
    f.manage.emit('activate');
    await f.report([{name: 'invalid\0name', state: 'on'}]);
    assert.match(f.manageView.message.text, /invalid workspace row/);
    assert.equal(f.manageView.apply.reactive, false);
    assert.throws(() => f.normalizeWorkspaceList({workspaces: [state('Alpha', 'off'), state('Alpha', 'on')]}),
        /invalid workspace row/);
    assert.throws(() => f.normalizeWorkspaceList({workspaces: [{name: 'Alpha', state: 'on', primary: 'yes'}]}),
        /invalid workspace row/);
});

test('hiding the indicator closes the dialog and destroy detaches everything', async () => {
    const f = fixture();
    const v = await f.openManage(SAMPLE);
    v.rows[1].button.emit('clicked');
    f.switches.setVisible(false);
    assert.equal(f.dialog.isOpen, false);
    f.switches.setVisible(true);
    f.button.menu.setOpen(true);
    assert.equal(f.gnome.workspaces[0].handlerCount, 2);
    f.manage.emit('activate');
    const dialog = f.dialog;
    assert.equal(dialog.isOpen, true);
    f.switches.destroy();
    assert.equal(dialog.destroyed, true);
    assert.equal(f.manager.handlerCount, 0);
    assert.equal(f.settings.handlerCount, 0);
    assert.equal(f.gnome.workspaces[0].handlerCount, 0);
    assert.equal(f.statusArea['workspace-switches'], undefined);
    assert.equal(f.probes.at(-1).cancellable.cancelled, true);
});

test('destroy during Apply leaves the accepted step with the backend and starts no more', async () => {
    const f = fixture();
    const v = await f.openManage(SAMPLE);
    v.rows[1].button.emit('clicked');
    v.rows[2].button.emit('clicked');
    v.apply.action();
    const operation = f.requests.at(-1);
    f.switches.destroy();
    operation.reply(0, '', '');
    await settled();
    assert.equal(f.requests.length, 2);
});

test('rows the user did not touch follow a fresh list and touched rows keep their wanted value', async () => {
    const f = fixture();
    // Another client is still turning Charlie on while Manage opens.
    let v = await f.openManage([state('Alpha', 'on', {primary: true}), state('Bravo', 'on'),
        state('Charlie', 'off')], true);
    assert.equal(v.rows[2].toggle.state, false);
    assert.equal(v.apply.reactive, false);
    f.fireTimer();
    await f.report([state('Alpha', 'on', {primary: true}), state('Bravo', 'on'), state('Charlie', 'on')]);
    v = f.manageView;
    assert.equal(v.rows[2].toggle.state, true);
    assert.equal(v.apply.reactive, false, 'no unrequested step may appear');

    v.rows[1].button.emit('clicked');
    assert.equal(v.apply.reactive, true);
    f.switches._loadList();
    await f.report([state('Alpha', 'on', {primary: true}), state('Bravo', 'on'), state('Charlie', 'off')]);
    v = f.manageView;
    assert.deepEqual(plainJson(v.rows.map(row => row.toggle.state)), [true, false, false]);
    v.apply.action();
    assert.deepEqual(f.requests.at(-1).argv.slice(-3), ['off', '--', 'Bravo']);
});

test('Cancel discards edits made earlier', async () => {
    const f = fixture();
    let v = await f.openManage(SAMPLE);
    v.rows[1].button.emit('clicked');
    v.close.action();
    f.manage.emit('activate');
    await f.report(SAMPLE);
    v = f.manageView;
    assert.equal(v.rows[1].toggle.state, true);
    assert.equal(v.apply.reactive, false);
});

test('an error summary survives Close and the warning icon stays until it is shown', async () => {
    const f = fixture();
    const v = await f.openManage(SAMPLE);
    v.rows[1].button.emit('clicked');
    v.apply.action();
    v.close.action();
    f.requests[1].reply(1, '', 'boom');
    await settled();
    await f.report([...SAMPLE.slice(0, 2), state('Charlie', 'off')]);
    assert.equal(f.icon.visible, true);
    assert.equal(f.icon.icon_name, 'dialog-warning-symbolic');
    assert.match(f.button.accessible_name, /Could not turn off Bravo/);
    f.manage.emit('activate');
    assert.match(f.manageView.message.text, /Could not turn off Bravo\. boom/);
    assert.equal(f.icon.visible, false);
    await f.report(SAMPLE);
    assert.match(f.manageView.message.text, /boom/);
    f.dialog.buttons[0].action();
    f.manage.emit('activate');
    assert.match(f.manageView.message.text, /boom/);
    await f.report(SAMPLE);
    f.manageView.rows[1].button.emit('clicked');
    f.manageView.apply.action();
    assert.equal(f.manageView.message.text, '');
});

test('a busy backend is polled without the dialog, for a bounded time', async () => {
    const f = fixture();
    f.manage.emit('activate');
    await f.report(SAMPLE, true);
    f.dialog.buttons[0].action();
    assert.equal(f.dialog.isOpen, false);
    assert.equal(f.icon.icon_name, 'content-loading-symbolic');
    assert.equal(f.timers.size, 1);
    f.fireTimer();
    await f.report(SAMPLE, true);
    assert.equal(f.timers.size, 1);
    f.fireTimer();
    await f.report(SAMPLE, false);
    assert.equal(f.icon.visible, false);
    assert.equal(f.timers.size, 0);

    f.manage.emit('activate');
    await f.report(SAMPLE, true);
    f.clock.us += 11 * 60 * 1000000;
    f.fireTimer();
    await f.report(SAMPLE, true);
    assert.equal(f.timers.size, 0);
    assert.equal(f.icon.icon_name, 'dialog-warning-symbolic');
    assert.match(f.button.accessible_name, /busy for over 10 minutes/);

    f.manage.emit('activate');
    await f.report(SAMPLE, true);
    assert.equal(f.timers.size, 1);
    f.switches.destroy();
    assert.equal(f.timers.size, 0);
});

test('the primary workspace is locked on only while it is on and never changes on its own', async () => {
    const f = fixture();
    let v = await f.openManage([state('Alpha', 'off', {primary: true}), state('Bravo', 'on')]);
    assert.equal(v.rows[0].toggle.state, false);
    assert.equal(v.rows[0].button.reactive, true);
    assert.equal(v.apply.reactive, false);
    v.rows[0].button.emit('clicked');
    assert.equal(v.rows[0].toggle.state, true);
    v.apply.action();
    assert.deepEqual(f.requests.at(-1).argv.slice(-3), ['on', '--', 'Alpha']);
    f.requests.at(-1).reply(0, '', '');
    await settled();
    await f.report([state('Alpha', 'on', {primary: true}), state('Bravo', 'on')]);
    v = f.manageView;
    assert.equal(v.rows[0].button.reactive, false);

    const partial = fixture();
    v = await partial.openManage([state('Alpha', 'partial', {primary: true, target: 'off'}), state('Bravo', 'on')]);
    assert.equal(v.rows[0].toggle.state, false);
    assert.equal(v.apply.reactive, false);

    // Without a flag the first row is primary only while it is on.
    const rows = f.normalizeWorkspaceList({workspaces: [state('Alpha', 'off'), state('Bravo', 'on')]}).workspaces;
    assert.deepEqual(plainJson(f.workspaceChanges(rows, new Map([['Alpha', false], ['Bravo', false]]))),
        [{target: 'off', name: 'Bravo'}]);
});

test('a locked session pauses the queue before the next step and resumes after unlock', async () => {
    const f = fixture();
    const v = await f.openManage(SAMPLE);
    v.rows[1].button.emit('clicked');
    v.rows[2].button.emit('clicked');
    v.apply.action();
    assert.equal(f.requests.length, 2);
    f.session.isLocked = true;
    f.requests[1].reply(0, '', '');
    await settled();
    assert.equal(f.requests.length, 2);
    assert.match(v.progress.text, /Paused while the screen is locked \(2\/2\)/);
    assert.equal(f.timers.size, 1);
    f.fireTimer();
    await settled();
    assert.equal(f.requests.length, 2);
    f.session.isLocked = false;
    f.fireTimer();
    await settled();
    assert.equal(f.requests.length, 3);
    assert.deepEqual(f.requests[2].argv.slice(-3), ['on', '--', 'Charlie']);
    f.requests[2].reply(0, '', '');
    await settled();
    assert.equal(f.dialog.isOpen, false);
    f.switches.destroy();
});

const lifecycleRow = (id, name, desired = 'active', extra = {}) => ({
    id, name, desired, observed: desired, phase: 'idle', detail: '', windows: 0,
    checkpoint: true, runtime: [], ...extra,
});
const LIFECYCLE_SAMPLE = [
    lifecycleRow('alpha', 'Alpha', 'active', {windows: 3,
        runtime: [{id: 'demo', state: 'running', measured: {populated: true}}]}),
    lifecycleRow('bravo', 'Bravo', 'background'),
    lifecycleRow('charlie', 'Charlie', 'parked', {observed: 'partial', phase: 'parking',
        detail: 'A window remains open', runtime: [{id: 'unverified', state: 'stopped'}]}),
];

async function openLifecycle(f, workspaces = LIFECYCLE_SAMPLE, options = {}) {
    f.manage.emit('activate');
    await f.lifecycleReport(workspaces, options);
    return f.manageView;
}

const receipt = (id, desired, extra = {}) => JSON.stringify({id, desired, observed: desired, phase: 'idle', ...extra});
const profileReceipt = targets => JSON.stringify(Object.fromEntries(Object.entries(targets).map(([id, desired]) =>
    [id, {state: 'verified', desired}])));
const choose = (view, row, state) => view.rows[row].buttons.find(choice => choice.target === state).button.emit('clicked');

test('configured lifecycle startup shows the backend profile and retains native workspace navigation', async () => {
    const f = fixture({legacy: false, panelProfile: true});
    const rows = [lifecycleRow('alpha', 'ALPHA'), lifecycleRow('bravo', 'BRAVO'),
        lifecycleRow('charlie', 'Charlie', 'parked')];
    const profiles = ['alpha-bravo', 'professional', 'alpha'];
    const profileWorkspaces = {'alpha-bravo': ['alpha', 'bravo'], professional: ['alpha', 'bravo'], alpha: ['alpha']};
    assert.equal(f.label, 'Checking profile…');
    assert.equal(f.requests.length, 1);
    await f.lifecycleReport(rows, {profiles, profileWorkspaces, currentProfile: 'alpha-bravo'});
    assert.equal(f.label, 'ALPHA & BRAVO');
    assert.equal(f.button.accessible_name, 'Desktop profile ALPHA & BRAVO');
    f.gnome.active = 1;
    f.manager.emit('active-workspace-changed');
    f.button.menu.setOpen(true);
    assert.equal(f.label, 'ALPHA & BRAVO');
    assert.deepEqual(f.names, ['Alpha', 'Bravo', 'Charlie']);
    assert.equal(f.requests.length, 1);
    assert.equal(f.timers.size, 0, 'idle name and navigation need no polling');

    const named = name => ({get_basename: () => name});
    const monitor = f.profileIO.monitors.find(item => item.path.endsWith('/lifecycle/bravo'));
    monitor.emit('changed', named('.state.json.tmp'), named('state.json'));
    monitor.emit('changed', named('state.json'), null);
    assert.equal(f.timers.size, 1, 'atomic state writes are coalesced');
    f.fireTimer();
    await f.lifecycleReport(rows, {profiles, profileWorkspaces, currentProfile: null, busy: true});
    assert.equal(f.label, 'Updating profile…');
    f.fireTimer();
    await f.lifecycleReport(rows, {profiles, profileWorkspaces, currentProfile: 'professional'});
    assert.equal(f.label, 'Professional');
    assert.equal(f.timers.size, 0);

    const configMonitor = f.profileIO.monitors.find(item => item.path.endsWith('/config/workspace-state'));
    configMonitor.emit('changed', named('lifecycle.toml'), null);
    f.fireTimer();
    await f.lifecycleReport(rows, {profiles, profileWorkspaces, currentProfile: null});
    assert.equal(f.label, 'Custom workspaces');
    const profileMonitor = f.profileIO.monitors.find(item => item.path.endsWith('/workspace-state/lifecycle'));
    profileMonitor.emit('changed', named('profile.json'), null);
    f.fireTimer();
    await f.lifecycleReport(rows, {profiles, profileWorkspaces, currentProfile: 'alpha-bravo'});
    assert.equal(f.label, 'ALPHA & BRAVO');
    monitor.emit('changed', named('state.json'), null);
    f.fireTimer();
    f.requests.at(-1).fail();
    await settled();
    assert.equal(f.label, 'Profile unavailable');
    for (const watcher of f.profileIO.monitors.filter(item => !item.cancelled))
        assert.equal(watcher.handlerCount, 1);
    f.switches.destroy();
    assert.ok(f.profileIO.monitors.every(item => item.cancelled && item.handlerCount === 0));
    assert.equal(f.timers.size, 0);
});

test('unsettled or older lifecycle reports cannot claim a custom or named profile', async () => {
    const f = fixture({legacy: false, panelProfile: true});
    await f.lifecycleReport(LIFECYCLE_SAMPLE, {currentProfile: null});
    assert.equal(f.label, 'Profile unconfirmed');
    f.switches._loadList();
    await f.lifecycleReport(LIFECYCLE_SAMPLE.map(row => lifecycleRow(row.id, row.name, row.desired)));
    assert.equal(f.label, 'Profile unconfirmed');
    f.switches.destroy();
});

test('passive checkpoint changes do not rebuild an open Manage view and refresh after closing', async () => {
    const f = fixture({legacy: false, panelProfile: true});
    const rows = LIFECYCLE_SAMPLE.map(row => lifecycleRow(row.id, row.name, row.desired));
    await f.lifecycleReport(rows, {currentProfile: 'professional'});
    const view = await openLifecycle(f, rows, {currentProfile: 'professional'});
    view.m.profileControls.find(item => item.id === null).button.emit('clicked');
    const monitor = f.profileIO.monitors.find(item => item.path.endsWith('/lifecycle/alpha'));
    const stateFile = {get_basename: () => 'state.json'};
    const slider = view.rows[0].slider;
    slider._dragging = true;
    const requests = f.requests.length;
    monitor.emit('changed', stateFile, null);
    assert.equal(f.timers.size, 0);
    assert.equal(f.requests.length, requests);
    assert.equal(slider._dragging, true);
    view.close.action();
    assert.equal(f.timers.size, 1);
    f.fireTimer();
    monitor.emit('changed', stateFile, null);
    await f.lifecycleReport(rows, {currentProfile: null});
    assert.equal(f.timers.size, 1, 'a change during an in-flight read requires another observation');
    f.fireTimer();
    await f.lifecycleReport(rows, {currentProfile: 'gaming'});
    assert.equal(f.label, 'Gaming');
    assert.equal(f.timers.size, 0);
    f.switches.destroy();
});

test('native workspace sliders expose exactly three stops and synchronized clickable labels', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    assert.deepEqual(plainJson(v.rows.map(({slider}) => slider.value)), [0, .5, 1]);
    const {slider, buttons} = v.rows[0];
    assert.ok(slider instanceof NativeSlider);
    assert.match(slider.accessible_name, /Alpha: Active/);
    assert.match(slider.get_accessible().accessible_description, /Apply submits changes/);
    assert.equal(slider._getMinimumIncrement(), .5);
    slider.startDrag(.19);
    assert.equal(slider.value, 0);
    slider.value = .29;
    assert.equal(slider.value, .5);
    slider.value = .97;
    assert.equal(slider.value, 1);
    assert.equal(f.switches._desired.get('alpha'), 'active', 'drag must only stage the final stop');
    assert.equal(v.apply.reactive, false);
    assert.equal(f.requests.length, 1);
    slider._endDragging();
    assert.equal(f.switches._desired.get('alpha'), 'parked');
    assert.match(slider.accessible_name, /Alpha: Parked/);
    assert.match(buttons[2].button.accessible_name, /Parked, selected/);
    assert.match(buttons[2].button.style_class, /workspace-manage-slider-label/);
    assert.equal(f.requests.length, 1);
    assert.equal(v.apply.reactive, true);
    choose(v, 0, 'background');
    assert.equal(slider.value, .5);
    choose(v, 0, 'active');
    assert.equal(slider.value, 0);
    assert.equal(v.apply.reactive, false);
});

test('slider keyboard and ATK writes step discretely and support explicit same-state retry', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    const alpha = v.rows[0].slider;
    const charlie = v.rows[2].slider;
    const press = (slider, key) => slider.vfunc_key_press_event({get_key_symbol: () => key});
    for (const [key, value] of [[f.keys.KEY_Right, .5], [f.keys.KEY_Right, 1],
        [f.keys.KEY_Right, 1], [f.keys.KEY_Left, .5], [f.keys.KEY_Home, 0],
        [f.keys.KEY_End, 1], [f.keys.KEY_Down, .5], [f.keys.KEY_Up, 1]]) {
        assert.equal(press(alpha, key), f.keys.EVENT_STOP);
        assert.equal(alpha.value, value);
    }
    alpha.textDirection = 'rtl';
    press(alpha, f.keys.KEY_Right);
    assert.equal(alpha.value, .5);
    alpha._setCurrentValue(null, .14);
    assert.equal(alpha.value, 0);
    assert.equal(f.switches._desired.get('alpha'), 'active');
    assert.equal(v.apply.reactive, false);
    // Boundary arrows are no-ops; explicit Space queues the incomplete state.
    press(charlie, f.keys.KEY_Right);
    assert.equal(v.apply.reactive, false);
    press(charlie, f.keys.KEY_space);
    assert.equal(v.apply.reactive, true);
    assert.match(charlie.accessible_name, /Parked \(retry queued\)/);
    press(charlie, f.keys.KEY_KP_Enter);
    assert.equal(charlie.vfunc_key_release_event({get_key_symbol: () => f.keys.KEY_KP_Enter}), f.keys.EVENT_STOP);
    assert.equal(v.apply.reactive, false);
    assert.equal(f.requests.length, 1);
    assert.equal(charlie.vfunc_scroll_event({}), f.keys.EVENT_PROPAGATE);
});

test('partial same-stop click retries, round-trip drag and discarded gesture do not', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    const slider = v.rows[2].slider;
    slider.startDrag(.95);
    slider._endDragging();
    assert.equal(v.apply.reactive, true);
    slider.startDrag(.95);
    slider._endDragging();
    assert.equal(v.apply.reactive, false);
    slider.startDrag(.45);
    slider.value = .95;
    slider._endDragging();
    assert.equal(v.apply.reactive, false);
    slider.startDrag(.45);
    slider.emit('destroy');
    assert.equal(v.apply.reactive, false);
    assert.equal(f.requests.length, 1);
});

test('keyboard same-stop selection waits for drag end, and hiding cancels the gesture', async () => {
    const f = fixture({legacy: false});
    let v = await openLifecycle(f);
    let slider = v.rows[2].slider;
    slider.startDrag(.95);
    assert.equal(slider.vfunc_key_press_event({get_key_symbol: () => f.keys.KEY_space}), f.keys.EVENT_STOP);
    assert.equal(v.apply.reactive, false);
    slider._endDragging();
    assert.equal(v.apply.reactive, true);
    choose(v, 2, 'parked');
    slider.startDrag(.45);
    v.close.action();
    assert.equal(slider._dragging, false);
    assert.equal(slider.value, 1);
    assert.equal(f.switches._touched.size, 0);
    slider._endDragging();
    assert.equal(f.requests.length, 1);
    v = await openLifecycle(f);
    slider = v.rows[0].slider;
    slider.startDrag(.45);
    v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    assert.equal(slider._dragging, false);
    assert.equal(slider.value, 0);
    assert.equal(v.rows[0].choices.visible, false);
    v.m.profileControls.find(item => item.id === null).button.emit('clicked');
    slider.startDrag(.45);
    f.switches._backendBusy = true;
    f.switches._syncAll();
    assert.equal(slider._dragging, false);
    assert.equal(slider.value, 0);
    assert.equal(v.apply.reactive, false);
    assert.equal(f.switches._touched.size, 0);
});

test('slider does not submit any of the six directed transitions before Apply', async () => {
    const states = ['active', 'background', 'parked'];
    for (const [fromIndex, from] of states.entries()) {
        for (const [toIndex, to] of states.entries()) {
            if (from === to)
                continue;
            const f = fixture({legacy: false});
            const v = await openLifecycle(f, [lifecycleRow('alpha', 'Alpha', from), lifecycleRow('bravo', 'Bravo')]);
            const slider = v.rows[0].slider;
            assert.equal(slider.value, fromIndex / 2);
            slider.startDrag(toIndex / 2);
            slider._endDragging();
            assert.equal(f.requests.length, 1);
            assert.equal(v.apply.reactive, true);
            v.apply.action();
            assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'alpha', to]);
        }
    }
});

test('enabled lifecycle rows show only workspace names and explicit state choices', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    assert.deepEqual(f.requests[0].argv.slice(-3), ['lifecycle', 'list', '--json']);
    assert.equal(v.apply.reactive, false, 'partial rows must not implicitly activate or park');
    assert.deepEqual(v.m.rows.children.map(row => row.children.map(child => child.text)),
        [['Alpha', undefined], ['Bravo', undefined], ['Charlie', undefined]]);
    assert.ok(v.m.rows.children.every((row, index) => row.children[1] === v.rows[index].choices));
    choose(v, 0, 'parked');
    choose(v, 1, 'active');
    assert.equal(f.requests.length, 1);
    assert.equal(v.apply.reactive, true);
    v.apply.action();
    assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'alpha', 'parked']);
    assert.match(v.progress.text, /Setting Alpha to Parked/);
    assert.equal(v.rows[1].buttons[0].button.reactive, false);
    f.requests.at(-1).reply(3, '', 'Shared process still active');
    await settled();
    assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'bravo', 'active']);
    f.requests.at(-1).reply(0, receipt('bravo', 'active'), '');
    await settled();
    assert.equal(v.m.dialog.isOpen, true);
    assert.match(v.message.text, /Setting Alpha to Parked was incomplete.*Shared process still active/);
    assert.deepEqual(f.requests.at(-1).argv.slice(-3), ['lifecycle', 'list', '--json']);
    await f.lifecycleReport([lifecycleRow('alpha', 'Alpha', 'parked', {observed: 'partial'}),
        lifecycleRow('bravo', 'Bravo', 'active'), LIFECYCLE_SAMPLE[2]]);
    assert.match(f.manageView.message.text, /Setting Alpha to Parked was incomplete.*Shared process still active/);
    assert.equal(f.dialog.isOpen, true);
    assert.equal(f.manageView.rows[1].workspace.observed, 'active');
    assert.deepEqual(f.manageView.m.rows.children[1].children.map(child => child.text), ['Bravo', undefined]);
    assert.equal(f.manageView.apply.reactive, false);
    assert.deepEqual(f.gnome.names, ['Alpha', 'Bravo', 'Charlie']);
});

test('a failed lifecycle step reports the final wsctl error, not provider progress', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    choose(v, 0, 'parked');
    v.apply.action();
    assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'alpha', 'parked']);
    const progress = Array.from({length: 6}, (_, index) => `App ${index}: no saved windows selected; not launching`);
    f.requests.at(-1).reply(2, '', [...progress, 'wsctl: restore alpha social-apps window-2 verified 9.1s',
        'wsctl: Workspace contains unmatched or missing windows', ''].join('\n'));
    await settled();
    assert.match(v.message.text, /Could not set Alpha to Parked\. Workspace contains unmatched or missing windows/);
    assert.doesNotMatch(v.message.text, /not launching|wsctl:/);
});

test('lifecycle partial retry must be explicit and busy disables individual/profile actions', async () => {
    const f = fixture({legacy: false});
    let v = await openLifecycle(f, LIFECYCLE_SAMPLE, {busy: true});
    choose(v, 2, 'parked');
    const gaming = v.m.profileControls.find(item => item.id === 'gaming').button;
    gaming.emit('clicked');
    v.apply.action();
    assert.equal(f.requests.length, 1);
    assert.ok(v.m.profileControls.every(({button}) => !button.reactive && !button.can_focus));
    assert.ok(v.rows.every(({choices, slider, buttons}) => choices.visible && !slider.reactive && !slider.can_focus && buttons.every(({button}) => !button.reactive)));
    assert.equal(v.m.profileControls.find(item => item.id === null).button.accessible_name, 'Custom workspaces, selected');
    f.fireTimer();
    await f.lifecycleReport(LIFECYCLE_SAMPLE);
    v = f.manageView;
    assert.equal(v.apply.reactive, false);
    choose(v, 2, 'parked');
    assert.equal(v.apply.reactive, true);
    v.apply.action();
    assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'charlie', 'parked']);
});

test('desktop profile is applied as one backend operation and individual edits are cleared', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    assert.deepEqual(plainJson(v.m.profileControls.map(({id, button}) => [id, button.label])),
        [['professional', 'professional'], ['gaming', 'gaming'], [null, 'Custom workspaces']]);
    const [professional, gaming, custom] = v.m.profileControls.map(item => item.button);
    assert.equal(custom.accessible_name, 'Custom workspaces, selected');
    assert.ok(v.rows.every(({choices}) => choices.visible));
    choose(v, 1, 'parked');
    professional.emit('clicked');
    assert.ok(v.rows.every(({choices, slider, buttons}) => !choices.visible && !slider.reactive && !slider.can_focus &&
        buttons.every(({button}) => !button.reactive && !button.can_focus)));
    assert.equal(v.apply.reactive, true);
    assert.equal(f.requests.length, 1);
    assert.equal(professional.accessible_name, 'Select desktop profile professional, selected');
    gaming.emit('clicked');
    assert.match(gaming.style_class, /workspace-manage-chosen/);
    assert.equal(gaming.accessible_name, 'Select desktop profile gaming, selected');
    assert.equal(custom.accessible_name, 'Custom workspaces');
    assert.ok(v.rows.every(({choices}) => !choices.visible));
    assert.deepEqual(v.m.rows.children.map(row => row.children.filter(child => child.visible !== false).map(child => child.text)),
        [['Alpha'], ['Bravo'], ['Charlie']]);
    choose(v, 1, 'active'); // a hidden choice cannot queue an individual action
    v.rows[1].slider.value = 1;
    assert.equal(v.rows[1].slider.value, .5);
    assert.equal(f.switches._desired.get('bravo'), 'background');
    custom.emit('clicked');
    assert.equal(custom.accessible_name, 'Custom workspaces, selected');
    assert.equal(v.apply.reactive, false, 'individual edits were discarded');
    assert.ok(v.rows.every(({choices, slider, buttons}) => choices.visible && slider.reactive && slider.can_focus &&
        buttons.every(({button}) => button.reactive && button.can_focus)));
    assert.match(v.rows[1].buttons.find(({target}) => target === 'background').button.accessible_name, /Background, selected/);
    gaming.emit('clicked');
    v.apply.action();
    assert.deepEqual(f.requests.at(-1).argv.slice(-3), ['lifecycle', 'profile', 'gaming']);
    assert.match(v.progress.text, /Applying desktop profile gaming/);
    assert.equal(custom.reactive, false);
    assert.ok(v.rows.every(({choices}) => !choices.visible));
    f.requests.at(-1).reply(3, '', 'Some workspaces were not changed');
    await settled();
    assert.match(v.message.text, /Some workspaces were not changed/);
    await f.lifecycleReport(LIFECYCLE_SAMPLE);
    assert.equal(f.manageView.apply.reactive, false);
    assert.ok(f.manageView.rows.every(({choices}) => !choices.visible));
    assert.equal(f.manageView.m.profileControls.find(item => item.id === 'gaming').button.accessible_name,
        'Select desktop profile gaming, selected');
    assert.equal(f.dialog.isOpen, true);
    assert.match(f.manageView.message.text, /Some workspaces were not changed/);
});

test('named profile lists exactly ordered member names and restores all rows in Custom', async () => {
    const f = fixture({legacy: false});
    const members = {professional: ['charlie', 'alpha'], gaming: ['bravo']};
    const v = await openLifecycle(f, LIFECYCLE_SAMPLE, {profileWorkspaces: members});
    const names = () => v.m.profileMembers.children.map(label => label.text);
    const profile = id => v.m.profileControls.find(item => item.id === id).button;
    assert.equal(v.m.rows.visible, true);
    assert.equal(v.m.profileMembers.visible, false);
    v.m.scroll.vadjustment = {value: 50};
    profile('professional').emit('clicked');
    assert.equal(v.m.scroll.vadjustment.value, 0);
    assert.equal(v.m.rows.visible, false);
    assert.equal(v.m.profileMembers.visible, true);
    assert.deepEqual(plainJson(names()), ['Charlie', 'Alpha']);
    profile('gaming').emit('clicked');
    assert.deepEqual(plainJson(names()), ['Bravo']);
    assert.ok(v.rows.every(({choices}) => !choices.visible));
    assert.equal(f.requests.length, 1);
    profile(null).emit('clicked');
    assert.equal(v.m.rows.visible, true);
    assert.equal(v.m.profileMembers.visible, false);
    assert.ok(v.rows.every(({choices}) => choices.visible));
    assert.equal(v.apply.reactive, false);
});

test('profile member selection persists while applying and through a failed refresh until explicitly reselected', async () => {
    const f = fixture({legacy: false});
    const membership = {professional: ['alpha'], gaming: ['bravo', 'charlie']};
    const v = await openLifecycle(f, LIFECYCLE_SAMPLE, {profileWorkspaces: membership});
    v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    v.apply.action();
    assert.equal(v.m.rows.visible, false);
    assert.deepEqual(plainJson(v.m.profileMembers.children.map(label => label.text)), ['Bravo', 'Charlie']);
    assert.equal(v.apply.reactive, false);
    f.requests.at(-1).reply(3, '', 'Synthetic profile failure');
    await settled();
    await f.lifecycleReport(LIFECYCLE_SAMPLE, {profileWorkspaces: {...membership, gaming: ['charlie']}});
    const refreshed = f.manageView;
    assert.equal(refreshed.m.rows.visible, false);
    assert.deepEqual(plainJson(refreshed.m.profileMembers.children.map(label => label.text)), ['Charlie']);
    assert.equal(refreshed.m.profileControls.find(item => item.id === 'gaming').button.accessible_name,
        'Select desktop profile gaming, selected');
    assert.equal(refreshed.apply.reactive, false);
    refreshed.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    assert.equal(refreshed.apply.reactive, true);
});

test('older backend with no profile membership keeps named Apply available without showing guessed names', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    assert.equal(v.m.rows.visible, false);
    assert.equal(v.m.profileMembers.visible, false);
    assert.equal(v.m.profileMembers.children.length, 0);
    assert.match(v.message.text, /membership is unavailable/);
    assert.equal(v.apply.reactive, true);
    v.apply.action();
    assert.deepEqual(f.requests.at(-1).argv.slice(-3), ['lifecycle', 'profile', 'gaming']);
});

test('Manage and Apply dismiss Overview before any profile mutation', async () => {
    const f = fixture({legacy: false});
    f.overview.visible = true;
    const v = await openLifecycle(f);
    assert.equal(f.overview.visible, false);
    f.overview.visible = true;
    f.overview.deferHide = true;
    v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    v.apply.action();
    assert.equal(f.overview.visible, true);
    assert.equal(v.apply.reactive, false);
    assert.match(v.progress.text, /Waiting for Overview to close/);
    v.apply.action();
    assert.equal(f.requests.length, 1);
    f.overview.completeHide();
    await settled();
    assert.equal(f.overview.visible, false);
    assert.deepEqual(f.requests.at(-1).argv.slice(-3), ['lifecycle', 'profile', 'gaming']);
    assert.equal(f.overview.handlerCount, 0);
    assert.equal(f.timers.size, 0);
});

test('Overview timeout or cancelling an unsubmitted Apply never invokes the profile', async () => {
    for (const stop of ['timeout', 'close', 'destroy-dialog', 'destroy-extension']) {
        const f = fixture({legacy: false});
        const v = await openLifecycle(f);
        v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
        f.overview.visible = true;
        f.overview.deferHide = true;
        v.apply.action();
        assert.equal(f.requests.length, 1);
        assert.equal(v.close.label, 'Cancel');
        assert.equal(f.overview.handlerCount, 1);
        if (stop === 'timeout')
            f.fireTimer();
        else if (stop === 'close')
            v.close.action();
        else if (stop === 'destroy-dialog')
            f.dialog.destroy();
        else
            f.switches.destroy();
        await settled();
        f.overview.completeHide();
        await settled();
        assert.equal(f.requests.filter(request => request.argv.includes('profile')).length, 0);
        assert.equal(f.overview.handlerCount, 0);
        assert.equal(f.timers.size, 0);
        if (stop === 'timeout')
            assert.match(v.message.text, /Overview did not close/);
    }
});

test('failed post-profile list preserves last known members and disables every action until refresh', async () => {
    const f = fixture({legacy: false});
    const profileWorkspaces = {professional: ['alpha'], gaming: ['bravo', 'charlie']};
    const v = await openLifecycle(f, LIFECYCLE_SAMPLE, {profileWorkspaces});
    v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    v.apply.action();
    f.requests.at(-1).reply(3, '', 'Synthetic profile failure');
    await settled();
    f.requests.at(-1).reply(2, '', 'Synthetic list unavailable');
    await settled();
    const stale = f.manageView;
    assert.equal(stale.m.rows.visible, false);
    assert.deepEqual(plainJson(stale.m.profileMembers.children.map(label => label.text)), ['Bravo', 'Charlie']);
    assert.match(stale.message.text, /Synthetic list unavailable.*last known/);
    assert.ok(stale.m.profileControls.every(({button}) => !button.reactive));
    assert.equal(stale.apply.reactive, false);
    const count = f.requests.length;
    stale.apply.action();
    assert.equal(f.requests.length, count);
    stale.close.action();
    const refreshed = await openLifecycle(f, LIFECYCLE_SAMPLE, {profileWorkspaces: {...profileWorkspaces, gaming: ['alpha']}});
    assert.deepEqual(plainJson(refreshed.m.profileMembers.children.map(label => label.text)), ['Alpha']);
    assert.equal(refreshed.m.profileControls.find(item => item.id === 'gaming').button.reactive, true);
    assert.equal(refreshed.apply.reactive, false);
    refreshed.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    assert.equal(refreshed.apply.reactive, true);
});

test('workspace choices stay visible when no desktop profiles are configured', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f, LIFECYCLE_SAMPLE, {profiles: []});
    assert.equal(v.m.profileRows.visible, false);
    assert.ok(v.rows.every(({choices}) => choices.visible));
    choose(v, 0, 'background');
    v.apply.action();
    assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'alpha', 'background']);
});

test('disabled lifecycle falls back to legacy; enabled malformed or failed list never does', async () => {
    const f = fixture({legacy: false});
    f.manage.emit('activate');
    await f.lifecycleReport([], {enabled: false});
    assert.deepEqual(f.requests.at(-1).argv.slice(-3), ['workspace', 'list', '--json']);
    await f.report(SAMPLE);
    assert.equal(f.manageView.rows[1].toggle.state, true);
    assert.equal(f.manageView.m.profileRows.visible, false);

    const baseline = {version: 1, enabled: true, busy: false, profiles: [], workspaces: LIFECYCLE_SAMPLE};
    for (const bad of [
        ...[
            {...baseline, version: 2},
            {...baseline, workspaces: [lifecycleRow('--unsafe', 'Alpha')]},
            {...baseline, enabled: false, workspaces: [lifecycleRow('--unsafe', 'Alpha')]},
            {...baseline, workspaces: [LIFECYCLE_SAMPLE[0], lifecycleRow('alpha', 'Duplicate')]},
            {...baseline, workspaces: [LIFECYCLE_SAMPLE[0], lifecycleRow('delta', 'ALPHA')]},
            {...baseline, profiles: ['gaming', 'gaming']},
            {...baseline, profiles: ['--unsafe']},
            {...baseline, compact_workspaces: null},
            {...baseline, compact_workspaces: 'false'},
            {...baseline, compact_workspaces: 1},
            {...baseline, profile_workspaces: null},
            {...baseline, profile_workspaces: []},
            {...baseline, profiles: ['gaming'], profile_workspaces: {}},
            {...baseline, profiles: ['gaming'], profile_workspaces: {gaming: ['alpha'], extra: []}},
            {...baseline, profiles: ['gaming'], profile_workspaces: {wrong: ['alpha']}},
            {...baseline, profiles: ['gaming'], profile_workspaces: {gaming: ['alpha', 'alpha']}},
            {...baseline, profiles: ['gaming'], profile_workspaces: {gaming: ['unknown']}},
            {...baseline, profiles: ['gaming'], profile_workspaces: {gaming: 'alpha'}},
        ].map(report => ({code: 0, output: JSON.stringify(report)})),
        {code: 2, output: '', stderr: 'cannot read lifecycle configuration: corrupt TOML'},
    ]) {
        const g = fixture({legacy: false});
        g.manage.emit('activate');
        g.requests[0].reply(bad.code, bad.output, bad.stderr ?? '');
        await settled();
        assert.equal(g.requests.length, 1);
        assert.equal(g.manageView.apply.reactive, false);
        assert.equal(g.manageView.rows.length, 0);
    }
});

test('unknown lifecycle desired state cannot launch a transition', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f, [lifecycleRow('alpha', 'Alpha', 'unknown', {checkpoint: false,
        detail: 'Invalid checkpoint', windows: undefined})]);
    choose(v, 0, 'active');
    v.apply.action();
    assert.equal(f.requests.length, 1);
    assert.equal(v.rows[0].buttons[0].button.reactive, false);
    assert.equal(v.rows[0].choices.visible, false);
    assert.equal(v.rows[0].slider.reactive, false);
    assert.equal(v.rows[0].workspace.desired, 'unknown');
    assert.deepEqual(v.m.rows.children[0].children.filter(child => child.visible !== false).map(child => child.text), ['Alpha']);
});

test('destroyed dialog discards in-flight lifecycle read, and old replies cannot replace new rows', async () => {
    const f = fixture({legacy: false});
    f.manage.emit('activate');
    const old = f.requests[0];
    f.dialog.destroy();
    assert.equal(old.cancellable.cancelled, true);
    f.manage.emit('activate');
    const fresh = f.requests[1];
    old.reply(0, JSON.stringify({version: 1, enabled: false, busy: false, profiles: [], workspaces: []}), '');
    await settled();
    assert.equal(f.requests.length, 2, 'cancelled probe must not start a fallback');
    fresh.reply(0, JSON.stringify({version: 1, enabled: true, busy: false, profiles: [], workspaces: LIFECYCLE_SAMPLE}), '');
    await settled();
    assert.equal(f.manageView.rows.length, 3);
});

test('destroying a dialog during lifecycle Apply leaves accepted work but skips unsubmitted choices', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    choose(v, 0, 'parked');
    choose(v, 1, 'active');
    v.apply.action();
    const accepted = f.requests.at(-1);
    assert.deepEqual(accepted.argv.slice(-4), ['lifecycle', 'set', 'alpha', 'parked']);
    f.dialog.destroy();
    assert.equal(accepted.cancellable, null);
    accepted.reply(0, receipt('alpha', 'parked'), '');
    await settled();
    assert.deepEqual(f.requests.at(-1).argv.slice(-3), ['lifecycle', 'list', '--json']);
    assert.equal(f.requests.filter(request => request.argv[6] === 'set').length, 1);
    assert.match(f.button.accessible_name, /Remaining workspace choices were not submitted/);
});

test('lifecycle successful exit does not close until a fresh report confirms the requested state', async () => {
    const f = fixture({legacy: false});
    let v = await openLifecycle(f);
    choose(v, 0, 'background');
    v.apply.action();
    f.requests.at(-1).reply(0, receipt('alpha', 'background'), '');
    await settled();
    assert.equal(f.dialog.isOpen, true, 'wait for the authoritative list');
    await f.lifecycleReport(LIFECYCLE_SAMPLE);
    v = f.manageView;
    assert.equal(f.dialog.isOpen, true);
    assert.match(v.message.text, /did not confirm the requested states/);
    choose(v, 0, 'background');
    v.apply.action();
    f.requests.at(-1).reply(0, receipt('alpha', 'background'), '');
    await settled();
    await f.lifecycleReport([lifecycleRow('alpha', 'Alpha', 'background'), ...LIFECYCLE_SAMPLE.slice(1)]);
    assert.equal(f.dialog.isOpen, false);
});

test('partial row choices can be cancelled and queued retries are visibly distinct', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    const parked = v.rows[2].buttons.find(choice => choice.target === 'parked').button;
    choose(v, 2, 'active');
    choose(v, 2, 'parked');
    assert.equal(v.apply.reactive, false);
    assert.equal(parked.label, 'Parked');
    choose(v, 2, 'parked');
    assert.equal(v.apply.reactive, true);
    assert.match(parked.label, /retry queued/);
    assert.match(parked.accessible_name, /retry queued/);
    choose(v, 2, 'parked');
    assert.equal(v.apply.reactive, false);
    choose(v, 0, 'background');
    v.apply.action();
    f.requests.at(-1).reply(0, receipt('alpha', 'background'), '');
    await settled();
    assert.equal(f.requests.filter(request => request.argv.includes('set')).length, 1);
});

test('park operations precede activations and have no UI-imposed execution deadline', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    choose(v, 1, 'active');
    choose(v, 2, 'parked');
    v.apply.action();
    const first = f.requests.at(-1);
    assert.deepEqual(first.argv.slice(-4), ['lifecycle', 'set', 'charlie', 'parked']);
    assert.equal(first.argv[3], '0s');
    first.reply(0, receipt('charlie', 'parked'), '');
    await settled();
    assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'bravo', 'active']);
});

test('Custom Apply activates an absent replacement before parking the last live slot', async () => {
    for (const target of ['active', 'background']) {
        const f = fixture({legacy: false, names: ['Alpha', 'Charlie']});
        const v = await openLifecycle(f, [lifecycleRow('alpha', 'Alpha'), lifecycleRow('bravo', 'Bravo', 'parked')]);
        choose(v, 0, 'parked');
        choose(v, 1, target);
        // Physical availability can change after list and edit; Apply reads it live.
        f.setWorkspaces(['Alpha']);
        assert.equal(f.requests.length, 1);
        assert.equal(v.apply.reactive, true);
        v.apply.action();
        assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'bravo', target]);
        f.setWorkspaces(['Alpha', 'Bravo']);
        f.requests.at(-1).reply(0, receipt('bravo', target), '');
        await settled();
        assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'alpha', 'parked']);
        f.setWorkspaces(['Bravo']);
        f.requests.at(-1).reply(0, receipt('alpha', 'parked'), '');
        await settled();
        await f.lifecycleReport([lifecycleRow('alpha', 'Alpha', 'parked'), lifecycleRow('bravo', 'Bravo', target)]);
        assert.equal(f.dialog.isOpen, false);
    }
});

test('compact Custom Apply never parks the last logical workspace or all live slots without a replacement', async () => {
    for (const {names, bravo, message} of [
        {names: ['Alpha'], bravo: 'parked', message: /Keep at least one workspace/},
        {names: ['Alpha', 'Bravo'], bravo: 'parked', message: /Keep at least one workspace/},
        {names: ['Alpha', 'Unmanaged'], bravo: 'unknown', message: /Keep at least one workspace/},
        {names: ['Alpha'], bravo: 'active', message: /Choose an Active or Background replacement/},
        {names: ['Alpha', 'alpha'], bravo: 'active', message: /Could not verify current GNOME workspaces/},
        {names: [], bravo: 'active', message: /Could not verify current GNOME workspaces/},
    ]) {
        const f = fixture({legacy: false});
        const v = await openLifecycle(f, [lifecycleRow('alpha', 'Alpha'), lifecycleRow('bravo', 'Bravo', bravo)]);
        f.setWorkspaces(names);
        choose(v, 0, 'parked');
        assert.equal(v.apply.reactive, false);
        assert.match(v.message.text, message);
        v.apply.action();
        assert.equal(f.requests.length, 1);
    }
});

test('permanent slot mode and older reports allow parking every logical workspace', async () => {
    for (const compactWorkspaces of [false, null]) {
        const f = fixture({legacy: false, names: ['Alpha', 'Bravo']});
        const rows = [lifecycleRow('alpha', 'Alpha'), lifecycleRow('bravo', 'Bravo', 'background')];
        const v = await openLifecycle(f, rows, {compactWorkspaces});
        choose(v, 0, 'parked');
        choose(v, 1, 'parked');
        assert.equal(v.apply.reactive, true);
        v.apply.action();
        assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'alpha', 'parked']);
        f.requests.at(-1).reply(0, receipt('alpha', 'parked'), '');
        await settled();
        assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'bravo', 'parked']);
        f.requests.at(-1).reply(0, receipt('bravo', 'parked'), '');
        await settled();
        await f.lifecycleReport(rows.map(row => lifecycleRow(row.id, row.name, 'parked')), {compactWorkspaces});
        assert.equal(f.dialog.isOpen, false);
        assert.deepEqual(f.gnome.names, ['Alpha', 'Bravo']);
    }
});

test('refreshed report changes compact slot planning without discarding explicit choices', async () => {
    const f = fixture({legacy: false, names: ['Alpha']});
    const rows = [lifecycleRow('alpha', 'Alpha')];
    let v = await openLifecycle(f, rows);
    choose(v, 0, 'parked');
    assert.equal(v.apply.reactive, false);
    const pending = f.switches._loadList();
    await f.lifecycleReport(rows, {compactWorkspaces: null});
    await pending;
    v = f.manageView;
    assert.equal(v.apply.reactive, true);
    assert.equal(f.switches._desired.get('alpha'), 'parked');
    v.apply.action();
    assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'alpha', 'parked']);
});

test('a retained physical slot preserves park-first ordering', async () => {
    const f = fixture({legacy: false, names: ['Alpha', 'Bravo']});
    const v = await openLifecycle(f, [lifecycleRow('alpha', 'Alpha'), lifecycleRow('bravo', 'Bravo'),
        lifecycleRow('charlie', 'Charlie', 'parked')]);
    choose(v, 0, 'parked');
    choose(v, 2, 'active');
    v.apply.action();
    assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'alpha', 'parked']);
});

test('an incomplete or physically absent replacement leaves departing workspaces untouched', async () => {
    for (const code of [0, 3]) {
        const f = fixture({legacy: false, names: ['Alpha']});
        const rows = [lifecycleRow('alpha', 'Alpha'), lifecycleRow('bravo', 'Bravo', 'parked')];
        const v = await openLifecycle(f, rows);
        choose(v, 0, 'parked');
        choose(v, 1, 'active');
        v.apply.action();
        assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'bravo', 'active']);
        if (code === 3)
            f.setWorkspaces(['Alpha', 'Bravo']); // a partial transition may have created a slot
        f.requests.at(-1).reply(code, receipt('bravo', 'active'), '');
        await settled();
        assert.deepEqual(f.requests.at(-1).argv.slice(-3), ['lifecycle', 'list', '--json']);
        await f.lifecycleReport(rows);
        assert.equal(f.requests.filter(request => request.argv.includes('set')).length, 1);
        assert.match(f.manageView.message.text, /replacement workspace was not verified/);
        assert.equal(f.dialog.isOpen, true);
    }
});

test('an idle partial unparked row requires explicit same-state reconciliation and fresh verification', async () => {
    for (const target of ['active', 'background']) {
        const f = fixture({legacy: false});
        const rows = [lifecycleRow('alpha', 'Alpha', target, {observed: 'partial'}), lifecycleRow('bravo', 'Bravo')];
        const v = await openLifecycle(f, rows);
        choose(v, 0, target === 'active' ? 'background' : 'active');
        assert.equal(v.apply.reactive, false);
        assert.match(v.message.text, /Retry Alpha in its current .* state before changing it/);
        v.apply.action();
        assert.equal(f.requests.length, 1);
        choose(v, 0, target); // cancel the changed target
        assert.equal(v.apply.reactive, false);
        choose(v, 0, target); // explicit same-state retry
        v.apply.action();
        assert.deepEqual(f.requests.at(-1).argv.slice(-3), ['lifecycle', 'reconcile', 'alpha']);
        f.requests.at(-1).reply(0, JSON.stringify({id: 'alpha', desired: target, observed: target}), '');
        await settled();
        assert.equal(f.dialog.isOpen, true);
        await f.lifecycleReport([lifecycleRow('alpha', 'Alpha', target), rows[1]]);
        assert.equal(f.dialog.isOpen, false);
    }
});

test('an idle partial unparked row can explicitly request the normal safe parking operation', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f, [lifecycleRow('alpha', 'Alpha', 'background', {observed: 'partial'}),
        lifecycleRow('bravo', 'Bravo')]);
    choose(v, 0, 'parked');
    assert.equal(v.apply.reactive, true);
    v.apply.action();
    assert.deepEqual(f.requests.at(-1).argv.slice(-4), ['lifecycle', 'set', 'alpha', 'parked']);
});

test('reconciliation rejects wrong or unsettled receipts and requires settled refreshed list', async () => {
    for (const extra of [{id: 'bravo'}, {observed: 'partial'}, {phase: 'opening'}, {}]) {
        const f = fixture({legacy: false});
        const rows = [lifecycleRow('alpha', 'Alpha', 'active', {observed: 'partial'}), lifecycleRow('bravo', 'Bravo')];
        const v = await openLifecycle(f, rows);
        choose(v, 0, 'active');
        v.apply.action();
        f.requests.at(-1).reply(0, JSON.stringify({id: 'alpha', desired: 'active', observed: 'active', ...extra}), '');
        await settled();
        await f.lifecycleReport(rows);
        assert.equal(f.dialog.isOpen, true);
        assert.match(f.manageView.message.text, Object.keys(extra).length ? /unverified transition receipt/ : /did not confirm/);
    }
});

test('uncertain subprocess result stops the queue and refreshes before further choices', async () => {
    for (const code of [124, 137, -1, 2]) {
        const f = fixture({legacy: false});
        const v = await openLifecycle(f);
        choose(v, 0, 'parked');
        choose(v, 1, 'active');
        v.apply.action();
        f.requests.at(-1).reply(code, '', 'Backend failure');
        await settled();
        assert.deepEqual(f.requests.at(-1).argv.slice(-3), ['lifecycle', 'list', '--json']);
        assert.equal(f.requests.filter(request => request.argv.includes('set')).length, 1);
        await f.lifecycleReport(LIFECYCLE_SAMPLE);
        assert.equal(f.dialog.isOpen, true);
        assert.match(f.manageView.message.text, /Remaining workspace choices were not submitted/);
        assert.equal(f.manageView.apply.reactive, false);
    }
});

test('destroying a dialog or the extension while the lifecycle queue waits for unlock submits no later step', async () => {
    for (const destroyExtension of [false, true]) {
        const f = fixture({legacy: false});
        const v = await openLifecycle(f);
        choose(v, 0, 'parked');
        choose(v, 1, 'active');
        v.apply.action();
        f.session.isLocked = true;
        f.requests.at(-1).reply(0, receipt('alpha', 'parked'), '');
        await settled();
        assert.match(v.progress.text, /Paused while the screen is locked/);
        assert.equal(f.timers.size, 1);
        if (destroyExtension)
            f.switches.destroy();
        else
            f.dialog.destroy();
        await settled();
        assert.equal(f.timers.size, 0);
        assert.equal(f.requests.filter(request => request.argv.includes('set')).length, 1);
    }
});

const PROFILE_TARGETS = {alpha: 'background', bravo: 'active', charlie: 'parked'};
const PROFILE_ROWS = LIFECYCLE_SAMPLE.map(row => lifecycleRow(row.id, row.name, PROFILE_TARGETS[row.id]));

async function beginProfile(f) {
    const v = await openLifecycle(f);
    v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    v.apply.action();
    const request = f.requests.at(-1);
    assert.deepEqual(request.argv.slice(-3), ['lifecycle', 'profile', 'gaming']);
    assert.equal(request.argv[3], '0s');
    request.reply(0, profileReceipt(PROFILE_TARGETS), '');
    await settled();
    return f.requests.at(-1);
}

async function beginDetailedProfile(f) {
    const view = await openLifecycle(f, LIFECYCLE_SAMPLE, {profileProgress: 1});
    view.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    view.apply.action();
    const command = f.requests.at(-1);
    const requestId = command.argv.at(-1);
    assert.match(requestId, /^[a-f0-9]{32}$/);
    assert.deepEqual(command.argv.slice(-5), ['lifecycle', 'profile', 'gaming', '--request-id', requestId]);
    return {view, command, requestId};
}

function progressReceipt(requestId, progress = {}, outcomes = {}) {
    return {
        version: 1, id: 'gaming', token: 'a'.repeat(32), targets: PROFILE_TARGETS, outcomes,
        progress: {version: 1, request_id: requestId, workspace: 'bravo', phase: 'closing-windows',
            completed: Object.keys(outcomes).length, total: 3, current: 1, count: 2, elapsed_seconds: 15, ...progress},
    };
}

test('profile progress is correlated, follows atomic replacements, and survives closing Manage', async () => {
    const f = fixture({legacy: false});
    const {view, command, requestId} = await beginDetailedProfile(f);
    const {queries, reads, monitors, paths} = f.profileIO;
    assert.deepEqual(paths.slice(-2), ['/synthetic/data/workspace-state/lifecycle', 'profile.json']);
    assert.equal(view.m.track.visible, false);
    assert.equal(view.fill.scale_x, 0);
    await queries[0].reply();
    // A profile of the same name from a prior operation must not be shown.
    await reads[0].reply(progressReceipt('b'.repeat(32)));
    assert.equal(view.m.track.visible, false);
    const monitor = monitors[0];
    const named = name => ({get_basename: () => name});
    monitor.emit('changed', named('.profile.tmp'), named('profile.json'));
    monitor.emit('changed', named('profile.json'), null);
    assert.equal(f.timers.size, 2, 'rename notifications are coalesced into one read');
    f.fireTimer([...f.timers.keys()].at(-1));
    await queries[1].reply();
    const outcomes = {alpha: {state: 'verified', desired: 'background'}};
    await reads[1].reply(progressReceipt(requestId, {}, outcomes));
    assert.match(view.progress.text, /Bravo: Closing windows \(1\/2\)/);
    assert.match(view.progress.text, /1\/3 processed · 1 verified · 0 blocked · 0 failed · ≈15s elapsed/);
    assert.equal(view.fill.scale_x, 1 / 3);
    assert.equal(view.m.track.visible, true);
    view.close.action();
    assert.equal(f.dialog.isOpen, false);
    assert.equal(monitor.cancelled, undefined);
    f.manage.emit('activate');
    assert.equal(f.dialog.isOpen, true);
    assert.match(f.manageView.progress.text, /Bravo: Closing windows/);
    assert.equal(f.requests.filter(request => request.argv.includes('profile')).length, 1);

    // A notification during a read schedules only one follow-up.
    monitor.emit('changed', named('profile.json'), null);
    f.fireTimer([...f.timers.keys()].at(-1));
    await queries[2].reply();
    monitor.emit('changed', named('profile.json'), null);
    monitor.emit('changed', named('profile.json'), null);
    await reads[2].reply(progressReceipt(requestId, {phase: 'stopping-processes', current: null, count: null}, outcomes));
    assert.match(view.progress.text, /Stopping owned processes/);
    assert.equal(f.timers.size, 2);
    f.fireTimer([...f.timers.keys()].at(-1));
    await queries[3].reply();
    command.reply(0, profileReceipt(PROFILE_TARGETS), '');
    await settled();
    assert.equal(monitor.cancelled, true);
    assert.equal(monitor.handlerCount, 0);
    assert.equal(reads[3].cancellable.cancelled, true);
    assert.equal(f.timers.size, 0);
    await reads[3].reply(progressReceipt(requestId, {workspace: 'charlie', phase: 'placing-windows'}, outcomes));
    assert.match(f.manageView.progress.text, /Checking the final desktop profile/);
    assert.equal(f.manageView.m.track.visible, true);
    await f.lifecycleReport(PROFILE_ROWS, {profileProgress: 1});
    assert.equal(f.manageView.progress.visible, false);
    assert.equal(f.dialog.isOpen, true, 'the reopened dialog stays visible after verification');
});

test('unavailable profile monitor uses a local bounded reread without querying lifecycle list', async () => {
    const f = fixture({legacy: false, monitorUnavailable: true});
    const {view, command, requestId} = await beginDetailedProfile(f);
    const {queries, reads} = f.profileIO;
    await queries[0].reply({type: 'symlink'});
    assert.equal(reads.length, 0);
    f.fireTimer();
    f.fireTimer();
    await queries[1].reply({size: 2 * 1024 * 1024 + 1});
    assert.equal(reads.length, 0);
    f.fireTimer();
    f.fireTimer();
    await queries[2].reply();
    await reads[0].reply(progressReceipt(requestId, {total: 100}));
    assert.equal(view.m.track.visible, false);
    f.fireTimer();
    f.fireTimer();
    await queries[3].reply();
    await reads[1].reply(progressReceipt(requestId, {phase: 'checkpoint', current: null, count: null}));
    assert.match(view.progress.text, /Saving application state/);
    assert.equal(view.fill.scale_x, 0);
    assert.equal(f.requests.length, 2, 'the profile receipt is read without expensive list commands');
    command.reply(3, JSON.stringify({...JSON.parse(profileReceipt(PROFILE_TARGETS)),
        bravo: {state: 'blocked', desired: 'active', detail: 'Application refused to close'}}), '');
    await settled();
    await f.lifecycleReport(LIFECYCLE_SAMPLE, {profileProgress: 1});
    assert.match(view.message.text, /Bravo: Blocked. Application refused to close/);
    assert.equal(f.timers.size, 0);
    assert.equal(view.progress.visible, false);
});

test('a long phase advances its approximate elapsed time without a new receipt or list rebuild', async () => {
    const f = fixture({legacy: false});
    const {view, requestId} = await beginDetailedProfile(f);
    await f.profileIO.queries[0].reply();
    const receipt = progressReceipt(requestId);
    await f.profileIO.reads[0].reply(receipt);
    assert.match(view.progress.text, /≈15s elapsed/);
    const rows = view.m.controls;
    f.clock.us += 20 * 1000000;
    f.fireTimer();
    assert.match(view.progress.text, /≈35s elapsed/);
    assert.equal(view.m.controls, rows);
    assert.equal(view.fill.scale_x, 0);
    f.fireTimer();
    await f.profileIO.queries[1].reply();
    await f.profileIO.reads[1].reply(receipt);
    assert.match(view.progress.text, /≈35s elapsed/, 'a duplicate receipt must not restart the clock');
    f.clock.us += 2 * 1000000;
    f.fireTimer();
    assert.match(view.progress.text, /≈37s elapsed/);
    assert.equal(f.requests.length, 2);
    f.switches.destroy();
});

test('profile reader checks the opened file identity and bounds a growing file', async () => {
    const f = fixture({legacy: false});
    const {view, requestId} = await beginDetailedProfile(f);
    f.profileIO.openedInfo = {inode: '13'};
    await f.profileIO.queries[0].reply();
    assert.equal(f.profileIO.reads.length, 0);
    assert.equal(f.profileIO.streams[0].closed, true);
    f.fireTimer();
    f.fireTimer();
    await f.profileIO.queries[1].reply({size: 10});
    assert.equal(f.profileIO.reads[0].count, 11);
    await f.profileIO.reads[0].reply(new Uint8Array(100));
    assert.equal(f.profileIO.streams[1].closed, true);
    assert.equal(view.m.track.visible, false);
    f.fireTimer();
    f.fireTimer();
    await f.profileIO.queries[2].reply();
    await f.profileIO.reads[1].reply(progressReceipt(requestId));
    assert.match(view.progress.text, /Bravo: Closing windows/);
    f.switches.destroy();
});

test('disabling the HUD releases profile file monitors and pending reads but leaves accepted command running', async () => {
    const f = fixture({legacy: false});
    const {command, requestId} = await beginDetailedProfile(f);
    await f.profileIO.queries[0].reply();
    const read = f.profileIO.reads[0];
    f.switches.destroy();
    assert.equal(f.timers.size, 0);
    assert.equal(read.cancellable.cancelled, true);
    assert.equal(f.profileIO.monitors[0].cancelled, true);
    assert.equal(command.cancellable, null);
    await read.reply(progressReceipt(requestId));
    assert.equal(f.profileIO.streams[0].closed, true);
    command.reply(0, profileReceipt(PROFILE_TARGETS), '');
    await settled();
    assert.equal(f.requests.length, 2);
});

test('historical profile status never selects or claims a currently unverified profile', async () => {
    const f = fixture({legacy: false});
    const membership = {professional: ['alpha', 'bravo', 'charlie'], gaming: ['alpha', 'bravo']};
    const history = {profileWorkspaces: membership, lastRequestedProfile: 'retired-profile',
        lastVerifiedProfile: 'professional'};
    const view = await openLifecycle(f, PROFILE_ROWS, {...history, currentProfile: null});
    assert.match(view.message.text, /Last requested: retired-profile · Last verified apply: professional/);
    assert.ok(view.m.profileControls.every(row => !row.current.visible));
    assert.match(view.m.profileControls.find(row => row.id === null).button.accessible_name, /selected/);
    f.switches._loadList();
    await f.lifecycleReport(PROFILE_ROWS, {...history, currentProfile: null, busy: true});
    assert.doesNotMatch(view.message.text, /Last requested/);
    f.fireTimer();
    await f.lifecycleReport(PROFILE_ROWS, {...history, lastRequestedProfile: 'gaming', currentProfile: 'gaming'});
    assert.match(view.message.text, /Last verified apply: professional/);
    assert.equal(view.m.profileControls.find(row => row.id === 'gaming').current.visible, true);
    f.switches._loadList();
    await f.lifecycleReport(PROFILE_ROWS, {...history, lastRequestedProfile: 'gaming', lastVerifiedProfile: 'gaming', currentProfile: 'gaming'});
    assert.doesNotMatch(view.message.text, /Last requested/);
});

test('current backend profile is selected on first open, after Cancel and after an external change', async () => {
    const f = fixture({legacy: false});
    const options = {profileWorkspaces: {professional: ['alpha', 'bravo', 'charlie'], gaming: ['alpha', 'bravo']},
        currentProfile: 'gaming'};
    const v = await openLifecycle(f, PROFILE_ROWS, options);
    const control = id => f.manageView.m.profileControls.find(row => row.id === id);
    assert.match(control('gaming').button.accessible_name, /selected, current/);
    assert.equal(control('gaming').current.visible, true);
    assert.equal(v.apply.reactive, false);
    assert.deepEqual(v.m.profileMembers.children.map(row => row.text), ['Alpha', 'Bravo']);
    control('professional').button.emit('clicked');
    assert.equal(control('gaming').current.visible, true);
    assert.equal(v.apply.reactive, true);
    control('gaming').button.emit('clicked');
    assert.equal(v.apply.reactive, false);
    control(null).button.emit('clicked');
    assert.equal(v.m.rows.visible, true);
    v.close.action();
    await openLifecycle(f, PROFILE_ROWS, options);
    assert.match(control('gaming').button.accessible_name, /selected, current/);
    f.manageView.close.action();
    await openLifecycle(f, LIFECYCLE_SAMPLE.map(row => lifecycleRow(row.id, row.name)), {...options,
        currentProfile: 'professional'});
    assert.match(control('professional').button.accessible_name, /selected, current/);
    assert.equal(f.manageView.apply.reactive, false);
    f.manageView.close.action();
    await openLifecycle(f, PROFILE_ROWS, {...options, currentProfile: null});
    assert.match(control(null).button.accessible_name, /selected/);
    assert.ok(f.manageView.m.profileControls.every(row => !row.current.visible));
});

test('Cancel and reopen discard a failed profile draft after an authoritative refresh', async () => {
    const rows = LIFECYCLE_SAMPLE.map(row => lifecycleRow(row.id, row.name, row.desired));
    const profileWorkspaces = {professional: ['alpha', 'bravo'], gaming: ['bravo', 'charlie']};
    for (const currentProfile of ['professional', null]) {
        for (const busy of [false, true]) {
            const f = fixture({legacy: false});
            const v = await openLifecycle(f, rows, {profileWorkspaces, currentProfile: 'professional'});
            v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
            v.apply.action();
            f.requests.at(-1).reply(3, '', 'Synthetic profile failure');
            await settled();
            f.requests.at(-1).reply(2, '', 'Synthetic list unavailable');
            await settled();
            const stale = f.manageView;
            assert.match(stale.m.profileControls.find(item => item.id === 'gaming').button.accessible_name, /selected/);
            assert.match(stale.message.text, /last known/);
            stale.close.action();
            await openLifecycle(f, rows, {profileWorkspaces, currentProfile: busy ? null : currentProfile, busy});
            if (busy) {
                assert.equal(f.manageView.apply.reactive, false);
                f.fireTimer();
                await f.lifecycleReport(rows, {profileWorkspaces, currentProfile});
            }
            const refreshed = f.manageView;
            const chosen = refreshed.m.profileControls.find(item => item.id === currentProfile);
            assert.match(chosen.button.accessible_name, /selected/);
            assert.equal(refreshed.apply.reactive, false);
            assert.doesNotMatch(refreshed.m.profileControls.find(item => item.id === 'gaming').button.accessible_name, /selected/);
            assert.equal(refreshed.m.rows.visible, currentProfile === null);
            assert.equal(chosen.current.visible, currentProfile !== null);
            assert.match(refreshed.message.text, /Synthetic profile failure/);
        }
    }
});

test('an authoritative refresh preserves failed draft inspection only in the original view', async () => {
    const f = fixture({legacy: false});
    const rows = LIFECYCLE_SAMPLE.map(row => lifecycleRow(row.id, row.name, row.desired));
    const options = {profileWorkspaces: {professional: ['alpha', 'bravo'], gaming: ['bravo', 'charlie']},
        currentProfile: 'professional'};
    const v = await openLifecycle(f, rows, options);
    v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    v.apply.action();
    f.requests.at(-1).reply(3, '', 'Synthetic profile failure');
    await settled();
    f.requests.at(-1).reply(2, '', 'Synthetic list unavailable');
    await settled();
    await openLifecycle(f, rows, options);
    const refreshed = f.manageView;
    assert.match(refreshed.m.profileControls.find(item => item.id === 'gaming').button.accessible_name, /selected/);
    assert.equal(refreshed.m.profileControls.find(item => item.id === 'professional').current.visible, true);
    assert.equal(refreshed.apply.reactive, false);
    refreshed.close.action();
    await openLifecycle(f, rows, options);
    assert.match(f.manageView.m.profileControls.find(item => item.id === 'professional').button.accessible_name,
        /selected, current/);
});

test('named profile Apply waits for an idle authoritative receipt without duplicate submission', async () => {
    for (const reopen of [false, true]) {
        const f = fixture({legacy: false});
        await beginProfile(f);
        const membership = {professional: ['alpha'], gaming: ['alpha', 'bravo']};
        await f.lifecycleReport(PROFILE_ROWS, {busy: true, profileWorkspaces: membership, currentProfile: null});
        const pending = f.manageView;
        assert.equal(f.dialog.isOpen, true);
        assert.equal(pending.apply.reactive, false);
        assert.equal(pending.m.profileControls.every(item => !item.button.reactive), true);
        pending.apply.action();
        pending.apply.action();
        assert.equal(f.requests.filter(request => request.argv.includes('profile')).length, 1);
        assert.equal(f.timers.size, 1);
        if (reopen) {
            pending.close.action();
            f.manage.emit('activate');
        } else
            f.fireTimer();
        pending.apply.action();
        await f.lifecycleReport(PROFILE_ROWS, {profileWorkspaces: membership, currentProfile: 'gaming'});
        assert.equal(f.dialog.isOpen, reopen, 'only the original view may auto-close');
        if (!reopen)
            await openLifecycle(f, PROFILE_ROWS, {profileWorkspaces: membership, currentProfile: 'gaming'});
        assert.match(f.manageView.m.profileControls.find(item => item.id === 'gaming').button.accessible_name,
            /selected, current/);
        assert.equal(f.manageView.apply.reactive, false);
        assert.equal(f.requests.filter(request => request.argv.includes('profile')).length, 1);
    }
});

test('successful profile remains selected when reopened on a backend without current_profile', async () => {
    const f = fixture({legacy: false});
    await beginProfile(f);
    await f.lifecycleReport(PROFILE_ROWS);
    assert.equal(f.dialog.isOpen, false);
    const v = await openLifecycle(f, PROFILE_ROWS);
    assert.match(v.m.profileControls.find(row => row.id === 'gaming').button.accessible_name, /selected, current/);
    assert.equal(v.apply.reactive, false);
    v.close.action();
    await openLifecycle(f, LIFECYCLE_SAMPLE);
    assert.match(f.manageView.m.profileControls.find(row => row.id === null).button.accessible_name, /selected/);
});

test('invalid authoritative current profile disables Apply', async () => {
    for (const [currentProfile, busy, rows] of [['missing', false, PROFILE_ROWS],
        ['gaming', true, PROFILE_ROWS], ['gaming', false, [{...PROFILE_ROWS[0], observed: 'partial'}, ...PROFILE_ROWS.slice(1)]]]) {
        const f = fixture({legacy: false});
        const v = await openLifecycle(f, rows, {currentProfile, busy});
        assert.equal(v.apply.reactive, false);
        assert.match(v.message.text, /invalid current desktop profile/);
    }
});

test('profile receipt is unconfirmed when the authoritative list identifies another profile or Custom', async () => {
    for (const currentProfile of [null, 'professional']) {
        const f = fixture({legacy: false});
        await beginProfile(f);
        await f.lifecycleReport(PROFILE_ROWS, {currentProfile});
        assert.equal(f.dialog.isOpen, true);
        assert.match(f.manageView.message.text, /did not confirm/);
    }
});

test('legacy profile receipt is unconfirmed if the profile is no longer configured', async () => {
    const f = fixture({legacy: false});
    await beginProfile(f);
    await f.lifecycleReport(PROFILE_ROWS, {profiles: ['professional']});
    assert.equal(f.dialog.isOpen, true);
    assert.match(f.manageView.message.text, /did not confirm/);
});

test('stale profile verification cannot close or alter a newly opened dialog', async () => {
    const f = fixture({legacy: false});
    const old = await beginProfile(f);
    f.dialog.destroy();
    assert.equal(old.cancellable.cancelled, true);
    const v = await openLifecycle(f, PROFILE_ROWS);
    choose(v, 0, 'active');
    assert.equal(v.apply.reactive, true);
    old.reply(0, JSON.stringify({version: 1, enabled: true, busy: false, profiles: [], workspaces: PROFILE_ROWS}), '');
    await settled();
    assert.equal(f.dialog.isOpen, true);
    assert.equal(v.apply.reactive, true);
    assert.match(v.rows[0].buttons[0].button.style_class, /workspace-manage-chosen/);
    assert.equal(v.message.text, '');
});

test('profile verification requires exact ID membership and receipt target states', async () => {
    for (const rows of [PROFILE_ROWS, [...PROFILE_ROWS, lifecycleRow('delta', 'Delta', 'active', {observed: 'partial'})],
        PROFILE_ROWS.slice(0, 2), [lifecycleRow('alpha', 'Alpha'), ...PROFILE_ROWS.slice(1)]]) {
        const f = fixture({legacy: false});
        await beginProfile(f);
        await f.lifecycleReport(rows);
        assert.equal(f.dialog.isOpen, rows !== PROFILE_ROWS);
        if (rows !== PROFILE_ROWS)
            assert.match(f.manageView.message.text, /did not confirm/);
    }
    for (const output of ['{}', 'invalid JSON', profileReceipt({alpha: 'active', bravo: 'active', delta: 'parked'}),
        JSON.stringify({alpha: {state: 'verified'}, bravo: {state: 'verified'}, charlie: {state: 'verified'}}),
        JSON.stringify(Object.fromEntries(Object.entries(PROFILE_TARGETS).map(([id, desired]) =>
            [id, {state: id === 'alpha' ? 'failed' : 'verified', desired}])))]) {
        const f = fixture({legacy: false});
        const v = await openLifecycle(f);
        v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
        v.apply.action();
        f.requests.at(-1).reply(0, output, '');
        await settled();
        await f.lifecycleReport(PROFILE_ROWS);
        assert.equal(f.dialog.isOpen, true);
        assert.match(f.manageView.message.text, /profile receipt/);
    }
});

test('partial profile receipt retains bounded per-workspace failure messages', async () => {
    const f = fixture({legacy: false});
    const rows = [...LIFECYCLE_SAMPLE, lifecycleRow('delta', 'Delta'), lifecycleRow('echo', 'Echo')];
    const v = await openLifecycle(f, rows);
    v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    v.apply.action();
    const results = Object.fromEntries(rows.map(row => [row.id,
        {state: 'failed', desired: 'parked', detail: row.id === 'alpha' ? 'Save the\nunsaved document' : 'x'.repeat(900)}]));
    f.requests.at(-1).reply(3, JSON.stringify(results), 'Generic partial summary');
    await settled();
    await f.lifecycleReport(rows);
    assert.equal(f.dialog.isOpen, true);
    assert.match(f.manageView.message.text, /Alpha: Save the unsaved document/);
    assert.match(f.manageView.message.text, /Bravo:.*Charlie:.*2 additional failed workspaces/);
    assert.ok(f.manageView.message.text.length < 900);
    assert.ok(!f.manageView.message.text.includes('x'.repeat(300)));
    assert.equal(f.manageView.apply.reactive, false);
});

test('mixed profile receipt reports only failed targets and refreshes their observed states', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    v.apply.action();
    const results = {
        alpha: {state: 'verified', desired: 'background', detail: 'Verified target detail'},
        bravo: {state: 'failed', desired: 'active', detail: 'Review unsaved file'},
        charlie: {state: 'verified', desired: 'parked'},
    };
    f.requests.at(-1).reply(3, JSON.stringify(results), '');
    await settled();
    const rows = [lifecycleRow('alpha', 'Alpha', 'background'), lifecycleRow('bravo', 'Bravo', 'active', {observed: 'partial'}),
        lifecycleRow('charlie', 'Charlie', 'parked')];
    await f.lifecycleReport(rows);
    assert.equal(f.dialog.isOpen, true);
    assert.match(f.manageView.message.text, /Bravo: Review unsaved file/);
    assert.doesNotMatch(f.manageView.message.text, /Alpha:|Charlie:|Verified target detail/);
    assert.equal(f.manageView.rows[1].workspace.observed, 'partial');
    assert.deepEqual(f.manageView.m.rows.children[1].children.map(child => child.text), ['Bravo', undefined]);
    assert.equal(f.manageView.apply.reactive, false);
});

test('partial profile detail only accepts a valid receipt for initial workspace IDs', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    v.apply.action();
    f.requests.at(-1).reply(3, JSON.stringify({unknown: {state: 'failed', desired: 'parked', detail: 'unrelated data'}}),
        'Review current workspace state');
    await settled();
    await f.lifecycleReport(LIFECYCLE_SAMPLE);
    assert.match(f.manageView.message.text, /Review current workspace state/);
    assert.doesNotMatch(f.manageView.message.text, /unrelated data/);
});

test('closed Manage shows a generic profile failure warning and keeps details in the dialog', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    v.m.profileControls.find(item => item.id === 'gaming').button.emit('clicked');
    v.apply.action();
    v.close.action();
    const results = Object.fromEntries(LIFECYCLE_SAMPLE.map(row => [row.id,
        {state: 'failed', desired: 'parked', detail: 'Review draft'}]));
    f.requests.at(-1).reply(3, JSON.stringify(results), '');
    await settled();
    await f.lifecycleReport(LIFECYCLE_SAMPLE);
    assert.match(f.button.accessible_name, /Desktop profile was not fully applied/);
    assert.doesNotMatch(f.button.accessible_name, /Review draft/);
    await openLifecycle(f);
    assert.match(f.manageView.message.text, /Alpha: Review draft/);
});

test('individual verification requires an exact receipt and settled fresh state in an idle backend', async () => {
    const target = lifecycleRow('alpha', 'Alpha', 'background');
    const settledRows = [target, ...LIFECYCLE_SAMPLE.slice(1)];
    for (const extra of [{id: 'bravo'}, {desired: 'active'}, {observed: 'partial'}, {phase: 'opening'}]) {
        const f = fixture({legacy: false});
        const v = await openLifecycle(f);
        choose(v, 0, 'background');
        v.apply.action();
        f.requests.at(-1).reply(0, receipt('alpha', 'background', extra), '');
        await settled();
        await f.lifecycleReport(settledRows);
        assert.equal(f.dialog.isOpen, true);
        assert.match(f.manageView.message.text, /unverified transition receipt/);
    }
    for (const extra of [{desired: 'parked'}, {observed: 'partial'}, {phase: 'opening'}]) {
        const f = fixture({legacy: false});
        const v = await openLifecycle(f);
        choose(v, 0, 'background');
        v.apply.action();
        f.requests.at(-1).reply(0, receipt('alpha', 'background'), '');
        await settled();
        await f.lifecycleReport([{...target, ...extra}, ...settledRows.slice(1)]);
        assert.equal(f.dialog.isOpen, true);
        assert.match(f.manageView.message.text, /did not confirm/);
    }
    for (const kind of ['busy', 'missing', 'failed']) {
        const f = fixture({legacy: false});
        const v = await openLifecycle(f);
        choose(v, 0, 'background');
        v.apply.action();
        f.requests.at(-1).reply(0, receipt('alpha', 'background'), '');
        await settled();
        if (kind === 'failed') {
            f.requests.at(-1).reply(2, '', 'Cannot list workspace states');
            await settled();
        } else {
            await f.lifecycleReport(kind === 'missing' ? settledRows.slice(1) : settledRows, {busy: kind === 'busy'});
        }
        assert.equal(f.dialog.isOpen, true);
        assert.equal(f.manageView.apply.reactive, false);
        if (kind === 'busy') {
            f.fireTimer();
            await f.lifecycleReport(settledRows);
            assert.equal(f.dialog.isOpen, false, 'later idle report confirms the original operation');
        }
    }
});

test('legacy fallback preserves lifecycle busy and discards a cancelled legacy list', async () => {
    const f = fixture({legacy: false});
    f.manage.emit('activate');
    await f.lifecycleReport([], {enabled: false, busy: true});
    const old = f.requests.at(-1);
    assert.deepEqual(old.argv.slice(-3), ['workspace', 'list', '--json']);
    f.dialog.destroy();
    assert.equal(old.cancellable.cancelled, true);
    f.manage.emit('activate');
    await f.lifecycleReport([], {enabled: false, busy: true});
    await f.report(SAMPLE);
    assert.equal(f.manageView.rows[1].button.reactive, false);
    old.reply(0, JSON.stringify({workspaces: [], busy: false}), '');
    await settled();
    assert.equal(f.manageView.rows.length, SAMPLE.length);
    assert.equal(f.manageView.rows[1].button.reactive, false);
});

test('runtime counts require consistent measured unit population', async () => {
    const f = fixture({legacy: false});
    const runtime = [
        {id: 'a', state: 'running', measured: {populated: true}},
        {id: 'b', state: 'stopped', measured: {populated: false}},
        {id: 'c', state: 'running', measured: {populated: false}},
        {id: 'd', state: 'stopped', measured: {populated: true}},
        {id: 'e', state: 'stopped'},
        {id: 'f', state: 'unknown', measured: {populated: false}},
    ];
    const v = await openLifecycle(f, [lifecycleRow('alpha', 'Alpha', 'active', {runtime})]);
    assert.deepEqual(plainJson(v.rows[0].workspace.runtime.map(unit => unit.state)),
        ['running', 'stopped', 'unknown', 'unknown', 'unknown', 'unknown']);
    assert.deepEqual(v.m.rows.children[0].children.map(child => child.text), ['Alpha', undefined]);
});


test('subprocess creation and asynchronous read errors disable Apply without legacy fallback', async () => {
    for (const spawnError of [false, true]) {
        const f = fixture({legacy: false, spawnError});
        f.manage.emit('activate');
        if (!spawnError)
            f.requests[0].fail();
        await settled();
        assert.equal(f.requests.length, spawnError ? 0 : 1);
        assert.match(f.manageView.message.text, /Could not (start|read) Workspace State/);
        assert.equal(f.manageView.rows.length, 0);
        assert.equal(f.manageView.apply.reactive, false);
    }
});

test('closing and reopening the same modal supersedes the original profile verification', async () => {
    const f = fixture({legacy: false});
    const old = await beginProfile(f);
    const v = f.manageView;
    v.close.action();
    f.manage.emit('activate');
    assert.equal(f.dialog.isOpen, true);
    old.reply(0, JSON.stringify({version: 1, enabled: true, busy: false, profiles: [], workspaces: PROFILE_ROWS}), '');
    await settled();
    assert.equal(f.dialog.isOpen, true);
    choose(f.manageView, 0, 'parked');
    assert.equal(f.manageView.apply.reactive, true);
});

test('reopening Manage during an accepted mutation preserves verification without auto-closing the new view', async () => {
    for (const destroy of [false, true]) {
        for (const matches of [false, true]) {
            const f = fixture({legacy: false});
            const v = await openLifecycle(f);
            choose(v, 0, 'background');
            v.apply.action();
            const accepted = f.requests.at(-1);
            if (destroy)
                f.dialog.destroy();
            else
                v.close.action();
            f.manage.emit('activate');
            assert.equal(f.dialog.isOpen, true);
            assert.equal(f.requests.at(-1), accepted);
            accepted.reply(0, receipt('alpha', 'background'), '');
            await settled();
            const rows = matches ? [lifecycleRow('alpha', 'Alpha', 'background'), ...LIFECYCLE_SAMPLE.slice(1)] : LIFECYCLE_SAMPLE;
            await f.lifecycleReport(rows);
            assert.equal(f.dialog.isOpen, true);
            if (matches)
                assert.equal(f.manageView.message.text, '');
            else
                assert.match(f.manageView.message.text, /did not confirm the requested states/);
        }
    }
});

test('unconfirmed accepted operation while Manage is closed appears in the panel status', async () => {
    for (const destroy of [false, true]) {
        const f = fixture({legacy: false});
        const v = await openLifecycle(f);
        choose(v, 0, 'background');
        v.apply.action();
        const accepted = f.requests.at(-1);
        if (destroy)
            f.dialog.destroy();
        else
            v.close.action();
        accepted.reply(0, receipt('alpha', 'background'), '');
        await settled();
        await f.lifecycleReport(LIFECYCLE_SAMPLE);
        assert.equal(f.icon.icon_name, 'dialog-warning-symbolic');
        assert.match(f.button.accessible_name, /did not confirm the requested states/);
    }
});

test('invalid JSON transition receipt reports an unconfirmed result', async () => {
    const f = fixture({legacy: false});
    const v = await openLifecycle(f);
    choose(v, 0, 'background');
    v.apply.action();
    f.requests.at(-1).reply(0, 'unexpected output', '');
    await settled();
    await f.lifecycleReport([lifecycleRow('alpha', 'Alpha', 'background'), ...LIFECYCLE_SAMPLE.slice(1)]);
    assert.equal(f.dialog.isOpen, true);
    assert.match(f.manageView.message.text, /invalid transition receipt; the result is unconfirmed/);
});
