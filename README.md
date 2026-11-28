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

The left side of the top bar, after Activities, shows the name of the current
GNOME workspace. Open it to see every workspace with its number and up to four
application icons. Select a row, press **1** to **9**, or scroll over the button
to switch workspaces. This part uses
only GNOME and works without Workspace State.

Choose **Manage…** to open the **Workspaces** dialog. Each row has a switch for
a named workspace; the primary workspace (the one marked primary, or the first
one while it is on) cannot be turned off. Changing a switch only sets the wanted state. Select **Apply** to turn the
workspaces off first and then on, one at a time, with a progress bar. A step
that fails does not stop the rest. When every step succeeds the dialog closes
itself; otherwise it stays open and the summary lists the problems. **Close**
hides the dialog without stopping the work; the top-bar icon shows progress.

A **partial** row has an unfinished change and always needs **Apply**; its
details appear below the name. Workspace controls require a compatible
Workspace State installation. A standalone Login HUD can display restoration
reports.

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
