// The same expression checks the interview, the installer and the phone.
// Use a leading delimiter instead of lookbehind for older mobile browsers.
const draftCandidate = /(?:^|[^\p{L}\p{N}_-])[a-z0-9]{4}-(?:[a-z0-9]-[a-z0-9_-]*|[abcdu]?(?![\p{L}\p{N}_]))/iu;

export function draftIssue(message: string | undefined): string | undefined {
  if (!message?.trim()) return 'Enter the text you want customers to review.';
  if (/priority\s+code\s*:|\b[A-Z0-9]{4}-[A-Z]-/i.test(message) || draftCandidate.test(message))
    return 'Leave out the Priority Code. We add it automatically.';
  if (/^\s*(?:stop|unsubscribe|cancel|end|quit|stopall)\b/i.test(message))
    return 'Start with a greeting or question. This opening tells the system to stop texting.';
  try { encodeURIComponent(message); }
  catch { return 'Replace the incomplete character in the message.'; }
}

// Static source for the native Code element. Never interpolate answers here.
export const browser = String.raw`// Ad to Text handoff reference. No automatic sends or provider calls.
// Bundle only the browser helpers into the hero. evaluateInbound belongs on the server.
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const prefixPattern = /^[A-Z0-9]{4}$/;
const exactCode = /^[A-Z0-9]{4}-[ABCDU]-[A-HJ-NP-Z2-9]{10}$/i;
const phonePattern = /^\+[1-9]\d{7,14}$/;
// Reject ambiguous code-like fragments as well as a second valid code.
// A word such as "free-form" by itself does not resemble a code.
const candidate = ${draftCandidate};
const label = /\bpriority\s+code\s*:/gi;
const pageKey = Symbol.for('ad-to-text.v1.visit-cache');

function pageCache() {
  // A new bundle execution on this page must reuse the same Map. Never use a
  // process-wide cache for server rendering. The hero runs in the browser.
  if (typeof window === 'undefined') return undefined;
  if (!window[pageKey]) window[pageKey] = new Map();
  return window[pageKey];
}

function validPrefix(value) {
  return typeof value === 'string' && prefixPattern.test(value);
}

function visitCode(prefix, creative, storage, rng = globalThis.crypto, memory = pageCache(), scope = "") {
  if (!validPrefix(prefix)) throw new Error('Invalid campaign prefix');
  const variant = typeof creative === 'string' && /^[ABCD]$/.test(creative) ? creative : 'U';
  const namespace = scope ? encodeURIComponent(scope) + ':' : '';
  const key = 'ad-to-text.v1.' + namespace + prefix + '.' + variant;
  let suffix = memory?.get(key);
  const usable = s => typeof s === 'string' && /^[A-HJ-NP-Z2-9]{10}$/.test(s);
  if (!usable(suffix)) {
    try { suffix = storage?.getItem(key); } catch { /* Blocked storage. */ }
  }
  if (!usable(suffix)) {
    const bytes = rng.getRandomValues(new Uint8Array(10));
    suffix = Array.from(bytes, byte => alphabet[byte % alphabet.length]).join('');
    try { storage?.setItem(key, suffix); } catch { /* Retain in page memory below. */ }
  }
  memory?.set(key, suffix);
  return prefix + '-' + variant + '-' + suffix;
}

function createDraft(number, message, code, apple) {
  if (typeof number !== 'string' || !phonePattern.test(number)) throw new Error('Invalid receiving number');
  if (typeof code !== 'string' || !exactCode.test(code)) throw new Error('Invalid code');
  if (typeof message !== 'string' || !message.trim() ||
      message.match(label) || message.match(candidate)) {
    throw new Error('Use a nonempty message without an existing code');
  }
  const body = message.trim() + "\nHere's my priority code: " + code.toUpperCase();
  return {body, href: 'sms:' + number + (apple ? '&' : '?') + 'body=' + encodeURIComponent(body)};
}

// Render the same draft into the anchor and the copy control's text source.
// The UI separately exposes the receiving number and user-initiated Copy text.
// A direct anchor tap opens the composer. Only the prospect can press Send.
function wireTextLink(anchor, fallback, campaign) {
  let storage;
  try { storage = window.sessionStorage; } catch { /* Blocked storage. */ }
  const variant = creativeVariant();
  const code = visitCode(campaign.prefix, variant, storage, globalThis.crypto, pageCache(), campaign.visitScope);
  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const draft = createDraft(campaign.number, campaign.message, code, apple);
  anchor.href = draft.href;
  fallback.textContent = draft.body;
  anchor.dataset.prepared = 'yes';
  return {code, ...draft};
}


if (!root) return;
function creativeVariant() {
  const values = new URL(window.location.href).searchParams.getAll('creative');
  return values.length === 1 && /^[ABCD]$/.test(values[0]) ? values[0] : 'U';
}

const desktop = window.matchMedia('(min-width:850px) and (pointer:fine)');
function eventId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
function atsSelect(text) {
  try {
    const selection = window.getSelection ? window.getSelection() : null;
    if (!selection) return false;
    const range = document.createRange();
    range.selectNodeContents(text);
    try {
      if (!text.hasAttribute('tabindex')) text.setAttribute('tabindex', '-1');
      text.focus({ preventScroll: true });
    } catch { /* Focus is a convenience only. */ }
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString() === text.textContent;
  } catch { return false; }
}

function atsCopy(text) {
  if (!atsSelect(text)) return false;
  try { return typeof document.execCommand === 'function' && document.execCommand('copy') === true; }
  catch { return false; }
}
function inAppBrowser() {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent || '';
  return /FBAN|FBAV|FB_IAB|Instagram/i.test(ua);
}

const viewed = new Set();
// A failed approved photo keeps the layout usable: show the approved no-photo
// fallback (portrait placeholder or illustrated book) or hide the empty scene.
function wirePhotoFallback() {
  root.querySelectorAll('img[data-photo]').forEach(img => {
    const failed = () => {
      const fallback = img.nextElementSibling;
      if (fallback && fallback.hasAttribute('data-photo-fallback')) fallback.hidden = false;
      img.hidden = true;
      if (!desktop.matches) fitAction();
    };
    if (img.complete && img.naturalWidth === 0) failed();
    else img.addEventListener('error', failed, { once: true });
  });
}
// A sticky action is only helpful while it fits above the copy. When enlarged
// text makes the action too tall for the remaining viewport, let the page
// scroll normally instead of covering the heading.
function fitAction() {
  const action = root.querySelector('.ats-action');
  const copy = action && action.previousElementSibling;
  if (!action || !copy) return;
  const wouldCover = window.innerHeight - action.getBoundingClientRect().height < copy.getBoundingClientRect().bottom;
  root.toggleAttribute('data-action-static', wouldCover);
}

function prepare() {
  if (!root.isConnected) return;
  // A scan opens the same creative on the phone. Only that phone issues a code.
  root.toggleAttribute('data-desktop', desktop.matches);
  if (desktop.matches) {
    const creative = creativeVariant();
    root.querySelectorAll('[data-qr]').forEach(node => {
      node.hidden = node.dataset.qr !== creative;
    });
    return;
  }
  const text = root.querySelector('pre');
  const link = root.querySelector('.ats-link');
  const copy = root.querySelector('button');
  const details = root.querySelector('details');
  const draft = wireTextLink(link, text, config);
  const inApp = inAppBrowser();
  if (inApp && details) details.open = true;
  copy.hidden = false;
  const note = root.querySelector('[role="status"]');
  note.setAttribute('aria-live', 'polite');
  note.textContent = '';
  if (inApp) {
    note.textContent = ' If Text Me Now does not open your messaging app, choose Copy text and send the message to '
      + config.number + '.';
  }
  copy.onclick = async () => {
    if (text.textContent !== draft.body) return;
    let copied = false;
    if (typeof navigator !== 'undefined' && navigator.clipboard
        && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(draft.body);
        copied = true;
      } catch { /* Use the selection and legacy copy fallback below. */ }
    }
    if (!copied) copied = atsCopy(text);
    if (text.textContent !== draft.body) return;
    if (copied) {
      note.textContent = ' Copied. Paste into Messages to review and send.';
      return;
    }
    note.textContent = atsSelect(text)
      ? ' Text selected. Choose Copy, then paste into Messages.'
      : ' Press and hold the message, choose Select All, then Copy.';
  };
  function record(kind) {
    try {
      const body = JSON.stringify({visitScope:config.visitScope, code:draft.code, kind, eventId:eventId()});
      fetch(config.endpoint, {
        method:'POST', credentials:'omit', mode:'cors', redirect:'error',
        referrerPolicy:'no-referrer', keepalive:true, body
      }).catch(() => {});
    } catch { /* Analytics is optional. The native link stays usable. */ }
  }
  link.onclick = () => {
    record('tap');
    if (inApp && details) details.open = true;
    if (inApp && !note.textContent) {
      note.textContent = ' If Messages did not open, choose Copy text and send the message to '
        + config.number + '.';
    }
  };
  if (!viewed.has(draft.code)) {
    viewed.add(draft.code);
    record('view');
  }
  fitAction();
}

wirePhotoFallback();
prepare();
desktop.addEventListener?.('change', prepare);
window.addEventListener('pageshow', event => { if (event.persisted) prepare(); });
const actionNode = root.querySelector('.ats-action');
if (actionNode && typeof ResizeObserver === 'function') new ResizeObserver(fitAction).observe(actionNode);
window.addEventListener('resize', fitAction);
`;
