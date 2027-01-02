'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

/** Poll cadence and window from the F24 card: every 3 seconds for up to 60 seconds. */
const POLL_INTERVAL_MS = 3000;
const POLL_WINDOW_MS = 60000;

type Phase = 'waiting' | 'landing' | 'check-messages' | 'resending' | 'resent' | 'resend-failed';

const PRIMARY_BUTTON =
  'inline-flex items-center justify-center rounded-lg px-5 text-base font-bold text-white ' +
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-900 focus-visible:ring-offset-2 ' +
  'disabled:opacity-60';

export default function ConnectScreen({ contactId }: { contactId: string }) {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>(contactId ? 'waiting' : 'check-messages');

  useEffect(() => {
    if (!contactId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const startedAt = Date.now();

    async function poll() {
      if (cancelled) return;
      try {
        const res = await fetch('/api/guest/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contact_id: contactId }),
        });
        const data = (await res.json().catch(() => null)) as
          | { ready?: boolean; invitation_id?: unknown }
          | null;
        if (cancelled) return;
        if (res.ok && data?.ready && typeof data.invitation_id === 'string' && data.invitation_id) {
          setPhase('landing');
          router.replace(`/guest/${encodeURIComponent(data.invitation_id)}`);
          return;
        }
      } catch {
        /* keep asking until the 60 second window closes */
      }
      if (Date.now() - startedAt >= POLL_WINDOW_MS) {
        setPhase('check-messages');
        return;
      }
      timer = setTimeout(poll, POLL_INTERVAL_MS);
    }

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [contactId, router]);

  async function resend() {
    if (!contactId) return;
    setPhase('resending');
    try {
      const res = await fetch('/api/guest/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contact_id: contactId, action: 'resend' }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
      // The route answers ok only after the request event file is saved.
      setPhase(res.ok && data?.ok === true ? 'resent' : 'resend-failed');
    } catch {
      setPhase('resend-failed');
    }
  }

  const waiting = phase === 'waiting' || phase === 'landing';

  return (
    <section aria-live="polite" className="flex flex-col gap-6">
      {waiting ? (
        <>
          <h1 className="text-2xl font-bold text-gray-900">We are getting your interview ready.</h1>
          <p className="text-base text-gray-700">
            Stay on this page. We check again every few seconds for up to one minute.
          </p>
          <p className="text-base text-gray-500">Checking...</p>
        </>
      ) : (
        <>
          <h1 className="text-2xl font-bold text-gray-900">
            Check your texts and email for your private link.
          </h1>
          <p className="text-base text-gray-700">
            Your link opens your interview with the show. A new link keeps all your progress.
          </p>
          {phase === 'resent' ? (
            <p className="text-base font-semibold text-green-800">
              Your request is on its way. Please check your texts and email again in a few minutes.
            </p>
          ) : null}
          {phase === 'resend-failed' ? (
            <p className="text-base font-semibold text-red-700">
              That did not send. Please try again.
            </p>
          ) : null}
          {contactId ? (
            <div>
              <button
                type="button"
                onClick={resend}
                disabled={phase === 'resending'}
                className={PRIMARY_BUTTON}
                style={{ minHeight: 44, backgroundColor: 'var(--guest-primary, #43A047)' }}
              >
                {phase === 'resending' ? 'Sending...' : 'Send it again'}
              </button>
            </div>
          ) : (
            <p className="text-base text-gray-700">
              Open the private link from your text or email to continue.
            </p>
          )}
        </>
      )}
    </section>
  );
}
