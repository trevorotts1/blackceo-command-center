# Scoped owner mapping (owner login, operator-owned installations)

Status: 2026-12-25. Fix for the owner-login incident of the same day: a real
Cloudflare Access email sign-in reached `/api/auth/owner-session` (the expected
`owner_session_missing` pre-session 403), but `mint-owner-login.ts` refused to
mint. The isolated pilot HOME had no legacy `~/.openclaw/.operator-is-owner`
marker; `resolveOwnerChatId()` therefore rejected the explicit owner chat id
(it is a known OPERATOR id), so mint refused. The marker was restored by hand
after review, but it recorded no installation, tenant, owner or approval and
could silently be copied or lost.

## What is added

- `src/lib/auth/owner-mapping.ts` — the scoped record, its strict validator
  and the `ownerLoginPreflight(host)` the login path calls.
- `scripts/owner-mapping.ts` — operator-only `check`, `provision` and `repair`
  commands (never mints, never restarts or starts a service).
- `src/lib/notify.ts` — exported `resolveExplicitOwnerChatId()` (the explicit
  owner record with no operator filter) and `isKnownOperatorChatId()`, so the
  mapping validator can prove the operator/owner match without changing
  `resolveOwnerChatId()` or its client-protection guardrail.
- Wiring: `scripts/mint-owner-login.ts` (mint), `POST` and `PATCH` in
  `src/app/api/auth/owner-session/route.ts` (serve, renew). The normal
  client-owner path is unchanged.
- User-facing text in `src/app/owner-login/page.tsx` for an unavailable owner
  mapping and a post-SSO return hint (no raw JSON is shown to the owner).

## Record

Path: `<dirname(resolveWorkspaceBase())>/owner-mapping.json` (default
`~/.openclaw/owner-mapping.json`; override `CC_OWNER_MAPPING_FILE`), mode 0600.
It sits beside the legacy `.operator-is-owner` marker and `openclaw.json`.

```json
{
  "schema": "cc.owner-mapping.v1",
  "installationId": "<the registration's installationId>",
  "tenantId": "<the registration's tenantId>",
  "companyId": "<the registration's companyId>",
  "host": "<the configured public hostname>",
  "ownerChatId": "<explicit OPENCLAW_OWNER_CHAT_ID record>",
  "operatorChatId": "<the same id, a known operator id>",
  "ownerSubject": "invited-owner:<sha256(ownerChatId)>",
  "selfOwned": true,
  "authorization": {
    "kind": "owner-approved",
    "by": "<owner email allowed by this registration>",
    "at": "<ISO time, not in the future>"
  }
}
```

## Trust rules (fail-closed)

`validateOwnerMapping(record, host)` accepts only when ALL of these hold:

1. schema `cc.owner-mapping.v1`; string fields non-empty; `selfOwned === true`;
2. the trusted `tenantRegistration(host)` is `kind: 'self'` (a client-kind
   registration can never use an owner mapping);
3. exact context: mapping installationId / tenantId / companyId equal the
   registration, and match `MC_INSTALLATION_ID` / `MC_TENANT_ID` / `MC_COMPANY_ID`
   when configured; `host` equals the request/mint host;
4. operator id equals the explicit owner id and is a known operator id
   (`isKnownOperatorChatId` — not "contains a digit" and not an allowFrom guess);
5. the explicit owner record (`resolveExplicitOwnerChatId()`, env → .env.local →
   openclaw.json env.vars → secrets/.env → build-state ownerChat) equals the
   mapping's ownerChatId; `ownerSubject === ownerSubjectForChatId(ownerChatId)`;
6. authorization is `kind: 'owner-approved'`, its `by` is an identity in the
   registration's `allowedEmails` or `subjects` (case-insensitive), its `at` is
   a valid ISO time not in the future.

`ownerLoginPreflight(host)` chooses the path:

