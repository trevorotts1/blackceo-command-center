'use client';

import { X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

// STD001: banner stays visible on a standard placeholder (interview is NOT complete); only the copy changes.
// DONE-B (DEC6): a FAILED read hides the banner. The old version answered
// `complete: false` on any error, so a 401/timeout/5xx painted "Your interview
// is not yet complete" over a client who had finished — the banner lied. Now a
// failed read is `unknown`, and unknown never shows the banner.
async function bannerState(): Promise<{ complete: boolean; placeholder: boolean } | null> {
  try {
    const r = await fetch('/api/interview/state', { cache: 'no-store' });
    if (!r.ok) return null;
    const d = await r.json().catch(() => null);
    if (!d || typeof d !== 'object') return null;
    // A 200 with body ok:false is a failed snapshot (outer catch), never a
    // definitive 'incomplete'. Treat it as unknown so the banner stays hidden.
    if (d.ok !== true) return null;
    if (d.completionStatus === 'unavailable') return null;
    return {
      complete: d.interviewComplete === true || d.buildCompleted === true || d.priorCompletionDeclared === true || d.completionStatus === 'complete',
      placeholder: d.standardPlaceholder === true,
    };
  } catch { return null; }
}

export default function InterviewBypassBanner() {
  const router = useRouter();
  const [visible, setVisible] = useState(false);
  const [placeholder, setPlaceholder] = useState(false);
  useEffect(() => { let c = false; void (async () => { const s = await bannerState(); if (!c) { setVisible(s !== null && !s.complete); setPlaceholder(s?.placeholder === true); } })(); return () => { c = true; }; }, []);
  if (!visible) return null;
  return (
    <div role="alert" aria-live="polite" data-walkthrough="interview-bypass-banner"
      style={{ position:'fixed',top:0,left:0,right:0,zIndex:100,
        background:'var(--iv-accent-strong,#f2b134)',color:'var(--iv-accent-ink,#1c1c22)',
        padding:'0.55rem 1rem',display:'flex',alignItems:'center',justifyContent:'center',
        gap:'0.6rem',fontSize:'0.85rem',fontWeight:600,boxShadow:'0 1px 6px rgba(0,0,0,0.15)' }}>
      <span>{placeholder ? "You're running on a standard company setup. Finish your AI Workforce Interview to make it yours." : 'Your AI Workforce Interview is not yet complete.'}</span>
      <button type="button" onClick={() => router.push('/interview')}
        style={{ background:'rgba(0,0,0,0.12)',border:'none',borderRadius:'6px',
          /* K4 (DEC8): measured 29.75px tall on the desktop project. */
          display:'inline-flex',alignItems:'center',minHeight:'2.75rem',
          padding:'0.25rem 0.75rem',cursor:'pointer',fontWeight:600,fontSize:'inherit',color:'inherit' }}>
        Finish it now
      </button>
      <button type="button" onClick={() => setVisible(false)} aria-label="Dismiss"
        style={{ background:'none',border:'none',borderRadius:'4px',padding:'0.15rem',
          /* K4 (DEC8): a 21x21 close target was below the 44px phone tap minimum. */
          display:'grid',placeItems:'center',minWidth:'2.75rem',minHeight:'2.75rem',
          cursor:'pointer',color:'inherit',marginLeft:'0.25rem' }}>
        <X className="h-4 w-4" aria-hidden />
      </button>
    </div>
  );
}
