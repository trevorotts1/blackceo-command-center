/**
 * U23 - one board card per Drama Studio run.
 *
 *   U23-A1  a fake run moves the ONE card through the seven columns; a retry makes no second card.
 *   U23-A2  a button pressed on the board answers the question everywhere. The first answer wins,
 *           a second one is refused, whichever place it comes from.
 *
 * What is real here: the guard (src/middleware.ts) in front of the route handlers, the handlers,
 * the database, and the board (MissionQueue) drawn in jsdom. The board's own fetch() goes through
 * the guard with the owner's cookies; the engine comes in with its bearer. What is fake: the engine,
 * which is engine/decisions.py and progress.py in small, with the same field names and words.
 *
 * Runner: node --import tsx --test tests/unit/ds-u23-ad-campaign-card.test.ts
 */
import './_isolated-db'; // MUST stay first: it gives this file its own database

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest, type NextResponse } from 'next/server';
import { JSDOM } from 'jsdom';
import { fixtureTenantCookie, registerFixtureTenant } from './_tenant-auth-fixture';

// ── the guard and the routes ────────────────────────────────────────────────

const HOST = 'board.example.com';
const ORIGIN = `https://${HOST}`;
const BEARER = 'fixture-engine-bearer';

// src/middleware.ts reads these once, when it is loaded.
process.env.MC_API_TOKEN = BEARER;
process.env.MC_TENANT_SESSION_SECRET = 'fixture-session-signing-key';
process.env.MC_CSRF_COOKIE_SECRET = 'fixture-csrf-signing-key';
for (const name of ['WEBHOOK_SECRET', 'REQUIRE_CF_ACCESS', 'DEMO_MODE', 'ALLOW_INSECURE_OPEN_API']) delete process.env[name];
registerFixtureTenant(HOST);

type Handler = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;
type Who = 'owner' | 'engine' | 'no sign-in' | 'no csrf cookie';
interface Answer { status: number; body: any } // eslint-disable-line @typescript-eslint/no-explicit-any

let guard: (request: NextRequest) => Promise<NextResponse>;
let csrfCookie = '';
let doors: Array<[RegExp, Record<string, Handler>]> = [];

