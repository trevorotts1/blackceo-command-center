/**
 * Server-side reads that shape the Duo question screens for one invitation:
 * the story style from podcast_jobs, the survey payload from
 * podcast_job_payloads, the built Duo question set, and whether the guest's
 * voice recording is already stored.
 *
 * Every read is read-only and fails soft: an older database, a missing row or
 * a malformed payload never crashes the guest page, it only narrows what we
 * know. The Command Center never writes these tables. Whether the recording
 * is stored comes from F24's own reader in src/lib/guest/voice.ts, so the
 * question flow and the voice page agree on what Saved means.
 */

import { getPodcastReadDb } from '@/lib/podcast/db';
import { readGuestSampleState } from '@/lib/guest/voice';
import { buildDuoQuestionSet, type GuestQuestion } from './default-questions';

export interface GuestQuestionContext {
  style: string | null;
  surveyAnswers: Record<string, unknown> | null;
  questions: GuestQuestion[];
  voiceSaved: boolean;
}

type ReadDb = NonNullable<ReturnType<typeof getPodcastReadDb>>;

export function loadGuestQuestionContext(jobId: string, contactId: string): GuestQuestionContext {
  let db: ReadDb | null = null;
  try {
    db = getPodcastReadDb();
  } catch {
    db = null;
  }

  let style: string | null = null;
  let surveyAnswers: Record<string, unknown> | null = null;
  // The recording counts as saved once the engine reports the sample stored
  // (sample_state = ready), the same state the voice page shows as Saved.
  const voiceSaved = readGuestSampleState(jobId, contactId) === 'ready';

  if (db) {
    try {
      const job = db.prepare('SELECT style FROM podcast_jobs WHERE job_id = ?').get(jobId) as
        | { style?: string | null }
        | undefined;
      style = job?.style ?? null;
    } catch {
      /* older database: the story style stays unknown */
    }
    try {
      const payloadRow = db
        .prepare('SELECT payload_json FROM podcast_job_payloads WHERE job_id = ?')
        .get(jobId) as { payload_json?: string } | undefined;
      if (payloadRow?.payload_json) {
        const parsed = JSON.parse(payloadRow.payload_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          surveyAnswers = parsed as Record<string, unknown>;
        }
      }
    } catch {
      /* no readable survey payload: the survey answered nothing we can see */
    }
  }

  return {
    style,
    surveyAnswers,
    questions: buildDuoQuestionSet({ style, surveyAnswers }),
    voiceSaved,
  };
}
