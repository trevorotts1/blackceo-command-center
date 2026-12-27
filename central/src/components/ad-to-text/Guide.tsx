'use client';

import { useEffect, useRef, useState } from 'react';
import { API } from './api';
import s from './workspace.module.css';

// Parse WebVTT in a detached fragment. Render plain text only, never cue markup.
function cueText(cue: TextTrackCue) {
  if (!('getCueAsHTML' in cue) || typeof cue.getCueAsHTML !== 'function') return '';
  return (cue as VTTCue).getCueAsHTML().textContent ?? '';
}

type GuideProps = {
  base: string; clip: string; title: string; transcript: string; compact?: boolean;
};

export function Guide(props: GuideProps) {
  return <GuidePlayer key={JSON.stringify([props.base, props.clip])} {...props} />;
}

function GuidePlayer({ base, clip, title, transcript, compact }: GuideProps) {
  const video = useRef<HTMLVideoElement>(null);
  const updateCaptions = useRef<() => void>(() => {});
  const fallbackCaptions = useRef<(forceOn?: boolean) => void>(() => {});
  const [failed, setFailed] = useState(false);
  const [accessHint, setAccessHint] = useState('');
  const position = useRef(0);
  const resume = useRef(0);
  const [started, setStarted] = useState(false);
  const [ended, setEnded] = useState(false);
  const [noCaptions, setNoCaptions] = useState(false);
  const [customCaptions, setCustomCaptions] = useState(false);
  const [mode, setMode] = useState<TextTrackMode>('disabled');
  const [caption, setCaption] = useState('');
  const media = base === API + '/guides' ? base + '/' + encodeURIComponent(clip) : '';

  // A media error hides the HTTP status. Diagnose once, without replaying or
  // navigating away from the draft. Retry, disabling guides or changing clips cancels it.
  useEffect(() => {
    if (!failed || !media) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 4000);
    void fetch(media + '.mp4', {
      headers: { Range: 'bytes=0-0' }, mode: 'same-origin', credentials: 'same-origin',
      cache: 'no-store', redirect: 'error', signal: controller.signal,
    }).then(response => {
      void response.body?.cancel().catch(() => {});
      if (controller.signal.aborted) return;
      if (response.status === 401) setAccessHint('Sign in again through Command Center in another tab. Keep this draft open.');
      if (response.status === 403) setAccessHint('Video access was denied. Check your access in Command Center.');
    }).catch(() => {}).finally(() => window.clearTimeout(timeout));
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [failed, media]);

  function interrupted(player: HTMLVideoElement) {
    if (player !== video.current) return;
    resume.current = player.currentTime || position.current;
    setFailed(true);
  }

  function restorePosition(player: HTMLVideoElement) {
    if (player !== video.current || !resume.current || !Number.isFinite(player.duration)) return;
    const time = Math.min(resume.current, Math.max(0, player.duration - 0.25));
    try { player.currentTime = time; } catch { /* Keep ordinary playback available. */ }
    resume.current = 0;
  }

  function resetAttempt() {
    setAccessHint('');
    setFailed(false);
    setStarted(false);
    setEnded(false);
    setNoCaptions(false);
    setCustomCaptions(false);
    setMode('disabled');
    setCaption('');
  }

  useEffect(() => {
    const player = video.current;
    if (!player) return;
    const element = player.querySelector('track');
    const track = element?.track;
    let custom = false;
    let failedCustom = false;
    let alive = true;
    const fallback = (forceOn = false) => {
      if (!alive || !track) return;
      custom = false;
      failedCustom = true;
      try { track.removeEventListener('cuechange', update); } catch { /* Already unavailable. */ }
      try { player.textTracks.removeEventListener('change', update); } catch { /* Already unavailable. */ }
      setCustomCaptions(false); setCaption('');
      try {
        // Do not override an explicit user choice to turn captions off.
        if (forceOn || track.mode !== 'disabled') {
          track.mode = 'showing';
          if (track.mode !== 'showing') setNoCaptions(true);
        }
      } catch { setNoCaptions(true); }
    };
    const update = () => {
      if (!alive || !track || !custom) return;
      try {
        setMode(track.mode);
        setCaption(track.mode === 'hidden' ? Array.from(track.activeCues || [])
          .map(cueText).filter(Boolean).join('\n') : '');
      } catch { fallback(); }
    };
    updateCaptions.current = update;
    fallbackCaptions.current = fallback;
    const checkCaptions = () => {
      if (!alive || !element || !track) return;
      if (element.readyState === element.ERROR || (element.readyState === element.LOADED && track.cues?.length === 0)) {
        custom = false; failedCustom = true;
        setNoCaptions(true); setCustomCaptions(false); setCaption(''); return;
      }
      if (element.readyState !== element.LOADED || !track.cues || custom || failedCustom) return;
      // Unsupported text tracks retain the browser's native captions.
      if (typeof track.addEventListener !== 'function' || typeof track.removeEventListener !== 'function' ||
          typeof player.textTracks.addEventListener !== 'function' || typeof player.textTracks.removeEventListener !== 'function' ||
          !Array.from(track.cues).every(cue => 'getCueAsHTML' in cue && typeof cue.getCueAsHTML === 'function')) return;
      try {
        custom = true;
        track.addEventListener('cuechange', update);
        player.textTracks.addEventListener('change', update);
        if (track.mode === 'showing') track.mode = 'hidden';
        setCustomCaptions(true); update();
      } catch { fallback(); }
    };
    element?.addEventListener('error', checkCaptions);
    element?.addEventListener('load', checkCaptions);
    checkCaptions();
    return () => {
      alive = false;
      updateCaptions.current = () => {};
      fallbackCaptions.current = () => {};
      element?.removeEventListener('error', checkCaptions);
      element?.removeEventListener('load', checkCaptions);
      if (track && typeof track.removeEventListener === 'function') track.removeEventListener('cuechange', update);
      if (typeof player.textTracks.removeEventListener === 'function') player.textTracks.removeEventListener('change', update);
      player.pause();
      if (player.isConnected) return;
      player.removeAttribute('src'); player.removeAttribute('poster');
      element?.removeAttribute('src'); player.load();
    };
  }, [media, failed]);

  function play() {
    const player = video.current;
    if (!player) return;
    if (player.ended) { position.current = 0; player.currentTime = 0; }
    player.focus();
    void player.play().catch(error => { if (error.name !== 'AbortError') interrupted(player); });
  }
  function toggleCaptions() {
    const track = video.current?.textTracks[0];
    if (!track) return;
    let turningOn = false;
    try {
      turningOn = track.mode === 'disabled';
      track.mode = turningOn ? 'hidden' : 'disabled';
      updateCaptions.current();
    } catch { fallbackCaptions.current(turningOn); }
  }

  return <aside className={compact ? s.compactGuide : s.guide} aria-label="Video guide">
    {media && !failed ? <>
      <div className={s.guideCanvas}>
        <video ref={video} aria-label={title} src={media + '.mp4'} poster={media + '.jpg'} controls playsInline preload="none" tabIndex={0}
          onError={event => { if (event.target === event.currentTarget) interrupted(event.currentTarget); }}
          onTimeUpdate={({ currentTarget: player }) => {
            if (!player.error && !resume.current && player.currentTime > 0) position.current = player.currentTime;
          }}
          onLoadedMetadata={event => restorePosition(event.currentTarget)}
          onPlay={() => { setStarted(true); setEnded(false); }}
          onEnded={() => { position.current = 0; setEnded(true); }}>
          <track kind="captions" label="English" srcLang="en" src={media + '.vtt'} default />
        </video>
        {(!started || ended) && <button type="button" className={s.play} aria-label={(ended ? 'Replay guide for ' : 'Play guide for ') + title} onClick={play}>{ended ? '↻' : '▶'}</button>}
      </div>
      {customCaptions && <>
        <div className={s.captions} aria-label="Video captions" aria-live="off" hidden={mode !== 'hidden'}>{caption || '\u00a0'}</div>
        <button type="button" className={s.captionToggle} aria-pressed={mode !== 'disabled'} onClick={toggleCaptions}>{mode === 'disabled' ? 'Turn captions on' : 'Turn captions off'}</button>
      </>}
    </> : <>
      <p className={s.muted} role="status">Video unavailable. You can continue with the written guide.</p>
      {accessHint && <p role="status">{accessHint}</p>}
      {failed && <div className={s.actions}><button type="button" onClick={resetAttempt}>Retry video</button></div>}
    </>}
    {noCaptions && !failed && <p role="status" className={s.muted}>Captions are unavailable. Read the transcript below.</p>}
    <details className={s.transcript} open={failed || noCaptions || undefined}><summary>Guide transcript</summary><p>{transcript}</p></details>
  </aside>;
}
