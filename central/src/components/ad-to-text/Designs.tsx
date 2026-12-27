'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { API, message, type Answers, type UploadImage } from './api';
import { customDesign, customLimits, customOptions } from './interview';
import s from './workspace.module.css';

import { designs, preview as pagePreview } from '../../templates/hero';
export { designs };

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

export function inferDesign(file: File): Promise<Answers> {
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
  const image = answers.assetId && answers.style !== 'custom' ? assetPath(answers.assetId) : '';
  const valid = /^(10|[1-9]|custom)$/.test(design);
  const html = valid ? pagePreview(design, company, answers, image, !!onText) : '';
  // Keep React from replacing the observed images on unchanged gallery renders.
  const markup = useMemo(() => ({ __html: html }), [html]);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const cleanups: (() => void)[] = [];
    for (const img of Array.from(root.querySelectorAll<HTMLImageElement>('img[data-photo]'))) {
      const failed = () => {
        const fallback = img.nextElementSibling;
        if (fallback?.hasAttribute('data-photo-fallback')) fallback.removeAttribute('hidden');
        img.hidden = true;
      };
      if (img.complete && img.naturalWidth === 0) failed();
      else {
        img.addEventListener('error', failed, { once: true });
        cleanups.push(() => img.removeEventListener('error', failed));
      }
    }
    return () => cleanups.forEach(cleanup => cleanup());
  }, [markup]);
  if (!valid) return <p>Choose a page design.</p>;
  // Shared renderer escapes user content and emits only inert preview markup.
  return <div ref={ref} className={s.phone} onClick={event => {
    if (event.target instanceof Element && event.target.closest('.ats-link')) onText?.();
  }} dangerouslySetInnerHTML={markup} />;
}

const uploadTypes = ['image/png', 'image/jpeg', 'image/webp'];
const uploadLimit = 10 * 1024 * 1024;
function uploadProblem(file: File) {
  if (file.size === 0) return 'That file is empty (0 bytes). Choose a non-empty PNG, JPEG or WebP image.';
  if (!uploadTypes.includes(file.type)) return 'Unsupported file type. Choose a PNG, JPEG or WebP image.';
  if (file.size > uploadLimit) return 'That image is over the 10 MiB limit. Choose a smaller PNG, JPEG or WebP image.';
  return undefined;
}
function useUploadFeedback(upload: UploadImage, purpose: 'photo' | 'mockup') {
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const run = async (file: File) => {
    if (pending.current) return;
    setError('');
    const problem = uploadProblem(file);
    if (problem) { setError(problem); return; }
    pending.current = true;
    setUploading(true);
    try { await upload(file, purpose); }
    catch (reason) { setError(message(reason)); }
    finally { pending.current = false; setUploading(false); }
  };
  return { uploading, error, run };
}

export function DesignGallery({ company, answers, update, upload, busy }: {
  company: string; answers: Answers; update: (patch: Answers) => void; upload: UploadImage; busy: boolean;
}) {
  const [preview, setPreview] = useState<string>();
  const [showText, setShowText] = useState(false);
  const [rights, setRights] = useState(false);
  const feedback = useUploadFeedback(upload, 'mockup');
  const selected = answers.style;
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
      <label className={s.field}>Upload my design
        <input type="file" accept="image/png,image/jpeg,image/webp" disabled={!rights || busy || feedback.uploading}
          aria-busy={feedback.uploading} aria-invalid={!!feedback.error} aria-describedby={feedback.error ? 'design-upload-error' : undefined}
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void feedback.run(file);
          }} />
      </label>
      {feedback.uploading && <p role="status" aria-live="polite">Uploading your design…</p>}
      {feedback.error && <p id="design-upload-error" role="alert" className={s.error}>{feedback.error}</p>}
      <small>PNG, JPEG or WebP up to 10 MiB. Options 3 and 6 require a photo approved for publication. Your mockup stays private. Edit the suggested layout and publish only the approved page copy.</small>
      {selected === 'custom' && answers.assetId && <button type="button" onClick={() => { setShowText(false); setPreview('custom'); }}>Preview custom page</button>}
    </div>
    {preview && <Dialog title={designName(preview)} close={() => setPreview(undefined)}>
      {showText ? <SmsPreview answers={answers} /> : <Phone design={preview} answers={answers} company={company} onText={() => setShowText(true)} />}
      <div className={s.actions}>
        {showText && <button type="button" onClick={() => setShowText(false)}>Back to page preview</button>}
        <button type="button" className={s.primary} disabled={preview === 'custom' && !answers.assetId} onClick={() => { update(selected === 'custom' && preview !== 'custom' ? { style: preview, assetId: '' } : { style: preview }); setPreview(undefined); }}>Use this design</button>
      </div>
    </Dialog>}
  </>;
}

