/* Pure report, status, alert, and cleanup presentation helpers. */
const STATUS_DIRECTORY = 'workspace-state';
const STATUS_FILENAME = 'login-hud-status.json';
const ALERTS_FILENAME = 'alerts.json';
const GC_STATUS_FILENAME = 'status.json';
const DISMISSED_FILENAME = 'startup-hud-dismissed.json';
const SESSION_MANAGER_NAME = 'org.gnome.SessionManager';
const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const DBUS_INTERFACE = 'org.freedesktop.DBus';
const STATES = new Set([
    'pending', 'waiting', 'running', 'ready', 'degraded', 'failed', 'skipped',
]);
const TERMINAL_STATES = new Set(['ready', 'degraded', 'failed', 'skipped']);
const STALE_STARTUP_PRESENTATION_MS = 5 * 60 * 1000;
const GC_STALE_AFTER_MS = 30 * 1000;
const GC_FUTURE_TOLERANCE_MS = 5 * 1000;
const GC_MAX_STATUS_BYTES = 2 * 1024 * 1024;
const GC_MAX_PROFILES = 256;
const GC_STATES = new Set(['pending', 'running', 'ok', 'failed', 'disabled']);

function text(value, fallback = '') {
    return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function workspaceMessage(value) {
    const message = text(value).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
    return message.length > 240 ? `${message.slice(0, 239)}…` : message;
}

// wsctl writes provider progress to stderr and its error last, as "wsctl: <reason>".
function commandError(stderr) {
    const lines = text(stderr).split('\n');
    let start = lines.findLastIndex(line => line.startsWith('wsctl: '));
    if (start < 0)
        start = lines.findLastIndex(line => line.trim().length > 0);
    const message = start < 0 ? '' : lines.slice(start).join(' ');
    return workspaceMessage(message.startsWith('wsctl: ') ? message.slice('wsctl: '.length) : message);
}

function normalizeWorkspaceList(value) {
    if (!Array.isArray(value?.workspaces))
        throw new Error('Workspace State returned an invalid workspace list.');

    const names = new Set();
    const workspaces = value.workspaces.map(workspace => {
        const {name, state, target, detail, primary} = workspace ?? {};
        if (typeof name !== 'string' || !name.trim() || /[\p{Cc}\p{Bidi_Control}]/u.test(name) ||
            names.has(name) || !['on', 'off', 'partial'].includes(state) ||
            (target !== undefined && !['on', 'off'].includes(target)) ||
            (primary !== undefined && typeof primary !== 'boolean'))
            throw new Error('Workspace State returned an invalid workspace row.');
        names.add(name);
        return {name, state, target, detail: workspaceMessage(detail), primary: primary === true};
    });
    return {workspaces, busy: value.busy === true};
}

// Lifecycle IDs are the backend's stable identifiers, never GNOME indices or
// arbitrary command arguments. A malformed enabled report must fail closed.
const LIFECYCLE_STATES = ['active', 'background', 'parked'];
const LIFECYCLE_ID = /^[a-z][a-z0-9_-]{0,47}$/;
const LIFECYCLE_OBSERVED = [...LIFECYCLE_STATES, 'partial', 'unknown'];
const LIFECYCLE_PHASES = ['idle', 'parking', 'opening', 'prioritizing'];
const PROFILE_PROGRESS_FILENAME = 'profile.json';
const PROFILE_PROGRESS_MAX_BYTES = 2 * 1024 * 1024;

function normalizeLifecycleList(value) {
    if (value?.version !== 1 || typeof value.enabled !== 'boolean' || typeof value.busy !== 'boolean' ||
        (value.compact_workspaces !== undefined && typeof value.compact_workspaces !== 'boolean') ||
        !Array.isArray(value.workspaces) || value.workspaces.length > 128 ||
        !Array.isArray(value.profiles) || value.profiles.length > 64)
        throw new Error('Workspace State returned an invalid lifecycle list.');
    const ids = new Set();
    const names = new Set();
    const profiles = new Set();
    for (const id of value.profiles) {
        if (typeof id !== 'string' || !LIFECYCLE_ID.test(id) || profiles.has(id))
            throw new Error('Workspace State returned an invalid desktop profile.');
        profiles.add(id);
    }
    const workspaces = value.workspaces.map(workspace => {
        const {id, name, desired, observed, phase, detail, windows, runtime, checkpoint} = workspace ?? {};
        if (typeof id !== 'string' || !LIFECYCLE_ID.test(id) || ids.has(id) ||
            typeof name !== 'string' || !name.trim() || /[\p{Cc}\p{Bidi_Control}]/u.test(name) ||
            name.length > 512 || names.has(name.toLowerCase()) ||
            ![...LIFECYCLE_STATES, 'unknown'].includes(desired) || !LIFECYCLE_OBSERVED.includes(observed) ||
            !LIFECYCLE_PHASES.includes(phase) || typeof detail !== 'string' ||
            (windows !== undefined && (!Number.isSafeInteger(windows) || windows < 0)) ||
            !Array.isArray(runtime) || runtime.length > 128 || typeof checkpoint !== 'boolean')
            throw new Error('Workspace State returned an invalid lifecycle row.');
        ids.add(id);
        names.add(name.toLowerCase());
        const units = new Set();
        const owned = runtime.map(unit => {
            if (typeof unit?.id !== 'string' || !LIFECYCLE_ID.test(unit.id) || units.has(unit.id) ||
                !['running', 'stopped', 'unknown'].includes(unit.state))
                throw new Error('Workspace State returned an invalid runtime unit.');
            units.add(unit.id);
            // Missing or contradictory population evidence is not proof of a
            // stopped/running unit; the UI must not promise released resources.
            const populated = unit.measured?.populated;
            const state = (unit.state === 'stopped' && populated === false) ||
                (unit.state === 'running' && populated === true) ? unit.state : 'unknown';
            return {id: unit.id, state, detail: workspaceMessage(unit.detail)};
        });
        return {id, name, desired, observed, phase, detail: workspaceMessage(detail),
            windows: windows ?? null, runtime: owned, checkpoint};
    });
    let profileWorkspaces = null;
    if (value.profile_workspaces !== undefined) {
        const members = value.profile_workspaces;
        if (!members || typeof members !== 'object' || Array.isArray(members) ||
            Object.keys(members).length !== profiles.size)
            throw new Error('Workspace State returned invalid profile membership.');
        profileWorkspaces = new Map();
        for (const id of profiles) {
            const list = members[id];
            if (!Object.hasOwn(members, id) || !Array.isArray(list) || list.length > ids.size ||
                list.some(workspace => !ids.has(workspace)) || new Set(list).size !== list.length)
                throw new Error('Workspace State returned invalid profile membership.');
            profileWorkspaces.set(id, [...list]);
        }
    }
    const currentProfile = value.current_profile;
    if (currentProfile !== undefined && currentProfile !== null &&
        (!profiles.has(currentProfile) || !value.enabled || value.busy || !workspaces.length ||
            workspaces.some(row => row.phase !== 'idle' || !LIFECYCLE_STATES.includes(row.desired) ||
                row.desired !== row.observed) ||
            (profileWorkspaces && workspaces.some(row =>
                profileWorkspaces.get(currentProfile).includes(row.id) !== (row.desired !== 'parked')))))
        throw new Error('Workspace State returned an invalid current desktop profile.');
    const historicalProfile = id => typeof id === 'string' && LIFECYCLE_ID.test(id) ? id : null;
    return {enabled: value.enabled, busy: value.busy, compactWorkspaces: value.compact_workspaces === true,
        profiles: [...profiles], profileWorkspaces, currentProfile, workspaces,
        profileProgress: value.profile_progress === 1,
        lastRequestedProfile: historicalProfile(value.last_requested_profile),
        lastVerifiedProfile: historicalProfile(value.last_verified_profile)};
}

// Of the profiles sharing an unparked workspace, the one whose Active and
// Background members differ least. Presentation only: it never confirms one.
function closestProfile(rows, profiles, profileWorkspaces) {
    const unparked = rows.filter(row => row.desired !== 'parked').map(row => row.id);
    let closest = null;
    let distance = 4;
    for (const id of profileWorkspaces ? profiles : []) {
        const members = profileWorkspaces.get(id);
        const added = unparked.filter(row => !members.includes(row));
        const missing = members.filter(row => !unparked.includes(row));
        if (missing.length < members.length && added.length + missing.length < distance) {
            closest = {id, added, missing};
            distance = added.length + missing.length;
        }
    }
    return closest;
}

function normalizeProfileProgress(value, requestId, profile, ids) {
    const progress = value?.progress;
    if (value?.version !== 1 || value.id !== profile || !progress ||
        progress.version !== 1 || progress.request_id !== requestId ||
        typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId) ||
        typeof value.token !== 'string' || !/^[a-f0-9]{32}$/.test(value.token) ||
        !value.targets || typeof value.targets !== 'object' || Array.isArray(value.targets) ||
        Object.keys(value.targets).length !== ids.length ||
        !ids.every(id => Object.hasOwn(value.targets, id) && LIFECYCLE_STATES.includes(value.targets[id])) ||
        !value.outcomes || typeof value.outcomes !== 'object' || Array.isArray(value.outcomes))
        return null;
    const {workspace, phase, completed, total, current = null, count = null, elapsed_seconds: elapsed} = progress;
    if ((workspace !== null && !ids.includes(workspace)) ||
        typeof phase !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(phase) ||
        !Number.isSafeInteger(completed) || total !== ids.length || total < 1 || completed < 0 || completed > total ||
        !Number.isSafeInteger(elapsed) || elapsed < 0 ||
        ((current !== null || count !== null) &&
            (!Number.isSafeInteger(current) || !Number.isSafeInteger(count) || current < 0 || count < 0 || current > count)))
        return null;
    const outcomes = Object.entries(value.outcomes);
    if (outcomes.length !== completed || outcomes.some(([id, receipt]) =>
        !ids.includes(id) || !['verified', 'blocked', 'failed'].includes(receipt?.state) ||
        receipt.desired !== value.targets[id]))
        return null;
    return {workspace, phase, completed, total, current, count, elapsed,
        verified: outcomes.filter(([, receipt]) => receipt.state === 'verified').length,
        blocked: outcomes.filter(([, receipt]) => receipt.state === 'blocked').length,
        failed: outcomes.filter(([, receipt]) => receipt.state === 'failed').length};
}

