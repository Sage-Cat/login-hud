import assert from 'node:assert/strict';
import {loadSource} from './load-source.mjs';
import {runInNewContext} from 'node:vm';
import test from 'node:test';

const source = await loadSource();

function fixture() {
    const sessionMode = {isLocked: false, isGreeter: false};
    const {LoginHudExtension, normaliseStatus} = runInNewContext(
        source +
            '\n;({LoginHudExtension, normaliseStatus});', {
            BUILD_REVISION: 'development',
            GObject: {registerClass: cls => cls}, St: {Widget: class {}}, Extension: class {},
            Gio: {Cancellable: class {cancel() {}}, DBus: {session: {}},
                DBusExportedObject: {wrapJSObject: () => ({export() {}, unexport() {}})}},
            Main: {sessionMode}, console: {info() {}, warn() {}, error() {}}, TextDecoder,
            global: {stage: {queue_redraw() {}}}, Clutter: {},
            GLib: {get_monotonic_time: () => 0},
        }
    );
    const extension = Object.create(LoginHudExtension.prototype);
    const operationId = 'a'.repeat(32);
    const status = {mode: 'startup', overallState: 'running', operationId,
        sessionId: 'session', operationState: 'running', stages: [{state: 'ready'}],
        cancelled: false, showOnStartup: true, startedAt: '2026-01-01T00:00:00Z',
        operationContext: {boot_id: 'boot', login_generation: 'session', operation_id: operationId,
            mode: 'startup', attempt: 1, deadline: 1000}};
    Object.assign(extension, {
        _bootId: 'boot', _currentSessionId: 'session', _enableEpoch: {},
        _lastGoodStatus: status, _activeOperationId: status.operationId,
        _hud: {visible: true, mapped: true, setTransportNotice() {}, focusPrimaryAction() {},
            resetExpansion() {}, setStartupAbortPending() {}, setStatus() {},
            scheduleProgressFill() {}, refreshVisibleGc() {}},
    });
    return {extension, status, normaliseStatus, sessionMode};
}

function startupFixture() {
    const f = fixture();
    const receipts = []; const pending = []; const notices = [];
    Object.assign(f.extension, {_startupAbortFile: {}, _startupAbortPending: false,
        _readProtocolFileSync: () => null,
        _writeProtocolFile(file, prefix, receipt) { receipts.push({file, prefix, receipt}); }});
    f.extension._hud.setStartupAbortPending = value => pending.push(value);
    f.extension._hud.setTransportNotice = value => notices.push(value);
    return {...f, receipts, pending, notices};
}

test('startup abort writes one exact receipt, waits for backend', () => {
    const f = startupFixture();
    assert.equal(f.extension._requestStartupAbort(f.status), true);
    assert.equal(f.extension._requestStartupAbort(f.status), true);
    assert.equal(f.receipts.length, 1);
    const {file, prefix, receipt} = f.receipts[0];
    assert.equal(file, f.extension._startupAbortFile);
    assert.equal(prefix, 'startup-abort');
    assert.equal(receipt.schema_version, 1); assert.equal(receipt.mode, 'startup');
    assert.equal(receipt.session_id, 'session'); assert.equal(receipt.operation_id, f.status.operationId);
    assert.equal(receipt.operation_context, f.status.operationContext);
    assert.ok(Number.isFinite(Date.parse(receipt.requested_at)));
    assert.equal(f.status.cancelled, false); assert.equal(f.status.overallState, 'running');
    assert.deepEqual(f.pending, [true, true]);
});

test('startup abort failed write stays active and a later click can retry', () => {
    const f = startupFixture();
    const writer = f.extension._writeProtocolFile;
    f.extension._writeProtocolFile = () => { throw Error('read-only runtime'); };
    assert.equal(f.extension._requestStartupAbort(f.status), false);
    assert.equal(f.extension._startupAbortPending, false);
    assert.deepEqual(f.pending, []);
    assert.match(f.notices[0], /Restoration continues.*read-only runtime/);
    f.extension._writeProtocolFile = writer;
    assert.equal(f.extension._requestStartupAbort(f.status), true);
    assert.equal(f.receipts.length, 1);
});

test('startup abort refuses completed, cancelled, stale, expired and foreign operations', () => {
    for (const changes of [{overallState: 'ready', operationState: null}, {overallState: 'failed', operationState: null}, {cancelled: true},
        {operationState: 'cancelled'}, {mode: 'other'},
        {sessionId: 'other'}, {operationId: null}, {operationContext: null},
        {operationContext: {boot_id: 'other'}}, {operationContext: {deadline: 0}}]) {
        const f = startupFixture();
        const status = {...f.status, ...changes};
        assert.equal(f.extension._requestStartupAbort(status), false, JSON.stringify(changes));
        assert.equal(f.receipts.length, 0);
    }
});

