'use client';

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { API, message, type Answers } from './api';
import { customDesign, customLimits, customOptions } from './interview';
import s from './workspace.module.css';

export const designs = [
  ['Bold question', '#171827', '#fafaf7', '#d8fb63', '#172019'],
  ['Clean offer', '#f6f3ed', '#163934', '#174b42', '#fff'],
  ['Meet the expert', '#fff9f0', '#22201c', '#214dd7', '#fff'],
  ['Before and after', '#ffe1cb', '#391e37', '#421c38', '#fff3e4'],
  ['Text preview', '#edf4ff', '#142a45', '#2252c6', '#fff'],
  ['Full photo', '#231f2c', '#fff', '#f6cd62', '#181510'],
  ['Product spotlight', '#cee2dd', '#112d2e', '#112d2e', '#fff'],
  ['Client quote', '#462840', '#fff3e9', '#ffd6bb', '#431833'],
  ['Appointment card', '#f9f6ff', '#1c1d32', '#6842ce', '#fff'],
  ['Three benefits', '#fff8c8', '#1d281d', '#17382a', '#fff'],
] as const;

export const designName = (key: string) => key === 'custom' ? 'Custom design' : designs[Number(key) - 1]?.[0] || 'Choose a design';
const assetPath = (id: string) => API + '/assets/' + encodeURIComponent(id);
const sampleCode = "Here's my priority code: BR7K-A-6QX9T4K2MP";

export function SmsPreview({ answers }: { answers: Answers }) {
  return <div className={s.sms}>
    <small>To {answers.line || 'your connected line'}</small>
    <p>{answers.draft || 'Your customer’s message appears here.'}</p>
    <small>Sample Priority Code</small>
    <p>{sampleCode}</p>
  </div>;
}

export function Dialog({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog ref={ref} className={s.dialog} aria-label={title} onCancel={event => { event.preventDefault(); close(); }}>
    <div className={s.row}><h2>{title}</h2><button type="button" onClick={close}>Close</button></div>
    {children}
  </dialog>;
}

const foreground = (rgb: number[]) => rgb.reduce((total, channel, index) =>
  total + [.2126, .7152, .0722][index] * ((channel / 255 + .055) / 1.055) ** 2.4, 0) > .179 ? '#000' : '#fff';

function readableText(hex: string) {
  return foreground([1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16)));
}

function inferDesign(file: File): Promise<Answers> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const source = new Image();
    source.onerror = () => { URL.revokeObjectURL(url); resolve({}); };
    source.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        const width = 32, height = 48;
        canvas.width = width; canvas.height = height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) { resolve({}); return; }
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, width, height);
        context.imageSmoothingQuality = 'high';
        context.drawImage(source, 0, 0, width, height);
        const pixels = context.getImageData(0, 0, width, height).data;
        const rgb = (x: number, y: number) => Array.from(pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 3));
        const distance = (first: number[], second: number[]) => first.reduce((sum, channel, index) => sum + Math.abs(channel - second[index]), 0);
        const hex = (channels: number[]) => '#' + channels.map(channel => channel.toString(16).padStart(2, '0')).join('');
        const average = (left: number, top: number, right: number, bottom: number) => {
          const totals = [0, 0, 0];
          for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
            rgb(x, y).forEach((channel, i) => { totals[i] += channel; });
          }
          return totals.map(channel => Math.round(channel / ((right - left) * (bottom - top))));
        };
        const background = average(0, 0, width, 6);
        const rows = Array.from({ length: height }, (_, y) => {
          const marks = Array.from({ length: width - 4 }, (_, column) => column + 2)
            .filter(x => distance(rgb(x, y), background) > 100);
          return { y, marks, count: marks.length };
        });
        const buttonRow = rows.slice(25, 46).reduce((winner, row) => row.count > winner.count ? row : winner);
        let button = average(9, buttonRow.y, 23, buttonRow.y + 1);
        if (distance(background, button) < 90) button = foreground(background) === '#000' ? [0, 0, 0] : [255, 255, 255];
        const copyRows = rows.slice(4, buttonRow.y - 2).filter(row => row.count >= 4 && row.count < width - 6);
        const first = copyRows[0]?.y ?? 15;
        const last = copyRows[copyRows.length - 1]?.y ?? 23;
        const widest = Math.max(0, ...copyRows.map(row => row.count));
        const left = copyRows.reduce((sum, row) => sum + row.marks[0], 0) / Math.max(1, copyRows.length);
        const right = copyRows.reduce((sum, row) => sum + (width - 1 - row.marks[row.count - 1]), 0) / Math.max(1, copyRows.length);
        const buttonEdge = Math.min(rows[buttonRow.y - 1].count, rows[buttonRow.y + 1].count);
        resolve({
          customBackground: hex(background), customButton: hex(button),
          customLayout: first < 10 ? 'top' : first > 19 ? 'bottom' : 'center',
          customAlign: copyRows.length && right - left > 3 ? 'left' : 'center',
          customHierarchy: widest > 21 ? 'display' : widest && widest < 12 ? 'compact' : 'balanced',
          customSpacing: last - first > 16 ? 'roomy' : last - first < 7 ? 'tight' : 'comfortable',
          customCtaShape: buttonRow.count < 12 ? 'rounded' : buttonEdge / buttonRow.count < .65 ? 'pill' : buttonEdge / buttonRow.count > .9 ? 'square' : 'rounded',
          customCtaPosition: buttonRow.count >= 12 && buttonRow.y >= 38 ? 'bottom' : 'after-copy',
        });
      } catch { resolve({}); }
      finally { URL.revokeObjectURL(url); }
    };
    source.src = url;
  });
}

