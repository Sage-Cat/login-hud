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
progress bar; unknown progress uses an indeterminate indicator. Waiting means
that a dependency has not completed, rather than a verified success.

Once startup jobs finish without failure, **OK** dismisses the panel. The private
dismissal marker binds to that session and start time, so re-enabling the
extension does not revive completed progress. Locking the screen also dismisses
completed, non-failing startup; active work and failures are retained. A startup
failure offers **Show full error log** and **Close**. Running startup offers
**Abort restoration** and **Run in background**, and never grabs desktop input.
While the HUD has keyboard focus, Escape does what a visible **Close** or **OK**
does; it never aborts or hides running restoration.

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

Open the named workspace menu and select **Manage…**. When lifecycle mode is
enabled, each stable workspace ID has a compact row with its name. The slider
and state choices appear in Custom workspaces. Inspect the backend's desired
and observed states, runtime and checkpoint evidence with `wsctl lifecycle list`
when diagnosing an incomplete transition.

Select **Custom workspaces** and move each slider to **Active**, **Background**,
or **Parked**, then click **Apply**. The pointer snaps to the closest of three
positions. Dragging stages only the final stop on release. The state labels
are clickable, and a focused slider supports arrow keys and Home/End. Rows
left untouched do not start operations. Select the current stop of an
incomplete row with the pointer, label or Space to queue a retry. The selected
label shows `retry queued`. Select it again to cancel. Returning a changed
choice to its original desired state cancels the edit. An idle partial Active
or Background workspace can be explicitly reconciled with a same-state retry.
Retry its original state before changing between Active and Background.
Parking normally runs before background and activation steps. In compact mode,
if all currently visible GNOME slots would be removed, Apply first verifies a
selected replacement workspace and its native slot. Apply is disabled if no
replacement is selected or all logical workspaces would be parked. If no
replacement is verified, departing workspaces remain open. Permanent slots
remain available when parked and permit every logical workspace to be parked.
A row with an unknown desired state hides the slider
until the backend can read and verify its state. Select a named
desktop profile and click **Apply** to submit it as one operation. The list
shows only its Active and Background workspace names in configured order.
Older backends may report no membership. The profile remains selectable.
Choose **Custom workspaces** at the end of the profile list to discard the profile selection and edit rows again.
A busy backend disables all choices; the existing bounded status refresh waits
for it to become idle. Closing the dialog, selecting a named profile or becoming
busy cancels an unfinished drag. A failed or partial operation keeps its summary
and refreshes authoritative state. A failed named profile stays selected with
its refreshed member list. Reselect it explicitly to enable another Apply.
If the state refresh fails, the last known profile remains visible with an
error and disabled controls. Reopen Manage to refresh before selecting again.
A transition waits for Overview to finish closing before submitting each step.
Closing Manage during this wait cancels unsubmitted work.
A compatible backend publishes the current profile phase and workspace,
processed target count, verified, blocked and failed totals, and known substep
counters. The progress bar shows the proportion of workspace targets
processed. A completed bar still requires the final profile verification.
Closing and reopening Manage during an accepted operation retains progress.
A partial profile summary includes up to
three failed workspace names and bounded backend details in Manage. A successful
lifecycle operation closes the dialog only when its receipt and a refreshed idle list verify the
exact requested states. Reopening Manage during an operation preserves result
verification and keeps the reopened dialog visible. A busy result is checked
again through the existing bounded status refresh. A missing or inconsistent
receipt stops unsubmitted steps and refreshes the state before any retry. Cancel discards unsubmitted
selections. Close during an accepted operation leaves it running. Destroying
the dialog or disabling the extension cancels pending list reads and starts
no further queued steps. Lifecycle mutations use the backend’s operational
deadlines without a HUD-imposed execution timeout. List commands remain bounded
by a ten-second timeout with a five-second termination grace period and reject
lifecycle output over 2,097,152 characters after asynchronous collection.

The manager only calls the documented fixed `wsctl` argv asynchronously.
Workspace State decides safety, ownership, and the effect of activation or
parking. The UI does not change the GNOME slot count, send process signals, or
execute commands read from a report. The ordinary workspace menu continues to
navigate the native GNOME slots. Its legacy switch controls are used only with an
older backend that lacks the lifecycle subcommand or an explicitly disabled
lifecycle. An enabled backend error needs attention; it never triggers a legacy
operation.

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
| No startup panel | Confirm the coordinator is running and published a valid current-session status; `show_startup_hud: false`, an existing dismissal, or a completed report older than five minutes can intentionally hide it. |
| Old appearance after upgrade | Compare running `GetState` build with the installed release; log out and back in to activate changed Wayland modules. |
| Important/cleanup tab says unavailable | Inspect the corresponding producer. Do not treat an absent heartbeat or incomplete scan as healthy. |
| A large activity log does not fit | Scroll the job list. The header and action area remain outside that scroll area. Monitor/work-area/scale changes recalculate layout. |

Useful read-only coordinator diagnostics:

```sh
systemctl --user status wsctl-gnome-session.service
journalctl --user -u wsctl-gnome-session.service -b --no-pager
```

Runtime reports and logs may contain personal application information. Review
and redact them before sharing; the published screenshots use synthetic data.