function profileProgressText(progress, name, estimatedElapsed) {
    const phases = {
        planning: 'Checking profile plan',
        'verifying-retained': 'Checking retained workspace',
        'preparing-workspace': 'Preparing workspace',
        checkpoint: 'Saving application state',
        'closing-windows': 'Closing windows',
        'stopping-processes': 'Stopping owned processes',
        'stopping-external': 'Stopping external application',
        'removing-slot': 'Removing workspace',
        'inserting-slot': 'Creating workspace',
        'restoring-applications': 'Restoring applications',
        'placing-windows': 'Verifying window placement',
        prioritizing: 'Updating resource priorities',
        recovering: 'Recovering interrupted transition',
        'verifying-workspace': 'Verifying workspace',
        'verifying-profile': 'Verifying desktop profile',
    };
    const phase = Object.hasOwn(phases, progress.phase) ? phases[progress.phase] : 'Processing workspace';
    const focus = name ? `${workspaceMessage(name)}: ${phase}` : phase;
    const substeps = progress.count > 0 ? ` (${progress.current}/${progress.count})` : '';
    const minutes = Math.floor(estimatedElapsed / 60);
    const seconds = estimatedElapsed % 60;
    const duration = minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
    return `${focus}${substeps}\n${progress.completed}/${progress.total} processed · ${progress.verified} verified · ${progress.blocked} blocked · ${progress.failed} failed · ≈${duration} elapsed`;
}

