# Funnel runs — routes, events and statuses (F52)

The five Command Center routes for Ultimate Funnel AI. There is no sixth route:
alerts, routing changes and a worker's check-in travel as named event types on
`POST /api/funnel-runs/{id}/events` and come back from `GET /api/funnel-runs/{id}`.

| Route | Who calls it | What it does |
| --- | --- | --- |
| `POST /api/funnel-runs` | engine (`run` named event), paired adapter | Register a campaign run. Same caller key + same content returns the stored run; changed content with the same key is a conflict; a `run` event with a higher campaign revision updates the projection. |
| `POST /api/funnel-runs/{id}/events` | engine (step, card, named events) | Store one event once; call the board writer (K01) once for each newly stored event; never for a replay. |
| `GET /api/funnel-runs/{id}` | engine (`run_view`), campaign view | Read the run: events in order (or only those after an event id), latest `mode`, `pending_actions`, `app`, `open_path`, and for the campaign view the cards and the stored projections. |
| `POST /api/funnel-runs/{id}/actions` | campaign view (signed-in owner), engine bearer | Queue one owner command; start the pending-commands script through the job launcher. |
| `GET /api/funnel-runs/{id}/reports` | campaign view, engine | Report history for this run inside a date range: per-period totals, freshness, gaps, corrections, delivery receipts. |

## Authentication and scope

Every route authenticates with `resolveTenantContext`. A route accepts the
operator bearer (`Authorization: Bearer <MC_API_TOKEN>`, subject `operator:api`)
or the signed-in owner — the same registered-owner rule the approval decision
uses (`registeredClientIdentity` in `src/lib/launch-approvals.ts`) — and nobody
else. A missing or unverified credential fails closed with `403`
(`tenant_identity_required`); a verified identity that is neither the bearer nor
a registered owner gets `403` (`owner_or_bearer_required`).

Every handler checks caller-controlled ids against the verified scope:

- the company comes from the verified tenant context (`companyId`); a
  `client_id`, `company_id` or `campaign.client_id` that differs is `403`;
- the location is the one stored on the run; an event, campaign or update that
  names another location is refused;
- a workspace id must belong to the caller's company (a workspace row of another
  company is `403`);
- the `{id}` in the path is resolved inside the caller's company only; another
  company's run id answers `404` exactly like an unknown one;
- `event.client_id`, `event.location_id`, `event.run_id` and `event.workspace_id`
  must match the verified scope or the event is refused and nothing is written.

The two engine-facing write routes (`POST /api/funnel-runs` and
`POST /api/funnel-runs/{id}/events`) also verify `x-webhook-signature`
(`HMAC-SHA256(WEBHOOK_SECRET, rawBody)`) when `WEBHOOK_SECRET` is set, the same
no-op-when-unset scheme `/api/ad-campaigns` uses. The actions route is the
browser route and has no signature check; it relies on the session and the
registered-owner rule.

A rejected request writes no projection row: no `funnel_runs`, no
`funnel_events`, no `tasks`, no queue row.

## Registration — `POST /api/funnel-runs`

Two body shapes, one normalizer:

```json
{ "event_id": "run:run-a", "campaign": { "schema_version": "1.0", "client_id": "company-a",
  "workspace_id": "company-a-ws", "location_id": "location-a", "run_id": "run-a", "revision": 1,
  "offer_revision": 1, "build_state": "draft", "provider_delivery_state": "absent",
  "experiment_state": "none", "working_mode": "do_it_for_me" } }
```

or the flat shape: `{ run_id, request_key, location_id, workspace_id?, binding_id?,
funnel_epic_id?, ad_job_id?, offer_revision?, goal?, working_mode?, authority?,
revision?, payload? }`. An optional `binding_id` beside `campaign` is kept on the
run (it is needed by a queued command).

The campaign record is checked against the frozen `campaign` contract
(`schema_version` `"1.0"`, ids, enums, `revision`, `offer_revision`).
`authority` is `box` (default) or `cloud`. The campaign row id is
`ufa-<run id>` (F51).

| Status | Meaning |
| --- | --- |
| `201` | run registered (`replayed: false`) |
| `200` | exact retry (`replayed: true`), or a new revision of the same run (`updated: true`) |
| `400` | malformed body or campaign record; nothing written |
| `401` | `WEBHOOK_SECRET` is set and the signature is missing or wrong |
| `403` | no verified identity, not owner or bearer, or client/workspace outside the scope |
| `409` | changed payload on an existing key without a higher revision, the run belongs to another location, or the run is registered under another request key |
| `422` | unsupported `schema_version` or unknown `authority` |

## Events — `POST /api/funnel-runs/{id}/events`

