'use client';

/**
 * Survey intake status banner (F07). Renders only when the intake check
 * reports a problem; healthy renders nothing. Never shows contact names or
 * IDs, and never turns a check that did not finish into a zero count.
 */

import { absoluteTime, relativeTime } from '@/lib/podcast/format';

export type IntakeStatusValue = 'healthy' | 'needs_attention' | 'stale' | 'unknown';

/** Shape returned by readIntakeStatus() and passed through /api/podcast/summary. */
export interface IntakeStatus {
  status?: IntakeStatusValue | string | null;
  missingCount?: number | null;
  lastConfirmedMissingCount?: number | null;
  lastAttempt?: string | null;
  lastSuccess?: string | null;
  reason?: string | null;
}

export interface IntakeStatusBannerProps {
  intakeStatus?: IntakeStatus | null;
}

function countCopy(n: number): string {
  return `${n} ${n === 1 ? 'survey' : 'surveys'} did not start a show`;
}

function validCount(n: number | null | undefined): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

function successSentence(rel: string): string {
  return rel ? `Last successful check ${rel}.` : 'No successful check on record.';
}

function bannerCopy(
  intakeStatus: IntakeStatus | null | undefined
): { tone: 'warning' | 'alert'; text: string; absolute: string | null } | null {
  if (!intakeStatus) {
    return {
      tone: 'alert',
      text: "We couldn't check survey intake. No successful check on record.",
      absolute: null,
    };
  }
  if (intakeStatus.status === 'healthy') return null;

  const successAbs = absoluteTime(intakeStatus.lastSuccess ?? null);
  const successRel = relativeTime(intakeStatus.lastSuccess ?? null);

  const missing = intakeStatus.missingCount;
  if (intakeStatus.status === 'needs_attention') {
    const checkedIso = intakeStatus.lastSuccess ?? intakeStatus.lastAttempt ?? null;
    const checkedRel = relativeTime(checkedIso);
    // A finished check with no missing surveys still needs a person for the
    // submissions it flagged: say the check ran and what it reported, never
    // that the check failed.
    const reported = (intakeStatus.reason ?? '').trim();
    const summary =
      validCount(missing) && missing > 0
        ? countCopy(missing)
        : reported
          ? `Surveys need review: ${reported}`
          : 'Surveys need review';
    const text = `${summary}. ${checkedRel ? `Checked ${checkedRel}.` : 'Check time unknown.'}`;
    return { tone: 'warning', text, absolute: absoluteTime(checkedIso) || null };
  }

  if (intakeStatus.status === 'stale') {
    return {
      tone: 'warning',
      text: `The survey check is out of date. ${successSentence(successRel)}`,
      absolute: successAbs || null,
    };
  }

  // Unknown or unrecognised status: the check could not be confirmed.
  const confirmed = intakeStatus.lastConfirmedMissingCount;
  const confirmedCopy = validCount(confirmed) ? ` Last confirmed: ${countCopy(confirmed)}.` : '';
  return {
    tone: 'alert',
    text: `We couldn't check survey intake. ${successSentence(successRel)}${confirmedCopy}`,
    absolute: successAbs || null,
  };
}

export function IntakeStatusBanner({ intakeStatus }: IntakeStatusBannerProps) {
  const copy = bannerCopy(intakeStatus);
  if (!copy) return null;
  const tone =
    copy.tone === 'warning'
      ? 'border-amber-300 bg-amber-50 text-amber-900'
      : 'border-red-200 bg-red-50 text-red-700';
  return (
    <div role="status" title={copy.absolute ?? undefined} className={`rounded-2xl border px-4 py-3 text-sm ${tone}`}>
      {copy.text}
    </div>
  );
}

export default IntakeStatusBanner;