function lifecycleStateLabel(state) {
    return state[0].toUpperCase() + state.slice(1);
}

function lifecycleChanges(workspaces, desired, touched, profile) {
    if (profile)
        return [{profile, name: profile}];
    return workspaces.filter(workspace => touched.has(workspace.id) &&
        LIFECYCLE_STATES.includes(workspace.desired) && LIFECYCLE_STATES.includes(desired.get(workspace.id)) &&
        (desired.get(workspace.id) !== workspace.desired || workspace.observed !== workspace.desired ||
            workspace.phase !== 'idle')).map(workspace => ({id: workspace.id, name: workspace.name,
        target: desired.get(workspace.id)})).sort((a, b) =>
        LIFECYCLE_STATES.indexOf(b.target) - LIFECYCLE_STATES.indexOf(a.target));
}

function validLifecycleSlots(workspaces, names) {
    return Array.isArray(names) && names.length > 0 &&
        names.every(name => typeof name === 'string' && name.trim() && !/[\p{Cc}\p{Bidi_Control}]/u.test(name)) &&
        new Set(names.map(name => name.toLowerCase())).size === names.length &&
        !names.some(name => workspaces.some(workspace => workspace.name !== name &&
            workspace.name.toLowerCase() === name.toLowerCase()));
}

function planLifecycleChanges(workspaces, changes, visibleNames, compactWorkspaces) {
    const steps = changes.map(step => ({...step}));
    const plan = {steps, error: '', replacementNames: []};
    const byId = new Map(workspaces.map(workspace => [workspace.id, workspace]));
    for (const step of steps) {
        const workspace = byId.get(step.id);
        // Same-session partial unparked state needs an explicit reconciliation.
        if (!workspace || step.target === 'parked' || workspace.desired === 'parked' || workspace.phase !== 'idle' ||
            workspace.observed !== 'partial')
            continue;
        if (step.target !== workspace.desired)
            return {...plan, error: `Retry ${workspaceMessage(workspace.name)} in its current ${lifecycleStateLabel(workspace.desired)} state before changing it.`};
        step.reconcile = true;
    }
    const parking = new Set(steps.filter(step => step.target === 'parked').map(step => step.name));
    if (!compactWorkspaces || !parking.size)
        return plan;
    const targets = new Map(steps.map(step => [step.id, step.target]));
    if (!workspaces.some(workspace => ['active', 'background'].includes(targets.get(workspace.id) ?? workspace.desired)))
        return {...plan, error: 'Keep at least one workspace Active or Background before applying parking choices.'};
    if (!validLifecycleSlots(workspaces, visibleNames))
        return {...plan, error: 'Could not verify current GNOME workspaces. Reopen Manage and try again.'};
    if (visibleNames.some(name => !parking.has(name)))
        return plan;
    const incoming = steps.filter(step => step.target !== 'parked' && !visibleNames.includes(step.name));
    if (!incoming.length)
        return {...plan, error: 'Choose an Active or Background replacement before parking the last visible workspace.'};
    return {...plan, steps: [...incoming, ...steps.filter(step => !incoming.includes(step))],
        replacementNames: incoming.map(step => step.name)};
}