test('startup abort preserves existing matching receipt across reload without rewriting it', () => {
    const f = startupFixture();
    f.extension._readProtocolFileSync = () => ({schema_version: 1, mode: 'startup',
        session_id: 'session', operation_id: f.status.operationId,
        operation_context: {...f.status.operationContext}});
    assert.equal(f.extension._requestStartupAbort(f.status), true);
    assert.equal(f.receipts.length, 0); assert.equal(f.extension._startupAbortPending, true);
});

test('background hides startup while reopen removes only its matching dismissal without restarting', () => {
    const f = startupFixture(); let deleted = 0;
    f.extension._dismissedFile = {delete() { deleted++; }};
    f.extension._installHudChrome = () => {};
    assert.equal(f.extension._backgroundStartup(), true);
    assert.equal(f.extension._hud.visible, false);
    assert.equal(f.receipts[0].receipt.reason, 'background');
    assert.equal(f.status.overallState, 'running');
    f.extension._startupDismissalMatches = () => true;
    assert.equal(f.extension._showStartupStatus(), true);
    assert.equal(deleted, 1); assert.equal(f.extension._hud.visible, true);
    f.extension._startupDismissalMatches = () => false;
    f.status.overallState = 'degraded'; f.status.cancelled = true; f.status.showOnStartup = false;
    f.extension._dismissed = true;
    assert.equal(f.extension._showStartupStatus(), true);
    assert.equal(deleted, 1); assert.equal(f.extension._hud.visible, true);
    f.status.mode = 'other';
    assert.equal(f.extension._backgroundStartup(), false);
    assert.equal(f.extension._showStartupStatus(), false);
    f.status.mode = 'startup'; f.sessionMode.isLocked = true;
    assert.equal(f.extension._showStartupStatus(), false);
    assert.equal(f.receipts.length, 1);
});

test('failed reopen deletion leaves matching background dismissal intact', () => {
    const f = startupFixture(); f.extension._dismissed = true;
    f.extension._startupDismissalMatches = () => true;
    f.extension._dismissedFile = {delete() { throw Error('storage unavailable'); }};
    assert.equal(f.extension._showStartupStatus(), false);
    assert.equal(f.extension._dismissed, true);
    assert.equal(f.receipts.length, 0);
});

test('startup parser retains operation identity and exact context', () => {
    const f = startupFixture();
    const parsed = f.normaliseStatus({schema_version: 1, mode: 'startup', session_id: 'session',
        operation_id: f.status.operationId, operation_context: f.status.operationContext,
        started_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:01Z',
        overall_state: 'degraded', overall_message: 'Stopped', cancelled: true,
        operation_state: 'cancelled', error_log_path: null, stages: []});
    assert.equal(parsed.operationId, f.status.operationId);
    assert.equal(parsed.operationState, 'cancelled'); assert.equal(parsed.cancelled, true);
    assert.equal(parsed.operationContext.mode, 'startup');
});


test('startup actions expose accessible abort and background controls then disable pending abort', () => {
    class Actor {
        constructor(props) { Object.assign(this, props); }
        connect(_signal, callback) { this.click = callback; }
    }
    const {LoginHud} = runInNewContext(source + '\n;({LoginHud});', {
        GObject: {registerClass: cls => cls}, St: {Widget: class {}, Button: Actor, Label: Actor},
        Extension: class {},
    });
    const children = []; let aborts = 0; let backgrounds = 0;
    const hud = Object.assign(Object.create(LoginHud.prototype), {
        _actions: {destroy_all_children() { children.length = 0; }, add_child(child) { children.push(child); }},
        scheduleProgressFill() {}, _onStartupAbortRequested() { aborts++; },
        _onBackgroundRequested() { backgrounds++; },
    });
    const f = startupFixture(); const status = f.status;
    hud._renderActions(status);
    assert.deepEqual(children.map(child => child.label), ['Abort restoration', 'Run in background']);
    assert.ok(children.every(child => child.can_focus && child.accessible_name));
    children[0].click(); children[1].click();
    assert.equal(aborts, 1); assert.equal(backgrounds, 1);
    hud._startupAbortPending = true; hud._renderActions(status);
    assert.equal(children[0].label, 'Abort requested…'); assert.equal(children[0].reactive, false);
    assert.equal(children[1].reactive, true);
    assert.equal(hud._primaryAction, children[1]);
    for (const fields of [{cancelled: true, operationState: 'cancelled', overallState: 'degraded'},
        {operationState: 'completed', overallState: 'ready'}, {overallState: 'failed', operationState: null}]) {
        hud._renderActions({...status, ...fields});
        assert.ok(children.every(child => !child.label.includes('Abort') && child.label !== 'Run in background'));
    }
});

