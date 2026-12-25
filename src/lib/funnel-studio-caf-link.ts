/**
 * CCLINK (spec Design 4, way 1): bring the Convert & Flow sign-in from this box
 * to Funnel Studio, once, after the owner's yes.
 *
 * The page builder's sign-in may be missing: the app links with the account's id
 * and key, and asks the owner to sign in when a page is first put into the account.
 *
 * The values are read where Skill 6 keeps them, in Skill 6's own order
 * (06-ghl-install-pages/tools/ghl_secret_resolver.py), signed with the pairing
 * key and sent to the app's POST /api/caf-link. They exist only in this
 * process's memory for the length of one request: never in an answer, a log,
 * the database or process.env.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalJson,
  createFunnelStudioPass,
  FunnelStudioError,
  loadFunnelStudioPairing,
  signFunnelStudioPayload,
} from '@/lib/funnel-studio-pair';
import { candidateEnvFiles, parseDotEnv } from '@/lib/studio/provider-discovery';

type ValueKey = 'location_id' | 'private_token' | 'signin_token';

// Env names in Skill 6's preference order (ghl_media.py, seed-ghl-auth.py), without
// the Podcast Engine's own names: those can belong to another location.
const VALUES: { key: ValueKey; name: string; fileVar: string; env: string[]; minLength: number }[] = [
  {
    key: 'location_id',
    name: 'Location id',
    fileVar: 'GHL_LOCATION_ID_FILE',
    env: ['GOHIGHLEVEL_LOCATION_ID', 'GHL_LOCATION_ID'],
    minLength: 20,
  },
  {
    key: 'private_token',
    name: 'Private token',
    fileVar: 'GHL_LOCATION_PIT_FILE',
    env: [
      'GOHIGHLEVEL_API_KEY',
      'GHL_API_KEY',
      'GHL_PIT',
      'GHL_TOKEN',
      'GHL_PRIVATE_INTEGRATION_TOKEN',
      'PRIVATE_INTEGRATION_TOKEN',
      'GHL_PRIVATE_TOKEN',
      'PIT_TOKEN',
      'GHL_PIT_TOKEN',
      'GOHIGHLEVEL_LOCATION_PIT',
      'GHL_LOCATION_PIT',
    ],
    minLength: 20,
  },
  {
    key: 'signin_token',
    name: 'Sign-in token',
    fileVar: 'GHL_REFRESH_TOKEN_FILE',
    env: ['GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN', 'CAF_FIREBASE_REFRESH_TOKEN', 'GHL_FIREBASE_REFRESH_TOKEN'],
    minLength: 1,
  },
];

/** Skill 6's placeholder shapes, plus the app's own limit: one plain line of at most 8192 characters. */
function usable(raw: string | undefined, minLength: number): string | null {
  const value = (raw ?? '').trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (value.length < minLength || value.length > 8192 || /[\r\n\0]/.test(value)) return null;
  if (/^(pit-abc|changeme|xxx|your[-_])|[-_]here$|^<.*>$/i.test(value)) return null;
  return value;
}

function readStore(file: string): Record<string, string> {
  try {
    return parseDotEnv(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/** A secret file Skill 6 would refuse (missing, or open to other accounts) counts as no value. */
function readSecretFile(file: string): string | undefined {
  try {
    return (fs.statSync(file).mode & 0o077) === 0 ? fs.readFileSync(file, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

function readCafValues(): Record<ValueKey, string | null> {
  const home = os.homedir();
  const stores = [
    path.join(home, '.openclaw', 'secrets', '.env'),
    path.join(home, 'clawd', 'secrets', '.env'),
    path.join(home, '.openclaw', 'workspace', '.env'),
    ...candidateEnvFiles(),
  ].map(readStore);
  const out: Record<ValueKey, string | null> = { location_id: null, private_token: null, signin_token: null };
  for (const { key, fileVar, env, minLength } of VALUES) {
    const secretFile = (process.env[fileVar] ?? '').trim();
    if (secretFile) {
      out[key] = usable(readSecretFile(secretFile), minLength);
      continue;
    }
    const candidates = [
      ...env.map((name) => process.env[name]),
      ...env.flatMap((name) => stores.map((store) => store[name])),
    ];
    for (const candidate of candidates) {
      out[key] = usable(candidate, minLength);
      if (out[key]) break;
    }
  }
  return out;
}

export interface CafSignInOnBox {
  values: { name: string; found: boolean }[];
  ready: boolean;
}

/** What the owner sees before saying yes: names and whether each is on this box, never a value. */
export function cafSignInOnBox(): CafSignInOnBox {
  const found = readCafValues();
  const values = VALUES.map(({ key, name }) => ({ name, found: found[key] !== null }));
  return { values, ready: found.location_id !== null && found.private_token !== null };
}

/** What the owner can do about a refusal, in this Command Center's own words. */
const REFUSED: Record<string, string> = {
  caf_account_taken: 'This Convert & Flow account is linked to another company in Funnel Studio, so it was not linked here.',
  caf_another_account: 'Funnel Studio already works with another Convert & Flow account for your company, so nothing was changed.',
  caf_account_not_confirmed:
    'Convert & Flow did not confirm this location id with this private token, so nothing was changed. The private integration must be allowed to view its own location.',
  caf_not_answering: 'Convert & Flow did not answer, so nothing was changed. Try again in a minute.',
};

async function postToApp(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ response: Response; json: Record<string, unknown> }> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new FunnelStudioError(503, 'app_unreachable', 'Funnel Studio cannot be reached right now.');
  }
  const parsed: unknown = await response.json().catch(() => null);
  const json = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  if (!response.ok || json.ok !== true) {
    // Only the app's short code is passed on, never its text: that answer follows a request holding the values.
    const code = typeof json.refusal === 'string' && /^[a-z_]{1,64}$/.test(json.refusal) ? json.refusal : 'link_failed';
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw new FunnelStudioError(status, code, REFUSED[code] ?? `Funnel Studio did not accept the sign-in (${code.replace(/_/g, ' ')}).`);
  }
  return { response, json };
}

/** Send the values once. The caller has already checked the registered owner and the owner's yes. */
export async function sendCafSignInToApp(identity: string): Promise<void> {
  const pairing = loadFunnelStudioPairing();
  if (!pairing) throw new FunnelStudioError(409, 'not_connected', 'not connected');
  const { signin_token, ...account } = readCafValues();
  if (Object.values(account).some((value) => value === null)) {
    throw new FunnelStudioError(409, 'values_missing', "This box does not hold the Convert & Flow account's location id and private token.");
  }
  const values = signin_token === null ? account : { ...account, signin_token };

  // The app's link route wants the owner's own session, so trade one pass for it here.
  const pass = createFunnelStudioPass({ identity });
  const signedIn = await postToApp(`${pass.audience}/api/session`, { pass, origin: pairing.box_address });
  const token = (signedIn.json.session as { token?: unknown } | undefined)?.token;
  if (typeof token !== 'string' || !token) {
    throw new FunnelStudioError(502, 'link_failed', 'Funnel Studio answered with an unexpected sign-in.');
  }

  const unsigned = {
    box_id: pairing.box_id,
    company_id: pairing.company_id,
    issued_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    request_key: `caflink_${randomBytes(12).toString('hex')}`,
    values,
  };
  const request = { ...unsigned, signature: signFunnelStudioPayload(canonicalJson(unsigned)) };
  await postToApp(
    `${pass.audience}/api/caf-link`,
    { action: 'link_from_box', owner_approved: true, request },
    { 'x-ufa-session': token },
  );
}
