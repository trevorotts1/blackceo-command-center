'use client';

import { useEffect, useRef, useState } from 'react';
import { API, campaignEndpoint, message, notCheckedNote, request, safeLink, type Counts, type Results, type Session } from './api';
import { Dialog } from './Designs';
import s from './workspace.module.css';

export const commandDetails = {
  new: ['New campaign', 'Start a fresh campaign draft.'],
  edit: ['Edit campaign', 'Make a new draft using this campaign’s saved settings.'],
  duplicate: ['Duplicate campaign', 'Copy the offer and design into a new draft with its own Priority Code.'],
  pause: ['Pause campaign', 'Stop new enrollments and send active conversations to the human owner.'],
  resume: ['Resume campaign', 'Reconcile the last approved revision and reopen eligible enrollment.'],
  archive: ['Archive campaign', 'Pause the campaign and retain its history and results.'],
  restore: ['Restore campaign', 'Return this campaign to a paused state.'],
  rollback: ['Roll back campaign', 'Restore the previous verified revision and keep it paused. Review it before choosing Resume.'],
  retry: ['Retry build', 'Resume the existing run from its saved progress.'],
} as const;
export type Command = keyof typeof commandDetails;

const stages: [string, string][] = [
  ['page', 'Mobile page'], ['agent', 'Conversation responder'], ['workflow', 'Campaign workflow'],
  ['tracking', 'Tracking'], ['creative', 'Four-ad kit'], ['review', 'Campaign review'], ['delivery', 'Delivery'],
];
const stageNames: Record<string, string> = { waiting: 'Waiting', running: 'In progress', blocked: 'Blocked', review: 'In review', done: 'Complete' };

type ResultColumn = [keyof Counts, string];
const trafficColumns: ResultColumn[] = [
  ['pageViews','Page views'], ['registeredVisits','Registered visits'], ['taps','Text button taps'],
  ['texts','Matched inbound texts'], ['leads','Unique leads'], ['followUps','Follow-up texts'],
  ['unverified','Unverified texts'], ['inboundReview','Texts in review'],
];
const outcomeColumns: ResultColumn[] = [
  ['qualified', 'Qualified'], ['assisted', 'Sales assistance'], ['bookings', 'Bookings'],
  ['sales', 'Paid sales'], ['refunds', 'Refunds'], ['handoffs', 'Handoffs'],
];
const outcomeOptions = [
  ['qualified','Qualified'], ['assisted','Sales assistance'], ['appointment-pending','Appointment pending'],
  ['booked','Booked'], ['rescheduled','Rescheduled'], ['canceled','Canceled'], ['attended','Attended'],
  ['no-show','No-show'], ['paid','Paid'], ['refunded','Refunded'], ['handoff','Handoff pending'],
  ['handoff-accepted','Handoff accepted'], ['handoff-resolved','Handoff resolved'],
];
const reviewReasons: Record<string,string> = {
  'unmatched-conversation':'Outcome has no matching campaign conversation',
  'conflicting-object':'Provider record belongs to a different campaign or contact',
  'payment-pending':'Refund is waiting for the original payment record',
};
const pageMetrics: (keyof Counts)[] = ['pageViews','registeredVisits','taps'];

function creativeName(value: string): string {
  return value === 'U' ? 'Unknown creative' : 'Ad ' + value;
}

function reportDate(value: string, timeZone: string): string {
  return new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short',timeZone}).format(new Date(value));
}

function moneyValue(minor: number, currency: string): string {
  const format = new Intl.NumberFormat(undefined,{style:'currency',currency,currencyDisplay:'code'});
  const places = format.resolvedOptions().maximumFractionDigits ?? 2;
  return format.format(minor / 10 ** places);
}

