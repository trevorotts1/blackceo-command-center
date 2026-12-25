/**
 * F117 — Command Center: pairing with Funnel Studio and the short pass.
 *
 * One paired box per Command Center. Pairing makes an Ed25519 key pair, keeps
 * the private half in a 0600 file beside the database (never in the database,
 * never in an answer), and sends the public half, this box's own https address
 * and the one-time code to the app's POST /api/pair. The app answers with the
 * paired box id and company id, which are this box's only company for passes.
 *
 * A pass is the frozen `pass` shape of docs/CONTRACT.md: signed with the box's
 * private key over canonical JSON (sorted keys, no spaces) of the pass without
 * `signature`, good for exactly 60 seconds, naming the paired company and the
 * signed-in registered owner only. No input can change either. Nothing here
 * imports or calls the OpenClaw gateway.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDbPath, queryOne, run } from '@/lib/db';
import { configuredPublicOrigin, type TenantContext } from '@/lib/auth/tenant-context';
import { registeredClientIdentity } from '@/lib/launch-approvals';

/** The app's address comes from the box configuration, never from a request. */
export const FUNNEL_STUDIO_APP_URL_ENV_NAMES = [
  'FUNNEL_STUDIO_APP_URL',
  'FUNNEL_STUDIO_URL',
  'NEXT_PUBLIC_FUNNEL_STUDIO_URL',
] as const;

/**
 * The live app's https address, for every box: it reaches a box with the normal
 * update, and nobody types it. Empty means the app is not live yet, so no box
 * shows it. A value under one of the names above wins on that box ("off" closes it).
 */
export const FUNNEL_STUDIO_LIVE_APP_URL = 'https://funnel-studio-live.vercel.app';

/** Optional override for the private-key file; default sits beside the database. */
export const FUNNEL_STUDIO_PRIVATE_KEY_FILE_ENV = 'FUNNEL_STUDIO_PRIVATE_KEY_FILE';

/** A pass is good for 60 seconds, one use (docs/CONTRACT.md section 6). */
export const FUNNEL_STUDIO_PASS_TTL_SECONDS = 60;

/** The one additive table, written by migration 196 (DB-CHANGES.md). */
export const FUNNEL_STUDIO_PAIRING_TABLE = 'funnel_studio_pairing';

const ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;

export interface FunnelStudioPairing {
  box_id: string;
  company_id: string;
  app_address: string;
  box_address: string;
  public_key: string;
  paired_at: string;
}

export interface FunnelStudioConnectionStatus {
  connected: boolean;
  box_id?: string;
  company_id?: string;
  app_address?: string;
  box_address?: string;
  paired_at?: string;
}

export interface FunnelStudioPass {
  company_id: string;
  owner_id: string;
  pass_id: string;
  issued_at: string;
  expires_at: string;
  audience: string;
  box_id: string;
  signature: string;
}

export class FunnelStudioError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'FunnelStudioError';
    this.status = status;
    this.code = code;
  }
}

/** The signed-in registered owner, checked exactly as an owner's approval decision is. */
export function registeredFunnelStudioOwner(ctx: TenantContext): string | null {
  return registeredClientIdentity(ctx);
}

/** Canonical JSON: sorted keys, no spaces, UTF-8 (docs/CONTRACT.md section 6). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) as string;
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const record = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key]))
      .join(',') +
    '}'
  );
}

/** Opaque owner id for the pass shape; an email is hashed, never sent. */
export function ownerIdForIdentity(identity: string): string {
  const clean = typeof identity === 'string' ? identity.trim() : '';
  if (!clean) throw new FunnelStudioError(403, 'owner_required', 'Only the signed-in registered owner gets a pass.');
  if (clean.length <= 128 && ID_PATTERN.test(clean)) return clean;
  return 'owner_' + createHash('sha256').update(clean).digest('hex').slice(0, 32);
}

/** The app's own address, normalized to https origin plus path without trailing slash. */
export function normalizedFunnelStudioAppAddress(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** The configured app address (never caller input). */
export function configuredFunnelStudioAppAddress(): string | null {
  for (const name of FUNNEL_STUDIO_APP_URL_ENV_NAMES) {
    const raw = (process.env[name] ?? '').trim();
    if (raw) return normalizedFunnelStudioAppAddress(raw);
  }
  return normalizedFunnelStudioAppAddress(FUNNEL_STUDIO_LIVE_APP_URL);
}

let lastAnswer: { address: string; at: number } | null = null;

/** Whether the app this box uses has an address and answers there. A yes is kept for a minute. */
export async function funnelStudioAppAnswers(): Promise<boolean> {
  const address = loadFunnelStudioPairing()?.app_address ?? configuredFunnelStudioAppAddress();
  if (!address) return false;
  if (lastAnswer?.address === address && Date.now() - lastAnswer.at < 60_000) return true;
  try {
    // /embed is the page the frame opens; it answers without a session.
    const response = await fetch(`${address}/embed`, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8_000) });
    await response.body?.cancel();
    if (!response.ok) return false;
  } catch {
    return false;
  }
  lastAnswer = { address, at: Date.now() };
  return true;
}

