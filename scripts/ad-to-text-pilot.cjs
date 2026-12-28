#!/usr/bin/env node
'use strict';

// Operator entry point for ONE separately prepared pilot. Never use the
// main dashboard process, runtime env files or listener-management scripts.
const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomBytes} = require('node:crypto');
const {execFileSync, spawnSync} = require('node:child_process');
const {isDeepStrictEqual: equal} = require('node:util');
const cc = path.resolve(__dirname, '..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprint = object => hash(JSON.stringify(object));
const exists = file => !!fs.lstatSync(file, {throwIfNoEntry: false});
const port = '4087';
let phase = 'arguments';

function check(value) {
  if (!value) throw new Error('Refused');
}

function secure(file, directory = false) {
  const stat = fs.lstatSync(file);
  check(path.isAbsolute(file) && fs.realpathSync(file) === file && stat.uid === process.getuid());
  check(directory ? stat.isDirectory() && (stat.mode & 0o7777) === 0o700 :
    stat.isFile() && stat.nlink === 1 && (stat.mode & 0o7777) === 0o600);
  return file;
}

function text(file) {
  secure(file);
  check(fs.statSync(file).size <= 256 * 1024);
  return fs.readFileSync(file, 'utf8');
}
const read = file => JSON.parse(text(file));

// startup-lock.ts creates the lock and writes the PID in a second call, so an empty file
// can also be a copy starting right now. It is left over (power loss) only if it is still
// empty after a short wait, no process has it open and nothing answers on the pilot port.
function abandoned(file) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  if (text(file) !== '') return false;
  // Exit 1 with no output means nobody has it open; a missing or failing lsof refuses.
  // Without root it lists only this user's processes, who alone can open this 0600 file.
  const lsof = ['/usr/sbin/lsof', '/usr/bin/lsof'].find(exists);
  if (!lsof) return false;
  const open = spawnSync(lsof, ['-w', '-t', '--', file], {env: {}, timeout: 30000});
  if (open.status !== 1 || open.stdout.length || open.stderr.length) return false;
  // Exit 0 only for a refused connection, so a timeout or any other error refuses.
  const probe = `require('net').connect(${port},'127.0.0.1').on('connect',()=>process.exit(1))` +
    `.on('error',e=>process.exit(e.code==='ECONNREFUSED'?0:1))`;
  return spawnSync(process.execPath, ['-e', probe], {env: {}, timeout: 30000}).status === 0;
}

