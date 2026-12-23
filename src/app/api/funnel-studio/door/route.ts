import { NextRequest } from 'next/server';
import { callFunnelStudioDoor, pairedAppForBox, refuse } from '@/lib/funnel-studio-door';
import { checkFunnelStudioDoorCall } from './_contract';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * F120 — Command Center: the door forwarder. A local route only the box's own
 * token (MC_API_TOKEN, also the middleware bearer gate) can call. It takes one
 * of the six interface calls, signs the unchanged call with the paired box's
 * key and passes it to the app's doors. It adds nothing and decides nothing.
 */
export async function POST(request: NextRequest) {
  const paired = pairedAppForBox(request);
  if ('refused' in paired) return paired.refused;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return refuse(400, 'door_call_malformed', 'Send one JSON call body.');
  }
  const checked = checkFunnelStudioDoorCall(raw);
  if (!checked.ok) return refuse(checked.status, checked.refusal, checked.message);
  return callFunnelStudioDoor(paired, raw as Record<string, unknown>);
}
