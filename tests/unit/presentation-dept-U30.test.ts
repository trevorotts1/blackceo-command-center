/**
 * U30 — Command Center: lane card (acceptance rows U30-AT40 and U30-AT53).
 *
 * One card per run: one bar per chosen lane with the ledger's own numbers,
 * every open decision with its buttons, and a link to each finished file.
 * The card reads the run folder the runner writes (RUN/CONTRACT.md, U43):
 * RUN.json, units.json, decisions.jsonl and delivery/<lane>-receipt.json.
 *
 * These tests drive the REAL GET /api/presentations/[taskId]/stage-timings
 * handler and render the REAL PresentationParentCard (react-dom/server)
 * against a fake 100-slide run in temp folders. No network, no real home
 * folder, no client box, no paid call, no watchdog.
 *
 *   node --import tsx --test tests/unit/presentation-dept-U30.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'u30-lane-card-'));
const RUNS_ROOT = path.join(ROOT, 'runs');
const OPERATOR_ROOT = path.join(ROOT, 'operator-runs');
fs.mkdirSync(RUNS_ROOT, { recursive: true });
fs.mkdirSync(OPERATOR_ROOT, { recursive: true });

// Set every path BEFORE any app module is imported (imports below are dynamic).
process.env.DATABASE_PATH = path.join(ROOT, 'mission-control.test.db');
process.env.WEBHOOK_SECRET = 'u30-test-webhook-secret';
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
process.env.OPENCLAW_ROOT = '/nonexistent/u30-openclaw-root';
process.env.HOME = ROOT;
process.env.PRESENTATION_RUNS_DIRS = RUNS_ROOT;
process.env.PRESENTATION_OPERATOR_RUNS_DIR = OPERATOR_ROOT;
delete process.env.COMPANY_SLUG;
delete process.env.COMPANY_NAME;

process.on('exit', () => {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup: never masks a test result */
  }
});

const T0 = '2026-12-22T21:00:00-05:00';
const RUN_ID = 'run-u30';
const TASK_ID = 'u30-task-lane-card';
const OP_TASK_ID = 'u30-task-operator-fallback';
const MUT_TASK_ID = 'u30-task-same-moment';
const NO_RUN_TASK_ID = 'u30-task-no-run';
const BAD_RUN_TASK_ID = 'u30-task-broken-run-files';
const RUN_DIR = path.join(RUNS_ROOT, 'u30-run');
const MUT_RUN_DIR = path.join(RUNS_ROOT, 'u30-same-moment-run');

const PPTX_BYTES = Buffer.from('PK-PPTX-U30!!', 'utf8');
const DECK_PDF_BYTES = Buffer.from('%PDF-U30', 'utf8');
const SPEECH_PDF_BYTES = Buffer.from('%PDF-SPEECH', 'utf8');
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

const OPEN_QUESTION = "Slide 14 keeps spelling 'Blueprint' wrong. What should I do?";
const COPY_FIX_QUESTION = 'I cannot get slide 72 to fit the space. Use this version, try again, or tell me what to change?';

// The ledger's own state rule (ledger.py STATE_AFTER): the last line for a
// unit decides its state; a unit with no line is still `waiting`.
const STATE_AFTER: Record<string, string> = {
  ready: 'ready', submitting: 'started', started: 'started', submitted: 'started',
  found_by_tag: 'started', resent: 'started', done: 'done', skipped_done: 'done',
  failed: 'ready', lost: 'ready', rung_up: 'ready', decision_opened: 'asking',
  decision_answered: 'ready', picked_for_you: 'ready',
};

// unit_api.BARS (RUN/CONTRACT.md) — first part of a unit name -> bar label.
const BARS_BY_PREFIX: Record<string, string> = {
  copy: 'Copy', prompt: 'Prompts', picture: 'Pictures', script: 'Speech', clip: 'Video',
  install: 'Pages', workbook: 'Workbook', infographic: 'Infographic', email: 'Emails', motion: 'Moving graphics',
};
const BAR_ORDER = ['Copy', 'Prompts', 'Pictures', 'Speech', 'Video', 'Pages', 'Workbook', 'Infographic', 'Emails', 'Moving graphics'];

interface LedgerLine { [key: string]: unknown; unit: string; event: string }
interface UnitRow { lane: string; state: string; rung: number; file: string | null }

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

