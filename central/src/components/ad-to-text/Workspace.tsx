'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { API, ApiError, campaignEndpoint, getSession, message, safeLink, uploadAsset, write, type Answers, type Draft, type Session } from './api';
import { GUIDE_REFRESH_INTERVAL_MS, GUIDE_REFRESH_MAX_ATTEMPTS, guideRefreshPending, withLateGuideBase } from './guide-refresh';
import { Campaign, TransferStatus, type Command } from './Campaign';
import { Fields, Review, artHeight, artVariants, emptyApprovals, type Approval, type ArtVariant } from './Fields';
import { Pair } from './Pair';
import { inferDesign } from './Designs';
import { Guide } from './Guide';
import { activeAnswers, firstMissing, firstMissingPosition, goalsAt, sameBranch, issueAt, promptCopy, promptIssue, promptsAt, reentryDefault, reviewStep, steps } from './interview';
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

function cursorKey(session: Session) {
  return 'ats.cursor:' + JSON.stringify([session.installationId, session.companyId, session.workspaceId, session.userId, session.draft.id]);
}

function savedCursor(session: Session, step: number, answers: Answers) {
  try {
    const raw = sessionStorage.getItem(cursorKey(session));
    const value = raw && JSON.parse(raw);
    if (value && value.revision === session.draft.revision && value.step === step &&
        sameBranch(step, value.goal, answers.goal) &&
        promptsAt(step, answers).includes(value.key)) return value.key as string;
  } catch { /* The server still has the stage and answers. */ }
  return null;
}

function resumePosition(session: Session, answers: Answers) {
  const step = Math.min(reviewStep, Math.max(0, session.draft.step));
  const key = savedCursor(session, step, answers);
  return key ? { step, key } : firstMissingPosition(step, answers, session);
}

