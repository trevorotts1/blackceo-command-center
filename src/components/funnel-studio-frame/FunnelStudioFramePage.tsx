'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useLogoUrl } from '@/hooks/useLogoUrl';
import {
  APP_PHONE_BREAKPOINT,
  APP_REACH_TIMEOUT_MS,
  appBaseUrl,
  appEmbedUrl,
  appOriginOf,
  appOwnUrl,
  appSessionUrl,
  frameMessageAction,
  isPhoneWidth,
  parsePass,
  passMessage,
  safeCampaignId,
  type FunnelStudioPass,
} from './protocol';

const UNREACHABLE = 'Funnel Studio cannot be reached right now';
const CAMPAIGN_VIEW_PATH = '/funnel-runs';
const campaignViewHref = (campaign: string | null) =>
  campaign ? `${CAMPAIGN_VIEW_PATH}/${encodeURIComponent(campaign)}` : CAMPAIGN_VIEW_PATH;

interface Ready {
  appAddress: string;
  appOrigin: string;
  pass: FunnelStudioPass | null;
  embedUrl: string;
  sessionUrl: string;
  ownUrl: string;
}

type Stage = { state: 'loading' } | { state: 'unreachable' } | { state: 'ready'; ready: Ready };

/** The app answers (even opaquely); a network failure or timeout means it cannot be reached. */
async function reachable(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), APP_REACH_TIMEOUT_MS);
  try {
    await fetch(url, { method: 'GET', mode: 'no-cors', cache: 'no-store', signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function passForOwner(): Promise<FunnelStudioPass | null> {
  try {
    const response = await fetch('/api/funnel-studio/pass', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return null;
    return parsePass(await response.json());
  } catch {
    return null;
  }
}

function phoneNow(): boolean {
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(`(max-width: ${APP_PHONE_BREAKPOINT - 1}px)`).matches;
  }
  return isPhoneWidth(window.innerWidth);
}

export default function FunnelStudioFramePage() {
  const logoUrl = useLogoUrl();
  const [stage, setStage] = useState<Stage>({ state: 'loading' });
  const [phone, setPhone] = useState(false);
  const [campaign, setCampaign] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const sending = useRef<Promise<void> | null>(null);
  const submitted = useRef(false);

  useEffect(() => {
    const query =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(`(max-width: ${APP_PHONE_BREAKPOINT - 1}px)`)
        : null;
    const apply = () => setPhone(query ? query.matches : isPhoneWidth(window.innerWidth));
    apply();
    query?.addEventListener?.('change', apply);
    return () => query?.removeEventListener?.('change', apply);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const wanted = safeCampaignId(new URLSearchParams(window.location.search).get('campaign'));
    setCampaign(wanted);
    (async () => {
      try {
        const pairResponse = await fetch('/api/funnel-studio/pair', {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
        });
        if (!pairResponse.ok) throw new Error('pair');
        const pairing = (await pairResponse.json().catch(() => null)) as {
          connected?: unknown;
          app_address?: unknown;
        } | null;
        if (!pairing || pairing.connected !== true) throw new Error('pair');

        const appAddress = appBaseUrl(pairing.app_address);
        const appOrigin = appAddress ? appOriginOf(appAddress) : null;
        const embedUrl = appAddress ? appEmbedUrl(appAddress, wanted) : null;
        const sessionUrl = appAddress ? appSessionUrl(appAddress) : null;
        const ownUrl = appAddress ? appOwnUrl(appAddress) : null;
        if (!appAddress || !appOrigin || !embedUrl || !sessionUrl || !ownUrl) throw new Error('address');

        if (!(await reachable(embedUrl))) throw new Error('unreachable');

        // A phone posts the pass as a top page; the framed path asks for one
        // only when the app's own message asks for it.
        const pass = phoneNow() ? await passForOwner() : null;
        if (phoneNow() && !pass) throw new Error('pass');

        if (!cancelled) {
          setStage({ state: 'ready', ready: { appAddress, appOrigin, pass, embedUrl, sessionUrl, ownUrl } });
        }
      } catch {
        if (!cancelled) setStage({ state: 'unreachable' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const ready = stage.state === 'ready' ? stage.ready : null;

  const sendFreshPass = useCallback(async () => {
    if (!ready) return;
    if (sending.current) return sending.current;
    const work = (async () => {
      const pass = await passForOwner();
      if (!pass) {
        setStage({ state: 'unreachable' });
        return;
      }
      const frame = iframeRef.current?.contentWindow;
      if (frame) frame.postMessage(passMessage(pass), ready.appOrigin);
    })();
    sending.current = work;
    try {
      await work;
    } finally {
      if (sending.current === work) sending.current = null;
    }
  }, [ready]);

  useEffect(() => {
    if (!ready || phone) return undefined;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current?.contentWindow;
      if (!frame || event.source !== frame) return;
      if (frameMessageAction(event.origin, event.data, ready.appOrigin) !== 'send-pass') return;
      void sendFreshPass();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [ready, phone, sendFreshPass]);

  useEffect(() => {
    if (!ready || !phone) return undefined;
    if (!ready.pass) {
      let cancelled = false;
      void passForOwner().then((pass) => {
        if (cancelled) return;
        if (!pass) setStage({ state: 'unreachable' });
        else setStage({ state: 'ready', ready: { ...ready, pass } });
      });
      return () => {
        cancelled = true;
      };
    }
    if (submitted.current) return undefined;
    const form = formRef.current;
    if (!form) return undefined;
    submitted.current = true;
    form.submit();
    return undefined;
  }, [ready, phone]);

  return (
    <div className="flex min-h-dvh flex-col bg-gray-50 text-gray-900">
      <header className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-gray-200 bg-white px-3 py-2">
        <a href="/" className="flex items-center gap-2 text-sm font-semibold text-gray-900">
          <img src={logoUrl} alt="Command Center" className="h-7 w-7 object-contain" />
          <span>Command Center</span>
        </a>
        <nav aria-label="Funnel Studio page" className="flex items-center gap-2 text-sm">
          <a
            href="/"
            className="rounded-lg border border-gray-200 px-3 py-1.5 font-medium text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300"
          >
            Back to Command Center
          </a>
          {ready ? (
            <a
              href={ready.ownUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-lg border border-gray-200 px-3 py-1.5 font-medium text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300"
            >
              Open in its own tab
            </a>
          ) : null}
        </nav>
      </header>

      {stage.state === 'loading' ? (
        <main className="flex flex-1 items-center justify-center p-6">
          <p role="status" className="text-base text-gray-700">
            Opening Funnel Studio…
          </p>
        </main>
      ) : null}

      {stage.state === 'unreachable' ? (
        <main className="mx-auto flex w-full max-w-xl flex-1 flex-col items-start gap-4 p-6">
          <p role="alert" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-base text-amber-900">
            {UNREACHABLE}
          </p>
          <a
            href={campaignViewHref(campaign)}
            className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-800 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300"
          >
            Open the campaign view
          </a>
        </main>
      ) : null}

      {ready && phone && ready.pass ? (
        <main className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
          <p role="status" className="text-base text-gray-700">
            Opening Funnel Studio as a top page…
          </p>
          <form ref={formRef} method="post" action={ready.sessionUrl} target="_self" acceptCharset="UTF-8">
            <input type="hidden" name="pass" value={JSON.stringify(ready.pass)} />
            <button
              type="submit"
              className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300"
            >
              Open Funnel Studio
            </button>
          </form>
        </main>
      ) : null}

      {ready && !phone ? (
        <main className="flex min-h-0 flex-1 flex-col">
          <iframe
            ref={iframeRef}
            title="Funnel Studio"
            src={ready.embedUrl}
            referrerPolicy="strict-origin-when-cross-origin"
            className="min-h-[70vh] w-full flex-1 border-0 bg-white"
          />
        </main>
      ) : null}
    </div>
  );
}