/** Build the fake 100-slide run's ledger and declared units. */
function buildRun(): { lines: LedgerLine[]; declared: Map<string, string>; units: Record<string, UnitRow> } {
  const declared = new Map<string, string>();
  const lines: LedgerLine[] = [];
  const declare = (lane: string, unit: string) => {
    if (!declared.has(unit)) declared.set(unit, lane);
  };
  const send = (lane: string, unit: string, event: string, extra: Record<string, unknown> = {}) => {
    declared.set(unit, lane);
    lines.push({ t: T0, lane, unit, event, ...extra });
  };

  // deck: Copy 100/100, Prompts 100/100, Pictures 62/100
  for (let i = 1; i <= 100; i++) {
    send('deck', `copy/slide-${pad3(i)}`, 'done', { file: `copy/slide-${pad3(i)}.json` });
    send('deck', `copy_check/slide-${pad3(i)}`, 'done', { file: `checks/copy-slide-${pad3(i)}.json` });
    send('deck', `prompt/slide-${pad3(i)}`, 'done', { file: `prompts/slide-${pad3(i)}.txt` });
    if (i <= 62) {
      send('deck', `picture/slide-${pad3(i)}`, 'done', { file: `renders/slide-${pad3(i)}.png` });
      send('deck', `picture_check/slide-${pad3(i)}`, 'done', { file: `checks/picture-slide-${pad3(i)}.json` });
    } else {
      send('deck', `picture/slide-${pad3(i)}`, 'submitted', { task_id: `tk-${pad3(i)}`, tag: `tag-${pad3(i)}` });
      declare('deck', `picture_check/slide-${pad3(i)}`);
    }
  }
  send('deck', 'powerpoint/deck', 'done', { file: 'delivery/deck.pptx' });
  send('deck', 'pdf/deck', 'done', { file: 'delivery/deck.pdf' });
  send('bundle', 'receipt/deck', 'done', { file: 'delivery/deck-receipt.json' });

  // speech: Speech 100/100 (voice is not a bar)
  for (let i = 1; i <= 100; i++) {
    send('speech', `script/slide-${pad3(i)}`, 'done', { file: `speech/slide-${pad3(i)}.txt` });
    send('speech', `voice/slide-${pad3(i)}`, 'done', { file: `audio/slide-${pad3(i)}.mp3` });
  }

  // video: Video 0/100 (all declared, none done yet)
  for (let i = 1; i <= 100; i++) declare('video', `clip/slide-${pad3(i)}`);

  // pages: Pages 2/3 (page/* units are not a bar)
  send('sales_page', 'page/sales', 'done', { file: 'pages/sales.html' });
  send('checkout_page', 'page/checkout', 'done', { file: 'pages/checkout.html' });
  send('vsl_page', 'page/vsl', 'done', { file: 'pages/vsl.html' });
  send('sales_page', 'install/sales', 'done', { file: 'pages/sales-install.json' });
  send('checkout_page', 'install/checkout', 'done', { file: 'pages/checkout-install.json' });
  declare('vsl_page', 'install/vsl');

  // extras: Workbook 3/3, Infographic 1/1, Emails 2/5, Moving graphics 0/2
  for (let i = 1; i <= 3; i++) send('workbook', `workbook/page-${pad3(i)}`, 'done', { file: `extras/workbook-page-${pad3(i)}.png` });
  send('infographic', 'infographic/main', 'done', { file: 'extras/infographic.png' });
  for (let i = 1; i <= 5; i++) {
    const unit = `email/email-${pad3(i)}`;
    if (i <= 2) send('emails', unit, 'done', { file: `extras/email-${pad3(i)}.json` });
    else declare('emails', unit);
  }
  for (let i = 1; i <= 2; i++) declare('motion', `motion/slide-${pad3(i)}`);

  // units.json is the runner's view of the ledger.
  const units: Record<string, UnitRow> = {};
  for (const [unit, lane] of declared) units[unit] = { lane, state: 'waiting', rung: 1, file: null };
  for (const line of lines) {
    const rec = units[line.unit];
    rec.state = STATE_AFTER[line.event] ?? rec.state;
    if (line.event === 'done') rec.file = String(line.file);
    if (rec.state !== 'done') rec.file = null;
  }
  return { lines, declared, units };
}

