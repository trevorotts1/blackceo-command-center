/**
 * Server-side reads that shape the guest question screens for one invitation.
 *
 * Duo (F52): the story style from podcast_jobs, the survey payload from
 * podcast_job_payloads, and the Duo question set minus what the survey
 * already answered.
 *
 * Roundtable (F34): the host's main question and the group deadline from
 * podcast_groups, and the three fixed Roundtable questions.
 *
 * Both products read the question set and the host's clips from the question
 * library (F56) by the version saved on the invitation, never the current
 * version, so a change the host makes later never changes an invitation that
 * is already out. An invitation with no saved version keeps the built-in
 * defaults (the F52 Duo bank, the F34 Roundtable bank) and no host clip.
 *
 * Every read is read-only and fails soft: an older database, a missing row or
 * a malformed payload never crashes the guest page, it only narrows what we
 * know. The Command Center never writes these tables. Whether the recording
 * is stored comes from F24's own reader in src/lib/guest/voice.ts, so the
 * question flow and the voice page agree on what Saved means.
 */

import { getPodcastReadDb } from '@/lib/podcast/db';
import { readGuestSampleState } from '@/lib/guest/voice';
import { readGuestRoundtableDeadline } from '@/lib/guest/state';
import { parseGuestTime } from '@/lib/guest/token';
import {
  getQuestionSetForInvitation,
  type InvitationQuestionSet,
  type QuestionSetQuestion,
} from '@/lib/podcast/question-library';
import {
  DUO_FOLLOW_UP_QUESTION,
  DUO_QUESTION_SET_VERSION,
  DUO_QUESTIONS_BY_STYLE,
  buildDuoQuestionSet,
  guestClipUrl,
  normalizeGuestStoryStyle,
  surveyFieldAnswered,
  type GuestQuestion,
} from './default-questions';
import { ROUNDTABLE_QUESTION_SET_VERSION, buildRoundtableQuestionSet } from './roundtable-questions';

/** The invitation row fields the question screens need (F24 token.ts shape). */
export interface GuestQuestionContextInput {
  invitation_id: string;
  job_id: string;
  contact_id: string;
  product: string | null;
}

export interface GuestQuestionContext {
  style: string | null;
  surveyAnswers: Record<string, unknown> | null;
  isRoundtable: boolean;
  questions: GuestQuestion[];
  voiceSaved: boolean;
  /** The pinned question-library version as text, or the built-in set tag. */
  questionSetVersion: string;
  /** Roundtable only: the host's main question, kept in view on every screen. */
  roundtableMainQuestion: string | null;
  /** Roundtable only: the group deadline as an ISO timestamp (UTC), or null. */
  roundtableDeadlineIso: string | null;
}

type ReadDb = NonNullable<ReturnType<typeof getPodcastReadDb>>;

