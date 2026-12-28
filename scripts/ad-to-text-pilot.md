# Run a private Ad to Text pilot connector

Use this entry point only on a dedicated Command Center worktree with the isolated host instrumentation and middleware. Keep the standard dashboard and its listener, env files, supervisor and gateway intact. This command starts one foreground Next production process on loopback port 4087. It admits new builds only in the explicit `--start-signed-open` mode below. It never updates existing phone settings, provisions network routes, loads general credentials or starts other services.

## Disabled startup

Run as the non-root owner of the private installation, using the exact Node binary recorded in the install plan and build inventory. The runtime needs process.execve. Set BOARD to the absolute directory prepared by owner_install.py. It must sit immediately below the private folder containing the plan and identity. Complete register-line and stage-host first. Preserve those receipts, the isolated database and the two-host reservation. Keep private directories mode 0700 and private files 0600 with no symlinks or hard links. Take a consistent backup of the dedicated database before launch. Normal startup can run migrations.

Build the dedicated worktree with the canonical manifest before starting. Require the current source tree, real build ID, matching native SQLite runtime, and the isolated host guards in both middleware and instrumentation. Leave all production dotenv files out of the worktree. From that worktree, after setting NODE to the approved absolute executable, run the following only when a local start is intended.

```sh
env -i PATH="$(dirname "$NODE"):/usr/bin:/bin" "$NODE" scripts/ad-to-text-pilot.cjs --start-disabled "$BOARD"
```

The launcher reconstructs the exact disabled host settings from the evidence. It supplies AD_TO_TEXT_ISOLATED_HOST=1 separately, keeps Cloudflare Access required, checks the private database binding and generates fresh in-memory CSRF and interview cookie secrets at each boot. Reload the authenticated page after a restart. No owner session or permission is manufactured. Preserve the private app's restricted ingress. Keep the public visitor relay on its own hostname and process.

## Signed pilot cutover with intake held

Only use this mode after the separate scoped release decision described in Skill 87 FLEET.md. Complete owner_install.py bind, provision.py and release_packet.py with operational permissions. A setup-only permission revision cannot be used. The private registration must still match the exact host, business, workspace, location, one receiving number, controlled contact and permission record. Keep the original disabled-host evidence intact.

Install the independently trusted Ed25519 SubjectPublicKeyInfo public PEM at the private owner folder's release-public.pem. Never take the trust anchor from the packet. Keep the private signing key off the host. Install only the approved release_packet.py server output in registration/signed-server.json under BOARD. Keep the matching approved guide library with the central app. Supply neither a GHL key nor a Command Center master credential. The launcher derives both revisions from separate clean Git worktrees named cc and onboarding in the same parent directory. The compiled inventory must name the current cc commit.

```sh
env -i PATH="$(dirname "$NODE"):/usr/bin:/bin" "$NODE" scripts/ad-to-text-pilot.cjs --start-signed-held "$BOARD"
```

Held mode enables the verified pilot connector with AD_TO_TEXT_STOP_BUILDS=1 and is the normal choice. It can authenticate authorized pilot services. A hold blocks new builds only. Existing authorized operations may still run. There is no production mode here.

### Incoming text verification keys

Signed inbound texts are verified against the GHL public key file. Write its absolute path, followed by a newline, to `$BOARD/registration/ghl-keyring-path.txt`, mode 0600. The key file itself must also be a private 0600 file, in the usual `{"keys": {...}}` format. It holds public keys, not secrets. Signed-open startup refuses unless at least one key is active, unexpired Ed25519. Signed-held startup never refuses over this file, so recovery stays available: it passes any readable key file through, and otherwise warns and starts with signed texts refused.

### Open intake for an attended session

This needs the owner's explicit go for this session, quoted in the ledger before the command runs. A successful signed-held start must come first. Before opening, confirm that no unfinished run is waiting, because a worker can claim it as soon as intake opens. Stop the held server with Ctrl-C, then run:

```sh
env -i PATH="$(dirname "$NODE"):/usr/bin:/bin" "$NODE" scripts/ad-to-text-pilot.cjs --start-signed-open "$BOARD"
```

This mode runs every signed-held check on the same signed packet and differs only in setting AD_TO_TEXT_STOP_BUILDS=0. Record the command in the ledger. After signing in again, open `/ad-to-text/board` and confirm that the "Campaign builds are paused" banner is absent. Do not probe submit to test it: an accepted request starts a real build.

