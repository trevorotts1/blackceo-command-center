import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentWithLoad } from '@/lib/routing/department-router';

test('only unassigned verbatim funnel requests with one eligible installed owner get a fallback', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'funnel-routing-'));
  const catalog = path.join(root, 'skill-department-map.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  Object.assign(process.env, {
    DATABASE_PATH: path.join(root, 'test.db'), CC_SKILL_ROOTS: root, CC_SKILL_DEPARTMENT_MAP: catalog,
    DECISION_ENGINE_MODE: 'off', SOP_EMBEDDING_PROVIDER: 'openai', OPENAI_API_KEY: '', GEMINI_API_KEY: '',
  });
  const { getDb } = await import('@/lib/db');
  const { DEFAULT_DEPARTMENTS } = await import('@/lib/routing/departments.config');
  const { comDispatch } = await import('@/lib/routing/department-router');
  const { matchSkillsForTask } = await import('@/lib/context-pack');
  const db = getDb();
  const teams = DEFAULT_DEPARTMENTS.map(d => ({ ...d, keywords: [] }));
  const agents = teams.map(d => ({
    id: 'worker-' + d.id, name: 'Worker ' + d.id, workspace_id: d.id, active_tasks: 0,
    is_master: false, status: 'standby', role: 'specialist', role_type: 'specialist',
  })) as AgentWithLoad[];
  const product = (slug: string, dept: string, trigger: string) => ({
    slug, client_facing: true, intent_triggers: [trigger], roles: [{ dept, primary: true }], departments: [dept],
  });
  const signature = product('signature-funnel', 'web-development', 'build my funnel');
  const ultimate = product('ultimate-funnel-ai', 'marketing', 'match my ads to pages and test them');
  const write = (...skills: typeof signature[]) =>
    fs.writeFileSync(catalog, JSON.stringify({ artifact: 'skill-department-map', skills }));
  const route = (title: string, overrides: Partial<Parameters<typeof comDispatch>[0]> = {}) =>
    comDispatch({ title, description: title, priority: 'medium', ...overrides }, agents, teams,
      { model: null, permissionOverride: false });
  const trigger = signature.intent_triggers[0];
  write(signature, ultimate);
  assert.equal((await route(trigger))?.method, 'general', 'missing installation');
  for (const { slug, intent_triggers: [phrase], departments: [dept] } of [signature, ultimate]) {
    fs.mkdirSync(path.join(root, slug));
    fs.writeFileSync(path.join(root, slug, 'SKILL.md'), '---\nname: ' + slug + '\ndescription: ' + phrase + '\n---\n');
    const picked = await route(phrase);
    assert.equal(picked?.department, dept);
    const offered = await matchSkillsForTask({ title: phrase, description: phrase, department: dept },
      { agentId: picked?.agentId });
    assert.equal(offered[0]?.name, slug);
  }
  assert.equal((await route(trigger, { department: 'marketing' }))?.method, 'explicit');
  assert.equal((await route(trigger, { department: 'general-task' }))?.method, 'general');
  assert.equal((await route(trigger, { description: 'different request' }))?.method, 'general');
  assert.equal((await route(trigger, { description: '' }))?.method, 'general');
  assert.equal((await route(trigger, { department_teams: ['marketing'] }))?.method, 'general');
  assert.equal((await route(trigger, { workspace_id: 'existing' }))?.method, 'general');
  assert.equal((await route(trigger + ' later'))?.method, 'general');
  const other = product('other-skill', 'marketing', 'assemble a report');
  fs.mkdirSync(path.join(root, other.slug));
  fs.writeFileSync(path.join(root, other.slug, 'SKILL.md'), '---\nname: other-skill\ndescription: assemble a report\n---\n');
  write(signature, ultimate, other);
  assert.equal((await route(other.intent_triggers[0]))?.method, 'general', 'unrelated registered product');
  write(signature, { ...ultimate, intent_triggers: [trigger] });
  assert.equal((await route(trigger))?.method, 'general', 'catalog collision');
  write({ ...signature, roles: ultimate.roles });
  assert.equal((await route(trigger))?.method, 'general', 'department outside allowed set');
  write(signature, ultimate);
  const worker = (await route(trigger))!.agentId;
  db.prepare('INSERT INTO agents (id,name,role,workspace_id) VALUES (?,?,?,NULL)').run(worker, worker, 'specialist');
  db.prepare('INSERT INTO skills (id,slug,name) VALUES (?,?,?)').run('bound-only', ultimate.slug, ultimate.slug);
  db.prepare('INSERT INTO agent_skills (agent_id,skill_id) VALUES (?,?)').run(worker, 'bound-only');
  assert.equal((await route(trigger))?.method, 'general', 'binding to a different product');
});

test('display labels resolve only for the assigned worker in the matching active workspace', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-label-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const catalog = path.join(root, 'skill-department-map.json');
  Object.assign(process.env, {
    DATABASE_PATH: path.join(root, 'test.db'), CC_SKILL_ROOTS: root, CC_SKILL_DEPARTMENT_MAP: catalog,
    SOP_EMBEDDING_PROVIDER: 'openai', OPENAI_API_KEY: '', GEMINI_API_KEY: '',
  });
  const { getDb } = await import('@/lib/db');
  const { matchSkillsForTask } = await import('@/lib/context-pack');
  const db = getDb();
  const slug = 'sample-product';
  const department = 'example team';
  const title = 'produce campaign variants';
  const agentId = 'fixture-owner';
  fs.mkdirSync(path.join(root, slug));
  fs.writeFileSync(path.join(root, slug, 'SKILL.md'), '---\nname: ' + slug + '\ndescription: ' + title + '\n---\n');
  fs.writeFileSync(catalog, JSON.stringify({ artifact: 'skill-department-map',
    skills: [{ slug, client_facing: true, departments: ['example-team'] }] }));
  db.prepare('INSERT INTO workspaces(id,name,slug,company_id) VALUES (?,?,?,NULL)').run('fixture-ws','Example Team','example-team');
  db.prepare('INSERT INTO agents(id,name,role,workspace_id) VALUES (?,?,?,?)').run(agentId, agentId, 'specialist', 'fixture-ws');
  const matches = async (worker: string) =>
    (await matchSkillsForTask({ title, department }, { agentId: worker })).map(m => m.name);
  assert.deepEqual(await matches(agentId), [slug]);
  assert.deepEqual(await matches('other-worker'), []);
  db.prepare("UPDATE workspaces SET name='Different team' WHERE id='fixture-ws'").run();
  assert.deepEqual(await matches(agentId), []);
  db.prepare("UPDATE workspaces SET name='Example Team', archived_at='2026-01-01' WHERE id='fixture-ws'").run();
  assert.deepEqual(await matches(agentId), []);
});
