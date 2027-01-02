/**
 * Podcast guest mini app (F24): the one guest event sender.
 *
 * F52 and F35 import sendEvent from this file; they do not copy it.
 *
 * An event is the shared podcast-event shape (SPEC section 4 / card F42):
 * source 'podcast-event', an event_id made here, the event name, at, optional
 * job_id, contact_id and invitation_id, and data. The event FILE lands in the
 * events folder beside the job database FIRST; the same JSON is then posted to
 * the box's podcast hook (the OpenClaw gateway hooks route
 * podcast-intake-<client-slug>). When the post fails the file stays where it
 * is and the engine's job_events sweep picks it up later. When the event file
 * itself cannot be written the call throws, so a caller never shows a request
 * as received when it was never saved.
 */

import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { resolvePodcastDbPath } from '@/lib/podcast/db';
import { openclawConfigPath } from '@/lib/platform';

const EVENT_SOURCE = 'podcast-event';
const DEFAULT_GATEWAY_URL = 'ws://127.0.0.1:18789';
const POST_TIMEOUT_MS = 10_000;

export interface GuestEventResult {
  event_id: string;
  posted: boolean;
}

export interface GuestEventInput {
  job_id?: string;
  contact_id?: string;
  invitation_id?: string;
  [key: string]: unknown;
}

/** The events folder beside the job database (dirname of the podcast DB). */
function eventsDir(): string {
  return path.join(path.dirname(resolvePodcastDbPath()), 'events');
}

function makeEventId(): string {
  return `ge_${Date.now().toString(36)}_${randomBytes(8).toString('hex')}`;
}

function cleanId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * The box's podcast hook: the gateway hooks route named podcast-intake-<slug>
 * registered in openclaw.json, called with the hooks bearer token. Returns
 * null when the box has no registered route (the event file then waits for
 * the engine sweep).
 */
function resolvePodcastHook(): { url: string; token: string | null } | null {
  try {
    const rawGatewayUrl = process.env.OPENCLAW_GATEWAY_URL || DEFAULT_GATEWAY_URL;
    const gatewayUrl = rawGatewayUrl.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://');
    const configPath = openclawConfigPath();
    if (!fs.existsSync(configPath)) return null;
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      plugins?: { entries?: { webhooks?: { config?: { routes?: Record<string, unknown> } } } };
    };
    const routes = cfg?.plugins?.entries?.webhooks?.config?.routes;
    if (!routes || typeof routes !== 'object') return null;
    const routeId = Object.keys(routes).find((id) => id.startsWith('podcast-intake-'));
    if (!routeId) return null;
    const token = process.env.PODCAST_INTAKE_HOOK_SECRET?.trim() || null;
    return { url: `${gatewayUrl.replace(/\/+$/, '')}/hooks/${routeId}`, token };
  } catch {
    return null;
  }
}

/**
 * sendEvent(event, data): write the event file first, then post it to the
 * podcast hook. The file stays on disk whether or not the post succeeds, so a
 * short outage never loses the event and never handles it twice. Throws only
 * when the event file could not be saved: a resolved call means the event is
 * on disk for the engine sweep.
 */
export async function sendEvent(event: string, data: GuestEventInput = {}): Promise<GuestEventResult> {
  const eventId = makeEventId();
  const jobId = cleanId(data.job_id);
  const contactId = cleanId(data.contact_id);
  const invitationId = cleanId(data.invitation_id);
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === 'job_id' || key === 'contact_id' || key === 'invitation_id') continue;
    if (value !== undefined) rest[key] = value;
  }

  const record: Record<string, unknown> = {
    source: EVENT_SOURCE,
    event_id: eventId,
    event,
    at: new Date().toISOString(),
  };
  if (jobId) record.job_id = jobId;
  if (contactId) record.contact_id = contactId;
  if (invitationId) record.invitation_id = invitationId;
  if (Object.keys(rest).length > 0) record.data = rest;

  const body = JSON.stringify(record);
  const dir = eventsDir();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `${eventId}.json`), body, { mode: 0o600 });
  } catch {
    // Nothing reached the events folder: the request was not saved, so the
    // caller must not show the guest a receipt.
    throw new Error('guest event could not be saved');
  }

  const hook = resolvePodcastHook();
  if (!hook) return { event_id: eventId, posted: false };
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (hook.token) headers.Authorization = `Bearer ${hook.token}`;
    const res = await fetch(hook.url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    return { event_id: eventId, posted: res.ok };
  } catch {
    // The file stays in the events folder; the engine sweep picks it up later.
    return { event_id: eventId, posted: false };
  }
}
