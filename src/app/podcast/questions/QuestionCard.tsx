'use client';

/**
 * One question in the host question library (F56).
 *
 * Shows the question text, its clip state and the captions editor. A clip
 * without captions is marked as unusable: the server never serves it and the
 * phone preview shows the question text only. Recording or replacing a clip
 * opens ClipRecorder; saving captions posts to the captions route. Every save
 * makes a new version number, which the parent reloads.
 */

import { useEffect, useState } from 'react';
import type { ChangeEvent } from 'react';
import { Loader2, Mic } from 'lucide-react';
import type { LibraryQuestionView, QuestionSetKey } from '@/lib/podcast/question-library';
import ClipRecorder from './ClipRecorder';

interface QuestionCardProps {
  setKey: QuestionSetKey;
  question: LibraryQuestionView;
  number: number;
  active: boolean;
  onPreview: () => void;
  onSaved: (version: number) => void;
}

export default function QuestionCard({
  setKey,
  question,
  number,
  active,
  onPreview,
  onSaved,
}: QuestionCardProps) {
  const clip = question.clip;
  const [recorderOpen, setRecorderOpen] = useState(false);
  const [captionsDraft, setCaptionsDraft] = useState(clip?.captions ?? question.text);
  const [savingCaptions, setSavingCaptions] = useState(false);
  const [captionError, setCaptionError] = useState<string | null>(null);
  const [captionMessage, setCaptionMessage] = useState<string | null>(null);

  const clipId = clip?.clipId ?? null;
  const clipCaptions = clip?.captions ?? null;

  useEffect(() => {
    setCaptionsDraft(clipCaptions ?? question.text);
  }, [clipId, clipCaptions, question.text]);

  useEffect(() => {
    setCaptionError(null);
    setCaptionMessage(null);
  }, [clipId, question.text]);

  const saveCaptions = async () => {
    if (!clip) return;
    const text = captionsDraft.trim();
    if (text.length === 0) {
      setCaptionMessage(null);
      setCaptionError('Type the captions before saving. A clip cannot be used until it has captions.');
      return;
    }
    setSavingCaptions(true);
    setCaptionError(null);
    setCaptionMessage(null);
    try {
      const res = await fetch(`/api/podcast/questions/clips/${clip.clipId}/captions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ captions: text }),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; version?: number; error?: string; message?: string }
        | null;
      if (res.ok && data?.ok && typeof data.version === 'number') {
        setCaptionMessage(`Captions saved as version ${data.version}.`);
        onSaved(data.version);
        return;
      }
      if (res.status === 401) {
        setCaptionError('Your session ended. Sign in again to save the captions.');
      } else {
        setCaptionError(data?.message || 'The captions could not be saved. Try again.');
      }
    } catch {
      setCaptionError('We could not reach the server. Check your connection and try again.');
    } finally {
      setSavingCaptions(false);
    }
  };

  return (
    <article
      className={`rounded-xl border bg-white px-4 py-4 ${
        active ? 'border-brand-400 ring-1 ring-brand-200' : 'border-gray-200'
      }`}
      aria-label={`Question ${number}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">
            Question {number}
          </div>
          <h3 className="mt-1 text-base font-semibold text-gray-900">{question.text}</h3>
        </div>
        <button
          type="button"
          onClick={onPreview}
          className={`inline-flex h-11 items-center rounded-lg border px-3 text-sm font-medium ${
            active
              ? 'border-brand-500 bg-brand-50 text-brand-700'
              : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
          }`}
        >
          {active ? 'In phone preview' : 'Show in phone preview'}
        </button>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
        {!clip ? (
          <span className="inline-flex items-center rounded-full bg-gray-100 px-2.5 py-1 text-xs font-semibold text-gray-600">
            No clip yet
          </span>
        ) : clip.usable ? (
          <span className="inline-flex items-center rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700">
            Clip ready
          </span>
        ) : (
          <span className="inline-flex items-center rounded-full bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-700">
            Needs captions
          </span>
        )}
        <span className="text-gray-600">
          {!clip
            ? 'Guests see the question text only.'
            : clip.usable
              ? 'The host clip plays with its captions.'
              : 'This clip cannot be used until captions are added. Guests see the question text only.'}
        </span>
      </div>

      {clip && clip.usable && clip.url ? (
        <div className="mt-3">
          <audio controls preload="none" src={clip.url} className="w-full" />
          {clip.captions ? <p className="mt-1 text-sm text-gray-600">Captions: {clip.captions}</p> : null}
        </div>
      ) : null}

      {clip ? (
        <div className="mt-3">
          <label htmlFor={`captions-${question.id}`} className="block text-sm font-medium text-gray-700">
            Captions for this clip
          </label>
          <textarea
            id={`captions-${question.id}`}
            value={captionsDraft}
            onChange={(e: ChangeEvent<HTMLTextAreaElement>) => setCaptionsDraft(e.target.value)}
            rows={2}
            className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-base text-gray-900"
          />
          <button
            type="button"
            onClick={() => void saveCaptions()}
            disabled={savingCaptions}
            className="mt-2 inline-flex h-11 items-center gap-2 rounded-lg bg-brand-600 px-4 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
          >
            {savingCaptions ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
            {clip.usable ? 'Save captions' : 'Add captions'}
          </button>
          {captionError ? (
            <p role="alert" className="mt-2 text-sm text-red-700">
              {captionError}
            </p>
          ) : null}
          {captionMessage ? (
            <p role="status" className="mt-2 text-sm text-emerald-700">
              {captionMessage}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="mt-3">
        <button
          type="button"
          onClick={() => setRecorderOpen((open) => !open)}
          className="inline-flex h-11 items-center gap-2 rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50"
        >
          <Mic className="h-4 w-4" aria-hidden="true" />
          {clip ? 'Replace clip' : 'Record clip'}
        </button>
        {recorderOpen ? (
          <ClipRecorder
            setKey={setKey}
            questionId={question.id}
            questionText={question.text}
            replacing={!!clip}
            onSaved={(version) => {
              setRecorderOpen(false);
              onSaved(version);
            }}
            onCancel={() => setRecorderOpen(false)}
          />
        ) : null}
      </div>
    </article>
  );
}
