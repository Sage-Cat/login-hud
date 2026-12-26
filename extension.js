/* exported default */
/* global console TextEncoder */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {BUILD_REVISION} from './buildInfo.js';
import {LoginHud} from './hudView.js';
import {
    STATUS_DIRECTORY, STATUS_FILENAME, SWITCH_STATUS_FILENAME, ALERTS_FILENAME, GC_STATUS_FILENAME,
    DISMISSED_FILENAME, SESSION_MANAGER_NAME, DBUS_NAME, DBUS_PATH, DBUS_INTERFACE,
    TERMINAL_STATES, GC_MAX_STATUS_BYTES, STALE_STARTUP_PRESENTATION_MS,
    normaliseStatus, normalizeAlerts, normalizeGcProfiles,
    startupRestorationTerminal, sameOperationContext,
    workspaceMessage, commandError,
    LIFECYCLE_STATES, normalizeLifecycleList, normalizeSwitchStatus, switchOutcome,
    lifecycleStateLabel, closestProfile,
} from './reports.js';

export default class LoginHudExtension extends Extension {
    enable() {
        this._enableEpoch = {};
        this._cancellable = new Gio.Cancellable();
        try {
            const [, boot] = GLib.file_get_contents('/proc/sys/kernel/random/boot_id');
            this._bootId = new TextDecoder().decode(boot).trim();
            this._enable();
            if (this._legacyPassive)
                return;
            this._diagnostics = Gio.DBusExportedObject.wrapJSObject(
                '<node><interface name="org.sagecat.LoginHud"><method name="ShowStartupStatus"><arg type="b" direction="out"/></method><method name="GetState"><arg type="s" direction="out"/></method></interface></node>', {
                    ShowStartupStatus: () => this._showStartupStatus(),
                    GetState: () => JSON.stringify({build: {
                        uuid: this.uuid, version: this.metadata.version, revision: BUILD_REVISION,
                        sourceIdentityKnown: BUILD_REVISION !== 'development',
                    }, visible: Boolean(this._hud?.visible),
                    operation_context: this._lastGoodStatus?.operationContext ?? null,
                    startup_abort_requested: Boolean(this._startupAbortPending)}),
                });
            this._diagnostics.export(Gio.DBus.session, '/org/sagecat/LoginHud');
        } catch (error) {
            this.disable();
            throw error;
        }
    }

    _ownsEpoch(epoch) {
        return epoch === this._enableEpoch && Boolean(this._hud);
    }

    _enable() {
        // One session may retain the old UUID's JavaScript module in memory
        // after an in-place update on Wayland. Keep that UUID as a passive
        // migration alias on future logins; the v2 UUID owns all HUD work.
        if (this.uuid === 'login-hud@sagecat.local') {
            this._legacyPassive = true;
            return;
        }
        const runtimeDirectory = GLib.get_user_runtime_dir();
        this._statusDirectory = Gio.File.new_for_path(GLib.build_filenamev([
            runtimeDirectory, STATUS_DIRECTORY,
        ]));
        this._statusFile = this._statusDirectory.get_child(STATUS_FILENAME);
        this._alertsFile = this._statusDirectory.get_child(ALERTS_FILENAME);
        const stateHome = GLib.getenv('XDG_STATE_HOME') ||
            GLib.build_filenamev([GLib.get_home_dir(), '.local', 'state']);
        this._gcStatusDirectory = Gio.File.new_for_path(GLib.build_filenamev([
            stateHome, 'gc-profiled',
        ]));
        this._gcStatusFile = this._gcStatusDirectory.get_child(GC_STATUS_FILENAME);
        this._alertsSerial = 0;
        this._gcSerial = 0;
        this._gcRefreshId = 0;
        this._dismissedFile = this._statusDirectory.get_child(DISMISSED_FILENAME);
        this._startupAbortFile = this._statusDirectory.get_child('startup-abort.json');
        this._startupAbortPending = false;
        this._startupReopened = false;
        this._loadSerial = 0;
        this._reloadTimeout = 0;
        this._clockId = 0;
        this._lastGoodStatus = null;
        this._dismissed = false;
        this._activeSessionId = null;
        this._activeMode = null;
        this._activeOperationId = null;
        this._activeStartedAt = null;
        this._chromeInstalled = false;
        this._panelChromeTracked = false;
        this._hudFocusManager = null;
        this._currentSessionId = null;
        this._sessionIdResolvePending = false;
        this._sessionIdRetryId = 0;

        try {
            GLib.mkdir_with_parents(this._statusDirectory.get_path(), 0o700);
        } catch (error) {
            // Monitoring/loading below remains fail-open and reports the issue.
            console.warn(`Login HUD could not create its runtime directory: ${error.message}`);
        }

        this._hud = new LoginHud();
        this._hud.setCallbacks(
            () => this._dismissHud(),
            path => this._openErrorLog(path),
            (source, code) => this._ackAlert(source, code),
            status => this._requestStartupAbort(status),
            () => this._backgroundStartup()
        );
        this._hud.visible = false;
        this._startupIndicator = new PanelMenu.Button(0, 'Workspace restoration status', true);
        this._startupIndicator.accessible_name = 'Show workspace restoration status';
        this._startupIndicator.can_focus = true;
        this._startupIndicator.add_child(new St.Icon({
            icon_name: 'view-refresh-symbolic', style_class: 'system-status-icon',
        }));
        this._startupIndicator.connect('button-press-event', () => {
            this._showStartupStatus();
            return Clutter.EVENT_STOP;
        });
        this._startupIndicator.connect('key-press-event', (_actor, event) => {
            if (![Clutter.KEY_Return, Clutter.KEY_KP_Enter, Clutter.KEY_space].includes(event.get_key_symbol()))
                return Clutter.EVENT_PROPAGATE;
            this._showStartupStatus();
            return Clutter.EVENT_STOP;
        });
        this._startupIndicator.visible = false;
        Main.panel.addToStatusArea('workspace-restoration', this._startupIndicator);
        this._workspaceSwitches = new WorkspaceSwitchMenu();
        this._workspaceSwitches.install();
        this._syncWorkspaceMenuVisibility();
        this._sessionModeUpdatedId = Main.sessionMode.connect('updated', () => {
            this._syncWorkspaceMenuVisibility();
            this._syncVisibility();
        });

        try {
            this._monitor = this._statusDirectory.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._monitorChangedId = this._monitor.connect('changed', (_monitor, file, otherFile) => {
                const names = new Set([file?.get_basename(), otherFile?.get_basename()]);
                if (names.has(STATUS_FILENAME))
                    this._scheduleLoad();
                if (names.has(ALERTS_FILENAME) && this._lastGoodStatus?.mode === 'startup')
                    this._loadAlerts();
            });
        } catch (error) {
            this._hud.setTransportNotice(`Status directory is not available yet: ${error.message}`);
        }

        try {
            this._gcMonitor = this._gcStatusDirectory.monitor_directory(
                Gio.FileMonitorFlags.NONE, null
            );
            this._gcMonitorChangedId = this._gcMonitor.connect('changed', (_monitor, file, otherFile) => {
                const names = new Set([file?.get_basename(), otherFile?.get_basename()]);
                if (names.has(GC_STATUS_FILENAME) && this._lastGoodStatus?.mode === 'startup')
                    this._loadGcProfiles();
            });
        } catch (_error) {
            // The daemon creates this directory lazily.
        }

        this._resolveCurrentSessionId();
    }

    _cleanup(action) {
        try {
            action();
        } catch (error) {
            console.warn(`Login HUD cleanup failed: ${error.message}`);
        }
    }