/** This box's own public address from configuration, https only. */
export function configuredFunnelStudioBoxAddress(): string | null {
  const origin = configuredPublicOrigin();
  if (!origin || origin.protocol !== 'https:' || origin.username || origin.password) return null;
  return origin.origin;
}

export function funnelStudioPrivateKeyPath(): string {
  const override = (process.env[FUNNEL_STUDIO_PRIVATE_KEY_FILE_ENV] ?? '').trim();
  if (override) return override;
  return path.join(path.dirname(getDbPath()), '.funnel-studio-box.key');
}

function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function newEd25519KeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function loadPrivateKey(): KeyObject {
  const file = funnelStudioPrivateKeyPath();
  let stat: ReturnType<typeof fs.statSync>;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new FunnelStudioError(503, 'key_unavailable', 'The Funnel Studio connection key is not available.');
  }
  // Only this process (the file owner) may read the private half.
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new FunnelStudioError(503, 'key_unavailable', 'The Funnel Studio connection key is not private to this process.');
  }
  let pem: string;
  try {
    pem = fs.readFileSync(file, 'utf8');
  } catch {
    throw new FunnelStudioError(503, 'key_unavailable', 'The Funnel Studio connection key is not available.');
  }
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new FunnelStudioError(503, 'key_unavailable', 'The Funnel Studio connection key is not available.');
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new FunnelStudioError(503, 'key_unavailable', 'The Funnel Studio connection key is not an Ed25519 key.');
  }
  return key;
}

function publicKeyPemOf(privateKey: ReturnType<typeof loadPrivateKey>): string {
  return createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
}

/** Sign UTF-8 bytes with this box's private key; base64url, as the app checks. */
export function signFunnelStudioPayload(payload: string): string {
  return cryptoSign(null, Buffer.from(payload, 'utf8'), loadPrivateKey()).toString('base64url');
}

/** The paired box row, or null while this Command Center is unpaired. */
export function loadFunnelStudioPairing(): FunnelStudioPairing | null {
  const row = queryOne<FunnelStudioPairing>(
    `SELECT box_id, company_id, app_address, box_address, public_key, paired_at
       FROM ${FUNNEL_STUDIO_PAIRING_TABLE}
      WHERE id = 1`,
  );
  return row ?? null;
}

/** Safe status for the Settings panel; never includes the private half. */
export function funnelStudioConnectionStatus(): FunnelStudioConnectionStatus {
  const pairing = loadFunnelStudioPairing();
  if (!pairing) return { connected: false };
  return {
    connected: true,
    box_id: pairing.box_id,
    company_id: pairing.company_id,
    app_address: pairing.app_address,
    box_address: pairing.box_address,
    paired_at: pairing.paired_at,
  };
}

export interface PairFunnelStudioInput {
  code: string;
  nowMs?: number;
}

/**
 * Pair this box with the app. The app's answer supplies the box id and the
 * company id; this box never sends a company or owner to the app.
 */
