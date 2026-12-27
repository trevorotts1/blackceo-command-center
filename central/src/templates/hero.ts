import { styles } from './styles';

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

type Answers = Record<string, string>;
type Mode = 'live' | 'preview' | 'thumbnail';
const entities: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};
const escape = (text: string) => text.replace(/[&<>"']/g, c => entities[c]);

const options: [string, string, string[]][] = [
  ['customLayout', 'layout', ['center', 'top', 'bottom']],
  ['customAlign', 'align', ['center', 'left']],
  ['customHierarchy', 'hierarchy', ['balanced', 'compact', 'display']],
  ['customSpacing', 'spacing', ['comfortable', 'tight', 'roomy']],
  ['customCtaShape', 'cta-shape', ['rounded', 'square', 'pill']],
  ['customCtaPosition', 'cta-position', ['after-copy', 'bottom']],
];

function foreground(hex: string) {
  const light = [1, 3, 5].reduce((total, offset, i) => {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return total + [.2126, .7152, .0722][i] * ((channel + .055) / 1.055) ** 2.4;
  }, 0);
  return light > .179 ? '#000' : '#fff';
}

function appearance(design: string, a: Answers, live: boolean) {
  if (design !== 'custom') {
    if (!/^(?:[1-9]|10)$/.test(design)) throw new Error('Unknown page style');
    return { colors: designs[Number(design) - 1].slice(1), attributes: '' };
  }
  const attributes = options.map(([key, name, allowed]) => {
    const value = a[key] || allowed[0];
    if (live && !allowed.includes(value)) throw new Error('Unsupported page setting');
    return ` data-${name}="${allowed.includes(value) ? value : allowed[0]}"`;
  }).join('');
  function color(key: string, fallback: string) {
    const value = a[key] || fallback;
    if (/^#[a-f0-9]{6}$/.test(value)) return value;
    if (live) throw new Error('Invalid page color');
    return fallback;
  }
  if (live && ((a.customHeadline?.trim().length || 0) > 160 ||
               (a.customSupporting?.trim().length || 0) > 360)) {
    throw new Error('Custom wording exceeds the approved limits');
  }
  const bg = color('customBackground', '#f6f3ed');
  const button = color('customButton', '#174b42');
  return { colors: [bg, foreground(bg), button, foreground(button)], attributes };
}

// The same markup serves all ten thumbnails, the review dialog and the installer.
// Only the published fragment adds a real SMS link, visit script and desktop QR.
function section(design: string, name: string, a: Answers, image: string, mode: Mode, number: string) {
  const live = mode === 'live';
  const { colors, attributes } = appearance(design, a, live);
  const style = ['bg', 'ink', 'button', 'on'].map((key, i) => `--${key}:${colors[i]}`).join(';');
  const offer = escape(a.offer?.trim() || 'Your offer');
  const founder = escape(a.founder || '');
  const draft = escape(a.draft?.trim() || 'Hi! Can you tell me more?');
  const facts = (a.facts || '').split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean).map(escape);
  const photo = escape(image);
  let company = escape(name), title = offer, text = facts[0] || 'Text us to learn more.';
  let pre = '', by = '';
  switch (design) {
    case '1':
      title = `Curious about <i>${offer}</i>?`;
      break;
    case '2':
      pre = '<div class="ats-seal" aria-hidden="true">✳</div>';
      break;
    case '3':
      if (founder) company = founder + ' / ' + company;
      pre = photo ? `<img class="ats-portrait" data-photo src="${photo}" alt="${founder}"><div class="ats-portrait" data-photo-fallback hidden>Portrait</div>` :
        '<div class="ats-portrait">Portrait</div>';
      title = 'Let’s talk about ' + offer;
      break;
    case '4':
      title += `<br><s>Before · ${facts[0] || 'Questions about your options'}</s>After · ${facts[1] || 'A clear next step'}`;
      text = 'Ask us how it works.';
      break;
    case '5':
      pre = `<div class="ats-bubble"><span>${draft}</span></div>`;
      break;
    case '6':
      if (photo) pre = `<img class="ats-scene" data-photo src="${photo}" alt="">`;
      break;
    case '7':
      pre = photo ? `<img class="ats-product" data-photo src="${photo}" alt="${offer}"><div class="ats-book" data-photo-fallback hidden><span>${company}</span><b>${offer}</b><em>${founder}</em></div>` :
        `<div class="ats-book"><span>${company}</span><b>${offer}</b><em>${founder}</em></div>`;
      break;
    case '8':
      title = `“${escape(a.quote || 'I knew what to do next.')}”`;
      by = `<span class="ats-by">${a.quote && a.attribution ? escape(a.attribution) : 'Sample quote for layout only'}</span>`;
      break;
    case '9':
      pre = '<div class="ats-card"><b aria-hidden="true">▦</b><small>Appointment</small></div>';
      break;
    case '10': {
      const items = [...(facts.length ? facts : ['Ask a question']), 'Explore the offer', 'Choose your next step'];
      by = '<ul>' + items.slice(0, 3).map(item => `<li>${item}</li>`).join('') + '</ul>';
      text = '';
      break;
    }
    case 'custom':
      if (a.customHeadline?.trim()) title = escape(a.customHeadline.trim());
      if (a.customSupporting?.trim()) text = escape(a.customSupporting.trim());
  }

  const recipient = escape(number);
  // Deterministic ids include the design and mode so gallery thumbnails and a
  // preview of the same design never share references.
  const id = `ats-${mode}-${design}`;
  let copy = `${pre}<span class="ats-kicker">${company}</span><h1 id="${id}-title">${title}</h1>${by}<p>${text}</p>`;
  const helpId = `${id}-help`;
  const help = 'Text Me Now opens your messaging app. You must review the message, then tap Send yourself. No message is sent automatically. Message and data rates may apply.';
  let action = live ? `<a class="ats-link" href="sms:${recipient}" aria-label="Text Me Now — opens your messaging app" aria-describedby="${helpId}">Text Me Now</a>` :
    mode === 'preview' ? `<button type="button" class="ats-link" aria-describedby="${helpId}">Text Me Now</button>` :
    `<span class="ats-link" aria-describedby="${helpId}">Text Me Now</span>`;
  action += `<small class="ats-help" id="${helpId}">${help}</small>`;
  if (mode !== 'thumbnail') {
    action += `<details><summary>Need help texting?</summary>
<p>Copy this text, then send it to ${recipient} from your messaging app.</p>
<pre>${draft}</pre>${live ? '<button type="button" hidden>Copy text</button><span role="status"></span>' : ''}</details>`;
  }
  if (design === 'custom') {
    copy = `<div class="ats-custom-copy">${copy}</div>`;
  }
  action = `<div class="ats-action${design === 'custom' ? ' ats-custom-action' : ''}">${action}</div>`;
  return `<section class="ats-hero ats-${design}" style="${style}"${attributes} aria-labelledby="${id}-title">
${copy}${action}
</section>`;
}

export function preview(design: string, company: string, answers: Answers, imageUrl: string, interactive: boolean): string {
  // The gallery can use its own authenticated asset routes. Never request a
  // private mockup as a public photo when switching styles.
  const photo = answers.style !== 'custom' && /^\/(?![\\/])[^\s\\]+$/.test(imageUrl) ? imageUrl : '';
  const body = section(design, company, answers, photo, interactive ? 'preview' : 'thumbnail',
    answers.line || 'your connected line');
  return `<style>${styles}</style><div class="ats-frame ats-preview">${body}</div>`;
}

export function publishedSection(company: string, a: Answers, image: string, number: string): string {
  if (![company, a.style, a.offer, a.draft, a.founder, a.facts].every(value => typeof value === 'string' && value.trim()))
    throw new Error('Incomplete page copy');
  if (['3', '6'].includes(a.style) && !image) throw new Error('Missing approved photo');
  if (image && !['3', '6', '7'].includes(a.style)) throw new Error('Unexpected photo');
  if (a.style === '8' && (!a.quote?.trim() || !a.attribution?.trim() || a.quoteRights !== 'confirmed'))
    throw new Error('Missing attributed quote or publication permission');
  return section(a.style, company, a, image, 'live', number);
}
