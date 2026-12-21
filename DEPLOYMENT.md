# Command Center Deployment Playbook

> **WARNING: Never run `pm2 restart` directly. Always use `update.sh` (which routes through `scripts/atomic-deploy.sh`).**
>
> **`scripts/deploy.sh` is DEPRECATED.** It does a non-atomic `rm -rf .next` before
> building, which opens a window where the server has no build to serve if the
> build fails mid-way. `update.sh` / `scripts/atomic-deploy.sh` build into a temp
> directory and atomically swap `.next` in with a single `mv` — there is never a
> missing-build window, and a failed health check triggers a verified auto-rollback.
> Prefer `update.sh` for every manual and automated deploy.

---

## Quick Deploy

```bash
~/projects/command-center/update.sh
```

That's it. The script handles everything: backup, git pull, `npm ci`, build (atomic,
temp-dir + swap), pm2 restart, health check, and automatic rollback if needed —
via `scripts/atomic-deploy.sh`.

For a build+restart ONLY (no git pull — e.g. after hand-editing source on the
box), call `scripts/atomic-deploy.sh` directly:
```bash
bash ~/projects/command-center/scripts/atomic-deploy.sh \
  --app-dir ~/projects/command-center --pm2-app blackceo-command-center --port 4000
```

---

## The Golden Rules

| Rule | Why It Matters |
|------|----------------|
| **NEVER** run `pm2 restart` directly | Bypasses backups, health checks, and rollback protection |
| **NEVER** use `scripts/deploy.sh` | Deprecated — non-atomic `rm -rf .next` window; use `update.sh` / `atomic-deploy.sh` |
| **ALWAYS** let `atomic-deploy.sh` snapshot `.next` before building | Enables instant, verified rollback if the build or health check fails |
| **NEVER** hand-delete `.next` before a build | `atomic-deploy.sh` builds into a temp dir and atomically `mv`s it in — there is no window where `.next` is missing; a manual `rm -rf .next` recreates exactly the failure mode this script exists to close |
| **ALWAYS** health check after restart | Confirms the site is actually serving 200 OK |
| **ROLLBACK** automatically if health check fails | Prevents extended downtime |

---

## Deployment Playbook

### Standard Deploy

1. **Navigate to the project:**
   ```bash
   cd ~/projects/mission-control
   ```

2. **Run the update script (NOT `scripts/deploy.sh` — see the deprecation warning above):**
   ```bash
   ./update.sh
   ```

3. **Watch the output.** `update.sh` routes through `scripts/atomic-deploy.sh`, which shows:
   - Build backup / snapshot status
   - Atomic build-into-temp-dir + swap progress
   - PM2 restart confirmation
   - Health check result (green = success)

4. **Done.** A green health check means the deployment succeeded; a failed one auto-rolls back before the script returns.

### What the Script Does

1. **Backs up critical files** and verifies the checkout — the git remote must normalize to `github.com/trevorotts1/blackceo-command-center` (host + owner + repository, not just the basename; `update.sh`, `check-updates.sh` and `atomic-deploy.sh` all enforce this)
2. **Installs dependencies** — `npm ci`
3. **Snapshots the database ONLY when a person asks** (`atomic-deploy.sh --db-backup` or `CC_DB_BACKUP=1`, typed by hand; no script sets it). By default NO database copy is made — a deploy never writes a copy of the client database, and a missing snapshot never blocks a deploy. When asked, it uses SQLite's ONLINE BACKUP (`Connection.backup()`) through a Python interpreter proven to import `sqlite3` and expose `Connection.backup` (`$CC_PYTHON` hard pin wins, else `python3`/`python`/absolute fallbacks); an unprovable interpreter or an incomplete snapshot aborts pre-flight (exit 2, old build untouched). The snapshot lands as `mission-control.db.backup.autodeploy.<ts>` and the restore-verifier must print `RESTORE-VERIFIED`
4. **Resolves the served database** — `shared-utils/resolve_db.py` honors the server configuration first (`DATABASE_PATH`, then `.env.local`, then `<install>/../data/mission-control.db`), mirroring the app's `.env.local` parsing exactly (trim, unpaired quotes kept literal, CRLF tolerated); `update.sh` resolves the served DB once, enforces path parity, and passes it as `--db` so the departments sync seeds the DB the server actually serves — never a layout guess
5. **Builds into a temp directory** — never touches the live `.next/` until the build is verified good
6. **Atomically swaps** the new build in with a single `mv` — no missing-build window
7. **Restarts PM2** — restarts the `blackceo-command-center` process
8. **Health checks** — verifies the site is actually serving 200 OK
9. **Auto-rollback** — if the health check fails, restores the prior build and restarts

