'use client';

/**
 * Phone preview for the host question library (F56).
 *
 * Shows one question the way the guest question screen (F52 / F34) presents
 * it on a phone: the question text right away, a Play question button only
 * when the host clip has captions, the captions with the clip, and the Say it
 * and Type it choices as plain preview shapes. Nothing here records, saves or
 * sends anything. Read only.
 */

import { useEffect, useRef, useState } from 'react';
import { Play, Square } from 'lucide-react';
import type { QuestionSetQuestion } from '@/lib/podcast/question-library';

interface PhonePreviewProps {
  questions: QuestionSetQuestion[];
  index: number;
  setLabel: string;
  versionLabel: string;
}

export default function PhonePreview({ questions, index, setLabel, versionLabel }: PhonePreviewProps) {
  const total = questions.length;
  const safeIndex = total === 0 ? 0 : Math.min(Math.max(index, 0), total - 1);
  const question = total > 0 ? questions[safeIndex] : null;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);

  const questionId = question?.id ?? null;
  const clipUrl = question?.clipUrl ?? null;
  const captions = question?.captions ?? null;

  useEffect(() => {
    setPlaying(false);
  }, [questionId, clipUrl]);

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el) return;
    if (playing) {
      el.pause();
      return;
    }
    void el.play();
  };

  return (
    <div className="mx-auto w-[340px] max-w-full">
      <div className="overflow-hidden rounded-[2.25rem] border-[10px] border-gray-900 bg-white shadow-xl">
        <div className="flex items-center justify-between bg-gray-900 px-4 py-1.5 text-[10px] font-medium text-white">
          <span>9:41</span>
          <span>Phone preview</span>
          <span className="truncate pl-2">{setLabel}</span>
        </div>
        <div className="space-y-4 px-4 py-5">
          <div className="flex items-center justify-between text-xs text-gray-500">
            <span>{total > 0 ? `Question ${safeIndex + 1} of ${total}` : 'No question'}</span>
            <span>{versionLabel}</span>
          </div>

          {question ? (
            <>
              <p className="text-base font-semibold leading-snug text-gray-900">{question.text}</p>

              {clipUrl ? (
                <div className="rounded-xl border border-gray-200 bg-gray-50 p-3">
                  <button
                    type="button"
                    onClick={togglePlay}
                    className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-gray-900 px-4 text-sm font-semibold text-white hover:bg-gray-800"
                  >
                    {playing ? (
                      <Square className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Play className="h-4 w-4" aria-hidden="true" />
                    )}
                    {playing ? 'Stop' : 'Play question'}
                  </button>
                  {captions && playing ? (
                    <p className="mt-3 text-sm leading-relaxed text-gray-700" aria-live="polite">
                      {captions}
                    </p>
                  ) : null}
                  {captions && !playing ? (
                    <p className="mt-3 text-xs text-gray-500">Captions: {captions}</p>
                  ) : null}
                </div>
              ) : (
                <p className="rounded-xl border border-dashed border-gray-300 bg-gray-50 p-3 text-sm text-gray-600">
                  No usable host clip for this question yet. The guest sees the question text only.
                </p>
              )}

              <div className="grid grid-cols-2 gap-2" aria-hidden="true">
                <span className="inline-flex h-11 items-center justify-center rounded-lg border border-gray-300 text-sm font-medium text-gray-500">
                  Say it
                </span>
                <span className="inline-flex h-11 items-center justify-center rounded-lg border border-gray-300 text-sm font-medium text-gray-500">
                  Type it
                </span>
              </div>
              <div className="flex items-center justify-between text-xs text-gray-400">
                <span>Back</span>
                <span>Then: record your voice</span>
              </div>
            </>
          ) : (
            <p className="text-sm text-gray-600">No question in this set.</p>
          )}
        </div>
      </div>

      <audio
        ref={audioRef}
        src={clipUrl ?? undefined}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        preload="none"
        className="hidden"
      />
      <p className="mt-2 text-center text-xs text-gray-500">
        Preview of the guest question screen, {versionLabel.toLowerCase()}.
      </p>
    </div>
  );
}
