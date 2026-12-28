import {responderMatches} from './responder-binding';
import {jobAuthorized} from './jobs';
import {artHash} from './art';
import {designKeys,cleanLayout} from './custom';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import {Issue,permitsNativeResponder} from './store';
import type { Answers, Campaign, DB, Profile, Run } from './store';
import { PLAYBOOK_TEMPLATE } from './playbook-template';

type ObjectRow = Record<string, unknown>;
type Entry = readonly [string, string | Buffer];

function object(raw: unknown): ObjectRow {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as ObjectRow : {};
}

function text(value: unknown, max = 12_000): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

function publicUrl(value: unknown): string {
  try {
    const url = new URL(text(value, 2048));
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    url.hash = '';
    url.search = '';
    return url.toString();
  } catch {
    return '';
  }
}

function transferableUrl(value:unknown,p:Profile,a:Answers){
  return a.domain===p.domain && !!a.path && publicUrl(value)==='https://'+p.domain+a.path;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const value of data) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ value) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

/** ZIP32, UTF-8 file names, deflate, and no external process or temp files. */
function zip(entries: Entry[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const [filename, content] of entries) {
    if (!/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(filename) ||
        filename.split('/').some(part => part === '.' || part === '..')) throw new Error('Invalid export entry');
    const name = Buffer.from(filename);
    const data = typeof content === 'string' ? Buffer.from(content) : content;
    const compressed = deflateRawSync(data);
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, compressed);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    header.copy(dir, 6, 4, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);
    offset += header.length + name.length + compressed.length;
    directorySize += dir.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

const DRAFT_FIELDS = [
  ...designKeys,
  'offer', 'audience', 'goal', 'line', 'draft', 'reply', 'voice', 'custom', 'objection', 'style', 'assetId',
  'calendarId', 'bookingLink', 'timeZone', 'question', 'qualifyingAnswer', 'crmField', 'qualifyPositiveValues', 'qualifyDisqualifyingValues', 'stage',
  'owner', 'backupOwner', 'price', 'terms', 'nextStep', 'destination', 'paymentSource', 'successEvent',
  'domain', 'path', 'founder', 'facts', 'quote', 'attribution', 'reentry', 'namePolicyVersion',
];
const GOAL_FIELDS: Record<string, string[]> = {
  book: ['calendarId', 'bookingLink'],
  qualify: ['question', 'qualifyingAnswer', 'crmField', 'qualifyPositiveValues', 'qualifyDisqualifyingValues', 'stage', 'nextStep'],
  guide: ['price', 'nextStep', 'destination'],
  close: ['price', 'terms', 'destination', 'paymentSource', 'successEvent'],
};
const GOAL_BINDINGS = [...new Set(Object.values(GOAL_FIELDS).flat())];

const RESOURCE_KEYS = [
  'funnelFolderId', 'mediaFolderId', 'workflowFolderId', 'funnelId', 'stepId', 'pageId', 'agentId', 'workflowId',
  'funnelFolder', 'mediaFolder', 'workflowFolder', 'funnelName', 'stepName', 'workflowName', 'agentName',
  'knowledgeVersion', 'pageTaskId',
];

const PENDING = 'Pending owner decision';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // same set sms.mjs generates and accepts
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => {
  return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!;
});

function draftPage(answers: Answers, media?: string): string {
  return `<section aria-label="Campaign page preview" style="max-width:420px;margin:auto;padding:24px;font:18px system-ui,sans-serif">
  ${media ? `<img src="${media}" alt="" style="width:100%;height:auto">` : ''}
  <h1>${escapeHtml(answers.customHeadline || answers.offer || 'Campaign offer pending')}</h1>
  <p>${escapeHtml(answers.customSupporting || answers.facts || 'Approved offer details will appear here.')}</p>
  <button disabled type="button" style="min-height:48px">Text Me Now</button>
  <p>Preview only. SMS opens after this campaign is configured and verified.</p>
</section>`;
}

// Saved answers often carry their own period; templates add one.
const bare = (value?: string) => (value || '').replace(/[.\s]+$/, '');