function Phone({ design, company, answers, onText }: { design: string; company: string; answers: Answers; onText?: () => void }) {
  const [name, baseBg, baseInk, baseButton, baseOn] = designs[Number(design) - 1] || designs[1];
  const offer = answers.offer?.trim() || 'Your offer';
  const image = answers.assetId && (design === 'custom' ? answers.style === 'custom' : answers.style !== 'custom') ? assetPath(answers.assetId) : undefined;
  const custom = design === 'custom' ? customDesign(answers) : undefined;
  const [bg, ink, button, on] = custom ?
    [custom.background, readableText(custom.background), custom.button, readableText(custom.button)] :
    [baseBg, baseInk, baseButton, baseOn];
  const style = { '--hero-bg': bg, '--hero-ink': ink, '--hero-button': button, '--hero-on': on, textAlign: custom?.values.customAlign } as CSSProperties;
  const facts = (answers.facts || '').split('\n').map(line => line.trim()).filter(Boolean);
  const [before, after] = facts;
  const draft = answers.draft || 'Hi! Can you tell me more?';
  const headline: Record<string, ReactNode> = {
    '1': <>Curious about <i>{offer}</i>?</>,
    '3': 'Let’s talk about ' + offer,
    '4': <>{offer}<br /><s>Before · {before || 'Questions about your options'}</s>After · {after || 'A clear next step'}</>,
    '8': '“' + (answers.quote || 'I knew what to do next.') + '”',
  };
  const action = onText
    ? <button type="button" className={s.heroAction} onClick={onText}>Text Me Now</button>
    : <span className={s.heroAction}>Text Me Now</span>;
  const help = <small className={s.heroHelp}>Review your message, then tap Send. Message and data rates may apply.</small>;
  const fallback = onText && <details><summary>Need help texting?</summary><p>Copy this text and send it to {answers.line || 'your connected line'}.</p><pre>{draft}</pre></details>;
  if (custom) return <div className={s.phone}>
    <div className={s.hero} data-design="custom" data-layout={custom.values.customLayout}
      data-hierarchy={custom.values.customHierarchy} data-spacing={custom.values.customSpacing}
      data-cta-shape={custom.values.customCtaShape} data-cta-position={custom.values.customCtaPosition} style={style}>
      <div className={s.customCopy}>
        <span className={s.heroKicker}>{company}</span><strong className={s.heroTitle}>{custom.headline}</strong><p>{custom.supporting}</p>
      </div>
      <div className={s.customAction}>{action}{help}{fallback}</div>
    </div>
  </div>;
  return <div className={s.phone}>
    <div className={s.hero} data-design={design} style={style}>
      {design === '2' && <div className={s.seal} aria-hidden="true">✳</div>}
      {design === '3' && (image ? <img className={s.portrait} src={image} alt={answers.founder || ''} /> : <div className={s.portrait}>Portrait</div>)}
      {design === '5' && <div className={s.bubble}>{draft}</div>}
      {design === '6' && image && <img className={s.photo} src={image} alt="" />}
      {design === '7' && (image ? <img className={s.product} src={image} alt={offer} /> : <div className={s.book}><span>{company}</span><b>{offer}</b><em>{answers.founder}</em></div>)}
      {design === '9' && <div className={s.appointment}><b aria-hidden="true">▦</b><small>Appointment</small></div>}
      <span className={s.heroKicker}>{design === '3' && answers.founder ? answers.founder + ' / ' : ''}{company}</span>
      <strong className={s.heroTitle}>{headline[design] || offer}</strong>
      {design === '8' && <div className={s.by}>{answers.quote && answers.attribution ? answers.attribution : 'Sample quote for layout only'}</div>}
      {design === '10' && <ul>{[...(facts.length ? facts : ['Ask a question']), 'Explore the offer', 'Choose your next step'].slice(0, 3).map((item, i) => <li key={i}>{item}</li>)}</ul>}
      <p>{design === '4' ? 'Ask us how it works.' : design === '10' ? '' : before || 'Text us to learn more.'}</p>
      {action}{help}{fallback}
      <span className={s.sr}>{design === 'custom' ? 'Custom design' : name}</span>
    </div>
  </div>;
}

