'use client';

/**
 * Guest question screens: one question fills the screen, in text right away,
 * with three buttons: Play question, Say it and Type it.
 *
 * Saving is truthful: Saving while the answer is in flight, Saved only after
 * the server confirms it wrote guest-answers/<invitation_id>.json, Retry when
 * it did not. The guest's words stay in the answer box until Saved, so a
 * dropped connection loses at most the answer being saved. Save stays off
 * while Say it is recording or turning the spoken answer into text, so late
 * words never land on the next question.
 *
 * Resume: opening the private link again on any device starts at the first
 * question that has no saved answer. After the last saved answer the guest
 * goes to the voice page; the page there continues to the receipt.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { usePathname } from 'next/navigation';
import QuestionPlayButton from './QuestionPlayButton';
import SayItButton, { SAY_IT_MESSAGES } from './SayItButton';
import { firstUnansweredIndex, type GuestQuestion } from './default-questions';

export interface GuestQuestionsFlowProps {
  questions: GuestQuestion[];
  savedAnswers: Record<string, string>;
  savedPronunciationHint: string | null;
}

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

/** What Say it is doing: off, listening, or turning the spoken words into text. */
export type SayPhase = 'idle' | 'recording' | 'working';

export function sayPhaseForStatus(message: string | null): SayPhase {
  if (message === SAY_IT_MESSAGES.recording) return 'recording';
  if (message === SAY_IT_MESSAGES.working) return 'working';
  return 'idle';
}

/** Save is off while a spoken answer is still being recorded or turned into text. */
export function canSaveAnswer(status: SaveStatus, sayPhase: SayPhase): boolean {
  return status !== 'saving' && status !== 'saved' && sayPhase === 'idle';
}

function saveErrorMessage(code: string | null | undefined): string {
  if (code === 'not_signed_in') {
    return 'Your session ended. Open your private link again to pick up where you left off.';
  }
  if (code === 'unknown_question' || code === 'invalid_request' || code === 'answer_required') {
    return 'That answer could not be sent. Try it again.';
  }
  return 'We could not save your answer. Check your connection and press Retry.';
}

