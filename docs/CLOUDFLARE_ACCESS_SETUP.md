# Cloudflare Access Setup

This guide explains how to put a per-client BlackCEO Command Center subdomain behind Cloudflare Access so that only the client's email address can reach the dashboard. Reference: PRD Section 7 (Authentication) and the post-build-fixes doc P1-10.

The recommended path is the automated script. The manual dashboard path is documented below as a fallback.

## What Cloudflare Access provides

  - Edge-enforced login on every request. Cloudflare validates the user's email through a one-time PIN flow before forwarding the request to the origin.
  - A signed `Cf-Access-Jwt-Assertion` header injected on every authorized request, which the app verifies in middleware.
  - No password to manage. The client receives a 6-digit code by email at sign-in.
  - Session length is configurable per Access app. Our default is 720 hours (30 days).

The Cloudflare Access JWT is independent of any in-app session. `REQUIRE_CF_ACCESS` is OPT-IN and defaults OFF on every box (v4.72.0). Set `REQUIRE_CF_ACCESS=true` ONLY on a box that is genuinely fronted by Cloudflare Access — it adds a page-level edge gate (defense-in-depth) on top of the always-on MC_API_TOKEN bearer / WEBHOOK_SECRET HMAC gates. Do NOT set it true on a plain Cloudflare Tunnel box with no Access app: with no edge injecting `Cf-Access-Jwt-Assertion`, enforcement 401s every route and blanks the board. The board's own data always renders via the same-origin passthrough regardless of this flag.

## Prerequisites

Before you run the setup script you need:

  1. A Cloudflare account that owns the zone (for example `zerohumanworkforce.com`).
  2. A Cloudflare API token with these scopes:
     - Account: Access Apps Read, Access Apps Edit
     - Account: Access Policies Read, Access Policies Edit
     - Account: Access Identity Providers Read, Access Identity Providers Edit
     - Zone: Zone Read
     - Zone: DNS Read
     Create the token at https://dash.cloudflare.com/profile/api-tokens. Use the "Custom Token" template and add the scopes above.
  3. The Cloudflare Account ID. Find it in the right sidebar of any zone overview page.
  4. The Zone ID for the parent zone the client subdomain belongs to.
  5. The fully-qualified client subdomain (for example `acme.zerohumanworkforce.com`). DNS must already resolve to the Cloudflare Tunnel that fronts the client's BlackCEO origin.
  6. The client's primary email address. This becomes the one allowed identity on the policy.

Export these into the shell before running the script:

```bash
export CLOUDFLARE_API_TOKEN=...
export CLOUDFLARE_ACCOUNT_ID=...
export CLOUDFLARE_ZONE_ID=...
```

## Automated setup (5 steps)

The setup script is at [`../scripts/cloudflare/setup-access-app.sh`](../scripts/cloudflare/setup-access-app.sh). It is created by P1-10 in the v4.0.1 fix pass. See [`../scripts/cloudflare/README.md`](../scripts/cloudflare/README.md) for the canonical usage block.

  1. Confirm DNS for the client subdomain resolves to the Cloudflare Tunnel. `dig acme.zerohumanworkforce.com +short` should return the orange-cloud proxied address.
  2. Confirm the API token has the scopes listed above by running `curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" https://api.cloudflare.com/client/v4/user/tokens/verify | jq .success`. Expect `true`.
  3. Run the script with the subdomain and the client email as positional arguments:
     ```bash
     ./scripts/cloudflare/setup-access-app.sh acme.zerohumanworkforce.com owner@acme.com
     ```
  4. The script creates (in order):
     - A One-Time PIN identity provider on the account if one does not exist.
     - Detects whether a **Google** identity provider is already configured at the account level (see "Google login" below). It never creates one.
     - An Access Application that protects `acme.zerohumanworkforce.com/*`, with `allowed_idps` set to One-Time PIN plus Google when Google is available.
     - A policy named `Allowed users` that includes only the supplied email(s). It does not restrict which of the app's allowed identity providers the user authenticates through -- that is governed by `allowed_idps` above, not by the policy.
     - Session duration is set to `720h` (30 days). This means the client logs in once a month at most.
  5. The script prints the new App UUID, AUD, and which login methods were attached. Save the UUID into the client's row in the operator's client registry. You will need it to add more emails or revoke access later.

  6. The script also creates a **second, path-scoped access application** for the surfaces that authenticate themselves — see "Interview paths bypass" below. On a host that already had the whole-address app, that second application is added only when you re-run with `ACCESS_BYPASS_APPLY=1`.

