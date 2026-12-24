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
    STATUS_DIRECTORY, STATUS_FILENAME, ALERTS_FILENAME, GC_STATUS_FILENAME,
    DISMISSED_FILENAME, SESSION_MANAGER_NAME, DBUS_NAME, DBUS_PATH, DBUS_INTERFACE,
    TERMINAL_STATES, GC_MAX_STATUS_BYTES, STALE_STARTUP_PRESENTATION_MS,
    normaliseStatus, normalizeAlerts, normalizeGcProfiles,
    startupRestorationTerminal, sameOperationContext,
    normalizeWorkspaceList, workspaceMessage, commandError, primaryWorkspace, defaultDesired, workspaceChanges,
    LIFECYCLE_STATES, normalizeLifecycleList, lifecycleStateLabel, lifecycleChanges, closestProfile,
    validLifecycleSlots, planLifecycleChanges, verifyLifecycleSet, lifecycleProfileTargets, lifecycleProfileFailures,
    PROFILE_PROGRESS_FILENAME, PROFILE_PROGRESS_MAX_BYTES, normalizeProfileProgress, profileProgressText,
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
            !startupRestorationTerminal(status) && status.operationState !== 'cancelling';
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
                this._startupAbortPending = !startupRestorationTerminal(parsed) &&
                    (parsed.operationState === 'cancelling' || this._startupAbortMatches(parsed));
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
const WORKSPACE_BUSY_LIMIT_US = 10 * 60 * 1000000;

let WorkspaceStateSlider = null;