---

## Rollback Instructions

### If atomic-deploy.sh's auto-rollback did not run and you need manual rollback:

```bash
# 1. Stop the current process
pm2 stop blackceo-command-center

# 2. Restore the build backup
cd ~/projects/mission-control
rm -rf .next
cp -r .next-backup .next

# 3. Restore the database ONLY if a person ran the deploy with --db-backup (default deploys make no copy);
#    otherwise skip this step (newest autodeploy snapshot wins)
ls -t mission-control.db.backup.autodeploy.* | head -1
cp "$(ls -t mission-control.db.backup.autodeploy.* | head -1)" mission-control.db

# 4. Restart PM2
pm2 restart blackceo-command-center

# 5. Verify the site
sleep 5
curl -s -o /dev/null -w "%{http_code}" https://<your-subdomain>.zerohumanworkforce.com
# Should return: 200
```

### Emergency: Full Reset and Rebuild

If backups are corrupted or missing:

```bash
cd ~/projects/mission-control

# Stop PM2
pm2 stop blackceo-command-center

# Clean everything
rm -rf .next
rm -rf node_modules
rm -f package-lock.json

# Fresh install and build
npm install
npm run build

# Restart
pm2 restart blackceo-command-center

# Verify
sleep 5
curl -s -o /dev/null -w "%{http_code}" https://<your-subdomain>.zerohumanworkforce.com
```

---

## Automated Update Path (Tuesday, Friday, Sunday 2:30 AM Eastern)

Every client box updates itself on a fixed schedule with no fleet roll and no
"ask first" step. This section is the one-page answer to "what runs, which
file, what proves success, how to roll back" — see also the onboarding repo's
`UPDATE-PLAYBOOK.md` for the ONBOARDING-side half of this same chain, and its
auto-update contract for the lock and the status beacon.

### Schedule

- **Days:** Tuesday, Friday and Sunday, Eastern calendar day (America/New_York,
  DST-correct, independent of the box's own time zone).
- **2:15 AM Eastern:** the client's main OpenClaw chat gets one notice: the
  update starts in 15 minutes and the client can type `cancel` to skip it.
- **2:30 AM Eastern, plus a per-box 0 to 15 minute jitter:** the update run
  starts. A `cancel` skips THIS run only; the next scheduled day runs normally.
- One system crontab line per box (`# openclaw-auto-update`, every 5 minutes)
  installed by the onboarding repo; it replaces the old Sunday 3:00 AM cron, the
  Saturday self-update cron and the agent "ask first" job. This repo no longer
  ships `cron-prompt.txt`: nothing in Command Center asks the client anything
  before updating, and the deterministic script decides by comparing versions.

### What runs, in order

1. **The auto-update run** (onboarding repo, deterministic script, not the
   LLM) takes the shared box update lock, compares versions against GitHub
   `main`, and only continues when something is behind.
2. **`update-skills.sh` D5 block** runs the on-box Skill 32 installer:
   `32-command-center-setup/scripts/run-full-install.sh --update-only`.
3. **`run-full-install.sh` Phase 6 (update-only)** does the ONBOARDING-owned
   half: `git pull --ff-only` in the CC checkout, `npm install`, writes
   `.env.local` (gateway token / sovereign model / API-auth posture), runs
   `npm run db:push`, verifies the DATA-08 decoy-DB parity guard, reconciles
   any duplicate pm2 aliases down to one canonical process — then calls
   `cc_route_update_through_canonical_path()`, which is where control passes
   to THIS repo.
4. **THIS repo's `update.sh`** (owns the CC-side half) first **honours the
   shared update lock**: launched by the auto-update run it inherits the lock
   from its live ancestor and proceeds; run by hand while another updater owns
   the lock it changes nothing and exits **75** (deferred). Then it backs up
   critical files (to `cc-backup-<ts>/` under the backup base), verifies the
   checkout's remote identity (normalized host + owner + repository — a foreign
   checkout named `blackceo-command-center` is rejected), pulls, `npm ci`,
   resolves the SERVED database through `shared-utils/resolve_db.py` (server
   configuration first: `DATABASE_PATH`, then `.env.local` parsed exactly like
   the app, then `<install>/../data/mission-control.db`; a path-parity failure
   skips the departments sync instead of seeding a guessed DB), then **Step 5:
   Build + restart (atomic deploy)** — routes through `scripts/atomic-deploy.sh`.
