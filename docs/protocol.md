# File protocol

This is a local per-user integration contract, not a network API. The current
status schema is version 1. The supported producer is workspace-state; read this
together with its operation/coordinator documentation before writing a new
producer. Do not synthesize control markers in a live desktop session.

## Locations and publication

The runtime directory is `$XDG_RUNTIME_DIR/workspace-state/`. Producers write a
complete document to a private temporary file in the same directory and
atomically rename it into place. The HUD monitors the directory, so it also sees
replacement rather than only in-place changes. Partial JSON is never a valid
status update.

| File | Writer and purpose |
| --- | --- |
| `login-hud-status.json` | Coordinator, including `wsctl lifecycle login`: current startup stages and operation evidence. |
| `alerts.json` | Incident collector: first-party source coverage and active important incidents. |
| `startup-hud-dismissed.json` | HUD: dismissal bound to session and startup time; `background` keeps restoration running. |
| `startup-abort.json` | HUD: request to stop the exact current startup restoration. |

Cleanup status is separate:
`${XDG_STATE_HOME:-$HOME/.local/state}/gc-profiled/status.json`.

## Status document

Required fields are `schema_version: 1`, `session_id`, `started_at`, `updated_at`,
`overall_state`, `overall_message`, `stages`, and `error_log_path`. Timestamps are
ISO 8601 strings. `mode` defaults to `startup`; `show_startup_hud` defaults to
true. The HUD presents only startup status: a document with any other `mode`
is ignored, so nothing is shown and nothing is written. The HUD takes no part
in power off or restart and neither writes nor reads any shutdown marker. The
report must match the current GNOME Session Manager-derived session
identity, not merely a recently written timestamp.

This structural example is deliberately synthetic; it cannot authorize a live
session:

```json
{
  "schema_version": 1,
  "mode": "startup",
  "session_id": "example-login",
  "show_startup_hud": true,
  "started_at": "2026-01-01T09:00:00Z",
  "updated_at": "2026-01-01T09:00:05Z",
  "overall_state": "running",
  "overall_message": "Restoring example windows",
  "error_log_path": "/tmp/example-startup.log",
  "stages": [
    {
      "id": "browsers",
      "label": "Browser windows",
      "state": "running",
      "message": "Verified 2 of 3 windows",
      "current": 2,
      "total": 3,
      "events": [
        {"at": "2026-01-01T09:00:05Z", "state": "running", "message": "Waiting for one window"}
      ]
    }
  ]
}
```

A stage requires `id`, `state`, and `message`; `label` or `name` supplies its
heading. Supported states are `pending`, `waiting`, `running`, `ready`,
`degraded`, `failed`, and `skipped`. The last four are terminal. A `degraded`
stage represents verified safe fallbacks; `failed` marks a stage that did not
complete.

Numeric `current`/`total` or `fraction` supplies clamped 0–1 progress. Unknown
nonterminal progress is indeterminate. Terminal stages without explicit progress
count as complete for the overview; this visual fraction is not authorization.
Stages sharing `group_id` form one job named by `group_label`, with averaged
progress and merged activity. The HUD accepts at most 64 stages and the last 32
events per stage. Event fields are `at`, `state`, and `message`.

## Lifecycle login producer

With the workspace lifecycle enabled, `wsctl lifecycle login` publishes this
document through Workspace State's `lifecycle_hud` module. It writes startup
documents with `show_startup_hud: true` and one stage per workspace that is not
parked, counting verified entries in `current`/`total` and naming failures in
`message`. It creates the document after taking the operation lock. Abort takes
effect between restoration steps: the report ends with `operation_state:
"cancelled"`, `cancelled: true`, a degraded overall state and degraded
unfinished stages. A report still `running` when the service stops is finalized
as `failed`.

## Operation identity

Startup status adds `operation_id`, `operation_state`, and `cancelled`.
`operation_state` is backend lifecycle evidence; it does not replace the HUD's
independent checks.

`operation_context` contains exactly these six fields:

| Field | Meaning |
| --- | --- |
| `boot_id` | Current kernel boot identity. |
| `login_generation` | Exact current login identity. |
| `operation_id` | Same operation as the surrounding startup report. |
| `mode` | `startup`. |
| `attempt` | Positive integer attempt number. |
| `deadline` | Positive finite absolute monotonic seconds for this boot. |

