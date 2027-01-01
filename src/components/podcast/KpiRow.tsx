'use client';

/**
 * KPI row (design Section 7.1 item 2, F49): five tiles, each opening its
 * matching list. Operators keep "Spend this month" and also get "Needs
 * attention", so operators see six tiles. Clients never see costs. Waiting
 * on guests is its own list and is never shown in red.
 */

import { Activity, AlertTriangle, CheckCircle2, Clock, DollarSign, Send } from 'lucide-react';
import type { PodcastSummary } from '@/lib/podcast/types';
import { usd } from '@/lib/podcast/format';

export type KpiTileKey =
  | 'needs_attention'
  | 'waiting_on_guests'
  | 'in_production'
  | 'live'
  | 'delivery_outstanding';

export interface KpiCounts {
  needsAttention: number | null;
  waitingOnGuests: number | null;
  inProduction: number | null;
  live: number | null;
  deliveryOutstanding: number | null;
}

function countCopy(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '--';
}

function KpiCard({
  title,
  value,
  caption,
  icon,
  accent,
  onClick,
  active,
}: {
  title: string;
  value: string;
  caption?: string;
  icon: React.ReactNode;
  accent?: 'amber' | 'red' | null;
  onClick?: () => void;
  active?: boolean;
}) {
  const valueClass =
    accent === 'amber' ? 'text-amber-600' : accent === 'red' ? 'text-red-600' : 'text-gray-900';
  const body = (
    <>
      <div className="flex items-center justify-between">
        <span className="text-label text-gray-500">{title}</span>
        <span className="text-gray-400">{icon}</span>
      </div>
      <div className={`text-[40px] leading-[1.1] font-black lg:text-kpi-value ${valueClass}`}>
        {value}
      </div>
      {caption ? <div className="text-caption text-gray-500">{caption}</div> : null}
    </>
  );
  if (!onClick) {
    return (
      <div className="bg-white rounded-2xl border border-gray-200 shadow-card p-4 sm:p-5">{body}</div>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active ?? false}
      aria-label={`Open ${title} list`}
      className={`rounded-2xl border bg-white shadow-card p-4 sm:p-5 text-left transition-colors hover:border-brand-300 focus:outline-none focus:ring-2 focus:ring-brand-500 ${
        active ? 'border-brand-400 ring-1 ring-brand-200' : 'border-gray-200'
      }`}
    >
      {body}
    </button>
  );
}

export default function KpiRow({
  summary,
  operator,
  counts,
  activeTile = null,
  onTileSelect,
}: {
  summary: PodcastSummary;
  operator: boolean;
  counts?: KpiCounts | null;
  activeTile?: KpiTileKey | null;
  onTileSelect?: (tile: KpiTileKey) => void;
}) {
  const pick = (tile: KpiTileKey) => (onTileSelect ? () => onTileSelect(tile) : undefined);
  const needsAttention = counts?.needsAttention ?? null;
  const waitingOnGuests = counts?.waitingOnGuests ?? null;
  const inProduction = counts?.inProduction ?? summary.inProduction;
  const live = counts?.live ?? summary.published;
  const deliveryOutstanding = counts?.deliveryOutstanding ?? null;

  return (
    <div className="grid grid-cols-2 gap-4 lg:grid-cols-3">
      <KpiCard
        title="Needs attention"
        value={countCopy(needsAttention)}
        icon={<AlertTriangle className="h-5 w-5" aria-hidden="true" />}
        accent={needsAttention !== null && needsAttention > 0 ? 'red' : null}
        onClick={pick('needs_attention')}
        active={activeTile === 'needs_attention'}
      />
      <KpiCard
        title="Waiting on guests"
        value={countCopy(waitingOnGuests)}
        icon={<Clock className="h-5 w-5" aria-hidden="true" />}
        onClick={pick('waiting_on_guests')}
        active={activeTile === 'waiting_on_guests'}
      />
      <KpiCard
        title="In production"
        value={countCopy(inProduction)}
        icon={<Activity className="h-5 w-5" aria-hidden="true" />}
        onClick={pick('in_production')}
        active={activeTile === 'in_production'}
      />
      <KpiCard
        title="Live"
        value={countCopy(live)}
        caption={`+${summary.publishedThisMonth} this month`}
        icon={<CheckCircle2 className="h-5 w-5" aria-hidden="true" />}
        onClick={pick('live')}
        active={activeTile === 'live'}
      />
      <KpiCard
        title="Delivery outstanding"
        value={countCopy(deliveryOutstanding)}
        icon={<Send className="h-5 w-5" aria-hidden="true" />}
        accent={deliveryOutstanding !== null && deliveryOutstanding > 0 ? 'amber' : null}
        onClick={pick('delivery_outstanding')}
        active={activeTile === 'delivery_outstanding'}
      />
      {operator ? (
        <KpiCard
          title="Spend this month"
          value={usd(summary.spendThisMonth ?? 0)}
          icon={<DollarSign className="h-5 w-5" aria-hidden="true" />}
        />
      ) : null}
    </div>
  );
}
