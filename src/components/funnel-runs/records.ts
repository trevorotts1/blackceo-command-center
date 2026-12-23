/**
 * F54: how the campaign view reads stored records, and the plain words it says
 * them in. Pure, so the browser, the server and the "waiting on you" list share it.
 *
 * The events route stores routing, alert, numbers and recommendation events as
 * they arrive; the tables behind the read route's `routing`, `alerts` and
 * `figures` are filled separately. Each reader below takes both and keeps the
 * newer record, so a panel never says "none yet" about something that is stored.
 */
import { isFunnelObject } from '@/lib/funnel-commands';
import type { FunnelAlert, FunnelFigure } from '@/lib/funnel-runs';

export type Dict = Record<string, unknown>;

export const dictOf = (v: unknown): Dict => (isFunnelObject(v) ? v : {});
export const listOf = (v: unknown): Dict[] => (Array.isArray(v) ? v.filter(isFunnelObject) : []);
export const linesOf = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
export const textOf = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** What the server adds to the read route: see src/app/funnel-runs/_lib/server.ts. */
export interface CampaignFacts {
  ok: true;
  client: { id: string; name: string };
  offer: string | null;
  build: string | null;
  delivery: string | null;
  experiment: string | null;
  /** The stored record says this run used test data, not real visitors or money. */
  practice: boolean;
  /** The folder stored pictures are named under, as the file preview route reads it. */
  fileBase: string;
  approvals: Array<{ id: string; title: string; status: string; decidedAt: string | null; path: string | null }>;
  decisions: Array<{ verdict: string; reason: string | null; decidedAt: string | null }>;
}
export type ViewProblem = 'denied' | 'not_found' | 'other_client';
export type CampaignFactsAnswer = CampaignFacts | { ok: false; problem: ViewProblem };

// ── Stored records ──────────────────────────────────────────────────────────

/**
 * The newest event of one type; events can arrive out of order. With the name of the
 * record in its body, the highest revision wins, then the later event of that revision.
 */
export function latestEvent(events: Dict[], type: string, record?: string): Dict | null {
  const revision = (e: Dict) => (record ? Number(dictOf(dictOf(e.body)[record]).revision) || 0 : 0);
  return events
    .filter((e) => e.event_type === type)
    .reduce<Dict | null>((best, e) => {
      if (!best) return e;
      const ahead = revision(best) - revision(e);
      return ahead > 0 || (ahead === 0 && String(best.occurred_at) > String(e.occurred_at)) ? best : e;
    }, null);
}

/** One entry for each alert, its newest stored state; recovered ones are left out. */
export function currentAlerts(projected: FunnelAlert[], events: Dict[]): FunnelAlert[] {
  const byKey = new Map(projected.map((alert) => [alert.repeat_key, alert]));
  for (const event of events) {
    if (event.event_type !== 'alert') continue;
    const alert = dictOf(dictOf(event.body).alert) as unknown as FunnelAlert;
    const known = byKey.get(alert.repeat_key);
    if (!known || alert.last_seen_at >= known.last_seen_at) byKey.set(alert.repeat_key, alert);
  }
  return Array.from(byKey.values())
    .filter((alert) => alert.state !== 'recovered')
    .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at));
}

export interface RoutingPage {
  key: string;
  address: string | null;
  rules: string[];
  state: string;
  versions: Array<{ version: string; revision: number }>;
  isDefault: boolean;
  test: string | null;
}
export interface Routing { mainAddress: string | null; pages: RoutingPage[] }

const RULE_WORDS: Record<string, string> = {
  audience_tag: 'Audience', keyword: 'Search words', campaign: 'Ad campaign', ad_group: 'Ad group',
  ad: 'Ad', device: 'Device', dates: 'Dates', days: 'Days', hours: 'Hours of the day',
};