test('cancelled startup renders restoration stopped with preserved applications', () => {
    const {LoginHud} = runInNewContext(source + '\n;({LoginHud});', {
        GObject: {registerClass: cls => cls}, St: {Widget: class {}}, Extension: class {},
    });
    const hud = Object.assign(Object.create(LoginHud.prototype), {
        _kicker: {}, _title: {}, _overall: {}, _overallProgressLabel: {},
        scheduleProgressFill() {}, _renderTabs() {}, _renderContent() {},
        _renderActions() {}, _refreshElapsed() {}, _renderNotice() {},
    });
    hud.setStatus({...startupFixture().status, cancelled: true,
        operationState: 'cancelled', overallState: 'degraded', stages: []});
    assert.equal(hud._title.text, 'Restoration stopped');
    assert.match(hud._overall.text, /Applications already opened are preserved/);
    assert.doesNotMatch(hud._title.text, /ready/);
});

test('startup status reload restores pending receipt then clears it on backend terminal report', () => {
    const f = startupFixture(); let raw = {schema_version: 1, mode: 'startup', session_id: 'session',
        operation_id: f.status.operationId, operation_context: f.status.operationContext,
        started_at: f.status.startedAt, updated_at: '2026-01-01T00:00:01Z',
        overall_state: 'failed', overall_message: 'Browser failed; other work continues', operation_state: 'running',
        error_log_path: null, stages: [{id: 'app', state: 'running', message: 'Restoring'}]};
    const receipt = {schema_version: 1, mode: 'startup', session_id: 'session',
        operation_id: f.status.operationId, operation_context: f.status.operationContext};
    Object.assign(f.extension, {_loadSerial: 0, _activeSessionId: 'session', _activeMode: 'startup',
        _activeStartedAt: raw.started_at,
        _startupDismissalMatches: () => false, _startupPresentationIsStale: () => false,
        _loadAlerts() {}, _loadGcProfiles() {}, _installHudChrome() {},
        _readProtocolFileSync: file => file === f.extension._startupAbortFile ? receipt : null,
        _statusFile: {load_contents_async(_cancel, callback) { callback(this, {}); },
            load_contents_finish() { return [true, new TextEncoder().encode(JSON.stringify(raw))]; }},
    });
    f.extension._loadStatus();
    assert.equal(f.extension._startupAbortPending, true);
    assert.equal(f.extension._lastGoodStatus.cancelled, false);
    raw = {...raw, operation_state: 'cancelled', cancelled: true, overall_state: 'degraded'};
    f.extension._loadStatus();
    assert.equal(f.extension._startupAbortPending, false);
    assert.equal(f.extension._lastGoodStatus.cancelled, true);
    assert.equal(f.notices.length, 0);
    assert.equal(f.receipts.length, 0);
});


test('category failure leaves abort and background available while startup coordinator is running', () => {
    class Actor {
        constructor(props) { Object.assign(this, props); }
        connect(_signal, callback) { this.click = callback; }
    }
    const {LoginHud, startupRestorationTerminal} = runInNewContext(
        source + '\n;({LoginHud, startupRestorationTerminal});', {
            GObject: {registerClass: cls => cls}, St: {Widget: class {}, Button: Actor, Label: Actor},
            Extension: class {},
        });
    for (const overallState of ['failed', 'degraded', 'ready']) {
        const f = startupFixture();
        Object.assign(f.status, {overallState, stages: [{state: 'failed'}, {state: 'running'}]});
        const children = [];
        const hud = Object.assign(Object.create(LoginHud.prototype), {
            _actions: {destroy_all_children() { children.length = 0; }, add_child(child) { children.push(child); }},
            scheduleProgressFill() {},
        });
        hud._renderActions(f.status);
        assert.equal(startupRestorationTerminal(f.status), false);
        assert.equal(children[0].label, 'Abort restoration'); assert.equal(children[0].reactive, true);
        assert.equal(children[1].label, 'Run in background'); assert.equal(children[1].reactive, true);
        assert.equal(f.extension._startupCanAutoDismiss(f.status), false);
        assert.equal(f.extension._requestStartupAbort(f.status), true);
        assert.equal(f.receipts.length, 1);
        hud._startupAbortPending = true; hud._renderActions(f.status);
        assert.equal(startupRestorationTerminal(f.status), false);
        assert.equal(children[0].label, 'Abort requested…'); assert.equal(children[0].reactive, false);
        assert.equal(children[1].label, 'Run in background'); assert.equal(children[1].reactive, true);
        for (const operationState of ['completed', 'failed', 'cancelled']) {
            f.status.operationState = operationState; hud._renderActions(f.status);
            assert.equal(startupRestorationTerminal(f.status), true);
            assert.ok(children.every(child => !['Abort restoration', 'Abort requested…', 'Run in background'].includes(child.label)));
        }
    }
});