5. **`scripts/atomic-deploy.sh`**: makes NO database copy by default; with the
   manual opt-in `--db-backup` it snapshots the DB with SQLite's ONLINE
   BACKUP (`Connection.backup()` via a proven interpreter — not `cp`, and a
   failed snapshot aborts pre-flight), builds into a temp dir, gates on a FRESH
   `.next/BUILD_ID` (mtime newer than build start — never accepts a stale
   artefact), atomically swaps `.next` in with one `mv` (no missing-build
   window), restarts pm2, health-checks via `scripts/cc-health-check.sh`, and
   **auto-rolls back to the prior build if the health check is not green**
   (never on exit-3 UNKNOWN — that pauses/retries instead, per the B.2 spec).

### Shared update lock and the version report

- **Lease:** `/tmp/openclaw-update.lock` (override `OPENCLAW_UPDATE_LEASE`), the
  same lease the operator fleet roll takes. `update.sh` sources the onboarding
  helper `<openclaw root>/scripts/box-update-lock.sh` (override
  `CC_BOX_UPDATE_LOCK_LIB`). If the helper is not on the box yet the run warns
  and continues, because there is nothing to serialize against.
- **How the beacon gets the Command Center versions:** once `update.sh` has
  resolved the install location (the failures before that point write no
  result), it ends with exactly one line, `CC_UPDATE_RESULT {json}`, on its own
  stdout, and writes the same JSON to the file named by `CC_UPDATE_RESULT_FILE`
  when that variable is set. The auto-update run must set that variable (or
  capture the line); a caller that does neither only has the log and the
  `version` file. Schema `cc-update-result/1`: `status` (`CURRENT`, `UPDATED`,
  `DEFERRED` or `FAILED`), `before` and `after` (the `version` file),
  `commit_before`, `commit_after`, `detail`. The beacon's
  `versions.command_center.before` and `.after` come from `before` and `after`.
- **Exit codes:** 0 current or updated; 75 deferred because another updater
  holds the lock; anything else failed. An aborted run (including a `set -e`
  abort) is reported `FAILED`.
- **Health unknown is a failure:** when `atomic-deploy.sh` exits 3 (the new
  build is swapped in but health was never confirmed, and it was not rolled
  back) `update.sh` reports `FAILED` with that detail and exits 1, never
  `UPDATED`, so the caller repairs or rolls back.
- **No client message from this repo:** under the scheduled auto-update (run id
  `auto-update-...`) the `AGENTS.md` update note does NOT tell the agent to
  message the owner; the client receives only the 2:15 AM notice and the cancel
  reply. A manual run keeps the "tell the owner" step.
