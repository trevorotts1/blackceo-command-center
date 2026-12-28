import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { getDb } from '../../src/lib/db';
import { exportCampaign } from '../../src/lib/ad-to-text/export';
import { setup, create, campaign as load, run, type Campaign, type Profile } from '../../src/lib/ad-to-text/store';
import { submit } from '../../src/lib/ad-to-text/jobs';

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

test('native exports distinguish declining a name from declining the offer and escalate without inventing a price', async () => {
  setup(db);
  const native = { ...profile, conversationResponder: 'native_ghl' as const };
  for (const goal of ['guide', 'close']) {
    const answers = { goal, offer: 'Workshop', terms: 'One payment', destination: 'https://example.invalid/workshop' };
    const packet = async (price?: string) => files(await exportCampaign(db, native, {
      ...campaign, answers: JSON.stringify({ ...answers, price }),
    }));
    const missing = await packet();
    const priced = await packet('$49');
    for (const name of ['agent/conversation.md', 'automation/workflow.md', 'Other-AI-Playbook.md']) {
      const instructions = missing.get(name)!;
      assert.match(instructions, /only facts the owner approved/);
      assert.match(instructions, /Never disclose internal tags or Priority Codes\. Do not volunteer technology details or repeat internal vendor names\./);
      assert.match(instructions, /Use a known or preferred name without asking. Otherwise ask once after giving value/);
      assert.match(instructions, /decline to share a name, continue without asking again/);
      assert.match(instructions, /If the lead declines or opts out, stop the campaign follow-up/);
      assert.match(instructions, /Only a refusal of the offer counts as a decline/);
      assert.match(instructions, /price or service is unknown or unavailable/);
      assert.match(instructions, /six turns stay unresolved, pause and hand over/);
      assert.match(instructions, /Pricing is unavailable. Do not quote a price/);
      assert.doesNotMatch(instructions, /price Pending owner decision/);
      assert.match(priced.get(name)!, /approved price \$49/);
    }
  }
});

test('booking exports mark a sent link pending and require checking before confirmation', async () => {
  setup(db);
  const native = { ...profile, conversationResponder: 'native_ghl' as const };
  const entries = files(await exportCampaign(db, native, {
    ...campaign,
    answers: JSON.stringify({
      offer: 'An introductory workshop', line: '+12025550123', draft: 'How can I join?',
      goal: 'book', calendarId: 'cal-fixture', bookingLink: 'https://example.invalid/book', timeZone: 'UTC',
    }),
  }));
  for (const name of ['agent/conversation.md', 'automation/workflow.md', 'Other-AI-Playbook.md']) {
    const instructions = entries.get(name)!;
    assert.match(instructions, /A sent booking link is pending, not a booked appointment/);
    assert.match(instructions, /Offer two actual available times with timezone/);
    assert.match(instructions, /recheck availability before booking/);
    assert.match(instructions, /reconcile an uncertain reservation before retrying/);
    assert.match(instructions, /avoid duplicate confirmations when the calendar already sends them/);
    assert.match(instructions, /count only a matching provider-confirmed appointment once/);
  }
});

test('page image export requires a photo-purpose asset and never packages a mockup or art upload', async () => {
  setup(db);
  const add = (id: string, purpose: string, mime: string, data: string) => {
    db.prepare('INSERT OR IGNORE INTO ats_asset VALUES (?,?,?,?)').run(id, campaign.id, mime, Buffer.from(data));
    db.prepare('INSERT OR IGNORE INTO ats_asset_purpose VALUES (?,?)').run(id, purpose);
  };
  const bound = (style: string, assetId: string): Campaign => ({
    ...campaign, answers: JSON.stringify({ ...JSON.parse(campaign.answers), style, assetId }),
  });
  add('export-photo', 'photo', 'image/webp', 'approved-photo-bytes');
  add('export-mockup', 'mockup', 'image/webp', 'private-mockup-bytes');
  add('export-art', 'art', 'image/webp', 'ad-art-bytes');
  add('export-bad-mime', 'photo', 'image/gif', 'unsupported-mime-bytes');
  add('export-untagged', 'photo', 'image/webp', 'unclassified');
  db.prepare('DELETE FROM ats_asset_purpose WHERE asset=?').run('export-untagged');
  add('export-foreign', 'photo', 'image/webp', 'other campaign');
  db.prepare('UPDATE ats_asset SET campaign=? WHERE id=?').run('other-campaign', 'export-foreign');
  const exported = files(await exportCampaign(db, profile, bound('3', 'export-photo')));
  assert.equal(exported.get('page/campaign-image.webp'), 'approved-photo-bytes');
  for (const assetId of ['export-mockup', 'export-art', 'export-bad-mime', 'export-untagged', 'export-foreign', 'missing-photo']) {
    await assert.rejects(() => exportCampaign(db, profile, bound('3', assetId)), {status:409, message:'Approved page image unavailable.'});
  }
  // Optional photo and custom layouts keep exporting without binding a private mockup as page media.
  assert.equal(files(await exportCampaign(db, profile, bound('7', ''))).has('page/campaign-image.webp'), false);
  assert.equal(files(await exportCampaign(db, profile, bound('custom', 'export-mockup'))).has('page/campaign-image.webp'), false);
});

