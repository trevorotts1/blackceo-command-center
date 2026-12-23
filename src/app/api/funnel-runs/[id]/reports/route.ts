import { NextRequest, NextResponse } from 'next/server';
import { listReportReceipts } from '@/lib/funnel-runs';
import { authenticate, findRunForCompany } from '../../_lib';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * GET /api/funnel-runs/{id}/reports — a run's report history (F52, REA section 11).
 *
 * Returns only this company's and this run's stored report receipts (F51), inside
 * the requested date range (`from` and/or `to`, a date or a UTC time; a receipt
 * is inside when its period overlaps the range). Each receipt carries its
 * per-period totals (`metrics`), source freshness, missing counts (the unresolved
 * gaps), corrections and delivery status. The recipient reference is left out:
 * personal details never travel here.
 */
const DATE = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
const TIME = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]Z$/;

function asBound(value: string, endOfDay: boolean): string | null {
  if (TIME.test(value)) return value;
  if (DATE.test(value)) return `${value}T${endOfDay ? '23:59:59' : '00:00:00'}Z`;
  return null;
}

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const textField = (obj: Dict, name: string): string | null =>
  typeof obj[name] === 'string' && (obj[name] as string).trim() ? (obj[name] as string) : null;

/** One stored report, with the personal recipient reference left out. */
function publicReport(receipt: Dict): Dict {
  const copy: Dict = { ...receipt };
  delete copy.recipient_ref;
  return copy;
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  const { caller } = auth;

  const { id } = await params;
  const run = findRunForCompany(caller.companyId, id);
  if (!run) return NextResponse.json({ ok: false, error: 'run_not_found' }, { status: 404 });

  const { searchParams } = new URL(request.url);
  const fromRaw = searchParams.get('from');
  const toRaw = searchParams.get('to');
  let from: string | null = null;
  let to: string | null = null;
  if (fromRaw !== null && fromRaw.trim() !== '') {
    from = asBound(fromRaw.trim(), false);
    if (!from) {
      return NextResponse.json(
        { ok: false, error: 'invalid_input', detail: 'from must be YYYY-MM-DD or a UTC time' },
        { status: 400 },
      );
    }
  }
  if (toRaw !== null && toRaw.trim() !== '') {
    to = asBound(toRaw.trim(), true);
    if (!to) {
      return NextResponse.json(
        { ok: false, error: 'invalid_input', detail: 'to must be YYYY-MM-DD or a UTC time' },
        { status: 400 },
      );
    }
  }
  if (from && to && from > to) {
    return NextResponse.json({ ok: false, error: 'invalid_input', detail: 'from must not be after to' }, { status: 400 });
  }

  const scope = { companyId: caller.companyId, locationId: run.location_id };
  const receipts = listReportReceipts(scope, run.run_id) as unknown as Dict[];
  const inRange = receipts.filter((receipt) => {
    const period = isObj(receipt.period) ? receipt.period : null;
    const start = period ? textField(period, 'start') : null;
    const end = period ? textField(period, 'end') : null;
    if (from && end && end < from) return false;
    if (to && start && start > to) return false;
    return true;
  });

  const reports = inRange.map(publicReport);
  const deliveryReceipts = inRange.map((receipt) => ({
    report_id: receipt.report_id,
    revision: receipt.revision ?? 1,
    period: receipt.period ?? null,
    channel: receipt.channel,
    delivery_key: receipt.delivery_key,
    provider_status: receipt.provider_status,
  }));
  const corrections = inRange
    .filter((receipt) => typeof receipt.corrects_report_id === 'string')
    .map((receipt) => ({ report_id: receipt.report_id, corrects_report_id: receipt.corrects_report_id }));
  const gaps = inRange.flatMap((receipt) =>
    (Array.isArray(receipt.missing_counts) ? receipt.missing_counts : [])
      .filter((line): line is string => typeof line === 'string')
      .map((line) => ({ report_id: receipt.report_id, line })),
  );
  const freshness = inRange.flatMap((receipt) =>
    Array.isArray(receipt.freshness) ? receipt.freshness : [],
  );

  return NextResponse.json({
    ok: true,
    run_id: run.run_id,
    client_id: caller.companyId,
    location_id: run.location_id,
    from,
    to,
    reports,
    receipts: deliveryReceipts,
    corrections,
    gaps,
    freshness,
  });
}
