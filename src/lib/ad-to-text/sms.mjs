// Ad to Text handoff reference. No automatic sends or provider calls.
// Bundle only the browser helpers into the hero. evaluateInbound belongs on the server.
import {CODE_LABEL, heldKind} from './optout.mjs';

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const prefixPattern = /^[A-Z0-9]{4}$/;
const exactCode = /^[A-Z0-9]{4}-[ABCDU]-[A-HJ-NP-Z2-9]{10}$/i;
const phonePattern = /^\+[1-9]\d{7,14}$/;
// Reject ambiguous code-like fragments as well as a second valid code.
// A word such as "free-form" by itself does not resemble a code.
const candidate = /(?<![\p{L}\p{N}_-])[a-z0-9]{4}-(?:[a-z0-9]-[a-z0-9_-]*|[abcdu]?(?![\p{L}\p{N}_]))/giu;
const label = /\bpriority\s+code\s*:/gi;
const pageKey = Symbol.for('ad-to-text.v1.visit-cache');

function pageCache() {
  // A new bundle execution on this page must reuse the same Map. Never use a
  // process-wide cache for server rendering. The hero runs in the browser.
  if (typeof window === 'undefined') return undefined;
  return window[pageKey] ??= new Map();
}

function validPrefix(value) {
  return typeof value === 'string' && prefixPattern.test(value);
}

export function visitCode(prefix, creative, storage, rng = globalThis.crypto, memory = pageCache(), scope = "") {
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

export function parseCode(body, expectedPrefix) {
  if (typeof body !== 'string' || !validPrefix(expectedPrefix)) return null;
  const found = Array.from(body.matchAll(candidate));
  if (found.length !== 1) return null;
  const [match] = found;
  if (!exactCode.test(match[0]) || /[\p{L}\p{N}_-]/u.test(body.slice(match.index + match[0].length).slice(0,1))) return null;
  const markers = Array.from(body.matchAll(label));
  if (markers.length > 1) return null;
  if (markers.length === 1) {
    const after = markers[0].index + markers[0][0].length;
    if (after > match.index || body.slice(after, match.index).trim()) return null;
  }
  const code = match[0].toUpperCase();
  return code.slice(0,4) === expectedPrefix ? code : null;
}

export function createDraft(number, message, code, apple) {
  if (typeof number !== 'string' || !phonePattern.test(number)) throw new Error('Invalid receiving number');
  if (typeof code !== 'string' || !exactCode.test(code)) throw new Error('Invalid code');
  if (typeof message !== 'string' || !message.trim() ||
      message.match(label) || message.match(candidate)) {
    throw new Error('Use a nonempty message without an existing code');
  }
  const body = message.trim() + '\n' + CODE_LABEL + ' ' + code.toUpperCase();
  return {body, href: 'sms:' + number + (apple ? '&' : '?') + 'body=' + encodeURIComponent(body)};
}

// Render the same draft into the anchor and the copy control's text source.
// The UI separately exposes the receiving number and user-initiated Copy text.
// A direct anchor tap opens the composer. Only the prospect can press Send.
export function wireTextLink(anchor, fallback, campaign) {
  let storage;
  try { storage = window.sessionStorage; } catch { /* Blocked storage. */ }
  const values = new URL(window.location.href).searchParams.getAll('creative');
  const code = visitCode(campaign.prefix, values.length === 1 ? values[0] : null, storage, globalThis.crypto, pageCache(), campaign.visitScope);
  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const draft = createDraft(campaign.number, campaign.message, code, apple);
  anchor.href = draft.href;
  fallback.textContent = draft.body;
  anchor.dataset.prepared = 'yes';
  return {code, ...draft};
}

// SERVER ONLY. Map authenticated provider data to this shape on the server.
// Resolve the trusted account, contact, receiving line, campaign and state
// independently. A code never authenticates a person or establishes consent.
// state.visitStatus comes from the visit ledger, scoped by company, location,
// campaign, active revision, variant and complete code. Check expiration,
// collisions, conflicting contact bindings and prior claims in that lookup.
// "absent" means a successful lookup found no record. An outage is "unknown".
// Recheck in the claim transaction. Enforce unique inbound message and a single
// reply owner per thread before any side effect. This pure function cannot lock.
// Ordinary follow-up messages remain with the current owner outside this gate.
export function evaluateInbound(event = {}, campaign = {}, state = {}) {
  const result = (decision, reason, code = null, attribution = 'none') =>
    ({decision, reason, code, variant: code?.[5] ?? null, attribution});
  const present = v => typeof v === 'string' && v.length > 0 && v === v.trim();
  if (state.authenticated !== true || !present(event.companyId) ||
      !present(event.locationId) || event.companyId !== campaign.companyId ||
      event.locationId !== campaign.locationId || !present(campaign.campaignId) ||
      !Number.isSafeInteger(campaign.revision) || campaign.revision < 1 ||
      !validPrefix(campaign.prefix) || !present(campaign.number) ||
      !phonePattern.test(campaign.number) || event.to !== campaign.number ||
      event.channel !== 'SMS' || event.direction !== 'inbound' ||
      ![event.messageId, event.contactId, event.conversationId].every(present)) {
    return result('ignore', 'untrusted-or-mismatched-route');
  }
  if (state.suppressed !== false || state.replyPermitted !== true ||
      state.optOut !== false || heldKind(event.body, campaign.prefix, campaign.answers?.draft) !== 'ordinary') {
    return result('ignore', 'suppressed-or-permission-unknown');
  }
  if (state.duplicate !== false) return result('ignore', 'duplicate-or-unknown');
  if (state.campaignActive !== true) return result('ignore', 'inactive-campaign');
  const code = parseCode(event.body, campaign.prefix);
  if (!code) {
    if (typeof event.body === 'string' &&
        (event.body.match(label) || event.body.match(candidate) ||
         event.body.toUpperCase().includes(campaign.prefix + '-'))) {
      return result('review', 'ambiguous-or-unrecognized-reference');
    }
    return result('ignore', 'no-campaign-reference');
  }
  const registered = state.visitStatus === 'matched';
  if (!registered && (state.visitStatus !== 'absent' || campaign.requireRegisteredVisit !== false)) {
    return result('review', 'visit-unconfirmed-or-conflicted', code);
  }
  const attribution = registered ? 'registered' : 'unverified';
  // A repeat touch can be logged without re-enrolling a contact or displacing
  // an existing responder. U stays unknown even for a registered visit.
  if (state.owner !== 'none' || state.entryAllowed !== true) {
    return result('record-only', 'owned-or-reentry-blocked', code, attribution);
  }
  return result('eligible', 'claim-required', code, attribution);
}