type UploadTarget = 'photo' | 'design';
const uploadTypes = ['image/png', 'image/jpeg', 'image/webp'];
const uploadLimit = 10 * 1024 * 1024;

function uploadProblem(file: File) {
  if (file.size === 0) return 'That file is empty (0 bytes). Choose a non-empty PNG, JPEG or WebP image.';
  if (!uploadTypes.includes(file.type)) return 'Unsupported file type. Choose a PNG, JPEG or WebP image.';
  if (file.size > uploadLimit) return 'That image is larger than the 10 MiB limit. Choose a smaller PNG, JPEG or WebP image.';
  return undefined;
}

export function DesignGallery({ company, answers, update, upload, busy }: {
  company: string; answers: Answers; update: (patch: Answers) => void; upload: (file: File) => Promise<boolean>; busy: boolean;
}) {
  const [preview, setPreview] = useState<string>();
  const [showText, setShowText] = useState(false);
  const [rights, setRights] = useState(false);
  const [uploading, setUploading] = useState<{ target: UploadTarget; stage: 'reading' | 'uploading' } | null>(null);
  const [uploadError, setUploadError] = useState<{ target: UploadTarget; text: string } | null>(null);
  const uploadAttempt = useRef(0);
  const uploadInFlight = useRef(false);
  const selected = answers.style;

  const uploadFile = async (target: UploadTarget, file: File) => {
    if (uploadInFlight.current) return;
    const attempt = ++uploadAttempt.current;
    setUploadError(null);
    setUploading(null);
    const problem = uploadProblem(file);
    if (problem) { setUploadError({ target, text: problem }); return; }
    uploadInFlight.current = true;
    setUploading({ target, stage: target === 'design' ? 'reading' : 'uploading' });
    try {
      if (target === 'design') {
        const guessed = await inferDesign(file);
        if (uploadAttempt.current !== attempt) return;
        setUploading({ target, stage: 'uploading' });
        if (!(await upload(file))) {
          if (uploadAttempt.current === attempt) setUploadError({ target, text: 'We couldn’t upload that design. Check the file and try again.' });
          return;
        }
        if (uploadAttempt.current !== attempt) return;
        update({ style: 'custom', ...guessed });
        setPreview(undefined);
        return;
      }
      if (!(await upload(file))) {
        if (uploadAttempt.current === attempt) setUploadError({ target, text: 'We couldn’t upload that photo. Check the file and try again.' });
        return;
      }
      if (uploadAttempt.current !== attempt) return;
      setShowText(false);
      setPreview(selected);
    } catch (error) {
      if (uploadAttempt.current === attempt) setUploadError({ target, text: message(error) || 'We couldn’t upload that image. Check the file and try again.' });
    } finally {
      uploadInFlight.current = false;
      if (uploadAttempt.current === attempt) setUploading(null);
    }
  };

  return <>
    <div className={s.gallery}>
      {designs.map(([name], index) => {
        const option = String(index + 1);
        return <button key={option} type="button" className={s.designCard} data-selected={selected === option} aria-label={['Option ' + option, name, selected === option ? 'selected' : 'preview'].join(', ')} onClick={() => { setShowText(false); setPreview(option); }}>
          <div aria-hidden="true"><Phone design={option} answers={answers} company={company} /></div>
          <span>{option}. {name}</span>{selected === option && <small>Selected</small>}
        </button>;
      })}
    </div>
    <div className={s.note}>
      <label className={s.check}><input type="checkbox" checked={rights} onChange={e => setRights(e.target.checked)} /> I have permission to use the image or design I upload.</label>
      {['3', '6', '7'].includes(selected) && <>
        <label className={s.field}>Upload an approved photo for this page
          <input type="file" accept="image/png,image/jpeg,image/webp" disabled={!rights || busy || uploading !== null}
            aria-busy={uploading?.target === 'photo'} aria-invalid={uploadError?.target === 'photo'}
            aria-describedby={uploadError?.target === 'photo' ? 'design-photo-upload-error' : undefined}
            onChange={async event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) await uploadFile('photo', file);
            }} />
        </label>
        {uploading?.target === 'photo' && <p role="status" aria-live="polite">Uploading your photo…</p>}
        {uploadError?.target === 'photo' && <p id="design-photo-upload-error" role="alert" className={s.error}>{uploadError.text}</p>}
      </>}
      <label className={s.field}>Upload my design
        <input type="file" accept="image/png,image/jpeg,image/webp" disabled={!rights || busy || uploading !== null}
          aria-busy={uploading?.target === 'design'} aria-invalid={uploadError?.target === 'design'}
          aria-describedby={uploadError?.target === 'design' ? 'design-upload-error' : undefined}
          onChange={async event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) await uploadFile('design', file);
          }} />
      </label>
      {uploading?.target === 'design' && <p role="status" aria-live="polite">{uploading?.stage === 'reading' ? 'Reading your design…' : 'Uploading your design…'}</p>}
      {uploadError?.target === 'design' && <p id="design-upload-error" role="alert" className={s.error}>{uploadError.text}</p>}
      <small>PNG, JPEG or WebP up to 10 MiB. Options 3 and 6 require a photo approved for publication. Your mockup stays private. Edit the suggested layout and publish only the approved page copy.</small>
      {selected === 'custom' && answers.assetId && <button type="button" onClick={() => { setShowText(false); setPreview('custom'); }}>Preview custom page</button>}
    </div>
    {selected === 'custom' && answers.assetId && <CustomEditor {...{ company, answers, update }} />}
    {selected === '8' && <>
      <div className={s.split}>
        <label className={s.field}>Client quote<input value={answers.quote || ''} onChange={e => update({ quote: e.target.value, quoteRights: '' })} /></label>
        <label className={s.field}>Attribution<input value={answers.attribution || ''} onChange={e => update({ attribution: e.target.value, quoteRights: '' })} /></label>
      </div>
      <label className={s.check}><input type="checkbox" checked={answers.quoteRights === 'confirmed'} onChange={e => update({ quoteRights: e.target.checked ? 'confirmed' : '' })} /> I have permission to publish this exact quote and attribution.</label>
    </>}
    {preview && <Dialog title={designName(preview)} close={() => setPreview(undefined)}>
      {showText ? <SmsPreview answers={answers} /> : <Phone design={preview} answers={answers} company={company} onText={() => setShowText(true)} />}
      <div className={s.actions}>
        {showText && <button type="button" onClick={() => setShowText(false)}>Back to page preview</button>}
        <button type="button" className={s.primary} disabled={preview === 'custom' && !answers.assetId} onClick={() => { update(selected === 'custom' && preview !== 'custom' ? { style: preview, assetId: '' } : { style: preview }); setPreview(undefined); }}>Use this design</button>
      </div>
    </Dialog>}
  </>;
}