test('status action rebuild preserves keyboard focus and moves pending abort focus to background', () => {
    let focus = null; let focused = 0;
    const children = [];
    class Actor {
        constructor(props) { Object.assign(this, props); }
        connect(_signal, callback) { this.click = callback; }
        grab_key_focus() { focus = this; focused++; }
        contains(actor) { return this.child === actor; }
    }
    const {LoginHud} = runInNewContext(source + '\n;({LoginHud});', {
        GObject: {registerClass: cls => cls}, St: {Widget: class {}, Button: Actor, Label: Actor},
        Extension: class {},
    });
    const hud = Object.assign(Object.create(LoginHud.prototype), {
        _actions: {
            get_stage: () => ({get_key_focus: () => focus}), get_children: () => children,
            destroy_all_children() {
                if (children.some(actor => actor === focus || actor.contains(focus)))
                    focus = null;
                children.length = 0;
            },
            add_child(actor) { children.push(actor); },
        },
        scheduleProgressFill() {},
    });
    const status = startupFixture().status;
    hud._renderActions(status);
    assert.equal(focused, 0);
    for (const key of ['startup-abort', 'startup-background']) {
        focus = children.find(actor => actor._loginHudAction === key);
        const previous = focus;
        hud._renderActions({...status, operationContext: {...status.operationContext,
            attempt: key === 'startup-abort' ? 2 : 3}});
        assert.notEqual(focus, previous);
        assert.equal(focus._loginHudAction, key);
    }
    focus = children.find(actor => actor._loginHudAction === 'startup-abort');
    focus.child = {}; focus = focus.child;
    hud._startupAbortPending = true;
    hud._renderActions(status);
    assert.equal(focus._loginHudAction, 'startup-background');
    assert.equal(focus.reactive, true);
    const elsewhere = {name: 'another HUD or desktop actor'};
    focus = elsewhere; const grabs = focused;
    hud._renderActions({...status, operationState: 'failed', overallState: 'failed', stages: [{state: 'failed'}]});
    assert.equal(focus, elsewhere); assert.equal(focused, grabs);
    focus = children.find(actor => actor._loginHudAction === 'error-log');
    hud._renderActions({...status, operationState: 'failed', overallState: 'failed', stages: [{state: 'failed'}],
        errorLogPath: '/tmp/new-synthetic-error.log'});
    assert.equal(focus._loginHudAction, 'error-log');
});


test('Escape closes the HUD, in the background while the restore runs, and keeps focus', () => {
    let focus = null; let closed = 0; let backgrounded = 0;
    const children = [];
    class Actor {
        constructor(props) { Object.assign(this, props); }
        connect(_signal, callback) { this.click = callback; }
        grab_key_focus() { focus = this; }
        contains(actor) { return this.child === actor; }
    }
    const Clutter = {KEY_Escape: 65307, KEY_Return: 65293, EVENT_STOP: true, EVENT_PROPAGATE: false};
    const {LoginHud} = runInNewContext(source + '\n;({LoginHud});', {
        GObject: {registerClass: cls => cls}, St: {Widget: class {}, Button: Actor, Label: Actor},
        Extension: class {}, Clutter,
    });
    const hud = Object.assign(Object.create(LoginHud.prototype), {
        _actions: {
            get_stage: () => ({get_key_focus: () => focus}), get_children: () => children,
            destroy_all_children() { children.length = 0; },
            add_child(actor) { children.push(actor); },
        },
        _onCloseRequested: () => closed++,
        _onBackgroundRequested: () => backgrounded++,
        _onStartupAbortRequested: () => assert.fail('Escape never aborts'),
        scheduleProgressFill() {},
    });
    const key = symbol => hud._onPanelKey({get_key_symbol: () => symbol});
    const status = startupFixture().status;
    hud._renderActions(status);
    focus = children.find(actor => actor._loginHudAction === 'startup-background');
    // A running restoration has no close action: Escape sends it to the background.
    assert.equal(key(Clutter.KEY_Escape), Clutter.EVENT_STOP);
    assert.equal(backgrounded, 1);
    assert.equal(closed, 0);
    hud._renderActions({...status, operationState: 'completed', overallState: 'ready'});
    assert.equal(focus._loginHudAction, 'close');
    assert.equal(key(Clutter.KEY_Return), Clutter.EVENT_PROPAGATE);
    assert.equal(closed, 0);
    assert.equal(key(Clutter.KEY_Escape), Clutter.EVENT_STOP);
    assert.equal(closed, 1);
    hud._renderActions({...status, operationState: 'failed', overallState: 'failed', stages: [{state: 'failed'}]});
    assert.equal(key(Clutter.KEY_Escape), Clutter.EVENT_STOP);
    assert.equal(closed, 2);
    assert.equal(backgrounded, 1);
});

