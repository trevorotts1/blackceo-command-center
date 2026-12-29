'use client';

import { useId, useRef, useState } from 'react';
import { API, message, type Answers, type Session, type UploadImage } from './api';
import { DesignGallery, CustomEditor, PhotoUpload, designName, SelectedPreview, SmsPreview } from './Designs';
import { goalNames, sampleDraft, sampleReply, steps, issueAt, reentryDefault, customDesign, customOptions } from './interview';
import s from './workspace.module.css';

export type Update = (patch: Answers) => void;
export const artVariants = ['A', 'B', 'C', 'D'] as const;
export type ArtVariant = typeof artVariants[number];
export const artHeight = (variant: ArtVariant) => variant === 'A' || variant === 'B' ? 1920 : 1080;

export type Approval = { plan: boolean; nativeTranslation: boolean; crmWrites: boolean; publish: boolean; paidGeneration: boolean; suppliedArt: boolean };
export const emptyApprovals: Approval = { plan: false, nativeTranslation: false, crmWrites: false, publish: false, paidGeneration: false, suppliedArt: false };

function Choices({ label, value, options, onChange }: {
  label: string; value: string; options: [string, string][]; onChange: (value: string) => void;
}) {
  const name = useId();
  return <fieldset className={s.choices}><legend className={s.sr}>{label}</legend>
    {options.map(([key, title]) => <label key={key} className={s.choice} data-selected={key === value}>
      <input type="radio" name={name} checked={value === key} onChange={() => onChange(key)} />{title}
    </label>)}
  </fieldset>;
}

function TextField({ answers, update, name, label, placeholder, multi }: {
  answers: Answers; update: Update; name: string; label: string; placeholder?: string; multi?: boolean;
}) {
  const value = answers[name] || '';
  return <label className={s.field}>{label}
    {multi ? <textarea rows={3} value={value} placeholder={placeholder} onChange={e => update({ [name]: e.target.value })} />
      : <input value={value} placeholder={placeholder} onChange={e => update({ [name]: e.target.value })} />}
  </label>;
}

const goalDetails: Record<string, [string, string][]> = {
  qualify: [['question', 'The qualifying question'], ['qualifyingAnswer', 'Which answers qualify or disqualify?'], ['crmField', 'CRM field for the answer'], ['qualifyPositiveValues', 'Exact CRM values that qualify'], ['qualifyDisqualifyingValues', 'Exact CRM values that disqualify (optional)'], ['stage', 'Pipeline stage for qualified leads'], ['nextStep', 'What happens after a lead qualifies?']],
  guide: [['price', 'Approved price'], ['nextStep', 'What makes a recommendation appropriate, and what is the next step?'], ['destination', 'HTTPS offer or quote link']],
  close: [['price', 'Approved price'], ['terms', 'Approved terms and limitations'], ['destination', 'HTTPS checkout or closer’s link'], ['paymentSource', 'Payment record'], ['successEvent', 'Event that confirms payment']],
};

const success: Record<string, string> = {
  book: 'A matching confirmed appointment counts as a booking.',
  qualify: 'Qualification counts only when an exact approved positive value is saved on the correct contact. The owner stays separate.',
  guide: 'Assistance counts only from an observed outbound approved next step.',
  close: 'A matching paid order or settled payment counts as a sale.',
};

