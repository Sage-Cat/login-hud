# Login HUD

A GNOME Shell 46 extension for desktop restoration progress and workspace
controls. [Workspace State](https://github.com/Sage-Cat/workspace-state) supplies
the progress and applies workspace changes.

Expand jobs for progress, review application problems and cleanup reports,
abort restoration, or run it in the background. The HUD never grabs keyboard or
pointer input and takes no part in power off or restart: GNOME's native
Power Off and Restart actions run unchanged.

## Install

Use Workspace State's [coordinated installer](https://github.com/Sage-Cat/workspace-state/blob/main/docs/deployment.md),
or follow the [standalone installation instructions](docs/operations.md#installation).
Changed Shell code activates at the next login. The restoration overlay appears
after receiving a valid report for that login.

## Switch workspaces

The left side of the top bar, right after Activities and its workspace dots,
shows the confirmed desktop profile when workspace lifecycle is enabled. It
returns there whenever GNOME rebuilds the top bar, for example after unlocking. For an idle custom selection it
names the closest profile with the added (`+`) and missing (`−`) workspaces,
or shows Custom workspaces when no profile is close. An updating or unavailable
profile has its own label. In legacy mode it shows the current GNOME workspace.
Open it to see every workspace with its number and up to four
application icons. Select a row, press **1** to **9**, or scroll over the button
to switch workspaces. This part uses
only GNOME and works without Workspace State.

Choose **Manage…** to open the **Workspaces** dialog. When Workspace State
reports that the workspace lifecycle is enabled, the profile selector highlights
the confirmed current profile and shows its member names alongside it.
Choose **Custom workspaces** to edit individual states. Each workspace has a three-position slider for **Active**, **Background**, or
**Parked**. Drag the handle, click a state label, or use arrow keys and Home/End
while the slider is focused. Workspace rows show their names and these
controls. A named profile lists only its Active and Background workspace
names. Select **Apply** to submit your choices. Incomplete
transitions can be retried by clicking their current stop or label, or pressing
Space with the current slider stop focused. A queued retry is labeled and
selecting it again cancels it. Returning from a changed choice to the original
desired state cancels the change. Retrying an idle, partial Active or Background
workspace explicitly reconciles its current state. Parking normally precedes
background and activation steps. In compact mode, Apply requires at least one
Active or Background workspace and verifies a replacement before parking the
last visible slot. Permanent slots allow all workspaces to be parked. To apply
a configured desktop profile, select its ID and then **Apply**.
Per-workspace sliders and their labels are hidden while a named profile is selected.
Older backends without profile membership still support applying named profiles.
When the backend omits the current profile field, the dialog remembers a
successfully verified profile within the current extension session while its
reported workspace states and available membership agree with the receipt.
The backend owns all checkpoint, restore, resource and physical slot decisions.

On a compatible legacy backend, or when lifecycle is explicitly disabled,
Manage shows the original workspace on/off switches. The primary workspace is
locked while on. Apply submits each off before each on; a partial legacy row
needs a retry. Legacy Off can remove a workspace slot. An invalid lifecycle
report disables Apply and displays the problem.

Close during progress lets the accepted work run in the backend; the top-bar
icon shows progress or problems. With a compatible backend, a profile
transition shows the current workspace and operation phase, processed targets,
verified, blocked and failed totals, and an approximate elapsed time anchored
to actual backend updates. The estimate advances during long phases.
Older backends show an activity label while the actual percentage is unknown.
The dialog refreshes after completion and
closes a successful lifecycle operation only after its receipt and a fresh idle
report agree on the requested states, including every profile target. It reports
incomplete operations and refreshes state before further changes after an
uncertain result. An unavailable backend does not prevent normal
GNOME workspace navigation. See [controls](docs/operations.md#workspace-management)
and [CLI protocol](docs/protocol.md#workspace-management-cli).

## Build

Requires Node.js 20.19+, npm, `jq`, `shellcheck`, `unzip` and `gnome-extensions`.

```sh
npm ci
make release-artifacts
```

The checked extension ZIP and checksum are written to `dist/`.

## Documentation

- [Controls and troubleshooting](docs/operations.md)
- [Testing, validation results and limits](docs/testing.md)
- [Status file protocol](docs/protocol.md)
- [Architecture](docs/architecture.md) · [PlantUML](docs/architecture.puml)
- [Screenshots and capture commands](docs/screenshots.md)
