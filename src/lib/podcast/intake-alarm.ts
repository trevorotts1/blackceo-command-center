/**
 * Podcast Production Engine dashboard: survey intake check status.
 *
 * Reads intake-reconcile.json (written by the engine's intake reconcile
 * check) from the podcast database folder. Read-only and never throws: a
 * missing or unreadable file, or a check that did not finish, is reported
 * as unknown with no count, so a failed check can never look like zero
 * missing surveys. Contact IDs in the file are never returned.
 */

import fs from 'fs';
import path from 'path';
import { resolvePodcastDbPath } from './db';

export type IntakeStatus = 'healthy' | 'needs_attention' | 'unknown' | 'stale';

export interface IntakeStatusView {
  status: IntakeStatus;
  missingCount: number | null;
  lastConfirmedMissingCount: number | null;
  lastAttempt: string | null;
  lastSuccess: string | null;
  reason: string | null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function countOrNull(value: unknown, positiveOnly = false): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (positiveOnly && value === 0) return null;
  return value;
}

function timestampOrNull(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(/Z|[+-]\d{2}:\d{2}$/.test(value) ? value : value + 'Z');
  return Number.isNaN(parsed) ? null : parsed;
}

function unknownStatus(
  lastConfirmedMissingCount: number | null,
  lastAttempt: string | null,
  lastSuccess: string | null,
  reason: string | null
): IntakeStatusView {
  return {
    status: 'unknown',
    missingCount: null,
    lastConfirmedMissingCount,
    lastAttempt,
    lastSuccess,
    reason,
  };
}

export function readIntakeStatus(): IntakeStatusView {
  let parsed: unknown;
  try {
    const filePath = path.join(path.dirname(resolvePodcastDbPath()), 'intake-reconcile.json');
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return unknownStatus(null, null, null, 'Intake check file missing or unreadable');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return unknownStatus(null, null, null, 'Intake check file unreadable');
  }
  const data = parsed as Record<string, unknown>;
  const lastAttempt = stringOrNull(data.last_attempt);
  const lastSuccess = stringOrNull(data.last_success);
  const lastConfirmedMissingCount = countOrNull(data.last_confirmed_missing_count);
  const reason = stringOrNull(data.reason);

  if (data.checked !== true) {
    return unknownStatus(lastConfirmedMissingCount, lastAttempt, lastSuccess, reason);
  }

  const rawStatus = data.status;
  const fileStatus =
    rawStatus === 'healthy' || rawStatus === 'needs_attention' || rawStatus === 'unknown'
      ? rawStatus
      : null;

  // Fail closed when freshness or the reported status cannot be read.
  const staleAfterMinutes = countOrNull(data.stale_after_minutes, true);
  const lastSuccessMs = timestampOrNull(lastSuccess);
  if (staleAfterMinutes === null || lastSuccessMs === null) {
    return unknownStatus(lastConfirmedMissingCount, lastAttempt, lastSuccess, reason);
  }

  const missingCount = Array.isArray(data.missing) ? data.missing.length : null;

  if (Date.now() - lastSuccessMs > staleAfterMinutes * 60 * 1000) {
    return {
      status: 'stale',
      missingCount,
      lastConfirmedMissingCount,
      lastAttempt,
      lastSuccess,
      reason,
    };
  }

  if (fileStatus === null || fileStatus === 'unknown') {
    return unknownStatus(lastConfirmedMissingCount, lastAttempt, lastSuccess, reason);
  }
  // A finished needs_attention check with a zero missing count is a real
  // result (ambiguous or open submissions need a person), never an outage.
  if (fileStatus === 'needs_attention' && missingCount === null) {
    return unknownStatus(lastConfirmedMissingCount, lastAttempt, lastSuccess, reason);
  }

  return {
    status: fileStatus,
    missingCount,
    lastConfirmedMissingCount,
    lastAttempt,
    lastSuccess,
    reason,
  };
}