/** The expected bars, derived straight from the ledger (not from units.json). */
function barsFromLedger(declared: Map<string, string>, lines: LedgerLine[]): Array<{ label: string; done: number; total: number }> {
  const state = new Map<string, string>();
  for (const unit of declared.keys()) state.set(unit, 'waiting');
  for (const line of lines) {
    const next = STATE_AFTER[line.event];
    if (next) state.set(line.unit, next);
  }
  const counts = new Map<string, { done: number; total: number }>();
  for (const label of BAR_ORDER) counts.set(label, { done: 0, total: 0 });
  for (const [unit, s] of state) {
    const label = BARS_BY_PREFIX[unit.split('/')[0]];
    if (!label) continue;
    const c = counts.get(label)!;
    c.total += 1;
    if (s === 'done') c.done += 1;
  }
  return BAR_ORDER.map((label) => ({ label, ...counts.get(label)! })).filter((b) => b.total > 0);
}

const RUN = buildRun();

function writeRunFolder(): void {
  fs.mkdirSync(path.join(RUN_DIR, 'delivery'), { recursive: true });
  fs.mkdirSync(path.join(RUN_DIR, 'renders'), { recursive: true });
  fs.mkdirSync(path.join(RUN_DIR, 'audio'), { recursive: true });

  fs.writeFileSync(path.join(RUN_DIR, 'RUN.json'), JSON.stringify({
    run: RUN_ID, title: 'Signature talk (100 slides)', created: T0, state: 'working',
    asked: ['deck', 'speech', 'video', 'sales_page', 'checkout_page', 'vsl_page', 'extras'],
    mode: 'ultra', models: {},
  }, null, 1));
  fs.writeFileSync(path.join(RUN_DIR, 'ledger.jsonl'), RUN.lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(path.join(RUN_DIR, 'units.json'), JSON.stringify({ run: RUN_ID, t: T0, units: RUN.units }, null, 1));

  const openDecision = {
    id: 'picture_fix', unit: 'picture/slide-014', run: RUN_ID, state: 'open', opened_at: T0,
    question: OPEN_QUESTION,
    choices: [
      { key: 'A', label: 'Use this one, it is close enough', image: 'renders/slide-014-try3.png', recommended: true },
      { key: 'B', label: 'Try again' },
      { key: 'C', label: 'Let me change the words on this slide' },
    ],
    recommended: 'A', auto_pick_after_seconds: 900, person_only: false, allow_typed_answer: true,
    blocks: ['picture/slide-014'], answer: null, answered_at: null, answered_by: null, answered_from: null,
  };
  const staleOpen = { ...openDecision, question: 'Slide 14 still has a problem.', choices: [{ key: 'A', label: 'Use it' }] };
  const copyFix = {
    id: 'copy_fix', unit: 'copy/slide-072', run: RUN_ID, state: 'open', opened_at: T0,
    question: COPY_FIX_QUESTION,
    choices: [
      { key: 'A', label: 'Use this version', recommended: true },
      { key: 'B', label: 'Try again' },
    ],
    recommended: 'A', auto_pick_after_seconds: 900, person_only: false, allow_typed_answer: true,
    blocks: ['copy/slide-072'], answer: null, answered_at: null, answered_by: null, answered_from: null,
  };
  const unitFixOpen = {
    id: 'unit_fix', unit: 'workbook/page-002', run: RUN_ID, state: 'open', opened_at: T0,
    question: 'I could not finish workbook page 2. The picture service was busy.',
    choices: [{ key: 'A', label: 'Try again', recommended: true }, { key: 'B', label: 'Use what I have' }],
    recommended: 'A', auto_pick_after_seconds: 900, person_only: false, allow_typed_answer: true,
    blocks: ['workbook/page-002'], answer: null, answered_at: null, answered_by: null, answered_from: null,
  };
  const unitFixAnswered = {
    ...unitFixOpen, state: 'answered', answer: 'A', answered_at: '2026-12-22T21:05:00-05:00',
    answered_by: 'you', answered_from: 'chat',
  };
  const decisionLines = [
    JSON.stringify(staleOpen),
    '{this line was torn by a power cut',
    JSON.stringify({ ...openDecision, unit: '' }),
    JSON.stringify(openDecision), // last line for picture_fix + picture/slide-014 wins
    JSON.stringify(copyFix),
    JSON.stringify(unitFixOpen),
    JSON.stringify(unitFixAnswered), // last line is answered -> not open
  ];
  fs.writeFileSync(path.join(RUN_DIR, 'decisions.jsonl'), decisionLines.join('\n') + '\n');

  fs.writeFileSync(path.join(RUN_DIR, 'delivery', 'deck.pptx'), PPTX_BYTES);
  fs.writeFileSync(path.join(RUN_DIR, 'delivery', 'deck.pdf'), DECK_PDF_BYTES);
  fs.writeFileSync(path.join(RUN_DIR, 'delivery', 'speech.pdf'), SPEECH_PDF_BYTES);
  fs.writeFileSync(path.join(RUN_DIR, 'renders', 'slide-014-try3.png'), PNG_BYTES);

  fs.writeFileSync(path.join(RUN_DIR, 'delivery', 'deck-receipt.json'), JSON.stringify({
    lane: 'deck',
    files: [
      { what: 'PowerPoint', file: 'delivery/deck.pptx', bytes: PPTX_BYTES.length },
      { what: 'PDF of the deck', file: 'delivery/deck.pdf', bytes: DECK_PDF_BYTES.length },
      { what: 'A file that is not on disk', file: 'delivery/missing.pdf', bytes: 1 },
      { what: 'Escape attempt', file: '../RUN.json', bytes: 1 },
    ],
    sent: [{ to: 'chat', t: '2026-12-22T22:01:09-05:00', id: 'msg-1' }],
    notes: ['Slide 14 was picked for you.'],
  }));
  fs.writeFileSync(path.join(RUN_DIR, 'delivery', 'speech-receipt.json'), JSON.stringify({
    lane: 'speech',
    files: [{ what: 'Speaker script', file: 'delivery/speech.pdf', bytes: SPEECH_PDF_BYTES.length }],
    sent: [],
  }));
}

/** The "same moment" run: one small folder whose units.json moves while open. */
function writeMutRunFolder(): void {
  fs.mkdirSync(MUT_RUN_DIR, { recursive: true });
  fs.writeFileSync(path.join(MUT_RUN_DIR, 'RUN.json'), JSON.stringify({ run: 'run-mut', title: 'Same moment deck', state: 'working' }));
  fs.writeFileSync(path.join(MUT_RUN_DIR, 'ledger.jsonl'), [
    JSON.stringify({ t: T0, lane: 'deck', unit: 'picture/slide-001', event: 'done', file: 'renders/slide-001.png' }),
    JSON.stringify({ t: T0, lane: 'deck', unit: 'picture/slide-002', event: 'submitted', task_id: 'tk-002', tag: 'tag-002' }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(MUT_RUN_DIR, 'units.json'), JSON.stringify({
    run: 'run-mut', t: T0,
    units: {
      'picture/slide-001': { lane: 'deck', state: 'done', rung: 1, file: 'renders/slide-001.png' },
      'picture/slide-002': { lane: 'deck', state: 'started', rung: 1, file: null },
    },
  }));
}

let fixtureReady: Promise<void> | null = null;

function ensureFixture(): Promise<void> {
  if (!fixtureReady) {
    fixtureReady = (async () => {
      writeRunFolder();
      writeMutRunFolder();
      const { getDb } = await import('../../src/lib/db');
      const db = getDb();
      db.prepare(
        `INSERT OR IGNORE INTO workspaces (id, name, slug, company_id) VALUES ('default', 'U30 Test', 'u30-test', 'default')`,
      ).run();
      const insertTask = db.prepare(
        `INSERT OR IGNORE INTO tasks (id, title, status, workspace_id) VALUES (?, ?, 'in_progress', 'default')`,
      );
      insertTask.run(TASK_ID, 'Signature talk (100 slides)');
      insertTask.run(OP_TASK_ID, 'Operator fallback deck');
      insertTask.run(MUT_TASK_ID, 'Same moment deck');
      insertTask.run(NO_RUN_TASK_ID, 'No run folder deck');
      insertTask.run(BAD_RUN_TASK_ID, 'Broken run files deck');

      const { registerPresentationRun } = await import('../../src/lib/presentation-run-bindings');
      const bound = registerPresentationRun({ taskId: TASK_ID, runRoot: RUN_DIR });
      assert.equal(bound.ok, true, `run binding registered: ${bound.error ?? ''}`);
      const mutBound = registerPresentationRun({ taskId: MUT_TASK_ID, runRoot: MUT_RUN_DIR });
      assert.equal(mutBound.ok, true, `same-moment binding registered: ${mutBound.error ?? ''}`);

      // No binding for OP_TASK_ID: the operator run-dir convention carries it.
      const opDir = path.join(OPERATOR_ROOT, `pres-operator-${OP_TASK_ID}`);
      fs.mkdirSync(opDir, { recursive: true });
      fs.writeFileSync(path.join(opDir, 'RUN.json'), JSON.stringify({ run: 'run-op', title: 'Operator fallback deck', state: 'working' }));
      fs.writeFileSync(path.join(opDir, 'units.json'), JSON.stringify({
        run: 'run-op', t: T0,
        units: {
          'copy/slide-001': { lane: 'deck', state: 'done', rung: 1, file: 'copy/slide-001.json' },
          'copy/slide-002': { lane: 'deck', state: 'started', rung: 1, file: null },
        },
      }));

      // A run folder whose files are unreadable or half-written: the card
      // still answers 200 with empty bars, decisions and files, never a 500.
      const badDir = path.join(OPERATOR_ROOT, `pres-operator-${BAD_RUN_TASK_ID}`);
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badDir, 'RUN.json'), JSON.stringify({ run: 'run-bad', title: 'Broken files', state: 'working' }));
      fs.writeFileSync(path.join(badDir, 'units.json'), '{not valid json');
      fs.writeFileSync(path.join(badDir, 'decisions.jsonl'), 'not json at all\n{"id":"x"}\n');
    })();
  }
  return fixtureReady;
}

async function getRoute(taskId: string, query = ''): Promise<Response> {
  const { GET } = await import('../../src/app/api/presentations/[taskId]/stage-timings/route');
  const req = new NextRequest(
    `http://localhost/api/presentations/${encodeURIComponent(taskId)}/stage-timings${query}`,
    { method: 'GET' },
  );
  return GET(req, { params: Promise.resolve({ taskId }) } as unknown as { params: Promise<{ taskId: string }> }) as unknown as Response;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/** Every line a person can read on the card: tags stripped, entities decoded. */
function visibleText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/\s+/g, ' ').trim();
}

