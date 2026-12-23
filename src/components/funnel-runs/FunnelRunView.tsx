'use client';

/**
 * F54: one campaign, as the owner sees it. Everything on the page is a stored
 * record from the read route, the reports route and readCampaignFacts(); the page
 * draws no chart, runs no page HTML and moves no card. Its one write is the working
 * mode, sent as a command through the actions route.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { readCampaignFacts } from '@/app/funnel-runs/actions';
import { StatusPill } from '@/components/kanban/StatusPill';
import { FUNNEL_MENU_LABEL, FUNNEL_OPEN_PATH_PREFIX } from '@/lib/funnel-surfaces';
import type { FunnelAlert, FunnelFigure } from '@/lib/funnel-runs';
import {
  ALERT_STATE_WORDS,
  ALERT_WORDS,
  APPROVAL_WORDS,
  BUILD_WORDS,
  CARD_STATE_WORDS,
  CLOSED_WORDS,
  DELIVERY_WORDS,
  EXPERIMENT_WORDS,
  FRESH_WORDS,
  MODE_WORDS,
  NONE_YET,
  NOT_KNOWN,
  PAGE_STATE_WORDS,
  PICTURE_WORDS,
  REPORT_WORDS,
  STEP_STATE_WORDS,
  VERDICT_WORDS,
  currentAlerts,
  currentRouting,
  dictOf,
  figureWords,
  latestEvent,
  linesOf,
  listOf,
  safeLine,
  say,
  textOf,
  wordsOf,
  type CampaignFacts,
  type Dict,
} from './records';

interface RunView {
  mode: string | null;
  pending_actions: Array<{ command_id: string; action: string }>;
  events: Dict[];
  goal: string | null;
  cards: Array<{
    id: string; title: string; status: string; stage_slug: string;
    description?: string | null; block_reason?: string | null; archived_at?: string | null;
  }>;
  figures: FunnelFigure[];
  routing: unknown;
  alerts: FunnelAlert[];
}
interface Loaded {
  state: 'open';
  facts: CampaignFacts;
  run: RunView;
  /** Null when only the reports could not be read. */
  reports: Dict | null;
  checkedAt: string;
  /** The last try to read again failed; what is shown is from checkedAt. */
  late: boolean;
}
type View = { state: 'loading' } | { state: 'closed'; why: keyof typeof CLOSED_WORDS } | Loaded;

const PANEL = 'rounded-2xl border border-gray-200 bg-white p-5 shadow-sm';
const FOCUS = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700';
const BUTTON = `rounded-xl border-2 border-brand-700 px-4 py-2 text-base font-semibold text-brand-800 hover:bg-brand-50 aria-disabled:cursor-not-allowed aria-disabled:border-gray-300 aria-disabled:text-gray-600 ${FOCUS}`;
const LINK = `font-medium text-brand-800 underline break-words ${FOCUS}`;
const NOTICE = 'rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-base text-amber-900';
const ACTIVITY_STEP = 50;