test('closest profile tolerates at most three membership differences', () => {
    const closestProfile = runInNewContext(source + '\n;closestProfile;',
        {GObject: {registerClass: cls => cls}, St: {Widget: class {}}, Extension: class {}});
    const rows = unparked => ['a', 'b', 'c', 'd', 'e', 'f'].map(id =>
        ({id, desired: unparked.includes(id) ? 'active' : 'parked'}));
    const members = new Map([['pair', ['a', 'b']], ['trio', ['a', 'b', 'c']]]);
    const match = (unparked, membership = members) => {
        const found = closestProfile(rows(unparked), ['pair', 'trio'], membership);
        return found && `${found.id} +${found.added.join('')} -${found.missing.join('')}`;
    };
    assert.equal(match(['a', 'b', 'c']), 'trio + -');
    assert.equal(match(['a', 'b', 'd']), 'pair +d -');
    assert.equal(match(['a']), 'pair + -b');
    assert.equal(match(['a', 'b', 'd', 'e', 'f']), 'pair +def -');
    assert.equal(match(['c', 'd', 'e', 'f']), null);
    // Nothing is said about a workspace whose state cannot be read.
    const unread = closestProfile(rows(['a']).map(row => row.id === 'b' ? {...row, desired: 'unknown'} : row),
        ['pair'], members);
    assert.deepEqual([[...unread.added], [...unread.missing]], [[], []]);
    assert.equal(match(['d']), null);
    assert.equal(match(['a', 'b'], null), null);
});

test('panel names the closest profile and its difference for a custom set', () => {
    const {WorkspaceSwitchMenu} = runInNewContext(source + '\n;({WorkspaceSwitchMenu});',
        {GObject: {registerClass: cls => cls}, St: {Widget: class {}}, Extension: class {}});
    const row = (id, name, desired = 'active') => ({id, name, desired});
    const panel = Object.assign(Object.create(WorkspaceSwitchMenu.prototype), {
        _button: {}, _label: {}, _icon: {}, _enabled: true,
        _currentProfile: null, _profiles: ['alpha-bravo'],
        _profileWorkspaces: new Map([['alpha-bravo', ['alpha', 'bravo']]]),
        _rowsData: [row('alpha', 'Alpha'), row('bravo', 'Bravo'), row('charlie', 'Charlie', 'background')]});
    panel._syncStatus();
    assert.equal(panel._label.text, 'Alpha & Bravo + Charlie');
    assert.equal(panel._button.accessible_name,
        'Custom workspaces, closest desktop profile Alpha & Bravo, additional: Charlie');
    panel._rowsData = [row('alpha', 'Alpha'), row('bravo', 'Bravo', 'parked'), row('charlie', 'Charlie', 'parked')];
    panel._syncStatus();
    assert.equal(panel._label.text, 'Alpha & Bravo − Bravo');
    panel._currentProfile = 'alpha-bravo';
    panel._syncStatus();
    assert.equal(panel._label.text, 'Alpha & Bravo');
});

