'use client';

/**
 * Record or replace one question clip (F56).
 *
 * Records the host asking one question with MediaRecorder, lets the host
 * listen back, type captions, and upload the clip. The upload posts to
 * /api/podcast/questions/clips. Captions are optional at upload time, but a
 * clip without captions is stored pending and cannot be used until captions
 * are added on the question card. A failed upload keeps the recording in
 * memory so Try again resends the same take.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { Loader2, Mic, Square, Upload } from 'lucide-react';
import type { QuestionSetKey } from '@/lib/podcast/question-library';

export const CLIP_MIC_MESSAGES = {
  permission:
    'We cannot hear you yet. Allow the microphone in your browser, then try again.',
  noMic: 'We cannot find a microphone here. Open this page in Chrome or Safari.',
  unavailable: 'Recording is not available right now. Try again.',
} as const;

/** Stop on our own well under the 50 MB clip cap. */
const MAX_RECORDING_MS = 5 * 60 * 1000;

export type Stage = 'idle' | 'recording' | 'recorded' | 'uploading';

/** The recorded take, captions and Save button stay visible while it uploads. */
export function clipReviewVisible(stage: Stage): boolean {
  return stage === 'recorded' || stage === 'uploading';
}

interface ClipRecorderProps {
  setKey: QuestionSetKey;
  questionId: string;
  questionText: string;
  replacing: boolean;
  onSaved: (version: number) => void;
  onCancel: () => void;
}

function extensionForBlob(type: string): string {
  const lower = type.toLowerCase();
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) return 'm4a';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('wav')) return 'wav';
  return 'webm';
}

export default function ClipRecorder({
  setKey,
  questionId,
  questionText,
  replacing,
  onSaved,
  onCancel,
}: ClipRecorderProps) {
  const [stage, setStage] = useState<Stage>('idle');
  const [blob, setBlob] = useState<Blob | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [captions, setCaptions] = useState(questionText);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const stopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const mountedRef = useRef(true);

  const releaseMic = useCallback(() => {
    if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
    stopTimerRef.current = null;
    if (tickRef.current) clearInterval(tickRef.current);
    tickRef.current = null;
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

  useEffect(() => {
    if (!blob) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);

  const stopRecording = useCallback(() => {
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') rec.stop();
  }, []);

  const startRecording = useCallback(async () => {
    setError(null);
    const media = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!media?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError(CLIP_MIC_MESSAGES.noMic);
      return;
    }
    let stream: MediaStream;
    try {
      stream = await media.getUserMedia({ audio: true });
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      setError(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? CLIP_MIC_MESSAGES.permission
          : CLIP_MIC_MESSAGES.noMic
      );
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
      setError(CLIP_MIC_MESSAGES.noMic);
      return;
    }
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = () => {
      recorderRef.current = null;
      releaseMic();
      if (!mountedRef.current) return;
      const recorded = new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type || 'audio/webm' });
      if (recorded.size === 0) {
        setError('The recording was empty. Record the question again.');
        setStage('idle');
        return;
      }
      setBlob(recorded);
      setStage('recorded');
    };
    streamRef.current = stream;
    recorderRef.current = recorder;
    setBlob(null);
    setSeconds(0);
    try {
      recorder.start();
    } catch {
      releaseMic();
      setError(CLIP_MIC_MESSAGES.unavailable);
      return;
    }
    setStage('recording');
    tickRef.current = setInterval(() => setSeconds((s) => s + 1), 1000);
    stopTimerRef.current = setTimeout(() => {
      const rec = recorderRef.current;
      if (rec && rec.state !== 'inactive') rec.stop();
    }, MAX_RECORDING_MS);
  }, [releaseMic]);

  const upload = useCallback(async () => {
    if (!blob) return;
    setStage('uploading');
    setError(null);
    const form = new FormData();
    form.append('set', setKey);
    form.append('question_id', questionId);
    form.append('audio', blob, `question.${extensionForBlob(blob.type)}`);
    const trimmed = captions.trim();
    if (trimmed.length > 0) form.append('captions', trimmed);
    try {
      const res = await fetch('/api/podcast/questions/clips', { method: 'POST', body: form });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; version?: number; error?: string; message?: string }
        | null;
      if (res.ok && data?.ok && typeof data.version === 'number') {
        if (mountedRef.current) onSaved(data.version);
        return;
      }
      if (res.status === 401) {
        setError('Your session ended. Sign in again, then upload the clip.');
      } else {
        setError(data?.message || 'The clip could not be saved. Try again.');
      }
      if (mountedRef.current) setStage('recorded');
    } catch {
      if (mountedRef.current) {
        setError('We could not reach the server. Check your connection and try again.');
        setStage('recorded');
      }
    }
  }, [blob, captions, onSaved, questionId, setKey]);

  const recording = stage === 'recording';
  const uploading = stage === 'uploading';

  return (
    <div className="mt-3 rounded-xl border border-gray-200 bg-gray-50 p-4">
      <div className="text-sm font-semibold text-gray-900">
        {replacing ? 'Replace this question clip' : 'Record this question clip'}
      </div>
      <p className="mt-1 text-sm text-gray-600">
        Read the question as you want the guest to hear it. A clip without captions cannot be used.
      </p>

      {stage === 'idle' ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void startRecording()}
            className="inline-flex h-11 items-center gap-2 rounded-lg bg-brand-600 px-4 text-sm font-semibold text-white hover:bg-brand-700"
          >
            <Mic className="h-4 w-4" aria-hidden="true" />
            Start recording
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="inline-flex h-11 items-center rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50"
          >
            Cancel
          </button>
        </div>
      ) : null}

      {recording ? (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={stopRecording}
            className="inline-flex h-11 items-center gap-2 rounded-lg bg-red-600 px-4 text-sm font-semibold text-white hover:bg-red-700"
          >
            <Square className="h-4 w-4" aria-hidden="true" />
            Stop recording
          </button>
          <span className="font-mono text-sm text-gray-700" aria-live="polite">
            {seconds}s
          </span>
        </div>
      ) : null}

      {clipReviewVisible(stage) ? (
        <div className="mt-3 space-y-3">
          {previewUrl ? <audio controls src={previewUrl} className="w-full" /> : null}
          <div>
            <label htmlFor="clip-captions" className="block text-sm font-medium text-gray-700">
              Captions for this clip
            </label>
            <textarea
              id="clip-captions"
              value={captions}
              onChange={(e: ChangeEvent<HTMLTextAreaElement>) => setCaptions(e.target.value)}
              rows={2}
              className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-base text-gray-900"
            />
            <p className="mt-1 text-xs text-gray-500">
              Leave the captions empty and the clip is saved but cannot be used until captions are added.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void upload()}
              disabled={uploading}
              className="inline-flex h-11 items-center gap-2 rounded-lg bg-brand-600 px-4 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
            >
              {uploading ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Upload className="h-4 w-4" aria-hidden="true" />
              )}
              {uploading ? 'Saving...' : 'Save clip'}
            </button>
            <button
              type="button"
              onClick={() => {
                setBlob(null);
                setSeconds(0);
                setStage('idle');
                setError(null);
              }}
              disabled={uploading}
              className="inline-flex h-11 items-center rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60"
            >
              Record again
            </button>
            <button
              type="button"
              onClick={onCancel}
              disabled={uploading}
              className="inline-flex h-11 items-center rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="mt-3 text-sm text-red-700">
          {error}
        </p>
      ) : null}
    </div>
  );
}