- explicit owner id is a known operator id → **the scoped mapping is required**;
  missing/mismatched/unapproved → `{ok:false, code, message}` (fail closed);
- otherwise → the pre-existing explicit-client-owner path (`resolveOwnerChatId()`);
  no mapping is needed and no client behaviour changes.

**An operator id is never owner by itself**: the legacy marker plus an operator
id is no longer sufficient for login. `operatorIsOwnerBox()` (notifications)
is unchanged; it is not consulted to authorise owner login.

## Wiring (consistent across mint / serve / renew)

- mint: `ownerLoginPreflight(host)` before any signing; a failed preflight
  prints an actionable refusal and no ticket, exit 1.
- POST (serve): after grant + `registrationAllowsOwnerLogin`, the CURRENT
  owner preflight must pass and `ownerSubjectForChatId(ownerChatId)` must equal
  the ticket subject → otherwise `503 owner_mapping_unavailable` (or
  `owner_ticket_invalid` if the mapping names a different owner). This check
  happens before the nonce is consumed, so a blocked request does not burn a
  ticket.
- PATCH (renew): the same preflight re-derives the current owner; a removed or
  changed mapping is `403 owner_session_renewal_refused`.
- GET/DELETE (session-only contract), the 403/200 contract, nonce single-use,
  expiry, CSRF/origin/Fetch-Metadata and ticket secrecy are untouched.

## Provision / upgrade / repair

Operator-only; run on the box. Read-only `check` first:

```sh
node --import tsx scripts/owner-mapping.ts check
node --import tsx scripts/owner-mapping.ts provision --owner-email <allowed owner email>
node --import tsx scripts/owner-mapping.ts repair --owner-email <allowed owner email>
```

`provision` builds the record from the trusted registration + env + explicit
owner record; the `--owner-email` argument is the explicit owner approval and
must be an identity the self registration already allows. It writes the 0600
mapping and (re)creates the legacy `.operator-is-owner` marker so notification
routing agrees (`repair` does the same for an existing installation). No
ticket is minted; no service is started or restarted. An existing mapping with
a different owner id is never silently overwritten.

An upgraded installation that has only the legacy marker + operator id now
fails `check` (`owner_mapping_missing`) until an operator runs `repair` with
the approved owner email — that is the fail-closed preflight before offering
login. Legacy marker alone cannot authorise.

## Scenarios covered by tests

- `tests/unit/hq/B33/owner-mapping.test.ts` — path in the isolated-HOME layout;
  missing mapping fails closed even with the legacy marker; valid mapping
  resolves an operator owner; normal client owner unaffected; no-record; exact
  installation/tenant/company/host mismatch; owner≠operator; unknown operator;
  operator-id-only refusal; selfOwned; client-kind registration; approval email
  membership; future approval time; 0600 write; marker repair; placeholder
  shapes; schema name.
- `tests/unit/hq/B33/owner-mapping-wiring.test.ts` — operator-owned POST is
  503 `owner_mapping_unavailable` and does not consume the nonce; after
  writeOwnerMapping POST is 200 and the session verifies; PATCH renews then
  refuses 403 after the mapping file disappears; the real mint script refuses
  without a mapping and succeeds with one (ticket printed only after preflight).
- Existing `owner-login.test.ts` 31/31: replay, expiration, one-winner,
  CSRF/Origin/Fetch-Metadata, identity-switch, session contract M7/M8/M9/M16/M19,
  F2 removal behaviour.

## SSO return and user-facing text

- The `/owner-login` page keeps its data-free landing; error codes map to plain
  messages (no raw JSON). New: `owner_mapping_unavailable` explains the missing
  configuration and the recovery step; the hint explains an expired/reused
  ticket and the post-Cloudflare (email/Google) SSO return: reopen the private
  link and press Sign in again.
- The CF Access redirect (`redirect_url=/owner-login`) is unchanged; the ticket
  remains in the URL fragment and is never sent to a server or a log.
