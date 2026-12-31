'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { API, ApiError, campaignEndpoint, getSession, message, write, type Answers, type Draft, type Session } from './api';
import { Campaign, TransferStatus, type Command } from './Campaign';
import { Fields, Review, artHeight, artVariants, emptyApprovals, type Approval, type ArtVariant } from './Fields';
import {Pair} from './Pair';
import { Guide } from './Guide';
import { activeAnswers, designsAt, issueAt, questionAt, reentryDefault, reviewStep, steps } from './interview';
import s from './workspace.module.css';

function shownAnswers(session: Session): Answers {
  const incoming = session.draft.answers;
  return {
    ...incoming, domain: incoming.domain || session.domain || '',
    line: incoming.line || (session.lines.length === 1 ? session.lines[0] : ''),
    reentry: incoming.reentry || reentryDefault,
  };
}

function localChanges(session: Session, saved: Draft, current: Answers): Answers {
  // Defaults visible in this draft are not user edits and must not overwrite
  // newer values from another device during conflict recovery.
  const baseline = shownAnswers({ ...session, draft: saved });
  return Object.fromEntries(Object.entries(current).filter(([key, value]) => value !== baseline[key]));
}

export function Workspace({ initial }: { initial: Session }) {
  const [session, setSession] = useState(initial);
  function install(next: Session) {
    const url = new URL(window.location.href);
    url.searchParams.set('campaignId', next.draft.id);
    window.history.replaceState(null, '', url);
    setSession(next);
  }
  return <CampaignWorkspace key={session.draft.id} initial={session} install={install} />;
}