/** One request, the way it really goes: first the guard, then the route it lets through. */
async function send(who: Who, method: string, url: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { host: HOST, 'content-type': 'application/json' };
  if (who === 'engine') {
    headers.authorization = `Bearer ${BEARER}`;
  } else {
    headers.origin = ORIGIN;
    headers.cookie = [who === 'no sign-in' ? '' : fixtureTenantCookie(HOST), who === 'no csrf cookie' ? '' : csrfCookie]
      .filter(Boolean).join('; ');
  }
  const request = () =>
    new NextRequest(`${ORIGIN}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });

  const gate = await guard(request());
  if (gate.headers.get('x-middleware-next') !== '1') {
    // Somebody it does not know is handed to a route that only says no; the rest it refuses itself.
    const status = gate.headers.has('x-middleware-rewrite') ? 401 : gate.status;
    assert.ok(status >= 400, `the guard answered ${status} for ${method} ${url}`);
    return { status, body: {} };
  }
  const { pathname } = new URL(url, ORIGIN);
  for (const [pattern, methods] of doors) {
    const found = pattern.exec(pathname);
    if (!found || !methods[method]) continue;
    const answer = await methods[method](request(), { params: Promise.resolve({ id: decodeURIComponent(found[1] ?? '') }) });
    return { status: answer.status, body: await answer.json() };
  }
  return { status: 404, body: {} };
}

// ── the board, drawn in jsdom ───────────────────────────────────────────────

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: `${ORIGIN}/tasks/all` });
const g = globalThis as unknown as Record<string, unknown>;

type ReactModule = typeof import('react');
let React: ReactModule;
let createRoot: (container: unknown) => { render: (el: unknown) => void; unmount: () => void };
let MissionQueue: typeof import('../../src/components/MissionQueue')['MissionQueue'];
let useMissionControl: typeof import('../../src/lib/store')['useMissionControl'];
let db: typeof import('../../src/lib/db');
let columns: typeof import('../../src/components/kanban/run-columns')['RUN_COLUMNS'];
let twelveStages: readonly string[];

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-u23-'));

test.before(async () => {
  guard = (await import('../../src/middleware')).middleware as typeof guard;
  const { CSRF_COOKIE_NAME, signCsrfToken } = await import('../../src/lib/csrf-protection');
  csrfCookie = `${CSRF_COOKIE_NAME}=${(await signCsrfToken()).value}`;
  const decision = await import('../../src/app/api/ad-campaigns/[id]/decision/route');
  const oneRun = await import('../../src/app/api/ad-campaigns/[id]/route');
  const runs = await import('../../src/app/api/ad-campaigns/route');
  const deliverables = await import('../../src/app/api/tasks/[id]/deliverables/route');
  const tasks = await import('../../src/app/api/tasks/route');
  doors = [
    [/^\/api\/ad-campaigns\/([^/]+)\/decision$/, { POST: decision.POST }],
    [/^\/api\/ad-campaigns\/([^/]+)$/, { GET: oneRun.GET, PATCH: oneRun.PATCH }],
    [/^\/api\/ad-campaigns$/, { POST: runs.POST }],
    [/^\/api\/tasks\/([^/]+)\/deliverables$/, { POST: deliverables.POST }],
    [/^\/api\/tasks$/, { GET: tasks.GET as Handler }],
  ];
  db = await import('../../src/lib/db');
  columns = (await import('../../src/components/kanban/run-columns')).RUN_COLUMNS;
  twelveStages = (await import('../../src/lib/validation')).SKILL75_STAGE_SLUGS;

  // The browser comes last: the server code above is loaded without one, as on a real computer.
  for (const key of Object.getOwnPropertyNames(dom.window)) {
    if (key in g) continue;
    try { g[key] = (dom.window as unknown as Record<string, unknown>)[key]; } catch { /* read-only: set below */ }
  }
  Object.assign(g, {
    window: dom.window,
    document: dom.window.document,
    sessionStorage: dom.window.sessionStorage,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    fetch: browserFetch,
  });
  Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true });
  React = await import('react');
  ({ createRoot } = (await import('react-dom/client')) as unknown as { createRoot: typeof createRoot });
  ({ MissionQueue } = await import('../../src/components/MissionQueue'));
  ({ useMissionControl } = await import('../../src/lib/store'));
});

test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** Everything the board has asked for and not got yet: the test waits for that, never for a time. */
const onTheirWay = new Set<Promise<unknown>>();
function track<T>(work: Promise<T>): Promise<T> {
  onTheirWay.add(work);
  const over = () => onTheirWay.delete(work);
  work.then(over, over);
  return work;
}

let browser: Who = 'owner';
const browserFetch = (url: string, init: { method?: string; body?: string } = {}) =>
  track(send(browser, init.method ?? 'GET', url, init.body && JSON.parse(init.body)).then(({ status, body }) => ({
    status, ok: status < 400, json: async () => body, text: async () => JSON.stringify(body),
  })));

async function settle(doIt: () => void | Promise<void> = () => {}): Promise<void> {
  await React.act(async () => {
    await doIt();
    do {
      await Promise.all(onTheirWay);
      await new Promise((next) => setImmediate(next)); // let what waited for those answers run
    } while (onTheirWay.size);
  });
}

class Board {
  private box = dom.window.document.createElement('div');
  private root = createRoot(dom.window.document.body.appendChild(this.box));

  /** `/tasks/all`, on "Drama videos" unless the everyday columns are asked for. */
  static async open(view: 'drama videos' | 'tasks' = 'drama videos'): Promise<Board> {
    const board = new Board();
    await board.reload();
    await settle(() => board.root.render(React.createElement(MissionQueue)));
    if (view === 'drama videos') await board.click(board.find('[data-testid="drama-videos-view"]'));
    return board;
  }

  /** What the live feed does after a task_updated: a new object for every task that changed. */
  async reload(): Promise<void> {
    const { status, body } = await send('owner', 'GET', '/api/tasks');
    assert.equal(status, 200);
    await settle(() => useMissionControl.setState({ tasks: body, agents: [], isLoading: false } as never));
  }

  async close(): Promise<void> {
    await settle(() => this.root.unmount());
    this.box.remove();
  }

  all(selector: string): HTMLElement[] {
    return Array.from(this.box.querySelectorAll<HTMLElement>(selector));
  }

  find(selector: string): HTMLElement {
    const found = this.all(selector);
    assert.equal(found.length, 1, `${found.length} of ${selector} on the board`);
    return found[0];
  }

  async click(element: HTMLElement): Promise<void> {
    await settle(() => void element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
  }

  /** The lanes the run's card is in; a second card, or a card in two lanes, shows as two. */
  lanesOf(engine: FakeEngine): string[] {
    return this.cardsOf(engine).map((card) => card.closest('[data-testid^="column-"]')!.getAttribute('data-testid')!.slice('column-'.length));
  }

  cardsOf(engine: FakeEngine): HTMLElement[] {
    return this.all('[data-testid="drama-run-card"]').filter((card) => card.querySelector('h3')!.textContent === engine.title);
  }

  card(engine: FakeEngine): HTMLElement {
    const found = this.cardsOf(engine);
    assert.equal(found.length, 1, `${found.length} cards of ${engine.title}`);
    return found[0];
  }

  says(engine: FakeEngine): string {
    return this.card(engine).textContent!;
  }

  /** The labels of the buttons under one question; none once it is over. */
  buttons(engine: FakeEngine, id: string): string[] {
    return Array.from(this.card(engine).querySelectorAll(`[data-testid="decision-${id}"] button`)).map((b) => b.textContent!);
  }

  async press(engine: FakeEngine, id: string, label: string): Promise<void> {
    const button = Array.from(this.card(engine).querySelectorAll<HTMLElement>(`[data-testid="decision-${id}"] button`))
      .find((b) => b.textContent === label);
    assert.ok(button, `no button "${label}" on ${id}`);
    await this.click(button);
  }

  needsYou(engine: FakeEngine): boolean {
    return this.card(engine).querySelector('[data-testid="needs-you"]') !== null;
  }
}

// ── the engine in small ─────────────────────────────────────────────────────

interface Decision {
  id: string; kind: string; ask: string; options: Array<{ label: string; note?: string }>;
  recommended: string | null; parts: string[] | null; status: string;
  answer: string | null; answered_by: string | null; change_words: string | null;
  [field: string]: unknown;
}

const PLACES = ['telegram', 'mini_app', 'question box'] as const;

class FakeEngine {
  title: string;
  step = 'questions';
  status = 'in_progress';
  done = 0;
  total = 44;
  steps = [{ name: 'Story and words', says: 'being made' }];
  next = 'Next: the story.';
  why: Record<string, string> | null = null;
  spent_usd = 0;
  spend_limit_usd: number | null = 20;
  decisions: Decision[] = [];
  /** Fields this board has never heard of, or a broken one. */
  extra: Record<string, unknown> = {};

  constructor(readonly run: string) {
    this.title = `Your video — ${run}`; // the board writes a title as "prefix — name"
  }

  /** Make the card. Sent again after a lost reply, it must give the same card back. */
  create(): Promise<Answer> {
    return send('engine', 'POST', '/api/ad-campaigns', {
      job_id: this.run, title_prefix: 'Your video', show_name: this.run, stages: columns.map(({ slug, title }) => ({ slug, title })),
    });
  }

  /** The run as it stands now, posted on its card. */
  post(stage_slug = this.step, status = this.status): Promise<Answer> {
    const { done, total, steps, next, why, decisions, spent_usd, spend_limit_usd, extra } = this;
    return send('engine', 'PATCH', `/api/ad-campaigns/${this.run}`, {
      stage_slug, status,
      evidence: JSON.stringify({ run: this.run, bar: '[####----]', done, total, steps, next, why, decisions, spent_usd, spend_limit_usd, ...extra }),
    });
  }

  async land(deliverable_type: string, title: string, target: string): Promise<void> {
    if (deliverable_type !== 'url') fs.writeFileSync(target, title);
    const { status } = await send('engine', 'POST', `/api/tasks/${oneCard(this.run).id}/deliverables`, { deliverable_type, title, path: target });
    assert.equal(status, 201);
  }

  ask(id: string, options: string[], more: Partial<Decision> = {}): void {
    this.decisions.push({
      id, kind: 'approval', ask: 'Here is the story and the words. Good to go?', options: options.map((label) => ({ label })),
      recommended: options[0], parts: null, status: 'open', answer: null, answered_by: null, change_words: null,
      show: [{ item: 'lyrics-01', file: 'lyrics.txt' }], opened_at: 1, reminders: 0, step: 'script', round: 1, number: 1, ...more,
    });
  }

  record(id: string): Decision {
    return this.decisions.find((d) => d.id === id)!;
  }

  /** decisions.py answer(): the one door for an answer, whatever place it was given in. */
  answer(id: string, reply: string, place: string): { saved: boolean; say: string } {
    const d = this.record(id);
    if (d.status !== 'open') return { saved: false, say: `This was already answered. ${this.shown(id)}` };
    const option = d.options.find((o) => reply === o.label || reply.startsWith(`${o.label}: `));
    assert.ok(option, `the engine cannot read "${reply}"`);
    Object.assign(d, { status: 'answered', answer: option.label, answered_by: place, change_words: reply.slice(option.label.length + 2) || null });
    return { saved: true, say: `Thank you. ${this.shown(id)}` };
  }

  /** What every other place shows for this question: the buttons, or that it is over. */
  shown(id: string): string {
    const d = this.record(id);
    return d.status === 'open' ? `buttons: ${d.options.map((o) => o.label).join(', ')}` : `Answered: ${d.answer}.`;
  }

  /** The engine's look at the board: an answer pressed there goes through the one door. */
  async lookAtBoard(): Promise<Array<{ saved: boolean; say: string }>> {
    const { body } = await send('engine', 'GET', `/api/ad-campaigns/${this.run}`);
    const pressed: Array<{ decision_id: string; answer: string }> = body.card_questions;
    return pressed.map((q) => this.answer(q.decision_id, q.answer, 'command_center'));
  }
}

let runs = 0;
async function newRun(step = 'questions'): Promise<FakeEngine> {
  const engine = new FakeEngine(`ds-u23-run-${++runs}`);
  engine.step = step;
  assert.equal((await engine.create()).status, 201);
  assert.equal((await engine.post()).status, 200);
  return engine;
}

/** The one card of a run. Throws as soon as there is a second. */
function oneCard(run: string): { id: string; stage_slug: string; status: string } {
  const cards = db.queryAll<{ id: string; stage_slug: string; status: string }>(
    'SELECT id, stage_slug, status FROM tasks WHERE campaign_id = ?', [run]);
  assert.equal(cards.length, 1, `${cards.length} cards for one run`);
  return cards[0];
}

const press = (who: Who, engine: FakeEngine, decision_id: string, answer: string, change_words?: string) =>
  send(who, 'POST', `/api/ad-campaigns/${engine.run}/decision`, { decision_id, answer, change_words });

// ── U23-A1 ──────────────────────────────────────────────────────────────────

test('U23-A1: a run moves its one card through the seven columns, and a retry makes no second card', async () => {
  const engine = new FakeEngine('ds-u23-seven');
  const first = await engine.create();
  assert.equal(first.status, 201);
  const { id } = oneCard(engine.run);
  const board = await Board.open();
  try {
    assert.deepEqual(
      board.all('[data-testid^="column-"]').map((lane) => lane.getAttribute('data-testid')).filter((lane) => !lane!.startsWith('column-picker-')),
      ['questions', 'story', 'sound', 'pictures', 'video', 'editing', 'delivered'].map((slug) => `column-${slug}`),
      'the seven columns, in the order the work is done',
    );
    for (const [n, { slug, title }] of columns.entries()) {
      engine.step = slug;
      const again = await engine.create(); // the reply was lost: the engine asks once more
      assert.equal(again.status, 200, 'a retry makes nothing');
      if (slug === 'delivered') {
        await engine.land('file', 'Your video', path.join(scratch, 'the-late-bus.mp4'));
        assert.equal((await engine.post(slug, 'review')).status, 200);
        engine.status = 'done';
      }
      const moved = await engine.post();
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
      assert.equal((await engine.post()).status, 200, 'the same post twice changes nothing');
      assert.deepEqual({ ...oneCard(engine.run) }, { id, stage_slug: slug, status: engine.status });
      await board.reload();
      assert.deepEqual(board.lanesOf(engine), [slug], `one card, in ${title}`);
      assert.ok(board.says(engine).includes(`${title} (step ${n + 1} of 7)`));
    }

    // A post that was held up on its way comes in last: the card stays where the run is.
    assert.equal((await engine.post('sound', 'in_progress')).status, 200);
    assert.deepEqual({ ...oneCard(engine.run) }, { id, stage_slug: 'delivered', status: 'done' });
    await board.reload();
    assert.deepEqual(board.lanesOf(engine), ['delivered']);
  } finally {
    await board.close();
  }

  // The count above is a real one: with a second card in the database it fails.
  db.run(
    `INSERT INTO tasks (id, title, status, workspace_id, business_id, campaign_id, stage_slug)
     SELECT 'planted-second-card', title, status, workspace_id, business_id, campaign_id, 'story' FROM tasks WHERE id = ?`, [id]);
  assert.throws(() => oneCard(engine.run), /2 cards for one run/);
  db.run("DELETE FROM tasks WHERE id = 'planted-second-card'");
});

test('the same card is on the everyday board too, once', async () => {
  const engine = await newRun('pictures');
  const board = await Board.open('tasks');
  try {
    assert.equal(board.lanesOf(engine).length, 1);
    assert.ok(board.says(engine).includes('Pictures (step 4 of 7)'));
  } finally {
    await board.close();
  }
});

test('the engine cannot park the one card, or call a run done before it is delivered', async () => {
  const engine = await newRun('video');
  for (const [status, code] of [['blocked', 'RUN_CARD_NOT_PARKED'], ['done', 'RUN_NOT_DELIVERED']]) {
    const refused = await engine.post('video', status);
    assert.deepEqual([refused.status, refused.body.code], [400, code]);
  }
  assert.equal(oneCard(engine.run).status, 'in_progress');
});

// ── U23-A2 ──────────────────────────────────────────────────────────────────

test('U23-A2: a button pressed on the board answers the question everywhere, and a second answer is refused', async () => {
  const engine = await newRun('story');
  engine.ask('script-ok', ['Good to go', 'Change it']);
  await engine.post();
  const board = await Board.open();
  try {
    assert.ok(board.needsYou(engine));
    assert.deepEqual(board.buttons(engine, 'script-ok'), ['Good to go (recommended)', 'Change it']);
    for (const place of PLACES) assert.equal(engine.shown('script-ok'), 'buttons: Good to go, Change it', place);

    await board.press(engine, 'script-ok', 'Good to go (recommended)');
    assert.deepEqual(board.buttons(engine, 'script-ok'), [], 'the buttons are gone at once');
    assert.ok(board.says(engine).includes('Thank you. Answered: Good to go.'));
    assert.ok(!board.needsYou(engine));

    // The engine picks it up, and it is over in every place.
    assert.deepEqual(await engine.lookAtBoard(), [{ saved: true, say: 'Thank you. Answered: Good to go.' }]);
    assert.equal(engine.record('script-ok').answered_by, 'command_center');
    for (const place of PLACES) assert.equal(engine.shown('script-ok'), 'Answered: Good to go.', place);

    // A second answer, from the chat and from another open board, changes nothing.
    assert.deepEqual(engine.answer('script-ok', 'Change it: a red coat', 'telegram'),
      { saved: false, say: 'This was already answered. Answered: Good to go.' });
    const second = await press('owner', engine, 'script-ok', 'Change it', 'a red coat');
    assert.equal(second.status, 409);
    assert.equal(second.body.saved, false);
    assert.equal(second.body.say, 'This was already answered. Answered: Good to go.');
    const looked = await engine.lookAtBoard();
    assert.deepEqual(looked.map((l) => l.saved), [false], 'one answer on the board, and it is counted once');
    assert.equal(engine.record('script-ok').answer, 'Good to go');

    // The engine's next post says the same, after a reload too.
    await engine.post();
    await board.reload();
    assert.ok(board.says(engine).includes('Answered: Good to go.'));
    assert.deepEqual(board.buttons(engine, 'script-ok'), []);
  } finally {
    await board.close();
  }
});

test('U23-A2: an answer given in the chat first also wins over a board that is still open', async () => {
  const engine = await newRun('sound');
  engine.ask('song-choice', ['Song 1', 'Song 2', 'Change it'], { ask: 'Three songs for your video. Which one?' });
  await engine.post();
  const board = await Board.open();
  try {
    assert.deepEqual(board.buttons(engine, 'song-choice'), ['Song 1 (recommended)', 'Song 2', 'Change it']);
    engine.answer('song-choice', 'Song 2', 'telegram');
    await engine.post(); // this board has not been told yet, and still shows its buttons

    await board.press(engine, 'song-choice', 'Song 1 (recommended)');
    assert.ok(board.says(engine).includes('This was already answered. Answered: Song 2.'));
    assert.deepEqual(board.buttons(engine, 'song-choice'), []);
    assert.deepEqual(await engine.lookAtBoard(), [], 'the late press was not kept');
  } finally {
    await board.close();
  }
});

test('U23-A2: the chat wins even when the engine had not told the board yet', async () => {
  const engine = await newRun('sound');
  engine.ask('sound-ok', ['Sounds right', 'Change it']);
  await engine.post();
  engine.answer('sound-ok', 'Change it: softer music', 'telegram');
  assert.equal((await press('owner', engine, 'sound-ok', 'Sounds right')).status, 200, 'the board could not know');
  assert.deepEqual((await engine.lookAtBoard()).map((l) => l.saved), [false]);
  await engine.post();
  const { body } = await send('owner', 'GET', `/api/ad-campaigns/${engine.run}`);
  assert.equal(body.campaign.run_card.decisions[0].closing, 'Answered: Change it.', 'and the board is put right');
});

test('two presses at the same moment: one is kept, the other is told', async () => {
  const engine = await newRun('story');
  engine.ask('script-ok', ['Good to go', 'Change it']);
  await engine.post();
  const both = await Promise.all([
    press('owner', engine, 'script-ok', 'Good to go'), press('owner', engine, 'script-ok', 'Change it', 'a red coat')]);
  assert.deepEqual(both.map((b) => b.status).sort(), [200, 409]);
  assert.equal((await engine.lookAtBoard()).length, 1);
});

test('"Change it" asks what to change, and the words reach the engine', async () => {
  const engine = await newRun('pictures');
  engine.ask('pictures-ok', ['Looks right', 'Change it']);
  await engine.post();
  assert.equal((await press('owner', engine, 'pictures-ok', 'Change it')).body.say, 'What should we change? Tell us in your own words.');
  const board = await Board.open();
  try {
    await board.press(engine, 'pictures-ok', 'Change it');
    assert.deepEqual(await engine.lookAtBoard(), [], 'nothing is sent before the words are there');
    const box = board.card(engine).querySelector('textarea')!;
    await settle(() => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Make her coat red.');
      box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await board.press(engine, 'pictures-ok', 'Send');
    assert.ok(board.says(engine).includes('Thank you. Answered: Change it.'));
    assert.deepEqual((await engine.lookAtBoard()).map((l) => l.saved), [true]);
    assert.equal(engine.record('pictures-ok').answer, 'Change it');
    assert.equal(engine.record('pictures-ok').change_words, 'Make her coat red.');
  } finally {
    await board.close();
  }
});

// ── what the card shows ─────────────────────────────────────────────────────

test('the card shows the counts, the steps, the money, and pictures, clips and links as they land', async () => {
  const engine = await newRun('pictures');
  Object.assign(engine, {
    done: 15, spent_usd: 3.1, steps: [{ name: 'Song', says: 'done - you picked song 2' }, { name: 'Pictures', says: '6 of 12 done, 4 being made' }],
  });
  await engine.post();
  const board = await Board.open();
  try {
    const says = board.says(engine);
    for (const line of ['15 of 44 parts', 'done - you picked song 2', '6 of 12 done, 4 being made', 'Next: the story.', '$3.10 of $20.00 spent']) {
      assert.ok(says.includes(line), `"${line}" is on the card`);
    }
    const meter = board.card(engine).querySelector('progress')!;
    assert.deepEqual([meter.getAttribute('value'), meter.getAttribute('max')], ['15', '44']);
    assert.equal(board.card(engine).querySelectorAll('img, video').length, 0);

    const picture = path.join(scratch, 'picture-01.png');
    const clip = path.join(scratch, 'clip-01.mp4');
    await engine.land('image', 'Picture 1', picture);
    await engine.post();
    await board.reload();
    assert.equal(board.card(engine).querySelector('img')!.getAttribute('src'), `/api/files/preview?path=${encodeURIComponent(picture)}`);

    await engine.land('file', 'Clip 1', clip);
    await engine.land('url', 'Watch your video', 'https://example.com/the-late-bus');
    await engine.post();
    await board.reload();
    assert.equal(board.card(engine).querySelectorAll('img').length, 1);
    assert.equal(board.card(engine).querySelector('video')!.getAttribute('src'), `/api/files/preview?path=${encodeURIComponent(clip)}`);
    assert.equal(board.card(engine).querySelector('a[href="https://example.com/the-late-bus"]')!.textContent, 'Watch your video');
  } finally {
    await board.close();
  }
});

test('a problem is told in three plain parts, with its buttons', async () => {
  const engine = await newRun('video');
  const why = {
    what_went_wrong: 'The video maker is busy, so 3 clips are taking longer.',
    what_to_do: 'You do not need to do anything.',
    back_on_track: 'We keep checking, and your video carries on by itself.',
  };
  engine.why = why;
  await engine.post();
  const board = await Board.open();
  const told = () => Array.from(board.card(engine).querySelectorAll('[data-testid="three-parts"] > div')).map((row) => row.textContent);
  try {
    assert.deepEqual(told(), [
      `What went wrong: ${why.what_went_wrong}`, `What to do: ${why.what_to_do}`, `Getting back on track: ${why.back_on_track}`]);
    assert.ok(!board.needsYou(engine), 'a slow hour asks nothing');

    engine.why = null;
    const parts = ['Your video account is out of credits.', 'Add credits, then tap Done.', 'Your video picks up right where it stopped.'];
    engine.ask('credits', ['Done', 'Stop here'], { kind: 'problem', ask: parts[0], parts });
    await engine.post();
    await board.reload();
    assert.deepEqual(told(), [`What went wrong: ${parts[0]}`, `What to do: ${parts[1]}`, `Getting back on track: ${parts[2]}`]);
    assert.ok(board.needsYou(engine));
    assert.deepEqual(board.buttons(engine, 'credits'), ['Done (recommended)', 'Stop here']);
  } finally {
    await board.close();
  }
});

test('a money question shows the amount and never a preset answer', async () => {
  const engine = await newRun('video');
  engine.ask('spend-more', ['Yes', 'No'], { kind: 'money', ask: 'This needs $4.50 more. Go ahead?', recommended: 'Yes' });
  await engine.post();
  const board = await Board.open();
  try {
    assert.ok(board.says(engine).includes('This needs $4.50 more. Go ahead?'));
    assert.deepEqual(board.buttons(engine, 'spend-more'), ['Yes', 'No'], 'nothing is marked, even if a post says so');
  } finally {
    await board.close();
  }
});

test('a run that has ended shows no buttons, and a press is refused', async () => {
  const engine = await newRun('delivered');
  engine.ask('delivery', ['No, it is great', 'Change something'], { kind: 'delivery', ask: 'Your video is ready. Want anything changed?' });
  await engine.land('file', 'Your video', path.join(scratch, 'ended.mp4'));
  assert.equal((await engine.post('delivered', 'review')).status, 200);
  const board = await Board.open();
  try {
    assert.equal(board.buttons(engine, 'delivery').length, 2, 'live until the run ends');
    assert.equal((await engine.post('delivered', 'done')).status, 200);
    await board.reload();
    assert.deepEqual(board.buttons(engine, 'delivery'), []);
    assert.ok(!board.needsYou(engine));
    assert.ok(board.says(engine).includes('This is taken care of. Nothing is needed from you.'));
    const late = await press('owner', engine, 'delivery', 'No, it is great');
    assert.equal(late.status, 409);
    assert.equal(late.body.say, 'This is taken care of. Nothing is needed from you.');

    // The client asked for a change in the chat: the same card is at work again, and may ask again.
    engine.answer('delivery', 'Change something: a slower ending', 'telegram');
    engine.ask('delivery-2', ['No, it is great', 'Change something'], { kind: 'delivery', ask: 'Your video is ready. Want anything changed?' });
    assert.equal((await engine.post('delivered', 'in_progress')).status, 200);
    await board.reload();
    assert.deepEqual(board.buttons(engine, 'delivery'), []);
    assert.equal(board.buttons(engine, 'delivery-2').length, 2);
  } finally {
    await board.close();
  }
});

test('a field this board has never heard of, or a broken one, never breaks the card', async () => {
  const engine = await newRun('sound');
  engine.ask('script-ok', ['Good to go', 'Change it'], { mood: { from: 'a newer engine' } });
  engine.extra = {
    weather: ['rain'], total: 'many', steps: 'none', why: 7, spent_usd: 'free',
    decisions: [null, { id: 'half' }, 'words', { ...engine.record('script-ok'), options: [] }, engine.record('script-ok')],
  };
  assert.equal((await engine.post()).status, 200);
  const board = await Board.open();
  try {
    assert.deepEqual(board.lanesOf(engine), ['sound']);
    assert.deepEqual(board.buttons(engine, 'script-ok'), ['Good to go (recommended)', 'Change it'], 'the one question it can read');

    // Plain words instead of a summary: the card moves on and keeps what it knew.
    const plain = await send('engine', 'PATCH', `/api/ad-campaigns/${engine.run}`, {
      stage_slug: 'pictures', status: 'in_progress', evidence: 'the pictures have started' });
    assert.equal(plain.status, 200);
    await board.reload();
    assert.deepEqual(board.lanesOf(engine), ['pictures']);
    assert.equal(board.buttons(engine, 'script-ok').length, 2);
  } finally {
    await board.close();
  }
});

// ── the guard ───────────────────────────────────────────────────────────────

test('only somebody who is signed in, on the board itself, can press a button', async () => {
  const engine = await newRun('story');
  engine.ask('script-ok', ['Good to go', 'Change it']);
  await engine.post();
  assert.equal((await press('no sign-in', engine, 'script-ok', 'Good to go')).status, 401);
  assert.equal((await press('no csrf cookie', engine, 'script-ok', 'Good to go')).status, 401);
  // The route asks for itself too, if a request ever got past the guard.
  const { POST } = await import('../../src/app/api/ad-campaigns/[id]/decision/route');
  const past = await POST(
    new NextRequest(`${ORIGIN}/api/ad-campaigns/${engine.run}/decision`, {
      method: 'POST', headers: { host: HOST }, body: JSON.stringify({ decision_id: 'script-ok', answer: 'Good to go' }) }),
    { params: Promise.resolve({ id: engine.run }) });
  assert.equal(past.status, 403);
  assert.deepEqual(await engine.lookAtBoard(), [], 'none of them counted');

  // Signed in, but not one of the answers, not a question, not a run.
  assert.equal((await press('owner', engine, 'script-ok', 'Whatever')).status, 400);
  assert.equal((await press('owner', engine, 'script-ok', '')).status, 400);
  assert.equal((await press('owner', engine, 'no-such-question', 'Good to go')).status, 404);
  assert.equal((await press('owner', new FakeEngine('ds-u23-no-such-run'), 'script-ok', 'Good to go')).status, 404);
  assert.deepEqual(await engine.lookAtBoard(), []);

  // The board that lost its sign-in says so in plain words, and the buttons stay.
  const board = await Board.open();
  try {
    browser = 'no csrf cookie';
    await board.press(engine, 'script-ok', 'Good to go (recommended)');
    assert.ok(board.says(engine).includes('We could not save your answer. Please try again.'));
    assert.equal(board.buttons(engine, 'script-ok').length, 2);
    browser = 'owner';
    await board.press(engine, 'script-ok', 'Good to go (recommended)');
    assert.ok(board.says(engine).includes('Thank you. Answered: Good to go.'));
  } finally {
    browser = 'owner';
    await board.close();
  }
});

// ── what must not change ────────────────────────────────────────────────────

test('picture ads and runs that send their own twelve stages keep a card per stage', async () => {
  const count = (run: string) => db.queryAll('SELECT id FROM tasks WHERE campaign_id = ?', [run]).length;
  await send('engine', 'POST', '/api/ad-campaigns', { job_id: 'ds-u23-picture-ad', show_name: 'A picture ad' });
  assert.equal(count('ds-u23-picture-ad'), 8);
  await send('engine', 'POST', '/api/ad-campaigns', {
    job_id: 'ds-u23-twelve', show_name: 'Twelve stages', stages: twelveStages.map((slug) => ({ slug, title: slug })) });
  assert.equal(count('ds-u23-twelve'), 13);
  const { body } = await send('owner', 'GET', '/api/ad-campaigns/ds-u23-twelve');
  assert.equal(body.campaign.run_card, undefined);
  const moved = await send('engine', 'PATCH', '/api/ad-campaigns/ds-u23-twelve', { stage_slug: twelveStages[0], status: 'in_progress' });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.task.stage_slug, twelveStages[0]);
});
