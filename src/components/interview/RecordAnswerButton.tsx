'use client';

/**
 * RecordAnswerButton — the interview mic.
 *
 * Tap to start, tap to stop. The browser records the answer (MediaRecorder:
 * Chrome gives WebM, Safari gives MP4) and posts it to this box's own
 * POST /api/interview/transcribe, which turns it into text on the server. The
 * text is handed to `onText`; it only ever lands in the answer box. Nothing is
 * submitted here: the owner still edits and presses Continue.
 *
 * Every failure shows a plain sentence through `onStatus` (never silence, never
 * raw error text) and typing always keeps working.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, Square, Loader2 } from 'lucide-react';

export const MIC_MESSAGES = {
  idle: 'Tap to talk',
  recording: 'Listening... tap to stop',
  working: 'Turning your words into text...',
  permission:
    'We can\'t hear you yet. Click "Allow" when your browser asks to use the microphone, then tap the mic again. You can also just type.',
  noMic: "We can't find a microphone here. Open this page in Chrome or Safari, or just type your answer.",
  unavailable: "Talking isn't working right now. Please type your answer.",
  noSpeech: "We didn't catch that. Tap the mic and try again, or type your answer.",
  tooLong: 'That was a little long. Try a shorter answer, or type it.',
} as const;

/** Stop on our own well before the 8 MiB limit. */
const MAX_RECORDING_MS = 3 * 60 * 1000;

type MicState = 'idle' | 'recording' | 'working';

export interface RecordAnswerButtonProps {
  /** Receives the words that were heard. */
  onText: (text: string) => void;
  /** A plain sentence to show under the box, or null to clear it. */
  onStatus?: (message: string | null) => void;
  disabled?: boolean;
  className?: string;
}

function messageForError(code: unknown): string {
  if (code === 'no_speech') return MIC_MESSAGES.noSpeech;
  if (code === 'too_long') return MIC_MESSAGES.tooLong;
  return MIC_MESSAGES.unavailable;
}

export default function RecordAnswerButton({
  onText,
  onStatus,
  disabled = false,
  className = '',
}: RecordAnswerButtonProps) {
  const [state, setState] = useState<MicState>('idle');
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const status = useCallback((m: string | null) => onStatus?.(m), [onStatus]);

  const releaseMic = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const rec = recorderRef.current;
      recorderRef.current = null;
      if (rec && rec.state !== 'inactive') {
        rec.onstop = null;
        try {
          rec.stop();
        } catch {
          /* already stopped */
        }
      }
      releaseMic();
    };
  }, [releaseMic]);

  const upload = useCallback(
    async (blob: Blob) => {
      if (blob.size === 0) {
        setState('idle');
        status(MIC_MESSAGES.noSpeech);
        return;
      }
      setState('working');
      status(MIC_MESSAGES.working);
      let message: string | null = MIC_MESSAGES.unavailable;
      try {
        const form = new FormData();
        const ext = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
        form.append('audio', blob, `answer.${ext}`);
        const res = await fetch('/api/interview/transcribe', { method: 'POST', body: form });
        const data = (await res.json().catch(() => null)) as { ok?: boolean; text?: unknown; error?: unknown } | null;
        if (res.ok && data?.ok && typeof data.text === 'string' && data.text.trim()) {
          if (mountedRef.current) onText(data.text.trim());
          message = null;
        } else {
          message = messageForError(data?.error);
        }
      } catch {
        message = MIC_MESSAGES.unavailable;
      }
      if (!mountedRef.current) return;
      setState('idle');
      status(message);
    },
    [onText, status],
  );

  const start = useCallback(async () => {
    const media = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!media?.getUserMedia || typeof MediaRecorder === 'undefined') {
      status(MIC_MESSAGES.noMic);
      return;
    }
    let stream: MediaStream;
    try {
      stream = await media.getUserMedia({ audio: true });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      status(name === 'NotAllowedError' || name === 'SecurityError' ? MIC_MESSAGES.permission : MIC_MESSAGES.noMic);
      return;
    }
    if (!mountedRef.current) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream);
    } catch {
      stream.getTracks().forEach((t) => t.stop());
      status(MIC_MESSAGES.noMic);
      return;
    }
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = () => {
      recorderRef.current = null;
      releaseMic();
      void upload(new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type || 'audio/webm' }));
    };
    streamRef.current = stream;
    recorderRef.current = recorder;
    recorder.start();
    timerRef.current = setTimeout(() => {
      if (recorder.state !== 'inactive') recorder.stop();
    }, MAX_RECORDING_MS);
    setState('recording');
    status(MIC_MESSAGES.recording);
  }, [releaseMic, status, upload]);

  const handleClick = () => {
    if (state === 'working') return;
    if (state === 'recording') {
      const rec = recorderRef.current;
      if (rec && rec.state !== 'inactive') rec.stop();
      return;
    }
    status(null);
    void start();
  };

  const isRecording = state === 'recording';
  const isWorking = state === 'working';
  const label = isRecording ? 'Stop talking' : isWorking ? MIC_MESSAGES.working : MIC_MESSAGES.idle;

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={disabled || isWorking}
      aria-label={label}
      aria-pressed={isRecording}
      title={label}
      className={`
        inline-flex items-center justify-center w-8 h-8 rounded-lg border transition-all focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-indigo-500
        ${isRecording
          ? 'border-red-300 bg-red-50 text-red-600 hover:bg-red-100 animate-pulse shadow-sm shadow-red-100'
          : isWorking
          ? 'border-indigo-200 bg-indigo-50 text-indigo-400 cursor-wait'
          : 'border-gray-200 bg-white text-gray-500 hover:bg-gray-50 hover:text-gray-700 hover:border-gray-300'}
        disabled:opacity-40 disabled:cursor-not-allowed
        ${className}
      `}
    >
      {isWorking ? (
        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
      ) : isRecording ? (
        <Square className="w-4 h-4" aria-hidden="true" />
      ) : (
        <Mic className="w-4 h-4" aria-hidden="true" />
      )}
    </button>
  );
}