/** The host's main question for one Roundtable job (podcast_groups.main_question). Read only. */
function readRoundtableMainQuestion(jobId: string): string | null {
  if (!jobId) return null;
  let db: ReadDb | null = null;
  try {
    db = getPodcastReadDb();
  } catch {
    db = null;
  }
  if (!db) return null;
  try {
    const row = db
      .prepare('SELECT main_question FROM podcast_groups WHERE job_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(jobId) as { main_question?: string | null } | undefined;
    const question = typeof row?.main_question === 'string' ? row.main_question.trim() : '';
    return question.length > 0 ? question : null;
  } catch {
    return null;
  }
}

/** The pinned question-library read for one invitation. Never reads the current version and never throws. */
function readPinnedLibrary(invitationId: string, setKey?: unknown): InvitationQuestionSet {
  try {
    return getQuestionSetForInvitation(invitationId, setKey);
  } catch {
    return { invitationId, version: null, questionSet: null };
  }
}

function pinnedVersionText(pinned: InvitationQuestionSet): string | null {
  return typeof pinned.version === 'number' ? String(pinned.version) : null;
}

/**
 * The Duo question set from the pinned library version: the same questions
 * and order as F52's built-in Duo bank (the library seeds are that bank),
 * minus the survey answers the guest already gave, with the host clips and
 * captions from the pinned version. Falls back to F52's built-in set when the
 * invitation has no saved version or the version holds no questions.
 */
function buildDuoQuestionsFromLibrary(
  style: unknown,
  surveyAnswers: Record<string, unknown> | null | undefined,
  libraryQuestions: QuestionSetQuestion[] | null,
): GuestQuestion[] {
  if (libraryQuestions && libraryQuestions.length > 0) {
    const bank = DUO_QUESTIONS_BY_STYLE[normalizeGuestStoryStyle(style)];
    const bankById = new Map(bank.map((q) => [q.id, q]));
    const picked: GuestQuestion[] = [];
    for (const libQ of libraryQuestions) {
      const bankQ = bankById.get(libQ.id);
      if (bankQ && surveyFieldAnswered(surveyAnswers, bankQ.surveyField, bankQ.surveyPosition)) continue;
      const text = libQ.text.trim() || (bankQ ? bankQ.text : '');
      if (!text) continue;
      const clipId = libQ.clipId ?? null;
      picked.push({
        id: libQ.id,
        text,
        captions: libQ.captions ?? (bankQ ? bankQ.captions : text),
        clipId,
        clipUrl: clipId ? guestClipUrl(clipId) : null,
      });
    }
    if (picked.length > 0) {
      // Every Duo guest is asked the follow-up (F52 step 4); keep it if the pinned version lacks it.
      if (!picked.some((q) => q.id === 'turning_point')) {
        const followUp = bankById.get('turning_point');
        picked.push({
          id: 'turning_point',
          text: DUO_FOLLOW_UP_QUESTION,
          captions: followUp ? followUp.captions : DUO_FOLLOW_UP_QUESTION,
          clipId: null,
          clipUrl: null,
        });
      }
      return picked;
    }
  }
  return buildDuoQuestionSet({ style, surveyAnswers });
}

export function loadGuestQuestionContext(invitation: GuestQuestionContextInput): GuestQuestionContext {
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
  const voiceSaved = readGuestSampleState(invitation.job_id, invitation.contact_id) === 'ready';

  if (db) {
    try {
      const job = db.prepare('SELECT style FROM podcast_jobs WHERE job_id = ?').get(invitation.job_id) as
        | { style?: string | null }
        | undefined;
      style = job?.style ?? null;
    } catch {
      /* older database: the story style stays unknown */
    }
    try {
      const payloadRow = db
        .prepare('SELECT payload_json FROM podcast_job_payloads WHERE job_id = ?')
        .get(invitation.job_id) as { payload_json?: string } | undefined;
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

  if (invitation.product === 'roundtable') {
    const pinned = readPinnedLibrary(invitation.invitation_id);
    const libraryQuestions = pinned.questionSet ? pinned.questionSet.questions : [];
    const deadlineRaw = readGuestRoundtableDeadline(invitation.job_id);
    return {
      style,
      surveyAnswers,
      isRoundtable: true,
      questions: buildRoundtableQuestionSet(libraryQuestions),
      voiceSaved,
      questionSetVersion: pinnedVersionText(pinned) ?? ROUNDTABLE_QUESTION_SET_VERSION,
      roundtableMainQuestion: readRoundtableMainQuestion(invitation.job_id),
      roundtableDeadlineIso: parseGuestTime(deadlineRaw)?.toISOString() ?? null,
    };
  }

  const storyStyle = normalizeGuestStoryStyle(style);
  const pinned = readPinnedLibrary(invitation.invitation_id, storyStyle);
  return {
    style,
    surveyAnswers,
    isRoundtable: false,
    questions: buildDuoQuestionsFromLibrary(
      style,
      surveyAnswers,
      pinned.questionSet ? pinned.questionSet.questions : null,
    ),
    voiceSaved,
    questionSetVersion: pinnedVersionText(pinned) ?? DUO_QUESTION_SET_VERSION,
    roundtableMainQuestion: null,
    roundtableDeadlineIso: null,
  };
}
