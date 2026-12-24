'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, KeyRound, Link2, Loader2 } from 'lucide-react';

export interface FunnelStudioConnectionStatus {
  connected: boolean;
  app_ready?: boolean;
  box_id?: string;
  company_id?: string;
  app_address?: string;
  box_address?: string;
  paired_at?: string;
  message?: string;
  error?: string;
}

export interface FunnelStudioConnectProps {
  /** Optional known status, e.g. when the host already loaded it server-side. */
  initialStatus?: FunnelStudioConnectionStatus;
}

interface CafSignInAnswer {
  values?: { name: string; found: boolean }[];
  ready?: boolean;
  linked?: boolean;
  message?: string;
}

/**
 * CCLINK: bring the Convert & Flow sign-in from this box. The owner sees the
 * names of what would be sent, then says yes; no value ever reaches this page.
 */
function BringCafSignIn() {
  const [found, setFound] = useState<CafSignInAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ask = async (send: boolean) => {
    setBusy(true);
    setError(null);
    setSent(false);
    try {
      const res = await fetch(
        '/api/funnel-studio/link',
        send
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ owner_approved: true }),
            }
          : { cache: 'no-store' },
      );
      const body = (await res.json().catch(() => null)) as CafSignInAnswer | null;
      if (!res.ok || !body) throw new Error(body?.message || 'The Convert & Flow sign-in could not be sent.');
      setSent(body.linked === true);
      setFound(body.linked ? null : body);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The Convert & Flow sign-in could not be sent.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-sm text-gray-700">
      {found ? (
        <>
          <p>
            {found.ready
              ? 'These will be sent to Funnel Studio once. Only the names are shown here.'
              : "This box does not hold the Convert & Flow account's location id and private token, so nothing can be sent. Add them on this box first."}
          </p>
          {found.ready && found.values?.some((value) => !value.found) ? (
            <p>Funnel Studio will ask you to sign in to Convert &amp; Flow before it puts the first page there.</p>
          ) : null}
          <ul className="list-disc pl-5">
            {(found.values ?? []).map((value) => (
              <li key={value.name}>
                {value.name}
                {value.found ? '' : ' (not on this box)'}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            {found.ready ? (
              <button
                type="button"
                onClick={() => ask(true)}
                disabled={busy}
                className="rounded-xl bg-brand-600 px-4 py-2 font-medium text-white hover:bg-brand-700 disabled:opacity-60"
              >
                {busy ? 'Sending…' : 'Yes, send them'}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => setFound(null)}
              disabled={busy}
              className="rounded-xl border border-gray-300 px-4 py-2 font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
        </>
      ) : (
        <button
          type="button"
          onClick={() => ask(false)}
          disabled={busy}
          className="rounded-xl border border-gray-300 px-4 py-2 font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60"
        >
          Bring my Convert &amp; Flow sign-in from this box
        </button>
      )}
      {sent ? (
        <p className="text-emerald-700" role="status">
          Convert &amp; Flow is linked in Funnel Studio.
        </p>
      ) : null}
      {error ? (
        <p className="text-red-600" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * F117 Settings panel: "Connect Funnel Studio". Paste the one-time code made
 * by BlackCEO support in the app's admin. The server makes and keeps the key
 * pair; this panel only sends the code and shows whether the box is paired.
 */
export default function FunnelStudioConnect({ initialStatus }: FunnelStudioConnectProps = {}) {
  const [status, setStatus] = useState<FunnelStudioConnectionStatus | null>(initialStatus ?? null);
  const [code, setCode] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialStatus !== undefined) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/funnel-studio/pair', { cache: 'no-store' });
        const body = (await res.json().catch(() => null)) as FunnelStudioConnectionStatus | null;
        if (!cancelled) setStatus(body && typeof body === 'object' ? body : { connected: false });
      } catch {
        if (!cancelled) setStatus({ connected: false });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialStatus]);

  const connect = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const oneTime = code.trim();
    if (!oneTime) {
      setError('Paste the one-time code from Funnel Studio.');
      return;
    }
    setConnecting(true);
    setError(null);
    try {
      const res = await fetch('/api/funnel-studio/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: oneTime }),
      });
      const body = (await res.json().catch(() => null)) as FunnelStudioConnectionStatus | null;
      if (!res.ok || !body?.connected) {
        throw new Error(body?.message || body?.error || 'Funnel Studio could not be connected.');
      }
      setStatus(body);
      setCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Funnel Studio could not be connected.');
    } finally {
      setConnecting(false);
    }
  };

  // Nothing to connect to until the app has an address and answers.
  if (initialStatus === undefined && !status?.connected && !status?.app_ready) return null;

  return (
    <section className="bg-white/80 backdrop-blur-sm rounded-2xl border border-gray-200 shadow-sm">
      <div className="p-6 space-y-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 flex-shrink-0 bg-gradient-to-br from-brand-500 to-brand-700 rounded-xl flex items-center justify-center">
            <Link2 className="w-5 h-5 text-white" />
          </div>
          <div className="min-w-0">
            <h2 className="text-card-title text-gray-900">Connect Funnel Studio</h2>
            <p className="text-base text-gray-600">
              Paste the one-time code from Funnel Studio to pair this Command Center.
            </p>
          </div>
        </div>

        {status?.connected ? (
          <>
          <div
            className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
            role="status"
          >
            <CheckCircle2 className="w-5 h-5 flex-shrink-0" />
            <div className="min-w-0">
              <p className="font-medium">Connected to Funnel Studio</p>
              {status.app_address ? <p className="text-emerald-700 break-all">{status.app_address}</p> : null}
            </div>
          </div>
          <BringCafSignIn />
          </>
        ) : (
          <form onSubmit={connect} className="space-y-3">
            <label htmlFor="funnel-studio-pairing-code" className="block text-sm font-medium text-gray-700">
              One-time code
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="funnel-studio-pairing-code"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                placeholder="Paste the code here"
                disabled={connecting}
                className="flex-1 rounded-xl border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-200 disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={connecting || !code.trim()}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-60"
              >
                {connecting ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />}
                {connecting ? 'Connecting…' : 'Connect'}
              </button>
            </div>
            {error ? (
              <p className="text-sm text-red-600" role="alert">
                {error}
              </p>
            ) : null}
          </form>
        )}
      </div>
    </section>
  );
}
