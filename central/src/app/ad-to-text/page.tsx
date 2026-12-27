'use client';

import { useEffect, useRef, useState } from 'react';
import {deviceKey} from '../../components/ad-to-text/Pair';
import { Workspace } from '../../components/ad-to-text/Workspace';
import { ApiError, getSession, message, request, type Session } from '../../components/ad-to-text/api';
import s from '../../components/ad-to-text/workspace.module.css';

async function openSession() {
  const installationId = sessionStorage.getItem('ats.installation');
  if (!installationId || !sessionStorage.getItem('ats.workspace')) {
    throw new ApiError('Open Ad to Text in your Command Center.', 401);
  }
  const route = new URL(window.location.href);
  const ticket = new URLSearchParams(route.hash.slice(1)).get('ticket');
  let campaign = route.searchParams.get('campaignId') || undefined;
  if (ticket) {
    const exchangeId=history.state?.atsExchange||crypto.randomUUID();
    history.replaceState({...history.state,atsExchange:exchangeId},'',route);
    try {
      const exchange = await request<{ campaignId: string;receipt:string }>('/exchange', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket,device:deviceKey(installationId),exchangeId }),
      });
      campaign = exchange.campaignId;
      route.hash='';
      window.history.replaceState({...history.state,atsReceipt:exchange.receipt},'',route);
      route.searchParams.set('campaignId', campaign);
      window.history.replaceState(history.state, '', route);
    } catch (reason) {
      // A signed ticket bound to the paired device is declined with 410. Only
      // then may the authenticated dashboard session reopen the same scoped
      // campaign. Used, expired or unavailable tickets still surface, and a
      // launch without a known campaign never guesses through the fallback.
      if (!(reason instanceof ApiError) || reason.status !== 410 ||
          reason.message !== 'Open this on your linked device or use the dashboard.' || !campaign) throw reason;
      route.hash = '';
      const state = {...history.state};
      delete state.atsExchange;
      delete state.atsReceipt;
      window.history.replaceState(state, '', route);
    }
  }
  const session = await getSession(campaign);
  route.searchParams.set('campaignId', session.draft.id);
  window.history.replaceState(history.state, '', route);
  return session;
}

export default function AdToTextPage() {
  const pending = useRef<Promise<Session> | undefined>(undefined);
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState<unknown>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const revalidate = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener('pageshow', revalidate);
    return () => window.removeEventListener('pageshow', revalidate);
  }, []);
  useEffect(() => {
    let mounted = true;
    pending.current ||= openSession();
    pending.current.then(value => { if (mounted) setSession(value); }).catch(reason => { if (mounted) setError(reason); });
    return () => { mounted = false; };
  }, [retry]);
  if (session) return <Workspace initial={session} />;
  const unauthorized = error instanceof ApiError && [401, 403, 410].includes(error.status);
  return <main className={s.shell}>
    <section className={s.panel}>
      <h1>Ad to Text System</h1>
      {error ? <>
        <h2>{unauthorized ? 'Open your private campaign' : 'Campaign unavailable'}</h2>
        <p role="alert">{unauthorized ? 'Open Ad to Text System in your Command Center to return to your saved work. For an expired link, ask your assistant for a new one.' : message(error)}</p>
        <button type="button" onClick={() => { pending.current = undefined; setError(undefined); setRetry(value => value + 1); }}>Try again</button>
      </> : <p role="status">Loading your campaign…</p>}
    </section>
  </main>;
}