// The document shape Workspace State publishes for `wsctl lifecycle login`.
function lifecycleStartupDocument(changes = {}) {
    const operationId = 'a'.repeat(32);
    return {schema_version: 1, mode: 'startup', session_id: 'session', show_startup_hud: true,
        started_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:05Z',
        operation_id: operationId, operation_state: 'running', cancelled: false,
        operation_context: {boot_id: 'boot', login_generation: 'session', operation_id: operationId,
            mode: 'startup', attempt: 1, deadline: 1000},
        overall_state: 'running', overall_message: 'Restoring workspaces',
        error_log_path: '/tmp/synthetic-lifecycle.log',
        stages: [{id: 'research', label: 'Research', state: 'running', message: 'Restoring',
            current: 1, total: 3}], ...changes};
}

test('lifecycle login documents show controls, then report a stopped restoration', () => {
    class Actor {
        constructor(props) { Object.assign(this, props); }
        connect() {}
    }
    const {LoginHud} = runInNewContext(source + '\n;({LoginHud});', {
        GObject: {registerClass: cls => cls}, St: {Widget: class {}, Button: Actor, Label: Actor},
        Extension: class {},
    });
    const children = [];
    const hud = Object.assign(Object.create(LoginHud.prototype), {
        _kicker: {}, _title: {}, _overall: {}, _overallProgressLabel: {},
        _actions: {destroy_all_children() { children.length = 0; }, add_child(child) { children.push(child); }},
        scheduleProgressFill() {}, _renderTabs() {}, _renderContent() {},
        _refreshElapsed() {}, _renderNotice() {},
    });
    const f = startupFixture();
    let raw = lifecycleStartupDocument();
    Object.assign(f.extension, {_loadSerial: 0, _lastGoodStatus: null,
        _startupDismissalMatches: () => false, _startupPresentationIsStale: () => false,
        _loadAlerts() {}, _loadGcProfiles() {}, _installHudChrome() {}, _clearStatus() {},
        _statusFile: {load_contents_async(_cancel, callback) { callback(this, {}); },
            load_contents_finish() { return [true, new TextEncoder().encode(JSON.stringify(raw))]; }},
    });
    Object.assign(f.extension._hud, {visible: false, setStatus: status => hud.setStatus(status)});
    f.extension._loadStatus();
    assert.equal(f.extension._hud.visible, true);
    assert.deepEqual(children.map(child => child.label), ['Abort restoration', 'Run in background']);
    raw = lifecycleStartupDocument({operation_state: 'cancelled', cancelled: true, overall_state: 'degraded',
        stages: [{id: 'research', label: 'Research', state: 'degraded',
            message: 'Stopped by user; partial restored state preserved'}]});
    f.extension._loadStatus();
    assert.equal(hud._title.text, 'Restoration stopped');
    assert.ok(children.every(child => !['Abort restoration', 'Run in background'].includes(child.label)));
});

function actionReuseFixture() {
    let focus = null; let destroyed = 0;
    const children = []; const callbacks = [];
    class Actor {
        constructor(props) { Object.assign(this, props); }
        connect(_signal, callback) { this.click = callback; }
        grab_key_focus() { focus = this; }
        contains(actor) { return this === actor; }
        press() { this.pressed = true; }
        release() { if (this.pressed && !this.destroyed && this.reactive) this.click(); }
    }
    const {LoginHud} = runInNewContext(source + '\n;({LoginHud});', {
        GObject: {registerClass: cls => cls}, St: {Widget: class {}, Button: Actor, Label: Actor},
        Extension: class {},
    });
    const hud = Object.assign(Object.create(LoginHud.prototype), {
        _actions: {
            get_stage: () => ({get_key_focus: () => focus}), get_children: () => children,
            destroy_all_children() {
                for (const actor of children) { actor.destroyed = true; destroyed++; }
                if (children.includes(focus)) focus = null;
                children.length = 0;
            }, add_child(actor) { children.push(actor); },
        }, scheduleProgressFill() {},
        _onStartupAbortRequested(status) { callbacks.push(status); },
    });
    return {hud, children, callbacks, focus: () => focus, destroyed: () => destroyed};
}

test('startup buttons survive progress publications and press-release uses the latest status', () => {
    const f = actionReuseFixture(); const status = startupFixture().status;
    f.hud._renderActions(status);
    const original = [...f.children]; const primary = f.hud._primaryAction;
    original[0].grab_key_focus(); original[0].press();
    const latest = {...status, overallMessage: 'Verified another application',
        stages: [{state: 'running', message: 'Progress changed', fraction: .5}]};
    f.hud._renderActions(latest);
    assert.deepEqual(f.children, original);
    assert.equal(f.destroyed(), 0); assert.equal(f.hud._primaryAction, primary);
    assert.equal(f.focus(), original[0]);
    original[0].release();
    assert.equal(f.callbacks.length, 1); assert.equal(f.callbacks[0], latest);
});