// A hard crash leaves the lock behind. Allow a start only when it is abandoned or its PID
// is provably gone (ESRCH; EPERM is another user's live process). Nothing is deleted
// here: the server takes the lock over (startup-lock.ts). That takeover is not atomic alone,
// but Next binds the fixed port before it runs, so only one of two starts gets there.
function noLiveHolder(file) {
  if (!exists(file)) return true;
  const raw = text(file);
  if (raw === '') return abandoned(file);
  // The server writes "<pid>\n". Without the newline the number may be cut short,
  // and proving that PID dead says nothing about the writer.
  if (!/^[1-9]\d*\n$/.test(raw)) return false;
  try {
    process.kill(Number(raw), 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function pilot(board) {
  phase = 'private installation';
  secure(board, true);
  const folder = secure(path.dirname(board), true);
  const plan = read(path.join(folder, 'install-plan.json'));
  const who = read(path.join(folder, 'identity.json'));
  const host = plan.requestedHost;
  const origin = 'https://' + host;
  check(plan.schema === 'ats.owner-plan.v1' && plan.enabled === false && plan.port === Number(port));
  check(plan.ccSource === cc && path.dirname(plan.sourceEnvFile) !== cc);
  check(path.isAbsolute(plan.node) && fs.realpathSync(plan.node) === process.execPath);
  check(/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/.test(host.split('.')[0]) &&
    host.split('.').slice(1).join('.') === plan.zone && new URL(origin).origin === origin);
  check(who.pilotOnly === true && who.companyName === who.locationName &&
    !['development:local','operator:api'].includes(who.ownerSubject) && /^[a-z0-9-]{8,100}$/.test(plan.tenantId) &&
    /^[a-f0-9-]{36}$/.test(plan.installationId));
  for (const id of [who.companyId, who.locationId, who.workspaceId, who.ownerSubject, who.ownerChatId]) {
    check(typeof id === 'string' && id.length && id.trim() === id);
  }
  check(Array.isArray(who.pilotContactIds) && who.pilotContactIds.length === 1 &&
    /^[a-zA-Z0-9_-]{1,100}$/.test(who.pilotContactIds[0]));
  for (const name of ['home','tmp','cache','state','gateway','network','disabled-host']) {
    secure(path.join(board, name), true);
  }
  check(!exists(path.join(board,'blocked.json')) && noLiveHolder(path.join(board,'mission-control.lock')));
  fs.accessSync(board, fs.constants.W_OK | fs.constants.X_OK);
  const database = secure(path.join(board, 'mission-control.db'));
  fs.accessSync(database, fs.constants.R_OK | fs.constants.W_OK);
  for (const ext of ['-wal','-shm','-journal']) if (exists(database + ext)) secure(database + ext);
  function receipt(name, schema) {
    const record = read(path.join(board, name));
    check(record.schema === schema && record.enabled === false && record.installationId === plan.installationId);
    return record;
  }
  const markers = ['prepared.json','owner-only.json'].filter(name => exists(path.join(board, name)));
  check(markers.length === 1);
  const prepared = receipt(markers[0], 'ats.owner-prepared.v2');
  check(prepared.registrationPending === true && prepared.database === database &&
    prepared.lineProofPending === (markers[0] === 'owner-only.json'));

  phase = 'line and contact evidence';
  const registered = receipt('registered-line.json', 'ats.pilot-line-registration.v1');
  check(registered.pilotOnly === true && registered.scopeSha256 === fingerprint(who) &&
    registered.destinationRegistered === true && registered.liveSendAuthorized === false &&
    registered.workflowVerified === false && registered.registrationPending === true);
  const lineFile = path.resolve(folder, '../line-ref.json');
  const line = read(lineFile);
  const contact = read(path.resolve(folder, '../contact-ref.json'));
  check(line.enabled === false && line.routeVerified === true && line.locationId === who.locationId &&
    contact.enabled === false && contact.locationId === who.locationId && contact.contactId === who.pilotContactIds[0] &&
    equal(who.lines, [line.line]) && /^\+[1-9]\d{7,14}$/.test(line.line) &&
    line.requiredSuffix === plan.requiredLineSuffix && line.line.endsWith(plan.requiredLineSuffix));
  for (const [id, file] of Object.entries({preparation:path.join(board, markers[0]), line:lineFile,
    designation:line.ownerDirectiveFile, route:line.providerEvidenceFile})) {
    check(hash(text(file)) === registered.evidenceSha256[id]);
  }

  phase = 'private host reservation';
  const reservation = receipt('network/reservation.json', 'ats.edge-reservation.v1');
  const visits = reservation.visits;
  check(reservation.command === host && visits !== host && /^[a-z0-9-]+$/.test(visits.split('.')[0]) &&
    visits.split('.').slice(1).join('.') === plan.zone);
  const ingress = name => '  - hostname: ' + name + '\n    service: http://127.0.0.1:';
  check(text(path.join(board,'network/ingress.yaml.disabled')) ===
    ingress(host) + port + '\n' + ingress(visits) + '8763\n');
  const proof = receipt('disabled-host/receipt.json', 'ats.disabled-host.v1');
  check(proof.bound === false && proof.reservationSha256 === fingerprint(reservation));
  // Reconstruct the exact owner_install.py output. Never source shell text.
  const raw = text(path.join(board, 'disabled-host/command-center.env'));
  const entry = JSON.parse(/^MC_TENANT_REGISTRY_JSON='([^'\r\n$]+)'$/m.exec(raw)[1])[host];
  check(/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(entry.issuer) &&
    typeof entry.audience === 'string' && entry.audience.trim());
  const scope = {tenantId:plan.tenantId, companyId:who.companyId, installationId:plan.installationId};
  const registration = {...scope, kind:'self', issuer:entry.issuer, audience:entry.audience,
    subjects:[who.ownerSubject], allowedEmails:[who.ownerSubject]};
  const settings = {
    CC_PUBLIC_URL:origin, MC_TENANT_PUBLIC_URL:origin, DATABASE_PATH:database,
    MISSION_CONTROL_URL:'http://127.0.0.1:' + port, PORT:port, HOSTNAME:'127.0.0.1',
    OPENCLAW_OWNER_CHAT_ID:who.ownerChatId, MC_TENANT_ID:scope.tenantId,
    MC_COMPANY_ID:scope.companyId, MC_INSTALLATION_ID:scope.installationId,
    MC_TENANT_REGISTRY_JSON:JSON.stringify({[host]:registration}),
    REQUIRE_CF_ACCESS:'true', AD_TO_TEXT_ENABLED:'0', AD_TO_TEXT_STOP_BUILDS:'1', AD_TO_TEXT_PILOT_ONLY:'1',
  };
  const expected = Object.entries(settings).map(([key,value]) => {
    check(!/['\n\r$\0]/.test(value));
    return key + "='" + value + "'\n";
  }).join('');
  check(raw === expected && proof.settingsSha256 === fingerprint(settings));
  return {settings, folder, who, scope, visits, raw, board, plan};
}

function environment({board,settings,plan}) {
  const tmp = path.join(board,'tmp');
  return {
    ...settings, PATH:path.dirname(plan.node) + ':/usr/bin:/bin', HOME:path.join(board,'home'),
    TMPDIR:tmp, TMP:tmp, TEMP:tmp, XDG_CACHE_HOME:path.join(board,'cache'),
    XDG_STATE_HOME:path.join(board,'state'), WORKSPACE_BASE_PATH:path.join(board,'home/workspaces'),
    PROJECTS_PATH:path.join(board,'home/projects'), NODE_ENV:'production', NEXT_TELEMETRY_DISABLED:'1',
    NEXT_DIST_DIR:'.next', TSX_DISABLE_CACHE:'1', GIT_OPTIONAL_LOCKS:'0', CC_PORT:port,
    CC_PORT_OVERRIDE_ACK:'1', DISABLE_CRON:'1', DISABLE_BRIDGE_BOOTSTRAP:'1',
    DISABLE_AGENT_SYNC:'1', DISABLE_REGISTRY_BOOT_SEED:'1',
  };
}

function run(file, args, env) {
  return execFileSync(file, args, {cwd:cc, env, timeout:300000, encoding:'utf8',
    stdio:['ignore','pipe','pipe']}).trim();
}

function verifyBuild(env) {
  phase = 'build inventory and runtime';
  const dist = path.join(cc,'.next');
  check(fs.realpathSync(dist) === dist);
  const manifestPath = path.join(dist,'build-inventory.json');
  check(fs.lstatSync(manifestPath).isFile() && !(fs.statSync(manifestPath).mode & 0o222));
  const m = JSON.parse(fs.readFileSync(manifestPath,'utf8'));
  const id = fs.readFileSync(path.join(dist,'BUILD_ID'),'utf8').trim();
  check(m.manifest_version === '1' && id && m.build_id === id && m.source_sha &&
    m.node_abi === process.versions.modules && m.node_version === process.version &&
    path.isAbsolute(m.node_bin) && fs.realpathSync(m.node_bin) === process.execPath);
  for (const value of [m.inventory_digest,m.inventory_inputs_digest,m.build_config_digest]) {
    check(/^[0-9a-f]{64}$/.test(value));
  }
  const inventory = flag => run('/bin/bash',['scripts/lib/build-inventory.sh',flag,cc],env);
  const verdict = JSON.parse(inventory('--verify'));
  check(verdict.verdict === 'VERIFIED' && verdict.build_id === id);
  // An explicit-revision inventory checks the commit. Also reject edits to the running tree.
  if (m.dirty_digest === 'explicit-revision') check(inventory('--digest') === m.inventory_digest);
  return m;
}

function verifyBinding({settings,who}) {
  phase = 'SQLite runtime and account binding';
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
  const db = new Database(settings.DATABASE_PATH, {readonly:true, fileMustExist:true});
  try {
    db.pragma('query_only = ON');
    db.pragma('trusted_schema = OFF');
    db.exec('BEGIN');
    const rows = db.prepare('SELECT w.id,w.company_id FROM workspaces w JOIN companies c ON c.id=w.company_id WHERE w.archived_at IS NULL').all();
    check(equal(rows, [{id:who.workspaceId,company_id:who.companyId}]));
    const bindings = db.prepare('SELECT company_id,ghl_location_id FROM company_ghl_bindings').all();
    check(equal(bindings, [{company_id:who.companyId,ghl_location_id:who.locationId}]));
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ats_campaign'").get()) {
      check(!db.prepare('SELECT 1 FROM ats_campaign WHERE company<>? OR location<>? OR workspace<>? LIMIT 1')
        .get(who.companyId,who.locationId,who.workspaceId));
    }
  } finally {
    db.close();
  }
}

function installedRevision(dir, env) {
  const git = (...args) => run('/usr/bin/git',['-C',dir,...args],env);
  check(fs.realpathSync(dir) === dir && git('rev-parse','--show-toplevel') === dir);
  check(!git('status','--porcelain=v1','--untracked-files=all'));
  const id = git('rev-parse','HEAD');
  check(/^[a-f0-9]{40}$/.test(id));
  return id;
}

// Both signed modes for an independently approved pilot cutover. The packet is
// always held; only main() admits new builds, in --start-signed-open.
// No production packet or trust anchor from argv.
function signedHeld(ctx, env, manifest) {
  phase = 'paired release and registered profile';
  const {board, folder, settings, visits, who, scope, raw} = ctx;
  const registration = secure(path.join(board,'registration'), true);
  check(text(path.join(registration,'command-center.env')) === raw);
  const profile = read(path.join(registration,'profile-fields.json'));
  const {ownerName, workspaceName, ...identity} = who;
  const services = read(path.join(folder,'pilot-services.json'));
  check(typeof services.permissionRevision === 'string' && services.permissionRevision.trim() &&
    !services.permissionRevision.startsWith('setup-') &&
    services.publicBase === 'https://' + visits + '/api/ad-to-text');
  check(Object.keys(services).every(k => ['permissionRevision','calendars','domain','prefill','publicBase',
    'pilotEveryMessage','conversationResponder'].includes(k)));
  check(!Object.hasOwn(services,'pilotEveryMessage') || typeof services.pilotEveryMessage === 'boolean');
  for (const source of [services, identity]) {
    check(!Object.hasOwn(source,'conversationResponder') ||
      ['native_ghl','openclaw','crm_sender_pro'].includes(source.conversationResponder));
  }
  for (const k of ['pilotEveryMessage','conversationResponder']) {
    check(!Object.hasOwn(services,k) || !Object.hasOwn(identity,k) || identity[k] === services[k]);
  }
  check(equal(profile,{...identity,...scope,commandOrigin:settings.CC_PUBLIC_URL,...services}));
  check(equal(read(path.join(registration,'pilot-roster.json')), [profile]));
  const ccRevision = installedRevision(cc,env);
  check(ccRevision === manifest.source_sha);
  const onboardingRevision = installedRevision(path.resolve(cc,'../onboarding'),env);
  const trusted = text(path.join(folder,'release-public.pem'));
  check(/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n?$/.test(trusted));
  const packet = read(path.join(registration,'signed-server.json'));
  const allowed = ['CENTRAL_ORIGIN','ENABLED','STOP_BUILDS','LOCATIONS','SERVICE_KEYS','RELEASE','RELEASE_SIGNATURE']
    .map(k => 'AD_TO_TEXT_' + k);
  check(equal(Object.keys(packet).sort(),allowed.sort()) &&
    Object.values(packet).every(value => typeof value === 'string' && value && !value.includes('\0')));
  check(packet.AD_TO_TEXT_ENABLED === '1' && packet.AD_TO_TEXT_STOP_BUILDS === '1');
  const locations = JSON.parse(packet.AD_TO_TEXT_LOCATIONS);
  const guideBase = locations[0].guideBase;
  check(['','/api/ad-to-text/guides'].includes(guideBase) &&
    equal(locations,[{...profile,enabled:true,guideBase}]));
  const service = JSON.parse(packet.AD_TO_TEXT_SERVICE_KEYS);
  const expected = {origin:profile.commandOrigin, ...scope, workspaceId:who.workspaceId,
    locationId:who.locationId, permissionRevision:profile.permissionRevision};
  check(Array.isArray(service) && service.length === 1 && equal(service[0].scope,expected));
  const load = require('tsx/cjs/api').require;
  const {actions} = load('../src/lib/ad-to-text/service-actions.ts',__filename);
  const keys = service[0].keys;
  check(equal(Object.keys(keys).sort(),Object.keys(actions).sort()) &&
    new Set(Object.values(keys)).size === Object.keys(actions).length &&
    Object.values(keys).every(key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)));
  phase = 'Ed25519 pilot release verification';
  const {approvedRelease} = load('../src/lib/ad-to-text/release.ts',__filename);
  const release = {...packet, AD_TO_TEXT_RELEASE_PUBLIC_KEY:trusted,
    AD_TO_TEXT_CC_REVISION:ccRevision, AD_TO_TEXT_ONBOARDING_REVISION:onboardingRevision};
  Object.assign(process.env,release);
  check(approvedRelease(true, Boolean(guideBase)));
  // Read only after the exact destination and the pilot scope have been
  // authenticated. The local transport key is outside the signed packet.
  phase = 'private approval service';
  const operator = text(path.join(registration,'folder-operator.key')).replace(/\n$/, '');
  check(/^[a-f0-9]{64}$/.test(operator) && !Object.values(keys).includes(operator));
  release.MC_API_TOKEN = operator;
  // Without it every signed text gets 403. Open mode requires a usable key;
  // held is the recovery start, so it never refuses over this file.
  phase = 'GHL verification keyring';
  try {
    const keyring = text(path.join(registration,'ghl-keyring-path.txt')).replace(/\n$/, '');
    // Same record rules as loadGhlVerificationKey in signed-inbound.ts.
    const usable = Object.entries(read(keyring).keys).some(([kid,k]) => /^[A-Za-z0-9_-]{1,128}$/.test(kid) &&
      k?.kid === kid && k.algorithm === 'Ed25519' && k.active === true &&
      typeof k.publicKey === 'string' && k.publicKey !== '' &&
      typeof k.expiresAt === 'number' && k.expiresAt * 1000 > Date.now());
    check(usable || !ctx.open);
    release.AD_TO_TEXT_GHL_KEYRING = keyring;
  } catch (error) {
    if (ctx.open) throw error;
    console.error('[ad-to-text-pilot] Held without a readable GHL keyring. Signed texts will be refused.');
  }
  phase = 'preview transport';
  const file = path.join(registration,'vercel-preview.key');
  // Independent owner-only destination pin; the signed packet must match it.
  const pilotOrigin = text(path.join(registration,'pilot-central-origin.txt')).replace(/\n$/, '');
  const pilotUrl = new URL(pilotOrigin);
  check(pilotUrl.protocol === 'https:' && pilotUrl.origin === pilotOrigin &&
    !pilotUrl.username && !pilotUrl.password && !pilotUrl.port &&
    release.AD_TO_TEXT_CENTRAL_ORIGIN === pilotOrigin && profile.pilotOnly === true);
  const key = text(file).replace(/\n$/, '');
  check(/^[a-zA-Z0-9._~-]{16,512}$/.test(key) && !Object.values(keys).includes(key) && key !== operator);
  return {...release, AD_TO_TEXT_PILOT_CENTRAL_ORIGIN:pilotOrigin, AD_TO_TEXT_VERCEL_PREVIEW_KEY:key};
}

function checkSource() {
  for (const name of ['.env','.env.local','.env.production','.env.production.local']) {
    check(!exists(path.join(cc,name)));
  }
  for (const file of ['src/instrumentation.ts','src/middleware.ts']) {
    check(fs.readFileSync(path.join(cc,file),'utf8').includes('AD_TO_TEXT_ISOLATED_HOST'));
  }
}

function main() {
  process.umask(0o077);
  const [mode,board] = process.argv.slice(2);
  check(process.argv.length === 4 && ['--start-disabled','--start-signed-held','--start-signed-open'].includes(mode));
  check(!process.execArgv.length && !process.env.NODE_OPTIONS && !process.env.NODE_PATH);
  check(typeof process.execve === 'function' && process.getuid() !== 0);
  check(!/vitest|node:test|\.test\.ts/.test(process.execPath + ' ' + cc));
  for (const key of Object.keys(process.env)) delete process.env[key];
  process.chdir(cc);
  const ctx = pilot(board);
  const clean = environment(ctx);
  Object.assign(process.env,clean);
  phase = 'isolated source and environment';
  checkSource();
  const manifest = verifyBuild(clean);
  verifyBinding(ctx);
  const release = mode === '--start-disabled' ? {} : signedHeld({...ctx, open: mode === '--start-signed-open'},clean,manifest);
  phase = 'final isolation and loopback startup';
  checkSource();
  check(noLiveHolder(path.join(board,'mission-control.lock')) && !exists(path.join(board,'blocked.json')));
  const env = {...clean, ...release,
    AD_TO_TEXT_ISOLATED_HOST:'1', AD_TO_TEXT_PILOT_ONLY:'1',
    AD_TO_TEXT_STOP_BUILDS: mode === '--start-signed-open' ? '0' : '1',
    MC_CSRF_COOKIE_SECRET:randomBytes(32).toString('hex'),
    MC_INTERVIEW_COOKIE_SECRET:randomBytes(32).toString('hex'),
  };
  // Explicit bind. Next exits on EADDRINUSE. No search for another port,
  // no signal to an existing process, and no supervising shell left behind.
  const node = process.execPath;
  process.execve(node,[node,path.join(cc,'scripts/next-service-env.cjs'),
    'start','-p',port,'-H','127.0.0.1'],env);
}

try { main(); } catch {
  // Report a stage only. Parsed input, subprocess output and errors may include secrets.
  console.error('[ad-to-text-pilot] Refused during ' + phase + '. See scripts/ad-to-text-pilot.md.');
  process.exitCode = 78;
}
