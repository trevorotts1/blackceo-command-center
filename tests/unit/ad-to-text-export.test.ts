import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { getDb } from '../../src/lib/db';
import { exportCampaign } from '../../src/lib/ad-to-text/export';
import { setup, create, campaign as load, run, digest, type Campaign, type Profile } from '../../src/lib/ad-to-text/store';
import { command, submit } from '../../src/lib/ad-to-text/jobs';
import { transfer } from '../../src/lib/ad-to-text/transfer';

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
      assert.match(priced.get(name)!, /Saved price, not approved \(do not state it\): "\$49"/);
      assert.match(instructions, /no reply may be sent/);
      assert.doesNotMatch(priced.get(name)!, /State the approved price/);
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

const readOnly = /STOP\. .*Read-only reference: do not create, change, publish or send anything in the account/;
const orderFiles = ['Other-AI-Playbook.md', 'automation/workflow.md', 'agent/conversation.md'];

function assertReadOnly(entries: Map<string, string>) {
  for (const name of orderFiles) assert.match(entries.get(name)!, readOnly, name);
  const playbook = entries.get('Other-AI-Playbook.md')!;
  assert.match(playbook.split('\n\n')[1], /^## Your task right now$/);
  assert.match(playbook.split('\n\n')[2], readOnly);
  assert.match(playbook, /## Reference only, do not perform: recover interrupted work\n\n\*\*STOP\./);
  assert.doesNotMatch(playbook, /## Recover interrupted work|Work is active|authorizes a transfer/);
  assert.match(playbook, /only route to authority: the registered owner approves the plan inside Command Center, then chooses Transfer installation/);
  assert.match(playbook, /Everything below this block is inactive, including "Recover interrupted work"/);
  assert.match(playbook, /This package carries no name or sign-in for that account/);
  assert.match(JSON.parse(entries.get('evidence/installation.json')!).readOnly, readOnly);
  assert.doesNotMatch(playbook, liveOrder);
  assert.doesNotMatch(playbook, /Work in the signed-in|Complete the entire implementation|## Complete the implementation|## Final phase only/);
  assert.match(playbook, /## Reference only, do not perform: the implementation/);
}

function approvedPlan() {
  setup(db);
  const draft = create(db, owner, saved);
  submit(db, draft, owner, { revision: draft.revision, approvals, capCents: 0 });
  const current = () => load(db, owner, draft.id);
  const row = () => run(db, current().runId)!;
  const packet = async () => files(await exportCampaign(db, owner, current(), row()));
  const job = JSON.parse(row().job);
  // The installer saved a page; no installer work is in progress.
  const built = (change: object = {}) => {
    db.prepare("UPDATE ats_run SET job=?, bindings=?, status='Built', untilMs=0 WHERE id=?")
      .run(JSON.stringify({ ...job, ...change }), JSON.stringify({ fragment: '<section>saved</section>' }), row().id);
    db.prepare("UPDATE ats_campaign SET status='Built' WHERE id=?").run(draft.id);
  };
  const handoff = (id: string, expires = Date.now() + 60_000, state = 'open', receipt: object = {}) =>
    db.prepare('INSERT INTO ats_transfer VALUES(?,?,?,?,?,?,?)').run(id, draft.id, row().revision, job.planDigest, expires, state,
      JSON.stringify({ owner: digest(owner.ownerSubject), runId: row().id, workspaceId: owner.workspaceId, ...receipt }));
  const act = (action: string, body: object) =>
    transfer(db, owner, current(), action, { revision: current().revision, ...body });
  return { draft, job, current, row, packet, built, handoff, act };
}

test('a draft packet is read-only, has no glued text and says what is left out and what returns', async () => {
  setup(db);
  const entries = files(await exportCampaign(db, owner, create(db, owner, saved)));
  assertReadOnly(entries);
  const playbook = entries.get('Other-AI-Playbook.md')!;
  assert.match(playbook, /STOP\. This campaign is an unapproved draft\./);
  assert.match(playbook, /then chooses Transfer installation there/);
  assert.doesNotMatch(playbook, /attached|in the brief\.|direct booking or sales actions|Pending creation\.|same-name object/);
  assert.match(playbook, /reused only on an exact match/);
  assert.match(playbook, /This goal has no booking or sales action/);
  assert.match(playbook, /They are not in this package/);
  assert.match(playbook, /## Left out on purpose/);
  assert.match(playbook, /Test contacts are not included/);
  assert.match(playbook, /10 characters from ABCDEFGHJKLMNPQRSTUVWXYZ23456789/);
  assert.match(playbook, /Command Center will not import any file from it/);
  assert.match(playbook, /status goes in publication and firstReply/);
  assert.match(playbook, /firstReply is unconfirmed or verified/);
  assert.match(playbook, /Inside return\.json itself/);
  assert.doesNotMatch(playbook, /only return\.json (can be|is) imported|needs all nine/);
  for (const [name, content] of entries) {
    if (name.endsWith('.md')) assert.doesNotMatch(content, /\.\./, name);
  }
  for (const name of orderFiles) {
    assert.match(entries.get(name)!, /No facts or price are approved yet, so no reply may be sent/, name);
    assert.doesNotMatch(entries.get(name)!, /State the approved price|If a booking requires it|Private pilot: claim only/, name);
  }
  assert.match(playbook, /Deliver now: nothing in the account.*Return only the provided return\.json/);
  // every file in the ZIP is named in the playbook
  for (const name of entries.keys()) assert.ok(playbook.includes(name.startsWith('page/') ? 'page/' : name === 'Other-AI-Playbook.md' ? 'This playbook' : name), name);
});

test('a pilot packet states the test-contact limit the claim enforces, without contact IDs', async () => {
  setup(db);
  const pilot = { ...owner, pilotOnly: true, pilotContactIds: ['secret-pilot-contact'] };
  const entries = files(await exportCampaign(db, pilot, create(db, pilot, saved)));
  assert.match(entries.get('automation/workflow.md')!, /claim only the approved pilot test contacts\. .*refuses every other contact/);
  assert.doesNotMatch([...entries.values()].join('\n'), /secret-pilot-contact/);
});

test('a reference-only responder packet marks every order file and its recovery section', async () => {
  setup(db);
  const external = { ...owner, conversationResponder: 'openclaw' as const };
  const entries = files(await exportCampaign(db, external, create(db, external, saved)));
  for (const name of orderFiles) assert.match(entries.get(name)!, readOnly, name);
  const playbook = entries.get('Other-AI-Playbook.md')!;
  assert.match(playbook.split('\n\n')[1], /^## Your task right now$/);
  assert.match(playbook.split('\n\n')[2], readOnly);
  assert.match(playbook, /There is no route to authority through this package/);
  assert.doesNotMatch(playbook, /Transfer installation|holding a transfer/);
  assert.match(playbook, /do not perform: recover interrupted work\n\n\*\*STOP\./);
});

test('an approved download with no open transfer is read-only in every file that gives orders', async () => {
  const { packet } = approvedPlan();
  const entries = await packet();
  assertReadOnly(entries);
  assert.match(entries.get('Other-AI-Playbook.md')!, /approval recorded in brief\.json is not authority for you/);
});

test('an open unexpired transfer is the one state with full instructions', async () => {
  const { built, handoff, packet, job } = approvedPlan();
  built({ originalExpiry: job.expires, expires: 1 });
  handoff('open-handoff');
  const entries = await packet();
  const playbook = entries.get('Other-AI-Playbook.md')!;
  assert.match(playbook, liveOrder);
  assert.match(playbook, /paste the saved installation fragment/);
  assert.match(playbook, /This is a transfer/);
  assert.match(playbook, /Accepting a transfer needs all nine/);
  assert.match(playbook, /Live authority comes only from the open transfer, until/);
  assert.match(playbook.split('\n\n')[1], /^## Your task right now$/);
  assert.match(playbook.split('\n\n')[2], /^\*\*Work is active\.\*\* Transfer open-handoff hands you revision 1 of this plan until /);
  assert.match(playbook, /- Limits: only this campaign, revision, location and receiving line/);
  assert.match(playbook, /Spending cap 0 cents; paid generation is not approved/);
  assert.match(playbook, /## Recover interrupted work\n\n- /);
  assert.match(playbook, /State the approved price: "Free test\. No sale"/);
  assert.doesNotMatch(playbook, /no reply may be sent|Everything below this block is inactive/);
  for (const name of orderFiles) assert.doesNotMatch(entries.get(name)!, /STOP\./, name);
  db.prepare("UPDATE ats_transfer SET expires=1 WHERE id='open-handoff'").run();
  assertReadOnly(await packet());
});

test('a campaign the owner paused while the installer was building is read-only', async () => {
  const { current, packet, row } = approvedPlan();
  command(db, owner, { command: 'pause', campaignId: current().id, revision: current().revision });
  assert.equal(JSON.parse(row().job).command, 'install');
  assertReadOnly(await packet());
});

test('a used or revoked transfer is read-only while it awaits reconcile or acceptance', async () => {
  for (const spend of ['import', 'cancel-transfer']) {
    const { built, handoff, packet, act } = approvedPlan();
    built();
    handoff(spend);
    const issued = JSON.parse((await packet()).get('return.json')!);
    act(spend, spend === 'import' ? { receipt: issued } : { transferId: spend });
    for (const state of ['reconcile', 'reviewed']) {
      db.prepare('UPDATE ats_transfer SET state=? WHERE id=?').run(state, spend);
      assertReadOnly(await packet());
    }
  }
});

test('accepting a returned transfer after expiry neither restores orders nor moves the approval expiry', async () => {
  const { job, built, handoff, packet, act, row } = approvedPlan();
  built({ originalExpiry: job.expires, expires: 1 });
  const bindings = Object.fromEntries(['funnelFolderId', 'mediaFolderId', 'workflowFolderId', 'funnelId', 'stepId',
    'pageId', 'agentId', 'workflowId'].map(key => [key, 'adopted-' + key]));
  handoff('adopted', Date.now() + 60_000, 'reviewed',
    { reviewed: Date.now(), bindings: { ...bindings, url: 'https://example.invalid' + job.answers.path } });
  act('accept', { transferId: 'adopted' });
  assert.equal(JSON.parse(row().job).adoptionOnly, true);
  const entries = await packet();
  assertReadOnly(entries);
  assert.equal(JSON.parse(entries.get('brief.json')!).approvals.expires, new Date(job.expires).toISOString());
});
