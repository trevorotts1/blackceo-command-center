export const API = '/api/ad-to-text';

export type Answers = Record<string, string>;
export type Draft = { id: string; revision: number; step: number; answers: Answers; status: string; prefix: string; runId?: string };
export type KitItem = { variant: string; headline: string; body: string; url: string; imageUrl: string; width: number; height: number };
export type Session = {
  requiresNativeTranslation?: boolean;
  pilotEveryMessage?: boolean;
  inboundIssue?: {reason: 'delivery_readback_missing' | 'stop-not-enforced' | 'start-not-released' | 'stop-unclear'; observed: number; more?: boolean};
  heldNotice?: string;
  liveRevision?: number;
  contactsHeld?: boolean;
  mayBeOn?: boolean;
  notChecked?: boolean;
  lastChecked?: number;
  handoffs?: {id:string;state:string;due:number;assignee:string;overdue:number}[];
  commandOrigin: string; installationId: string;
  companyId: string; locationId: string; workspaceId: string; companyName: string;
  userId?: string; locationName?: string; boardUrl?: string;
  campaigns: { id: string; name: string; status: string; revision: number }[];
  draft: Draft;
  run?: { id: string; status: string; stages: Record<string, string>; issue?: string; kit?: KitItem[] };
  transfer?: { id: string; state: 'open' | 'reconcile' | 'reviewed'; expires: number; summary?: string };
  lines: string[]; calendars: { id: string; name: string; url: string }[];
  domain: string; guideBase: string; csrf: string;
};
export function notCheckedNote(lastChecked?: number) {
  const seen = lastChecked ? 'Last seen published at ' + new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit',hour12:true,timeZone:'America/New_York'}).format(lastChecked) + ' Eastern. ' : '';
  return seen + 'Ad to Text can no longer see whether the automation is still published in HighLevel. Replies are still on. To check, open the automation in HighLevel. To stop, press Pause.';
}
export type Counts = {
  pageViews: number; registeredVisits: number; taps: number;
  texts: number; leads: number; followUps: number; unverified: number; inboundReview: number;
  qualified: number; assisted: number; bookings: number; sales: number; refunds: number; handoffs: number;
  pendingAppointments: number; rescheduled: number; canceled: number; attended: number; noShows: number;
  pendingHandoffs: number; acceptedHandoffs: number; resolvedHandoffs: number;
};
export type Results = {
  rows: (Counts & { variant: string })[];
  totals: Counts;
  lastSync: string | null;
  lastEventReceived: string | null;
  timeZone: string;
  revisions: number[];
  pilot: boolean;
  trafficObserved: boolean;
  handoffOwner: string;
  money: { currency: string; grossMinor: number; refundsMinor: number; netMinor: number }[];
  review: { reason: string; count: number }[];
  sources: { provider: string; observedAt: string | null; state: string }[];
};

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly cause?: unknown) { super(message); }
}

type RequestMode = 'read' | 'write';

const SESSION_EXPIRED = 'Your session has expired. Reload the page and sign in again.';
const CHECK_SAVED = 'Check whether your changes were saved before trying again.';

