export const API = '/api/ad-to-text';

export type Answers = Record<string, string>;
export type Draft = { id: string; revision: number; step: number; answers: Answers; status: string; prefix: string; runId?: string };
export type KitItem = { variant: string; headline: string; body: string; url: string; imageUrl: string; width: number; height: number };
export type Session = {
  pilotEveryMessage?: boolean;
  inboundIssue?: {reason: 'delivery_readback_missing'; observed: number};
  liveRevision?: number;
  handoffs?: {id:string;state:string;due:number;assignee:string;overdue:number}[];
  companyId: string; locationId: string; workspaceId: string; companyName: string;
  userId?: string; locationName?: string; boardUrl?: string;
  campaigns: { id: string; name: string; status: string; revision: number }[];
  draft: Draft;
  run?: { id: string; status: string; stages: Record<string, string>; issue?: string; kit?: KitItem[] };
  transfer?: { id: string; state: 'open' | 'reconcile' | 'reviewed'; expires: number; summary?: string };
  lines: string[]; calendars: { id: string; name: string; url: string }[];
  domain: string; guideBase: string; csrf: string;
};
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
  constructor(message: string, readonly status: number) { super(message); }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(API + path, { cache: 'no-store', credentials: 'same-origin', ...init });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(body?.error || 'The server could not complete this request. Try again.', response.status);
  return body as T;
}

export function write<T>(path: string, csrf: string, data: object, method = 'POST'): Promise<T> {
  const form = data instanceof FormData;
  return request<T>(path, {
    method,
    headers: { 'X-ATS-CSRF': csrf, ...(form ? {} : { 'Content-Type': 'application/json' }) },
    body: form ? data : JSON.stringify(data),
  });
}

export const campaignEndpoint = (id: string) => '/campaigns/' + encodeURIComponent(id);
export const getSession = (id?: string) => request<Session>('/session' + (id ? '?campaignId=' + encodeURIComponent(id) : ''));
export const message = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong. Try again.';

export function safeLink(value?: string, local = false) {
  if (!value) return undefined;
  if (local && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')) return value;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}