The context is immutable. Expiry, old boot/login identity, and missing context
make abort unavailable. Reports without a context can still be displayed.

## Independent reports

`alerts.json` has `schema_version: 1`, `sources`, and `incidents`, with scan and
boot metadata. Only allowed first-party source identifiers and active
blocker/critical incidents are displayed. The report is bounded to 64 sources
and 200 incidents. Missing coverage, a scan older than 15 minutes, or a scan
from another boot is shown as unverified. Acknowledgment invokes only the fixed
`~/.local/bin/wsctl alerts ack SOURCE CODE` argv with validated identifiers; it
never executes commands supplied by incident content.

Cleanup reports contain `schema_version: 1`, `updated_at`, a `daemon` object,
and `profiles`. Each profile has a name, enabled flag, state, message, and
nullable last-start/finish/success/failure/next-run timestamps. States are
`pending`, `running`, `ok`, `failed`, and `disabled`. The HUD limits input to
2 MiB and 256 profiles and requires a fresh running heartbeat for availability.
These reports are consumed only for startup presentation and cannot reopen a
hidden HUD or enable cleanup.


## Startup controls

Abort restoration atomically writes `startup-abort.json` with `schema_version: 1`,
`mode: "startup"`, `session_id`, `operation_id`, the exact six-field startup
`operation_context`, and ISO 8601 `requested_at`. The coordinator validates the
complete operation identity before stopping remaining restoration work. It
publishes `operation_state: "cancelling"`, then `"cancelled"` with `cancelled: true`
and truthful degraded status. Already opened applications remain preserved. Explicit startup `operation_state`
`running` or `cancelling` keeps active controls available even if a category has
already made `overall_state` failed or degraded; completed/failed/cancelled
operation states are terminal. Legacy reports without that lifecycle state use
the overall state.
The HUD displays a pending request until backend status confirms the result;
a failed receipt write leaves restoration active and permits a retry. This file
has no authority over power off or restart.

Run in background hides the startup HUD and records dismissal reason
`background`; the backend continues. The accessible top-bar **Workspace
restoration status** button reopens the current startup report. It deletes only
a dismissal matching the report's session and startup time, and never starts a
new operation. Completed or cancelled reports can also be reopened. Reopening
is unavailable at the lock/greeter boundary.

The same action is exposed as the boolean-returning D-Bus method
`org.sagecat.LoginHud.ShowStartupStatus` at `/org/sagecat/LoginHud` on the Shell's
session bus name `org.gnome.Shell`. A true result means the current startup
report was reopened; false means no eligible report or the dismissal could not
be removed. The extension removes its top-bar actor on disable.


## Workspace management CLI

Manage discovers the current backend asynchronously using `wsctl lifecycle list
--json`. The supported lifecycle response is version 1:

```json
{
  "version": 1,
  "enabled": true,
  "busy": false,
  "compact_workspaces": true,
  "profiles": ["professional", "gaming"],
  "profile_workspaces": {"professional": ["research"], "gaming": ["research"]},
  "current_profile": null,
  "workspaces": [
    {
      "id": "research",
      "name": "Research",
      "desired": "parked",
      "observed": "partial",
      "phase": "parking",
      "detail": "An owned unit is still populated",
      "windows": 1,
      "runtime": [{"id": "worker", "state": "running", "measured": {"populated": true}}],
      "checkpoint": true
    }
  ]
}
```

The optional boolean `compact_workspaces` indicates that parking removes native
GNOME slots. When true, Custom Apply preserves a visible replacement and at
least one Active or Background target. An omitted field uses permanent slot
behavior, as do reports with `compact_workspaces: false`.

The optional `current_profile` field identifies the current named profile (a
string from `profiles`) when all workspace states match its targets and have
been verified idle. A null value means no profile is confirmed. When it is null
and every row is idle and verified, the panel compares the Active and Background
rows with `profile_workspaces` and, among profiles sharing at least one of those
rows and within three differences, names the closest profile with each
additional (`+`) and missing (`−`) workspace. Equal members with other
priorities stay `Custom workspaces`, with the closest profile in the
accessible name. This is presentation only.

Older backends may omit `current_profile`. The UI then retains only a locally
verified receipt for the current Shell session, while state and any supplied
membership still agree.

