# Chat approvals

The owner can approve from three places: the Command Center page (`/approvals/<request_id>`), Telegram, or the OpenClaw chat app. Every path ends in the same `launch_approvals` record (`authenticated_platform_record`, same scope and plan binding).

## Kinds and scopes

One list of kinds is shared by the onboarding helper (`shared-utils/owner_approval/owner_approval.py` `KINDS`), the wire contract (`tests/fixtures/owner-approval-contract.json`, which the helper's `contract.json` must match byte for byte) and Command Center: `REQUEST_KINDS` in `src/lib/approval-requests.ts`, `APPROVAL_KINDS` in `src/lib/launch-approvals.ts`, and the `CHECK` on the `approval_requests` and `launch_approvals` tables (widened last by migration `approval_kinds_copy`). The thirteen kinds are:

| Kind | What the owner is approving |
| --- | --- |
| `plan_build` | the launch plan (Skills 49, 83) |
| `paid_asset_budget` | the picture spend ceiling; the only kind that carries `cap_minor` and `currency` |
| `publish` | going live: publishing a page (Skill 6's publish gate) or a Skill 44 draft-off |
| `automation_write` | a Convert & Flow automation or CRM write (Skill 44) |
| `design_board` | copy, the Design Board, wireframes and mockups (Skills 71, 83) |
| `pin_rotation` | a key or pin rotation |
| `stub_render` | placeholder wireframes (Skill 49) |
| `email_deploy` | an email sequence deploy (Skill 50) |
| `qc_session` | a QC session sign-off |
| `traffic_routing` | changing where a page's visitors go: starting or finishing a split, or switching the route. It carries no cap and never authorizes spending |
| `paid_launch` | launching approved ads (a paid campaign); separate from `paid_asset_budget` and `traffic_routing` |
| `report_delivery` | sending a client report to the approved recipient |
| `copy` | the exact words of one page (Skill 6, "write it for me"). `preview.text` must be the whole copy and `plan_sha256` its sha256, else `copy_words_mismatch`: the owner says yes to the words shown. It permits no build, publish or other write by itself |

A kind is a distinct scope: approving one kind never approves another, and a gate compares `kind`, `location_id`, `action`, `object_key` and `plan_sha256` exactly. A request of any kind other than `paid_asset_budget` that carries `cap_minor` or `currency` is refused `cap_not_allowed`, and an approval of `traffic_routing` or `report_delivery` is minted with `cap_minor: null` and `currency: null`. Spend is checked against its own kind (`paid_asset_budget` for a picture budget, `paid_launch` for a paid launch), so no spend runs under a routing approval.

The three funnel kinds (`traffic_routing`, `paid_launch`, `report_delivery`) are the ones the Ultimate Funnel engine (`86-ultimate-funnel-ai/ufa/`) asks for; its frozen `approval_kind` enum is a subset of this list. `publish`, `automation_write` and `paid_asset_budget` are reused as they are.

## Who may read and who may decide

The agent bearer (`operator:api`) may register a request and read its status; it can never decide one. `decideApprovalRequest` (the page door) returns 403 `client_identity_required` for the agent bearer and for any identity not registered to the tenant, and `POST /api/launch-approvals` mints only from the registered client's own reply and refuses the agent bearer the same way. The chat door (`decideApprovalFromChat`) is called by the agent bearer, but it mints only from an owner message it reads in the gateway's own record (below), never from the agent's claim. Fields only the server sets (`status`, `approval_id`, `approver`, `verification_class`, `decided_by`) are refused with 403 `server_owned_field` on registration, so an agent cannot write a yes into either table. When an owner approves, `approver` (`client_identity_ref`) is the verified owner identity, never the agent.

## What an approval reads back as

An approval's binding is translated in both directions. On approval the request's `kind`, `location_id`, `action`, `object_key` and `plan_sha256` are written to the launch approval as `kind`, the `scope` JSON `{"location_id","action","object_key"}` (plus the chat audit fields when the yes came from chat) and `plan_hash` (`sha256:<plan_sha256>`). `GET /api/launch-approvals/<approval_id>` translates the stored record back into the fields a write gate checks: `kind`, `location_id`, `action`, `object_key`, `plan_sha256`, `approver`, `verification_class` (`authenticated_platform_record`), `request_id`, `expires_at`, `revoked` and `active`. `GET /api/approval-requests/<request_id>` returns the request with `status`, `short_code`, `approval_id` (null until approved), `decision_note`, `path` (`/approvals/<request_id>`, the page's own address) and `approve_by` (`["command_center","telegram","chat_app"]`). Both reads are tenant-scoped; the agent bearer and the signed-in owner may read, and another tenant's id reads 404.

When the agent relays a yes from a channel Command Center cannot read back (e.g. SMS), the text it sends along (`sender_ref`, `received_at`, `verbatim_text`) never counts as the owner's approval words: a value such as `a,publish:DRAFT,reentry:ONCE,b` is refused by the onboarding check with `APPROVAL-SCOPE`, because that check splits a scope at its commas and every comma inside a value of such a record is stored as `\u002c`, which reads back as the same comma but is never split at. This door itself refuses nobody for a comma in a real name, sentence or date.

## PLAN MODE answers on a `plan_build` request

A `plan_build` request may carry one optional field, `plan_answers`, with exactly `{"publish":"DRAFT","reentry":"ONCE"}` or `{"publish":"DRAFT","reentry":"ALLOW-MULTIPLE"}`. Any other kind, key, value or type is refused `invalid_plan_answers`, in a dry run too; a request without the field is unchanged. The answers are kept on the request row (`approval_requests.plan_answers`, migration 195), are part of replay identity (two requests that differ only in the answers stay two requests), and the owner sees them in plain words on the approval card and in the reminder text. When the owner approves such a request on the page, or in a chat Command Center reads back itself (Telegram or the OpenClaw chat), the gate view's `scope` is the list `["publish:DRAFT","reentry:ONCE"]` (or `reentry:ALLOW-MULTIPLE`), read from the request row — never from text an agent relays. A yes the agent relays from a channel Command Center cannot read back (recorded consent, e.g. SMS) cannot be verified, so it does not carry the two answers: its record keeps its stored scope string. A record on a request without stored answers keeps its stored scope exactly as before.

## One decision, wherever it is given

The Command Center page and chat write the same `approval_requests` row and mint at most one `launch_approvals` record. A request approved on the page and then answered again in chat (or the reverse) returns the first decision with the same `approval_id` and `replayed: true`, and mints nothing; a further change request on a decided request is refused `request_not_pending`. A late replay of an earlier state cannot move a decided funnel approval projection (`funnel_approvals`) back, and a late replay of `pending` or `changes_requested` leaves a `revoked` or `superseded` record as it is. A revoked launch approval reads back `revoked: true` with `active: false`, so a gate that requires `revoked: false` refuses it; the table's revoke-only trigger refuses to undo a revocation or edit any other field, and no row can be deleted.

## Contract

`POST /api/approval-requests/<request_id>/chat-decision` with `Authorization: Bearer $MC_API_TOKEN` (the agent relays).

```json
{ "decision": "approve" | "changes",
  "channel": "telegram" | "webchat",
  "source_message_ref": "telegram:<owner_chat_id>:<message_id>",
  "note": "optional" }
```

`webchat` refs are `webchat:<session_id>:<entry_id>`. Success (200) returns the request with `status` (`approved` or `changes_requested`) and, on approve, `approval_id` (the value for `CAF_APPROVAL_ID`). A repeat of the same message returns the same `approval_id` with `replayed: true`.

Failure is 400 (bad body), 403 or 409, as `{ "error": "<code>", "detail": "<sentence the agent can relay>" }`, and nothing is minted. Codes: `message_not_found`, `inbound_record_unavailable`, `owner_not_registered`, `not_from_owner`, `sender_is_bot`, `message_before_request`, `request_expired`, `text_not_a_decision`, `text_does_not_match_decision`, `ambiguous_request`, `message_for_other_request`, `message_already_used`, `request_not_pending`, `amount_not_shown` (a budget reply that does not show the amount).

`GET /api/approval-requests/<id>` also returns `short_code` (first 6 characters of `request_id`) and `approve_by: ["command_center","telegram","chat_app"]`.

A spending budget is registered as `kind: "paid_asset_budget"` with `cap_minor` (minor units, e.g. cents) and `currency`. Approving it by chat or on the page mints the launch approval with that same cap, and the page shows the spending limit. A chat approval of a budget must show the amount and be tied to the request: the agent's approval message states the amount and the code (for example `Picture budget: $25.00 USD. Code: <short_code>`) and the owner replies to that message, or the owner's own words contain both the amount and the code. A reply that does not show the amount is refused with `amount_not_shown`. An inline button never approves a budget (`amount_not_shown`), and the "only pending request" shortcut does not apply, so an answer with the amount but no code and no reply is refused with `ambiguous_request`.

## What Command Center checks itself (never the agent's claim)

It reads the owner's message from the gateway's own record, read-only: Telegram from `openclaw.sqlite` (`plugin_state_entries`, namespace `telegram.message-cache`, key `<botHash>:<account>:<chatId>:<messageId>`; directory from `OPENCLAW_STATE_DIR`, else `~/.openclaw/state`, or `/data/.openclaw/state` on VPS); webchat from the session transcript `agents/<agent>/sessions/<session>.jsonl`. Then it requires all of:

1. the message exists; 2. its chat and sender are the registered owner chat (`resolveOwnerChatId()`); 3. the sender is not a bot; 4. it was sent after the request was created and before it expired; 5. its words are a clear English yes (approve, yes, ok, looks good, go, thumbs up) or a clear change request, matching the claimed decision; 6. it is bound to this request: a reply to the agent's approval message carrying this request's code, or text containing the 6-character code, or an inline-button callback naming the full request id, or this is the owner's only pending request. For a `paid_asset_budget` request only the first two count, and the amount must also appear in the quoted message or the owner's words.

The agent must put `Code: <short_code>` in every approval message it sends.

## Telegram inline buttons

Buttons are for `automation_write` and `publish` only. Never send buttons for a `paid_asset_budget` request: a click carries no amount and is refused. Ask the owner to reply to the message that states the amount.

`openclaw message send --channel telegram --presentation '<json>'` supports `buttons` blocks (verified in the OpenClaw 2026.11 CLI help and `docs/channels/telegram/rich-messages.md`). A callback click is delivered to the agent as an owner message with the text `callback_data: <value>`. Use the value `apr:<request_id>:<approve|changes>`:

```json
{"blocks":[{"type":"buttons","buttons":[
  {"label":"Approve","action":{"type":"callback","value":"apr:<request_id>:approve"},"style":"success"},
  {"label":"Request changes","action":{"type":"callback","value":"apr:<request_id>:changes"}}]}]}
```

When the agent relays the click it sends the click's message reference. Command Center verifies it like any other owner message and accepts `callback_data: apr:<request_id>:<decision>` (the full id binds it to the request). Not verified: whether the gateway writes callback clicks into `telegram.message-cache`. If it does not, `message_not_found` is returned and the owner can type "approve <code>" instead; text replies work regardless.

## Honest limit

An agent with shell on the box could in theory tamper with local stores. This design stops the realistic failure: an agent claiming or hallucinating an approval, because Command Center needs a real owner message it reads itself. The webchat reader fails closed on anything it cannot parse; its transcript shape was not verified against a live 2026.11 gateway (none on this build machine).