function goalActions(a: Answers, approved: boolean): string {
  const saved = approved ? 'approved' : 'saved, not yet approved';
  const price = a.price ? `${approved ? 'State the approved price' : 'Saved price, not approved (do not state it)'}: "${bare(a.price)}".`
    : 'Pricing is unavailable. Do not quote a price. Offer to connect the lead with the owner.';
  switch (a.goal) {
    case 'book':
      return `Book on calendar ${a.calendarId || PENDING} using ${a.bookingLink || PENDING}. Confirm the ${saved} time zone ${a.timeZone || PENDING}. A sent booking link is pending, not a booked appointment. Offer two actual available times with timezone, recheck availability before booking, reconcile an uncertain reservation before retrying, avoid duplicate confirmations when the calendar already sends them, and count only a matching provider-confirmed appointment once.`;
    case 'qualify': {
      const positive = a.qualifyPositiveValues
        ? `Only an exact ${saved} positive value saved in ${a.crmField || PENDING} counts as qualified: ${a.qualifyPositiveValues}.`
        : `Only an exact ${saved} positive value saved in ${a.crmField || PENDING} counts as qualified.`;
      const disqualified = a.qualifyDisqualifyingValues ? ` Never qualify these exact values: ${a.qualifyDisqualifyingValues}.` : '';
      return `Ask ${a.question || PENDING}. Compare with ${bare(a.qualifyingAnswer) || PENDING}. ${positive}${disqualified} A reply, a nonempty answer, or a general assignment does not count. Move confirmed qualified contacts to ${a.stage || PENDING}; track the human owner separately. Continue with ${bare(a.nextStep) || PENDING}.`;
    }
    case 'guide':
      return `${price} Next step: ${bare(a.nextStep) || PENDING}. Saved destination: ${a.destination || PENDING}. The next step above decides whether a link may be sent. Record sales assistance only from an observed outbound approved next step, not a click or promise. Only a confirmed payment is a sale. Keep the human owner separate.`;
    case 'close': {
      const terms = `${approved ? 'State the approved terms' : 'Saved terms, not approved (do not state them)'}: "${bare(a.terms)}".`;
      const sale = `${price} ${a.terms ? terms : 'Refer questions about terms to the owner.'}`;
      return `${sale} Use ${a.destination || PENDING}. Record sales assistance only from an observed outbound approved next step. Count a confirmed paid event ${a.successEvent || PENDING} from ${a.paymentSource || PENDING}; reconcile refunds separately. Keep the human owner separate.`;
    }
    default:
      return 'Choose an outcome with the registered owner before building.';
  }
}

