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
shows the current desktop profile when workspace lifecycle is enabled. It
returns there whenever GNOME rebuilds the top bar, for example after unlocking. For a custom selection it
names the closest profile with the added (`+`) and missing (`−`) workspaces,
or shows Custom workspaces when no profile is close. An updating or unavailable
profile has its own label. Without the lifecycle it shows the current GNOME
workspace.
Open it to see every workspace with its number and up to four
application icons. Select a row, press **1** to **9**, or scroll over the button
to switch workspaces. This part uses
only GNOME and works without Workspace State.

Choose **Manage…** to open the **Workspaces** dialog. Pick a desktop profile,
which lists its member workspaces, or choose **Custom workspaces** and set each
workspace's three-position slider to **Active**, **Background** or **Parked**.
Drag the handle, click a state label, or use arrow keys and Home/End. **Apply**
hands what you chose to one `wsctl lifecycle apply` command: the profile, or the
workspaces whose slider you moved. It stays available while a switch or the
restore runs; the newest choice wins.

A switch always finishes. What surely did not happen, for example a window that
did not open, is listed in yellow. Red means that the system itself did not
respond. The dialog also lists what the last save could not do. Close during a
switch leaves it running; the top-bar icon shows progress and an unseen result.
When Workspace State is unavailable, ordinary GNOME workspace navigation keeps
working. See [controls](docs/operations.md#workspace-management) and
[CLI protocol](docs/protocol.md#workspace-management-cli).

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
