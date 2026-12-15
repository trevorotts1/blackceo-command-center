'use client';

/**
 * HelpMeAnswer — the "Help me answer" panel under a text question.
 *
 * The helper asks up to three short follow-up questions, one at a time, then
 * offers a suggested answer built from the owner's own words. The owner can
 * put it in the box ("Use this answer"), copy it ("Copy"), or ask for a better
 * one ("Tell me more", at most three times).
 *
 * Nothing here ever saves: it only calls POST /api/interview/assist
 * (mode 'coach') and `onUse` fills the answer box. The owner still presses
 * Continue. The little conversation lives here, in the page, and is sent back
 * on each call.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { iv, ivcx } from './interview-theme';
import { RecommendationCard } from './IDontKnowButton';
import DictateAnswerButton from './DictateAnswerButton';

export const HELP_TEXT = {
  button: 'Help me answer',
  intro: "Let's work on this together.",
  thinking: 'Thinking...',
  next: 'Next',
  skip: 'Skip the questions',
  ideaHeading: 'Here is an idea. Change it any way you like.',
  use: 'Use this answer',
  copy: 'Copy',
  copied: 'Copied',
  more: 'Tell me more',
  failed: "Help isn't working right now. You can type your own answer.",
  ideas: 'Here are some ideas. Tap one to put it in the box.',
  replyLabel: 'Your reply',
} as const;

const MAX_MORE_ROUNDS = 3;
const MAX_EXCHANGES = 6;

type Exchange = { q: string; a: string };
type CoachReply =
  | { kind: 'ask'; question: string }
  | { kind: 'answer'; answer: string }
  | { kind: 'fallback'; suggestions: string[] };

async function askCoach(body: Record<string, unknown>): Promise<CoachReply> {
  try {
    const res = await fetch('/api/interview/assist', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, mode: 'coach' }),
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (data?.kind === 'ask' && typeof data.question === 'string') return { kind: 'ask', question: data.question };
    if (data?.kind === 'answer' && typeof data.answer === 'string') return { kind: 'answer', answer: data.answer };
    const suggestions = Array.isArray(data?.suggestions)
      ? (data!.suggestions as unknown[]).filter((s): s is string => typeof s === 'string').slice(0, 3)
      : [];
    return { kind: 'fallback', suggestions };
  } catch {
    return { kind: 'fallback', suggestions: [] };
  }
}

export default function HelpMeAnswer({
  questionId,
  draft,
  onUse,
}: {
  questionId: string;
  /** What is in the answer box right now. */
  draft: string;
  /** Put this text in the answer box (never saves). */
  onUse: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [question, setQuestion] = useState<string | null>(null);
  const [reply, setReply] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [moreRounds, setMoreRounds] = useState(0);
  const [failed, setFailed] = useState<string[] | null>(null);
  const [copied, setCopied] = useState(false);
  const [micStatus, setMicStatus] = useState<string | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
  }, []);

  const call = useCallback(
    async (nextExchanges: Exchange[], opts: { more?: boolean; answerNow?: boolean } = {}) => {
      setBusy(true);
      setQuestion(null);
      setFailed(null);
      const result = await askCoach({
        questionId,
        draft: draft.slice(0, 2000),
        exchanges: nextExchanges,
        more: opts.more === true,
        answerNow: opts.answerNow === true || nextExchanges.length >= MAX_EXCHANGES,
      });
      setBusy(false);
      if (result.kind === 'ask') {
        setAnswer(null);
        setQuestion(result.question);
        setReply('');
      } else if (result.kind === 'answer') {
        setAnswer(result.answer);
        setCopied(false);
      } else {
        setAnswer(null);
        setFailed(result.suggestions);
      }
    },
    [draft, questionId],
  );

  const start = () => {
    setOpen(true);
    setExchanges([]);
    setAnswer(null);
    setMoreRounds(0);
    void call([]);
  };

  const sendReply = () => {
    if (!question || !reply.trim() || busy) return;
    const next = [...exchanges, { q: question.slice(0, 500), a: reply.trim().slice(0, 500) }].slice(-MAX_EXCHANGES);
    setExchanges(next);
    // After three follow-ups the server makes the helper answer.
    void call(next);
  };

  const tellMeMore = () => {
    if (busy || moreRounds >= MAX_MORE_ROUNDS) return;
    setMoreRounds((n) => n + 1);
    void call(exchanges, { more: true });
  };

  const copy = async () => {
    if (!answer) return;
    try {
      await navigator.clipboard.writeText(answer);
      setCopied(true);
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard blocked: the text above can still be selected and copied by hand */
    }
  };

  if (!open) {
    return (
      <div className="mt-3">
        <button type="button" className={ivcx(iv.btnQuiet, 'inline-flex items-center gap-2')} onClick={start}>
          <Sparkles className="h-4 w-4" aria-hidden />
          {HELP_TEXT.button}
        </button>
      </div>
    );
  }

  return (
    <section className={ivcx(iv.card, 'mt-3 space-y-3')} aria-label={HELP_TEXT.button}>
      <p className="font-medium">{HELP_TEXT.intro}</p>

      {busy && (
        <p className="text-sm" style={{ color: 'var(--iv-ink-soft)' }} role="status">
          {HELP_TEXT.thinking}
        </p>
      )}

      {!busy && question && (
        <div className="space-y-2">
          <p>{question}</p>
          <div className="flex items-end gap-2">
            <textarea
              className={ivcx(iv.field, 'flex-1')}
              rows={2}
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              aria-label={HELP_TEXT.replyLabel}
              placeholder="Type or speak your reply…"
            />
            <DictateAnswerButton
              value={reply}
              onChange={setReply}
              onStatus={setMicStatus}
              className="mb-1 min-h-[2.75rem] min-w-[2.75rem] shrink-0"
            />
          </div>
          {micStatus && (
            <p className="text-sm" role="status">
              {micStatus}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={iv.btnSecondary} onClick={sendReply} disabled={!reply.trim()}>
              {HELP_TEXT.next}
            </button>
            <button
              type="button"
              className={iv.btnQuiet}
              onClick={() => void call(exchanges, { answerNow: true })}
            >
              {HELP_TEXT.skip}
            </button>
          </div>
        </div>
      )}

      {!busy && answer && (
        <div className="space-y-2">
          <p className="text-sm" style={{ color: 'var(--iv-ink-soft)' }}>
            {HELP_TEXT.ideaHeading}
          </p>
          <p className="whitespace-pre-line select-text" data-testid="help-answer">
            {answer}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={iv.btnSecondary} onClick={() => onUse(answer)}>
              {HELP_TEXT.use}
            </button>
            <button type="button" className={iv.btnQuiet} onClick={() => void copy()}>
              {copied ? HELP_TEXT.copied : HELP_TEXT.copy}
            </button>
            {moreRounds < MAX_MORE_ROUNDS && (
              <button type="button" className={iv.btnQuiet} onClick={tellMeMore}>
                {HELP_TEXT.more}
              </button>
            )}
          </div>
        </div>
      )}

      {!busy && failed && (
        <div className="space-y-2">
          <p className="text-sm" role="status">
            {HELP_TEXT.failed}
          </p>
          {failed.length > 0 && (
            <>
              <p className="text-sm" style={{ color: 'var(--iv-ink-soft)' }}>
                {HELP_TEXT.ideas}
              </p>
              {failed.map((idea) => (
                <RecommendationCard
                  key={idea}
                  label={idea}
                  description="Tap to put this in the box. You can change it before you continue."
                  onSelect={() => onUse(idea)}
                />
              ))}
            </>
          )}
        </div>
      )}
    </section>
  );
}
