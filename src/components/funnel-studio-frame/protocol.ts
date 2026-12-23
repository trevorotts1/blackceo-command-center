/**
 * F118: the frame page's pure rules. The app's address, the pass message and the
 * one origin check live here so the page and its test share them.
 */

export const APP_FRAME_MESSAGE_PASS = 'ufa:pass';
export const APP_FRAME_MESSAGE_REQUEST_PASS = 'ufa:request-pass';
export const APP_FRAME_MESSAGE_READY = 'ufa:ready';
export const APP_PHONE_BREAKPOINT = 768;
export const APP_REACH_TIMEOUT_MS = 8_000;

export interface FunnelStudioPass {
  company_id: string;
  owner_id: string;
  pass_id: string;
  issued_at: string;
  expires_at: string;
  audience: string;
  box_id: string;
  signature: string;
}

const PASS_FIELDS: readonly (keyof FunnelStudioPass)[] = [
  'company_id',
  'owner_id',
  'pass_id',
  'issued_at',
  'expires_at',
  'audience',
  'box_id',
  'signature',
];
const ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;

/** The app's https address as origin + path without a trailing slash, or null. */
export function appBaseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function appOriginOf(appAddress: string): string | null {
  const base = appBaseUrl(appAddress);
  if (!base) return null;
  try {
    return new URL(base).origin;
  } catch {
    return null;
  }
}

export function safeCampaignId(raw: string | null | undefined): string | null {
  return typeof raw === 'string' && ID.test(raw) ? raw : null;
}

/** The framed app's entry: /embed, with the campaign in the query when one is named. */
export function appEmbedUrl(appAddress: string, campaignId?: string | null): string | null {
  const base = appBaseUrl(appAddress);
  if (!base) return null;
  try {
    const url = new URL('/embed', base);
    const campaign = safeCampaignId(campaignId);
    if (campaign) url.searchParams.set('campaign', campaign);
    return url.toString();
  } catch {
    return null;
  }
}

/** Where a phone posts the pass: the app's own top-page sign-in route. */
export function appSessionUrl(appAddress: string): string | null {
  const base = appBaseUrl(appAddress);
  if (!base) return null;
  try {
    return new URL('/api/session', base).toString();
  } catch {
    return null;
  }
}

/** The app's own top-page address, for "open in its own tab". */
export function appOwnUrl(appAddress: string): string | null {
  const base = appBaseUrl(appAddress);
  if (!base) return null;
  try {
    return new URL('/', base).toString();
  } catch {
    return null;
  }
}

export function parsePass(raw: unknown): FunnelStudioPass | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const pass = {} as FunnelStudioPass;
  for (const field of PASS_FIELDS) {
    const value = record[field];
    if (typeof value !== 'string' || value.length === 0) return null;
    pass[field] = value;
  }
  return pass;
}

export function isPhoneWidth(width: number): boolean {
  return width < APP_PHONE_BREAKPOINT;
}

/** F118-A1: paired always shows; unpaired keeps F54's rule. */
export function funnelStudioEntryShows(paired: boolean, campaignEntryShows: boolean): boolean {
  return paired || campaignEntryShows;
}

/** The action for a browser message: only the app's own address is heard. */
export function frameMessageAction(
  origin: string,
  data: unknown,
  appOrigin: string | null,
): 'send-pass' | 'ignore' {
  if (!appOrigin || origin !== appOrigin) return 'ignore';
  if (!data || typeof data !== 'object') return 'ignore';
  const type = (data as { type?: unknown }).type;
  return type === APP_FRAME_MESSAGE_READY || type === APP_FRAME_MESSAGE_REQUEST_PASS ? 'send-pass' : 'ignore';
}

export function passMessage(pass: FunnelStudioPass): { type: string; pass: FunnelStudioPass } {
  return { type: APP_FRAME_MESSAGE_PASS, pass };
}