Optional historical `last_requested_profile` and `last_verified_profile`
identify the last requested profile and the last fully verified apply, or
null. These identifiers may refer to profiles since removed from the
configuration. Manage shows this history when a settled current profile
differs from the last request or verified apply. Only `current_profile` identifies the actual
current profile.

The optional `profile_workspaces` object maps every advertised profile ID to
its ordered Active and Background workspace IDs. Each list contains unique
IDs present in `workspaces`. An omitted field means member names are
unavailable. Profile selection and Apply remain supported.

The optional `profile_progress: 1` capability enables progress for one
profile operation. Manage supplies a fresh lowercase 32-digit hexadecimal
request ID as `wsctl lifecycle profile ID --request-id REQUEST` and observes
the existing atomic `workspace-state/lifecycle/profile.json` receipt under
`XDG_DATA_HOME` (default `~/.local/share`). During the operation, the version
1 receipt includes an advisory `progress` object with these fields:

```json
{
  "version": 1,
  "request_id": "12345678123412341234123456789abc",
  "workspace": "research",
  "phase": "closing-windows",
  "completed": 2,
  "total": 4,
  "current": 1,
  "count": 3,
  "elapsed_seconds": 15
}
```

The request and profile IDs must match the submitted operation. The total
matches the initial workspace set and completed matches the recorded
outcomes. Workspace and substep counters may be null when inapplicable.
Phase labels include planning, checkpoint, closing windows, stopping
processes, changing native slots, restoration, placement and verification.
The UI watches atomic file replacements, uses asynchronous bounded-size
reads and a low-frequency local reread while the operation runs. It neither
starts more commands nor trusts progress as proof of success. The
elapsed time estimate uses the local monotonic clock between backend updates;
processed workspace and substep counts only change with a valid receipt. The
final receipt omits the progress object; completion still requires the command
receipt and refreshed idle state. A backend without the advertised
capability uses the original command and activity label.

Workspace, runtime and profile IDs are lowercase identifiers matching
`[a-z][a-z0-9_-]{0,47}`. Workspace names and IDs must be unique. Desired states
are `active`, `background` or `parked`; an unreadable record may report
`unknown` instead. Observed state also permits `partial` or `unknown`. Phase is
`idle`, `parking`, `opening` or `prioritizing`. The `windows` field is a
nonnegative integer when known; `checkpoint` is a boolean indicating that a checkpoint is recorded. Recovery
errors or missing verification are reported separately through observed state
and detail. Runtime unit states
are `running`, `stopped` or `unknown`. A verified stopped unit has
`measured.populated: false`; contradictory or absent population evidence is
presented as unknown. The reported counts apply to owned units only.

A user-approved individual change invokes `wsctl lifecycle set ID STATE`; an
explicit same-state retry of an idle partial Active or Background row invokes
`wsctl lifecycle reconcile ID`. A profile invokes `wsctl lifecycle profile ID`.
Exit 0 denotes successful backend completion; exit 3 denotes a partial operation.
A successful `set` receipt is a JSON object containing `id`, `desired`,
`observed` and `phase`. Both states must match the requested target and the
phase must be `idle`. A `reconcile` receipt contains `id`, `desired` and
`observed`. Its idle phase is checked in the fresh list. A successful `profile`
receipt maps every workspace ID to an object with `state: "verified"` and the
profile's `desired` target. For example:

```json
{"research": {"state": "verified", "desired": "parked"}}
```

A partial profile can include `state: "failed"` or `state: "blocked"` and a
`detail` string for each incomplete target. Manage displays bounded failure details only for the exact
initial workspace IDs. These receipt details are not written to logs.

The dialog independently checks the receipt against the refreshed idle list.
The profile receipt and refreshed list must contain exactly the initial list's
workspace IDs. Every target must agree with desired and observed state, and
phase must be `idle`. A missing or invalid receipt keeps the dialog open, stops
unsubmitted steps, and refreshes the list. A busy report disables all submissions
and defers verification until idle within the bounded refresh period. A missing
subcommand on an older wsctl or an explicit `enabled: false` response permits
the legacy `wsctl workspace list --json` and `workspace on|off -- NAME` family. Malformed or failed enabled lifecycle queries
block Apply. The extension never falls back from a failed lifecycle mutation to
a legacy command.