export function FunnelRunView({ runId }: { runId: string }) {
  const [view, setView] = useState<View>({ state: 'loading' });
  const [notice, setNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sentCommand, setSentCommand] = useState<string | null>(null);
  const reading = useRef<AbortController | null>(null);
  /** The client this page was opened for. Anything else shuts the page for good. */
  const openedFor = useRef<string | null>(null);
  /** One request key for one wanted change, kept until an answer arrives, so a retry sends nothing twice. */
  const request = useRef<{ mode: string; key: string } | null>(null);
  const address = `/api/funnel-runs/${encodeURIComponent(runId)}`;

  const refresh = useCallback(async (again = false) => {
    if (reading.current && !again) return;
    reading.current?.abort();
    const mine = new AbortController();
    reading.current = mine;
    const read = (path: string) => fetch(path, { cache: 'no-store', credentials: 'same-origin', signal: mine.signal });
    try {
      const facts = await readCampaignFacts(runId);
      if (reading.current !== mine) return;
      if (openedFor.current && (facts.ok ? facts.client.id !== openedFor.current : facts.problem === 'other_client')) {
        return setView({ state: 'closed', why: 'switched' });
      }
      if (!facts.ok) return setView({ state: 'closed', why: facts.problem });
      const [runAnswer, reportsAnswer] = await Promise.all([read(address), read(`${address}/reports`).catch(() => null)]);
      if (reading.current !== mine) return;
      if (runAnswer.status === 401 || runAnswer.status === 403) return setView({ state: 'closed', why: 'denied' });
      if (runAnswer.status === 404) return setView({ state: 'closed', why: 'not_found' });
      if (!runAnswer.ok) throw new Error(`read route answered ${runAnswer.status}`);
      const run = (await runAnswer.json()) as RunView;
      const reports = reportsAnswer?.ok ? ((await reportsAnswer.json()) as Dict) : null;
      if (reading.current !== mine) return;
      openedFor.current = facts.client.id;
      setView({ state: 'open', facts, run, reports, checkedAt: new Date().toISOString(), late: false });
    } catch {
      if (reading.current !== mine) return;
      setView((was) => (was.state === 'open' ? { ...was, late: true } : { state: 'closed', why: 'unreachable' }));
    } finally {
      if (reading.current === mine) reading.current = null;
    }
  }, [address, runId]);

  useEffect(() => {
    void refresh();
    return () => {
      reading.current?.abort();
      reading.current = null;
    };
  }, [refresh]);

  const open = view.state === 'open';
  const modeCommand = open ? view.run.pending_actions.find((c) => c.action === 'campaign.set_mode') : undefined;
  const waiting = modeCommand !== undefined;
  useEffect(() => {
    if (!open) return undefined;
    const again = () => void refresh();
    const timer = setInterval(again, waiting ? 5_000 : 30_000);
    // Coming back to this tab is when a client switched in another tab is noticed.
    window.addEventListener('focus', again);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', again);
    };
  }, [open, waiting, refresh]);

  const sendMode = async (mode: string) => {
    setSending(true);
    setNotice(null);
    if (request.current?.mode !== mode) {
      request.current = { mode, key: `view-${Date.now()}-${Math.random().toString(36).slice(2)}` };
    }
    try {
      // The picked client is read again right before the write, so an old page never writes for a new client.
      const facts = await readCampaignFacts(runId);
      if (facts.ok && facts.client.id === openedFor.current) {
        const answer = await fetch(`/api/funnel-runs/${encodeURIComponent(runId)}/actions`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'campaign.set_mode', inputs: { working_mode: mode }, request_key: request.current.key }),
        });
        const body = dictOf(await answer.json().catch(() => null));
        if (answer.ok) {
          request.current = null;
          setSentCommand(textOf(dictOf(body.command).command_id));
        } else if (answer.status === 403) setNotice('Only the account owner can change this.');
        else if (body.error === 'missing_prerequisite') setNotice('This campaign is not set up for changes yet.');
        else setNotice('That did not go through. Please try again.');
      }
      await refresh(true);
    } catch {
      setNotice('That did not go through. Please try again.');
    } finally {
      setSending(false);
    }
  };

  return (
    <main className="mx-auto max-w-4xl space-y-6 px-4 py-8 text-base text-gray-900">
      <nav aria-label="Back">
        <Link href={FUNNEL_OPEN_PATH_PREFIX} className={LINK}>Back to {FUNNEL_MENU_LABEL}</Link>
      </nav>
      {view.state === 'loading' ? <p role="status">Loading your campaign…</p> : null}
      {view.state === 'closed' ? (
        <div role="alert" className={PANEL} data-testid="funnel-closed" data-why={view.why}>
          <h1 className="text-2xl font-bold">{CLOSED_WORDS[view.why].title}</h1>
          <p className="mt-2 text-gray-700">{CLOSED_WORDS[view.why].says}</p>
          {view.why === 'unreachable' ? (
            <button type="button" className={`mt-4 ${BUTTON}`} onClick={() => { setView({ state: 'loading' }); void refresh(true); }}>
              Try again
            </button>
          ) : null}
        </div>
      ) : null}
      {open ? (
        <Campaign
          view={view}
          mode={(
            <ModePanel
              mode={view.run.mode}
              busy={sending || waiting}
              notice={notice ?? refusalOf(view.run.events, sentCommand)}
              onSwitch={sendMode}
            />
          )}
        />
      ) : null}
    </main>
  );
}

/** What the engine answered when it said no to the change this page sent. */
function refusalOf(events: Dict[], commandId: string | null): string | null {
  const answer = commandId ? events.find((e) => e.command_id === commandId && e.command_outcome === 'refused') : undefined;
  return answer ? `That change was not made. ${safeLine(answer.line)}` : null;
}

