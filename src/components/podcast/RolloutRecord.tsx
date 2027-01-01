import fs from 'fs';
import path from 'path';
import { headers } from 'next/headers';
import { ShieldCheck } from 'lucide-react';
import { isOperatorRequest } from '@/lib/podcast/auth';
import { resolvePodcastDbPath } from '@/lib/podcast/db';
import { absoluteTime, relativeTime } from '@/lib/podcast/format';

/**
 * F57 rollout record panel, mounted on the operator page only.
 *
 * Reads rollout-record.json beside the job database (written there by the
 * engine's rollout record script) and shows the client and business name,
 * the survey version, the active (Published) workflows, the show's
 * destination and the last successful update. A missing or unreadable file
 * says so plainly instead of showing blanks or zeros. Field names are read
 * defensively because the writer is a separate feature on the same wave.
 */

interface RolloutWorkflow {
  name: string;
  state: string;
}

const ACTIVE_STATES = new Set(['published', 'active', 'live', 'on']);

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function scalarText(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function pickText(obj: Record<string, unknown> | null, keys: string[]): string | null {
  if (!obj) return null;
  for (const key of keys) {
    if (!(key in obj)) continue;
    const value = obj[key];
    const direct = scalarText(value);
    if (direct) return direct;
    const nested = asObject(value);
    if (nested) {
      const inner = pickText(nested, ['name', 'label', 'value', 'title', 'version', 'id']);
      if (inner) return inner;
    }
  }
  return null;
}

function pickWorkflows(record: Record<string, unknown>): RolloutWorkflow[] {
  const raw =
    record.workflows ??
    record.podcast_workflows ??
    record.podcastWorkflows ??
    record.active_workflows ??
    record.activeWorkflows;
  const out: RolloutWorkflow[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const name = scalarText(item);
      if (name) {
        out.push({ name, state: 'Published' });
        continue;
      }
      const obj = asObject(item);
      if (!obj) continue;
      const label = pickText(obj, ['name', 'title', 'workflow', 'workflow_name', 'id']);
      let state = pickText(obj, ['state', 'status', 'publication_state']);
      if (!state && typeof obj.published === 'boolean') {
        state = obj.published ? 'Published' : 'Draft';
      }
      if (label) out.push({ name: label, state: state ?? 'Unknown' });
    }
    return out;
  }
  const map = asObject(raw);
  if (map) {
    for (const [name, value] of Object.entries(map)) {
      let state = scalarText(value);
      if (!state && typeof value === 'boolean') state = value ? 'Published' : 'Draft';
      if (!state) {
        const nested = asObject(value);
        state = pickText(nested, ['state', 'status', 'publication_state']);
        if (!state && nested && typeof nested.published === 'boolean') {
          state = nested.published ? 'Published' : 'Draft';
        }
      }
      out.push({ name, state: state ?? 'Unknown' });
    }
  }
  return out;
}

function pickDestination(record: Record<string, unknown>): string | null {
  const raw =
    record.destination ??
    record.show_destination ??
    record.showDestination ??
    record.show_channel ??
    record.showChannel ??
    record.channel;
  const direct = scalarText(raw);
  if (direct) return direct;
  const obj = asObject(raw);
  if (obj) {
    const name = pickText(obj, ['channel_name', 'show_name', 'name', 'label', 'channel', 'show']);
    const id = pickText(obj, ['channel_id', 'channelId', 'podbean_channel_id', 'id']);
    if (name && id && !name.includes(id)) return `${name} (${id})`;
    if (name) return name;
    if (id) return id;
  }
  return pickText(record, ['channel_name', 'channelName', 'show_channel', 'channel_id', 'channelId']);
}

function pickLastUpdate(record: Record<string, unknown>): string | null {
  return pickText(record, [
    'last_successful_update',
    'lastSuccessfulUpdate',
    'last_successful_update_at',
    'last_update',
    'lastUpdate',
    'updated_at',
    'checked_at',
  ]);
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-label text-gray-500">{label}</dt>
      <dd className="mt-0.5 text-body font-medium text-gray-900 break-words">{value}</dd>
    </div>
  );
}

export default async function RolloutRecord() {
  const { operator } = isOperatorRequest(await headers());
  if (!operator) return null;

  const recordPath = path.join(path.dirname(resolvePodcastDbPath()), 'rollout-record.json');
  let record: Record<string, unknown> | null = null;
  let unreadable = false;
  try {
    if (fs.existsSync(recordPath)) {
      const parsed: unknown = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      record = asObject(parsed);
      if (record === null) unreadable = true;
    }
  } catch {
    unreadable = true;
  }

  if (record === null) {
    return (
      <section
        aria-label="Rollout record"
        className="mt-8 rounded-2xl border border-gray-200 bg-white p-4 sm:p-5 shadow-card"
      >
        <h2 className="text-section text-gray-900">Rollout record</h2>
        <p className="mt-1 text-caption text-gray-600 max-w-2xl">
          {unreadable
            ? 'The rollout record file could not be read. Nothing is shown until it reads again.'
            : 'No rollout record yet. The record is written beside the job database after a rollout.'}
        </p>
      </section>
    );
  }

  const clientLabel = pickText(record, ['client_label', 'clientLabel', 'client_name', 'client']);
  const businessName = pickText(record, [
    'business_name',
    'businessName',
    'business',
    'company_name',
    'company',
  ]);
  const surveyVersion = pickText(record, ['survey_version', 'surveyVersion']);
  const destination = pickDestination(record);
  const lastUpdate = pickLastUpdate(record);
  const workflows = pickWorkflows(record);
  const activeWorkflows = workflows.filter((w) => ACTIVE_STATES.has(w.state.toLowerCase()));

  return (
    <section
      aria-label="Rollout record"
      className="mt-8 rounded-2xl border border-gray-200 bg-white p-4 sm:p-5 shadow-card"
    >
      <div className="flex items-center gap-2">
        <ShieldCheck className="h-5 w-5 text-emerald-600" aria-hidden="true" />
        <h2 className="text-section text-gray-900">Rollout record</h2>
      </div>
      <p className="mt-1 text-caption text-gray-500">
        What this client is running, read from rollout-record.json beside the job database.
      </p>

      <dl className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Client" value={clientLabel ?? 'Not recorded'} />
        <Field label="Business name" value={businessName ?? 'Not recorded'} />
        <Field label="Survey version" value={surveyVersion ?? 'Not recorded'} />
        <Field label="Show destination" value={destination ?? 'Not recorded'} />
        <Field
          label="Last successful update"
          value={
            lastUpdate
              ? `${relativeTime(lastUpdate)} (${absoluteTime(lastUpdate)})`
              : 'Not recorded'
          }
        />
      </dl>

      <div className="mt-4">
        <div className="text-label text-gray-500">Active workflows</div>
        {activeWorkflows.length === 0 ? (
          <p className="mt-1 text-caption text-gray-500">None published yet.</p>
        ) : (
          <ul className="mt-1 flex flex-wrap gap-2">
            {activeWorkflows.map((workflow) => (
              <li
                key={workflow.name}
                className="inline-flex items-center rounded-full bg-emerald-50 px-2.5 py-0.5 text-badge text-emerald-700"
              >
                {workflow.name}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