function CampaignWorkspace({ initial, install }: { initial: Session; install: (session: Session) => void }) {
  const [session, setSession] = useState(initial);
  const [answers, setAnswers] = useState(() => shownAnswers(initial));
  const [step, setStep] = useState(() => Math.min(reviewStep, Math.max(0, initial.draft.step)));
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);
  const [expired, setExpired] = useState(false);
  const sessionEnded = (reason: unknown) => reason instanceof ApiError && (reason.status === 401 || reason.status === 403 || reason.status === 419);
  const actionEnded = (reason: unknown) => reason instanceof ApiError && (reason.status === 401 || reason.status === 419);
  const [showGuide, setShowGuide] = useState(true);
  const [guideLoaded, setGuideLoaded] = useState(false);
  const [approval, setApproval] = useState<Approval>(emptyApprovals);
  const [cap, setCap] = useState('');
  const previousApproval = useRef(emptyApprovals);
  const queue = useRef<Promise<boolean>>(Promise.resolve(true));
  const draftRef = useRef(initial.draft);
  const answerRef = useRef(answers);
  const edit = useRef(0);
  const acknowledged = useRef('');
  const savePending = useRef(0);
  const conflictRef = useRef(false);
  const busyRef = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusAfterStep = useRef(false);
  const draftMode = session.draft.status.toLowerCase() === 'draft';
  const { csrf, companyId, workspaceId, userId, draft: { id } } = session;
  const videoKey = 'ats-guide:' + companyId + ':' + (userId || workspaceId);
  const current = questionAt(step, answers.goal);
  const capCents = approval.paidGeneration && /^\d{1,7}(\.\d{1,2})?$/.test(cap.trim()) ? Math.round(Number(cap) * 100) : 0;

  useEffect(() => {
    try { setShowGuide(localStorage.getItem(videoKey) !== 'off'); } catch { setShowGuide(true); }
    setGuideLoaded(true);
  }, [videoKey]);

  useEffect(() => {
    if (acknowledged.current === id + ':' + step) return;
    acknowledged.current = id + ':' + step;
    const receipt=history.state?.atsReceipt;
    if(receipt)void write('/ack', csrf, { campaignId: id, step, receipt }).catch(() => undefined);
    if (focusAfterStep.current) {
      heading.current?.focus();
      focusAfterStep.current = false;
    }
  }, [csrf, draftMode, id, step]);

  const listClaims = session.campaigns.some(campaign => ['Published','Verified','Not checked'].includes(campaign.status));
  useEffect(() => {
    if (busy) return;
    let alive = true;
    let polling = false;
    const interval = window.setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const next = await getSession(id);
        if (alive) setExpired(false);
        if (alive) {
          if (draftMode) {
            setSession(value => value.draft.id !== next.draft.id ? value :
              value.draft.revision === next.draft.revision && draftRef.current.revision === next.draft.revision &&
              value.draft.status.toLowerCase() === 'draft' && next.draft.status.toLowerCase() === 'draft'
              ? { ...value, heldNotice: next.heldNotice, liveRevision: next.liveRevision, inboundIssue: next.inboundIssue, run: next.run, contactsHeld: next.contactsHeld, mayBeOn: next.mayBeOn, campaigns: next.campaigns } : { ...value, heldNotice: next.heldNotice, inboundIssue: undefined, campaigns: next.campaigns });
          } else { draftRef.current = next.draft; setSession(next); }
        }
      } catch (reason) {
        if (alive) { if (sessionEnded(reason)) setExpired(true); else setError(message(reason)); }
      } finally { polling = false; }
    }, draftMode || ['Verified','Paused','Needs attention'].includes(session.draft.status)?30000:4000);
    return () => { alive = false; window.clearInterval(interval); };
  }, [busy, draftMode, id, session.draft.status, session.run?.status, session.transfer?.state, session.liveRevision, listClaims]);

  const save = useCallback((targetStep: number, options?: { force?: boolean; prune?: boolean }) => {
    const payloadAnswers = options?.prune ? activeAnswers(answerRef.current) : answerRef.current;
    const editNumber = edit.current;
    const job = async () => {
      if (conflictRef.current) return false;
      if (!options?.force && editNumber !== edit.current) return true;
      const previous = draftRef.current;
      if (JSON.stringify(previous.answers) === JSON.stringify(payloadAnswers) && previous.step === targetStep) {
        if (editNumber === edit.current) setDirty(false);
        return true;
      }
      try {
        const { draft } = await write<{ draft: Draft }>('/draft', csrf, {
          campaignId: id, revision: previous.revision, step: targetStep, answers: payloadAnswers,
        }, 'PATCH');
        draftRef.current = draft;
        setSession(value => ({ ...value, draft }));
        if (editNumber === edit.current) setDirty(false);
        setError('');
        return true;
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 409) {
          conflictRef.current = true;
          setConflict(true);
          setError('This draft changed on another device. Your edits are still here.');
        } else if (actionEnded(reason)) setExpired(true);
        else setError(message(reason));
        return false;
      }
    };
    savePending.current += 1;
    setSaving(true);
    queue.current = queue.current.then(job, job).finally(() => {
      savePending.current -= 1;
      if (!savePending.current) setSaving(false);
    });
    return queue.current;
  }, [csrf, id]);

  useEffect(() => {
    if (!dirty || busy || conflict || !draftMode) return;
    const timer = window.setTimeout(() => { void save(step); }, 650);
    return () => window.clearTimeout(timer);
  }, [answers, busy, conflict, dirty, draftMode, save, step]);

  useEffect(() => {
    const probe = () => { if (!busyRef.current) void getSession(id).then(() => setExpired(false)).catch(reason => { if (sessionEnded(reason)) setExpired(true); }); };
    const onVisible = () => { if (document.visibilityState === 'visible') probe(); };
    window.addEventListener('focus', probe);
    document.addEventListener('visibilitychange', onVisible);
    return () => { window.removeEventListener('focus', probe); document.removeEventListener('visibilitychange', onVisible); };
  }, [id]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  function update(patch: Answers) {
    answerRef.current = { ...answerRef.current, ...patch };
    edit.current += 1;
    setAnswers(answerRef.current);
    setDirty(true);
    if (Object.values(previousApproval.current).some(Boolean)) {
      previousApproval.current = emptyApprovals;
      setApproval(emptyApprovals);
      setNotice('Review the new answers and approve the updated plan.');
    }
  }

  function approve(key: keyof Approval, yes: boolean) {
    previousApproval.current = { ...previousApproval.current, [key]: yes };
    setApproval(previousApproval.current);
  }

  async function editAction(action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true); setNotice('');
    if (!conflictRef.current) setError('');
    try { await action(); }
    catch (reason) { if (actionEnded(reason)) setExpired(true); else setError(message(reason)); }
    finally { busyRef.current = false; setBusy(false); }
  }

  function go(target: number, validate = false) {
    void editAction(async () => {
      if (validate) {
        const issue = issueAt(step, answerRef.current, session);
        if (issue) { setError(issue); return; }
        while (target < reviewStep && !issueAt(target, answerRef.current, session)) target += 1;
      }
      if (await save(target, { force: true })) {
        focusAfterStep.current = true;
        setStep(target);
      }
    });
  }

  async function reconcile() {
    await editAction(async () => {
      const localChanged = localChanges(session, draftRef.current, answerRef.current);
      const next = await getSession(id);
      if (next.draft.status.toLowerCase() !== 'draft') {
        setError('This campaign is no longer editable. Keep this tab open to reference your unsaved answers.');
        return;
      }
      draftRef.current = next.draft;
      setSession(next);
      conflictRef.current = false;
      setConflict(false);
      setError('');
      update({ ...shownAnswers(next), ...localChanged });
    });
  }

  async function chooseCampaign(campaignId: string) {
    await editAction(async () => {
      if (draftMode && !await save(step, { force: true })) return;
      const next = await getSession(campaignId);
      install(next);
    });
  }

  async function upload(file: File) {
    let uploaded = false;
    await editAction(async () => {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
        setError('Choose a PNG, JPEG or WebP image up to 10 MiB.');
        return;
      }
      const form = new FormData();
      form.set('campaignId', id); form.set('file', file);
      const asset = await write<{ assetId: string }>('/assets', csrf, form);
      update({ assetId: asset.assetId });
      uploaded = true;
    });
    return uploaded;
  }

  async function uploadArt(file: File, variant: ArtVariant) {
    let uploaded = false;
    await editAction(async () => {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
        setError('Choose a PNG, JPEG or WebP image up to 10 MiB.');
        return;
      }
      const dimensions = await createImageBitmap(file).catch(() => null);
      if (!dimensions) { setError('Choose a readable PNG, JPEG or WebP image.'); return; }
      const matches = dimensions.width === 1080 && dimensions.height === artHeight(variant);
      dimensions.close();
      if (!matches) { setError('Ad ' + variant + ' needs an image exactly 1080 × ' + artHeight(variant) + ' pixels.'); return; }
      const form = new FormData();
      form.set('campaignId', id);
      form.set('file', file);
      form.set('variant', variant);
      const asset = await write<{ assetId: string }>('/assets', csrf, form);
      update({ ['art' + variant]: asset.assetId });
      uploaded = true;
    });
    return uploaded;
  }

  async function build() {
    await editAction(async () => {
      const missing = steps.map((_, i) => issueAt(i, answerRef.current, session)).find(Boolean);
      if (missing) { setError(missing); return; }
      if (!approval.plan || (session.requiresNativeTranslation!==false && !approval.nativeTranslation) || !approval.crmWrites || !approval.publish) {
        setError('Review and approve the campaign actions shown first.');
        return;
      }
      const art = artVariants.map(variant => answerRef.current['art' + variant]).filter(Boolean);
      if (art.length > 0 && (art.length !== 4 || new Set(art).size !== 4)) {
        setError('Supply four distinct ad images or remove the incomplete set.');
        return;
      }
      if (art.length > 0 && (approval.paidGeneration || !approval.suppliedArt)) {
        setError('Approve the four supplied images for the ad kit.');
        return;
      }
      if (approval.paidGeneration && !capCents) { setError('Enter a positive creative spending cap.'); return; }
      if (!await save(reviewStep, { force: true, prune: true })) return;
      const { runId } = await write<{ runId: string }>('/submit', csrf, { campaignId: id, revision: draftRef.current.revision, approvals: { ...approval, nativeTranslation:session.requiresNativeTranslation!==false && approval.nativeTranslation }, capCents });
      const staged = { ...draftRef.current, status: 'Building', runId };
      draftRef.current = staged;
      setSession(value => ({ ...value, draft: staged, run: { id: runId, status: 'Building', stages: {} } }));
      setNotice('Campaign build queued.');
    });
  }

  async function manage(command: Command) {
    await editAction(async () => {
      if (draftMode && !await save(step, { force: true })) return;
      const result = await write<{ campaignId: string }>('/commands', csrf, { campaignId: id, revision: draftRef.current.revision, command });
      const next = await getSession(result.campaignId);
      if (next.draft.id !== id) install(next);
      else {
        draftRef.current = next.draft; setSession(next);
        answerRef.current = shownAnswers(next); setAnswers(answerRef.current); setStep(next.draft.step);
        conflictRef.current = false; setConflict(false); setDirty(false);
        previousApproval.current = emptyApprovals; setApproval(emptyApprovals); setCap('');
      }
    });
  }

  async function transfer() {
    await editAction(async () => {
      const result = await write<{ transferId: string }>('/transfer', csrf, { campaignId: id, revision: draftRef.current.revision });
      const next = await getSession(id);
      draftRef.current = next.draft; setSession(next);
      setNotice('Transfer ' + result.transferId + ' is ready. Download the installation packet to share with your installer.');
    });
  }

  async function decide(action: 'accept' | 'cancel-transfer') {
    const transferId = session.transfer?.id;
    if (!transferId) return;
    await editAction(async () => {
      await write('/' + action, csrf, { campaignId: id, revision: draftRef.current.revision, transferId });
      const next = await getSession(id);
      draftRef.current = next.draft; setSession(next);
      setNotice(action === 'accept' ? 'Reconciled installation accepted.' : 'Transfer canceled. Independent reconciliation is pending.');
    });
  }

  async function importRecord(file: File) {
    await editAction(async () => {
      if (file.size > 64 * 1024) { setError('Choose an installation record under 64 KiB.'); return; }
      const receipt: unknown = await file.text().then(JSON.parse).catch(() => null);
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) { setError('Choose a valid JSON installation record.'); return; }
      await write('/import', csrf, { campaignId: id, revision: draftRef.current.revision, receipt });
      const next = await getSession(id);
      draftRef.current = next.draft; setSession(next);
      setNotice('Installation record received for reconciliation.');
    });
  }

  const review = step === reviewStep;
  const gallery = step === designsAt;
  return <main className={s.shell}>
    <header className={s.header}>
      <div><p className={s.company}>{session.companyName}{session.locationName && session.locationName !== session.companyName ? ' / ' + session.locationName : ''}</p><h1>Ad to Text System</h1></div>
      <div className={s.actions}>
        <Pair key={id} csrf={csrf} id={id} safe={!busy&&!dirty&&!saving&&!conflict} />
        <label className={s.picker}><span className={s.sr}>Campaign</span><select disabled={busy} value={id} onChange={event => void chooseCampaign(event.target.value)}>
          {!session.campaigns.some(campaign => campaign.id === id) && <option value={id}>{answers.offer || 'Current draft'}</option>}
          {session.campaigns.map(campaign => <option key={campaign.id} value={campaign.id}>{campaign.name} · {campaign.status}</option>)}
        </select></label>
        <button type="button" disabled={busy} onClick={() => void manage('new')}>New campaign</button>
      </div>
    </header>
    {notice && <p className={s.note} role="status">{notice}</p>}
    {session.heldNotice && <p className={s.error} role="alert">{session.heldNotice}</p>}
    {error && <div className={s.error} role="alert">{error}{conflict && <button type="button" disabled={busy} onClick={() => void reconcile()}>Apply my changes to the latest draft</button>}</div>}
    {!draftMode && expired && <div className={s.note} role="alert"><p>This page timed out. Your answers are saved.</p><a className={s.button} href={session.commandOrigin ? session.commandOrigin + '/ad-to-text/board' : '/ad-to-text/board'}>Open it again</a></div>}
    {draftMode && session.inboundIssue?.reason === 'stop-not-enforced' && <p className={s.error} role="alert">A customer asked to stop, and the CRM has not confirmed the block. Replies from any outside agent are paused.</p>}
    {draftMode && session.inboundIssue?.reason === 'start-not-released' && <p className={s.error} role="alert">A customer asked to get texts again, but their block could not be fully lifted. Check that contact’s Do Not Disturb setting in your CRM.</p>}
    {draftMode && session.inboundIssue?.reason === 'delivery_readback_missing' && <p className={s.error} role="alert">A text needs review. We couldn’t verify which number received it. Last detected {new Date(session.inboundIssue.observed).toLocaleString()}. Review the conversation in Convert and Flow Go HighLevel before replying.</p>}
    {draftMode && session.run?.issue && <p className={s.error} role="alert">{session.run.issue}</p>}
    {draftMode && session.inboundIssue?.reason === 'stop-unclear' && !session.heldNotice && <p className={s.error} role="alert">A customer’s text may be asking to stop. Your assistant is paused for that person and no automated texts will go to them. Open the conversation in your CRM to read it. Nothing else is needed to keep them safe.</p>}
    {draftMode && session.inboundIssue?.more && <p className={s.error} role="alert">There is also another problem with this campaign’s texts.</p>}
    {draftMode ? <>
      <div className={s.row}>
        <p className={s.muted} aria-live="polite">{saving ? 'Saving…' : dirty ? 'Unsaved changes' : 'Draft saved'}</p>
        <button type="button" role="switch" aria-checked={showGuide} className={s.switch} onClick={() => {
          const enabled = !showGuide; setShowGuide(enabled);
          try { localStorage.setItem(videoKey, enabled ? 'on' : 'off'); } catch { /* Session fallback. */ }
        }}><span className={s.toggle} aria-hidden="true"/>Video guide</button>
      </div>
      <nav className={s.progress} aria-label="Interview steps">
        {steps.map((item, i) => <button type="button" key={item.id} disabled={busy} aria-current={step === i ? 'step' : undefined} aria-label={String(i + 1) + '. ' + item.label}
          title={item.label} data-complete={i < step && !issueAt(i, answers, session)} onClick={() => { if (i !== step) go(i); }} />)}
      </nav>
      <div className={s.interview} data-guide={guideLoaded && showGuide && !gallery} data-gallery={gallery}>
        {guideLoaded && showGuide && <Guide key={current.id} base={session.guideBase} clip={current.id} title={current.title} transcript={current.script} compact={gallery}/>}
        <section className={s.question} aria-labelledby="ats-question">
          <p className={s.step}>Step {step + 1} of {steps.length} · {current.label}</p>
          <h2 id="ats-question" ref={heading} tabIndex={-1}>{current.title}</h2>
          <p className={s.help}>{current.help}</p>
          {current.example && !gallery && <p className={s.example}><strong>Example</strong> {current.example}</p>}
          <fieldset className={s.fields} disabled={busy}>
            {review ? <Review {...{ answers, session, update, approval, approve, cap, setCap, go, uploadArt }} /> : <Fields key={step} {...{ step, answers, session, update, upload, busy }} />}
          </fieldset>
          <div className={s.controls}>
            <button type="button" disabled={!step || busy} onClick={() => go(step - 1)}>Back</button>
            <div className={s.actions}>
              {!expired && <button type="button" disabled={busy} onClick={() => void editAction(async () => { if (await save(step, { force: true })) setNotice('Draft saved.'); })}>Save draft</button>}
              {expired ? <div className={s.note} role="alert"><p>{dirty ? 'This page timed out. Your latest edits are not saved yet — they are still on this screen.' : 'This page timed out. Your answers are saved.'}</p><a className={s.button} href={session.commandOrigin ? session.commandOrigin + '/ad-to-text/board' : '/ad-to-text/board'}>Open it again</a></div>
                : review ? <button type="button" className={s.primary} disabled={busy || conflict} onClick={() => void build()}>Build &amp; Publish</button>
                : <button type="button" className={s.primary} disabled={busy || conflict} onClick={() => go(step + 1, true)}>Continue</button>}
            </div>
          </div>
        </section>
      </div>
      <TransferStatus {...{ session, busy, decide }} />
      {(session.liveRevision || session.contactsHeld || session.mayBeOn) && <button type="button" disabled={busy || conflict} onClick={() => {
        if(window.confirm('Pause the current version? New enrollments stop and active conversations go to a human. Pause separately placed ads yourself. Your draft stays saved.'))
          void manage('pause');
      }}>Pause current version</button>}
      <footer className={s.footer}>
        <a href={API + campaignEndpoint(id) + '/export'} onClick={event => {
          if (!dirty) return;
          event.preventDefault();
          void editAction(async () => { if (await save(step, { force: true })) window.location.assign(API + campaignEndpoint(id) + '/export'); });
        }}>Download Other AI Playbook</a>
        <details><summary>Correct my account details</summary><p>Ask your assistant to update the Convert and Flow Go High Level location or business profile tied to this Command Center.</p></details>
      </footer>
    </> : <Campaign {...{ session, transfer, importRecord, decide, busy }} command={manage} />}
  </main>;
}