function Panel({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={`funnel-${id}`} className={PANEL} data-testid={`funnel-${id}`}>
      <h2 id={`funnel-${id}`} className="mb-3 text-xl font-semibold">{title}</h2>
      {children}
    </section>
  );
}

const none = (text = NONE_YET) => <p className="text-gray-700">{text}</p>;

function When({ at }: { at: unknown }) {
  const time = textOf(at);
  const date = time ? new Date(time) : null;
  if (!date || Number.isNaN(date.getTime())) return <>{NOT_KNOWN}</>;
  return <time dateTime={date.toISOString()}>{date.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}</time>;
}

function Period({ period }: { period: unknown }) {
  const { start, end } = dictOf(period);
  return textOf(start) && textOf(end) ? <><When at={start} /> to <When at={end} /></> : <>{NOT_KNOWN}</>;
}

function Figures({ figures }: { figures: Dict[] }) {
  return (
    <dl className="space-y-2">
      {figures.map((raw, i) => {
        const figure = raw as unknown as FunnelFigure;
        return (
          <div key={`${figure.name}-${i}`} data-testid="funnel-figure">
            <dt className="font-medium">{wordsOf(figure.name)}</dt>
            <dd className="text-gray-700">
              {figureWords(figure)}{figure.note ? ` ${safeLine(figure.note)}` : ''} <span>From: {wordsOf(safeLine(figure.source))}</span>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function Pictures({ pictures, title, base }: { pictures: Dict[]; title: string; base: string }) {
  if (pictures.length === 0) return none('No pictures are stored for this yet.');
  return (
    <ul className="mt-3 grid gap-4 sm:grid-cols-2">
      {pictures.map((picture) => <li key={String(picture.file)}><Picture picture={picture} title={title} base={base} /></li>)}
    </ul>
  );
}

function Picture({ picture, title, base }: { picture: Dict; title: string; base: string }) {
  const [broken, setBroken] = useState(false);
  const words = say(PICTURE_WORDS, textOf(picture.view));
  return (
    <figure>
      {broken ? <p className="text-gray-700">This picture could not be opened.</p> : (
        <img
          src={`/api/files/preview?path=${encodeURIComponent(`${base}/${picture.file}`)}`}
          alt={`${title}. ${words}`}
          loading="lazy"
          onError={() => setBroken(true)}
          className="max-h-[40rem] w-full rounded-lg border border-gray-200 object-contain object-top"
        />
      )}
      <figcaption className="mt-1 text-sm text-gray-700">{words}</figcaption>
    </figure>
  );
}

function ModePanel({ mode, busy, notice, onSwitch }: {
  mode: string | null; busy: boolean; notice: string | null; onSwitch: (mode: string) => void;
}) {
  const now = mode ? MODE_WORDS[mode] : undefined;
  const other = mode === 'do_it_for_me' ? 'drive_it_myself' : 'do_it_for_me';
  return (
    <Panel id="mode" title="How we work">
      <p><strong data-testid="funnel-mode-name">{now?.name ?? NOT_KNOWN}</strong></p>
      {now ? <p className="mt-1 text-gray-700">{now.says}</p> : null}
      {/* aria-disabled, not disabled: a disabled button drops the keyboard user's place. */}
      <button type="button" aria-disabled={busy} onClick={() => { if (!busy) onSwitch(other); }} className={`mt-4 ${BUTTON}`}>
        Switch to “{MODE_WORDS[other].name}”
      </button>
      <p role="status" className="mt-2 min-h-6 text-gray-800">{busy ? 'Working on it' : notice}</p>
    </Panel>
  );
}

function Campaign({ view, mode }: { view: Loaded; mode: ReactNode }) {
  const { facts, run, checkedAt } = view;
  const events = run.events;
  const numbers = dictOf(latestEvent(events, 'numbers')?.body);
  const figures = numbers.figures ? listOf(numbers.figures) : (run.figures as unknown as Dict[]);
  const sources = numbers.freshness ? listOf(numbers.freshness) : listOf(view.reports?.freshness);
  const routing = currentRouting(run.routing, events);
  const live = routing?.pages.filter((p) => p.state === 'published' && p.address) ?? [];
  const alerts = currentAlerts(run.alerts, events);
  const recommendation = dictOf(dictOf(latestEvent(events, 'recommendation')?.body).recommendation);
  const kept = linesOf(recommendation.kept_the_same);
  const reports = listOf(view.reports?.reports);
  const checkIn = dictOf(latestEvent(events, 'check_in')?.body);
  const missed = textOf(checkIn.next_due_at) !== null && String(checkIn.next_due_at) < checkedAt;
  const old = sources.some((s) => s.state !== 'fresh');

  const ads = currentAds(events);

  const history = [
    ...events.filter((e) => e.event_type === 'mode').map((e) => ({
      at: e.occurred_at, says: `How we work is now “${MODE_WORDS[String(dictOf(e.body).working_mode)]?.name ?? NOT_KNOWN}”`,
    })),
    // A step counts as a change only with the stored result that proves it.
    ...events.filter((e) => e.event_type === 'step' && e.state === 'done' && textOf(e.result_ref)).map((e) => ({
      at: e.occurred_at, says: safeLine(e.line),
    })),
    ...facts.decisions.map((d) => ({
      at: d.decidedAt, says: `Test read: ${say(VERDICT_WORDS, d.verdict)}.${d.reason ? ` ${safeLine(d.reason)}` : ''}`,
    })),
  ].sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));

  return (
    <>
      <header className="space-y-2">
        <h1 className="text-3xl font-bold">{safeLine(facts.offer ?? run.goal ?? 'Campaign with no name yet')}</h1>
        <p><strong>Client:</strong> {facts.client.name}</p>
        <p><strong>Goal:</strong> {run.goal ? safeLine(run.goal) : 'No goal is set yet'}</p>
        <p>
          <strong>Live address:</strong>{' '}
          {live.length === 0 ? 'Nothing is live yet' : live.map((p) => <Address key={p.key} url={p.address!} />)}
        </p>
        <p className="text-gray-700">Last read: <When at={checkedAt} /></p>
        {facts.practice ? (
          <p className={NOTICE} data-testid="funnel-practice">This is a practice run. No real people, ads or money are in it.</p>
        ) : null}
        {view.late ? (
          <p role="status" className={NOTICE} data-testid="funnel-late">This page may be old. We could not read it again.</p>
        ) : null}
        {old ? <p role="status" className={NOTICE} data-testid="funnel-stale">Some numbers here are old or missing. See “Numbers”.</p> : null}
        {missed ? <p role="status" className={NOTICE}>The campaign engine missed its last check. Things here may be old.</p> : null}
      </header>

      <Panel id="status" title="Where things stand">
        <dl className="grid gap-4 sm:grid-cols-3">
          {([['Building', BUILD_WORDS, facts.build], ['Ads', DELIVERY_WORDS, facts.delivery], ['Test', EXPERIMENT_WORDS, facts.experiment]] as const).map(
            ([name, words, state]) => (
              <div key={name}><dt className="font-medium">{name}</dt><dd className="text-gray-700">{say(words, state)}</dd></div>
            ),
          )}
        </dl>
        <p className="mt-3 text-gray-700">These three are separate. Built pages do not mean the ads are running.</p>
      </Panel>

      {mode}

      <Panel id="approvals" title="Your approvals">
        {facts.approvals.length === 0 ? none() : (
          <ul className="space-y-3">
            {facts.approvals.map((a) => (
              <li key={a.id}>
                {a.path ? <Link href={a.path} className={LINK}>{a.title}</Link> : <strong>{a.title}</strong>}
                <span className="block text-gray-700">{say(APPROVAL_WORDS, a.status)}{a.decidedAt ? <>, <When at={a.decidedAt} /></> : null}</span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel id="cards" title="The work, stage by stage">
        {run.cards.length === 0 ? none() : (
          <ol className="space-y-3">
            {run.cards.map((card) => (
              <li key={card.id} data-testid="funnel-card" data-stage={card.stage_slug}>
                <Link href={`/tasks/all?task=${encodeURIComponent(card.id)}`} className={LINK}>
                  {card.stage_slug === 'main' ? 'The whole campaign' : card.title}
                </Link>{' '}
                {card.archived_at ? <span>Put away</span> : <StatusPill status={card.status} />}
                <span className="block text-gray-700">{cardLine(card)}</span>
              </li>
            ))}
          </ol>
        )}
      </Panel>

      <Panel id="recommendation" title="What to do next">
        {textOf(recommendation.action) ? (
          <>
            <p className="text-lg font-semibold">{safeLine(recommendation.action)}</p>
            <p className="mt-1">{safeLine(recommendation.reason)}</p>
            <p className="mt-1 text-gray-700">For: {safeLine(recommendation.affected_group)}</p>
            {kept.length > 0 ? <p className="text-gray-700">Stays the same: {safeLine(kept.join(', '))}</p> : null}
            <p className="text-gray-700">Made: <When at={recommendation.made_at} /></p>
          </>
        ) : none()}
      </Panel>

      <Panel id="ads" title="Your ads">
        {ads.length === 0 ? none() : (
          <ul className="space-y-6">
            {ads.map((ad) => (
              <li key={String(ad.event_id)}>
                <h3 className="text-lg font-semibold">{safeLine(ad.title)}</h3>
                <p className="text-gray-700">{say(CARD_STATE_WORDS, textOf(ad.state))}</p>
                <CardWords card={ad} />
                <Pictures pictures={listOf(ad.pictures)} title={safeLine(ad.title)} base={facts.fileBase} />
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel id="numbers" title="Numbers">
        <p><strong>Time covered:</strong> <Period period={numbers.period} /></p>
        {figures.length === 0 ? <div className="mt-2">{none()}</div> : <div className="mt-3"><Figures figures={figures} /></div>}
        <h3 className="mt-4 font-semibold">How new they are</h3>
        {sources.length === 0 ? none(NOT_KNOWN) : (
          <ul>
            {sources.map((s, i) => (
              <li key={i}>
                {wordsOf(s.source)}: {say(FRESH_WORDS, textOf(s.state))}
                {textOf(s.last_good_at) ? <>. Last read <When at={s.last_good_at} /></> : null}
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel id="routing" title="Where visitors go">
        {!routing ? none() : (
          <>
            <p><strong>Main address:</strong> {routing.mainAddress ? <Address url={routing.mainAddress} /> : 'Not set yet'}</p>
            {routing.pages.length === 0 ? null : (
              <ul className="mt-3 space-y-4">
                {routing.pages.map((page) => (
                  <li key={page.key} data-testid="funnel-page">
                    <h3 className="font-semibold">{wordsOf(page.key)}{page.isDefault ? ' (everyone else goes here)' : ''}</h3>
                    <p>{say(PAGE_STATE_WORDS, page.state)}. {page.address ? <Address url={page.address} /> : 'No address yet'}</p>
                    <p className="text-gray-700">{page.rules.length > 0 ? `Shown for: ${page.rules.join('. ')}` : 'No rule. It fits anyone.'}</p>
                    <p className="text-gray-700">
                      {page.versions.map((v) => `Version ${v.version}, draft ${v.revision}`).join('. ')}
                      {page.versions.length < 2 ? '. No second version yet' : ''}
                    </p>
                    <p className="text-gray-700">Test: {page.test ?? 'none'}</p>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Panel>

      <Panel id="alerts" title="Alerts">
        {alerts.length === 0 ? none('No open alerts.') : (
          <ul className="space-y-3">
            {alerts.map((alert) => (
              <li key={alert.repeat_key} data-testid="funnel-alert">
                <strong>{say(ALERT_WORDS, alert.alert_kind)}</strong>{alert.page_key ? ` (${wordsOf(alert.page_key)} page)` : ''}:{' '}
                {say(ALERT_STATE_WORDS, alert.state)}
                <span className="block">{safeLine(alert.line)}</span>
                <span className="block text-gray-700">Last seen: <When at={alert.last_seen_at} /></span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel id="reports" title="Reports">
        {view.reports === null ? none('We could not read the reports just now.') : reports.length === 0 ? none() : (
          <ul className="space-y-4">
            {reports.map((report) => (
              <li key={`${report.report_id}-${report.revision}`}>
                <h3 className="font-semibold"><Period period={report.period} /></h3>
                <p className="text-gray-700">
                  {say(REPORT_WORDS, textOf(report.provider_status))}{textOf(report.corrects_report_id) ? ' This one corrects an earlier report.' : ''}
                </p>
                <Figures figures={listOf(report.metrics)} />
                {linesOf(report.missing_counts).map((line) => <p key={line}>Missing: {safeLine(line)}</p>)}
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Activity events={events} base={facts.fileBase} />

      <Panel id="history" title="What changed">
        {history.length === 0 ? none() : (
          <ol className="space-y-2">
            {history.map((h, i) => <li key={i}><When at={h.at} />: {h.says}</li>)}
          </ol>
        )}
      </Panel>
    </>
  );
}

/**
 * Each ad's stored card with the highest revision, then the later event of that revision; events
 * can arrive out of order. The engine names a revision when it offers ads and none when it writes,
 * drafts or launches them, so a card without one is about the newest revision told by its time.
 */
function currentAds(events: Dict[]): Dict[] {
  const adOf = (card: Dict) => String(dictOf(card.record).id);
  const cards = events.filter((e) => e.event_type === 'card' && e.card_kind === 'ad');
  const best = new Map(cards.map((card) => [adOf(card), { revision: 0, card }]));
  for (const card of cards.sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)))) {
    const known = best.get(adOf(card))!;
    const revision = Number(dictOf(card.record).revision) || known.revision;
    if (revision >= known.revision) best.set(adOf(card), { revision, card });
  }
  return Array.from(best.values(), (ad) => ad.card);
}

/** The card's own words: why it is blocked, else its plain line (the second line K01 writes). */
function cardLine(card: RunView['cards'][number]): string {
  if (card.status === 'blocked' && card.block_reason) return safeLine(card.block_reason);
  return safeLine((card.description ?? '').split('\n')[1] ?? '');
}

function Address({ url }: { url: string }) {
  return <a href={url} target="_blank" rel="noopener noreferrer" className={`mr-3 ${LINK}`}>{url}</a>;
}

function CardWords({ card }: { card: Dict }) {
  const content = dictOf(card.content);
  return (
    <>
      {textOf(content.text) ? <p className="mt-1 whitespace-pre-wrap">{safeLine(content.text)}</p> : null}
      {linesOf(content.lines).map((line) => <p key={line} className="mt-1">{safeLine(line)}</p>)}
      {listOf(content.audiences).map((a) => <p key={String(a.name)} className="mt-1">{safeLine(a.name)}: {safeLine(a.reason)}</p>)}
      {linesOf(content.choices).length > 0 ? <p className="mt-1">Choices: {safeLine(linesOf(content.choices).join(', '))}</p> : null}
    </>
  );
}

/** Stored step and card events, newest first. A visitor's own record is never listed. */
function Activity({ events, base }: { events: Dict[]; base: string }) {
  const [shown, setShown] = useState(ACTIVITY_STEP);
  const rows = events
    .filter((e) => e.event_type === 'step' || (e.event_type === 'card' && dictOf(e.record).kind !== 'contact_record'))
    .reverse()
    .sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
  return (
    <Panel id="activity" title="Activity">
      {rows.length === 0 ? none() : (
        <ol className="space-y-3">
          {rows.slice(0, shown).map((event) => (
            <li key={String(event.event_id)} data-testid="funnel-event" data-event={String(event.event_id)}>
              {event.event_type === 'step' ? (
                <p>{safeLine(event.line)} <span className="text-gray-700">({say(STEP_STATE_WORDS, textOf(event.state))})</span></p>
              ) : <CardRow card={event} base={base} />}
              <p className="text-sm text-gray-700"><When at={event.occurred_at} /></p>
            </li>
          ))}
        </ol>
      )}
      {rows.length > shown ? (
        <button type="button" className={`mt-4 ${BUTTON}`} onClick={() => setShown(shown + ACTIVITY_STEP)}>Show older activity</button>
      ) : null}
    </Panel>
  );
}

function CardRow({ card, base }: { card: Dict; base: string }) {
  const [open, setOpen] = useState(false);
  const title = safeLine(card.title);
  return (
    <>
      <p><strong>{title}</strong> <span className="text-gray-700">({say(CARD_STATE_WORDS, textOf(card.state))})</span></p>
      <CardWords card={card} />
      {card.card_kind === 'page' ? (
        <>
          <button type="button" aria-expanded={open} className={`mt-2 ${BUTTON}`} onClick={() => setOpen(!open)}>
            {open ? 'Close' : 'Open'}<span className="sr-only"> {title}</span>
          </button>
          {open ? <Pictures pictures={listOf(card.pictures)} title={title} base={base} /> : null}
        </>
      ) : null}
    </>
  );
}