function parseLifecycleReceipt(stdout, kind) {
    try {
        return JSON.parse(stdout);
    } catch {
        throw new Error(`Workspace State returned an invalid ${kind} receipt; the result is unconfirmed.`);
    }
}

// Successful commands return a receipt; the follow-up list independently checks
// whether those exact requested states still agree with actual observations.
function verifyLifecycleSet(stdout, step) {
    const receipt = parseLifecycleReceipt(stdout, 'transition');
    if (receipt?.id !== step.id || receipt.desired !== step.target ||
        receipt.observed !== step.target || (receipt.phase !== 'idle' &&
            !(step.reconcile && receipt.phase === undefined)))
        throw new Error('Workspace State returned an unverified transition receipt.');
}

function lifecycleProfileTargets(stdout, ids) {
    const receipts = parseLifecycleReceipt(stdout, 'profile');
    if (!receipts || Array.isArray(receipts) || typeof receipts !== 'object' ||
        Object.keys(receipts).length !== ids.length)
        throw new Error('Workspace State returned an incomplete profile receipt.');
    return ids.map(id => {
        const receipt = receipts[id];
        if (receipt?.state !== 'verified' || !LIFECYCLE_STATES.includes(receipt.desired))
            throw new Error('Workspace State returned an unverified profile receipt.');
        return {id, target: receipt.desired};
    });
}

function lifecycleProfileFailures(stdout, workspaces) {
    if (stdout.length > 2 * 1024 * 1024)
        return '';
    let receipts;
    try {
        receipts = parseLifecycleReceipt(stdout, 'profile');
    } catch {
        return '';
    }
    if (!receipts || Array.isArray(receipts) || typeof receipts !== 'object' ||
        Object.keys(receipts).length !== workspaces.length ||
        !workspaces.every(({id}) => Object.hasOwn(receipts, id) &&
            ['verified', 'failed', 'blocked'].includes(receipts[id]?.state) && LIFECYCLE_STATES.includes(receipts[id]?.desired)))
        return '';
    const failures = workspaces.filter(({id}) => receipts[id].state !== 'verified');
    const details = failures.slice(0, 3).map(({id, name}) => {
        const detail = workspaceMessage(receipts[id].detail);
        const blocked = receipts[id].state === 'blocked';
        return `${workspaceMessage(name)}: ${blocked ? 'Blocked. ' : ''}${detail || (blocked ? 'transition blocked' : 'transition failed')}`;
    });
    if (failures.length > details.length)
        details.push(`${failures.length - details.length} additional failed workspaces; review the updated list.`);
    return details.join(' · ');
}

// The flagged row is primary; without a flag the first row is, but only while it is on.
function primaryWorkspace(workspaces) {
    const flagged = workspaces.find(workspace => workspace.primary);
    if (flagged)
        return flagged;
    return workspaces[0]?.state === 'on' ? workspaces[0] : undefined;
}

function defaultDesired(workspace, isPrimary = false) {
    if (isPrimary)
        return workspace.state === 'on';
    return workspace.state === 'partial' ? workspace.target !== 'off' : workspace.state === 'on';
}

