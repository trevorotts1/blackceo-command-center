'use client';

/**
 * Host question library screen (F56): /podcast/questions.
 *
 * A signed-in host chooses the Duo question set, records or replaces one
 * question clip, adds captions to a clip, and previews how each question
 * looks on a phone. Every save makes a new version number; new invitations
 * save the current version and guests keep the version they were invited
 * with. Earlier versions can be previewed read only.
 *
 * Get in: Command Center sign in, then /podcast/questions (the Podcast nav
 * item stays highlighted). Leave: Back to Podcast. When the session ends the
 * API answers 401 and this screen says so with a link back to /podcast. When
 * something breaks: Retry on load, Try again style messages on each save.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ChangeEvent } from 'react';
import Link from 'next/link';
import { Loader2 } from 'lucide-react';
import type {
  LibraryQuestionView,
  QuestionLibraryState,
  QuestionSet,
  QuestionSetKey,
  QuestionSetQuestion,
} from '@/lib/podcast/question-library';
import QuestionCard from './QuestionCard';
import PhonePreview from './PhonePreview';

/** The Roundtable set is fixed (never a Duo choice); every other set is a Duo set. */
function isDuoSet(key: QuestionSetKey): boolean {
  return key !== 'roundtable';
}

function toPreviewQuestions(questions: LibraryQuestionView[]): QuestionSetQuestion[] {
  return questions.map((q) => {
    const usable = q.clip?.usable === true;
    return {
      id: q.id,
      text: q.text,
      captions: usable ? q.clip?.captions ?? null : null,
      clipId: usable ? q.clip?.clipId ?? null : null,
      clipUrl: usable ? q.clip?.url ?? null : null,
    };
  });
}

