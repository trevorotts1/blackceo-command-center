/**
 * WS5 step 1 — the seeded test database.
 *
 * Builds a real SQLite file in the lane's TMPDIR from
 * `fixtures/operator-workspaces.json` (63 rows measured read-only from the
 * operator Mac's live workspaces table, plus the Mac's 2 custom department
 * rows and the 3 double-case specialty spellings measured in its sops table).
 * The three screen renders read their API payloads from THIS database, never
 * from restated arrays, so the screens are exercised against the shape the
 * operator Mac actually has.
 *
 * Change NO production screen: this file and its neighbours are new tests.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import seed from './fixtures/operator-workspaces.json';

export interface SeedRow {
  slug: string;
  name: string;
  department_group: string;
  icon: string;
  active: boolean;
  source: string;
}

export const LABELS: Record<string, string> = {
  'leadership-planning': 'Leadership & Planning',
  'marketing-growth': 'Marketing & Growth',
  'sales-partnerships': 'Sales & Partnerships',
  'creative-media': 'Creative & Media',
  'technology-automation': 'Technology & Automation',
  'customer-success': 'Customer Success',
  'operations-delivery': 'Operations & Delivery',
  'finance-legal': 'Finance & Legal',
  'quality-reliability': 'Quality & Reliability',
  'personal-assistance': 'Personal Assistance',
  general: 'General',
};

/** The roster shape the box ends with: 10 heads + General + CEO + 3 kept by name. */
const ROSTER: { id: string; name: string; group: string }[] = [
  { id: 'main', name: 'CEO', group: '' },
  ...Object.keys(LABELS)
    .filter((g) => g !== 'general')
    .map((g) => ({ id: `dept-${g}`, name: `Head Of ${LABELS[g]}`, group: g })),
  { id: 'dept-general-task', name: 'Head Of General', group: 'general' },
  { id: 'dept-presentations', name: 'Presentations Specialist', group: 'creative-media' },
  { id: 'dept-podcast', name: 'Podcast Specialist', group: 'creative-media' },
  { id: 'dept-master-orchestrator', name: 'Master Orchestrator', group: 'leadership-planning' },
];

export const ROSTER_SIZE = ROSTER.length;

export function seedDir(): string {
  const root = process.env.TMPDIR;
  if (!root || !root.startsWith('/Volumes/mac mini m4/')) {
    throw new Error(`WS5: TMPDIR must be inside /Volumes/mac mini m4/ (got ${JSON.stringify(root)})`);
  }
  const dir = fs.mkdtempSync(path.join(root, 'ws5-seed-'));
  // Every worker process removes its own seeded dir; the lane stays clean.
  process.on('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });
  return dir;
}

export function buildSeedDb(): { dbPath: string; rows: SeedRow[]; rosterSize: number } {
  const rows = (seed as { rows: SeedRow[] }).rows;
  const dbPath = path.join(seedDir(), 'mission-control.db');
  fs.rmSync(dbPath, { force: true });
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE agents (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, workspace_id TEXT, status TEXT DEFAULT 'standby'
    );
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
      description TEXT, icon TEXT DEFAULT '📁', company_id TEXT DEFAULT 'default',
      sort_order INTEGER DEFAULT 1000, head_agent_id TEXT,
      archived_at TEXT, archived_reason TEXT,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
      original_slug TEXT, department_group TEXT
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT DEFAULT 'backlog',
      workspace_id TEXT, department TEXT
    );
  `);
  const insWs = db.prepare(
    `INSERT INTO workspaces (id, name, slug, description, icon, sort_order, head_agent_id, archived_at, department_group)
     VALUES (@id, @name, @slug, @desc, @icon, @sort, @head, @archived, @group)`,
  );
  const insAgent = db.prepare('INSERT INTO agents (id, name, workspace_id, status) VALUES (?,?,?,?)');
  rows.forEach((row, i) => {
    const head = row.department_group
      ? ROSTER.find((r) => r.group === row.department_group && r.id !== 'main')
      : undefined;
    insWs.run({
      id: `ws-${row.slug}`,
      name: row.name,
      slug: row.slug,
      desc: `${row.name} team`,
      icon: row.icon,
      sort: i,
      head: head?.id ?? null,
      archived: row.active ? null : 'operator',
      group: row.department_group || null,
    });
  });
  for (const r of ROSTER) insAgent.run(r.id, r.name, r.group ? `ws-${rows.find((x) => x.department_group === r.group)?.slug ?? r.group}` : null, 'standby');
  // every active workspace gets one specialist agent (the specialty the screen counts today)
  rows.filter((r) => r.active).forEach((r) => insAgent.run(`agent-${r.slug}`, `${r.name} Specialist`, `ws-${r.slug}`, 'standby'));
  // one live task per active workspace, half done
  const insTask = db.prepare('INSERT INTO tasks (id, title, status, workspace_id, department) VALUES (?,?,?,?,?)');
  rows.filter((r) => r.active).forEach((r, i) => {
    insTask.run(`t-${r.slug}-1`, `${r.name} task A`, 'done', `ws-${r.slug}`, r.slug);
    insTask.run(`t-${r.slug}-2`, `${r.name} task B`, 'in_progress', `ws-${r.slug}`, r.slug);
  });
  db.close();
  return { dbPath, rows, rosterSize: ROSTER_SIZE };
}

/** API payloads for `/api/workspaces?stats=true`, read from the seeded DB. */
export function workspacesStats(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  const rows = db.prepare(`
    SELECT w.id, w.name, w.slug, w.icon, w.sort_order, w.department_group,
           a.name AS head_agent_name
      FROM workspaces w LEFT JOIN agents a ON a.id = w.head_agent_id
     WHERE w.archived_at IS NULL
     ORDER BY w.sort_order ASC, w.name ASC
  `).all() as Record<string, unknown>[];
  const out = rows.map((w) => {
    const counts = db.prepare(`
      SELECT status, COUNT(*) c FROM tasks WHERE workspace_id = ? GROUP BY status
    `).all(w.id) as { status: string; c: number }[];
    const taskCounts = { backlog: 0, in_progress: 0, review: 0, blocked: 0, done: 0, total: 0 } as Record<string, number>;
    for (const c of counts) { if (c.status in taskCounts) taskCounts[c.status] = c.c; taskCounts.total += c.c; }
    const agentCount = (db.prepare('SELECT COUNT(*) c FROM agents WHERE workspace_id = ?').get(w.id) as { c: number }).c;
    return { ...w, taskCounts, agentCount };
  });
  db.close();
  return out;
}

/** Every active slug, as `/api/interview/canonical-departments` returns identities. */
export function canonicalIdentities(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  const rows = db.prepare('SELECT slug FROM workspaces WHERE archived_at IS NULL ORDER BY slug').all() as { slug: string }[];
  db.close();
  return rows.map((r) => ({ id: r.slug }));
}

export function rosterCount(): { roster: number; specialists: number } {
  return { roster: ROSTER_SIZE, specialists: ROSTER_SIZE + seed.rows.filter((r) => r.active).length };
}
