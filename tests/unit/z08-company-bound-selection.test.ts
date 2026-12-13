/**
 * Z08 — head and campaign selection bind to the ACTIVE company.
 *
 * Two companies share one database. Each one carries the same runtime name, the
 * same workspace slug (`video`) and its own head. The pre-Z08 lookups were
 * company-blind with `LIMIT 1` / `updated_at DESC`, so the newer foreign row or
 * the first row could answer and attribute a task or a campaign to the wrong
 * team. This pins the company-scoped answers and the holds:
 *
 *   B1  the company comes from the authenticated context, never from a row pick
 *   B2  every join is company- and archive-constrained; a duplicate is a HOLD
 *   B3  a folded Video specialty answers from its live Creative & Media home
 *       while the Video label is retained; a protected live custom team in its
 *       own company stays eligible
 *   B4  the campaign row, its cards and a lookup BY campaign id keep the same
 *       company
 *
 * Runs against a THROWAWAY DB (./_isolated-db must stay the FIRST import).
 */

import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getDb, run, queryAll, queryOne } from '../../src/lib/db';
import { resolveDepartmentHead, departmentHeadAgentId } from '../../src/lib/routing/executor-runtime';
import { createAdCampaign, getAdCampaign, AdCampaignError } from '../../src/lib/ad-campaigns';

/**
 * Isolate the runtime ROOT before the modules under test are imported. On the
 * operator Mac `~/.openclaw` IS a core-roster box whose registry does not list
 * these fixture runtime ids, and a core box deliberately refuses a head it
 * believes was retired. The roster gate is not what this suite tests, so the
 * fixture root is a plain (non-core) box.
 */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'z08-runtime-'));
