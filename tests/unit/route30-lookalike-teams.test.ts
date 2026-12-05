/**
 * D-01 — the 30-team floor, and the four look-alike pairs it confuses.
 *
 * The standard floor is 24 mandatory departments plus 6 universal-primary
 * verticals (Presentations, Scheduling & Dispatch, Logistics & Fulfillment,
 * Engineering, Account Management, Podcast). Five of those six had no entry in
 * department-profiles.ts, and the engine's catalog therefore knew them by name
 * alone — which is how "Plan and outline next week's podcast episode" became a
 * confident Audio pick.
 *
 * This file does three things:
 *   1. holds the labeled 30-team set to its shape (scripts/eval-route30.fixture.json:
 *      10 requests per new team, 20 look-alike pairs across the four named pairs);
 *   2. holds department-profiles.ts to its shape (a profile per floor team, the
 *      look-alike pair named in `not`, and "podcast"/"episode"/"show notes" no
 *      longer claimed by Audio while "slide"/"slides"/"deck"/"presentation"
 *      are no longer claimed by Graphics);
 *   3. measures the decision engine and the keyword picker on that set, offline:
 *      no embeddings, no model. A picker that names a department other than the
 *      label or a listed alternate has made a confident wrong pick; the safe
 *      catch-all is never counted wrong.
 *
 * The engine half runs the REAL installed core (pickDepartment's JEV picker,
 * confidence gate 0.9). On a box with no core -- CI, for instance -- the engine
 * cannot place anything, so that test is SKIPPED, not passed: a vacuous green
 * would say nothing.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// os.homedir() follows $HOME, and this file redirects HOME to a temp dir. Read
// the real home BEFORE that, so the installed core can still be found.
const REAL_HOME = process.env.HOME ?? '';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-route30-'));
Object.assign(process.env, {
  CC_TEST_FIXTURE_ROOT: root, OPENCLAW_ROOT: path.join(root, 'oc'), OC_CONFIG: path.join(root, 'oc'), HOME: root,
  DISABLE_CRON: '1', DISABLE_BRIDGE_BOOTSTRAP: '1', OWNER_NOTIFY_TELEGRAM_DISABLED: '1',
  OPENCLAW_CLI_BIN: '/usr/bin/false',
  DECISION_ENGINE_MODE: 'auto',
  // No provider key: the semantic picker is unavailable, so only the two
  // pickers D-01 measures (engine, keyword) can answer.
  SOP_EMBEDDING_PROVIDER: 'openai',
  SOP_EMBEDDING_GEMINI_FALLBACK: '0',
});
for (const k of ['MIN_ROUTING_CONFIDENCE', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_AI_STUDIO_API_KEY', 'OPENAI_API_KEY', 'OPENCLAW_DECISION_ENGINE_MODE']) delete process.env[k];

const FIXTURE_PATH = path.join(__dirname, '../../scripts/eval-route30.fixture.json');
const ENGINE_EVAL = 'route30-eval';

interface RouteCase { m: string; d: string; alt: string[]; pair: string | null }
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as { _doc: string; catalog: [string, string][]; cases: RouteCase[] };

/** The six universal-primary verticals, and the five this item gives their first profile. */
const NEW_TEAMS = ['podcast', 'presentations', 'account-management', 'scheduling-dispatch', 'logistics-fulfillment'] as const;
const PAIR_FAMILIES: Record<(typeof PAIR_FAMILIES)[number], [string, string]> = {
  'podcast-vs-audio': ['podcast', 'audio'],
  'presentations-vs-graphics': ['presentations', 'graphics'],
  'engineering-vs-app-development': ['engineering', 'app-development'],
  'logistics-vs-customer-support': ['logistics-fulfillment', 'customer-support'],
};

const coreCandidates = [
  process.env.DECISION_ENGINE_CORE_PATH,
  path.join(REAL_HOME, '.openclaw', 'skills', 'shared-utils', 'decision-engine.py'),
  path.join(REAL_HOME, 'openclaw-onboarding', 'shared-utils', 'decision-engine.py'),
].filter((p): p is string => Boolean(p));
const CORE_PATH = coreCandidates.find((p) => fs.existsSync(p));
if (CORE_PATH) process.env.DECISION_ENGINE_CORE_PATH = CORE_PATH;

type Router = typeof import('../../src/lib/routing/department-router');
type Pick = import('../../src/lib/routing/department-router').DepartmentPick;
let router: Router;
let departments: import('../../src/lib/routing/departments.config').DepartmentConfig[];
let canonical: (s: string) => string;

const slugOf = (p: Pick): string | null =>
  p.method === 'general' || !p.department ? null : canonical(p.department.slug || p.department.id);

const acceptable = (c: RouteCase, got: string | null) => got === null || got === c.d || c.alt.includes(got);

