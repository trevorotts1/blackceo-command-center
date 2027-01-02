'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { reportMicRefused } from '@/lib/guest/mic-refused';

export type VoiceSampleState = 'none' | 'uploaded' | 'ready' | 'failed' | 'expired' | 'deleted';

export interface VoiceRecorderProps {
  initialSampleState: VoiceSampleState;
  pagePath: string;
  receiptPath: string;
  consentLabel: string;
  quietMessage: string;
  goalMinSeconds: number;
  goalMaxSeconds: number;
  minUsableSeconds: number;
  maxRecordSeconds: number;
}

export type Phase =
  | 'idle'
  | 'recording'
  | 'review'
  | 'uploading'
  | 'saving'
  | 'finishing'
  | 'saved'
  | 'finish_failed'
  | 'upload_failed'
  | 'engine_failed';

const PRIMARY_BUTTON =
  'inline-flex items-center justify-center rounded-lg px-5 text-base font-bold text-white ' +
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-900 focus-visible:ring-offset-2 ' +
  'disabled:opacity-50';

const SECONDARY_BUTTON =
  'inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white px-5 text-base font-semibold text-gray-900 ' +
  'hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-900 focus-visible:ring-offset-2 ' +
  'disabled:opacity-50';

const PRIMARY_STYLE = { minHeight: 44, backgroundColor: 'var(--guest-primary, #43A047)' } as const;
const SECONDARY_STYLE = { minHeight: 44 } as const;

const POLL_INTERVAL_MS = 3000;
const SLOW_POLL_INTERVAL_MS = 20000;
const SAVING_WAIT_MS = 180000;
const FINISH_TIMEOUT_MS = 10000;

/** True once the wait for the engine has passed: the page offers Retry upload. */
export function savingWaitOver(waitedMs: number): boolean {
  return waitedMs >= SAVING_WAIT_MS;
}

/** Past the wait the page keeps checking for a slow save at a gentle pace. */
export function savingPollDelayMs(waitedMs: number): number {
  return savingWaitOver(waitedMs) ? SLOW_POLL_INTERVAL_MS : POLL_INTERVAL_MS;
}

/** Retry upload stays on the saving screen once the wait is over. */
export function shouldOfferRetryUpload(phase: Phase, savingLong: boolean): boolean {
  return phase === 'saving' && savingLong;
}

/** The finish door answered: only its own confirmation counts as finished. */
export function finishConfirmed(
  resOk: boolean,
  body: { ok?: unknown; finished?: unknown } | null,
): boolean {
  return resOk && body?.ok === true && body?.finished === true;
}

export type RetryUploadAction = 'upload' | 'record';

/** With the take still in memory Retry sends it again; otherwise the guest records again. */
export function retryUploadAction(hasClip: boolean): RetryUploadAction {
  return hasClip ? 'upload' : 'record';
}