    disable() {
        this._enableEpoch = null;
        this._cleanup(() => this._cancellable?.cancel());
        this._cancellable = null;
        this._cleanup(() => this._diagnostics?.unexport());
        this._diagnostics = null;
        this._cleanup(() => this._startupIndicator?.destroy());
        this._startupIndicator = null;
        this._cleanup(() => this._workspaceSwitches?.destroy());
        this._workspaceSwitches = null;
        if (this._legacyPassive) {
            this._legacyPassive = false;
            return;
        }
        if (this._reloadTimeout)
            this._cleanup(() => GLib.Source.remove(this._reloadTimeout));
        if (this._sessionIdRetryId)
            this._cleanup(() => GLib.Source.remove(this._sessionIdRetryId));
        if (this._clockId)
            this._cleanup(() => GLib.Source.remove(this._clockId));
        if (this._monitorChangedId)
            this._cleanup(() => this._monitor?.disconnect(this._monitorChangedId));
        this._cleanup(() => this._monitor?.cancel());
        if (this._gcRefreshId)
            this._cleanup(() => GLib.Source.remove(this._gcRefreshId));
        if (this._gcMonitorChangedId)
            this._cleanup(() => this._gcMonitor?.disconnect(this._gcMonitorChangedId));
        this._cleanup(() => this._gcMonitor?.cancel());
        if (this._stageSizeChangedId)
            this._cleanup(() => global.stage.disconnect(this._stageSizeChangedId));
        if (this._stageHeightChangedId)
            this._cleanup(() => global.stage.disconnect(this._stageHeightChangedId));
        if (this._workAreasChangedId)
            this._cleanup(() => global.display.disconnect(this._workAreasChangedId));
        if (this._monitorsChangedId)
            this._cleanup(() => Main.layoutManager.disconnect(this._monitorsChangedId));
        if (this._scaleChangedId)
            this._cleanup(() => St.ThemeContext.get_for_stage(global.stage).disconnect(this._scaleChangedId));
        if (this._sessionModeUpdatedId)
            this._cleanup(() => Main.sessionMode.disconnect(this._sessionModeUpdatedId));
        if (this._hudFocusManager && this._hud)
            this._cleanup(() => this._hudFocusManager.remove_group(this._hud.getInteractiveActor()));
        this._hudFocusManager = null;
        if (this._hud) {
            this._cleanup(() => this._hud.cancelDeferredUpdates());
            if (this._panelChromeTracked)
                this._cleanup(() => Main.layoutManager.untrackChrome(this._hud.getInteractiveActor()));
            if (this._chromeInstalled)
                this._cleanup(() => Main.layoutManager.removeChrome(this._hud));
            this._cleanup(() => this._hud.destroy());
        }

        this._reloadTimeout = 0;
        this._sessionIdRetryId = 0;
        this._clockId = 0;
        this._monitorChangedId = 0;
        this._gcRefreshId = 0;
        this._gcMonitorChangedId = 0;
        this._stageSizeChangedId = 0;
        this._stageHeightChangedId = 0;
        this._workAreasChangedId = 0;
        this._monitorsChangedId = 0;
        this._scaleChangedId = 0;
        this._sessionModeUpdatedId = 0;
        this._monitor = null;
        this._gcMonitor = null;
        this._hud = null;
        this._chromeInstalled = false;
        this._panelChromeTracked = false;
        this._currentSessionId = null;
        this._sessionIdResolvePending = false;
        this._statusFile = null;
        this._alertsFile = null;
        this._gcStatusFile = null;
        this._gcStatusDirectory = null;
        this._alertsSerial++;
        this._gcSerial++;
        this._dismissedFile = null;
        this._startupAbortFile = null;
        this._startupAbortPending = false;
        this._startupReopened = false;
        this._statusDirectory = null;
        this._activeSessionId = null;
        this._activeMode = null;
        this._activeOperationId = null;
        this._activeStartedAt = null;
    }

    _readProtocolFileSync(file) {
        try {
            const [loaded, bytes] = file.load_contents(null);
            if (!loaded)
                return null;
            return JSON.parse(new TextDecoder().decode(bytes));
        } catch (_error) {
            return null;
        }
    }

    _writeProtocolFile(destination, temporaryPrefix, payload) {
        const temporary = this._statusDirectory.get_child(
            `.${temporaryPrefix}.${GLib.uuid_string_random()}`
        );
        try {
            temporary.replace_contents(
                new TextEncoder().encode(JSON.stringify(payload)),
                null,
                false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
                null
            );
            temporary.move(destination, Gio.FileCopyFlags.OVERWRITE, null, null);
        } catch (error) {
            try {
                temporary.delete(null);
            } catch (_cleanupError) {
                // Runtime files disappear with the user session.
            }
            throw error;
        }
    }

    _syncHudSize() {
        this._hud?.set_size(global.stage.width, global.stage.height);
        const index = Main.layoutManager.primaryIndex;
        if (index < 0 || !this._hud)
            return;
        this._hud.setWorkArea(
            Main.layoutManager.getWorkAreaForMonitor(index),
            St.ThemeContext.get_for_stage(global.stage).scale_factor
        );
    }

    _startupCanAutoDismiss(status) {
        if (status?.mode !== 'startup' || !startupRestorationTerminal(status))
            return false;
        const hasFailure = status.overallState === 'failed' ||
            status.stages.some(stage => stage.state === 'failed');
        return !hasFailure && status.stages.length > 0 &&
            status.stages.every(stage => TERMINAL_STATES.has(stage.state));
    }

    _startupDismissalMatches(status) {
        if (status?.mode !== 'startup' || !this._dismissedFile)
            return false;
        const dismissal = this._readProtocolFileSync(this._dismissedFile);
        return dismissal?.schema_version === 1 &&
            dismissal.session_id === status.sessionId &&
            dismissal.started_at === status.startedAt;
    }

    _startupPresentationIsStale(status) {
        if (!this._startupCanAutoDismiss(status))
            return false;
        const updatedAt = Date.parse(status.updatedAt);
        return Number.isFinite(updatedAt) && Date.now() - updatedAt >=
            STALE_STARTUP_PRESENTATION_MS;
    }

    _recordStartupDismissal(status, reason) {
        if (status?.mode !== 'startup')
            return;
        this._dismissed = true;
        try {
            this._writeProtocolFile(this._dismissedFile, 'startup-hud-dismissed', {
                schema_version: 1,
                session_id: status.sessionId,
                started_at: status.startedAt,
                reason,
                dismissed_at: new Date().toISOString(),
            });
        } catch (error) {
            // Keep the current Shell session usable even if runtime storage is
            // temporarily unavailable. A future extension reload may show the
            // completed HUD again.
            console.warn(`Login HUD could not persist startup dismissal: ${error.message}`);
        }
    }

    _startupAbortMatches(status) {
        const receipt = this._readProtocolFileSync(this._startupAbortFile);
        return receipt?.schema_version === 1 && receipt.mode === 'startup' &&
            receipt.session_id === status.sessionId && receipt.operation_id === status.operationId &&
            sameOperationContext(receipt.operation_context, status.operationContext);
    }

    _startupAbortAvailable(status) {
        const context = status?.operationContext;
        return status?.mode === 'startup' && status.sessionId === this._currentSessionId &&
            this._isCurrentOperation(status) && Boolean(status.operationId) &&
            context?.mode === 'startup' && context.operation_id === status.operationId &&
            context.boot_id === this._bootId && context.login_generation === this._currentSessionId &&
            context.deadline > GLib.get_monotonic_time() / 1000000 &&
            !startupRestorationTerminal(status);
    }

    _requestStartupAbort(status) {
        if (!this._startupAbortAvailable(status))
            return false;
        if (this._startupAbortPending || this._startupAbortMatches(status)) {
            this._startupAbortPending = true;
            this._hud.setStartupAbortPending(true);
            return true;
        }
        try {
            this._writeProtocolFile(this._startupAbortFile, 'startup-abort', {
                schema_version: 1, mode: 'startup', session_id: status.sessionId,
                operation_id: status.operationId, operation_context: status.operationContext,
                requested_at: new Date().toISOString(),
            });
            this._startupAbortPending = true;
            this._hud.setStartupAbortPending(true);
            return true;
        } catch (error) {
            this._hud.setTransportNotice(`Restoration continues: the abort request could not be written: ${error.message}`);
            return false;
        }
    }

    _backgroundStartup() {
        if (this._lastGoodStatus?.mode !== 'startup')
            return false;
        this._startupReopened = false;
        this._recordStartupDismissal(this._lastGoodStatus, 'background');
        this._syncVisibility();
        return true;
    }

