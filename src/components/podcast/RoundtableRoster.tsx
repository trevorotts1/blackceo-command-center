'use client';

/**
 * Roundtable roster (F55).
 *
 * The host's screen for one Roundtable episode. It sits behind the Command
 * Center login, never on a guest link. One row per guest shows the
 * invitation, the answers, the sample readiness and the final delivery. The
 * top line says how many guests are ready and how long is left, and names
 * who needs help.
 *
 * "Guest finished" and "Generating episode" are shown apart so nobody reads a
 * guest as late while the engine is working. Start now turns on only when
 * enough guests are ready, and it shows the engine preview first: the
 * preview lists who will be in the recording and who will miss it.
 *
 * When the deadline passes with too few guests ready, the host gets three
 * choices: Extend deadline, Invite another guest and Close roundtable. Every
 * button posts one group event to /api/podcast/roundtable. That route saves
 * the event to the events folder beside the job database first and forwards
 * it to the podcast hook, the same path the recovery panel uses. This page
 * never changes a job row. A button stays off while its request runs and
 * after it has been sent, so the same action cannot be sent twice from this
 * screen.
 *
 * The last good roster stays on screen through a failed refresh with a
 * Retry now button. Nothing is kept in browser storage. Polling runs every
 * 15 seconds while the tab is visible.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ChangeEvent } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { absoluteTime } from '@/lib/podcast/format';

export type RoundtableEventName = 'group_start' | 'group_extend' | 'guest_added' | 'group_close';

export type RoundtablePhase = 'no_job' | 'no_group' | 'waiting' | 'deadline_missed' | 'started' | 'closed';

export type RoundtableStatusTone = 'ready' | 'waiting' | 'engine' | 'muted' | 'alert';

export interface RoundtableGuestView {
  displayName: string;
  included: boolean;
  invitationLabel: string;
  answersLabel: string;
  sampleLabel: string;
  deliveryLabel: string;
  statusLabel: string;
  statusTone: RoundtableStatusTone;
  needsHelpReason: string | null;
}

export interface RoundtablePreviewView {
  included: string[];
  missed: string[];
}

export interface RoundtableRosterView {
  provisioned: boolean;
  message: string | null;
  jobId: string | null;
  showName: string | null;
  topic: string | null;
  mainQuestion: string | null;
  groupState: string | null;
  phase: RoundtablePhase;
  headline: string | null;
  deadlineAt: string | null;
  deadlinePassed: boolean;
  minGuests: number;
  maxGuests: number;
  readyCount: number;
  guestCount: number;
  needsHelp: { displayName: string; reason: string }[];
  guests: RoundtableGuestView[];
  canStartNow: boolean;
  canAddGuest: boolean;
  preview: RoundtablePreviewView | null;
  previewError: string | null;
  serverNow: string;
}

const POLL_MS = 15000;

const TONE_PILL: Record<RoundtableStatusTone, string> = {
  ready: 'bg-emerald-50 text-emerald-700',
  waiting: 'bg-amber-50 text-amber-700',
  engine: 'bg-brand-50 text-brand-700',
  muted: 'bg-gray-100 text-gray-600',
  alert: 'bg-red-50 text-red-700',
};

const PRIMARY_BUTTON =
  'inline-flex items-center gap-2 rounded-xl bg-brand-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-60';
const SECONDARY_BUTTON =
  'inline-flex items-center gap-2 rounded-xl border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-800 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60';
const DANGER_BUTTON =
  'inline-flex items-center gap-2 rounded-xl border border-red-300 bg-white px-4 py-2 text-sm font-medium text-red-700 transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60';

function sentKey(jobId: string, event: RoundtableEventName): string {
  return `${jobId}:${event}`;
}

export default function RoundtableRoster({
  jobId,
  viewerKind,
}: {
  jobId: string | null;
  viewerKind: 'operator' | 'client';
}) {
  const [view, setView] = useState<RoundtableRosterView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<RoundtableEventName | null>(null);
  const [sent, setSent] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteName, setInviteName] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [invitePhone, setInvitePhone] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const fetchView = useCallback(async () => {
    try {
      const query = jobId ? `?job_id=${encodeURIComponent(jobId)}` : '';
      const res = await fetch(`/api/podcast/roundtable${query}`, {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const json = (await res.json().catch(() => null)) as (RoundtableRosterView & { error?: string }) | null;
      if (!res.ok || !json || typeof json.phase !== 'string') {
        setError(json?.error ?? 'The roster could not be loaded.');
        return;
      }
      setView(json);
      setError(null);
    } catch {
      setError('Could not reach the server.');
    } finally {
      setLoading(false);
    }
  }, [jobId]);

  // A new episode (or a new viewer session) starts from a clean screen; the
  // last good view is never carried across episodes.
  useEffect(() => {
    setView(null);
    setError(null);
    setFeedback(null);
    setSent({});
    setInviteOpen(false);
    setInviteName('');
    setInviteEmail('');
    setInvitePhone('');
    setFormError(null);
    setLoading(true);
    void fetchView();
  }, [fetchView]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void fetchView();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [fetchView]);

  const sendEvent = async (
    event: RoundtableEventName,
    guest?: { displayName: string; email: string; phone: string }
  ) => {
    const targetJob = view?.jobId;
    if (!targetJob || pending) return;
    setPending(event);
    setFeedback(null);
    setFormError(null);
    try {
      const payload = guest ? { jobId: targetJob, event, guest } : { jobId: targetJob, event };
      const res = await fetch('/api/podcast/roundtable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => null)) as
        | { accepted?: boolean; by?: string | null; forwarded?: boolean; error?: string }
        | null;
      if (!res.ok || !json?.accepted) {
        setFeedback({ ok: false, message: json?.error ?? 'The request was not accepted.' });
        return;
      }
      const who = json.by ? ` by ${json.by}` : '';
      const pickup =
        json.forwarded === false
          ? ' The box hook did not answer, so the event is saved in the events folder for the engine sweep.'
          : ' The engine will pick it up.';
      setFeedback({ ok: true, message: `Sent${who}.${pickup}` });
      if (event !== 'guest_added') {
        setSent((prev) => ({ ...prev, [sentKey(targetJob, event)]: true }));
      }
      if (event === 'guest_added') {
        setInviteOpen(false);
        setInviteName('');
        setInviteEmail('');
        setInvitePhone('');
      }
      void fetchView();
    } catch {
      setFeedback({ ok: false, message: 'Could not reach the server. Nothing was sent.' });
    } finally {
      setPending(null);
    }
  };

  const submitInvite = () => {
    const displayName = inviteName.trim();
    const email = inviteEmail.trim();
    const phone = invitePhone.trim();
    if (!displayName) {
      setFormError('Enter the new guest name.');
      return;
    }
    if (!email && !phone) {
      setFormError('Enter an email address or a mobile number for the new guest.');
      return;
    }
    setFormError(null);
    void sendEvent('guest_added', { displayName, email, phone });
  };

  const busy = pending !== null;
  const jobKey = view?.jobId ?? null;
  const wasSent = (event: RoundtableEventName): boolean => (jobKey ? Boolean(sent[sentKey(jobKey, event)]) : false);
  const eligible = Boolean(view && view.minGuests > 0 && view.readyCount >= view.minGuests);

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-page-title text-gray-900">Roundtable roster</h1>
          <p className="mt-1 text-caption text-gray-500">
            Signed in to the Command Center as {viewerKind === 'operator' ? 'operator' : 'host'}. This page is never
            opened from a guest link.
          </p>
          {view && (view.topic || view.mainQuestion) ? (
            <p className="mt-1 text-body text-gray-700">
              {view.topic ? <span className="font-medium text-gray-900">{view.topic}</span> : null}
              {view.topic && view.mainQuestion ? <span>{' · '}</span> : null}
              {view.mainQuestion ? <span>{view.mainQuestion}</span> : null}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => void fetchView()}
          className="inline-flex items-center gap-2 self-start rounded-xl border border-gray-200 bg-white px-3 py-2 text-label text-gray-700 transition-colors hover:bg-gray-50 sm:self-auto"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          Refresh
        </button>
      </div>

      {error && view ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-4 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-caption text-amber-800"
        >
          <span>Could not refresh the roster. Showing the last good view. {error}</span>
          <button
            type="button"
            onClick={() => void fetchView()}
            className="font-medium underline underline-offset-2"
          >
            Retry now
          </button>
        </div>
      ) : null}

      {error && !view && !loading ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-4 rounded-2xl border border-red-200 bg-red-50 px-4 py-4 text-body text-red-700"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void fetchView()}
            className="font-medium underline underline-offset-2"
          >
            Retry now
          </button>
        </div>
      ) : null}

      {loading && !view ? (
        <div aria-hidden="true" className="space-y-3">
          <div className="h-20 animate-pulse rounded-2xl bg-gray-100" />
          <div className="h-44 animate-pulse rounded-2xl bg-gray-100" />
        </div>
      ) : null}

      {view && (view.phase === 'no_job' || view.phase === 'no_group' || !view.provisioned) ? (
        <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 px-6 py-10 text-center">
          <p className="text-body text-gray-600">{view.message ?? 'No roundtable is ready yet.'}</p>
        </div>
      ) : null}

      {view && view.phase !== 'no_job' && view.phase !== 'no_group' && view.provisioned ? (
        <>
          <section aria-label="Roundtable status" className="rounded-2xl border border-gray-200 bg-white p-4">
            <p
              className="text-sub-heading text-gray-900"
              title={view.deadlineAt ? absoluteTime(view.deadlineAt) : undefined}
            >
              {view.headline}
            </p>
            {view.needsHelp.length > 0 ? (
              <p className="mt-1 text-caption text-amber-700">
                Needs help: {view.needsHelp.map((g) => `${g.displayName} (${g.reason})`).join(', ')}
              </p>
            ) : view.guestCount > 0 && view.readyCount === view.guestCount ? (
              <p className="mt-1 text-caption text-emerald-700">Everyone is ready.</p>
            ) : null}
          </section>

          <section aria-label="Guests" className="rounded-2xl border border-gray-200 bg-white p-4">
            <h2 className="text-sub-heading text-gray-900">Guests</h2>
            {view.guests.length === 0 ? (
              <p className="mt-2 text-body text-gray-600">No guests on this roundtable yet.</p>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="min-w-full text-left">
                  <caption className="sr-only">Roundtable guests</caption>
                  <thead>
                    <tr className="border-b border-gray-200 text-label text-gray-500">
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Guest
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Invitation
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Answers
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Sample
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Final delivery
                      </th>
                      <th scope="col" className="py-2 font-medium">
                        Status
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.guests.map((g, i) => (
                      <tr key={`${g.displayName}-${i}`} className="border-b border-gray-100 last:border-b-0">
                        <td className="py-2 pr-4 text-body font-medium whitespace-nowrap text-gray-900">
                          {g.displayName}
                        </td>
                        <td className="py-2 pr-4 text-body text-gray-700">{g.invitationLabel}</td>
                        <td className="py-2 pr-4 text-body text-gray-700">{g.answersLabel}</td>
                        <td className="py-2 pr-4 text-body text-gray-700">{g.sampleLabel}</td>
                        <td className="py-2 pr-4 text-body text-gray-700">{g.deliveryLabel}</td>
                        <td className="py-2">
                          <span
                            className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-badge whitespace-nowrap ${TONE_PILL[g.statusTone]}`}
                          >
                            {g.statusLabel}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {view.phase === 'waiting' ? (
            <section aria-label="Start now" className="rounded-2xl border border-gray-200 bg-white p-4">
              <h2 className="text-sub-heading text-gray-900">Start now</h2>
              {view.deadlinePassed && eligible ? (
                <p className="mt-1 text-caption text-amber-700">
                  The deadline has passed. At the deadline the engine starts with the ready guests.
                </p>
              ) : null}
              {eligible ? (
                <>
                  <p className="mt-2 text-caption text-gray-600">
                    Before you start, this is who the engine will put in the recording and who will miss it.
                  </p>
                  {view.preview ? (
                    <div className="mt-2 grid gap-3 sm:grid-cols-2">
                      <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3">
                        <h3 className="text-label text-emerald-800">In the recording</h3>
                        {view.preview.included.length > 0 ? (
                          <ul className="mt-1 space-y-0.5 text-body text-emerald-900">
                            {view.preview.included.map((name, i) => (
                              <li key={`${name}-${i}`}>{name}</li>
                            ))}
                          </ul>
                        ) : (
                          <p className="mt-1 text-body text-emerald-900">No one</p>
                        )}
                      </div>
                      <div className="rounded-xl border border-gray-200 bg-gray-50 p-3">
                        <h3 className="text-label text-gray-700">Will miss the recording</h3>
                        {view.preview.missed.length > 0 ? (
                          <ul className="mt-1 space-y-0.5 text-body text-gray-800">
                            {view.preview.missed.map((name, i) => (
                              <li key={`${name}-${i}`}>{name}</li>
                            ))}
                          </ul>
                        ) : (
                          <p className="mt-1 text-body text-gray-700">No one</p>
                        )}
                      </div>
                    </div>
                  ) : view.previewError ? (
                    <p
                      role="alert"
                      className="mt-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-caption text-red-700"
                    >
                      Preview unavailable: {view.previewError} Start now stays off until the engine can show who will
                      be included and who will miss the recording.
                    </p>
                  ) : (
                    <p className="mt-2 text-caption text-gray-500">Loading the preview from the engine...</p>
                  )}
                  <button
                    type="button"
                    onClick={() => void sendEvent('group_start')}
                    disabled={!view.canStartNow || busy || wasSent('group_start')}
                    aria-busy={pending === 'group_start'}
                    className={`mt-4 ${PRIMARY_BUTTON}`}
                  >
                    {pending === 'group_start' ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : null}
                    {pending === 'group_start' ? 'Sending...' : 'Start now'}
                  </button>
                </>
              ) : (
                <>
                  {view.minGuests > 0 ? (
                    <p className="mt-2 text-body text-gray-700">
                      Start now turns on when at least {view.minGuests} guests are ready. {view.readyCount} ready so
                      far.
                    </p>
                  ) : (
                    <p className="mt-2 text-body text-gray-700">
                      The roundtable guest minimum is missing, so Start now stays off.
                    </p>
                  )}
                  <button type="button" disabled className={`mt-4 ${PRIMARY_BUTTON}`}>
                    Start now
                  </button>
                </>
              )}
            </section>
          ) : null}

          {view.phase === 'deadline_missed' ? (
            <section aria-label="Deadline choices" className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
              <h2 className="text-sub-heading text-gray-900">The deadline passed with too few guests ready</h2>
              <p className="mt-1 text-body text-gray-700">
                {view.readyCount} of {view.guestCount} guests are ready and the roundtable needs at least{' '}
                {view.minGuests}. Choose one:
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => void sendEvent('group_extend')}
                  disabled={busy || wasSent('group_extend')}
                  aria-busy={pending === 'group_extend'}
                  className={SECONDARY_BUTTON}
                >
                  {pending === 'group_extend' ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : null}
                  {pending === 'group_extend' ? 'Sending...' : 'Extend deadline'}
                </button>
                <button
                  type="button"
                  onClick={() => setInviteOpen((open) => !open)}
                  disabled={busy || !view.canAddGuest}
                  className={SECONDARY_BUTTON}
                >
                  Invite another guest
                </button>
                <button
                  type="button"
                  onClick={() => void sendEvent('group_close')}
                  disabled={busy || wasSent('group_close')}
                  aria-busy={pending === 'group_close'}
                  className={DANGER_BUTTON}
                >
                  {pending === 'group_close' ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : null}
                  {pending === 'group_close' ? 'Sending...' : 'Close roundtable'}
                </button>
              </div>
              {!view.canAddGuest ? (
                <p className="mt-2 text-caption text-gray-600">
                  This roundtable already has the most guests it can hold ({view.maxGuests}).
                </p>
              ) : null}
              {inviteOpen && view.canAddGuest ? (
                <div className="mt-4 rounded-xl border border-gray-200 bg-white p-3">
                  <h3 className="text-label text-gray-900">Invite another guest</h3>
                  <div className="mt-2 grid gap-2 sm:grid-cols-3">
                    <label className="text-caption text-gray-700">
                      Name
                      <input
                        type="text"
                        value={inviteName}
                        onChange={(e: ChangeEvent<HTMLInputElement>) => setInviteName(e.target.value)}
                        autoComplete="off"
                        className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-body text-gray-900"
                      />
                    </label>
                    <label className="text-caption text-gray-700">
                      Email
                      <input
                        type="email"
                        value={inviteEmail}
                        onChange={(e: ChangeEvent<HTMLInputElement>) => setInviteEmail(e.target.value)}
                        autoComplete="off"
                        className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-body text-gray-900"
                      />
                    </label>
                    <label className="text-caption text-gray-700">
                      Mobile
                      <input
                        type="tel"
                        value={invitePhone}
                        onChange={(e: ChangeEvent<HTMLInputElement>) => setInvitePhone(e.target.value)}
                        autoComplete="off"
                        className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-body text-gray-900"
                      />
                    </label>
                  </div>
                  {formError ? (
                    <p role="alert" className="mt-2 text-caption text-red-700">
                      {formError}
                    </p>
                  ) : null}
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={submitInvite}
                      disabled={busy}
                      aria-busy={pending === 'guest_added'}
                      className={PRIMARY_BUTTON}
                    >
                      {pending === 'guest_added' ? (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      ) : null}
                      {pending === 'guest_added' ? 'Sending...' : 'Send invite request'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setInviteOpen(false);
                        setFormError(null);
                      }}
                      disabled={busy}
                      className="text-label text-gray-600 underline underline-offset-2 disabled:opacity-60"
                    >
                      Cancel
                    </button>
                  </div>
                  <p className="mt-2 text-caption text-gray-500">
                    The invite goes out by text and email through Convert and Flow. The engine adds the guest to this
                    roundtable.
                  </p>
                </div>
              ) : null}
            </section>
          ) : null}

          {view.phase === 'started' ? (
            <section aria-label="Recording" className="rounded-2xl border border-gray-200 bg-white p-4">
              <h2 className="text-sub-heading text-gray-900">Recording started</h2>
              <p className="mt-1 text-body text-gray-700">
                The recording cast is frozen. Guests marked Generating episode are in the recording. Nobody is late
                while the engine is working.
              </p>
            </section>
          ) : null}

          {view.phase === 'closed' ? (
            <section aria-label="Closed" className="rounded-2xl border border-gray-200 bg-white p-4">
              <p className="text-body text-gray-700">This roundtable is closed.</p>
            </section>
          ) : null}

          {feedback ? (
            <p
              role="status"
              aria-live="polite"
              className={`text-caption ${feedback.ok ? 'text-emerald-700' : 'text-red-700'}`}
            >
              {feedback.message}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