test('startup action actors rebuild for authority, pending, failure, log-target and terminal changes', () => {
    const base = startupFixture().status;
    const mutations = [
        status => ({...status, operationContext: {...status.operationContext, attempt: 2}}),
        status => ({...status, operationContext: {...status.operationContext, deadline: 2000}}),
        status => ({...status, operationId: 'b'.repeat(32)}),
        status => ({...status, sessionId: 'new-login'}),
        status => ({...status, operationState: 'failed', overallState: 'failed', stages: [{state: 'failed'}]}),
        status => ({...status, errorLogPath: '/tmp/new-synthetic-error.log'}),
        status => ({...status, overallState: 'degraded', operationState: 'cancelled', cancelled: true}),
    ];
    for (const mutate of mutations) {
        const f = actionReuseFixture(); f.hud._renderActions(base);
        const old = [...f.children]; f.hud._renderActions(mutate(base));
        assert.ok(old.every(actor => actor.destroyed));
        assert.ok(f.children.every(actor => !old.includes(actor)));
    }
    const f = actionReuseFixture(); f.hud._renderActions(base);
    const old = f.children[0]; f.hud.setStartupAbortPending(true);
    assert.equal(old.destroyed, true); assert.equal(f.children[0].reactive, false);
});

test('a red row changes neither actions nor focus while the restore runs', () => {
    const f = actionReuseFixture(); const base = startupFixture().status;
    f.hud._renderActions(base);
    const first = [...f.children]; first[1].grab_key_focus();
    f.hud._renderActions({...base, errorLogPath: base.errorLogPath,
        stages: [{id: 'last-save', state: 'failed'}, {state: 'running'}]});
    assert.deepEqual(f.children, first);
    assert.equal(f.focus(), first[1]);
    assert.deepEqual(f.children.map(actor => actor.label), ['Abort restoration', 'Run in background']);
});

test('a finished failed startup reuses its log and actions across publications', () => {
    const f = actionReuseFixture(); const base = {...startupFixture().status,
        operationState: 'failed', overallState: 'failed', stages: [{state: 'failed'}],
        errorLogPath: '/tmp/synthetic-error.log'};
    f.hud._renderActions(base);
    const first = [...f.children]; const primary = f.hud._primaryAction;
    f.hud._renderActions({...base, stages: [{state: 'failed', message: 'Same failure'}]});
    assert.deepEqual(f.children, first); assert.equal(f.hud._primaryAction, primary);
    let log = null; f.hud._onOpenLogRequested = path => { log = path; };
    f.children.find(actor => actor._loginHudAction === 'error-log').click();
    assert.equal(log, '/tmp/synthetic-error.log');
});

// Renders one publication with the real view methods and records what appears.
function renderStatus(document) {
    class Actor {
        constructor(props = {}) { Object.assign(this, props); this.children = []; this.clutter_text = {}; }
        add_child(child) { this.children.push(child); }
        add_style_class_name() {}
        destroy_all_children() { this.children.length = 0; }
        connect() {}
        play() {}
    }
    const St = {Widget: Actor, BoxLayout: Actor, Label: Actor, Icon: Actor, Button: Actor};
    const {LoginHud, normaliseStatus} = runInNewContext(source + '\n;({LoginHud, normaliseStatus});', {
        GObject: {registerClass: cls => cls}, St, Spinner: Actor, Extension: class {},
        Clutter: {BinLayout: class {}, ActorAlign: {}},
    });
    const rows = new Actor(); const actions = new Actor();
    actions.get_children = () => actions.children;
    const hud = Object.assign(Object.create(LoginHud.prototype), {
        _kicker: {}, _title: {}, _overall: {}, _overallProgressLabel: {}, _rows: rows, _actions: actions,
        _expandedJobs: new Set(), _selectedTab: 'startup',
        scheduleProgressFill() {}, _renderTabs() {}, _refreshElapsed() {}, _renderNotice() {},
    });
    hud.setStatus(normaliseStatus(document));
    const find = actor => [actor, ...(actor.children ?? []).flatMap(find), ...(actor.child ? find(actor.child) : [])];
    const all = find(rows);
    return {
        title: hud._title, actions: actions.children.map(actor => actor.label),
        rows: rows.children.map(actor => actor.style_class),
        notes: all.filter(actor => actor.style_class === 'login-hud-note'),
        texts: all.map(actor => actor.text).filter(Boolean),
        lines: all.filter(actor => actor.style_class === 'login-hud-row-message'),
        spinners: all.filter(actor => actor.style_class === 'login-hud-indeterminate').length,
    };
}