function parentInitialData() {
  return {
    parent: {
      id: TASK_ID,
      title: 'Signature talk (100 slides)',
      status: 'in_progress',
      priority: 'medium',
      department: 'presentations',
      created_at: T0,
      engine_terminal: null,
      park_status: null,
    },
    children: [],
    aggregate: { total: 0, done: 0, in_progress: 0, not_started: 0, current_phase: 'Getting Started' },
  };
}

async function renderCard(taskId: string, initialLaneCard: unknown): Promise<string> {
  const { default: PresentationParentCard } = await import('../../src/components/PresentationParentCard');
  return renderToStaticMarkup(
    React.createElement(PresentationParentCard as unknown as React.ComponentType<Record<string, unknown>>, {
      taskId,
      initialData: parentInitialData(),
      initialLaneCard,
    }),
  );
}

test('U30-AT40 bars: one bar per chosen lane with the ledger\'s own numbers', async () => {
  await ensureFixture();
  const res = await getRoute(TASK_ID);
  assert.equal(res.status, 200);
  const json = (await res.json()) as { task_id: string; rows: unknown[]; lane_card: { bars: Array<{ label: string; done: number; total: number }> } };
  assert.equal(json.task_id, TASK_ID);
  assert.ok(Array.isArray(json.rows), 'the existing timings read is unchanged');

  const expected = barsFromLedger(RUN.declared, RUN.lines);
  assert.deepEqual(json.lane_card.bars, expected);
  assert.deepEqual(expected, [
    { label: 'Copy', done: 100, total: 100 },
    { label: 'Prompts', done: 100, total: 100 },
    { label: 'Pictures', done: 62, total: 100 },
    { label: 'Speech', done: 100, total: 100 },
    { label: 'Video', done: 0, total: 100 },
    { label: 'Pages', done: 2, total: 3 },
    { label: 'Workbook', done: 3, total: 3 },
    { label: 'Infographic', done: 1, total: 1 },
    { label: 'Emails', done: 2, total: 5 },
    { label: 'Moving graphics', done: 0, total: 2 },
  ]);
  // copy_check, voice, page, powerpoint, pdf, receipt add no bar; a bar with no
  // units is left out (only the ten chosen lanes are present).
  assert.equal(json.lane_card.bars.length, 10);
});

