/**
 * dec6-rr-e16-rescue-page-one-ticket.test.ts — RR-E16.
 *
 * docs/RESCUE-INTEGRATION.md is the Command Center's public description of its
 * Rescue Rangers integration. E5 (commit ec428c85) made the "Tell support"
 * button send exactly ONE escalation through the existing Rescue Rangers path.
 * The page still has to SAY that accurately for an operator reading it:
 *
 *   1. Tell support sends ONE escalation to the Rescue Rangers intake;
 *   2. the mail slot turns it into ONE email in support@blackceo.com = one
 *      ticket (the board opens no ticket of its own);
 *   3. the support team answers the owner through the client's OWN agent;
 *   4. the page never describes a Telegram group, chat id or bot-to-bot post as
 *      part of the escalation or the answer.
 *
 * Before this change the page did not describe the escalation path at all, so
 * statements 1 to 3 were absent (this file failed). Statement 4 holds on both
 * sides and is pinned so a later edit cannot reintroduce a group post.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DOC_PATH = path.join(ROOT, 'docs', 'RESCUE-INTEGRATION.md');
const doc = fs.readFileSync(DOC_PATH, 'utf8');

test('the page says Tell support sends ONE escalation to the Rescue Rangers intake', () => {
  assert.match(doc, /one escalation/i, 'the page must say the button sends one escalation');
  assert.match(doc, /rescue rangers intake/i, 'the page must name the Rescue Rangers intake as the destination');
});

test('the page says the mail slot makes ONE email in support@blackceo.com: one ticket', () => {
  assert.match(doc, /support@blackceo\.com/, 'the page must name the support mailbox');
  assert.match(doc, /mail slot/i, 'the page must attribute the email to the mail slot');
  assert.match(doc, /one ticket/i, 'the page must say one email is one ticket');
});

test("the page says the support team answers the owner through the client's own agent", () => {
  assert.match(doc, /client'?s own agent/i, "the answer must come through the client's own agent");
});

test('the page never names a Telegram group, chat id or bot-to-bot post', () => {
  const bad = doc
    .split('\n')
    .filter((line) => /telegram|t\.me\//i.test(line) || /chat[_-]?id/i.test(line) || /-100\d{6,}/.test(line));
  assert.deepEqual(bad, [], 'a group/chat-id escalation or answer path must not appear in the page');
});
