'use client';

/**
 * DramaRunCard - the one card of a Drama Studio run (U23): how far it is, the pictures and clips
 * as they land, a red "Needs you" with the buttons, the money, a problem in three plain parts, and
 * the links. What it shows comes from the engine through GET /api/ad-campaigns/<run>; the card
 * itself decides nothing. The engine moves it, so it cannot be dragged.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunCard, RunCardDecision } from '@/lib/ad-campaigns';
import type { Task } from '@/lib/types';
import { mediaKindOf } from '../DeliverablesList';
import { RUN_COLUMNS, runColumnIndex, runColumnOf } from './run-columns';

const THUMBNAILS = 8; // the newest ones; every file is in the card's own Deliverables list

const NOT_SAVED = 'We could not save your answer. Please try again.';

const dollars = (n: number): string => `$${n.toFixed(2)}`;
const fileUrl = (path: string): string => `/api/files/preview?path=${encodeURIComponent(path)}`;

export function DramaRunCard({ task, onOpen }: { task: Task; onOpen: () => void }) {
  const [card, setCard] = useState<RunCard | null>(null);
  const [told, setTold] = useState<{ id: string; say: string } | null>(null);
  const [sending, setSending] = useState(false);
  const turn = useRef(0);
  const run = encodeURIComponent(task.campaign_id ?? '');

  /** Only the newest answer of the server is shown: a slow older one never brings buttons back. */
  const show = useCallback(async (asked: Promise<Response>) => {
    const mine = ++turn.current;
    const body = await (await asked).json();
    const next: RunCard | undefined = body.run_card ?? body.campaign?.run_card;
    if (next && mine === turn.current) setCard(next);
    return body as { say?: string };
  }, []);

  // The store hands over a new task object on every change of the card, and on every reload.
  useEffect(() => {
    show(fetch(`/api/ad-campaigns/${run}`, { cache: 'no-store' })).catch(() => { /* the next change asks again */ });
  }, [task, run, show]);

  const press = async (decision_id: string, answer: string, change_words?: string) => {
    setSending(true);
    try {
      const body = await show(
        fetch(`/api/ad-campaigns/${run}/decision`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision_id, answer, change_words }),
        }),
      );
      setTold({ id: decision_id, say: body.say ?? NOT_SAVED });
    } catch {
      setTold({ id: decision_id, say: NOT_SAVED });
    } finally {
      setSending(false);
    }
  };

  const column = runColumnIndex(runColumnOf(task));
  const files = card?.files ?? [];
  const pictures = files.filter((f) => ['image', 'video'].includes(mediaKindOf(f) ?? '')).slice(-THUMBNAILS);
  const links = files.filter((f) => f.deliverable_type === 'url');
  const needsYou = card?.decisions.some((d) => d.closing === null);

  return (
    <article data-testid="drama-run-card" className="bg-white rounded-xl border border-gray-100 p-4 w-full shadow-sm text-sm text-gray-700 space-y-3">
      <div>
        <div className="flex items-start justify-between gap-2">
          <h3 className="text-base font-semibold text-gray-900 leading-snug min-w-0">
            <button type="button" onClick={onOpen} className="text-left hover:underline">{task.title}</button>
          </h3>
          {needsYou && (
            <span data-testid="needs-you" className="shrink-0 rounded-full bg-red-600 px-2 py-0.5 text-xs font-bold text-white">Needs you</span>
          )}
        </div>
        <p className="mt-1 text-xs text-gray-500">
          {RUN_COLUMNS[column]?.title} (step {column + 1} of {RUN_COLUMNS.length})
        </p>
      </div>

      {card && card.total > 0 && (
        <div>
          <p className="font-medium text-gray-900">{card.done} of {card.total} parts</p>
          <progress className="w-full h-2 accent-emerald-600" value={card.done} max={card.total} aria-label="Parts done" />
          <dl className="mt-1 text-xs">
            {card.steps.map((step) => (
              <div key={step.name} className="flex justify-between gap-2">
                <dt className="text-gray-500">{step.name}</dt>
                <dd className="text-right">{step.says}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {card?.why ? (
        <ThreeParts parts={[card.why.what_went_wrong, card.why.what_to_do, card.why.back_on_track]} />
      ) : (
        card?.next && <p>{card.next}</p>
      )}

      {pictures.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {pictures.map((f) => (
            <li key={f.path}>
              <a href={fileUrl(f.path!)} target="_blank" rel="noopener noreferrer" title={f.title}>
                {mediaKindOf(f) === 'video' ? (
                  <video src={fileUrl(f.path!)} preload="metadata" muted aria-label={f.title} className="h-12 w-12 rounded object-cover" />
                ) : (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={fileUrl(f.path!)} alt={f.title} loading="lazy" className="h-12 w-12 rounded object-cover" />
                )}
              </a>
            </li>
          ))}
        </ul>
      )}

      {card?.decisions.map((d) => (
        <Decision key={d.id} decision={d} busy={sending} told={told?.id === d.id ? told.say : ''}
          onPress={(answer, words) => void press(d.id, answer, words)} />
      ))}

      {typeof card?.spent_usd === 'number' && (
        <p className="text-xs">
          {dollars(card.spent_usd)}{typeof card.spend_limit_usd === 'number' && ` of ${dollars(card.spend_limit_usd)}`} spent
        </p>
      )}

      {links.length > 0 && (
        <ul className="space-y-1">
          {links.map((f) => (
            <li key={f.path}>
              <a href={f.path} target="_blank" rel="noopener noreferrer" className="font-semibold text-brand-700 hover:underline break-words">{f.title}</a>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

function ThreeParts({ parts }: { parts: string[] }) {
  return (
    <dl data-testid="three-parts" className="rounded-lg border border-amber-200 bg-amber-50 p-2 space-y-1">
      {['What went wrong', 'What to do', 'Getting back on track'].map((label, i) => (
        <div key={label}>
          <dt className="inline font-semibold">{label}: </dt>
          <dd className="inline">{parts[i]}</dd>
        </div>
      ))}
    </dl>
  );
}

function Decision({ decision: d, busy, told, onPress }: {
  decision: RunCardDecision;
  busy: boolean;
  /** What the server said to the last press on this question. */
  told: string;
  onPress: (answer: string, words?: string) => void;
}) {
  const [changing, setChanging] = useState<string | null>(null);
  const [words, setWords] = useState('');

  if (d.closing) {
    // An answer from another place can still win: then `told` no longer fits, and `closing` is right.
    return (
      <p role="status" className="text-xs text-gray-500">
        {d.ask} <span className="font-medium text-gray-700">{told.includes(d.closing) ? told : d.closing}</span>
      </p>
    );
  }
  return (
    <section data-testid={`decision-${d.id}`} className="rounded-lg border border-red-200 bg-red-50 p-3 space-y-2">
      {d.ask !== d.parts?.[0] && <p className="font-medium text-gray-900">{d.ask}</p>}
      {d.parts && <ThreeParts parts={d.parts} />}
      {d.options.filter((o) => o.note).map((o) => <p key={o.label} className="text-xs">{o.label}: {o.note}</p>)}
      <div className="flex flex-wrap gap-2">
        {d.options.map((o) => (
          <button
            key={o.label}
            type="button"
            disabled={busy}
            onClick={() => (/\bchange\b/i.test(o.label) ? setChanging(o.label) : onPress(o.label))}
            className="min-h-11 rounded-lg border border-red-300 bg-white px-3 text-xs font-semibold text-gray-900 hover:bg-red-100 disabled:opacity-50"
          >
            {o.label}{o.label === d.recommended && ' (recommended)'}
          </button>
        ))}
      </div>
      {changing && (
        <form
          onSubmit={(e) => { e.preventDefault(); onPress(changing, words); }}
          className="space-y-2"
        >
          <label className="block text-xs font-medium">
            What should we change? Tell us in your own words.
            <textarea value={words} onChange={(e) => setWords(e.target.value)} required maxLength={2000} rows={2}
              className="mt-1 w-full rounded border border-gray-300 bg-white p-2 text-sm" />
          </label>
          <button type="submit" disabled={busy} className="min-h-11 rounded-lg bg-red-600 px-3 text-xs font-semibold text-white disabled:opacity-50">Send</button>
        </form>
      )}
      <p role="status" className="text-xs font-medium text-red-800 empty:hidden">{told}</p>
    </section>
  );
}