function rulesOf(raw: unknown): string[] {
  const rules = dictOf(raw);
  return Object.keys(RULE_WORDS).filter((key) => rules[key] !== undefined).map((key) => {
    const value = rules[key];
    const said = Array.isArray(value) ? value.join(', ')
      : isFunnelObject(value) ? `${value.from} to ${value.to}` : String(value);
    return `${RULE_WORDS[key]}: ${said}`;
  });
}

/** Where visitors go, from the newer of the stored destination and the newest routing event. */
export function currentRouting(projected: unknown, events: Dict[]): Routing | null {
  const table = isFunnelObject(projected) ? projected : null;
  const body = dictOf(latestEvent(events, 'routing', 'destination')?.body);
  const told = isFunnelObject(body.destination) ? body.destination : null;
  const record = told && (!table || Number(told.revision) >= Number(table.revision)) ? told : table;
  if (!record) return null;

  const tests = new Map<string, string | null>(
    record === told
      ? listOf(body.active_tests).map((t) => [String(t.page_key), null])
      : listOf(record.active_tests).map((t) => [String(dictOf(t.scope).page_key), textOf(t.state)]),
  );
  const pages = listOf(record.pages).map((page) => ({
    key: String(page.page_key),
    address: textOf(page.address),
    rules: rulesOf(page.rules),
    state: String(page.state),
    versions: listOf(page.versions).map((v) => ({ version: String(v.version), revision: Number(v.revision) })),
    isDefault: page.page_key === record.default_page_key,
    test: tests.has(String(page.page_key)) ? say(EXPERIMENT_WORDS, tests.get(String(page.page_key)) ?? 'collecting') : null,
  }));
  // A target can also be the engine's own page id, which is not an address.
  const main = [textOf(record.main_address), textOf(dictOf(record.target).ref)].find((a) => a && /^https:\/\//.test(a));
  return { mainAddress: main ?? pages.find((p) => p.isDefault)?.address ?? null, pages };
}

// ── Plain words ─────────────────────────────────────────────────────────────

export const NOT_KNOWN = 'Not known yet';
export const NONE_YET = 'None yet.';

export const BUILD_WORDS: Record<string, string> = {
  draft: 'Still being made', waiting: 'Waiting', verified: 'Built and checked', failed: 'Stopped with a problem',
};
export const DELIVERY_WORDS: Record<string, string> = {
  absent: 'No ads yet', draft: 'Drafts only, not running', submitted: 'Sent in for review', under_review: 'Being reviewed',
  live: 'Running', paused: 'Paused', rejected: 'Turned down', unknown: NOT_KNOWN,
};
export const EXPERIMENT_WORDS: Record<string, string> = {
  none: 'No test', planned: 'Planned, not started', collecting: 'Running', holding: 'On hold',
  closed_to_analysis: 'Closed, now being read', awaiting_outcome_maturity: 'Waiting for late sign-ups',
  awaiting_decision: 'Waiting for a decision', switching: 'Changing pages', verified: 'Finished and checked',
  restored: 'Put back as it was', unresolved: 'Not settled',
};
export const MODE_WORDS: Record<string, { name: string; says: string }> = {
  do_it_for_me: { name: 'Do it for me', says: 'Your agent does the work. It stops when it needs your yes.' },
  drive_it_myself: { name: 'Let me drive', says: 'You ask for one step at a time. Your agent does it, then stops.' },
};
export const ALERT_WORDS: Record<string, string> = {
  page_error_spike: 'Page errors', tracking_stopped: 'Tracking stopped', slow_page: 'Slow page',
  ad_account_disconnected: 'Ad account not connected', integration_disconnected: 'A tool is not connected',
};
export const ALERT_STATE_WORDS: Record<string, string> = { open: 'Open', acknowledged: 'Seen and being fixed' };
export const APPROVAL_WORDS: Record<string, string> = {
  pending: 'Waiting on you', approved: 'You said yes', changes_requested: 'You asked for changes',
  expired: 'Ran out of time', revoked: 'You took it back', superseded: 'Replaced by a newer one',
};
export const APPROVAL_KIND_WORDS: Record<string, string> = {
  plan_build: 'Build the plan', paid_asset_budget: 'Pay for pictures or video', publish: 'Put a page live',
  automation_write: 'Set up follow-up', traffic_routing: 'Change where visitors go', paid_launch: 'Start the ads',
  report_delivery: 'Send a report',
};
export const VERDICT_WORDS: Record<string, string> = {
  wait: 'Wait for more numbers', repair: 'Fix a problem first', keep_a: 'Keep version A',
  inconclusive: 'No clear winner', recommend_b: 'Use version B',
};
export const PAGE_STATE_WORDS: Record<string, string> = { draft: 'Draft', published: 'Live', retired: 'No longer used' };
export const STEP_STATE_WORDS: Record<string, string> = {
  waiting: 'Waiting', now: 'Working on it', done: 'Done', failed: 'Did not work',
};
export const CARD_STATE_WORDS: Record<string, string> = {
  draft: 'Draft', waiting_on_owner: 'Waiting on you', blocked: 'Stuck', ready: 'Ready', live: 'Live', done: 'Done',
};
export const PICTURE_WORDS: Record<string, string> = {
  phone: 'On a phone', desktop: 'On a computer', creative: 'Ad picture', form: 'The form',
};
export const FRESH_WORDS: Record<string, string> = { fresh: 'Up to date', stale: 'Out of date', missing: 'Nothing yet' };
export const REPORT_WORDS: Record<string, string> = {
  not_sent: 'Not sent', sent: 'Sent. We cannot tell if it was read.', delivered: 'Delivered',
  failed: 'It did not send', unknown: 'We do not know if it was sent',
};
export const CLOSED_WORDS: Record<ViewProblem | 'switched' | 'unreachable', { title: string; says: string }> = {
  denied: { title: 'Please sign in', says: 'Sign in as the account owner to see this.' },
  not_found: { title: 'We cannot find this campaign', says: 'It is not on the list for this client.' },
  other_client: { title: 'Another client is picked', says: 'This list is for the client this box belongs to. Pick that client to see it.' },
  switched: { title: 'You switched clients', says: 'We closed this page so you do not act for the wrong client.' },
  unreachable: { title: 'We could not load this', says: 'Nothing was changed. Please try again.' },
};

export const say = (words: Record<string, string>, key: string | null | undefined): string =>
  (key ? words[key] : undefined) ?? NOT_KNOWN;

/** An id such as `cost_per_registration` as words. */
export function wordsOf(id: unknown): string {
  const words = String(id ?? '').replace(/[_.:-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[A-Za-z]{2,}/g;
const PHONE = /\+\d[\d ().-]{7,}\d/g;
/** A stored line as the view prints it: a visitor's e-mail address or phone number never shows. */
export const safeLine = (v: unknown): string => String(v ?? '').replace(EMAIL, '(hidden)').replace(PHONE, '(hidden)');

/**
 * One number with what it was counted from. A count is never shown as a share
 * without its total, a rate with no total is not shown, and a missing number is
 * never shown as zero.
 */
export function figureWords(figure: Pick<FunnelFigure, 'name' | 'value' | 'count' | 'denominator' | 'currency'>): string {
  const { value, count, denominator, currency } = figure;
  if (currency && value !== null) {
    const money = new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(value);
    return denominator === null ? `${money} in all` : `${money}, worked out from ${denominator}`;
  }
  if (count !== null && denominator !== null) {
    return denominator > 0 ? `${count} of ${denominator} (${Math.round((count / denominator) * 1000) / 10}%)` : `${count} of 0`;
  }
  if (count !== null) return `${count} counted. The total is not known.`;
  if (value !== null) {
    return denominator === null ? 'Not shown. We do not know the total behind it.' : `${value}, worked out from ${denominator}`;
  }
  return /spend|cost/.test(figure.name) ? 'Spend unknown' : 'Not counted';
}