test('U30-AT53 numbers follow the ledger: a new done line moves the bar on the next read', async () => {
  await ensureFixture();
  const first = (await (await getRoute(MUT_TASK_ID)).json()) as { lane_card: { bars: Array<{ label: string; done: number; total: number }> } };
  assert.deepEqual(first.lane_card.bars, [{ label: 'Pictures', done: 1, total: 2 }]);

  // The runner finishes the second picture: one ledger line, units.json rebuilt.
  fs.appendFileSync(
    path.join(MUT_RUN_DIR, 'ledger.jsonl'),
    JSON.stringify({ t: '2026-12-22T21:04:00-05:00', lane: 'deck', unit: 'picture/slide-002', event: 'done', file: 'renders/slide-002.png' }) + '\n',
  );
  fs.writeFileSync(path.join(MUT_RUN_DIR, 'units.json'), JSON.stringify({
    run: 'run-mut', t: '2026-12-22T21:04:00-05:00',
    units: {
      'picture/slide-001': { lane: 'deck', state: 'done', rung: 1, file: 'renders/slide-001.png' },
      'picture/slide-002': { lane: 'deck', state: 'done', rung: 1, file: 'renders/slide-002.png' },
    },
  }));

  const second = (await (await getRoute(MUT_TASK_ID)).json()) as { lane_card: { bars: Array<{ label: string; done: number; total: number }> } };
  assert.deepEqual(second.lane_card.bars, [{ label: 'Pictures', done: 2, total: 2 }]);
});