// Turn the dialog's wanted states into ordered steps: every off, then every on.
// A partial row always needs a step. The primary workspace is never changed on
// its own: it only turns on when the user explicitly asks for it.
function workspaceChanges(workspaces, desired) {
    const primary = primaryWorkspace(workspaces);
    const off = [];
    const on = [];
    for (const workspace of workspaces) {
        if (workspace === primary) {
            if (workspace.state !== 'on' && desired.get(workspace.name) === true)
                on.push({target: 'on', name: workspace.name});
            continue;
        }
        const wanted = desired.get(workspace.name) ?? defaultDesired(workspace);
        if (wanted && workspace.state !== 'on')
            on.push({target: 'on', name: workspace.name});
        else if (!wanted && workspace.state !== 'off')
            off.push({target: 'off', name: workspace.name});
    }
    return [...off, ...on];
}

function fraction(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return null;
    return Math.max(0, Math.min(1, value));
}

function stageProgress(stage) {
    if (stage.fraction !== null)
        return stage.fraction;
    return TERMINAL_STATES.has(stage.state) ? 1 : 0;
}

function aggregateState(stages) {
    const states = stages.map(stage => stage.state);
    if (states.includes('failed'))
        return 'failed';
    if (states.includes('running'))
        return 'running';
    if (states.includes('waiting'))
        return 'waiting';
    if (states.includes('pending'))
        return 'pending';
    if (states.includes('degraded'))
        return 'degraded';
    if (states.every(state => state === 'skipped'))
        return 'skipped';
    return 'ready';
}

function groupStages(stages) {
    const jobs = [];
    const groups = new Map();
    for (const stage of stages) {
        if (!stage.groupId) {
            jobs.push({...stage, children: []});
            continue;
        }
        let group = groups.get(stage.groupId);
        if (!group) {
            group = {
                id: `group:${stage.groupId}`,
                name: stage.groupLabel || stage.groupId,
                groupId: stage.groupId,
                children: [],
                events: [],
            };
            groups.set(stage.groupId, group);
            jobs.push(group);
        }
        group.children.push(stage);
    }

    for (const group of groups.values()) {
        group.state = aggregateState(group.children);
        group.fraction = group.children.reduce(
            (sum, child) => sum + stageProgress(child), 0
        ) / group.children.length;
        const finished = group.children.filter(child => TERMINAL_STATES.has(child.state)).length;
        const active = group.children.find(child => child.state === 'failed') ||
            group.children.find(child => child.state === 'running') ||
            group.children.find(child => child.state === 'waiting') ||
            group.children.find(child => child.state === 'pending');
        group.message = `${finished}/${group.children.length} steps complete`;
        if (active)
            group.message += ` · ${active.name}: ${active.message}`;
        group.events = group.children.flatMap(child => child.events.map(event => ({
            ...event,
            source: child.name,
        }))).sort((left, right) => left.at.localeCompare(right.at)).slice(-64);
    }
    return jobs;
}

function startupRestorationTerminal(status) {
    // A category failure does not finish the coordinator's remaining work.
    return status.cancelled || ['completed', 'failed', 'cancelled'].includes(status.operationState) ||
        (!['running', 'cancelling'].includes(status.operationState) &&
            TERMINAL_STATES.has(status.overallState));
}

function operationContext(raw, mode, operationId) {
    if (raw === undefined)
        return null; // Old status remains presentation-only during upgrades.
    const fields = ['boot_id', 'login_generation', 'operation_id', 'mode', 'attempt', 'deadline'];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        Object.keys(raw).length !== fields.length || fields.some(field => !(field in raw)) ||
        ['boot_id', 'login_generation', 'operation_id'].some(field =>
            typeof raw[field] !== 'string' || !raw[field]) ||
        raw.mode !== mode || (operationId && raw.operation_id !== operationId) ||
        !Number.isInteger(raw.attempt) || raw.attempt < 1 ||
        !Number.isFinite(raw.deadline) || raw.deadline <= 0)
        throw new Error('Invalid operation context.');
    return Object.freeze(Object.fromEntries(fields.map(field => [field, raw[field]])));
}

function sameOperationContext(left, right) {
    return Boolean(left && right) && Object.keys(left).length === 6 &&
        Object.keys(right).length === 6 && ['boot_id', 'login_generation', 'operation_id',
        'mode', 'attempt', 'deadline'].every(field => left[field] === right[field]);
}