function isAbortError(error: unknown) {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

function errorDetail(body: unknown) {
  if (body && typeof body === 'object') {
    const error = (body as { error?: unknown }).error;
    if (typeof error === 'string' && error.trim()) return error.trim();
  }
  return undefined;
}

function connectionMessage(write: boolean, reading = false) {
  const interrupted = 'The connection was interrupted' + (reading ? ' while reading the response' : '');
  if (write) return interrupted + '. Your changes may not have been saved. Check your connection, then check whether your changes were saved before trying again.';
  return interrupted + '. Check your connection and try again.';
}

async function send<T>(path: string, init: RequestInit | undefined, mode: RequestMode): Promise<T> {
  const write = mode === 'write';
  let response: Response;
  try {
    const headers = new Headers(init?.headers);
    headers.set('x-ats-workspace', sessionStorage.getItem('ats.workspace') || '');
    response = await fetch(API + path, { cache: 'no-store', credentials: 'same-origin', ...init, headers, redirect: 'error' });
  } catch (error) {
    if (isAbortError(error) || init?.signal?.aborted) throw error;
    throw new ApiError(connectionMessage(write), 0, error);
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (isAbortError(error) || init?.signal?.aborted) throw error;
    throw new ApiError(connectionMessage(write, true), response.status, error);
  }

  const trimmed = text.trim();
  let body: unknown;
  let isJson = false;
  if (trimmed) {
    try { body = JSON.parse(trimmed); isJson = true; } catch { /* Not JSON; reported below. */ }
  }

  if (response.ok) {
    if (!trimmed) return null as T;
    if (isJson) return body as T;
    const contentType = response.headers.get('content-type') || '';
    const page = /html/i.test(contentType) || trimmed.startsWith('<');
    if (page) throw new ApiError(write
      ? 'The server returned a web page instead of a confirmation. Your session may have expired. Reload the page and sign in again. Your changes may not have been saved. ' + CHECK_SAVED
      : 'The server returned a web page instead of the expected response. Your session may have expired. Reload the page and sign in again.', response.status);
    throw new ApiError(write
      ? 'The server returned an unexpected response. Your changes may not have been saved. ' + CHECK_SAVED
      : 'The server returned an unexpected response. Reload the page and try again.', response.status);
  }

  const detail = isJson ? errorDetail(body) : undefined;
  if (response.status === 401 || response.status === 419) throw new ApiError(SESSION_EXPIRED, response.status);
  if (response.status === 403) throw new ApiError(detail || 'Your session may have expired, or you may not have permission to do that. Reload the page and sign in again.', response.status);
  if (write && response.status >= 500) throw new ApiError('The server could not confirm your changes. ' + CHECK_SAVED, response.status);
  if (detail) throw new ApiError(detail, response.status);
  throw new ApiError('The server could not complete this request (HTTP ' + response.status + '). Try again.', response.status);
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method || 'GET').toUpperCase();
  return send<T>(path, init, method === 'GET' || method === 'HEAD' ? 'read' : 'write');
}

export function write<T>(path: string, csrf: string, data: object, method = 'POST'): Promise<T> {
  const form = data instanceof FormData;
  return send<T>(path, {
    method,
    headers: { 'X-ATS-CSRF': csrf, ...(form ? {} : { 'Content-Type': 'application/json' }) },
    body: form ? data : JSON.stringify(data),
  }, 'write');
}

export const campaignEndpoint = (id: string) => '/campaigns/' + encodeURIComponent(id);
export async function getSession(id?: string) {
  const session = await request<Session>('/session' + (id ? '?campaignId=' + encodeURIComponent(id) : ''));
  if (!session?.installationId || session.installationId !== sessionStorage.getItem('ats.installation') ||
      (id && session.draft.id !== id)) {
    throw new ApiError('Reopen this campaign from your Command Center.', 403);
  }
  return session;
}

export type UploadImage = (file: File, purpose: 'photo' | 'mockup') => Promise<void>;

export async function uploadAsset(file: File, campaignId: string, csrf: string, variant?: string, purpose: 'photo' | 'mockup' = 'photo') {
  const kind = variant ? 'art' : purpose;
  const MiB = 1024 * 1024;
  if (file.size <= 3 * MiB) {
    const form = new FormData();
    form.set('campaignId', campaignId);
    form.set('file', file);
    form.set('purpose', kind);
    if (variant) form.set('variant', variant);
    return write<{ assetId: string }>('/assets', csrf, form);
  }

  const uploadId = crypto.randomUUID();
  const chunkSize = 2 * MiB;
  const count = Math.ceil(file.size / chunkSize);
  for (let i = 0; i < count; i++) {
    await request('/upload/' + uploadId + '/' + i, {
      method: 'POST',
      headers: { 'X-ATS-CSRF': csrf, 'Content-Type': 'application/octet-stream' },
      body: file.slice(i * chunkSize, (i + 1) * chunkSize),
    });
  }
  return write<{ assetId: string }>('/assets', csrf, { uploadId, campaignId, variant, count, purpose: kind, mime: file.type });
}

export const message = (error: unknown) =>
  error instanceof ApiError && (error.status === 401 || error.status === 403)
    ? /Command Center/i.test(error.message) ? error.message : error.message + ' Reopen Ad to Text System from your Command Center to refresh access.'
    : error instanceof Error ? error.message : 'Something went wrong. Try again.';

export function safeLink(value?: string, local = false) {
  if (!value) return undefined;
  if (local && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')) return value;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}