If any step returns non-200 from the Cloudflare API, the script aborts before creating downstream resources. (Exception: a failure while creating the bypass application warns loudly and finishes the rest of the run, because the whole-address provisioning is already complete at that point. Set `ACCESS_BYPASS_REQUIRED=1` to make it a hard stop.) Re-run after fixing the failing call. The script is idempotent on the IdP, the App, its `allowed_idps`, and the Policy -- re-running it against the same subdomain never creates a duplicate resource, and re-running it against an already-existing app adds whichever of One-Time PIN / Google that app is missing. That add is a GET-merge: the script reads the app, extends only `allowed_idps`, and PUTs the same record back, so hand-set dashboard options are kept. It also turns `auto_redirect_to_identity` off when the app ends up with more than one login method (Cloudflare rejects auto-redirect with more than one, error 12130). An app with an empty `allowed_idps` already allows every login method and is left untouched.

## Google login

The script does **not** create a Google identity provider -- that requires an OAuth client ID/secret configured once, account-wide, in the Cloudflare dashboard (Zero Trust > Settings > Authentication > Login methods > Google), which only the operator can authorize. What the script DOES do:

  - If a Google IdP is already configured on the account, the script attaches it to the client's Access Application alongside One-Time PIN, so the client can sign in with either. This applies both to newly-created apps and to already-existing apps the first time Google becomes available -- **provided the script is actually RE-RUN against that app** (see "Residue on already-provisioned apps" below; the fix does not retroactively repair a box on its own).
  - If no Google IdP is configured on the account, the script prints a loud `WARNING` naming the gap and falls back to One-Time PIN only. PIN remains a fully working login in the meantime -- nothing is broken by the absence of Google.
  - **One-Time PIN is always offered, even on an app that was set up as Google-only.** A Google OAuth client whose consent screen is left "Internal" refuses every personal Gmail address with `Access blocked: ... can only be used within its organization -- Error 403: org_internal`. A client with a Gmail address cannot get past Google on such an app at all. Re-running the script against a Google-only app adds One-Time PIN, so on the sign-in page the client chooses **Email**, types their address, and enters the code Cloudflare emails them. The Google-side fix is separate and account-wide: in Google Cloud Console, set that OAuth client's consent screen to **External** and **Publish** it.
  - The script previously always attached a `require: login_method=onetimepin` clause to every policy it created. That clause is an AND condition: a login performed via Google could never simultaneously satisfy `login_method == onetimepin`, so even after Google was attached to an app's `allowed_idps`, a Google sign-in would still be rejected at policy evaluation. The clause is removed from what the script writes going forward, **and the script now also reconciles a pre-existing "Allowed users" policy that still carries the stale clause** -- it GETs the policy, and if `require` contains a `login_method` entry, PUTs it back with that entry stripped (name/decision/include preserved). Login-method selection is enforced once, at the app level, via `allowed_idps`; the policy only restricts WHO (by email) is allowed in.

### Residue on already-provisioned apps -- what a code update alone does NOT fix

Pulling this fix into the repo does not, by itself, change anything on a box whose Access app was already provisioned. The stale `login_method:onetimepin` policy clause (and a missing Google `allowed_idps` entry) are state that lives in Cloudflare's API, not in this repo -- a `git pull` changes the script, not the Cloudflare account.

  - **Blast radius:** every client Access app created by a pre-P1-08 checkout of this script carries the stale policy clause. Unmeasured until the P6-01 per-box probe runs; treat as "suspected on every box provisioned before this fix landed" until measured.
  - **Remediation:** re-run `./scripts/cloudflare/setup-access-app.sh <subdomain> <operator-email...>` against the affected subdomain from an updated checkout. The script is idempotent -- it detects the stale clause via a GET and issues exactly one PUT to remove it; it does not touch an app/policy that is already clean, and it does not create duplicate resources.
  - **Reversibility:** the policy PUT only removes the `require` entry; it does not touch `include` (the email allow-list) or `decision`. To revert, re-add `"require":[{"login_method":{"id":"onetimepin"}}]` to the policy via the dashboard or a direct API PUT.

## Interview paths bypass (LINK-1)

Problem this solves: a client arrives from Telegram holding a private interview
ticket, and Cloudflare's whole-address login stops them at the edge before the
Command Center can redeem the ticket. Their email is not on the allow-list, so
they see Cloudflare's refusal page and never reach `/interview`.

The fix is a second Access application on the SAME subdomain, with a single
`bypass` / `everyone` policy, covering only:

```
/interview  /onboarding  /owner-login  /api/interview  /api/auth  /_next
/api/logo   /favicon.svg
```

