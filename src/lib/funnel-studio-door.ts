/**
 * What the box-token routes under /api/funnel-studio share: the box token check,
 * and one signed call to the paired app's doors.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import {
  canonicalJson,
  FunnelStudioError,
  loadFunnelStudioPairing,
  normalizedFunnelStudioAppAddress,
  signFunnelStudioPayload,
  type FunnelStudioPairing,
} from '@/lib/funnel-studio-pair';

export const FUNNEL_STUDIO_DOORS_APP_PATH = '/api/v1/doors';
export const FUNNEL_STUDIO_APP_UNREACHABLE_MESSAGE =
  'The app cannot be reached right now. Your work is saved there. Try again in a few minutes.';

export const FUNNEL_STUDIO_ANSWER_LOST_MESSAGE =
  'This was sent to the app, but its answer did not arrive. Do not send it again; read its status first.';

const NO_STORE = { 'cache-control': 'no-store' };

/** The connection was never made, so nothing was sent. */
const NEVER_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** True when the call may have reached the app: it timed out, or broke off for a reason other than never connecting. */
function mayHaveBeenSent(err: unknown): boolean {
  const { name, cause } = (err ?? {}) as { name?: string; cause?: { code?: string } };
  return name === 'TimeoutError' || (cause !== undefined && !NEVER_CONNECTED.has(cause?.code ?? ''));
}

export function refuse(status: number, refusal: string, message: string): NextResponse {
  return NextResponse.json({ ok: false, refusal, message }, { status, headers: NO_STORE });
}

function sameToken(left: string, right: string): boolean {
  const a = createHash('sha256').update(left, 'utf8').digest();
  const b = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(a, b);
}

function presentedBearer(request: NextRequest): string | null {
  const header = (request.headers.get('authorization') ?? '').trim();
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match ? match[1] : null;
}

function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The paired app, or the refusal: only the box's own token gets past this line. */
export function pairedAppForBox(
  request: NextRequest,
): { pairing: FunnelStudioPairing; appAddress: string } | { refused: NextResponse } {
  const expectedToken = process.env.MC_API_TOKEN ?? '';
  if (!expectedToken) {
    return { refused: refuse(503, 'box_token_unavailable', 'This Command Center has no box token set.') };
  }
  const presented = presentedBearer(request);
  if (!presented || !sameToken(presented, expectedToken)) {
    return { refused: refuse(401, 'box_token_required', 'This route only accepts the box token.') };
  }
  const pairing = loadFunnelStudioPairing();
  if (!pairing) return { refused: refuse(409, 'not_connected', 'not connected') };
  const appAddress = normalizedFunnelStudioAppAddress(pairing.app_address);
  if (!appAddress) return { refused: refuse(503, 'app_not_configured', 'Funnel Studio has no address set.') };
  return { pairing, appAddress };
}

/** Sign one call with the paired box's key and hand back the app's own answer. */
export async function callFunnelStudioDoor(
  { pairing, appAddress }: { pairing: FunnelStudioPairing; appAddress: string },
  callBody: Record<string, unknown>,
): Promise<NextResponse> {
  const timestamp = isoSeconds(Date.now());
  let signature: string;
  try {
    signature = signFunnelStudioPayload(
      canonicalJson({ box_id: pairing.box_id, timestamp, call: callBody }),
    );
  } catch (err) {
    if (err instanceof FunnelStudioError) return refuse(err.status, err.code, err.message);
    return refuse(503, 'key_unavailable', 'The Funnel Studio connection key is not available.');
  }

  let response: Response;
  try {
    response = await fetch(`${appAddress}${FUNNEL_STUDIO_DOORS_APP_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-ufa-door-box': pairing.box_id,
        'x-ufa-door-time': timestamp,
        'x-ufa-door-signature': signature,
      },
      body: JSON.stringify(callBody),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    if (mayHaveBeenSent(err)) return refuse(504, 'answer_lost', FUNNEL_STUDIO_ANSWER_LOST_MESSAGE);
    return refuse(503, 'app_unreachable', FUNNEL_STUDIO_APP_UNREACHABLE_MESSAGE);
  }

  let answer: string;
  try {
    answer = await response.text();
  } catch {
    return refuse(504, 'answer_lost', FUNNEL_STUDIO_ANSWER_LOST_MESSAGE);
  }
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  const contentType = response.headers.get('content-type');
  if (contentType) headers['content-type'] = contentType;
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) headers['retry-after'] = retryAfter;
  return new NextResponse(answer, { status: response.status, headers });
}