export default function QuestionLibrary() {
  const [state, setState] = useState<QuestionLibraryState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sessionEnded, setSessionEnded] = useState(false);

  const [viewKey, setViewKey] = useState<QuestionSetKey | null>(null);
  const [previewQuestionId, setPreviewQuestionId] = useState<string | null>(null);
  const [versionView, setVersionView] = useState<number | null>(null);
  const [versionSet, setVersionSet] = useState<QuestionSet | null>(null);
  const [versionError, setVersionError] = useState<string | null>(null);

  const [setSaving, setSetSaving] = useState(false);
  const [setError, setSetError] = useState<string | null>(null);
  const [setMessage, setSetMessage] = useState<string | null>(null);
  const [lastVersion, setLastVersion] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch('/api/podcast/questions', { cache: 'no-store' });
      if (res.status === 401) {
        setSessionEnded(true);
        return;
      }
      if (!res.ok) throw new Error('bad status');
      const data = (await res.json()) as QuestionLibraryState;
      setState(data);
      setViewKey((prev) => prev ?? data.selectedSet);
    } catch {
      setLoadError('The question library could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (versionView === null) {
      setVersionSet(null);
      setVersionError(null);
      return;
    }
    let cancelled = false;
    setVersionError(null);
    const query = viewKey ? `?set=${encodeURIComponent(viewKey)}` : '';
    fetch(`/api/podcast/questions/versions/${versionView}${query}`, { cache: 'no-store' })
      .then(async (res) => {
        if (res.status === 401) {
          if (!cancelled) setSessionEnded(true);
          return null;
        }
        const data = (await res.json().catch(() => null)) as
          | { ok?: boolean; questionSet?: QuestionSet; message?: string }
          | null;
        if (!res.ok || !data?.ok || !data.questionSet) {
          throw new Error(data?.message || 'bad version');
        }
        return data.questionSet;
      })
      .then((questionSet) => {
        if (!cancelled && questionSet) setVersionSet(questionSet);
      })
      .catch(() => {
        if (!cancelled) {
          setVersionSet(null);
          setVersionError('That version could not be loaded. Try the current version.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [versionView, viewKey]);

  const sets = state?.sets ?? [];
  const currentSet = sets.find((s) => s.key === viewKey) ?? sets[0] ?? null;
  const currentQuestions = currentSet?.questions ?? [];

  const currentPreviewQuestions = useMemo(
    () => toPreviewQuestions(currentQuestions),
    [currentQuestions]
  );

  const showingEarlier = versionView !== null && versionSet !== null;
  const previewQuestions = showingEarlier && versionSet ? versionSet.questions : currentPreviewQuestions;

  const previewIndex = useMemo(() => {
    if (previewQuestions.length === 0) return 0;
    if (previewQuestionId === null) return 0;
    const idx = previewQuestions.findIndex((q) => q.id === previewQuestionId);
    return idx >= 0 ? idx : 0;
  }, [previewQuestions, previewQuestionId]);

  const versionLabel =
    versionView !== null
      ? `Version ${versionView} (earlier)`
      : state?.currentVersion !== null && state?.currentVersion !== undefined
        ? `Version ${state.currentVersion}`
        : 'Not saved yet';

  const chooseSet = async () => {
    if (!currentSet) return;
    setSetSaving(true);
    setSetError(null);
    setSetMessage(null);
    try {
      const res = await fetch('/api/podcast/questions/sets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ set: currentSet.key }),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; version?: number; message?: string }
        | null;
      if (res.ok && data?.ok && typeof data.version === 'number') {
        setSetMessage(`Saved as version ${data.version}. New invitations save version ${data.version}.`);
        setLastVersion(data.version);
        await load();
        return;
      }
      if (res.status === 401) {
        setSessionEnded(true);
        return;
      }
      setSetError(data?.message || 'The choice could not be saved. Try again.');
    } catch {
      setSetError('We could not reach the server. Check your connection and try again.');
    } finally {
      setSetSaving(false);
    }
  };

  if (sessionEnded) {
    return (
      <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-5 text-base text-amber-900">
        Your session ended. Sign in again to keep working on the question library.{' '}
        <Link href="/podcast" className="font-semibold underline underline-offset-2">
          Go to Podcast
        </Link>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="mt-4 flex items-center gap-2 text-base text-gray-600" role="status">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Loading the question library...
      </div>
    );
  }

  if (loadError || !state) {
    return (
      <div className="mt-4 rounded-2xl border border-red-200 bg-red-50 px-4 py-5 text-sm text-red-700 flex items-center justify-between gap-4">
        <span>{loadError ?? 'The question library could not be loaded.'}</span>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex h-11 items-center rounded-lg border border-red-300 bg-white px-4 text-sm font-medium text-red-700 hover:bg-red-50"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="mt-4 space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Host question library</h1>
          <p className="mt-1 max-w-2xl text-base text-gray-600">
            Record each question once in your own voice and reuse it for every episode. Every save
            makes a new version number. New invitations save the current version; guests always get
            the version they were invited with.
          </p>
        </div>
        <Link
          href="/podcast"
          className="inline-flex h-11 items-center rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50"
        >
          Back to Podcast
        </Link>
      </header>

      <div className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-700">
        {state.currentVersion === null ? (
          <span>Not saved yet. Choosing a Duo question set or saving a clip creates version 1.</span>
        ) : (
          <span>
            Current version: <strong>version {state.currentVersion}</strong>. It is the version new
            invitations save. A guest keeps the version saved on their own invitation.
          </span>
        )}
        {lastVersion !== null ? (
          <span className="ml-2 font-medium text-emerald-700">Saved version {lastVersion}.</span>
        ) : null}
      </div>

      <section aria-label="Question sets">
        <h2 className="text-lg font-semibold text-gray-900">Question sets</h2>
        <p className="mt-1 max-w-2xl text-sm text-gray-600">
          Pick the Duo question set the show uses. Each story style has its own set; the guest picks
          the style in the survey. The Roundtable set is fixed; record a clip for each Roundtable
          question and Roundtable guests hear it.
        </p>
        <div className="mt-3 flex flex-wrap gap-2" role="tablist" aria-label="Question sets">
          {sets.map((s) => {
            const active = currentSet?.key === s.key;
            const chosen = state.selectedSet === s.key;
            return (
              <button
                key={s.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setViewKey(s.key);
                  setPreviewQuestionId(null);
                  setSetError(null);
                  setSetMessage(null);
                }}
                className={`inline-flex h-11 items-center gap-2 rounded-lg border px-4 text-sm font-medium ${
                  active
                    ? 'border-brand-500 bg-brand-50 text-brand-700'
                    : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
                }`}
              >
                {s.label}
                {chosen ? (
                  <span className="rounded-full bg-brand-100 px-2 py-0.5 text-[11px] font-semibold text-brand-700">
                    Duo choice
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {currentSet && isDuoSet(currentSet.key) && state.selectedSet !== currentSet.key ? (
          <div className="mt-3">
            <button
              type="button"
              onClick={() => void chooseSet()}
              disabled={setSaving}
              className="inline-flex h-11 items-center gap-2 rounded-lg bg-brand-600 px-4 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
            >
              {setSaving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
              Use {currentSet.label} as the Duo question set
            </button>
            <p className="mt-1 text-xs text-gray-500">Saving this makes a new version number.</p>
          </div>
        ) : currentSet && isDuoSet(currentSet.key) ? (
          <p className="mt-2 text-xs text-gray-500">
            {currentSet.label} is the Duo choice saved on the current version.
          </p>
        ) : currentSet ? (
          <p className="mt-2 text-xs text-gray-500">
            The Roundtable set is fixed. Record a clip for each question; Roundtable guests hear
            your clip.
          </p>
        ) : null}

        {setError ? (
          <p role="alert" className="mt-2 text-sm text-red-700">
            {setError}
          </p>
        ) : null}
        {setMessage ? (
          <p role="status" className="mt-2 text-sm text-emerald-700">
            {setMessage}
          </p>
        ) : null}
      </section>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section aria-label="Questions">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold text-gray-900">
              {currentSet ? `${currentSet.label} questions` : 'Questions'}
            </h2>
            {state.versions.length > 0 ? (
              <label className="text-sm text-gray-600">
                Preview version
                <select
                  value={versionView === null ? '' : String(versionView)}
                  onChange={(e: ChangeEvent<HTMLSelectElement>) => {
                    const value = e.target.value;
                    setVersionView(value === '' ? null : Number(value));
                  }}
                  className="ml-2 h-11 rounded-lg border border-gray-300 bg-white px-2 text-sm text-gray-800"
                >
                  <option value="">
                    Current{state.currentVersion !== null ? ` (version ${state.currentVersion})` : ''}
                  </option>
                  {state.versions
                    .slice()
                    .reverse()
                    .map((v) => (
                      <option key={v} value={String(v)}>
                        Version {v}
                      </option>
                    ))}
                </select>
              </label>
            ) : null}
          </div>

          {versionView !== null ? (
            <p className="mt-1 text-sm text-gray-600">
              {versionError
                ? `Version ${versionView} could not be loaded.`
                : versionSet
                  ? `Showing version ${versionView} read only, exactly as guests invited with that version see it.`
                  : `Loading version ${versionView}...`}
            </p>
          ) : null}
          {versionError ? (
            <p role="alert" className="mt-2 text-sm text-red-700">
              {versionError}
            </p>
          ) : null}

          <div className="mt-3 space-y-3">
            {currentQuestions.map((q, i) => (
              <QuestionCard
                key={`${currentSet?.key ?? 'set'}-${q.id}`}
                setKey={currentSet?.key ?? 'counter_intuitive'}
                question={q}
                number={i + 1}
                active={!showingEarlier && previewIndex === i}
                onPreview={() => {
                  setPreviewQuestionId(q.id);
                  setVersionView(null);
                }}
                onSaved={(version) => {
                  setLastVersion(version);
                  void load();
                }}
              />
            ))}
          </div>
        </section>

        <aside aria-label="Phone preview" className="self-start lg:sticky lg:top-4">
          <h2 className="text-lg font-semibold text-gray-900">Phone preview</h2>
          <p className="mt-1 text-sm text-gray-600">
            How the guest question screen looks on a phone. Only a clip with captions can play.
          </p>
          <div className="mt-3">
            <PhonePreview
              questions={previewQuestions}
              index={previewIndex}
              setLabel={showingEarlier && versionSet ? versionSet.label : currentSet?.label ?? ''}
              versionLabel={versionLabel}
            />
          </div>
        </aside>
      </div>
    </div>
  );
}