process.env.OPENCLAW_ROOT = ROOT;
process.env.CC_TEST_FIXTURE_ROOT ??= ROOT;
test.after(() => {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

getDb();

/** A fresh company id per test, so one shared fixture DB never collides. */
let seq = 0;
function freshCompany(tag: string): string {
  const id = `z08-${tag}-${process.pid}-${++seq}`;
  run('INSERT OR IGNORE INTO companies(id,name,slug) VALUES(?,?,?)', [id, id, id]);
  return id;
}

interface Seed {
  company: string;
  workspace: string;
  head: string;
}

/**
 * Two companies, each with a Video workspace whose head agent carries the SAME
 * runtime name `dept-video` — the collision the card names ("two companies
 * having the same runtime name"). `workspaces.slug` is globally UNIQUE, so the
 * slugs differ; the runtime name is what used to answer across companies.
 * `newer` makes THIS company's head the newer row, so a surviving
 * `updated_at DESC` order would pick it for the other company too.
 */
function twoCompanies(newer: 'a' | 'b', archiveSecond = true): Seed[] {
  const now = new Date();
  const stamp = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();
  const out: Seed[] = [];
  const companies: [string, number][] = [
    [freshCompany('alpha'), newer === 'a' ? 5000 : 1000],
    [freshCompany('bravo'), newer === 'b' ? 5000 : 1000],
  ];
  for (const [company, offset] of companies) {
    const workspace = randomUUID();
    const head = randomUUID();
    const archived = archiveSecond && offset === 1000 ? stamp(9000) : null;
    // agents.workspace_id and workspaces.head_agent_id point at each other, so
    // the agent is inserted unattached, the workspace names it, then it is bound.
    run(
      `INSERT INTO agents(id,name,role,status,workspace_id,openclaw_agent_id,created_at,updated_at)
       VALUES(?,?,?,?,NULL,?,?,?)`,
      [head, `${company} Video Head`, 'Video Lead', 'standby', 'dept-video', stamp(0), stamp(offset)],
    );
    run(
      `INSERT INTO workspaces(id,name,slug,department_group,company_id,archived_at,head_agent_id,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      [workspace, 'Video Team', `video-${company}`, 'video', company, archived, head, stamp(0), stamp(0)],
    );
    run('UPDATE agents SET workspace_id = ? WHERE id = ?', [workspace, head]);
    out.push({ company, workspace, head });
  }
  return out;
}

test('B1/B2: two companies with the same runtime name resolve their OWN head', () => {
  const seeds = twoCompanies('a', false); // BOTH live: the collision is the runtime name
  const [alpha, bravo] = seeds;

  // Company A: its head is the NEWER row. A blind `updated_at DESC` would also
  // hand this row to company B — that is precisely the wrong-team defect.
  assert.equal(departmentHeadAgentId('video', { companyId: alpha.company }), alpha.head, 'A answers A');
  assert.equal(departmentHeadAgentId('video', { companyId: bravo.company }), bravo.head, 'B answers B, never the newer foreign row');

  // Same Runtime NAME, different companies: the answers must differ, which is
  // impossible for a query scoped only by `openclaw_agent_id`.
  assert.notEqual(
    resolveDepartmentHead('video', { companyId: alpha.company }).agentId,
    resolveDepartmentHead('video', { companyId: bravo.company }).agentId,
    'a runtime name shared by two companies resolves per company',
  );
});

test('B2: no company context is a HOLD, never a row pick', () => {
  const [alpha] = twoCompanies('a');
  const none = resolveDepartmentHead('video', { companyId: null });
  assert.equal(none.agentId, null, 'no company means no answer');
  assert.equal(none.holdReason, 'company_context_missing');
  assert.ok(alpha.head, 'the row still exists — the hold is about proof, not absence');
});

test('B2: an archived workspace head is never the target', () => {
  // `twoCompanies` archives the OLDER company's workspace. Ask the company whose
  // only `video` row is archived: its head must not answer through that row.
  const [alpha, bravo] = twoCompanies('a'); // A newer (live), B older (archived)
  const bravoHead = queryOne<{ openclaw_agent_id: string }>(
    'SELECT openclaw_agent_id FROM agents WHERE id = ?',
    [bravo.head],
  );
  assert.equal(bravoHead?.openclaw_agent_id, 'dept-video', 'the archived company still holds the binding');

  // Company B's only workspace is archived, so the scoped lookup must hold even
  // though the agent row itself is still live.
  const b = resolveDepartmentHead('video', { companyId: bravo.company });
  assert.ok(b.holdReason, `archived workspace cannot supply a head, got ${JSON.stringify(b)}`);

  // Company A's live row still answers — the exclusion is per-row, not global.
  assert.equal(resolveDepartmentHead('video', { companyId: alpha.company }).agentId, alpha.head);
});

test('B2: two equally-live heads in ONE company are ambiguous and held', () => {
  const company = freshCompany('ambiguous');
  const ids: string[] = [];
  // TWO live departments inside one company both head by the same runtime name —
  // e.g. a `video` team and a second Video workspace, both carrying `dept-video`.
  for (const n of [1, 2]) {
    const ws = randomUUID();
    const agent = randomUUID();
    run(
      `INSERT INTO agents(id,name,role,status,workspace_id,openclaw_agent_id)
       VALUES(?,?,?,?,NULL,?)`,
      [agent, `Video Head ${n}`, 'Video Lead', 'standby', 'dept-video'],
    );
    run('INSERT INTO workspaces(id,name,slug,department_group,company_id) VALUES(?,?,?,?,?)',
      [ws, `Video ${n}`, `video-${company}-${n}`, 'video', company]);
    run('UPDATE agents SET workspace_id = ? WHERE id = ?', [ws, agent]);
    ids.push(agent);
  }
  const resolved = resolveDepartmentHead('video', { companyId: company });
  assert.equal(resolved.agentId, null, 'two live heads are never a first-row pick');
  assert.match(resolved.holdReason ?? '', /more than one live head/);
  assert.equal(ids.length, 2);
});

test('B3: a folded Video specialty answers from its live Creative & Media home', () => {
  const company = freshCompany('fold');
  const creativeWs = randomUUID();
  const creativeHead = randomUUID();
  run(
    `INSERT INTO agents(id,name,role,status,workspace_id,openclaw_agent_id)
     VALUES(?,?,?,?,NULL,?)`,
    [creativeHead, 'Creative Head', 'Creative Lead', 'standby', 'dept-creative-media'],
  );
  run(
    `INSERT INTO workspaces(id,name,slug,department_group,company_id,head_agent_id)
     VALUES(?,?,?,?,?,?)`,
    [creativeWs, 'Creative & Media', 'creative-media', 'creative-media', company, creativeHead],
  );
  run('UPDATE agents SET workspace_id = ? WHERE id = ?', [creativeWs, creativeHead]);

  const resolved = resolveDepartmentHead('video', { companyId: company });
  assert.equal(resolved.agentId, creativeHead, 'Video folds onto its live Creative & Media home');
  assert.equal(resolved.foldedHome, 'creative-media', 'the home it folded to is reported');
  assert.equal(resolved.departmentId, 'video', 'the Video label is retained');
});

test('B3: a protected live custom Video team stays eligible inside its own company', () => {
  const company = freshCompany('custom');
  const customWs = randomUUID();
  const customHead = randomUUID();
  // A client's OWN team slugged `video` — never force-filed into a group, and
  // never reachable from another company.
  run(
    `INSERT INTO agents(id,name,role,status,workspace_id,openclaw_agent_id) VALUES(?,?,?,?,NULL,?)`,
    [customHead, 'Studio Lead', 'Producer', 'standby', 'dept-video'],
  );
  run(
    `INSERT INTO workspaces(id,name,slug,company_id,head_agent_id) VALUES(?,?,?,?,?)`,
    [customWs, 'Our Studio', `video-${company}`, company, customHead],
  );
  run('UPDATE agents SET workspace_id = ? WHERE id = ?', [customWs, customHead]);

  assert.equal(resolveDepartmentHead('video', { companyId: company }).agentId, customHead);
  // Another company asking for `video` cannot reach it.
  assert.notEqual(resolveDepartmentHead('video', { companyId: freshCompany('other') }).agentId, customHead);
});

test('B2: a disabled (offline) runtime is not the head', () => {
  const company = freshCompany('offline');
  const ws = randomUUID();
  const agent = randomUUID();
  run('INSERT INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)', [ws, 'Video', `video-${company}`, company]);
  run(
    `INSERT INTO agents(id,name,role,status,workspace_id,openclaw_agent_id) VALUES(?,?,?,?,?,?)`,
    [agent, 'Offline Video Head', 'Video Lead', 'offline', ws, 'dept-video'],
  );
  const resolved = resolveDepartmentHead('video', { companyId: company });
  assert.notEqual(resolved.agentId, agent, 'an offline runtime never answers');
});

test('B4: the campaign, its cards and a lookup BY id keep one company', () => {
  const company = freshCompany('campaign');
  const ws = randomUUID();
  run('INSERT INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)', [ws, 'Video', 'video-'+company, company]);

  const jobId = `z08-campaign-${randomUUID()}`;
  createAdCampaign({ job_id: jobId, show_name: 'Binding Show', workspace: ws, company_id: company });

  const campaign = queryOne<{ workspace_id: string; company_id: string | null }>(
    'SELECT workspace_id, company_id FROM campaigns WHERE id = ?',
    [jobId],
  );
  assert.equal(campaign?.workspace_id, ws, 'campaign bound to the named workspace');
  assert.equal(campaign?.company_id, company, 'campaign row carries the company');

  const cards = queryAll<{ workspace_id: string }>('SELECT workspace_id FROM tasks WHERE campaign_id = ?', [jobId]);
  assert.ok(cards.length >= 8, 'cards were created');
  assert.ok(cards.every((c) => c.workspace_id === ws), 'every card is in the same workspace/company');

  // A lookup BY campaign id returns the row that carries that same company, so
  // every later read (board, report-back, a card lookup) keeps the binding.
  const seen = getAdCampaign(jobId);
  assert.ok(seen.campaign, 'the campaign is readable by its own id');
  assert.equal((seen.campaign as { company_id?: string }).company_id, company);
});

test('B4: a workspace of another company is refused before any write', () => {
  const company = freshCompany('claim');
  // A live workspace that belongs to company A, claimed for `company`.
  const foreign = twoCompanies('a')[0];

  const jobId = `z08-foreign-${randomUUID()}`;
  assert.throws(
    () => createAdCampaign({ job_id: jobId, show_name: 'Wrong Team Show', workspace: foreign.workspace, company_id: company }),
    (err: unknown) => err instanceof AdCampaignError && err.code === 'COMPANY_UNRESOLVED',
    'a claim contradicting the workspace company is refused',
  );
  assert.equal(
    queryOne<{ id: string }>('SELECT id FROM campaigns WHERE id = ?', [jobId]),
    undefined,
    'nothing was written',
  );
});

test('B4: an archived workspace is refused, never bound', () => {
  const [alpha, bravo] = twoCompanies('a'); // B's workspace is archived
  const jobId = `z08-archived-${randomUUID()}`;
  assert.throws(
    () => createAdCampaign({ job_id: jobId, show_name: 'Archived Show', workspace: bravo.workspace }),
    (err: unknown) => err instanceof AdCampaignError && err.code === 'WORKSPACE_NOT_RESOLVABLE',
    'an archived workspace is not a target',
  );
  assert.equal(queryOne<{ id: string }>('SELECT id FROM campaigns WHERE id = ?', [jobId]), undefined);
  assert.ok(alpha.workspace, 'the live company is untouched');
});