To close, pause the campaign in the product with the worker running. Some states never reach Paused, and an edited campaign can show Draft while it is still live. Unless no campaign is live and each is Paused or a never-installed Draft, set the pilot workflow to Draft in the CRM and switch off the bot on the test contact; a hold does not stop existing enrollment. Stop every worker once idle, including one started in a terminal, stop the open server with Ctrl-C, start again with `--start-signed-held`, and confirm that the banner is back. With all workers stopped, confirm once more that the workflow is Draft.

#### Emergency stop

Do not just stop the server. A published workflow keeps sending each new text to it, and with the server gone nobody answers. In order:

1. In the CRM, set the pilot workflow to Draft and confirm it.
2. In the CRM, switch off or unassign the bot on the test contact, and stop any external responder. A person takes over the inbox, including any STOP.
3. If the server is up, press Pause.
4. Stop every worker, including one started in a terminal.
5. If the server is healthy, restart it with `--start-signed-held`. If the server is the problem, stop it only after step 1 is confirmed.
6. With all workers stopped, confirm once more that the workflow is Draft. An install in flight could have published it.

Keep the receiver running. If the CRM cannot be reached for step 1, leave the server running, press Pause, tell the owner, and set Draft as soon as the CRM is back.

### Protected preview

Before signed startup, independently verify the exact canonical HTTPS central origin and store it as a single raw line, with an optional final LF, in `$BOARD/registration/pilot-central-origin.txt`. This owner-only regular file must be mode 0600 in a private 0700 directory, with one link. Its origin must match the independently approved signed release exactly. No default or origin inferred solely from the signed packet is accepted.

Store the preview automation credential separately in `$BOARD/registration/vercel-preview.key`, with the same private file requirements. The launcher reads it only after verifying the signed pilot destination, then supplies `AD_TO_TEXT_PILOT_CENTRAL_ORIGIN` and `AD_TO_TEXT_VERCEL_PREVIEW_KEY` to that isolated server. Disabled startup ignores these files. Keep both files outside the signed packet, browser, source tree and logs; never paste the credential into a link or sign-in form. The Next service wrapper receives an explicit process environment with fresh session secrets and no dotenv source.

The owner must separately authenticate to Cloudflare Access and have browser access to the protected Vercel preview. Sign in to the preview in that same browser before starting a fresh handoff from Command Center. Never paste the automation key into a link, cookie or sign-in form. After an expired or interrupted handoff, launch again to get a fresh single-use code.

## Failure handling

A preflight refusal exits 78 and names the failing stage without printing private inputs. Reconcile the evidence or rebuild from the approved source. A busy port causes a startup failure.

A hard crash leaves the startup lock behind. No manual step is needed: run the held start again. The launcher proceeds only when the recorded process is gone, and the server takes the lock over. An empty lock file (possible after power loss, but also the instant in which another copy is starting) counts as left over only if it is still empty after two seconds, no process has it open (checked with lsof) and nothing answers on the pilot port. It refuses when that PID is running (under any user, including an unrelated process that reused the number after a reboot) the lock is unreadable, half-written or otherwise malformed, or an empty lock fails any of those three checks; inspect the isolated process before going further. If builds were open when the server died, follow the emergency stop steps first.

 Do not remove a lock from a running process, stop another listener, use a different number or substitute the main dashboard. A successful preflight alone does not establish readiness. Verify the local health response, authenticated owner scope, denial of unrelated dashboard routes and signed service controls during the approved verification phase.

### Private approval inbox

Use a fresh random 32-byte key encoded as 64 lowercase hexadecimal characters in registration/folder-operator.key, mode 0600. Keep this credential exclusive to the isolated server and its foreground folder operator. Never reuse an existing dashboard credential. Set MC_API_TOKEN only in the folder operator process for its loopback approval calls. Keep it out of all campaign workers and browser sessions. Disabled startup ignores this file.

The signed server accepts the exact approvalRequest object emitted by crm.workflow_folder at POST /api/approval-requests over loopback with the registered Host header. Poll only the individual request and approval record by ID. The verified owner opens Review approvals on the private board to decide. Creating a request grants no permission. The existing Skill 44 operator checks the approved digest and the original database row before any change. Workflow drafts use their existing signed service request and the same owner inbox.