One event object per request, exactly as `POST /api/funnel-runs/{id}/events`
receives it from the engine's host. The route authenticates, resolves the run in
the caller's company (`404` when the run is unknown — the engine then registers
it first), and calls the one exported `storeFunnelEvent` in
`src/lib/funnel-events.ts`. A direct call to that function and this route give
the same stored event, the same cards and the same answer for the same input.

An event is stored once per `(company, event_id)` (F51). The same event id with
the same content is a replay (`200`, `replayed: true`); with changed content it
is a conflict (`409`).

### Event types

| `event_type` | Shape | Notes |
| --- | --- | --- |
| `step` | `step_event` | `step` from the fixed list (`steps.json`), `state` one of `waiting`, `now`, `done`, `failed`, `line`, optional `command_id` + `command_outcome` (`done` or `refused`, together), `stage`, `stage_state`, `approval_id`, `result_ref`, `origin`, `links`. |
| `card` | `card_event` | `card_kind` one of `ad`, `audience_plan`, `page`, `quiz`, `report`, `question`, or an app kind: `picture`, `stopped`, `block_map`, `history_list`, `versions_list`, `map`, `links`, `tile_data`, `tile_request`, `quiz_steps`, `design` (its `content` is stored as sent); `record`, `title`, `state`, optional `html_file`, `pictures`, `content`, `next_actions`. A `page` card needs `html_file` and `record.revision`. |
| `mode` | `named_event` | `body: { "working_mode": "do_it_for_me" \| "drive_it_myself" }`. The latest `mode` event is the `mode` the read route returns. |
| `alert` | `named_event` | `body: { "alert": <alert shape> }`. |
| `routing` | `named_event` | `body: { "destination": {...}, "active_tests": [...] }`. |
| `recommendation` | `named_event` | `body: { "recommendation": <recommendation shape> }`. |
| `numbers` | `named_event` | `body: { "period": {...}, "figures": [...], "freshness": [...] }`. |
| `check_in` | `named_event` | `body: { "worker": "<id>", "next_due_at": "<time or null>" }`. |
| other named | `named_event` | any `event_type` matching `^[a-z][a-z0-9_]{1,39}$` (not `step`/`card`) with an object `body`. |

Every event carries `schema_version: "1.0"`, `client_id`, `workspace_id`,
`location_id`, `run_id`, `event_id`, `occurred_at` (UTC `YYYY-MM-DDTHH:MM:SSZ`)
and `event_type`. An optional `origin` is `{ "door": "chat" | "app" |
"claude-nine" | "schedule", "ref"?: "<token>" }`.

Board fields on a step event: `stage` (`plan`, `ads`, `pictures`, `pages`,
`follow-up`), `stage_state` (`working`, `checking`, `waiting_on_owner`,
`failed`, `done`, `cancelled`), `approval_id`, `result_ref` (a path inside the
workspace folder or an `https://` address), `origin`. K01's board writer puts
them in the card lanes.

### What the events route answers

| Status | Body / meaning |
| --- | --- |
| `201` | `{ ok: true, status: 201, event, replayed: false, board: { applied, reason?, campaignId? }, cards }` — newly stored. The board writer ran once for this event. |
| `200` | same with `replayed: true`, `board: { applied: false, reason: "replay" }`, `cards` — nothing was written and the board writer was NOT called. |
| `400` | malformed body or event schema; nothing written. |
| `401` | `WEBHOOK_SECRET` is set and the signature is missing or wrong. |
| `403` | unauthenticated / not owner or bearer, or an id outside the caller's scope. |
| `404` | `run_not_found` — the run is not registered in this company yet. |
| `409` | `conflict` — the same `event_id` with different content. |
| `422` | `unsupported_version`, or an invalid `state`, `stage` or `stage_state`. |

A failure of K01's board writer never fails the event: the event stays stored
and the answer carries `board: { applied: false, reason: "error" }`. With the
board switch `FUNNEL_BOARD_DISABLED=1` the routes answer the same and no card is
touched (`board: { applied: false, reason: "disabled" }`).

## Read — `GET /api/funnel-runs/{id}`

The engine reads the frozen `run_view` shape here through F02, so the default
answer for the operator bearer is **exactly** these five keys (F02 checks the
shape with `additionalProperties: false`):

```json
{
  "mode": "do_it_for_me",
  "pending_actions": [ <Command records> ],
  "app": false,
  "open_path": "/funnel-runs/run-a",
  "events": [ <stored events, oldest first> ]
}
```

- `events` are the run's stored events in storage order. With `?after=<event id>`
  only the events stored after that one come back (an unknown id returns all).
- `mode` is the latest `mode` event's working mode (by storage order), else the
  run's stored `working_mode`; it is always for the whole run, even with `after`.
