'use client';

/**
 * Say it: records the spoken answer (2 minutes at most) and turns it into text
 * the same way the interview feature does, through the same voice door. The
 * text lands in the guest's answer box so they can fix names and wrong words
 * before saving. Audio only: the guest's own camera is never needed, and the
 * recording is never kept here.
 *
 * Every failure shows a plain sentence through onStatus (never silence, never
 * raw error text) and typing always keeps working.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, Square, Loader2 } from 'lucide-react';
import { reportMicRefused } from '@/lib/guest/mic-refused';

export const SAY_IT_MESSAGES = {
  idle: 'Say it',
  recording: 'Listening... tap to stop',
  working: 'Turning your words into text...',
  permission:
    'We cannot hear you yet. Allow the microphone in your browser, then tap Say it again. You can also type your answer.',
  noMic: 'We cannot find a microphone here. You can type your answer instead.',
  unavailable: 'Saying it is not working right now. Please type your answer.',
  noSpeech: 'We did not catch that. Tap Say it and try again, or type your answer.',
  tooLong: 'That was a little long. Keep it under 2 minutes, or type your answer.',
} as const;

/** SPEC section 3 fallback: a spoken answer is 2 minutes at most. The transcribe route's GET returns the engine's voice-rules.json value. */
export const MAX_RECORDING_MS = 2 * 60 * 1000;

type MicState = 'idle' | 'recording' | 'working';

export interface SayItButtonProps {
  /** Receives the words that were heard. */
  onText: (text: string) => void;
  /** A plain sentence to show under the buttons, or null to clear it. */
  onStatus?: (message: string | null) => void;
  disabled?: boolean;
}

function messageForError(code: unknown): string {
  if (code === 'no_speech') return SAY_IT_MESSAGES.noSpeech;
  if (code === 'too_long') return SAY_IT_MESSAGES.tooLong;
  return SAY_IT_MESSAGES.unavailable;
}

export default function SayItButton({ onText, onStatus, disabled = false }: SayItButtonProps) {
  const [state, setState] = useState<MicState>('idle');
  const [maxRecordingMs, setMaxRecordingMs] = useState(MAX_RECORDING_MS);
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
    // The spoken answer length comes from the engine's voice-rules.json; keep
    // MAX_RECORDING_MS when the box has no rule or the call fails.
    fetch('/api/guest/answers/transcribe', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ok?: boolean; maxSeconds?: unknown } | null) => {
        const seconds = data?.ok === true && typeof data.maxSeconds === 'number' ? data.maxSeconds : 0;
        if (mountedRef.current && Number.isFinite(seconds) && seconds > 0) {
          setMaxRecordingMs(seconds * 1000);
        }
      })
      .catch(() => {
        /* keep MAX_RECORDING_MS */
      });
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
        status(SAY_IT_MESSAGES.noSpeech);
        return;
      }
      setState('working');
      status(SAY_IT_MESSAGES.working);
      let message: string | null = SAY_IT_MESSAGES.unavailable;
      try {
        const form = new FormData();
        const ext = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
        form.append('audio', blob, `answer.${ext}`);
        const res = await fetch('/api/guest/answers/transcribe', { method: 'POST', body: form });
        const data = (await res.json().catch(() => null)) as { ok?: boolean; text?: unknown; error?: unknown } | null;
        if (res.ok && data?.ok && typeof data.text === 'string' && data.text.trim()) {
          if (mountedRef.current) onText(data.text.trim());
          message = null;
        } else {
          message = messageForError(data?.error);
        }
      } catch {
        message = SAY_IT_MESSAGES.unavailable;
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
      status(SAY_IT_MESSAGES.noMic);
      return;
    }
    let stream: MediaStream;
    try {
      // Audio only: the guest's camera is never needed.
      stream = await media.getUserMedia({ audio: true });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      const refused = name === 'NotAllowedError' || name === 'SecurityError';
      // The help below stays the same whether or not the report goes through.
      if (refused) reportMicRefused('answer');
      status(refused ? SAY_IT_MESSAGES.permission : SAY_IT_MESSAGES.noMic);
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
      status(SAY_IT_MESSAGES.noMic);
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
    }, maxRecordingMs);
    setState('recording');
    status(SAY_IT_MESSAGES.recording);
  }, [releaseMic, status, upload, maxRecordingMs]);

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

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={disabled || isWorking}
      aria-pressed={isRecording}
      className={`inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border px-4 py-2 text-base font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-50 ${
        isRecording
          ? 'border-red-300 bg-red-50 text-red-700 hover:bg-red-100'
          : 'border-gray-300 bg-white text-gray-800 hover:bg-gray-50'
      }`}
    >
      {isWorking ? (
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      ) : isRecording ? (
        <Square className="h-4 w-4" aria-hidden="true" />
      ) : (
        <Mic className="h-4 w-4" aria-hidden="true" />
      )}
      {isRecording ? 'Stop saying it' : isWorking ? SAY_IT_MESSAGES.working : SAY_IT_MESSAGES.idle}
    </button>
  );
}