export async function exportCampaign(db: DB, p: Profile, c: Campaign, r?: Run): Promise<Buffer> {
  if (c.company !== p.companyId || c.workspace !== p.workspaceId || c.location !== p.locationId ||
      (r ? r.id!==c.runId||r.revision!==c.revision||r.status!==c.status||!jobAuthorized(p,c,r) : !!c.runId)) throw new Error('This campaign is unavailable.');

  const job = r ? object(JSON.parse(r.job)) : {};
  const revision = r?.revision ?? c.revision;
  const sourceAnswers = r ? object(job.answers) : object(JSON.parse(c.answers));
  const answers: Answers = {};
  for (const key of DRAFT_FIELDS) {
    const value = key === 'bookingLink' || key === 'destination' ? publicUrl(sourceAnswers[key]) : text(sourceAnswers[key]);
    if (value) answers[key] = value;
  }

  if (answers.price === PENDING) delete answers.price;
  const activeGoalFields = Object.hasOwn(GOAL_FIELDS, answers.goal) ? GOAL_FIELDS[answers.goal] : [];
  for (const key of GOAL_BINDINGS) if (!activeGoalFields.includes(key)) delete answers[key];
  if (String(answers.voice || '').toLowerCase() !== 'custom') delete answers.custom;
  cleanLayout(answers);
  if(answers.style==='custom')delete answers.assetId;
  if(answers.style!=='8'||sourceAnswers.quoteRights!=='confirmed'){delete answers.quote;delete answers.attribution;}
  const approvals = object(job.approvals);
  const approvalSummary = r ? {
    plan: approvals.plan === true, approvedLayout: approvals.approvedLayout === true, suppliedArt: approvals.suppliedArt === true, nativeTranslation: approvals.nativeTranslation === true,
    crmWrites: approvals.crmWrites === true, publish: approvals.publish === true,
    paidGeneration: approvals.paidGeneration === true,
    capCents: Number.isSafeInteger(job.capCents) ? job.capCents : 0,
    expires: Number.isSafeInteger(job.originalExpiry ?? job.expires) ? new Date((job.originalExpiry ?? job.expires) as number).toISOString() : null,
  } : null;
  const raw = r ? object(JSON.parse(r.bindings)) : {};
  const bindings: Record<string, string> = {};
  for (const key of RESOURCE_KEYS) {
    const value = text(raw[key], 150);
    if (value && /^[\p{L}\p{N} _.:–—-]+$/u.test(value)) bindings[key] = value;
  }
  if(transferableUrl(raw.url,p,answers))bindings.url=publicUrl(raw.url);
  const stages: Record<string, string> = {};
  const stageProgress = r ? object(JSON.parse(r.stages)) : {};
  for (const name of ['page', 'agent', 'workflow', 'tracking', 'creative', 'review', 'delivery']) {
    const state = stageProgress[name];
    stages[name] = typeof state === 'string' && ['waiting','running','blocked','review','done'].includes(state) ? state : 'waiting';
  }
  const published = !!r && c.live===r.id && raw.published === true && transferableUrl(raw.url,p,answers);
  const verified = r?.status === 'Verified' && c.status === 'Verified' && stages.review === 'done' &&
    stages.delivery === 'done' && published;
  const pageUrl = publicUrl(raw.url);
  const status = r?.status || c.status;
  const prefix = text(job.prefix || c.prefix, 30);
  const planDigest = /^[0-9a-f]{64}$/i.test(text(job.planDigest))
    ? text(job.planDigest)
    : null;
  const native = permitsNativeResponder(p) && responderMatches(p,job);
  const transfer = native && planDigest ? db.prepare(`
    SELECT id, expires FROM ats_transfer
    WHERE campaign = ? AND revision = ? AND digest = ? AND state = 'open' AND expires > ?
    ORDER BY expires DESC LIMIT 1
  `).get(c.id, revision, planDigest, Date.now()) as { id: string; expires: number } | undefined : undefined;
  // Only an open, unexpired transfer of this plan hands over live work. A download alone never does
  // (Export-and-Recovery), so every other state, approved or not, is read-only.
  const live = !!transfer;
  const stop = `STOP. ${r ? `No open installation transfer covers this package (campaign status: ${status}).` : 'This campaign is an unapproved draft.'} Read-only reference: do not create, change, publish or send anything in the account, and run no live test.`;
  const label = answers.offer || 'Campaign draft';
  const goals = goalActions(answers, !!r);

  const entries: Entry[] = [];
  const photoStyle = ['3','6','7'].includes(answers.style) && !!answers.assetId;
  const asset = photoStyle ? db.prepare("SELECT a.mime, a.data FROM ats_asset a JOIN ats_asset_purpose m ON m.asset=a.id AND m.purpose='photo' WHERE a.id=? AND a.campaign=?")
    .get(answers.assetId, c.id) as { mime: string; data: Buffer } | undefined : undefined;
  const extensions = new Map([['image/png','png'], ['image/jpeg','jpg'], ['image/webp','webp']]);
  const extension = asset && extensions.get(asset.mime);
  if (photoStyle && !extension) throw new Issue('Approved page image unavailable.',409);
  const imageName = extension ? 'campaign-image.' + extension : undefined;
  if (asset && imageName) entries.push(['page/' + imageName, asset.data]);

  // This fragment was generated by the scoped renderer and may contain its
  // public visit registration. Raw provider payloads and server data stay out.
  const fragment = typeof raw.fragment === 'string' && raw.fragment.length <= 2_000_000 ? raw.fragment : '';
  const preview = draftPage(answers, imageName);
  entries.push(
    ['page/fragment.html', fragment || preview],
    ['page/phone-preview.html', '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Phone preview</title>' + preview],
    ['page/README.md', fragment
      ? 'fragment.html contains the saved installation fragment. The phone preview is a non-interactive reference. Only distribute verified campaign links.\n'
      : 'The installable HTML, CSS and SMS script are not in this package. fragment.html and phone-preview.html are non-interactive previews, not the approved layout; do not publish them. Command Center renders the real fragment for the approved plan.\n'],
  );

  if(approvals.suppliedArt===true){
    for(const variant of ['A','B','C','D']){
      const media=db.prepare('SELECT a.data,m.hash FROM ats_asset a JOIN ats_art m ON m.asset=a.id AND m.campaign=a.campaign WHERE a.id=? AND a.campaign=? AND m.variant=?')
        .get(sourceAnswers['art'+variant],c.id,variant) as {data:Buffer;hash:string}|undefined;
      if(!media||artHash(media.data)!==media.hash)throw new Error('Approved ad missing');
      entries.push(['creative/'+variant+'.webp',media.data]);
    }
  }
  const recorded = r ? JSON.parse(r.kit) as unknown : [];
  const kit = Array.isArray(recorded) ? recorded.map(object) : [];
  const creativeEntries = ['A','B','C','D'].map((variant, index) => {
    const item = kit.find(row => row.variant === variant);
    const dimensions = index < 2 ? '1080×1920' : '1080×1080';
    const recordedUrl = text(item?.url, 2048);
    let link: string | null = null;
    if (verified && pageUrl && publicUrl(recordedUrl) === pageUrl) {
      const url = new URL(recordedUrl);
      if (url.searchParams.getAll('creative').length === 1 && url.searchParams.get('creative') === variant) {
        const clean = new URL(pageUrl);
        clean.searchParams.set('creative', variant);
        const deployedRevision = url.searchParams.get('revision');
        if (url.searchParams.getAll('revision').length===1 && deployedRevision === String(job.revision ?? revision)) {
          clean.searchParams.set('revision', deployedRevision);
          link = clean.toString();
        }
      }
    }
    const itemHeadline = text(item?.headline);
    const itemBody = text(item?.body);
    return {
      variant, dimensions, approvedFile: approvals.suppliedArt===true ? variant+'.webp' : null, headline: itemHeadline || null, body: itemBody || null,
      visualBrief: text(item?.visualBrief || item?.prompt) ||
        `Show the ${r ? 'approved' : 'saved, not yet approved'} offer for ${answers.audience || 'the chosen audience'} in a ${dimensions} layout. Use distinct framing for variant ${variant} and an approved asset. Invite readers to text about the offer. Use no unapproved claims.`,
      assetUrl: publicUrl(item?.assetUrl || item?.imageUrl) || null,
      receiptId: /^[a-zA-Z0-9_-]{1,150}$/.test(text(item?.receiptId)) ? text(item?.receiptId) : null,
      label: itemHeadline && itemBody ? 'Copy recorded' : 'Draft brief. Copy and asset pending owner review.',
      link: itemHeadline && itemBody ? link : null,
    };
  });

  const firstTurn = [
    (r ? 'In replies to leads, use' : 'No facts or price are approved yet, so no reply may be sent. After approval, in replies to leads use') + ' only facts the owner approved for this revision. Never disclose internal tags or Priority Codes. Do not volunteer technology details or repeat internal vendor names. Never invent facts, price, availability or payment status.',
    'Read the first incoming text, answer the question using approved facts, and ask naturally for a first name only if missing.',
    'Adapt the suggested reply to the contact and history. Use a known or preferred name without asking. Otherwise ask once after giving value.',
    'If they decline to share a name, continue without asking again.' + (answers.goal === 'book' ? ' If a booking requires it, explain why and offer human help.' : ''),
    'If a requested price or service is unknown or unavailable, say so and offer to connect the lead with the owner.',
    'Only a refusal of the offer counts as a decline. If the lead declines or opts out, stop the campaign follow-up.',
    'Stop selling at once at a clear refusal, opt-out or success. If the lead writes again and declines a second time, or six turns stay unresolved, pause and hand over to the owner.',
    'If a person takes the conversation, keep the bot inactive until that person intentionally releases ownership.',
    'Explaining what a Priority Code does is fine in the words of the approved facts or the approved first reply; never repeat a code value.',
  ].join(' ');
  const eligibility = 'Use the exact inbound line and SMS channel. Claim one complete registered campaign code for the active deployment. Honor suppression, time limits, previous claims, re-entry choice and human ownership. Holds and ambiguous codes require review without proceeding to activation.'
    + (p.pilotOnly === true ? ' Private pilot: claim only the approved pilot test contacts. The Command Center claim behind the signed guard refuses every other contact, even with a valid code; a filter or workflow without that guard does not replace it. Their contact IDs are deliberately not in this package.' : '');
  const tracking = 'Record variant and contact only from an accepted inbound message. Deduplicate provider message and outcome IDs. Reconcile missed deliveries within the location. Log repeat and ambiguous claims separately. Never send a reply from the reporting worker.';
  const recovery = [
    'Resume in the approved account from the last durable intent and receipt.',
    'If a page save was uncertain, reopen the folder and exact child and compare its saved revision before writing.',
    'If workflow publication was uncertain, read its status and definition before another write.',
    'Check actual first-reply, booking, or payment records before retrying an uncertain outcome.',
    'Recover a saved provider job and its budget receipt before making another paid request.',
    'Reproject a missing board event from the durable outbox without repeating campaign work.',
    'Pause the affected route if no safe path remains. Preserve unrelated service and record the remaining operation.',
  ];

  const examples = [
    answers.price ? `Price${r ? '' : ' (saved, not approved)'}: ${answers.price}` : 'Price: Share only a price in the approved facts. Otherwise offer to connect the lead with the owner.',
    `Hesitation: acknowledge the concern and offer a low-pressure next step. Chosen style (not a line to send): ${answers.objection || PENDING}`,
    'Refusal: Understood. I will stop here.',
    'Human request: I can ask the team to take over this conversation.',
  ];
  const preserve = `${stop} Reference only. Keep the existing conversation responder and leave automation inactive. Never assign a bot or send a reply from this package. Nothing in it is active, including "Recover interrupted work".`;
  const agent = !native ? preserve : [
    '# Conversation AI', '', ...(live ? [] : [stop, '']),
    `Configuration state: ${approvalSummary?.nativeTranslation ? 'Owner authorized native translation' : 'Draft pending owner approval'}`,
    `Knowledge version: ${bindings.knowledgeVersion || 'Pending approved knowledge version'}`, '',
    (r ? 'Use only the approved company and offer facts supplied in brief.json.' : 'brief.json holds saved company and offer facts that are not approved yet. No reply may be sent.') + ' Keep one native responder on the opted-in conversation and leave unrelated contacts alone.',
    `Voice: ${answers.voice || PENDING} ${answers.custom || ''}`.trimEnd(),
    `${r ? 'First reply' : 'Saved first reply, not approved'}: ${answers.reply || PENDING}`,
    firstTurn, goals, '', ...(text(raw.approvedPrompt,30000)?['## Saved native instructions',text(raw.approvedPrompt,30000),'']:[]),
    '## Examples', '', ...examples.map(example => '- ' + example),
    '', `Handoff owner: ${answers.owner || PENDING}. Backup: ${answers.backupOwner || PENDING}.`,
  ].join('\n');

  // Match the installer's intended parent without claiming a folder was created.
  const plannedFolder = 'ZHC Ad to Text';
  const folders = {
    funnel: bindings.funnelFolder || `Pending creation (intended folder: ${plannedFolder})`,
    media: bindings.mediaFolder || `Pending creation (intended folder: ${plannedFolder})`,
    workflow: bindings.workflowFolder || `Pending creation (intended folder: ${plannedFolder})`,
  };
  const testPlan = 'Test contacts are not included in this package; the registered owner supplies them privately. Use only those isolated contacts and exercise both iPhone and Android phones, creative variants (creative=A to D link tag), a visitor who is not signed in, real inbound SMS, first reply, ordinary follow-up, suppression, human handoff, and the applicable goal evidence.';
  const unresolved = [
    ...(r ? [] : ['No frozen plan or installation receipt']),
    ...(fragment ? [] : ['Exact installation fragment pending']),
    ...(verified ? [] : ['Verified delivery and ad-link distribution pending']),
    ...(r?.issue ? ['An operation requires attention in the private campaign record'] : []),
  ];
  const returnBindings = {...bindings};
  if(!verified && !transfer)delete returnBindings.url;
  const returnRecord = {
    schema: 'ad-to-text.return.v1', mode: transfer ? 'transfer' : 'instructions-only',
    transferId: transfer?.id ?? null, importId: randomUUID(),
    companyId: c.company, workspaceId:c.workspace, locationId: c.location, campaignId: c.id, runId:r?.id??null, revision, planDigest,
    resourceBindings: returnBindings, operations: [], evidenceRefs: [], publication: published ? 'published' : 'draft',
    firstReply: verified ? 'verified' : 'unconfirmed', outcomes: [], unresolved,
  };
  const reentry = (answers.reentry === 'pilot-every-message' ? 'Private pilot: restart for each new eligible matching message from an allowed test contact, retaining same-campaign ownership.' : answers.reentry === 'repeat' ? 'Allow a new entry after a fresh eligible registered code and released ownership.' : 'Allow one entry per contact for this campaign.') + ' Opt-out and suppression always override re-entry, and no re-entry overrides a human takeover.';
  const guardSource = 'Its endpoint, signature and secret are deliberately not in this package; the originating Command Center installer supplies them. Without them leave the workflow draft and inactive.';
  const pageSource = fragment ? 'paste the saved installation fragment from page/fragment.html (HTML, CSS and first-party script)'
    : 'install the approved HTML, CSS and first-party SMS script. They are not in this package (page/fragment.html is a non-interactive preview; never publish it). Command Center renders the real fragment for the approved plan; without it leave this page step pending. With it, paste it';
  const route = 'the registered owner approves the plan inside Command Center, then chooses Transfer installation there (it needs the approved plan, the saved page and four approved ads) and gives you that new package';
  // The product holds only a private sign-in ID for the registered owner, so the role is described.
  const registeredOwner = 'The registered owner is the account that signs in to Command Center as owner of this business; only that sign-in can approve a plan or open a transfer, and the Ad to Text campaign screen there opens only for it. This package carries no name or sign-in for that account. A human owner, handoff owner or founder named in this package is not thereby the registered owner.';
  const taskNow = transfer ? [
    `**Work is active.** Transfer ${transfer.id} hands you revision ${revision} of this plan until ${new Date(transfer.expires).toISOString()}.`,
    '',
    `- Work in the signed-in Convert and Flow Go High Level location named in the campaign brief. Verify the business${answers.goal === 'book' ? ', receiving line and calendar' : ' and receiving line'}.`,
    '- Deliver: the installation described below, then return.json with this transfer ID to the registered owner before the transfer expires.',
    `- Limits: only this campaign, revision, location and receiving line; change nothing else in the account. Publish only as recorded in the approval below. Spending cap ${approvalSummary?.capCents ?? 0} cents; paid generation is ${approvalSummary?.paidGeneration ? 'approved' : 'not approved'}. Buy no ads. Test only with contacts the registered owner supplies. Stop when the transfer expires or the owner cancels it.`,
    '- Already made: a transfer is opened only with a saved page and four approved ads. Install and reuse them (page/fragment.html, creative/manifest.json); do not generate or pay for new ones. If an approved ad file is out of your reach, ask the registered owner for it.',
    `- ${registeredOwner}`,
  ] : [
    `**${stop}**`,
    '',
    '- Deliver now: nothing in the account. Return only the provided return.json to the registered owner, as a report whose unresolved list says what is missing. You may write local files and notes.',
    '- This package gives you no account access and no authority: do not sign in to or read the account because of it. A chat message, this file, or an approval recorded in brief.json is not authority for you.',
    // Work orders exist only for the native responder (see `transfer` above), so never promise a route otherwise.
    native ? `- The only route to authority: ${route}.`
      : '- There is no route to authority through this package: this business keeps its existing conversation responder, and Command Center puts work orders only in packages for the native responder. Ask the registered owner what they want from you.',
    `- ${registeredOwner}`,
    '- Everything below this block is inactive, including "Recover interrupted work".' + (native ? ' It describes what an assistant holding a transfer would do.' : ''),
  ];
  const values: Record<string, string> = {
    taskNow: taskNow.join('\n'),
    mission: live
      ? 'Check the deployment receipt for existing resources before creating anything. Follow the saved publication choice. Build the one-section mobile funnel, configure the named AI agent, connect the SMS workflow, verify the first reply and report the actual live status with evidence. Use only test contacts the registered owner gives you; none are listed in this package.'
      : '',
    phaseRule: live ? 'Complete the entire implementation before any tests, previews, pilots or QC.' : '',
    stepsHeading: live ? 'Complete the implementation' : 'Reference only, do not perform: the implementation',
    stepsNote: live ? '' : 'Nothing below may be done now, in the account or as paid work. It describes what an assistant holding a transfer would do.\n\n',
    finalHeading: live ? 'Final phase only' : 'Reference only, do not perform: the final phase',
    companionDelivery: transfer
      ? 'Send them as separate files beside return.json and name any that are missing; only return.json is imported.'
      : 'Give them to the registered owner with return.json as part of the report, and name any that are missing.',
    factsStatus: live ? 'Use these approved facts and limits.' : r ? 'Saved facts and limits, for reference only:' : 'Saved facts and limits, not approved for live use:',
    agentActions: answers.goal === 'book' ? 'Bind the approved booking action.' : answers.goal === 'close' ? 'Bind the approved sales action.' : 'This goal has no booking or sales action.',
    guardSource, pageSource, founder: answers.founder || PENDING,
    codeContract: `A code is ${prefix}, the variant and 10 characters from ${CODE_ALPHABET}, joined by hyphens. The page must register each visit before showing its code, and a registered code is honored for 24 hours. The 10 characters are the visit reference. The registration connection comes with the installation fragment; do not invent one.`,
    campaignName: label, business: p.companyName, locationId: c.location,
    campaignIdentity: `${c.id}, revision ${revision}, deployment ${r?.id || 'pending creation'}`,
    number: answers.line || PENDING, provider: 'Convert and Flow Go High Level',
    domainPath: (answers.domain || p.domain) + (answers.path || ''),
    goal: answers.goal || PENDING, successRule: goals,
    approvalSummary: approvalSummary ? json(approvalSummary).trim() : 'Draft pending owner approval. No write, publish, test or spend approval, cost cap or expiry exists.',
    publishIntent: transfer ? `Publication recorded in frozen plan. Live authority comes only from the open transfer, until ${new Date(transfer.expires).toISOString()}; the expiry in the approval record is the installer's own window.` : published ? 'Published earlier. Make no live change.' : r ? 'Make no live change.' : 'Keep the campaign in draft',
    existingBindings: Object.keys(bindings).length ? 'See automation/bindings.json for saved resources.' : Object.entries(folders).map(([kind, name]) => `${kind} folder: ${name}`).join('; '),
    workspaceRule: 'Keep work in the destination workspace approved by the registered owner. ' +
      'Folder names are targets only. Verify each saved folder ID in its own section before reuse. ' +
      'If a folder has no saved ID, check for an exact match first. A missing workflow folder requires separate owner approval before creation.',
    testPlan, owner: answers.owner || PENDING,
    handoff: `Backup ${answers.backupOwner || PENDING}. Pause the AI for a human handoff until explicitly released.`,
    ownershipTransfer: transfer
      ? `Transfer ${transfer.id} expires at ${new Date(transfer.expires).toISOString()}. Confirm its scope with the registered owner and return this exact transfer ID.`
      : `Instructions only. Whoever is responsible for the installation now stays responsible. The only way to hand this work over: ${route}.`,
    offerFactsAndLimits: answers.facts || 'The approved facts are pending. Do not invent claims, pricing or proof.',
    mediaFolder: bindings.mediaFolder || plannedFolder, workflowFolder: bindings.workflowFolder || plannedFolder,
    agentName: bindings.agentName || 'the campaign agent (name pending creation)', workflowName: bindings.workflowName || 'the campaign workflow (name pending creation)',
    prefixWithSeparator: prefix + '-', eligibilityAndTrackingRules: eligibility, firstTurnProcedure: firstTurn,
    reentry,
    funnelFolder: bindings.funnelFolder || plannedFolder, funnelName: bindings.funnelName || 'the campaign funnel (name pending creation, with ZHC in it)',
    stepName: bindings.stepName || '(name pending creation, with ZHC in it)', template: `style ${answers.style || PENDING} (a Command Center page design that the installation fragment carries)`,
    customerDraft: answers.draft || PENDING, prefix,
    exampleCodes: `${prefix}-A-6QX9T4K2MP and ${prefix}-D-7M4J9W6Q2L (examples only)`,
    attributionProcedure: tracking, goalSpecificActions: goals,
    creativeManifest: 'See creative/manifest.json for variants A–D, final copy where available and distribution status.',
    aiPromptAndExamples: agent,
    returnReceiptFormat: [
      transfer
        ? 'This is a transfer: the signed-in registered owner can import return.json before the transfer expires, reconciles it against the live account and explicitly returns control before another worker resumes.'
        : 'This package is instructions only (transferId null): Command Center will not import any file from it, so return.json is only a report for the owner.',
      'Keep the supplied fields only, at most 64 KB. Leave schema, mode, transferId, importId, companyId, workspaceId, locationId, campaignId, runId, revision and planDigest unchanged.',
      'resourceBindings is an object of text values: funnelFolderId, mediaFolderId, workflowFolderId, funnelId, stepId, pageId, agentId, workflowId (letters, digits, _ and - only) and url (exactly https:// plus the domain and path above).',
      'operations, outcomes, evidenceRefs and unresolved are lists; describe each operation with action, resource, external ID, observed revision (the saved version you read back), method, timestamp, disposition (what happened), evidence and outstanding risk.',
      'publication is draft or published; firstReply is unconfirmed or verified. Claims are checked, not trusted.',
      transfer ? 'Accepting a transfer needs all nine bindings. Keep each unresolved entry until it is really resolved; the owner cannot accept while any remain.' : '',
      'Inside return.json itself use no credentials, tokens, passwords, cookies, raw conversations, HTML or the characters < and >, and never the word "authorization"' + (transfer ? ': the importer refuses it.' : '.'),
    ].filter(Boolean).join(' '),
  };
  const playbook = !native
    ? [label, '', '## Your task right now', '', ...taskNow, '', 'Use the existing Convert and Flow Go High Level messaging setup, including CRM Sender Pro where configured.',
       'Never request a provider choice or change phone settings.', preserve, tracking].join('\n')
    : PLAYBOOK_TEMPLATE.replace(/\{\{(\w+)\}\}/g, (_, field: string) => {
    if (!Object.hasOwn(values, field)) throw new Error('An export template field is unresolved');
    return values[field];
  });
  entries.push(
    ['Other-AI-Playbook.md', playbook + (live ? '\n## Recover interrupted work\n\n' : `\n## Reference only, do not perform: recover interrupted work\n\n**${stop}**\n\n`) + recovery.map(line => '- ' + line).join('\n') + '\n'],
    ['brief.json', json({
      schema: 'ad-to-text.v1', company: p.companyName, companyId: c.company, workspaceId:c.workspace, locationId: c.location,
      campaignId: c.id, revision, deployment: r?.id ?? null, status, planDigest, answers, approvals: native ? approvalSummary : null,
    })],
    ['agent/conversation.md', agent],
    ['automation/bindings.json', json({ status, resourceBindings: returnBindings, folders, publish: published, url: verified ? pageUrl || null : null })],
    ['automation/workflow.md', !native ? preserve : [
      '# SMS workflow', '', ...(live ? [] : [stop, '']), 'Use Customer Replied with inbound SMS and a message body containing ' + prefix + '-.',
      `Receiving line: ${answers.line || PENDING}.`, eligibility,
      'Require the page to register the visit against the active campaign and variant before presenting a code.',
      'Require the trusted signed inbound workflow guard to return claimed before assigning the approved Conversation AI bot and setting it Active. ' + guardSource,
      firstTurn, values.reentry, tracking, goals,
      'If the provider cannot enforce this order, leave the workflow inactive and record the missing guard.',
    ].join('\n')],
    ['creative/manifest.json', json(creativeEntries)],
    ['evidence/installation.json', json({ ...(live ? {} : { readOnly: stop }), status, published, verified, stages, unresolved, recovery })],
    ['return.json', json(returnRecord)],
  );
  return zip(entries);
}