function formatSeconds(total: number): string {
  const s = Math.max(0, Math.round(total));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem < 10 ? '0' : ''}${rem}`;
}

/**
 * The voice sample recorder (F24).
 *
 * Records with MediaRecorder (the same browser recorder the interview uses),
 * shows a live mic meter and the time so far, then Listen back, Try again and
 * Use this recording. The checkbox stays beside the record button. Labels are
 * truthful: Saving while the upload runs, Saved only after the engine reports
 * the sample as stored (GET /api/guest/voice), Retry upload after a failure. A
 * slow save is checked past three minutes at a gentle pace; once the wait is
 * over the page says what is happening and keeps the take for Retry upload.
 * Once stored, the F52 finish door (POST /api/guest/answers, action finish) is
 * called before the receipt link, and finished is shown only when the server
 * confirms it. A failed finish call never loses the recording. A retry never
 * touches the guest's story answers.
 */
export default function VoiceRecorder(props: VoiceRecorderProps) {
  const [phase, setPhase] = useState<Phase>(
    props.initialSampleState === 'ready'
      ? 'finishing'
      : props.initialSampleState === 'uploaded'
        ? 'saving'
        : 'idle',
  );
  const [micProblem, setMicProblem] = useState<'blocked' | 'missing' | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const [clipUrl, setClipUrl] = useState<string | null>(null);
  const [clipBlob, setClipBlob] = useState<Blob | null>(null);
  const [clipSeconds, setClipSeconds] = useState(0);
  const [consent, setConsent] = useState(false);
  const [note, setNote] = useState<string | null>(
    props.initialSampleState === 'failed' ||
      props.initialSampleState === 'expired' ||
      props.initialSampleState === 'deleted'
      ? props.quietMessage
      : null,
  );
  const [savingLong, setSavingLong] = useState(false);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startRef = useRef(0);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const clipUrlRef = useRef<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const mountedRef = useRef(true);
  const finishRef = useRef<Promise<boolean> | null>(null);

  const releaseMic = useCallback(() => {
    if (tickRef.current) {
      clearInterval(tickRef.current);
      tickRef.current = null;
    }
    if (stopTimerRef.current) {
      clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    analyserRef.current = null;
    try {
      void audioCtxRef.current?.close();
    } catch {
      /* already closed */
    }
    audioCtxRef.current = null;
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
      if (clipUrlRef.current) URL.revokeObjectURL(clipUrlRef.current);
    };
  }, [releaseMic]);

  // Ask the F52 finish door to send interview_finished. The promise is shared
  // so a confirmed finish is asked for once; a refused or unanswered call is
  // kept as not finished and Retry asks the server again.
  const notifyFinished = useCallback((): Promise<boolean> => {
    if (!finishRef.current) {
      finishRef.current = fetch('/api/guest/answers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'finish' }),
        signal: AbortSignal.timeout(FINISH_TIMEOUT_MS),
      })
        .then(async (res) => {
          const body = (await res.json().catch(() => null)) as {
            ok?: unknown;
            finished?: unknown;
          } | null;
          return finishConfirmed(res.ok, body);
        })
        .catch(() => false)
        .then((confirmed) => {
          if (!confirmed) finishRef.current = null;
          return confirmed;
        });
    }
    return finishRef.current;
  }, []);

  const startRecording = useCallback(async () => {
    if (typeof navigator === 'undefined') return;
    setMicProblem(null);
    setNote(null);
    const media = navigator.mediaDevices;
    if (!media?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setMicProblem('missing');
      return;
    }
    let stream: MediaStream;
    try {
      stream = await media.getUserMedia({ audio: true });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        // The help below stays the same whether or not the report goes through.
        reportMicRefused('voice');
        setMicProblem('blocked');
      } else {
        setMicProblem('missing');
      }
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
      setMicProblem('missing');
      return;
    }

    // Mic meter: analyse the same stream; the meter is optional, recording still works.
    try {
      const AudioCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtor) {
        const ctx = new AudioCtor();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        source.connect(analyser);
        audioCtxRef.current = ctx;
        analyserRef.current = analyser;
      }
    } catch {
      analyserRef.current = null;
    }

    chunksRef.current = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
    };
    recorder.onstop = () => {
      recorderRef.current = null;
      releaseMic();
      const blob = new Blob(chunksRef.current, {
        type: recorder.mimeType || chunksRef.current[0]?.type || 'audio/webm',
      });
      const seconds = Math.max(0, (Date.now() - startRef.current) / 1000);
      if (!mountedRef.current) return;
      if (blob.size === 0) {
        setPhase('idle');
        setNote('We did not catch any sound. Please try again.');
        return;
      }
      if (clipUrlRef.current) URL.revokeObjectURL(clipUrlRef.current);
      const url = URL.createObjectURL(blob);
      clipUrlRef.current = url;
      setClipBlob(blob);
      setClipUrl(url);
      setClipSeconds(seconds);
      setElapsed(seconds);
      setPhase('review');
    };

    streamRef.current = stream;
    recorderRef.current = recorder;
    startRef.current = Date.now();
    recorder.start();
    setElapsed(0);
    setLevel(0);
    setPhase('recording');

    const samples = new Uint8Array(2048);
    tickRef.current = setInterval(() => {
      setElapsed((Date.now() - startRef.current) / 1000);
      const analyser = analyserRef.current;
      if (analyser) {
        analyser.getByteTimeDomainData(samples);
        let sum = 0;
        for (let i = 0; i < samples.length; i += 1) {
          const v = (samples[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / samples.length);
        setLevel(Math.min(1, rms * 4));
      }
    }, 100);
    stopTimerRef.current = setTimeout(() => {
      const rec = recorderRef.current;
      if (rec && rec.state !== 'inactive') rec.stop();
    }, props.maxRecordSeconds * 1000);
  }, [props.maxRecordSeconds, releaseMic]);

  const stopRecording = useCallback(() => {
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') rec.stop();
  }, []);

  const tryAgain = useCallback(() => {
    if (clipUrlRef.current) URL.revokeObjectURL(clipUrlRef.current);
    clipUrlRef.current = null;
    setClipBlob(null);
    setClipUrl(null);
    setClipSeconds(0);
    setElapsed(0);
    setLevel(0);
    setNote(null);
    setSavingLong(false);
    setPhase('idle');
  }, []);

  const upload = useCallback(
    async (blob: Blob) => {
      if (!consent) return;
      setNote(null);
      setSavingLong(false);
      setPhase('uploading');
      try {
        const type = blob.type || 'audio/webm';
        const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : type.includes('wav') ? 'wav' : 'webm';
        const form = new FormData();
        form.append('audio', blob, `voice.${ext}`);
        form.append('consent', 'yes');
        const res = await fetch('/api/guest/voice', { method: 'POST', body: form });
        if (!mountedRef.current) return;
        if (!res.ok) {
          setNote(
            res.status === 429
              ? 'Too many tries in a short time. Please wait a few minutes and try again.'
              : res.status === 413
                ? 'That recording is too long to upload. Try a shorter one.'
                : res.status === 507
                  ? 'The private upload folder is full right now. Please try again a little later.'
                  : res.status === 401
                    ? 'Your private session has ended. Open your private link again to continue.'
                    : 'That did not save. Please try again.',
          );
          setPhase('upload_failed');
          return;
        }
        setPhase('saving');
      } catch {
        if (!mountedRef.current) return;
        setNote('That did not save. Please try again.');
        setPhase('upload_failed');
      }
    },
    [consent],
  );

  // Retry upload: send the same take again when it is still here, or go back
  // to the recorder when the guest returned to this page and the take is gone.
  const retrySaving = useCallback(() => {
    if (retryUploadAction(clipBlob !== null) === 'record' || !clipBlob) {
      tryAgain();
      return;
    }
    void upload(clipBlob);
  }, [clipBlob, tryAgain, upload]);

  // After a successful upload: Saved only once the engine reports the sample
  // as stored; failed -> the quiet-clip message and Try again.
  useEffect(() => {
    if (phase !== 'saving') return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let slow = false;
    const startedAt = Date.now();

    async function poll() {
      if (cancelled) return;
      try {
        const res = await fetch('/api/guest/voice', { cache: 'no-store' });
        const data = (await res.json().catch(() => null)) as { state?: string } | null;
        if (cancelled) return;
        const state = data?.state;
        if (state === 'ready') {
          setPhase('finishing');
          return;
        }
        if (state === 'failed' || state === 'expired' || state === 'deleted') {
          setNote(props.quietMessage);
          setPhase('engine_failed');
          return;
        }
      } catch {
        /* a dropped check never ends the wait; the next gentle check tries again */
      }
      if (cancelled) return;
      const waited = Date.now() - startedAt;
      if (!slow && savingWaitOver(waited)) {
        slow = true;
        setSavingLong(true);
      }
      timer = setTimeout(poll, savingPollDelayMs(waited));
    }

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [phase, props.quietMessage]);

  // The engine has reported the sample stored: call the finish door before the
  // receipt link appears, and show finished only when the server confirms it.
  // If that call fails, the recording stays saved and Retry asks again.
  useEffect(() => {
    if (phase !== 'finishing') return;
    let cancelled = false;
    void notifyFinished().then((confirmed) => {
      if (!cancelled) setPhase(confirmed ? 'saved' : 'finish_failed');
    });
    return () => {
      cancelled = true;
    };
  }, [phase, notifyFinished]);

  const recording = phase === 'recording';
  const levelPct = recording ? Math.round(level * 100) : 0;

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-gray-200 p-4">
      {/* The checkbox stays beside the record button. */}
      <div className="flex items-start gap-3">
        <input
          id="guest-consent"
          type="checkbox"
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
          disabled={phase === 'uploading' || phase === 'saving'}
          className="mt-1 h-6 w-6 shrink-0"
        />
        <label htmlFor="guest-consent" className="text-base font-semibold text-gray-900">
          {props.consentLabel}
        </label>
      </div>

      {micProblem === 'blocked' ? (
        <div role="alert" className="flex flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3">
          <p className="text-base font-semibold text-gray-900">Your phone is blocking the microphone.</p>
          <p className="text-base text-gray-800">
            <strong>On iPhone:</strong> open Settings, find Safari (or Chrome), and turn on
            Microphone for this site. Or tap the aA button in the address bar, tap Website
            Settings, tap Microphone, then Allow.
          </p>
          <p className="text-base text-gray-800">
            <strong>On Android:</strong> tap the lock or site icon beside the address bar, tap
            Permissions, tap Microphone, then Allow. Then reload this page.
          </p>
          <p>
            <a href={props.pagePath} className="inline-flex text-base font-semibold text-gray-900 underline" style={{ minHeight: 44, alignItems: 'center' }}>
              Come back to this page after you allow the microphone
            </a>
          </p>
        </div>
      ) : null}

      {micProblem === 'missing' ? (
        <p role="alert" className="text-base text-red-700">
          We cannot find a microphone here. Open this page in Chrome or Safari on your phone, or
          use another device.
        </p>
      ) : null}

      {note && phase === 'idle' ? (
        <p role="status" className="text-base text-red-700">
          {note}
        </p>
      ) : null}

      {phase === 'idle' || phase === 'recording' ? (
        <>
          <button
            type="button"
            onClick={recording ? stopRecording : startRecording}
            className={recording ? SECONDARY_BUTTON : PRIMARY_BUTTON}
            style={recording ? SECONDARY_STYLE : PRIMARY_STYLE}
          >
            {recording ? 'Stop recording' : 'Start recording'}
          </button>
          <div className="flex items-center gap-3">
            <div
              role="meter"
              aria-label="Mic meter"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={levelPct}
              className="h-3 flex-1 overflow-hidden rounded bg-gray-200"
            >
              <div className="h-3 rounded bg-green-600" style={{ width: `${levelPct}%` }} />
            </div>
            <span className="text-base tabular-nums text-gray-800" aria-label="Time so far">
              {formatSeconds(recording ? elapsed : 0)}
            </span>
          </div>
          <p className="text-base text-gray-600">
            Aim for {props.goalMinSeconds} to {props.goalMaxSeconds} seconds. At least{' '}
            {props.minUsableSeconds} seconds should be spoken.
          </p>
        </>
      ) : null}

      {phase === 'review' && clipUrl ? (
        <>
          <p className="text-base font-semibold text-gray-900">Listen back</p>
          {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
          <audio
            ref={audioRef}
            controls
            src={clipUrl}
            aria-label="Listen back to your recording"
            className="w-full"
          />
          <p className="text-base text-gray-800">
            That take was {formatSeconds(clipSeconds)}. Aim for {props.goalMinSeconds} to{' '}
            {props.goalMaxSeconds} seconds.
          </p>
          {clipSeconds < props.minUsableSeconds ? (
            <p className="text-base text-amber-800">
              That was under {props.minUsableSeconds} seconds. Please try again and read the whole
              statement.
            </p>
          ) : null}
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => {
                const player = audioRef.current;
                if (player) {
                  try {
                    player.currentTime = 0;
                  } catch {
                    /* not seekable yet */
                  }
                  void player.play();
                }
              }}
              className={SECONDARY_BUTTON}
              style={SECONDARY_STYLE}
            >
              Listen back
            </button>
            <button type="button" onClick={tryAgain} className={SECONDARY_BUTTON} style={SECONDARY_STYLE}>
              Try again
            </button>
            <button
              type="button"
              onClick={() => clipBlob && upload(clipBlob)}
              disabled={!consent || !clipBlob}
              className={PRIMARY_BUTTON}
              style={PRIMARY_STYLE}
            >
              Use this recording
            </button>
          </div>
          {!consent ? (
            <p className="text-base text-gray-700">
              Tick the box above to say you are 18 or older and say yes.
            </p>
          ) : null}
        </>
      ) : null}

      {phase === 'uploading' || phase === 'saving' ? (
        <div role="status" aria-live="polite" className="flex flex-col gap-2">
          <p className="text-lg font-bold text-gray-900">
            {shouldOfferRetryUpload(phase, savingLong) ? 'Still saving' : 'Saving'}
          </p>
          {shouldOfferRetryUpload(phase, savingLong) ? (
            <div className="flex flex-col gap-3">
              <p className="text-base text-gray-700">
                We are still saving your recording to the show&apos;s private folder. This can take
                a few minutes, and this page keeps checking. If the private folder is busy or full,
                nothing is lost: your recording stays here. Tap Retry upload to try again.
              </p>
              <button
                type="button"
                onClick={retrySaving}
                disabled={Boolean(clipBlob) && !consent}
                className={PRIMARY_BUTTON}
                style={PRIMARY_STYLE}
              >
                Retry upload
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {phase === 'finishing' ? (
        <div role="status" aria-live="polite" className="flex flex-col gap-2">
          <p className="text-lg font-bold text-gray-900">Finishing</p>
          <p className="text-base text-gray-800">Your voice sample is stored. Finishing your interview...</p>
        </div>
      ) : null}

      {phase === 'saved' ? (
        <div role="status" aria-live="polite" className="flex flex-col gap-3">
          <p className="text-lg font-bold text-green-800">Saved</p>
          <p className="text-base text-gray-800">Your voice sample is stored.</p>
          <a href={props.receiptPath} className={PRIMARY_BUTTON} style={PRIMARY_STYLE}>
            Go to your receipt
          </a>
        </div>
      ) : null}

      {phase === 'finish_failed' ? (
        <div role="alert" className="flex flex-col gap-3">
          <p className="text-base text-red-700">
            We could not finish your interview just now. Your recording is saved and will not be
            lost.
          </p>
          <button
            type="button"
            onClick={() => setPhase('finishing')}
            className={PRIMARY_BUTTON}
            style={PRIMARY_STYLE}
          >
            Retry finish
          </button>
        </div>
      ) : null}

      {phase === 'upload_failed' ? (
        <div role="alert" className="flex flex-col gap-3">
          <p className="text-base text-red-700">{note ?? 'That did not save. Please try again.'}</p>
          <button
            type="button"
            onClick={() => clipBlob && upload(clipBlob)}
            disabled={!consent || !clipBlob}
            className={PRIMARY_BUTTON}
            style={PRIMARY_STYLE}
          >
            Retry upload
          </button>
        </div>
      ) : null}

      {phase === 'engine_failed' ? (
        <div role="alert" className="flex flex-col gap-3">
          <p className="text-base text-red-700">{props.quietMessage}</p>
          <p className="text-base text-gray-800">
            Your story answers are safe. Trying again only replaces this recording.
          </p>
          <button type="button" onClick={tryAgain} className={PRIMARY_BUTTON} style={PRIMARY_STYLE}>
            Try again
          </button>
        </div>
      ) : null}
    </div>
  );
}