Each path is written twice — the bare path and `path/*` — because a Cloudflare
path rule covers only what it names and a wildcard does not cover its parent.
Cloudflare applies the more specific application, so everything outside this
list keeps the whole-address login.
<https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/>

Each listed route authenticates itself, so bypassing the edge does not leave it
open:

| Path | Auth it performs itself | Proof |
|---|---|---|
| `/interview` | Page shell only; every read/write below carries the signed interview cookie or ticket | `src/middleware.ts:624-632` returns before any data read; the page is a server component that renders `InterviewClient` and nothing else (`src/app/interview/page.tsx`) |
| `/onboarding/*` | Resume redirect + build-progress page; the progress read keeps its own tenant gate | `src/middleware.ts:318` (shell-lock exempt) and `src/app/api/onboarding/build-status/route.ts:37` (`resolveTenantContext`) |
| `/owner-login` (GET/HEAD only) | Data-free landing; mints the signed CSRF cookie; the redemption POST is `/api/auth/owner-session` | `src/middleware.ts:657-681` (method-scoped exemption, then its own checks) |
| `/api/interview/*` | `resolveInterviewTenant` + `refuseUnverifiedTenant` on every route (403 otherwise); `decision`/`prior-completion` additionally verify the signed `mc_csrf_token` | `src/app/api/interview/answer/route.ts:413-414`; `.../decision/route.ts:127,148-149`; `.../prior-completion/route.ts:11-17` |
| `/api/interview/remote` | HMAC body signature (`x-interview-signature`) | `src/app/api/interview/remote/route.ts:15` |
| `/api/auth/interview-session` | Verifies the signed enrollment ticket / session grant; refuses a wrong host, an expired ticket or a completed interview | `src/app/api/auth/interview-session/route.ts:37,56-60,84` |
| `/api/auth/owner-session` (POST only) | One-use ten-minute signed ticket, exact Origin, CSRF cookie, host/company/installation bound | `src/app/api/auth/owner-session/route.ts:11-15` (handler performs every check itself) |
| `/_next/*` | Static build assets only — JS, CSS, two vendored fonts | served from the build output; no data |
| `/api/logo`, `/favicon.svg` | Public-safe: a logo URL string from a machine-local JSON file, and the favicon | `src/app/api/logo/route.ts:16-23` |

`/api/interview/send-link` and `/api/auth/interview-ready`/`-invitation` under
the same prefix are OPERATOR routes: they require `subject === 'operator:api'`
plus the self-installation match and answer 403 otherwise
(`src/app/api/interview/send-link/route.ts:188-193`).

`/api/interview/gate-status` is the one route on a bypassed prefix with an
internal bypass of its own (`verifyInternalGateToken`,
`src/app/api/interview/gate-status/route.ts:78-85`) so the middleware's own
fallback fetch can read it; every external caller still goes through
`resolveInterviewTenant`.

The bypass traffic itself is not logged by Access. That is a Cloudflare
documented property of the Bypass action, not a gap this script introduces —
the routes' own gates above are the control on those paths.
<https://developers.cloudflare.com/cloudflare-one/policies/access/>

### Applying it to a host that already has the whole-address app

A run that CREATES the whole-address application adds the bypass application in
the same pass. A host provisioned earlier keeps exactly its current posture
until you explicitly ask:

```bash
ACCESS_BYPASS_APPLY=1 ./scripts/cloudflare/setup-access-app.sh acme.zerohumanworkforce.com owner@acme.com
```

The script finds the bypass application by name and path and creates it only
when missing. Re-running again makes no call. `ACCESS_BYPASS_PATHS` overrides
the path list for a host whose assets differ; `ACCESS_BYPASS_REQUIRED=1` makes a
failed bypass call a hard stop.

`/api/clients`, `/api/company` and `/api/council/capabilities` are page
requests but are deliberately NOT bypassed — they are whole-address data APIs
and the page renders without them (default brand, closed nav). The full
captured request list and that reasoning live in
[`../scripts/cloudflare/README.md`](../scripts/cloudflare/README.md).

## Manual setup fallback