export function Fields({ step, prompt, answers, session, update, upload, busy }: {
  step: number; prompt: string; answers: Answers; session: Session; update: Update; upload: UploadImage; busy: boolean;
}) {
  const [restore, setRestore] = useState<string>();
  const field = (name: string, label: string, placeholder?: string, multi?: boolean) =>
    <TextField key={name} {...{ answers, update, name, label, placeholder, multi }} />;
  const choices = (name: string, options: [string, string][]) =>
    <Choices label={steps[step].label} value={answers[name]} options={options} onChange={value => update({ [name]: value })} />;
  switch (step) {
    case 0: return prompt === 'offer' ? field('offer', 'Offer name', 'Free 15-minute brand review')
      : field('facts', 'Approved offer facts, pricing and limits', 'Write one fact per line.', true);
    case 1: return field('audience', 'Your audience', steps[step].example, true);
    case 2: return choices('goal', Object.entries(goalNames));
    case 3: return session.lines.length
      ? choices('line', session.lines.map(line => [line, line]))
      : <p className={s.note}>Ask your assistant to connect a texting line to this Convert and Flow Go High Level location.</p>;
    case 4: return <>
      <div className={s.actions}>
        <button type="button" onClick={() => { setRestore(answers.draft || ''); update({ draft: sampleDraft(answers) }); }}>Write it for me</button>
        {restore !== undefined && <button type="button" onClick={() => { update({ draft: restore }); setRestore(undefined); }}>Restore my draft</button>}
      </div>
      {field('draft', 'Customer’s text to your business', steps[step].example, true)}
      <SmsPreview answers={answers} />
      <p className={s.muted}>Each visitor gets a unique Priority Code. Customers can edit their text before they send it.</p>
    </>;
    case 5: return <>
      <p className={s.note}>Answer the actual question using the approved facts. If someone asks about pricing and it is unavailable, offer to connect them to a person.</p>
      <button type="button" onClick={() => update({ reply: sampleReply(answers) })}>Use suggested reply</button>
      {field('reply', 'Your AI’s first reply', steps[step].example, true)}
      {answers.facts && <details><summary>Approved facts</summary><p className={s.preserve}>{answers.facts}</p></details>}
    </>;
    case 6: return prompt === 'custom' ? field('custom', 'Your voice', 'Short, personable replies with no slang.', true) : <>
      {choices('voice', (steps[step].choices || []).map(value => [value, value]))}
      {answers.voice && <p className={s.note}>Sample reply · {answers.voice === 'Energetic' ? 'Let’s find the right next step for you!' : answers.voice === 'Calm and professional' ? 'I can help you review your options.' : (answers.voice || '').toLowerCase() === 'custom' ? 'Describe your own style in the follow-up question.' : 'Happy to help you figure out what fits.'}</p>}
    </>;
    case 7: return <>
      {choices('objection', (steps[step].choices || []).map(value => [value, value]))}
      {answers.objection && <p className={s.note}>If someone says it feels expensive, your AI might reply, “{answers.objection === 'Direct' ? 'I can explain what the approved price includes. Would you like that?' : answers.objection === 'Gentle' ? 'Take the time you need. I’m here if a question comes up.' : 'What would help you decide whether it fits your budget?'}”</p>}
    </>;
    case 8: {
      if (prompt === 'calendarId') return <>
        <label className={s.field}>Connected calendar<select value={answers.calendarId || ''} onChange={event => {
          const calendar = session.calendars.find(item => item.id === event.target.value);
          update({ calendarId: calendar?.id || '', bookingLink: calendar?.url || '' });
        }}>
          <option value="">Choose a calendar</option>
          {session.calendars.map(calendar => <option key={calendar.id} value={calendar.id}>{calendar.name}</option>)}
        </select></label>
        <label className={s.field}>Or paste the calendar’s public link
          <input type="url" placeholder="https://" value={answers.bookingLink || ''} onChange={event => {
            const bookingLink = event.target.value.trim();
            const matches = session.calendars.filter(calendar => bookingLink && calendar.url === bookingLink);
            update({ bookingLink, calendarId: matches.length === 1 ? matches[0].id : '' });
          }} />
        </label>
        {!session.calendars.length ? <p className={s.note}>Save your link here and ask your assistant to connect the calendar before approval.</p>
          : answers.bookingLink && !answers.calendarId && <p className={s.note}>Choose a calendar above. This link needs to match one connected calendar.</p>}
        <p className={s.muted}>Check availability, appointment length, staff, required fields and any deposit in Convert and Flow Go High Level before approval.</p>
      </>;
      if (prompt === 'bookingLink') return <>
        {field('bookingLink', 'Booking fallback link', 'https://')}
        {session.calendars.some(item => item.id === answers.calendarId) && <button type="button" onClick={() => {
          const calendar = session.calendars.find(item => item.id === answers.calendarId);
          if (calendar) update({ bookingLink: calendar.url });
        }}>Use the calendar’s link</button>}
      </>;
      if (prompt === 'timeZone') return field('timeZone', 'Business time zone', 'America/New_York');
      if (prompt === 'owner') return field('owner', 'Primary owner', 'Name or team');
      if (prompt === 'backupOwner') return field('backupOwner', 'Backup owner', 'Name or team');
      if (prompt === 'helpContact') return field('helpContact', 'Help contact for texters (optional)', 'Phone or email, or leave blank');
      if (prompt === 'handoverLanguages') return field('handoverLanguages', 'Languages your team can take over in (optional)', 'Spanish, French, or none');
      const label = goalDetails[answers.goal]?.find(([name]) => prompt === name)?.[1];
      const placeholder = prompt === 'destination' ? 'https://'
        : prompt === 'qualifyPositiveValues' ? 'One exact value per line.'
        : prompt === 'qualifyDisqualifyingValues' ? 'One exact value per line. Optional.' : undefined;
      return label ? field(prompt, label, placeholder, ['qualifyingAnswer', 'qualifyPositiveValues', 'qualifyDisqualifyingValues', 'nextStep', 'terms'].includes(prompt)) : null;
    }
    case 9: {
      const company = session.companyName;
      switch (prompt) {
        case 'style': return <DesignGallery {...{ company, answers, update, upload, busy }} />;
        case 'assetId': return <PhotoUpload {...{ company, answers, update, upload, busy }} />;
        case 'customEditor': return <CustomEditor {...{ company, answers, update }} />;
        case 'quote': case 'attribution': return <TextField name={prompt} label={prompt === 'quote' ? 'Client quote' : 'Attribution'}
          answers={answers} update={patch => update({ ...patch, quoteRights: '' })} />;
        case 'quoteRights': return <>
          <blockquote className={s.note}>“{answers.quote}” — {answers.attribution}</blockquote>
          <label className={s.check}><input type="checkbox" disabled={!answers.quote?.trim() || !answers.attribution?.trim()}
            checked={answers.quoteRights === 'confirmed'} onChange={e => update({ quoteRights: e.target.checked ? 'confirmed' : '' })} />
            I have permission to publish this exact quote and attribution.</label>
        </>;
        case 'founder': return field('founder', 'Spokesperson');
        case 'domain': return <>
          {field('domain', 'Page domain', session.domain)}
          {session.domain && <button type="button" onClick={() => update({ domain: session.domain })}>Use {session.domain}</button>}
        </>;
        case 'path': return <>
          {field('path', 'Page path', '/brand-review')}
          <p className={s.note}>https://{answers.domain}/{answers.path?.replace(/^\/+/, '')}</p>
        </>;
        default: return null;
      }
    }
    default: return null;
  }
}