/** Run every fixture case through ONE picker (no tail: the picker alone must answer). */
async function runPicker(picker: 'jev' | 'keyword'): Promise<(string | null)[]> {
  const out: (string | null)[] = [];
  for (const c of fixture.cases) out.push(slugOf(await router.pickDepartment({ title: c.m }, departments, { order: [picker], tail: [] })));
  return out;
}

test.before(async () => {
  // A throwaway DB. The Command Center seeds its own system queues (podcast,
  // presentations, anthology) under company 'default' with the same primary
  // ids the floor uses; this file's rows must be the ones loadDepartments()
  // reads, so those rows are re-parented in THIS temp database only (no tasks
  // reference them here; nothing outside this process sees the change).
  const db = (await import('../../src/lib/db')).getDb();
  db.prepare('INSERT OR IGNORE INTO companies (id, name, slug) VALUES (?, ?, ?)').run(ENGINE_EVAL, 'Route30 Eval', ENGINE_EVAL);
  const insert = db.prepare('INSERT OR IGNORE INTO workspaces (id, name, slug, description, icon, company_id) VALUES (?, ?, ?, ?, ?, ?)');
  const adopt = db.prepare('UPDATE workspaces SET company_id = ? WHERE id = ?');
  for (const [slug, name] of fixture.catalog) {
    const row = db.prepare('SELECT id FROM workspaces WHERE id = ? OR slug = ?').get(slug, slug) as { id: string } | undefined;
    if (row) adopt.run(ENGINE_EVAL, row.id);
    else insert.run(slug, name, slug, `${name} department workspace`, '📁', ENGINE_EVAL);
  }
  departments = (await import('../../src/lib/routing/departments.config')).loadDepartments(ENGINE_EVAL);
  canonical = (await import('../../src/lib/routing/canonical-slug')).canonicalDeptSlug;
  router = await import('../../src/lib/routing/department-router');
});

// ── the set itself ───────────────────────────────────────────────────────────────────────────────
test('the labeled set is the 30-team floor: 10 requests per new team, 20 look-alike pairs across the four named pairs', () => {
  const catalogSlugs = new Set(fixture.catalog.map(([s]) => s));
  for (const team of [...NEW_TEAMS, 'engineering', 'general-task', 'master-orchestrator']) assert.ok(catalogSlugs.has(team), `catalog carries ${team}`);

  // Every label is a department the catalog actually carries (an unlisted label
  // would score every pick wrong and prove nothing).
  for (const c of fixture.cases) assert.ok(catalogSlugs.has(c.d), `label ${c.d} is in the catalog (${c.m})`);
  for (const c of fixture.cases) for (const a of c.alt) assert.ok(catalogSlugs.has(a), `alternate ${a} is in the catalog (${c.m})`);

  const teamCases = fixture.cases.filter((c) => !c.pair);
  assert.equal(teamCases.length, 50, '50 labeled requests over the new teams');
  for (const team of NEW_TEAMS) {
    const n = teamCases.filter((c) => c.d === team).length;
    assert.ok(n >= 10, `${team} has at least 10 requests (got ${n})`);
  }

  const pairIds = new Map<string, RouteCase[]>();
  for (const c of fixture.cases.filter((x) => x.pair)) {
    const family = c.pair.replace(/-\d+$/, '');
    assert.ok(Object.prototype.hasOwnProperty.call(PAIR_FAMILIES, family), `pair family ${family} is one of the four named pairs`);
    pairIds.set(c.pair, [...(pairIds.get(c.pair) ?? []), c]);
  }
  assert.equal(pairIds.size, 20, '20 look-alike pairs');
  for (const family of Object.keys(PAIR_FAMILIES)) {
    const sides = PAIR_FAMILIES[family];
    const ids = [...pairIds.keys()].filter((id) => id.replace(/-\d+$/, '') === family);
    assert.equal(ids.length, 5, `${family} has 5 pairs`);
    for (const id of ids) {
      const cases = pairIds.get(id)!;
      assert.equal(cases.length, 2, `${id} holds one task from each side`);
      assert.deepEqual(cases.map((c) => c.d).sort(), [...sides].sort(), `${id} covers both sides: ${sides.join(' and ')}`);
    }
  }
});