test('U30-AT40 decisions: every open decision with its buttons; answered ones stay hidden', async () => {
  await ensureFixture();
  const json = (await (await getRoute(TASK_ID)).json()) as {
    lane_card: {
      decisions: Array<{
        id: string; unit: string; question: string; recommended: string | null;
        choices: Array<{ key: string; label: string; image: string | null; image_url: string | null; recommended: boolean }>;
      }>;
    };
  };
  const decisions = json.lane_card.decisions;
  assert.equal(decisions.length, 2, 'only the two open decisions show');

  // The last line for the same id and unit counts (stale open line is replaced).
  const pictureFix = decisions.find((d) => d.id === 'picture_fix');
  assert.ok(pictureFix);
  assert.equal(pictureFix.unit, 'picture/slide-014');
  assert.equal(pictureFix.question, OPEN_QUESTION);
  assert.deepEqual(pictureFix.choices.map((c) => c.key), ['A', 'B', 'C']);
  assert.equal(pictureFix.choices[0].label, 'Use this one, it is close enough');
  assert.equal(pictureFix.choices[0].recommended, true);
  assert.equal(pictureFix.choices[0].image, 'renders/slide-014-try3.png');
  assert.equal(
    pictureFix.choices[0].image_url,
    `/api/presentations/${encodeURIComponent(TASK_ID)}/stage-timings?file=renders%2Fslide-014-try3.png`,
  );
  assert.equal(pictureFix.recommended, 'A');
  assert.equal(pictureFix.choices[1].recommended, false);

  const copyFix = decisions.find((d) => d.id === 'copy_fix');
  assert.ok(copyFix);
  assert.equal(copyFix.question, COPY_FIX_QUESTION);
  assert.deepEqual(copyFix.choices.map((c) => c.label), ['Use this version', 'Try again']);

  // Open then answered: the last line says answered, so it is not open.
  assert.equal(decisions.some((d) => d.id === 'unit_fix'), false);
});