- **Lock hygiene:** the lease is released by the single EXIT cleanup, after any
  node_modules restore, and the lock's flock file descriptor (fd 9) is closed
  for `atomic-deploy.sh` and every `pm2` call, so a pm2 daemon started during
  the update cannot hold the lock after the run ends.

### What proves success

- `atomic-deploy.sh` exit 0 ("green") — a fresh `.next/BUILD_ID` (mtime after
  build start) is live AND `cc-health-check.sh` returned green.
- The onboarding-side `cc_route_update_through_canonical_path()` re-checks
  this INDEPENDENTLY (belt-and-suspenders, doesn't just trust the exit code):
  `.next/BUILD_ID` mtime newer than the pull timestamp AND
  `curl -fsS localhost:4000/api/health` returns `200`. It stamps
  `commandCenterLastUpdateVerified` (true/false) in the box's build-state
  file either way — this is the single source of truth for "did the scheduled CC
  update actually take effect," not a log line or an exit code.

### How to roll back

- **Automatic (the normal case):** `atomic-deploy.sh` already rolled back and
  health-verified the prior build BEFORE the script even returns — no action
  needed. Check `pm2 logs blackceo-command-center` and the receipt in the
  update log for why the new build failed health.
- **Manual, same box:** `bash ~/projects/command-center/scripts/atomic-deploy.sh`
  re-run resnapshots and retries. To restore the LAST rollback artifact by
  hand: `rm -rf ~/projects/command-center/.next && cp -r ~/projects/command-center/.next.rollback ~/projects/command-center/.next && pm2 restart blackceo-command-center`.
- **Repo-level (a bad merge, not a bad box):** `git revert` the offending
  commit on `main` and let the next scheduled run (or a manual `update.sh`
  re-run) pull the reverted code — same atomic/health/rollback contract
  applies to a revert exactly as it does to a forward fix.

### Docker VPS boxes

CC runs as a pm2 process INSIDE the same OpenClaw container as the gateway
(`scripts/install/vps-docker-bootstrap.sh`) — there is no separate
docker-compose-managed "CC container" to recreate for a code-only update; the
in-container git-pull + build + pm2-restart chain above is identical to Mac.
The checkout lives under `/data/projects/command-center` specifically because
`/data` is the persistent bind-mounted volume, so the CC checkout + database
survive a `docker compose up -d --force-recreate` of the OUTER container (a
DIFFERENT, less-frequent maintenance action — e.g. an image/dependency bump —
from the scheduled CC code update). **Never** use bare `docker compose restart`
for that outer-container action; it skips `env_file` re-read.

---

## Cloudflare Tunnel (Mac Only)

> **If you are on VPS/Hostinger: SKIP this entire section.**
> Your dashboard is already publicly accessible via your VPS IP on port 4000.
> No tunnel needed. Just make sure port 4000 is open in your firewall.

For Mac Mini deployments, use `scripts/setup-tunnel-daemon.sh` to set up a Cloudflare tunnel.
This creates a macOS LaunchAgent that auto-restarts the tunnel if it dies.

---

## Known Issues

### Cloudflare Caching
- **Symptom:** Changes not visible after deploy
- **Fix:** Hard refresh browser with `Command+Shift+R` (Mac) or `Ctrl+Shift+R` (Windows)
- **Note:** This is client-side caching, not a deployment issue

### .next Directory Corruption
- **Symptom:** PM2 serves stale/corrupt content even with correct source code
- **Cause:** Next.js build cache becomes inconsistent
- **Fix:** The deploy script always runs `rm -rf .next` before building
- **Lesson learned:** Never skip the clean step

### 502 Errors on PM2 Restart
- **Symptom:** Site returns 502 Bad Gateway immediately after restart
- **Cause:** PM2 crashes or Next.js app fails to start
- **Fix:** The deploy script health-checks and auto-rolls back if this happens
- **Manual check:** `pm2 logs blackceo-command-center` to see startup errors

### Database Locked During Backup
- **Symptom:** Backup step hangs or fails
- **Cause:** Active database writes preventing copy
- **Fix:** By default `atomic-deploy.sh` makes no database copy at all. When a person opts in with `--db-backup`, it snapshots the DB with SQLite's ONLINE BACKUP (`Connection.backup()` through a proven Python interpreter), so the snapshot is consistent even while the server writes (committed `-wal` rows are included). If the snapshot cannot complete, the deploy aborts pre-flight (exit 2) with the old build untouched — it never falls back to `cp`.
- **Note:** If issues persist, check `lsof mission-control.db` for open handles

---

## Pre-Deploy Checklist

Before every deployment, confirm:

- [ ] **Database copy (only if you asked for one)** — deploys make NO database copy by default. If you ran `atomic-deploy.sh --db-backup`, `mission-control.db.backup.autodeploy.<timestamp>` exists and is recent ( the `update.sh` pre-update tree lands in `cc-backup-<timestamp>/` under the backup base)
- [ ] **Build is backed up** — `.next-backup/` exists and is recent
- [ ] **Clean build planned** — `rm -rf .next` will run before build
- [ ] **Health check enabled** — Script will verify HTTP 200 after restart
- [ ] **Rollback ready** — Previous backups are valid if rollback needed

---

## Troubleshooting

### Build fails with "out of memory"
```bash
# Increase Node memory limit
export NODE_OPTIONS="--max-old-space-size=4096"
./update.sh
```

### PM2 process not found
```bash
# Check if process exists
pm2 list

# If missing, recreate:
pm2 start npm --name "blackceo-command-center" -- start
```

### Health check returns 000 (no response)
- Check Cloudflare tunnel status (Mac only — VPS users skip this)
- Check PM2 logs: `pm2 logs blackceo-command-center`
- Verify DNS resolves: `nslookup <your-subdomain>.zerohumanworkforce.com`

### Rollback loop (keeps rolling back)
1. Check if issue is with new code (build succeeds but app crashes)
2. Review `pm2 logs` for runtime errors
3. Fix the underlying issue in source code
4. Deploy again

---

## PM2 Quick Reference

| Command | Purpose |
|---------|---------|
| `pm2 list` | Show all processes |
| `pm2 logs blackceo-command-center` | View app logs |
| `pm2 logs blackceo-command-center --lines 100` | View last 100 lines |
| `pm2 stop blackceo-command-center` | Stop the process |
| `pm2 restart blackceo-command-center` | Restart (use `update.sh` instead) |
| `pm2 delete blackceo-command-center` | Remove from PM2 |

---

## Anthology gates

The anthology producer/assembly gate endpoints read four environment variables
from `.env.local`:

| Variable | Purpose |
|----------|---------|
| `ANTHOLOGY_GATE_TOKEN_SECRET` | Shared secret for the gate endpoints. Generate with `openssl rand -hex 32`. Required in production. |
| `ANTHOLOGY_STATE_DIR` | Engine state directory. Optional; when unset the app resolves `OPENCLAW_DATA_DIR/anthology-engine/state`, then falls back to `$HOME/.anthology-engine/state`. Set only if state lives elsewhere. |
| `ANTHOLOGY_GATE_ENGINE` | Producer engine backend. Only supported value: `python`. |
| `ANTHOLOGY_PYTHON_BIN` | Python interpreter used to invoke the engine (default: `python3`). |

The same-origin session middleware must stay on: keep `REQUIRE_CF_ACCESS=true`
in `.env.local`. The gate endpoints are same-origin passthrough only — they are
never public.

---

## Site Details

| Property | Value |
|----------|-------|
| **App Directory** | `~/projects/mission-control` |
| **PM2 Process Name** | `blackceo-command-center` |
| **Production URL** | https://<your-subdomain>.zerohumanworkforce.com |
| **Database File** | `mission-control.db` |
| **Build Output** | `.next/` |
| **Backup Location** | `.next-backup/` |

---

**Last Updated:** October 26, 2026