const lastSave = (state, notes) => ({id: 'last-save', label: 'Last save', state,
    message: state === 'failed' ? 'the disk is full' : '', notes});
const study = (state, notes = []) => ({id: 'study', label: 'Study', state, message: '4 of 5 windows',
    current: 4, total: 5, notes});

test('a degraded restore is yellow with one line per step and no red', () => {
    const view = renderStatus(lifecycleStartupDocument({operation_state: 'completed', overall_state: 'degraded',
        stages: [study('degraded', ['Viber did not open']), lastSave('degraded', ['Steam did not answer'])]}));
    assert.equal(view.title.text, 'Ready, but some steps did not happen');
    assert.deepEqual(view.rows, ['login-hud-row login-hud-row-degraded', 'login-hud-row login-hud-row-degraded']);
    assert.deepEqual(view.notes.map(label => label.text), ['Viber did not open', 'Steam did not answer']);
    assert.ok(view.texts.includes('Last save') && view.texts.includes('Incomplete'));
    assert.deepEqual(view.actions, ['OK']);
});

test('a ready restore is green', () => {
    const view = renderStatus(lifecycleStartupDocument({operation_state: 'completed', overall_state: 'ready',
        stages: [study('ready'), {...study('skipped'), id: 'games', label: 'Games'}]}));
    assert.equal(view.title.text, 'Ready');
    assert.deepEqual(view.notes, []);
    assert.deepEqual(view.actions, ['OK']);
});

test('a running restore shows progress only, and a failed row alone is red', () => {
    const running = renderStatus(lifecycleStartupDocument({stages: [study('running')]}));
    assert.equal(running.title.text, 'Restoring workspace');
    assert.deepEqual(running.rows, ['login-hud-row login-hud-row-running']);
    assert.deepEqual(running.actions, ['Abort restoration', 'Run in background']);
    const saving = renderStatus(lifecycleStartupDocument({
        stages: [study('running'), lastSave('failed', [])]}));
    assert.deepEqual(saving.actions, ['Abort restoration', 'Run in background']);
    assert.ok(saving.rows.includes('login-hud-row login-hud-row-failed'));
    for (const [stages, title] of [
        [[study('ready'), lastSave('failed', [])], 'The last save failed'],
        [[study('failed'), lastSave('failed', [])], 'Startup did not finish'],
        [[study('degraded', ['Viber did not open']), lastSave('failed', [])], 'Startup did not finish'],
        [[lastSave('failed', [])], 'Startup did not finish'],
    ]) {
        const failed = renderStatus(lifecycleStartupDocument({operation_state: 'failed', overall_state: 'failed',
            stages}));
        assert.equal(failed.title.text, title);
        assert.equal(failed.title.style_class, 'login-hud-title login-hud-title-failed');
        assert.ok(failed.texts.includes('the disk is full'));
        assert.deepEqual(failed.actions, ['Show full error log', 'Close']);
    }
    // An older wsctl, for example after a rollback.
    for (const state of ['pending', 'waiting']) {
        const old = renderStatus(lifecycleStartupDocument({overall_state: state, stages: [study(state)]}));
        assert.deepEqual(old.rows, ['login-hud-row login-hud-row-running']);
    }
    assert.throws(() => renderStatus(lifecycleStartupDocument({stages: [study('odd')]})), /unknown state/);
});

test('twenty long sentences of a row are all shown and wrapped', () => {
    const notes = Array.from({length: 20}, (_value, index) => `Window ${index} ${'did not open '.repeat(14)}`.trim());
    const view = renderStatus(lifecycleStartupDocument({operation_state: 'completed', overall_state: 'degraded',
        stages: [study('degraded', notes)]}));
    assert.deepEqual(view.notes.map(label => label.text), notes);
    assert.ok(view.notes.every(label => label.clutter_text.line_wrap && label.clutter_text.ellipsize === 0));
});

test('long row messages wrap like the notes', () => {
    const message = 'The disk is full '.repeat(12).trim();
    const view = renderStatus(lifecycleStartupDocument({operation_state: 'failed', overall_state: 'failed',
        stages: [{...lastSave('failed', []), message}]}));
    assert.ok(view.lines.length && view.lines.every(label =>
        label.clutter_text.line_wrap && label.clutter_text.ellipsize === 0));
    assert.match(source, /this\._overall\.clutter_text\.line_wrap = true;/);
});
