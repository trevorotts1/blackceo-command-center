/**
 * tests/unit/e10-social-planner-speaks.test.ts — E10 acceptance.
 *
 * (a) a social account's sign-in failing — or a provider credential pause —
 *     opens ONE plain client question that names the connection and carries the
 *     reconnect link. It is never an operator-only drop.
 * (b) a campaign post parked for approval opens ONE question with the campaign
 *     link, and a verified chat YES leaves the campaign APPROVED at its current
 *     revision through the existing approve command (authorize only — the
 *     publish queue keeps its own gate).
 * (c) the campaign page's refusal text is plain words, never a reason code.
 *
 * Throwaway DB only (`_isolated-db` first). No provider, no dispatcher, no send.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { closeDb, getDb } from '../../src/lib/db';
import {
  EXPIRY_KIND_ACCOUNT,
  EXPIRY_KIND_PROVIDER,
  pauseProviderDelivery,
  recordExpiry,
} from '../../src/lib/jobs/social-account-health';
import { requeueInvalidatedCampaignRows } from '../../src/lib/jobs/social-publish-dispatcher';
import { answerOwnerQuestion, getOwnerQuestion } from '../../src/lib/owner-questions';
import { loadReceipts } from '../../src/lib/campaigns/approval-store';
import { ensurePublishQueueApprovalColumns } from '../../src/lib/social/publish-approval';
import { ensureCampaignCompanyColumn } from '../../src/lib/social/company-context';
import { RefusalNotice } from '../../src/lib/campaigns/approval-cell-state';

test.after(() => {
  try { closeDb(); } catch { /* already closed */ }
});

const CO = 'e10-co';

function openQuestions(kind: string) {
  return getDb()
    .prepare('SELECT * FROM owner_questions WHERE kind = ? AND answered_at IS NULL ORDER BY asked_at')
    .all(kind) as Array<{ id: string; task_id: string; question: string; recommendation: string }>;
}

test('(c) render: a refusal reads in plain words, never a reason code', () => {
  const html = renderToStaticMarkup(
    createElement(RefusalNotice, { code: 'revision_conflict', reason: 'expected revision 0 but the campaign is at 2' }),
  );
  assert.match(html, /Someone changed this plan while you were looking\. Tap Refresh, then approve\./);
  assert.equal(/revision_conflict/.test(html), false, 'a reason code must never reach the page');
});

test('(a) an account sign-in failure opens ONE plain client question with the link', () => {
  getDb().prepare(`INSERT OR IGNORE INTO companies (id, name, slug) VALUES (?, ?, ?)`).run(CO, 'E10 Co', CO);
  getDb()
    .prepare(`INSERT OR IGNORE INTO social_connected_accounts (id, company_id, platform, account_name, health) VALUES (?, ?, 'facebook', 'Page', 'ready')`)
    .run('acct-e10', CO);

  recordExpiry({
    companyId: CO,
    kind: EXPIRY_KIND_ACCOUNT,
    errorType: 'authentication',
    affectedResource: 'ghl_account',
    affectedResourceId: 'acct-e10',
  });

  const open = openQuestions('account_reconnect');
  assert.equal(open.length, 1, 'exactly one question for the failed connection');
  assert.match(open[0].question, /Facebook connection .*stopped working/);
  assert.match(open[0].question, /\/social-theme/, 'the question carries the reconnect link');
  assert.ok(open[0].recommendation.trim().length > 0, 'a recommendation is never blank');
  assert.ok(open[0].task_id.length > 0);

  // The same live expiry collapsing again never asks twice.
  recordExpiry({
    companyId: CO,
    kind: EXPIRY_KIND_ACCOUNT,
    errorType: 'authentication',
    affectedResource: 'ghl_account',
    affectedResourceId: 'acct-e10',
  });
  assert.equal(openQuestions('account_reconnect').length, 1, 'one question, not a drip');
});

test('(a2) a provider pause asks the client, not only the operator', () => {
  pauseProviderDelivery('ghl', 'co-e10-pause', 'authentication');
  const open = openQuestions('account_reconnect').filter((row) => row.task_id.includes('social-provider:ghl'));
  assert.equal(open.length, 1, 'the pause reaches the client as a question');
  assert.match(open[0].question, /connection stopped working/);
});

test('(b) a parked campaign post asks once, and a verified YES approves at the current revision', async () => {
  const db = getDb();
  ensurePublishQueueApprovalColumns();
  ensureCampaignCompanyColumn();
  db.prepare(`INSERT OR IGNORE INTO companies (id, name, slug) VALUES (?, ?, ?)`).run('e10-camp-co', 'E10 Camp', 'e10-camp-co');
  db.prepare(
    `INSERT OR REPLACE INTO campaigns (id, name, description, status, department_ids, start_date, target_date, workspace_id, company_id, created_at, updated_at)
     VALUES ('camp-e10', 'Launch', '', 'planning', '[]', '2026-12-01', '2026-12-31', NULL, ?, datetime('now'), datetime('now'))`,
  ).run('e10-camp-co');
  db.prepare(
    `INSERT OR REPLACE INTO tasks (id, title, description, status, due_date, campaign_id, workspace_id, created_at, updated_at)
     VALUES ('task-e10', 'Post one', 'copy', 'in_progress', '2026-12-05', 'camp-e10', NULL, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT OR REPLACE INTO publish_queue (id, task_id, company_id, topic, platforms, status, campaign_id, placement_id, created_at, updated_at)
     VALUES ('pq-e10', 'task-e10', 'e10-camp-co', 'Post one', 'facebook', 'queued', 'camp-e10', 'task-e10', datetime('now'), datetime('now'))`,
  ).run();

  const parked = requeueInvalidatedCampaignRows('2026-12-02T00:00:00.000Z');
  assert.equal(parked, 1, 'the unapproved placement is parked');

  const open = openQuestions('campaign_approval');
  assert.equal(open.length, 1, 'exactly one question for the campaign');
  assert.match(open[0].question, /\/campaigns\/camp-e10\/approval/, 'the question carries the campaign link');

  const answered = await answerOwnerQuestion({ id: open[0].id, answer: 'yes', source: 'chat' });
  assert.equal(answered.ok, true);
  const closed = getOwnerQuestion(open[0].id);
  assert.ok(closed?.answered_at, 'the question is answered');

  const receipts = loadReceipts('e10-camp-co', 'camp-e10');
  const applied = receipts.filter((r) => r.state === 'applied' && r.action === 'approve_campaign');
  assert.equal(applied.length, 1, 'YES applied the existing approve command');
  assert.equal(applied[0].applied_revision, 1, 'approved at the campaign current revision');
  assert.equal(loadReceipts('e10-camp-co', 'camp-e10').filter((r) => r.state === 'refused').length, 0);
});