function guestBasePath(pathname: string | null): string {
  const raw = pathname || '';
  const match = raw.match(/^(\/guest\/[^/]+)\//);
  return match ? match[1] : '';
}

export default function GuestQuestionsFlow({
  questions,
  savedAnswers,
  savedPronunciationHint,
}: GuestQuestionsFlowProps) {
  const pathname = usePathname();
  const base = guestBasePath(pathname);
  const voicePath = base ? `${base}/voice` : '/guest/connect';

  const initialIndex = firstUnansweredIndex(questions, savedAnswers);
  const [answers, setAnswers] = useState<Record<string, string>>(savedAnswers);
  const [index, setIndex] = useState<number>(initialIndex < 0 ? questions.length : initialIndex);
  const [draft, setDraft] = useState<string>(() =>
    initialIndex >= 0 && questions[initialIndex] ? savedAnswers[questions[initialIndex].id] ?? '' : '',
  );
  const [pronunciationHint, setPronunciationHint] = useState<string>(savedPronunciationHint ?? '');
  const [status, setStatus] = useState<SaveStatus>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [sayMessage, setSayMessage] = useState<string | null>(null);
  const [sayPhase, setSayPhase] = useState<SayPhase>('idle');

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTranscriptRef = useRef<string>('');
  const mountedRef = useRef(true);

  const question = index < questions.length ? questions[index] : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!question && base) {
      // Every question already has a saved answer: the next step is the voice page.
      window.location.assign(voicePath);
    }
  }, [question, base, voicePath]);

  const handleTranscript = useCallback((text: string) => {
    setSayPhase('idle');
    setDraft((prev) => {
      const trimmed = prev.trim();
      if (!trimmed || trimmed === lastTranscriptRef.current) return text;
      return `${trimmed} ${text}`;
    });
    lastTranscriptRef.current = text;
    setStatus('idle');
    setMessage(null);
    if (textareaRef.current) textareaRef.current.focus();
  }, []);

  const handleSayStatus = useCallback((next: string | null) => {
    setSayPhase(sayPhaseForStatus(next));
    setSayMessage(next);
  }, []);

  const focusAnswer = useCallback(() => {
    setSayMessage(null);
    const box = textareaRef.current;
    if (box) {
      box.focus();
      box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, []);

  const save = useCallback(async () => {
    if (!question || !canSaveAnswer(status, sayPhase)) return;
    const answerText = draft.trim();
    if (!answerText) {
      setStatus('idle');
      setMessage('Write or say your answer first, then save it.');
      textareaRef.current?.focus();
      return;
    }
    setStatus('saving');
    setMessage(null);
    const payload: { questionId: string; answer: string; pronunciationHint?: string } = {
      questionId: question.id,
      answer: answerText,
    };
    if (index === 0) payload.pronunciationHint = pronunciationHint.trim();
    try {
      const res = await fetch('/api/guest/answers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) {
        if (!mountedRef.current) return;
        setStatus('error');
        setMessage(saveErrorMessage(data?.error));
        return;
      }
      const updated = { ...answers, [question.id]: answerText };
      setAnswers(updated);
      setStatus('saved');
      const nextIndex = firstUnansweredIndex(questions, updated);
      advanceTimerRef.current = setTimeout(() => {
        if (!mountedRef.current) return;
        advanceTimerRef.current = null;
        if (nextIndex < 0) {
          window.location.assign(voicePath);
          return;
        }
        setIndex(nextIndex);
        setDraft(updated[questions[nextIndex].id] ?? '');
        setStatus('idle');
        setMessage(null);
        setSayMessage(null);
        lastTranscriptRef.current = '';
      }, 700);
    } catch {
      if (!mountedRef.current) return;
      setStatus('error');
      setMessage(saveErrorMessage(null));
    }
  }, [answers, draft, index, pronunciationHint, question, questions, sayPhase, status, voicePath]);

  if (!question) {
    return (
      <div className="mx-auto w-full max-w-xl px-4 py-8">
        <p className="text-base text-gray-700">Every question is saved. Opening your voice page now.</p>
        <p className="mt-2 text-base">
          <a className="underline" href={voicePath}>
            Go to the voice page
          </a>
        </p>
      </div>
    );
  }

  const busy = status === 'saving' || status === 'saved';
  const canSave = canSaveAnswer(status, sayPhase);
  const saveLabel = status === 'saving' ? 'Saving...' : status === 'saved' ? 'Saved' : status === 'error' ? 'Retry' : 'Save answer';
  const statusLine = status === 'saving' ? 'Saving your answer...' : status === 'saved' ? 'Saved.' : message;

  return (
    <div className="mx-auto w-full max-w-xl px-4 py-6">
      <div className="mb-4">
        <p className="text-base font-medium text-gray-600">
          Question {index + 1} of {questions.length}
        </p>
        <p className="text-base text-gray-600">Then: record your voice, then your receipt.</p>
      </div>

      <h1 className="mb-4 text-xl font-semibold leading-snug text-gray-900 sm:text-2xl">{question.text}</h1>

      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start">
        <QuestionPlayButton clipUrl={question.clipUrl} captions={question.captions} disabled={busy} />
        <SayItButton onText={handleTranscript} onStatus={handleSayStatus} disabled={busy} />
        <button
          type="button"
          onClick={focusAnswer}
          disabled={busy}
          className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-gray-300 bg-white px-4 py-2 text-base font-medium text-gray-800 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-50"
        >
          Type it
        </button>
      </div>

      {sayMessage && (
        <p role="status" aria-live="polite" className="mb-4 text-base text-gray-700">
          {sayMessage}
        </p>
      )}

      {index === 0 && (
        <div className="mb-4">
          <label htmlFor="guest-pronunciation" className="block text-base font-medium text-gray-800">
            How do you say your name? <span className="font-normal text-gray-500">(optional)</span>
          </label>
          <p id="guest-pronunciation-help" className="text-base text-gray-600">
            Write it the way it sounds, for example Ma-REE-ah.
          </p>
          <input
            id="guest-pronunciation"
            aria-describedby="guest-pronunciation-help"
            type="text"
            value={pronunciationHint}
            onChange={(e: ChangeEvent<HTMLInputElement>) => setPronunciationHint(e.target.value)}
            maxLength={120}
            disabled={busy}
            autoComplete="off"
            className="mt-1 min-h-[44px] w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-base text-gray-900 focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-50"
          />
        </div>
      )}

      <label htmlFor="guest-answer" className="block text-base font-medium text-gray-800">
        Your answer
      </label>
      <textarea
        id="guest-answer"
        ref={textareaRef}
        value={draft}
        onChange={(e: ChangeEvent<HTMLTextAreaElement>) => {
          setDraft(e.target.value);
          if (status === 'error') setStatus('idle');
        }}
        rows={6}
        maxLength={12000}
        disabled={busy}
        placeholder="Say it or type it here. You can fix any names or words before you save."
        className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-base text-gray-900 focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-50"
      />

      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center">
        <button
          type="button"
          onClick={() => void save()}
          disabled={!canSave}
          className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-indigo-600 px-5 py-2 text-base font-semibold text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-50"
        >
          {saveLabel}
        </button>
        {statusLine && (
          <p
            role="status"
            aria-live="polite"
            className={`text-base ${status === 'error' ? 'text-red-700' : 'text-gray-700'}`}
          >
            {statusLine}
          </p>
        )}
      </div>
    </div>
  );
}