function gcViewKey(profiles, error) {
    return JSON.stringify({error, data: profiles ? {
        profiles: profiles.profiles, stale: profiles.stale, truncated: profiles.truncated,
        daemonAvailable: profiles.daemonAvailable,
    } : null});
}

function normaliseStatus(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error('The status document must be a JSON object.');

    // Only startup progress is presented. A document for any other mode is
    // not this HUD's business and is ignored without a notice, whatever its
    // schema version.
    const mode = raw.mode ?? 'startup';
    if (mode !== 'startup')
        return null;

    if (raw.schema_version !== 1)
        throw new Error(`Unsupported status schema version: ${String(raw.schema_version)}.`);

    const required = [
        'session_id', 'started_at', 'updated_at', 'overall_state', 'overall_message',
        'stages', 'error_log_path',
    ];
    for (const field of required) {
        if (!(field in raw))
            throw new Error(`The status document is missing ${field}.`);
    }
    if (!STATES.has(raw.overall_state))
        throw new Error(`Unknown overall state: ${String(raw.overall_state)}.`);
    if (!Array.isArray(raw.stages))
        throw new Error('The stages field must be an array.');
    const operationId = text(raw.operation_id) || null;

    const stages = raw.stages.slice(0, 64).map((item, index) => {
        if (item === null || typeof item !== 'object' || Array.isArray(item))
            throw new Error(`Stage ${index + 1} must be an object.`);
        for (const field of ['id', 'state', 'message']) {
            if (!(field in item))
                throw new Error(`Stage ${index + 1} is missing ${field}.`);
        }
        if (!STATES.has(item.state))
            throw new Error(`Stage ${index + 1} has an unknown state.`);
        const input = item;
        const explicitFraction = fraction(input.fraction);
        const countedFraction = typeof input.current === 'number' &&
            typeof input.total === 'number' && input.total > 0
            ? fraction(input.current / input.total) : null;
        const events = Array.isArray(input.events)
            ? input.events.slice(-32).flatMap(event => {
                if (event === null || typeof event !== 'object' || Array.isArray(event))
                    return [];
                const eventState = STATES.has(event.state) ? event.state : input.state;
                const message = text(event.message);
                if (!message)
                    return [];
                return [{
                    at: text(event.at),
                    state: eventState,
                    message,
                    source: '',
                }];
            })
            : [];
        return {
            id: text(input.id, `stage-${index + 1}`),
            name: text(input.name, text(input.label, `Stage ${index + 1}`)),
            state: input.state,
            message: text(input.message),
            fraction: explicitFraction ?? countedFraction,
            groupId: text(input.group_id) || null,
            groupLabel: text(input.group_label),
            events,
        };
    });
    const jobs = groupStages(stages);

    return {
        schemaVersion: 1,
        sessionId: text(raw.session_id, 'unknown session'),
        startedAt: text(raw.started_at),
        updatedAt: text(raw.updated_at),
        overallState: raw.overall_state,
        overallMessage: text(raw.overall_message, 'Preparing your session…'),
        errorLogPath: typeof raw.error_log_path === 'string' && raw.error_log_path.startsWith('/')
            ? raw.error_log_path : null,
        stages: jobs,
        mode,
        operationId,
        operationContext: operationContext(raw.operation_context, mode, operationId),
        operationState: text(raw.operation_state) || null,
        cancelled: raw.cancelled === true,
        showOnStartup: raw.show_startup_hud !== false,
    };
}

function elapsedSince(isoTimestamp) {
    const began = Date.parse(isoTimestamp);
    if (!Number.isFinite(began))
        return 'Elapsed —';

    const seconds = Math.max(0, Math.floor((Date.now() - began) / 1000));
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return minutes > 0
        ? `Elapsed ${minutes}m ${String(remainder).padStart(2, '0')}s`
        : `Elapsed ${remainder}s`;
}

function displayState(value) {
    return value.charAt(0).toUpperCase() + value.slice(1);
}

function eventTime(value) {
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed))
        return '--:--:--';
    return new Date(parsed).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    });
}

function stateIcon(value) {
    switch (value) {
    case 'ready':
        return 'object-select-symbolic';
    case 'degraded':
        return 'dialog-warning-symbolic';
    case 'failed':
        return 'dialog-error-symbolic';
    case 'skipped':
        return 'media-skip-forward-symbolic';
    case 'running':
        return 'system-run-symbolic';
    default:
        return 'go-next-symbolic';
    }
}