const scopes: [keyof Approval, string][] = [
  ['plan', 'Approve this campaign plan, page design and public wording'], ['nativeTranslation', 'Approve translating these instructions into native Conversation AI'],
  ['crmWrites', 'Approve creating or updating the scoped Convert and Flow Go High Level campaign resources'],
  ['publish', 'Approve publishing this page and campaign workflow'],
];

const briefs = [
  ['A', '1080 × 1920', 'Have a question?', 'Show the real decision the customer is facing. Frame a close view of hands comparing two unlabeled options and leave the upper third clear.'],
  ['B', '1080 × 1920', 'See how it works', 'Use a documentary scene showing the customer preparing to take the first step. Place the main subject on the lower right with strong separation from the background.'],
  ['C', '1080 × 1080', 'Ask before you decide', 'Use an editorial still life of a real object associated with the offer. Give the left side visual weight and reserve a quiet column on the right.'],
  ['D', '1080 × 1080', 'Start with a text', 'Use a close, warm invitation. Favor a simple foreground detail with room across the top, distinct from the other three scenes.'],
];

type ArtUpload = { state: 'idle' | 'uploading' | 'success' | 'error'; filename: string; error?: string };
const initialArtUploads = (): Record<ArtVariant, ArtUpload> => ({
  A: { state: 'idle', filename: '' }, B: { state: 'idle', filename: '' }, C: { state: 'idle', filename: '' }, D: { state: 'idle', filename: '' },
});