test('draft playbook identifies the intended CRM folder without inventing saved resources or write authority', async () => {
  setup(db);
  const entries = files(await exportCampaign(db, {...profile,conversationResponder:'native_ghl'}, campaign));
  const playbook = entries.get('Other-AI-Playbook.md')!;
  assert.match(playbook, /Sites → Funnels find ZHC Ad to Text in this location/);
  assert.match(playbook, /separate owner approval/);
  assert.doesNotMatch(playbook, /find Pending creation/);
  assert.deepEqual(JSON.parse(entries.get('automation/bindings.json')!).resourceBindings, {});
  assert.equal(JSON.parse(entries.get('return.json')!).mode, 'instructions-only');
});

const owner: Profile = {
  ...profile, conversationResponder: 'native_ghl', enabled: true, permissionRevision: 'first',
  tenantId: 'fixture-tenant', commandOrigin: 'https://private.example.invalid',
};
const approvals = { plan: true, nativeTranslation: true, crmWrites: true, publish: true, paidGeneration: false };
const saved = {
  offer: 'Consultation', audience: 'Local owners', goal: 'guide', price: 'Free test. No sale.', facts: 'One session',
  nextStep: 'Explain the code. Do not send links.', destination: 'https://example.invalid/offer', owner: 'Sales',
  backupOwner: 'Support', draft: 'Can I learn more?', voice: 'Warm', reply: 'How can I help?', objection: 'Gentle',
  style: '2', founder: 'Sample', timeZone: 'UTC', line: owner.lines[0],
};
const liveOrder = /verify the first reply and report the actual live status/;

test('a draft packet forbids live work, has no glued text and says what is left out and what returns', async () => {
  setup(db);
  const draft = create(db, owner, saved);
  const entries = files(await exportCampaign(db, owner, draft));
  const playbook = entries.get('Other-AI-Playbook.md')!;
  assert.match(playbook.split('\n\n')[1], /STOP\. This campaign is an unapproved draft\. Do not create, change, publish or send/);
  assert.doesNotMatch(playbook, liveOrder);
  assert.doesNotMatch(playbook, /Work in the signed-in/);
  for (const name of ['automation/workflow.md', 'agent/conversation.md']) {
    assert.match(entries.get(name)!, /unapproved draft\. Reference only/, name);
  }
  assert.doesNotMatch(playbook, /attached|in the brief\.|direct booking or sales actions|Pending creation\./);
  assert.match(playbook, /This goal has no booking or sales action/);
  assert.match(playbook, /They are not in this package/);
  assert.match(playbook, /## Left out on purpose/);
  assert.match(playbook, /Test contacts are not included/);
  assert.match(playbook, /10 characters from ABCDEFGHJKLMNPQRSTUVWXYZ23456789/);
  assert.match(playbook, /instructions only \(transferId null\), so Command Center will not import/);
  assert.match(playbook, /firstReply is unconfirmed or verified/);
  for (const [name, content] of entries) {
    if (name.endsWith('.md')) assert.doesNotMatch(content, /\.\./, name);
  }
});

test('an approved plan gets full instructions, and loses them when the approval expires', async () => {
  setup(db);
  const draft = create(db, owner, saved);
  submit(db, draft, owner, { revision: draft.revision, approvals, capCents: 0 });
  const current = () => load(db, owner, draft.id);
  const packet = async () => files(await exportCampaign(db, owner, current(), run(db, current().runId)));

  const approved = await packet();
  const playbook = approved.get('Other-AI-Playbook.md')!;
  assert.match(playbook, /Work in the signed-in Convert and Flow Go High Level location/);
  assert.match(playbook, liveOrder);
  assert.match(playbook, /does not hand over control/);
  assert.doesNotMatch(playbook, /STOP\./);
  assert.doesNotMatch(approved.get('automation/workflow.md')!, /Reference only/);
  assert.ok(JSON.parse(approved.get('brief.json')!).approvals.expires);

  const r = run(db, current().runId)!;
  const job = JSON.parse(r.job);
  const write = (change: object) => db.prepare('UPDATE ats_run SET job=?, bindings=? WHERE id=?')
    .run(JSON.stringify({ ...job, ...change }), JSON.stringify({ fragment: '<section>saved</section>' }), r.id);
  write({});
  db.prepare("INSERT INTO ats_transfer VALUES(?,?,?,?,?,'open',?)")
    .run('fixture-transfer', draft.id, r.revision, job.planDigest, Date.now() + 60_000, '{}');
  const handed = (await packet()).get('Other-AI-Playbook.md')!;
  assert.match(handed, /paste the saved installation fragment/);
  assert.match(handed, /This is a transfer/);
  assert.doesNotMatch(handed, /does not hand over control|STOP\./);

  db.prepare('DELETE FROM ats_transfer WHERE id=?').run('fixture-transfer');
  write({ originalExpiry: job.expires, expires: 1 });
  const expired = (await packet()).get('Other-AI-Playbook.md')!;
  assert.match(expired, /STOP\. No current installation approval covers this package/);
  assert.doesNotMatch(expired, liveOrder);
});
