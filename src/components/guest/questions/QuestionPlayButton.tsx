'use client';

/**
 * Play question: plays a short clip of the host asking the question, with
 * captions, and never blocks the guest.
 *
 * If the clip does not start within a few seconds or fails to load, the screen
 * says so in plain words and the guest goes on with Say it or Type it. The
 * guest's own camera is never used here; this is audio only.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Play, Square } from 'lucide-react';

const SLOW_LOAD_MS = 4000;

export interface QuestionPlayButtonProps {
  clipUrl: string | null;
  captions: string;
  disabled?: boolean;
}

type PlayState = 'idle' | 'loading' | 'playing';

export default function QuestionPlayButton({ clipUrl, captions, disabled = false }: QuestionPlayButtonProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const slowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const [state, setState] = useState<PlayState>('idle');
  const [note, setNote] = useState<string | null>(null);

  const clearSlowTimer = useCallback(() => {
    if (slowTimerRef.current) clearTimeout(slowTimerRef.current);
    slowTimerRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearSlowTimer();
      const audio = audioRef.current;
      audioRef.current = null;
      if (audio) {
        audio.onplaying = null;
        audio.onended = null;
        audio.onerror = null;
        try {
          audio.pause();
        } catch {
          /* already stopped */
        }
      }
    };
  }, [clearSlowTimer]);

  const stop = useCallback(() => {
    clearSlowTimer();
    const audio = audioRef.current;
    if (audio) {
      try {
        audio.pause();
        audio.currentTime = 0;
      } catch {
        /* already stopped */
      }
    }
    setState('idle');
  }, [clearSlowTimer]);

  const play = useCallback(async () => {
    if (!clipUrl) {
      setState('idle');
      setNote('There is no host clip for this question yet. Read the question above and go on with Say it or Type it.');
      return;
    }
    let audio = audioRef.current;
    if (!audio) {
      audio = new Audio();
      audio.preload = 'auto';
      audioRef.current = audio;
    }
    if (audio.src !== clipUrl) audio.src = clipUrl;
    setNote(null);
    setState('loading');
    clearSlowTimer();
    slowTimerRef.current = setTimeout(() => {
      if (mountedRef.current && audioRef.current && audioRef.current.paused) {
        setNote('The clip is still loading. You can go on without it and use Say it or Type it.');
      }
    }, SLOW_LOAD_MS);
    audio.onplaying = () => {
      if (!mountedRef.current) return;
      clearSlowTimer();
      setNote(null);
      setState('playing');
    };
    audio.onended = () => {
      if (!mountedRef.current) return;
      clearSlowTimer();
      setState('idle');
    };
    audio.onerror = () => {
      if (!mountedRef.current) return;
      clearSlowTimer();
      setState('idle');
      setNote('The clip did not load. You can go on without it and use Say it or Type it.');
    };
    try {
      await audio.play();
    } catch {
      if (!mountedRef.current) return;
      clearSlowTimer();
      setState('idle');
      setNote('The clip did not start. You can go on without it and use Say it or Type it.');
    }
  }, [clipUrl, clearSlowTimer]);

  const handleClick = () => {
    if (state === 'playing' || state === 'loading') {
      stop();
      return;
    }
    void play();
  };

  const isActive = state === 'playing' || state === 'loading';

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        onClick={handleClick}
        disabled={disabled}
        aria-pressed={isActive}
        className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-gray-300 bg-white px-4 py-2 text-base font-medium text-gray-800 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-50"
      >
        {isActive ? <Square className="h-4 w-4" aria-hidden="true" /> : <Play className="h-4 w-4" aria-hidden="true" />}
        {isActive ? 'Stop the question' : 'Play question'}
      </button>
      {(state === 'playing' || state === 'loading') && (
        <p
          aria-live="polite"
          className="rounded-lg bg-gray-100 px-3 py-2 text-base text-gray-800"
        >
          <span className="font-semibold">Captions: </span>
          {captions}
        </p>
      )}
      {note && (
        <p role="status" className="text-base text-amber-800">
          {note}
        </p>
      )}
    </div>
  );
}