function overallFraction(stages) {
    if (stages.length === 0)
        return 0;
    const total = stages.reduce((sum, stage) => {
        if (stage.fraction !== null)
            return sum + stage.fraction;
        return sum + (TERMINAL_STATES.has(stage.state) ? 1 : 0);
    }, 0);
    return total / stages.length;
}

// Work-area coordinates are stage pixels; St CSS lengths are logical pixels.
function normalizeAlerts(raw) {
    if (raw?.schema_version !== 1 || !Array.isArray(raw.sources) ||
        !Array.isArray(raw.incidents) || raw.sources.length > 64 || raw.incidents.length > 200)
        throw new Error('Invalid owned-system report');
    const sources = raw.sources.filter(source => source && typeof source === 'object' &&
        source.ownership === 'first-party' && typeof source.id === 'string' &&
        /^[a-z0-9][a-z0-9_.-]{0,79}$/.test(source.id) && typeof source.label === 'string').map(source => ({
        ...source, label: source.label.slice(0, 120), host: String(source.host ?? 'local').slice(0, 80),
        source_ref: String(source.source_ref ?? '').slice(0, 300),
        detail: String(source.detail ?? '').slice(0, 1500),
    }));
    const ids = new Set(sources.map(source => source.id));
    const severities = {"auth-required": "blocker", "service-failed": "critical",
        "service-unavailable": "blocker", "restart-loop": "critical", "plugin-failed": "critical", "critical-log": "critical"};
    const incidents = raw.incidents.filter(item => item && typeof item === 'object' && ids.has(item.source) &&
        typeof item.code === 'string' &&
        /^[a-z0-9][a-z0-9_.-]{0,79}$/.test(item.code) &&
        typeof item.message === 'string' && (item.active === true || item.active === 1) &&
        ['blocker', 'critical'].includes(item.severity ?? severities[item.code])).map(item => ({
        ...item, severity: item.severity ?? severities[item.code] ?? 'warning', active: true, acknowledged: Boolean(item.acknowledged),
        message: item.message.slice(0, 300), detail: String(item.detail ?? '').slice(0, 1500),
    }));
    const lastScan = Date.parse(raw.last_scan_at ?? '');
    return {sources, incidents, updatedAt: String(raw.last_scan_at ?? ''),
        stale: !raw.boot_id || raw.last_scan_boot_id !== raw.boot_id ||
            !Number.isFinite(lastScan) || Date.now() - lastScan > 15 * 60 * 1000,
        scanning: raw.scanning === true, scanError: String(raw.scan_error ?? '').slice(0, 500),
        incomplete: raw.verification_incomplete === true,
        unread: incidents.filter(item => !item.acknowledged).length,
        total: incidents.length};
}

function safeGcName(value, fallback) {
    if (typeof value !== 'string')
        return fallback;
    const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    return cleaned ? cleaned.slice(0, 160) : fallback;
}

function gcTimestamp(value) {
    return value === null ? null : typeof value === 'string' && Number.isFinite(Date.parse(value))
        ? value : null;
}

function normalizeGcProfiles(raw, now = Date.now()) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) ||
        raw.schema_version !== 1 || typeof raw.updated_at !== 'string' ||
        !Number.isFinite(Date.parse(raw.updated_at)) ||
        raw.daemon === null || typeof raw.daemon !== 'object' || Array.isArray(raw.daemon) ||
        !['running', 'stopped'].includes(raw.daemon.state) ||
        !Number.isInteger(raw.daemon.pid) || raw.daemon.pid < 0 ||
        !Array.isArray(raw.profiles))
        throw new Error('Некоректний звіт GC-профілів.');
    const age = now - Date.parse(raw.updated_at);
    const stale = age > GC_STALE_AFTER_MS || age < -GC_FUTURE_TOLERANCE_MS;
    const daemonAvailable = raw.daemon.state === 'running' && !stale;
    const profiles = raw.profiles.slice(0, GC_MAX_PROFILES).map((item, index) => {
        const fallback = `Профіль ${index + 1}`;
        if (item === null || typeof item !== 'object' || Array.isArray(item) ||
            typeof item.name !== 'string' || !item.name.trim() ||
            typeof item.enabled !== 'boolean' || !GC_STATES.has(item.state) ||
            typeof item.message !== 'string') {
            return {name: fallback, enabled: true, state: 'failed', invalid: true,
                lastStartedAt: null, lastFinishedAt: null, lastSuccessAt: null,
                lastFailureAt: null, nextRunAt: null, message: 'Некоректний запис профілю.'};
        }
        const timestampFields = ['last_started_at', 'last_finished_at', 'last_success_at',
            'last_failure_at', 'next_run_at'];
        const invalidTimestamp = timestampFields.some(field =>
            item[field] !== null && gcTimestamp(item[field]) === null);
        return {
            name: safeGcName(item.name, fallback), enabled: item.enabled, state: invalidTimestamp
                ? 'failed' : item.state, invalid: invalidTimestamp,
            lastStartedAt: gcTimestamp(item.last_started_at),
            lastFinishedAt: gcTimestamp(item.last_finished_at),
            lastSuccessAt: gcTimestamp(item.last_success_at),
            lastFailureAt: gcTimestamp(item.last_failure_at),
            nextRunAt: gcTimestamp(item.next_run_at),
            message: invalidTimestamp ? 'Некоректний час у записі профілю.' : safeGcName(item.message, ''),
        };
    });
    return {updatedAt: raw.updated_at, daemon: {...raw.daemon}, profiles, stale,
        truncated: raw.profiles.length > GC_MAX_PROFILES, daemonAvailable, error: ''};
}

