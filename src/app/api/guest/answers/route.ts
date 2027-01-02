/**
 * POST /api/guest/answers
 *
 * Saves each finished guest answer to `guest-answers/<invitation_id>.json`
 * beside the job database and sends the event `answers_saved`. The command
 * `{ "action": "finish" }` runs after the voice recording is saved: it checks
 * the sample is stored, then sends `interview_finished`. The command
 * `{ "action": "mic_refused", "screen": "voice" | "answer" }` sends the event
 * `mic_refused` when the guest's phone refused the microphone; it changes
 * nothing else and never blocks the guest.
 *
 * The invitation comes from the 2-hour guest session cookie (src/lib/guest/
 * session.ts), never from the request body, so one guest can never write to
 * another guest's answers file. The Command Center never writes a job row: it
 * writes this file and sends events.
 *
 * Guest words are data. They are stored verbatim and never read as
 * instructions. The raw token and the guest's words never reach the log.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getGuestInvitationById } from '@/lib/guest/token';
import { readGuestApiSession } from '@/lib/guest/session';
import { sendEvent } from '@/lib/guest/events';
import { loadGuestQuestionContext } from '@/components/guest/questions/question-context';
import {
  readGuestAnswers,
  writeGuestAnswers,
  type GuestAnswerEntry,
  type GuestAnswersFile,
} from '@/components/guest/questions/answers-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

const MAX_ANSWER_CHARS = 12000;
const MAX_HINT_CHARS = 120;

function fail(error: string, status: number): NextResponse {
  return NextResponse.json({ ok: false, error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function ok(body: Record<string, unknown>): NextResponse {
  return NextResponse.json({ ok: true, ...body }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(req: NextRequest) {
  // The 2-hour guest session, scoped to /api/guest, names one invitation.
  const session = readGuestApiSession(req);
  if (!session) return fail('not_signed_in', 401);

  const invitation = getGuestInvitationById(session.invitationId);
  if (!invitation) return fail('not_signed_in', 401);
  if (invitation.purpose !== 'interview') return fail('forbidden', 403);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return fail('invalid_request', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('invalid_request', 400);
  const input = body as Record<string, unknown>;

  // ------------------------------------------------------------ mic refusal
  // The guest's phone refused the microphone on the voice page or an answer
  // screen. Same identity fields as answers_saved plus screen; the engine
  // records it as journey evidence and changes no episode state.
  if (input.action === 'mic_refused') {
    const screen = input.screen;
    if (screen !== 'voice' && screen !== 'answer') return fail('invalid_request', 400);
    try {
      await sendEvent('mic_refused', {
        job_id: invitation.job_id,
        contact_id: invitation.contact_id,
        invitation_id: invitation.invitation_id,
        screen,
      });
    } catch {
      console.error('[guest/answers] could not send mic_refused');
      return fail('mic_refused_failed', 500);
    }
    return ok({});
  }

  const context = loadGuestQuestionContext(invitation);
  const questions = context.questions;

  // ---------------------------------------------------------------- finish
  if (input.action === 'finish') {
    const stored = readGuestAnswers(invitation.invitation_id);
    if (!stored.ok) return fail('save_failed', 500);
    const answered = new Set((stored.data?.answers ?? []).map((a) => a.question_id));
    const allAnswered = questions.length > 0 && questions.every((q) => answered.has(q.id));
    if (!allAnswered) return fail('answers_not_saved', 409);
    if (!context.voiceSaved) return fail('voice_not_saved', 409);
    if (invitation.state !== 'finished') {
      try {
        await sendEvent('interview_finished', {
          job_id: invitation.job_id,
          contact_id: invitation.contact_id,
          invitation_id: invitation.invitation_id,
        });
      } catch {
        console.error('[guest/answers] could not send interview_finished');
        return fail('finish_failed', 500);
      }
    }
    return ok({ finished: true });
  }

  // ----------------------------------------------------------------- save
  const questionId = typeof input.questionId === 'string' ? input.questionId.trim() : '';
  const answer = typeof input.answer === 'string' ? input.answer.trim() : '';
  if (!questionId) return fail('invalid_request', 400);
  if (!answer) return fail('answer_required', 400);
  if (answer.length > MAX_ANSWER_CHARS) return fail('invalid_request', 400);

  const question = questions.find((q) => q.id === questionId);
  if (!question) return fail('unknown_question', 400);

  const rawHint = input.pronunciationHint;
  if (rawHint !== undefined && typeof rawHint !== 'string') return fail('invalid_request', 400);
  const hint = typeof rawHint === 'string' ? rawHint.trim() : null;
  if (hint !== null && hint.length > MAX_HINT_CHARS) return fail('invalid_request', 400);

  const stored = readGuestAnswers(invitation.invitation_id);
  if (!stored.ok) {
    // A file that exists but cannot be parsed is never overwritten.
    console.error('[guest/answers] the answers file could not be read');
    return fail('save_failed', 500);
  }

  const now = new Date().toISOString();
  const current: GuestAnswersFile =
    stored.data ?? {
      invitation_id: invitation.invitation_id,
      job_id: invitation.job_id,
      contact_id: invitation.contact_id,
      product: invitation.product ?? 'duo',
      question_set_version: context.questionSetVersion,
      total_questions: questions.length,
      pronunciation_hint: null,
      answers: [],
      updated_at: now,
    };

  const entry: GuestAnswerEntry = {
    question_id: question.id,
    question: question.text,
    answer,
    saved_at: now,
  };
  const order = new Map(questions.map((q, i) => [q.id, i]));
  const answers = current.answers
    .filter((a) => a.question_id !== question.id)
    .concat(entry)
    .sort((a, b) => (order.get(a.question_id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.question_id) ?? Number.MAX_SAFE_INTEGER));

  const nextFile: GuestAnswersFile = {
    ...current,
    invitation_id: invitation.invitation_id,
    job_id: invitation.job_id,
    contact_id: invitation.contact_id,
    product: current.product || invitation.product || 'duo',
    question_set_version: current.question_set_version || context.questionSetVersion,
    total_questions: questions.length,
    pronunciation_hint: hint !== null && hint.length > 0 ? hint : current.pronunciation_hint,
    answers,
    updated_at: now,
  };

  if (!writeGuestAnswers(invitation.invitation_id, nextFile)) {
    console.error('[guest/answers] could not write the answers file');
    return fail('save_failed', 500);
  }

  const answeredCount = nextFile.answers.length;
  const hintSaved = hint !== null && hint.length > 0;
  try {
    await sendEvent('answers_saved', {
      job_id: invitation.job_id,
      contact_id: invitation.contact_id,
      invitation_id: invitation.invitation_id,
      question_id: question.id,
      answered_count: answeredCount,
      total_questions: questions.length,
      ...(hintSaved ? { pronunciation_hint: nextFile.pronunciation_hint } : {}),
    });
  } catch {
    // The answer is on disk, but the engine was not told. The guest retries
    // the same answer and nothing saved is lost or asked for again.
    console.error('[guest/answers] could not send answers_saved');
    return fail('event_failed', 503);
  }

  const answeredIds = new Set(nextFile.answers.map((a) => a.question_id));
  const nextQuestion = questions.find((q) => !answeredIds.has(q.id)) ?? null;

  return ok({
    saved: {
      questionId: question.id,
      answeredCount,
      totalQuestions: questions.length,
    },
    next: nextQuestion ? { kind: 'question', questionId: nextQuestion.id } : { kind: 'voice' },
  });
}