function CampaignWorkspace({ initial, install }: { initial: Session; install: (session: Session) => void }) {
  const [session, setSession] = useState(initial);
  const [answers, setAnswers] = useState(() => shownAnswers(initial));
  const [initialPosition] = useState(() => resumePosition(initial, answers));
  const [step, setStep] = useState(initialPosition.step);
  const [cursor, setCursor] = useState(initialPosition.key);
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
  const trail = useRef<{ step: number; key: string }[]>([]);
  const draftMode = session.draft.status.toLowerCase() === 'draft';
  const { csrf, companyId, workspaceId, userId, draft: { id } } = session;
  const videoKey = 'ats-guide:' + JSON.stringify([session.installationId, companyId, workspaceId, userId]);
  const prompts = promptsAt(step, answers);
  const key = prompts.includes(cursor) ? cursor : prompts[0];
  const position = prompts.indexOf(key);
  const current = promptCopy(step, key, answers);
  const commandCenter = safeLink(session.commandOrigin);
  const storageKey = cursorKey(session);

  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ step, key, goal: answers.goal, revision: session.draft.revision }));
    } catch { /* The server still has the stage and answers. */ }
  }, [storageKey, step, key, answers.goal, session.draft.revision]);
  const capCents = approval.paidGeneration && /^\d{1,7}(\.\d{1,2})?$/.test(cap.trim()) ? Math.round(Number(cap) * 100) : 0;

  useEffect(() => {
    try { setShowGuide(localStorage.getItem(videoKey) !== 'off'); } catch { setShowGuide(true); }
    setGuideLoaded(true);
  }, [videoKey]);

  // The launch receipt binds the saved step. Resume can display a later unanswered prompt.
  const savedStep = session.draft.step;
  useEffect(() => {
    if (acknowledged.current === id + ':' + savedStep) return;
    acknowledged.current = id + ':' + savedStep;
    const receipt=history.state?.atsReceipt;
    if(receipt)void write('/ack', csrf, { campaignId: id, step: savedStep, receipt }).catch(() => undefined);
  }, [csrf, id, savedStep]);

  useEffect(() => {
    if (focusAfterStep.current) {
      heading.current?.focus();
      focusAfterStep.current = false;
    }
  }, [step, key]);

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
            return;
          }
          if (!draftMode) {
            draftRef.current = next.draft;
            answerRef.current = shownAnswers(next);
            setAnswers(answerRef.current);
            if (next.draft.status.toLowerCase() === 'draft') {
              trail.current = [];
              const resumed = resumePosition(next, answerRef.current);
              setStep(resumed.step);
              setCursor(resumed.key);
              previousApproval.current = emptyApprovals;
              setApproval(emptyApprovals);
              setCap('');
            }
          }
          setSession(next);
        }
      } catch (reason) {
        if (alive) { if (sessionEnded(reason)) setExpired(true); else setError(message(reason)); }
      } finally { polling = false; }
    }, draftMode || ['Verified','Paused','Needs attention'].includes(session.draft.status)?30000:4000);
    return () => { alive = false; window.clearInterval(interval); };
  }, [busy, draftMode, id, session.draft.status, session.run?.status, session.transfer?.state, session.liveRevision, listClaims]);

  // Owner-only guide access can be granted after this draft tab mounted. The normal
  // draft poll stays off; while this draft has no guide, re-read only the session
  // (same draft + same revision), never the draft, and stop once enabled. Do not
  // check a hidden tab, and stop after a bounded number of checks (about 10 min).
  useEffect(() => {
    if (!guideRefreshPending(session, draftMode)) return;
    let alive = true;
    let checking = false;
    let checks = 0;
    const refreshGuide = async () => {
      if (!alive || checking || checks >= GUIDE_REFRESH_MAX_ATTEMPTS || document.visibilityState !== 'visible') return;
      checking = true;
      checks += 1;
      try {
        const next = await getSession(id);
        if (alive) setSession(value => withLateGuideBase(value, next, id, draftRef.current.revision));
      } catch { /* The ordinary session path remains authoritative. */ }
      finally { checking = false; }
    };
    const onVisibility = () => { if (document.visibilityState === 'visible') void refreshGuide(); };
    document.addEventListener('visibilitychange', onVisibility);
    const timer = window.setInterval(() => {
      if (checks >= GUIDE_REFRESH_MAX_ATTEMPTS) { window.clearInterval(timer); return; }
      void refreshGuide();
    }, GUIDE_REFRESH_INTERVAL_MS);
    return () => { alive = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisibility); };
  }, [draftMode, id, session.guideBase]);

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
    setError(conflictRef.current ? 'This draft changed on another device. Your edits are still here.' : '');
    const goalChanged = Object.prototype.hasOwnProperty.call(patch, 'goal') && patch.goal !== answerRef.current.goal;
    const next = { ...answerRef.current, ...patch };
    if (goalChanged) {
      // A goal change replaces the destination branch; old branch prompts must
      // not return through Back or a stale saved cursor.
      trail.current = trail.current.filter(entry => sameBranch(entry.step, answerRef.current.goal, next.goal));
      if (step === goalsAt) setCursor(promptsAt(step, next)[0]);
    }
    answerRef.current = next;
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

  function go(target: number, field?: string, backwards = false) {
    const targetKey = field || firstMissing(target, answers, session) || promptsAt(target, answers)[0];
    if (target === step && targetKey === key) return;
    void editAction(async () => {
      if (await save(target, { force: true })) {
        if (backwards) trail.current.pop();
        else trail.current.push({ step, key });
        focusAfterStep.current = true;
        setStep(target);
        setCursor(targetKey);
      }
    });
  }

  function advance() {
    if (conflictRef.current) return;
    const issue = promptIssue(step, key, answers, session);
    if (issue) { setError(issue); return; }
    // Optional exclusions are valid when blank, so the missing-field scan would skip them.
    if (key === 'qualifyPositiveValues' && !answers.qualifyDisqualifyingValues?.trim()) return go(step, 'qualifyDisqualifyingValues');
    if (key === 'backupOwner' && !answers.helpContact?.trim()) return go(step, 'helpContact');
    if (key === 'helpContact' && !answers.handoverLanguages?.trim()) return go(step, 'handoverLanguages');
    // A newly chosen design deserves a preview even when all defaults are valid.
    if (key === 'style' && answers.style === 'custom') return go(step, 'customEditor');
    if (key === 'style' && answers.style === '7') return go(step, 'assetId');
    for (let target = step; target < reviewStep; target++) {
      const fields = promptsAt(target, answers);
      const rest = target === step ? fields.slice(position + 1) : fields;
      const next = rest.find(name => promptIssue(target, name, answers, session));
      if (next) return go(target, next);
    }
    go(reviewStep);
  }

  function back() {
    // Return to the question actually visited, skipping prefilled answers.
    while (trail.current.length) {
      const last = trail.current[trail.current.length - 1];
      if (promptsAt(last.step, answers).includes(last.key) && (last.step !== step || last.key !== key)) {
        return go(last.step, last.key, true);
      }
      trail.current.pop();
    }
    if (position > 0) return go(step, prompts[position - 1], true);
    if (step > 0) {
      const previous = promptsAt(step - 1, answers);
      go(step - 1, previous[previous.length - 1], true);
    }
  }

  function leave(signOut: boolean) {
    if (!commandCenter) return;
    void editAction(async () => {
      if (draftMode && (dirty || saving) && !await save(step, { force: true })) return;
      if (signOut) {
        await write('/logout', csrf, {});
        sessionStorage.removeItem('ats.workspace');
        sessionStorage.removeItem('ats.installation');
        sessionStorage.removeItem(storageKey);
      }
      window.location.replace(commandCenter);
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
      answerRef.current = shownAnswers(next);
      update(localChanged);
    });
  }

  async function chooseCampaign(campaignId: string) {
    await editAction(async () => {
      if (draftMode && !await save(step, { force: true })) return;
      const next = await getSession(campaignId);
      install(next);
    });
  }

  async function upload(file: File, purpose: 'photo' | 'mockup') {
    await editAction(async () => {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
        setError('Choose a PNG, JPEG or WebP image up to 10 MiB.');
        return;
      }
      const asset = await uploadAsset(file, id, csrf, undefined, purpose);
      // Commit both fields as one draft change so a private mockup cannot
      // become the photo of a previously selected layout during autosave.
      if (purpose === 'mockup') {
        const settings = await inferDesign(file);
        update({ ...settings, style: 'custom', assetId: asset.assetId });
      } else {
        update({ assetId: asset.assetId });
      }
    });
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
      const asset = await uploadAsset(file, id, csrf, variant);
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
      if (approval.paidGeneration && (!capCents || capCents > 10000000)) { setError('Enter a creative spending cap between $0.01 and $100,000.'); return; }
      if (!await save(reviewStep, { force: true, prune: true })) return;
      const { runId } = await write<{ runId: string }>('/submit', csrf, { campaignId: id, revision: draftRef.current.revision, approvals: { ...approval, nativeTranslation:session.requiresNativeTranslation!==false && approval.nativeTranslation }, capCents });
      const staged = { ...draftRef.current, status: 'Building', runId };
      previousApproval.current = emptyApprovals;
      setApproval(emptyApprovals);
      setCap('');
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
        answerRef.current = shownAnswers(next); setAnswers(answerRef.current);
        trail.current = [];
        const resumed = resumePosition(next, answerRef.current);
        setStep(resumed.step);
        setCursor(resumed.key);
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
  const gallery = key === 'style' || key === 'customEditor';
  const hasMedia = session.guideBase === API + '/guides';
  const videoEnabled = guideLoaded && showGuide && hasMedia;
  return <main className={s.shell}>
    <nav className={s.portal} aria-label="Ad to Text">
      <strong><span aria-hidden="true">A</span>Ad to Text</strong>
      {commandCenter && <div className={s.actions}>
        <a href={commandCenter} rel="noreferrer" onClick={event => { event.preventDefault(); leave(false); }}>← Command Center</a>
        <button type="button" disabled={busy} onClick={() => leave(true)}>Sign out &amp; return</button>
      </div>}
    </nav>
    <header className={s.header}>
      <div>
        <p className={s.company}>{session.companyName}{session.locationName && session.locationName !== session.companyName ? ' / ' + session.locationName : ''}</p>
        <h1>Ad to Text System</h1>
        {session.lines.includes(answers.line) && <p className={s.line}>Receiving number <bdi>{answers.line}</bdi></p>}
      </div>
      <div className={s.actions}>
        <Pair key={JSON.stringify([session.installationId, id])} installationId={session.installationId} csrf={csrf} id={id}
          safe={!busy && !dirty && !saving && !conflict && !Object.values(approval).some(Boolean)} />
        <label className={s.picker}><span className={s.sr}>Campaign</span><select disabled={busy} value={id} onChange={event => void chooseCampaign(event.target.value)}>
          {!session.campaigns.some(campaign => campaign.id === id) && <option value={id}>{answers.offer || 'Current draft'}</option>}
          {session.campaigns.map(campaign => <option key={campaign.id} value={campaign.id}>{campaign.name} · {campaign.status}</option>)}
        </select></label>
        <button type="button" disabled={busy} onClick={() => void manage('new')}>New campaign</button>
      </div>
    </header>
    {notice && <p className={s.note} role="status">{notice}</p>}
    {session.heldNotice && <p className={s.error} role="alert">{session.heldNotice}</p>}
    {error && !draftMode && <div className={s.error} role="alert">{error}</div>}
    {!draftMode && expired && <div className={s.note} role="alert"><p>This page timed out. Your answers are saved.</p><a className={s.button} href={session.commandOrigin ? session.commandOrigin + '/ad-to-text/board' : '/ad-to-text/board'}>Open it again</a></div>}
    {draftMode && session.inboundIssue?.reason === 'delivery_readback_missing' && <p className={s.error} role="alert">A text needs review. We couldn’t verify which number received it. Last detected {new Date(session.inboundIssue.observed).toLocaleString()}. Review the conversation in Convert and Flow Go HighLevel before replying.</p>}
    {draftMode && session.run?.issue && <p className={s.error} role="alert">{session.run.issue}</p>}
    {draftMode && session.inboundIssue?.reason === 'stop-unclear' && !session.heldNotice && <p className={s.error} role="alert">A customer’s text may be asking to stop. Your assistant is paused for that person and no automated texts will go to them. Open the conversation in your CRM to read it. Nothing else is needed to keep them safe.</p>}
    {draftMode && session.inboundIssue?.reason === 'stop-not-enforced' && <p className={s.error} role="alert">A customer asked to stop, and the CRM has not confirmed the block. Replies from any outside agent are paused.</p>}
    {draftMode && session.inboundIssue?.reason === 'start-not-released' && <p className={s.error} role="alert">A customer asked to get texts again, but their block could not be fully lifted. Check that contact’s Do Not Disturb setting in your CRM.</p>}
    {draftMode && session.inboundIssue?.more && <p className={s.error} role="alert">There is also another problem with this campaign’s texts.</p>}
    {draftMode ? <>
      <div className={s.row}>
        <p className={s.muted} aria-live="polite">{saving ? 'Saving…' : dirty ? 'Unsaved changes' : 'Draft saved'}</p>
        {hasMedia && guideLoaded && <button type="button" role="switch" aria-checked={showGuide} className={s.switch}
          onMouseDown={event => {
            if (document.activeElement?.matches('input,textarea')) event.preventDefault();
          }} onClick={() => {
          const enabled = !showGuide; setShowGuide(enabled);
          try { localStorage.setItem(videoKey, enabled ? 'on' : 'off'); } catch { /* Session fallback. */ }
        }}><span className={s.toggle} aria-hidden="true"/>Video guide</button>}
      </div>
      <nav className={s.progress} aria-label="Interview steps">
        {steps.map((item, i) => <button type="button" key={item.id} disabled={busy} aria-current={step === i ? 'step' : undefined} aria-label={String(i + 1) + '. ' + item.label}
          title={item.label} data-complete={i < step && !issueAt(i, answers, session)} onClick={() => { if (i !== step) go(i); }} />)}
      </nav>
      <div className={s.interview} data-guide={videoEnabled && !gallery} data-gallery={gallery}>
        {videoEnabled && <Guide key={current.id} base={session.guideBase} clip={current.id} title={current.title} transcript={current.script} compact={gallery}/>}
        <section className={s.question} aria-labelledby="ats-question">
          <p className={s.step}>Step {step + 1} of {steps.length} · {current.label}</p>
          {prompts.length > 1 && <label className={s.followup}>
            <span>Question {position + 1} of {prompts.length}</span>
            <select value="" disabled={busy} onChange={event => go(step, event.target.value)} aria-label={'Edit ' + current.label + ' answers'}>
              <option disabled value="">Edit an answer</option>
              {prompts.map((name, i) => <option key={name} value={name}>{i + 1}. {promptCopy(step, name, answers).title}</option>)}
            </select>
          </label>}
          <h2 id="ats-question" ref={heading} tabIndex={-1}>{current.title}</h2>
          <p className={s.help}>{current.help}</p>
          {current.example && !gallery && <p className={s.example}><strong>Example</strong> {current.example}</p>}
          {guideLoaded && !videoEnabled && <details className={s.transcript} key={current.id}>
            <summary>Read the full guide</summary><p>{current.script}</p>
          </details>}
          <fieldset className={s.fields} disabled={busy}>
            {review ? <Review {...{ answers, session, update, approval, approve, cap, setCap, go, uploadArt }} /> : <Fields key={key} prompt={key} {...{ step, answers, session, update, upload, busy }} />}
          </fieldset>
          {error && <div className={s.error} role="alert">{error}{conflict && <button type="button" disabled={busy} onClick={() => void reconcile()}>Apply my changes to the latest draft</button>}</div>}
          <div className={s.controls}>
            <button type="button" disabled={(!position && !step && !trail.current.length) || busy} onClick={back}>Back</button>
            <div className={s.actions}>
              {!expired && <button type="button" disabled={busy} onClick={() => void editAction(async () => { if (await save(step, { force: true })) setNotice('Draft saved.'); })}>Save draft</button>}
              {expired ? <div className={s.note} role="alert"><p>{dirty ? 'This page timed out. Your latest edits are not saved yet — they are still on this screen.' : 'This page timed out. Your answers are saved.'}</p><a className={s.button} href={session.commandOrigin ? session.commandOrigin + '/ad-to-text/board' : '/ad-to-text/board'}>Open it again</a></div>
                : review ? <button type="button" className={s.primary} disabled={busy || conflict} onClick={() => void build()}>Build &amp; Publish</button>
                : <button type="button" className={s.primary} disabled={busy || conflict} onClick={advance}>Continue</button>}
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