    _showStartupStatus() {
        const status = this._lastGoodStatus;
        if (status?.mode !== 'startup' || status.sessionId !== this._currentSessionId ||
            Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            return false;
        try {
            if (this._startupDismissalMatches(status))
                this._dismissedFile.delete(null);
        } catch (error) {
            this._hud.setTransportNotice(`Could not reopen restoration status: ${error.message}`);
            return false;
        }
        this._startupReopened = true;
        this._dismissed = false;
        this._installHudChrome();
        this._hud.setStatus(status);
        this._hud.setStartupAbortPending(this._startupAbortPending);
        this._syncVisibility();
        this._hud.focusPrimaryAction();
        return true;
    }

    _dismissHud() {
        const status = this._lastGoodStatus;
        if (status?.mode === 'startup') {
            this._startupReopened = false;
            this._recordStartupDismissal(status, 'user');
        }
        else
            this._dismissed = true;
        this._syncVisibility();
    }

    _installHudChrome() {
        if (!this._hud || this._chromeInstalled)
            return;

        // Keep the stage-sized container out of the Shell input region.  The
        // panel itself is tracked below, so startup controls remain usable
        // without making the rest of the desktop an input surface.
        Main.layoutManager.addChrome(this._hud, {
            affectsStruts: false,
            trackFullscreen: false,
            affectsInputRegion: false,
        });
        this._chromeInstalled = true;
        Main.layoutManager.trackChrome(this._hud.getInteractiveActor(), {
            affectsStruts: false,
            trackFullscreen: false,
            affectsInputRegion: true,
        });
        this._panelChromeTracked = true;
        // Native Tab navigation needs a focus group even for nonmodal chrome.
        // Register only the bounded panel; desktop input remains ungrabbed.
        this._hudFocusManager = St.FocusManager.get_for_stage(global.stage);
        this._hudFocusManager.add_group(this._hud.getInteractiveActor());
        this._syncHudSize();
        this._stageSizeChangedId = global.stage.connect('notify::width', () => this._syncHudSize());
        this._stageHeightChangedId = global.stage.connect('notify::height', () => this._syncHudSize());
        this._workAreasChangedId = global.display.connect('workareas-changed', () => this._syncHudSize());
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => this._syncHudSize());
        this._scaleChangedId = St.ThemeContext.get_for_stage(global.stage).connect(
            'notify::scale-factor', () => this._syncHudSize()
        );
        this._clockId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (this._hud?.visible)
                this._hud.refreshClock();
            return GLib.SOURCE_CONTINUE;
        });
        this._gcRefreshId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            if (this._lastGoodStatus?.mode === 'startup')
                this._loadGcProfiles();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _syncVisibility() {
        if (!this._hud)
            return;
        const atSessionBoundary = Main.sessionMode.isLocked || Main.sessionMode.isGreeter;
        if (this._startupIndicator)
            this._startupIndicator.visible = this._lastGoodStatus?.mode === 'startup' &&
                this._lastGoodStatus.sessionId === this._currentSessionId && !atSessionBoundary;
        if (!this._dismissed && atSessionBoundary &&
            this._startupCanAutoDismiss(this._lastGoodStatus))
            this._recordStartupDismissal(this._lastGoodStatus, 'session-boundary');
        // Do not render or reserve input before a complete, valid document is
        // available.  In particular, extension enablement must be passive
        // while GNOME is bringing up the session and display stack.
        const eligible = this._lastGoodStatus?.showOnStartup === true || this._startupReopened;
        const visible = Boolean(this._lastGoodStatus) && eligible && !this._dismissed &&
            !atSessionBoundary;
        const becameVisible = visible && !this._hud.visible;
        this._hud.visible = visible;
        if (visible) {
            if (becameVisible)
                this._hud.refreshVisibleGc();
            this._hud.scheduleProgressFill();
        }
    }

    _syncWorkspaceMenuVisibility() {
        this._workspaceSwitches?.setVisible(!Main.sessionMode.isLocked && !Main.sessionMode.isGreeter);
    }

    _scheduleLoad() {
        if (this._reloadTimeout)
            return;
        this._reloadTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._reloadTimeout = 0;
            this._loadStatus();
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleSessionIdRetry() {
        if (this._sessionIdRetryId || !this._hud)
            return;
        this._sessionIdRetryId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            1000,
            () => {
                this._sessionIdRetryId = 0;
                this._resolveCurrentSessionId();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _resolveCurrentSessionId() {
        if (!this._hud || this._currentSessionId || this._sessionIdResolvePending)
            return;
        const epoch = this._enableEpoch;
        this._sessionIdResolvePending = true;
        Gio.DBus.session.call(
            DBUS_NAME,
            DBUS_PATH,
            DBUS_INTERFACE,
            'GetNameOwner',
            new GLib.Variant('(s)', [SESSION_MANAGER_NAME]),
            new GLib.VariantType('(s)'),
            Gio.DBusCallFlags.NONE,
            2000,
            this._cancellable,
            (connection, result) => {
                if (!this._ownsEpoch(epoch))
                    return;
                this._sessionIdResolvePending = false;
                try {
                    const [owner] = connection.call_finish(result).deepUnpack();
                    this._currentSessionId = GLib.compute_checksum_for_string(
                        GLib.ChecksumType.SHA256,
                        String(owner),
                        -1
                    ).slice(0, 16);
                    this._loadStatus();
                } catch (error) {
                    console.warn(
                        `Login HUD could not identify the current GNOME session: ${error.message}`
                    );
                    this._scheduleSessionIdRetry();
                }
            }
        );
    }

    _isCurrentOperation(status) {
        return status?.operationId === this._lastGoodStatus?.operationId &&
            sameOperationContext(status?.operationContext, this._lastGoodStatus?.operationContext);
    }

    _loadStatus() {
        if (!this._currentSessionId) {
            this._resolveCurrentSessionId();
            return;
        }
        const epoch = this._enableEpoch;
        const serial = ++this._loadSerial;
        this._statusFile.load_contents_async(this._cancellable, (file, result) => {
            if (!this._ownsEpoch(epoch) || serial !== this._loadSerial)
                return;
            try {
                const [, bytes] = file.load_contents_finish(result);
                const parsed = normaliseStatus(JSON.parse(new TextDecoder().decode(bytes)));
                // Documents for any mode other than startup are ignored.
                if (!parsed)
                    return;
                if (parsed.sessionId !== this._currentSessionId) {
                    this._lastGoodStatus = null;
                    this._syncVisibility();
                    return;
                }
                const previousContext = this._lastGoodStatus?.operationContext;
                const isNewSessionOrMode = parsed.sessionId !== this._activeSessionId ||
                    parsed.mode !== this._activeMode ||
                    parsed.operationId !== this._activeOperationId ||
                    parsed.startedAt !== this._activeStartedAt ||
                    Boolean(parsed.operationContext && !sameOperationContext(parsed.operationContext, previousContext));
                if (isNewSessionOrMode) {
                    this._dismissed = false;
                    this._startupReopened = false;
                    this._startupAbortPending = false;
                    this._activeSessionId = parsed.sessionId;
                    this._activeMode = parsed.mode;
                    this._activeOperationId = parsed.operationId;
                    this._activeStartedAt = parsed.startedAt;
                    this._hud.resetExpansion();
                }
                if (this._startupDismissalMatches(parsed)) {
                    this._dismissed = true;
                } else if (!this._startupReopened && this._startupPresentationIsStale(parsed)) {
                    this._recordStartupDismissal(parsed, 'stale-completion');
                }
                this._lastGoodStatus = parsed;
                this._loadAlerts();
                this._loadGcProfiles();
                this._startupAbortPending = !startupRestorationTerminal(parsed) && this._startupAbortMatches(parsed);
                if (parsed.showOnStartup || this._startupReopened) {
                    this._installHudChrome();
                    this._hud.setStatus(parsed);
                    this._hud.setStartupAbortPending(this._startupAbortPending);
                }
                this._syncVisibility();
            } catch (error) {
                if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                    if (!this._lastGoodStatus)
                        this._hud.setTransportNotice('Waiting for session status…');
                    return;
                }
                this._hud.setTransportNotice(`Waiting for a valid status update: ${error.message}`);
            }
        });
    }

    _loadAlerts() {
        if (!this._hud || !this._alertsFile || this._lastGoodStatus?.mode !== 'startup')
            return;
        const epoch = this._enableEpoch;
        const serial = ++this._alertsSerial;
        const file = this._alertsFile;
        file.query_info_async('standard::size,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT, this._cancellable, (_file, result) => {
                if (!this._ownsEpoch(epoch) || serial !== this._alertsSerial)
                    return;
                try {
                    const info = file.query_info_finish(result);
                    if (info.get_file_type() !== Gio.FileType.REGULAR || info.get_size() > 2 * 1024 * 1024)
                        throw new Error('Invalid owned-system report file');
                    file.load_contents_async(this._cancellable, (_source, contents) => {
                        if (!this._ownsEpoch(epoch) || serial !== this._alertsSerial || this._lastGoodStatus?.mode !== 'startup')
                            return;
                        try {
                            const [, bytes] = file.load_contents_finish(contents);
                            this._hud.setAlerts(normalizeAlerts(JSON.parse(new TextDecoder().decode(bytes))));
                        } catch {
                            this._hud.setAlerts(null, 'Звіт власних систем недоступний або пошкоджений; це не означає, що все справне.');
                        }
                    });
                } catch {
                    this._hud.setAlerts(null, 'Очікую звіт власних систем. Перевірка: wsctl alerts scan');
                }
            });
    }

    _loadGcProfiles() {
        if (!this._hud || !this._gcStatusFile || this._lastGoodStatus?.mode !== 'startup')
            return;
        const epoch = this._enableEpoch;
        const serial = ++this._gcSerial;
        const file = this._gcStatusFile;
        file.query_info_async('standard::size,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT, this._cancellable, (_file, result) => {
            if (!this._ownsEpoch(epoch) || serial !== this._gcSerial || this._lastGoodStatus?.mode !== 'startup')
                return;
            try {
                const info = file.query_info_finish(result);
                if (info.get_file_type() !== Gio.FileType.REGULAR || info.get_size() > GC_MAX_STATUS_BYTES)
                    throw new Error('Invalid GC profile status file');
                file.load_contents_async(this._cancellable, (_source, contents) => {
                    if (!this._ownsEpoch(epoch) || serial !== this._gcSerial || this._lastGoodStatus?.mode !== 'startup')
                        return;
                    try {
                        const [, bytes] = file.load_contents_finish(contents);
                        if (bytes.length > GC_MAX_STATUS_BYTES)
                            throw new Error('Invalid GC profile status file');
                        this._hud.setGcProfiles(normalizeGcProfiles(
                            JSON.parse(new TextDecoder().decode(bytes))
                        ));
                    } catch (error) {
                        if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                            this._hud.setGcProfiles(null, 'Звіт GC-профілів ще недоступний.');
                        else
                            this._hud.setGcProfiles(null,
                                'Звіт GC-профілів недоступний або пошкоджений; це не означає, що все справне.');
                    }
                });
            } catch (error) {
                if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    this._hud.setGcProfiles(null, 'Звіт GC-профілів ще недоступний.');
                else
                    this._hud.setGcProfiles(null,
                        'Звіт GC-профілів недоступний або пошкоджений; це не означає, що все справне.');
            }
        });
    }

    _ackAlert(source, code) {
        if (this._lastGoodStatus?.mode !== 'startup' ||
            !/^[a-z0-9][a-z0-9_.-]{0,79}$/.test(source) || !/^[a-z0-9][a-z0-9_.-]{0,79}$/.test(code))
            return;
        const epoch = this._enableEpoch;
        try {
            const process = Gio.Subprocess.new([
                GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'wsctl']),
                'alerts', 'ack', source, code,
            ], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            process.wait_check_async(this._cancellable, (_process, result) => {
                if (!this._ownsEpoch(epoch))
                    return;
                try {
                    process.wait_check_finish(result);
                    this._loadAlerts();
                } catch {
                    this._hud.setTransportNotice('Не вдалося позначити повідомлення переглянутим.');
                }
            });
        } catch {
            this._hud?.setTransportNotice('Команда wsctl alerts недоступна.');
        }
    }

    _openErrorLog(path) {
        if (!path) {
            this._hud?.reportLogLaunchFailure('no local error_log_path was supplied.');
            return;
        }

        const epoch = this._enableEpoch;
        const uri = Gio.File.new_for_path(path).get_uri();
        try {
            this._dismissed = true;
            this._syncVisibility();
            Gio.AppInfo.launch_default_for_uri_async(uri, null, this._cancellable, (_source, result) => {
                if (!this._ownsEpoch(epoch))
                    return;
                try {
                    Gio.AppInfo.launch_default_for_uri_finish(result);
                } catch (error) {
                    this._dismissed = false;
                    this._syncVisibility();
                    this._hud?.reportLogLaunchFailure(error.message);
                }
            });
        } catch (error) {
            this._dismissed = false;
            this._syncVisibility();
            this._hud?.reportLogLaunchFailure(error.message);
        }
    }
}