test('U30-AT40 files: a link to each finished file, served from the run folder only', async () => {
  await ensureFixture();
  const json = (await (await getRoute(TASK_ID)).json()) as {
    lane_card: { files: Array<{ what: string; file: string; bytes: number; href: string }> };
  };
  const files = json.lane_card.files;
  assert.deepEqual(
    files.map((f) => ({ what: f.what, file: f.file, bytes: f.bytes })),
    [
      { what: 'PowerPoint', file: 'delivery/deck.pptx', bytes: PPTX_BYTES.length },
      { what: 'PDF of the deck', file: 'delivery/deck.pdf', bytes: DECK_PDF_BYTES.length },
      { what: 'Speaker script', file: 'delivery/speech.pdf', bytes: SPEECH_PDF_BYTES.length },
    ],
    'receipt files that are missing or try to escape are never linked',
  );
  for (const f of files) {
    assert.ok(f.href.startsWith(`/api/presentations/${encodeURIComponent(TASK_ID)}/stage-timings?file=`));
  }

  // The link actually serves the finished file.
  const download = await getRoute(TASK_ID, `?file=${encodeURIComponent('delivery/deck.pptx')}`);
  assert.equal(download.status, 200);
  assert.equal(
    download.headers.get('content-type'),
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  );
  assert.equal(download.headers.get('content-disposition')?.startsWith('attachment;'), true);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), PPTX_BYTES);

  // A decision picture is served as a picture.
  const picture = await getRoute(TASK_ID, `?file=${encodeURIComponent('renders/slide-014-try3.png')}`);
  assert.equal(picture.status, 200);
  assert.equal(picture.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), PNG_BYTES);

  // Traversal, other folders and unknown files are refused.
  for (const bad of ['../RUN.json', 'delivery/../../RUN.json', '/etc/passwd', 'RUN.json', 'delivery/', 'x/../delivery/deck.pptx', 'renders/../RUN.json']) {
    const refused = await getRoute(TASK_ID, `?file=${encodeURIComponent(bad)}`);
    assert.ok([400, 404].includes(refused.status), `expected refusal for ${bad}, got ${refused.status}`);
  }
  const missing = await getRoute(TASK_ID, `?file=${encodeURIComponent('delivery/nope.pdf')}`);
  assert.equal(missing.status, 404);
});

test('U30-AT40 card: exactly one card shows every bar, every open decision with buttons, and a file link', async () => {
  await ensureFixture();
  const json = (await (await getRoute(TASK_ID)).json()) as { lane_card: unknown };
  const html = await renderCard(TASK_ID, json.lane_card);

  // Exactly one card for the run; the new runner makes no child cards.
  assert.equal((html.match(/data-testid="presentation-parent-card"/g) ?? []).length, 1);
  assert.equal(html.includes('presentation-child-'), false);
  assert.equal(html.includes('presentation-lane-card'), true);

  // One bar per chosen lane, with the ledger's numbers spelled out.
  const barLabels = [...html.matchAll(/data-testid="lane-bar-label">([^<]+)</g)].map((m) => decodeEntities(m[1]));
  assert.deepEqual(barLabels, [
    'Copy 100 of 100', 'Prompts 100 of 100', 'Pictures 62 of 100', 'Speech 100 of 100',
    'Video 0 of 100', 'Pages 2 of 3', 'Workbook 3 of 3', 'Infographic 1 of 1',
    'Emails 2 of 5', 'Moving graphics 0 of 2',
  ]);
  for (const label of barLabels) {
    assert.ok(html.includes(`aria-label="${label}"`), `progressbar aria-label for ${label}`);
  }

  // Every open decision with its buttons (and the recommended choice marked).
  const questions = [...html.matchAll(/data-testid="lane-decision-question">([^<]+)</g)].map((m) => decodeEntities(m[1]));
  assert.deepEqual(questions, [OPEN_QUESTION, COPY_FIX_QUESTION]);
  const buttons = [...html.matchAll(/<button[^>]*data-testid="lane-decision-choice-([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(buttons, ['0-A', '0-B', '0-C', '1-A', '1-B']);
  assert.equal((html.match(/data-recommended="true"/g) ?? []).length, 2);
  assert.equal((html.match(/>Recommended</g) ?? []).length, 2);
  const visible = visibleText(html);
  assert.ok(visible.includes('Use this one, it is close enough'));
  assert.ok(visible.includes('Try again'));
  assert.ok(visible.includes('Let me change the words on this slide'));
  assert.ok(
    html.includes(`src="/api/presentations/${encodeURIComponent(TASK_ID)}/stage-timings?file=renders%2Fslide-014-try3.png"`),
    'decision picture is shown as a picture',
  );

  // A link to each finished file, by its plain name.
  const links = [...html.matchAll(/<a href="([^"]+)"[^>]*data-testid="lane-file-link"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => ({
    href: decodeEntities(m[1]),
    text: visibleText(m[2]),
  }));
  assert.deepEqual(links.map((l) => l.text), ['PowerPoint', 'PDF of the deck', 'Speaker script']);
  assert.equal(links.length, 3);
  for (const l of links) {
    assert.ok(l.href.startsWith(`/api/presentations/${encodeURIComponent(TASK_ID)}/stage-timings?file=`));
  }
});