function gcProfilePresentation(profile, daemonAvailable = true) {
    const successTime = profile.lastSuccessAt ||
        (profile.state === 'ok' ? profile.lastFinishedAt : null);
    if (!daemonAvailable) {
        const failure = profile.lastFailureAt;
        return {icon: 'dialog-warning-symbolic', style: 'failed', label: 'Недоступний',
            timeLabel: failure ? 'Остання помилка' : successTime ? 'Останнє очищення' : '',
            time: failure || successTime};
    }
    if (profile.invalid || profile.state === 'failed')
        return {icon: 'dialog-warning-symbolic', style: 'failed', label: 'Помилка',
            timeLabel: profile.lastFailureAt ? 'Остання помилка' : successTime ? 'Останнє очищення' : '',
            time: profile.lastFailureAt || successTime};
    if (profile.state === 'ok')
        return {icon: 'object-select-symbolic', style: 'ok', label: 'OK',
            timeLabel: successTime ? 'Останнє очищення' : '', time: successTime};
    if (profile.state === 'disabled')
        return {icon: 'media-playback-stop-symbolic', style: 'disabled', label: 'Вимкнено',
            timeLabel: successTime ? 'Останнє очищення' : '', time: successTime};
    if (profile.state === 'running')
        return {icon: 'process-working-symbolic', style: 'running', label: 'Виконується',
            timeLabel: successTime ? 'Останнє очищення' : '', time: successTime};
    return {icon: 'content-loading-symbolic', style: 'pending', label: 'Очікує',
        timeLabel: successTime ? 'Останнє очищення' : '', time: successTime};
}

function gcEventTime(value) {
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed))
        return '--';
    return new Date(parsed).toLocaleString([], {dateStyle: 'medium', timeStyle: 'medium'});
}

function hudBounds(workArea, scaleFactor) {
    const scale = Math.max(1, scaleFactor);
    return {
        width: Math.max(1, Math.min(900, Math.floor(workArea.width / scale) - 48)),
        height: Math.max(1, Math.floor(workArea.height / scale) - 48),
    };
}


export {
    STATUS_DIRECTORY, STATUS_FILENAME, ALERTS_FILENAME, GC_STATUS_FILENAME,
    DISMISSED_FILENAME, SESSION_MANAGER_NAME, DBUS_NAME, DBUS_PATH, DBUS_INTERFACE,
    STATES, TERMINAL_STATES, STALE_STARTUP_PRESENTATION_MS, GC_STALE_AFTER_MS,
    GC_FUTURE_TOLERANCE_MS, GC_MAX_STATUS_BYTES, GC_MAX_PROFILES, GC_STATES,
    text, fraction, stageProgress, aggregateState, groupStages,
    startupRestorationTerminal, operationContext, sameOperationContext, gcViewKey,
    normaliseStatus, elapsedSince, displayState, eventTime, stateIcon,
    overallFraction, normalizeAlerts, safeGcName, gcTimestamp,
    normalizeGcProfiles, gcProfilePresentation, gcEventTime, hudBounds,
    normalizeWorkspaceList, workspaceMessage, commandError, primaryWorkspace, defaultDesired, workspaceChanges,
    LIFECYCLE_STATES, normalizeLifecycleList, lifecycleStateLabel, lifecycleChanges, closestProfile,
    validLifecycleSlots, planLifecycleChanges, verifyLifecycleSet, lifecycleProfileTargets, lifecycleProfileFailures,
    PROFILE_PROGRESS_FILENAME, PROFILE_PROGRESS_MAX_BYTES, normalizeProfileProgress, profileProgressText,
};