const WORKSPACE_ICON_LIMIT = 4;
const WORKSPACE_SCROLL_INTERVAL_MS = 200;
// wsctl ends a procedure after three minutes. A command may first wait for a
// running procedure, so the dialog gives it four minutes more.
const WORKSPACE_APPLY_TIMEOUT = '420s';

let WorkspaceStateSlider = null;

function createWorkspaceSlider(value) {
    WorkspaceStateSlider ??= GObject.registerClass(class WorkspaceStateSlider extends Slider {
        get value() {
            return super.value;
        }

        set value(value) {
            if (Number.isFinite(value))
                super.value = Math.round(Math.max(0, Math.min(1, value)) * 2) / 2;
        }

        _getMinimumIncrement() {
            return 0.5;
        }

        _setCurrentValue(_actor, value) {
            // GNOME 46's BarLevel ATK setter writes the backing value directly.
            // Route accessible writes through the same discrete property.
            this.value = value;
        }

        vfunc_key_press_event(event) {
            const key = event.get_key_symbol();
            const rtl = this.get_text_direction() === Clutter.TextDirection.RTL;
            switch (key) {
            case Clutter.KEY_Left:
                this.value += rtl ? 0.5 : -0.5;
                break;
            case Clutter.KEY_Right:
                this.value += rtl ? -0.5 : 0.5;
                break;
            case Clutter.KEY_Up:
                this.value += 0.5;
                break;
            case Clutter.KEY_Down:
                this.value -= 0.5;
                break;
            case Clutter.KEY_Home:
                this.value = 0;
                break;
            case Clutter.KEY_End:
                this.value = 1;
                break;
            default:
                return super.vfunc_key_press_event(event);
            }
            return Clutter.EVENT_STOP;
        }

        vfunc_key_release_event(event) {
            // Do not let the modal dialog's default Apply button consume
            // the release of a key pressed on a slider.
            if ([Clutter.KEY_space, Clutter.KEY_Return, Clutter.KEY_KP_Enter,
                Clutter.KEY_ISO_Enter].includes(event.get_key_symbol()))
                return Clutter.EVENT_STOP;
            return Clutter.EVENT_PROPAGATE;
        }

        vfunc_scroll_event(_event) {
            // The dialog is vertically scrollable; a wheel over a row must
            // not accidentally queue a workspace transition.
            return Clutter.EVENT_PROPAGATE;
        }
    });
    return new WorkspaceStateSlider(value);
}