export function PhotoUpload({ company, answers, update, upload, busy }: {
  company: string; answers: Answers; update: (patch: Answers) => void; upload: UploadImage; busy: boolean;
}) {
  const [rights, setRights] = useState(false);
  const feedback = useUploadFeedback(upload, 'photo');
  return <>
    <label className={s.check}><input type="checkbox" checked={rights} onChange={event => setRights(event.target.checked)} />
      I have permission to publish the photo I upload.
    </label>
    <label className={s.field}>{answers.assetId ? 'Replace photo' : 'Upload an approved photo'}
      <input type="file" accept="image/png,image/jpeg,image/webp" disabled={!rights || busy || feedback.uploading}
        aria-busy={feedback.uploading} aria-invalid={!!feedback.error} aria-describedby={feedback.error ? 'design-photo-upload-error' : undefined}
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void feedback.run(file);
        }} />
    </label>
    {feedback.uploading && <p role="status" aria-live="polite">Uploading your photo…</p>}
    {feedback.error && <p id="design-photo-upload-error" role="alert" className={s.error}>{feedback.error}</p>}
    <small>PNG, JPEG or WebP up to 10 MiB.</small>
    {answers.assetId && <button type="button" onClick={() => update({ assetId: '' })}>Remove photo</button>}
    <SelectedPreview {...{ company, answers }} />
  </>;
}

export function CustomEditor({ company, answers, update }: { company: string; answers: Answers; update: (patch: Answers) => void }) {
  const [setting, setSetting] = useState('customHeadline');
  const design = customDesign(answers);
  const settings = [
    { key: 'customHeadline', label: 'Headline' }, { key: 'customSupporting', label: 'Supporting copy' },
    ...customOptions, { key: 'customBackground', label: 'Page color' }, { key: 'customButton', label: 'Button color' },
  ];
  const selected = customOptions.find(option => setting === option.key);
  return <section className={s.customEditor} aria-label="Editable custom design">
    <div className={s.customFields}>
      <label className={s.field}>Edit your custom page
        <select value={setting} onChange={event => setSetting(event.target.value)}>
          {settings.map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
      {setting === 'customHeadline' && <label className={s.field}>Headline
        <input value={answers.customHeadline || ''} placeholder={design.headline} maxLength={customLimits.customHeadline}
          onChange={event => update({ customHeadline: event.target.value })} /></label>}
      {setting === 'customSupporting' && <label className={s.field}>Supporting copy
        <textarea value={answers.customSupporting || ''} placeholder={design.supporting} rows={3} maxLength={customLimits.customSupporting}
          onChange={event => update({ customSupporting: event.target.value })} /></label>}
      {selected && <label className={s.field}>{selected.label}
        <select value={design.values[selected.key]} onChange={event => update({ [selected.key]: event.target.value })}>
          {selected.values.map(([value, name]) => <option value={value} key={value}>{name}</option>)}
        </select>
      </label>}
      {setting === 'customBackground' && <label className={s.field}>Page color<input type="color" value={design.background}
        onChange={event => update({ customBackground: event.target.value })} /></label>}
      {setting === 'customButton' && <label className={s.field}>Button color<input type="color" value={design.button}
        onChange={event => update({ customButton: event.target.value })} /></label>}
      <p>Use the facts you approved. Empty fields use the offer and its first fact.</p>
      <SelectedPreview {...{ company, answers }} />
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
