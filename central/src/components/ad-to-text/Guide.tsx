'use client';

import { useEffect, useRef, useState } from 'react';
import { API } from './api';
import s from './workspace.module.css';

export function Guide({ base, clip, title, transcript, compact }: {
  base: string; clip: string; title: string; transcript: string; compact?: boolean;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [paused, setPaused] = useState(true);
  const [ended, setEnded] = useState(false);
  const [noCaptions, setNoCaptions] = useState(false);
  const media = base === API + '/guides' ? base + '/' + encodeURIComponent(clip) : '';
  useEffect(() => {
    const player = video.current;
    if (!player) return;
    // Track errors do not bubble to the video. Also handle a failure
    // that happened before React attached this effect.
    const track = player.querySelector('track');
    const checkCaptions = () => {
      if (track && (track.readyState === track.ERROR ||
          (track.readyState === track.LOADED && track.track.cues?.length === 0))) {
        setNoCaptions(true);
      }
    };
    track?.addEventListener('error', checkCaptions);
    track?.addEventListener('load', checkCaptions);
    checkCaptions();
    return () => {
      track?.removeEventListener('error', checkCaptions);
      track?.removeEventListener('load', checkCaptions);
      player.pause();
      // Detaching the video alone leaves mobile browsers free to finish
      // fetching the clip. Ignore a Strict Mode teardown of the same player.
      if (player.isConnected) return;
      player.removeAttribute('src');
      player.removeAttribute('poster');
      player.querySelector('track')?.removeAttribute('src');
      player.load();
    };
  }, [media, failed]);

  function play() {
    const player = video.current;
    if (!player) return;
    if (player.ended) player.currentTime = 0;
    void player.play().catch(error => {
      if (error.name !== 'AbortError') setFailed(true);
    });
  }

  return <aside className={compact ? s.compactGuide : s.guide} aria-label="Video guide">
    {media && !failed ? <div className={s.guideCanvas}>
        <video ref={video} aria-label={title} src={media + '.mp4'} poster={media + '.jpg'} controls playsInline preload="none"
          onError={() => setFailed(true)} onPlay={() => { setEnded(false); setPaused(false); }} onPause={() => setPaused(true)} onEnded={() => { setPaused(true); setEnded(true); }}>
          <track kind="captions" label="English" srcLang="en" src={media + '.vtt'} default />
        </video>
        {paused && <button type="button" className={s.play} aria-label={(ended ? 'Replay guide for ' : 'Play guide for ') + title} onClick={play}>{ended ? '↻' : '▶'}</button>}
    </div> : <p className={s.muted} role="status">Video unavailable. You can continue with the written guide.</p>}
    {noCaptions && !failed && <p role="status" className={s.muted}>Captions are unavailable. Read the transcript below.</p>}
    <details className={s.transcript} open={failed || noCaptions || undefined}><summary>Guide transcript</summary><p>{transcript}</p></details>
  </aside>;
}