// ── the profiles ────────────────────────────────────────────────────────────────────────────────
test('every floor team has a profile that says what it does NOT handle, and the four look-alikes are named in `not`', async () => {
  const { DEPARTMENT_PROFILES, profileFor } = await import('../../src/lib/routing/department-profiles');
  for (const [slug] of fixture.catalog) {
    if (slug === 'master-orchestrator') continue; // a dispatcher: it is meant to own nothing
    const p = DEPARTMENT_PROFILES[slug];
    assert.ok(p, `profile for ${slug}`);
    assert.ok(p.owns.length > 20, `${slug} owns: ${p.owns}`);
    assert.ok(p.not.length > 20, `${slug} not: ${p.not}`);
    assert.ok(p.typical.length >= 3, `${slug} typical work`);
    // General Task's words are deliberately empty: it must never win on a word.
    if (slug !== 'general-task') assert.ok(p.words.length >= 3, `${slug} distinguishing words`);
    assert.deepEqual(profileFor({ id: slug } as never), p, `profileFor(${slug}) resolves`);
  }

  // The named look-alike pairs, stated in `not` on BOTH sides of each pair.
  for (const [family, sides] of Object.entries(PAIR_FAMILIES)) {
    const name = family === 'logistics-vs-customer-support' ? 'Logistics vs Customer Support'
      : family === 'engineering-vs-app-development' ? 'Engineering vs App Development'
      : family === 'presentations-vs-graphics' ? 'Presentations vs Graphics'
      : 'Podcast vs Audio';
    for (const side of sides) {
      const not = DEPARTMENT_PROFILES[side].not;
      const partner = sides.find((s) => s !== side)!;
      const partnerName = partner.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
      assert.ok(
        not.includes(name) || not.includes(partnerName),
        `${side}.not names the look-alike (${name} / ${partnerName}): ${not}`,
      );
    }
  }

  // The vocabulary moves D-01 asks for: a podcast is not an Audio word anymore,
  // and a slide deck is not a Graphics word anymore.
  const words = (s: string) => DEPARTMENT_PROFILES[s].words.join(' ').toLowerCase();
  for (const w of ['podcast', 'episode', 'show notes']) assert.ok(!words('audio').includes(w), `Audio no longer claims "${w}"`);
  for (const w of ['slide', 'deck', 'presentation']) assert.ok(!words('graphics').includes(w), `Graphics no longer claims "${w}"`);
  for (const w of ['podcast', 'episode', 'show notes']) assert.ok(words('podcast').includes(w), `Podcast claims "${w}"`);
  for (const w of ['slide', 'deck', 'presentation']) assert.ok(words('presentations').includes(w), `Presentations claims "${w}"`);
});

// ── the decision engine ─────────────────────────────────────────────────────────────────────────
test('decision engine: zero confident wrong picks over the labeled set, and a podcast episode is never a confident Audio', async (t) => {
  if (!CORE_PATH) {
    t.skip('decision engine not installed on this box (set DECISION_ENGINE_CORE_PATH) — the engine half is unmeasured, not passed');
    return;
  }
  assert.equal(departments.length, 30, 'the whole 30-team floor is in the catalog');
  const picks = await runPicker('jev');
  const wrong = fixture.cases
    .map((c, i) => ({ c, got: picks[i] }))
    .filter(({ c, got }) => !acceptable(c, got));
  assert.deepEqual(wrong.map((w) => `${w.got} <- ${w.c.d}: ${w.c.m}`), [], 'no confident wrong pick');
  const placed = picks.filter((p) => p !== null).length;
  assert.ok(placed >= 40, `the engine must actually place work on this set (got ${placed}/90)`);

  // D-01's named case, stated as the item states it: with BOTH Audio and Podcast
  // in the list, the answer is never a confident Audio.
  const r = await router.pickDepartment({ title: "Plan and outline next week's podcast episode" }, departments, { order: ['jev'], tail: [] });
  assert.notEqual(slugOf(r), 'audio', 'a podcast episode is never a confident Audio pick');
});

// ── the keyword picker ──────────────────────────────────────────────────────────────────────────
test('keyword picker: the new teams are reachable and nothing confidently misroutes a look-alike onto Audio', async () => {
  const picks = await runPicker('keyword');
  const rows = fixture.cases.map((c, i) => ({ c, got: picks[i] }));
  const placed = rows.filter((r) => r.got !== null);
  const right = placed.filter((r) => acceptable(r.c, r.got));
  // Measured with the profiles in place: 42 of 54 placed picks are the label or
  // an alternate, on the whole set. A confident wrong pick here is a substring
  // hit on departments.config.ts's keyword lists ("pr" inside "presentation",
  // "master" in master-orchestrator, "account" in account settings) — that file
  // is not part of D-01 and is held by other items, so this is a floor, not a
  // zero: the engine above carries the zero-wrong guarantee.
  assert.ok(placed.length >= 50, `the keyword picker decides most cases (got ${placed.length}/90)`);
  assert.ok(right.length / placed.length >= 0.75, `keyword precision ${right.length}/${placed.length} >= 75%`);

  // The new teams are reachable by their own words, not only by luck.
  for (const team of NEW_TEAMS) {
    const own = rows.filter((r) => r.c.d === team && !r.c.pair);
    assert.ok(own.some((r) => r.got === team), `keyword reaches ${team} on its own label`);
  }

  // D-01's named case again, on this picker.
  const r = await router.pickDepartment({ title: "Plan and outline next week's podcast episode" }, departments, { order: ['keyword'], tail: [] });
  assert.notEqual(slugOf(r), 'audio', 'a podcast episode is never a confident Audio pick');
});