function ResultTable({ title, columns, data }: { title: string; columns: ResultColumn[]; data: Results }) {
  function show(counts: Counts, key: keyof Counts) {
    return !data.trafficObserved && pageMetrics.includes(key) ? '—' : counts[key];
  }
  return <div className={s.tableScroll} tabIndex={0} aria-label={title + ', scroll for more columns'}>
    <table className={s.table}>
      <caption>{title}</caption>
      <thead><tr><th scope="col">Creative</th>{columns.map(([key, name]) => <th scope="col" key={key}>{name}</th>)}</tr></thead>
      <tbody>{data.rows.map(row => <tr key={row.variant}><th scope="row">{creativeName(row.variant)}</th>{columns.map(([key]) => <td key={key}>{show(row,key)}</td>)}</tr>)}</tbody>
      <tfoot><tr><th scope="row">Total in view</th>{columns.map(([key]) => <td key={key}>{show(data.totals,key)}</td>)}</tr></tfoot>
    </table>
  </div>;
}

function ResultsView({ id }: { id: string }) {
  const [data, setData] = useState<Results>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [variant, setVariant] = useState('');
  const [revision, setRevision] = useState('');
  const [revisions, setRevisions] = useState<number[]>([]);
  const [outcome, setOutcome] = useState('');
  const [pilot, setPilot] = useState(false);
  const [query, setQuery] = useState({ params: '' });
  const requestSeq = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const seq = ++requestSeq.current;
    let active = true;
    request<Results>(campaignEndpoint(id) + '/results' + query.params,{signal:controller.signal})
      .then(result => {
        if (active && requestSeq.current === seq) {
          setData(result);
          setRevisions(result.revisions);
        }
      })
      .catch(err => {
        if (!active || requestSeq.current !== seq) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(message(err));
      })
      .finally(() => { if (active && requestSeq.current === seq) setLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [id, query]);
  function clearFilters() {
    requestSeq.current += 1;
    setFrom(''); setTo(''); setVariant(''); setRevision(''); setRevisions([]); setOutcome(''); setPilot(false);
    setError(''); setData(undefined); setLoading(true); setQuery({ params: '' });
  }
  function refreshResults() {
    requestSeq.current += 1;
    setError(''); setData(undefined); setLoading(true); setQuery({ params: query.params });
  }
  return <section className={s.panel} aria-label="Campaign results">
    <div className={s.row}>
      <h2>Campaign results</h2>
      {data && <p className={s.muted}>{data.lastSync
        ? 'Last provider sync ' + reportDate(data.lastSync,data.timeZone)
        : 'Provider sync unconfirmed'}</p>}
    </div>
    <form className={s.filters} onSubmit={event => {
      event.preventDefault();
      if (from && to && from > to) { setError('Choose an end date on or after the start date.'); return; }
      const params = new URLSearchParams();
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      if (variant) params.set('variant', variant);
      if (revision) params.set('revision',revision);
      if (outcome) params.set('outcome',outcome);
      if (pilot) params.set('pilot','1');
      requestSeq.current += 1;
      setError(''); setLoading(true); setData(undefined); setQuery({ params: params.size ? '?' + params.toString() : '' });
    }}>
      <label className={s.field}>From<input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
      <label className={s.field}>To<input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
      <label className={s.field}>Creative<select value={variant} onChange={e => setVariant(e.target.value)}>
        <option value="">All creatives</option>{['A', 'B', 'C', 'D', 'U'].map(value => <option key={value} value={value}>{creativeName(value)}</option>)}
      </select></label>
      <label className={s.field}>Revision<select value={revision} onChange={e => setRevision(e.target.value)}>
        <option value="">All revisions</option>{revisions.map(value => <option key={value} value={value}>Revision {value}</option>)}
      </select></label>
      <label className={s.field}>Outcome status<select value={outcome} onChange={e => setOutcome(e.target.value)}>
        <option value="">All outcomes</option>{outcomeOptions.map(([value,label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label className={s.field}>Traffic type<select value={pilot?'pilot':'production'} onChange={e => setPilot(e.target.value==='pilot')}>
        <option value="production">Production</option><option value="pilot">Pilot</option>
      </select></label>
      <button type="submit">Apply filters</button>
      <button type="button" onClick={clearFilters}>Clear filters</button>
      <button type="button" onClick={refreshResults}>Refresh results</button>
    </form>
    {error && <p role="alert" className={s.error}>{error}</p>}
    {loading && <p role="status">Loading results…</p>}
    {data && <>
      <p className={s.muted}>{data.pilot?'Pilot':'Production'} · Dates in {data.timeZone}
        {data.lastEventReceived && ' · Latest event received ' + reportDate(data.lastEventReceived,data.timeZone)}</p>
      <ResultTable title="Traffic and texts" columns={trafficColumns} data={data} />
      <p className={s.muted}>{data.trafficObserved
        ? 'Unique leads are deduplicated across creatives. A registered visit or tap alone does not count as a lead.'
        : 'Page tracking has no observations for this traffic type. Matching inbound texts are counted separately.'}</p>
      <ResultTable title="Confirmed outcomes" columns={outcomeColumns} data={data} />
      <details>
        <summary>Appointment and handoff status</summary>
        <div className={s.tableScroll} tabIndex={0} aria-label="Appointment and handoff status totals">
          <table className={s.table}>
            <thead><tr><th scope="col">Status</th><th scope="col">Total in view</th></tr></thead>
            <tbody>{([
              ['pendingAppointments','Appointment pending'],['rescheduled','Rescheduled'],['canceled','Canceled'],
              ['attended','Attended'],['noShows','No-show'],['pendingHandoffs','Handoff pending'],
              ['acceptedHandoffs','Handoff accepted'],['resolvedHandoffs','Handoff resolved'],
            ] as ResultColumn[]).map(([key,label]) => <tr key={key}><th scope="row">{label}</th><td>{data.totals[key]}</td></tr>)}</tbody>
          </table>
        </div>
        {data.handoffOwner && <p>Handoff owner {data.handoffOwner}</p>}
      </details>
      {data.money.length > 0 && <div className={s.tableScroll} tabIndex={0} aria-label="Revenue by currency">
        <table className={s.table}>
          <caption>Revenue by currency</caption>
          <thead><tr><th scope="col">Currency</th><th scope="col">Gross sales</th><th scope="col">Refunds</th><th scope="col">Net</th></tr></thead>
          <tbody>{data.money.map(row => <tr key={row.currency}>
            <th scope="row">{row.currency}</th>
            <td>{moneyValue(row.grossMinor,row.currency)}</td><td>{moneyValue(row.refundsMinor,row.currency)}</td><td>{moneyValue(row.netMinor,row.currency)}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      {data.review.length > 0 && <div className={s.note}>
        <h3>Outcomes awaiting reconciliation</h3>
        <ul>{data.review.map(row => <li key={row.reason}>{reviewReasons[row.reason] || 'Provider evidence needs review'} · {row.count}</li>)}</ul>
      </div>}
      {data.sources.length > 0 && <details>
        <summary>Provider sync status</summary>
        <ul>{data.sources.map((source, index) => <li key={source.provider}>
          {source.provider.toLowerCase() === 'ghl' ? 'Convert and Flow Go High Level' : 'Connected source ' + (index + 1)} · {source.state==='ok'?'Current':source.state==='stale'?'Stale':'Blocked'}
          {source.observedAt && ' · ' + reportDate(source.observedAt,data.timeZone)}
        </li>)}</ul>
      </details>}
    </>}
  </section>;
}

export function TransferStatus({ session, busy, decide }: {
  session: Session; busy: boolean; decide: (action: 'accept' | 'cancel-transfer') => Promise<void>;
}) {
  const transfer = session.transfer;
  const [action, setAction] = useState<'accept' | 'cancel-transfer'>();
  if (!transfer) return null;
  const state = transfer.state === 'open' ? 'Installation transferred' : transfer.state === 'reconcile' ? 'Reconciliation pending' : 'Reconciliation reviewed';
  return <section className={s.note} aria-label="Installation transfer">
    <h3>{state}</h3>
    {transfer.summary && <p>{transfer.summary}</p>}
    <div className={s.actions}>
      {transfer.state === 'reviewed' && <button type="button" disabled={busy} onClick={() => setAction('accept')}>Accept reconciled installation</button>}
      {transfer.state !== 'reviewed' && <button type="button" disabled={busy} onClick={() => setAction('cancel-transfer')}>Cancel transfer</button>}
    </div>
    {action && <Dialog title={action === 'accept' ? 'Accept reconciled installation' : 'Cancel transfer'} close={() => setAction(undefined)}>
      <p>{action === 'accept' ? 'For a returned installation, allow one hour to confirm the reviewed settings and reopen enrollment on Retry. No new advertising purchase is authorized. A canceled transfer only restores access.' : 'End the transfer and send the installation for independent reconciliation before restoring writer access.'}</p>
      <button className={s.primary} type="button" disabled={busy} onClick={async () => { await decide(action); setAction(undefined); }}>Confirm</button>
    </Dialog>}
  </section>;
}

export function Campaign({ session, command, transfer, importRecord, decide, busy }: {
  session: Session; command: (value: Command) => Promise<void>; transfer: () => Promise<void>;
  importRecord: (file: File) => Promise<void>; decide: (action: 'accept' | 'cancel-transfer') => Promise<void>; busy: boolean;
}) {
  const [confirm, setConfirm] = useState<Command | 'transfer' | 'import'>();
  const [record, setRecord] = useState<File>();
  const [copied, setCopied] = useState('');
  const { draft, run } = session;
  const status = run?.status || draft.status;
  const normalized = status.toLowerCase();
  const isVerified = normalized === 'verified';
  const kit = isVerified ? run?.kit || [] : [];
  const kitReady = kit.length === 4 && ['A', 'B', 'C', 'D'].every(variant => kit.some(item => item.variant === variant && safeLink(item.url) && safeLink(item.imageUrl, true) && item.headline && item.body));
  const active = ['building', 'testing'].includes(normalized);
  const commands: Command[] = normalized === 'archived' ? ['restore', 'duplicate', ...(session.mayBeOn ? ['pause' as const] : [])]
    : normalized === 'paused' ? ['resume', 'archive', 'edit', 'duplicate', 'rollback', ...(session.mayBeOn ? ['pause' as const] : [])]
    : normalized === 'built' ? ['retry','edit','duplicate', ...(session.mayBeOn || session.notChecked || session.liveRevision || session.contactsHeld ? ['pause' as const] : [])]
    : active ? ['pause', 'duplicate']
    : normalized === 'needs attention' ? ['retry', 'pause', 'edit', 'duplicate', 'archive']
    : ['edit', 'duplicate', 'pause', 'archive'];
  const boardUrl = safeLink(session.boardUrl);
  const board = boardUrl && new URL(boardUrl).origin === session.commandOrigin ? boardUrl : undefined;
  const copy = async (id: string, value: string) => {
    try { await navigator.clipboard.writeText(value); setCopied(id); }
    catch { setCopied('Copy unavailable. Select the text to copy it.'); }
  };
  async function runAction() {
    const action = confirm;
    if (action === 'import' && record) await importRecord(record);
    else if (action === 'transfer') await transfer();
    else if (action && action !== 'import') await command(action);
    setConfirm(undefined);
  }
  return <div className={s.dashboard}>
    <section className={s.panel} aria-label="Current build">
      <div className={s.row}><h2>{draft.answers.offer || 'Campaign'}</h2><span className={s.status} role="status">{session.notChecked ? 'Not checked' : status}</span></div>
      {run?.id && <p className={s.muted}>Run {run.id} · Revision {draft.revision}</p>}
      {!isVerified && ['published', 'testing'].includes(normalized) && <p className={s.note}>Verification is pending. Distribution links become available after the campaign and advertising kit are ready.</p>}
      {['published','verified'].includes(normalized) && <p className={s.muted}>To restore a prior verified version, pause this campaign first.</p>}
      {session.notChecked && <p className={s.note}>{notCheckedNote(session.lastChecked)}</p>}
      {run?.issue && <p className={s.error} role="alert">{run.issue}</p>}
      {session.inboundIssue?.reason === 'delivery_readback_missing' && <p className={s.error} role="alert">A text needs review. We couldn’t verify which number received it. Last detected {new Date(session.inboundIssue.observed).toLocaleString()}. Review the conversation in Convert and Flow Go High Level before replying.</p>}
      {session.inboundIssue?.reason === 'stop-unclear' && !session.heldNotice && <p className={s.error} role="alert">A customer’s text may be asking to stop. Your assistant is paused for that person and no automated texts will go to them. Open the conversation in your CRM to read it. Nothing else is needed to keep them safe.</p>}
      {session.inboundIssue?.reason === 'stop-not-enforced' && <p className={s.error} role="alert">A customer asked to stop, and the CRM has not confirmed the block. Replies from any outside agent are paused.</p>}
      {session.inboundIssue?.reason === 'start-not-released' && <p className={s.error} role="alert">A customer asked to get texts again, but their block could not be fully lifted. Check that contact’s Do Not Disturb setting in your CRM.</p>}
      {session.inboundIssue?.more && <p className={s.error} role="alert">There is also another problem with this campaign’s texts.</p>}
      {run && <ol className={s.stageList}>{stages.map(([key, label]) => <li key={key}>
        <span className={s.stageDot} data-state={run.stages[key] || 'waiting'}/><strong>{label}</strong>
        <span>{stageNames[run.stages[key]] || 'Waiting'}</span>
      </li>)}</ol>}
      <div className={s.actions}>
        {board && <a className={s.button} href={board} rel="noreferrer">Open Kanban</a>}
        <a className={s.button} href={API + campaignEndpoint(draft.id) + '/export'}>Download instructions</a>
        {commands.map(value => <button key={value} type="button" disabled={busy} onClick={() => setConfirm(value)}>{commandDetails[value][0]}</button>)}
        {session.requiresNativeTranslation!==false && <>
          <button type="button" disabled={busy || active || Boolean(session.transfer)} onClick={() => setConfirm('transfer')}>Transfer installation</button>
          <button type="button" disabled={busy} onClick={() => { setRecord(undefined); setConfirm('import'); }}>Import installation record</button>
        </>}
      </div>
    </section>
    {!!session.handoffs?.length && <section className={s.panel}>
      <h2>People waiting for help</h2>
      <ul>{session.handoffs.map(h=><li key={h.id}><strong>{h.assignee}</strong> · {h.overdue?'Backup needed':h.state==='accepted'?'Accepted':'Waiting'} · {new Date(h.due).toLocaleString()}</li>)}</ul>
      <p>Open the conversation in Convert and Flow Go High Level. Only a recorded release can return it to the assistant.</p>
    </section>}
    <TransferStatus {...{ session, busy, decide }} />
    {kitReady && <section className={s.panel}>
      <h2>Advertising kit</h2>
      <div className={s.kit}>{kit.map(ad => <article key={ad.variant}>
        <img src={safeLink(ad.imageUrl, true)} alt={'Ad ' + ad.variant} />
        <p className={s.muted}>Ad {ad.variant} · {ad.width} × {ad.height}</p>
        <h3>{ad.headline}</h3><p className={s.preserve}>{ad.body}</p>
        <div className={s.actions}>
          <button type="button" onClick={() => void copy(ad.variant + ' copy', ad.headline + '\n\n' + ad.body)}>Copy ad text</button>
          <button type="button" onClick={() => void copy(ad.variant + ' link', ad.url)}>Copy tracked link</button>
          <a className={s.button} href={safeLink(ad.imageUrl, true)} download>Download image</a>
          <a className={s.button} href={safeLink(ad.url)} target="_blank" rel="noreferrer">Open page</a>
        </div>
      </article>)}</div>
      <p className={s.muted} role="status">{copied.startsWith('Copy unavailable') ? copied : copied && 'Copied ad ' + copied + '.'}</p>
    </section>}
    <ResultsView key={draft.id} id={draft.id} />
    {confirm && <Dialog title={confirm === 'transfer' ? 'Transfer installation' : confirm === 'import' ? 'Import installation record' : commandDetails[confirm][0]} close={() => { if (!busy) setConfirm(undefined); }}>
      <p>{confirm === 'transfer' ? 'Suspend installation writes for this revision and create a transfer packet for the authorized installer.' : confirm === 'import' ? 'Submit the returned record for reconciliation against this campaign.' : commandDetails[confirm][1]}</p>
      {confirm === 'import' && <label className={s.field}>Installation record (.json)<input type="file" accept=".json,application/json" onChange={e => setRecord(e.target.files?.[0])} /></label>}
      <div className={s.actions}><button type="button" disabled={busy || (confirm === 'import' && !record)} className={s.primary} onClick={() => void runAction()}>{busy ? 'Working…' : 'Confirm'}</button></div>
    </Dialog>}
  </div>;
}
