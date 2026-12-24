'use client';

import { useRef, useState } from 'react';
import { safeLink } from './api';
import s from './workspace.module.css';

export function Guide({ base, clip, title, transcript, compact }: {
  base: string; clip: string; title: string; transcript: string; compact?: boolean;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [paused, setPaused] = useState(true);
  const url = safeLink(base, true)?.replace(/\/$/, '');
  const media = url && url + '/' + encodeURIComponent(clip);
  return <aside className={compact ? s.compactGuide : s.guide} aria-label="Video guide">
    <div className={s.guideCanvas}>
      {media && !failed ? <>
        <video ref={video} aria-label={title} src={media + '.mp4'} poster={media + '.jpg'} controls playsInline preload="none"
          onError={() => setFailed(true)} onPlay={() => setPaused(false)} onPause={() => setPaused(true)} onEnded={() => setPaused(true)}>
          <track kind="captions" label="English" srcLang="en" src={media + '.vtt'} default />
        </video>
        {paused && <button type="button" className={s.play} aria-label={'Play guide: ' + title} onClick={() => video.current?.play().catch(() => setFailed(true))}>▶</button>}
      </> : <div className={s.guideFallback}><span>Video guide</span><p>This clip is unavailable. Read the transcript below and continue with your answer.</p></div>}
    </div>
    <details className={s.transcript}><summary>Guide transcript</summary><p>{transcript}</p></details>
  </aside>;
}
