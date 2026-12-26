/**
 * Service-authenticated raw-GHL signed inbound entry point (SWARM-1415 item 7
 * wiring). It reads the exact callback bytes and signature/kid, verifies the
 * provider signature, joins the exact message/conversation observations, then
 * hands the merged event to the existing events.incoming claim transaction.
 *
 * Caller contract (EVENT HMAC role, x-ats-time / x-ats-signature over
 * 'ats.v2\nsigned-inbound\n<stamp>\n<raw JSON>'): JSON body has
 * serviceScope, requestNonce, rawBody, signature, kid, message, conversation,
 * delivery (optional), permission, ownership, nowMs (optional).
 */
import {NextRequest, NextResponse} from 'next/server';
import {requestHost, tenantRegistration} from '@/lib/auth/tenant-context';
import {boundOrigin, profile, requireThat, Issue, setup} from '@/lib/ad-to-text/store';
import {authenticate, consume} from '@/lib/ad-to-text/service-auth';
import {serviceCookieAllowed} from '@/lib/ad-to-text/service-actions';
import {acceptSignedInbound} from '@/lib/ad-to-text/signed-inbound';
import {InboundJoinBlocked} from '@/lib/ad-to-text/inbound-join';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = {'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer'};
const json = (value: unknown, status = 200) => NextResponse.json(value, {status, headers});
const MAX_BODY = 2 * 1024 * 1024;

async function handle(req: NextRequest) {
  try {
    const host = requestHost(req);
    const reg = tenantRegistration(host);
    const t = {...reg, host, subject: 'service', email: undefined};
    const p = profile(t.companyId);
    requireThat(req.method === 'POST' && !req.headers.has('authorization') &&
      serviceCookieAllowed(req.headers.get('cookie')) && !req.headers.has('origin') &&
      process.env.DEMO_MODE !== 'true' &&
      (req.headers.get('content-type') || '').split(';')[0].trim() === 'application/json',
      'Service access required.', 403);
    const raw = await req.text();
    requireThat(Buffer.byteLength(raw, 'utf8') <= MAX_BODY, 'This request is too large.', 413);
    authenticate(req.headers, p, 'EVENT', 'signed-inbound', raw);
    const base = boundOrigin(p, t);
    requireThat(t.installationId === p.installationId && base.protocol === 'https:' &&
      base.hostname === t.host, 'Check your connected workspace.', 403);
    let b: Record<string, unknown>;
    try { b = JSON.parse(raw) as Record<string, unknown>; }
    catch { throw new Issue('Send a signed inbound request.', 400); }
    requireThat(b && typeof b === 'object' && !Array.isArray(b), 'Send a signed inbound request.', 400);
    const db = setup();
    requireThat(db.prepare('SELECT 1 FROM workspaces WHERE id=? AND company_id=? AND archived_at IS NULL')
      .get(p.workspaceId, p.companyId), 'Workspace is unavailable.', 403);
    const response = db.transaction(() => {
      consume(db, p, 'EVENT', b);
      return acceptSignedInbound(db, p, b as never);
    }).immediate();
    return json(response);
  } catch (e) {
    if (e instanceof InboundJoinBlocked) return json({error: 'Signed inbound join refused.', reason: e.reason}, 403);
    if (e instanceof Issue) return json({error: e.message}, e.status);
    if (e instanceof SyntaxError) return json({error: 'Check the details and try again.'}, 400);
    return json({error: 'Signed inbound could not finish.'}, 500);
  }
}

export function POST(req: NextRequest) { return handle(req); }