If you cannot run the script (for example you are on a workstation without bash, or the API is being rate-limited), do this in the Cloudflare dashboard:

  1. Go to Zero Trust > Settings > Authentication. Under Login methods click Add. Choose One-time PIN. Save.
  2. Go to Zero Trust > Access > Applications. Click Add an application. Choose Self-hosted.
  3. Fill in:
     - Application name: `BlackCEO - <client-slug>` (for example `BlackCEO - Acme`)
     - Session duration: 14 hours by default in the UI. Click the field and switch to a custom value of `720h`. The free Zero Trust plan caps at 720h.
     - Application domain: subdomain `acme`, domain `zerohumanworkforce.com`, path empty so it covers `/*`.
  4. Click Next. On the Identity providers step, leave only One-time PIN checked.
  5. Click Next. On the Policies step, click Add a policy.
     - Policy name: `allow-owner`
     - Action: Allow
     - Session duration: same as the app
     - Include: Emails, then add `owner@acme.com`
  6. Click Next, then Add Application. Cloudflare will return the App UUID. Copy it into the client registry.
  7. Visit `https://acme.zerohumanworkforce.com` in an incognito window. You should see the Cloudflare Access PIN screen, not the BlackCEO dashboard.

## Adding more emails to a policy

Use the script's `add-email` mode if you have it, otherwise patch the policy directly:

```bash
# Append a new email to the existing allow-owner policy
APP_UUID=...        # from the original setup
POLICY_UUID=...     # from the original setup

curl -s -X PUT \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H "Content-Type: application/json" \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/access/apps/$APP_UUID/policies/$POLICY_UUID" \
  -d '{
    "name": "allow-owner",
    "decision": "allow",
    "include": [
      { "email": { "email": "owner@acme.com" } },
      { "email": { "email": "assistant@acme.com" } }
    ]
  }'
```

Alternatively, in the dashboard, open the App, open the policy, and add the new email under Include > Emails. Save.

The new email gets access on their next request. No restart, no cache flush. They will receive a One-Time PIN by email.

## Revoking access

To remove a single user:

  1. In Zero Trust > Access > Applications, click the client's app.
  2. Open the policy. Under Include > Emails, delete the email and save.
  3. Force-revoke any active sessions for that email via Zero Trust > My Team > Users > select user > Revoke sessions.

To kill access for the entire app (for example during a security incident):

  1. Zero Trust > Access > Applications. Click the three-dot menu next to the app. Delete.
  2. Alternatively, edit the policy to `decision: "deny"` so all requests fail closed without removing the app config.

The Cloudflare Tunnel does NOT need to be touched to revoke. The Tunnel is the data path. Access is the auth layer in front of it.

## Troubleshooting

### 401 / 403 with "user is not authorized"

  - The user's email is not on the policy. Add it (see above) or check the spelling.
  - The policy was created on a different identity provider than the one the user signed in with. Edit the policy to include the One-Time PIN IdP and re-save.

### Missing `Cf-Access-Jwt-Assertion` header at the origin

  - The Tunnel is bypassing Access. Confirm the Access app's domain field matches the subdomain the Tunnel is publishing.
  - The Tunnel hostname is on the `tunnel` table but the app is on a different domain (typo). Re-create the Access app with the correct domain.
  - Check `/api/system/status` in the dashboard. The `cloudflare_access` probe (see P1-12) reports degraded when the header has not been seen in the last 30 seconds.

### Session expires immediately after sign-in

  - The Access app's session duration is set to `0h` (sometimes happens after a manual edit). Set it to `720h`.
  - The user is using a browser that blocks third-party cookies and the Cloudflare login redirect cannot complete. Tell them to allow `*.cloudflareaccess.com` cookies or to use a different browser.

### PIN email never arrives

  - Check spam folder. Cloudflare sends from `noreply@notify.cloudflare.com`.
  - Confirm the user's email on the policy matches exactly what they typed at the PIN prompt. Cloudflare is case-insensitive on the local part but it will still reject if the domain part has a typo.
  - Try the magic link option if it is enabled on the One-Time PIN IdP settings.

### Operator override for local development

  - `REQUIRE_CF_ACCESS` defaults OFF (opt-in, v4.72.0), so local dev needs no override to skip the JWT verification middleware. Set `REQUIRE_CF_ACCESS=true` only on a box actually fronted by Cloudflare Access. The middleware logs an informational notice at boot when it is off (the default).

## References

  - PRD Section 7 (Authentication) for the in-app middleware that verifies the JWT.
  - Post-build-fixes Section 7.2 for the onboarding flow that invokes this script.
  - Cloudflare Zero Trust docs: https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-apps/
  - Path matching and precedence: https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/
  - Bypass action: https://developers.cloudflare.com/cloudflare-one/policies/access/
  - Access application object (`destinations`, public `uri`): https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/create/
  - One-Time PIN IdP: https://developers.cloudflare.com/cloudflare-one/identity/one-time-pin/
  - API reference for Access Apps: https://developers.cloudflare.com/api/operations/access-applications-list-access-applications