- `pending_actions` are the queued commands no step event has answered yet, as
  frozen `command` records; a step event carrying a command's `command_id` takes
  it off the list.
- `app` and `open_path` come from `src/lib/funnel-surfaces.ts`
  (`FUNNEL_APP_TURNED_ON` = `false` in phase one; `funnelOpenPath(runId)` =
  `/funnel-runs/<run id>`).

The campaign view (the signed-in owner, or any caller with `?view=full`) gets
the same five keys plus: `run_id`, `campaign_run_id`, `goal`, `working_mode`,
`workspace_id`, `binding_id`, `cards` (K01's `listFunnelCards(run_id, company)`
for the caller's own company only), `figures` (the client ledger of verified
observations: spend, outcomes), `routing` (the page routing read model: the
main address, audience pages, default, versions and active test), and `alerts`
(open and acknowledged named alerts). `?view=run_view` asks any caller for the
five-key shape; any other `view` value is `400`.

| Status | Meaning |
| --- | --- |
| `200` | the run view (or the full view) |
| `400` | `view` is not `run_view` or `full` |
| `403` | unauthenticated / not owner or bearer |
| `404` | `run_not_found` (also another company's run id) |

## Actions — `POST /api/funnel-runs/{id}/actions`

The one writing route the browser calls, so it is **not** on
`src/lib/bearer-required-routes.ts`. It accepts the signed-in owner or the
operator bearer and nobody else. Until F54's view is folded in it has no browser
call site in the tree, so the U052 classification check names
`/api/funnel-runs/{id}/actions` as unexpected: that is "waits for F54", not a
defect. The route is deliberately never added to the bearer list or the residual
list.

Body:

```json
{
  "action": "campaign.set_mode",
  "inputs": { "working_mode": "drive_it_myself" },
  "request_key": "mode-switch-1",
  "expected_revision": 0,
  "target": { "kind": "campaign", "id": "run-a" },
  "approval_refs": []
}
```

`inputs`, `request_key` (generated when absent), `expected_revision` (default 0),
`target` (worked out from the action and inputs when absent) and `approval_refs`
(default `[]`) are optional. `binding_id` and `workspace_id` are optional when
the run already carries them; a value that differs from the run's is `403`;
when neither the run nor the body names one the request is refused (`400
missing_prerequisite`). `source_channel` is always `"command_center"` — a
command recorded here is a Command Center command, so the engine's end step
event carries its `command_id` back.

The accepted commands are the one list in `src/lib/funnel-commands.ts`:

| `action` | `inputs` | Target |
| --- | --- | --- |
| `campaign.set_mode` | `working_mode`: `do_it_for_me` \| `drive_it_myself` | `{kind: "campaign", id: run_id}` |
| `page.change_text` | `page_key`, `version` (`A`\|`B`), `revision`, `offset` (int ≥ 0 or null), `old_text`, `new_text` | `{kind: "page", id: "<run>:<page_key>:<version>"}` |
| `page.undo` | `page_key`, `version`, `revision`, `undo_point` | `{kind: "page", id: "<run>:<page_key>:<version>"}` |
| `approval.ask` | `request`: the `approval_request` shape | `request.object` |
| `approval.act` | `approval_id` | `{kind: "approval", id: approval_id}` |

The list may be a part of the engine's no-model registry (F09) and never more:
a test keeps its own copy of the engine registry's names and fails when a name
on this list is not one of them. A name not on the list is refused `422
unsupported`.

The command is a checked `command` record (frozen `command.json`): opaque
`command_id` (`cmd-<uuid>`), `request_key`, `principal` (the owner's hashed
opaque id `owner:<hex>`, or the bearer as `agent` `operator:api`), `binding_id`,
`target`, `expected_revision`, `inputs`, `approval_refs`. It is recorded once in
the `events` table (type `funnel_command`, metadata = the command record and its
request key — no new table). A retry with the same `request_key` and the same
content returns the same command (`200`, `replayed: true`) and does not start
the script again; the same key with different content is `409 conflict`.

Recording a new command starts Skill 86's pending-commands script (F09) through
the same launcher as `ufa-tick`: `python3 -m ufa.campaign.commands.pending
--client <company id> --run <run id>`, run in the installed skill folder found
by `src/lib/funnel-engine-path.ts`. When the script is absent or the kill switch
`DISABLE_UFA_TICK=1` is set, the command is still recorded (and stays in
`pending_actions` for the next `ufa-tick`), the answer records `"disabled"` in
`start.status` (with `start.reason`), and nothing is started.

| Status | Body / meaning |
| --- | --- |
| `201` | `{ ok: true, replayed: false, command, start: { status: "started" \| "disabled" \| "failed", reason? } }` |
| `200` | exact retry: `{ ok: true, replayed: true, command, start: { status: "replayed" } }` |
| `400` | malformed body or inputs; `missing_prerequisite` when no workspace_id / binding_id is known |
| `403` | not owner or bearer, or a workspace/binding outside the run |
| `404` | run not in this company |
| `409` | same `request_key`, different content |
| `422` | `unsupported` — the action name is not on the list |

## Reports — `GET /api/funnel-runs/{id}/reports`

Returns only this company's and this run's report receipts (F51
`listReportReceipts`) inside the requested range. `from` and `to` are optional:
a `YYYY-MM-DD` date or a UTC time; a receipt is inside when its stored period
overlaps the range. Invalid bounds or `from > to` is `400`.

```json
{
  "ok": true, "run_id": "run-a", "client_id": "company-a", "location_id": "location-a",
  "from": "2026-12-14T00:00:00Z", "to": "2026-12-21T23:59:59Z",
  "reports": [ <stored report records, recipient_ref removed> ],
  "receipts": [ { "report_id", "revision", "period", "channel", "delivery_key", "provider_status" } ],
  "corrections": [ { "report_id", "corrects_report_id" } ],
  "gaps": [ { "report_id", "line" } ],
  "freshness": [ <stored freshness entries> ]
}
```

Each report carries its per-period totals (`metrics`, with denominators and
sources), source `freshness`, `missing_counts` (the unresolved gaps, repeated in
`gaps`), the correction link (`corrects_report_id`) and its delivery status
(`provider_status`: `not_sent`, `sent`, `delivered`, `failed`, `unknown`). The
personal recipient reference (`recipient_ref`) is left out.

| Status | Meaning |
| --- | --- |
| `200` | report history |
| `400` | invalid `from`/`to` |
| `403` | unauthenticated / not owner or bearer |
| `404` | run not in this company |

## The `ufa-tick` job

`src/lib/jobs/funnel-tick.ts`, registered once in the `JOBS` list of
`src/lib/jobs/scheduler.ts` as `ufa-tick`, every 15 minutes, lease 10 minutes.
No model is in the loop.

1. Finds Skill 86 with `src/lib/funnel-engine-path.ts`: the installed skill
   folder under the box's OpenClaw root — `~/.openclaw/skills/86-ultimate-funnel-ai`
   on a Mac, `/data/.openclaw/skills/86-ultimate-funnel-ai` on a server box, or
   `$OPENCLAW_ROOT/skills/86-ultimate-funnel-ai` when the box declares its root.
   A missing folder or script is never guessed at.
2. Runs the tick script (F50): `python3
   <skill folder>/ufa/operations/scheduler/tick.py --client <id> ...` for every
   client that has a funnel run.
3. Then runs the pending-commands script (F09) for each of those clients.

Kill switch: `DISABLE_UFA_TICK=1` (or `true`). If it is set, or the tick script
is not installed, the job starts nothing and returns a `skippedReason` beginning
`disabled:` — the scheduler records its liveness tick as `disabled`, never a
false green. The same kill switch makes the actions route answer `disabled` and
start nothing.

Job statuses recorded by the scheduler for `ufa-tick`: `ok`, `error`, `disabled`.

## Surfaces

`src/lib/funnel-surfaces.ts` is the plug the app uses (connection point 8):
`FUNNEL_APP_TURNED_ON` (`false` in phase one; phase two sets it when the box is
paired with the cloud app), `FUNNEL_OPEN_PATH_PREFIX` (`/funnel-runs`),
`funnelOpenPath(id)`, `FUNNEL_MENU_LABEL` (`Funnel performance`), and
`FUNNEL_MENU_SHOW_RULE` (`where a funnel run exists`) — the one value F54's menu
entry reads for when it shows. The read route returns `app` and `open_path` from
this file.

## Route census and bearer list

The three mutating routes (`POST /api/funnel-runs`, `POST
/api/funnel-runs/{id}/events`, `POST /api/funnel-runs/{id}/actions`) move the
U052 census to 174 mutating, 7 webhook-protected, 167 non-webhook. Two patterns
are added to `src/lib/bearer-required-routes.ts` (55 patterns, 59 templates, 58
bearer-ONLY): `/^\/api\/funnel-runs$/` and
`/^\/api\/funnel-runs\/[^/]+\/events$/`. The actions route is not listed; the
GET routes are reads.

## Tests

```
node --import tsx --import ./tests/setup/no-owner-telegram.ts \
  --import ./tests/setup/tmp-sandbox.ts --import ./tests/setup/no-real-launchctl.ts \
  --test tests/unit/funnel-runs-routes.test.ts
```

The suite drives the real route handlers against an isolated database and never
reads a credential, calls a provider or opens a browser.
