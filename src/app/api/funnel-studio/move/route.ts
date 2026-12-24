import { createHash, randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { checkFunnelStudioDoorCall } from '../door/_contract';
import { tenantRegistration } from '@/lib/auth/tenant-context';
import { callFunnelStudioDoor, pairedAppForBox, refuse } from '@/lib/funnel-studio-door';
import { canonicalJson, type FunnelStudioPairing } from '@/lib/funnel-studio-pair';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * Moving a client in (Design 7): the box's engine hands its one move file here
 * and this Command Center hands it to the app. The engine knows the company by
 * this Command Center's id and the app by its own; only the pairing holds both,
 * so the ids are changed here. Box token only.
 *
 * The way back (`GET ?back=1`, then `POST` of the file that answer held): the
 * app's file goes to the box and back to the app untouched, and the box, which
 * knows its own ids, puts them in the copy it keeps.
 */
type Json = Record<string, unknown>;

/** The company id the box's engine uses, or null when this box has no clear own company. */
function ownCompany(pairing: FunnelStudioPairing): string | null {
  try {
    return tenantRegistration(new URL(pairing.box_address).hostname.toLowerCase()).companyId;
  } catch {
    return null;
  }
}

function anotherCompany(pairing: FunnelStudioPairing, clientId: unknown): NextResponse | null {
  if (typeof clientId === 'string' && clientId && clientId === ownCompany(pairing)) return null;
  return refuse(403, 'move_other_company', 'That is not the company this Command Center is connected to the app for.');
}

const digestOf = (file: Json): string => {
  const { digest: _digest, ...unsigned } = file;
  return createHash('sha256').update(canonicalJson(unsigned), 'utf8').digest('hex');
};

const doorCall = (call: Json): Json => ({ version: 1, request_key: `move-${randomUUID()}`, door: 'chat', ...call });

/** May the move start? Asked before the box locks anything, so it reaches the app and changes nothing. */
export async function GET(request: NextRequest) {
  const paired = pairedAppForBox(request);
  if ('refused' in paired) return paired.refused;
  const other = anotherCompany(paired.pairing, request.nextUrl.searchParams.get('client'));
  if (other) return other;
  if (request.nextUrl.searchParams.get('back') === '1') {
    const given = await callFunnelStudioDoor(
      paired,
      doorCall({ call: 'transfer_campaign', direction: 'export', run_id: 'none', move_file: null }),
    );
    if (given.status !== 200) return given;
    const { move_file, stays } = ((await given.json().catch(() => null)) ?? {}) as Json;
    if (!move_file) return refuse(502, 'move_not_confirmed', 'Funnel Studio gave no move file.');
    return NextResponse.json({ ok: true, move_file, stays }, { headers: { 'cache-control': 'no-store' } });
  }
  const answer = await callFunnelStudioDoor(paired, doorCall({ call: 'read_events', after: null, run_id: 'move-check' }));
  if (answer.status !== 200) return answer;
  return NextResponse.json({ ok: true }, { headers: { 'cache-control': 'no-store' } });
}

export async function POST(request: NextRequest) {
  const paired = pairedAppForBox(request);
  if ('refused' in paired) return paired.refused;
  const { pairing } = paired;
  const malformed = () => refuse(400, 'move_file_malformed', 'Send the one move file this box made for the app, or the one the app made for it.');

  const body = (await request.json().catch(() => null)) as { move_file?: Json } | null;
  const file = body?.move_file;
  if (!file || typeof file !== 'object' || !Array.isArray(file.campaigns)) return malformed();
  const campaigns = file.campaigns as Json[];
  const call = (moveFile: Json) =>
    doorCall({ call: 'transfer_campaign', direction: 'import', run_id: campaigns[0]?.run_id ?? 'none', move_file: moveFile });
  if (!checkFunnelStudioDoorCall(call(file)).ok) return malformed();
  if (digestOf(file) !== file.digest) {
    return refuse(400, 'move_file_digest', 'The move file changed on the way, so it was not sent.');
  }
  const back = file.from === 'app';
  if (back && file.company_id !== pairing.company_id) return anotherCompany(pairing, null) as NextResponse;
  for (const id of back ? [] : [file.company_id, ...campaigns.map((record) => record.client_id)]) {
    const other = anotherCompany(pairing, id);
    if (other) return other;
  }

  // The app names a company's workspace by the company's id; this box's own workspace id would name another company there.
  const ids = { client_id: pairing.company_id, workspace_id: pairing.company_id };
  const sent: Json = back
    ? file
    : { ...file, company_id: pairing.company_id, campaigns: campaigns.map((record) => ({ ...record, ...ids })) };
  sent.digest = digestOf(sent);
  const answer = await callFunnelStudioDoor(paired, call(sent));
  if (answer.status !== 200) return answer;
  const said = (await answer.json().catch(() => null)) as Json | null;
  if (said?.ok !== true || said.campaign_count !== campaigns.length) {
    return refuse(502, 'move_not_confirmed', 'Funnel Studio did not confirm the move.');
  }
  return NextResponse.json({ ok: true, digest: file.digest }, { headers: { 'cache-control': 'no-store' } });
}