export function Review({ answers, session, update, approval, approve, cap, setCap, go, uploadArt }: {
  answers: Answers; session: Session; update: Update; approval: Approval; approve: (key: keyof Approval, yes: boolean) => void;
  cap: string; setCap: (value: string) => void; go: (step: number, prompt?: string) => void; uploadArt: (file: File, variant: ArtVariant) => Promise<boolean>;
}) {
  const [artUploads, setArtUploads] = useState<Record<ArtVariant, ArtUpload>>(initialArtUploads);
  const artTokens = useRef<Record<ArtVariant, number>>({ A: 0, B: 0, C: 0, D: 0 });
  const artBusy = useRef<Record<ArtVariant, boolean>>({ A: false, B: false, C: false, D: false });
  const artIds = useId();
  const artHintId = artIds + '-hint';
  const startArtUpload = async (variant: ArtVariant, file: File) => {
    if (Object.values(artBusy.current).some(Boolean)) return;
    artBusy.current[variant] = true;
    const token = ++artTokens.current[variant];
    setArtUploads(previous => ({ ...previous, [variant]: { state: 'uploading', filename: file.name } }));
    try {
      const uploaded = await uploadArt(file, variant);
      if (artTokens.current[variant] !== token) return;
      if (!uploaded) throw new Error('Image was not uploaded. Check its format and dimensions, then try again.');
      setArtUploads(previous => ({ ...previous, [variant]: { state: 'success', filename: file.name } }));
    } catch (cause) {
      if (artTokens.current[variant] !== token) return;
      setArtUploads(previous => ({ ...previous, [variant]: { state: 'error', filename: file.name, error: message(cause) || 'Upload failed. Try again.' } }));
    } finally {
      if (artTokens.current[variant] === token) artBusy.current[variant] = false;
    }
  };
  const removeArtwork = (variant: ArtVariant) => {
    artTokens.current[variant] += 1;
    artBusy.current[variant] = false;
    setArtUploads(previous => ({ ...previous, [variant]: { state: 'idle', filename: '' } }));
    update({ ['art' + variant]: '' });
  };
  const supplied = artVariants.filter(variant => answers['art' + variant]);
  const fullArt = supplied.length === artVariants.length;
  const offer = answers.offer?.trim() || 'your offer';
  const page = answers.domain && answers.path ? 'https://' + answers.domain + '/' + answers.path.replace(/^\/+/, '') : undefined;
  const adOpenings: Record<string, string> = {
    A: `Have a question about ${offer}? Start by asking the team what you need to know.`,
    B: `Considering ${offer}? Here is what the team can tell you before you choose your next step.`,
    C: `Still deciding on ${offer}? Bring the question you want answered.`,
    D: `Ready to ask about ${offer}? A text is an easy place to start.`,
  };
  const summary: [string, string | undefined][] = [
    ['Business', session.companyName], ['Location', session.locationName || session.companyName], ['Offer', answers.offer],
    ['Audience', answers.audience], ['Goal', goalNames[answers.goal]],
    ['Receiving line', answers.line], ['Spokesperson', answers.founder], ['Design', designName(answers.style)], ['Page address', page],
    ['Primary owner', answers.owner], ['Backup owner', answers.backupOwner], ['Time zone', answers.timeZone],
    ['Help contact', answers.helpContact || 'None'], ['Takeover languages', answers.handoverLanguages || 'Not set'],
    ['Personality', (answers.voice || '').toLowerCase() === 'custom' ? answers.custom : answers.voice],
    ['Objections', answers.objection], ['Approved facts', answers.facts],
  ];
  const design = answers.style === 'custom' ? customDesign(answers) : undefined;
  if (design) summary.push(['Page headline', design.headline], ['Page supporting copy', design.supporting]);
  if (answers.style === '8') summary.push(
    ['Client quote', answers.quote], ['Attribution', answers.attribution],
    ['Permission to publish', answers.quoteRights === 'confirmed' ? 'Confirmed' : 'To complete'],
  );
  if (answers.goal === 'book') {
    summary.push(['Calendar', session.calendars.find(item => item.id === answers.calendarId)?.name], ['Fallback link', answers.bookingLink]);
  } else for (const [name, label] of goalDetails[answers.goal] || []) {
    const blankExclusions = name === 'qualifyDisqualifyingValues' && !answers[name]?.trim();
    summary.push([label, blankExclusions ? 'None listed' : answers[name]]);
  }
  return <>
    <dl className={s.summary}>{summary.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value || 'To complete'}</dd></div>)}</dl>
    <div className={s.split}>
      <div><h3>Customer’s text</h3><SmsPreview answers={answers} /></div>
      <div><h3>AI’s first reply</h3><p className={s.reply}>{answers.reply || 'To complete'}</p></div>
    </div>
    <SelectedPreview company={session.companyName} answers={answers} />
    {design && <details>
      <summary>Custom page settings</summary>
      <dl className={s.summary}>{customOptions.map(({ key, label, values }) => <div key={key}>
        <dt>{label}</dt><dd>{values.find(([value]) => value === design.values[key])?.[1]}</dd>
      </div>)}
      <div><dt>Page color</dt><dd>{design.background}</dd></div><div><dt>Button color</dt><dd>{design.button}</dd></div></dl>
      <button type="button" onClick={() => go(9, 'customEditor')}>Edit custom page</button>
    </details>}
    <div className={s.actions}>
      <button type="button" onClick={() => go(3)}>Edit receiving number</button>
      <button type="button" onClick={() => go(9, 'founder')}>Edit spokesperson</button>
      <button type="button" onClick={() => go(9, 'domain')}>Edit domain</button>
      <button type="button" onClick={() => go(9, 'path')}>Edit page path</button>
    </div>
    <p className={s.muted}>Proposed folder / ZHC Ad to Text / {answers.offer || 'Campaign'}</p>
    <label className={s.field}>Campaign entry<select value={answers.reentry || reentryDefault} onChange={e => update({ reentry: e.target.value })}>
      <option value={reentryDefault}>Once per contact per campaign</option><option value="repeat">Allow a new conversation after 24 hours</option>{session.pilotEveryMessage && <option value="pilot-every-message">Private pilot: restart for every new matching text</option>}
    </select></label>
    <p className={s.muted}>Replies continue the current conversation. Repeat entry applies to a new eligible text after the previous conversation ends and the cooldown passes.</p>
    <h3>Campaign workflow</h3>
    <p>A customer taps Text Me Now, then sends the message from their phone. The workflow checks the Priority Code, records the inbound text and keeps your existing conversation responder in control.</p>
    {success[answers.goal] && <p>{success[answers.goal]}</p>}
    <p className={s.muted}>The assistant uses your approved facts, asks for a missing first name when useful, honors opt-outs, and hands the conversation to your team when needed.</p>
    <h3>Four ad concepts</h3>
    <ul className={s.briefs}>{briefs.map(([variant, dimensions, headline, brief]) => <li key={variant}>
      <strong>{headline}</strong><small>Ad {variant} · {dimensions}</small><p>{brief}</p>
      <details><summary>Read ad text</summary><p className={s.preserve}>{adOpenings[variant]}{'\n\n'}{answers.facts?.trim() || 'Approved facts to complete'}{'\n\n'}Open the link and tap Text Me Now to ask your question.</p></details>
    </li>)}</ul>
    <section aria-label="Supplied ad artwork" className={s.artPanel}>
      <h3>Use your own ad images</h3>
      <p>Upload four distinct images to finish the ad kit without paid generation. Use an image you have permission to publish for each ad.</p>
      <div className={s.artGrid}>
        {artVariants.map(variant => {
          const asset = answers['art' + variant];
          const upload = artUploads[variant];
          const filenameId = artIds + '-file-' + variant;
          const statusId = artIds + '-status-' + variant;
          const errorId = artIds + '-error-' + variant;
          return <div key={variant} className={s.artSlot}>
            <div><strong>Ad {variant}</strong><p className={s.muted}>1080 × {artHeight(variant)}</p></div>
            {asset && <img src={API + '/assets/' + encodeURIComponent(asset)} alt={'Supplied artwork for ad ' + variant} />}
            <label className={s.field}>{asset ? 'Replace image' : 'Upload image'}
              <span className={s.sr}> for ad {variant}</span>
              <input type="file" accept="image/png,image/jpeg,image/webp" disabled={approval.paidGeneration || Object.values(artUploads).some(item => item.state === 'uploading')}
                aria-describedby={[filenameId, statusId, artHintId, upload.state === 'error' ? errorId : ''].filter(Boolean).join(' ')}
                aria-invalid={upload.state === 'error'} onChange={event => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void startArtUpload(variant, file);
              }} />
            </label>
            <div>
              <p id={filenameId} className={s.muted} style={{ overflowWrap: 'anywhere' }}>
                {upload.filename ? 'Selected file: ' + upload.filename : asset ? 'Current image is shown above.' : 'No file selected.'}
              </p>
              <p id={statusId} role="status" aria-live="polite" aria-atomic="true"
                className={upload.state === 'uploading' || upload.state === 'success' ? s.note : undefined}>
                {upload.state === 'uploading' ? `Uploading ${upload.filename}…` : upload.state === 'success' ? `${upload.filename} uploaded successfully.` : ''}
              </p>
              {upload.state === 'error' && <p id={errorId} role="alert" className={s.error}>
                Upload failed: {upload.error || 'Something went wrong. Try again.'}
              </p>}
            </div>
            {asset && <button type="button" disabled={Object.values(artUploads).some(item => item.state === 'uploading')} onClick={() => removeArtwork(variant)}>Remove ad {variant} image</button>}
          </div>;
        })}
      </div>
      <p id={artHintId} className={s.muted}>PNG, JPEG or WebP up to 10 MiB each. {supplied.length} of 4 supplied.</p>
      {supplied.length > 0 && !fullArt && <p className={s.note}>Add the remaining images or remove this set before you build.</p>}
    </section>
    <fieldset className={s.approvals}><legend>Owner approvals</legend>
      {scopes.filter(([key]) => key!=='nativeTranslation'||session.requiresNativeTranslation!==false).map(([key, label]) => <label className={s.check} key={key}><input type="checkbox" checked={approval[key]} onChange={e => approve(key, e.target.checked)} />{label}</label>)}
      {supplied.length > 0 ? <label className={s.check}>
        <input type="checkbox" disabled={!fullArt} checked={approval.suppliedArt} onChange={e => approve('suppliedArt', e.target.checked)} />
        I have permission to publish these four images. Use this exact set in my ad kit at $0 generation cost.
      </label> : <label className={s.check}>
        <input type="checkbox" checked={approval.paidGeneration} onChange={e => approve('paidGeneration', e.target.checked)} />
        Approve paid creative generation up to the cap below
      </label>}
      {approval.paidGeneration && supplied.length === 0 && <label className={s.field}>Maximum creative spend (USD)
        <input inputMode="decimal" value={cap} onChange={e => setCap(e.target.value)} placeholder="0.00" />
      </label>}
      <small>{approval.paidGeneration ? 'The worker records provider cost and stops at your approved cap.' : 'Current approved creative spend is $0.'} You decide when to place the ads.</small>
      {supplied.length === 0 && <p className={s.note}>Before you build: {approval.paidGeneration ? 'first untick “Approve paid creative generation up to the cap below”, then ' : ''}add four pictures of your own under Use your own ad images (two tall 1080 × 1920, two square 1080 × 1080), and tick the permission box. Without them the build stops at the picture step.</p>}
    </fieldset>
    {steps.map((step, index) => {
      const issue = issueAt(index, answers, session);
      return issue && <div key={step.id} className={s.note}>{issue}{index < steps.length - 1 && <button type="button" onClick={() => go(index)}>Edit {step.label}</button>}</div>;
    })}
  </>;
}
