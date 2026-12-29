# Operation and troubleshooting

## Installation

With Workspace State, use its [coordinated installer](https://github.com/Sage-Cat/workspace-state/blob/main/docs/deployment.md)
to activate compatible components together at the next login.

For a standalone installation, download the extension ZIP and `SHA256SUMS` from
[Releases](https://github.com/Sage-Cat/login-hud/releases/latest), then run:

```sh
sha256sum --check --ignore-missing SHA256SUMS
gnome-extensions install --force login-hud-v2@sagecat.local.shell-extension.zip
```

Log out and back in, then enable the extension:

```sh
gnome-extensions enable login-hud-v2@sagecat.local
```

Installation does not restart the desktop or prove that the new code is loaded.
Use the read-only version checks below to distinguish installed and running code.

## Startup and status tabs

The coordinator publishes complete reports for the current GNOME login. Login
HUD remains hidden until it receives one. `show_startup_hud: false` suppresses
startup presentation without preventing restoration; the standard coordinator
uses this for later logins during the same OS boot.

The **Відновлення** (Restoration) tab shows jobs in producer order. Click a job to
expand its substeps and recent activity. A numeric fraction or count produces a
progress bar; unknown progress uses an indeterminate indicator. A yellow row
lists, one line each, the steps that surely did not happen. The **Last save** row
does the same for the last save. Only a critical error is red.

Once startup jobs finish without failure, **OK** dismisses the panel. The private
dismissal marker binds to that session and start time, so re-enabling the
extension does not revive completed progress. Locking the screen also dismisses
completed, non-failing startup; active work and failures are retained. A startup
failure offers **Show full error log** and **Close**. Running startup offers
**Abort restoration** and **Run in background**, and never grabs desktop input.
While the HUD has keyboard focus, Escape does what a visible **Close** or **OK**
does, and while restoration runs what **Run in background** does; it never
aborts. A red row changes these buttons only after the restoration ended.

**Важливе** (Important) lists active blocker/critical incidents from the configured
first-party inventory. Expand a row for safe diagnostic details. **Переглянуто**
(Reviewed) acknowledges it; resolution comes from a later successful backend
scan. Missing, malformed, incomplete, or stale reports are not evidence of
health.

**GC-профілі** (Cleanup profiles) displays the latest success or failure for each
profile, including disabled profiles. Its report must have a running daemon and
a heartbeat no older than 30 seconds. Unavailable or stale data is shown as
unavailable. The HUD has no cleanup start/stop controls.

## Power off and restart

The HUD does not take part in power off or restart. GNOME's Power Off and
Restart actions, including their confirmation dialog, run natively and are never
intercepted, delayed, or cancelled by the extension. A status document whose
`mode` is not `startup` is ignored. Any shutdown preparation is owned by the
coordinator, not by this extension.

## Workspace management

Open the named workspace menu and select **Manage…**. Select a desktop profile
and click **Apply**, or select **Custom workspaces**, move sliders to
**Active**, **Background** or **Parked** and click **Apply**. The pointer snaps to
the closest position and a drag chooses on release; the state labels are
clickable, and a focused slider supports arrow keys and Home/End.

The dialog submits only what you chose, in one command: the profile you clicked,
or the sliders you moved. A moved slider is submitted even if it ends where it
started, and a profile can be chosen again although it is current. After a red
result this opens what is missing.

While the command runs, the dialog shows the progress of this switch, or says
that a running procedure has to end first. Apply stays available; a later choice
replaces the earlier one. The result appears when the last command has ended and
covers all of them: a later answer replaces an earlier row of the same
workspace only. Closing the dialog leaves the switch running. A switch
with every step done closes the dialog. Otherwise it stays open with one yellow
line for each step that did not happen, and one red sentence for each workspace
that failed, or for a system that did not respond. If the dialog was closed, the top-bar icon marks the result until
you open it. The icon is red only when `wsctl` failed or did not answer. The list stays until the next Apply.

The command is given seven minutes: the three-minute limit of a procedure and
four more for a running one. The workspace list is limited to ten seconds. The
UI does not change the GNOME slot count, send process signals or execute
commands read from a report. The ordinary workspace menu keeps navigating the
native GNOME slots, with or without Workspace State.

## Verify installed and running versions

```sh
gnome-extensions info login-hud-v2@sagecat.local
gdbus call --session --dest org.gnome.Shell \
  --object-path /org/sagecat/LoginHud \
  --method org.sagecat.LoginHud.GetState
```

`GetState` is read-only. It returns the loaded UUID, metadata version, imported
build revision, visible state, operation context, and startup abort state. A
`development` revision reports unknown source identity. Copied files and loaded
Shell modules can differ until the next login; a successful install is not proof
of activation. Release bundles stamp `buildInfo.js` with the source revision.

## Troubleshooting

| Symptom | Check or action |
| --- | --- |
| No startup panel | Confirm that `wsctl-lifecycle-restore.service` ran and published a valid current-session status; `show_startup_hud: false`, an existing dismissal, or a completed report older than five minutes can intentionally hide it. |
| Old appearance after upgrade | Compare running `GetState` build with the installed release; log out and back in to activate changed Wayland modules. |
| Important/cleanup tab says unavailable | Inspect the corresponding producer. Do not treat an absent heartbeat or incomplete scan as healthy. |
| A large activity log does not fit | Scroll the job list. The header and action area remain outside that scroll area. Monitor/work-area/scale changes recalculate layout. |

Read-only diagnostics of the restore at login and of the final save:

```sh
systemctl --user status wsctl-lifecycle-restore.service wsctl-lifecycle-shutdown.service
journalctl --user -b --no-pager \
  -u wsctl-lifecycle-restore.service -u wsctl-lifecycle-shutdown.service
```

Runtime reports and logs may contain personal application information. Review
and redact them before sharing; the published screenshots use synthetic data.
