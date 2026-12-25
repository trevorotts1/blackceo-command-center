import { NextResponse, type NextRequest } from 'next/server';
import { campaign, Issue, requireThat, setup } from '@/lib/ad-to-text/store';
import { stageSubmission, abandonStaging } from '@/lib/ad-to-text/jobs';
import { requireStagingOwner, stagingProfileFor } from '@/lib/ad-to-text/staging';
import { renderPage } from '@/lib/ad-to-text/portal';
import { requestHost, tenantRegistration } from '@/lib/auth/tenant-context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const json = (value: unknown, status = 200) => NextResponse.json(value, { status, headers });
async function readJson(req: NextRequest) {
  const raw = await req.text();
  if (raw.length > 32768) throw new Issue('staging_request_too_large', 413);
  try { const v = JSON.parse(raw); requireThat(v && typeof v === 'object' && !Array.isArray(v), 'Send a staging request.', 400); return v as Record<string, any>; }
  catch (e) { if (e instanceof Issue) throw e; throw new Issue('Send a staging request.', 400); }
}
async function handle(req: NextRequest, method: 'POST' | 'DELETE') {
  try {
    let host: string; let reg: ReturnType<typeof tenantRegistration>;
    try { host = requestHost(req); reg = tenantRegistration(host); } catch { throw new Issue('owner_session_missing', 403); }
    if (reg.kind !== 'self') throw new Issue('owner_session_missing', 403);
    const p = stagingProfileFor(reg);
    const owner = await requireStagingOwner(req, p);
    const db = setup();
    if (method === 'POST') {
      const b = await readJson(req);
      const campaignId = String(b.campaignId || '');
      if (!uuid.test(campaignId)) throw new Issue('staging_invalid_campaign', 400);
      const c = campaign(db, p, campaignId);
      const out = await stageSubmission(db, p, c, b, owner, async (job) => (await renderPage(p, job, '')).fragment);
      return json({ ok: true, created: out.created, alreadyStaged: !out.created, staging: out.stage });
    }
    const q = new URL(req.url).searchParams;
    const campaignId = String(q.get('campaignId') || '');
    const revision = Number(q.get('revision'));
    if (!uuid.test(campaignId) || !Number.isSafeInteger(revision)) throw new Issue('staging_invalid_campaign', 400);
    const c = campaign(db, p, campaignId);
    return json({ ok: true, ...abandonStaging(db, p, c, { revision }, owner) });
  } catch (e) {
    if (e instanceof Issue) return json({ error: e.message }, e.status);
    return json({ error: 'staging_failed' }, 500);
  }
}
export async function POST(req: NextRequest) { return handle(req, 'POST'); }
export async function DELETE(req: NextRequest) { return handle(req, 'DELETE'); }