function createWorkspaceSlider(value) {
    WorkspaceStateSlider ??= GObject.registerClass({
        Signals: {'choice-activated': {}},
    }, class WorkspaceStateSlider extends Slider {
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
            case Clutter.KEY_space:
            case Clutter.KEY_Return:
            case Clutter.KEY_KP_Enter:
            case Clutter.KEY_ISO_Enter:
                this.emit('choice-activated');
                break;
            default:
                return super.vfunc_key_press_event(event);
            }
            return Clutter.EVENT_STOP;
        }

        vfunc_key_release_event(event) {
            // Do not let the modal dialog's default Apply button consume
            // the release of a key used for a slider choice.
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
        this._mode = null;
        this._compactWorkspaces = false;
        this._profiles = [];
        this._profileWorkspaces = null;
        this._profileProgress = false;
        this._selectedProfile = null;
        this._currentProfile = null;
        this._lastRequestedProfile = null;
        this._lastVerifiedProfile = null;
        this._profileSelectionView = null;
        this._legacyProfileReceipt = null;
        this._profilePending = false;
        this._desired = new Map();
        this._touched = new Set();
        this._idleIds = new Set();
        this._signals = [];
        this._windowSignals = [];
        this._job = null;
        this._verification = null;
        this._manageView = 0;
        this._summary = '';
        this._lastError = '';
        this._listError = '';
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
        this._clearPoll();
        this._clearPanelRefresh();
        for (const watch of this._panelProfileWatches.values()) {
            watch.monitor.disconnect(watch.signal);
            watch.monitor.cancel();
        }
        this._panelProfileWatches.clear();
        this._stopProfileWatch(this._job);
        this._clearLockWait();
        this._cancelOverviewWait?.();
        for (const id of this._idleIds)
            GLib.Source.remove(id);
        this._idleIds.clear();
        this._disconnectAll(this._signals);
        this._disconnectAll(this._windowSignals);
        this._settings = null;
        const dialog = this._manage?.dialog;
        this._manage = null;
        this._verification = null;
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
        if (this._manage?.open && !this._job)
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
        const checkingProfile = this._verification?.progress;
        const busy = Boolean(this._job || this._backendBusy || checkingProfile);
        const error = !busy && Boolean(this._lastError || this._listError);
        let base;
        if (this._mode === 'lifecycle' || (this._mode === null && this._panelProfileConfigured)) {
            let label;
            let closest = '';
            if (busy || this._verification)
                label = 'Updating profile…';
            else if (this._listError)
                label = 'Profile unavailable';
            else if (this._currentProfile)
                label = this._profileTitle(this._currentProfile);
            else if (this._listPending)
                label = 'Checking profile…';
            else if (this._hasCurrentProfile && this._rowsData.length && this._rowsData.every(row =>
                row.phase === 'idle' && LIFECYCLE_STATES.includes(row.desired) && row.desired === row.observed)) {
                label = 'Custom workspaces';
                const match = closestProfile(this._rowsData, this._profiles, this._profileWorkspaces);
                if (match) {
                    const title = this._profileTitle(match.id);
                    const names = ids => ids.map(id => this._rowsData.find(row => row.id === id).name);
                    const added = names(match.added);
                    const missing = names(match.missing);
                    // A bare profile name would read as confirmed, so an exact member
                    // match with other priorities keeps the custom label.
                    if (added.length || missing.length)
                        label = [title, ...added.map(name => `+ ${name}`), ...missing.map(name => `− ${name}`)].join(' ');
                    closest = [added.length && `additional: ${added.join(', ')}`,
                        missing.length && `missing: ${missing.join(', ')}`].filter(Boolean).join('; ');
                    closest = `Custom workspaces, closest desktop profile ${title}, ${closest || 'same workspaces'}`;
                }
            } else
                label = 'Profile unconfirmed';
            this._label.text = label;
            base = this._currentProfile && !busy && !this._verification && !this._listError ?
                `Desktop profile ${label}` : closest || label;
        } else {
            this._label.text = this._currentName();
            base = this._label.text ? `Workspace ${this._label.text}` : 'Workspaces';
        }
        // The icon marks only a running transition or a failure; otherwise the name stands alone.
        this._icon.visible = busy || error;
        this._icon.icon_name = busy ? 'content-loading-symbolic' : 'dialog-warning-symbolic';
        const message = this._job ? this._progressText() :
            checkingProfile ? 'Checking the final desktop profile…' :
                this._backendBusy ? 'A workspace transition is in progress…' :
                (this._lastError || this._listError);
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
            [stateDirectory, name => name === PROFILE_PROGRESS_FILENAME || name === 'profile-last-verified.json' ||
                this._rowsData.some(row => row.id === name)],
        ]);
        if (this._mode === 'lifecycle') {
            for (const row of this._rowsData)
                sources.set(`${stateDirectory}/${row.id}`, name => name === 'state.json');
        }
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
        // Accepted local operations and bounded busy polling already refresh
        // the list. Coalesce other bursts, including checkpoint publications.
        if (!this._button || this._job || this._backendBusy)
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

    _clearPoll() {
        if (this._pollId)
            GLib.Source.remove(this._pollId);
        this._pollId = 0;
    }

    // While another client holds the backend, keep reading until it is idle, for a bounded time.
    _pollWhileBusy() {
        if (!this._button || !this._backendBusy || this._job)
            return;
        if (GLib.get_monotonic_time() - this._busySince > WORKSPACE_BUSY_LIMIT_US) {
            this._backendBusy = false;
            this._verification = null;
            this._listError = 'Workspace State has been busy for over 10 minutes. Open Manage to check again.';
            this._syncAll();
            return;
        }
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            this._pollId = 0;
            this._loadList();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearLockWait() {
        if (this._lockTimer)
            GLib.Source.remove(this._lockTimer);
        this._lockTimer = 0;
        const resolve = this._unlockResolve;
        this._unlockResolve = null;
        resolve?.();
    }

    // A queue step must not start while the session is locked.
    _waitUnlocked() {
        return new Promise(resolve => {
            this._unlockResolve = resolve;
            const check = () => {
                this._lockTimer = 0;
                if (!this._button || this._job?.cancelled || !Main.sessionMode.isLocked) {
                    this._unlockResolve = null;
                    resolve();
                    return;
                }
                this._lockTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                    check();
                    return GLib.SOURCE_REMOVE;
                });
            };
            check();
        });
    }

    _waitOverviewHidden() {
        const overview = Main.overview;
        if (!overview?.visible)
            return Promise.resolve(true);
        return new Promise(resolve => {
            let signal = 0;
            let timer = 0;
            let finished = false;
            const finish = hidden => {
                if (finished)
                    return;
                finished = true;
                if (signal)
                    overview.disconnect(signal);
                if (timer)
                    GLib.Source.remove(timer);
                this._cancelOverviewWait = null;
                resolve(hidden);
            };
            this._cancelOverviewWait = () => finish(false);
            signal = overview.connect('hidden', () => finish(!overview.visible));
            timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
                timer = 0;
                finish(false);
                return GLib.SOURCE_REMOVE;
            });
            try {
                overview.hide();
                if (!overview.visible)
                    finish(true);
            } catch {
                finish(false);
            }
        });
    }

    _run(args, timeout, cancellable = null, domain = 'workspace') {
        return new Promise((resolve, reject) => {
            const wsctl = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'wsctl']);
            const process = Gio.Subprocess.new([
                '/usr/bin/timeout', '--foreground', '--kill-after=5s', timeout,
                wsctl, domain, ...args,
            ], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            process.communicate_utf8_async(null, cancellable, (_source, result) => {
                try {
                    const [, stdout, stderr] = process.communicate_utf8_finish(result);
                    const code = process.get_if_exited() ? process.get_exit_status() : -1;
                    if (code === 127)
                        throw new Error('Workspace controls require Workspace State.');
                    if (code === 124 || code === 137 || code === -1)
                        throw new Error('Workspace State stopped responding. The result is unknown; check the current state before retrying.');
                    resolve({stdout, stderr, code});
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

    // The backend publishes progress in its existing atomic profile receipt.
    // Observe only the request we are submitting; the file proves no effects
    // and cannot complete the operation before the CLI and refreshed list do.
    _startProfileWatch(job, profile, ids) {
        const requestId = GLib.uuid_string_random().replace(/-/g, '');
        const directory = Gio.File.new_for_path(GLib.build_filenamev([
            GLib.get_user_data_dir(), 'workspace-state', 'lifecycle',
        ]));
        const watch = job.profileWatch = {
            requestId, profile, ids, file: directory.get_child(PROFILE_PROGRESS_FILENAME),
            cancellable: new Gio.Cancellable(), pending: false, dirty: false,
        };
        try {
            watch.monitor = directory.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, watch.cancellable);
            watch.monitorId = watch.monitor.connect('changed', (_monitor, file, otherFile) => {
                if (file?.get_basename() === PROFILE_PROGRESS_FILENAME ||
                    otherFile?.get_basename() === PROFILE_PROGRESS_FILENAME)
                    this._scheduleProfileRead(job, watch);
            });
        } catch {
            // Missing directory or unavailable monitor: the bounded local
            // reread below still observes a later atomic replacement.
        }
        this._readProfileProgress(job, watch);
        this._scheduleProfileRefresh(job, watch);
        return requestId;
    }

    _ownsProfileWatch(job, watch) {
        return Boolean(this._button && this._job === job && job.profileWatch === watch);
    }

    _scheduleProfileRefresh(job, watch) {
        watch.refreshId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            watch.refreshId = 0;
            if (this._ownsProfileWatch(job, watch)) {
                // A provider may spend a long time in one phase. Advance the
                // local elapsed estimate independently of journal updates.
                if (job.profileProgress) {
                    this._syncStatus();
                    this._syncProgress();
                }
                this._scheduleProfileRead(job, watch);
                this._scheduleProfileRefresh(job, watch);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleProfileRead(job, watch) {
        if (!this._ownsProfileWatch(job, watch))
            return;
        watch.dirty = true;
        if (watch.pending || watch.readId)
            return;
        watch.readId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 75, () => {
            watch.readId = 0;
            this._readProfileProgress(job, watch);
            return GLib.SOURCE_REMOVE;
        });
    }

    async _readProfileProgress(job, watch) {
        if (!this._ownsProfileWatch(job, watch))
            return;
        watch.pending = true;
        watch.dirty = false;
        const file = watch.file;
        const priority = GLib.PRIORITY_DEFAULT;
        const attributes = 'standard::size,standard::type,unix::device,unix::inode';
        const call = (start, finish) => new Promise((resolve, reject) => start((_source, result) => {
            try {
                resolve(finish(result));
            } catch (error) {
                reject(error);
            }
        }));
        let stream;
        try {
            const expected = await call(done => file.query_info_async(attributes, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                priority, watch.cancellable, done), result => file.query_info_finish(result));
            if (!this._ownsProfileWatch(job, watch) || expected.get_file_type() !== Gio.FileType.REGULAR ||
                expected.get_size() > PROFILE_PROGRESS_MAX_BYTES)
                return;
            stream = await call(done => file.read_async(priority, watch.cancellable, done), result => file.read_finish(result));
            if (!this._ownsProfileWatch(job, watch))
                return;
            const info = await call(done => stream.query_info_async(attributes, priority, watch.cancellable, done),
                result => stream.query_info_finish(result));
            // Match the opened descriptor to the non-symlink path observation.
            // Atomic replacement between these steps is normal; retry later.
            if (!this._ownsProfileWatch(job, watch) || info.get_file_type() !== Gio.FileType.REGULAR ||
                info.get_size() > PROFILE_PROGRESS_MAX_BYTES ||
                ['unix::device', 'unix::inode'].some(attribute =>
                    !expected.get_attribute_as_string(attribute) ||
                    info.get_attribute_as_string(attribute) !== expected.get_attribute_as_string(attribute)))
                return;
            // Read at most the observed size plus one byte, even if the file
            // grows after checking the opened descriptor.
            const buffer = new Uint8Array(info.get_size() + 1);
            let offset = 0;
            while (offset < buffer.length && this._ownsProfileWatch(job, watch)) {
                const bytes = await call(done => stream.read_bytes_async(buffer.length - offset, priority,
                    watch.cancellable, done), result => stream.read_bytes_finish(result));
                if (!bytes.get_size())
                    break;
                buffer.set(bytes.get_data(), offset);
                offset += bytes.get_size();
            }
            if (!this._ownsProfileWatch(job, watch) || offset >= buffer.length)
                return;
            const progress = normalizeProfileProgress(JSON.parse(new TextDecoder().decode(buffer.subarray(0, offset))),
                watch.requestId, watch.profile, watch.ids);
            // Missing or replaced records are expected near completion.
            if (progress && (!job.profileProgress || (progress.completed >= job.profileProgress.completed &&
                progress.elapsed >= job.profileProgress.elapsed))) {
                const now = GLib.get_monotonic_time();
                // Anchor duration to the first valid receipt. Later updates
                // may correct upwards but repeated reads do not reset it.
                if (!job.profileClock || progress.elapsed > this._profileElapsed(job, now))
                    job.profileClock = {elapsed: progress.elapsed, observedAt: now};
                job.profileProgress = progress;
                this._syncStatus();
                this._syncProgress();
            }
        } catch {
            // The progress channel is advisory.
        } finally {
            if (stream) {
                try {
                    await call(done => stream.close_async(priority, null, done), result => stream.close_finish(result));
                } catch {
                    // Closing a cancelled or already closed stream is best effort.
                }
            }
            if (this._ownsProfileWatch(job, watch)) {
                watch.pending = false;
                if (watch.dirty)
                    this._scheduleProfileRead(job, watch);
            }
        }
    }

    _stopProfileWatch(job) {
        const watch = job?.profileWatch;
        if (!watch)
            return;
        job.profileWatch = null;
        if (watch.readId)
            GLib.Source.remove(watch.readId);
        if (watch.refreshId)
            GLib.Source.remove(watch.refreshId);
        if (watch.monitorId)
            watch.monitor.disconnect(watch.monitorId);
        watch.monitor?.cancel();
        watch.cancellable.cancel();
    }

    async _listBackend(request) {
        const lifecycle = await this._run(['list', '--json'], '10s', request, 'lifecycle');
        let lifecycleBusy = false;
        if (lifecycle.code === 0) {
            if (lifecycle.stdout.length > 2 * 1024 * 1024)
                throw new Error('Workspace State returned an oversized lifecycle list.');
            const report = normalizeLifecycleList(JSON.parse(lifecycle.stdout));
            if (report.enabled)
                return {...report, mode: 'lifecycle'};
            lifecycleBusy = report.busy;
        } else {
            // Compatibility with a wsctl predating the lifecycle command. An
            // enabled but broken backend must never fall back to legacy Off/On.
            if (lifecycle.code !== 2 || !/^wsctl: error: argument [^:\n]+: invalid choice: ['"]lifecycle['"](?:\s|$)/mu.test(lifecycle.stderr))
                throw new Error(workspaceMessage(lifecycle.stderr) || 'Workspace State could not list lifecycle states.');
        }
        if (!this._button || this._listRequest !== request)
            throw new Error('Workspace list request cancelled.');
        const {stdout, stderr, code} = await this._run(['list', '--json'], '10s', request);
        if (code !== 0)
            throw new Error(commandError(stderr) || 'Workspace State could not list workspaces.');
        const legacy = normalizeWorkspaceList(JSON.parse(stdout));
        return {...legacy, busy: lifecycleBusy || legacy.busy, mode: 'workspace', profiles: []};
    }

    async _loadList({reset = false} = {}) {
        if (!this._button || this._listPending || this._job)
            return;
        this._clearPoll();
        this._clearPanelRefresh();
        const request = this._listRequest = new Gio.Cancellable();
        const verification = this._verification;
        this._listPending = true;
        this._syncAll();
        let success = false;
        try {
            const {workspaces, busy, mode, profiles, compactWorkspaces = false,
                profileWorkspaces = null, currentProfile, profileProgress = false,
                lastRequestedProfile = null, lastVerifiedProfile = null} = await this._listBackend(request);
            if (!this._button || this._listRequest !== request)
                return;
            // Retain only deliberate edits in the same backend protocol. A
            // legacy workspace name is not a lifecycle ID.
            const previous = this._desired;
            if (reset || mode !== this._mode) {
                this._touched.clear();
                this._profilePending = false;
            }
            if (mode !== this._mode) {
                this._profileSelectionView = null;
                this._legacyProfileReceipt = null;
            }
            this._mode = mode;
            this._compactWorkspaces = compactWorkspaces;
            this._profiles = profiles;
            this._profileWorkspaces = profileWorkspaces;
            this._profileProgress = profileProgress;
            this._lastRequestedProfile = lastRequestedProfile;
            this._lastVerifiedProfile = lastVerifiedProfile;
            this._hasCurrentProfile = currentProfile !== undefined;
            const receipt = this._legacyProfileReceipt;
            const legacyMatches = receipt && profiles.includes(receipt.id) &&
                receipt.targets.length === workspaces.length && receipt.targets.every(({id, target}) =>
                    workspaces.some(row => row.id === id && row.phase === 'idle' &&
                        row.desired === target && row.observed === target)) &&
                (!profileWorkspaces || receipt.targets.every(({id, target}) =>
                    profileWorkspaces.get(receipt.id)?.includes(id) === (target !== 'parked')));
            if (this._hasCurrentProfile || (!busy && !legacyMatches))
                this._legacyProfileReceipt = null;
            this._currentProfile = this._hasCurrentProfile ? currentProfile :
                (!busy && legacyMatches ? receipt.id : null);
            // Keep a failed draft available for inspection in its original
            // view. Reopening Manage abandons that draft once the backend
            // supplies an authoritative idle profile (including Custom).
            const abandonedDraft = this._hasCurrentProfile && !busy &&
                this._profileSelectionView !== this._manageView;
            if (this._profileSelectionView === null || abandonedDraft ||
                (this._selectedProfile && !profiles.includes(this._selectedProfile))) {
                this._selectedProfile = this._currentProfile;
                this._profileSelectionView = null;
                this._profilePending = false;
            }
            if (this._selectedProfile === this._currentProfile)
                this._profilePending = false;
            const key = workspace => mode === 'lifecycle' ? workspace.id : workspace.name;
            for (const id of [...this._touched]) {
                if (!workspaces.some(workspace => key(workspace) === id))
                    this._touched.delete(id);
            }
            const primary = mode === 'workspace' ? primaryWorkspace(workspaces) : null;
            this._desired = new Map(workspaces.map(workspace => [key(workspace), this._touched.has(key(workspace)) ?
                previous.get(key(workspace)) : mode === 'lifecycle' ? workspace.desired :
                    defaultDesired(workspace, workspace === primary)]));
            this._rowsData = workspaces;
            if (busy && !this._backendBusy)
                this._busySince = GLib.get_monotonic_time();
            this._backendBusy = busy;
            this._listError = workspaces.length === 0 ? 'No named workspaces are configured.' : '';
            success = true;
        } catch (failure) {
            if (!this._button || this._listRequest !== request)
                return;
            // A selected profile can retain its last known membership for
            // inspection. The list error disables all operations until refresh.
            this._currentProfile = null;
            this._profileProgress = false;
            this._lastRequestedProfile = null;
            this._lastVerifiedProfile = null;
            const keepProfile = this._mode === 'lifecycle' && this._profiles.includes(this._selectedProfile);
            if (!keepProfile) {
                this._rowsData = [];
                this._profiles = [];
                this._profileWorkspaces = null;
                this._selectedProfile = null;
                this._profileSelectionView = null;
                this._mode = null;
                this._compactWorkspaces = false;
                this._desired = new Map();
            }
            this._profilePending = false;
            this._touched.clear();
            this._backendBusy = false;
            this._listError = workspaceMessage(failure.message) || 'Workspace State could not list workspaces.';
            if (keepProfile)
                this._listError += ' Showing the last known profile information. Open Manage to refresh.';
        }
        this._listRequest = null;
        this._listPending = false;
        this._syncPanelProfileWatches();
        this._renderManageRows();
        this._finishVerification(verification, success);
        this._syncAll();
        this._pollWhileBusy();
        if (this._panelRefreshDirty)
            this._queuePanelRefresh();
    }

    _planChanges() {
        if (!this._button || this._job || this._listPending || this._backendBusy || this._listError)
            return {steps: [], error: '', replacementNames: []};
        if (this._mode !== 'lifecycle')
            return {steps: workspaceChanges(this._rowsData, this._desired), error: '', replacementNames: []};
        if (this._selectedProfile && !this._profilePending)
            return {steps: [], error: '', replacementNames: []};
        const steps = lifecycleChanges(this._rowsData, this._desired, this._touched, this._selectedProfile);
        let names;
        if (this._compactWorkspaces && steps.some(step => step.target === 'parked')) {
            try {
                names = this._gnomeNames();
            } catch {
                // Missing physical topology must never authorize parking.
            }
        }
        return planLifecycleChanges(this._rowsData, steps, names, this._compactWorkspaces);
    }

    _canApply(plan = this._planChanges()) {
        return !plan.error && plan.steps.length > 0;
    }

    _progressText() {
        const {steps, index, waiting, waitingOverview, profileProgress} = this._job;
        const step = steps[index];
        if (waitingOverview)
            return `Waiting for Overview to close (${index + 1}/${steps.length})…`;
        if (waiting)
            return `Paused while the screen is locked (${index + 1}/${steps.length})…`;
        if (step.profile) {
            if (!profileProgress)
                return `${this._stepLabel(step)}…`;
            const name = this._rowsData.find(row => row.id === profileProgress.workspace)?.name;
            return `${this._stepLabel(step)}\n${profileProgressText(profileProgress, name, this._profileElapsed(this._job))}`;
        }
        return `${this._stepLabel(step)} (${index + 1}/${steps.length})…`;
    }

    _profileElapsed(job, now = GLib.get_monotonic_time()) {
        const clock = job.profileClock;
        return clock ? clock.elapsed + Math.max(0, Math.floor((now - clock.observedAt) / 1000000)) :
            job.profileProgress.elapsed;
    }

    _stepLabel(step) {
        const name = workspaceMessage(step.name);
        if (step.profile)
            return `Applying desktop profile ${name}`;
        if (step.reconcile)
            return `Retrying ${name} in ${lifecycleStateLabel(step.target)}`;
        if (step.id)
            return `Setting ${name} to ${lifecycleStateLabel(step.target)}`;
        return `Turning ${step.target} ${name}`;
    }

    async _apply() {
        const plan = this._planChanges();
        if (!this._canApply(plan)) {
            this._syncAll();
            return;
        }
        const {steps, replacementNames} = plan;
        const replacements = new Set();
        const lifecycle = this._mode === 'lifecycle';
        const profileWorkspaces = lifecycle ? this._rowsData.map(workspace => workspace.id) : [];
        const view = this._manageView;
        const errors = [];
        let expected = steps;
        const job = this._job = {steps, index: 0, done: 0};
        this._profilePending = false;
        this._summary = '';
        this._lastError = '';
        for (const [index, step] of steps.entries()) {
            job.index = index;
            while (!job.cancelled && (Main.sessionMode.isLocked || Main.overview?.visible)) {
                if (Main.sessionMode.isLocked) {
                    job.waiting = true;
                    this._syncAll();
                    await this._waitUnlocked();
                    job.waiting = false;
                } else {
                    // Window placement depends on the completed native
                    // animation, not just the initial hide request.
                    job.waitingOverview = true;
                    this._syncAll();
                    const hidden = await this._waitOverviewHidden();
                    job.waitingOverview = false;
                    if (!hidden || Main.overview.visible) {
                        if (!job.cancelled)
                            errors.push('Overview did not close. Reopen Manage and apply the choices again.');
                        job.cancelled = true;
                    }
                }
                if (!this._button)
                    return;
            }
            if (job.cancelled)
                break;
            if (step.target === 'parked' && replacementNames.length) {
                let visible = [];
                try {
                    visible = this._gnomeNames();
                } catch {
                    // The replacement must still have a native slot.
                }
                if (!validLifecycleSlots(this._rowsData, visible) || !visible.some(name => replacements.has(name))) {
                    errors.push('The replacement workspace was not verified. The remaining workspaces were left open.');
                    job.cancelled = true;
                    break;
                }
            }
            this._syncAll();
            const label = this._stepLabel(step);
            try {
                // An accepted transition belongs to the backend, even if the UI is closed.
                // Stable IDs were validated in the report; no shell or legacy fallback.
                // A zero timeout leaves lifecycle operations under the backend's own deadlines.
                const progressArgs = step.profile && this._profileProgress ?
                    ['--request-id', this._startProfileWatch(job, step.profile, profileWorkspaces)] : [];
                const {stdout, stderr, code} = step.profile ? await this._run(['profile', step.profile, ...progressArgs], '0s', null, 'lifecycle') :
                    step.reconcile ? await this._run(['reconcile', step.id], '0s', null, 'lifecycle') :
                        step.id ? await this._run(['set', step.id, step.target], '0s', null, 'lifecycle') :
                        await this._run([step.target, '--', step.name], '180s');
                if (code === 3) {
                    const detail = step.profile ? lifecycleProfileFailures(stdout, this._rowsData) : '';
                    const message = detail || ((step.id || step.profile) ? workspaceMessage(stderr) : '');
                    errors.push(`${label} was incomplete.${message ? ` ${message}` : ''}`);
                } else if (code !== 0)
                    throw new Error(commandError(stderr) || 'Workspace State could not complete the transition.');
                else if (step.profile)
                    expected = lifecycleProfileTargets(stdout, profileWorkspaces);
                else if (step.id) {
                    verifyLifecycleSet(stdout, step);
                    if (replacementNames.includes(step.name))
                        replacements.add(step.name);
                }
            } catch (error) {
                const name = workspaceMessage(step.name);
                const action = step.profile ? `apply profile ${name}` : step.reconcile ?
                    `retry ${name} in ${lifecycleStateLabel(step.target)}` : step.id ?
                        `set ${name} to ${lifecycleStateLabel(step.target)}` : `turn ${step.target} ${name}`;
                errors.push(`Could not ${action}. ${workspaceMessage(error.message)}`);
                // An uncertain result must be refreshed before submitting more changes.
                if (lifecycle)
                    job.cancelled = true;
            } finally {
                this._stopProfileWatch(job);
            }
            if (!this._button)
                return;
            job.done = index + 1;
            if (job.cancelled)
                break;
        }
        if (job.cancelled && job.done < steps.length)
            errors.push('Remaining workspace choices were not submitted.');
        this._job = null;
        // A clean run closes the dialog; problems keep it open with the summary.
        this._summary = errors.join(' ');
        // The warning icon stays until the user has seen the summary.
        this._lastError = this._manage?.open || !errors.length ? '' : steps[0].profile ?
            'Desktop profile was not fully applied; open Manage to review.' : this._summary;
        if (this._manage)
            this._manage.fill.scale_x = 1;
        if (!errors.length && !lifecycle)
            this._hideManage();
        if (lifecycle && !errors.length)
            this._verification = {view, expected, profile: steps[0].profile ?? null,
                progress: Boolean(steps[0].profile && this._profileProgress)};
        this._syncAll();
        await this._loadList({reset: true});
    }

    _finishVerification(verification, refreshed) {
        if (!verification || this._verification !== verification)
            return;
        const {view, expected, profile} = verification;
        // Reuse bounded status polling if another backend operation is busy.
        // Only an authoritative idle report can confirm these exact targets.
        if (refreshed && this._backendBusy)
            return;
        this._verification = null;
        const unverified = expected.some(step => {
            const row = this._rowsData.find(workspace => workspace.id === step.id);
            return !row || row.phase !== 'idle' || row.observed !== row.desired || row.desired !== step.target;
        });
        const changedProfileMembership = profile && (!this._profiles.includes(profile) ||
            this._rowsData.length !== expected.length ||
            (this._profileWorkspaces && expected.some(({id, target}) =>
                this._profileWorkspaces.get(profile)?.includes(id) !== (target !== 'parked'))));
        const differentCurrentProfile = profile && this._hasCurrentProfile && this._currentProfile !== profile;
        if (!refreshed || this._mode !== 'lifecycle' || this._listError || unverified ||
            changedProfileMembership || differentCurrentProfile) {
            this._summary = 'The updated workspace list did not confirm the requested states. Review the observed state before retrying.';
            this._lastError = this._manage?.open ? '' : this._summary;
            return;
        }
        if (profile && !this._hasCurrentProfile && this._profiles.includes(profile)) {
            this._legacyProfileReceipt = {id: profile, targets: expected};
            this._currentProfile = profile;
        }
        // Verify a completed operation even when its dialog was reopened.
        // Preserve a newer view's choices.
        if (this._manageView === view) {
            this._selectedProfile = this._currentProfile;
            this._profileSelectionView = null;
            this._profilePending = false;
            this._renderProfileMembers();
            this._hideManage();
        }
    }

    // Manage dialog

    _openManage() {
        if (!this._button)
            return;
        if (!this._manage)
            this._buildManage();
        const manage = this._manage;
        if (!manage.open) {
            if (!this._job && !this._verification && !(this._listError && this._selectedProfile)) {
                this._touched.clear();
                this._selectedProfile = this._currentProfile;
                this._profileSelectionView = null;
                this._profilePending = false;
                this._renderProfileMembers();
            }
            if (Main.overview?.visible)
                Main.overview.hide();
            if (!manage.dialog.open(global.get_current_time()))
                return;
            manage.open = true;
            this._manageView++;
        }
        // A problem summary stays until the next Apply; seeing it clears the warning icon.
        this._lastError = '';
        this._syncAll();
        this._loadList();
    }

    _hideManage() {
        const manage = this._manage;
        if (!manage?.open)
            return;
        manage.open = false;
        if (this._job?.waitingOverview) {
            this._job.cancelled = true;
            this._cancelOverviewWait?.();
        }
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
        const maxHeight = Math.max(100, Math.min(420, (height - 240) / (narrow ? 2 : 1)));
        profileScroll.style = `max-height: ${Math.floor(maxHeight)}px;`;
        scroll.style = `max-height: ${Math.floor(maxHeight)}px;`;
        const columns = new St.BoxLayout({x_expand: true, style_class: 'workspace-manage-columns', vertical: narrow});
        columns.add_child(profileScroll);
        columns.add_child(details);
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
        for (const child of [title, message, columns, progressLabel, track])
            dialog.contentLayout.add_child(child);
        const manage = this._manage = {
            dialog, message, rows, profileRows, profileMembers, detailHeading, profileScroll, scroll,
            progressLabel, track, fill, open: false, controls: [], profileControls: [],
        };
        dialog.connect('closed', () => {
            manage.open = false;
            if (this._manage === manage) {
                if (this._job?.waitingOverview) {
                    this._job.cancelled = true;
                    this._cancelOverviewWait?.();
                }
                this._cancelSliderDrags();
                if (this._panelRefreshDirty)
                    this._queuePanelRefresh();
            }
        });
        dialog.connect('destroy', () => {
            if (this._manage !== manage)
                return;
            this._manage = null;
            if (!this._panelProfileConfigured) {
                this._cancelList();
                this._clearPoll();
            } else if (this._panelRefreshDirty) {
                this._queuePanelRefresh();
            }
            if (this._job) {
                this._job.cancelled = true;
                this._clearLockWait();
                this._cancelOverviewWait?.();
            }
            this._touched.clear();
            this._selectedProfile = null;
            this._profileSelectionView = null;
            this._profilePending = false;
            if (this._verification) {
                this._lastError = 'Workspace operation completed; open Manage to verify its current state.';
                this._syncStatus();
            }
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
        if (this._mode === 'lifecycle') {
            for (const workspace of this._rowsData)
                this._renderLifecycleRow(workspace);
            return;
        }
        const primary = primaryWorkspace(this._rowsData);
        for (const workspace of this._rowsData) {
            const row = new St.BoxLayout({style_class: 'workspace-manage-row'});
            const name = new St.Label({text: workspace.name, style_class: 'workspace-manage-name',
                x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            const toggle = new PopupMenu.Switch(this._wanted(workspace, primary));
            const button = new St.Button({
                child: toggle, can_focus: true, reactive: true, accessible_name: workspace.name,
                y_align: Clutter.ActorAlign.CENTER,
            });
            // Only the desired state changes here; nothing runs until Apply.
            button.connect('clicked', () => {
                if (!this._canEdit(workspace, primary))
                    return;
                const wanted = !this._wanted(workspace, primary);
                this._desired.set(workspace.name, wanted);
                if (wanted === defaultDesired(workspace, workspace === primary))
                    this._touched.delete(workspace.name);
                else
                    this._touched.add(workspace.name);
                toggle.state = this._wanted(workspace, primary);
                this._syncAll();
            });
            row.add_child(name);
            row.add_child(button);
            manage.rows.add_child(row);
            manage.controls.push({workspace, button, toggle, primary: workspace === primary});
        }
    }

    _renderProfiles() {
        const manage = this._manage;
        const profiles = manage.profileRows;
        profiles.destroy_all_children();
        manage.profileControls = [];
        manage.profileScroll.visible = profiles.visible = this._mode === 'lifecycle' && this._profiles.length > 0;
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
                if (!this._canEditLifecycle())
                    return;
                this._selectedProfile = id;
                this._profileSelectionView = this._manageView;
                this._profilePending = Boolean(id && id !== this._currentProfile);
                this._touched.clear();
                this._desired = new Map(this._rowsData.map(workspace => [workspace.id, workspace.desired]));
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
        const members = this._profileWorkspaces?.get(this._selectedProfile) ?? [];
        const names = new Map(this._rowsData.map(workspace => [workspace.id, workspace.name]));
        for (const id of members)
            manage.profileMembers.add_child(new St.Label({text: names.get(id), style_class: 'workspace-manage-profile-member'}));
    }

    _renderLifecycleRow(workspace) {
        const manage = this._manage;
        const row = new St.BoxLayout({vertical: true, style_class: 'workspace-manage-row'});
        row.add_child(new St.Label({text: workspace.name, style_class: 'workspace-manage-name', x_expand: true}));
        const choices = new St.BoxLayout({vertical: true, style_class: 'workspace-manage-choices',
            visible: !this._selectedProfile && LIFECYCLE_STATES.includes(workspace.desired)});
        const slider = createWorkspaceSlider(0);
        slider.style_class = 'slider workspace-manage-slider';
        slider.get_accessible().accessible_description =
            'Choose Active, Background or Parked with arrow keys or the pointer. Space selects the current state. Apply submits changes.';
        choices.add_child(slider);
        const labels = new St.BoxLayout({style_class: 'workspace-manage-slider-labels'});
        const buttons = [];
        const control = {workspace, choices, slider, buttons, dragging: false, dragStart: 0, dragMoved: false, syncing: false};
        const chooseSlider = () => {
            if (!control.syncing)
                this._chooseLifecycleState(workspace, LIFECYCLE_STATES[Math.round(slider.value * 2)]);
        };
        slider.connect('drag-begin', () => {
            control.dragging = this._canEditLifecycle(workspace);
            control.dragStart = slider.value;
            control.dragMoved = false;
        });
        slider.connect('notify::value', () => {
            if (control.dragging)
                control.dragMoved ||= slider.value !== control.dragStart;
            else
                chooseSlider();
        });
        slider.connect('drag-end', () => {
            if (control.dragging) {
                control.dragging = false;
                // A click on the current stop is explicit; a drag away and
                // back leaves the existing choice (including a retry) intact.
                if (!control.dragMoved || slider.value !== control.dragStart)
                    chooseSlider();
                else
                    this._syncAll();
            }
        });
        slider.connect('choice-activated', () => {
            if (!control.dragging)
                chooseSlider();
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
            button.connect('clicked', () => this._chooseLifecycleState(workspace, target));
            labels.add_child(button);
            buttons.push({target, button});
        }
        choices.add_child(labels);
        row.add_child(choices);
        manage.rows.add_child(row);
        manage.controls.push(control);
    }

    _chooseLifecycleState(workspace, target) {
        if (!this._canEditLifecycle(workspace) || !LIFECYCLE_STATES.includes(target)) {
            this._syncAll();
            return;
        }
        const pending = this._touched.has(workspace.id);
        this._desired.set(workspace.id, target);
        // Returning to the original desired choice cancels an edit. Selecting
        // that choice from an untouched incomplete row queues an explicit retry.
        if (target === workspace.desired && (pending ||
            (workspace.observed === target && workspace.phase === 'idle')))
            this._touched.delete(workspace.id);
        else
            this._touched.add(workspace.id);
        this._syncAll();
    }

    _canEditLifecycle(workspace = null) {
        return !this._job && !this._listPending && !this._backendBusy && !this._listError &&
            (!workspace || (!this._selectedProfile && LIFECYCLE_STATES.includes(workspace.desired)));
    }

    _cancelSliderDrags() {
        for (const control of this._manage?.controls ?? []) {
            if (!control.dragging)
                continue;
            control.syncing = true;
            control.dragging = false;
            control.slider._endDragging();
            const wanted = this._desired.get(control.workspace.id) ?? control.workspace.desired;
            control.slider.value = Math.max(0, LIFECYCLE_STATES.indexOf(wanted)) / 2;
            control.syncing = false;
        }
    }

    _styleChoice(button, selected, accessibleName, sliderLabel = false) {
        button.accessible_name = selected ? `${accessibleName}, selected` : accessibleName;
        const style = sliderLabel ? 'workspace-manage-slider-label' : 'button workspace-manage-choice';
        button.style_class = selected ? `${style} workspace-manage-chosen` : style;
    }

    _wanted(workspace, primary) {
        if (workspace === primary && workspace.state === 'on')
            return true;
        return this._desired.get(workspace.name) ?? defaultDesired(workspace, workspace === primary);
    }

    _canEdit(workspace, primary) {
        // Only an enabled primary workspace is locked on.
        const locked = workspace === primary && workspace.state === 'on';
        return !this._job && !this._listPending && !this._backendBusy && !locked;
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
        manage.rows.visible = !this._selectedProfile;
        manage.detailHeading.visible = manage.profileRows.visible;
        manage.detailHeading.text = this._selectedProfile ? 'Included workspaces' : 'Workspace states';
        manage.profileMembers.visible = Boolean(this._selectedProfile && this._profileWorkspaces?.has(this._selectedProfile));
        if (this._mode === 'lifecycle') {
            for (const control of manage.controls) {
                const {workspace, choices, slider, buttons} = control;
                choices.visible = !this._selectedProfile && LIFECYCLE_STATES.includes(workspace.desired);
                const enabled = this._canEditLifecycle(workspace);
                const wanted = this._desired.get(workspace.id) ?? workspace.desired;
                const index = LIFECYCLE_STATES.indexOf(wanted);
                const retry = this._touched.has(workspace.id) && wanted === workspace.desired;
                control.syncing = true;
                if (!enabled && control.dragging) {
                    control.dragging = false;
                    slider._endDragging();
                }
                if (!control.dragging)
                    slider.value = Math.max(0, index) / 2;
                control.syncing = false;
                slider.accessible_name = `${workspace.name}: ${lifecycleStateLabel(wanted)}${retry ? ' (retry queued)' : ''}`;
                this._setEnabled(slider, enabled);
                for (const {button, target} of buttons) {
                    const label = lifecycleStateLabel(target);
                    button.label = retry && wanted === target ? `${label} (retry queued)` : label;
                    this._styleChoice(button, !this._selectedProfile && wanted === target,
                        `${workspace.name}: ${button.label}`, true);
                    this._setEnabled(button, enabled);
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
                this._setEnabled(button, this._canEditLifecycle());
            }
        } else {
            const primary = primaryWorkspace(this._rowsData);
            for (const {workspace, button} of manage.controls)
                this._setEnabled(button, this._canEdit(workspace, primary));
        }
        const plan = this._planChanges();
        this._setEnabled(manage.applyButton, this._canApply(plan));
        manage.closeButton.label = this._job && !this._job.waitingOverview ? 'Close' : 'Cancel';
        const text = this._listPending && !this._job && this._rowsData.length === 0 ? 'Loading workspace states…' :
            this._listError || (this._backendBusy && !this._job ? 'A workspace transition is in progress…' :
                plan.error || this._summary || (this._selectedProfile && !this._profileWorkspaces ?
                    'Profile workspace membership is unavailable.' : ''));
        const history = !this._job && !this._listPending && !this._backendBusy && !this._verification &&
            [this._lastRequestedProfile, this._lastVerifiedProfile].some(id => id && id !== this._currentProfile) ?
            [this._lastRequestedProfile && `Last requested: ${this._lastRequestedProfile}`,
                this._lastVerifiedProfile && `Last verified apply: ${this._lastVerifiedProfile}`].filter(Boolean).join(' · ') : '';
        manage.message.text = [text, history].filter(Boolean).join('\n');
        manage.message.visible = Boolean(manage.message.text);
        this._syncProgress();
    }

    _syncProgress() {
        const manage = this._manage;
        if (!manage || !this._button)
            return;
        const checkingProfile = this._verification?.progress;
        manage.progressLabel.visible = Boolean(this._job || checkingProfile);
        const step = this._job?.steps[this._job.index];
        const progress = this._job?.profileProgress;
        // Show only real measured completion for a profile. On an older
        // backend or before the first correlated update use the activity label.
        manage.track.visible = Boolean(checkingProfile || (this._job && (!step.profile || progress)));
        if (this._job) {
            manage.progressLabel.text = this._progressText();
            manage.fill.scale_x = step.profile ? (progress ? progress.completed / progress.total : 0) :
                (this._job.done + 0.5) / this._job.steps.length;
        } else if (checkingProfile) {
            manage.progressLabel.text = 'Checking the final desktop profile…';
            manage.fill.scale_x = 1;
        }
    }
}
