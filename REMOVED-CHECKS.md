# Removed checks (checks cleanup, branch dec8/CHECKS-CC)

Command Center went from 39 checks per batch to 17. Nothing was dropped for being
unneeded: jobs that each re-ran `npm ci` before a test taking under a minute were
merged, so one checkout, one Node setup and one install serve many tests. Every
original step still runs, in its original order, under a comment line naming the
job it came from. The only change in what runs: the three separate legs of the
Interview-unlock matrix are now one job running the same three Playwright
projects in a single invocation.

Everything below is restorable from git history (`git show origin/main~:<file>` on
the commit before this change, or `git log --diff-filter=D -- .github/workflows`).

## qc-cc.yml

| Job name that no longer appears | Where its steps run now |
| --- | --- |
| Shell script syntax (bash -n) guard | Static checks |
| No client names in tracked files (authoritative scan) | Static checks |
| QC scorer independence | Static checks |
| My AI CEO off-brand color gate (indigo/purple/fuchsia) | QC Command Center |
| U117 comms-QC conformance gate + mutation proof | QC Command Center |
| Rescue Rangers ticket store + relay snippets (node --test) | QC Command Center |
| Port-pin and env-bleed guard (v4.42.0+) | Build smoke test |
| B.1 deep-health truth table (vitest) | Deep health (truth table + probe) |
| B.1 thin-probe fixture (cc-health-check.sh) | Deep health (truth table + probe) |
| Create-task e2e (Playwright) | Create-task and prove-zhe e2e |
| prove-zhe web e2e + interview ZHE gates (P3-8) | Create-task and prove-zhe e2e |
| Interview-unlock shell-lock e2e (Playwright) (chromium-desktop) | Interview-unlock shell-lock e2e (Playwright) |
| Interview-unlock shell-lock e2e (Playwright) (webkit-iphone) | Interview-unlock shell-lock e2e (Playwright) |
| Interview-unlock shell-lock e2e (Playwright) (chromium-pixel7) | Interview-unlock shell-lock e2e (Playwright) |

## Deleted workflow files

| Old workflow file and job name | Where its steps run now |
| --- | --- |
| agent-identity-guardrail.yml: No agent identity may direct persona assumption | Static checks |
| agent-identity-guardrail.yml: n8n workflow validator rejects fenced and malformed output (T2-39 / A46) | Static checks |
| config-guard.yml: Verify config files are empty/template (no client data) | Static checks |
| ci-pins.yml: Runner and action pins match the reviewed set | Static checks |
| update-approved-target.yml: Approved target pin suite | Static checks |
| update-approved-target.yml: Networked ls-remote check | Static checks |
| update-approved-target.yml: Version route commit tests | QC Command Center (needs `npm ci`, so it sits with the install there) |
| presentation-engine-parity.yml: presentation_job parity vs pinned canonical commit (warn-first) | Static checks |
| dependency-audit.yml: dependency-audit | Static checks (`npm audit` reads the lockfile only, so no install is needed) |
| raw-status-writer-guard.yml: Static call-site guard (+ mutation proof) | Client-message and status guards |
| raw-status-writer-guard.yml: Behavioral fixture - task_events now appears for previously-unaudited paths | Client-message and status guards |
| report-back-invariant.yml: Static call-site guard (+ mutation proof) | Client-message and status guards |
| report-back-invariant.yml: Behavioral fixture - worker paths never message the client | Client-message and status guards |
| silent-terminal-stop-guard.yml: Static call-site guard (+ mutation proof) | Client-message and status guards |
| silent-terminal-stop-guard.yml: Behavioral proof - one notice per permanent stop, never zero, never two | Client-message and status guards |
| department-optout-wiring-guard.yml: Static call-site guard (+ mutation proof) | Client-message and status guards |
| council-approved-portrait-manifest.yml: approved-art-contract | Council room tests (council.yml) |
| council-live-advisor-drawer.yml: advisor-drawer | Council room tests |
| council-mobile-responsive-contract.yml: mobile-contract | Council room tests |
| council-mounted-event-room.yml: real-room | Council room tests |
| council-portrait-asset-contract.yml: variant-generation | Council room tests |
| council-portrait-asset-contract.yml: exact-owner-roster | Council room tests |
| council-portrait-seat-render.yml: portrait-seats | Council room tests |
| council-projection-card-coherence.yml: projection | Council room tests |
| council-recorded-replay.yml: saved-event-replay | Council room tests |
| council-run-start-receipt.yml: start-receipt | Council room tests |
| fleet-gate-routes.yml: Both Contabo servers are read; every VPS box has a route | Update and sync contracts (contracts.yml) |
| sync-departments-contract.yml: sync-departments | Update and sync contracts |
| update-main-convergence-guard.yml: Update preserves runtime state and converges to main | Update and sync contracts |

## Notes on the merge

- Council path filters: `council.yml` runs when any path from the nine old filters changes (the union), so a council change now runs all nine test groups in one job. The Playwright Chromium install appears once instead of twice.
- `contracts.yml` keeps the push-to-main trigger the convergence guard had, with the union of the three path lists.
- Node versions: Rescue Rangers needs `node:sqlite` (Node 22.5 or newer), so that section keeps its own Node 22 setup step and needs no install. The Create-task and prove-zhe job runs both on Node 22 (the repo supports 20 and 22). The version-route tests moved from Node 24 to Node 20 inside QC Command Center.
- The thin-probe fixture's job-level environment is exported from its first step through `GITHUB_ENV`, so it applies to the probe steps only and never to the truth-table steps that run before it.
