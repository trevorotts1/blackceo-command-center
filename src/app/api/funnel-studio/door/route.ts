import { createHash, timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import {
  canonicalJson,
  FunnelStudioError,
  loadFunnelStudioPairing,
  normalizedFunnelStudioAppAddress,
  signFunnelStudioPayload,
} from '@/lib/funnel-studio-pair';
import {
  checkFunnelStudioDoorCall,
  FUNNEL_STUDIO_APP_UNREACHABLE_MESSAGE,
  FUNNEL_STUDIO_DOORS_APP_PATH,
} from './_contract';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'cache-control': 'no-store' };

/**
 * F120 — Command Center: the door forwarder. A local route only the box's own
 * token (MC_API_TOKEN, also the middleware bearer gate) can call. It takes one
 * of the six interface calls, signs the unchanged call with the paired box's
 * key and passes it to the app's doors. It adds nothing and decides nothing.
 */
function refuse(status: number, refusal: string, message: string): NextResponse {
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

export async function POST(request: NextRequest) {
  const expectedToken = process.env.MC_API_TOKEN ?? '';
  if (!expectedToken) {
    return refuse(503, 'box_token_unavailable', 'This Command Center has no box token set.');
  }
  const presented = presentedBearer(request);
  if (!presented || !sameToken(presented, expectedToken)) {
    return refuse(401, 'box_token_required', 'This route only accepts the box token.');
  }

  const pairing = loadFunnelStudioPairing();
  if (!pairing) return refuse(409, 'not_connected', 'not connected');
  const appAddress = normalizedFunnelStudioAppAddress(pairing.app_address);
  if (!appAddress) return refuse(503, 'app_not_configured', 'Funnel Studio has no address set.');

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return refuse(400, 'door_call_malformed', 'Send one JSON call body.');
  }
  const checked = checkFunnelStudioDoorCall(raw);
  if (!checked.ok) return refuse(checked.status, checked.refusal, checked.message);
  const callBody = raw as Record<string, unknown>;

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
    response = await fetch(new URL(FUNNEL_STUDIO_DOORS_APP_PATH, appAddress).toString(), {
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
  } catch {
    return refuse(503, 'app_unreachable', FUNNEL_STUDIO_APP_UNREACHABLE_MESSAGE);
  }

  let answer: string;
  try {
    answer = await response.text();
  } catch {
    return refuse(502, 'door_unavailable', 'Funnel Studio could not answer this call right now.');
  }
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  const contentType = response.headers.get('content-type');
  if (contentType) headers['content-type'] = contentType;
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) headers['retry-after'] = retryAfter;
  return new NextResponse(answer, { status: response.status, headers });
}