function CustomEditor({ company, answers, update }: { company: string; answers: Answers; update: (patch: Answers) => void }) {
  const design = customDesign(answers);
  return <section className={s.customEditor} aria-label="Editable custom design">
    <div className={s.customFields}>
      <h3>Edit your custom page</h3>
      <p>Use wording supported by the offer facts you approved. Empty fields use the offer and its first fact.</p>
      <label className={s.field}>Headline<input value={answers.customHeadline || ''} placeholder={design.headline}
        maxLength={customLimits.customHeadline} onChange={event => update({ customHeadline: event.target.value })} /></label>
      <label className={s.field}>Supporting copy<textarea value={answers.customSupporting || ''} placeholder={design.supporting}
        rows={3} maxLength={customLimits.customSupporting} onChange={event => update({ customSupporting: event.target.value })} /></label>
      <div className={s.split}>
        {customOptions.map(({ key, label, values }) => <label className={s.field} key={key}>{label}
          <select value={design.values[key]} onChange={event => update({ [key]: event.target.value })}>
            {values.map(([value, name]) => <option value={value} key={value}>{name}</option>)}
          </select>
        </label>)}
        <label className={s.field}>Page color<input type="color" value={design.background} onChange={event => update({ customBackground: event.target.value })} /></label>
        <label className={s.field}>Button color<input type="color" value={design.button} onChange={event => update({ customButton: event.target.value })} /></label>
      </div>
    </div>
    <Phone design="custom" {...{ company, answers }} />
  </section>;
}

export function SelectedPreview({ company, answers }: { company: string; answers: Answers }) {
  const [open, setOpen] = useState(false);
  const [showText, setShowText] = useState(false);
  return <>
    <button type="button" disabled={!answers.style} onClick={() => { setShowText(false); setOpen(true); }}>Open phone preview</button>
    {open && <Dialog title={designName(answers.style)} close={() => setOpen(false)}>
      {showText ? <SmsPreview answers={answers} /> : <Phone design={answers.style} company={company} answers={answers} onText={() => setShowText(true)} />}
      {showText && <button type="button" onClick={() => setShowText(false)}>Back to page preview</button>}
    </Dialog>}
  </>;
}