class WorkspaceSwitchMenu {
    install() {
        this._rowsData = [];
        this._enabled = null;
        this._profiles = [];
        this._profileWorkspaces = new Map();
        this._selectedProfile = null;
        this._currentProfile = null;
        // What the user chose and has not applied: a profile, or slider positions.
        this._profilePicked = false;
        this._edits = new Map();
        this._busy = false;
        this._lastSave = null;
        this._job = null;
        this._result = null;
        this._unseen = '';
        this._listFailed = false;
        this._manageView = 0;
        this._listError = '';
        this._switchFile = Gio.File.new_for_path(GLib.build_filenamev([
            GLib.get_user_runtime_dir(), STATUS_DIRECTORY, SWITCH_STATUS_FILENAME,
        ]));
        this._idleIds = new Set();
        this._signals = [];
        this._windowSignals = [];
        this._panelProfileConfigured = false;
        this._panelProfileWatches = new Map();
        this._panelRefreshId = 0;
        this._panelRefreshDirty = false;

        this._button = new PanelMenu.Button(0, 'Workspaces');
        const box = new St.BoxLayout({style_class: 'workspace-indicator-box'});
        this._icon = new St.Icon({style_class: 'system-status-icon workspace-indicator-icon', visible: false});
        this._label = new St.Label({
            style_class: 'workspace-indicator-label', y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._icon);
        box.add_child(this._label);
        this._button.add_child(box);

        // The list section closes the menu when a workspace row is activated.
        this._list = new PopupMenu.PopupMenuSection();
        this._button.menu.addMenuItem(this._list);
        this._button.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const manage = new PopupMenu.PopupImageMenuItem('Manage…', 'preferences-system-symbolic');
        manage.connect('activate', () => this._openManage());
        this._button.menu.addMenuItem(manage);
        this._button.menu.connect('open-state-changed', (_menu, open) => {
            if (open) {
                this._syncLabel();
                this._renderMenu();
                const newlyConfigured = !this._panelProfileConfigured && this._syncPanelProfileWatches();
                if (this._panelProfileConfigured && (newlyConfigured || this._panelWatchIncomplete || this._listError))
                    this._queuePanelRefresh();
            }
            this._watchWindows();
        });
        this._button.menu.actor.connect('key-press-event', (_actor, event) => this._onMenuKey(event));
        this._button.connect('scroll-event', (_actor, event) => this._onScroll(event));
        this._listRequest = null;

        const manager = global.workspace_manager;
        for (const signal of ['active-workspace-changed', 'workspace-added', 'workspace-removed', 'workspaces-reordered'])
            this._track(manager, signal, () => this._gnomeChanged());
        this._settings = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
        this._track(this._settings, 'changed::workspace-names', () => this._gnomeChanged());
        this._syncLabel();
        // Left of the top bar, right after Activities.
        Main.panel.addToStatusArea('workspace-switches', this._button, 1, 'left');
        this._placeAfterActivities();
        // GNOME re-adds Activities after the existing items whenever the
        // session mode changes, for example on unlock.
        this._track(Main.sessionMode, 'updated', () => this._placeAfterActivities());
        if (this._syncPanelProfileWatches())
            this._loadList();
    }

    setVisible(visible) {
        this._button.visible = visible;
        if (!visible)
            this._hideManage();
    }

    destroy() {
        this._stopJob();
        this._clearPanelRefresh();
        for (const watch of this._panelProfileWatches.values()) {
            watch.monitor.disconnect(watch.signal);
            watch.monitor.cancel();
        }
        this._panelProfileWatches.clear();
        for (const id of this._idleIds)
            GLib.Source.remove(id);
        this._idleIds.clear();
        this._disconnectAll(this._signals);
        this._disconnectAll(this._windowSignals);
        this._settings = null;
        const dialog = this._manage?.dialog;
        this._manage = null;
        const button = this._button;
        this._button = null;
        this._cancelList();
        try {
            dialog?.destroy();
        } catch (error) {
            console.warn(`Login HUD could not close the workspace dialog: ${error.message}`);
        }
        button?.destroy();
    }

    _disconnectAll(list) {
        for (const [object, id] of list.splice(0)) {
            try {
                object.disconnect(id);
            } catch (error) {
                console.warn(`Login HUD could not disconnect a workspace signal: ${error.message}`);
            }
        }
    }

    _track(object, signal, callback) {
        this._signals.push([object, object.connect(signal, callback)]);
    }

    _placeAfterActivities() {
        const container = this._button?.container;
        const box = container?.get_parent();
        const activities = Main.panel.statusArea?.activities?.container;
        if (!box || activities?.get_parent() !== box)
            return;
        const children = box.get_children();
        const at = children.indexOf(activities);
        const current = children.indexOf(container);
        if (current !== at + 1)
            box.set_child_at_index(container, current < at ? at : at + 1);
    }

    // GNOME workspaces and the panel menu

    _gnomeNames() {
        const count = global.workspace_manager.get_n_workspaces();
        return Array.from({length: count}, (_value, index) => Meta.prefs_get_workspace_name(index));
    }

    _activeIndex() {
        return global.workspace_manager.get_active_workspace_index();
    }

    _currentName() {
        return Meta.prefs_get_workspace_name(this._activeIndex());
    }

    _gnomeChanged() {
        if (!this._button)
            return;
        this._syncLabel();
        // Rows are built only while the menu is open; they are rebuilt on opening.
        if (this._button.menu.isOpen)
            this._renderMenu();
        this._watchWindows();
        if (this._manage?.open)
            this._syncAll();
    }

    _activateIndex(index) {
        const target = index < 0 ? null : global.workspace_manager.get_workspace_by_index(index);
        if (!target)
            return false;
        target.activate(global.get_current_time());
        return true;
    }

    // The row that triggered a switch is destroyed when the menu rebuilds, so close
    // first and switch from an idle callback.
    _switchAfterClose(index) {
        this._button.menu.close();
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleIds.delete(id);
            if (this._button)
                this._activateIndex(index);
            return GLib.SOURCE_REMOVE;
        });
        this._idleIds.add(id);
    }

    _onMenuKey(event) {
        const symbol = event.get_key_symbol();
        let digit = symbol - Clutter.KEY_1;
        if (digit < 0 || digit > 8)
            digit = symbol - Clutter.KEY_KP_1;
        if (digit < 0 || digit > 8)
            return Clutter.EVENT_PROPAGATE;
        if (digit < global.workspace_manager.get_n_workspaces())
            this._switchAfterClose(digit);
        return Clutter.EVENT_STOP;
    }

    _onScroll(event) {
        const direction = event.get_scroll_direction();
        let step = 0;
        if (direction === Clutter.ScrollDirection.UP || direction === Clutter.ScrollDirection.LEFT)
            step = -1;
        else if (direction === Clutter.ScrollDirection.DOWN || direction === Clutter.ScrollDirection.RIGHT)
            step = 1;
        else if (direction === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            step = Math.sign(dy || dx);
        }
        if (!step)
            return Clutter.EVENT_PROPAGATE;
        const time = event.get_time();
        if (this._lastScroll !== undefined && time - this._lastScroll < WORKSPACE_SCROLL_INTERVAL_MS)
            return Clutter.EVENT_STOP;
        this._lastScroll = time;
        const index = this._activeIndex() + step;
        // No wrap-around at either end.
        if (index >= 0 && index < global.workspace_manager.get_n_workspaces())
            this._activateIndex(index);
        return Clutter.EVENT_STOP;
    }

    // Open windows of a workspace as unique applications, in stable window order.
    _workspaceApps(workspace) {
        const tracker = Shell.WindowTracker.get_default();
        const apps = new Map();
        const windows = workspace.list_windows()
            .filter(window => !window.skip_taskbar && !window.is_on_all_workspaces() &&
                !window.is_override_redirect())
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
        for (const window of windows) {
            const app = tracker.get_window_app(window);
            if (app && !apps.has(app.get_id()))
                apps.set(app.get_id(), app);
        }
        return [...apps.values()];
    }

    _menuRow(index, name, current) {
        const item = new PopupMenu.PopupBaseMenuItem({
            style_class: current ? 'workspace-menu-row workspace-menu-current' : 'workspace-menu-row',
        });
        item.badge = new St.Label({
            text: String(index + 1), y_align: Clutter.ActorAlign.CENTER,
            style_class: current ? 'workspace-menu-badge workspace-menu-badge-current' : 'workspace-menu-badge',
        });
        item.label = new St.Label({
            text: name, x_expand: true, y_align: Clutter.ActorAlign.CENTER,
            style_class: current ? 'workspace-menu-name workspace-menu-name-current' : 'workspace-menu-name',
        });
        item.apps = new St.BoxLayout({style_class: 'workspace-menu-apps', y_align: Clutter.ActorAlign.CENTER});
        const apps = this._workspaceApps(global.workspace_manager.get_workspace_by_index(index));
        for (const app of apps.slice(0, WORKSPACE_ICON_LIMIT))
            item.apps.add_child(app.create_icon_texture(16));
        if (apps.length > WORKSPACE_ICON_LIMIT) {
            item.more = new St.Label({
                text: `+${apps.length - WORKSPACE_ICON_LIMIT}`, y_align: Clutter.ActorAlign.CENTER,
                style_class: 'workspace-menu-more',
            });
            item.apps.add_child(item.more);
        }
        item.add_child(item.badge);
        item.add_child(item.label);
        item.add_child(item.apps);
        item.connect('activate', () => this._switchAfterClose(index));
        return item;
    }

    _renderMenu() {
        if (!this._button)
            return;
        this._list.removeAll();
        const current = this._activeIndex();
        this._gnomeNames().forEach((name, index) =>
            this._list.addMenuItem(this._menuRow(index, name, index === current)));
    }

    // Window signals exist only while the menu is open.
    _watchWindows() {
        this._disconnectAll(this._windowSignals);
        if (!this._button?.menu.isOpen)
            return;
        const manager = global.workspace_manager;
        for (let index = 0; index < manager.get_n_workspaces(); index++) {
            const workspace = manager.get_workspace_by_index(index);
            for (const signal of ['window-added', 'window-removed']) {
                this._windowSignals.push([workspace, workspace.connect(signal, () => {
                    if (this._button?.menu.isOpen)
                        this._renderMenu();
                })]);
            }
        }
    }

    _syncLabel() {
        if (!this._button)
            return;
        this._syncStatus();
    }

    _profileTitle(id) {
        const names = new Map(this._rowsData.map(row => [row.id, row.name]));
        if (names.has(id))
            return names.get(id);
        const parts = id.split(/[-_]+/u).filter(Boolean);
        const separator = parts.every(part => names.has(part)) ? ' & ' : ' ';
        return parts.map(part => names.get(part) ?? part[0].toUpperCase() + part.slice(1)).join(separator);
    }

    _syncStatus() {
        if (!this._button)
            return;
        const busy = Boolean(this._job);
        let base;
        if (this._enabled ?? this._panelProfileConfigured) {
            let label = 'Custom workspaces';
            let closest = '';
            if (busy) {
                label = 'Updating profile…';
            } else if (this._listError) {
                label = 'Profile unavailable';
            } else if (this._currentProfile) {
                label = this._profileTitle(this._currentProfile);
            } else if (!this._rowsData.length) {
                label = 'Checking profile…';
            } else {
                const match = closestProfile(this._rowsData, this._profiles, this._profileWorkspaces);
                if (match) {
                    const title = this._profileTitle(match.id);
                    const names = ids => ids.map(id => this._rowsData.find(row => row.id === id).name);
                    const added = names(match.added);
                    const missing = names(match.missing);
                    // A bare profile name would read as that profile, so an exact
                    // member match keeps the custom label.
                    if (added.length || missing.length)
                        label = [title, ...added.map(name => `+ ${name}`), ...missing.map(name => `− ${name}`)].join(' ');
                    closest = [added.length && `additional: ${added.join(', ')}`,
                        missing.length && `missing: ${missing.join(', ')}`].filter(Boolean).join('; ');
                    closest = `Custom workspaces, closest desktop profile ${title}, ${closest || 'same workspaces'}`;
                }
            }
            this._label.text = label;
            base = this._currentProfile && !busy && !this._listError ? `Desktop profile ${label}` : closest || label;
        } else {
            this._label.text = this._currentName();
            base = this._label.text ? `Workspace ${this._label.text}` : 'Workspaces';
        }
        // The icon marks only a running switch or a result not seen yet;
        // otherwise the name stands alone.
        const result = busy ? '' : this._listFailed ? 'critical' : this._unseen;
        this._icon.visible = busy || Boolean(result);
        this._icon.icon_name = busy ? 'content-loading-symbolic' : 'dialog-warning-symbolic';
        this._icon.style_class = 'system-status-icon workspace-indicator-icon' +
            (result ? ` workspace-result-${result}` : '');
        const message = busy ? this._progressText() : this._listError ||
            (result === 'critical' ? this._result.critical[0] :
                result && 'Some steps of the switch did not happen. Open Manage to see them.');
        this._button.accessible_name = message ? `${base} — ${message}` : base;
    }

    // wsctl

    // Observe atomic state and configuration replacements, then use an
    // authoritative asynchronous list to update the panel. Navigating between
    // native workspaces does not query the backend.
    _syncPanelProfileWatches() {
        const configDirectory = GLib.build_filenamev([GLib.get_user_config_dir(), 'workspace-state']);
        const stateDirectory = GLib.build_filenamev([GLib.get_user_data_dir(), 'workspace-state', 'lifecycle']);
        const file = path => Gio.File.new_for_path(path);
        if (!this._panelProfileConfigured && !file(`${configDirectory}/lifecycle.toml`).query_exists(null) &&
            !file(stateDirectory).query_exists(null))
            return false;
        this._panelProfileConfigured = true;
        const sources = new Map([
            [configDirectory, name => name === 'lifecycle.toml'],
            [stateDirectory, name => name === 'profile.json' || name === 'last-save.json' ||
                this._rowsData.some(row => row.id === name)],
        ]);
        for (const row of this._rowsData)
            sources.set(`${stateDirectory}/${row.id}`, name => name === 'state.json');
        for (const [path, watch] of this._panelProfileWatches) {
            if (!sources.has(path)) {
                watch.monitor.disconnect(watch.signal);
                watch.monitor.cancel();
                this._panelProfileWatches.delete(path);
            }
        }
        this._panelWatchIncomplete = false;
        for (const [path, matches] of sources) {
            if (this._panelProfileWatches.has(path))
                continue;
            try {
                const monitor = file(path).monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
                const signal = monitor.connect('changed', (_monitor, first, second) => {
                    if (matches(first?.get_basename()) || matches(second?.get_basename()))
                        this._queuePanelRefresh();
                });
                this._panelProfileWatches.set(path, {monitor, signal});
            } catch {
                // A missing or unsupported monitor can be recovered when the
                // workspace menu is next opened.
                this._panelWatchIncomplete = true;
            }
        }
        return true;
    }

    _clearPanelRefresh() {
        if (this._panelRefreshId)
            GLib.Source.remove(this._panelRefreshId);
        this._panelRefreshId = 0;
        this._panelRefreshDirty = false;
    }

    _queuePanelRefresh() {
        // A running command reloads the list when it ends. Coalesce other
        // bursts, including checkpoint publications.
        if (!this._button || this._job)
            return;
        this._panelRefreshDirty = true;
        // Keep an open editor's choices, focus and slider drag intact. Its
        // own open/apply path reads the backend; refresh passive state after
        // closing the dialog.
        if (this._manage?.open || this._listPending || this._panelRefreshId)
            return;
        this._panelRefreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._panelRefreshId = 0;
            this._loadList();
            return GLib.SOURCE_REMOVE;
        });
    }

    _run(args, timeout, cancellable = null) {
        return new Promise((resolve, reject) => {
            const wsctl = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'wsctl']);
            const process = Gio.Subprocess.new([
                '/usr/bin/timeout', '--foreground', '--kill-after=5s', timeout,
                wsctl, 'lifecycle', ...args,
            ], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            process.communicate_utf8_async(null, cancellable, (_source, result) => {
                try {
                    const [, stdout, stderr] = process.communicate_utf8_finish(result);
                    resolve({stdout, stderr, code: process.get_if_exited() ? process.get_exit_status() : -1});
                } catch (error) {
                    reject(error);
                }
            });
        });
    }

    _cancelList() {
        const request = this._listRequest;
        this._listRequest = null;
        this._listPending = false;
        request?.cancel();
    }

    async _loadList() {
        if (!this._button || this._listPending || this._job)
            return;
        this._clearPanelRefresh();
        const request = this._listRequest = new Gio.Cancellable();
        this._listPending = true;
        this._syncAll();
        let report = null;
        let error = '';
        let failed = false;
        try {
            const {stdout, stderr, code} = await this._run(['list', '--json'], '10s', request);
            if (code === 127)
                throw new Error('Workspace controls require Workspace State.');
            if (code === 124 || code === 137)
                throw new Error('Workspace State did not answer the workspace list in time.');
            if (code !== 0)
                throw new Error(commandError(stderr));
            report = normalizeLifecycleList(JSON.parse(stdout));
        } catch (failure) {
            error = workspaceMessage(failure.message);
            failed = true;
        }
        if (!this._button || this._listRequest !== request)
            return;
        this._listRequest = null;
        this._listPending = false;
        this._enabled = report?.enabled ?? null;
        if (report && !report.enabled)
            error = 'Workspace lifecycle is not turned on in Workspace State.';
        else if (report && !report.workspaces.length)
            error = 'No named workspaces are configured.';
        const usable = report?.enabled ? report : null;
        this._listError = error;
        this._listFailed = failed;
        this._rowsData = usable?.workspaces ?? [];
        this._profiles = usable?.profiles ?? [];
        this._profileWorkspaces = usable?.profileWorkspaces ?? new Map();
        this._currentProfile = usable?.currentProfile ?? null;
        this._busy = usable?.busy ?? false;
        this._lastSave = usable?.lastSave ?? null;
        if (!this._profilePicked || (this._selectedProfile && !this._profiles.includes(this._selectedProfile))) {
            this._profilePicked = false;
            this._selectedProfile = this._currentProfile;
        }
        for (const id of this._edits.keys()) {
            if (!this._rowsData.some(row => row.id === id))
                this._edits.delete(id);
        }
        this._syncPanelProfileWatches();
        this._renderManageRows();
        this._syncAll();
        if (this._panelRefreshDirty)
            this._queuePanelRefresh();
    }

    // The arguments of `apply`: only what the user chose.
    _choices() {
        if (this._listPending || this._listError)
            return [];
        if (this._selectedProfile)
            return this._profilePicked ? ['--profile', this._selectedProfile] : [];
        return [...this._edits].map(([id, state]) => `${id}=${state}`);
    }

    // wsctl records the choices at once, so later choices start from them.
    _recordChoices() {
        const members = this._profileWorkspaces.get(this._selectedProfile);
        for (const row of this._rowsData) {
            if (row.desired === 'unknown')
                continue;
            if (!members)
                row.desired = this._edits.get(row.id) ?? row.desired;
            else if (!members.includes(row.id))
                row.desired = 'parked';
            else if (row.desired === 'parked')
                row.desired = 'active';
        }
        this._currentProfile = this._selectedProfile;
        this._profilePicked = false;
        this._edits.clear();
    }

    async _apply() {
        const choices = this._choices();
        if (!choices.length)
            return;
        // A further Apply joins the running switch: the answers of all commands
        // make one result.
        const job = this._job ??= this._startJob();
        job.view = this._manageView;
        job.pending++;
        this._result = null;
        this._unseen = '';
        this._recordChoices();
        this._syncAll();
        let outcome;
        try {
            const {stdout, stderr, code} = await this._run(['apply', ...choices], WORKSPACE_APPLY_TIMEOUT);
            outcome = switchOutcome(code, stdout, stderr);
        } catch (error) {
            outcome = {critical: [`The switch did not finish: ${workspaceMessage(error.message)}`], rows: []};
        }
        if (!this._button || this._job !== job)
            return;
        // A later answer replaces an earlier row of the same workspace only.
        for (const row of outcome.rows)
            job.rows.set(row.id || Symbol('answer'), row.lines);
        for (const line of outcome.critical)
            job.critical.add(line);
        if (--job.pending)
            return;
        this._stopJob();
        this._result = {critical: [...job.critical], notes: [...job.rows.values()].flat()};
        const result = this._result.critical.length ? 'critical' : this._result.notes.length ? 'note' : '';
        if (!this._manage?.open)
            this._unseen = result;
        else if (!result && job.view === this._manageView && !this._profilePicked && !this._edits.size)
            this._hideManage();
        this._syncAll();
        await this._loadList();
    }

    _startJob() {
        // Times in the status file have whole seconds.
        const job = {started: Math.floor(Date.now() / 1000) * 1000, status: null,
            pending: 0, rows: new Map(), critical: new Set()};
        job.timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this._readSwitchStatus(job);
            return GLib.SOURCE_CONTINUE;
        });
        return job;
    }

    _stopJob() {
        if (this._job)
            GLib.Source.remove(this._job.timer);
        this._job = null;
    }

    // Progress of this run only: an older file belongs to an earlier switch.
    _readSwitchStatus(job) {
        this._switchFile.load_contents_async(null, (file, result) => {
            try {
                const [, bytes] = file.load_contents_finish(result);
                const status = normalizeSwitchStatus(JSON.parse(new TextDecoder().decode(bytes)));
                if (this._button && this._job === job && status.startedAt >= job.started) {
                    job.status = status;
                    this._syncAll();
                }
            } catch {
                // Not written yet; the answer of the command is the result.
            }
        });
    }

    _progressText() {
        return this._job.status ? this._job.status.message || 'Switching workspaces…' :
            'A running procedure has to end first…';
    }

    // Manage dialog

    _openManage() {
        if (!this._button)
            return;
        if (!this._manage)
            this._buildManage();
        const manage = this._manage;
        if (!manage.open) {
            this._edits.clear();
            this._profilePicked = false;
            this._selectedProfile = this._currentProfile;
            this._renderProfileMembers();
            if (Main.overview?.visible)
                Main.overview.hide();
            if (!manage.dialog.open(global.get_current_time()))
                return;
            manage.open = true;
            this._manageView++;
        }
        // The result stays in the dialog until the next Apply.
        this._unseen = '';
        this._syncAll();
        this._loadList();
    }

    _hideManage() {
        const manage = this._manage;
        if (!manage?.open)
            return;
        manage.open = false;
        this._cancelSliderDrags();
        manage.dialog.close();
    }

    _buildManage() {
        const dialog = new ModalDialog.ModalDialog({styleClass: 'workspace-manage-dialog', destroyOnClose: false});
        const title = new St.Label({text: 'Workspaces', style_class: 'workspace-manage-title'});
        const message = new St.Label({style_class: 'workspace-manage-message', visible: false});
        message.clutter_text.line_wrap = true;
        const rows = new St.BoxLayout({vertical: true, style_class: 'workspace-manage-rows'});
        const profileMembers = new St.BoxLayout({vertical: true, visible: false,
            style_class: 'workspace-manage-members'});
        const profileRows = new St.BoxLayout({vertical: true, style_class: 'workspace-manage-profiles',
            visible: false, y_align: Clutter.ActorAlign.START});
        const content = new St.BoxLayout({vertical: true, x_expand: true});
        content.add_child(rows);
        content.add_child(profileMembers);
        const scroll = new St.ScrollView({
            style_class: 'workspace-manage-scroll', child: content, x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        const detailHeading = new St.Label({text: 'Included workspaces',
            style_class: 'workspace-manage-section-title', visible: false});
        const details = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'workspace-manage-details'});
        details.add_child(detailHeading);
        details.add_child(scroll);
        const narrow = (Main.layoutManager?.primaryMonitor?.width ?? 1024) < 680;
        const profileScroll = new St.ScrollView({child: profileRows,
            style_class: 'workspace-manage-profile-scroll', visible: false,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
            y_align: Clutter.ActorAlign.START});
        const height = Main.layoutManager?.primaryMonitor?.height ?? 768;
        // The list of yellow lines takes its share of the screen and scrolls.
        const reportHeight = Math.max(60, Math.min(160, Math.floor((height - 240) / 3)));
        const maxHeight = Math.max(100, Math.min(420, (height - 240 - reportHeight) / (narrow ? 2 : 1)));
        profileScroll.style = `max-height: ${Math.floor(maxHeight)}px;`;
        scroll.style = `max-height: ${Math.floor(maxHeight)}px;`;
        const columns = new St.BoxLayout({x_expand: true, style_class: 'workspace-manage-columns', vertical: narrow});
        columns.add_child(profileScroll);
        columns.add_child(details);
        const report = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'workspace-manage-report'});
        const reportScroll = new St.ScrollView({
            style_class: 'workspace-manage-report-scroll', child: report, x_expand: true, visible: false,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        reportScroll.style = `max-height: ${reportHeight}px;`;
        const progressLabel = new St.Label({style_class: 'workspace-manage-progress-label', visible: false});
        progressLabel.clutter_text.line_wrap = true;
        const track = new St.Widget({
            style_class: 'workspace-manage-progress-track', x_expand: true, height: 7, visible: false,
            layout_manager: new Clutter.BinLayout(),
        });
        const fill = new St.Widget({
            style_class: 'workspace-manage-progress-fill', x_align: Clutter.ActorAlign.FILL,
            x_expand: true, y_expand: true, scale_x: 0,
        });
        track.add_child(fill);
        for (const child of [title, message, columns, progressLabel, track, reportScroll])
            dialog.contentLayout.add_child(child);
        const manage = this._manage = {
            dialog, message, rows, profileRows, profileMembers, detailHeading, profileScroll, scroll,
            report, reportScroll, reportKey: '', progressLabel, track, fill, open: false,
            controls: [], profileControls: [],
        };
        dialog.connect('closed', () => {
            manage.open = false;
            if (this._manage === manage) {
                this._cancelSliderDrags();
                if (this._panelRefreshDirty)
                    this._queuePanelRefresh();
            }
        });
        dialog.connect('destroy', () => {
            if (this._manage !== manage)
                return;
            this._manage = null;
            if (!this._panelProfileConfigured)
                this._cancelList();
            else if (this._panelRefreshDirty)
                this._queuePanelRefresh();
            this._edits.clear();
            this._profilePicked = false;
        });
        manage.closeButton = dialog.addButton({
            label: 'Cancel', key: Clutter.KEY_Escape, action: () => this._hideManage(),
        });
        manage.applyButton = dialog.addButton({
            label: 'Apply', default: true, action: () => this._apply(),
        });
    }

    _renderManageRows() {
        const manage = this._manage;
        if (!manage)
            return;
        this._cancelSliderDrags();
        manage.rows.destroy_all_children();
        manage.controls = [];
        this._renderProfiles();
        this._renderProfileMembers();
        for (const workspace of this._rowsData)
            this._renderWorkspaceRow(workspace);
    }

    _renderProfiles() {
        const manage = this._manage;
        const profiles = manage.profileRows;
        profiles.destroy_all_children();
        manage.profileControls = [];
        manage.profileScroll.visible = profiles.visible = this._profiles.length > 0;
        if (!profiles.visible)
            return;
        profiles.add_child(new St.Label({text: 'Desktop profile', style_class: 'workspace-manage-section-title'}));
        for (const id of [...this._profiles, null]) {
            const label = id ?? 'Custom workspaces';
            const button = new St.Button({label, can_focus: true, reactive: true, x_expand: true,
                accessible_name: id ? `Select desktop profile ${id}` : label});
            if (button.get_child?.())
                button.get_child().x_align = Clutter.ActorAlign.START;
            const current = new St.Label({text: 'Current', style_class: 'workspace-manage-current',
                y_align: Clutter.ActorAlign.CENTER, visible: false});
            const row = new St.BoxLayout({style_class: 'workspace-manage-profile-row'});
            row.add_child(button);
            const marker = new St.Bin({width: 52, child: current,
                x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.CENTER});
            row.add_child(marker);
            button.connect('clicked', () => {
                if (!this._canEdit())
                    return;
                this._selectedProfile = id;
                this._profilePicked = true;
                this._edits.clear();
                this._renderProfileMembers();
                const adjustment = manage.scroll.vadjustment ?? manage.scroll.vscroll?.adjustment;
                if (adjustment)
                    adjustment.value = 0;
                this._syncAll();
            });
            profiles.add_child(row);
            manage.profileControls.push({button, id, current});
        }
    }

    _renderProfileMembers() {
        const manage = this._manage;
        if (!manage)
            return;
        manage.profileMembers.destroy_all_children();
        const names = new Map(this._rowsData.map(workspace => [workspace.id, workspace.name]));
        for (const id of this._profileWorkspaces.get(this._selectedProfile) ?? [])
            manage.profileMembers.add_child(new St.Label({text: names.get(id), style_class: 'workspace-manage-profile-member'}));
    }

    _renderWorkspaceRow(workspace) {
        const manage = this._manage;
        const row = new St.BoxLayout({vertical: true, style_class: 'workspace-manage-row'});
        row.add_child(new St.Label({text: workspace.name, style_class: 'workspace-manage-name', x_expand: true}));
        if (workspace.desired === 'unknown') {
            row.add_child(new St.Label({text: 'Its saved state cannot be read.', style_class: 'workspace-manage-critical'}));
            manage.rows.add_child(row);
            return;
        }
        const choices = new St.BoxLayout({vertical: true, style_class: 'workspace-manage-choices',
            visible: !this._selectedProfile});
        const slider = createWorkspaceSlider(0);
        slider.style_class = 'slider workspace-manage-slider';
        slider.get_accessible().accessible_description =
            'Choose Active, Background or Parked with arrow keys or the pointer. Apply submits changes.';
        choices.add_child(slider);
        const labels = new St.BoxLayout({style_class: 'workspace-manage-slider-labels'});
        const buttons = [];
        const control = {workspace, choices, slider, buttons, dragging: false, syncing: false};
        const chooseSlider = () => {
            if (!control.syncing && !control.dragging)
                this._chooseState(workspace, LIFECYCLE_STATES[Math.round(slider.value * 2)]);
        };
        slider.connect('drag-begin', () => {
            control.dragging = this._canEdit();
        });
        slider.connect('notify::value', chooseSlider);
        slider.connect('drag-end', () => {
            if (control.dragging) {
                control.dragging = false;
                chooseSlider();
            }
        });
        slider.connect('destroy', () => {
            control.syncing = true;
            control.dragging = false;
            slider._endDragging();
        });
        for (const [index, target] of LIFECYCLE_STATES.entries()) {
            const label = lifecycleStateLabel(target);
            const button = new St.Button({label, can_focus: true, reactive: true, x_expand: true,
                x_align: [Clutter.ActorAlign.START, Clutter.ActorAlign.CENTER, Clutter.ActorAlign.END][index],
                accessible_name: `${workspace.name}: ${label}`});
            button.connect('clicked', () => this._chooseState(workspace, target));
            labels.add_child(button);
            buttons.push({target, button});
        }
        choices.add_child(labels);
        row.add_child(choices);
        manage.rows.add_child(row);
        manage.controls.push(control);
    }

    // A chosen slider is submitted, also when it ends where it started: after a
    // red result that opens what is missing.
    _chooseState(workspace, target) {
        if (this._canEdit() && !this._selectedProfile)
            this._edits.set(workspace.id, target);
        this._syncAll();
    }

    _canEdit() {
        return !this._listPending && !this._listError;
    }

    _cancelSliderDrags() {
        for (const control of this._manage?.controls ?? []) {
            if (!control.dragging)
                continue;
            control.syncing = true;
            control.dragging = false;
            control.slider._endDragging();
            const wanted = this._edits.get(control.workspace.id) ?? control.workspace.desired;
            control.slider.value = LIFECYCLE_STATES.indexOf(wanted) / 2;
            control.syncing = false;
        }
    }

    _styleChoice(button, selected, accessibleName) {
        button.accessible_name = selected ? `${accessibleName}, selected` : accessibleName;
        button.style_class = selected ? 'workspace-manage-slider-label workspace-manage-chosen' :
            'workspace-manage-slider-label';
    }

    _setEnabled(actor, enabled) {
        actor.reactive = enabled;
        actor.can_focus = enabled;
        actor.opacity = enabled ? 255 : 128;
    }

    _syncAll() {
        this._syncStatus();
        const manage = this._manage;
        if (!manage || !this._button)
            return;
        const enabled = this._canEdit();
        const custom = !this._selectedProfile;
        manage.rows.visible = custom;
        manage.detailHeading.visible = manage.profileRows.visible;
        manage.detailHeading.text = custom ? 'Workspace states' : 'Included workspaces';
        manage.profileMembers.visible = !custom;
        for (const control of manage.controls) {
            const {workspace, choices, slider, buttons} = control;
            choices.visible = custom;
            const wanted = this._edits.get(workspace.id) ?? workspace.desired;
            control.syncing = true;
            if (!enabled && control.dragging) {
                control.dragging = false;
                slider._endDragging();
            }
            if (!control.dragging)
                slider.value = LIFECYCLE_STATES.indexOf(wanted) / 2;
            control.syncing = false;
            slider.accessible_name = `${workspace.name}: ${lifecycleStateLabel(wanted)}`;
            this._setEnabled(slider, enabled && custom);
            for (const {button, target} of buttons) {
                this._styleChoice(button, custom && wanted === target,
                    `${workspace.name}: ${lifecycleStateLabel(target)}`);
                this._setEnabled(button, enabled && custom);
            }
        }
        for (const {button, id, current} of manage.profileControls) {
            const selected = this._selectedProfile === id;
            current.visible = id !== null && id === this._currentProfile;
            const name = id ? `Select desktop profile ${id}` : 'Custom workspaces';
            button.accessible_name = name + (selected ? ', selected' : '') +
                (current.visible ? ', current' : '');
            button.style_class = 'workspace-manage-profile-button' +
                (selected ? ' workspace-manage-chosen' : '') +
                (id === null ? ' workspace-manage-custom' : '');
            this._setEnabled(button, enabled);
        }
        this._setEnabled(manage.applyButton, this._choices().length > 0);
        manage.closeButton.label = this._job ? 'Close' : 'Cancel';
        manage.message.text = this._listPending && !this._job && !this._rowsData.length ? 'Loading workspace states…' :
            this._listError || (this._busy && !this._job ?
                'A switch or restore is running. Apply takes effect when it ends.' : '');
        manage.message.visible = Boolean(manage.message.text);
        this._syncProgress();
        this._syncReport();
    }

    _syncProgress() {
        const manage = this._manage;
        const rows = this._job?.status?.rows.filter(row => row.state !== 'skipped') ?? [];
        manage.progressLabel.visible = Boolean(this._job);
        manage.progressLabel.text = this._job ? this._progressText() : '';
        manage.track.visible = rows.length > 0;
        manage.fill.scale_x = rows.reduce((sum, row) =>
            sum + (row.state === 'running' ? row.fraction ?? 0 : 1), 0) / Math.max(1, rows.length);
    }

    // Progress while a command runs, then its result; and what the last save
    // could not do.
    _syncReport() {
        const manage = this._manage;
        const lines = [];
        const add = (style, texts) => lines.push(...texts.filter(Boolean).map(text => [style, text]));
        if (this._job) {
            add('progress-line', (this._job.status?.rows ?? []).filter(row => row.state !== 'skipped')
                .map(row => `${row.label}: ${row.message || (row.state === 'running' ? 'in progress' : 'done')}`));
        } else if (this._result) {
            add('critical', this._result.critical);
            add('note', this._result.notes);
        }
        if (this._lastSave) {
            add('critical', [this._lastSave.error && `The last save was not written: ${this._lastSave.error}`]);
            add('note', this._lastSave.notes.map(note => `Last save: ${note}`));
        }
        // Rebuild only on a change, so that reading a long list is not reset.
        const key = JSON.stringify(lines);
        if (key === manage.reportKey)
            return;
        manage.reportKey = key;
        manage.report.destroy_all_children();
        for (const [style, text] of lines) {
            const label = new St.Label({style_class: `workspace-manage-${style}`, text});
            label.clutter_text.line_wrap = true;
            label.clutter_text.ellipsize = 0;
            manage.report.add_child(label);
        }
        manage.reportScroll.visible = lines.length > 0;
    }
}