export async function pairFunnelStudio(input: PairFunnelStudioInput): Promise<FunnelStudioPairing> {
  if (loadFunnelStudioPairing()) {
    throw new FunnelStudioError(409, 'already_connected', 'Funnel Studio is already connected.');
  }

  const code = typeof input.code === 'string' ? input.code.trim() : '';
  if (code.length < 8 || code.length > 512 || /[\r\n\s]/.test(code)) {
    throw new FunnelStudioError(400, 'invalid_code', 'Paste the one-time code from Funnel Studio.');
  }

  const appAddress = configuredFunnelStudioAppAddress();
  if (!appAddress) {
    throw new FunnelStudioError(503, 'app_not_configured', 'Funnel Studio has no address set.');
  }
  const boxAddress = configuredFunnelStudioBoxAddress();
  if (!boxAddress) {
    throw new FunnelStudioError(503, 'box_address_not_configured', 'This Command Center has no https public address set.');
  }

  const keys = newEd25519KeyPair();
  const nowMs = input.nowMs ?? Date.now();
  const pairUrl = `${appAddress}/api/pair`;

  let response: Response;
  try {
    response = await fetch(pairUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ code, public_key: keys.publicKeyPem, box_address: boxAddress }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new FunnelStudioError(503, 'app_unreachable', 'Funnel Studio cannot be reached right now.');
  }

  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  const body: Record<string, unknown> =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};

  if (response.status !== 201 || body.ok !== true) {
    const refusal = typeof body.refusal === 'string' && body.refusal ? body.refusal : 'pairing_failed';
    const message =
      typeof body.message === 'string' && body.message ? body.message : 'Funnel Studio refused the pairing.';
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw new FunnelStudioError(status, refusal, message);
  }

  const boxRaw = body.box;
  const box: Record<string, unknown> =
    boxRaw && typeof boxRaw === 'object' && !Array.isArray(boxRaw) ? (boxRaw as Record<string, unknown>) : {};
  const boxId = typeof box.box_id === 'string' ? box.box_id : '';
  const companyId = typeof box.company_id === 'string' ? box.company_id : '';
  if (!ID_PATTERN.test(boxId) || !ID_PATTERN.test(companyId)) {
    throw new FunnelStudioError(502, 'pairing_response_invalid', 'Funnel Studio answered with an unexpected pairing.');
  }
  const pairedAt =
    typeof box.paired_at === 'string' && box.paired_at ? box.paired_at : isoSeconds(nowMs);

  const keyFile = funnelStudioPrivateKeyPath();
  let keyWritten = false;
  try {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(keyFile, keys.privateKeyPem, { mode: 0o600, flag: 'wx' });
    keyWritten = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new FunnelStudioError(409, 'key_exists', 'A Funnel Studio key already exists on this box.');
    }
    throw new FunnelStudioError(503, 'key_unavailable', 'The Funnel Studio connection key could not be saved.');
  }

  try {
    run(
      `INSERT INTO ${FUNNEL_STUDIO_PAIRING_TABLE}
         (id, box_id, company_id, app_address, box_address, public_key, paired_at, created_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      [boxId, companyId, appAddress, boxAddress, keys.publicKeyPem, pairedAt],
    );
  } catch (err) {
    if (keyWritten) {
      try {
        fs.unlinkSync(keyFile);
      } catch {
        /* best effort: the row was not stored */
      }
    }
    const message = err instanceof Error ? err.message : '';
    if (/UNIQUE|PRIMARY KEY|constraint/i.test(message)) {
      throw new FunnelStudioError(409, 'already_connected', 'Funnel Studio is already connected.');
    }
    throw new FunnelStudioError(500, 'pairing_failed', 'Funnel Studio could not be connected.');
  }

  return {
    box_id: boxId,
    company_id: companyId,
    app_address: appAddress,
    box_address: boxAddress,
    public_key: keys.publicKeyPem,
    paired_at: pairedAt,
  };
}

/**
 * Make one pass for the signed-in registered owner. Company and box come from
 * the paired row; owner comes from the verified identity; audience from the
 * paired app address. No caller-supplied value enters the pass.
 */
export function createFunnelStudioPass(input: { identity: string; nowMs?: number }): FunnelStudioPass {
  const pairing = loadFunnelStudioPairing();
  if (!pairing) throw new FunnelStudioError(409, 'not_connected', 'not connected');

  const ownerId = ownerIdForIdentity(input.identity);
  if (!ID_PATTERN.test(pairing.company_id) || !ID_PATTERN.test(pairing.box_id)) {
    throw new FunnelStudioError(500, 'pass_failed', 'A pass could not be made.');
  }
  const audience = normalizedFunnelStudioAppAddress(pairing.app_address);
  if (!audience) {
    throw new FunnelStudioError(503, 'app_not_configured', 'Funnel Studio has no address set.');
  }

  const privateKey = loadPrivateKey();
  if (publicKeyPemOf(privateKey).trim() !== pairing.public_key.trim()) {
    throw new FunnelStudioError(503, 'key_unavailable', 'The Funnel Studio connection key does not match this box.');
  }

  const issuedMs = Math.floor((input.nowMs ?? Date.now()) / 1000) * 1000;
  const unsigned = {
    company_id: pairing.company_id,
    owner_id: ownerId,
    pass_id: `pass_${randomBytes(12).toString('hex')}`,
    issued_at: isoSeconds(issuedMs),
    expires_at: isoSeconds(issuedMs + FUNNEL_STUDIO_PASS_TTL_SECONDS * 1000),
    audience,
    box_id: pairing.box_id,
  };
  const signature = cryptoSign(null, Buffer.from(canonicalJson(unsigned), 'utf8'), privateKey).toString('base64url');
  return { ...unsigned, signature };
}
