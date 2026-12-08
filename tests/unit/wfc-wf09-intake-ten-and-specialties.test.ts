/**
 * WF-09 — intake accepts a department identifier or a specialty identifier and
 * routes to the specialty; an old identifier still lands in the same place.
 *
 * The ten-department contract on `department_slug` is master section 7 CC-04:
 *   (a) a department with exactly one specialty resolves to it;
 *   (b) any other department id is refused HTTP 422 naming every specialty to
 *       send instead — never silently unfiltered.
 * Specialty identifiers and old specialty spellings route exactly as before,
 * through the same `canonicalDeptSlug` fallback the screens use.
 *
 * Drives the REAL signed ingest POST against an isolated temp DB.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

import { DEPARTMENTS, specialtiesOf } from '../../src/lib/routing/department-groups';

const root = process.env.CC_TEST_FIXTURE_ROOT!;
const WEBHOOK_SECRET = 'wfc-wf09-webhook-secret';
Object.assign(process.env, {
  OPENCLAW_ROOT: path.join(root, 'openclaw'),
  OPENCLAW_WORKSPACE_ROOT: root,
  WORKSPACE_BASE_PATH: root,
  DISABLE_CRON: '1',
  DISABLE_BRIDGE_BOOTSTRAP: '1',
  OWNER_NOTIFY_TELEGRAM_DISABLED: '1',
  WEBHOOK_SECRET,
});
delete process.env.GOOGLE_API_KEY;
delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.OPENAI_API_KEY;

let db: typeof import('../../src/lib/db');
let POST: typeof import('../../src/app/api/tasks/ingest/route')['POST'];
const workspaceIds: Record<string, string> = {};

const ALL_SPECIALTIES = DEPARTMENTS.flatMap((department) => specialtiesOf(department.id));

test.before(async () => {
  db = await import('../../src/lib/db');
  db.getDb();
  POST = (await import('../../src/app/api/tasks/ingest/route')).POST;
  fs.mkdirSync(path.join(root, 'openclaw', 'agents'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'openclaw', 'openclaw.json'),
    JSON.stringify({ agents: { list: [] } }),
  );

  db.run("INSERT OR IGNORE INTO companies(id,name,slug) VALUES('default','Default','default')");
  for (const slug of ['general-task', ...ALL_SPECIALTIES]) {
    db.run('INSERT OR IGNORE INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)', [
      randomUUID(),
      slug,
      slug,
      'default',
    ]);
    const row = db.queryOne<{ id: string }>(
      'SELECT id FROM workspaces WHERE slug = ? AND company_id = ? LIMIT 1',
      [slug, 'default'],
    )!;
    workspaceIds[slug] = row.id;
  }
  db.run('UPDATE clients SET interview_complete = 0 WHERE is_self = 1');
  process.env.MC_COMPANY_ID = 'default';
});

test.after(() => {
  db?.closeDb();
});

async function ingest(payload: Record<string, unknown>) {
  const rawBody = JSON.stringify(payload);
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
  return POST(
    new NextRequest('http://localhost/api/tasks/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': signature },
      body: rawBody,
    }),
  );
}

test('[WF-09] every specialty identifier routes to its own workspace', async () => {
  assert.equal(ALL_SPECIALTIES.length, 29, 'the ten-card floor is 29 specialties (General Task, the 30th, sits in general; DEC6 CORE-03)');
  for (const specialty of ALL_SPECIALTIES) {
    const res = await ingest({
      title: `wf09 specialty ${specialty}`,
      department_slug: specialty,
      idempotency_key: randomUUID(),
    });
    const text = await res.clone().text();
    assert.equal(res.status, 201, `${specialty}: ${text}`);
    const body = (await res.json()) as { workspace_id?: string };
    assert.equal(body.workspace_id, workspaceIds[specialty], `${specialty} workspace`);
  }
});

test('[WF-09] every single-specialty department resolves to its one specialty', async () => {
  const singles = DEPARTMENTS.filter((d) => specialtiesOf(d.id).length === 1);
  assert.ok(singles.length > 0);
  for (const department of singles) {
    const [specialty] = specialtiesOf(department.id);
    const res = await ingest({
      title: `wf09 single ${department.id}`,
      department_slug: department.id,
      idempotency_key: randomUUID(),
    });
    const text = await res.clone().text();
    assert.equal(res.status, 201, `${department.id}: ${text}`);
    const body = (await res.json()) as { workspace_id?: string };
    assert.equal(body.workspace_id, workspaceIds[specialty], `${department.id} -> ${specialty}`);
  }
});

test('[WF-09] every multi-specialty department is refused naming its specialties', async () => {
  const multi = DEPARTMENTS.filter((d) => specialtiesOf(d.id).length > 1);
  assert.ok(multi.length > 0);
  for (const department of multi) {
    const res = await ingest({
      title: `wf09 multi ${department.id}`,
      department_slug: department.id,
      idempotency_key: randomUUID(),
    });
    assert.equal(res.status, 422, `${department.id} refused`);
    const body = (await res.json()) as { error?: string };
    assert.equal(
      body.error,
      `department_slug '${department.id}' is a department, not a specialty. Send one of: ${specialtiesOf(department.id).join(', ')}.`,
    );
  }
});

test('[WF-09] every one of the ten department identifiers is handled, never silently routed', async () => {
  assert.equal(DEPARTMENTS.length, 10);
  for (const department of DEPARTMENTS) {
    const res = await ingest({
      title: `wf09 ten ${department.id}`,
      department_slug: department.id,
      idempotency_key: randomUUID(),
    });
    const single = specialtiesOf(department.id).length === 1;
    assert.equal(res.status, single ? 201 : 422, `${department.id} status`);
    if (single) {
      const body = (await res.json()) as { workspace_id?: string };
      assert.equal(body.workspace_id, workspaceIds[specialtiesOf(department.id)[0]]);
    } else {
      const body = (await res.json()) as { error?: string };
      assert.match(body.error ?? '', /is a department, not a specialty\. Send one of: /);
    }
  }
});

test('[WF-09] an old specialty identifier still lands in the same place', async () => {
  const old: Array<[string, string]> = [
    ['dept-marketing', 'marketing'],
    ['dept-webdev', 'web-development'],
    ['ceo', 'master-orchestrator'],
    ['video-production', 'video'],
    ['audio-production', 'audio'],
    ['billing', 'billing-finance'],
    ['legal-compliance', 'legal'],
  ];
  for (const [sent, canonical] of old) {
    const res = await ingest({
      title: `wf09 old ${sent}`,
      department_slug: sent,
      idempotency_key: randomUUID(),
    });
    const text = await res.clone().text();
    assert.equal(res.status, 201, `${sent}: ${text}`);
    const body = (await res.json()) as { workspace_id?: string };
    assert.equal(body.workspace_id, workspaceIds[canonical], `${sent} -> ${canonical}`);
  }
});

test('[WF-09] each of the ten department identifiers is matched case-insensitively', async () => {
  for (const department of DEPARTMENTS) {
    const specialties = specialtiesOf(department.id);
    const res = await ingest({
      title: `wf09 upper ${department.id}`,
      department_slug: department.id.toUpperCase(),
      idempotency_key: randomUUID(),
    });
    if (specialties.length === 1) {
      const text = await res.clone().text();
      assert.equal(res.status, 201, `${department.id.toUpperCase()}: ${text}`);
      const body = (await res.json()) as { workspace_id?: string };
      assert.equal(body.workspace_id, workspaceIds[specialties[0]], `${department.id} upper`);
    } else {
      assert.equal(res.status, 422, `${department.id.toUpperCase()} refused`);
      const body = (await res.json()) as { error?: string };
      for (const specialty of specialties) {
        assert.ok(
          (body.error ?? '').includes(specialty),
          `${department.id.toUpperCase()} refusal names ${specialty}`,
        );
      }
    }
  }
});

test('[WF-09] the normalizer\'s full legacy alias set lands on its home specialty', async () => {
  const aliases: Array<[string, string]> = [
    ['ceo', 'master-orchestrator'],
    ['ceo-com', 'master-orchestrator'],
    ['com', 'master-orchestrator'],
    ['central-operations', 'master-orchestrator'],
    ['dept-ceo', 'master-orchestrator'],
    ['billing', 'billing-finance'],
    ['webdev', 'web-development'],
    ['web-dev', 'web-development'],
    ['web', 'web-development'],
    ['appdev', 'app-development'],
    ['app-dev', 'app-development'],
    ['mobile', 'app-development'],
    ['software-development', 'engineering'],
    ['software-dev', 'engineering'],
    ['apps', 'engineering'],
    ['compliance', 'legal'],
    ['support', 'customer-support'],
    ['customer-service', 'customer-support'],
    ['comms', 'communications'],
    ['communication', 'communications'],
    ['social', 'social-media'],
    ['paid-ads', 'paid-advertisement'],
    ['paid-advertising', 'paid-advertisement'],
    ['openclaw', 'openclaw-maintenance'],
    ['general', 'general-task'],
    ['misc', 'general-task'],
    ['catch-all', 'general-task'],
    ['catchall', 'general-task'],
    ['unclassified', 'general-task'],
    ['marketing-dept', 'marketing'],
    ['sales-dept', 'sales'],
    ['dept-crm-dept', 'crm'],
  ];
  for (const [sent, canonical] of aliases) {
    const res = await ingest({
      title: `wf09 alias ${sent}`,
      department_slug: sent,
      idempotency_key: randomUUID(),
    });
    const text = await res.clone().text();
    assert.equal(res.status, 201, `${sent}: ${text}`);
    const body = (await res.json()) as { workspace_id?: string };
    assert.equal(body.workspace_id, workspaceIds[canonical], `${sent} -> ${canonical}`);
  }
});