test('U30-AT53 scan: nothing the card shows carries a step id, a rule code or a path', async () => {
  await ensureFixture();
  const json = (await (await getRoute(TASK_ID)).json()) as { lane_card: { bars: Array<{ label: string; done: number; total: number }> } };
  const html = await renderCard(TASK_ID, json.lane_card);
  const text = visibleText(html);

  // Step ids: unit names (picture/slide-014) and manifest ids (P4-PROMPT).
  assert.equal(
    /\b(?:copy|copy_check|prompt|prompt_check|picture|picture_check|powerpoint|pdf|script|voice|clip|page|install|workbook|infographic|email|motion|receipt)\/[a-z0-9]/.test(text),
    false,
    `a unit name leaked into what the person reads: ${text}`,
  );
  assert.equal(/\b(?:AF|P\d+(?:\.\d+)?)(?:-[A-Z0-9]+)+\b/.test(text), false, 'a rule code leaked');
  // Paths and file names never appear as words on the card.
  assert.equal(/(?:\/Users\/|\/Volumes\/|\/tmp\/|\/var\/|\/private\/|~\/|\/api\/)/.test(text), false, 'a path leaked');
  assert.equal(/\.(?:pptx|pdf|mp3|mp4|png|json)\b/.test(text), false, 'a file name leaked');
  assert.equal(text.includes('delivery/'), false);
  assert.equal(text.includes('renders/'), false);
  assert.equal(text.includes('slide-014'), false);

  // The numbers the card shows equal the ledger's at the same moment.
  const barLabels = [...html.matchAll(/data-testid="lane-bar-label">([^<]+)</g)].map((m) => decodeEntities(m[1]));
  const ledgerBars = barsFromLedger(RUN.declared, RUN.lines);
  assert.deepEqual(barLabels, ledgerBars.map((b) => `${b.label} ${b.done} of ${b.total}`));
});

test('U30 — a task with no run folder keeps the old parent card and reports no lane card', async () => {
  await ensureFixture();
  const res = await getRoute(NO_RUN_TASK_ID);
  assert.equal(res.status, 200);
  const json = (await res.json()) as { task_id: string; rows: unknown[]; lane_card: unknown };
  assert.equal(json.task_id, NO_RUN_TASK_ID);
  assert.equal(json.lane_card, null);
  assert.ok(Array.isArray(json.rows));

  // Another task's run folder is unreachable through this task id.
  const steal = await getRoute(NO_RUN_TASK_ID, `?file=${encodeURIComponent('delivery/deck.pptx')}`);
  assert.equal(steal.status, 404);

  const html = await renderCard(NO_RUN_TASK_ID, null);
  assert.equal(html.includes('presentation-lane-card'), false);
  assert.equal((html.match(/data-testid="presentation-parent-card"/g) ?? []).length, 1);
});

test('U30 — half-written run files leave the card standing (empty bars, decisions, files; never a 500)', async () => {
  await ensureFixture();
  const res = await getRoute(BAD_RUN_TASK_ID);
  assert.equal(res.status, 200);
  const json = (await res.json()) as {
    lane_card: { run: string; bars: unknown[]; decisions: unknown[]; files: unknown[] } | null;
  };
  assert.ok(json.lane_card, 'the RUN.json marker still identifies the run folder');
  assert.equal(json.lane_card.run, 'run-bad');
  assert.deepEqual(json.lane_card.bars, []);
  assert.deepEqual(json.lane_card.decisions, []);
  assert.deepEqual(json.lane_card.files, []);
});

test('U30 — an unbound run is read through the operator run-dir convention only', async () => {
  await ensureFixture();
  const json = (await (await getRoute(OP_TASK_ID)).json()) as {
    lane_card: { run: string; bars: Array<{ label: string; done: number; total: number }>; files: unknown[]; decisions: unknown[] };
  };
  assert.ok(json.lane_card, 'operator run dir with RUN.json is picked up without a binding');
  assert.equal(json.lane_card.run, 'run-op');
  assert.deepEqual(json.lane_card.bars, [{ label: 'Copy', done: 1, total: 2 }]);
  assert.deepEqual(json.lane_card.files, []);
  assert.deepEqual(json.lane_card.decisions, []);
});

test('U30 — an unknown task still 404s before any run-folder read', async () => {
  await ensureFixture();
  const res = await getRoute('u30-task-does-not-exist');
  assert.equal(res.status, 404);
  const json = (await res.json()) as { error: string };
  assert.equal(json.error, 'Task not found');
});
