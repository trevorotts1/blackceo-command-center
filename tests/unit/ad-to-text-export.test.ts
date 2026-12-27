import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { getDb } from '../../src/lib/db';
import { exportCampaign } from '../../src/lib/ad-to-text/export';
import { setup, type Campaign, type Profile } from '../../src/lib/ad-to-text/store';

const db = getDb();
const profile: Profile = {
  companyId: 'fixture-a', companyName: 'Workshop',
  workspaceId: 'fixture-a-marketing', locationId: 'location-a', locationName: 'Workshop',
  ownerSubject: 'private-owner-fixture', ownerChatId: 'private-chat-fixture', installationId: 'fixture-install',
  domain: 'example.invalid', lines: ['+12025550123'], calendars: [], guideBase: '/guides',
  publicBase: 'https://example.invalid/api/ad-to-text',
};
const campaign: Campaign = {
  id: 'fixture-campaign', company: profile.companyId, workspace: profile.workspaceId, location: profile.locationId,
  prefix: 'SAMP', revision: 1, step: 0, status: 'Draft', runId: null, live: null, updated: 0,
  answers: JSON.stringify({ offer: 'An introductory workshop', line: '+12025550123', draft: 'How can I join?' }),
};

function files(archive: Buffer): Map<string, string> {
  const contents = new Map<string, string>();
  let offset = 0;
  while (archive.readUInt32LE(offset) === 0x04034b50) {
    const compressedSize = archive.readUInt32LE(offset + 18);
    const nameSize = archive.readUInt16LE(offset + 26);
    const extrasSize = archive.readUInt16LE(offset + 28);
    const name = archive.toString('utf8', offset + 30, offset + 30 + nameSize);
    const start = offset + 30 + nameSize + extrasSize;
    const end = start + compressedSize;
    contents.set(name, inflateRawSync(archive.subarray(start, end)).toString('utf8'));
    offset = end;
  }
  assert.equal(archive.readUInt32LE(offset), 0x02014b50);
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
  assert.equal(archive.readUInt16LE(archive.length - 12), contents.size);
  return contents;
}

test('draft ZIP includes the filled playbook and four briefs without distribution links or private owner identifiers', async () => {
  setup(db);
  const entries = files(await exportCampaign(db, profile, campaign));
  for (const name of ['Other-AI-Playbook.md', 'brief.json', 'page/fragment.html', 'page/phone-preview.html',
    'agent/conversation.md', 'automation/workflow.md', 'creative/manifest.json', 'evidence/installation.json', 'return.json']) {
    assert.ok(entries.has(name), name);
  }
  const playbook = entries.get('Other-AI-Playbook.md')!;
  assert.match(playbook, /Convert and Flow Go High Level/);
  assert.match(playbook, /CRM Sender Pro/);
  assert.match(playbook, /Never request a provider choice or change phone settings/);
  assert.doesNotMatch(entries.get('Other-AI-Playbook.md')!, /\{\{\w+\}\}/);
  assert.equal(JSON.parse(entries.get('return.json')!).transferId, null);
  const creatives = JSON.parse(entries.get('creative/manifest.json')!) as { link: string | null }[];
  assert.equal(creatives.length, 4);
  assert.ok(creatives.every(creative => creative.link === null));
  assert.doesNotMatch([...entries.values()].join('\n'), /private-owner-fixture|private-chat-fixture/);
});

test('a foreign profile cannot open a ZIP for the campaign', async () => {
  await assert.rejects(() => exportCampaign(db, { ...profile, workspaceId: 'fixture-b' }, campaign), /unavailable/);
});

test('unverified and external responder exports stay read-only without native bot instructions',async()=>{
 for (const conversationResponder of ['crm_sender_pro','openclaw',undefined] as const){
  const entries=files(await exportCampaign(db,{...profile,conversationResponder},campaign));
  for (const name of ['Other-AI-Playbook.md','automation/workflow.md','agent/conversation.md']){
   assert.match(entries.get(name)!,/Keep the existing conversation responder/);
   assert.doesNotMatch(entries.get(name)!,/Conversation AI/);
  }
  assert.equal(JSON.parse(entries.get('return.json')!).mode,'instructions-only');
 }
 const native=files(await exportCampaign(db,{...profile,conversationResponder:'native_ghl'},campaign));
 assert.match(native.get('automation/workflow.md')!,/Conversation AI/);
});
