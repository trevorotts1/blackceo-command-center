/**
 * WFC D-09 — no-regression measurement for the assistant's department hint.
 *
 *   npx tsx scripts/eval-agent-hint.ts --onboarding <openclaw-onboarding clone> [--fixture route500]
 *
 * Runs the real department chain (decision engine -> nearest-SOP vote -> model pick) over a labeled fixture
 * (default: the 169 set; `--fixture route500`: the 500 held-out set) in four arms:
 *   none  — no hint (today's behaviour)      right — hint = the labeled department (a perfect assistant)
 *   wrong — hint = a deliberately wrong team  off   — ROUTING_AGENT_LEAN=0 with the wrong hint
 * The model is a FIXED STAND-IN (it always answers the first candidate), so this measures what the hint can
 * change in the CODE: which requests reach the model step, whether the request differs only by the one guess
 * line, and whether anything decided before the model step moved. It cannot measure how a live model reacts to
 * the extra guess; that needs a live run and is reported as UNDETERMINED by the caller. Exit 1 when a
 * regression condition is violated. No keys, no network (decision engine = local word matcher).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EVAL_COMPANY, loadFixture, score3, seedFloorWorkspaces } from './eval-department-routing';

async function main(): Promise<void> {
  const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  const core = path.join(path.resolve(String(arg('--onboarding'))), 'shared-utils', 'decision-engine.py');
  if (!fs.existsSync(core)) { console.error('usage: npx tsx scripts/eval-agent-hint.ts --onboarding <clone> [--fixture route500]'); process.exit(2); }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd09-eval-'));
  Object.assign(process.env, {
    DATABASE_PATH: path.join(tmp, 'eval.db'), CC_TEST_FIXTURE_ROOT: tmp, OPENCLAW_ROOT: path.join(tmp, 'oc'), HOME: tmp, OC_CONFIG: path.join(tmp, 'oc'),
    DISABLE_CRON: '1', DISABLE_BRIDGE_BOOTSTRAP: '1', OWNER_NOTIFY_TELEGRAM_DISABLED: '1', DECISION_ENGINE_CORE_PATH: core, DECISION_ENGINE_MODE: 'auto', JEV_SOP_PROFILES: '0',
  });
  for (const k of ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'ROUTING_AGENT_LEAN']) delete process.env[k];
  const { getDb } = await import('../src/lib/db');
  const { loadDepartments } = await import('../src/lib/routing/departments.config');
  const router = await import('../src/lib/routing/department-router');
  const { canonicalDeptSlug } = await import('../src/lib/routing/canonical-slug');
  const { catalog, cases } = loadFixture(arg('--fixture'));
  seedFloorWorkspaces(getDb(), catalog);
  const departments = loadDepartments(EVAL_COMPANY);
  const slugOf = (d?: { slug?: string; id: string } | null) => (d ? canonicalDeptSlug(d.slug || d.id) : null);

  type Seen = { candidates: unknown; guesses: string[]; taskText: string };
  const arms: Record<string, { picks: (string | null)[]; methods: Record<string, number>; model: (Seen | null)[]; hintLines: number }> = {};
  const run = async (name: string, hintFor: (c: (typeof cases)[number]) => string | undefined, off = false) => {
    if (off) process.env.ROUTING_AGENT_LEAN = '0'; else delete process.env.ROUTING_AGENT_LEAN;
    const a = { picks: [] as (string | null)[], methods: {} as Record<string, number>, model: [] as (Seen | null)[], hintLines: 0 };
    for (const c of cases) {
      let seen: Seen | null = null;
      const h = hintFor(c);
      const r = await router.pickDepartment({ title: c.m }, departments, {
        ...(h ? { agentHint: h } : {}),
        tiebreakSeam: { model: 'stand-in', permissionOverride: true, tiebreak: async (req) => { seen = { candidates: req.candidates, guesses: req.guesses ?? [], taskText: req.taskText }; return { decided: true, departmentId: req.candidates[0].id, provenance: 'stand-in' }; } },
      });
      a.picks.push(slugOf(r.department)); a.methods[r.method] = (a.methods[r.method] ?? 0) + 1; a.model.push(seen);
      if (seen && (seen as Seen).guesses.some((g) => g.startsWith('the assistant that took the request'))) a.hintLines++;
    }
    arms[name] = a;
  };
  const wrongOf = (c: (typeof cases)[number]) => (c.d === 'legal' ? 'sales' : 'legal');
  await run('none', () => undefined);
  await run('right', (c) => (c.d === 'general-task' ? undefined : c.d));
  await run('wrong', wrongOf);
  await run('off', wrongOf, true);

  const base = arms.none;
  const reached = base.model.filter(Boolean).length;
  console.log(`fixture ${arg('--fixture') ?? '169'}: ${cases.length} requests; ${reached} reach the model step (the rest are decided by the engine or the SOP vote first)`);
  let bad = 0;
  for (const [name, a] of Object.entries(arms)) {
    const s = score3(cases, a.picks);
    const sameReach = a.model.every((m, i) => !!m === !!base.model[i]);
    const sameBody = a.model.every((m, i) => !m || !base.model[i] || (JSON.stringify(m.candidates) === JSON.stringify(base.model[i]!.candidates) && m.taskText === base.model[i]!.taskText));
    const extra = (m: Seen | null, i: number) => (m && base.model[i] ? m.guesses.length - base.model[i]!.guesses.length : 0);
    const onlyOneExtra = a.model.every((m, i) => (name === 'none' || name === 'off' ? extra(m, i) === 0 : extra(m, i) === 0 || extra(m, i) === 1));
    const pre = a.picks.every((p, i) => base.model[i] || p === base.picks[i]);
    console.log(`${name.padEnd(6)} right-dept ${(s.a * 100).toFixed(1)}%  General-ok ${(s.b * 100).toFixed(1)}%  wrong-dept ${s.wrongDept}  total-wrong ${s.total}  methods ${JSON.stringify(a.methods)}  hint-lines-in-prompts ${a.hintLines}  same-requests-reach-model ${sameReach}  same-candidates-and-task ${sameBody}  at-most-one-extra-guess ${onlyOneExtra}  decided-before-model-unchanged ${pre}`);
    if (!sameReach || !sameBody || !onlyOneExtra || !pre) bad++;
    if (name !== 'none' && (s.a < score3(cases, base.picks).a || s.total > score3(cases, base.picks).total)) bad++;
  }
  if (arms.off.hintLines !== 0) bad++;
  console.log(bad ? 'REGRESSION CONDITION VIOLATED' : 'no regression condition violated (stand-in model; live-model reaction to the extra guess is NOT measured here)');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
