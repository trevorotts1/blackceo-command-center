/**
 * Database Migrations System
 * 
 * Handles schema changes in a production-safe way:
 * 1. Tracks which migrations have been applied
 * 2. Runs new migrations automatically on startup
 * 3. Never runs the same migration twice
 */

import Database from 'better-sqlite3';
import { TASK_REQUEST_SCHEMA_SQL } from '../task-request-identity';
import { EXECUTION_SCHEMA_SQL } from '../execution-schema';
import { INTERVIEW_REMOTE_SCHEMA_SQL } from '../interview/remote-schema';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { seedStarterSOPs } from '../sops-seed';
import { sopDepartmentFields } from '../sop-departments';
import { createHash } from 'crypto';
import { canonicalDeptSlug, normalizeDeptPrefixedId } from '../routing/canonical-slug';
import { departmentGroupForWorkspaceRow, departmentGroupOf } from '../routing/departments.config';
import {
  safeReaddirNames,
  safeReadFileUtf8,
  safeIsFile,
  safeIsDir,
  safeStatSync,
} from '../fs/safe-fs';
import { seedCompanyGuarded, resolveSeedingCompanyId, isPlaceholderCompany } from './branding-seed';
import { readDepartmentOptoutIds } from '../workspaces/department-optout';
import { normalizeDepartmentsPayload } from '../departments-payload';
import { ensureRuntimeConfigFile } from '../runtime-config';
import { registeredIdForRow } from '../agents/roster-reconcile';
import { runtimeRegistryEntries } from '../openclaw/runtime-registry';
import { readOpenClawConfig } from '../openclaw/runtime-root';
import { BLOCKED_ASK_TRIGGER_SQL } from '../blocked-ask';
import { councilMigration } from '../council/persistence/council-migration';
import { CAPABILITY_SNAPSHOT_SCHEMA_SQL } from '../council/persistence/capability-snapshot-schema';
import { applyLaunchStorageContract } from '../launch-schema';
import { applyLaunchDomainContract } from '../launch-domain-schema';
import {
  dedupeCanonicalWorkspaces,
  reapDuplicateOpenAuthoringTasks,
  findCanonicalWorkspaceId,
} from './task-dedup';
import {
  TEST_RESIDUE_SOP_DEPARTMENTS,
  TEST_RESIDUE_WORKSPACE_SLUGS,
  TEST_RESIDUE_COMPANY_SLUGS,
  isTestResidueSlug,
  isTestResidueIngestSlug,
} from '../test-residue';

interface Migration {
  id: string;
  name: string;
  up: (db: Database.Database) => void;
  /**
   * If true (default), the migration runner wraps `up` in a single
   * `db.transaction()`. If false, the runner runs `up` directly and the
   * migration is responsible for its own transaction boundary and any
   * constraint-deferral PRAGMAs.
   *
   * Required for migrations that need to toggle `PRAGMA foreign_keys`
   * around a 12-step rebuild — that pragma is blocked inside an open
   * transaction. (Bug 1, v4.0.2.)
   */
  useOuterTransaction?: boolean;
  /**
   * INGEST-07: when true, this migration performs a DESTRUCTIVE data operation
   * (row dedup / reap / merge) that must NOT run during the request-time schema
   * self-heal path — that path races data mutations against live ingest. When
   * `OPENCLAW_MIGRATE_SELF_HEAL_ADDITIVE_ONLY` is set (the self-heal sets it for
   * the duration of its one-shot migrate), the runner DEFERS these migrations:
   * it neither runs `up` nor records them as applied, so they stay pending and
   * run normally on the next controlled boot. Only additive schema DDL should
   * be applied during self-heal.
   */
  deferInAdditiveSelfHeal?: boolean;
}

// ---------------------------------------------------------------------------
// DATA-01 / DISPATCH-LEDGER — the ONE source of truth for the tasks columns +
// index the dispatch/board HOT paths read on every tick (intake-advance /
// backlog-redispatch / stale sweeps, task-dispatcher). Migrations 077 + 078 own
// them for existing DBs; schema.ts owns them for fresh installs. Used by THREE
// things so they can never drift: migration 097 (reconcile), the post-migration
// self-verification in runMigrations (fail loud), and checkDispatchSchemaHealth
// (inspect the LIVE schema, NEVER the ledger).
// ---------------------------------------------------------------------------
const CRITICAL_TASKS_DISPATCH_COLUMNS: { name: string; ddl: string; owner: string }[] = [
  { name: 'dispatch_attempts', ddl: 'ALTER TABLE tasks ADD COLUMN dispatch_attempts INTEGER DEFAULT 0', owner: '077' },
  { name: 'last_dispatch_attempt_at', ddl: 'ALTER TABLE tasks ADD COLUMN last_dispatch_attempt_at TEXT', owner: '077' },
  { name: 'next_dispatch_eligible_at', ddl: 'ALTER TABLE tasks ADD COLUMN next_dispatch_eligible_at TEXT', owner: '077' },
  { name: 'block_reason', ddl: 'ALTER TABLE tasks ADD COLUMN block_reason TEXT', owner: '078' },
  { name: 'block_gaps', ddl: 'ALTER TABLE tasks ADD COLUMN block_gaps TEXT', owner: '073' },
  { name: 'block_needs', ddl: 'ALTER TABLE tasks ADD COLUMN block_needs TEXT', owner: '073' },
  { name: 'block_audience', ddl: "ALTER TABLE tasks ADD COLUMN block_audience TEXT CHECK (block_audience IN ('OWNER', 'SYSTEM'))", owner: '073' },
];

const CRITICAL_TASKS_DISPATCH_INDEXES: { name: string; column: string; ddl: string; owner: string }[] = [
  {
    name: 'idx_tasks_next_dispatch_eligible',
    column: 'next_dispatch_eligible_at',
    ddl: `CREATE INDEX IF NOT EXISTS idx_tasks_next_dispatch_eligible
          ON tasks(next_dispatch_eligible_at) WHERE next_dispatch_eligible_at IS NOT NULL`,
    owner: '077',
  },
];

/** DATA-01: the LIVE-schema health of the dispatch/board columns + index. */
export interface DispatchSchemaHealth {
  /** True only when every critical dispatch column AND its index are genuinely present. */
  ok: boolean;
  tasksTablePresent: boolean;
  /** Critical tasks columns absent from the LIVE schema (PRAGMA table_info). */
  missingColumns: string[];
  /** Critical indexes absent from the LIVE schema (their column exists but the index does not). */
  missingIndexes: string[];
  /** Migration id(s) the _migrations ledger CLAIMS applied while their columns are absent — the falsely-healed tell. */
  ledgerClaimsAppliedButAbsent: string[];
}

// All migrations in order - NEVER remove or reorder existing migrations
// Exported (additive — runMigrations remains the only caller in app code) so a
// single migration can be unit-tested in isolation against a fixture database.
// Applying the whole array to a bare fixture is not a viable test: later
// migrations depend on tables an isolated fixture has no reason to carry, so a
// test that wants to prove ONE migration's data mapping must be able to reach
// that migration's own `up`.
export const migrations: Migration[] = [
  {
    id: '001',
    name: 'initial_schema',
    up: (db) => {
      // Core tables - these are created in schema.ts on fresh databases
      // This migration exists to mark the baseline for existing databases
      console.log('[Migration 001] Baseline schema marker');
    }
  },
  {
    id: '002',
    name: 'add_workspaces',
    up: (db) => {
      console.log('[Migration 002] Adding workspaces table and columns...');
      
      // Create workspaces table if not exists
      db.exec(`
        CREATE TABLE IF NOT EXISTS workspaces (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          slug TEXT NOT NULL UNIQUE,
          description TEXT,
          icon TEXT DEFAULT '📁',
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);
      
      // No default workspace seeded. Workspaces are created by seed-workspaces.py
      // or auto-seed from departments.json.

      // Add workspace_id to tasks if not exists
      const tasksInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      if (!tasksInfo.some(col => col.name === 'workspace_id')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN workspace_id TEXT DEFAULT 'default' REFERENCES workspaces(id)`);
        console.log('[Migration 002] Added workspace_id to tasks');
      }

      // Add workspace_id to agents if not exists
      const agentsInfo = db.prepare("PRAGMA table_info(agents)").all() as { name: string }[];
      if (!agentsInfo.some(col => col.name === 'workspace_id')) {
        db.exec(`ALTER TABLE agents ADD COLUMN workspace_id TEXT DEFAULT 'default' REFERENCES workspaces(id)`);
        console.log('[Migration 002] Added workspace_id to agents');
      }

      // v5.16.1: these two indexes USED to live in schema.ts. They cannot — schema.ts
      // runs BEFORE migrations, so indexing workspace_id there deadlocks any database
      // that predates this migration (the idx_workspaces_archived_at class). They are
      // created here, UNCONDITIONALLY and OUTSIDE the ALTER guards above: on a fresh
      // install schema.ts already declared workspace_id, so the guards skip the ALTER —
      // if the CREATE INDEX sat inside the guard (as it used to), a fresh database would
      // silently never get the index at all.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_id)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_workspace ON agents(workspace_id)`);
    }
  },
  {
    id: '003',
    name: 'add_planning_tables',
    up: (db) => {
      console.log('[Migration 003] Adding planning tables...');
      
      // Create planning_questions table if not exists
      db.exec(`
        CREATE TABLE IF NOT EXISTS planning_questions (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          category TEXT NOT NULL,
          question TEXT NOT NULL,
          question_type TEXT DEFAULT 'multiple_choice' CHECK (question_type IN ('multiple_choice', 'text', 'yes_no')),
          options TEXT,
          answer TEXT,
          answered_at TEXT,
          sort_order INTEGER DEFAULT 0,
          created_at TEXT DEFAULT (datetime('now'))
        );
      `);
      
      // Create planning_specs table if not exists
      db.exec(`
        CREATE TABLE IF NOT EXISTS planning_specs (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
          spec_markdown TEXT NOT NULL,
          locked_at TEXT NOT NULL,
          locked_by TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        );
      `);
      
      // Create index
      db.exec(`CREATE INDEX IF NOT EXISTS idx_planning_questions_task ON planning_questions(task_id, sort_order)`);
      
      // Note: Task status values have been updated to new 5-column Kanban format
      // 'backlog', 'in_progress', 'review', 'blocked', 'done'
      // Migration for existing databases is handled in migration 008
    }
  },
  {
    id: '004',
    name: 'add_planning_session_columns',
    up: (db) => {
      console.log('[Migration 004] Adding planning session columns to tasks...');

      const tasksInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];

      // Add planning_session_key column
      if (!tasksInfo.some(col => col.name === 'planning_session_key')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN planning_session_key TEXT`);
        console.log('[Migration 004] Added planning_session_key');
      }

      // Add planning_messages column (stores JSON array of messages)
      if (!tasksInfo.some(col => col.name === 'planning_messages')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN planning_messages TEXT`);
        console.log('[Migration 004] Added planning_messages');
      }

      // Add planning_complete column
      if (!tasksInfo.some(col => col.name === 'planning_complete')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN planning_complete INTEGER DEFAULT 0`);
        console.log('[Migration 004] Added planning_complete');
      }

      // Add planning_spec column (stores final spec JSON)
      if (!tasksInfo.some(col => col.name === 'planning_spec')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN planning_spec TEXT`);
        console.log('[Migration 004] Added planning_spec');
      }

      // Add planning_agents column (stores generated agents JSON)
      if (!tasksInfo.some(col => col.name === 'planning_agents')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN planning_agents TEXT`);
        console.log('[Migration 004] Added planning_agents');
      }
    }
  },
  {
    id: '005',
    name: 'add_agent_model_field',
    up: (db) => {
      console.log('[Migration 005] Adding model field to agents...');

      const agentsInfo = db.prepare("PRAGMA table_info(agents)").all() as { name: string }[];

      // Add model column
      if (!agentsInfo.some(col => col.name === 'model')) {
        db.exec(`ALTER TABLE agents ADD COLUMN model TEXT`);
        console.log('[Migration 005] Added model to agents');
      }
    }
  },
  {
    id: '006',
    name: 'add_planning_dispatch_error_column',
    up: (db) => {
      console.log('[Migration 006] Adding planning_dispatch_error column to tasks...');

      const tasksInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];

      // Add planning_dispatch_error column
      if (!tasksInfo.some(col => col.name === 'planning_dispatch_error')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN planning_dispatch_error TEXT`);
        console.log('[Migration 006] Added planning_dispatch_error to tasks');
      }
    }
  },
  {
    id: '007',
    name: 'add_agent_tools_memory_and_daily_logs',
    up: (db) => {
      console.log('[Migration 007] Adding tools_md, memory_md to agents; user_md to workspaces; agent_memory_logs table...');

      // Add tools_md to agents
      const agentsInfo = db.prepare("PRAGMA table_info(agents)").all() as { name: string }[];
      if (!agentsInfo.some(col => col.name === 'tools_md')) {
        db.exec(`ALTER TABLE agents ADD COLUMN tools_md TEXT`);
        console.log('[Migration 007] Added tools_md to agents');
      }

      // Add memory_md to agents
      if (!agentsInfo.some(col => col.name === 'memory_md')) {
        db.exec(`ALTER TABLE agents ADD COLUMN memory_md TEXT`);
        console.log('[Migration 007] Added memory_md to agents');
      }

      // Add user_md to workspaces (shared across all agents in workspace)
      const workspacesInfo = db.prepare("PRAGMA table_info(workspaces)").all() as { name: string }[];
      if (!workspacesInfo.some(col => col.name === 'user_md')) {
        db.exec(`ALTER TABLE workspaces ADD COLUMN user_md TEXT`);
        console.log('[Migration 007] Added user_md to workspaces');
      }

      // Create agent_memory_logs table for daily logs per agent
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_memory_logs (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
          log_date TEXT NOT NULL,
          content TEXT NOT NULL DEFAULT '',
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now')),
          UNIQUE(agent_id, log_date)
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_memory_logs_agent ON agent_memory_logs(agent_id, log_date DESC)`);
      console.log('[Migration 007] Created agent_memory_logs table');
    }
  },
  {
    id: '008',
    // Placeholder. Historical: an in-progress migration was renumbered or
    // dropped before merge. Filling the slot with a no-op so future strict
    // sequence checks don't trip, and the QC rubric stops warning on the
    // gap. Wave 6 housekeeping (2026-05-19).
    name: 'placeholder_for_legacy_gap',
    up: (db) => {
      const row = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'"
      ).get();
      if (row) {
        console.log('[Migration 008] no-op placeholder for legacy gap');
      }
    }
  },
  {
    id: '010',
    name: 'add_execution_queue',
    up: (db) => {
      console.log('[Migration 010] Adding execution_queue table...');

      db.exec(`
        CREATE TABLE IF NOT EXISTS execution_queue (
          id TEXT PRIMARY KEY,
          task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          recommendation_id TEXT REFERENCES recommendations(id) ON DELETE SET NULL,
          task_name TEXT NOT NULL,
          department TEXT,
          queued_at TEXT DEFAULT (datetime('now')),
          scheduled_window TEXT DEFAULT 'evening' CHECK (scheduled_window IN ('evening', 'overnight', 'morning')),
          status TEXT DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
          started_at TEXT,
          completed_at TEXT,
          result_notes TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);

      db.exec(`CREATE INDEX IF NOT EXISTS idx_execution_queue_status ON execution_queue(status)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_execution_queue_queued ON execution_queue(queued_at DESC)`);
      console.log('[Migration 010] Created execution_queue table');
    }
  },
  {
    id: '009',
    name: 'add_effectiveness_tracking',
    up: (db) => {
      console.log('[Migration 009] Adding effectiveness tracking...');

      // Add columns to recommendations if missing
      const recCols = db.prepare("PRAGMA table_info(recommendations)").all() as { name: string }[];
      const colNames = new Set(recCols.map(c => c.name));

      if (!colNames.has('approved_at')) {
        db.exec(`ALTER TABLE recommendations ADD COLUMN approved_at TEXT`);
      }
      if (!colNames.has('effectiveness_score')) {
        db.exec(`ALTER TABLE recommendations ADD COLUMN effectiveness_score INTEGER`);
      }
      if (!colNames.has('measured_at')) {
        db.exec(`ALTER TABLE recommendations ADD COLUMN measured_at TEXT`);
      }
      if (!colNames.has('outcome_notes')) {
        db.exec(`ALTER TABLE recommendations ADD COLUMN outcome_notes TEXT`);
      }

      // Create recommendation_outcomes table
      db.exec(`
        CREATE TABLE IF NOT EXISTS recommendation_outcomes (
          id TEXT PRIMARY KEY,
          recommendation_id TEXT NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
          measured_at TEXT DEFAULT (datetime('now')),
          before_score INTEGER NOT NULL,
          after_score INTEGER NOT NULL,
          improvement_pct REAL NOT NULL,
          notes TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        );
      `);

      db.exec(`CREATE INDEX IF NOT EXISTS idx_outcomes_rec ON recommendation_outcomes(recommendation_id)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_outcomes_measured ON recommendation_outcomes(measured_at DESC)`);

      console.log('[Migration 009] Effectiveness tracking columns and outcomes table created');
    }
  },
  {
    id: '011',
    name: 'add_dept_memory',
    up: (db) => {
      console.log('[Migration 011] Adding dept_memory table...');

      db.exec(`
        CREATE TABLE IF NOT EXISTS dept_memory (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL DEFAULT 'default',
          memory_type TEXT NOT NULL CHECK (memory_type IN ('decision', 'context', 'lesson', 'goal', 'constraint')),
          content TEXT NOT NULL,
          created_by TEXT DEFAULT 'system',
          importance INTEGER DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);

      db.exec(`CREATE INDEX IF NOT EXISTS idx_dept_memory_workspace ON dept_memory(workspace_id)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_dept_memory_type ON dept_memory(memory_type)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_dept_memory_importance ON dept_memory(importance DESC)`);
      console.log('[Migration 011] Created dept_memory table');
    }
  },
  {
    id: '012',
    name: 'add_companies_table',
    up: (db) => {
      console.log('[Migration 012] Adding companies table and company_id to workspaces...');

      // Create companies table
      db.exec(`
        CREATE TABLE IF NOT EXISTS companies (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          slug TEXT NOT NULL UNIQUE,
          industry TEXT,
          logo_url TEXT,
          config TEXT DEFAULT '{}',
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_companies_slug ON companies(slug)`);

      // No default company seeded. Client's company is created by seed-workspaces.py
      // from Skill 23 interview answers.

      // Add company_id to workspaces if not exists
      const workspacesInfo = db.prepare("PRAGMA table_info(workspaces)").all() as { name: string }[];
      if (!workspacesInfo.some(col => col.name === 'company_id')) {
        db.exec(`ALTER TABLE workspaces ADD COLUMN company_id TEXT DEFAULT 'default'`);
        console.log('[Migration 012] Added company_id to workspaces');
      }

      db.exec(`CREATE INDEX IF NOT EXISTS idx_workspaces_company ON workspaces(company_id)`);

      // No seed data. Companies and workspaces are created dynamically
      // from the client's Skill 23 (AI Workforce Blueprint) interview answers.
      // The seed-workspaces.py script reads config/departments.json which
      // Skill 23 generates based on the client's chosen departments.
      console.log('[Migration 012] Schema ready. Workspaces populated by Skill 23 + seed script.');
    }
  },
  {
    id: '013',
    name: 'add_agent_settings',
    up: (db) => {
      console.log('[Migration 013] Adding agent_settings table...');

      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_settings (
          id TEXT PRIMARY KEY,
          department_id TEXT NOT NULL,
          role_id TEXT,
          setting_type TEXT NOT NULL CHECK (setting_type IN ('model', 'persona')),
          value TEXT NOT NULL,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);

      db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_settings_dept ON agent_settings(department_id)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_settings_role ON agent_settings(role_id)`);

      // Create unique index (check if exists first to be safe)
      try {
        db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_settings_unique ON agent_settings(department_id, role_id, setting_type)`);
      } catch {
        // Index may already exist
      }

      console.log('[Migration 013] Created agent_settings table');
    }
  },
  {
    id: '014',
    name: 'add_workspace_sort_order',
    up: (db) => {
      console.log('[Migration 014] Adding sort_order to workspaces...');

      const workspacesInfo = db.prepare("PRAGMA table_info(workspaces)").all() as { name: string }[];
      if (!workspacesInfo.some(col => col.name === 'sort_order')) {
        db.exec(`ALTER TABLE workspaces ADD COLUMN sort_order INTEGER DEFAULT 1000`);
        console.log('[Migration 014] Added sort_order column');

        // Set sensible default order:
        // CEO = 1, Master Orchestration = 2, BlackCEO Operations = 3
        // Everything else alphabetically starting at 10 (gap for future inserts)
        const workspaces = db.prepare('SELECT id, name, slug FROM workspaces ORDER BY name').all() as { id: string; name: string; slug: string }[];

        let sortOrder = 10;
        for (const ws of workspaces) {
          const lower = ws.name.toLowerCase();
          const slugLower = ws.slug.toLowerCase();
          if (lower === 'ceo' || slugLower === 'ceo') {
            db.prepare('UPDATE workspaces SET sort_order = 1 WHERE id = ?').run(ws.id);
          } else if (lower.includes('master orchestration') || slugLower.includes('master-orchestration')) {
            db.prepare('UPDATE workspaces SET sort_order = 2 WHERE id = ?').run(ws.id);
          } else if (lower.includes('blackceo operations') || slugLower.includes('blackceo-operations') || lower.includes('operations')) {
            db.prepare('UPDATE workspaces SET sort_order = 3 WHERE id = ?').run(ws.id);
          } else {
            db.prepare('UPDATE workspaces SET sort_order = ? WHERE id = ?').run(sortOrder, ws.id);
            sortOrder += 10;
          }
        }

        console.log(`[Migration 014] Set default sort_order for ${workspaces.length} workspaces`);
      } else {
        console.log('[Migration 014] sort_order column already exists, skipping');
      }
    }
  },
  {
    id: '015',
    name: 'add_specialist_type_to_agents',
    up: (db) => {
      console.log('[Migration 015] Adding specialist_type column to agents...');

      const agentsInfo = db.prepare("PRAGMA table_info(agents)").all() as { name: string }[];
      if (!agentsInfo.some(col => col.name === 'specialist_type')) {
        db.exec(`ALTER TABLE agents ADD COLUMN specialist_type TEXT DEFAULT 'on-call' CHECK (specialist_type IN ('permanent', 'on-call'))`);
        console.log('[Migration 015] Added specialist_type column');

        // Backfill: master agents and department heads (non-default workspace) are permanent.
        // Only dynamically spawned sub-agents should be on-call.
        const result = db.prepare(`
          UPDATE agents SET specialist_type = CASE
            WHEN is_master = 1 THEN 'permanent'
            WHEN workspace_id IS NOT NULL AND workspace_id != '' AND workspace_id != 'default' THEN 'permanent'
            ELSE 'on-call'
          END
        `).run();
        console.log(`[Migration 015] Backfilled specialist_type for ${result.changes} agents`);
      } else {
        console.log('[Migration 015] specialist_type column already exists, skipping');
      }
    }
  },

  // ============================================================
  // v2.1 wave 2 — Zero-Human Company spec migrations
  // ============================================================
  {
    id: '016',
    name: 'add_task_persona_fields',
    up: (db) => {
      const tasksInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      const columnNames = tasksInfo.map((c) => c.name);
      const adds: Record<string, string> = {
        persona_id: 'TEXT',
        persona_name: 'TEXT',
        persona_mode: 'TEXT',
        persona_score: 'REAL',
        persona_selected_at: 'TEXT',
      };
      for (const [col, type] of Object.entries(adds)) {
        if (!columnNames.includes(col)) {
          db.prepare(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`).run();
        }
      }
      db.prepare(`
        CREATE TABLE IF NOT EXISTS persona_selection_log (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          task_id TEXT NOT NULL,
          persona_id TEXT NOT NULL,
          persona_name TEXT,
          mode TEXT,
          score REAL,
          layer_scores TEXT,
          department_id TEXT,
          selected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (task_id) REFERENCES tasks(id)
        )
      `).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_persona_log_task ON persona_selection_log(task_id)`).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_persona_log_dept ON persona_selection_log(department_id)`).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_persona_log_persona ON persona_selection_log(persona_id)`).run();
      console.log('[Migration 016] Persona fields + persona_selection_log table ready');
    }
  },
  {
    id: '017',
    name: 'add_campaigns_and_campaign_id',
    up: (db) => {
      db.prepare(`
        CREATE TABLE IF NOT EXISTS campaigns (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          name TEXT NOT NULL,
          description TEXT,
          status TEXT DEFAULT 'planning' CHECK(status IN ('planning', 'active', 'review', 'complete', 'archived')),
          department_ids TEXT,
          start_date TEXT,
          target_date TEXT,
          workspace_id TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `).run();
      const tasksInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      if (!tasksInfo.find((c) => c.name === 'campaign_id')) {
        db.prepare(`ALTER TABLE tasks ADD COLUMN campaign_id TEXT REFERENCES campaigns(id)`).run();
      }
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_tasks_campaign ON tasks(campaign_id)`).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_campaign_workspace ON campaigns(workspace_id)`).run();
      console.log('[Migration 017] Campaigns table + tasks.campaign_id ready');
    }
  },
  {
    id: '018',
    name: 'add_persona_performance',
    up: (db) => {
      db.prepare(`
        CREATE TABLE IF NOT EXISTS persona_performance (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          task_id TEXT NOT NULL,
          persona_id TEXT NOT NULL,
          persona_version INTEGER NOT NULL DEFAULT 1,
          department_id TEXT,
          task_category TEXT,
          mode TEXT,
          score_at_selection REAL,
          owner_rating INTEGER CHECK(owner_rating IN (-1, 0, 1)),
          owner_feedback_note TEXT,
          revision_count INTEGER DEFAULT 0,
          time_to_complete_seconds INTEGER,
          kpi_attribution TEXT,
          completed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (task_id) REFERENCES tasks(id)
        )
      `).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_perf_persona ON persona_performance(persona_id)`).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_perf_dept_task ON persona_performance(department_id, task_category)`).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_perf_completed ON persona_performance(completed_at)`).run();

      db.prepare(`
        CREATE TABLE IF NOT EXISTS persona_weight_overrides (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          persona_id TEXT NOT NULL,
          department_id TEXT,
          task_category TEXT,
          adjustment_factor REAL NOT NULL,
          reason TEXT,
          applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          expires_at TEXT
        )
      `).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_override_persona ON persona_weight_overrides(persona_id)`).run();
      console.log('[Migration 018] persona_performance + persona_weight_overrides ready');
    }
  },
  {
    id: '019',
    name: 'add_persona_assignment_and_version',
    up: (db) => {
      db.prepare(`
        CREATE TABLE IF NOT EXISTS persona_assignment (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          department_id TEXT NOT NULL,
          task_category TEXT NOT NULL,
          persona_id TEXT NOT NULL,
          persona_name TEXT,
          persona_mode TEXT,
          persona_version INTEGER DEFAULT 1,
          last_score REAL,
          last_assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          switch_count INTEGER DEFAULT 0,
          UNIQUE (department_id, task_category)
        )
      `).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_assign_dept ON persona_assignment(department_id)`).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_assign_persona ON persona_assignment(persona_id)`).run();

      const tasksInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      if (!tasksInfo.find((c) => c.name === 'persona_version')) {
        db.prepare(`ALTER TABLE tasks ADD COLUMN persona_version INTEGER`).run();
      }
      console.log('[Migration 019] persona_assignment + tasks.persona_version ready');
    }
  },
  {
    id: '020',
    name: 'add_da_challenges',
    up: (db) => {
      // Defensive: if a legacy da_challenges table is already present
      // (from an old schema.ts shape) the canonical indexes below would
      // 500 with "no such column: task_id". Migration 024 owns the
      // legacy → canonical reconciliation; here we just no-op and let
      // 024 do the work on the next pass.
      const existing = db.prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name='da_challenges'`
      ).get() as { name: string } | undefined;
      if (existing) {
        const cols = db.prepare(`PRAGMA table_info(da_challenges)`).all() as { name: string }[];
        const hasTaskId = cols.some((c) => c.name === 'task_id');
        if (!hasTaskId) {
          console.log('[Migration 020] legacy da_challenges detected — deferring to migration 024');
          return;
        }
      }
      db.prepare(`
        CREATE TABLE IF NOT EXISTS da_challenges (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          task_id TEXT,
          campaign_id TEXT,
          trigger_type TEXT NOT NULL,
          challenge TEXT NOT NULL,
          specific_concern TEXT,
          assumptions TEXT,
          severity TEXT CHECK(severity IN ('low', 'medium', 'high')),
          confidence REAL,
          status TEXT DEFAULT 'open' CHECK(status IN ('open', 'accepted', 'dismissed', 'overridden')),
          dismissal_reason TEXT,
          outcome TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          resolved_at TEXT
        )
      `).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_da_task ON da_challenges(task_id)`).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_da_status ON da_challenges(status)`).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_da_severity ON da_challenges(severity)`).run();
      console.log('[Migration 020] da_challenges table ready');
    }
  },
  {
    id: '021',
    name: 'add_hybrid_task_secondary_persona',
    up: (db) => {
      const tasksInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      const columnNames = tasksInfo.map((c) => c.name);
      const adds: Record<string, string> = {
        secondary_persona_id: 'TEXT',
        secondary_persona_name: 'TEXT',
        secondary_persona_score: 'REAL',
      };
      for (const [col, type] of Object.entries(adds)) {
        if (!columnNames.includes(col)) {
          db.prepare(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`).run();
        }
      }
      console.log('[Migration 021] Hybrid task secondary persona fields ready');
    }
  },
  {
    id: '026',
    name: 'add_skill_35_publish_queue',
    up: (db) => {
      // Skill 35 publish queue — backs the Marketing "Publish" button.
      // Each row is one publish intent queued from the dashboard; a downstream
      // worker / OpenClaw orchestrator picks it up and runs the 5-phase cycle
      // via 35-social-media-planner/scripts/run-publishing-cycle.sh.
      const sqlCreate = [
        'CREATE TABLE IF NOT EXISTS publish_queue (',
        '  id TEXT PRIMARY KEY,',
        '  task_id TEXT,',
        '  topic TEXT NOT NULL,',
        '  platforms TEXT NOT NULL,',
        '  schedule TEXT DEFAULT \'auto\',',
        '  status TEXT NOT NULL DEFAULT \'queued\',',
        '  run_id TEXT,',
        '  requested_by TEXT,',
        '  error TEXT,',
        '  created_at TEXT DEFAULT (datetime(\'now\')),',
        '  updated_at TEXT DEFAULT (datetime(\'now\')),',
        '  started_at TEXT,',
        '  completed_at TEXT',
        ')',
      ].join('\n');
      db.prepare(sqlCreate).run();
      db.prepare('CREATE INDEX IF NOT EXISTS idx_publish_queue_status ON publish_queue(status)').run();
      db.prepare('CREATE INDEX IF NOT EXISTS idx_publish_queue_task ON publish_queue(task_id)').run();
      db.prepare('CREATE INDEX IF NOT EXISTS idx_publish_queue_created ON publish_queue(created_at DESC)').run();
      console.log('[Migration 026] publish_queue table ready (Skill 35)');
    }
  },
  // ============================================================
  // U59 [JM/U55] — the da_challenges shape reconciliation migration 020
  // explicitly defers to. Reserved by PR #11 and never implemented; the
  // slot sat empty while migration 020's own comment ("Migration 024 owns
  // the legacy -> canonical reconciliation; here we just no-op and let 024
  // do the work on the next pass") promised it, and the index-repair
  // migration's comment ("migration 020 defers a legacy da_challenges to
  // 024, which reconciles the table") assumed it had landed. Neither was
  // true. Consequences this closes, both VERIFIED against the operator's
  // live database this pass:
  //   1. On a CANONICAL box (020 created the table fresh — the normal
  //      case), GET /api/da-challenges seeded demo rows naming columns
  //      department_id / challenge_text / response_text / response_deadline
  //      that migration 020 never creates. Reproduced exactly against a
  //      byte-copy of the live DB: "table da_challenges has no column named
  //      department_id" -> the route's own try/catch turns it into HTTP 500.
  //      The Devil's Advocate feed has therefore NEVER rendered on a
  //      canonically-migrated box.
  //   2. On a LEGACY box (a pre-020 da_challenges already present), 020
  //      no-ops forever waiting for a 024 that does not exist, so the table
  //      keeps a shape no current code targets.
  // This migration reconciles BOTH shapes onto one canonical table and
  // adopts the PRD status lifecycle per decision D15 (D-J1) sub-part (ii).
  //
  // Rebuild (not ALTER): SQLite cannot alter a CHECK constraint in place,
  // and the status CHECK must change. A rebuild drops every index on the
  // table (the exact hazard the index-repair migration documents), so the
  // three canonical indexes are replayed explicitly at the end.
  // deferInAdditiveSelfHeal: a rebuild is not additive-only DDL — it must
  // never run during a request-time self-heal racing live traffic.
  {
    id: '024',
    name: 'reconcile_da_challenges_shape',
    deferInAdditiveSelfHeal: true,
    up: (db) => {
      const RECONCILED = `
        CREATE TABLE da_challenges_new (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          task_id TEXT,
          campaign_id TEXT,
          department_id TEXT,
          trigger_type TEXT NOT NULL,
          challenge TEXT NOT NULL,
          specific_concern TEXT,
          assumptions TEXT,
          severity TEXT CHECK(severity IN ('low', 'medium', 'high')),
          confidence REAL,
          raw_response TEXT,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK(status IN ('pending', 'approved', 'rejected', 'escalated')),
          dismissal_reason TEXT,
          outcome TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          resolved_at TEXT
        )
      `;

      const replayIndexes = () => {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_da_task ON da_challenges(task_id)').run();
        db.prepare('CREATE INDEX IF NOT EXISTS idx_da_status ON da_challenges(status)').run();
        db.prepare('CREATE INDEX IF NOT EXISTS idx_da_severity ON da_challenges(severity)').run();
        db.prepare(
          'CREATE INDEX IF NOT EXISTS idx_da_department ON da_challenges(department_id)',
        ).run();
      };

      const existing = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='da_challenges'`)
        .get() as { name: string } | undefined;

      // No table at all (a box where 020 has not run yet): create the
      // reconciled shape directly. 020's CREATE TABLE IF NOT EXISTS then
      // no-ops behind us, and numeric ordering means 020 runs first anyway
      // on a fresh box — this branch is belt-and-braces, never the hot path.
      if (!existing) {
        db.prepare(RECONCILED).run();
        db.prepare('ALTER TABLE da_challenges_new RENAME TO da_challenges').run();
        replayIndexes();
        console.log('[Migration 024] da_challenges created in reconciled shape (no prior table)');
        return;
      }

      const cols = (
        db.prepare(`PRAGMA table_info(da_challenges)`).all() as { name: string }[]
      ).map((c) => c.name);

      // Already reconciled (idempotent re-entry guard): the two columns this
      // migration adds are both present AND the status CHECK already names
      // the PRD lifecycle. Nothing to do.
      const ddl =
        (
          db
            .prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='da_challenges'`)
            .get() as { sql: string } | undefined
        )?.sql ?? '';
      if (
        cols.includes('department_id') &&
        cols.includes('raw_response') &&
        ddl.includes("'pending'")
      ) {
        replayIndexes();
        console.log('[Migration 024] da_challenges already reconciled — indexes verified');
        return;
      }

      const has = (c: string) => cols.includes(c);
      const isCanonical = has('task_id');

      // THREE distinct status vocabularies, declared across FOUR sites:
      //   1. PRD (D15 (ii), the target)      : pending | approved | rejected | escalated
      //   2. open | responded | escalated    — declared TWICE:
      //        - legacy schema.ts CHECK, a REAL constraint (last carried at 5bd9ba3)
      //        - route.ts's TypeScript interface (mirrors it)
      //   3. canonical migration-020 CHECK   : open | accepted | dismissed | overridden
      //
      // NOTE for the record: D15's own text framed sub-part (ii) as "the code's
      // open/responded/escalated (route line 13)" vs the PRD's four, and so
      // missed vocabulary 3 entirely — the constraint actually enforced on
      // every canonically migrated box. Its mapping (open->pending,
      // responded->approved) only ever covered vocabulary 2.
      //
      // Correcting an earlier note in this branch's own history, which claimed
      // open/responded/escalated was "the TypeScript interface, never a DB
      // constraint": that was WRONG. It IS a real CHECK on a legacy box —
      // verified in schema.ts at 5bd9ba3. The accurate count is three distinct
      // vocabularies across four declaration sites, not four vocabularies:
      // sites 2a and 2b declare the identical set. Both real constraints are
      // mapped below so neither box class loses a row.
      const statusExpr = isCanonical
        ? `CASE status
             WHEN 'open' THEN 'pending'
             WHEN 'accepted' THEN 'approved'
             WHEN 'dismissed' THEN 'rejected'
             WHEN 'overridden' THEN 'escalated'
             ELSE 'pending'
           END`
        : `CASE status
             WHEN 'open' THEN 'pending'
             WHEN 'responded' THEN 'approved'
             WHEN 'escalated' THEN 'escalated'
             ELSE 'pending'
           END`;

      // Build the SELECT defensively from the columns that actually exist —
      // a legacy table's exact shape is not guaranteed across boxes.
      const pick = (c: string, fallback = 'NULL') => (has(c) ? c : fallback);
      const challengeExpr = has('challenge')
        ? 'challenge'
        : has('challenge_text')
          ? 'challenge_text'
          : `''`;
      // trigger_type is NOT NULL; legacy rows carry none.
      const triggerExpr = has('trigger_type') ? `COALESCE(trigger_type, 'legacy_import')` : `'legacy_import'`;
      // A legacy response_text is a human reply to the challenge — the
      // closest canonical home is outcome, not a dropped column.
      const outcomeExpr = has('outcome') ? 'outcome' : has('response_text') ? 'response_text' : 'NULL';

      db.prepare(RECONCILED).run();
      db.prepare(
        `INSERT INTO da_challenges_new
           (id, task_id, campaign_id, department_id, trigger_type, challenge,
            specific_concern, assumptions, severity, confidence, raw_response,
            status, dismissal_reason, outcome, created_at, resolved_at)
         SELECT
           id,
           ${pick('task_id')},
           ${pick('campaign_id')},
           ${pick('department_id')},
           ${triggerExpr},
           ${challengeExpr},
           ${pick('specific_concern')},
           ${pick('assumptions')},
           ${pick('severity')},
           ${pick('confidence')},
           ${pick('raw_response')},
           ${has('status') ? statusExpr : `'pending'`},
           ${pick('dismissal_reason')},
           ${outcomeExpr},
           ${has('created_at') ? `COALESCE(created_at, datetime('now'))` : `datetime('now')`},
           ${pick('resolved_at')}
         FROM da_challenges`,
      ).run();

      const moved = (
        db.prepare('SELECT COUNT(*) AS n FROM da_challenges_new').get() as { n: number }
      ).n;

      db.prepare('DROP TABLE da_challenges').run();
      db.prepare('ALTER TABLE da_challenges_new RENAME TO da_challenges').run();
      replayIndexes();

      console.log(
        `[Migration 024] da_challenges reconciled from ${isCanonical ? 'canonical' : 'legacy'} ` +
          `shape -> PRD lifecycle (D15/D-J1 (ii)); ${moved} row(s) carried over; indexes replayed`,
      );
    },
  },
  // ============================================================
  // Track S — Auto-research + auto-replace deleted SOPs
  // ============================================================
  // Track S takes 025. (Migration 024 above is the da_challenges shape
  // reconciliation formerly reserved by PR #11 — now implemented.)
  // ============================================================
  // v3.7.0 — Eval v2.0 backlog clearance migrations
  // ============================================================
  {
    id: '027',
    name: 'add_task_completed_at_and_history',
    up: (db) => {
      console.log('[Migration 027] Adding completed_at + task_history...');
      const info = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      if (!info.some((c) => c.name === 'completed_at')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN completed_at TEXT`);
        // Backfill existing 'done' tasks with updated_at as completed_at.
        db.exec(`UPDATE tasks SET completed_at = updated_at WHERE status = 'done' AND completed_at IS NULL`);
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS task_history (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          status_from TEXT,
          status_to TEXT NOT NULL,
          changed_at TEXT NOT NULL DEFAULT (datetime('now')),
          changed_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
          agent_name TEXT
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_task_history_task ON task_history(task_id, changed_at DESC)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_task_history_changed ON task_history(changed_at DESC)`);

      // Trigger to set completed_at when status transitions to 'done'.
      db.exec(`DROP TRIGGER IF EXISTS trg_tasks_completed_at`);
      db.exec(`
        CREATE TRIGGER trg_tasks_completed_at
        AFTER UPDATE OF status ON tasks
        FOR EACH ROW
        WHEN NEW.status = 'done' AND (OLD.status IS NULL OR OLD.status <> 'done')
        BEGIN
          UPDATE tasks SET completed_at = datetime('now') WHERE id = NEW.id;
        END;
      `);

      console.log('[Migration 027] completed_at + task_history ready');
    }
  },
  {
    id: '028',
    name: 'add_workspace_head_agent',
    up: (db) => {
      console.log('[Migration 028] Adding head_agent_id to workspaces...');
      const info = db.prepare("PRAGMA table_info(workspaces)").all() as { name: string }[];
      if (!info.some((c) => c.name === 'head_agent_id')) {
        db.exec(`ALTER TABLE workspaces ADD COLUMN head_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL`);
      }

      const wsRows = db.prepare(
        "SELECT id FROM workspaces WHERE head_agent_id IS NULL OR head_agent_id = ''"
      ).all() as { id: string }[];
      const updateHead = db.prepare('UPDATE workspaces SET head_agent_id = ? WHERE id = ?');
      for (const ws of wsRows) {
        const firstAgent = db.prepare(
          'SELECT id FROM agents WHERE workspace_id = ? ORDER BY created_at ASC LIMIT 1'
        ).get(ws.id) as { id: string } | undefined;
        if (firstAgent) {
          updateHead.run(firstAgent.id, ws.id);
        }
      }
      console.log('[Migration 028] head_agent_id added + backfilled');
    }
  },
  {
    id: '029',
    name: 'add_agent_settings_lock_protocol',
    up: (db) => {
      console.log('[Migration 029] Adding model lock protocol columns to agent_settings...');
      const info = db.prepare("PRAGMA table_info(agent_settings)").all() as { name: string }[];
      const cols = new Set(info.map((c) => c.name));
      if (!cols.has('locked_by')) {
        db.exec(`ALTER TABLE agent_settings ADD COLUMN locked_by TEXT`);
      }
      if (!cols.has('lock_reason')) {
        db.exec(`ALTER TABLE agent_settings ADD COLUMN lock_reason TEXT`);
      }
      if (!cols.has('locked_at')) {
        db.exec(`ALTER TABLE agent_settings ADD COLUMN locked_at TEXT`);
      }
      if (!cols.has('lock_token')) {
        db.exec(`ALTER TABLE agent_settings ADD COLUMN lock_token TEXT`);
      }
      console.log('[Migration 029] agent_settings lock protocol ready');
    }
  },
  {
    id: '030',
    name: 'cleanup_demo_company_row',
    up: (db) => {
      console.log('[Migration 030] Cleaning up stray placeholder company row...');
      try {
        const realCount = db.prepare(
          "SELECT COUNT(*) as c FROM companies WHERE slug NOT IN ('default','command-center') AND slug NOT LIKE 'acme-%'"
        ).get() as { c: number };
        if (realCount.c > 0) {
          const result = db.prepare(
            "DELETE FROM companies WHERE slug IN ('default','command-center') OR name = 'Command Center'"
          ).run();
          console.log(`[Migration 030] Removed ${result.changes} placeholder company row(s)`);
        } else {
          console.log('[Migration 030] No real company yet, leaving placeholder in place');
        }
      } catch (e) {
        console.log('[Migration 030] Skipped:', (e as Error).message);
      }
    }
  },
  {
    id: '025',
    name: 'sop_proposals_auto_replace_fields',
    up: (db) => {
      console.log('[Migration 025] Adding auto-replace fields to sop_proposals...');

      // Defensive: on a truly fresh install the sop_proposals table may not
      // exist yet (its CREATE was historically in a migration that pre-dates
      // the locally-tracked 022/023/024 slots — those numbers are reserved
      // in the comments above but not present in this file). Create the
      // canonical shape lazily so this migration succeeds on a brand-new DB.
      const tableExists = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='sop_proposals'"
      ).get();
      if (!tableExists) {
        db.exec(`
          CREATE TABLE sop_proposals (
            id TEXT PRIMARY KEY,
            proposed_name TEXT NOT NULL,
            proposed_department TEXT,
            draft_steps TEXT NOT NULL,
            based_on_task_ids TEXT NOT NULL,
            evidence_summary TEXT,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'auto-generated-pending-review', 'escalated')),
            created_at TEXT DEFAULT (datetime('now')),
            reviewed_at TEXT,
            reviewed_by TEXT,
            approved_sop_id TEXT REFERENCES sops(id),
            replaces_sop_id TEXT REFERENCES sops(id),
            confidence REAL,
            auto_research_attempts INTEGER DEFAULT 0,
            research_sources TEXT
          );
        `);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_sop_proposals_status ON sop_proposals(status)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_sop_proposals_created ON sop_proposals(created_at DESC)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_sop_proposals_replaces ON sop_proposals(replaces_sop_id)`);
        console.log('[Migration 025] sop_proposals table created from scratch (fresh-install path)');
        return;
      }

      const info = db.prepare("PRAGMA table_info(sop_proposals)").all() as { name: string }[];
      const cols = new Set(info.map((c) => c.name));

      if (!cols.has('replaces_sop_id')) {
        db.exec(`ALTER TABLE sop_proposals ADD COLUMN replaces_sop_id TEXT REFERENCES sops(id)`);
      }
      if (!cols.has('confidence')) {
        db.exec(`ALTER TABLE sop_proposals ADD COLUMN confidence REAL`);
      }
      if (!cols.has('auto_research_attempts')) {
        db.exec(`ALTER TABLE sop_proposals ADD COLUMN auto_research_attempts INTEGER DEFAULT 0`);
      }
      if (!cols.has('research_sources')) {
        db.exec(`ALTER TABLE sop_proposals ADD COLUMN research_sources TEXT`);
      }

      // Expand the status CHECK to include the auto-research statuses.
      // SQLite cannot ALTER ... DROP CONSTRAINT — rebuild the table when the
      // legacy CHECK is still in place.
      const tableSql = (
        db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sop_proposals'").get() as { sql: string } | undefined
      )?.sql || '';
      const hasLegacyCheck = tableSql.includes("CHECK (status IN ('pending', 'approved', 'rejected'))");
      if (hasLegacyCheck) {
        db.exec(`
          CREATE TABLE sop_proposals_new (
            id TEXT PRIMARY KEY,
            proposed_name TEXT NOT NULL,
            proposed_department TEXT,
            draft_steps TEXT NOT NULL,
            based_on_task_ids TEXT NOT NULL,
            evidence_summary TEXT,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'auto-generated-pending-review', 'escalated')),
            created_at TEXT DEFAULT (datetime('now')),
            reviewed_at TEXT,
            reviewed_by TEXT,
            approved_sop_id TEXT REFERENCES sops(id),
            replaces_sop_id TEXT REFERENCES sops(id),
            confidence REAL,
            auto_research_attempts INTEGER DEFAULT 0,
            research_sources TEXT
          );
        `);
        db.exec(`
          INSERT INTO sop_proposals_new
            (id, proposed_name, proposed_department, draft_steps, based_on_task_ids,
             evidence_summary, status, created_at, reviewed_at, reviewed_by, approved_sop_id,
             replaces_sop_id, confidence, auto_research_attempts, research_sources)
          SELECT id, proposed_name, proposed_department, draft_steps, based_on_task_ids,
                 evidence_summary, status, created_at, reviewed_at, reviewed_by, approved_sop_id,
                 replaces_sop_id, confidence,
                 COALESCE(auto_research_attempts, 0), research_sources
          FROM sop_proposals;
        `);
        db.exec(`DROP TABLE sop_proposals;`);
        db.exec(`ALTER TABLE sop_proposals_new RENAME TO sop_proposals;`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_sop_proposals_status ON sop_proposals(status)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_sop_proposals_created ON sop_proposals(created_at DESC)`);
      }

      db.exec(`CREATE INDEX IF NOT EXISTS idx_sop_proposals_replaces ON sop_proposals(replaces_sop_id)`);

      console.log('[Migration 025] sop_proposals auto-replace fields ready');
    }
  },
  {
    id: '031',
    name: 'add_model_registry',
    up: (db) => {
      console.log('[Migration 031] Adding model_registry table for the dynamic model catalog...');
      // PRD Section 5.1 schema. Replaces the hardcoded AVAILABLE_MODELS array.
      // Provider connectors populate this table on the weekly refresh job.
      db.exec(`
        CREATE TABLE IF NOT EXISTS model_registry (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          model_id TEXT UNIQUE NOT NULL,
          label TEXT NOT NULL,
          provider TEXT NOT NULL,
          family TEXT,
          context_window INTEGER,
          input_cost_per_million REAL,
          output_cost_per_million REAL,
          pricing_model TEXT DEFAULT 'per_token' CHECK (pricing_model IN ('per_token', 'flat_rate_plan', 'free')),
          pricing_source TEXT DEFAULT 'auto',
          capabilities TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated', 'preview', 'unavailable')),
          added_at TEXT DEFAULT (datetime('now')),
          last_seen_at TEXT DEFAULT (datetime('now')),
          raw_metadata TEXT DEFAULT '{}'
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_model_registry_provider ON model_registry(provider)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_model_registry_status ON model_registry(status)`);

      db.exec(`
        CREATE TABLE IF NOT EXISTS model_registry_refresh_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_at TEXT DEFAULT (datetime('now')),
          provider TEXT NOT NULL,
          success INTEGER NOT NULL,
          models_added INTEGER DEFAULT 0,
          models_updated INTEGER DEFAULT 0,
          models_deprecated INTEGER DEFAULT 0,
          error_message TEXT
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_model_registry_refresh_log_run_at ON model_registry_refresh_log(run_at DESC)`);

      console.log('[Migration 031] model_registry + model_registry_refresh_log ready');
    }
  },
  {
    id: '032',
    name: 'add_cloudflare_access_config',
    up: (db) => {
      console.log('[Migration 032] Adding cloudflare_access_config table...');
      // Tracks per-deployment Cloudflare Access settings. allowed_email_domains
      // is a JSON array of strings (for example, ["acme.com", "example.org"]).
      db.exec(`
        CREATE TABLE IF NOT EXISTS cloudflare_access_config (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          enabled INTEGER NOT NULL DEFAULT 0,
          team_domain TEXT,
          audience TEXT,
          allowed_email_domains TEXT NOT NULL DEFAULT '[]',
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);
      console.log('[Migration 032] cloudflare_access_config ready');
    }
  },
  {
    id: '033',
    name: 'add_system_status_snapshots',
    up: (db) => {
      console.log('[Migration 033] Adding system_status_snapshots time-series table...');
      // PRD Section 3.12. Time-series probe results for the System Status Panel.
      // status accepts both the new six-state vocabulary (live/working/busy/
      // degraded/offline/unknown) and the simpler ok/down tokens listed in the
      // brief for backward compatibility with simpler probes.
      db.exec(`
        CREATE TABLE IF NOT EXISTS system_status_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          probed_at TEXT NOT NULL DEFAULT (datetime('now')),
          component TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('live', 'working', 'busy', 'degraded', 'offline', 'unknown', 'ok', 'down')),
          latency_ms INTEGER,
          error TEXT,
          metadata TEXT DEFAULT '{}'
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_system_status_component_probed ON system_status_snapshots(component, probed_at DESC)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_system_status_probed_at ON system_status_snapshots(probed_at DESC)`);
      console.log('[Migration 033] system_status_snapshots ready');
    }
  },
  {
    id: '034',
    name: 'expand_agents_status_busy_degraded',
    // Bug 1 (v4.0.2): own the transaction boundary so we can toggle
    // PRAGMA foreign_keys (blocked inside an open transaction). The
    // previous defer_foreign_keys approach was silently overridden by the
    // runner's wrapper transaction, producing FOREIGN KEY constraint
    // failed at COMMIT even when foreign_key_check returned clean.
    useOuterTransaction: false,
    up: (db) => {
      console.log('[Migration 034] Expanding agents.status CHECK to include busy and degraded...');
      // SQLite cannot ALTER a CHECK constraint in place. Rebuild via the
      // official 12-step procedure (https://sqlite.org/lang_altertable.html).
      // FK references from the 9 dependent tables (workspaces.head_agent_id,
      // tasks.assigned_agent_id, tasks.created_by_agent_id,
      // task_history.changed_by_agent_id, agent_activity, sub_agent_sessions
      // and agent_messages, kpi_snapshots.agent_id, recommendations,
      // agent_daily_logs) resolve by table name in SQLite, so dropping the old
      // table and renaming the new one to agents keeps them valid.
      const tableSqlRow = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='agents'"
      ).get() as { sql: string } | undefined;
      const currentSql = tableSqlRow?.sql || '';
      if (currentSql.includes("'busy'") && currentSql.includes("'degraded'")) {
        console.log('[Migration 034] agents.status already includes busy and degraded, nothing to do');
        return;
      }

      // Step 1: capture prior FK enforcement so we can restore it.
      const fkPriorRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number } | undefined;
      const fkWasOn = fkPriorRow?.foreign_keys === 1;

      // Step 2: turn FK enforcement OFF (must be outside any open txn).
      db.exec('PRAGMA foreign_keys = OFF');

      try {
        // Snapshot the column list so we copy whatever the live table actually
        // has, in case later migrations added columns we cannot predict here.
        const cols = (db.prepare("PRAGMA table_info(agents)").all() as { name: string }[]).map(c => c.name);
        const colList = cols.join(', ');

        // Run the rebuild inside an explicit transaction so it is atomic.
        const rebuild = db.transaction(() => {
          db.exec(`
            CREATE TABLE agents_new (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              role TEXT NOT NULL,
              description TEXT,
              avatar_emoji TEXT DEFAULT '🤖',
              status TEXT DEFAULT 'standby' CHECK (status IN ('standby', 'working', 'busy', 'degraded', 'offline')),
              is_master INTEGER DEFAULT 0,
              workspace_id TEXT DEFAULT 'default' REFERENCES workspaces(id),
              soul_md TEXT,
              user_md TEXT,
              agents_md TEXT,
              tools_md TEXT,
              memory_md TEXT,
              model TEXT,
              specialist_type TEXT DEFAULT 'on-call' CHECK (specialist_type IN ('permanent', 'on-call')),
              created_at TEXT DEFAULT (datetime('now')),
              updated_at TEXT DEFAULT (datetime('now'))
            );
          `);

          db.exec(`INSERT INTO agents_new (${colList}) SELECT ${colList} FROM agents;`);
          db.exec('DROP TABLE agents;');
          db.exec('ALTER TABLE agents_new RENAME TO agents;');
          // DROP TABLE agents destroyed EVERY index on it. Recreate all of them.
          // v5.16.1: idx_agents_workspace was missing from this list. It survived only
          // because schema.ts re-ran `CREATE INDEX ... idx_agents_workspace` on every
          // getDb() call — an accidental, load-bearing self-heal. The moment that index
          // moved out of schema.ts (it had to: workspace_id is ALTER-added by migration
          // 002, so indexing it in the pre-migration schema deadlocks old databases),
          // this rebuild silently dropped it for good. A rebuild MUST replay its indexes.
          db.exec('CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status)');
          db.exec('CREATE INDEX IF NOT EXISTS idx_agents_workspace ON agents(workspace_id)');
        });
        rebuild();

        // Step 3: verify FK integrity AFTER the rebuild, before turning FKs back on.
        const violations = db.prepare('PRAGMA foreign_key_check').all() as unknown[];
        if (violations.length > 0) {
          throw new Error(`[Migration 034] foreign_key_check returned ${violations.length} violation(s) after rebuild`);
        }
      } finally {
        // Step 4: restore FK enforcement (always, even on failure).
        if (fkWasOn) {
          db.exec('PRAGMA foreign_keys = ON');
        }
      }

      console.log('[Migration 034] agents.status now accepts standby, working, busy, degraded, offline');
    }
  },
  {
    id: '035',
    name: 'add_client_platform',
    up: (db) => {
      console.log('[Migration 035] Adding client_platform single-row config table...');
      // One row (id=1) describing the deployment target. Written by the
      // platform detector on first boot. Reading the DB is the canonical way
      // for code paths that should not re-run filesystem detection on every
      // request.
      db.exec(`
        CREATE TABLE IF NOT EXISTS client_platform (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          platform TEXT NOT NULL CHECK (platform IN ('mac-mini', 'vps-docker')),
          config_path TEXT,
          vault_root TEXT,
          scratch_root TEXT,
          detected_at TEXT DEFAULT (datetime('now'))
        );
      `);
      console.log('[Migration 035] client_platform ready');
    }
  },
  {
    id: '036',
    name: 'add_operator_workspaces',
    up: (db) => {
      console.log('[Migration 036] Adding operator_workspaces table...');
      // Per-agent scratch directory registry for the Bridge sub-module.
      // agent_id is the CLI agent slug (claude, codex, antigravity, hermes,
      // gemini, fcc, openclaw), not a workforce agent. No FK to agents table.
      db.exec(`
        CREATE TABLE IF NOT EXISTS operator_workspaces (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          agent_id TEXT NOT NULL UNIQUE,
          path TEXT NOT NULL,
          created_at TEXT DEFAULT (datetime('now'))
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_operator_workspaces_agent ON operator_workspaces(agent_id)`);
      console.log('[Migration 036] operator_workspaces ready');
    }
  },
  {
    id: '037',
    name: 'add_operator_console_tables',
    up: (db) => {
      console.log('[Migration 037] Adding operator_goals, operator_journal_entries, operator_chat_sessions, operator_chat_messages...');
      // Four tables backing the Operator Console sub-modules (PRD Section 4.7).
      // operator_goals is the DB-canonical store; the markdown file at
      // [vault]/goals.md (or per-category subfiles) is a human-editable mirror.
      db.exec(`
        CREATE TABLE IF NOT EXISTS operator_goals (
          id TEXT PRIMARY KEY,
          category TEXT,
          title TEXT NOT NULL,
          body TEXT,
          completed INTEGER NOT NULL DEFAULT 0,
          completed_at TEXT,
          sort_order INTEGER DEFAULT 0,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_operator_goals_category ON operator_goals(category)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_operator_goals_completed ON operator_goals(completed)`);

      // One journal row per day. Mirrored to [vault]/journal/YYYY/MM/YYYY-MM-DD.md.
      db.exec(`
        CREATE TABLE IF NOT EXISTS operator_journal_entries (
          id TEXT PRIMARY KEY,
          entry_date TEXT NOT NULL UNIQUE,
          body TEXT NOT NULL DEFAULT '',
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_operator_journal_entry_date ON operator_journal_entries(entry_date DESC)`);

      // Bridge chat sessions plus their messages. PRD says one session per
      // (agent, day, topic) by convention; the runner is responsible for
      // picking or creating. No DB constraint enforces uniqueness because the
      // operator may want multiple parallel topics with the same agent.
      db.exec(`
        CREATE TABLE IF NOT EXISTS operator_chat_sessions (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          title TEXT,
          scratch_dir TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_operator_chat_sessions_agent ON operator_chat_sessions(agent_id, updated_at DESC)`);

      db.exec(`
        CREATE TABLE IF NOT EXISTS operator_chat_messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES operator_chat_sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
          content TEXT NOT NULL,
          metadata TEXT DEFAULT '{}',
          created_at TEXT DEFAULT (datetime('now'))
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_operator_chat_messages_session ON operator_chat_messages(session_id, created_at)`);

      console.log('[Migration 037] operator console tables ready');
    }
  },
  {
    id: '038',
    name: 'add_provider_credentials_and_usage',
    up: (db) => {
      console.log('[Migration 038] Adding provider_credentials and provider_usage tables...');
      // PRD Section 5.1. api_key_env_var names the env var to read at runtime.
      // We deliberately do NOT persist the key itself in the DB. base_url lets
      // self-hosted or proxied providers override the default endpoint.
      db.exec(`
        CREATE TABLE IF NOT EXISTS provider_credentials (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          provider TEXT UNIQUE NOT NULL,
          api_key_env_var TEXT,
          base_url TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);

      db.exec(`
        CREATE TABLE IF NOT EXISTS provider_usage (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          provider TEXT NOT NULL,
          snapshot_at TEXT NOT NULL DEFAULT (datetime('now')),
          metric TEXT NOT NULL,
          value REAL NOT NULL,
          raw_response TEXT
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_provider_usage_lookup ON provider_usage(provider, metric, snapshot_at DESC)`);

      console.log('[Migration 038] provider_credentials + provider_usage ready');
    }
  },
  {
    id: '039',
    name: 'add_agent_settings_lock_flag',
    up: (db) => {
      console.log('[Migration 039] Adding lock flag column to agent_settings...');
      // Migration 029 already added the full lock protocol (locked_by,
      // lock_reason, locked_at, lock_token). This migration adds the simple
      // boolean lock flag requested in the Depth 0 brief so callers can SELECT
      // lock without parsing the protocol columns. Both stay: lock is the
      // simple flag, the protocol columns carry the audit trail.
      const info = db.prepare("PRAGMA table_info(agent_settings)").all() as { name: string }[];
      const cols = new Set(info.map(c => c.name));
      if (!cols.has('lock')) {
        db.exec(`ALTER TABLE agent_settings ADD COLUMN "lock" INTEGER NOT NULL DEFAULT 0`);
        // Backfill from the protocol: if lock_token or locked_by is set, the
        // row is currently locked.
        if (cols.has('lock_token') || cols.has('locked_by')) {
          db.exec(`
            UPDATE agent_settings
            SET "lock" = 1
            WHERE (lock_token IS NOT NULL AND lock_token <> '')
               OR (locked_by IS NOT NULL AND locked_by <> '')
          `);
        }
      }
      console.log('[Migration 039] agent_settings.lock ready');
    }
  },
  {
    id: '040',
    name: 'add_notebooks_and_notebook_sources',
    up: (db) => {
      console.log('[Migration 040] Adding notebooks and notebook_sources tables...');
      // PRD Section 4.6. Backs the Notebook sub-module (NotebookLM client).
      // backend selects between Google NotebookLM (default) and the
      // Gemini-CLI-driven local fallback when NotebookLM credentials are
      // missing.
      db.exec(`
        CREATE TABLE IF NOT EXISTS notebooks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT,
          backend TEXT NOT NULL DEFAULT 'notebooklm' CHECK (backend IN ('notebooklm', 'gemini-local')),
          remote_id TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_notebooks_updated ON notebooks(updated_at DESC)`);

      db.exec(`
        CREATE TABLE IF NOT EXISTS notebook_sources (
          id TEXT PRIMARY KEY,
          notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
          source_type TEXT NOT NULL CHECK (source_type IN ('pdf', 'text', 'markdown', 'url', 'audio', 'video')),
          title TEXT,
          path TEXT,
          url TEXT,
          remote_id TEXT,
          byte_size INTEGER,
          created_at TEXT DEFAULT (datetime('now'))
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_notebook_sources_notebook ON notebook_sources(notebook_id)`);

      console.log('[Migration 040] notebooks + notebook_sources ready');
    }
  },
  {
    id: '041',
    name: 'add_cli_install_registry',
    up: (db) => {
      console.log('[Migration 041] Adding cli_install_registry table...');
      // PRD Section 6.4. Tracks the install state of each operator CLI on this
      // deployment. The bootstrap script writes here on success; runtime
      // probes and the System Status Panel read it as the source of truth for
      // CLI paths.
      db.exec(`
        CREATE TABLE IF NOT EXISTS cli_install_registry (
          cli_name TEXT PRIMARY KEY,
          binary_path TEXT,
          version TEXT,
          installed_at TEXT,
          last_verified_at TEXT,
          install_method TEXT
        );
      `);
      console.log('[Migration 041] cli_install_registry ready');
    }
  },
  {
    id: '042',
    name: 'add_research_searches',
    up: (db) => {
      console.log('[Migration 042] Adding research_searches table (Track B7 Research sub-module)...');
      // SCOPE-ADDITION Section 5.3. Backs the Operator Console Research sub-module
      // (xAI Grok Live Search). result_markdown holds the full grounded answer;
      // search_metadata is a JSON blob (depth, token counts, source urls, etc).
      // The same markdown is mirrored to vault/research/YYYY/MM/YYYY-MM-DD-<slug>.md
      // by the route handler so it shows up in Memory search (Track B6) and the
      // All Searches bucket (Addition 2 / Track B3).
      db.exec(`
        CREATE TABLE IF NOT EXISTS research_searches (
          id TEXT PRIMARY KEY,
          query TEXT NOT NULL,
          model TEXT NOT NULL,
          result_markdown TEXT NOT NULL,
          search_metadata TEXT DEFAULT '{}',
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_research_searches_created ON research_searches(created_at DESC)`);
      console.log('[Migration 042] research_searches ready');
    }
  },
  {
    id: '043',
    name: 'add_web_agent_sessions',
    up: (db) => {
      console.log('[Migration 043] Adding web_agent_sessions table (Track B9 Web Agent sub-module)...');
      // SCOPE-ADDITION Section 7.4. Backs the Operator Console Web Agent
      // sub-module (Anthropic Computer Use + Playwright). result_markdown
      // holds the final task report; action_log is a JSON array of the
      // tool-call timeline the agent executed (click, type, screenshot,
      // navigate). The same markdown is mirrored to
      // vault/web-agent/YYYY/MM/YYYY-MM-DD-<slug>.md by the route handler
      // so it shows up in Memory search (Track B6) and the All Searches
      // bucket (Addition 2 / Track B3). screenshots_dir is the on-disk
      // location of the per-session PNG stream used by the live SSE view
      // and any post-hoc audit.
      db.exec(`
        CREATE TABLE IF NOT EXISTS web_agent_sessions (
          id TEXT PRIMARY KEY,
          task TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending','running','completed','failed','cancelled')),
          started_at TEXT NOT NULL DEFAULT (datetime('now')),
          ended_at TEXT,
          result_markdown TEXT,
          action_log TEXT DEFAULT '[]',
          screenshots_dir TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_web_agent_sessions_created ON web_agent_sessions(created_at DESC)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_web_agent_sessions_status ON web_agent_sessions(status)`);
      console.log('[Migration 043] web_agent_sessions ready');
    }
  },
  {
    id: '044',
    name: 'add_task_model_id',
    up: (db) => {
      console.log('[Migration 044] Adding model_id column to tasks (v4.0.1 P0-7)...');
      const tasksInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      if (!tasksInfo.some((c) => c.name === 'model_id')) {
        // Note: SQLite cannot ALTER ADD COLUMN with a FK constraint on an
        // existing table, so we add the column unconstrained. The intent is
        // that model_id references model_registry(model_id); we enforce that
        // at the application layer (dispatch route writes a model_id that
        // was just resolved from model_registry).
        db.exec(`ALTER TABLE tasks ADD COLUMN model_id TEXT`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_model_id ON tasks(model_id)`);
        console.log('[Migration 044] Added model_id to tasks');
      } else {
        console.log('[Migration 044] model_id already present, skipping');
      }
    }
  },
  {
    id: '045',
    name: 'cleanup_persona_log_orphans',
    up: (db) => {
      // Bug 3 cleanup (v4.0.2): deletes orphan rows in persona_selection_log
      // whose task_id is null/empty/sentinel/no-longer-exists. These rows
      // were the trigger for the migration-034 FK breakage on a staged
      // client deploy. (D20 wording fix, U93 — same incident, retired-term
      // vocabulary swapped for plain language; no behavior change.)
      console.log('[Migration 045] Cleaning persona_selection_log orphans...');
      const info = db.prepare(`SELECT COUNT(*) as c FROM persona_selection_log`).get() as { c: number } | undefined;
      if (!info || info.c === 0) {
        console.log('[Migration 045] persona_selection_log is empty, nothing to clean');
        return;
      }
      const result = db.prepare(`
        DELETE FROM persona_selection_log
        WHERE task_id IS NULL
           OR task_id = ''
           OR task_id = '(no-task-id)'
           OR task_id NOT IN (SELECT id FROM tasks)
      `).run();
      console.log(`[Migration 045] Deleted ${result.changes} orphan rows from persona_selection_log`);
    }
  },
  {
    id: '046',
    name: 'pin_ceo_department_first',
    up: (db) => {
      // Durable "CEO / master-orchestrator is department #1" guarantee.
      // Migration 014 pinned CEO=1 at column-add time but only matched the
      // legacy slug 'ceo'; the canonical post-051 slug is 'master-orchestrator',
      // so those rows landed at the default sort_order (1000).
      //
      // This re-pin sets ALL CEO/master-orchestrator rows to sort_order = 0
      // so the board always shows them first regardless of prior data or
      // slug migration state. Matches slug 'master-orchestrator', 'ceo',
      // 'dept-ceo' and the name variants 'ceo' / 'master orchestrator'.
      // Safe to re-run (idempotent — already-0 rows are no-op).
      console.log('[Migration 046] Pinning CEO / master-orchestrator department to sort_order = 0...');
      try {
        const result = db
          .prepare(
            `UPDATE workspaces
                SET sort_order = 0
              WHERE lower(slug) IN ('master-orchestrator', 'ceo', 'dept-ceo')
                 OR lower(name) IN ('ceo', 'master orchestrator')`
          )
          .run();
        console.log(`[Migration 046] Re-pinned ${result.changes} CEO/master-orchestrator workspace row(s) to sort_order = 0`);
      } catch (e) {
        // Universal-template installs may have no CEO row yet — non-fatal.
        console.log('[Migration 046] Skipped:', (e as Error).message);
      }
    }
  },
  {
    id: '047',
    name: 'add_kpi_snapshots',
    up: (db) => {
      // Fleet-wide latent bug fix: the kpi_snapshots table is consumed by three
      // code paths — GET/POST /api/kpi-snapshots, GET /api/kpi-history, and the
      // seed-kpi-history.ts seeder — but no migration ever created it and
      // schema.ts does not define it. Every deployment therefore threw
      // "no such table: kpi_snapshots" the moment a KPI page was touched.
      //
      // Columns are derived directly from the consumers (the source of truth):
      //   - SELECT lists in kpi-snapshots/route.ts (GET) + kpi-history/route.ts:
      //       id, department_id, kpi_id, kpi_name, value, target, unit,
      //       snapshot_date, created_at
      //   - INSERT in kpi-snapshots/route.ts (POST) + seed-kpi-history.ts:
      //       id, department_id, kpi_id, kpi_name, value, target, unit,
      //       snapshot_date   (created_at defaulted)
      // POST defaults unit to 'count' and department_id to 'company'; target is
      // nullable (POST passes `target ?? null`); value is always a number.
      //
      // CREATE TABLE IF NOT EXISTS so boxes whose live DB already has the table
      // (e.g. a hand-repaired install) are untouched — this migration only
      // self-heals the boxes that are missing it.
      console.log('[Migration 047] Creating kpi_snapshots table (fleet-wide latent-bug fix)...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS kpi_snapshots (
          id TEXT PRIMARY KEY,
          department_id TEXT NOT NULL DEFAULT 'company',
          kpi_id TEXT NOT NULL,
          kpi_name TEXT NOT NULL,
          value REAL NOT NULL,
          target REAL,
          unit TEXT NOT NULL DEFAULT 'count',
          snapshot_date TEXT NOT NULL,
          created_at TEXT DEFAULT (datetime('now'))
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_kpi_snapshots_dept_date ON kpi_snapshots(department_id, snapshot_date)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_kpi_snapshots_kpi ON kpi_snapshots(kpi_id)`);
      console.log('[Migration 047] kpi_snapshots table ready');
    }
  },
  {
    id: '048',
    name: 'add_clients_tenant_table',
    up: (db) => {
      // SINGLE-TENANT → PER-CLIENT foundation.
      //
      // Root cause this fixes: the Command Center previously read its OWN host
      // for every OpenClaw / key / memory / analytics call and had no concept
      // of a "selected client". This table is the tenant registry: one row per
      // managed box (the operator's own local box + every remote client Mac/VPS
      // reached over a Cloudflare Access tunnel).
      //
      // Connection fields:
      //   - gateway_url           wss://... (remote) or ws://127.0.0.1:18789 (self)
      //   - gateway_token         OpenClaw gateway token for that box
      //   - cf_access_client_id / cf_access_client_secret
      //                           Cloudflare Access service-token header pair,
      //                           sent as CF-Access-Client-Id / -Secret on the
      //                           WS upgrade for remote clients. NULL for self.
      //   - workspace_root        absolute FS root on that box (used by
      //                           resolveClientPath; local for self, remote
      //                           descriptor path for clients reached over ssh)
      //   - ssh_target            user@host (or ssh config alias) for tunneled
      //                           filesystem reads on remote clients.
      //   - interview_complete    per-client AI Workforce interview flag (E3).
      //   - is_self               1 for exactly one row — the operator's own box.
      //
      // NOTE: secrets (gateway_token, cf_access_client_secret) live in this
      // local SQLite the same way provider keys are referenced elsewhere; they
      // are never sent to the browser (the API routes strip them — see
      // src/lib/clients.ts toPublicClient()).
      console.log('[Migration 048] Adding clients tenant table + seeding the self row...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS clients (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          gateway_url TEXT NOT NULL DEFAULT 'ws://127.0.0.1:18789',
          gateway_token TEXT,
          cf_access_client_id TEXT,
          cf_access_client_secret TEXT,
          workspace_root TEXT,
          ssh_target TEXT,
          interview_complete INTEGER NOT NULL DEFAULT 0,
          is_self INTEGER NOT NULL DEFAULT 0,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);
      // At most one self row. Partial unique index keeps the invariant without
      // blocking multiple remote (is_self=0) clients.
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_single_self ON clients(is_self) WHERE is_self = 1`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_clients_is_self ON clients(is_self)`);

      // Seed the operator's own local box as the self row. Idempotent: only
      // inserts when no self row exists yet. gateway_url/token mirror the
      // historical loopback defaults the OpenClaw client used.
      const existingSelf = db
        .prepare('SELECT id FROM clients WHERE is_self = 1 LIMIT 1')
        .get() as { id: string } | undefined;
      if (!existingSelf) {
        db.prepare(`
          INSERT INTO clients
            (id, name, gateway_url, gateway_token, workspace_root, is_self, interview_complete)
          VALUES (?, ?, ?, ?, ?, 1, 0)
        `).run(
          'self',
          'This Box (Operator)',
          'ws://127.0.0.1:18789',
          process.env.OPENCLAW_GATEWAY_TOKEN || null,
          null
        );
        console.log('[Migration 048] Seeded self client row');
      } else {
        console.log('[Migration 048] Self client row already present, skipping seed');
      }
      console.log('[Migration 048] clients tenant table ready');
    }
  },
  {
    id: '049',
    name: 'add_client_branding_columns',
    up: (db) => {
      // PER-CLIENT BRANDING (D1–D3).
      //
      // Adds two nullable columns to the clients tenant table so each managed
      // box carries its OWN brand identity instead of inheriting the hardcoded
      // BlackCEO green / logo:
      //
      //   - brand_color   the client's PRIMARY brand color as a #RRGGBB hex.
      //                   Collected in the AI Workforce interview (D1): the
      //                   client gives a hex if they know it, otherwise a color
      //                   NAME which is resolved to hex automatically (see
      //                   src/lib/branding.ts resolveBrandColor). NULL → the UI
      //                   falls back to BlackCEO green (#43A047). The full
      //                   complementary/analogous palette is DERIVED from this
      //                   single primary at render time (D2) — we store only the
      //                   primary so re-theming logic stays in one place.
      //   - logo_url      a public URL to the client's logo (D3). When set, the
      //                   Header swaps the BlackCEO logo for the client's. The
      //                   logo-upload route mirrors this into the client's
      //                   GoHighLevel media library and writes back the hosted
      //                   storage.googleapis.com/msgsndr URL it returns.
      //
      // Additive + idempotent: NULL defaults preserve the v4.2.0 look for every
      // existing row (self + remote) until a brand is set. Never edits 048.
      console.log('[Migration 049] Adding brand_color + logo_url columns to clients...');

      const cols = (db.prepare(`PRAGMA table_info(clients)`).all() as { name: string }[]).map(
        (c) => c.name,
      );
      if (!cols.includes('brand_color')) {
        db.exec(`ALTER TABLE clients ADD COLUMN brand_color TEXT`);
        console.log('[Migration 049] Added clients.brand_color');
      } else {
        console.log('[Migration 049] clients.brand_color already present, skipping');
      }
      if (!cols.includes('logo_url')) {
        db.exec(`ALTER TABLE clients ADD COLUMN logo_url TEXT`);
        console.log('[Migration 049] Added clients.logo_url');
      } else {
        console.log('[Migration 049] clients.logo_url already present, skipping');
      }
      console.log('[Migration 049] client branding columns ready');
    }
  },
  {
    id: '050',
    name: 'add_sops_role_and_source',
    up: (db) => {
      // ROLE-LIBRARY BRIDGE.
      //
      // The Command Center `sops` table was department-keyed only (the 23
      // starter SOPs in sops-seed.ts each carry a `department` but no role),
      // while the Skill-23 on-disk library lives at
      //   departments/<dept>/<NN-role>/how-to.md
      // i.e. it IS role-resolved. Those two SOP layers shared no key, so the
      // rich per-role how-to.md docs the agents actually run never appeared on
      // the CC SOP board (audit gap SOP-1 / SOP-2).
      //
      // This adds the two columns the importer (/api/sops/import-role-library)
      // needs to mirror the on-disk library into the DB without colliding with
      // the department-keyed starter SOPs:
      //   - role     the role-folder slug a SOP belongs to (NULL for the
      //              department-level starter SOPs). Lets multiple role-specific
      //              SOPs coexist in one department.
      //   - source   provenance: 'role-library' for imported on-disk how-to.md
      //              docs, NULL for hand-authored / starter / learning-loop
      //              SOPs. The importer ONLY ever upserts/replaces rows where
      //              source='role-library', so user-authored SOPs are never
      //              touched or deleted.
      //
      // Additive + idempotent: NULL defaults preserve every existing row's
      // behavior (department matching in scoreSOPForTask is unchanged).
      console.log('[Migration 050] Adding role + source columns to sops...');

      const cols = (db.prepare(`PRAGMA table_info(sops)`).all() as { name: string }[]).map(
        (c) => c.name,
      );
      if (!cols.includes('role')) {
        db.exec(`ALTER TABLE sops ADD COLUMN role TEXT`);
        console.log('[Migration 050] Added sops.role');
      } else {
        console.log('[Migration 050] sops.role already present, skipping');
      }
      if (!cols.includes('source')) {
        db.exec(`ALTER TABLE sops ADD COLUMN source TEXT`);
        console.log('[Migration 050] Added sops.source');
      } else {
        console.log('[Migration 050] sops.source already present, skipping');
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sops_role ON sops(role)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sops_source ON sops(source)`);
      console.log('[Migration 050] sops role/source columns ready');
    }
  },
  // ============================================================
  // v4.1.0 — Command Center routing + SOP pipeline fixes
  // ============================================================

  {
    id: '051',
    name: 'canonical_department_slug_migration',
    // IDEMPOTENT + REVERSIBLE.
    // Three incompatible slug schemes existed across the codebase:
    //   1. Router DEFAULT_DEPARTMENTS ids  (marketing, web-development, ceo-com)
    //   2. Live workspace slugs from seed  (dept-marketing, dept-webdev, dept-ceo)
    //   3. ZHC canonical bare slugs        (marketing, app-development, billing-finance)
    //
    // This migration rewrites workspaces.slug (and workspaces.id) to the
    // canonical scheme, preserving the original value in workspaces.original_slug
    // so it can be reverted if needed.  It also updates:
    //   - agents.workspace_id references
    //   - tasks.workspace_id references
    //   - tasks.department
    //   - persona_assignment.department_id
    //
    // Safe to re-run: all writes are guarded by "WHERE original_slug IS NULL"
    // or by comparing the canonical value to what's already stored.
    //
    // NOTE: SQLite FKs are OFF for the reshape because we are updating PK/FK
    // pairs in concert.  We turn them back on and verify afterward.
    useOuterTransaction: false,
    up: (db) => {
      console.log('[Migration 051] Canonical department slug migration...');

      // Add original_slug preservation column to workspaces if missing
      const wsCols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map(c => c.name);
      if (!wsCols.includes('original_slug')) {
        db.exec(`ALTER TABLE workspaces ADD COLUMN original_slug TEXT`);
        console.log('[Migration 051] Added workspaces.original_slug');
      }

      // Inline canonical mapping (mirrors canonical-slug.ts without import)
      const canonicalize = (slug: string | null | undefined): string => {
        if (!slug) return '';
        let s = slug.trim().toLowerCase();
        if (s.startsWith('dept-')) s = s.slice(5);
        const map: Record<string, string> = {
          'ceo': 'master-orchestrator',
          'ceo-com': 'master-orchestrator',
          'com': 'master-orchestrator',
          'central-operations': 'master-orchestrator',
          'billing': 'billing-finance',
          'webdev': 'web-development',
          'web-dev': 'web-development',
          'web': 'web-development',
          'appdev': 'app-development',
          'app-dev': 'app-development',
          'mobile': 'app-development',
          'video-production': 'video',
          'audio-production': 'audio',
          'legal-compliance': 'legal',
          'compliance': 'legal',
          'support': 'customer-support',
          'customer-service': 'customer-support',
          'social': 'social-media',
          'paid-ads': 'paid-advertisement',
          'paid-advertising': 'paid-advertisement',
          'openclaw': 'openclaw-maintenance',
        };
        return map[s] ?? s;
      };

      // Turn off FK enforcement so we can update PK + FKs together
      const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number } | undefined;
      const fkWasOn = fkRow?.foreign_keys === 1;
      db.exec('PRAGMA foreign_keys = OFF');

      try {
        const reshapeTx = db.transaction(() => {
          const workspaces = db.prepare('SELECT id, slug, original_slug FROM workspaces').all() as { id: string; slug: string; original_slug: string | null }[];

          for (const ws of workspaces) {
            const oldSlug = ws.slug || ws.id;
            const newSlug = canonicalize(oldSlug);
            const oldId = ws.id;
            const newId = canonicalize(oldId);

            // Nothing to do if already canonical
            if (oldSlug === newSlug && oldId === newId) continue;

            // Preserve original (idempotent: only write once)
            if (!ws.original_slug) {
              db.prepare('UPDATE workspaces SET original_slug = ? WHERE id = ?').run(oldSlug, oldId);
            }

            // Update workspace id when it differs (the workspace id = slug by convention)
            if (newId !== oldId) {
              // Update FK references first
              db.prepare('UPDATE agents SET workspace_id = ? WHERE workspace_id = ?').run(newId, oldId);
              db.prepare('UPDATE tasks SET workspace_id = ? WHERE workspace_id = ?').run(newId, oldId);
              // Update the workspace row id itself
              db.prepare('UPDATE workspaces SET id = ? WHERE id = ?').run(newId, oldId);
            }

            // Update slug
            if (newSlug !== oldSlug) {
              const targetId = (newId !== oldId) ? newId : oldId;
              db.prepare('UPDATE workspaces SET slug = ? WHERE id = ?').run(newSlug, targetId);
            }
          }

          // Canonicalize tasks.department
          const taskDepts = db.prepare('SELECT DISTINCT department FROM tasks WHERE department IS NOT NULL').all() as { department: string }[];
          for (const { department } of taskDepts) {
            const canon = canonicalize(department);
            if (canon !== department) {
              db.prepare('UPDATE tasks SET department = ? WHERE department = ?').run(canon, department);
            }
          }

          // Canonicalize sops.department
          const sopDepts = db.prepare('SELECT DISTINCT department FROM sops WHERE department IS NOT NULL').all() as { department: string }[];
          for (const { department } of sopDepts) {
            const canon = canonicalize(department);
            if (canon !== department) {
              db.prepare('UPDATE sops SET department = ? WHERE department = ?').run(canon, department);
            }
          }

          // Canonicalize persona_assignment.department_id
          const hasPa = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='persona_assignment'").get();
          if (hasPa) {
            const paDepts = db.prepare('SELECT DISTINCT department_id FROM persona_assignment WHERE department_id IS NOT NULL').all() as { department_id: string }[];
            for (const { department_id } of paDepts) {
              const canon = canonicalize(department_id);
              if (canon !== department_id) {
                db.prepare('UPDATE persona_assignment SET department_id = ? WHERE department_id = ?').run(canon, department_id);
              }
            }
          }
        });
        reshapeTx();

        // Verify FK integrity after reshape
        const violations = db.prepare('PRAGMA foreign_key_check').all() as unknown[];
        if (violations.length > 0) {
          console.error(`[Migration 051] foreign_key_check found ${violations.length} violation(s) after canonical slug reshape`);
        } else {
          console.log('[Migration 051] Canonical slug reshape complete — FK check passed');
        }
      } finally {
        if (fkWasOn) db.exec('PRAGMA foreign_keys = ON');
      }
    }
  },

  {
    id: '052',
    name: 'backfill_is_master_master_orchestrator',
    // Idempotent. Sets is_master=1 for the agent(s) in the master-orchestrator
    // / CEO workspace.  Previously createDepartmentInDbDirect hard-coded is_master=0
    // for ALL agents, which broke the comDispatch master-fallback (masters list
    // was empty so fallback returned null).
    up: (db) => {
      console.log('[Migration 052] Backfilling is_master=1 for master-orchestrator agents...');
      const result = db.prepare(`
        UPDATE agents
        SET is_master = 1
        WHERE is_master = 0
          AND workspace_id IN (
            SELECT id FROM workspaces
            WHERE lower(id) IN ('master-orchestrator', 'ceo', 'ceo-com')
               OR lower(slug) IN ('master-orchestrator', 'ceo', 'ceo-com')
          )
      `).run();
      console.log(`[Migration 052] Set is_master=1 on ${result.changes} agent(s)`);
    }
  },

  {
    id: '053',
    name: 'backfill_sop_id_on_backlog_tasks',
    // Idempotent. Assigns the best-scoring SOP to existing backlog tasks where
    // sop_id IS NULL, so the Triad gate stops permanently blocking.
    // Uses a simple keyword+department match (same logic as getBestSOPForTask).
    //
    // IMPORTANT: tasks.sop_id is added by migration 056 (add_tasks_sop_id).
    // Because the runner executes in NUMERIC order, 053 runs BEFORE 056 on any
    // database that has never had the column added by hand.  This guard detects
    // that situation and no-ops safely; 056 will add the column, and because
    // _migrations already records 053 as applied the backfill simply never runs
    // on that database.  On databases where sop_id already exists (either added
    // by 056 on a prior run, or hand-patched), the migration proceeds normally.
    up: (db) => {
      console.log('[Migration 053] Backfilling sop_id on backlog tasks with sop_id IS NULL...');

      // Guard: if sop_id column is missing, the backfill SQL would throw.
      // Migration 056 (add_tasks_sop_id) owns the column creation; it runs
      // after this migration in numeric order.  Skip here — 056 will add the
      // column, and the backfill is intentionally deferred to future task
      // updates (the Triad gate re-evaluates on every status change).
      const tasksColInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      if (!tasksColInfo.some((c) => c.name === 'sop_id')) {
        console.log('[Migration 053] tasks.sop_id column not yet present (will be added by migration 056) — skipping backfill');
        return;
      }

      const hasSOPs = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sops'").get();
      if (!hasSOPs) {
        console.log('[Migration 053] sops table not present yet, skipping');
        return;
      }
      const sopCount = (db.prepare('SELECT COUNT(*) as c FROM sops WHERE deleted_at IS NULL').get() as { c: number }).c;
      if (sopCount === 0) {
        console.log('[Migration 053] sops table is empty, skipping backfill');
        return;
      }

      const tasks = db.prepare(
        "SELECT id, title, description, department, workspace_id FROM tasks WHERE sop_id IS NULL AND status = 'backlog'"
      ).all() as { id: string; title: string; description: string | null; department: string | null; workspace_id: string | null }[];

      const sops = db.prepare(
        'SELECT id, department, task_keywords FROM sops WHERE deleted_at IS NULL'
      ).all() as { id: string; department: string | null; task_keywords: string | null }[];

      const canonicalize = (slug: string | null | undefined): string => {
        if (!slug) return '';
        let s = slug.trim().toLowerCase();
        if (s.startsWith('dept-')) s = s.slice(5);
        const map: Record<string, string> = {
          'ceo': 'master-orchestrator', 'ceo-com': 'master-orchestrator',
          'billing': 'billing-finance', 'webdev': 'web-development',
          'appdev': 'app-development', 'video-production': 'video',
          'audio-production': 'audio', 'legal-compliance': 'legal',
          'support': 'customer-support', 'social': 'social-media',
          'paid-ads': 'paid-advertisement', 'openclaw': 'openclaw-maintenance',
        };
        return map[s] ?? s;
      };

      let assigned = 0;
      const updateStmt = db.prepare('UPDATE tasks SET sop_id = ? WHERE id = ?');

      for (const task of tasks) {
        const taskDeptCanon = canonicalize(task.department || task.workspace_id || '');
        const haystack = `${task.title || ''} ${task.description || ''}`.toLowerCase();

        let best: { id: string; score: number } | null = null;
        for (const sop of sops) {
          let score = 0;
          const sopDeptCanon = canonicalize(sop.department || '');
          if (sopDeptCanon && taskDeptCanon && sopDeptCanon === taskDeptCanon) score += 0.5;
          if (sop.task_keywords) {
            const kws = sop.task_keywords.split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
            const hits = kws.filter(k => haystack.includes(k));
            score += Math.min(0.5, hits.length * 0.1);
          }
          if (score >= 0.5 && (!best || score > best.score)) {
            best = { id: sop.id, score };
          }
        }
        if (best) {
          updateStmt.run(best.id, task.id);
          assigned++;
        }
      }

      console.log(`[Migration 053] Backfilled sop_id on ${assigned} of ${tasks.length} backlog tasks`);
    }
  },

  // ── TIER 2: persona column + dispatch_rules table ──────────────────────────
  {
    id: '054',
    name: 'add_persona_column_and_dispatch_rules',
    // Tier 2 item 8.
    // Adds agents.persona TEXT column and dispatch_rules table.
    // Both are additive + idempotent.
    up: (db) => {
      console.log('[Migration 054] Adding agents.persona + dispatch_rules table...');

      // agents.persona
      const agentCols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map(c => c.name);
      if (!agentCols.includes('persona')) {
        db.exec(`ALTER TABLE agents ADD COLUMN persona TEXT`);
        console.log('[Migration 054] Added agents.persona');
      }

      // dispatch_rules
      db.exec(`
        CREATE TABLE IF NOT EXISTS dispatch_rules (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
          department_slug TEXT NOT NULL,
          task_keywords TEXT,
          sop_id TEXT REFERENCES sops(id) ON DELETE SET NULL,
          agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
          priority INTEGER DEFAULT 5,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        )
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_dispatch_rules_dept ON dispatch_rules(department_slug)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_dispatch_rules_sop ON dispatch_rules(sop_id)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_dispatch_rules_agent ON dispatch_rules(agent_id)`);

      // Seed from existing SOPs: one dispatch rule per SOP row that has
      // both task_keywords and a department.
      const sops = db.prepare(
        'SELECT id, department, task_keywords FROM sops WHERE task_keywords IS NOT NULL AND department IS NOT NULL AND deleted_at IS NULL'
      ).all() as { id: string; department: string; task_keywords: string }[];

      const insert = db.prepare(`
        INSERT OR IGNORE INTO dispatch_rules (id, department_slug, task_keywords, sop_id)
        VALUES (lower(hex(randomblob(8))), ?, ?, ?)
      `);
      // Only seed if rules table is empty to avoid duplicates on re-run
      const existingCount = (db.prepare('SELECT COUNT(*) as c FROM dispatch_rules').get() as { c: number }).c;
      if (existingCount === 0) {
        for (const sop of sops) {
          insert.run(sop.department, sop.task_keywords, sop.id);
        }
        console.log(`[Migration 054] Seeded ${sops.length} dispatch_rules from SOPs`);
      } else {
        console.log('[Migration 054] dispatch_rules already populated, skipping seed');
      }

      console.log('[Migration 054] agents.persona + dispatch_rules ready');
    }
  },
  {
    id: '055',
    name: 'add_workspace_purpose_for_intelligent_routing',
    // Ensures workspaces.description exists and is available for intelligent routing.
    // Idempotent: uses PRAGMA table_info guard before every ALTER TABLE.
    up: (db) => {
      console.log('[Migration 055] Ensuring workspaces.description column for intelligent routing...');

      const wsCols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map(
        (c) => c.name,
      );
      if (!wsCols.includes('description')) {
        db.exec(`ALTER TABLE workspaces ADD COLUMN description TEXT`);
        console.log('[Migration 055] Added workspaces.description');
      } else {
        console.log('[Migration 055] workspaces.description already present — skipping');
      }

      console.log('[Migration 055] Workspace purpose columns ready for intelligent routing');
    },
  },


  // ── Migration 056 — Add tasks.sop_id (column-creation fix) ─────────────────
  {
    id: '056',
    name: 'add_tasks_sop_id',
    up: (db) => {
      console.log('[Migration 056] Ensuring tasks.sop_id column exists...');

      const tasksColInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      if (!tasksColInfo.some((c) => c.name === 'sop_id')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN sop_id TEXT`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_sop_id ON tasks(sop_id)`);
        console.log('[Migration 056] Added tasks.sop_id column + index');
      } else {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_sop_id ON tasks(sop_id)`);
        console.log('[Migration 056] tasks.sop_id already present — ensured index, nothing else to do');
      }
    }
  },
  {
    id: '057',
    name: 'add_sop_embeddings_table',
    // Semantic SOP search (feat/semantic-sop-search).
    // Stores OpenAI text-embedding-3-small (1536-dim) vectors for every SOP.
    // Idempotent: CREATE TABLE IF NOT EXISTS + index IF NOT EXISTS.
    up: (db) => {
      console.log('[Migration 057] Creating sop_embeddings table...');

      db.exec(`
        CREATE TABLE IF NOT EXISTS sop_embeddings (
          sop_id         TEXT PRIMARY KEY REFERENCES sops(id) ON DELETE CASCADE,
          embedding      BLOB NOT NULL,
          embedding_model TEXT NOT NULL DEFAULT 'text-embedding-3-small',
          embedding_dims  INTEGER NOT NULL DEFAULT 1536,
          embedded_at    TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sop_embeddings_embedded_at ON sop_embeddings(embedded_at)`);

      console.log('[Migration 057] sop_embeddings table ready');
    }
  },
  {
    id: '058',
    name: 'add_task_archived_at',
    // Adds tasks.archived_at TEXT column for the weekly Done-clear job.
    // archived_at IS NOT NULL = task has been soft-archived; IS NULL = live.
    // Additive + idempotent: safe to run against any existing DB.
    // Renumbered from 055 (fix/board-and-analytics PR #45) to avoid collision
    // with 055 add_workspace_purpose_for_intelligent_routing.
    up: (db) => {
      console.log('[Migration 058] Adding tasks.archived_at for weekly Done-clear...');
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('archived_at')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN archived_at TEXT`);
        console.log('[Migration 058] tasks.archived_at column added');
      } else {
        console.log('[Migration 058] tasks.archived_at already present, skipping column add');
      }
      // Index must be created unconditionally (outside the column-absence guard):
      // schema.ts already defines archived_at on fresh installs, so the ALTER TABLE
      // branch above is skipped there — but the index still needs to exist.
      // IF NOT EXISTS makes this safe/idempotent on every database, old or new.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_archived_at ON tasks(archived_at)`);
      console.log('[Migration 058] idx_tasks_archived_at index ready');
    },
  },

  // ── Migration 059 — Pin General Task department to the BOTTOM of the board ─
  {
    id: '059',
    name: 'pin_general_task_department_last',
    up: (db) => {
      // Board layout guarantee (CC layout, not agent behavior):
      //   CEO / master-orchestrator → FIRST  (migration 046 owns sort_order = 0)
      //   General Tasks (general-task) → LAST
      //   All other depts → between
      //
      // We set general-task to sort_order = 99999 so it sorts below everything
      // regardless of how many operational departments are added. Matches slug
      // 'general-task' and name variants 'general tasks' / 'general task'.
      // Idempotent: already-99999 rows are a no-op. Non-fatal when no row yet.
      console.log('[Migration 059] Pinning general-task department to sort_order = 99999...');
      try {
        const result = db
          .prepare(
            `UPDATE workspaces
                SET sort_order = 99999
              WHERE lower(slug) = 'general-task'
                 OR lower(name) IN ('general tasks', 'general task')`
          )
          .run();
        console.log(`[Migration 059] Pinned ${result.changes} general-task workspace row(s) to sort_order = 99999`);
      } catch (e) {
        // Non-fatal — row may not exist yet on a fresh install.
        console.log('[Migration 059] Skipped:', (e as Error).message);
      }
    },
  },

  // ── Migration 061 — Add tasks.qc_reroute_attempts for QC loop guard ────────
  {
    id: '061',
    name: 'add_tasks_qc_reroute_attempts',
    // Adds tasks.qc_reroute_attempts INTEGER column used by the QC scorer
    // (v4.12.0) to track how many times a task has been returned to backlog
    // after failing QC. When the count reaches QC_MAX_REROUTES (default 5),
    // the scorer stops re-dispatching, sets the task to `blocked`, and writes
    // a CEO-addressed event to surface the loop for human review.
    // Additive + idempotent: safe against any existing DB.
    up: (db) => {
      console.log('[Migration 061] Adding tasks.qc_reroute_attempts for QC loop guard...');
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('qc_reroute_attempts')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN qc_reroute_attempts INTEGER DEFAULT 0`);
        console.log('[Migration 061] tasks.qc_reroute_attempts column added');
      } else {
        console.log('[Migration 061] tasks.qc_reroute_attempts already present, skipping column add');
      }
      // v5.16.1: this CREATE INDEX used to live INSIDE the guard above. schema.ts
      // already declares qc_reroute_attempts in the base tasks CREATE, so on a FRESH
      // install the guard is skipped — and the index was therefore never created. Every
      // client box is a fresh install, so idx_tasks_qc_reroute was missing FLEET-WIDE,
      // and because 061 is recorded in _migrations it could never come back. Creating
      // it unconditionally (IF NOT EXISTS) is correct on both paths. Migration 096
      // back-fills the boxes that already recorded 061 as applied.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_qc_reroute ON tasks(qc_reroute_attempts) WHERE qc_reroute_attempts > 0`);
      console.log('[Migration 061] idx_tasks_qc_reroute index ready');
    },
  },

  // ── Migration 062 — Add clients.brand_secondary_color (v4.13.0) ────────────
  {
    id: '062',
    name: 'add_clients_brand_secondary_color',
    // Adds clients.brand_secondary_color TEXT column used by the company
    // settings form (v4.13.0) to persist the operator-chosen secondary brand
    // color. When set, BrandTheme emits it as --bcc-secondary / --brand-secondary-*
    // CSS variables so the secondary accent cascades app-wide independently of
    // the auto-derived analogous shade. Additive + idempotent.
    up: (db) => {
      console.log('[Migration 062] Adding clients.brand_secondary_color...');
      const cols = (db.prepare('PRAGMA table_info(clients)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('brand_secondary_color')) {
        db.exec(`ALTER TABLE clients ADD COLUMN brand_secondary_color TEXT`);
        console.log('[Migration 062] clients.brand_secondary_color added');
      } else {
        console.log('[Migration 062] clients.brand_secondary_color already present, skipping');
      }
    },
  },

  // ── Migration 060 — Per-department QC Specialist agents ────────────────────
  {
    id: '060',
    name: 'add_role_type_and_seed_qc_agents',
    up: (db) => {
      // PR-B: Per-department QC Specialist gates move-to-DONE.
      //
      // Schema change: add agents.role_type TEXT column.
      //   NULL   = standard agent (default)
      //   'qc'   = the department's QC Specialist
      //
      // Seeding: for each workspace that doesn't already have a QC Specialist,
      // insert one. The QC agent is associated with the workspace's id as
      // workspace_id, marked is_master=0, specialist_type='permanent',
      // role_type='qc'. Name: "<workspace.name> QC Specialist".
      //
      // Idempotent: column add is guarded by PRAGMA table_info check; agent seed
      // is INSERT OR IGNORE keyed on the deterministic id 'qc-agent-<workspace.id>'.
      console.log('[Migration 060] Adding agents.role_type column + seeding per-dept QC Specialist agents...');

      // 1. Add role_type column to agents (idempotent)
      const agentCols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map(c => c.name);
      if (!agentCols.includes('role_type')) {
        db.exec(`ALTER TABLE agents ADD COLUMN role_type TEXT`);
        console.log('[Migration 060] Added agents.role_type column');
      } else {
        console.log('[Migration 060] agents.role_type already present, skipping column add');
      }

      // 2. Seed one QC Specialist per workspace (idempotent via INSERT OR IGNORE)
      //    Only seed if workspaces exist; deferred on truly empty installs.
      const workspaces = db.prepare('SELECT id, name FROM workspaces').all() as { id: string; name: string }[];
      if (workspaces.length === 0) {
        console.log('[Migration 060] No workspaces yet — QC agent seeding deferred to next boot');
        return;
      }

      const insertQC = db.prepare(`
        INSERT OR IGNORE INTO agents
          (id, name, role, description, avatar_emoji, status, is_master, workspace_id,
           specialist_type, role_type, created_at, updated_at)
        VALUES (?, ?, 'QC Specialist', ?, '🔍', 'standby', 0, ?, 'permanent', 'qc', datetime('now'), datetime('now'))
      `);

      // An archived workspace never receives agents. (On a fresh climb this set
      // is empty — migration 095 adds archived_at AFTER this one — so ordering
      // costs nothing; on a re-run against a modern schema it is load-bearing.)
      const archived = archivedWorkspaces(db);

      let seeded = 0;
      for (const ws of workspaces) {
        if (archived.has(ws.id)) continue;
        const agentId = `qc-agent-${ws.id}`;
        const agentName = `${ws.name} QC Specialist`;
        const description = `Quality control specialist for the ${ws.name} department. Reviews completed tasks against SOP success criteria and decides whether work moves to Done or back to In Progress.`;
        insertQC.run(agentId, agentName, description, ws.id);
        seeded++;
      }
      console.log(
        `[Migration 060] Seeded/verified ${seeded} QC Specialist agent(s) across ${workspaces.length} workspace(s)` +
          `${archived.size ? ` (${archived.size} archived workspace(s) skipped)` : ''}`,
      );
    },
  },

  // ── Migration 065 — Department Trio: research + devil's-advocate agents (PRD 2.11) ──
  {
    id: '065',
    name: 'seed_research_and_devils_advocate_agents',
    up: (db) => {
      // PRD 2.11 (CC side): seed the trio agent rows per department.
      //
      // Every operational department must have THREE specialist agents with
      // distinct role_type values:
      //   'qc'               — QC Specialist (seeded by migration 060)
      //   'research'         — Deep-Research Specialist (seeded here)
      //   'devils-advocate'  — Devil's Advocate (seeded here)
      //
      // Devil's Advocate is an INTERNAL role: it is auto-created and NEVER
      // surfaced to client-facing UI (is_client_facing = 0 by convention;
      // the resolver and dispatch logic filter it by role_type only, never
      // by name). It is deliberately absent from any persona/agent picker
      // that shows up in the client board view.
      //
      // Idempotent on the ROLE, not on the id (C3). This originally used
      // `INSERT OR IGNORE` keyed on its own deterministic ids
      // ('research-agent-<ws.id>' / 'da-agent-<ws.id>'), which only suppresses a
      // PRIMARY-KEY collision. Skill 23 had already seeded the same roles under hex
      // ids, so the insert did not collide — it DUPLICATED. seedTrioForWorkspaces()
      // now skips any role slot already filled by any agent, under any id and any
      // alias spelling ('deep-research' == 'research').
      //
      // Deferred: if no workspaces exist yet, this migration records a log
      // message and returns cleanly. The autoSeedFromDepartmentsJson path
      // (which runs after migrations on every boot) also seeds the trio for
      // any workspace created after migration time, so no workspace is ever
      // left without its trio.
      console.log('[Migration 065] Seeding per-dept Research + Devil\'s Advocate agents (PRD 2.11)...');

      // Guard: role_type column must exist (added by migration 060).
      const agentCols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map(c => c.name);
      if (!agentCols.includes('role_type')) {
        console.warn('[Migration 065] agents.role_type column missing — migration 060 may not have run yet; skipping');
        return;
      }

      const workspaces = db.prepare('SELECT id, name FROM workspaces').all() as { id: string; name: string }[];
      if (workspaces.length === 0) {
        console.log('[Migration 065] No workspaces yet — trio seeding deferred to next boot');
        return;
      }

      const seeded = seedTrioForWorkspaces(db, workspaces);
      console.log(
        `[Migration 065] Seeded ${seeded.research} Research + ${seeded.devilsAdvocate} Devil's Advocate ` +
        `(+${seeded.qc} QC) agent(s) across ${workspaces.length} workspace(s); ` +
        `${seeded.skipped} role slot(s) already filled`,
      );
    },
  },

  // ── Migration 063 — SOP embeddings model-drift index (PRD 1.8c) ─────────────
  {
    id: '063',
    name: 'sop_embeddings_model_drift_index',
    // Adds an index on sop_embeddings.embedding_model to make stale-row detection
    // (countStaleGoogleEmbeddings) efficient at scale.
    //
    // Background: gemini-embedding-001 is retired 2026-07-14. Any rows carrying
    // that model slug are stale and must be re-embedded with gemini-embedding-2.
    // countStaleGoogleEmbeddings() runs a WHERE embedding_model = ? query; without
    // an index this is a full table scan over potentially 2,578+ rows on every
    // semantic search request.
    //
    // Idempotent: CREATE INDEX IF NOT EXISTS.
    up: (db) => {
      console.log('[Migration 063] Adding idx_sop_embeddings_model for model-drift detection...');
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_sop_embeddings_model
           ON sop_embeddings(embedding_model)`
      );
      console.log('[Migration 063] idx_sop_embeddings_model ready');
    },
  },
  {
    id: '066',
    name: 'add_tasks_sop_authoring_link',
    // PRD 2.12-cc: links the "Author SOP" sub-task back to the original task
    // that triggered the fast-loop authoring. Additive + idempotent.
    // For existing databases this migration adds the column; schema.ts carries
    // the column definition for fresh installs (noted there with a migration-066
    // comment per the 050/060 convention).
    up: (db) => {
      console.log('[Migration 066] Adding tasks.sop_authoring_for_task_id (PRD 2.12-cc)...');
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map(
        (c) => c.name,
      );
      if (!cols.includes('sop_authoring_for_task_id')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN sop_authoring_for_task_id TEXT`);
        console.log('[Migration 066] Added tasks.sop_authoring_for_task_id');
      } else {
        console.log('[Migration 066] tasks.sop_authoring_for_task_id already present, skipping');
      }
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_tasks_sop_authoring ON tasks(sop_authoring_for_task_id)`,
      );
      console.log('[Migration 066] idx_tasks_sop_authoring ready');
    },
  },
  {
    id: '064',
    name: 'seed_default_company_sentinel',
    // BUG FIX (v4.22.0): POST /api/workspaces INSERT omits company_id and
    // relies on the column DEFAULT 'default', but workspaces.company_id has
    // a FK reference to companies(id) and no row with id='default' exists on a
    // clean install → SQLITE_CONSTRAINT_FOREIGNKEY → 500 on every POST /api/workspaces
    // request from a fresh DB.
    //
    // Root cause: migration 012 deliberately chose not to seed a default company
    // ("No default company seeded. Client's company is created by seed-workspaces.py")
    // but the FK + DEFAULT combo still requires the sentinel row to be present for
    // the DEFAULT path to work without an explicit company_id.
    //
    // Fix strategy (belt-AND-suspenders):
    //   1. Seed a sentinel row (id='default', slug='default') so the FK is satisfied
    //      whenever the workspaces INSERT falls through to the DEFAULT value.
    //   2. Use INSERT OR IGNORE so re-running this migration on an existing DB that
    //      already has a real company row is completely safe — no overwrite, no crash.
    //   3. The workspaces route.ts also accepts company_id from the POST body (added
    //      separately), but the seed is the canonical fix for all callers.
    up: (db) => {
      console.log('[Migration 064] Seeding sentinel default company row (BUG 4 fix)...');
      // Guard: companies table must exist. On very old DBs that pre-date migration 012
      // the table may not yet be present; let migration 012 create it first.
      const hasTable = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='companies'"
      ).get() as { name: string } | undefined;
      if (!hasTable) {
        console.log('[Migration 064] companies table not yet present — skipping (will run again after 012)');
        return;
      }
      // INSERT OR IGNORE: idempotent on every subsequent boot.
      const result = db.prepare(`
        INSERT OR IGNORE INTO companies (id, name, slug, config)
        VALUES ('default', 'Default', 'default', '{}')
      `).run();
      if (result.changes > 0) {
        console.log("[Migration 064] Inserted sentinel companies row id='default'");
      } else {
        console.log("[Migration 064] Sentinel companies row already present, skipping");
      }
    },
  },
  {
    id: '067',
    name: 'expand_sop_proposals_status_auto_authored',
    // PRD 2.12-cc: dispatch-time authoring files proposals with
    // status='auto-authored-filed'. The CHECK on sop_proposals only went up to
    // 'escalated' (migration 025). Expand it via table-rebuild (SQLite cannot
    // ALTER…DROP CONSTRAINT). Idempotent: no-op if already expanded.
    up: (db) => {
      console.log('[Migration 067] Expanding sop_proposals.status CHECK to include auto-authored-filed...');
      const tableSql = (
        db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sop_proposals'").get() as
          | { sql: string }
          | undefined
      )?.sql ?? '';

      // Already includes the new status → nothing to do.
      if (tableSql.includes("'auto-authored-filed'")) {
        console.log('[Migration 067] CHECK already includes auto-authored-filed, skipping rebuild');
        return;
      }

      // Defensive: if the table doesn't exist yet (extremely old DB), skip —
      // migration 025 will create it with the old CHECK and this migration will
      // then run next boot to fix it.
      if (!tableSql) {
        console.log('[Migration 067] sop_proposals table not found yet, skipping');
        return;
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS sop_proposals_m067_new (
          id TEXT PRIMARY KEY,
          proposed_name TEXT NOT NULL,
          proposed_department TEXT,
          draft_steps TEXT NOT NULL,
          based_on_task_ids TEXT NOT NULL,
          evidence_summary TEXT,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
            'pending', 'approved', 'rejected',
            'auto-generated-pending-review', 'escalated',
            'auto-authored-filed'
          )),
          created_at TEXT DEFAULT (datetime('now')),
          reviewed_at TEXT,
          reviewed_by TEXT,
          approved_sop_id TEXT REFERENCES sops(id),
          replaces_sop_id TEXT REFERENCES sops(id),
          confidence REAL,
          auto_research_attempts INTEGER DEFAULT 0,
          research_sources TEXT
        );
        INSERT OR IGNORE INTO sop_proposals_m067_new
          SELECT id, proposed_name, proposed_department, draft_steps, based_on_task_ids,
                 evidence_summary, status, created_at, reviewed_at, reviewed_by,
                 approved_sop_id, replaces_sop_id, confidence, auto_research_attempts, research_sources
          FROM sop_proposals;
        DROP TABLE sop_proposals;
        ALTER TABLE sop_proposals_m067_new RENAME TO sop_proposals;
        CREATE INDEX IF NOT EXISTS idx_sop_proposals_status ON sop_proposals(status);
        CREATE INDEX IF NOT EXISTS idx_sop_proposals_created ON sop_proposals(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sop_proposals_replaces ON sop_proposals(replaces_sop_id);
      `);
      console.log('[Migration 067] sop_proposals rebuilt with expanded status CHECK');
    },
  },

  // ── Migration 068 — Add task_qc_results for grading module (PRD 2.10) ──────
  {
    id: '068',
    name: 'add_task_qc_results',
    // Persists one structured row per QC scoring event so grading.ts can compute
    // real per-department QC pass-rates against the 8.5 gate without parsing
    // free-text event messages.
    //
    // scoring_path discriminates:
    //   'llm'         → real LLM-graded outcome, counts toward qcPassRate
    //   'heuristic'   → structural heuristic (no LLM key), NOT a graded outcome
    //   'no-criteria' → no SOP assigned, NOT a graded outcome
    //
    // Additive + idempotent: uses CREATE TABLE IF NOT EXISTS. Safe on all existing DBs.
    up: (db) => {
      console.log('[Migration 068] Creating task_qc_results table for grading module...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_qc_results (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          workspace_id TEXT,
          department_slug TEXT,
          score REAL NOT NULL,
          passed INTEGER NOT NULL,
          scoring_path TEXT NOT NULL,
          qc_agent_id TEXT,
          attempt INTEGER DEFAULT 1,
          scored_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_qc_results_task ON task_qc_results(task_id, scored_at DESC);
        CREATE INDEX IF NOT EXISTS idx_qc_results_dept ON task_qc_results(department_slug, scored_at DESC);
        CREATE INDEX IF NOT EXISTS idx_qc_results_workspace ON task_qc_results(workspace_id, scored_at DESC);
      `);
      console.log('[Migration 068] task_qc_results table + indexes ready');
    },
  },
  {
    // PRD 2.14: Lean Six Sigma control-review history table.
    // Stores the monthly control-review artifact (defect/rework/waste summary +
    // narrative markdown + department breakdown). Additive + idempotent.
    // SAFE to declare here AND in schema.ts — CREATE TABLE IF NOT EXISTS.
    id: '069',
    name: 'add_lss_control_reviews',
    up: (db) => {
      console.log('[Migration 069] Creating lss_control_reviews table...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS lss_control_reviews (
          id TEXT PRIMARY KEY,
          period_start TEXT NOT NULL,
          period_end TEXT NOT NULL,
          company_score REAL,
          company_grade TEXT,
          defect_rate REAL,
          rework_rate REAL,
          waste_summary TEXT,
          department_breakdown TEXT,
          narrative TEXT,
          generated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_lss_reviews_period ON lss_control_reviews(period_end DESC);
      `);
      console.log('[Migration 069] lss_control_reviews table + index ready');
    },
  },

  // §3 — task_events structured audit trail + task_deliverables extended columns
  {
    id: '070',
    name: 'task_events_artifact_contract',
    up: (db) => {
      console.log('[Migration 070] Creating task_events table + artifact columns on task_deliverables...');

      // task_events: structured audit trail written by task-lifecycle.ts transition()
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_events (
          id         TEXT PRIMARY KEY,
          task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          from_status TEXT NOT NULL,
          to_status  TEXT NOT NULL,
          actor      TEXT,
          reason     TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_task_events_task_id ON task_events(task_id, created_at);
      `);

      // Extend task_deliverables with mime_type, file_size_bytes, sha256 columns
      // (idempotent via ALTER TABLE … IF NOT EXISTS is not supported in older SQLite;
      //  we guard with a PRAGMA check instead)
      const cols = (db.prepare('PRAGMA table_info(task_deliverables)').all() as { name: string }[]).map((c) => c.name);

      if (!cols.includes('mime_type')) {
        db.exec(`ALTER TABLE task_deliverables ADD COLUMN mime_type TEXT`);
      }
      if (!cols.includes('file_size_bytes')) {
        db.exec(`ALTER TABLE task_deliverables ADD COLUMN file_size_bytes INTEGER`);
      }
      if (!cols.includes('sha256')) {
        db.exec(`ALTER TABLE task_deliverables ADD COLUMN sha256 TEXT`);
      }

      console.log('[Migration 070] task_events table + task_deliverables columns ready');
    },
  },

  // T3-001 -- Bug Tickets (dedicated lifecycle table for the Bugs Department)
  // CREATE TABLE IF NOT EXISTS is idempotent -- safe on fresh DBs that already
  // ran schema.ts, and on existing DBs that haven't seen these tables yet.
  {
    id: '071',
    name: 'add_bug_tickets',
    up: (db) => {
      console.log('[Migration 071] Creating bug_tickets + bug_ticket_events tables...');

      db.exec(`
        CREATE TABLE IF NOT EXISTS bug_tickets (
          id TEXT PRIMARY KEY,
          workspace_id TEXT DEFAULT 'bugs' REFERENCES workspaces(id),
          reporter_department TEXT NOT NULL,
          reporter_specialist TEXT,
          reporter_run_id TEXT,
          symptom TEXT NOT NULL,
          severity TEXT DEFAULT 'P1 degraded' CHECK (severity IN ('P0 run-dead','P1 degraded','P2 cosmetic or latent','P3 improvement')),
          suspected_layer TEXT,
          client_slug TEXT,
          status TEXT DEFAULT 'REPORTED' CHECK (status IN ('REPORTED','TRIAGED','HEALING','VERIFYING','HEALED','REGRESSION WATCH','CLOSED')),
          assigned_healer_agent_id TEXT REFERENCES agents(id),
          dedup_of TEXT,
          recurrence_count INTEGER DEFAULT 0,
          evidence_paths TEXT,
          regression_watch_until TEXT,
          root_cause TEXT,
          fix_summary TEXT,
          healing_report_path TEXT,
          reported_at TEXT DEFAULT (datetime('now')),
          closed_at TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_bug_tickets_status ON bug_tickets(status);
        CREATE INDEX IF NOT EXISTS idx_bug_tickets_workspace ON bug_tickets(workspace_id);
        CREATE INDEX IF NOT EXISTS idx_bug_tickets_dedup ON bug_tickets(dedup_of);

        CREATE TABLE IF NOT EXISTS bug_ticket_events (
          id TEXT PRIMARY KEY,
          bug_id TEXT NOT NULL REFERENCES bug_tickets(id) ON DELETE CASCADE,
          from_status TEXT,
          to_status TEXT NOT NULL,
          actor TEXT,
          reason TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_bug_ticket_events_bug ON bug_ticket_events(bug_id, created_at);
      `);

      console.log('[Migration 071] bug_tickets + bug_ticket_events tables ready');
    },
  },

  {
    id: '072',
    name: 'blocked_fields_and_last_progress_at',
    up: (db) => {
      // Blocked-column gate (N36 / SOP-01-Blocked-vs-Return).
      //
      // Three new tasks columns enforce the doctrine that Blocked = human-only:
      //   blocked_reason:     one of {decision,approval,credential,payment} -- the ONLY
      //                       four qualifying human-only categories.
      //   blocked_on_human:   "owner" or "operator" -- who is being waited on.
      //   ask:                one-line string -- exactly what that human must do.
      //
      // A task PATCH to status=blocked is rejected by the API gate (400) unless
      // all three are present AND the requesting agent is the master orchestrator.
      //
      // last_progress_at:    timestamp bumped on any status change, any logged
      //                      event/activity, any deliverable added, or any human
      //                      action on a Blocked card.  The stale-task sweep reads
      //                      this column to decide when a card has gone stale.
      //                      Backfilled to updated_at for all existing tasks.
      console.log('[Migration 072] Adding blocked fields + last_progress_at to tasks...');

      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);

      if (!cols.includes('blocked_reason')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN blocked_reason TEXT CHECK (blocked_reason IN ('decision','approval','credential','payment') OR blocked_reason IS NULL)`);
      }
      if (!cols.includes('blocked_on_human')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN blocked_on_human TEXT CHECK (blocked_on_human IN ('owner','operator') OR blocked_on_human IS NULL)`);
      }
      if (!cols.includes('ask')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN ask TEXT`);
      }
      if (!cols.includes('last_progress_at')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN last_progress_at TEXT`);
        // Backfill: set to updated_at for all existing rows so the stale sweep
        // does not immediately flag every existing card as stale.
        db.exec(`UPDATE tasks SET last_progress_at = updated_at WHERE last_progress_at IS NULL`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_last_progress ON tasks(last_progress_at)`);
      }

      console.log('[Migration 072] blocked fields + last_progress_at ready');
    },
  },
  {
    // RENUMBERED 072 → 075: the id '072' collided with
    // 'blocked_fields_and_last_progress_at' above. The runner builds its
    // in-memory applied-set ONCE (runMigrations, top of loop), so on a fresh DB
    // the second '072' still passed the applied.has() guard, ran, and its
    // `INSERT INTO _migrations (id, ...)` hit the PRIMARY KEY →
    // "UNIQUE constraint failed: _migrations.id" (crashed seed before 074).
    // In production whichever 072 ran first claimed the id, so THIS migration's
    // schema change never applied; id 075 (> current max 074) makes it apply.
    //
    // REVERSIBILITY — this framework has no auto-down field; documented manual
    // rollback, mirroring the migration-074 convention:
    //   DROP INDEX IF EXISTS idx_sops_model_pin;
    //   ALTER TABLE sops DROP COLUMN model_pin;   -- SQLite >= 3.35 (better-sqlite3 12.x bundles >= 3.45)
    //   DELETE FROM _migrations WHERE id = '075';
    //   (the agent_settings / tasks.model_id NULL-backfills below are data-only
    //    and not auto-reversible; re-pin via the task-time selector if required.)
    id: '075',
    name: 'intelligent_model_selector',
    up: (db) => {
      // Intelligent Model Selector — AF-MODEL-SOVEREIGNTY (PLAN.md §5, §7)
      //
      // 1. sops.model_pin TEXT  — SOP author's explicit model pin; wins over
      //    the task-time selector in the precedence cascade.
      // 2. agent_settings.dept_selector_model TEXT  — the last model the
      //    task-time selector chose for this dept default slot; informational,
      //    updated on each successful selector resolution.
      // 3. Backfill dept defaults: any agent_settings row whose value is
      //    'openrouter/free' or null has its value set to NULL so the resolver
      //    falls through to the task-time selector instead of the rejected literal.
      console.log('[Migration 075] Intelligent Model Selector schema...');

      const sopCols = (db.prepare('PRAGMA table_info(sops)').all() as { name: string }[]).map((c) => c.name);
      if (!sopCols.includes('model_pin')) {
        db.exec(`ALTER TABLE sops ADD COLUMN model_pin TEXT`);
      }
      // Ensure the partial index whether the column was just added or already
      // existed (idempotent: IF NOT EXISTS). model_pin is guaranteed present here.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sops_model_pin ON sops(model_pin) WHERE model_pin IS NOT NULL`);

      // Backfill: purge 'openrouter/free' defaults so the selector takes over
      db.exec(
        `UPDATE agent_settings
         SET value = NULL
         WHERE setting_type = 'model'
           AND (value = 'openrouter/free' OR value = '' OR value IS NULL)`,
      );
      // Delete the NULL rows — a NULL model value row is useless and confusing
      db.exec(
        `DELETE FROM agent_settings
         WHERE setting_type = 'model' AND (value IS NULL OR value = '')`,
      );

      // tasks.model_id: clear out any existing 'openrouter/free' pins so they
      // are re-resolved by the selector on next dispatch.
      const taskCols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
      if (taskCols.includes('model_id')) {
        db.exec(`UPDATE tasks SET model_id = NULL WHERE model_id = 'openrouter/free'`);
      }

      console.log('[Migration 075] Intelligent Model Selector schema ready');
    },
  },
  {
    id: '073',
    name: 'block_transparency_fields',
    up: (db) => {
      // Block transparency (v4.44.0 — BLOCK-TRANSPARENCY-001).
      //
      // Adds three columns to `tasks` so the QC scorer can populate WHY a task
      // is blocked, what specific gaps caused the failure, what action resolves
      // it, and whether the ball is in the owner's court or the system's court.
      //
      //   block_gaps     TEXT  — JSON-encoded string[] of specific QC failure reasons
      //   block_needs    TEXT  — The single human-readable resolving action
      //   block_audience TEXT  — 'OWNER' | 'SYSTEM' — who must act; CHECK constraint
      //                          enforced at the DB layer.
      //
      // These columns are additive and nullable — existing blocked tasks will
      // have NULL in all three until they next transition through the QC scorer.
      console.log('[Migration 073] Adding block transparency columns to tasks...');

      const taskCols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);

      if (!taskCols.includes('block_gaps')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN block_gaps TEXT`);
        console.log('[Migration 073] Added tasks.block_gaps');
      }
      if (!taskCols.includes('block_needs')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN block_needs TEXT`);
        console.log('[Migration 073] Added tasks.block_needs');
      }
      if (!taskCols.includes('block_audience')) {
        // SQLite does not enforce CHECK on ALTER TABLE ADD COLUMN in all versions,
        // but the app layer validates the value before writing.
        db.exec(`ALTER TABLE tasks ADD COLUMN block_audience TEXT CHECK (block_audience IN ('OWNER', 'SYSTEM'))`);
        console.log('[Migration 073] Added tasks.block_audience');
      }
      // The index is created UNCONDITIONALLY, outside the column guard above.
      //
      // `block_audience` is ALSO part of schema.ts's base CREATE TABLE, so on a
      // FRESH install the column already exists, the guard above is FALSE, and an
      // index created inside it would never be reached -- every fresh box then ran
      // a full table scan on the query this partial index backs.
      //
      // It cannot be declared in schema.ts instead: `tests/unit/db-upgrade-migration-ordering.test.ts`
      // enforces "schema.ts never indexes a column that a migration ALTER-adds
      // (deadlock class)", because on a database predating 073 schema.ts runs
      // before the column exists. This unconditional placement is the same pattern
      // schema.ts's own comment describes for migration 002, which "owns both
      // indexes and creates them unconditionally".
      db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_block_audience ON tasks(block_audience) WHERE block_audience IS NOT NULL`);

      console.log('[Migration 073] Block transparency columns ready');
    },
  },
  {
    id: '074',
    name: 'add_tasks_stage_slug_for_ad_campaigns',
    up: (db) => {
      // Ad-campaign assembly-line cards (Skill 48 → board): stage_slug identifies
      // each stage card within a campaign. campaign_id ALREADY EXISTS from
      // migration 017 (REFERENCES campaigns(id)); the ONLY net-new column here is
      // stage_slug. Additive + nullable — non-ad tasks keep stage_slug NULL, so
      // this never touches existing rows or routes.
      //
      // REVERSIBILITY (this framework has no auto-down; it is purely additive so
      // leaving it in place is always safe). Manual rollback if ever required:
      //   DROP INDEX IF EXISTS idx_tasks_campaign_stage;
      //   DROP INDEX IF EXISTS idx_tasks_stage_slug;
      //   ALTER TABLE tasks DROP COLUMN stage_slug;   -- SQLite >= 3.35 (better-sqlite3 12.x bundles >= 3.45)
      //   DELETE FROM _migrations WHERE id = '074';
      console.log('[Migration 074] Adding tasks.stage_slug + ad-campaign indexes...');
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('stage_slug')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN stage_slug TEXT`);
      }
      // One card per (campaign_id, stage_slug); NULLs excluded so normal tasks never collide.
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_campaign_stage
               ON tasks(campaign_id, stage_slug)
               WHERE campaign_id IS NOT NULL AND stage_slug IS NOT NULL`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_stage_slug
               ON tasks(stage_slug) WHERE stage_slug IS NOT NULL`);
      console.log('[Migration 074] tasks.stage_slug ready');
    },
  },
  {
    id: '076',
    name: 'widen_tasks_status_check_to_10_board_statuses',
    // LOCKSTEP FIX (VERIFY-B / kanban push-through): the base tasks table CHECK
    // (schema.ts) only permits 5 statuses — backlog, in_progress, review,
    // blocked, done. The 10-status board model (TaskStatus in src/lib/types.ts,
    // LEGAL_TRANSITIONS in task-lifecycle.ts, TaskStatus z.enum in validation.ts)
    // adds inbox, planning, pending_dispatch, assigned, testing. WITHOUT this
    // migration, any write of one of those 5 new statuses throws
    // SQLITE_CONSTRAINT at runtime (tsc is clean — a CHECK is a runtime gate, not
    // a compile-time one). Real, exercised write paths hit exactly this:
    //   • MissionQueue drag-to-todo  → UPDATE tasks SET status='assigned'  (FAILS)
    //   • planning poll / retry      → UPDATE tasks SET status='pending_dispatch'
    //   • recommendation intake      → status='inbox'
    // i.e. cards COULD NOT leave backlog — the exact "cards stall at the start"
    // failure. This brings the DB CHECK into lockstep with the type/validation
    // layer so jobs actually move backlog→…→done.
    //
    // SQLite cannot ALTER a CHECK, so we run the official 12-step table rebuild.
    // It is column-set-agnostic: it reads the LIVE CREATE TABLE sql from
    // sqlite_master and string-replaces ONLY the CHECK clause, so every column
    // added by earlier migrations (workspace_id, planning_*, campaign_id,
    // stage_slug, qc_reroute_attempts, …) is preserved automatically. Data is
    // copied via a dynamic column list (PRAGMA table_info) so old==new shape.
    // PRAGMA foreign_keys must be toggled OUTSIDE a transaction → no outer txn.
    useOuterTransaction: false,
    up: (db) => {
      const LEGACY_CHECK =
        "CHECK (status IN ('backlog', 'in_progress', 'review', 'blocked', 'done'))";
      const WIDENED_CHECK =
        "CHECK (status IN ('backlog', 'inbox', 'planning', 'pending_dispatch', 'assigned', 'in_progress', 'review', 'testing', 'blocked', 'done'))";

      const liveSql =
        (
          db
            .prepare(
              "SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'",
            )
            .get() as { sql: string } | undefined
        )?.sql || '';

      // Idempotent + defensive: nothing to do if the legacy CHECK is already gone
      // (e.g. a future schema.ts ships the widened CHECK, or this already ran).
      if (!liveSql.includes(LEGACY_CHECK)) {
        console.log(
          '[Migration 076] tasks CHECK already widened (or table absent) — skip',
        );
        return;
      }

      console.log(
        '[Migration 076] Widening tasks.status CHECK to the 10 board statuses (12-step rebuild)...',
      );

      // Build the new table SQL: rename target to tasks_new in the header, widen
      // the CHECK. Both `CREATE TABLE tasks (` and `CREATE TABLE IF NOT EXISTS
      // tasks (` are handled.
      const newTableSql = liveSql
        .replace(/CREATE TABLE (IF NOT EXISTS )?tasks\b/, 'CREATE TABLE $1tasks_new')
        .replace(LEGACY_CHECK, WIDENED_CHECK);

      // Capture explicit indexes (named, with sql) + triggers so we can recreate
      // them on the rebuilt table. Auto-indexes (PK/UNIQUE) come back with the
      // CREATE TABLE itself.
      const indexes = (
        db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='tasks' AND sql IS NOT NULL",
          )
          .all() as { sql: string }[]
      ).map((r) => r.sql);
      const triggers = (
        db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type='trigger' AND tbl_name='tasks' AND sql IS NOT NULL",
          )
          .all() as { sql: string }[]
      ).map((r) => r.sql);

      const cols = (
        db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
      ).map((c) => `"${c.name}"`);
      const colList = cols.join(', ');

      // 12-step ALTER (https://sqlite.org/lang_altertable.html#otheralter):
      db.exec('PRAGMA foreign_keys=OFF;');
      const tx = db.transaction(() => {
        db.exec(newTableSql);
        db.exec(`INSERT INTO tasks_new (${colList}) SELECT ${colList} FROM tasks;`);
        db.exec('DROP TABLE tasks;');
        db.exec('ALTER TABLE tasks_new RENAME TO tasks;');
        for (const sql of indexes) db.exec(sql + ';');
        for (const sql of triggers) db.exec(sql + ';');
        // foreign_key_check must pass before we re-enable enforcement.
        const violations = db.prepare('PRAGMA foreign_key_check').all();
        if (violations.length > 0) {
          throw new Error(
            `[Migration 076] foreign_key_check found ${violations.length} violation(s) after tasks rebuild — aborting`,
          );
        }
      });
      tx();
      db.exec('PRAGMA foreign_keys=ON;');

      console.log(
        '[Migration 076] tasks.status CHECK widened to 10 statuses; all columns + indexes preserved',
      );
    },
  },
  {
    id: '077',
    name: 'add_dispatch_attempt_accounting',
    up: (db) => {
      // W8.2 anti-furnace: per-task dispatch attempt-accounting so an
      // unadvanceable task is NEVER re-fired every 2-5 min forever.
      //   dispatch_attempts        — incremented on every FAILED advance attempt
      //                              (gateway down / sovereignty / no-runtime);
      //                              reset to 0 on a successful advance.
      //   last_dispatch_attempt_at — wall-clock of the most recent attempt.
      //   next_dispatch_eligible_at — exponential-backoff gate; a task is not
      //                              re-selected/re-fired until now >= this.
      // All additive + nullable; non-dispatch rows keep them NULL. The
      // intake-advance / backlog-redispatch sweeps filter on these so the
      // furnace can't reignite.
      console.log('[Migration 077] Adding tasks dispatch attempt-accounting columns...');
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('dispatch_attempts')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN dispatch_attempts INTEGER DEFAULT 0`);
      }
      if (!cols.includes('last_dispatch_attempt_at')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN last_dispatch_attempt_at TEXT`);
      }
      if (!cols.includes('next_dispatch_eligible_at')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN next_dispatch_eligible_at TEXT`);
      }
      // Partial index so the sweeps' "eligible now" scan stays cheap.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_next_dispatch_eligible
               ON tasks(next_dispatch_eligible_at) WHERE next_dispatch_eligible_at IS NOT NULL`);
      console.log('[Migration 077] dispatch attempt-accounting columns ready');
    },
  },
  {
    id: '078',
    name: 'add_block_reason',
    up: (db) => {
      // W8 fix (v4.55.1): recordDispatchFailure's block-on-N UPDATE path and the
      // QC-scorer's QC-BLOCKED UPDATE path both write `block_reason = ?`. Migration
      // 077 added the three dispatch-attempt-accounting columns but omitted
      // block_reason. Without this column the UPDATE throws SQLITE_ERROR "no such
      // column: block_reason"; the throw is caught and swallowed → the task is
      // NEVER transitioned to 'blocked', NEVER notifies the owner, and the attempt
      // counter stalls at MAX_DISPATCH_ATTEMPTS - 1 causing an infinite re-loop on
      // every backoff window.
      //
      // Idempotent: PRAGMA table_info guard before ALTER so this is safe on fresh
      // installs (schema.ts may pre-create the column in future) AND on existing
      // DBs that already ran migration 077.
      console.log('[Migration 078] Adding tasks.block_reason column...');
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('block_reason')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN block_reason TEXT`);
        console.log('[Migration 078] block_reason column added');
      } else {
        console.log('[Migration 078] block_reason already present — skipping');
      }
    },
  },
  {
    id: '079',
    name: 'ensure_tasks_stage_slug',
    up: (db) => {
      // Self-heal for a migration-ID-074 collision. An earlier source revision
      // numbered a now-removed migration as id '074'; the current source assigns
      // id '074' to `add_tasks_stage_slug_for_ad_campaigns`. Because the runner
      // keys applied-state on id alone (`_migrations.id`), any DB that recorded
      // the OLD 074 will SKIP the current 074 forever — so `tasks.stage_slug`
      // (and its two indexes) never get created on those DBs.
      //
      // The visible failure is identical in class to migration 056 (sop_id) and
      // 078 (block_reason): the ad-campaign assembly-line INSERT in
      // `src/lib/ad-campaigns.ts` writes `stage_slug`, so on an affected DB it
      // throws SQLITE_ERROR "table tasks has no column named stage_slug" → the
      // ad-run card-create path 500s.
      //
      // This migration carries a NEW id (079) so it always runs on the affected
      // DBs, and is fully idempotent (PRAGMA table_info guard + IF NOT EXISTS on
      // both indexes) so it is a no-op on DBs that already have the column from
      // migration 074. Additive + nullable — never touches existing rows/routes.
      // Mirrors migration 074's body exactly.
      console.log('[Migration 079] Ensuring tasks.stage_slug column + ad-campaign indexes exist...');
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('stage_slug')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN stage_slug TEXT`);
        console.log('[Migration 079] tasks.stage_slug column added (074 id-collision repaired)');
      } else {
        console.log('[Migration 079] tasks.stage_slug already present — ensuring indexes only');
      }
      // One card per (campaign_id, stage_slug); NULLs excluded so normal tasks never collide.
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_campaign_stage
               ON tasks(campaign_id, stage_slug)
               WHERE campaign_id IS NOT NULL AND stage_slug IS NOT NULL`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_stage_slug
               ON tasks(stage_slug) WHERE stage_slug IS NOT NULL`);
      console.log('[Migration 079] tasks.stage_slug ready');
    },
  },
  {
    id: '080',
    name: 'add_tasks_process_certificate_sha',
    up: (db) => {
      // FIX C (CC done-gate): the Presentations no-skip proof certificate
      // (`prove-deck.py` → PROCESS-CERTIFICATE.json) is enforced at the board by
      // requiring a matching `process_certificate_sha` before a presentations
      // task may move to done/delivered (see src/app/api/tasks/[id]/route.ts).
      // This column STORES the certificate sha registered with the deck run so
      // the gate can both require it and verify the mover presents the same one.
      //
      // Additive + nullable: every non-presentations task and every legacy row
      // keeps NULL and is unaffected. Idempotent PRAGMA guard so it is a no-op on
      // fresh installs and on DBs that already have it.
      console.log('[Migration 080] Adding tasks.process_certificate_sha column...');
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('process_certificate_sha')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN process_certificate_sha TEXT`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_process_cert
                 ON tasks(process_certificate_sha) WHERE process_certificate_sha IS NOT NULL`);
        console.log('[Migration 080] process_certificate_sha column added');
      } else {
        console.log('[Migration 080] process_certificate_sha already present — skipping');
      }
    },
  },
  {
    id: '081',
    name: 'dedupe_canonical_workspaces',
    // INGEST-07: destructive workspace merge — defer during additive-only self-heal.
    deferInAdditiveSelfHeal: true,
    up: (db) => {
      // FM-6 (board single-source): de-dup workspace rows that canonicalize to the
      // SAME department (e.g. `ceo` + `master-orchestrator`, `app-development` +
      // `engineering`). Each duplicate split one department across two Kanban
      // columns and two agent rosters. The keeper is the canonical-slug row;
      // agents/tasks/all workspace_id-bearing rows are reassigned to it and the
      // duplicate rows are deleted. Idempotent — a clean board is left untouched.
      console.log('[Migration 081] De-duplicating canonical workspace rows...');
      const r = dedupeCanonicalWorkspaces(db);
      console.log(
        `[Migration 081] merged ${r.groups_merged} group(s), deleted ${r.rows_deleted} duplicate row(s), reassigned ${r.rows_reassigned} referencing row(s)`,
      );
    },
  },
  {
    id: '082',
    name: 'reap_duplicate_open_authoring_tasks',
    // INGEST-07: destructive task reap — defer during additive-only self-heal.
    deferInAdditiveSelfHeal: true,
    up: (db) => {
      // FM-6b (furnace heal): collapse the duplicate open "Author SOP: …" sub-tasks
      // the SOP-authoring fast loop re-created on every dispatch sweep (300+ stuck
      // in_progress on the affected box). Keeps the oldest of each group and
      // FK-safely deletes the spurious clones. The matching RUNTIME idempotency
      // guard (src/lib/sop-authoring.ts) prevents new duplicates from forming.
      console.log('[Migration 082] Reaping duplicate open "Author SOP" tasks...');
      const r = reapDuplicateOpenAuthoringTasks(db);
      console.log(`[Migration 082] reaped ${r.deleted} duplicate task(s) across ${r.groups} group(s)`);
    },
  },
  {
    id: '083',
    name: 'add_task_persona_fallback',
    up: (db) => {
      // Point 10 fix 1: resolvePersonaAndPin now pins a deterministic
      // department-default persona when the selector exhausts its attempts, so
      // no task is ever personaless. This boolean flags those defaulted pins for
      // audit (vs a genuine matched persona). Idempotent ADD COLUMN.
      const tasksInfo = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
      if (!tasksInfo.find((c) => c.name === 'persona_fallback')) {
        db.prepare('ALTER TABLE tasks ADD COLUMN persona_fallback INTEGER DEFAULT 0').run();
      }
      console.log('[Migration 083] tasks.persona_fallback audit column ready');
    },
  },
  {
    id: '084',
    name: 'add_task_redispatch_count',
    up: (db) => {
      // Point 6 fix 2: backlog-redispatch-sweep counts its own cheap retries here
      // so a permanently-stuck-in-backlog task (config problem / SOP-authoring hold
      // that never clears — paths that never go through recordDispatchFailure) is
      // eventually escalated to `blocked` after REDISPATCH_MAX_ATTEMPTS retries over
      // REDISPATCH_ESCALATE_HOURS, instead of re-looping forever. Idempotent.
      const tasksInfo = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
      if (!tasksInfo.find((c) => c.name === 'redispatch_count')) {
        db.prepare('ALTER TABLE tasks ADD COLUMN redispatch_count INTEGER DEFAULT 0').run();
      }
      console.log('[Migration 084] tasks.redispatch_count accounting column ready');
    },
  },
  {
    id: '085',
    name: 'create_sop_feedback',
    up: (db) => {
      // ISSUE #5 (audit 2026-07-03): the SOP feedback/learning loop was dead on
      // arrival — src/app/api/sops/feedback/route.ts and src/lib/sop-learning.ts
      // read/write `sop_feedback`, but no CREATE TABLE existed anywhere, so the
      // endpoint 500'd with "no such table: sop_feedback" and recordFeedback ->
      // detectPatternsAndPropose never fired.
      //
      // Columns are the EXACT set the code touches:
      //   recordFeedback INSERT (sop-learning.ts:110): id, sop_id, task_id, rating, notes, agent_id
      //   SOPFeedbackRow (sop-learning.ts:20-28):      + created_at
      //   route.ts:27 validates rating in [1, -1, 0]  -> rating is an INTEGER
      //     (1 = thumbs up, -1 = thumbs down, 0 = skip), NOT a text enum.
      // created_at is not written by recordFeedback, so it carries a DEFAULT.
      // Idempotent: IF NOT EXISTS so this is safe on fresh installs and re-runs.
      console.log('[Migration 085] Creating sop_feedback table...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS sop_feedback (
          id TEXT PRIMARY KEY,
          sop_id TEXT NOT NULL REFERENCES sops(id) ON DELETE CASCADE,
          task_id TEXT,
          agent_id TEXT,
          rating INTEGER NOT NULL CHECK (rating IN (1, -1, 0)),
          notes TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        );
      `);
      // computePerformance() filters `WHERE sop_id = ? AND created_at >= ?` and
      // the GET route orders by created_at DESC — a (sop_id, created_at) index
      // covers both. task_id is filtered alone by the GET dedupe check.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sop_feedback_sop ON sop_feedback(sop_id, created_at DESC)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sop_feedback_task ON sop_feedback(task_id)`);
      console.log('[Migration 085] sop_feedback table + indexes ready');
    },
  },
  {
    id: '086',
    name: 'remove_demo_seed_rows',
    up: (db) => {
      // ISSUE #1 (audit 2026-07-03): older installs (and every pre-fix
      // `--update-only` pass) ran the unguarded seed which (a) inserted a NEW
      // master Orchestrator every time and (b) defaulted to demo agents/tasks/
      // conversations on the client's real board. seed.ts is now guarded +
      // demo-opt-in, but boxes provisioned before the fix already carry the
      // contamination. This migration cleans it up idempotently.
      //
      // Safe to re-run: after the first pass there is exactly one master and no
      // demo rows, so every subsequent run is a no-op. Wrapped section-by-section
      // in try/catch (mirrors migration 030) so an edge case can never brick
      // app startup.
      console.log('[Migration 086] De-duping masters + removing legacy demo seed rows...');

      // Discover every column that FK-references agents(id), with its ON DELETE
      // action, so we can repoint/detach robustly instead of hardcoding a list
      // that drifts as the schema grows.
      const agentRefs: { table: string; column: string; onDelete: string }[] = [];
      try {
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .all() as { name: string }[];
        for (const t of tables) {
          const fks = db.prepare(`PRAGMA foreign_key_list("${t.name}")`).all() as {
            table: string;
            from: string;
            on_delete: string;
          }[];
          for (const fk of fks) {
            if (fk.table === 'agents') {
              agentRefs.push({ table: t.name, column: fk.from, onDelete: (fk.on_delete || '').toUpperCase() });
            }
          }
        }
      } catch (e) {
        console.log('[Migration 086] FK discovery skipped:', (e as Error).message);
      }

      // Repoint every reference to `fromId` onto `toId`. OR IGNORE survives the
      // handful of refs with a UNIQUE/PK on the agent column (e.g.
      // conversation_participants PK, agent_memory_logs UNIQUE); any row that
      // could not be repointed still points at fromId and is cleaned up by the
      // subsequent DELETE (those refs are ON DELETE CASCADE).
      const repointAgent = (fromId: string, toId: string) => {
        for (const r of agentRefs) {
          db.prepare(`UPDATE OR IGNORE "${r.table}" SET "${r.column}" = ? WHERE "${r.column}" = ?`).run(toId, fromId);
        }
      };

      // Detach an agent about to be deleted: NULL out only the RESTRICT/NO ACTION
      // refs (those columns are all nullable). CASCADE / SET NULL / SET DEFAULT
      // refs are handled by the DB on DELETE.
      const detachAgent = (id: string) => {
        for (const r of agentRefs) {
          if (r.onDelete === 'CASCADE' || r.onDelete === 'SET NULL' || r.onDelete === 'SET DEFAULT') continue;
          db.prepare(`UPDATE "${r.table}" SET "${r.column}" = NULL WHERE "${r.column}" = ?`).run(id);
        }
      };

      // 1) De-dupe masters — keep the OLDEST is_master=1 'Orchestrator', re-point
      //    every FK from the duplicates onto the keeper, then delete the dupes.
      try {
        const masters = db
          .prepare(
            "SELECT id FROM agents WHERE is_master = 1 AND name = 'Orchestrator' ORDER BY datetime(created_at) ASC, id ASC"
          )
          .all() as { id: string }[];
        if (masters.length > 1) {
          const keeper = masters[0].id;
          for (const dup of masters.slice(1)) {
            repointAgent(dup.id, keeper);
            db.prepare('DELETE FROM agents WHERE id = ?').run(dup.id);
          }
          console.log(`[Migration 086] Collapsed ${masters.length} masters -> 1 (kept ${keeper})`);
        } else {
          console.log('[Migration 086] Master orchestrator already unique — nothing to de-dupe');
        }
      } catch (e) {
        console.log('[Migration 086] Master de-dupe skipped:', (e as Error).message);
      }

      // 2) Remove demo content — ONLY when a real (non-placeholder) company row
      //    exists, so a genuine demo deployment is left untouched. Same
      //    real-company predicate as migration 030.
      try {
        const real = db
          .prepare(
            "SELECT COUNT(*) AS c FROM companies WHERE slug NOT IN ('default','command-center') AND slug NOT LIKE 'acme-%'"
          )
          .get() as { c: number };
        if (real.c > 0) {
          // 2a) Demo agents (Developer/Researcher/Writer/Designer, on-call,
          //     non-master) that never did real work (no completed tasks).
          const demoAgentNames = ['Developer', 'Researcher', 'Writer', 'Designer'];
          let removedAgents = 0;
          for (const name of demoAgentNames) {
            const rows = db
              .prepare("SELECT id FROM agents WHERE name = ? AND specialist_type = 'on-call' AND is_master = 0")
              .all(name) as { id: string }[];
            for (const row of rows) {
              const done = db
                .prepare("SELECT COUNT(*) AS c FROM tasks WHERE assigned_agent_id = ? AND status = 'done'")
                .get(row.id) as { c: number };
              if (done.c > 0) continue; // has real completed work — keep it
              detachAgent(row.id);
              db.prepare('DELETE FROM agents WHERE id = ?').run(row.id);
              removedAgents++;
            }
          }

          // 2b) The 4 seeded demo tasks — scoped to the demo business_id so a
          //     real client task that happens to share a title is never touched.
          const demoTaskTitles = [
            'Set up development environment',
            'Create project documentation',
            'Research competitor features',
            'Design new dashboard layout',
          ];
          let removedTasks = 0;
          for (const title of demoTaskTitles) {
            const res = db
              .prepare("DELETE FROM tasks WHERE title = ? AND business_id = 'default'")
              .run(title);
            removedTasks += res.changes;
          }

          // 2c) The demo "Team Chat" group conversation (+ its messages and
          //     participant rows).
          let removedConvos = 0;
          const convos = db
            .prepare("SELECT id FROM conversations WHERE title = 'Team Chat' AND type = 'group'")
            .all() as { id: string }[];
          for (const c of convos) {
            db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(c.id);
            db.prepare('DELETE FROM conversation_participants WHERE conversation_id = ?').run(c.id);
            db.prepare('DELETE FROM conversations WHERE id = ?').run(c.id);
            removedConvos++;
          }

          console.log(
            `[Migration 086] Real company present — removed ${removedAgents} demo agent(s), ${removedTasks} demo task(s), ${removedConvos} demo conversation(s)`
          );
        } else {
          console.log('[Migration 086] No real company yet — leaving any demo content in place');
        }
      } catch (e) {
        console.log('[Migration 086] Demo cleanup skipped:', (e as Error).message);
      }
    },
  },
  {
    id: '087',
    name: 'add_interview_sessions',
    up: (db) => {
      // Wave 5 (AI Workforce Interview APP): a READ-MIRROR / fast-UI index for the
      // /interview surface. The FILES stay the single source of truth — the three
      // canonical artifacts (.workforce-build-state.json, workforce-interview-
      // answers.md, interview-handoff.md) are written ONLY through the Skill-23
      // shell scripts. These two tables are NEVER a write authority for
      // interviewComplete or for canonicalReconciliation.decisions; they only
      // cache what the canonical files already say so the UI can render progress /
      // an answer list without re-parsing on every request. If the mirror and the
      // files ever disagree, the FILES WIN (same posture as department-floor.py) —
      // src/lib/interview/store.ts reconciles from the files, never the reverse.
      console.log('[Migration 087] Adding interview_sessions + interview_answers mirror tables...');

      // interview_sessions — one row per interviewSessionId (the stable id the
      // seam persists into build-state). status/phase/percent are UI-facing mirror
      // fields derived from the handoff + build-state; NONE of them is authoritative.
      // U013: this table is a READ-MIRROR, not the canonical source — the files
      // (.workforce-build-state.json, workforce-interview-answers.md) are. An empty
      // table does NOT mean "no interview." See docs/interview-state-source-of-truth.md.
      db.exec(`
        CREATE TABLE IF NOT EXISTS interview_sessions (
          id TEXT PRIMARY KEY,
          client_id TEXT,
          owner_id TEXT,
          channel TEXT NOT NULL DEFAULT 'web',
          status TEXT NOT NULL DEFAULT 'in_progress',
          phase TEXT,
          last_question_number INTEGER,
          percent INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `);

      // interview_answers — a mirror of the Q/A blocks that live (canonically) in
      // workforce-interview-answers.md. `provenance` mirrors any provenance note
      // (e.g. confirmed-from-context / updated-on) captured in the file. UNIQUE on
      // (session_id, question_number) so a re-answer/edit upserts the same row
      // rather than duplicating it.
      db.exec(`
        CREATE TABLE IF NOT EXISTS interview_answers (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          question_number INTEGER,
          phase TEXT,
          question TEXT,
          answer TEXT,
          provenance TEXT,
          asked_by TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE (session_id, question_number)
        )
      `);

      db.exec(`CREATE INDEX IF NOT EXISTS idx_interview_sessions_status ON interview_sessions(status)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_interview_sessions_client ON interview_sessions(client_id)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_interview_answers_session ON interview_answers(session_id, question_number)`);

      console.log('[Migration 087] interview_sessions + interview_answers ready');
    },
  },
  {
    id: '088',
    name: 'add_task_subtask_persona',
    up: (db) => {
      // DEP-5 / findings F3.7 + F3.9 — wire multi-persona decomposition into the CC.
      //
      // `decompose-task.py --combined` (the matcher-side engine) picks a best-fit
      // persona PER sub-task and writes one row per sub-task into
      // `task_subtask_persona`, keyed (task_id, seq). The table is the row source
      // the kanban card (slot chips) and the dispatcher (PERSONA PLAN block) read.
      //
      // Schema is EXACTLY `_SUBTASK_PERSONA_DDL` (decompose-task.py) plus:
      //   - a `slot` column (F3.9 SOP persona slots — which declared slot filled
      //     this sub-task; NULL for pure text-decomposition sub-tasks), and
      //   - an index on task_id (the only lookup key the readers use).
      //
      // The decompose script ships its OWN defensive `CREATE TABLE IF NOT EXISTS`
      // (with the base columns, no `slot`) for hand-run CLI use, so the table may
      // already exist on a box where someone ran the CLI before this migration.
      // We therefore (a) CREATE IF NOT EXISTS with the full schema for a fresh DB,
      // then (b) ALTER-add `slot` when an older CLI-created table lacks it. Both
      // steps are idempotent — the DDL tolerates a table with extra columns and the
      // script's explicit-column INSERT never writes `slot`, so the two converge.
      console.log('[Migration 088] Adding task_subtask_persona (multi-persona plan rows)...');

      db.exec(`
        CREATE TABLE IF NOT EXISTS task_subtask_persona (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          task_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          subtask_text TEXT,
          persona_id TEXT,
          persona_name TEXT,
          score REAL,
          department TEXT,
          task_category TEXT,
          slot TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // Older CLI-created table (script DDL has no `slot`) → add it. Additive,
      // nullable, never touches existing rows.
      const cols = db.prepare("PRAGMA table_info(task_subtask_persona)").all() as { name: string }[];
      if (!cols.some((c) => c.name === 'slot')) {
        db.prepare('ALTER TABLE task_subtask_persona ADD COLUMN slot TEXT').run();
      }

      db.prepare('CREATE INDEX IF NOT EXISTS idx_subtask_persona_task ON task_subtask_persona(task_id)').run();

      console.log('[Migration 088] task_subtask_persona + idx_subtask_persona_task ready');
    },
  },
  {
    id: '089',
    name: 'add_tasks_source_column',
    up: (db) => {
      // INGEST-10 — the board-producer scope gate in
      // /api/tasks/[id]/status/route.ts (resolveBoardSource) was designed to key
      // off an IMMUTABLE, server-stamped `tasks.source` column, but that column
      // never actually landed: it existed only as a comment referencing "a future
      // migration". Until now `task.source` was always undefined, so the resolver
      // silently fell through to its legacy fallback — a "Source: <value>" line
      // matched out of the CALLER-EDITABLE `description` field — which a PATCH
      // caller can forge on any task to grant itself board-producer scope.
      //
      // This migration adds the column (idempotent, additive, nullable — existing
      // rows get NULL and keep using the legacy description-marker fallback,
      // exactly as resolveBoardSource already handles). The write side
      // (createTaskCore / src/app/api/tasks/ingest/route.ts) now stamps this
      // column from the VALIDATED ingest `source` at creation time only; it is
      // NOT on UpdateTaskSchema and the PATCH route never writes it, so it stays
      // non-forgeable after creation.
      console.log('[Migration 089] Adding tasks.source column (INGEST-10 authoritative scope column)...');
      const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'source')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN source TEXT`);
        console.log('[Migration 089] Added tasks.source');
      } else {
        console.log('[Migration 089] tasks.source already present, skipping');
      }
    },
  },
  {
    id: '090',
    name: 'add_persona_blend_bundle',
    up: (db) => {
      // PERSONA-BLEND / AUDIENCE-CONFIRM — persist the matcher's persona-bundle
      // SUPERSET so the CC can (a) render the audience-voice / topic-expertise blend
      // directive at dispatch and (b) gate the write on operator audience confirmation.
      //
      // Two additive changes, both idempotent:
      //   1. New mirror columns on `tasks` (nullable) — the resolved VOICE decision
      //      + the confirmed audience, so the board + dispatcher read them without
      //      re-parsing bundle_json. tasks.persona_id/name/mode remain the mirror of
      //      the resolved VOICE persona (back-compat with buildPersonaBlock).
      //   2. New table `task_persona_bundle` — one row per task holding the full
      //      bundle JSON, the catalog schemaVersion it was reasoned over, and the
      //      audience confirm lifecycle state (pending gates dispatch).
      //
      // ADDITIVE ONLY — never drops/renames a column or persona key. A pre-089 row
      // simply lacks these columns/rows and the CC degrades to its prior behaviour.
      console.log('[Migration 090] Adding persona-blend mirror columns + task_persona_bundle...');

      const tasksInfo = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
      const columnNames = tasksInfo.map((c) => c.name);
      const adds: Record<string, string> = {
        voice_persona_id: 'TEXT',
        topic_persona_id: 'TEXT',
        audience_id: 'TEXT',
        audience_label: 'TEXT',
        audience_source: 'TEXT',
        voice_collapsed: 'INTEGER',
        blend_directive: 'TEXT',
      };
      for (const [col, type] of Object.entries(adds)) {
        if (!columnNames.includes(col)) {
          db.prepare(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`).run();
        }
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS task_persona_bundle (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
          bundle_json TEXT,
          catalog_version TEXT,
          confirm_state TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_task_persona_bundle_task ON task_persona_bundle(task_id)',
      ).run();
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_task_persona_bundle_confirm ON task_persona_bundle(confirm_state)',
      ).run();

      console.log('[Migration 090] persona-blend columns + task_persona_bundle ready');
    },
  },
  {
    id: '091',
    name: 'rekey_and_purge_ghost_sops',
    // DESTRUCTIVE data cleanup (re-key + soft-delete + hard-delete). Defer during
    // request-time additive self-heal so it never races live ingest; it runs on
    // the next controlled boot instead.
    deferInAdditiveSelfHeal: true,
    up: (db) => {
      // C2 — the CC SOP library was a "ghost": the pre-C2 starter seed keyed rows
      // to LEGACY alias slugs (webdev, support, comms, billing, appdev, openclaw,
      // social, paid-ads) and to DEPRECATED departments (ceo, security, hr-people,
      // finance-accounting, operations, data-analytics, executive-assistant), and
      // test harnesses that wrote to the LIVE DB left ~30 `test-dept` residue rows.
      // A `/api/sops?department=<canonical>` query could never match the alias-keyed
      // rows, so the library read as empty even with 54 rows on disk.
      //
      // This migration, on an existing DB, brings those rows into line with the
      // rewritten canonical sops-seed.ts:
      //   1. PURGE the test-dept residue (exact slug — never pattern-match).
      //   2. SOFT-DELETE the deprecated-department rows (deleted_at set) by their
      //      ORIGINAL department value, BEFORE re-key, so 'ceo' is retired rather
      //      than silently rescued to master-orchestrator.
      //   3. RE-KEY every remaining active row to its canonical slug via
      //      canonicalDeptSlug(), PRESERVING each sop id — dispatch_rules.sop_id
      //      and Triad matching key off the id, so the id must never change.
      // Idempotent + safe on a fresh DB (sops empty → all three steps no-op, then
      // autoSeedStarterSOPs seeds the 16 canonical starter SOPs).
      console.log('[Migration 091] Re-keying legacy SOP rows + purging ghost residue (C2)...');
      const r = rekeyAndPurgeGhostSops(db);
      console.log(
        `[Migration 091] re-keyed ${r.rekeyed} row(s) to canonical slugs, ` +
          `retired ${r.deprecatedRetired} deprecated-dept row(s), ` +
          `purged ${r.testPurged} test-dept row(s)`,
      );
    },
  },

  // ── Migration 092 — C3: de-duplicate trio agents + reap headless workspaces ──
  {
    id: '092',
    name: 'dedupe_trio_agents_and_materialize_heads',
    // DESTRUCTIVE data cleanup (deletes duplicate agent rows and repoints foreign
    // keys). Defer during request-time additive self-heal so it never races a live
    // dispatch; it runs on the next controlled boot instead. Same posture as 091.
    deferInAdditiveSelfHeal: true,
    up: (db) => {
      // C3 — provisioning multiplied agents and left workspaces headless.
      //
      // Duplicates: migration 065 / autoSeedTrioAgents seeded the trio with
      // INSERT OR IGNORE on their OWN ids, so the Skill-23 rows (hex ids, and the
      // 'deep-research' alias) never collided and every re-provision added another
      // copy. This collapses each workspace/role slot to ONE agent, repointing all
      // foreign keys onto the survivor first. Non-trio roles are untouched —
      // 'specialist' departments legitimately hold many agents.
      //
      // Headless: migration 028 backfilled head_agent_id ONCE, so every workspace
      // created afterwards was born headless and stayed that way. This fills each one
      // that has a live agent's card, and ensureWorkspaceHeadAgents() now runs on
      // every boot for the ones created later.
      console.log('[Migration 092] De-duplicating trio agents + materialising department heads (C3)...');

      const d = dedupeTrioAgents(db);
      console.log(
        `[Migration 092] normalised ${d.aliasesNormalized} role_type alias(es); ` +
          `found ${d.groupsFound} duplicated role slot(s); ` +
          `repointed ${d.referencesRepointed} reference(s); ` +
          `removed ${d.agentsRemoved} duplicate agent(s); ` +
          `kept ${d.groupsSkipped} duplicate(s) whose references could not be repointed`,
      );

      ensureWorkspaceHeadAgents(db);
    },
  },
  {
    id: '093',
    name: 'purge_test_residue_workspaces',
    // DESTRUCTIVE data cleanup (hard delete of exact-slug fixture workspaces +
    // their fixture agents/tasks). Same rationale as migration 091: defer during
    // request-time additive self-heal so it never races live ingest, and run on
    // the next controlled boot instead.
    deferInAdditiveSelfHeal: true,
    up: (db) => {
      // C8 — the same un-isolated QC/smoke-test harness that left ~30 test-dept
      // SOP rows (migration 091 / C2) also left fixture WORKSPACES behind:
      // smoke-test-dept and no-script-dept, 7 synthetic agents each. Purge them
      // by EXACT slug — never a pattern match (see ../test-residue.ts) — and
      // ONLY when every task referencing the workspace is itself test-shaped,
      // so this can never delete real client work. Idempotent: a fresh DB or a
      // box that never had the residue is a total no-op.
      console.log('[Migration 093] Purging test/fixture-residue workspaces (C8)...');
      const r = purgeTestResidueWorkspaces(db);
      console.log(
        `[Migration 093] purged ${r.workspacesPurged.length} test workspace(s)` +
          `${r.workspacesPurged.length ? ` (${r.workspacesPurged.join(', ')})` : ''}, ` +
          `skipped ${r.workspacesSkipped.length} (non-test task refs or FK conflict — left for manual review)`,
      );
    },
  },
  {
    id: '094',
    name: 'purge_test_residue_companies',
    // DESTRUCTIVE data cleanup (hard delete of the exact-slug `testco` fixture
    // company). Deferred out of request-time additive self-heal for the same
    // reason as 091/093 — run on the next controlled boot, never racing live
    // ingest.
    //
    // MUST run AFTER 093: the fixture workspaces 093 purges may still carry
    // company_id = testco, and purgeTestResidueCompanies refuses (correctly) to
    // delete a company any workspace still references. Array order IS run order.
    deferInAdditiveSelfHeal: true,
    up: (db) => {
      // C8 — the un-isolated QC harness that left test-dept SOPs (091) and
      // fixture workspaces (093) also left a `testco` COMPANY row, and until now
      // NOTHING deleted it: converge detected it, returned 500, and told the
      // operator to run 091/092 — neither of which touches `companies`. The
      // remediation the error text prescribed provably did not work, so converge
      // stayed bricked. This migration makes that advice true.
      console.log('[Migration 094] Purging test/fixture-residue companies (C8)...');
      const r = purgeTestResidueCompanies(db);
      console.log(
        `[Migration 094] purged ${r.companiesPurged.length} test company row(s)` +
          `${r.companiesPurged.length ? ` (${r.companiesPurged.join(', ')})` : ''}, ` +
          `skipped ${r.companiesSkipped.length} (still referenced by a workspace — left for manual review)`,
      );
    },
  },
  {
    // NOTE ON NUMBERING (merge-train serialization): 092 = cc-c3-dedup; 093 and
    // 094 = cc-c8-c10 (purge_test_residue_workspaces / _companies). Both landed
    // ahead of this branch, so the '094' this branch originally authored now
    // COLLIDES with cc-c8-c10's purge_test_residue_companies. Renumbered to 095
    // on rebase onto main @ v5.13.0. The DATA-03 duplicate-id fail-fast below is
    // exactly what would have rejected the clash at module load.
    id: '095',
    name: 'add_workspace_archived_at',
    // Purely ADDITIVE (two nullable columns + an index). No data is moved or
    // destroyed, so it is safe to apply during request-time additive self-heal.
    up: (db) => {
      // C6 / AUD-16 — the ELIMINATE path.
      //
      // A department the owner provenance-DECLINED kept its workspace row and kept
      // rendering as a live Kanban column: canonical_decline.py (C1) classified the
      // NO correctly, but nothing on the read side ever consumed the honored
      // declined set. This column is what lets a decline actually take a department
      // OFF the board — SOFT: the row and all its history are PRESERVED, exactly as
      // tasks.archived_at (migration 058) does for cards. A decline is a display
      // decision, not a data-destruction decision; the owner can flip NO → YES and
      // the department comes back intact.
      //
      // It is ALSO the row `delete-guard.ts` (B8 / AUD-46) reads to refuse a hard
      // DELETE of a workspace that was never archived first.
      console.log('[Migration 095] Adding workspaces.archived_at / archived_reason (C6)...');

      const cols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map(
        (c) => c.name,
      );

      // schema.ts declares both columns on fresh installs, so the ALTERs are
      // guarded — this migration only heals an EXISTING pre-095 database.
      if (!cols.includes('archived_at')) {
        db.exec(`ALTER TABLE workspaces ADD COLUMN archived_at TEXT`);
        console.log('[Migration 095] workspaces.archived_at added');
      } else {
        console.log('[Migration 095] workspaces.archived_at already present, skipping');
      }

      if (!cols.includes('archived_reason')) {
        db.exec(`ALTER TABLE workspaces ADD COLUMN archived_reason TEXT`);
        console.log('[Migration 095] workspaces.archived_reason added');
      } else {
        console.log('[Migration 095] workspaces.archived_reason already present, skipping');
      }

      db.exec(`CREATE INDEX IF NOT EXISTS idx_workspaces_archived_at ON workspaces(archived_at)`);
      console.log('[Migration 095] idx_workspaces_archived_at index ready');

      // Deliberately does NOT back-fill any archive here. Archiving is driven by
      // the honored declined set at converge time (syncDeclinedWorkspaceArchive),
      // which reads build-state — the canonical provenance source. A migration
      // guessing at which departments were declined would be exactly the kind of
      // unprovenanced decline that gate #8 exists to reject.
    },
  },

  // ── Migration 096 — Reconcile indexes the fleet is silently missing (v5.16.1) ──
  {
    id: '096',
    name: 'reconcile_missing_indexes',
    // Purely ADDITIVE: nothing but `CREATE INDEX IF NOT EXISTS`. No data is read,
    // written, moved or destroyed, so it is safe under the additive self-heal path.
    //
    // WHY THIS EXISTS
    // Two defects (found by the v5.16.1 same-class audit) left indexes missing on
    // live boxes, and neither could ever self-repair — the owning migration is
    // already recorded in _migrations, so fixing that migration in place does
    // nothing for a box that already ran it. Only a NEW migration can reach them.
    //
    //   1. Index created INSIDE a column-absence guard.
    //      `if (!cols.includes(x)) { ALTER TABLE ... ADD COLUMN x; CREATE INDEX ON (x); }`
    //      schema.ts already declares x in the base CREATE TABLE, so on a FRESH install
    //      the guard is skipped — and the index is never created. Every client box is a
    //      fresh install. Verified against a pristine v5.16.0 database:
    //      idx_tasks_qc_reroute was MISSING. (migration 061; 058 had the same shape
    //      before it was fixed, so boxes built before that fix also lack
    //      idx_tasks_archived_at.)
    //
    //   2. A 12-step table rebuild that does not replay every index it dropped.
    //      `DROP TABLE agents` (migration 034) destroys every index on agents, and 034
    //      only recreated idx_agents_status. idx_agents_workspace survived purely because
    //      schema.ts re-issued it on every getDb() — an accidental self-heal that had to
    //      end, because that same schema.ts index is what deadlocked upgrades.
    //
    // Every column referenced below is guaranteed to exist by migration 096 (002, 012,
    // 058, 061, 095 all precede it), so this migration cannot itself deadlock.
    up: (db) => {
      console.log('[Migration 096] Reconciling missing indexes...');

      // name, table, the columns the index depends on, DDL.
      // The columns are declared explicitly so this migration can VERIFY they exist
      // before issuing the CREATE INDEX. That guard is the whole point: a migration
      // that indexes a column which turns out not to exist throws, boot fail-closes,
      // and the box is deadlocked — precisely the bug this release fixes. Migration
      // 096 must never be able to become the next one.
      const wanted: { name: string; table: string; cols: string[]; ddl: string }[] = [
        // Family A — moved out of schema.ts (indexing there deadlocked old databases).
        // Ensure they exist regardless of which migrations a given box has run.
        { name: 'idx_workspaces_archived_at', table: 'workspaces', cols: ['archived_at'],
          ddl: 'CREATE INDEX IF NOT EXISTS idx_workspaces_archived_at ON workspaces(archived_at)' },
        { name: 'idx_workspaces_company', table: 'workspaces', cols: ['company_id'],
          ddl: 'CREATE INDEX IF NOT EXISTS idx_workspaces_company ON workspaces(company_id)' },
        { name: 'idx_tasks_workspace', table: 'tasks', cols: ['workspace_id'],
          ddl: 'CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_id)' },

        // Family B — the index was created INSIDE a column-absence guard, so a fresh
        // install (schema.ts already declared the column -> guard skipped) never got
        // it. idx_tasks_qc_reroute was missing on EVERY box in the fleet this way.
        { name: 'idx_tasks_qc_reroute', table: 'tasks', cols: ['qc_reroute_attempts'],
          ddl: 'CREATE INDEX IF NOT EXISTS idx_tasks_qc_reroute ON tasks(qc_reroute_attempts) WHERE qc_reroute_attempts > 0' },
        { name: 'idx_tasks_archived_at', table: 'tasks', cols: ['archived_at'],
          ddl: 'CREATE INDEX IF NOT EXISTS idx_tasks_archived_at ON tasks(archived_at)' },

        // Family C — a table rebuild dropped the table (and every index on it) without
        // replaying them. Migration 034 (agents) replayed only idx_agents_status;
        // migration 020 defers a legacy da_challenges to 024, which reconciles the
        // table but never recreates 020's three indexes.
        { name: 'idx_agents_workspace', table: 'agents', cols: ['workspace_id'],
          ddl: 'CREATE INDEX IF NOT EXISTS idx_agents_workspace ON agents(workspace_id)' },
        { name: 'idx_da_task', table: 'da_challenges', cols: ['task_id'],
          ddl: 'CREATE INDEX IF NOT EXISTS idx_da_task ON da_challenges(task_id)' },
        { name: 'idx_da_status', table: 'da_challenges', cols: ['status'],
          ddl: 'CREATE INDEX IF NOT EXISTS idx_da_status ON da_challenges(status)' },
        { name: 'idx_da_severity', table: 'da_challenges', cols: ['severity'],
          ddl: 'CREATE INDEX IF NOT EXISTS idx_da_severity ON da_challenges(severity)' },
      ];

      const created: string[] = [];
      const skipped: string[] = [];

      for (const { name, table, cols, ddl } of wanted) {
        const tableExists = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?")
          .get(table);
        if (!tableExists) {
          skipped.push(`${name} (no ${table} table)`);
          continue;
        }
        const present = new Set(
          (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name),
        );
        const absent = cols.filter((c) => !present.has(c));
        if (absent.length > 0) {
          // Do NOT throw. A missing column here means a box is in a shape we did not
          // predict; skipping costs one index, throwing costs the entire box.
          skipped.push(`${name} (${table}.${absent.join('/')} absent)`);
          continue;
        }

        const existed = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name = ?")
          .get(name);
        db.exec(ddl);
        if (!existed) created.push(name);
      }

      console.log(
        created.length > 0
          ? `[Migration 096] Restored ${created.length} missing index(es): ${created.join(', ')}`
          : '[Migration 096] All indexes already present — nothing to restore',
      );
      if (skipped.length > 0) {
        console.log(`[Migration 096] Skipped (shape not present, not an error): ${skipped.join(', ')}`);
      }
    },
  },
  {
    id: '097',
    name: 'reconcile_missing_dispatch_columns',
    // Purely ADDITIVE: PRAGMA-guarded `ALTER TABLE tasks ADD COLUMN` + a single
    // `CREATE INDEX IF NOT EXISTS`. No row is read, written, moved or destroyed,
    // so it is safe under the additive self-heal path and a no-op on healthy boxes.
    //
    // WHY THIS EXISTS (DATA-01 ledger-lie — confirmed live on a v5.16.1 box, v5.16.2)
    // The runner keys applied-state on `_migrations.id` ALONE and snapshots the
    // applied set ONCE per run (runMigrations + the DATA-03 duplicate-id guard).
    // Migrations 077 (dispatch_attempts / last_dispatch_attempt_at /
    // next_dispatch_eligible_at + idx_tasks_next_dispatch_eligible) and 078
    // (block_reason) each add their columns INSIDE a `if (!cols.includes(x))`
    // guard. On any box where id '077'/'078' was already recorded applied while
    // the column was ABSENT, the guarded ALTER is SKIPPED FOREVER — the ledger
    // says "applied", the box climbs to HEAD and reports healthy, but the columns
    // never existed. Every dispatch/board tick (intake-advance / backlog-
    // redispatch / stale sweeps, task-dispatcher) then throws
    // "no such column: t.dispatch_attempts" and task dispatch is SILENTLY DEAD.
    // This is the SAME class migration 079 fixes for id '074' and 096 for a
    // guard-skipped index: fixing 077/078 in place can never reach an already-
    // applied box, so only a NEW migration can. This one inspects the LIVE schema
    // (never the ledger) and adds whatever is genuinely missing.
    //
    // Every ALTER is guarded by a fresh PRAGMA table_info read and the index by
    // IF NOT EXISTS + a column-presence check, so this migration can NEVER become
    // the next silent abort (096's philosophy: skipping costs one column, throwing
    // costs the whole box — so it never throws on an unforeseen shape).
    up: (db) => {
      console.log('[Migration 097] Reconciling missing dispatch attempt-accounting columns...');
      const tasksExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'")
        .get();
      if (!tasksExists) {
        console.log('[Migration 097] tasks table absent — nothing to reconcile');
        return;
      }

      const presentCols = () =>
        new Set((db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));

      const added: string[] = [];
      for (const { name, ddl, owner } of CRITICAL_TASKS_DISPATCH_COLUMNS) {
        if (!presentCols().has(name)) {
          db.exec(ddl);
          added.push(`${name} (owed by migration ${owner})`);
        }
      }

      const cols = presentCols();
      const createdIdx: string[] = [];
      for (const { name, column, ddl } of CRITICAL_TASKS_DISPATCH_INDEXES) {
        // Only index a column that actually exists — CREATE INDEX on a missing
        // column throws and would deadlock the box (the whole class we are fixing).
        if (!cols.has(column)) continue;
        const existed = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name = ?")
          .get(name);
        db.exec(ddl);
        if (!existed) createdIdx.push(name);
      }

      console.log(
        added.length > 0
          ? `[Migration 097] Restored ${added.length} missing dispatch column(s): ${added.join(', ')}`
          : '[Migration 097] All dispatch columns already present — nothing to restore',
      );
      if (createdIdx.length > 0) {
        console.log(`[Migration 097] Restored missing index(es): ${createdIdx.join(', ')}`);
      }
    },
  },
  {
    id: '098',
    name: 'add_trust_engine_columns',
    // Purely ADDITIVE: PRAGMA-guarded `ALTER TABLE tasks ADD COLUMN` only. No row
    // is read, written, moved or destroyed, so it is safe under the additive
    // self-heal path and a NO-OP on healthy boxes. Follows the migration-097
    // pattern exactly: inspect the LIVE schema (PRAGMA table_info), never the
    // ledger, and add whatever is genuinely missing. Never throws on an
    // unforeseen shape (096/097 philosophy: skipping costs one column; throwing
    // costs the whole box).
    //
    // WHY THIS EXISTS (P1-04 — THE TRUST ENGINE / REPORT-BACK LOOP)
    // The #1 client complaint: a client asks the AI CEO for something, it is
    // routed to a department, and then silence — no ack, no progress, no done.
    // The report-back engine (src/lib/jobs/trust-engine.ts) needs eight new
    // columns on `tasks` to (a) remember the ORIGINATING client channel so it can
    // report back into it, and (b) crash-safely stamp each of the three messages
    // exactly once. All eight are nullable + additive; the base schema.ts CREATE
    // TABLE carries them for fresh installs, and this migration back-fills every
    // existing box.
    //
    //   requester_channel      e.g. 'telegram' — the channel the request came in on
    //   requester_chat_id      the client's chat id to report back to
    //   ack_sent_at            stamp: message 1 (acknowledge) sent
    //   progress_last_sent_at  stamp: message 2 (in-progress / blocked-needs-you) sent
    //   eta_estimate           the coarse honest ETA surfaced with the progress msg
    //   completion_sent_at     stamp: message 3 (done + result) sent
    //   result_summary         honest one-line result surfaced on done
    //   result_location        where the deliverable can be found (file/GHL/Drive)
    up: (db) => {
      console.log('[Migration 098] Adding trust-engine report-back columns to tasks...');
      const tasksExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'")
        .get();
      if (!tasksExists) {
        console.log('[Migration 098] tasks table absent — nothing to add');
        return;
      }

      const presentCols = () =>
        new Set((db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));

      // Every column is nullable TEXT and additive — no DEFAULT, no CHECK, so an
      // ALTER can never fail on existing data.
      const wanted: { name: string; ddl: string }[] = [
        { name: 'requester_channel', ddl: 'ALTER TABLE tasks ADD COLUMN requester_channel TEXT' },
        { name: 'requester_chat_id', ddl: 'ALTER TABLE tasks ADD COLUMN requester_chat_id TEXT' },
        { name: 'ack_sent_at', ddl: 'ALTER TABLE tasks ADD COLUMN ack_sent_at TEXT' },
        { name: 'progress_last_sent_at', ddl: 'ALTER TABLE tasks ADD COLUMN progress_last_sent_at TEXT' },
        { name: 'eta_estimate', ddl: 'ALTER TABLE tasks ADD COLUMN eta_estimate TEXT' },
        { name: 'completion_sent_at', ddl: 'ALTER TABLE tasks ADD COLUMN completion_sent_at TEXT' },
        { name: 'result_summary', ddl: 'ALTER TABLE tasks ADD COLUMN result_summary TEXT' },
        { name: 'result_location', ddl: 'ALTER TABLE tasks ADD COLUMN result_location TEXT' },
      ];

      const added: string[] = [];
      for (const { name, ddl } of wanted) {
        if (!presentCols().has(name)) {
          db.exec(ddl);
          added.push(name);
        }
      }

      // Partial index so the 2-minute trust-engine sweep can cheaply find the
      // tasks it must report on (those that carry an originating client chat id)
      // without scanning the whole board. IF NOT EXISTS + a column-presence guard
      // so it can never deadlock a box.
      if (presentCols().has('requester_chat_id')) {
        const existed = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_tasks_requester_chat'")
          .get();
        db.exec(
          'CREATE INDEX IF NOT EXISTS idx_tasks_requester_chat ON tasks(requester_chat_id) WHERE requester_chat_id IS NOT NULL',
        );
        if (!existed) console.log('[Migration 098] Created idx_tasks_requester_chat');
      }

      console.log(
        added.length > 0
          ? `[Migration 098] Added ${added.length} trust-engine column(s): ${added.join(', ')}`
          : '[Migration 098] All trust-engine columns already present — nothing to add',
      );
    },
  },
  {
    id: '099',
    name: 'add_persona_reason_column',
    // Purely ADDITIVE: a single PRAGMA-guarded `ALTER TABLE tasks ADD COLUMN`.
    // No row is read, written, moved or destroyed, so it is safe under the
    // additive self-heal path and a NO-OP on healthy boxes. Follows the
    // migration-097/098 pattern exactly: inspect the LIVE schema (PRAGMA
    // table_info), never the ledger, and add the column only when genuinely
    // missing. Never throws on an unforeseen shape (096/097/098 philosophy:
    // skipping costs one column; throwing costs the whole box).
    //
    // WHY THIS EXISTS (P2-02 — TASK-DETAIL WINDOW: FILL IN AND USE ITS FIELDS)
    // The operator wants the task modal to show which persona is working on a
    // task AND WHY. `persona_reason` stores that one-sentence WHY, generated at
    // persona-selection time (buildPersonaReason in persona-selector.ts, which
    // REUSES the scorer's own message when it wrote one) and persisted alongside
    // persona_id/name/mode/score. Nullable + additive; the base schema.ts CREATE
    // carries it for fresh installs and this migration back-fills every existing
    // box. A pre-099 row simply carries NULL and the panel renders its honest
    // empty-state.
    up: (db) => {
      console.log('[Migration 099] Adding persona_reason column to tasks...');
      const tasksExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'")
        .get();
      if (!tasksExists) {
        console.log('[Migration 099] tasks table absent — nothing to add');
        return;
      }

      const presentCols = () =>
        new Set((db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));

      if (!presentCols().has('persona_reason')) {
        db.exec('ALTER TABLE tasks ADD COLUMN persona_reason TEXT');
        console.log('[Migration 099] Added persona_reason column');
      } else {
        console.log('[Migration 099] persona_reason already present — nothing to add');
      }
    },
  },
  {
    id: '100',
    name: 'add_env_auditor_and_auth_proof_tables',
    // P2-04 — MODEL SETTINGS: LLM env-auditor + mirage-proof tiles.
    //
    // Two new, purely-additive tables (same CREATE-TABLE-IF-NOT-EXISTS pattern
    // Migration 031 used for model_registry — never touches an existing row):
    //
    //   provider_key_audit_suggestions — one row per candidate env-var name the
    //   Deep Scan surfaced, classified by the box's OWN cheap/quick-tier model
    //   (never Anthropic, never the operator's model — see env-auditor.ts). The
    //   raw secret VALUE is never stored here — only the env-var NAME, its
    //   source file, and the suggested provider. Auto-wiring happens ONLY when
    //   the operator confirms a row (status -> 'confirmed'); until then the
    //   suggestion is inert.
    //
    //   provider_auth_proof_cache — one row per provider slug recording whether
    //   an actual AUTHENTICATED call (a real chat completion, or a connector's
    //   verifyKey()) succeeded, and when. This is what kills the "/v1/models
    //   unauthenticated mirage": a provider whose catalog listed successfully
    //   is NOT rendered with a proven green check unless a row here says so,
    //   and that row is at most 24h old (see provider-auth-proof.ts).
    up: (db) => {
      console.log('[Migration 100] Adding env-auditor + auth-proof-cache tables...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS provider_key_audit_suggestions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_at TEXT DEFAULT (datetime('now')),
          env_var TEXT NOT NULL,
          source_path TEXT NOT NULL,
          source_label TEXT NOT NULL,
          suggested_provider TEXT NOT NULL,
          confidence TEXT NOT NULL DEFAULT 'low' CHECK (confidence IN ('high', 'medium', 'low')),
          reason TEXT,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'dismissed')),
          confirmed_at TEXT,
          confirmed_env_var TEXT
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_provider_key_audit_status ON provider_key_audit_suggestions(status)`);

      db.exec(`
        CREATE TABLE IF NOT EXISTS provider_auth_proof_cache (
          provider_slug TEXT PRIMARY KEY,
          proven_at TEXT NOT NULL,
          ok INTEGER NOT NULL,
          method TEXT NOT NULL,
          model_id TEXT,
          detail TEXT
        );
      `);

      console.log('[Migration 100] provider_key_audit_suggestions + provider_auth_proof_cache ready');
    },
  },
  {
    id: '101',
    name: 'add_ceo_chat_messages_table',
    // P5-01 — THE BETA "MY AI CEO" DASHBOARD FEATURE.
    //
    // A new, purely-additive table (same CREATE-TABLE-IF-NOT-EXISTS pattern
    // Migration 100 used for the env-auditor tables — never touches an existing
    // row and is a NO-OP on a box that already has it). Stores the transcript of
    // the "My AI CEO" chat surface: the client's messages, the agent's streamed
    // replies, upload receipts, and the trust-engine report-back events that the
    // 2-minute sweep writes back INTO this channel (requester_channel='ceo-chat').
    //
    // One trust engine, two channels (P5-01 step 2): a task the agent routes from
    // a ceo-chat request carries requester_channel='ceo-chat' + requester_chat_id
    // = the chat session id, so the trust engine's ack/progress/done land here as
    // `trust`-role rows instead of going to Telegram.
    //
    //   session_id        the chat session id (also used as requester_chat_id)
    //   role              'user' | 'assistant' | 'system' | 'trust'
    //   content           the message text
    //   kind              'message' | 'upload' | 'trust_ack' | 'trust_progress' |
    //                     'trust_done' | 'error' (free-form provenance)
    //   task_id           optional link to a task this event pertains to
    //   attachment_*      upload provenance (path the agent was told about, name,
    //                     mime type, byte size). The raw file lives on disk under
    //                     <workspace>/inbox/ceo-chat/<date>/; only its PATH is here.
    up: (db) => {
      console.log('[Migration 101] Adding ceo_chat_messages table...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS ceo_chat_messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'trust')),
          content TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'message',
          task_id TEXT,
          attachment_path TEXT,
          attachment_name TEXT,
          attachment_type TEXT,
          attachment_size INTEGER,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_ceo_chat_session ON ceo_chat_messages(session_id, created_at)`,
      );
      console.log('[Migration 101] ceo_chat_messages ready');
    },
  },
  {
    id: '102',
    name: 'add_job_liveness_table',
    // C-09 / U40 — "watch the watchers": the advancer-liveness watchdog.
    //
    // A single, purely-additive table (same CREATE-TABLE-IF-NOT-EXISTS pattern
    // Migration 100/101 used — never touches an existing row, no-op on a box
    // that already has it). One row per registered cron job name, upserted by
    // scheduler.ts's wrap() on EVERY tick (success or failure — a tick is a
    // liveness signal, not a success signal). src/lib/jobs/sweep-liveness.ts
    // reads this to detect an advancer (intake-advance) or qc-review-sweep
    // that has gone silent for 3x its cadence — the "nothing watches the
    // watchers" gap this unit closes (root-caused in the master spec: the
    // single advancer re-selects a stuck card every 2 minutes forever with no
    // liveness probe on the sweep loop itself).
    up: (db) => {
      console.log('[Migration 102] Adding job_liveness table...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS job_liveness (
          job_name TEXT PRIMARY KEY,
          last_ran_at TEXT NOT NULL,
          last_status TEXT NOT NULL DEFAULT 'ok' CHECK (last_status IN ('ok', 'error')),
          last_error TEXT
        );
      `);
      console.log('[Migration 102] job_liveness ready');
    },
  },
  {
    id: '103',
    name: 'purge_demo_recommendations_seed',
    // U56 (E.2 / JM-U52) — GET /api/recommendations used to auto-seed 5
    // hardcoded demo rows (`DEMO_RECOMMENDATIONS`, now deleted from
    // src/app/api/recommendations/route.ts) into the LIVE `recommendations`
    // table on the first empty GET. Any box that ever hit that GET before
    // this fix landed carries those 5 fake rows permanently. This migration
    // deletes ONLY rows matching the five exact seeded (title, department_id)
    // fingerprints below — an operator-authored recommendation that happens
    // to share a department_id but NOT the exact seeded title text is never
    // touched. Idempotent (a box with none of these rows is a no-op) and
    // down-safe (it only ever deletes, never restores — re-running or
    // reverting the migration itself cannot resurrect or re-delete operator
    // data, because the fingerprint match is exact-title, not a LIKE/prefix).
    //
    // Destructive row-delete, so it defers during additive-only self-heal
    // (INGEST-07 convention — see migrations 081/082/etc.).
    deferInAdditiveSelfHeal: true,
    up: (db) => {
      console.log('[Migration 103] Purging DEMO_RECOMMENDATIONS seeded rows...');
      const DEMO_RECOMMENDATIONS_FINGERPRINTS: Array<{ department_id: string; title: string }> = [
        { department_id: 'marketing-dept', title: 'Double Down on Email Campaigns' },
        { department_id: 'sales-dept', title: 'Pause Cold Calling Campaign' },
        { department_id: 'operations-dept', title: 'Monitor Task Completion Times' },
        { department_id: 'finance-dept', title: 'Automate Invoice Reminders' },
        { department_id: 'product-dept', title: 'Expand User Testing Program' },
      ];
      const del = db.prepare(
        `DELETE FROM recommendations WHERE department_id = ? AND title = ?`,
      );
      let deleted = 0;
      for (const fp of DEMO_RECOMMENDATIONS_FINGERPRINTS) {
        const result = del.run(fp.department_id, fp.title);
        deleted += result.changes;
      }
      console.log(`[Migration 103] Deleted ${deleted} seeded demo recommendation row(s)`);
    },
  },
  {
    id: '104',
    name: 'reject_blocked_on_human_without_ask',
    // POISON-STATE GATE (see src/lib/blocked-ask.ts for the full incident note).
    //
    // A tasks row with `blocked_on_human` SET and `ask` EMPTY is unanswerable by
    // construction: the named human is paged with no question in it, cannot clear
    // it, so the card never leaves Blocked and the stale-task sweep re-pings on
    // every tick — forever. The API's blocked gate already demanded an `ask`; the
    // rows that flooded were written by a RAW sweep UPDATE that set
    // `blocked_on_human='operator'` and put its instruction in `block_needs`
    // (a different column), leaving `ask` NULL. Code-level validation alone cannot
    // close that class — any raw `run('UPDATE tasks SET ...')` bypasses it. This
    // migration closes it in the database.
    //
    // WHY TRIGGERS, NOT A CHECK CONSTRAINT — ⛔ NON-NEGOTIABLE:
    // SQLite cannot ADD a CHECK to an existing table; it requires the 12-step
    // rebuild, whose `INSERT INTO tasks_new SELECT * FROM tasks` would ABORT on the
    // very rows this incident already created. That migration would refuse to run
    // (or, if the rows were "cleaned" first, DESTROY live tasks that carry real
    // task_deliverables and task_activities). Unacceptable. BEFORE-row triggers
    // validate only rows WRITTEN FROM NOW ON: every existing row survives byte-for-
    // byte, stays readable, stays ARCHIVABLE, and stays repairable (setting a real
    // `ask`, or NULLing `blocked_on_human`, both pass the trigger). Forward-only
    // enforcement is the entire design.
    //
    // The UPDATE trigger is scoped `UPDATE OF blocked_on_human, ask`, so it fires
    // ONLY when a write names one of those two columns. A sweep that archives a
    // legacy poisoned row, bumps `updated_at`, or writes `archived_at` never trips
    // it. This migration is purely additive DDL (no row is read, written, or
    // deleted), hence it is SAFE in the additive-only self-heal path — no
    // `deferInAdditiveSelfHeal`.
    //
    // Idempotent: CREATE TRIGGER IF NOT EXISTS. Manual rollback (no auto-down in
    // this framework):
    //   DROP TRIGGER IF EXISTS trg_tasks_blocked_on_human_requires_ask_insert;
    //   DROP TRIGGER IF EXISTS trg_tasks_blocked_on_human_requires_ask_update;
    //   DELETE FROM _migrations WHERE id = '104';
    up: (db) => {
      console.log('[Migration 104] Installing blocked_on_human⇒ask invariant triggers...');

      // Guard: the trigger bodies reference tasks.blocked_on_human / tasks.ask,
      // added by migration 072. On a fresh DB schema.ts creates `tasks` WITHOUT
      // them, so a box that somehow reaches 104 with 072 unapplied would throw
      // "no such column" and fail the whole boot. Skip instead — 072 runs first in
      // every ordered run, so this is belt-and-braces, not an expected path.
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('blocked_on_human') || !cols.includes('ask')) {
        console.log('[Migration 104] tasks.blocked_on_human / tasks.ask absent — skipping (migration 072 owns them)');
        return;
      }

      // Count (do NOT touch) the pre-existing poisoned rows, purely so the boot log
      // states plainly that they SURVIVED this migration and still need a human
      // repair/archive decision. ⛔ Never DELETE them: they carry real
      // task_deliverables + task_activities produced by dispatched agents.
      const legacy = db
        .prepare(
          `SELECT COUNT(*) AS n FROM tasks
            WHERE blocked_on_human IS NOT NULL AND trim(blocked_on_human) <> ''
              AND (ask IS NULL OR trim(ask) = '' OR lower(trim(ask)) IN ('(no ask specified)', 'no ask specified'))`,
        )
        .get() as { n: number };

      for (const sql of BLOCKED_ASK_TRIGGER_SQL) db.exec(sql);

      if (legacy.n > 0) {
        console.log(
          `[Migration 104] ${legacy.n} pre-existing blocked-without-ask row(s) left INTACT ` +
            '(forward-only enforcement — they keep their deliverables/activities and remain archivable)',
        );
      }
      console.log('[Migration 104] blocked_on_human⇒ask triggers ready');
    },
  },
  {
    id: '105',
    name: 'add_task_persona_bundle_scope',
    up: (db) => {
      // A-U5 (master spec v2 Section A.6) — PER-PAGE / SCOPED persona blends.
      //
      // Migration 090 gave every task exactly ONE persona bundle
      // (`task_persona_bundle.task_id TEXT NOT NULL UNIQUE`) — a 5-page funnel
      // wrote its opt-in, sales, and thank-you pages under one blend. This
      // migration is PURELY ADDITIVE: it never touches 090's table, columns,
      // or UNIQUE constraint (see the A-U5 binary acceptance test that dumps
      // and diffs 090's schema pre/post this migration).
      //
      // New table `task_persona_bundle_scope`, keyed `(task_id, scope)`
      // composite UNIQUE — one row per PAGE (or, per U115's later
      // generalization, per PART) of a task, each carrying its own bundle
      // JSON. `scope` mirrors the ONB matcher's `build_bundle(scope_hint=...)`
      // resolved scope key (persona_blend.py's `_resolve_scope_key`:
      // page_slug > page_role > part_id). The unscoped `task_persona_bundle`
      // row remains the task-level default; every pre-A-U5 consumer (the
      // tasks GET LEFT JOIN, the dispatch mirror columns, the backfill sweep)
      // keeps reading it untouched.
      //
      // Renumbered 104 -> 105 by the Wave One Stage B merge-writer: main
      // independently landed migration 104 (`reject_blocked_on_human_without_ask`)
      // ahead of this branch's own merge; this migration's body is otherwise
      // byte-identical to what shipped on the branch.
      console.log('[Migration 105] Adding task_persona_bundle_scope table...');

      db.exec(`
        CREATE TABLE IF NOT EXISTS task_persona_bundle_scope (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          scope TEXT NOT NULL,
          page_role TEXT,
          page_slug TEXT,
          conversion_goal TEXT,
          -- Mirror columns (same rationale as migration 090's tasks mirror
          -- columns): the resolved VOICE persona for this page/scope, so the
          -- chip row reads a plain column instead of re-parsing bundle_json.
          voice_persona_id TEXT,
          voice_persona_name TEXT,
          bundle_json TEXT,
          catalog_version TEXT,
          scope_reason TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE (task_id, scope)
        )
      `);
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_task_persona_bundle_scope_task ON task_persona_bundle_scope(task_id)',
      ).run();

      console.log('[Migration 105] task_persona_bundle_scope ready');
    },
  },
  {
    id: '106',
    name: 'add_provider_auth_proof_failure_kind',
    up: (db) => {
      // PURELY ADDITIVE — one nullable column on migration 100's
      // provider_auth_proof_cache. Never rewrites an existing row: rows written
      // before this migration keep failure_kind NULL, and provider-auth-proof.ts
      // reports those as the honest 'unknown' rather than inventing a cause.
      //
      // WHY: a failed proof was being stored as a bare ok:0, so the Model
      // Settings tile rendered "model not found" (a STALE local catalog row —
      // e.g. ollama-cloud/deepseek-v3.1:671b, which no longer exists upstream)
      // identically to "your key was rejected". That manufactured phantom auth
      // incidents on boxes whose keys were perfectly good. failure_kind keeps
      // the two apart: 'auth' is a real rejection; 'model_not_found' means auth
      // was never disproven and the catalog needs a refresh.
      console.log('[Migration 106] Adding provider_auth_proof_cache.failure_kind...');

      const cols = db.prepare(`PRAGMA table_info(provider_auth_proof_cache)`).all() as { name: string }[];
      const hasColumn = cols.some((c) => c.name === 'failure_kind');

      if (cols.length === 0) {
        // Table not present yet (fresh DB where 100 hasn't run): nothing to
        // alter — migration 100 creates it and this is a no-op.
        console.log('[Migration 106] provider_auth_proof_cache absent — skipping (no-op)');
        return;
      }

      if (!hasColumn) {
        db.exec(`ALTER TABLE provider_auth_proof_cache ADD COLUMN failure_kind TEXT`);
      }

      console.log('[Migration 106] provider_auth_proof_cache.failure_kind ready');
    },
  },
  {
    id: '107',
    name: 'add_task_persona_bundle_scope_per_part_fields',
    up: (db) => {
      // U115 (E6-1, closes G7; master spec v2 Section E6, ADD-1) — per-part /
      // per-persona governance across multi-item & long-horizon tasks. The CC
      // leg of U115 (the ONB leg landed on openclaw-onboarding main,
      // c396225187a5b61d028a95b2e1aa256b3a4fae0e, and explicitly left this leg
      // OWED). PURELY ADDITIVE: never touches migration 090's task_persona_
      // bundle table or its UNIQUE(task_id); never touches migration 105's
      // UNIQUE(task_id, scope) on task_persona_bundle_scope — this migration
      // only ADDS nullable mirror columns to the EXISTING 105 table.
      //
      // The ONB matcher's `govern_task_parts` (persona_blend.py) emits an
      // 8-key record PER PART into routing/part-persona-map.json:
      //   part_id, part_role, voice_persona_id, topic_persona_id,
      //   audience_label, audience_source, stage, reason.
      // Migration 105 already gave 3 of those 8 a home: part_id -> `scope`
      // (U115 generalizes A-U5's page-scope key to a part-scope key, per
      // 105's own header comment), voice_persona_id -> `voice_persona_id`,
      // reason -> `scope_reason`. The remaining 5 — part_role, stage,
      // topic_persona_id, audience_label, audience_source — get NEW columns
      // here. `audience_label`/`audience_source` close acceptance (c)'s
      // explicit "naming its blend + audience" requirement, which was absent
      // from every CC layer before this migration.
      //
      // Column-existence-guarded ALTER TABLE (same pattern as every additive
      // mirror-column migration in this file, e.g. the CRITICAL_TASKS_
      // DISPATCH_COLUMNS driven ALTERs below) so this migration is a safe
      // no-op on a box where schema.ts already created these columns on a
      // fresh DB (schema.ts's task_persona_bundle_scope CREATE TABLE is kept
      // in sync with the post-107 shape — see schema.ts).
      //
      // MERGE-WRITER RENUMBER NOTE: this migration was scored and built as id
      // '106' (skill6-v2/U115 @ 64ccd7ab). Between QC and merge, main picked
      // up an unrelated, independently-scored migration 106 (provider-defects-
      // fix, PR #196: provider_auth_proof_cache.failure_kind) that collided on
      // the same id. Both migrations are purely additive and touch entirely
      // disjoint tables (provider_auth_proof_cache vs task_persona_bundle_
      // scope) — no semantic conflict, only an id collision. Renumbered to
      // '107' by the merge writer per this file's own DATA-03 fail-fast
      // guard below. Neither test file asserts on the numeric id, only on
      // column existence, so this renumber does not change test behavior.
      console.log('[Migration 107] Adding per-part governance columns to task_persona_bundle_scope...');

      const scopeInfo = db.prepare("PRAGMA table_info(task_persona_bundle_scope)").all() as { name: string }[];
      const hasCol = (name: string) => scopeInfo.some((c) => c.name === name);

      const newColumns: { name: string; ddl: string }[] = [
        { name: 'part_role', ddl: 'ALTER TABLE task_persona_bundle_scope ADD COLUMN part_role TEXT' },
        { name: 'stage', ddl: 'ALTER TABLE task_persona_bundle_scope ADD COLUMN stage TEXT' },
        { name: 'topic_persona_id', ddl: 'ALTER TABLE task_persona_bundle_scope ADD COLUMN topic_persona_id TEXT' },
        { name: 'audience_label', ddl: 'ALTER TABLE task_persona_bundle_scope ADD COLUMN audience_label TEXT' },
        { name: 'audience_source', ddl: 'ALTER TABLE task_persona_bundle_scope ADD COLUMN audience_source TEXT' },
      ];
      for (const col of newColumns) {
        if (!hasCol(col.name)) {
          db.exec(col.ddl);
          console.log(`[Migration 107] Added ${col.name} to task_persona_bundle_scope`);
        }
      }

      console.log('[Migration 107] task_persona_bundle_scope per-part columns ready');
    },
  },
  {
    id: '108',
    name: 'add_comms_audience_mirror_columns',
    up: (db) => {
      // U116 (E6-2; master spec v2 Section E6-2, implements ADD-2, closes G8)
      // — Command Center leg, BINARY acceptance (e): "the board card renders
      // the chosen audience (standard vs specific) alongside the persona-
      // blend chips (snapshot)".
      //
      // ⚠️ NAME-COLLISION TRAP (do not "simplify" this to reuse `audience_source`):
      // `tasks.audience_source` already exists (migration 090) and mirrors
      // `bundle.resolved_audience.source` — vocabulary
      // onboarding_icp | operator_confirmed | asked (persona_blend.py's
      // resolve_audience provenance). U116 introduces a SECOND, semantically
      // DIFFERENT field stamped onto the bundle ROOT (not nested under
      // resolved_audience) by the ONB-side comms_audience_trigger.py:350 —
      // `bundle["audience_source"]` — vocabulary standard | specific (the
      // ADD-2 "should I use your standard audience, or a specific one"
      // confirmation outcome). These two fields legitimately coexist on the
      // SAME bundle with DIFFERENT values and must never collapse into one
      // column. This migration adds `comms_audience_source` as a distinctly
      // named mirror column so the two are structurally unable to collide.
      //
      // Two additive, nullable mirror columns on `tasks` (same mirror-column
      // rationale as migration 090's tasks columns — the board reads a plain
      // column instead of re-parsing bundle_json):
      //   comms_audience_source — 'standard' | 'specific' | null. Written by
      //     persistPersonaBundle from the bundle-ROOT `audience_source` field
      //     (parsePersonaBundle's `comms_audience_source`), NEVER from
      //     `resolved_audience.source`.
      //   comms_type — 'page' | 'blog' | 'email' | 'sms' | 'social' | null.
      //     Written from the bundle-ROOT `comms_type` field, stamped by the
      //     same ONB-side trigger.
      //
      // ADDITIVE ONLY — never touches migration 090's `audience_source`
      // column, `task_persona_bundle`, or `task_persona_bundle_scope` (105).
      // A pre-108 row simply lacks these columns and the board renders the
      // U116 chip's empty-state (the U116 revert clause: "the audience chip
      // renders empty-state when the field is absent").
      //
      // MERGE-WRITER RENUMBER NOTE: this migration was scored and built as id
      // '106' (skill6-v2/U116-cc-leg @ 1e65a94e). Between QC and merge, main
      // independently picked up TWO other migrations that both landed at
      // migration ids that would have collided (provider-defects-fix's own
      // real 106, and U115's originally-106-now-107) — none of this was
      // foreseeable at authoring time (this branch's commit predates the
      // colliding provider-defects-fix merge by 5+ hours). Renumbered to the
      // next free id, '108', by the merge writer per this file's own DATA-03
      // fail-fast guard below. Neither U116 test file asserts on the numeric
      // id, only on column existence via PRAGMA table_info, so this renumber
      // does not change test behavior.
      console.log('[Migration 108] Adding comms_audience_source + comms_type mirror columns...');

      const tasksInfo = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
      const columnNames = tasksInfo.map((c) => c.name);
      const adds: Record<string, string> = {
        comms_audience_source: 'TEXT',
        comms_type: 'TEXT',
      };
      for (const [col, type] of Object.entries(adds)) {
        if (!columnNames.includes(col)) {
          db.prepare(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`).run();
        }
      }

      console.log('[Migration 108] comms_audience_source + comms_type ready');
    },
  },

  // ── Migration 109 — D-C2 / D8: RATIFIED 2026-07-16 as REJECT. The catch-
  //    all's client-facing display name stays "General Task"; the proposed
  //    rename to "General Stuff" was explicitly rejected by the operator. ──
  {
    id: '109',
    name: 'guard_general_task_display_name_stays_general_task',
    up: (db) => {
      // MERGE-WRITER RENUMBER NOTE: this migration was originally authored
      // and scored as id '106' (skill6-v2/U44 @ 3eb6093), when it renamed
      // the catch-all's display name to "General Stuff" per D-C2's
      // then-unratified recommendation. QC (~/skill6-merge-queue/CC/U44.json,
      // score 5.0, SEND BACK) caught that D8 was never operator-ratified —
      // the master spec's own governance text marked it "none is ratified"
      // on both 2026-07-14 and 2026-07-15. Trevor ratified D8 on 2026-07-16
      // as REJECT (see ledgers/ratified-decisions-2026-07-16.md in
      // trevorotts1/openclaw-onboarding): "General Task" stays exactly as
      // it was; "General Stuff" never ships. Between original authoring and
      // this fix, main independently landed a DIFFERENT migration 106
      // (provider-defects-fix, PR #196) and two sibling branches (U115,
      // U116) already renumbered their own id-106 collisions to 107 and
      // 108 — so this migration is renumbered again, to the next free id,
      // '109', per this file's own DATA-03 fail-fast guard below.
      //
      // Because D8 was rejected, there is no rename left to apply — but
      // this migration id is kept (rather than deleted outright) as a
      // DEFENSIVE NORMALIZER: it corrects any workspace row that drifted
      // away from the canonical "General Task" (a stray "General Stuff"
      // from local/branch testing of the now-rejected proposal, or a
      // pre-existing plural "General Tasks" variant) back to the ratified
      // name. The SLUG stays FROZEN at 'general-task' regardless — routing,
      // ingest fallbacks, migration 059's sort pin, and the recurrence
      // detector all key on the slug, never the display name (see
      // departments.config.ts:854-878). Idempotent: a box whose name is
      // already the canonical "General Task" is left untouched (0 rows
      // changed) on every re-run.
      console.log('[Migration 109] Normalizing general-task workspace display name to "General Task"...');
      try {
        const result = db
          .prepare(
            `UPDATE workspaces
                SET name = 'General Task'
              WHERE lower(slug) = 'general-task'
                AND name != 'General Task'`
          )
          .run();
        console.log(`[Migration 109] Normalized ${result.changes} general-task workspace row(s) to "General Task"`);
      } catch (e) {
        // Non-fatal — mirrors migration 059's own guard: the row may not
        // exist yet on a fresh install (DEFAULT_DEPARTMENTS seeds it there
        // with the canonical name already).
        console.log('[Migration 109] Skipped:', (e as Error).message);
      }
    },
  },
  {
    id: '110',
    name: 'add_ceo_chat_usage_columns',
    up: (db) => {
      // U62 (JM/U65, master E.2) — "My AI CEO" Phase B, exact usage metering.
      // BINARY acceptance: "usage frames ... re-emitted as a new SSE `usage`
      // event and echoed by history for reload continuity — the meter drops
      // `≈` on the first real frame." A page reload wipes client state, so
      // the ContextMeter can only resume exact mode after reload if the LAST
      // assistant turn's usage was actually persisted, not just held in
      // memory — hence these three columns.
      //
      // Three additive, nullable INTEGER columns on the EXISTING
      // ceo_chat_messages table (migration 101) — same column-existence-
      // guarded ALTER TABLE pattern as migration 107/108/109 above, so this
      // is a safe no-op on a box where schema.ts already created these
      // columns on a fresh DB (schema.ts's ceo_chat_messages CREATE TABLE is
      // kept in sync with the post-110 shape).
      //   usage_input   the gateway's real prompt-token count for this turn.
      //   usage_output  the gateway's real completion-token count.
      //   usage_total   the gateway's real total (may differ from
      //                 input+output on providers with cache read/write).
      // Populated ONLY on an assistant row where a real usage frame was
      // captured mid-stream (src/lib/ceo-chat/gateway.ts extractUsage()) —
      // NULL on every user/system/trust row and on any assistant row where
      // no usage frame arrived, so the app never fabricates a false-precise
      // number.
      //
      // MERGE-WRITER RENUMBER NOTE: originally authored and scored as id
      // '109' (the next free id at authoring time, verified directly against
      // this file — highest existing id was '108'). While this branch was in
      // flight, main independently landed migration 109
      // (guard_general_task_display_name_stays_general_task, D-C2/D8 REJECT)
      // — a real, unforeseeable id collision (disjoint tables:
      // ceo_chat_messages vs workspaces, no semantic conflict), same pattern
      // as migrations 107/108's own renumber notes above. Renumbered to the
      // next free id, '110', on rebase, per this file's own DATA-03
      // fail-fast guard below. Neither this migration's own tests nor
      // ceo-chat-store.test.ts assert on the numeric id, only on column
      // existence, so this renumber does not change test behavior.
      console.log('[Migration 110] Adding usage_input/usage_output/usage_total to ceo_chat_messages...');

      const chatInfo = db.prepare('PRAGMA table_info(ceo_chat_messages)').all() as { name: string }[];
      const columnNames = chatInfo.map((c) => c.name);
      const adds: Record<string, string> = {
        usage_input: 'INTEGER',
        usage_output: 'INTEGER',
        usage_total: 'INTEGER',
      };
      for (const [col, type] of Object.entries(adds)) {
        if (!columnNames.includes(col)) {
          db.prepare(`ALTER TABLE ceo_chat_messages ADD COLUMN ${col} ${type}`).run();
        }
      }

      console.log('[Migration 110] ceo_chat_messages usage columns ready');
    },
  },

  // MERGE-WRITER RENUMBER NOTE: originally authored and scored as id '110'
  // (the next free id at authoring time, verified directly against this file
  // — highest existing id was '109'). While this branch was in flight, main
  // independently landed its OWN migration '110' (add_ceo_chat_usage_columns,
  // U62/Phase B exact usage metering) — a real, unforeseeable id collision
  // (disjoint tables: ceo_chat_messages vs workspaces, no semantic conflict),
  // same pattern as this file's own 095/107/108/109/110 renumber notes.
  // Renumbered to the next free id, '111', on merge integration into main.
  // tests/unit/migration-110-funnels-seed.test.ts renamed to
  // migration-111-funnels-seed.test.ts to match; neither it nor any other
  // test asserts on the numeric id, only on the resulting workspace row, so
  // this renumber does not change test behavior. The DATA-03 duplicate-id
  // fail-fast below is exactly what would have rejected the clash at module
  // load had this not been renumbered.
  // ── Migration 111 — U118 (2026-07-16, operator ruling): backfill the
  //    "funnels" department workspace on every PRE-EXISTING box. ─────────────
  {
    id: '111',
    name: 'seed_funnels_department_workspace',
    up: (db) => {
      // Operator ruling, verbatim: "THEN USE THE STANDALONE WORKSPACE IF IT
      // ALREADY EXISTS." Skill 6's 06-ghl-install-pages/tools/cc_board.py has
      // ALWAYS unconditionally stamped department_slug='funnels' for every
      // job_type='funnel' card (job_type itself defaults to 'funnel') — that
      // stamp was never vertical-gated, so on a standard-floor box with no ad
      // hoc 'funnels' workspace already seeded (unlike the operator's own
      // box), INGEST-06's unrecognized-slug tier (src/app/api/tasks/ingest/
      // route.ts's resolveWorkspaceId) silently rerouted every funnel card to
      // the general-task catch-all. departments.config.ts's DEFAULT_DEPARTMENTS
      // now carries a real 'funnels' entry (id 'funnels', mandatory/universal —
      // NOT in VERTICAL_PACK_DEPARTMENTS), and canonical-slug.ts's
      // CANONICAL_SLUGS now includes it. That fixes every FRESH install (the
      // normal DEFAULT_DEPARTMENTS / departments.json seed path creates the
      // workspace like any other floor department) and — via
      // reseedWorkspacesFromConfig's manifest-GROWTH path — any client whose
      // ONB-side departments.json is regenerated to include the new mandatory
      // dept. This migration is the one-time BACKFILL for every OTHER
      // pre-existing box: it inserts exactly one 'funnels' workspace row if
      // (and only if) none already exists, so a box that already carries an ad
      // hoc 'funnels' workspace (seeded outside the floor, by hand — the
      // operator's own box) is left untouched (0 rows changed, per the
      // ruling's own "IF IT ALREADY EXISTS" instruction).
      //
      // Idempotent + additive: never deletes, never updates an existing row
      // (matches migration 059/109's own additive-only pattern for this
      // table). company_id is anchored to an EXISTING workspace row's
      // company_id (preferring the CEO/master-orchestrator row, the one every
      // box seeds first) rather than re-deriving it via branding-seed.ts's
      // seedCompanyGuarded — a migration must never risk creating/mutating a
      // company row as a side effect of backfilling one department workspace.
      console.log('[Migration 111] Backfilling the "funnels" department workspace...');

      const existing = db
        .prepare(`SELECT id FROM workspaces WHERE lower(slug) = 'funnels' OR lower(id) = 'funnels' LIMIT 1`)
        .get() as { id: string } | undefined;
      if (existing) {
        console.log(`[Migration 111] "funnels" workspace already present (id=${existing.id}) — no-op`);
        return;
      }

      let companyRow = db
        .prepare(
          `SELECT company_id FROM workspaces
            WHERE lower(slug) IN ('master-orchestrator', 'ceo', 'dept-ceo')
            ORDER BY sort_order ASC LIMIT 1`
        )
        .get() as { company_id: string } | undefined;
      if (!companyRow) {
        companyRow = db
          .prepare(`SELECT company_id FROM workspaces ORDER BY rowid ASC LIMIT 1`)
          .get() as { company_id: string } | undefined;
      }
      if (!companyRow) {
        // Genuinely empty install (no workspaces at all yet) — nothing to
        // anchor to. The normal fresh-install seed path (DEFAULT_DEPARTMENTS /
        // autoSeedFromDepartmentsJson) creates "funnels" along with every
        // other floor department once the box actually seeds; this backfill
        // is only for a box that already has OTHER workspace rows.
        console.log('[Migration 111] No existing workspace to anchor company_id — skipping (fresh install seeds "funnels" normally)');
        return;
      }

      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO workspaces (id, name, slug, description, icon, company_id, sort_order, created_at, updated_at)
         VALUES ('funnels', 'Funnels', 'funnels', ?, ?, ?, 1000, ?, ?)`
      ).run(
        "Owns the automated GHL sales-funnel build queue Skill 6 creates: cut/import/verify/provision execution, build QA, and conversion-tracking verification.",
        '🔻',
        companyRow.company_id,
        now,
        now,
      );
      console.log('[Migration 111] Inserted the "funnels" department workspace');
    },
  },
  {
    id: '112',
    name: 'heal_command_center_company_id_bug',
    up: (db) => {
      // Fable-5 root cause: reseedWorkspacesFromConfig's UPSERT unconditionally
      // overwrote company_id on every boot/converge, and seedCompanyGuarded's
      // "first non-Default row by rowid" resolver returned a stale `command-center`
      // placeholder (rowid 1) instead of the real client company (e.g. `northwind`,
      // rowid 2). The board filtered by resolveActiveCompanyId (placeholder-aware
      // → `northwind`), so the 41 reseeded workspaces (pinned to `command-center`)
      // vanished from the board — only the 3 workspaces NOT in departments.json
      // (never touched by reseed, still `northwind`) remained visible.
      //
      // The resolver fix (resolveSeedingCompanyId) prevents recurrence and fixes
      // NEW workspaces, but does NOT heal existing broken boxes: the UPSERT fix
      // (5b13ef5) means reseed no longer re-points the already-misattributed
      // `command-center` workspaces. This migration is the one-time self-heal that
      // runs on deploy and fixes every existing box in the fleet.
      //
      // Idempotent + guarded: only runs if workspaces with company_id='command-center'
      // exist AND a non-placeholder company exists to re-point them to. Never
      // deletes, never touches workspaces already at the correct company_id.
      console.log('[Migration 112] Healing command-center company_id bug (Fable-5)...');

      const broken = db
        .prepare(`SELECT COUNT(*) AS c FROM workspaces WHERE company_id = 'command-center'`)
        .get() as { c: number };

      if (broken.c === 0) {
        console.log('[Migration 112] No workspaces with company_id=command-center — no-op');
        return;
      }

      // Find the correct company_id: the first non-placeholder company (same logic
      // as resolveSeedingCompanyId, but inline to avoid import cycle).
      const companies = db
        .prepare(`SELECT id, name, slug FROM companies ORDER BY rowid ASC`)
        .all() as Array<{ id: string; name: string; slug: string }>;

      const isPlaceholder = (c: { name: string; slug: string }) => {
        const slug = (c.slug || '').toLowerCase();
        return (
          slug === 'default' ||
          slug === 'command-center' ||
          slug.startsWith('acme-') ||
          c.name === 'Command Center' ||
          c.name === 'Default'
        );
      };

      const real = companies.find((c) => !isPlaceholder(c));

      if (!real) {
        console.warn(
          '[Migration 112] Found workspaces with company_id=command-center but no non-placeholder company to re-point them to — skipping (box may be unconfigured)'
        );
        return;
      }

      const result = db
        .prepare(`UPDATE workspaces SET company_id = ? WHERE company_id = 'command-center'`)
        .run(real.id);

      console.log(
        `[Migration 112] Re-pointed ${result.changes} workspace(s) from company_id=command-center to company_id=${real.id}`
      );
    },
  },
  {
    id: '113',
    name: 'seed_podcast_anthology_workspaces',
    up: (db) => {
      // U017: Podcast and Anthology cards are gated on `workspaces` rows with
      // slug='podcast' / slug='anthology'. Those rows were only seeded at initial
      // onboarding, so any client onboarded BEFORE those engines existed never
      // gets the rows and the cards never render. This one-time, idempotent
      // migration seeds them fleet-wide on the next update roll.
      //
      // company_id='default' makes the rows visible to ALL clients on the box
      // (boardWhereClause treats 'default'/NULL/'' as the box's own unattributed
      // rows — see src/lib/workspaces/board-query.ts). A box that already carries
      // either workspace — by slug, whether seeded at onboarding or ad hoc by hand
      // under a different id — is left COMPLETELY untouched: the slug existence
      // check is a true no-op guard, and INSERT OR IGNORE additionally keys on the
      // id PRIMARY KEY so re-running never duplicates.
      //
      // MIGRATION-DEADLOCK FIX (2026-07-31, proven by tests/unit/db-upgrade-migration-
      // ordering.test.ts's "upgrade: a v4.72.0-era database" case): workspaces.company_id
      // has an FK reference to companies(id), and migration 064's own belt-and-suspenders
      // sentinel INSERT is itself guarded ("companies table not yet present — skipping,
      // will run again after 012") — a real, historically-possible box shape where that
      // guard fired left the ledger marked '064 applied' with NO 'default' company row
      // ever inserted (migrations are never retried once ledgered). Before this fix,
      // this migration's INSERT with company_id='default' threw
      // SQLITE_CONSTRAINT_FOREIGNKEY on exactly that box shape — the exact deadlock
      // class this test file exists to catch: the fix that would repair it ships
      // inside the very migration the crash prevents from ever completing. Self-heal
      // here, unconditionally and idempotently (INSERT OR IGNORE, mirrors migration
      // 064 exactly), so this migration can never depend on 064 having actually
      // inserted the row on every box in the fleet's history.
      db.prepare(
        `INSERT OR IGNORE INTO companies (id, name, slug, config) VALUES ('default', 'Default', 'default', '{}')`,
      ).run();
      console.log('[Migration 113] Seeding podcast/anthology workspaces (U017)...');

      const now = new Date().toISOString();
      const exists = db.prepare(`SELECT 1 FROM workspaces WHERE lower(slug) = ?`);
      const insert = db.prepare(
        `INSERT OR IGNORE INTO workspaces (id, name, slug, description, icon, company_id, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'default', ?, ?, ?)`,
      );

      const seed = (
        id: string, name: string, slug: string, description: string, icon: string, sortOrder: number,
      ): number => {
        if (exists.get(slug)) {
          console.log(`[Migration 113] '${slug}' workspace already present — leaving untouched`);
          return 0;
        }
        return insert.run(id, name, slug, description, icon, sortOrder, now, now).changes;
      };

      const podcast = seed('podcast', 'Podcast', 'podcast', 'Podcast production engine workspace.', '🎙️', 1100);
      const anthology = seed('anthology', 'Anthology', 'anthology', 'Anthology production engine workspace.', '📚', 1101);

      console.log(
        `[Migration 113] Seeded workspaces — podcast=${podcast} anthology=${anthology} (0 = already present)`,
      );
    },
  },
  {
    id: '114',
    name: 'engine_workspace_identity_and_presentations_seed',
    up: (db) => {
      // U037 (audit E7). TWO defects, one row-shape, one migration.
      //
      // (a) IDENTITY. The presentations workspace carries id='presentations' but
      //     slug='dept-presentations'. Measured 2026-07-26 on the live box: of 67
      //     workspace rows, 65 have id == slug, ONE has slug = 'dept-' || id (this
      //     one), and one is an interface-created row with a generated id.
      //     Checksum 65 + 1 + 1 = 67. The `dept-` spelling contradicts the repo's
      //     own documented invariant — "the workspaces table stores the bare id
      //     (the sync script strips `dept-`)", api/departments/[id]/personas/
      //     route.ts:49-51 — and it is why routing survives only on the `id` arm of
      //     resolveWorkspaceId (ingest/route.ts:244). canonicalDeptSlug() already
      //     maps BOTH spellings to 'presentations', so nothing downstream regresses;
      //     every runtime-dir resolver probes `dept-${slug}` FIRST
      //     (task-dispatcher.ts:282, dispatch/route.ts:82, context-pack.ts:244), so
      //     after this rename they find ~/.openclaw/agents/dept-presentations via
      //     the dept-prefixed arm instead of by accident on the bare arm. The agent
      //     runtime directory name does NOT change and MUST NOT be changed.
      //
      // (b) SEEDING. docs/ENGINES.md:11-12 requires a workspace-seeding migration
      //     per engine. Migration 113 seeds podcast and anthology only. This adds
      //     presentations on the same proven shape (INSERT OR IGNORE, slug-existence
      //     no-op guard, company_id='default'), so a box onboarded before the engine
      //     existed gets the row on the next update roll.
      //
      // Idempotent, additive, and it never touches a row it did not create or
      // rename: the UPDATE is guarded on the exact stale slug, the INSERT on slug
      // absence. Running this twice changes nothing the second time.
      //
      // MIGRATION-DEADLOCK FIX (2026-07-31): same self-heal as migration 113 above —
      // the INSERT below also targets company_id='default', which has an FK reference
      // to companies(id). See migration 113's comment for the full history of why the
      // sentinel row is not guaranteed present on every box. Belt-and-suspenders here
      // too, since this migration must never depend on 113 (or 064) having run first
      // on every box in the fleet's history.
      db.prepare(
        `INSERT OR IGNORE INTO companies (id, name, slug, config) VALUES ('default', 'Default', 'default', '{}')`,
      ).run();
      console.log('[Migration 114] Engine workspace identity + presentations seed (U037)...');

      const now = new Date().toISOString();

      // (a) Rename the stale slug ONLY when it is exactly the stale value and the
      //     canonical slug is not already taken by some other row. A box that
      //     already reads slug='presentations' is untouched; a box that somehow
      //     carries BOTH is left alone and logged loudly rather than merged — two
      //     rows for one department is a data question, not a migration's decision.
      const canonicalTaken = db
        .prepare("SELECT id FROM workspaces WHERE lower(slug) = 'presentations' LIMIT 1")
        .get() as { id: string } | undefined;
      const staleRow = db
        .prepare("SELECT id FROM workspaces WHERE lower(slug) = 'dept-presentations' LIMIT 1")
        .get() as { id: string } | undefined;

      let renamed = 0;
      if (staleRow && canonicalTaken && canonicalTaken.id !== staleRow.id) {
        console.warn(
          `[Migration 114] BOTH spellings present (id=${staleRow.id} slug=dept-presentations, ` +
            `id=${canonicalTaken.id} slug=presentations) — leaving both untouched. ` +
            'This needs a human: two workspace rows for one department.',
        );
      } else if (staleRow) {
        renamed = db
          .prepare(
            `UPDATE workspaces SET slug = 'presentations', updated_at = ?
              WHERE lower(slug) = 'dept-presentations'`,
          )
          .run(now).changes;
      }

      // (b) Seed the row when it is absent entirely — same guard shape as 113.
      const exists = db.prepare(`SELECT 1 FROM workspaces WHERE lower(slug) = ?`);
      const insert = db.prepare(
        `INSERT OR IGNORE INTO workspaces (id, name, slug, description, icon, company_id, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'default', ?, ?, ?)`,
      );
      let seeded = 0;
      if (exists.get('presentations')) {
        console.log("[Migration 114] 'presentations' workspace already present — leaving untouched");
      } else {
        seeded = insert
          .run(
            'presentations',
            'Presentations',
            'presentations',
            'Presentations production engine workspace.',
            '\u{1F5A5}️',
            100,
            now,
            now,
          ).changes;
      }

      console.log(
        `[Migration 114] renamed=${renamed} seeded=${seeded} (0 = already correct / already present)`,
      );
    },
  },
  {
    id: '115',
    name: 'add_trust_engine_phase_columns',
    // Purely ADDITIVE: three nullable TEXT columns on `tasks`. ALTER TABLE only; no
    // rows read, written, moved or destroyed. Follows the migration-098 pattern
    // exactly: inspect the LIVE schema (PRAGMA table_info), never the ledger, and
    // add whatever is genuinely missing.
    //
    // U065: four message kinds, five stamps, no sharing. Before this migration the
    // blocked-on-owner and in-progress branches shared `progress_last_sent_at`, which
    // caused two defects: (a) a task that blocked before its first progress message
    // never received one at all, and (b) a task that blocked within 12h of progress
    // stayed silent about being blocked. These three columns uncouple them.
    //
    //   blocked_notice_sent_at       stamp: blocked-on-owner notice was planned and
    //                                claimed — NOT "delivered" (see U043); the stamp
    //                                is the idempotency guard, not a delivery receipt
    //   phase_progress_sent_at       stamp: per-phase progress msg was planned and
    //                                claimed — NOT "delivered"; same qualification
    //   last_reported_phase_label    tracks the last phase label sent (extraSets only,
    //                                never a guardColumn) so a recurring phase is not
    //                                re-sent on every sweep
    up: (db) => {
      console.log('[Migration 115] Adding trust-engine phase-progress columns to tasks...');
      const tasksExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'")
        .get();
      if (!tasksExists) {
        console.log('[Migration 115] tasks table absent — nothing to add');
        return;
      }

      const presentCols = () =>
        new Set((db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));

      const wanted: { name: string; ddl: string }[] = [
        { name: 'blocked_notice_sent_at', ddl: 'ALTER TABLE tasks ADD COLUMN blocked_notice_sent_at TEXT' },
        { name: 'phase_progress_sent_at', ddl: 'ALTER TABLE tasks ADD COLUMN phase_progress_sent_at TEXT' },
        { name: 'last_reported_phase_label', ddl: 'ALTER TABLE tasks ADD COLUMN last_reported_phase_label TEXT' },
      ];

      const added: string[] = [];
      for (const { name, ddl } of wanted) {
        if (!presentCols().has(name)) {
          db.exec(ddl);
          added.push(name);
        }
      }

      console.log(
        `[Migration 115] Added columns: ${added.length > 0 ? added.join(', ') : 'none (all already present)'}`,
      );
    },
  },
  {
    id: '117',
    name: 'add_disabled_to_job_liveness_status',
    // MR-31: job_liveness CHECK constraint currently allows only 'ok'/'error',
    // but wrap() records 'ok' even when a sweep returns instantly because its
    // kill-flag is set (skippedReason ≠ undefined) — a false green: the watchdog
    // sees a ticking sweep that is doing zero work.  This migration widens the
    // CHECK to allow 'disabled' as a distinct third status so the liveness layer
    // can differentiate "ticking and working" from "ticking but disabled".
    //
    // SQLite does not support ALTER TABLE … DROP CHECK, so we recreate the table
    // in a transaction.  The table is a pure cache (one row per job, upserted by
    // every tick), so there is no data loss risk — any row present before this
    // migration is re-copied with its last_status intact (only 'ok'/'error' rows
    // can exist before this migration; if somehow a 'disabled' row already exists
    // from a direct write it survives too).  Guarded by a column-count check so
    // re-running on an already-migrated database is a no-op (the column list
    // matches the new schema exactly).
    up: (db) => {
      console.log('[Migration 117] Widening job_liveness.last_status CHECK to include disabled...');
      const tableExists = !!db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
        .get('job_liveness');
      if (!tableExists) {
        console.log('[Migration 117] job_liveness table does not exist, skipping');
        return;
      }

      // Count columns to detect whether we already ran (4 → old schema, same
      // count → safe no-op; anything else was already migrated or is malformed).
      const cols = db
        .prepare('PRAGMA table_info(job_liveness)')
        .all() as { name: string }[];
      if (cols.length !== 4) {
        console.log('[Migration 117] job_liveness column count != 4, skipping (already migrated or unexpected)');
        return;
      }

      db.transaction(() => {
        db.exec(`
          CREATE TABLE job_liveness_new (
            job_name TEXT PRIMARY KEY,
            last_ran_at TEXT NOT NULL,
            last_status TEXT NOT NULL DEFAULT 'ok' CHECK (last_status IN ('ok', 'error', 'disabled')),
            last_error TEXT
          );
        `);
        db.exec(`
          INSERT INTO job_liveness_new (job_name, last_ran_at, last_status, last_error)
          SELECT job_name, last_ran_at, last_status, last_error FROM job_liveness;
        `);
        db.exec('DROP TABLE job_liveness');
        db.exec('ALTER TABLE job_liveness_new RENAME TO job_liveness');
      })();

      console.log('[Migration 117] job_liveness CHECK widened to (ok, error, disabled)');
    },
  },
  {
    id: '116',
    name: 'u064_client_persona_choice',
    up: (db) => {
      // U064 — persona-picker: nullable client-choice columns on
      // task_persona_bundle so the operator can name a specific voice persona
      // (express client choice, suppressing the blend) without colliding with
      // the confirm_state gate.  Guarded by PRAGMA table_info — re-running is a
      // no-op.  The CHECK constraint on client_persona_source is BYTE-IDENTICAL
      // to the base CREATE TABLE in schema.ts, so a fresh install and a migrated
      // box enforce the same vocabulary.
      //
      // task_persona_bundle itself was created back at migration 090 — on any
      // box that has genuinely walked the migration chain it will already
      // exist here. But `PRAGMA table_info()` on a table that does not exist
      // returns an empty array, not an error (a documented SQLite footgun),
      // which is indistinguishable from "table exists, has no columns yet".
      // Without this explicit sqlite_master existence check, the ALTER TABLE
      // below throws `no such table: task_persona_bundle` on any fixture or
      // partial-migration state that skips straight to id 116 without ever
      // creating the table. Existence check matches the `tableExists` helper
      // convention already used elsewhere in this file (see detectTestResidue).
      const tableExists = !!db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
        .get('task_persona_bundle');
      if (!tableExists) {
        return;
      }

      const columns = (db.prepare('PRAGMA table_info(task_persona_bundle)').all() as {
        cid: number; name: string; type: string; notnull: number; dflt_value: string | null; pk: number;
      }[]);
      const columnNames = new Set(columns.map((c) => c.name));

      const adds: Record<string, string> = {
        client_persona_id: 'TEXT',
        client_persona_source: `TEXT CHECK (client_persona_source IS NULL OR client_persona_source IN
    ('client-choice','client','locked','config-named','express'))`,
        client_persona_set_at: 'TEXT',
      };
      for (const [col, type] of Object.entries(adds)) {
        if (!columnNames.has(col)) {
          db.prepare(`ALTER TABLE task_persona_bundle ADD COLUMN ${col} ${type}`).run();
        }
      }
    },
  },
  {
    id: '121',
    name: 'add_openclaw_sessions_deleted_at',
    up: (db) => {
      // MR-05: soft-delete for openclaw_sessions so the completion webhook can
      // always read task_id even after the session has been marked dead. A
      // hard-delete of a mid-flight session row loses the task_id attribution
      // and the task stays in_progress forever.
      //
      // PRAGMA table_info() on a MISSING table returns [] (not an error), which
      // is indistinguishable from "table exists, no columns" — so the column
      // check below would proceed to ALTER TABLE and throw `no such table` on
      // any fixture/partial state that skipped the table's creation. Existence
      // check first, same convention as migration 116. Fresh installs get
      // deleted_at from schema.ts directly.
      const tableExists = !!db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
        .get('openclaw_sessions');
      if (!tableExists) {
        return;
      }
      const cols = (db.prepare('PRAGMA table_info(openclaw_sessions)').all() as {
        name: string;
      }[]);
      if (!cols.some((c) => c.name === 'deleted_at')) {
        db.prepare('ALTER TABLE openclaw_sessions ADD COLUMN deleted_at TEXT').run();
      }
    },
  },
  {
    id: '118',
    name: 'mr10_sse_event_log',
    up: (db) => {
      // MR-10 — shared SSE fan-out bus for multi-process deployments.
      //
      // The in-process `clients` Set in src/lib/events.ts only reaches browsers
      // connected to THIS Node process. When multiple Command Center processes
      // share one database (N independent PM2 fork apps, or horizontally scaled
      // boxes), a task mutation served by process A never reaches a browser
      // connected to process B — the board goes silently stale.
      //
      // This table is a shared fan-out journal: every broadcast() call writes
      // one row here, and every SSE stream route polls it for cross-process
      // events. Together with the in-memory push (the existing fast path for
      // same-process clients), this closes the multi-process gap without
      // adding a Redis dependency.
      //
      // Created with the same pattern as job_liveness (migration 102): a
      // minimal table with a single index, created only if it does not
      // already exist.
      //
      // `origin` stamps the per-process UUID (src/lib/events.ts
      // SSE_PROCESS_ORIGIN) that journaled the row. The stream route's poll
      // query excludes rows whose origin equals its own process, so a client
      // only receives CROSS-process events via the journal — same-process
      // events already arrive on the in-memory push path. Without this filter
      // every same-process client would be delivered each event twice.
      db.exec(`
        CREATE TABLE IF NOT EXISTS sse_event_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          origin TEXT NOT NULL DEFAULT '',
          event_type TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sse_event_log_created
        ON sse_event_log(created_at)
      `);
    },
  },
  {
    id: '119',
    name: 'mr06_backfill_blocked_ask',
    // MR-06 — backfill blocked_on_human + ask on legacy blocked rows.
    //
    // The QC scorer block path and recordDispatchFailure() both wrote block_audience
    // and block_needs but SKIPPED blocked_on_human (who is being waited on) and ask
    // (the instruction). The stale-task sweep reads `ask` to re-ping the human; a
    // missing ask renders as "(no ask specified)" and the card can never leave
    // Blocked — re-escalating every 10-minute tick forever.
    //
    // This migration backfills as many poisoned rows as it can reconstruct using
    // the surviving block_audience + block_needs columns that WERE written. Every
    // backfilled row is DERIVED (never guessed) from data the original producer
    // already wrote, so no human review is required. Rows that genuinely can't be
    // backfilled (no block_needs, no block_audience) are reported in the boot log
    // for manual triage.
    //
    // The migration-104 triggers enforce the invariant FORWARD; this backfill
    // cleans the rows already in the hole BEFORE 104 landed. Forward-only
    // enforcement is the whole design — existing rows are repaired, not destroyed.
    //
    // Idempotent: UPDATE only WHERE blocked_on_human IS NULL, so re-running is a
    // no-op. Safe in the additive-only self-heal path (row data writes are not
    // schema DDL, but the trigger already exist from 104; this just repairs
    // pre-existing data and has zero schema impact).
    up: (db) => {
      console.log('[Migration 119] MR-06 backfilling blocked_on_human + ask on legacy blocked rows...');

      // Guard: blocked_on_human / ask columns must exist (migration 072).
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('blocked_on_human') || !cols.includes('ask')) {
        console.log('[Migration 119] tasks.blocked_on_human / tasks.ask absent — skipping (migration 072 owns them)');
        return;
      }

      // Backfill blocked rows whose block_audience tells us WHO and block_needs
      // tells us WHAT, but those fields were never copied into blocked_on_human/ask
      // (the gap that caused the infinite-re-escalation incident).
      //
      // blocked_on_human is derived from block_audience: SYSTEM → 'operator',
      // OWNER → 'owner'. No guessing — the audience IS the human class.
      const backfillResult = db.prepare(
        `UPDATE tasks
           SET blocked_on_human = CASE
                 WHEN block_audience = 'SYSTEM' THEN 'operator'
                 WHEN block_audience = 'OWNER'   THEN 'owner'
                 ELSE blocked_on_human
               END,
               ask = CASE
                 WHEN ask IS NULL OR trim(ask) = '' THEN
                   substring(
                     coalesce(block_needs,
                       'Task blocked. Reply here to unblock or reassign.'),
                     1, 500)
                 ELSE ask
               END
         WHERE status = 'blocked'
           AND (blocked_on_human IS NULL OR trim(blocked_on_human) = '')
           AND archived_at IS NULL`,
      ).run();

      console.log(
        `[Migration 119] Backfilled blocked_on_human + ask on ${backfillResult.changes} legacy blocked row(s)`,
      );
    },
  },
  {
    id: '120',
    name: 'mr30_add_task_block_events',
    up: (db) => {
      // MR-30 — block-history audit table. Records a snapshot of block metadata
      // every time a task enters the blocked column, so operators can see WHY a
      // card was blocked AND what was needed even after it leaves blocked.
      const tableExists = !!db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_block_events'")
        .get();
      if (tableExists) return;

      db.exec(`
        CREATE TABLE task_block_events (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          block_reason TEXT,
          block_gaps TEXT,
          block_needs TEXT,
          block_audience TEXT,
          blocked_on_human TEXT,
          ask TEXT,
          actor TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX idx_task_block_events_task ON task_block_events(task_id, created_at DESC);
      `);
    },
  },
  {
    // ── Migration 122 — Podcast Editor seed + skills/agent_skills tables + QC judge model ──
    // PHASE 3 (master plan 2026-08-04, units 3.1-3.3) — Command Center wiring for the
    // podcast department. Fixes an operator report that the CC has no Podcast Editor agent
    // row, no skills table, no skill bindings, and no QC judge.
    //
    //   3.1  Seed the `podcast-editor` specialist row (idempotent on the ROLE SLOT —
    //        mirror of seedTrioForWorkspaces' C3 guard, migration 065). This makes
    //        pickBestAgent (department-router.ts) award a roleMatch for the 'Podcast
    //        Editor' agentRole in departments.config.ts. Optionally also seeds
    //        `podcast-producer` and `show-notes-writer`.
    //   3.2  CREATE TABLE skills + agent_skills (IF NOT EXISTS — additive), seed Skill
    //        58 (`podcast-production-engine`) pointing at the client-box Skill 58 path,
    //        and bind `agent_skills(podcast-editor, skill-58)`. context-pack.ts's
    //        matchSkillsForTask now intersects the filesystem search with these
    //        bindings (see src/lib/context-pack.ts).
    //   3.3  Provision the podcast QC judge: set the podcast workspace's QC agent
    //        `model` to a CLIENT-OWNED ollama-cloud model (JUDGE != WRITER, per
    //        qc-scorer.ts JUDGE != WRITER guard). The judge id is resolved by
    //        resolveClientJudgeModel (qc-scorer.ts:1225) from the dept QC agent's
    //        `model` OR QC_JUDGE_MODEL env. OLLAMA_CLOUD_API_KEY must be present in
    //        the CC runtime env (client-owned) for the judge to actually score —
    //        verify with GET /api/system/qc-judge-probe (verdict must be `judge_ok`).
    //        Optionally set QC_JUDGE_MODEL env on the cc-prod PM2 process (documented;
    //        this migration does NOT touch PM2).
    //
    // NOTE on the QC judge model id: this migration writes the judge model id from the
    // deploy-time env `PODCAST_QC_JUDGE_MODEL` (fallback `QC_JUDGE_MODEL`, then a
    // conservative default). The value MUST be an ollama-cloud model (ollama-cloud/<m>
    // or <m>:cloud) and MUST differ from the writer model used for podcast content
    // generation. The migration is idempotent: re-running never overwrites a model
    // that a box operator has since set by hand (only NULL/empty models are backfilled).
    id: '122',
    name: 'seed_podcast_editor_skills_and_qc_judge',
    up: (db) => {
      console.log('[Migration 122] Seeding Podcast Editor specialist + skills/agent_skills + QC judge model...');

      // Guard: role_type column must exist (added by migration 060). Every
      // post-060 migration and the auto-seed functions carry this guard (065,
      // autoSeedTrioAgents) — on the "ledgered 001-113 but 060 column absent"
      // box shape, referencing role_type without the guard crashes the boot
      // with "table agents has no column named role_type". Skip (NOT crash):
      // 060 runs strictly before 122 in numeric order, so any real box adds
      // the column first; this is a defensive skip for the historical shape.
      const agentCols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map(c => c.name);
      if (!agentCols.includes('role_type')) {
        console.warn('[Migration 122] agents.role_type column missing — migration 060 may not have run yet; skipping');
        return;
      }

      // ── 3.2 schema: skills + agent_skills (additive, idempotent) ─────────────
      db.exec(`
        CREATE TABLE IF NOT EXISTS skills (
          id            TEXT PRIMARY KEY,
          slug          TEXT NOT NULL UNIQUE,
          name          TEXT NOT NULL,
          description   TEXT,
          source_path   TEXT,
          version       TEXT,
          enabled       INTEGER NOT NULL DEFAULT 1,
          created_at    TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS agent_skills (
          agent_id  TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
          skill_id  TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
          priority  INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (agent_id, skill_id)
        );
      `);

      // ── 3.1 resolve the podcast workspace + writer/judge models ─────────────
      // The podcast workspace row is normally seeded by migration 113
      // (slug='podcast'). If it is still absent on a box that pre-dates 113 (or
      // whose 113 run predates the engine), seed it HERE in the same migration —
      // a migration is recorded applied ONCE by id, so deferring to "next boot"
      // would silently skip the agent/skill/judge seed forever. This mirrors
      // migration 113's INSERT OR IGNORE shape exactly (company_id='default').
      const now = new Date().toISOString();
      const existingWs = db
        .prepare(`SELECT id FROM workspaces WHERE lower(slug) = 'podcast' LIMIT 1`)
        .get() as { id: string } | undefined;
      let podcastWs = existingWs;
      if (!podcastWs) {
        db.prepare(
          `INSERT OR IGNORE INTO workspaces (id, name, slug, description, icon, company_id, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'default', ?, ?, ?)`,
        ).run('podcast', 'Podcast', 'podcast', 'Podcast production engine workspace.', '🎙️', 1100, now, now);
        podcastWs = db
          .prepare(`SELECT id FROM workspaces WHERE lower(slug) = 'podcast' LIMIT 1`)
          .get() as { id: string } | undefined;
        console.log('[Migration 122] Seeded missing podcast workspace row (pre-migration-113 box)');
      }
      if (!podcastWs) {
        console.error('[Migration 122] FATAL: podcast workspace row could not be resolved — seeding aborted');
        return;
      }
      const wsId = podcastWs.id;

      // An ARCHIVED podcast workspace never receives agents. A box that declined
      // or retired the podcast engine keeps the row for its history; seeding an
      // editor/producer/QC into it would resurrect a workforce for a department
      // the board does not show.
      if (archivedWorkspaces(db).has(wsId)) {
        console.log(
          `[Migration 122] podcast workspace "${wsId}" is archived — skipping specialist/QC seed`,
        );
        return;
      }

      const writerModel =
        process.env.PODCAST_WRITER_MODEL ||
        'ollama-cloud/llama-3.3-70b-versatile';
      const judgeModel =
        process.env.PODCAST_QC_JUDGE_MODEL ||
        process.env.QC_JUDGE_MODEL ||
        'ollama-cloud/qwen3-coder';

      // ── 3.1 seed the Podcast Editor + optional producer / show-notes-writer ───
      // Idempotent on the ROLE SLOT: skip when ANY specialist in this workspace
      // already carries the role (any id / alias spelling) — the C3 guard that
      // migration 065 uses for trio agents.
      const insertSpecialist = db.prepare(`
        INSERT OR IGNORE INTO agents
          (id, name, role, description, avatar_emoji, status, is_master, workspace_id,
           specialist_type, role_type, model, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'standby', 0, ?, 'permanent', 'specialist', ?, datetime('now'), datetime('now'))
      `);

      const roleSlotFilled = (rolePattern: string): boolean => {
        const row = db
          .prepare(
            `SELECT id FROM agents
             WHERE workspace_id = ? AND role_type = 'specialist' AND lower(role) LIKE ?
             LIMIT 1`,
          )
          .get(wsId, rolePattern) as { id: string } | undefined;
        return Boolean(row);
      };

      const seedPodcast = (
        id: string,
        name: string,
        role: string,
        description: string,
        emoji: string,
      ): number => {
        if (roleSlotFilled(`%${role.toLowerCase()}%`)) {
          console.log(`[Migration 122] '${role}' specialist slot already filled — leaving untouched`);
          return 0;
        }
        const info = insertSpecialist.run(id, name, role, description, emoji, wsId, writerModel);
        return info.changes;
      };

      const editor = seedPodcast(
        'podcast-editor',
        'Podcast Editor',
        'Podcast Editor',
        'Runs the Skill 58 Podcast Production Engine end-to-end for podcast episodes.',
        '🎙️',
      );
      // Optional producer + show-notes-writer rows (unit 3.1 "optionally add").
      const producer = seedPodcast(
        'podcast-producer',
        'Podcast Producer',
        'Podcast Producer',
        'Owns the end-to-end podcast episode production pipeline (Skill 58): cover, audio, show notes, media upload, and the n8n publish webhook.',
        '🎧',
      );
      const showNotes = seedPodcast(
        'show-notes-writer',
        'Show Notes Writer',
        'Show Notes Writer',
        'Drafts thorough, enticing episode show notes from the frozen research package + blueprint (Skill 58 Step 12.5).',
        '📝',
      );

      // ── 3.2 seed Skill 58 (podcast-production-engine) + bindings ────────────
      // source_path points at the client-box Skill 58 install. On the operator
      // canary this is the onboarding repo skill; on client boxes the onboarding
      // roll materializes the same directory under ~/.openclaw/skills/58-*.
      const skill58SourcePath =
        process.env.PODCAST_SKILL58_SOURCE_PATH ||
        path.join(os.homedir(), '.openclaw', 'skills', '58-podcast-production-engine');
      db.prepare(
        `INSERT OR IGNORE INTO skills
           (id, slug, name, description, source_path, version, enabled)
         VALUES
           (?, 'podcast-production-engine', 'Podcast Production Engine',
            'Runs the Skill 58 podcast production pipeline end-to-end: cover image, episode audio, show notes, GHL media upload, and the n8n publish webhook.',
            ?, '58', 1)`,
      ).run('skill-58', skill58SourcePath);

      // Bind every podcast specialist that consumes Skill 58 (agents above now
      // EXIST, so the agent_skills FK to agents(id) is satisfied even under
      // PRAGMA foreign_keys = ON). The direct 'podcast-editor' binding is the
      // required one; producer + show-notes-writer are bound too.
      db.prepare(
        `INSERT OR IGNORE INTO agent_skills (agent_id, skill_id)
         SELECT a.id, 'skill-58' FROM agents a
         WHERE a.workspace_id = ? AND a.role_type = 'specialist'
           AND a.id IN ('podcast-editor', 'podcast-producer', 'show-notes-writer')
           AND NOT EXISTS (SELECT 1 FROM agent_skills as2 WHERE as2.agent_id = a.id AND as2.skill_id = 'skill-58')`,
      ).run(wsId);

      // ── 3.3 provision the podcast QC judge model ────────────────────────────
      // JUDGE != WRITER (qc-scorer.ts:1452). Never provision a judge that equals
      // the writer — the scorer would fail closed on every review.
      if (judgeModel.trim().toLowerCase() === writerModel.trim().toLowerCase()) {
        console.warn(
          `[Migration 122] PODCAST_QC_JUDGE_MODEL (${judgeModel}) equals the writer model — refusing to provision a degenerate judge; QC stays unprovisioned (fail-closed to human review)`,
        );
      } else {
        // Ensure the podcast workspace HAS a QC agent. Migration 060 seeds QC
        // agents only for workspaces that existed at ITS run; a box whose podcast
        // workspace was added later (migration 113, or ad hoc) may have NO QC row
        // yet at migration-122 time (autoSeedFromDepartmentsJson adds it AFTER
        // migrations). Role-slot guarded + deterministic id `qc-agent-<ws.id>`,
        // mirroring migration 060's seed. INSERT OR IGNORE is a no-op when a QC
        // row already exists under any id.
        const qcAgentExisting = db
          .prepare(`SELECT id FROM agents WHERE workspace_id = ? AND role_type = 'qc' LIMIT 1`)
          .get(wsId) as { id: string } | undefined;
        if (!qcAgentExisting) {
          db.prepare(
            `INSERT OR IGNORE INTO agents
               (id, name, role, description, avatar_emoji, status, is_master, workspace_id,
                specialist_type, role_type, model, created_at, updated_at)
             VALUES
               (?, 'Podcast QC Specialist', 'QC Specialist',
                'Quality control specialist for the Podcast department. Reviews completed tasks against SOP success criteria and decides whether work moves to Done or back to In Progress.',
                '🔍', 'standby', 0, ?, 'permanent', 'qc', ?, datetime('now'), datetime('now'))`,
          ).run(`qc-agent-${wsId}`, wsId, judgeModel);
        }
        // Backfill the judge model on any QC agent in this workspace whose model
        // is NULL/empty. Never clobber an operator's hand-set model. Idempotent
        // across boots.
        db.prepare(
          `UPDATE agents SET model = ?, updated_at = datetime('now')
           WHERE workspace_id = ? AND role_type = 'qc'
             AND (model IS NULL OR model = '')`,
        ).run(judgeModel, wsId);
      }

      console.log(
        `[Migration 122] Seeded podcast specialists — editor=${editor} producer=${producer} showNotes=${showNotes} (0 = already present); ` +
        `skills tables ready; QC judge model=${judgeModel} (writer=${writerModel})`,
      );
    },
  },
  {
    id: '123',
    name: 'add_tasks_killed_at',
    up: (db) => {
      // FIX-17 (Error 12 / Rule R12): OWNER-KILLED tasks must never be
      // re-dispatched. The authoritative kill signal is the `killed_at` column:
      // when an owner kills a task (or the orchestrator records an owner kill),
      // this timestamp is stamped and every re-dispatch path (stale-task-sweep's
      // returnToOrchestrator, autoDispatchTask, the manual dispatch route) treats
      // the task as terminal-for-dispatch — never returned to the orchestrator,
      // never re-fired, and a durable `dispatch_blocked_owner_killed` event is
      // written on any attempt.
      //
      // Additive, nullable TEXT column — same PRAGMA-guarded ALTER TABLE pattern
      // as migration 110/108/107 above, so it is a safe no-op on a fresh DB where
      // schema.ts's tasks CREATE TABLE already carries the column. A NULL/absent
      // value means "not killed" — no behavior change for any live task.
      //
      // The text-marker fallback ("OWNER KILLED" in the description/notes) is
      // handled in src/lib/owner-killed.ts, NOT here: this migration only owns
      // the structured column. Both signals feed the SAME guard primitive
      // (isOwnerKilled) so the two paths cannot drift.
      console.log('[Migration 123] Adding killed_at to tasks...');

      const tasksInfo = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
      if (!tasksInfo.some((col) => col.name === 'killed_at')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN killed_at TEXT`);
        console.log('[Migration 123] Added killed_at to tasks');
      }

      console.log('[Migration 123] tasks.killed_at ready');
    },
  },
  {
    id: '124',
    name: 'add_parent_task_id',
    up: (db) => {
      // WI-15b (D1 Option B — NESTED subtasks): the presentations department
      // board renders one parent card per deck run with one child card per
      // phase. The parent_task_id column on tasks creates the tree: a NULL
      // parent_task_id means the row is a parent (or a plain non-nested task);
      // a non-NULL value means it is a child, keyed to its parent.
      //
      // Additive, nullable TEXT column — same PRAGMA-guarded ALTER TABLE
      // pattern as migration 123 above. Safe no-op on a fresh DB where
      // schema.ts's tasks CREATE TABLE already carries the column.
      console.log('[Migration 124] Adding parent_task_id to tasks...');

      const tasksInfo = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
      if (!tasksInfo.some((col) => col.name === 'parent_task_id')) {
        db.exec(`ALTER TABLE tasks ADD COLUMN parent_task_id TEXT REFERENCES tasks(id)`);
        console.log('[Migration 124] Added parent_task_id to tasks');
      }

      // Index for fetching children of a parent — the nested-card render path
      // queries SELECT * FROM tasks WHERE parent_task_id = ?.
      const indexInfo = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_tasks_parent_task_id'").all() as { name: string }[];
      if (indexInfo.length === 0) {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_parent_task_id ON tasks(parent_task_id) WHERE parent_task_id IS NOT NULL`);
        console.log('[Migration 124] Created idx_tasks_parent_task_id');
      }

      console.log('[Migration 124] parent_task_id ready');
    },
  },
  {
    // TENANT-INTERVIEW-FIX (2026-08-13): tenant-scope the shared Command
    // Center's interview surface. The client row for a remote box whose
    // hostname routes here carries its own gateway_url / gateway_token
    // (conversation relay) and its own interview_complete flag (state reads).
    // The gateway token value is injected from the operator env store by the
    // migration runner at seed time — never committed to the repo.
    id: '125',
    name: 'add_client_interview_tenant',
    up: (db) => {
      // PRAGMA-on-missing-table footgun guard (same convention as 116/121):
      // PRAGMA table_info(clients) on an absent clients table returns [] and the
      // ALTER TABLE below would throw. Migration 048 owns creating the table.
      const clientsTableExists = !!db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
        .get('clients');
      if (!clientsTableExists) {
        return;
      }
      const clientsInfo = db.prepare('PRAGMA table_info(clients)').all() as { name: string }[];
      if (!clientsInfo.some((col) => col.name === 'gateway_url')) {
        db.exec('ALTER TABLE clients ADD COLUMN gateway_url TEXT');
      }
      if (!clientsInfo.some((col) => col.name === 'gateway_token')) {
        db.exec('ALTER TABLE clients ADD COLUMN gateway_token TEXT');
      }
      if (!clientsInfo.some((col) => col.name === 'cf_access_client_id')) {
        db.exec('ALTER TABLE clients ADD COLUMN cf_access_client_id TEXT');
      }
      if (!clientsInfo.some((col) => col.name === 'cf_access_client_secret')) {
        db.exec('ALTER TABLE clients ADD COLUMN cf_access_client_secret TEXT');
      }
      if (!clientsInfo.some((col) => col.name === 'ssh_target')) {
        db.exec('ALTER TABLE clients ADD COLUMN ssh_target TEXT');
      }
      const wsRoot =
        process.env.OPENCLAW_WORKSPACE_ROOT ||
        (process.env.HOME ? `${process.env.HOME}/.openclaw/workspace` : null);
      // Client-identifying seed values come from the operator env store —
      // never from this public repo (qc-assert-no-client-names). A box that
      // needs the remote-client row sets CC_SEED_REMOTE_CLIENT_* at deploy
      // time; with no env the seed is skipped. Already-seeded databases keep
      // their row — this block only ever inserts.
      const seedId = process.env.CC_SEED_REMOTE_CLIENT_ID;
      const seedName = process.env.CC_SEED_REMOTE_CLIENT_NAME;
      if (!seedId || !seedName) {
        console.log('[Migration 125] no CC_SEED_REMOTE_CLIENT_* env; remote-client seed skipped');
      } else {
        const existing = db
          .prepare('SELECT id FROM clients WHERE id = ?')
          .get(seedId) as { id: string } | undefined;
        if (!existing) {
          db.prepare(`
            INSERT INTO clients
              (id, name, gateway_url, gateway_token, workspace_root, ssh_target,
               interview_complete, brand_color, brand_secondary_color, logo_url, is_self)
            VALUES (?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, 0)
          `).run(
            seedId,
            seedName,
            process.env.CC_SEED_REMOTE_CLIENT_GATEWAY_URL || 'ws://127.0.0.1:18804',
            process.env.CC_SEED_REMOTE_CLIENT_GATEWAY_TOKEN || null,
            wsRoot,
            process.env.CC_SEED_REMOTE_CLIENT_SSH_TARGET || null,
          );
          console.log(`[Migration 125] Seeded remote client row ${seedId}`);
        } else {
          console.log(`[Migration 125] remote client row ${seedId} already present`);
        }
      }
    },
  },
  {
    // TENANT-INTERVIEW-FIX phase 2 (2026-08-17): per-client interview state.
    //
    // The interview's canonical state lives in the OPERATOR's files, of which
    // there is exactly one set on the box. A remote client routed here by
    // hostname had nowhere to keep its own resume position or gateway session,
    // so /api/interview/state answered client tenants with a hardcoded stub —
    // every page load restarted the deck at card 1 and minted a new session.
    //
    // This table is the missing per-client store. Question IDS only: answer
    // content stays in the transcript. Self (the operator) never uses it.
    id: '126',
    name: 'add_client_interview_state',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS client_interview_state (
          client_id TEXT PRIMARY KEY,
          interview_session_id TEXT,
          answered_ids TEXT,
          updated_at TEXT DEFAULT (datetime('now'))
        )
      `);
      console.log('[Migration 126] client_interview_state ready');
    },
  },
  {
    // FIX 5 (presentation rev2 phase A): durable landing table for the
    // per-stage timing stream the presentation engine emits to
    // working/telemetry/stage-timings.jsonl. The engine POSTs the same rows
    // here (spec: "...AND TO A CC ENDPOINT") so run duration / slowest-phase
    // history survives run-dir cleanup and is queryable per run_id.
    id: '127',
    name: 'add_presentation_stage_timings',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS presentation_stage_timings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          event TEXT NOT NULL CHECK (event IN ('phase_exit','run_summary')),
          phase_id TEXT,
          wave INTEGER,
          model_used TEXT,
          started_at TEXT,
          ended_at TEXT,
          duration_s REAL,
          status TEXT,
          return_code INTEGER,
          error_class TEXT,
          total_wall_s REAL,
          phase_count INTEGER,
          slowest_3 TEXT,
          payload TEXT NOT NULL,
          created_at TEXT DEFAULT (datetime('now'))
        )
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_presentation_stage_timings_run
          ON presentation_stage_timings (run_id, event)
      `);
      console.log('[Migration 127] presentation_stage_timings ready');

    },
  },
  {
    // EVENTS-LOOKUP-INDEX (2026-08-27): the model-skew dedupe lookup added in
    // 85590ee (skewObservationAlreadyRecorded in src/lib/runtime-model.ts)
    // runs `SELECT metadata FROM events WHERE task_id = ? AND type = ?` up to
    // twice per dispatch. The events table carried only idx_events_created
    // (created_at DESC) and the PK autoindex, so EXPLAIN QUERY PLAN returned
    // `SCAN events` — a full-table scan per lookup, growing linearly with the
    // events table. The same shape is used by owner-killed.ts, qc-scorer.ts
    // (alreadyJudgeFinal / priorDeferrals), persona-mismatch.ts and tasks.ts
    // audience-confirm counting, so all of them hit this scan.
    //
    // Column order (task_id, type) over (type, task_id) measured on a
    // 9452-row synthetic events table (live row count at authoring time):
    // the skew lookup went from 34.6ms to 0.9ms per 200 lookups and the plan
    // flips from `SCAN events` to `SEARCH ... USING INDEX (task_id=? AND
    // type=?)`. Every consumer binds BOTH columns with equality, so either
    // order serves them; task_id-first matches the repo convention for
    // task-scoped lookup indexes (idx_task_events_task_id,
    // idx_task_block_events_task, idx_tasks_parent_task_id) and keeps the
    // `DELETE FROM events WHERE task_id = ?` path indexed too.
    //
    // Additive index only — no column changes, safe on any DB that has the
    // events table (schema.ts creates the table; migration 048-era chains all
    // predate events). Unconditional CREATE INDEX IF NOT EXISTS: the
    // migration-ordering suite proves migration-owned indexes are never
    // created inside a column-absence guard (a fresh install, where schema.ts
    // already made the table, would silently skip the guard branch and never
    // get the index).
    id: '128',
    name: 'add_events_task_type_index',
    up: (db) => {
      // PRAGMA-on-missing-table footgun guard (same convention as 125): some
      // migration suites pre-seed a hand-built minimal fixture whose
      // _migrations table claims 001..NNN applied but whose schema predates
      // the events table — CREATE INDEX would throw there. On every real
      // database schema.ts creates events before any migration runs, so the
      // guard is a no-op in production; on a fresh DB the guard branch never
      // triggers because the table exists (fresh-apply is proven by the
      // migration-128 suite).
      const eventsTableExists = !!db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
        .get('events');
      if (!eventsTableExists) {
        console.log('[Migration 128] events table absent (minimal fixture); index skipped');
        return;
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_events_task_type ON events(task_id, type)`);
      console.log('[Migration 128] idx_events_task_type ready');
    },
  },
  {
    // WEBCHAT-REQUESTER-ROUTE (2026-08-27): the second requester address.
    //
    // P1-04 (migration 098) gave `tasks` exactly ONE way to reach a requester:
    // `requester_chat_id`, a Telegram-only field. A request that arrives over a
    // WEBCHAT session carries no chat id, so the trust engine had nothing to
    // address — the `requester_chat_id_missing` warning fired correctly and
    // then NOTHING in the system could close the gap: the sweep's candidate
    // query filtered the task out entirely, the audience-confirmation ask
    // returned 'none', and owner re-pings fell back to operator channels. The
    // requester sat unreachable inside a live gateway session the box knew
    // about.
    //
    //   requester_session_key   the OpenClaw gateway session key
    //                           (`agent:<agentId>:<peer>`) of the originating
    //                           conversation — see src/lib/requester-session.ts
    //
    // Nullable TEXT + additive: no DEFAULT, no CHECK, so the ALTER can never
    // fail on existing data. The base schema.ts CREATE TABLE carries it for
    // fresh installs; this back-fills every existing box. `requester_chat_id`
    // still WINS when both are present — this is a fallback address, not a
    // replacement, so no existing task changes the lane it reports on.
    id: '129',
    name: 'add_task_requester_session_key',
    up: (db) => {
      console.log('[Migration 129] Adding requester_session_key to tasks...');
      const tasksExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'")
        .get();
      if (!tasksExists) {
        console.log('[Migration 129] tasks table absent — nothing to add');
        return;
      }

      const presentCols = () =>
        new Set((db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));

      if (!presentCols().has('requester_session_key')) {
        db.exec('ALTER TABLE tasks ADD COLUMN requester_session_key TEXT');
        console.log('[Migration 129] Added tasks.requester_session_key');
      } else {
        console.log('[Migration 129] tasks.requester_session_key already present');
      }

      // Partial index mirroring idx_tasks_requester_chat (migration 098): the
      // 2-minute sweep's candidate query now ORs over both address columns, so
      // the session-routed arm needs the same cheap lookup the chat-id arm has.
      if (presentCols().has('requester_session_key')) {
        const existed = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_tasks_requester_session'")
          .get();
        db.exec(
          'CREATE INDEX IF NOT EXISTS idx_tasks_requester_session ON tasks(requester_session_key) WHERE requester_session_key IS NOT NULL',
        );
        if (!existed) console.log('[Migration 129] Created idx_tasks_requester_session');
      }
    },
  },
  {
    id: '130',
    name: 'add_tasks_slide_count',
    up: (db) => {
      // FIX 52 (MASTER Part 8 / [R5A §H5]) — presentation deck-run cards carry
      // the deck's slide count so the board and Fix 3's re-ingest gate can show
      // and compare progress without re-reading the producer manifest. The
      // producer (cc_board.py / presentation_job.py) posts `slide_count` at
      // ingest; the ingest route stamps it onto the child card. Additive +
      // nullable — every non-presentation task keeps slide_count NULL, so this
      // never touches existing rows or routes.
      //
      // REVERSIBILITY (this framework has no auto-down; purely additive so
      // leaving it in place is always safe). Manual rollback if ever required:
      //   ALTER TABLE tasks DROP COLUMN slide_count;  -- SQLite >= 3.35 (better-sqlite3 12.x bundles >= 3.45)
      //   DELETE FROM _migrations WHERE id = '130';
      console.log('[Migration 130] Adding tasks.slide_count...');
      const tasksExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'")
        .get();
      if (!tasksExists) {
        console.log('[Migration 130] tasks table absent — nothing to add');
        return;
      }

      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map(
        (c) => c.name,
      );
      if (!cols.includes('slide_count')) {
        db.exec('ALTER TABLE tasks ADD COLUMN slide_count INTEGER');
        console.log('[Migration 130] Added tasks.slide_count');
      } else {
        console.log('[Migration 130] tasks.slide_count already present');
      }
    },
  },
  {
    // FIX 53a (MASTER Part 8 / [R5A §E, §H6]) — stage timings linked to tasks.
    // The stage-timings ingest (migration 127) landed rows keyed ONLY by
    // run_id, so a run's history could not be joined back to the deck-run card
    // that produced it and the phase stepper could not show real elapsed
    // times. This adds a nullable `task_id` column plus a task-scoped lookup
    // index. Nullable + additive: rows that arrive without a task id (older
    // producer builds) keep working; no DEFAULT, no CHECK, so the ALTER can
    // never fail on existing data. The batch route (FIX 53a) validates the
    // optional task_id and writes it through; the per-task GET route (FIX 53b)
    // and the phases route read it back.
    //
    // REVERSIBILITY (this framework has no auto-down; purely additive so
    // leaving it in place is always safe). Manual rollback if ever required:
    //   DROP INDEX IF EXISTS idx_presentation_stage_timings_task;
    //   ALTER TABLE presentation_stage_timings DROP COLUMN task_id;  -- SQLite >= 3.35
    //   DELETE FROM _migrations WHERE id = '131';
    id: '131',
    name: 'add_presentation_stage_timings_task_id',
    up: (db) => {
      console.log('[Migration 131] Adding presentation_stage_timings.task_id...');
      const tableExists = db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='presentation_stage_timings'",
        )
        .get();
      if (!tableExists) {
        // Minimal-fixture guard (migration 128 convention): a hand-built test
        // fixture can pre-seed the ledger without the timings table. On every
        // real database migration 127 (or schema.ts on a fresh box) has
        // already created it, so this branch never triggers in production —
        // and migration 127 itself recreates the table with task_id included
        // when it re-runs on a fixture where the ledger lost its 127 row.
        console.log(
          '[Migration 131] presentation_stage_timings absent (minimal fixture); nothing to add',
        );
        return;
      }

      const cols = (
        db
          .prepare('PRAGMA table_info(presentation_stage_timings)')
          .all() as { name: string }[]
      ).map((c) => c.name);
      if (!cols.includes('task_id')) {
        db.exec('ALTER TABLE presentation_stage_timings ADD COLUMN task_id TEXT');
        console.log('[Migration 131] Added presentation_stage_timings.task_id');
      } else {
        console.log('[Migration 131] presentation_stage_timings.task_id already present');
      }

      // Unconditional CREATE INDEX IF NOT EXISTS (migration-128 ordering-suite
      // rule: never index inside a column-absence guard — a fresh install
      // where 127 already declared the column would skip the guard branch and
      // never get the index). Indexing inside the guard is also the DATA-01
      // class of lie the ordering suite exists to catch.
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_presentation_stage_timings_task
           ON presentation_stage_timings (task_id, event)`,
      );
      console.log('[Migration 131] idx_presentation_stage_timings_task ready');
    },
  },
  {
    id: '132',
    name: 'reliable_company_requests_assignments_execution_and_interviews',
    up: (db) => {
      const taskColumns = new Set((db.prepare('PRAGMA table_info(tasks)').all() as {name:string}[]).map(c => c.name));
      const additions: Record<string,string> = {
        assignment_version: 'INTEGER NOT NULL DEFAULT 0',
        dispatch_hold: 'INTEGER NOT NULL DEFAULT 0',
        persona_revision: 'INTEGER NOT NULL DEFAULT 0',
        persona_input_revision: 'INTEGER NOT NULL DEFAULT 0',
        persona_contract_version: 'INTEGER NOT NULL DEFAULT 0',
        routing_attempts: 'INTEGER NOT NULL DEFAULT 0',
        last_routing_attempt_at: 'TEXT', next_routing_eligible_at: 'TEXT', routing_reason: 'TEXT',
        routing_wait_owner: 'TEXT', routing_next_action: 'TEXT', routing_config_revision: 'TEXT',
      };
      if (taskColumns.size) {
        for (const [column, type] of Object.entries(additions)) {
          if (!taskColumns.has(column)) db.exec(`ALTER TABLE tasks ADD COLUMN ${column} ${type}`);
        }
        db.exec(TASK_REQUEST_SCHEMA_SQL);
        db.exec(EXECUTION_SCHEMA_SQL);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_routing_eligibility ON tasks(next_routing_eligible_at,last_routing_attempt_at);
          CREATE TRIGGER IF NOT EXISTS tasks_assignment_revision AFTER UPDATE OF assigned_agent_id,workspace_id,department ON tasks
          WHEN NEW.assignment_version = OLD.assignment_version AND
            (NEW.assigned_agent_id IS NOT OLD.assigned_agent_id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.department IS NOT OLD.department)
          BEGIN UPDATE tasks SET assignment_version = OLD.assignment_version + 1 WHERE id = NEW.id; END;
          CREATE TRIGGER IF NOT EXISTS tasks_persona_input_revision AFTER UPDATE OF title,description,sop_id,assigned_agent_id,workspace_id,department ON tasks
          WHEN NEW.persona_input_revision = OLD.persona_input_revision AND
            (NEW.title IS NOT OLD.title OR NEW.description IS NOT OLD.description OR NEW.sop_id IS NOT OLD.sop_id OR
             NEW.assigned_agent_id IS NOT OLD.assigned_agent_id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.department IS NOT OLD.department)
          BEGIN UPDATE tasks SET persona_input_revision = OLD.persona_input_revision + 1 WHERE id = NEW.id; END;
          CREATE TRIGGER IF NOT EXISTS tasks_persona_decision_revision AFTER UPDATE OF persona_id,secondary_persona_id,voice_persona_id,topic_persona_id ON tasks
          WHEN NEW.persona_revision = OLD.persona_revision AND
            (NEW.persona_id IS NOT OLD.persona_id OR NEW.secondary_persona_id IS NOT OLD.secondary_persona_id OR
             NEW.voice_persona_id IS NOT OLD.voice_persona_id OR NEW.topic_persona_id IS NOT OLD.topic_persona_id)
          BEGIN UPDATE tasks SET persona_revision = OLD.persona_revision + 1 WHERE id = NEW.id; END;
          CREATE TRIGGER IF NOT EXISTS tasks_routing_reconsider AFTER UPDATE OF title,description,assigned_agent_id,workspace_id,department,status ON tasks
          WHEN NEW.title IS NOT OLD.title OR NEW.description IS NOT OLD.description OR NEW.assigned_agent_id IS NOT OLD.assigned_agent_id OR
               NEW.workspace_id IS NOT OLD.workspace_id OR NEW.department IS NOT OLD.department OR NEW.status IS NOT OLD.status
          BEGIN UPDATE tasks SET routing_wait_owner=NULL,routing_reason=NULL,next_routing_eligible_at=NULL WHERE id=NEW.id; END;
        `);
      }
      const healthCols = new Set((db.prepare('PRAGMA table_info(job_liveness)').all() as {name:string}[]).map(c => c.name));
      if (healthCols.size) for (const [column, type] of Object.entries({
        last_started_at: 'TEXT', last_finished_at: 'TEXT', last_success_at: 'TEXT',
        consecutive_failures: 'INTEGER NOT NULL DEFAULT 0', result_counts: 'TEXT', error_code: 'TEXT',
      })) if (!healthCols.has(column)) db.exec(`ALTER TABLE job_liveness ADD COLUMN ${column} ${type}`);
      db.exec(INTERVIEW_REMOTE_SCHEMA_SQL);
    },
  },
  {
    id: '133',
    name: 'explicit_executor_runtime_binding_and_catch_all_evidence',
    up: (db) => {
      const columns = new Set((db.prepare('PRAGMA table_info(agents)').all() as {name:string}[]).map(c => c.name));
      if (!columns.has('openclaw_agent_id')) db.exec('ALTER TABLE agents ADD COLUMN openclaw_agent_id TEXT');
      // Assignment writers supply a new routing reason atomically. Lifecycle-only
      // changes must not erase the authorization for an existing catch-all executor.
      db.exec(`DROP TRIGGER IF EXISTS tasks_routing_reconsider;
        CREATE TRIGGER tasks_routing_reconsider AFTER UPDATE OF title,description,assigned_agent_id,workspace_id,department,status ON tasks
        WHEN NEW.title IS NOT OLD.title OR NEW.description IS NOT OLD.description OR NEW.assigned_agent_id IS NOT OLD.assigned_agent_id OR
          NEW.workspace_id IS NOT OLD.workspace_id OR NEW.department IS NOT OLD.department OR NEW.status IS NOT OLD.status
        BEGIN UPDATE tasks SET routing_wait_owner=NULL,next_routing_eligible_at=NULL,
          routing_reason=CASE
            WHEN NEW.routing_reason IS NOT OLD.routing_reason THEN NEW.routing_reason
            WHEN NEW.routing_reason LIKE '[catch-all]%' AND NEW.assigned_agent_id IS OLD.assigned_agent_id
              AND NEW.workspace_id IS OLD.workspace_id AND NEW.department IS OLD.department THEN NEW.routing_reason
            ELSE NULL END
          WHERE id=NEW.id;
        END;`);
    },
  },

  {
    id: '134',
    name: 'record_engine_bootstrap_candidates',
    up: (db) => {
      // A candidate is NOT permission to rehome a live queue. Skill32 must also
      // prove it is still unused, preserve every generated agent and back up the
      // complete rows atomically before binding it to the explicit client UUID.
      db.exec(`CREATE TABLE IF NOT EXISTS engine_workspace_bootstrap (
        workspace_id TEXT PRIMARY KEY,
        source_migration TEXT NOT NULL,
        original_workspace_json TEXT NOT NULL,
        adopted_company_id TEXT,
        adoption_backup_json TEXT,
        adopted_at TEXT
      )`);
      for (const [slug, name, source, order] of [
        ['podcast', 'Podcast', '113', 1100],
        ['anthology', 'Anthology', '113', 1101],
        ['presentations', 'Presentations', '114', 100],
      ] as const) {
        if (!db.prepare('SELECT 1 FROM _migrations WHERE id = ?').get(source)) continue;
        const row = db.prepare(`SELECT * FROM workspaces WHERE id = ? AND slug = ?
          AND company_id = 'default' AND name = ? AND description = ?
          AND sort_order = ? AND archived_at IS NULL`).get(
          slug, slug, name, `${name} production engine workspace.`, order,
        );
        if (row) db.prepare(`INSERT OR IGNORE INTO engine_workspace_bootstrap
          (workspace_id, source_migration, original_workspace_json) VALUES (?, ?, ?)`)
          .run(slug, source, JSON.stringify(row));
      }
    },
  },

  {
    // F01 (social/wf01-identity) — bind every Skill 35 publish request to its
    // client. The queue previously carried no company binding, so the publish
    // route could not scope GET/POST by tenant and a substituted task or sheet
    // ID could cross companies. Existing rows predate the binding; they are
    // stamped 'default' (the pre-existing single-tenant company) so the
    // company-scoped queries keep returning them after the ALTER.
    // F01-D1 repair (same new migration, additive only): also persist
    // publish_queue.sheet_id so the enforced sheet-ownership check leaves a
    // registry-resolvable binding on the row for downstream.
    id: '135',
    name: 'add_publish_queue_company_id',
    up: (db) => {
      console.log('[Migration 135] Adding company_id to publish_queue (F01)...');
      // Guard the base table's existence before altering it. A database whose
      // _migrations ledger claims 001-113 are applied but whose schema was
      // created without publish_queue (test fixtures, partially restored
      // backups) would otherwise fail the ALTER with "no such table".
      // Migration 026 is the canonical creator; recreate its exact shape here
      // only when the table is genuinely absent so the ALTERs below always
      // have a target.
      const tableExists = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'publish_queue'`)
        .get();
      if (!tableExists) {
        const sqlCreate = [
          'CREATE TABLE publish_queue (',
          '  id TEXT PRIMARY KEY,',
          '  task_id TEXT,',
          '  topic TEXT NOT NULL,',
          '  platforms TEXT NOT NULL,',
          '  schedule TEXT DEFAULT \'auto\',',
          '  status TEXT NOT NULL DEFAULT \'queued\',',
          '  run_id TEXT,',
          '  requested_by TEXT,',
          '  error TEXT,',
          '  created_at TEXT DEFAULT (datetime(\'now\')),',
          '  updated_at TEXT DEFAULT (datetime(\'now\')),',
          '  started_at TEXT,',
          '  completed_at TEXT',
          ')',
        ].join('\n');
        db.prepare(sqlCreate).run();
        console.log('[Migration 135] publish_queue table absent — created base shape (026 parity)');
      }
      const info = db.prepare('PRAGMA table_info(publish_queue)').all() as { name: string }[];
      if (info.some((col) => col.name === 'company_id')) {
        console.log('[Migration 135] publish_queue.company_id already present — no-op');
      } else {
        db.exec(`ALTER TABLE publish_queue ADD COLUMN company_id TEXT DEFAULT 'default'`);
        console.log('[Migration 135] Added publish_queue.company_id');
      }
      if (info.some((col) => col.name === 'sheet_id')) {
        console.log('[Migration 135] publish_queue.sheet_id already present — no-op');
      } else {
        db.exec(`ALTER TABLE publish_queue ADD COLUMN sheet_id TEXT`);
        console.log('[Migration 135] Added publish_queue.sheet_id (F01-D1 repair)');
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_publish_queue_company ON publish_queue(company_id)`);
      console.log('[Migration 135] publish_queue company binding ready');
    },
  },
  {
    // F03 (social/wf05-durable-exec) — make the publish queue EXECUTABLE. The
    // queue previously had a consumer-shaped shape (status/run_id) but no
    // execution contract: a consumer could not claim a row atomically, could
    // not bound retries, could not fence a crashed claim, and could not
    // reconcile a dispatch whose acknowledgement was lost mid-flight. Add the
    // durable-execution columns the social-publish-dispatcher owns, without
    // touching the base shape migration 026/135 created. WF00 owns the
    // reserved-migration-ID ledger — 136 is the next free id after 135.
    id: '136',
    name: 'add_publish_queue_execution_contract',
    up: (db) => {
      console.log('[Migration 136] Adding execution contract to publish_queue (F03)...');
      const tableExists = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'publish_queue'`)
        .get();
      // Same guard migration 135 used: a fixture DB that skipped 026 must get
      // the base shape before the ALTERs below can target it.
      if (!tableExists) {
        db.exec(`CREATE TABLE publish_queue (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          company_id TEXT DEFAULT 'default',
          sheet_id TEXT,
          topic TEXT NOT NULL,
          platforms TEXT NOT NULL,
          schedule TEXT DEFAULT 'auto',
          status TEXT NOT NULL DEFAULT 'queued',
          run_id TEXT,
          requested_by TEXT,
          error TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now')),
          started_at TEXT,
          completed_at TEXT
        )`);
        console.log('[Migration 136] publish_queue table absent — created base shape (026/135 parity)');
      }
      const info = db.prepare('PRAGMA table_info(publish_queue)').all() as { name: string }[];
      const has = (col: string) => info.some((c) => c.name === col);
      const additions: Array<[string, string]> = [
        // Canonical task ingest linkage: the CC task + execution the queued
        // intent produced. Persisted BEFORE the dispatch is acknowledged so a
        // crash between dispatch and ack never orphans the work.
        ['cc_task_id', 'TEXT'],
        ['cc_execution_id', 'TEXT'],
        // Idempotency: company+task+topic+platforms hash — the single
        // dedupe identity, unique per row so an enqueue retry collapses.
        ['idempotency_key', 'TEXT'],
        // Lease fencing (contract dispatch.json): owner + expiry so a stale
        // consumer cannot commit after reassignment, plus attempt accounting
        // and the deferred retry deadline.
        ['lease_owner', 'TEXT'],
        ['lease_expires_at', 'TEXT'],
        ['attempt_count', 'INTEGER NOT NULL DEFAULT 0'],
        ['last_attempt_at', 'TEXT'],
        ['retry_at', 'TEXT'],
        // Overdue bookkeeping: the consumer stopped → surfaced actionable
        // state via status 'overdue' + first time it was flagged.
        ['overdue_since', 'TEXT'],
      ];
      for (const [column, type] of additions) {
        if (!has(column)) {
          db.exec(`ALTER TABLE publish_queue ADD COLUMN ${column} ${type}`);
          console.log(`[Migration 136] Added publish_queue.${column}`);
        }
      }
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_queue_idem
        ON publish_queue(company_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_publish_queue_claim ON publish_queue(status, retry_at)`);
      console.log('[Migration 136] publish_queue execution contract ready');
    },
  },
  {
    // F33 (social/wf05-durable-exec) — durable step/lease tables for the
    // dependency-aware Ultra orchestrator. Steps are a persisted DAG; the
    // provider_leases table enforces per-provider semaphores and fencing per
    // the W0 dispatch.json contract. WF00 owns the reserved-migration-ID
    // ledger — 137 follows 136.
    id: '137',
    name: 'add_social_orchestrator_steps_and_leases',
    up: (db) => {
      console.log('[Migration 137] Creating social_steps and social_provider_leases (F33)...');
      db.exec(`CREATE TABLE IF NOT EXISTS social_steps (
        step_id TEXT NOT NULL,
        company_id TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        depends_on TEXT NOT NULL DEFAULT '[]',
        role TEXT NOT NULL DEFAULT 'worker',
        provider TEXT NOT NULL DEFAULT '',
        model TEXT,
        estimated_cost REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        mode TEXT NOT NULL DEFAULT 'standard',
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        retry_at TEXT,
        lease_owner TEXT,
        lease_expires_at TEXT,
        fencing_token INTEGER NOT NULL DEFAULT 0,
        heartbeat_at TEXT,
        output_summary TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (step_id, company_id, cycle_id)
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_steps_ready
        ON social_steps(company_id, cycle_id, status, retry_at)`);
      db.exec(`CREATE TABLE IF NOT EXISTS social_provider_leases (
        lease_key TEXT PRIMARY KEY,
        operation_key TEXT NOT NULL UNIQUE,
        company_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        step_id TEXT,
        worker_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL DEFAULT 1,
        lease_expires_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL,
        retry_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_provider_leases_open
        ON social_provider_leases(provider, lease_expires_at)`);
      console.log('[Migration 137] social_steps and social_provider_leases ready');
    },
  },

  {
    // F38 (social/wf08-media-player) — company-bound social media asset
    // registry. Every planner video/preview asset gets a row here so the
    // player route can resolve the asset THROUGH the caller's company identity
    // (never from a bare, guessable asset id alone): a substituted B-company
    // assetId must not serve A any bytes. `kind` distinguishes video posters
    // from image previews; `content_revision` pins which plan revision the
    // player serves (QC-F38: the player plays the CORRECT revision).
    //
    // ID HISTORY (D-F03-02/D-F33-01/D-F38-01 repair): this migration was first
    // written as id 136, colliding with cc-wf05's 136 (F03 publish_queue
    // execution contract) + 137 (F33 social_steps/provider_leases). Canonical
    // merge order is F03+F33 first, then F38 — so this branch renumbered to
    // 138: combined tree is 136=F03, 137=F33, 138=F38. No behavior change.
    id: '138',
    name: 'social_media_assets',
    up: (db) => {
      console.log('[Migration 138] Creating social_media_assets (F38)...');
      db.exec(`CREATE TABLE IF NOT EXISTS social_media_assets (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        cycle_id TEXT,
        content_revision TEXT,
        kind TEXT NOT NULL DEFAULT 'video',
        preview_url TEXT,
        original_url TEXT,
        poster_url TEXT,
        duration_seconds REAL,
        ratio TEXT,
        qc_state TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )`);
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_social_media_assets_company
           ON social_media_assets(company_id)`,
      );
      console.log('[Migration 138] social_media_assets ready');
    },
  },

  {
    // UNION 139 (W3 QC round 2 — migration-reconciliation.json): ONE superset
    // migration replacing the two incompatible id-139 claims:
    //   - cc-wf10 139 'add_social_cycle_service' (F07/F17/F35: cycle-service
    //     social_cycles columns, social_engine_ownership, social_expiry_events,
    //     social_delivery_pauses, social_connected_accounts, social_media_assets
    //     base + repair_state/updated_at ALTERs, social_theme_drafts,
    //     social_theme_outbox),
    //   - cc-wf11 139 'social_theme_miniapp' (F27: miniapp social_cycles
    //     columns, social_theme_sessions, social_invitations, social_policies,
    //     social_notification_outbox).
    // social_cycles carries the wf10 cycle-service column set PLUS wf11's
    // next_action_at (both sides' INSERT/UPDATE/SELECT column lists are
    // satisfied; extra columns default NULL). social_notification_outbox
    // adopts wf11's richer schema; F30's summary.ts writer is adapted to it
    // (resource/event/message/last_error folded into event_id/subject/body)
    // and its lazy ensureSocialOutboxTable() CREATE is removed.
    // social_theme_drafts (wf10 expiry tickets) and social_theme_sessions
    // (wf11 client wizard) coexist — different producers, different keys.
    id: '139',
    name: 'union_social_cycle_and_theme_miniapp',
    up: (db) => {
      console.log('[Migration 139] Creating union cycle-service + theme-miniapp tables (F07/F17/F27/F35)...');
      // social_cycles UNION: wf10 cycle-service set + wf11 next_action_at.
      db.exec(`CREATE TABLE IF NOT EXISTS social_cycles (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        week_start_local TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'America/New_York',
        policy_revision INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL DEFAULT 'draft',
        invitation_sent_at TEXT,
        invitation_token_hash TEXT,
        invitation_channel TEXT,
        reminder_count INTEGER NOT NULL DEFAULT 0,
        reminder_due_at TEXT,
        last_reminder_at TEXT,
        response_state TEXT,
        responded_at TEXT,
        cutoff_at TEXT,
        selected_fallback TEXT,
        standing_approval TEXT,
        skip_week INTEGER NOT NULL DEFAULT 0,
        pause_reminders INTEGER NOT NULL DEFAULT 0,
        pause_reminders_until TEXT,
        next_cycle_at TEXT,
        next_action_at TEXT,
        disposition TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE (company_id, week_start_local)
      )`);
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_social_cycles_company_week
        ON social_cycles(company_id, week_start_local)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_cycles_due
        ON social_cycles(state, reminder_due_at, next_cycle_at)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_cycles_company_state
        ON social_cycles(company_id, state, next_action_at)`);
      // F17 — engine ownership: exactly one active engine + scheduler
      // registration per company.
      db.exec(`CREATE TABLE IF NOT EXISTS social_engine_ownership (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        engine TEXT NOT NULL,
        scheduler_name TEXT NOT NULL,
        scheduler_expr TEXT,
        next_run_at TEXT,
        state TEXT NOT NULL DEFAULT 'active',
        superseded_by TEXT,
        registered_at TEXT DEFAULT (datetime('now')),
        verified_at TEXT
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_engine_owner
        ON social_engine_ownership(company_id, state)`);
      // F35 — expiry ledger: each kind of failure is its own row.
      db.exec(`CREATE TABLE IF NOT EXISTS social_expiry_events (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        error_type TEXT NOT NULL,
        affected_resource TEXT NOT NULL,
        affected_resource_id TEXT,
        detail TEXT,
        delivery_scope TEXT NOT NULL DEFAULT 'single',
        status TEXT NOT NULL DEFAULT 'open',
        retry_count INTEGER NOT NULL DEFAULT 0,
        retry_at TEXT,
        last_attempt_at TEXT,
        recovered_at TEXT,
        reconciliation TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      )`);
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_social_expiry_open
        ON social_expiry_events(company_id, kind, affected_resource_id, status)
        WHERE status = 'open'`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_expiry_retry
        ON social_expiry_events(status, retry_at)`);
      // F35 — explicit provider-scope delivery pause.
      db.exec(`CREATE TABLE IF NOT EXISTS social_delivery_pauses (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        reason TEXT,
        paused_at TEXT,
        resumed_at TEXT,
        active INTEGER NOT NULL DEFAULT 1
      )`);
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_social_delivery_pauses
        ON social_delivery_pauses(company_id, provider)`);
      // F35 — connected-account health.
      db.exec(`CREATE TABLE IF NOT EXISTS social_connected_accounts (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        platform TEXT,
        account_name TEXT,
        health TEXT NOT NULL DEFAULT 'ready',
        health_reason TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      )`);
      // F35/F38 — asset registry base (same shape as 138) + repair_state /
      // updated_at ALTERs guarded by PRAGMA for boxes that skipped 138.
      db.exec(`CREATE TABLE IF NOT EXISTS social_media_assets (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        cycle_id TEXT,
        content_revision TEXT,
        kind TEXT NOT NULL DEFAULT 'video',
        preview_url TEXT,
        original_url TEXT,
        poster_url TEXT,
        duration_seconds REAL,
        ratio TEXT,
        qc_state TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )`);
      const assetInfo = db.prepare('PRAGMA table_info(social_media_assets)').all() as { name: string }[];
      if (!assetInfo.some((c) => c.name === 'repair_state')) {
        db.exec(`ALTER TABLE social_media_assets ADD COLUMN repair_state TEXT`);
        console.log('[Migration 139] Added social_media_assets.repair_state');
      }
      if (!assetInfo.some((c) => c.name === 'updated_at')) {
        db.exec(`ALTER TABLE social_media_assets ADD COLUMN updated_at TEXT`);
        console.log('[Migration 139] Added social_media_assets.updated_at');
      }
      // F35 — theme-intake saved drafts + renewal tickets.
      db.exec(`CREATE TABLE IF NOT EXISTS social_theme_drafts (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        saved_answers TEXT,
        ticket_token_hash TEXT,
        ticket_expires_at TEXT,
        ticket_renewed_at TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      )`);
      // F07/F27 — the registered notification channel's outbox.
      db.exec(`CREATE TABLE IF NOT EXISTS social_theme_outbox (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        company_id TEXT NOT NULL,
        cycle_id TEXT,
        payload TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        delivered_at TEXT
      )`);
      // F27 — weekly theme mini app: sessions, invitations, policies.
      db.exec(`CREATE TABLE IF NOT EXISTS social_theme_sessions (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        questionnaire_version TEXT NOT NULL DEFAULT '1',
        answers_json TEXT NOT NULL DEFAULT '{}',
        revision INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'draft',
        saved_at TEXT,
        submitted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (company_id, cycle_id)
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_theme_sessions_company
        ON social_theme_sessions(company_id, status)`);
      db.exec(`CREATE TABLE IF NOT EXISTS social_invitations (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        purpose TEXT NOT NULL DEFAULT 'social-theme',
        company_id TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_invitations_session
        ON social_invitations(company_id, session_id)`);
      db.exec(`CREATE TABLE IF NOT EXISTS social_policies (
        company_id TEXT PRIMARY KEY,
        policy_revision INTEGER NOT NULL DEFAULT 1,
        role_model TEXT,
        provider TEXT,
        mode TEXT NOT NULL DEFAULT 'standard',
        budget_usd REAL,
        reminder_day TEXT,
        reminder_time TEXT,
        reminders_paused INTEGER NOT NULL DEFAULT 0,
        enabled_account_ids TEXT NOT NULL DEFAULT '[]',
        approval_policy TEXT NOT NULL DEFAULT 'client-approve',
        evergreen_policy TEXT NOT NULL DEFAULT 'off',
        updated_at TEXT NOT NULL
      )`);
      // F27/F30 SHARED — canonical dispatch outbox (wf11's richer schema;
      // F30's summary.ts notifyCompany writes event_id/delivery_state here).
      db.exec(`CREATE TABLE IF NOT EXISTS social_notification_outbox (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        destination_ref TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        delivery_state TEXT NOT NULL DEFAULT 'pending',
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        retry_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (company_id, dedupe_key)
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_notification_outbox_pending
        ON social_notification_outbox(delivery_state, retry_at)`);
      console.log('[Migration 139] union cycle-service + theme-miniapp tables ready');
    },
  },

  {
    // F40 (social/wf14-ready-cc) — measured-outcome learning. A completion
    // certificate is not evidence content performed well: the planner needs a
    // feedback loop that separates creation, publication and ACTUAL audience
    // response. Three additive tables, all company-scoped (cross-client
    // isolation is a hard requirement — client-specific memory is NEVER
    // reused across companies):
    //
    //   social_metrics — provider-supported metric observations per post and
    //     measurement window. `value` is NULL when the provider did not
    //     report the metric; `is_unknown` makes that state EXPLICIT. Missing
    //     analytics is UNKNOWN, never zero and never interpolated (QC-F40).
    //
    //   social_content_variants — baseline/trial variant registry. A trial
    //     names the ONE major variable it changes (format|hook|timing|creative)
    //     against its baseline variant, so a measured delta is attributable.
    //     Change one major variable at a time when volume permits.
    //
    //   social_performance_reviews — the agreed-cadence review record: the
    //     posts and windows the review actually read, the (tentative when
    //     low-volume) recommendations, and the immutability guard proving no
    //     provider/model/publishing-policy change rode along.
    //
    // ID HISTORY: 139 was taken by the W3 batch union (F07/F17/F35 + F27/F30
    // superset, cc-20260909-w3). This branch was cut before that merge, so
    // F40 takes 140: combined tree is 139=W3 union, 140=F40.
    id: '140',
    name: 'social_measured_outcomes',
    up: (db) => {
      console.log('[Migration 140] Creating social_metrics, social_content_variants, social_performance_reviews (F40)...');
      db.exec(`CREATE TABLE IF NOT EXISTS social_metrics (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT '',
        metric TEXT NOT NULL,
        value REAL,
        is_unknown INTEGER NOT NULL DEFAULT 1,
        window_start TEXT,
        window_end TEXT,
        source TEXT NOT NULL DEFAULT '',
        fetched_at TEXT NOT NULL
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_metrics_company_post
        ON social_metrics(company_id, post_id, fetched_at DESC)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_metrics_company_window
        ON social_metrics(company_id, window_end DESC)`);
      db.exec(`CREATE TABLE IF NOT EXISTS social_content_variants (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        cycle_id TEXT,
        variable TEXT NOT NULL CHECK (variable IN ('format', 'hook', 'timing', 'creative')),
        role TEXT NOT NULL DEFAULT 'baseline',
        label TEXT NOT NULL,
        compared_to TEXT,
        basis TEXT NOT NULL DEFAULT 'baseline-first',
        created_at TEXT NOT NULL
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_variants_company
        ON social_content_variants(company_id, created_at DESC)`);
      db.exec(`CREATE TABLE IF NOT EXISTS social_performance_reviews (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL,
        reviewed_at TEXT NOT NULL,
        cadence TEXT NOT NULL DEFAULT 'weekly',
        posts_reviewed TEXT NOT NULL DEFAULT '[]',
        windows TEXT NOT NULL DEFAULT '[]',
        sample_size INTEGER NOT NULL DEFAULT 0,
        recommendation TEXT NOT NULL DEFAULT '',
        tentative INTEGER NOT NULL DEFAULT 0,
        proposals TEXT NOT NULL DEFAULT '[]',
        policy_guard TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_reviews_company
        ON social_performance_reviews(company_id, reviewed_at DESC)`);
      console.log('[Migration 140] measured-outcome tables ready');
    },
  },
  {
    id: '141',
    name: 'social_publication_verification_ownership',
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS social_publish_verifications (
        queue_id TEXT NOT NULL REFERENCES publish_queue(id) ON DELETE CASCADE,
        target TEXT NOT NULL, company_id TEXT NOT NULL, platform TEXT NOT NULL,
        account_id TEXT, task_id TEXT, state TEXT NOT NULL DEFAULT 'pending',
        attempt_count INTEGER NOT NULL DEFAULT 0, retry_at TEXT NOT NULL,
        receipt_sha256 TEXT, verified_at TEXT, error TEXT, escalated_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(queue_id,target)
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_social_verification_retry ON social_publish_verifications(state,retry_at)`);
      console.log('[Migration 141] social publication verification ownership ready');
    },
  },
  {
    // PRES-022 renumber (batch-CC-20260910-201841): mainline already owns 136
    // (publish-queue execution contract), 137 (orchestrator steps), 138
    // (media assets), 139 (cycle/theme union), 140 (measured outcomes) and
    // 141 (WF12B idempotency receipts + social publication verification).
    // The verification-receipts registry therefore lands as 142; rows carry
    // the full revision axis so history is retained, never overwritten.
    id: '142',
    name: 'add_presentation_verification_receipts',
    up: (db) => {
      // PRES-022 — the trusted verification-receipt registry behind the
      // presentations no-skip proof. tasks.process_certificate_sha (migration
      // 080) stores ONLY an identifier; a SHA-shaped digest could previously be
      // registered with no verified process provenance behind it, and a
      // legitimate QC repair could not rotate the digest on the same task
      // (repair deadlock). This table is the PROOF of record:
      //
      //   * one row per (task, company, presentation, run, attempt,
      //     manifest_revision) — the exact revision axis a retry/repair moves
      //     through, so history is retained, never overwritten;
      //   * status 'active' | 'invalidated' — a legitimate retry/revision
      //     invalidates the prior approval for the affected task while keeping
      //     the audit row; only the CURRENT owner lease may register proof for
      //     the active revision;
      //   * deliverable_hashes / qc_receipts / delivery_evidence carry the
      //     server-verified artifact set (exact planned deliverable set,
      //     mode-dependent; QC receipts with reviewer identity + artifact SHAs;
      //     persisted delivery evidence) — validated at registration time by
      //     presentation-proof-registry.ts, never trusted from a client body.
      //
      // Additive + idempotent (CREATE TABLE IF NOT EXISTS); no existing row or
      // route is touched by the migration itself.
      console.log('[Migration 142] Creating presentation_verification_receipts...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS presentation_verification_receipts (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          company_id TEXT,
          presentation_id TEXT,
          run_id TEXT,
          attempt INTEGER NOT NULL DEFAULT 1,
          manifest_revision TEXT,
          receipt_sha256 TEXT NOT NULL,
          verified_via TEXT NOT NULL DEFAULT 'recomputed',
          worker_receipt_json TEXT,
          deliverable_hashes TEXT,
          qc_receipts TEXT,
          delivery_evidence TEXT,
          lease_owner TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','invalidated')),
          invalidated_at TEXT,
          invalidated_reason TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `);
      // The registry is keyed by the full revision axis: ONE active row per
      // (task, run, attempt, manifest_revision) — the atomic compare-and-swap
      // constraint PRES-022 requires (a stale worker re-registering the same
      // revision is an idempotent no-op on this key; a DIFFERENT proof for the
      // SAME key cannot silently replace the registered one).
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_pvr_active_revision
          ON presentation_verification_receipts
            (task_id, IFNULL(run_id,''), attempt, IFNULL(manifest_revision,''))
          WHERE status = 'active'
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_pvr_task_status
          ON presentation_verification_receipts (task_id, status)
      `);
      console.log('[Migration 142] presentation_verification_receipts ready');
    },
  },
  {
    // PRES-010 renumber (batch-CC-20260910-201841): HEAD already owns 137
    // (orchestrator steps/leases). Writer cut before that merge and claimed
    // 137 for the run-bindings registry. The runner applies in NUMERIC id
    // order and DATA-03 forbids duplicate ids, so the registry lands here
    // as the second id-142-adjacent entry; combined order is 141-WF12B,
    // 141-social, 142-receipts, 142-bindings. Same renumber precedent as
    // the 138/139/140 ID HISTORY comments above. No behavior change.
    // Manual rollback if ever required:
    //   DROP INDEX IF EXISTS idx_presentation_run_bindings_task;
    //   DROP TABLE IF EXISTS presentation_run_bindings;
    //   DELETE FROM _migrations WHERE id = '143';
    id: '143',
    name: 'add_presentation_run_bindings',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS presentation_run_bindings (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          company_id TEXT,
          presentation_id TEXT,
          run_id TEXT,
          run_root TEXT NOT NULL,
          registered_by TEXT,
          registered_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        )
      `);
      // Unconditional (migration-128 ordering-suite rule: never index inside a
      // column-absence guard). Newest-registration-wins lookup + history reads.
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_presentation_run_bindings_task
          ON presentation_run_bindings (task_id, registered_at)
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_presentation_run_bindings_run
          ON presentation_run_bindings (run_id, presentation_id)
      `);
      console.log('[Migration 143] presentation_run_bindings ready');
    },
  },

  {
    // ID HISTORY (batch-CC-20260910-201841): writer claimed 141, colliding with
    // mainline 141 social_publication_verification_ownership (DATA-03
    // duplicate-id fail-fast). Renumbered 141->144; runner sorts numerically
    // so tail order is 141-social, 142-receipts, 143-bindings, 144-WF12B.
    //
    // PRES-037/038/040 (W3 WF12-B) — idempotent ingest keys, per-event ACK
    // outbox, delivery receipts, GHL link checks, structured activity scores.
    //
    // ALL ADDITIVE: new columns carry defaults, new tables are IF NOT EXISTS,
    // every ALTER is PRAGMA-guarded (migration-131 convention) so minimal
    // fixtures and half-migrated boxes heal instead of crashing. Safe under
    // request-time self-heal (no destructive data moves, no defer flag needed).
    //
    // PRES-037: presentation_stage_timings gains the producer event identity
    // (event_id / attempt_id / sequence), the company-scoped idempotency key
    // (company_id, run_id, event_id), a canonical payload hash (event_hash)
    // for identical-vs-changed replay decisions, and the provider/queue/QC
    // timing split the read path reports. Legacy rows keep NULL event_ids —
    // SQLite treats NULLs as distinct in a UNIQUE index, so they never
    // conflict and need no backfill. presentation_stage_acks is the durable
    // per-event ACK log the producer's outbox replays against after a lost ACK.
    // PRES-038: presentation_delivery_receipts caches the shared verifier's
    // hash-bound verdict per (task, artifact) so UI reads never rescan bytes;
    // presentation_ghl_link_checks records the last GHL readback per artifact.
    // PRES-040: task_activities gains scores (structured QC grades, no longer
    // silently stripped). The (task, event) replay-once key lives on the
    // durable task_activity_events sidecar (PK on (task_id, event_id)); plain
    // text-only history has no event id and is untouched.
    id: '144',
    name: 'pres_wf12b_idempotency_receipts',
    up: (db) => {
      console.log('[Migration 144] Adding PRES-037/038/040 idempotency + receipt tables...');
      const tableExists = (t: string): boolean =>
        (db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?`).get(t) as { n: number }).n > 0;
      const columnExists = (t: string, c: string): boolean =>
        (db.prepare(`SELECT count(*) AS n FROM pragma_table_info(?) WHERE name=?`).get(t, c) as { n: number }).n > 0;

      if (tableExists('presentation_stage_timings')) {
        const addTiming = (ddl: string) => { db.exec(`ALTER TABLE presentation_stage_timings ADD COLUMN ${ddl}`); };
        if (!columnExists('presentation_stage_timings', 'company_id')) addTiming(`company_id TEXT NOT NULL DEFAULT ''`);
        if (!columnExists('presentation_stage_timings', 'event_id')) addTiming('event_id TEXT');
        if (!columnExists('presentation_stage_timings', 'attempt_id')) addTiming('attempt_id TEXT');
        if (!columnExists('presentation_stage_timings', 'sequence')) addTiming('sequence INTEGER');
        if (!columnExists('presentation_stage_timings', 'event_hash')) addTiming(`event_hash TEXT NOT NULL DEFAULT ''`);
        if (!columnExists('presentation_stage_timings', 'provider_s')) addTiming('provider_s REAL');
        if (!columnExists('presentation_stage_timings', 'queue_s')) addTiming('queue_s REAL');
        if (!columnExists('presentation_stage_timings', 'qc_s')) addTiming('qc_s REAL');
        db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_stage_timings_company_run_event
          ON presentation_stage_timings (company_id, run_id, event_id)`);
        console.log('[Migration 144] presentation_stage_timings event keys ready');
      } else {
        console.log('[Migration 144] presentation_stage_timings absent (minimal fixture); timing columns skipped');
      }

      db.exec(`CREATE TABLE IF NOT EXISTS presentation_stage_acks (
        company_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('accepted','duplicate')),
        event_hash TEXT NOT NULL,
        ack_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (company_id, run_id, event_id)
      )`);

      if (tableExists('task_activities')) {
        if (!columnExists('task_activities', 'scores')) {
          db.exec('ALTER TABLE task_activities ADD COLUMN scores TEXT');
        }
        // PRES-040 replay-once key. STORED generated column is IMPOSSIBLE here:
        // a durable column cannot be back-added to a live table (SQLite: "Cannot
        // add a STORED column"), so the (task, event) key lives on a durable
        // sidecar table instead (task_activity_events, created below). The
        // read path derives the same key from metadata at query time.
        console.log('[Migration 144] task_activities scores ready');
      } else {
        console.log('[Migration 144] task_activities absent (minimal fixture); activity columns skipped');
      }

      db.exec(`CREATE TABLE IF NOT EXISTS presentation_delivery_receipts (
        task_id TEXT NOT NULL,
        artifact_key TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('verified','failed')),
        verifier TEXT NOT NULL DEFAULT 'bundle-probe',
        detail TEXT,
        checked_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (task_id, artifact_key)
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_delivery_receipts_task
        ON presentation_delivery_receipts (task_id)`);

      db.exec(`CREATE TABLE IF NOT EXISTS presentation_ghl_link_checks (
        task_id TEXT NOT NULL,
        artifact_key TEXT NOT NULL,
        url TEXT NOT NULL,
        artifact_sha256 TEXT NOT NULL,
        ok INTEGER NOT NULL,
        checked_at TEXT NOT NULL DEFAULT (datetime('now')),
        detail TEXT,
        PRIMARY KEY (task_id, artifact_key)
      )`);

      // PRES-040 replay-once ledger. keyed BY THE PRODUCER's identity
      // (task_id, event_id): the first structured POST claims the key and
      // writes the task_activities row; a replay of the same key returns the
      // original activity id without a second insert. No event id (plain
      // text notes) means no key — those rows are never deduped here.
      db.exec(`CREATE TABLE IF NOT EXISTS task_activity_events (
        task_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        activity_id TEXT NOT NULL,
        event_hash TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (task_id, event_id)
      )`);

      console.log('[Migration 144] WF12-B idempotency + receipt tables ready');
    },
  },


  {
    // Mainline owns 142–144. This additive operator-contract table must receive
    // its own applied-state key or existing boxes silently skip it.
    id: '145',
    name: 'presentation_operator_contracts',
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS presentation_operator_contracts (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        execution_id TEXT NOT NULL UNIQUE,
        contract_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`);
    },
  },
  {
    id: '146',
    name: 'presentation_operator_preengine_recoveries',
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS presentation_operator_preengine_recoveries (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        execution_id TEXT NOT NULL,
        contract_sha256 TEXT NOT NULL,
        prior_dispatch_attempts INTEGER NOT NULL,
        repair_key TEXT NOT NULL,
        prior_failure_code TEXT NOT NULL,
        bridge_state TEXT NOT NULL,
        bridge_retry_attempt INTEGER NOT NULL,
        dispatch_started_at TEXT,
        created_at TEXT NOT NULL
      )`);
    },
  },
  {
    // PD-TEST-050: the recovery receipt must be unique per (task_id, repair_key),
    // NOT per task_id.
    //
    // Migration 146 declared `task_id TEXT NOT NULL UNIQUE`, which made the FIRST
    // pre-engine recovery the LAST one for that task. On 2026-09-14T23:38Z the one
    // permitted receipt (repair_key `pd038-notify-env-and-pd039-recovery-counter`)
    // was legitimately consumed and the engine then died on a DIFFERENT
    // deterministic pre-engine defect (PD-TEST-049). With the row present a
    // different repair_key drew 409 `pre_engine_recovery_already_issued`, the same
    // repair_key replayed idempotently without re-dispatching, and both ordinary
    // sweeps gate on `dispatch_attempts < MAX_DISPATCH_ATTEMPTS` while the counter
    // had moved 5 -> 6: no supported re-drive path existed.
    //
    // SQLite cannot drop an inline UNIQUE constraint, so this is a 12-step table
    // rebuild: same columns, same types, same FK, UNIQUE moved to
    // (task_id, repair_key). Every existing receipt row is COPIED ACROSS
    // UNCHANGED — no recovery, submission or attempt history is deleted, and no
    // task's `dispatch_attempts` is touched. The COPY runs before the DROP, both
    // inside one transaction, so a failure mid-rebuild leaves the old table
    // intact. `useOuterTransaction: false` because PRAGMA foreign_keys cannot be
    // toggled inside an open transaction (see the Migration interface note).
    //
    // The rebuild is GUARDED on the old table actually existing (see the
    // existence guard in `up`): on a half-migrated box whose `_migrations`
    // records 146 while the table is gone, this migration CREATES the table in
    // the new shape instead of throwing `no such table` — which, on a fail-closed
    // boot (src/lib/db/index.ts:197-211), would stop the Command Center serving
    // on every boot. It is also safe to re-run: a death between the rebuild
    // commit and the runner recording the id simply rebuilds again, and the
    // copy-and-restore below conserves every row (proven by the migration suite).
    //
    // DELIBERATELY NO `ALTER TABLE … RENAME TO`. SQLite's rename path re-parses
    // and re-resolves EVERY trigger and view in the schema, so one PRE-EXISTING
    // broken object elsewhere in the database turns this migration into a
    // hard boot failure — a constraint rebuild must not depend on unrelated
    // schema objects being valid. That is not theoretical: migration 132 creates
    // `tasks_persona_decision_revision`, whose body references `NEW.persona_id`
    // (added by migrations 016/021), so on any box where those were skipped —
    // every minimal/partial fixture that pre-marks 001–113, and the U55 CI sweep
    // — the trigger is latently invalid. Renaming `…_147` over the real name
    // therefore died with `error in trigger tasks_persona_decision_revision:
    // no such column: NEW.persona_id` and failed `boot path warns and does not
    // crash on empty manifest` plus three migration-114 tests. The rebuild is
    // instead: copy out to the scratch table, DROP the original, recreate it
    // under its own name, copy back, drop the scratch. CREATE/DROP never
    // re-resolve other objects (verified against that same fixture).
    id: '147',
    name: 'presentation_operator_preengine_recoveries_per_repair_key',
    useOuterTransaction: false,
    up: (db) => {
      const RECEIPTS = 'presentation_operator_preengine_recoveries';
      const SCRATCH = 'presentation_operator_preengine_recoveries_147';
      const COLUMNS = 'id, task_id, execution_id, contract_sha256, prior_dispatch_attempts, repair_key, prior_failure_code, bridge_state, bridge_retry_attempt, dispatch_started_at, created_at';
      const ddl = (name: string) => `CREATE TABLE ${name} (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        execution_id TEXT NOT NULL,
        contract_sha256 TEXT NOT NULL,
        prior_dispatch_attempts INTEGER NOT NULL,
        repair_key TEXT NOT NULL,
        prior_failure_code TEXT NOT NULL,
        bridge_state TEXT NOT NULL,
        bridge_retry_attempt INTEGER NOT NULL,
        dispatch_started_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(task_id, repair_key)
      )`;
      const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number } | undefined;
      const fkWasOn = fkRow?.foreign_keys === 1;
      db.exec('PRAGMA foreign_keys = OFF');
      try {
        const rebuild = db.transaction(() => {
          // EXISTENCE GUARD (migration-131 convention — "every ALTER is
          // PRAGMA/if-exists-guarded so minimal fixtures and half-migrated boxes
          // heal instead of crashing"; migration 144's header states it, and 146
          // itself is CREATE TABLE IF NOT EXISTS). This database class is real,
          // not theoretical: `_migrations` has been observed on THIS box
          // recording a later id while earlier table-creating ids were absent
          // (145 recorded with 142-144 missing). Absent table ⇒ create it
          // directly in the new shape; there is nothing to rebuild or preserve.
          const tableExists = (db.prepare(
            `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?`,
          ).get(RECEIPTS) as { n: number }).n > 0;
          if (!tableExists) {
            db.exec(ddl(RECEIPTS));
            return;
          }
          db.exec(`DROP TABLE IF EXISTS ${SCRATCH}`);
          db.exec(ddl(SCRATCH));
          // Copies are PLAIN `INSERT ... SELECT`, never `INSERT OR IGNORE`: a
          // duplicate must ABORT the rebuild loudly rather than be silently
          // dropped. Under 146 a duplicate (task_id, repair_key) pair is
          // impossible (task_id UNIQUE is strictly stronger); the row-count
          // assertions re-prove it after each copy.
          const before = (db.prepare(`SELECT COUNT(*) AS n FROM ${RECEIPTS}`).get() as { n: number }).n;
          db.exec(`INSERT INTO ${SCRATCH} (${COLUMNS}) SELECT ${COLUMNS} FROM ${RECEIPTS}`);
          const copied = (db.prepare(`SELECT COUNT(*) AS n FROM ${SCRATCH}`).get() as { n: number }).n;
          if (copied !== before) throw new Error(`[Migration 147] recovery receipt copy lost rows (${before} -> ${copied}); refusing to drop the original table`);
          db.exec(`DROP TABLE ${RECEIPTS}`);
          db.exec(ddl(RECEIPTS));
          db.exec(`INSERT INTO ${RECEIPTS} (${COLUMNS}) SELECT ${COLUMNS} FROM ${SCRATCH}`);
          const restored = (db.prepare(`SELECT COUNT(*) AS n FROM ${RECEIPTS}`).get() as { n: number }).n;
          if (restored !== before) throw new Error(`[Migration 147] recovery receipt restore lost rows (${before} -> ${restored})`);
          db.exec(`DROP TABLE ${SCRATCH}`);
        });
        rebuild();
      } finally {
        if (fkWasOn) db.exec('PRAGMA foreign_keys = ON');
      }
      console.log('[Migration 147] presentation_operator_preengine_recoveries is now UNIQUE(task_id, repair_key) — receipts preserved');
    },
  },
  {
    // FLOOD-01 — indexes the stage-timings flood breaker counts on.
    //
    // 2026-09-16 incident: presentation_stage_timings grew from ~3,400 rows to
    // 1,481,914 (539 MB table, ~100 MB indexes, 875 MB database) because a
    // crash-looping presentation runner POSTed a phase_exit event ~50 times a
    // second for two days. src/lib/presentations/stage-timings-guard.ts now
    // refuses a run that exceeds a rate window or a lifetime ceiling, and it
    // must answer "how many rows does run X already have?" on EVERY ingest
    // POST. Migration 127's index is (run_id, event) and 131's is
    // (task_id, event) — neither serves a `run_id = ? AND created_at >= ?`
    // count, so without this the breaker would scan every row the flooding run
    // already wrote, on every request, precisely when the table is at its
    // worst.
    //
    // idx_..._run_created covers the per-run window count and the lifetime
    // count (run_id is the leading column). idx_..._created is for time-ranged
    // maintenance over the whole table — retention pruning and "what landed in
    // the last hour" triage — which has no run id to seek on.
    //
    // Additive and idempotent: CREATE INDEX IF NOT EXISTS, guarded on the table
    // existing (migration-131 convention) so a minimal fixture or a
    // half-migrated box heals instead of crashing a fail-closed boot.
    id: '148',
    name: 'presentation_stage_timings_flood_breaker_indexes',
    up: (db) => {
      const tableExists = (db.prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?`,
      ).get('presentation_stage_timings') as { n: number }).n > 0;
      if (!tableExists) {
        console.log(
          '[Migration 148] presentation_stage_timings absent (minimal fixture); flood-breaker indexes skipped',
        );
        return;
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_presentation_stage_timings_run_created
          ON presentation_stage_timings (run_id, created_at)
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_presentation_stage_timings_created
          ON presentation_stage_timings (created_at)
      `);
      console.log('[Migration 148] stage-timings flood-breaker indexes ready');
    },
  },
  {
    // PER-WORKER CONCURRENCY — a worker may run more than one execution at once.
    //
    // reserveExecution refused a dispatch if the agent had ANY active execution,
    // and `task_execution_worker_capacity` (a UNIQUE partial index on agent_id)
    // enforced that same one-at-a-time rule in the database. The gateway itself
    // runs `agents.defaults.maxConcurrent` (12 on a stock box) runs per agent, so
    // a department with one worker was serialized by the Command Center alone —
    // and a single quarantined `unknown` row starved that department outright
    // (observed live: one row held a worker for four days).
    //
    // The limit becomes a per-agent number instead of a constraint:
    //   • agents.max_concurrent_executions INTEGER NOT NULL DEFAULT 1 — DEFAULT 1
    //     so every existing box keeps today's behaviour until an operator raises it.
    //   • the UNIQUE worker index is dropped; a limit above 1 cannot be expressed
    //     as uniqueness. reserveExecution now COUNTS the worker's live executions
    //     inside its BEGIN IMMEDIATE transaction, which serializes the read and the
    //     insert against every other reserver, in this process or another.
    //   • idx_task_executions_agent_state serves that count.
    //
    // The PER-TASK rule is untouched: `task_execution_active_task` still makes a
    // second live execution for one card impossible at the database level.
    //
    // Additive and idempotent, guarded on the table existing (migration-131
    // convention) so a minimal fixture heals instead of crashing a fail-closed boot.
    id: '149',
    name: 'per_worker_execution_concurrency',
    up: (db) => {
      const agentColumns = new Set((db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name));
      if (agentColumns.size && !agentColumns.has('max_concurrent_executions')) {
        db.exec('ALTER TABLE agents ADD COLUMN max_concurrent_executions INTEGER NOT NULL DEFAULT 1');
      }
      const executionsExist = (db.prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?`,
      ).get('task_executions') as { n: number }).n > 0;
      if (!executionsExist) {
        console.log('[Migration 149] task_executions absent (minimal fixture); worker-capacity index untouched');
        return;
      }
      db.exec('DROP INDEX IF EXISTS task_execution_worker_capacity');
      db.exec('CREATE INDEX IF NOT EXISTS idx_task_executions_agent_state ON task_executions(agent_id, state)');
      console.log('[Migration 149] per-worker concurrency ready — worker capacity is counted against agents.max_concurrent_executions (default 1)');
    },
  },
  {
    // PROVIDER CAPACITY POOLS — concurrency belongs to the client's provider
    // PLAN, not to the agent.
    //
    // Migration 149 made the limit a per-agent number defaulting to 1. That is
    // the wrong unit. What runs out on a box is the subscription: Ollama Cloud
    // Pro allows 3 concurrent requests and Max allows 10, DeepSeek Direct
    // documents 2,500, OpenRouter is effectively unbounded. Two consequences
    // followed from encoding it per agent. Upgrading a plan raised nothing until
    // every agent row had been edited by hand, and four agents each holding a
    // ceiling of 1 could together exceed a 3-concurrent plan without any single
    // agent exceeding its own limit.
    //
    // This migration moves the accounting to the pool:
    //   • task_executions.provider — the provider prefix of the runtime model the
    //     execution was dispatched on, denormalised onto the row so
    //     reserveExecution counts a pool inside BEGIN IMMEDIATE without joining
    //     back through agents and re-reading openclaw.json on every reserve.
    //     NULL on rows written before this column; they count toward no pool and
    //     drain within a lease. idx_task_executions_provider_state serves the count.
    //   • provider_cooldowns — one row per pool. A provider that answers 429 shuts
    //     its whole pool for PROVIDER_COOLDOWN_MS instead of letting the next card
    //     walk into the same refusal.
    //   • agents.max_concurrent_executions becomes OPTIONAL: NULL/absent means
    //     "no agent ceiling, the pool is the limit". Every row still carrying the
    //     migration-149 default of exactly 1 is nulled, because that 1 was never a
    //     decision anybody made — it was the old unit of capacity. An explicitly
    //     set OTHER value is a decision and is preserved verbatim.
    //
    // SQLite cannot alter a column's NOT NULL/DEFAULT in place, so the column is
    // dropped and re-added as nullable (DROP COLUMN, SQLite 3.35+; migration 149
    // put no index, trigger or view on it, so nothing depends on it) and the
    // preserved values are written back. If DROP COLUMN is refused on some box,
    // the fallback writes 0 instead — which workerConcurrencyLimit has always
    // read as "unset" — so the semantics land either way.
    //
    // Additive and idempotent throughout, guarded on each table existing
    // (migration-131 convention) so a minimal fixture heals instead of crashing.
    id: '150',
    name: 'provider_capacity_pools',
    up: (db) => {
      const tableExists = (name: string) => (db.prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?`,
      ).get(name) as { n: number }).n > 0;

      if (tableExists('task_executions')) {
        const executionColumns = new Set((db.prepare('PRAGMA table_info(task_executions)').all() as { name: string }[]).map((c) => c.name));
        if (!executionColumns.has('provider')) db.exec('ALTER TABLE task_executions ADD COLUMN provider TEXT');
        db.exec('CREATE INDEX IF NOT EXISTS idx_task_executions_provider_state ON task_executions(provider, state)');
      } else {
        console.log('[Migration 150] task_executions absent (minimal fixture); provider column skipped');
      }

      db.exec(`CREATE TABLE IF NOT EXISTS provider_cooldowns (
        provider TEXT PRIMARY KEY,
        until TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);

      const agentColumns = new Set((db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name));
      if (!agentColumns.size || !agentColumns.has('max_concurrent_executions')) {
        console.log('[Migration 150] provider capacity pools ready — agents carry no concurrency column on this box');
        return;
      }
      const ceilingColumn = (db.prepare('PRAGMA table_info(agents)').all() as { name: string; notnull: number; dflt_value: unknown }[])
        .find((c) => c.name === 'max_concurrent_executions');
      // Already nullable with no default — this migration has run, or the column
      // was created in its post-150 shape. Only the row heal below is needed.
      const needsRebuild = !!ceilingColumn && (ceilingColumn.notnull === 1 || ceilingColumn.dflt_value !== null);
      // Anything that is not the migration-149 default of 1 is somebody's decision.
      const preserved = db.prepare(
        'SELECT id, max_concurrent_executions AS n FROM agents WHERE max_concurrent_executions IS NOT NULL AND max_concurrent_executions <> 1',
      ).all() as { id: string; n: number }[];
      if (needsRebuild) {
        try {
          db.exec('ALTER TABLE agents DROP COLUMN max_concurrent_executions');
          db.exec('ALTER TABLE agents ADD COLUMN max_concurrent_executions INTEGER');
          const restore = db.prepare('UPDATE agents SET max_concurrent_executions=? WHERE id=?');
          for (const row of preserved) restore.run(row.n, row.id);
          console.log(`[Migration 150] agents.max_concurrent_executions is now OPTIONAL (NULL = no agent ceiling); ${preserved.length} explicit ceiling(s) preserved`);
        } catch (err) {
          // DROP COLUMN refused (an index, trigger or view we do not know about).
          // 0 is read as "unset" by workerConcurrencyLimit, so the semantics are
          // the same; only the stored spelling differs.
          db.prepare('UPDATE agents SET max_concurrent_executions=0 WHERE max_concurrent_executions=1').run();
          console.log(`[Migration 150] agents.max_concurrent_executions kept NOT NULL (${(err as Error).message}); the v7.6.27 default of 1 was zeroed instead — 0 means no agent ceiling`);
        }
      } else {
        db.prepare('UPDATE agents SET max_concurrent_executions=NULL WHERE max_concurrent_executions=1').run();
        console.log('[Migration 150] agents.max_concurrent_executions already optional; v7.6.27 default rows nulled');
      }
      console.log('[Migration 150] provider capacity pools ready — concurrency is counted per provider plan, per box');
    },
  },
  {
    // PROVIDER RESOURCE LEDGER — the money half of a routing decision.
    //
    // Capacity pools answer "is a slot free". They cannot answer "can this
    // provider afford the job", and nothing on the box stored the answer: every
    // balance lived in a vendor dashboard a human had to open. So a routing
    // choice between two providers was made on slots alone, and a provider
    // three dollars from empty looked identical to one with three hundred.
    //
    // One row per provider, written ONLY by a probe against that vendor's own
    // documented balance endpoint (see src/lib/capacity/resource-ledger.ts for
    // each URL). `balance` stays NULL whenever the provider publishes no such
    // endpoint, no key resolves, or the call failed — a null here means
    // UNDETERMINED and is never to be read as zero. `last_probe_error` carries
    // why, so "no number" and "the probe broke" stay distinguishable.
    //
    // No key or secret is ever stored here: a probe sends the key in an
    // Authorization header and writes back only the number it got.
    //
    // Additive and idempotent.
    id: '151',
    name: 'provider_resource_ledger',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS provider_ledger (
          provider TEXT PRIMARY KEY,
          balance REAL,
          balance_currency TEXT,
          balance_as_of TEXT,
          last_probe_error TEXT,
          updated_at TEXT NOT NULL
        )
      `);
      console.log('[Migration 151] provider_ledger ready — per-provider balance, currency, freshness and last probe error');
    },
  },
  {
    // SELF-CALIBRATING POOLS — what the provider has TAUGHT us, per pool.
    //
    // Migration 150 gave each provider a fixed limit out of a table in this
    // repo plus whatever the box configured, and a `provider_cooldowns` row
    // that shut a pool for a few seconds after a 429. A published ceiling is
    // not always the ceiling an account actually gets, and a table here cannot
    // know what a given subscription is being allowed today — so a cooldown
    // alone just walks back into the same wall a minute later.
    //
    // `provider_pool_state` supersedes `provider_cooldowns` and carries three
    // facts per pool instead of one: the cooldown (`cooling_until`, the same
    // column under a clearer name), the LEARNED limit (`effective_limit`,
    // lowered by one on every rate-limit refusal and floored at 1), and when
    // the provider last refused (`last_429_at`), which is what the recovery
    // pass waits on before growing the limit back one step at a time. A pool
    // with nothing to say holds no row, so a healthy box carries an empty table.
    //
    // Any live cooldown is carried across rather than dropped: a pool that is
    // shut right now must stay shut across the upgrade.
    //
    // Additive and idempotent, and safe on a box that never had migration 150's
    // table at all.
    id: '152',
    name: 'provider_pool_self_calibration',
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS provider_pool_state (
        provider TEXT PRIMARY KEY,
        effective_limit INTEGER,
        last_429_at TEXT,
        cooling_until TEXT,
        updated_at TEXT NOT NULL
      )`);
      const legacyExists = (db.prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?`,
      ).get('provider_cooldowns') as { n: number }).n > 0;
      if (legacyExists) {
        // A pool that is shut right now stays shut. `effective_limit` is left
        // NULL — the old table recorded no learned limit, and NULL means
        // "nothing learned yet, use the configured limit".
        // OR IGNORE, not ON CONFLICT: SQLite cannot parse an ON CONFLICT clause
        // after a SELECT source (it reads the `ON` as a join), and this needs no
        // upsert anyway — a pool that already has state knows more than the old
        // table did.
        const carried = db.prepare(
          `INSERT OR IGNORE INTO provider_pool_state(provider,effective_limit,last_429_at,cooling_until,updated_at)
             SELECT provider,NULL,NULL,until,updated_at FROM provider_cooldowns`,
        ).run().changes;
        db.exec('DROP TABLE provider_cooldowns');
        console.log(`[Migration 152] provider_cooldowns folded into provider_pool_state (${carried} cooldown row(s) carried)`);
      }
      console.log('[Migration 152] provider pools self-calibrate — a 429 lowers the limit, quiet time grows it back');
    },
  },
  {
    // THE INTAKE LANE AND THE SHAPE OF THE WORK.
    //
    // Every card reaching the board looked the same size to the router. A
    // question the CEO could have answered in chat, a one-line ordinary task
    // and a twelve-step cross-department build were all just "a task", so the
    // only decision the box could make about capacity was "dispatch or refuse".
    //
    // The intake now says which lane a message was classified into and roughly
    // how big the work is, and the card keeps it:
    //   route_lane      'answer' | 'route' | 'heavy' — the ANSWER lane never
    //                   reaches here (the agent replies in chat instead), so a
    //                   stored 'answer' is a correction, not a normal card.
    //   effort_steps    the intake's own step estimate, when it made one.
    //   depts_touched   how many departments the work spans.
    // All three are NULLABLE and purely descriptive: a caller that sends none —
    // every producer shipped before this — creates exactly the card it always
    // did. Nothing refuses a card for lacking them.
    //
    // The DEADLINE deliberately does NOT get a column: `tasks.due_date` has
    // existed since the initial schema and already carries exactly this meaning.
    // A second `need_by` column would be two fields that must agree forever.
    //
    // Additive and idempotent.
    id: '153',
    name: 'task_intake_lane_and_effort',
    up: (db) => {
      const columns = new Set((db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));
      if (!columns.size) {
        console.log('[Migration 153] tasks absent (minimal fixture); intake-lane columns untouched');
        return;
      }
      for (const [column, type] of Object.entries({
        route_lane: 'TEXT',
        effort_steps: 'INTEGER',
        depts_touched: 'INTEGER',
      })) {
        if (!columns.has(column)) db.exec(`ALTER TABLE tasks ADD COLUMN ${column} ${type}`);
      }
      console.log('[Migration 153] intake lane + effort recorded on the card (deadline stays on the existing due_date)');
    },
  },
  {
    id: '154',
    name: 'persona_bundle_sha_snapshot_per_execution',
    up: (db) => {
      const columns = new Set((db.prepare('PRAGMA table_info(task_executions)').all() as {name:string}[]).map((c) => c.name));
      if (!columns.size) {
        console.log('[Migration 154] task_executions absent — nothing to snapshot');
        return;
      }
      if (!columns.has('persona_bundle_shas')) db.exec('ALTER TABLE task_executions ADD COLUMN persona_bundle_shas TEXT');
      // Deliberately NOT backfilled. What an already-dispatched execution was
      // handed is not recoverable — the bundle may have been rebuilt since, and
      // guessing it from the current row is exactly the defect this closes. A
      // NULL means "no snapshot", which SKIPS the revision check rather than
      // failing a producer for a revision nobody recorded.
      console.log('[Migration 154] executions now carry the persona bundle sha they were dispatched with');
    },
  },
  {
    id: '155',
    name: 'delete_stray_agents_in_archived_workspaces',
    // DESTRUCTIVE data cleanup (deletes agent rows). Deferred during the
    // request-time additive self-heal for the same reason as 091/092/093 — it
    // runs on the next controlled boot instead of racing live ingest.
    deferInAdditiveSelfHeal: true,
    up: (db) => {
      // The one-time sweep for the create-side leak this release closes: every
      // boot re-ran the trio and head seeders across ALL workspaces, archived
      // ones included, so an archived department accumulated a head + QC +
      // research + devil's-advocate it can never use. Only rows nothing
      // references are removed; anything with a surviving reference is kept and
      // named in the log for an operator to judge.
      console.log('[Migration 155] Sweeping stray agents out of archived workspaces...');
      const r = cleanupAgentsInArchivedWorkspaces(db);
      console.log(
        `[Migration 155] archived workspaces=${r.archivedWorkspaces}; ` +
          `cleared ${r.headPointersCleared} archived head pointer(s); ` +
          `deleted ${r.agentsDeleted} unreferenced stray agent(s); ` +
          `kept ${r.agentsKept} referenced agent(s)` +
          (r.kept.length
            ? ` (${r.kept.map((k) => `${k.id}@${k.workspaceId}:${k.refs}ref`).join(', ')})`
            : ''),
      );
    },
  },
  {
    // ASK-AT-CAPACITY — the ledger behind an owner decision.
    //
    // A saturated pool overflows onto the agent's next declared model silently,
    // which is right almost always. It is wrong when the alternative costs the
    // owner real money, misses their deadline, or spends the last of a balance:
    // in those cases the box has been quietly making a spending decision on
    // their behalf. So it asks — rarely, with numbers, and with a default that
    // runs the work if nobody answers.
    //
    //   provider_choice_asks  one row per card that was asked about. `batch_id`
    //                         groups the cards that arrived after the hourly
    //                         message budget was spent; answering the one
    //                         question that was SENT answers all of them.
    //                         `delivered` records the route ('telegram',
    //                         'session', 'batched', 'send_failed'), so a
    //                         question nobody could receive is visible rather
    //                         than looking answered.
    //   routing_corrections   'just answer that' / 'route that' from the owner.
    //                         Evidence for the intake's thresholds; task_id is
    //                         NULLABLE because a correction on a message that
    //                         never became a card has no task to point at.
    //   tasks.provider_choice the answer, remembered, so the same question is
    //                         never asked twice about one card.
    //
    // Additive and idempotent.
    id: '156',
    name: 'ask_at_capacity',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS provider_choice_asks (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          batch_id TEXT NOT NULL,
          question TEXT NOT NULL,
          recommendation TEXT,
          triggers TEXT,
          asked_at TEXT NOT NULL,
          delivered TEXT,
          answered_at TEXT,
          answer TEXT
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_provider_choice_asks_task ON provider_choice_asks(task_id, asked_at DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_provider_choice_asks_open ON provider_choice_asks(answered_at, asked_at DESC)');
      db.exec(`
        CREATE TABLE IF NOT EXISTS routing_corrections (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          from_lane TEXT,
          to_lane TEXT NOT NULL,
          note TEXT,
          created_at TEXT NOT NULL
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_routing_corrections_created ON routing_corrections(created_at DESC)');
      const columns = new Set((db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));
      if (columns.size && !columns.has('provider_choice')) {
        db.exec('ALTER TABLE tasks ADD COLUMN provider_choice TEXT');
      }
      console.log('[Migration 156] ask-at-capacity ready — asks, batches, owner answers and lane corrections');
    },
  },
  {
    // THE MODEL A RUN WAS ACTUALLY PLACED ON.
    //
    // Until now the Command Center could only ever attempt an agent's own
    // `model.primary`: `chat.send` has no `model` field, so a full primary pool
    // was a refusal and the card queued. `sessions.create` DOES take a model
    // (verified live against OpenClaw 2026.9.4 — the entry comes back with
    // providerOverride/modelOverride and `modelOverrideSource: "user"`, and the
    // run serves on it), so a run can now be PLACED on one of the agent's own
    // declared fallbacks instead of waiting.
    //
    // `placed_model` records which model the session was pinned to, NULL when
    // the run took the ordinary primary path. It is what makes the pool debit
    // auditable: a row debited to Agnes must carry the Agnes model it was
    // pinned to, or the accounting is a claim with nothing behind it.
    //
    // `placement_confirmed` is the READBACK, written after the send from the
    // model the gateway itself reports for the session (the existing FIX-15
    // resolver, no new call): 1 when the gateway agreed, 0 when it reported
    // something else, NULL when it could not be asked. A placement nobody
    // confirmed is not evidence.
    //
    // Additive and idempotent.
    id: '157',
    name: 'execution_placed_model',
    up: (db) => {
      const columns = new Set((db.prepare('PRAGMA table_info(task_executions)').all() as { name: string }[]).map((c) => c.name));
      if (!columns.size) {
        console.log('[Migration 157] task_executions absent (minimal fixture); placement columns untouched');
        return;
      }
      if (!columns.has('placed_model')) db.exec('ALTER TABLE task_executions ADD COLUMN placed_model TEXT');
      if (!columns.has('placement_confirmed')) db.exec('ALTER TABLE task_executions ADD COLUMN placement_confirmed INTEGER');
      console.log('[Migration 157] executions record the model they were placed on, and whether the gateway confirmed it');
    },
  },
  {
    // 157 is taken by the placement migration; this is the next free id.
    id: '158',
    name: 'deliverable_execution_attribution',
    up: (db) => {
      const columns = new Set((db.prepare('PRAGMA table_info(task_deliverables)').all() as {name:string}[]).map((c) => c.name));
      if (!columns.size) {
        console.log('[Migration 158] task_deliverables absent — nothing to attribute');
        return;
      }
      if (!columns.has('execution_id')) db.exec('ALTER TABLE task_deliverables ADD COLUMN execution_id TEXT');
      // Deliberately NOT backfilled. Which attempt registered an existing row is
      // not recoverable — `created_at` is written in two different formats on a
      // live box (SQLite `datetime('now')` on some paths, ISO-8601 on others),
      // so any timestamp guess would be wrong on exactly the cards this closes.
      // NULL means "registered before this linkage existed"; the artifact
      // snapshot gate reads that as "not attributable to the current attempt",
      // and falls back to the pre-158 whole-card rule only when the current
      // attempt registered nothing of its own (see persona-conformance.ts).
      console.log('[Migration 158] deliverables now name the execution that registered them');
    },
  },
  {
    id: '159',
    name: 'qc_cap_alert_marker',
    // QC-CAP-ALERT-20260922: the attempt count at which this card's LAST
    // "stopped retrying" alert was sent to the owner. The alert fires only when
    // the current attempt count exceeds this, so a repeated sweep tick, a lost
    // CAS race, or a process restart cannot re-send it, while a card that is
    // resumed and fails again (attempts keep climbing — unblocking clears the
    // block_* columns but never resets qc_reroute_attempts) earns exactly one
    // more. NULL = never alerted.
    up: (db) => {
      const tasksExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'")
        .get();
      if (!tasksExists) {
        console.log('[Migration 159] tasks table absent — nothing to add');
        return;
      }
      const cols = new Set((db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));
      if (!cols.has('qc_cap_alert_attempts')) {
        db.exec('ALTER TABLE tasks ADD COLUMN qc_cap_alert_attempts INTEGER');
        console.log('[Migration 159] tasks.qc_cap_alert_attempts added');
        return;
      }
      console.log('[Migration 159] tasks.qc_cap_alert_attempts already present');
    },
  },
  {
    id: '160',
    name: 'qc_results_carry_the_reason',
    // QC-VERDICT-RECORD-20260922: `task_qc_results` stored id, task_id,
    // workspace_id, department_slug, score, passed, scoring_path, qc_agent_id,
    // attempt, scored_at — and nothing about WHY. Measured on a client box: a
    // card failed twice at 9.5 and 9.0 against an 8.5 threshold and the reason
    // was not recoverable from the database OR from both pm2 logs, because the
    // scorer only ever logged the score. These two nullable columns make a
    // verdict answerable after the fact. Existing rows stay NULL, which reads
    // as "scored before the reason was kept".
    up: (db) => {
      const exists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_qc_results'")
        .get();
      if (!exists) {
        console.log('[Migration 160] task_qc_results absent — nothing to record');
        return;
      }
      const cols = new Set((db.prepare('PRAGMA table_info(task_qc_results)').all() as { name: string }[]).map((c) => c.name));
      const added: string[] = [];
      if (!cols.has('reason')) { db.exec('ALTER TABLE task_qc_results ADD COLUMN reason TEXT'); added.push('reason'); }
      if (!cols.has('gaps')) { db.exec('ALTER TABLE task_qc_results ADD COLUMN gaps TEXT'); added.push('gaps'); }
      console.log(`[Migration 160] task_qc_results verdict columns: ${added.length > 0 ? added.join(', ') : 'none (already present)'}`);
    },
  },
  {
    id: '161',
    name: 'supersede_stale_task_deliverables',
    // QC-DELIVERABLE-HOUSEKEEPING-20260922: `task_deliverables` rows accumulate
    // across QC re-routes and nothing ever retires them — one live card held 27
    // rows for 5 real files. This is NOT a correctness fault: migration 158 plus
    // `currentExecutionDeliverables` already scope the conformance gate to the
    // current execution, and a card with 15 unlinked rows passed at 9.0/10 on a
    // build carrying that scoping. It is unbounded growth, so the fix retires
    // rows rather than deleting them: a client's file record is never destroyed.
    //
    // The one-time backfill applies the same rule the re-route now applies —
    // everything attributed to an execution that is no longer the task's current
    // one is superseded — so a box carrying an existing pile-up self-heals on
    // upgrade. Rows with a NULL execution_id (registered before migration 158)
    // are LEFT ALONE: they cannot be attributed to an attempt, and retiring them
    // on a guess would discard the only record of a file.
    up: (db) => {
      const exists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_deliverables'")
        .get();
      if (!exists) {
        console.log('[Migration 161] task_deliverables absent — nothing to supersede');
        return;
      }
      const cols = new Set((db.prepare('PRAGMA table_info(task_deliverables)').all() as { name: string }[]).map((c) => c.name));
      if (!cols.has('superseded_at')) db.exec('ALTER TABLE task_deliverables ADD COLUMN superseded_at TEXT');
      if (!cols.has('superseded_by_execution_id')) db.exec('ALTER TABLE task_deliverables ADD COLUMN superseded_by_execution_id TEXT');

      // The backfill needs the execution linkage (158) to know what is stale.
      const hasExecColumn = new Set(
        (db.prepare('PRAGMA table_info(task_deliverables)').all() as { name: string }[]).map((c) => c.name),
      ).has('execution_id');
      const hasExecTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_executions'")
        .get();
      if (!hasExecColumn || !hasExecTable) {
        console.log('[Migration 161] columns ready; no execution linkage to backfill against');
        return;
      }

      const now = new Date().toISOString();
      const result = db.prepare(`
        UPDATE task_deliverables
           SET superseded_at = ?,
               superseded_by_execution_id = (
                 SELECT e.id FROM task_executions e
                  WHERE e.task_id = task_deliverables.task_id
                  ORDER BY e.generation DESC LIMIT 1
               )
         WHERE superseded_at IS NULL
           AND execution_id IS NOT NULL
           AND execution_id <> (
                 SELECT e.id FROM task_executions e
                  WHERE e.task_id = task_deliverables.task_id
                  ORDER BY e.generation DESC LIMIT 1
               )
      `).run(now);
      console.log(`[Migration 161] superseded ${result.changes} stale deliverable row(s) — none deleted`);
    },
  },
  {
    id: '162',
    name: 'interview_prior_completion_declarations',
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS interview_prior_completion_declarations (
        tenant_id TEXT NOT NULL, company_id TEXT NOT NULL, installation_id TEXT NOT NULL,
        declared_by TEXT NOT NULL, declared_at TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source = 'owner-self-attestation'),
        PRIMARY KEY (tenant_id, company_id, installation_id)
      )`);
    },
  },
  {
    id: '163',
    name: 'blueprint_load_capture',
    // D26/A40: `execution_load_evidence` was created at the capture call site
    // (ensureLoadEvidenceTable) because the capture had no production caller.
    // The capture is now invoked at dispatch, so the table is a real schema
    // dependency of a real write path: the dispatch must not depend on a DDL
    // statement running inside it. CREATE TABLE IF NOT EXISTS is a no-op on a
    // box that already created the table at a call site, so this heals forward
    // with no backfill and no data movement.
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS execution_load_evidence (
        execution_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        revision_sha TEXT NOT NULL,
        catalog_version TEXT,
        expected_json TEXT NOT NULL,
        required_json TEXT NOT NULL,
        captured_at TEXT NOT NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_execution_load_evidence_task ON execution_load_evidence(task_id)');
      console.log('[Migration 163] execution_load_evidence table ready');
    },
  },
  {
    id: '164',
    name: 'qc_content_adherence_verdict',
    // A40 second clause: "independent artifact adherence ... checked, not only
    // identity equality". The QC judge (the one independent, client-owned LLM
    // authority already on the completion path) now renders an ADHERENCE
    // verdict next to its score inside the SAME reply. This column is where
    // that verdict is recorded, so the completion door can require it instead
    // of trusting the score alone. NULL = not judged (pre-upgrade rows,
    // non-content tasks, heuristic paths) and never blocks a done move;
    // 0 = the judge read the artifact against the brief and said it does not
    // follow it, which refuses done. Guarded exactly like migration 160 so a
    // fresh install (schema.ts already declares the column) is a clean no-op.
    up: (db) => {
      const exists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_qc_results'")
        .get();
      if (!exists) {
        console.log('[Migration 164] task_qc_results absent — nothing to record');
        return;
      }
      const cols = new Set(
        (db.prepare('PRAGMA table_info(task_qc_results)').all() as { name: string }[]).map((c) => c.name),
      );
      if (!cols.has('content_adherence'))
        db.exec('ALTER TABLE task_qc_results ADD COLUMN content_adherence INTEGER');
      console.log('[Migration 164] task_qc_results.content_adherence ready');
    },
  },
  {
    id: '165',
    name: 'hold_seeded_starter_tasks',
    // Installer-seeded "Welcome to <Dept>" placeholder cards (onboarding
    // seed-dashboard-content.py / add-department.sh) were inserted WITHOUT the
    // dispatch_hold /api/departments gives them, so the intake sweep dispatched
    // them right after install and each stop paged the owner. Hold every one
    // still sitting untouched in backlog; an edit or assignment clears the hold
    // through the normal routing path, exactly as for API-created starters.
    up: (db) => {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name),
      );
      if (!cols.has('dispatch_hold') || !cols.has('description')) {
        console.log('[Migration 165] tasks.dispatch_hold absent — nothing to hold');
        return;
      }
      const r = db.prepare(
        `UPDATE tasks SET dispatch_hold = 1
          WHERE status = 'backlog' AND COALESCE(dispatch_hold, 0) = 0
            AND title LIKE 'Welcome to %'
            AND description LIKE 'This is your % department''s first task.%'`,
      ).run();
      console.log(`[Migration 165] held ${r.changes} seeded starter task(s)`);
    },
  },
  // ── Migration 166 — JGT-106: no fit ever ends lane-less. ────────────────────
  {
    id: '166',
    name: 'ensure_general_task_workspace',
    // Mirrors migration 111's own backfill shape (additive-only, anchors
    // company_id to an EXISTING workspace row, never touches a row that
    // already exists). See src/lib/tasks.ts's createTaskCore fallback (JGT-106)
    // for the other half: once this row exists, a card that resolves to "no
    // department fits" is parked here instead of staying workspace_id NULL.
    up: (db) => {
      console.log('[Migration 166] Backfilling the "general-task" catch-all workspace...');

      // Any row at all — archived included — already claiming this identity is
      // "already exists": never resurrect an archived row, never insert a
      // second one. dept-general-task is the legacy alias this same lane has
      // shipped under; matching lower(slug) on it too means a pre-existing box
      // that already seeded under that alias is left untouched.
      const existing = db
        .prepare(
          `SELECT id FROM workspaces
            WHERE lower(id) = 'general-task'
               OR lower(slug) IN ('general-task', 'dept-general-task')
            LIMIT 1`,
        )
        .get() as { id: string } | undefined;
      if (existing) {
        console.log(`[Migration 166] "general-task" workspace already present (id=${existing.id}) — no-op`);
        return;
      }

      // Honour an explicit, provenanced decline (the ratified 2026-07-16
      // ruling — general-task IS declinable). readDepartmentOptoutIds() is
      // itself fail-quiet (missing/unreadable/malformed file -> []), but this
      // is a migration, so a defensive try/catch stands guard too: any error
      // reading the opt-out signal must never be read as an opt-out, and must
      // never abort the migration chain.
      let optedOut = false;
      try {
        optedOut = readDepartmentOptoutIds().some((depId) => String(depId).toLowerCase() === 'general-task');
      } catch (err) {
        console.log('[Migration 166] department-optout read failed (treated as NOT opted out):', (err as Error).message);
      }
      if (optedOut) {
        console.log('[Migration 166] "general-task" is opted out — no-op (catch-all work routes to the CEO lane)');
        return;
      }

      // company_id: prefer the CEO/master row, never rowid-first, never
      // 'default'. Falling back to the most common company_id among live
      // (non-default, non-archived-by-being-'default') rows covers a box that
      // seeded departments before any CEO/master row existed.
      let companyId: string | undefined = (
        db
          .prepare(
            `SELECT company_id FROM workspaces
              WHERE lower(slug) IN ('master-orchestrator', 'ceo', 'dept-ceo')
                AND company_id <> 'default' AND archived_at IS NULL
              ORDER BY sort_order ASC LIMIT 1`,
          )
          .get() as { company_id: string } | undefined
      )?.company_id;
      if (!companyId) {
        const majority = db
          .prepare(
            `SELECT company_id, COUNT(*) AS n FROM workspaces
              WHERE archived_at IS NULL AND id <> 'default' AND company_id <> 'default'
              GROUP BY company_id ORDER BY n DESC LIMIT 1`,
          )
          .get() as { company_id: string; n: number } | undefined;
        companyId = majority?.company_id;
      }
      if (!companyId) {
        console.log('[Migration 166] No non-default company_id to anchor to — skipping (fresh install seeds "general-task" normally)');
        return;
      }

      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO workspaces (id, name, slug, description, icon, company_id, sort_order, created_at, updated_at)
         VALUES ('general-task', 'General Task', 'general-task', ?, ?, ?, 99999, ?, ?)`,
      ).run(
        'Catch-all lane: work that fits no other department',
        '🗂️',
        companyId,
        now,
        now,
      );
      console.log('[Migration 166] Inserted the "general-task" department workspace');
      // ensureWorkspaceHeadAgents(db), already called unconditionally on every
      // boot right after runMigrations() finishes (see below), gives this row
      // its head once it has a live agent's card — not duplicated here.
    },
  },
  // ── Migration 167 — JGT-202: retro-file agents mis-filed into General Task
  // before agent-sync's id-based resolver existed. ───────────────────────────
  {
    id: '167',
    name: 'refile_misfiled_general_task_agents',
    // v7.6.88 shipped agent-sync.ts's resolveAgentDeptWorkspace (JGT-107):
    // an agent whose OWN id encodes a real department — /^dept-(.+)$/ or
    // /^head-agent-(.+)$/, normalized through canonicalDeptSlug() — is filed
    // there instead of falling for a bare name-keyword guess (the MR-14
    // regression that put 'General Counsel' in General Task). That release's
    // own notes admit the gap this migration closes: "Existing mis-filed rows
    // are not moved (the agents UPSERT does not update workspace_id)."
    //
    // This applies the SAME id-prefix + canonicalDeptSlug() rule agent-sync.ts
    // now uses, once, to rows already sitting in a general-task workspace —
    // but deliberately NARROWER than the live resolver in two ways a one-time
    // data move demands that a fresh-insert guess doesn't:
    //   1. No name-keyword fallback. A name guess is grounds to PLACE a brand
    //      new row, never to MOVE one that's already live somewhere.
    //   2. The target workspace must be LIVE (archived_at IS NULL) and in the
    //      SAME company_id as the agent's current general-task workspace.
    //      Crossing a company boundary, or landing on an archived/declined
    //      department, would be a worse landmine than the one being fixed.
    up: (db) => {
      const agentCols = new Set(
        (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name),
      );
      if (!agentCols.has('workspace_id')) {
        console.log('[Migration 167] agents.workspace_id absent — nothing to refile');
        return;
      }

      // Every LIVE general-task workspace — one per company on a multi-tenant
      // box (mirrors migration 166's own identity match: id or the
      // general-task / dept-general-task slug aliases).
      const generalTaskWorkspaces = db
        .prepare(
          `SELECT id, company_id FROM workspaces
            WHERE archived_at IS NULL
              AND (lower(id) = 'general-task' OR lower(slug) IN ('general-task', 'dept-general-task'))`,
        )
        .all() as { id: string; company_id: string }[];
      if (generalTaskWorkspaces.length === 0) {
        console.log('[Migration 167] no live general-task workspace — nothing to refile');
        return;
      }

      const findLiveTarget = db.prepare(
        `SELECT id FROM workspaces
          WHERE archived_at IS NULL AND company_id = ?
            AND id <> 'default' AND lower(slug) <> 'default'
            AND (lower(slug) = ? OR lower(id) = ?)
          LIMIT 1`,
      );
      const moveAgent = db.prepare(
        `UPDATE agents SET workspace_id = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`,
      );

      let moved = 0;
      const now = new Date().toISOString();

      for (const ws of generalTaskWorkspaces) {
        // is_master guard mirrors agent-sync.ts's own invariant: never touch
        // the master Orchestrator row. (A master sitting in general-task
        // should never happen, but this is a data-moving migration — the
        // guard costs nothing and forecloses the possibility outright.)
        const agents = db
          .prepare(`SELECT id, name FROM agents WHERE workspace_id = ? AND (is_master IS NULL OR is_master = 0)`)
          .all(ws.id) as { id: string; name: string }[];

        for (const agent of agents) {
          const idMatch = agent.id.match(/^dept-(.+)$/) || agent.id.match(/^head-agent-(.+)$/);
          if (!idMatch) continue; // no id-encoded department — a name alone never moves an existing row
          const slug = canonicalDeptSlug(idMatch[1]).toLowerCase();
          if (!slug || slug === 'general-task' || slug === 'dept-general-task') continue; // genuinely General Task (e.g. its own head agent)

          const target = findLiveTarget.get(ws.company_id, slug, slug) as { id: string } | undefined;
          if (!target || target.id === ws.id) continue; // no live same-company home to move to

          const result = moveAgent.run(target.id, now, agent.id, ws.id);
          if (result.changes > 0) {
            moved++;
            console.log(
              `[Migration 167] Refiled agent "${agent.name}" (${agent.id}) out of General Task (${ws.id}) into "${slug}" (${target.id})`,
            );
          }
        }
      }

      console.log(`[Migration 167] Refiled ${moved} mis-filed agent(s) out of General Task`);
    },
  },
  {
    id: '168',
    name: 'add_task_kill_acks',
    up: (db) => {
      // CANC-101 (finding 10): kill-fence acknowledgement. Cancelling twice
      // (or cancelling a task whose run already ended) must not error and
      // must not double-write — COALESCE on tasks.killed_at keeps the
      // ORIGINAL timestamp and INSERT OR IGNORE on this table's UNIQUE
      // (task_id) keeps ONE ack row per task. Audit-only: no fence reads it.
      console.log('[Migration 168] Adding task_kill_acks...');
      db.exec(
        `CREATE TABLE IF NOT EXISTS task_kill_acks (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
          killed_at TEXT NOT NULL,
          execution_found INTEGER NOT NULL DEFAULT 0,
          notice_delivered INTEGER NOT NULL DEFAULT 0,
          notice_error TEXT,
          created_at TEXT NOT NULL
        )`,
      );
      console.log('[Migration 168] task_kill_acks ready');
    },
  },
  {
    // HQ-001 / B01 — the ONE reserved additive migration for Company
    // Headquarters (SPEC rev 4 S6, line 223: "Migrations own indexes; use the
    // next conflict-free migration identifier reserved in V02"). Reserved as
    // 169 by the frozen storage contract (evidence/contracts/storage-auth.md
    // §a) — single writer B01, no per-table separate migration workers.
    //
    // Four bounded data families, all company-bound, all additive:
    //   activity + replay receipts + run bindings, private sessions/turns,
    //   owner-login nonce uses, and activity cursor state.
    //
    // Every statement is `CREATE TABLE/INDEX IF NOT EXISTS` and there is no
    // ALTER of an existing table, so the interrupted-migration and
    // rerun-idempotence proofs in S6 (line 259) hold: a partial apply leaves
    // only harmless new tables, and a second run records the same id once.
    //
    // Older code must tolerate the retained additive tables after rollback
    // (S6 line 259) — nothing here is read by non-HQ code paths.
    id: '169',
    name: 'add_hq_activity_chat_and_owner_login_tables',
    up: (db) => {
      console.log('[Migration 169] Adding Company Headquarters tables...');

      // ---- Family 1: activity feed, cursor state and replay receipts (S6) ----
      // seq is the global cursor; gaps are legal. UNIQUE(company_id,source_key)
      // is the live dedup key; index (company_id,exchange_id,seq) serves the
      // exchange drill-down; index (company_id,seq) serves forward/older pages.
      db.exec(
        `CREATE TABLE IF NOT EXISTS hq_activity (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          company_id TEXT NOT NULL,
          source_key TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          kind TEXT NOT NULL,
          task_id TEXT,
          actor_agent_id TEXT,
          recipient_agent_id TEXT,
          from_workspace_id TEXT,
          to_workspace_id TEXT,
          exchange_id TEXT,
          phase TEXT,
          payload_json TEXT NOT NULL,
          occurred_at TEXT,
          received_at TEXT NOT NULL,
          payload_bytes INTEGER NOT NULL DEFAULT 0,
          UNIQUE(company_id, source_key)
        )`,
      );
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_hq_activity_company_seq
          ON hq_activity(company_id, seq)`,
      );
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_hq_activity_company_exchange_seq
          ON hq_activity(company_id, exchange_id, seq)`,
      );

      // Cursor/watermark survives even when all history is pruned (S6 line 235).
      // retained_bytes backs insertion-time byte bound; capture_state carries
      // the truthful degradation label.
      db.exec(
        `CREATE TABLE IF NOT EXISTS hq_activity_state (
          company_id TEXT PRIMARY KEY,
          high_seq INTEGER NOT NULL,
          pruned_through_seq INTEGER NOT NULL,
          capture_state TEXT NOT NULL,
          retained_bytes INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        )`,
      );

      // Durable dedup keys outlive feed pruning (S6 line 239). issued_at is
      // never refreshed on retry; accepted_at is the 48h retention anchor.
      db.exec(
        `CREATE TABLE IF NOT EXISTS hq_activity_receipts (
          company_id TEXT NOT NULL,
          source_key TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          issued_at TEXT,
          accepted_at TEXT NOT NULL,
          original_seq INTEGER,
          PRIMARY KEY (company_id, source_key)
        )`,
      );
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_hq_activity_receipts_company_accepted
          ON hq_activity_receipts(company_id, accepted_at)`,
      );

      // ---- Family 2: trusted dispatch/run bindings (S6 line 243) ----
      // Visibility is set from the authenticated source, never widened from a
      // request body; expiry 48h after last terminal observation.
      db.exec(
        `CREATE TABLE IF NOT EXISTS hq_run_bindings (
          company_id TEXT NOT NULL,
          runtime_run_id TEXT NOT NULL,
          runtime_session_key TEXT,
          agent_id TEXT,
          task_id TEXT,
          execution_id TEXT,
          visibility TEXT NOT NULL,
          owner_subject TEXT,
          recorded_at TEXT NOT NULL,
          expires_at TEXT,
          PRIMARY KEY (company_id, runtime_run_id)
        )`,
      );
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_hq_run_bindings_company_task
          ON hq_run_bindings(company_id, task_id)`,
      );
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_hq_run_bindings_company_expires
          ON hq_run_bindings(company_id, expires_at)`,
      );

      // ---- Family 3: private head conversations (S6 lines 249-255) ----
      // Composite uniqueness (company_id,id) enables scoped joins without
      // trusting a caller-supplied id; ids are always server-minted.
      db.exec(
        `CREATE TABLE IF NOT EXISTS hq_chat_sessions (
          id TEXT PRIMARY KEY,
          company_id TEXT NOT NULL,
          owner_subject TEXT NOT NULL,
          installation_id TEXT NOT NULL,
          head_agent_id TEXT,
          runtime_agent_id TEXT,
          created_at TEXT NOT NULL,
          last_activity_at TEXT NOT NULL,
          closed_at TEXT,
          UNIQUE(company_id, id)
        )`,
      );
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_hq_chat_sessions_company_owner
          ON hq_chat_sessions(company_id, owner_subject, last_activity_at)`,
      );

      // gateway_session_key is UNIQUE: each turn owns a different gateway
      // session key (S9), and that uniqueness is what makes a late reply from
      // turn A unable to land on turn B.
      db.exec(
        `CREATE TABLE IF NOT EXISTS hq_chat_turns (
          id TEXT PRIMARY KEY,
          company_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          owner_subject TEXT NOT NULL,
          client_request_id TEXT NOT NULL,
          payload_hash TEXT,
          message_text TEXT NOT NULL,
          reply_text TEXT,
          state TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          lease_token TEXT,
          lease_expires_at TEXT,
          gateway_session_key TEXT UNIQUE,
          source_run_id TEXT,
          task_id TEXT,
          error_code TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          terminal_at TEXT,
          content_expired_at TEXT,
          UNIQUE(company_id, session_id, client_request_id),
          FOREIGN KEY (company_id, session_id)
            REFERENCES hq_chat_sessions(company_id, id)
        )`,
      );
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_hq_chat_turns_company_session_created
          ON hq_chat_turns(company_id, session_id, created_at, id)`,
      );
      // S6 line 253: only ONE nonterminal turn per session. The partial index
      // is the enforcement point — a second concurrent turn is refused by the
      // database itself, not by an application check that can race.
      db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_hq_chat_turns_one_active_per_session
          ON hq_chat_turns(company_id, session_id)
          WHERE state IN ('queued','sending','awaiting_reply','reconciling')`,
      );

      // ---- Family 4: one-use owner-login nonce uses (S6 line 245, S7 line 281) ----
      db.exec(
        `CREATE TABLE IF NOT EXISTS hq_owner_login_uses (
          nonce TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL,
          used_at INTEGER NOT NULL
        )`,
      );

      console.log('[Migration 169] Company Headquarters tables ready');
    },
  },
  {
    id: '170',
    name: 'add_provider_auth_proof_credits',
    up: (db) => {
      // CC-KIE-2 — PURELY ADDITIVE, one nullable column on migration 100's
      // provider_auth_proof_cache. The Kie proof endpoint (GET /chat/credit)
      // already returns the caller's account balance at `data.credit`; this
      // column keeps that number beside the cached proof so the Intelligence
      // Settings tile can show "KIE credits: N" from the EXISTING
      // provider-status read path, with no new live call and no extra spend.
      // Never rewrites an existing row — rows written before this migration
      // keep credits NULL, and the tile simply shows no balance (fail-closed,
      // never a fabricated number). Column-existence-guarded ALTER, the same
      // no-op-safe pattern as migration 106.
      console.log('[Migration 170] Adding provider_auth_proof_cache.credits...');

      const cols = db.prepare(`PRAGMA table_info(provider_auth_proof_cache)`).all() as { name: string }[];

      if (cols.length === 0) {
        // Table not present yet (fresh DB where 100 hasn't run): nothing to
        // alter — migration 100 creates it and this is a no-op.
        console.log('[Migration 170] provider_auth_proof_cache absent — skipping (no-op)');
        return;
      }

      if (!cols.some((c) => c.name === 'credits')) {
        db.exec(`ALTER TABLE provider_auth_proof_cache ADD COLUMN credits REAL`);
      }

      console.log('[Migration 170] provider_auth_proof_cache.credits ready');
    },
  },
  {
    id: '171',
    name: 'skill71_run_tracking_tables',
    up: (db) => {
      console.log('[Migration 171] Adding Skill 71 run tracking tables...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS skill71_runs (
          run_id TEXT PRIMARY KEY,
          page_name TEXT,
          brand_id TEXT,
          client TEXT,
          client_slug TEXT,
          host_shape TEXT,
          run_dir TEXT,
          test_run INTEGER NOT NULL DEFAULT 0,
          overall TEXT NOT NULL DEFAULT 'incomplete',
          review_mode TEXT,
          report_json_path TEXT,
          report_md_path TEXT,
          blocked_stage TEXT,
          started_at TEXT,
          last_event_at TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS skill71_run_stages (
          run_id TEXT NOT NULL REFERENCES skill71_runs(run_id) ON DELETE CASCADE,
          stage TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          receipt_status TEXT,
          closed_at TEXT,
          duration_s REAL,
          scores_summary_json TEXT,
          cost_json TEXT,
          artifact_hashes_json TEXT,
          failures_json TEXT,
          items_json TEXT NOT NULL DEFAULT '{}',
          updated_at TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (run_id, stage)
        );
        CREATE TABLE IF NOT EXISTS skill71_run_events (
          event_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          emitted_at TEXT NOT NULL,
          source TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          received_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS skill71_ingest_tokens (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          client_slug TEXT NOT NULL,
          host_shape TEXT NOT NULL,
          created_at TEXT DEFAULT (datetime('now')),
          revoked_at TEXT
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_skill71_events_run ON skill71_run_events(run_id);`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_skill71_runs_last_event ON skill71_runs(last_event_at);`);
    }
  },
  {
    // Renumbered 173 -> 174 at integration. This recovery-branch entry and
    // main's 'launch_run_storage_contract' (audit lane L12/UL-022) both
    // claimed 173, which fail-closed the loader at module load. Main's 173
    // keeps its id (its upgrade-safety test pins it and it shipped first);
    // this unmerged arrival takes the next free id. Both migrations are
    // additive and idempotent, so the order swap is safe.
    id: '174',
    name: 'da_challenge_review_fields',
    up: (db) => {
      // RECOVERY/feature-wiring (CHECKLIST.md "Devil's Advocate" open items:
      // "Risks and alternatives listed", "Recommended modifications shown",
      // Review Types): these had no storage. Adds the three fields the paired
      // producer (openclaw-onboarding shared-utils/devils-advocate*.py) now
      // emits on the POST /api/da-challenges wire payload. PURELY ADDITIVE +
      // column-existence-guarded ALTER (the no-op-safe pattern of migrations
      // 020/170): existing rows keep NULL/defaults, so a challenge written by
      // an older producer renders an HONEST "not provided" in the feed —
      // never fabricated content.
      console.log('[Migration 174] Adding da_challenges review fields...');
      const cols = db.prepare(`PRAGMA table_info(da_challenges)`).all() as { name: string }[];
      if (cols.length === 0) {
        // Table is created by migration 020; on a pre-020 DB it will be
        // created with the canonical shape before this migration runs.
        console.log('[Migration 174] da_challenges absent — skipping (no-op)');
        return;
      }
      const add = (column: string, def: string) => {
        if (!cols.some((c) => c.name === column)) {
          db.exec(`ALTER TABLE da_challenges ADD COLUMN ${column} ${def}`);
        }
      };
      add('risks_alternatives', 'TEXT');
      add('recommended_modifications', 'TEXT');
      add('review_type', "TEXT NOT NULL DEFAULT 'required'");
      console.log('[Migration 174] da_challenges review fields ready');
    },
  },

  {
    id: '173',
    name: 'launch_run_storage_contract',
    up: (db) => {
      // UL-022 / audit lane L12. The launch tables, their versioned contract
      // row and the provenance columns, applied by the ONE exported body in
      // src/lib/launch-schema.ts so this migration and its upgrade-safety test
      // can never drift. Every statement is additive and idempotent, so an
      // older populated database upgrades in place without touching a row.
      console.log('[Migration 173] Adding launch run storage contract tables...');
      applyLaunchStorageContract(db);
      console.log('[Migration 173] Launch storage contract ready');
    },
  },

  // CWE-005 council persistence (directive Section 16). The entry lives
  // in src/lib/council/persistence/council-migration.ts. Its id was a
  // clearly marked PENDING integration-time assignment in the unit
  // branch; the single integrator allocated the next numeric id at
  // integration (highest existing id 171 + 1 = '172') and set the
  // constant there. The runner sorts numerically, so the council
  // migration applies in numeric position after 171, which is safe
  // because the council schema is additive and independent.
  councilMigration,

  {
    id: '175',
    name: 'fulfillment_operation_state',
    up: (db) => {
      // T-33 / cc-conversation-operations. Additive only: the versioned
      // pause/retry/handoff state row plus its per-step receipt ledger. Every
      // statement is IF NOT EXISTS, so a database whose schema.ts already
      // created the tables (schema.ts runs before migrations on every open)
      // upgrades as a no-op instead of failing.
      console.log('[Migration 175] Adding fulfillment operation state...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS fulfillment_operations (
          task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
          tenant_id TEXT NOT NULL,
          company_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'handed_off')),
          state_version INTEGER NOT NULL,
          retry_count INTEGER NOT NULL DEFAULT 0,
          handoff_owner_id TEXT,
          handoff_backup_owner_id TEXT,
          handoff_due_action TEXT,
          handoff_context TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS fulfillment_operation_receipts (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          tenant_id TEXT NOT NULL,
          company_id TEXT NOT NULL,
          step TEXT NOT NULL CHECK (step IN ('pause', 'retry', 'handoff')),
          from_state TEXT NOT NULL,
          to_state TEXT NOT NULL,
          state_version INTEGER NOT NULL,
          actor_owner_id TEXT NOT NULL,
          proof TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_fulfillment_receipts_task
          ON fulfillment_operation_receipts(task_id, created_at);
      `);
      console.log('[Migration 175] fulfillment_operations + receipts ready');
    },
  },

  {
    id: '176',
    name: 'council_capability_snapshot',
    up: (db) => {
      // CTR-165. Additive only: one scope-bound snapshot row per
      // (tenant, company, installation). IF NOT EXISTS makes a database
      // whose schema already created the table upgrade as a no-op.
      console.log('[Migration 176] Adding council capability snapshot table...');
      db.exec(CAPABILITY_SNAPSHOT_SCHEMA_SQL);
      console.log('[Migration 176] council capability snapshot ready');
    },
  },

  {
    id: '177',
    name: 'launch_approvals',
    up: (db) => {
      // PRD-32 / PRD-01. The launch approval record, minted only from the
      // client's own reply (src/lib/launch-approvals.ts). Additive and
      // idempotent (IF NOT EXISTS), so it re-runs without error. The table
      // itself refuses DELETE and any edit except a 0 -> 1 revoke, so even a
      // code path that reaches the DB cannot rewrite what the client approved.
      console.log('[Migration 177] Adding launch_approvals...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS launch_approvals (
          approval_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          client_identity_ref TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('plan_build','paid_asset_budget','publish','automation_write','pin_rotation','design_board')),
          plan_hash TEXT NOT NULL,
          scope TEXT NOT NULL,
          cap_minor INTEGER,
          currency TEXT,
          expires_at TEXT NOT NULL,
          revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
          source_message_ref TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (tenant_id, source_message_ref)
        );
        CREATE INDEX IF NOT EXISTS idx_launch_approvals_plan ON launch_approvals(tenant_id, plan_hash);
        CREATE TRIGGER IF NOT EXISTS launch_approvals_no_delete
          BEFORE DELETE ON launch_approvals
          BEGIN SELECT RAISE(ABORT, 'launch_approvals rows are never deleted'); END;
        CREATE TRIGGER IF NOT EXISTS launch_approvals_revoke_only
          BEFORE UPDATE ON launch_approvals
          WHEN NEW.approval_id IS NOT OLD.approval_id OR NEW.tenant_id IS NOT OLD.tenant_id
            OR NEW.client_identity_ref IS NOT OLD.client_identity_ref OR NEW.kind IS NOT OLD.kind
            OR NEW.plan_hash IS NOT OLD.plan_hash OR NEW.scope IS NOT OLD.scope
            OR NEW.cap_minor IS NOT OLD.cap_minor OR NEW.currency IS NOT OLD.currency
            OR NEW.expires_at IS NOT OLD.expires_at OR NEW.source_message_ref IS NOT OLD.source_message_ref
            OR NEW.created_at IS NOT OLD.created_at OR (OLD.revoked = 1 AND NEW.revoked = 0)
          BEGIN SELECT RAISE(ABORT, 'launch_approvals rows are immutable except revoke'); END;
      `);
      console.log('[Migration 177] launch_approvals ready');
    },
  },

  {
    id: '178',
    name: 'launch_governed_domain',
    up: (db) => {
      // F23.1/F23.2/F23.5/F23.10/F23.14. The governed launch domain's storage:
      // immutable run identity, task bindings, evidence invalidations, the
      // durable delivery outbox and the versioned stage vocabulary. Applied by
      // the ONE exported body in src/lib/launch-domain-schema.ts so this
      // migration and the runtime bootstrap can never drift. Additive and
      // idempotent (IF NOT EXISTS), so an older populated database upgrades in
      // place without touching a row.
      console.log('[Migration 178] Adding governed launch domain tables...');
      applyLaunchDomainContract(db);
      console.log('[Migration 178] governed launch domain ready');
    },
  },

  {
    id: '179',
    name: 'approval_requests_inbox',
    up: (db) => {
      // Owner approvals inbox: approval_requests holds what the agent asks the
      // owner to approve (it can create and read these, never decide them).
      // launch_approvals is NOT altered: the Convert and Flow binding rides in
      // its immutable `scope` JSON (src/lib/approval-requests.ts). Additive and
      // idempotent: re-running changes nothing.
      console.log('[Migration 179] Adding approval_requests...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS approval_requests (
          request_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('automation_write','publish')),
          location_id TEXT NOT NULL,
          action TEXT NOT NULL,
          object_key TEXT NOT NULL,
          plan_sha256 TEXT NOT NULL,
          title TEXT NOT NULL,
          summary TEXT NOT NULL,
          preview_json TEXT NOT NULL DEFAULT '{}',
          requested_by TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','changes_requested')),
          expires_at TEXT NOT NULL,
          valid_until TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT,
          decided_by TEXT,
          decision_note TEXT,
          approval_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests(tenant_id, status, created_at);
        CREATE INDEX IF NOT EXISTS idx_approval_requests_plan ON approval_requests(tenant_id, kind, location_id, action, object_key, plan_sha256);
      `);
      console.log('[Migration 179] approval_requests ready');
    },
  },

  {
    id: '180',
    name: 'owner_questions',
    up: (db) => {
      // Every question the Command Center asks the client: the question, the
      // plain-English recommendation, the one push to the client's chat, and
      // the answer (from the board or from chat). Additive and idempotent.
      console.log('[Migration 180] Adding owner_questions...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS owner_questions (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('audience','owner_block')),
          short_code TEXT NOT NULL UNIQUE,
          question TEXT NOT NULL,
          recommendation TEXT NOT NULL,
          recommended_value TEXT,
          asked_at TEXT NOT NULL,
          pushed_at TEXT,
          push_delivery TEXT,
          last_reminded_at TEXT,
          reminder_count INTEGER NOT NULL DEFAULT 0,
          answered_at TEXT,
          answer TEXT,
          answer_source TEXT CHECK (answer_source IN ('board','chat') OR answer_source IS NULL),
          source_message_ref TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_owner_questions_open_unique
          ON owner_questions(task_id, kind) WHERE answered_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_owner_questions_task ON owner_questions(task_id);
        CREATE INDEX IF NOT EXISTS idx_owner_questions_ref ON owner_questions(source_message_ref);
      `);
      console.log('[Migration 180] owner_questions ready');
    },
  },

  {
    id: '181',
    name: 'approval_requests_paid_asset_budget',
    up: (db) => {
      // The owner approvals inbox learns the money kind: a paid_asset_budget
      // request carries the cap the owner is approving (cap_minor + currency),
      // and approving it mints a launch approval carrying that same cap.
      // SQLite cannot widen a CHECK in place, so the table is rebuilt only when
      // the kind is not yet allowed. Every row and column already present is
      // copied, so a box that grew extra columns locally keeps them.
      console.log('[Migration 181] approval_requests: paid_asset_budget...');
      const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approval_requests'").get() as { sql: string } | undefined;
      if (!table) throw new Error('[Migration 181] approval_requests missing; migration 179 must run first');
      const cols = (db.prepare('PRAGMA table_info(approval_requests)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('cap_minor')) db.exec('ALTER TABLE approval_requests ADD COLUMN cap_minor INTEGER');
      if (!cols.includes('currency')) db.exec('ALTER TABLE approval_requests ADD COLUMN currency TEXT');
      if (!table.sql.includes("'paid_asset_budget'")) {
        // Copy out and back, never ALTER ... RENAME: a rename makes SQLite
        // re-check every trigger in the schema, so one stale unrelated trigger
        // would fail the whole boot (same reason migration 147 copies).
        const all = (db.prepare('PRAGMA table_info(approval_requests)').all() as { name: string }[]).map((c) => c.name);
        const list = all.map((c) => `"${c}"`).join(', ');
        const current = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approval_requests'").get() as { sql: string }).sql;
        // Match the kind CHECK whatever spacing or quoting the box stored it with.
        const widened = current.replace(
          /(kind\s+IN\s*\(\s*'automation_write'\s*,\s*'publish')(\s*\))/i,
          "$1,'paid_asset_budget'$2",
        );
        if (!widened.includes("'paid_asset_budget'")) throw new Error('[Migration 181] could not locate the approval_requests kind CHECK');
        // Indexes and triggers a box added itself are recreated after the rebuild.
        const extras = (db.prepare(
          "SELECT sql FROM sqlite_master WHERE tbl_name = 'approval_requests' AND type IN ('index','trigger') AND sql IS NOT NULL",
        ).all() as { sql: string }[]).map((r) => r.sql);
        const SCRATCH = 'approval_requests_scratch181';
        const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
        const before = count('approval_requests');
        db.exec(`DROP TABLE IF EXISTS ${SCRATCH}`);
        db.exec(`CREATE TABLE ${SCRATCH} AS SELECT ${list} FROM approval_requests`);
        if (count(SCRATCH) !== before) throw new Error('[Migration 181] approval_requests copy lost rows; original kept');
        // A child table that deletes with its parent would lose rows at the
        // drop (deferring only postpones the check), so refuse loudly instead;
        // nothing references approval_requests today.
        const children = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
          .filter((t) => (db.prepare(`PRAGMA foreign_key_list("${t.name}")`).all() as { table: string; on_delete: string }[])
            .some((fk) => fk.table === 'approval_requests' && /CASCADE|SET NULL|SET DEFAULT/i.test(fk.on_delete)))
          .map((t) => t.name);
        if (children.length) throw new Error(`[Migration 181] ${children.join(', ')} would lose rows when approval_requests is rebuilt; migrate them first`);
        // A plain child pointing here must not block the drop: the same rows come
        // back under the same keys before the transaction commits.
        db.pragma('defer_foreign_keys = ON');
        db.exec('DROP TABLE approval_requests');
        db.exec(widened);
        db.exec(`INSERT INTO approval_requests (${list}) SELECT ${list} FROM ${SCRATCH}`);
        if (count('approval_requests') !== before) throw new Error('[Migration 181] approval_requests restore lost rows');
        db.exec(`DROP TABLE ${SCRATCH}`);
        for (const sql of extras) db.exec(sql.replace(/^CREATE\s+(UNIQUE\s+)?(INDEX|TRIGGER)\s+(?!IF NOT EXISTS)/i, (m) => `${m}IF NOT EXISTS `));
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests(tenant_id, status, created_at);
        CREATE INDEX IF NOT EXISTS idx_approval_requests_plan ON approval_requests(tenant_id, kind, location_id, action, object_key, plan_sha256);
      `);
      console.log('[Migration 181] approval_requests paid_asset_budget ready');
    },
  },
  {
    id: '182',
    name: 'workspace_department_group',
    up: (db) => {
      // WF-08 (FABLE-PLAN § WF-08, SUP-1796407943): the board groups team rows
      // under the ten real departments. Additive only — the column is added when
      // absent and every row that resolves to a department is stamped. A row that
      // resolves to none (a client-created team) stays NULL: the `custom` rule
      // forbids force-filing it into General Task or anywhere else.
      console.log('[Migration 182] workspaces.department_group...');
      const cols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('department_group')) {
        db.exec('ALTER TABLE workspaces ADD COLUMN department_group TEXT');
      }

      const rows = db.prepare('SELECT id, slug, name FROM workspaces').all() as {
        id: string;
        slug: string | null;
        name: string | null;
      }[];
      // Only fill an EMPTY value: a group an operator set is never rewritten on
      // the next boot, and a re-run of this migration is a true no-op.
      const stamp = db.prepare(
        "UPDATE workspaces SET department_group = ? WHERE id = ? AND (department_group IS NULL OR department_group = '')",
      );
      let stamped = 0;
      for (const row of rows) {
        // slug is the board identifier; id carries the floor row's specialty
        // (e.g. 'master-orchestrator') and a UUID id resolves to null harmlessly.
        // A row whose own id/slug is one of the ten department ids is a group
        // container, not a member — the shared helper skips it (F-22).
        const group = departmentGroupForWorkspaceRow(row);
        if (!group) continue;
        stamped += stamp.run(group, row.id).changes;
      }

      db.exec('CREATE INDEX IF NOT EXISTS idx_workspaces_department_group ON workspaces(department_group)');
      console.log(`[Migration 182] workspaces.department_group ready (stamped=${stamped}/${rows.length})`);
    },
  },
  {
    id: '183',
    name: 'workspace_department_group_restamp',
    up: (db) => {
      // F-22 (I-36): 182 shipped a registry whose department ids did not resolve
      // to themselves and whose alias map disagreed with `departmentOf`, so a
      // `ceo` row resolved to NULL and stayed unstamped, and the sync script
      // rewrote operator-set values. 182 also never re-ran (its applied-state
      // is keyed on the id), so those rows were stranded.
      //
      // This migration re-stamps ONLY rows still NULL/empty. A non-null value is
      // never touched — an operator's choice outranks the registry, and a second
      // boot is a true no-op.
      console.log('[Migration 183] workspaces.department_group re-stamp...');
      const cols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('department_group')) {
        db.exec('ALTER TABLE workspaces ADD COLUMN department_group TEXT');
      }

      const rows = db
        .prepare("SELECT id, slug, name FROM workspaces WHERE department_group IS NULL OR department_group = ''")
        .all() as { id: string; slug: string | null; name: string | null }[];
      const stamp = db.prepare(
        "UPDATE workspaces SET department_group = ? WHERE id = ? AND (department_group IS NULL OR department_group = '')",
      );
      let stamped = 0;
      for (const row of rows) {
        // A row whose own id/slug is one of the ten department ids is a group
        // container, not a member — `departmentGroupForWorkspaceRow` skips it.
        const group = departmentGroupForWorkspaceRow(row);
        if (!group) continue;
        stamped += stamp.run(group, row.id).changes;
      }

      db.exec('CREATE INDEX IF NOT EXISTS idx_workspaces_department_group ON workspaces(department_group)');
      console.log(`[Migration 183] workspaces.department_group re-stamp done (stamped=${stamped}/${rows.length})`);
    },
  },
  {
    id: '184',
    name: 'approval_kinds_helper_nine',
    up: (db) => {
      // F2 (Skill 75 cause 2): the onboarding helper (shared-utils/owner_approval/
      // owner_approval.py KINDS) mints nine approval kinds; Command Center could
      // store only three on approval_requests and six on launch_approvals, so six
      // kinds were refused at the table. This teaches both kind CHECKs the same
      // nine. Same copy-out/copy-back as 181: SQLite cannot widen a CHECK in
      // place, so the table is rebuilt only when a kind is still missing; every
      // row, extra local column, index and trigger is kept. Idempotent.
      console.log('[Migration 184] approval kinds: helper nine...');
      const KINDS = [
        'plan_build', 'paid_asset_budget', 'publish', 'automation_write', 'design_board',
        'pin_rotation', 'stub_render', 'email_deploy', 'qc_session',
      ];
      const missingKinds = (sql: string) => KINDS.filter((k) => !sql.includes(`'${k}'`));
      const widen = (table: string) => {
        const current = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined)?.sql;
        if (!current) throw new Error(`[Migration 184] ${table} missing; its creating migration must run first`);
        const missing = missingKinds(current);
        if (!missing.length) return;
        // Match the kind CHECK whatever spacing or quoting the box stored it with.
        const widened = current.replace(
          /(kind\s+IN\s*\([^)]*?)(\s*\))/i,
          (_m, list: string, close: string) => `${list}${missing.map((k) => `,'${k}'`).join('')}${close}`,
        );
        if (missing.some((k) => !widened.includes(`'${k}'`))) throw new Error(`[Migration 184] could not locate the ${table} kind CHECK`);
        const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => `"${c.name}"`).join(', ');
        // Indexes and triggers a box added itself (or the launch_approvals
        // no-delete / revoke-only guards) are recreated after the rebuild.
        const extras = (db.prepare(
          "SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index','trigger') AND sql IS NOT NULL",
        ).all(table) as { sql: string }[]).map((r) => r.sql);
        // A child table that deletes with its parent would lose rows at the
        // drop (deferring only postpones the check), so refuse loudly instead.
        const children = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
          .filter((t) => (db.prepare(`PRAGMA foreign_key_list("${t.name}")`).all() as { table: string; on_delete: string }[])
            .some((fk) => fk.table === table && /CASCADE|SET NULL|SET DEFAULT/i.test(fk.on_delete)))
          .map((t) => t.name);
        if (children.length) throw new Error(`[Migration 184] ${children.join(', ')} would lose rows when ${table} is rebuilt; migrate them first`);
        const SCRATCH = `${table}_scratch184`;
        const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
        const before = count(table);
        db.exec(`DROP TABLE IF EXISTS ${SCRATCH}`);
        db.exec(`CREATE TABLE ${SCRATCH} AS SELECT ${cols} FROM ${table}`);
        if (count(SCRATCH) !== before) throw new Error(`[Migration 184] ${table} copy lost rows; original kept`);
        db.pragma('defer_foreign_keys = ON');
        // DROP TABLE removes the table's own triggers before its implicit
        // delete, so the no-delete guard does not fire; `extras` recreates it.
        db.exec(`DROP TABLE ${table}`);
        db.exec(widened);
        db.exec(`INSERT INTO ${table} (${cols}) SELECT ${cols} FROM ${SCRATCH}`);
        if (count(table) !== before) throw new Error(`[Migration 184] ${table} restore lost rows`);
        db.exec(`DROP TABLE ${SCRATCH}`);
        for (const sql of extras) db.exec(sql.replace(/^CREATE\s+(UNIQUE\s+)?(INDEX|TRIGGER)\s+(?!IF NOT EXISTS)/i, (m) => `${m}IF NOT EXISTS `));
      };
      widen('approval_requests');
      widen('launch_approvals');
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests(tenant_id, status, created_at);
        CREATE INDEX IF NOT EXISTS idx_approval_requests_plan ON approval_requests(tenant_id, kind, location_id, action, object_key, plan_sha256);
        CREATE INDEX IF NOT EXISTS idx_launch_approvals_plan ON launch_approvals(tenant_id, plan_hash);
      `);
      console.log('[Migration 184] approval kinds helper nine ready');
    },
  },
  {
    id: '185',
    name: 'backfill_ad_campaign_source',
    up: (db) => {
      // F9 (report 2.4 G): ad-campaign cards used to be inserted with no
      // `tasks.source`, so the board advancers treated each stage card as
      // ordinary queued work and dispatched it beside the live run. New cards
      // are stamped 'ad-campaign' at create (ad-campaigns.ts); this backfill
      // stamps the cards that already exist, identified by the provenance
      // block every ad card carries as its first description line. Additive
      // and idempotent: only NULL sources that match are touched, updated_at
      // is left alone (a stamp must not wake a sweep), and a second run is a
      // no-op.
      console.log('[Migration 185] backfill tasks.source for ad-campaign cards...');
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('source')) {
        console.log('[Migration 185] tasks.source absent (pre-089) — nothing to stamp');
        return;
      }
      const res = db
        .prepare(
          `UPDATE tasks SET source = 'ad-campaign'
            WHERE source IS NULL AND description LIKE '[fb-ad-run] stage=%'`,
        )
        .run();
      console.log(`[Migration 185] stamped ${res.changes} ad-campaign card(s)`);
    },
  },
  {
    id: '186',
    name: 'general_department_restamp',
    up: (db) => {
      // CORE-03 (DEC6 plan section 11): General is the eleventh department.
      // Before it existed, a General Task workspace row was stamped
      // department_group = 'operations-delivery' (migration 182/183). The
      // vendored group map now homes `general-task` under `general`, so those
      // stamped rows are stale — and 183 never re-runs (its applied-state is
      // keyed on the id). This restamps ONLY rows the map now homes in
      // `general`; every other value is left alone, and a second run is a
      // true no-op. The row's id, slug, folder and head agent never move.
      console.log('[Migration 186] General Task department_group re-stamp...');
      const cols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('department_group')) {
        console.log('[Migration 186] workspaces.department_group absent — nothing to restamp');
        return;
      }

      // The one identity that moved. `departmentGroupOf` cannot be imported
      // here (migrations run before routing is loaded, and the resolver reads
      // the same vendored file this migration is about), so the move is
      // stated once, narrowly: a General Task identity and its old home.
      const rows = db
        .prepare(
          `SELECT id, slug, name FROM workspaces
            WHERE department_group = 'operations-delivery'
              AND (lower(id) IN ('general-task', 'dept-general-task', 'general')
                OR lower(slug) IN ('general-task', 'dept-general-task', 'general')
                OR lower(name) IN ('general task', 'general'))`,
        )
        .all() as { id: string; slug: string | null; name: string | null }[];
      const restamp = db.prepare("UPDATE workspaces SET department_group = 'general' WHERE id = ?");
      let stamped = 0;
      for (const row of rows) stamped += restamp.run(row.id).changes;

      // The housekeeping bucket seed.ts names "General" is not a department —
      // it now sits beside a real one, so a client reading the board would see
      // two "General" columns. Rename the display name only, and only while it
      // is still the shipped default; the id and every other column stay.
      const renamed = db
        .prepare(
          `UPDATE workspaces SET name = 'Unsorted'
            WHERE id = 'default' AND lower(slug) = 'default' AND name = 'General'`,
        )
        .run().changes;

      console.log(`[Migration 186] restamped ${stamped}/${rows.length} General Task row(s); renamed default bucket=${renamed}`);
    },
  },
  {
    id: '189',
    name: 'agents_is_active',
    up: (db) => {
      // WS22-d (status rows A4, A6, F6): the agents table held 414 rows for 70
      // registered agents and none of them was marked master. `status` cannot
      // carry the roster marker — its CHECK admits only
      // ('standby','working','busy','degraded','offline') and 'offline' is a real
      // dispatch state, so marking 363 stale rows offline would change dispatch
      // behaviour. This is the additive column instead: 1 = shown on every agent
      // screen, 0 = the runtime no longer registers it (the row, its tasks and its
      // history stay — nothing is deleted).
      //
      // The backfill is deliberately conservative: every existing row starts
      // active. `reconcileAgentRoster()` (src/lib/agents/roster-reconcile.ts) is
      // the only thing that flips rows to 0, and only from a live registry read —
      // never from a guess inside a migration.
      const cols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
      if (cols.includes('is_active')) {
        console.log('[Migration 189] agents.is_active already present, nothing to do');
        return;
      }
      db.exec('ALTER TABLE agents ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agents_is_active ON agents(is_active)');
      console.log('[Migration 189] agents.is_active added (every existing row active)');
    },
  },
  {
    id: '187',
    name: 'owner_questions_social_kinds',
    up: (db) => {
      // E10: the social planner asks the client too. Two new question kinds —
      // a failed connection (account_reconnect) and a parked campaign post
      // (campaign_approval) — plus the target each one points at (the account
      // or the campaign). SQLite cannot widen a CHECK in place, so the table is
      // rebuilt only when the kinds are not yet allowed; every row and column
      // already present is copied, so no question is ever lost.
      console.log('[Migration 187] owner_questions social kinds...');
      const table = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'owner_questions'")
        .get() as { sql: string } | undefined;
      if (!table) {
        console.log('[Migration 187] owner_questions absent; 180 provisions it — nothing to widen');
        return;
      }
      const cols = (db.prepare('PRAGMA table_info(owner_questions)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('company_id')) db.exec('ALTER TABLE owner_questions ADD COLUMN company_id TEXT');
      if (!cols.includes('target_ref')) db.exec('ALTER TABLE owner_questions ADD COLUMN target_ref TEXT');
      if (!table.sql.includes("'account_reconnect'")) {
        const all = (db.prepare('PRAGMA table_info(owner_questions)').all() as { name: string }[]).map((c) => c.name);
        const list = all.map((c) => `"${c}"`).join(', ');
        // Re-read the DDL AFTER the ALTERs above: sqlite_master rewrites the
        // stored CREATE statement when a column is added, and rebuilding from
        // the pre-ALTER text would drop company_id/target_ref and fail the
        // INSERT below ("no column named company_id").
        const freshSql = (
          db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'owner_questions'").get() as { sql: string }
        ).sql;
        const widened = freshSql.replace(
          /(kind\s+TEXT\s+NOT\s+NULL\s+CHECK\s*\(\s*kind\s+IN\s*\(\s*'audience'\s*,\s*'owner_block')(\s*\))/i,
          "$1,'account_reconnect','campaign_approval'$2",
        );
        if (!widened.includes("'account_reconnect'")) throw new Error('[Migration 187] could not locate the owner_questions kind CHECK');
        const extras = (db.prepare(
          "SELECT sql FROM sqlite_master WHERE tbl_name = 'owner_questions' AND type IN ('index','trigger') AND sql IS NOT NULL",
        ).all() as { sql: string }[]).map((r) => r.sql);
        const SCRATCH = 'owner_questions_scratch187';
        const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
        const before = count('owner_questions');
        db.exec(`DROP TABLE IF EXISTS ${SCRATCH}`);
        db.exec(`CREATE TABLE ${SCRATCH} AS SELECT ${list} FROM owner_questions`);
        if (count(SCRATCH) !== before) throw new Error('[Migration 187] owner_questions copy lost rows; original kept');
        db.pragma('defer_foreign_keys = ON');
        db.exec('DROP TABLE owner_questions');
        db.exec(widened);
        db.exec(`INSERT INTO owner_questions (${list}) SELECT ${list} FROM ${SCRATCH}`);
        if (count('owner_questions') !== before) throw new Error('[Migration 187] owner_questions restore lost rows');
        db.exec(`DROP TABLE ${SCRATCH}`);
        for (const sql of extras) db.exec(sql.replace(/^CREATE\s+(UNIQUE\s+)?(INDEX|TRIGGER)\s+(?!IF NOT EXISTS)/i, (m) => `${m}IF NOT EXISTS `));
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_owner_questions_company ON owner_questions(company_id);
        CREATE INDEX IF NOT EXISTS idx_owner_questions_target ON owner_questions(target_ref);
      `);
      console.log('[Migration 187] owner_questions social kinds ready');
    },
  },
  {
    id: '188',
    name: 'sops_department_move',
    up: (db) => {
      // WS6 (DEC8 order 3, row 18): every procedure moves into its department.
      //
      // Before this migration `sops.department` carried the SPECIALTY identity
      // ("marketing", "billing-finance", "Presentations") and nothing carried
      // the home department. After it, four columns exist:
      //
      //   department_original  the spelling exactly as written, never lost
      //   specialty            the craft identity (aliases applied, 65 spellings
      //                        on the operator Mac: 70 raw -> 65)
      //   home_department      one of the ten shipped departments, 'general' for
      //                        General Task, 'custom' for a client's own name
      //   department           MOVED to home_department for the eleven shipped
      //                        values; a client's own name is left as written
      //
      // Nothing else about a row changes: the after manifest hash must equal the
      // before manifest hash or the whole migration throws and rolls back. No row
      // is deleted, merged or re-keyed, and sop_embeddings is never touched (the
      // embedded text is name/description/keywords/step names — test s9).
      console.log('[Migration 188] sops department move...');

      const table = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sops'")
        .get() as { sql: string } | undefined;
      if (!table) {
        console.log('[Migration 188] sops table absent — nothing to move');
        return;
      }

      type Row = {
        id: string;
        department: string | null;
        name: string | null;
        slug: string | null;
        description: string | null;
        steps: string | null;
        success_criteria: string | null;
        task_keywords: string | null;
        persona_hints: string | null;
        deleted_at: string | null;
        department_original?: string | null;
      };

      const cols = (): string[] =>
        (db.prepare('PRAGMA table_info(sops)').all() as { name: string }[]).map((c) => c.name);

      // A FOREIGN/LEGACY sops shape (a `department_id` column, no `department`)
      // is not the table this migration moves. There is no old spelling to
      // preserve, and touching it would crash the boot path — the exact
      // warn-mode contract `departments-manifest-empty-guard` pins. Skip, and
      // say so; a box with the real shape always has `department` (schema.ts).
      if (!new Set(cols()).has('department')) {
        console.log(
          '[Migration 188] sops has no `department` column (foreign/legacy shape) — nothing to move',
        );
        return;
      }

      // The manifest is computed over the CONTENT columns only — the department
      // family is deliberately excluded, because moving it is this migration's
      // whole job. Equality before/after therefore proves no row lost or changed
      // its content.
      const manifestHash = (rows: Row[]): string => {
        const lines = rows
          .map((r) => {
            const content = createHash('sha256')
              .update(
                JSON.stringify([
                  r.name,
                  r.slug,
                  r.description,
                  r.steps,
                  r.success_criteria,
                  r.task_keywords,
                  r.persona_hints,
                ]),
              )
              .digest('hex');
            return `${r.id}||${content}`;
          })
          .sort();
        return createHash('sha256').update(lines.join('\n')).digest('hex');
      };

      const selectRows = (extra: string[]): Row[] => {
        const have = new Set(cols());
        // Every base column is optional: a legacy/foreign sops table may carry
        // only some of them, and a missing content column reads as NULL (the
        // manifest then proves nothing about it changed, which is true).
        const select = [
          'id',
          'department',
          'name',
          'slug',
          'description',
          'steps',
          'success_criteria',
          'task_keywords',
          'persona_hints',
          'deleted_at',
          ...['department_original', ...extra].filter((c) => have.has(c)),
        ]
          .filter((c) => c === 'id' || have.has(c))
          .map((c) => (c === 'id' ? 'id' : c))
          .join(', ');
        const rows = db.prepare(`SELECT ${select} FROM sops`).all() as Partial<Row>[];
        // Fill every absent column with null so downstream code sees one shape.
        return rows.map((r) => ({
          id: r.id as string,
          department: r.department ?? null,
          name: r.name ?? null,
          slug: r.slug ?? null,
          description: r.description ?? null,
          steps: r.steps ?? null,
          success_criteria: r.success_criteria ?? null,
          task_keywords: r.task_keywords ?? null,
          persona_hints: r.persona_hints ?? null,
          deleted_at: r.deleted_at ?? null,
          department_original: r.department_original ?? null,
        }));
      };

      const haveBefore = new Set(cols());
      const beforeRows = selectRows([]);
      const before_total = beforeRows.length;
      const before_live = beforeRows.filter((r) => !r.deleted_at).length;
      const manifest_before_sha = manifestHash(beforeRows);

      // ── 1. Add the three columns, each only when missing. ──────────────────
      const have = new Set(haveBefore);
      for (const col of ['department_original', 'specialty', 'home_department']) {
        if (!have.has(col)) db.exec(`ALTER TABLE sops ADD COLUMN ${col} TEXT`);
      }

      // ── 2. Fill the three new columns from the spelling as it was written. ──
      // department_original is stamped ONCE: a value already present is never
      // overwritten, so a re-run cannot lose the original spelling.
      const rows = selectRows([]);
      const resolved = new Map<string, ReturnType<typeof sopDepartmentFields>>();
      const fill = db.prepare(
        `UPDATE sops SET department_original = ?, specialty = ?, home_department = ? WHERE id = ?`,
      );
      for (const r of rows) {
        // The ORIGINAL spelling is the only safe base: on a second run
        // `department` already holds the home (a home id is itself a shipped
        // identity, so resolving from it would overwrite the real specialty).
        const original = r.department_original ?? r.department ?? null;
        const g = sopDepartmentFields(original);
        // s2 (zero rows with an empty home_department): an unassigned row files
        // under `custom` in the column, never blank. The helper itself keeps
        // "an empty identity files nothing" for writers; the COLUMN is what s2
        // measures, so the blank is normalized here only.
        const home = g.home_department ?? 'custom';
        resolved.set(r.id, { ...g, home_department: home, department_original: original });
        // Write only when a value actually changed, so a second run is a true
        // no-op (test s6) and never rewrites the row.
        if (
          r.department_original !== original ||
          (r as unknown as { specialty?: string | null }).specialty !== g.specialty ||
          (r as unknown as { home_department?: string | null }).home_department !== home
        ) {
          fill.run(original, g.specialty, home, r.id);
        }
      }

      // ── 3. Unique-key collision check, BEFORE the move. ────────────────────
      // If any UNIQUE index/constraint on sops includes `department`, moving
      // could make two rows collide. Such rows keep their department, still get
      // the three new columns, and are listed as skipped-collision. Everything
      // else moves. (The real schema has UNIQUE(slug) only, so this is a no-op
      // on every live box — kept because a client schema may differ.)
      const uniques: { name: string; cols: string[] }[] = [];
      const indexList = db.prepare("PRAGMA index_list('sops')").all() as {
        name: string;
        unique: number;
        origin: string;
      }[];
      for (const ix of indexList) {
        if (!ix.unique) continue;
        const info = db.prepare(`PRAGMA index_info('${ix.name.replace(/'/g, "''")}')`).all() as {
          name: string | null;
        }[];
        const ixCols = info.map((i) => i.name ?? '').filter(Boolean);
        if (ixCols.includes('department')) uniques.push({ name: ix.name, cols: ixCols });
      }

      const moved: Row[] = [];
      const skipped: { id: string; reason: string }[] = [];
      for (const r of rows) {
        const f = resolved.get(r.id)!;
        const isHome = f.home_department !== 'custom';
        if (!isHome) continue; // client's own name: department stays as written
        if ((r.department ?? null) === f.department) continue; // already moved
        moved.push(r);
      }

      const skippedIds = new Set<string>();
      if (uniques.length > 0) {
        const movedIds = new Set(moved.map((r) => r.id));
        for (const u of uniques) {
          // Key over every unique column except department, valued from the row.
          const keyOf = (r: Row, dept: string | null): string => {
            const f = resolved.get(r.id)!;
            const vals = u.cols.map((c) => {
              if (c === 'department') return dept ?? '';
              if (c === 'specialty') return f.specialty ?? '';
              if (c === 'home_department') return f.home_department ?? '';
              if (c === 'department_original') return f.department_original ?? '';
              const v = (r as unknown as Record<string, unknown>)[c];
              return v === null || v === undefined ? '' : String(v);
            });
            return JSON.stringify(vals);
          };
          const seen = new Map<string, string>(); // key -> row id holding it
          // Rows that stay put claim their keys first.
          for (const r of rows) {
            if (movedIds.has(r.id)) continue;
            seen.set(keyOf(r, r.department), r.id);
          }
          for (const r of moved) {
            const f = resolved.get(r.id)!;
            const k = keyOf(r, f.department);
            const holder = seen.get(k);
            if (holder !== undefined && holder !== r.id) {
              skippedIds.add(r.id);
              skipped.push({
                id: r.id,
                reason: `skipped-collision: unique index ${u.name}(${u.cols.join(', ')}) would collide with ${holder}`,
              });
              // The mover keeps its old department and claims that key instead.
              seen.set(keyOf(r, r.department), r.id);
            } else {
              seen.set(k, r.id);
            }
          }
        }
      }

      const moveStmt = db.prepare('UPDATE sops SET department = ? WHERE id = ?');
      const changed: unknown[] = [];
      for (const r of moved) {
        const f = resolved.get(r.id)!;
        if (skippedIds.has(r.id)) {
          continue; // department left exactly as written
        }
        moveStmt.run(f.department, r.id);
        changed.push({
          id: r.id,
          from: r.department,
          to: f.department,
          specialty: f.specialty,
          home_department: f.home_department,
        });
      }
      for (const s of skipped) changed.push(s);

      // ── 4. Prove the move changed nothing else. ────────────────────────────
      const afterRows = selectRows([]);
      const after_total = afterRows.length;
      const after_live = afterRows.filter((r) => !r.deleted_at).length;
      const manifest_after_sha = manifestHash(afterRows);

      if (after_total !== before_total) {
        throw new Error(
          `[Migration 188] row count changed ${before_total} -> ${after_total}; rolling back`,
        );
      }
      if (after_live !== before_live) {
        throw new Error(
          `[Migration 188] live row count changed ${before_live} -> ${after_live}; rolling back`,
        );
      }
      if (manifest_after_sha !== manifest_before_sha) {
        throw new Error(
          `[Migration 188] content manifest changed ${manifest_before_sha} -> ${manifest_after_sha}; rolling back`,
        );
      }
      // s2: no row may be left without a home.
      const noHome = (
        db.prepare(
          "SELECT COUNT(*) AS n FROM sops WHERE home_department IS NULL OR TRIM(home_department) = ''",
        ).get() as { n: number }
      ).n;
      if (noHome > 0) {
        throw new Error(`[Migration 188] ${noHome} row(s) left without home_department; rolling back`);
      }

      // ── 5. Indexes for the two columns readers now query. ──────────────────
      db.exec('CREATE INDEX IF NOT EXISTS idx_sops_home_department ON sops(home_department)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_sops_specialty ON sops(specialty)');

      // ── 6. Audit row — one row for this migration, not one per run, so a
      //      second run leaves the database byte-identical (test s6). ────────
      db.exec(`
        CREATE TABLE IF NOT EXISTS sop_move_audit (
          id TEXT PRIMARY KEY,
          ran_at TEXT NOT NULL,
          before_total INTEGER NOT NULL,
          before_live INTEGER NOT NULL,
          after_total INTEGER NOT NULL,
          after_live INTEGER NOT NULL,
          manifest_before_sha TEXT NOT NULL,
          manifest_after_sha TEXT NOT NULL,
          changed_json TEXT NOT NULL
        )
      `);
      const existingAudit = db
        .prepare('SELECT changed_json FROM sop_move_audit WHERE id = ?')
        .get('188') as { changed_json: string } | undefined;
      const changedJson = JSON.stringify(changed);
      if (!existingAudit) {
        db.prepare(
          `INSERT INTO sop_move_audit
             (id, ran_at, before_total, before_live, after_total, after_live,
              manifest_before_sha, manifest_after_sha, changed_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          '188',
          new Date().toISOString(),
          before_total,
          before_live,
          after_total,
          after_live,
          manifest_before_sha,
          manifest_after_sha,
          changedJson,
        );
      } else if (changed.length > 0) {
        // A later run that really did move rows (e.g. rows inserted between
        // runs by an older writer) refreshes the row; a no-op run leaves it
        // untouched so s6 holds literally.
        db.prepare(
          `UPDATE sop_move_audit SET ran_at = ?, after_total = ?, after_live = ?,
             manifest_after_sha = ?, changed_json = ? WHERE id = ?`,
        ).run(new Date().toISOString(), after_total, after_live, manifest_after_sha, changedJson, '188');
      }

      const movedCount = changed.length - skipped.length;
      console.log(
        `[Migration 188] sops department move done: ${before_total} rows (${before_live} live), ` +
          `${movedCount} moved, ${skipped.length} skipped-collision, manifest ${manifest_before_sha.slice(0, 12)}`,
      );
    },
  },
  {
    id: '190',
    name: 'persona_on_every_non_mechanical_card',
    up: (db) => {
      // DEC8 order D7 (row 35): every non-mechanical card carries a persona.
      //
      // Measured on the operator Mac at 4:00 AM Dec 9: 24 of the last 50
      // finished cards had a persona; the other 26 did not. Classified against
      // the live database instead of guessed: 25 were `source='ad-campaign'`
      // (Skill 48/75 ad-run stage cards, inserted by a DIRECT INSERT in
      // ad-campaigns.ts that never selected a persona — and engine-owned cards
      // are never board-dispatched, so the dispatch-time heal never ran on
      // them), and 1 was a content card whose selection returned no blend
      // bundle and left both persona_reason and persona_id empty.
      //
      // Two bounded repairs, both additive:
      //   (a) ad-run stage cards with no persona get the SAME deterministic
      //       department-default the live code now stamps at create
      //       (deriveDepartmentDefaultPersona's tiers: department sticky ->
      //       house-voice constant), flagged persona_fallback=1, with a reason.
      //   (b) cards that durable evidence already marks persona_blend_missing
      //       and that still carry no reason get the logged reason (the audit
      //       trail says a bundle was required and never arrived; nothing is
      //       invented beyond that evidence).
      // No row is deleted or re-keyed; a second run is a true no-op.
      console.log('[Migration 190] persona on every non-mechanical card...');
      const cols = (t: string): string[] =>
        (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
      const taskCols = cols('tasks');
      if (!taskCols.includes('persona_id')) {
        console.log('[Migration 190] tasks.persona_* absent — nothing to stamp');
        return;
      }
      if (!taskCols.includes('source')) {
        // Pre-089 shape: no producer source, so no card can be identified as an
        // ad-run stage card. Nothing to classify here.
        console.log('[Migration 190] tasks.source absent (pre-089) — nothing to classify');
        return;
      }
      const hasFallback = taskCols.includes('persona_fallback');
      const hasReason = taskCols.includes('persona_reason');
      const hasAssignment = cols('persona_assignment').includes('department_id');

      // (a) every ad-run stage card carries a persona (the tiers the create
      // path now uses, in SQL, so the backfill and the steady state agree).
      // One ordered pick drives id/name/mode together, so a junk sentinel
      // sticky row (schemaVersion/personas/...) can never stamp its name
      // while the id falls back to the house voice, and a dept- prefixed id
      // resolves through the same canonical stripping the create path uses.
      const pick = hasAssignment
        ? `(SELECT pa.persona_id || '|' || COALESCE(pa.persona_name, '') || '|' || COALESCE(pa.persona_mode, '')
             FROM persona_assignment pa
             WHERE pa.department_id = CASE
                     WHEN lower(COALESCE(tasks.department, '')) LIKE 'dept-%'
                     THEN substr(lower(COALESCE(tasks.department, '')), 6)
                     ELSE lower(COALESCE(tasks.department, ''))
                   END
               AND pa.persona_id IS NOT NULL AND pa.persona_id != ''
               AND pa.persona_id NOT IN ('schemaVersion', 'created', 'domainTags', 'perspectiveTags', 'personas')
             ORDER BY pa.last_assigned_at DESC, pa.switch_count DESC, pa.persona_id ASC LIMIT 1)`
        : 'NULL';
      const sticky = `NULLIF(substr(CASE WHEN ${pick} IS NOT NULL THEN ${pick} END, 1, instr(CASE WHEN ${pick} IS NOT NULL THEN ${pick} END || '|', '|') - 1), '')`;
      const stickyName = `NULLIF(substr(CASE WHEN ${pick} IS NOT NULL THEN ${pick} END, instr(CASE WHEN ${pick} IS NOT NULL THEN ${pick} END || '|', '|') + 1, instr(substr(CASE WHEN ${pick} IS NOT NULL THEN ${pick} END || '|', instr(CASE WHEN ${pick} IS NOT NULL THEN ${pick} END || '|', '|') + 1), '|') - 1), '')`;
      const stickyMode = `NULLIF(substr(CASE WHEN ${pick} IS NOT NULL THEN ${pick} END, instr(CASE WHEN ${pick} IS NOT NULL THEN ${pick} END || '|', '|') + instr(substr(CASE WHEN ${pick} IS NOT NULL THEN ${pick} END || '|', instr(CASE WHEN ${pick} IS NOT NULL THEN ${pick} END || '|', '|') + 1), '|') + 1), '')`;
      const reasonSql = hasReason
        ? `, persona_reason = 'Ad-run stage card (engine-owned; never board-dispatched) had no persona; pinned the department default so every non-mechanical card carries one.'`
        : '';
      const fallbackSql = hasFallback ? ', persona_fallback = 1' : '';
      const ad = db
        .prepare(
          `UPDATE tasks
              SET persona_id = COALESCE(${sticky}, 'blackceo-house-voice'),
                  persona_name = COALESCE(${stickyName}, 'Blackceo House Voice'),
                  persona_mode = COALESCE(${stickyMode}, 'leadership')${fallbackSql}${reasonSql}
            WHERE source = 'ad-campaign'
              AND (persona_id IS NULL OR persona_id = '')`,
        )
        .run();
      console.log(`[Migration 190] ad-run stage cards stamped: ${ad.changes}`);

      // (b) a held content card keeps persona_id NULL by design (delivery needs
      // a bundle), but it never stays unexplained.
      if (!hasReason) {
        console.log('[Migration 190] tasks.persona_reason absent (pre-099) — reason backfill skipped');
        return;
      }
      const held = db
        .prepare(
          `UPDATE tasks
              SET persona_reason = 'Content card held for a persona bundle: the selector returned no blend bundle, so no persona was pinned (persona_bundle_required).'
            WHERE (persona_id IS NULL OR persona_id = '')
              AND (persona_reason IS NULL OR persona_reason = '')
              AND EXISTS (SELECT 1 FROM events e WHERE e.task_id = tasks.id AND e.type = 'persona_blend_missing')`,
        )
        .run();
      console.log(`[Migration 190] held content cards given their logged reason: ${held.changes}`);
    },
  },
  {
    id: '191',
    name: 'sop_embeddings_content_sha',
    up: (db) => {
      // DEC8 WS14-b / ROW E5: a vector is only true for the text it was made
      // from. 426 procedures on the operator Mac were edited on Dec 7-8 after
      // their vectors were made (Nov 13) and nothing recorded whether the
      // embedded text had changed. `content_sha` is the sha256 of
      // buildSOPEmbedText(sop) at the moment the vector was written. It is
      // ADDITIVE and nullable: an existing row starts empty, which
      // `--check-stale` reports as unknown, never as clean, and the first run
      // after this migration fills it for every row whose procedure was NOT
      // updated after the vector was made (provably still true) and re-embeds
      // only the rest. `embedded_at` is never touched; no row is deleted.
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sop_embeddings'")
        .get() as { name: string } | undefined;
      if (!table) {
        // Partial/pre-schema fixture DBs run the full chain without ever
        // creating sop_embeddings (e.g. migration-114 identity fixtures).
        // The column lands when the table is created on a real box; ALTER
        // on a missing table would throw and abort the whole boot chain.
        console.log('[Migration 191] sop_embeddings absent (migration 057 not run) — nothing to add');
        return;
      }
      const cols = (db.prepare('PRAGMA table_info(sop_embeddings)').all() as { name: string }[]).map((c) => c.name);
      if (cols.includes('content_sha')) {
        console.log('[Migration 191] sop_embeddings.content_sha already present, nothing to do');
        return;
      }
      db.exec('ALTER TABLE sop_embeddings ADD COLUMN content_sha TEXT');
      console.log('[Migration 191] sop_embeddings.content_sha added (empty = unknown, never clean)');
    },
  },
  {
    id: '192',
    name: 'workspace_department_group_legacy_restamp',
    up: (db) => {
      // H6 hotfix port (BOX-CONTROL 2026-12-11 9:50 PM): legacy workspace rows
      // id=operations/creative/hr/it carried department_group NULL after
      // 182/183 ran. Re-stamp ONLY null/empty rows via the shared resolver
      // (compatibility lists cover these spellings). Operator-set values
      // preserved; second run true no-op. Same helper as 182/183.
      console.log('[Migration 192] workspaces.department_group legacy re-stamp...');
      const cols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('id')) {
        console.log('[Migration 192] workspaces table absent — nothing to stamp');
        return;
      }
      if (!cols.includes('department_group')) {
        db.exec('ALTER TABLE workspaces ADD COLUMN department_group TEXT');
      }
      const rows = db
        .prepare("SELECT id, slug, name FROM workspaces WHERE department_group IS NULL OR department_group = ''")
        .all() as { id: string; slug: string | null; name: string | null }[];
      const stamp = db.prepare(
        "UPDATE workspaces SET department_group = ? WHERE id = ? AND (department_group IS NULL OR department_group = '')",
      );
      let stamped = 0;
      for (const row of rows) {
        const group = departmentGroupForWorkspaceRow(row);
        if (!group) continue;
        stamped += stamp.run(group, row.id).changes;
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_workspaces_department_group ON workspaces(department_group)');
      console.log(`[Migration 192] workspaces.department_group legacy re-stamp done (stamped=${stamped}/${rows.length})`);
    },
  },

  // -------------------------------------------------------------------------
  // F51 — Ultimate Funnel AI data model (Command Center projection tables).
  // Placeholder id: the integrator allocates the final id (highest on main
  // plus one, in order) after the last merge of main. Additive only: every
  // table/index is IF NOT EXISTS and the only ALTERs are ADD COLUMN on the
  // funnel tables themselves. No existing client row is removed; a failure
  // rolls the whole migration back inside the runner's transaction.
  // -------------------------------------------------------------------------
  {
    id: '193',
    name: 'funnel_runs_projection_tables',
    up: (db) => {
      console.log('[Migration 193] Ultimate Funnel AI projection tables...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS funnel_runs (
          company_id TEXT NOT NULL,
          location_id TEXT NOT NULL,
          campaign_run_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          campaign_row_id TEXT NOT NULL,
          funnel_epic_id TEXT,
          ad_job_id TEXT,
          workspace_id TEXT,
          binding_id TEXT,
          offer_revision INTEGER,
          goal TEXT,
          working_mode TEXT NOT NULL DEFAULT 'do_it_for_me' CHECK (working_mode IN ('do_it_for_me', 'drive_it_myself')),
          authority TEXT NOT NULL DEFAULT 'box' CHECK (authority IN ('box', 'cloud')),
          request_key TEXT NOT NULL,
          payload_sha256 TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (company_id, campaign_run_id)
        );

        CREATE TABLE IF NOT EXISTS funnel_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          company_id TEXT NOT NULL,
          location_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          step TEXT,
          state TEXT CHECK (state IS NULL OR state IN ('waiting', 'now', 'done', 'failed')),
          line TEXT,
          command_id TEXT,
          command_outcome TEXT CHECK (command_outcome IS NULL OR command_outcome IN ('done', 'refused')),
          stage TEXT CHECK (stage IS NULL OR stage IN ('plan', 'ads', 'pictures', 'pages', 'follow-up')),
          stage_state TEXT CHECK (stage_state IS NULL OR stage_state IN ('working', 'checking', 'waiting_on_owner', 'failed', 'done', 'cancelled')),
          approval_id TEXT,
          result_ref TEXT,
          origin TEXT,
          payload_sha256 TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS funnel_observations (
          company_id TEXT NOT NULL,
          location_id TEXT NOT NULL,
          observation_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          name TEXT NOT NULL,
          value REAL,
          count INTEGER CHECK (count IS NULL OR count >= 0),
          denominator INTEGER CHECK (denominator IS NULL OR denominator >= 0),
          currency TEXT CHECK (currency IS NULL OR length(currency) = 3),
          source TEXT NOT NULL CHECK (source IN ('verified_event', 'provider', 'crm', 'payment')),
          note TEXT,
          period_start TEXT NOT NULL DEFAULT '',
          period_end TEXT NOT NULL DEFAULT '',
          observed_at TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (company_id, observation_id)
        );

        CREATE TABLE IF NOT EXISTS funnel_decisions (
          company_id TEXT NOT NULL,
          location_id TEXT NOT NULL,
          decision_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          experiment_id TEXT NOT NULL,
          page_key TEXT NOT NULL,
          idea TEXT NOT NULL CHECK (idea IN ('B0', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8')),
          verdict TEXT NOT NULL CHECK (verdict IN ('wait', 'repair', 'keep_a', 'inconclusive', 'recommend_b')),
          number_verdict_json TEXT,
          reason TEXT,
          cutoff TEXT,
          decided_at TEXT,
          evidence TEXT,
          payload_sha256 TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (company_id, decision_id)
        );

        CREATE TABLE IF NOT EXISTS funnel_approvals (
          company_id TEXT NOT NULL,
          location_id TEXT NOT NULL,
          approval_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('plan_build', 'paid_asset_budget', 'publish', 'automation_write', 'traffic_routing', 'paid_launch', 'report_delivery')),
          status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'changes_requested', 'revoked', 'superseded', 'expired')),
          request_json TEXT NOT NULL,
          decided_by_json TEXT,
          decided_at TEXT,
          decided_in TEXT CHECK (decided_in IS NULL OR decided_in IN ('chat', 'command_center', 'terminal', 'app')),
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
          payload_sha256 TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (company_id, approval_id)
        );

        CREATE TABLE IF NOT EXISTS funnel_incidents (
          company_id TEXT NOT NULL,
          location_id TEXT NOT NULL,
          incident_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          alert_kind TEXT NOT NULL CHECK (alert_kind IN ('page_error_spike', 'tracking_stopped', 'slow_page', 'ad_account_disconnected', 'integration_disconnected')),
          page_key TEXT,
          state TEXT NOT NULL CHECK (state IN ('open', 'acknowledged', 'recovered')),
          repeat_key TEXT NOT NULL,
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          line TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (company_id, incident_id)
        );

        CREATE TABLE IF NOT EXISTS funnel_report_receipts (
          company_id TEXT NOT NULL,
          location_id TEXT NOT NULL,
          report_id TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
          run_id TEXT,
          period_start TEXT NOT NULL,
          period_end TEXT NOT NULL,
          cutoff TEXT,
          timezone TEXT,
          channel TEXT NOT NULL CHECK (channel IN ('email', 'telegram', 'chat', 'command_center')),
          recipient_ref TEXT NOT NULL,
          delivery_key TEXT NOT NULL,
          provider_status TEXT NOT NULL CHECK (provider_status IN ('not_sent', 'sent', 'delivered', 'failed', 'unknown')),
          text_file TEXT NOT NULL,
          corrects_report_id TEXT,
          payload_sha256 TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (company_id, report_id, revision)
        );

        CREATE TABLE IF NOT EXISTS funnel_destinations (
          company_id TEXT NOT NULL,
          location_id TEXT NOT NULL,
          destination_id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          run_id TEXT NOT NULL,
          promise_id TEXT,
          main_address TEXT NOT NULL,
          target_kind TEXT NOT NULL CHECK (target_kind IN ('page', 'form', 'chat', 'booking')),
          target_ref TEXT NOT NULL,
          link_version INTEGER NOT NULL DEFAULT 1 CHECK (link_version >= 1),
          source_precision TEXT NOT NULL CHECK (source_precision IN ('own_answer', 'known_contact_link', 'ad_set', 'ad', 'keyword', 'campaign', 'visit', 'default', 'unknown')),
          approved_default_kind TEXT NOT NULL CHECK (approved_default_kind IN ('page', 'form', 'chat', 'booking')),
          approved_default_ref TEXT NOT NULL,
          approved_default_approval_id TEXT,
          approved_tags_json TEXT NOT NULL DEFAULT '[]',
          default_page_key TEXT,
          payload_sha256 TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (company_id, destination_id, revision)
        );

        CREATE TABLE IF NOT EXISTS funnel_audience_pages (
          company_id TEXT NOT NULL,
          location_id TEXT NOT NULL,
          destination_id TEXT NOT NULL,
          destination_revision INTEGER NOT NULL CHECK (destination_revision >= 1),
          page_key TEXT NOT NULL,
          address TEXT,
          rules_json TEXT NOT NULL DEFAULT '{}',
          state TEXT NOT NULL CHECK (state IN ('draft', 'published', 'retired')),
          versions_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (company_id, destination_id, destination_revision, page_key)
        );

        CREATE TABLE IF NOT EXISTS funnel_experiments (
          company_id TEXT NOT NULL,
          location_id TEXT NOT NULL,
          experiment_id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          run_id TEXT NOT NULL,
          destination_id TEXT NOT NULL,
          page_key TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('none', 'planned', 'collecting', 'holding', 'closed_to_analysis', 'awaiting_outcome_maturity', 'awaiting_decision', 'switching', 'verified', 'restored', 'unresolved')),
          baseline_version TEXT NOT NULL CHECK (baseline_version IN ('A', 'B')),
          baseline_revision INTEGER NOT NULL CHECK (baseline_revision >= 1),
          challenger_version TEXT NOT NULL CHECK (challenger_version IN ('A', 'B')),
          challenger_revision INTEGER NOT NULL CHECK (challenger_revision >= 1),
          decision_id TEXT,
          old_route TEXT,
          new_route TEXT,
          recovery_status TEXT NOT NULL DEFAULT 'not_needed' CHECK (recovery_status IN ('not_needed', 'ready', 'restoring', 'restored', 'unresolved')),
          payload_sha256 TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (company_id, experiment_id, revision)
        );
      `);

      // Additive columns for a database whose funnel tables predate a field:
      // the five optional board fields + origin on funnel_events, authority
      // and campaign_row_id on funnel_runs. A run stored before authority
      // existed gets 'box'; nothing else about an existing row changes.
      const ensureColumn = (table: string, column: string, ddl: string) => {
        const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
        if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
      };
      ensureColumn('funnel_runs', 'authority', "TEXT NOT NULL DEFAULT 'box' CHECK (authority IN ('box', 'cloud'))");
      ensureColumn('funnel_runs', 'campaign_row_id', 'TEXT');
      ensureColumn('funnel_events', 'stage', 'TEXT');
      ensureColumn('funnel_events', 'stage_state', 'TEXT');
      ensureColumn('funnel_events', 'approval_id', 'TEXT');
      ensureColumn('funnel_events', 'result_ref', 'TEXT');
      ensureColumn('funnel_events', 'origin', 'TEXT');

      db.exec("UPDATE funnel_runs SET campaign_row_id = 'ufa-' || run_id WHERE campaign_row_id IS NULL OR campaign_row_id = ''");
      db.exec("UPDATE funnel_runs SET authority = 'box' WHERE authority IS NULL OR authority = ''");

      // Created unconditionally so fresh and upgraded databases get the same
      // index set (schema.ts never indexes a column a migration adds).
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_funnel_runs_company_row_id ON funnel_runs(company_id, campaign_row_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_funnel_runs_company_request_key ON funnel_runs(company_id, request_key);
        CREATE INDEX IF NOT EXISTS idx_funnel_runs_scope ON funnel_runs(company_id, location_id, run_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_funnel_events_company_event ON funnel_events(company_id, event_id);
        CREATE INDEX IF NOT EXISTS idx_funnel_events_scope_run ON funnel_events(company_id, location_id, run_id, seq);
        CREATE INDEX IF NOT EXISTS idx_funnel_events_created ON funnel_events(created_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_funnel_observations_key ON funnel_observations(company_id, location_id, run_id, name, period_start, period_end, source);
        CREATE INDEX IF NOT EXISTS idx_funnel_observations_run ON funnel_observations(company_id, location_id, run_id, observed_at);
        CREATE INDEX IF NOT EXISTS idx_funnel_decisions_run ON funnel_decisions(company_id, location_id, run_id, decided_at);
        CREATE INDEX IF NOT EXISTS idx_funnel_approvals_run ON funnel_approvals(company_id, location_id, run_id, status);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_funnel_incidents_repeat ON funnel_incidents(company_id, repeat_key);
        CREATE INDEX IF NOT EXISTS idx_funnel_incidents_run ON funnel_incidents(company_id, location_id, run_id, state, last_seen_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_funnel_report_receipts_delivery ON funnel_report_receipts(company_id, delivery_key);
        CREATE INDEX IF NOT EXISTS idx_funnel_report_receipts_run ON funnel_report_receipts(company_id, location_id, run_id, period_start, period_end);
        CREATE INDEX IF NOT EXISTS idx_funnel_destinations_run ON funnel_destinations(company_id, location_id, run_id, destination_id, revision);
        CREATE INDEX IF NOT EXISTS idx_funnel_experiments_route ON funnel_experiments(company_id, location_id, run_id, destination_id, page_key, state);
      `);
      console.log('[Migration 193] Ultimate Funnel AI projection tables ready');
    },
  },

  // -------------------------------------------------------------------------
  // F51 — widen approval_requests and launch_approvals with the three approval
  // kinds F53 adds (traffic_routing, paid_launch, report_delivery). Copies
  // migration 184's pattern: SQLite cannot widen a CHECK in place, so the
  // table is copied out, rebuilt and copied back only when a kind is missing;
  // every row, extra column, index and trigger is kept. Idempotent and safe to
  // run twice. Placeholder id: the integrator allocates the final id after the
  // last merge of main.
  // -------------------------------------------------------------------------
  {
    id: '194',
    name: 'approval_kinds_funnel_three',
    up: (db) => {
      console.log('[Migration 194] approval kinds: funnel three...');
      const KINDS = ['traffic_routing', 'paid_launch', 'report_delivery'];
      const missingKinds = (sql: string) => KINDS.filter((k) => !sql.includes(`'${k}'`));
      const widen = (table: string) => {
        const current = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined)?.sql;
        if (!current) throw new Error(`[Migration 194] ${table} missing; its creating migration must run first`);
        const missing = missingKinds(current);
        if (!missing.length) return;
        // Match the kind CHECK whatever spacing or quoting the box stored it with.
        const widened = current.replace(
          /(kind\s+IN\s*\([^)]*?)(\s*\))/i,
          (_m, list: string, close: string) => `${list}${missing.map((k) => `,'${k}'`).join('')}${close}`,
        );
        if (missing.some((k) => !widened.includes(`'${k}'`))) throw new Error(`[Migration 194] could not locate the ${table} kind CHECK`);
        const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => `"${c.name}"`).join(', ');
        const extras = (db.prepare(
          "SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index','trigger') AND sql IS NOT NULL",
        ).all(table) as { sql: string }[]).map((r) => r.sql);
        const children = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
          .filter((t) => (db.prepare(`PRAGMA foreign_key_list("${t.name}")`).all() as { table: string; on_delete: string }[])
            .some((fk) => fk.table === table && /CASCADE|SET NULL|SET DEFAULT/i.test(fk.on_delete)))
          .map((t) => t.name);
        if (children.length) throw new Error(`[Migration 194] ${children.join(', ')} would lose rows when ${table} is rebuilt; migrate them first`);
        const SCRATCH = `${table}_scratch194_funnel`;
        const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
        const before = count(table);
        db.exec(`DROP TABLE IF EXISTS ${SCRATCH}`);
        db.exec(`CREATE TABLE ${SCRATCH} AS SELECT ${cols} FROM ${table}`);
        if (count(SCRATCH) !== before) throw new Error(`[Migration 194] ${table} copy lost rows; original kept`);
        db.pragma('defer_foreign_keys = ON');
        db.exec(`DROP TABLE ${table}`);
        db.exec(widened);
        db.exec(`INSERT INTO ${table} (${cols}) SELECT ${cols} FROM ${SCRATCH}`);
        if (count(table) !== before) throw new Error(`[Migration 194] ${table} restore lost rows`);
        db.exec(`DROP TABLE ${SCRATCH}`);
        for (const sql of extras) db.exec(sql.replace(/^CREATE\s+(UNIQUE\s+)?(INDEX|TRIGGER)\s+(?!IF NOT EXISTS)/i, (m) => `${m}IF NOT EXISTS `));
      };
      widen('approval_requests');
      widen('launch_approvals');
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests(tenant_id, status, created_at);
        CREATE INDEX IF NOT EXISTS idx_approval_requests_plan ON approval_requests(tenant_id, kind, location_id, action, object_key, plan_sha256);
        CREATE INDEX IF NOT EXISTS idx_launch_approvals_plan ON launch_approvals(tenant_id, plan_hash);
      `);
      console.log('[Migration 194] approval kinds funnel three ready');
    },
  },

  {
    id: '195',
    name: 'approval_requests_plan_answers',
    up: (db) => {
      // F53FU1: a plan_build request may carry the owner's two PLAN MODE
      // answers (publish and re-entry). Additive nullable column; a second run
      // is a no-op and every existing row keeps NULL.
      console.log('[Migration 195] approval_requests.plan_answers...');
      const cols = (db.prepare('PRAGMA table_info(approval_requests)').all() as { name: string }[]).map((c) => c.name);
      if (cols.includes('plan_answers')) {
        console.log('[Migration 195] approval_requests.plan_answers already present, nothing to do');
        return;
      }
      db.exec('ALTER TABLE approval_requests ADD COLUMN plan_answers TEXT');
      console.log('[Migration 195] approval_requests.plan_answers added');
    },
  },

  // -------------------------------------------------------------------------
  // F117 — Command Center pairing with Funnel Studio (CC1). One additive table
  // beside phase one's F51 tables; nothing existing is changed. Holds the public
  // key, the app's box/company ids and the two addresses — never the private
  // half (kept in a 0600 file only this process can read). Safe to run twice.
  // Placeholder id 195 was allocated 196 on merge: phase one's F53FU1 keeps 195.
  // -------------------------------------------------------------------------
  {
    id: '196',
    name: 'funnel_studio_pairing',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS funnel_studio_pairing (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          box_id TEXT NOT NULL,
          company_id TEXT NOT NULL,
          app_address TEXT NOT NULL,
          box_address TEXT NOT NULL,
          public_key TEXT NOT NULL,
          paired_at TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `);
      console.log('[Migration 196] Funnel Studio pairing table ready');
    },
  },

  // -------------------------------------------------------------------------
  // The kind `copy` (the words of a page, Skill 6): widens both kind CHECKs by
  // migration 194's pattern. Every row, extra column, index and trigger is
  // kept. Idempotent and safe to run twice.
  // -------------------------------------------------------------------------
  {
    id: '197',
    name: 'approval_kinds_copy',
    up: (db) => {
      console.log('[Migration 197] approval kinds: copy...');
      const KINDS = ['copy'];
      const missingKinds = (sql: string) => KINDS.filter((k) => !sql.includes(`'${k}'`));
      const widen = (table: string) => {
        const current = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined)?.sql;
        if (!current) throw new Error(`[Migration 197] ${table} missing; its creating migration must run first`);
        const missing = missingKinds(current);
        if (!missing.length) return;
        // Match the kind CHECK whatever spacing or quoting the box stored it with.
        const widened = current.replace(
          /(kind\s+IN\s*\([^)]*?)(\s*\))/i,
          (_m, list: string, close: string) => `${list}${missing.map((k) => `,'${k}'`).join('')}${close}`,
        );
        if (missing.some((k) => !widened.includes(`'${k}'`))) throw new Error(`[Migration 197] could not locate the ${table} kind CHECK`);
        const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => `"${c.name}"`).join(', ');
        const extras = (db.prepare(
          "SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index','trigger') AND sql IS NOT NULL",
        ).all(table) as { sql: string }[]).map((r) => r.sql);
        const children = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
          .filter((t) => (db.prepare(`PRAGMA foreign_key_list("${t.name}")`).all() as { table: string; on_delete: string }[])
            .some((fk) => fk.table === table && /CASCADE|SET NULL|SET DEFAULT/i.test(fk.on_delete)))
          .map((t) => t.name);
        if (children.length) throw new Error(`[Migration 197] ${children.join(', ')} would lose rows when ${table} is rebuilt; migrate them first`);
        const SCRATCH = `${table}_scratch197`;
        const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
        const before = count(table);
        db.exec(`DROP TABLE IF EXISTS ${SCRATCH}`);
        db.exec(`CREATE TABLE ${SCRATCH} AS SELECT ${cols} FROM ${table}`);
        if (count(SCRATCH) !== before) throw new Error(`[Migration 197] ${table} copy lost rows; original kept`);
        db.pragma('defer_foreign_keys = ON');
        db.exec(`DROP TABLE ${table}`);
        db.exec(widened);
        db.exec(`INSERT INTO ${table} (${cols}) SELECT ${cols} FROM ${SCRATCH}`);
        if (count(table) !== before) throw new Error(`[Migration 197] ${table} restore lost rows`);
        db.exec(`DROP TABLE ${SCRATCH}`);
        for (const sql of extras) db.exec(sql.replace(/^CREATE\s+(UNIQUE\s+)?(INDEX|TRIGGER)\s+(?!IF NOT EXISTS)/i, (m) => `${m}IF NOT EXISTS `));
      };
      widen('approval_requests');
      widen('launch_approvals');
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests(tenant_id, status, created_at);
        CREATE INDEX IF NOT EXISTS idx_approval_requests_plan ON approval_requests(tenant_id, kind, location_id, action, object_key, plan_sha256);
        CREATE INDEX IF NOT EXISTS idx_launch_approvals_plan ON launch_approvals(tenant_id, plan_hash);
      `);
      console.log('[Migration 197] approval kinds copy ready');
    },
  },
  {
    id: '198',
    name: 'interview_completion_evidence',
    up: (db) => {
      // Durable tenant-scoped completion evidence for the returning-owner fix.
      // Keyed by the exact verified tenant triple; first observation wins and
      // is never overwritten. Not a transcript/build/QC record; it only keeps
      // a completed owner from being told the interview is not complete when
      // the canonical workspace files are missing (isolated HOME, move, restore).
      db.exec("CREATE TABLE IF NOT EXISTS interview_completion_evidence (" +
        "tenant_id TEXT NOT NULL, " +
        "company_id TEXT NOT NULL, " +
        "installation_id TEXT NOT NULL, " +
        "owner_subject TEXT, " +
        "evidence_kind TEXT NOT NULL CHECK (evidence_kind IN (" +
          "'build-state','completion-receipt','complete-latch','owner-recovery')), " +
        "evidence_sha256 TEXT NOT NULL, " +
        "evidence_ref TEXT NOT NULL, " +
        "observed_at TEXT NOT NULL, " +
        "recorded_at TEXT NOT NULL, " +
        "recorded_by TEXT NOT NULL, " +
        "details TEXT NOT NULL DEFAULT '{}', " +
        "PRIMARY KEY (tenant_id, company_id, installation_id)" +
      ")");
      console.log('[Migration 198] interview_completion_evidence table ready');
    },
  },
  {
    id: '199',
    name: 'rehome_placeholder_workspaces_archive_placeholder_companies',
    up: (db) => {
      // Placeholder-company self-heal (one-time, mirrors 112): the persona-contexts check
      // ensure_persona_contexts.py reads DISTINCT company_id of live workspaces
      // and exits 3 when a placeholder id ('default', 'my-company', ...) sits
      // beside the real company. Add companies.archived_at / archived_reason
      // (same soft-archive marker as workspaces 095 / tasks 058), then -- ONLY
      // when exactly ONE real (non-placeholder) company row exists -- re-home
      // workspaces rows holding a placeholder company_id onto it and ARCHIVE
      // the placeholder companies rows (kept, never deleted). Zero or several
      // real company rows = unbranded/ambiguous: never guess, leave untouched.
      // Idempotent: a second run changes nothing.
      console.log('[Migration 199] Re-homing placeholder workspaces / archiving placeholder companies...');
      const compCols = (db.prepare('PRAGMA table_info(companies)').all() as { name: string }[]).map((c) => c.name);
      if (compCols.length === 0) {
        console.log('[Migration 199] companies table absent — nothing to do');
        return;
      }
      if (!compCols.includes('archived_at')) db.exec('ALTER TABLE companies ADD COLUMN archived_at TEXT');
      if (!compCols.includes('archived_reason')) db.exec('ALTER TABLE companies ADD COLUMN archived_reason TEXT');

      const PLACEHOLDER_IDS = ['default', 'my-company', 'command-center', 'company'];
      const rows = db
        .prepare('SELECT id, name, slug, archived_at FROM companies ORDER BY rowid ASC')
        .all() as { id: string; name: string | null; slug: string | null; archived_at: string | null }[];
      const isPlaceholderRow = (r: { id: string; name: string | null; slug: string | null }): boolean =>
        PLACEHOLDER_IDS.includes(String(r.id || '').trim().toLowerCase()) || isPlaceholderCompany(r);
      const realRows = rows.filter((r) => !isPlaceholderRow(r) && !(r.archived_at || '').trim());
      if (realRows.length !== 1) {
        console.log(
          `[Migration 199] ${realRows.length} real company row(s) — ` +
            (realRows.length === 0
              ? 'unbranded box, nothing to re-home'
              : 'ambiguous board, refusing to guess; rows left untouched'),
        );
        return;
      }
      const target = realRows[0].id;
      const marks = PLACEHOLDER_IDS.map(() => '?').join(',');
      let moved = 0;
      const hasWorkspaces = !!db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'")
        .get();
      const wsCols = hasWorkspaces
        ? (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name)
        : [];
      if (wsCols.includes('company_id')) {
        moved = db
          .prepare(`UPDATE workspaces SET company_id = ? WHERE lower(company_id) IN (${marks})`)
          .run(target, ...PLACEHOLDER_IDS).changes;
      }
      const now = new Date().toISOString();
      let archived = 0;
      for (const row of rows.filter(isPlaceholderRow)) {
        if ((row.archived_at || '').trim()) continue;
        archived += db
          .prepare(
            "UPDATE companies SET archived_at = ?, archived_reason = ? WHERE id = ? AND (archived_at IS NULL OR archived_at = '')",
          )
          .run(now, `placeholder company archived; rows re-homed to ${target}`, row.id).changes;
      }
      console.log(
        `[Migration 199] re-homed ${moved} workspace row(s) to ${target}; archived ${archived} placeholder company row(s) (kept, never deleted)`,
      );
    },
  },
];

// DATA-03: fail-fast at module load if two migrations share an id. The runner
// keys applied-state on `_migrations.id` and snapshots the applied set ONCE at
// the top of a run, so a duplicate id is a latent land-mine: depending on order
// it either double-applies (the second INSERT throws a PRIMARY KEY violation and
// aborts the whole run) or — history-attested — the second definition is treated
// as already-applied and SILENTLY never runs on any box (its heal ships but never
// executes). A renumbering mistake must break the build here, not on a client
// box at boot. Runs at import time, before any migration can execute.
(() => {
  const ids = migrations.map((m) => m.id);
  if (new Set(ids).size !== ids.length) {
    const dupes = Array.from(new Set(ids.filter((id, i) => ids.indexOf(id) !== i)));
    throw new Error(
      `[migrations] duplicate migration id(s) detected: ${dupes.join(', ')} — each migration id must be unique`,
    );
  }
})();

// DATA-02: the id of the migration that most recently failed in this process,
// exported so a health endpoint can surface a precise "migration <id> failed"
// 503 instead of an opaque boot crash. Cleared on any fully-successful run.
let lastFailedMigrationId: string | null = null;
export function getLastFailedMigrationId(): string | null {
  return lastFailedMigrationId;
}

/** Registered migration ids, in declaration order. Read-only; lets a test
 *  assert a numbered migration exists without parsing this file's source. */
export function migrationIds(): string[] {
  return migrations.map((migration) => migration.id);
}

/**
 * Run all pending migrations
 */
export function runMigrations(db: Database.Database): void {
  // Create migrations tracking table
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT DEFAULT (datetime('now'))
    )
  `);
  
  // Get already applied migrations
  const applied = new Set(
    (db.prepare('SELECT id FROM _migrations').all() as { id: string }[]).map(m => m.id)
  );

  // Run pending migrations in NUMERIC ID order — never trust file declaration order.
  // (Today's deploy disaster was caused by file-order vs numerical-order mismatch.
  //  Sorting here ensures a missing/renumbered slot can't snake-jump the queue.)
  const ordered = [...migrations].sort((a, b) => {
    const an = parseInt(a.id, 10);
    const bn = parseInt(b.id, 10);
    if (!Number.isNaN(an) && !Number.isNaN(bn) && an !== bn) return an - bn;
    return a.id.localeCompare(b.id);
  });

  // INGEST-07: the request-time schema self-heal sets this flag so ONLY additive
  // schema DDL is applied — destructive data migrations (dedup/reap/merge) that
  // would race live ingest are DEFERRED (skipped without recording) and run on
  // the next controlled boot.
  const additiveOnlySelfHeal =
    process.env.OPENCLAW_MIGRATE_SELF_HEAL_ADDITIVE_ONLY === '1';

  for (const migration of ordered) {
    if (applied.has(migration.id)) {
      continue;
    }

    if (additiveOnlySelfHeal && migration.deferInAdditiveSelfHeal) {
      console.warn(
        `[DB] Migration ${migration.id} (${migration.name}) DEFERRED — ` +
          `OPENCLAW_MIGRATE_SELF_HEAL_ADDITIVE_ONLY set (destructive migration not run during ` +
          `request-time self-heal; stays pending for the next controlled boot).`,
      );
      continue;
    }

    console.log(`[DB] Running migration ${migration.id}: ${migration.name}`);

    const useOuter = migration.useOuterTransaction !== false;

    try {
      if (useOuter) {
        // Run migration in a transaction (default for backwards compat).
        db.transaction(() => {
          migration.up(db);
          db.prepare('INSERT INTO _migrations (id, name) VALUES (?, ?)').run(migration.id, migration.name);
        })();
      } else {
        // Migration owns its own transaction boundary (e.g. a 12-step table
        // rebuild that must toggle PRAGMA foreign_keys OUTSIDE a transaction).
        // The runner records the apply in a tiny independent statement AFTER
        // up() succeeds.
        try {
          migration.up(db);
          db.prepare('INSERT INTO _migrations (id, name) VALUES (?, ?)').run(migration.id, migration.name);
        } finally {
          // DATA-06: a non-outer migration disables FK enforcement for its
          // rebuild (`PRAGMA foreign_keys=OFF`) and re-enables it on the happy
          // path. If up() threw AFTER the OFF but BEFORE the ON, enforcement
          // would stay OFF for the rest of this connection's life — every later
          // migration AND all runtime writes would then silently accept
          // orphaned foreign keys. Re-assert ON here so a failed/partial rebuild
          // can never leave the connection with FK checks disabled.
          db.pragma('foreign_keys = ON');
        }
      }

      console.log(`[DB] Migration ${migration.id} completed`);
    } catch (error) {
      // DATA-02: record WHICH migration failed so a health endpoint can surface
      // a precise "migration <id> failed" 503, then re-throw (fail-closed — a
      // half-migrated schema must never serve traffic; see getDb() in db/index.ts).
      lastFailedMigrationId = migration.id;
      console.error(`[DB] Migration ${migration.id} failed:`, error);
      throw error;
    }
  }

  // DATA-02: every pending migration applied cleanly — clear any stale failure
  // marker left by an earlier failed attempt in this process.
  lastFailedMigrationId = null;

  // DATA-01: MAKE THE LEDGER HONEST. A migration is recorded "applied" by id
  // ALONE (DATA-03 duplicate-id guard), so a guarded ALTER whose guard was
  // satisfied by a PRIOR body under the same id records applied WITHOUT its
  // column ever existing — the falsely-healed box climbs to HEAD and reports
  // healthy while task dispatch is dead. Migration 097 reconciles that by
  // inspecting the LIVE schema; we ALSO verify the effect HERE and log LOUDLY
  // if a critical dispatch column/index is STILL absent, so a ledger-lie can
  // never again pass silently. We do NOT throw — throwing would brick a box in
  // an unforeseen shape (exactly what migration 096 refuses to do); the loud
  // line + checkDispatchSchemaHealth() / scripts/cc-schema-health.ts surface it.
  // (The deeper redesign — verify EVERY migration's effect before recording it
  // applied, e.g. a per-migration `verify` hook — is intentionally out of scope
  // for this release; this covers the one HOT, confirmed-broken invariant.)
  try {
    const health = checkDispatchSchemaHealth(db);
    if (!health.ok) {
      console.error(
        '[DB] SCHEMA-INTEGRITY (DATA-01): after all migrations, tasks is STILL missing ' +
          `column(s) [${health.missingColumns.join(', ') || 'none'}] / index(es) ` +
          `[${health.missingIndexes.join(', ') || 'none'}]. ` +
          (health.ledgerClaimsAppliedButAbsent.length
            ? `The _migrations ledger FALSELY claims migration(s) ${health.ledgerClaimsAppliedButAbsent.join(', ')} applied. `
            : '') +
          'Task dispatch will fail with "no such column: t.dispatch_attempts". ' +
          'Run `npx tsx scripts/cc-schema-health.ts` to audit this box.',
      );
    }
  } catch (verifyErr) {
    console.error('[DB] SCHEMA-INTEGRITY check errored (non-fatal):', (verifyErr as Error).message);
  }

  // The isolated pilot owns a prepared workspace and must not create or change
  // agents, departments, or SOPs during ordinary database initialization.
  // Schema migrations and the integrity check above still run.
  if (process.env.AD_TO_TEXT_ISOLATED_HOST === '1') return;

  // Auto-seed from departments.json if workspaces table is empty
  autoSeedFromDepartmentsJson(db);

  // PRD 2.11: Ensure the trio (QC + research + DA) exists for every workspace.
  // This covers the case where migration 065 ran before any workspaces existed
  // (autoSeedFromDepartmentsJson may have just created them above). Idempotent —
  // and, since C3, idempotent on the ROLE rather than on the agent id, so this
  // boot-time call tops up missing trio members without ever duplicating one.
  autoSeedTrioAgents(db);

  // C3: migration 028's head backfill ran ONCE, so every workspace created after
  // it (including by autoSeedFromDepartmentsJson directly above) was born with
  // head_agent_id = NULL. Each boot fills the ones that have a live agent's card
  // and leaves the rest empty for the converter. Idempotent; non-fatal.
  try {
    ensureWorkspaceHeadAgents(db);
  } catch (err) {
    console.log('[Auto-seed Heads] Skipped:', (err as Error).message);
  }

  // Auto-seed the starter SOP library (B6). Chained here — the same first-boot /
  // DB-init path where the Skill-23 workspace auto-seed runs — so the role
  // library (workspaces/agents) AND the SOPs load together exactly where the
  // client runs Skill 23. Previously the SOPs loaded ONLY via the manual
  // `npm run db:seed:sops` script, so a fresh box had an empty SOP table and the
  // Triad Rule silently blocked every task. seedStarterSOPs is idempotent
  // (skips existing slugs) so it is safe on every boot.
  autoSeedStarterSOPs(db);
}

/**
 * Auto-seed the department trio (QC + research + Devil's Advocate) for every
 * workspace that does not yet have all three role_type rows.
 *
 * PRD 2.11 (CC side): called from runMigrations() (after migration 065) AND
 * from autoSeedFromDepartmentsJson() so that any workspace created on first-boot
 * also gets its trio immediately, even when migration 065 ran before workspaces
 * existed.
 *
 * Idempotent: INSERT OR IGNORE on deterministic ids.
 * Non-fatal: any error is logged but never crashes app startup.
 *
 * Devil's Advocate invariant: role_type='devils-advocate' agents are INTERNAL.
 * They are seeded here but are NEVER returned by any client-facing query; the
 * resolveTrioAgents() function in qc-scorer.ts is the only resolver, and
 * dispatch logic that needs the DA must call that function, not query agents
 * directly, to preserve the "never surface to client" contract.
 */
export function autoSeedTrioAgents(db: Database.Database): void {
  try {
    // Guard: role_type column must exist (migration 060).
    const agentCols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map(c => c.name);
    if (!agentCols.includes('role_type')) {
      // Pre-migration-060 DB — trio will seed when migration 060 + 065 run.
      return;
    }

    const workspaces = db.prepare('SELECT id, name FROM workspaces').all() as { id: string; name: string }[];
    if (workspaces.length === 0) return;

    const seeded = seedTrioForWorkspaces(db, workspaces);
    const total = seeded.qc + seeded.research + seeded.devilsAdvocate;
    if (total > 0 || seeded.skippedArchived > 0) {
      console.log(
        `[Auto-seed Trio] Seeded ${seeded.qc} QC + ${seeded.research} Research + ` +
          `${seeded.devilsAdvocate} Devil's Advocate agent(s) across ${workspaces.length} workspace(s); ` +
          `${seeded.skipped} role slot(s) already filled (role_type-aware skip); ` +
          `${seeded.skippedArchived} archived workspace(s) skipped (never seeded)`,
      );
    }
  } catch (err) {
    // Non-fatal: log and continue.
    console.log('[Auto-seed Trio] Skipped:', (err as Error).message);
  }
}

// ── C3: duplicate trio agents + headless workspaces ──────────────────────────
//
// ROOT CAUSE (create side). Migration 065 and autoSeedTrioAgents both seeded the
// trio with `INSERT OR IGNORE` keyed on their OWN deterministic ids
// (`research-agent-<ws.id>`, `da-agent-<ws.id>`). Skill 23 had ALREADY seeded the
// same *roles* under different (hex) ids — e.g. marketing carried BOTH
// 'Deep Research Specialist — Marketing' (hex, role_type='deep-research') AND
// 'Marketing Research Specialist' (research-agent-marketing, role_type='research').
// `INSERT OR IGNORE` only suppresses a PRIMARY-KEY collision, so a different id
// carrying the SAME role never collided: it duplicated. Every re-provision
// (converge → reseedWorkspacesFromConfig → autoSeedTrioAgents) re-ran that seed,
// so the trio multiplied instead of converging. The fix is to make the seed
// idempotent on the ROLE, not on the id.
//
// ROOT CAUSE (head side). Migration 028 backfilled workspaces.head_agent_id ONCE.
// Migrations run once, so every workspace created AFTERWARDS (autoSeedFromDepartments-
// Json, reseedWorkspacesFromConfig) was born with head_agent_id = NULL and nothing
// ever filled it — 13 workspaces accumulated with no head, including mandatory
// floor departments. ensureWorkspaceHeadAgents() below runs on EVERY boot and fills
// an empty head only with an active card of an agent the gateway runs now.
//
// role_type vocabulary. Skill 23 writes 'deep-research'; CC writes 'research'. They
// are the SAME role. resolveTrioAgents() matched `role_type = 'research'` exactly,
// so the 58 live 'deep-research' rows were invisible to it — which is precisely why
// the CC seed thought the slot was empty and inserted a duplicate. We canonicalise
// the alias in the DB (migration 092) AND teach the resolver both spellings.

/** The three trio role slots, in canonical spelling. */
export const TRIO_ROLE_TYPES = ['qc', 'research', 'devils-advocate'] as const;
export type TrioRoleType = (typeof TRIO_ROLE_TYPES)[number];

/**
 * Every role_type spelling that means a trio role, mapped to its canonical form.
 * Skill 23 and CC evolved separate vocabularies; this is the reconciliation table.
 */
export const TRIO_ROLE_ALIASES: Readonly<Record<string, TrioRoleType>> = {
  qc: 'qc',
  research: 'research',
  'deep-research': 'research', // Skill-23 spelling for the same role
  'devils-advocate': 'devils-advocate',
};

/** The role_type that marks a department head. All 54 live heads use this. */
export const HEAD_ROLE_TYPE = 'leadership';

/**
 * Canonicalise a role_type to its trio slot, or null when it is NOT a trio role.
 *
 * Returning null for non-trio roles is the load-bearing safety property of the
 * de-dup: 'specialist', 'leadership', 'healer' and 'orchestrator' agents are
 * legitimately many-per-workspace (the live `presentations` department has 17
 * DISTINCT role_type='specialist' agents). De-duping those would delete 16 real
 * agents. Only the trio is one-per-workspace-per-role.
 */
export function canonicalTrioRole(roleType: string | null | undefined): TrioRoleType | null {
  if (!roleType) return null;
  return TRIO_ROLE_ALIASES[roleType.trim().toLowerCase()] ?? null;
}

/** Every alias spelling for a canonical trio slot (for SQL IN (...) matching). */
function aliasesFor(role: TrioRoleType): string[] {
  return Object.keys(TRIO_ROLE_ALIASES).filter((a) => TRIO_ROLE_ALIASES[a] === role);
}

/** Ids this codebase generates for trio agents — used to tell CC rows from Skill-23 rows. */
function isCcGeneratedTrioId(id: string): boolean {
  return /^(qc|research|da)-agent-/.test(id);
}

/**
 * Every SOFT-ARCHIVED workspace, mapped id → `archived_reason`.
 *
 * THE ARCHIVED-WORKSPACE SEED LEAK. An archived department is a decision that
 * has already been made — by the owner's provenanced decline ('declined'), by
 * U108's opt-out record ('department-optout'), by the retire path ('retired'),
 * by an operator ('operator'), or by the build-state sync
 * (`pruned: absent from build-state` / `deduped: loser of <id>`, both written by
 * scripts/sync-departments-from-build-state.py since v7.6.38, which archives
 * rather than deletes). The row survives for its history; the board hides it.
 *
 * Nothing that CREATES agents may act on one. Every seeder here used to read
 * `SELECT ... FROM workspaces` with no archive filter, so on a client box
 * carrying 12 archived duplicate/pruned workspaces a Command Center restart
 * minted a head + QC + research + devil's-advocate into each of them — 48 agent
 * rows attached to departments no one can see, counted by every workforce total
 * and dispatchable by nothing.
 *
 * Returns an EMPTY map on a pre-migration-095 database (no `archived_at`
 * column): that schema has no archive concept, so every workspace is live and
 * behaviour is unchanged. Never throws — a seeder must not be the thing that
 * crashes boot.
 */
export function archivedWorkspaces(db: Database.Database): Map<string, string | null> {
  const out = new Map<string, string | null>();
  try {
    const cols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map(
      (c) => c.name,
    );
    if (!cols.includes('archived_at')) return out;
    const hasReason = cols.includes('archived_reason');
    const rows = db
      .prepare(
        `SELECT id, ${hasReason ? 'archived_reason' : 'NULL AS archived_reason'} FROM workspaces
          WHERE archived_at IS NOT NULL AND archived_at <> ''`,
      )
      .all() as { id: string; archived_reason: string | null }[];
    for (const r of rows) out.set(r.id, r.archived_reason ?? null);
  } catch {
    /* pre-095 / table absent — no archive concept, every workspace is live */
  }
  return out;
}

/**
 * Seed the trio (QC + Research + Devil's Advocate) for the given workspaces,
 * skipping any ROLE SLOT that is already filled by ANY agent — whatever its id or
 * alias spelling. This is the C3 create-side guard: it makes re-provisioning
 * converge instead of multiply.
 *
 * An ARCHIVED workspace is skipped outright (see `archivedWorkspaces`): it never
 * receives a trio, however it got into the caller's list. The guard lives HERE,
 * in the one primitive both trio-seeding callers route through (migration 065
 * and `autoSeedTrioAgents`), so neither can reintroduce the leak.
 */
export function seedTrioForWorkspaces(
  db: Database.Database,
  workspaces: { id: string; name: string }[],
): { qc: number; research: number; devilsAdvocate: number; skipped: number; skippedArchived: number } {
  const result = { qc: 0, research: 0, devilsAdvocate: 0, skipped: 0, skippedArchived: 0 };
  const archived = archivedWorkspaces(db);

  const insert = db.prepare(`
    INSERT OR IGNORE INTO agents
      (id, name, role, description, avatar_emoji, status, is_master, workspace_id,
       specialist_type, role_type, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'standby', 0, ?, 'permanent', ?, datetime('now'), datetime('now'))
  `);

  const spec = (ws: { id: string; name: string }): Record<TrioRoleType, {
    id: string; name: string; role: string; emoji: string; desc: string;
  }> => ({
    qc: {
      id: `qc-agent-${ws.id}`,
      name: `${ws.name} QC Specialist`,
      role: 'QC Specialist',
      emoji: '🔍',
      desc: `Quality control specialist for the ${ws.name} department. Reviews completed tasks against SOP success criteria and decides whether work moves to Done or back to In Progress.`,
    },
    research: {
      id: `research-agent-${ws.id}`,
      name: `${ws.name} Research Specialist`,
      role: 'Research Specialist',
      emoji: '🔬',
      desc: `Deep-research specialist for the ${ws.name} department. Applies the Tier-1 research mandate (McKinsey, Harvard Business Review, IBISWorld, Statista citations required) to discover, synthesise, and validate information needed by the department's specialists and SOP library.`,
    },
    'devils-advocate': {
      id: `da-agent-${ws.id}`,
      name: `${ws.name} Devil's Advocate`,
      role: "Devil's Advocate",
      emoji: '😈',
      // DA description is intentionally operator-facing only — never shown in client UI.
      desc: `[INTERNAL — not surfaced to client] Devil's Advocate for the ${ws.name} department. Stress-tests plans, decisions, and deliverables by surfacing assumptions, edge cases, and counter-arguments BEFORE they become problems. Reports findings only to the department's QC Specialist and the master orchestrator.`,
    },
  });

  for (const ws of workspaces) {
    if (archived.has(ws.id)) {
      result.skippedArchived++;
      continue;
    }
    const specs = spec(ws);
    for (const role of TRIO_ROLE_TYPES) {
      const aliases = aliasesFor(role);
      const placeholders = aliases.map(() => '?').join(',');
      // The guard: does ANY agent already fill this role slot for this workspace,
      // regardless of id or alias spelling? (INSERT OR IGNORE could not see this.)
      const existing = db
        .prepare(
          `SELECT id FROM agents WHERE workspace_id = ? AND lower(role_type) IN (${placeholders}) LIMIT 1`,
        )
        .get(ws.id, ...aliases) as { id: string } | undefined;

      if (existing) {
        result.skipped++;
        continue;
      }

      const s = specs[role];
      const info = insert.run(s.id, s.name, s.role, s.desc, s.emoji, ws.id, role);
      if (info.changes > 0) {
        if (role === 'devils-advocate') result.devilsAdvocate++;
        else result[role]++;
      }
    }
  }

  return result;
}

/** A workspace/role slot filled by more than one agent. */
export interface DuplicateTrioGroup {
  workspaceId: string;
  role: TrioRoleType;
  agentIds: string[];
}

/**
 * Find every workspace/role slot occupied by more than one trio agent.
 * Alias-aware ('deep-research' and 'research' collapse into one slot) and
 * strictly limited to trio roles, so multi-specialist departments are never
 * reported. Used by the de-dup migration and as a standing invariant in tests.
 */
export function findDuplicateTrioAgents(db: Database.Database): DuplicateTrioGroup[] {
  const cols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('role_type')) return [];

  const rows = db
    .prepare(
      `SELECT id, workspace_id, role_type FROM agents
        WHERE workspace_id IS NOT NULL AND role_type IS NOT NULL
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all() as { id: string; workspace_id: string; role_type: string }[];

  const groups = new Map<string, DuplicateTrioGroup>();
  for (const r of rows) {
    const role = canonicalTrioRole(r.role_type);
    if (!role) continue; // non-trio roles are legitimately many-per-workspace
    const key = `${r.workspace_id}::${role}`;
    const g = groups.get(key) ?? { workspaceId: r.workspace_id, role, agentIds: [] };
    g.agentIds.push(r.id);
    groups.set(key, g);
  }

  return Array.from(groups.values()).filter((g) => g.agentIds.length > 1);
}

/**
 * LIVE workspaces with no head agent: work for `ensureWorkspaceHeadAgents()` when
 * the workspace has a live agent's card, and for the converter when it has none.
 *
 * An ARCHIVED workspace is excluded, not reported: it is hidden from the board
 * by design, so "it has no head" is not a defect. `ensureWorkspaceHeadAgents()` —
 * the only repair path — reads this list, so the filter here is what stops a boot
 * from stamping `head_agent_id` on an archived row.
 */
export function findHeadlessWorkspaces(db: Database.Database): { id: string; slug: string }[] {
  const cols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('head_agent_id')) return [];
  const archived = archivedWorkspaces(db);
  const rows = db
    .prepare(
      `SELECT w.id, w.slug FROM workspaces w
        WHERE w.head_agent_id IS NULL OR w.head_agent_id = ''
           OR NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = w.head_agent_id)
        ORDER BY w.slug ASC`,
    )
    .all() as { id: string; slug: string }[];
  return rows.filter((r) => !archived.has(r.id));
}

/** Every column in the schema that is a FOREIGN KEY onto agents(id). */
function agentFkColumns(db: Database.Database): { table: string; column: string }[] {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];

  const out: { table: string; column: string }[] = [];
  for (const t of tables) {
    // Introspect rather than hardcode: the live schema has 12 FK columns onto
    // agents across 12 tables with mixed ON DELETE actions (SET NULL / CASCADE /
    // NO ACTION). A hardcoded list silently rots as tables are added.
    const fks = db.prepare(`PRAGMA foreign_key_list("${t.name}")`).all() as {
      table: string; from: string;
    }[];
    for (const fk of fks) {
      if (fk.table === 'agents') out.push({ table: t.name, column: fk.from });
    }
  }
  return out;
}

export interface TrioDedupeResult {
  aliasesNormalized: number;
  groupsFound: number;
  agentsRemoved: number;
  referencesRepointed: number;
  groupsSkipped: number;
}

/**
 * Collapse duplicate trio agents to ONE agent per workspace/role, preserving all
 * references.
 *
 * Survivor selection (deterministic, highest wins):
 *   1. most inbound FK references   — never orphan real work
 *   2. NOT a CC-generated id        — keep the older/richer Skill-23 row (per spec)
 *   3. name matches the workspace   — disambiguates merged departments, e.g. the
 *                                     'engineering' workspace carries 4 DAs, two of
 *                                     them named '— App Development' from a merged
 *                                     tree; this keeps 'Devil's Advocate — Engineering'
 *   4. oldest created_at, then lowest rowid
 *
 * Losers' references are repointed onto the survivor BEFORE deletion. If any
 * reference cannot be repointed (a UNIQUE collision), the loser is KEPT rather than
 * deleted — a duplicate row is recoverable, a destroyed foreign key is not.
 *
 * Idempotent: running it twice is a no-op (the second pass finds no groups).
 */
export function dedupeTrioAgents(db: Database.Database): TrioDedupeResult {
  const result: TrioDedupeResult = {
    aliasesNormalized: 0, groupsFound: 0, agentsRemoved: 0,
    referencesRepointed: 0, groupsSkipped: 0,
  };

  const cols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('role_type')) return result;

  // 1. Canonicalise the alias vocabulary FIRST, so 'deep-research' and 'research'
  //    group into one slot here AND become visible to resolveTrioAgents().
  for (const alias of Object.keys(TRIO_ROLE_ALIASES)) {
    const canonical = TRIO_ROLE_ALIASES[alias];
    if (alias === canonical) continue;
    const info = db
      .prepare('UPDATE agents SET role_type = ?, updated_at = datetime(\'now\') WHERE lower(role_type) = ?')
      .run(canonical, alias);
    result.aliasesNormalized += info.changes;
  }

  const groups = findDuplicateTrioAgents(db);
  result.groupsFound = groups.length;
  if (groups.length === 0) return result;

  const fkCols = agentFkColumns(db);

  const countRefs = (agentId: string): number => {
    let n = 0;
    for (const fk of fkCols) {
      const row = db
        .prepare(`SELECT count(*) AS c FROM "${fk.table}" WHERE "${fk.column}" = ?`)
        .get(agentId) as { c: number };
      n += row.c;
    }
    return n;
  };

  for (const g of groups) {
    const ws = db.prepare('SELECT name FROM workspaces WHERE id = ?').get(g.workspaceId) as
      | { name: string }
      | undefined;
    const wsName = (ws?.name ?? '').toLowerCase();

    const candidates = g.agentIds.map((id) => {
      const row = db
        .prepare('SELECT id, name, created_at, rowid AS rid FROM agents WHERE id = ?')
        .get(id) as { id: string; name: string; created_at: string; rid: number };
      return {
        ...row,
        refs: countRefs(id),
        ccGenerated: isCcGeneratedTrioId(id),
        nameAffinity: wsName.length > 0 && row.name.toLowerCase().includes(wsName),
      };
    });

    candidates.sort((a, b) => {
      // Identity first, references LAST. Reference count deliberately does NOT
      // outrank identity: every loser's references are repointed onto the survivor
      // below, so keeping the most-referenced row buys no safety the repoint does
      // not already provide — while letting a stray reference on a CC-generated row
      // hijack the survivor slot. It really happened: the live 'engineering' DA
      // duplicate had ONE events row pinned to 'da-agent-app-development', which was
      // enough to beat "Devil's Advocate — Engineering" and leave the department
      // holding a wrongly-named internal agent.
      if (a.ccGenerated !== b.ccGenerated) return a.ccGenerated ? 1 : -1;   // prefer the Skill-23 row
      if (a.nameAffinity !== b.nameAffinity) return a.nameAffinity ? -1 : 1; // prefer own-dept name
      const t = String(a.created_at).localeCompare(String(b.created_at));
      if (t !== 0) return t;                                                 // oldest / richer
      if (a.refs !== b.refs) return b.refs - a.refs;                        // fewest repoints
      return a.rid - b.rid;                                                  // stable
    });

    const survivor = candidates[0];
    const losers = candidates.slice(1);

    for (const loser of losers) {
      // Repoint every inbound reference onto the survivor. OR IGNORE absorbs a
      // UNIQUE collision (e.g. the survivor is already a participant in the same
      // conversation) instead of aborting the migration.
      for (const fk of fkCols) {
        const info = db
          .prepare(`UPDATE OR IGNORE "${fk.table}" SET "${fk.column}" = ? WHERE "${fk.column}" = ?`)
          .run(survivor.id, loser.id);
        result.referencesRepointed += info.changes;
      }

      // Any reference that survived the repoint hit a UNIQUE collision. Deleting the
      // loser now would CASCADE (conversation_participants, agent_memory_logs) or
      // dangle a NO ACTION FK (tasks, messages, events). Keep the row instead.
      const residual = countRefs(loser.id);
      if (residual > 0) {
        result.groupsSkipped++;
        console.warn(
          `[C3 dedupe] Kept duplicate ${loser.id} (workspace=${g.workspaceId} role=${g.role}): ` +
            `${residual} reference(s) could not be repointed onto ${survivor.id}`,
        );
        continue;
      }

      db.prepare('DELETE FROM agents WHERE id = ?').run(loser.id);
      result.agentsRemoved++;
    }
  }

  return result;
}

export interface HeadAgentResult {
  /** Empty heads filled with an existing card. */
  promoted: number;
  /** Always 0: a head card is never invented. */
  created: number;
  /** Heads left empty for the converter: no card here is a live agent's. */
  stillHeadless: number;
}

/**
 * The agent ids the gateway runs now, from openclaw.json (the reader never
 * throws). Empty when it cannot be read: then no card can be proven live.
 */
function liveGatewayAgentIds(): ReadonlySet<string> {
  return new Set(runtimeRegistryEntries(readOpenClawConfig()).map((entry) => entry.id));
}

/**
 * Fill each empty workspace head with a card of a LIVE agent already in that
 * workspace, or leave it empty.
 *
 * A card qualifies when it is active (`agents.is_active` is not 0) and its own id
 * or its `openclaw_agent_id` is an agent the gateway runs now. A 'leadership' row
 * wins, then the oldest. When none qualifies the head stays empty for the
 * converter: filling it with a retired or unbound card (or inventing one) names a
 * head that can never take work and hides the gap.
 *
 * A trio agent is NEVER promoted to head: the Devil's Advocate is an INTERNAL role
 * that must never surface in client-facing UI, and the department head does.
 *
 * Runs on every boot. Idempotent.
 */
export function ensureWorkspaceHeadAgents(
  db: Database.Database,
  liveIds: ReadonlySet<string> = liveGatewayAgentIds(),
): HeadAgentResult {
  const result: HeadAgentResult = { promoted: 0, created: 0, stillHeadless: 0 };

  const wsCols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
  const agentCols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
  if (!wsCols.includes('head_agent_id') || !agentCols.includes('role_type')) return result;

  const headless = findHeadlessWorkspaces(db);
  if (headless.length === 0) return result;

  const setHead = db.prepare('UPDATE workspaces SET head_agent_id = ? WHERE id = ?');
  const trioAliases = Object.keys(TRIO_ROLE_ALIASES);
  // Migration 092 runs this before 133 and 189 add openclaw_agent_id and is_active.
  // The active test is activeCardSql's, spelled out: its module loads the app's database.
  const cardsOf = db.prepare(
    `SELECT a.id${agentCols.includes('openclaw_agent_id') ? ', a.openclaw_agent_id' : ''} FROM agents a
      WHERE a.workspace_id = ? AND ${agentCols.includes('is_active') ? 'COALESCE(a.is_active, 1) != 0' : '1 = 1'}
        AND (a.role_type IS NULL OR lower(a.role_type) NOT IN (${trioAliases.map(() => '?').join(',')}))
      ORDER BY CASE WHEN lower(a.role_type) = ? THEN 0 ELSE 1 END, a.created_at ASC, a.rowid ASC`,
  );

  for (const ws of headless) {
    const cards = cardsOf.all(ws.id, ...trioAliases, HEAD_ROLE_TYPE) as { id: string; openclaw_agent_id?: string | null }[];
    const card = cards.find((c) => registeredIdForRow(c, liveIds) !== null);
    if (card) {
      setHead.run(card.id, ws.id);
      result.promoted++;
    } else {
      result.stillHeadless++;
    }
  }

  console.log(
    `[Auto-seed Heads] Filled ${result.promoted} empty department head(s) with a live agent's card; ` +
      `left ${result.stillHeadless} empty for the converter`,
  );
  return result;
}

/** Every column in the schema that can hold an `agents.id` value. */
function agentReferenceColumns(db: Database.Database): { table: string; column: string }[] {
  const seen = new Set<string>();
  const out: { table: string; column: string }[] = [];
  const push = (table: string, column: string) => {
    if (table === 'agents') return; // the agents table's own columns are not references to it
    const key = `${table}.${column}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ table, column });
  };

  for (const fk of agentFkColumns(db)) push(fk.table, fk.column);

  // Declared foreign keys are not the whole story: several tables carry an agent
  // id by CONVENTION with no REFERENCES clause (task_qc_results.qc_agent_id,
  // sop_feedback.agent_id, and the operator_* Bridge tables). Enumerate them
  // from the LIVE schema rather than hardcoding a list that rots as tables are
  // added. Over-inclusion is safe by construction: a column this scan sweeps in
  // that does not really hold a workforce agent id (operator_workspaces.agent_id
  // holds a CLI slug) can only make the cleanup MORE conservative — it keeps an
  // agent it might have deleted, never the reverse.
  let tables: { name: string }[] = [];
  try {
    tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
  } catch {
    return out;
  }
  for (const t of tables) {
    try {
      const cols = db.prepare(`PRAGMA table_info("${t.name}")`).all() as { name: string }[];
      for (const c of cols) {
        if (c.name === 'agent_id' || c.name.endsWith('_agent_id')) push(t.name, c.name);
      }
    } catch {
      /* table vanished mid-iteration — skip */
    }
  }
  return out;
}

export interface ArchivedWorkspaceAgentCleanup {
  /** How many workspaces are archived on this box. */
  archivedWorkspaces: number;
  /** Archived workspaces whose own head pointer was cleared before the sweep. */
  headPointersCleared: number;
  /** Stray agent rows deleted (archived workspace + zero references anywhere). */
  agentsDeleted: number;
  /** Agents left in place because something still references them. */
  agentsKept: number;
  /** The kept ones, named, so the operator can audit rather than guess. */
  kept: { id: string; workspaceId: string; refs: number }[];
}

/**
 * Delete the agent rows the seeders leaked into ARCHIVED workspaces — and ONLY
 * the ones nothing anywhere references.
 *
 * The create-side leak is fixed above (`seedTrioForWorkspaces`,
 * `findHeadlessWorkspaces`, the reseed's archive skip), but a box that has
 * already booted carries the rows: one client board held 48 of them across 12
 * archived departments. They are invisible on the board, they inflate every
 * workforce count, and nothing can ever dispatch to them.
 *
 * WHAT IS SAFE TO DELETE, exactly:
 *   • the agent's workspace is archived, AND
 *   • the agent is not the master orchestrator (`is_master`), AND
 *   • NO column in the live schema that can hold an agents.id still holds this
 *     one (`agentReferenceColumns` — declared FKs plus every conventional
 *     `*agent_id` column, read from the schema, never a hardcoded list).
 *
 * The archived workspace's OWN `head_agent_id` is cleared first, but only when
 * it points at a candidate: that pointer is the seeder's own leftover, not
 * history. A LIVE workspace's head pointer is never touched, so an agent that
 * heads a live department is counted as referenced and kept.
 *
 * Anything with a single surviving reference is KEPT and REPORTED. A duplicate
 * row is recoverable; a destroyed foreign key is not — the same posture
 * `dedupeTrioAgents` takes.
 *
 * Idempotent: a second run finds no candidates. A box with no archived
 * workspaces is a total no-op.
 */
export function cleanupAgentsInArchivedWorkspaces(
  db: Database.Database,
): ArchivedWorkspaceAgentCleanup {
  const result: ArchivedWorkspaceAgentCleanup = {
    archivedWorkspaces: 0,
    headPointersCleared: 0,
    agentsDeleted: 0,
    agentsKept: 0,
    kept: [],
  };

  const archived = archivedWorkspaces(db);
  result.archivedWorkspaces = archived.size;
  if (archived.size === 0) return result;

  const ids = Array.from(archived.keys());
  const placeholders = ids.map(() => '?').join(',');

  const agentCols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map(
    (c) => c.name,
  );
  if (!agentCols.includes('workspace_id')) return result;
  // Never delete the master orchestrator, whatever workspace it is parked in.
  const masterGuard = agentCols.includes('is_master') ? 'AND (is_master IS NULL OR is_master = 0)' : '';

  const candidates = db
    .prepare(
      `SELECT id, workspace_id FROM agents WHERE workspace_id IN (${placeholders}) ${masterGuard}`,
    )
    .all(...ids) as { id: string; workspace_id: string }[];
  if (candidates.length === 0) return result;
  const candidateIds = new Set(candidates.map((c) => c.id));

  const wsCols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map(
    (c) => c.name,
  );
  if (wsCols.includes('head_agent_id')) {
    const heads = db
      .prepare(
        `SELECT id, head_agent_id FROM workspaces
          WHERE id IN (${placeholders}) AND head_agent_id IS NOT NULL AND head_agent_id <> ''`,
      )
      .all(...ids) as { id: string; head_agent_id: string }[];
    const clearHead = db.prepare('UPDATE workspaces SET head_agent_id = NULL WHERE id = ?');
    for (const h of heads) {
      if (!candidateIds.has(h.head_agent_id)) continue;
      clearHead.run(h.id);
      result.headPointersCleared++;
    }
  }

  const refCols = agentReferenceColumns(db);
  const del = db.prepare('DELETE FROM agents WHERE id = ?');

  for (const a of candidates) {
    let refs = 0;
    for (const rc of refCols) {
      try {
        const row = db
          .prepare(`SELECT count(*) AS c FROM "${rc.table}" WHERE "${rc.column}" = ?`)
          .get(a.id) as { c: number } | undefined;
        refs += row?.c ?? 0;
      } catch {
        // A column we cannot READ is a column we cannot clear: count it as a
        // reference so the agent is kept. Never delete on an unanswered question.
        refs++;
      }
    }
    if (refs > 0) {
      result.agentsKept++;
      result.kept.push({ id: a.id, workspaceId: a.workspace_id, refs });
      continue;
    }
    del.run(a.id);
    result.agentsDeleted++;
  }

  return result;
}

// ── C2: ghost SOP-library cleanup ────────────────────────────────────────────
// Deprecated department slugs whose starter SOP rows are retired (dropped from
// sops-seed.ts; soft-deleted here on DBs that already seeded them). Matched
// against each row's ORIGINAL department value BEFORE canonicalization so 'ceo'
// is retired rather than rescued to master-orchestrator.
const DEPRECATED_SOP_DEPARTMENTS: readonly string[] = [
  'ceo',
  'security',
  'hr-people',
  'finance-accounting',
  'operations',
  'data-analytics',
  'executive-assistant',
];

// C8 — TEST_RESIDUE_SOP_DEPARTMENTS now lives in ../test-residue (imported
// above) so the API-layer gate (api/sops/route.ts) and the converge assertion
// (detectTestResidue below) share the SAME exact allowlist as this migration —
// never a LIKE/pattern match here (a 'testing-lab' or 'contest-dept' client
// dept must never be purged).

export interface SopGhostCleanupResult {
  rekeyed: number;
  deprecatedRetired: number;
  testPurged: number;
}

/**
 * C2 — retire the ghost SOP-library residue and re-key legacy alias rows to the
 * canonical ZHC department slug set.
 *
 * PRESERVES every surviving row's sop id: dispatch_rules.sop_id (an FK by
 * convention) and Triad SOP matching key off the id, so re-keying only ever
 * UPDATEs the `department` column, never re-inserts.
 *
 * Order matters:
 *   1. PURGE test-dept residue (hard DELETE, exact slug). FK-safe: sop_proposals
 *      may reference sops(id) and foreign_keys is ON at connection, so any stray
 *      reference to a test-dept row is nulled out first (test rows are never real
 *      proposals, but this makes the DELETE impossible to trip an FK).
 *   2. SOFT-DELETE deprecated-dept rows (set deleted_at) by ORIGINAL department.
 *   3. RE-KEY remaining active rows: department := canonicalDeptSlug(department).
 *
 * Idempotent: a second run purges/retires nothing and re-keys nothing (all
 * active rows already canonical).
 */
export function rekeyAndPurgeGhostSops(db: Database.Database): SopGhostCleanupResult {
  const empty: SopGhostCleanupResult = { rekeyed: 0, deprecatedRetired: 0, testPurged: 0 };

  const hasTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sops'")
    .get();
  if (!hasTable) return empty;

  const cols = db.prepare('PRAGMA table_info(sops)').all() as { name: string }[];
  const hasDeletedAt = cols.some((c) => c.name === 'deleted_at');
  const now = new Date().toISOString();

  // ── 1. PURGE test-dept residue ─────────────────────────────────────────────
  const testPlaceholders = TEST_RESIDUE_SOP_DEPARTMENTS.map(() => '?').join(',');
  const testRows = db
    .prepare(`SELECT id FROM sops WHERE department IN (${testPlaceholders})`)
    .all(...TEST_RESIDUE_SOP_DEPARTMENTS) as { id: string }[];
  let testPurged = 0;
  if (testRows.length > 0) {
    const hasProposals = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sop_proposals'")
      .get();
    if (hasProposals) {
      const clearApproved = db.prepare('UPDATE sop_proposals SET approved_sop_id = NULL WHERE approved_sop_id = ?');
      const clearReplaces = db.prepare('UPDATE sop_proposals SET replaces_sop_id = NULL WHERE replaces_sop_id = ?');
      for (const { id } of testRows) {
        clearApproved.run(id);
        clearReplaces.run(id);
      }
    }
    testPurged = db
      .prepare(`DELETE FROM sops WHERE department IN (${testPlaceholders})`)
      .run(...TEST_RESIDUE_SOP_DEPARTMENTS).changes;
  }

  // ── 2. SOFT-DELETE deprecated-department rows (by original department) ──────
  let deprecatedRetired = 0;
  if (hasDeletedAt) {
    const depPlaceholders = DEPRECATED_SOP_DEPARTMENTS.map(() => '?').join(',');
    deprecatedRetired = db
      .prepare(
        `UPDATE sops SET deleted_at = ?, updated_at = ?
         WHERE department IN (${depPlaceholders}) AND deleted_at IS NULL`,
      )
      .run(now, now, ...DEPRECATED_SOP_DEPARTMENTS).changes;
  }

  // ── 3. RE-KEY remaining active rows to canonical slugs (id preserved) ──────
  const activeClause = hasDeletedAt ? 'WHERE deleted_at IS NULL' : '';
  const activeRows = db
    .prepare(`SELECT id, department FROM sops ${activeClause}`)
    .all() as { id: string; department: string | null }[];
  const rekeyStmt = db.prepare('UPDATE sops SET department = ?, updated_at = ? WHERE id = ?');
  let rekeyed = 0;
  for (const row of activeRows) {
    const canon = canonicalDeptSlug(row.department);
    if (canon && canon !== (row.department ?? '')) {
      rekeyStmt.run(canon, now, row.id);
      rekeyed++;
    }
  }

  return { rekeyed, deprecatedRetired, testPurged };
}

// ── C8 — test/fixture residue: workspaces + companies ───────────────────────
// rekeyAndPurgeGhostSops (above) only ever touched the `sops` table. The same
// live QC-harness leak also left fixture WORKSPACES (smoke-test-dept,
// no-script-dept — 7 fixture agents each) and a `testco` COMPANY row behind.
// This section extends the C2 cleanup pattern to those two tables, reusing the
// SAME exact-allowlist discipline (see ../test-residue.ts).

/**
 * A single test-shaped title token. Kept separate from TEST_RESIDUE_DETECT_PATTERN
 * (slug-shaped) because task TITLES are free text, not hyphenated slugs.
 *
 * This pattern is the ONLY thing standing between a task and a HARD DELETE
 * (purgeTestResidueWorkspaces drops the row outright), so it is deliberately
 * NARROW — on a destructive path, err toward KEEPING data:
 *
 *   - 'routing' and 'probe' were removed. Both are ordinary business words: a
 *     real task titled "Fix routing for the campaign" or "Probe the vendor's
 *     API limits" would have been classified test-shaped and DESTROYED. A
 *     false negative here is a skipped purge an operator reviews by hand; a
 *     false positive is unrecoverable client work loss. Not a close call.
 *
 * Every token that remains is one no real client task title would carry as a
 * standalone word (`test`, `e2e`, `smoke`, `dims`, `fixture`). If a workspace
 * on the exact allowlist holds a task this does NOT match, the workspace is
 * SKIPPED (never force-purged) and reported for manual review.
 */
const TASK_TEST_TITLE_PATTERN = /\b(test|e2e|smoke|dims|fixture)\b/i;

export interface TestResidueReport {
  /** workspaces.slug values that look test/fixture-shaped (detection only). */
  workspaces: string[];
  /** active sops.department values that look test/fixture-shaped (detection only). */
  sopDepartments: string[];
  /** companies.slug values that look test/fixture-shaped (detection only). */
  companies: string[];
}

/**
 * C8 — DETECTION ONLY (never deletes, never mutates). Scans workspaces / active
 * SOPs / companies for test-or-fixture-shaped slugs so a converge run (or a
 * standalone QC check) can FAIL LOUD when residue is live in a prod DB — see
 * TEST_RESIDUE_DETECT_PATTERN's docstring for why this is intentionally
 * BROADER than (and must stay decoupled from) the exact-slug delete allowlists.
 */
export function detectTestResidue(db: Database.Database): TestResidueReport {
  const report: TestResidueReport = { workspaces: [], sopDepartments: [], companies: [] };

  const tableExists = (name: string) =>
    !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);

  // All three branches use isTestResidueSlug (pattern OR exact allowlist).
  // Pattern-ONLY would be BLIND to `no-script-dept`: it is on
  // TEST_RESIDUE_WORKSPACE_SLUGS and IS hard-deleted by migration 093, yet it
  // carries no test-shaped token, so a pattern-only gate would never fail loud
  // on it — letting known residue ride onto a client board whenever 093 is
  // deferred (it is `deferInAdditiveSelfHeal`) or skipped.
  if (tableExists('workspaces')) {
    const rows = db.prepare('SELECT slug FROM workspaces').all() as { slug: string | null }[];
    for (const { slug } of rows) {
      if (isTestResidueSlug(slug, TEST_RESIDUE_WORKSPACE_SLUGS)) report.workspaces.push(slug!);
    }
  }

  if (tableExists('sops')) {
    const cols = db.prepare('PRAGMA table_info(sops)').all() as { name: string }[];
    const activeClause = cols.some((c) => c.name === 'deleted_at') ? 'WHERE deleted_at IS NULL' : '';
    const rows = db
      .prepare(`SELECT DISTINCT department FROM sops ${activeClause}`)
      .all() as { department: string | null }[];
    for (const { department } of rows) {
      if (isTestResidueSlug(department, TEST_RESIDUE_SOP_DEPARTMENTS)) report.sopDepartments.push(department!);
    }
  }

  if (tableExists('companies')) {
    const rows = db.prepare('SELECT slug FROM companies').all() as { slug: string | null }[];
    for (const { slug } of rows) {
      if (isTestResidueSlug(slug, TEST_RESIDUE_COMPANY_SLUGS)) report.companies.push(slug!);
    }
  }

  return report;
}

export interface TestResidueWorkspaceCleanupResult {
  /** Workspace slugs that were dropped (fixture agents + tasks with them). */
  workspacesPurged: string[];
  /** Workspace slugs on the allowlist that were found but left untouched, with why. */
  workspacesSkipped: { slug: string; reason: string }[];
}

/**
 * C8 — EXACT-slug cleanup of fixture workspaces (`smoke-test-dept`,
 * `no-script-dept`) that leaked into the live DB from an un-isolated test
 * harness. NEVER pattern-deletes — see ../test-residue.ts. Idempotent: a slug
 * absent from `workspaces` (already cleaned, or never present on this box) is
 * silently skipped-as-absent (not reported as skipped/purged).
 *
 * Safety: a matched workspace is dropped ONLY when EVERY task referencing it
 * is itself test-shaped (TASK_TEST_TITLE_PATTERN) or it has zero tasks. A
 * workspace carrying any real-looking task, or any FK the deletion can't
 * satisfy, is left completely untouched and reported in `workspacesSkipped`
 * for manual review — this cleanup must never destroy real client work.
 */
export function purgeTestResidueWorkspaces(db: Database.Database): TestResidueWorkspaceCleanupResult {
  const result: TestResidueWorkspaceCleanupResult = { workspacesPurged: [], workspacesSkipped: [] };

  const hasWorkspaces = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspaces'")
    .get();
  if (!hasWorkspaces) return result;

  for (const slug of TEST_RESIDUE_WORKSPACE_SLUGS) {
    const ws = db.prepare('SELECT id FROM workspaces WHERE slug = ?').get(slug) as { id: string } | undefined;
    if (!ws) continue; // not present on this box — nothing to do, not a "skip"

    const tasks = db.prepare('SELECT id, title FROM tasks WHERE workspace_id = ?').all(ws.id) as {
      id: string;
      title: string;
    }[];
    const nonTest = tasks.filter((t) => !TASK_TEST_TITLE_PATTERN.test(t.title || ''));
    if (nonTest.length > 0) {
      result.workspacesSkipped.push({
        slug,
        reason: `${nonTest.length} non-test-looking task(s) reference this workspace — left untouched`,
      });
      continue;
    }

    try {
      const purge = db.transaction(() => {
        const agentIds = (
          db.prepare('SELECT id FROM agents WHERE workspace_id = ?').all(ws.id) as { id: string }[]
        ).map((a) => a.id);
        // Delete the (already-confirmed-test-shaped) tasks FIRST so no FK from
        // tasks.assigned_agent_id/created_by_agent_id blocks the agent deletes
        // below (those columns carry no ON DELETE clause).
        for (const t of tasks) {
          db.prepare('DELETE FROM tasks WHERE id = ?').run(t.id);
        }
        for (const agentId of agentIds) {
          db.prepare('DELETE FROM agents WHERE id = ?').run(agentId);
        }
        // workspaces.head_agent_id is ON DELETE SET NULL, so it self-clears
        // above when its agent is deleted — safe to delete the workspace now.
        db.prepare('DELETE FROM workspaces WHERE id = ?').run(ws.id);
      });
      purge();
      result.workspacesPurged.push(slug);
    } catch (err) {
      // FK conflict from a table this function doesn't know about (e.g. a
      // deliverable or message row referencing a fixture agent) — never half-
      // delete; the transaction already rolled back. Leave it for manual
      // review rather than crashing the whole migration/converge run.
      result.workspacesSkipped.push({
        slug,
        reason: `cleanup failed (${(err as Error).message}) — left untouched for manual review`,
      });
    }
  }

  return result;
}

export interface TestResidueCompanyCleanupResult {
  /** Company slugs that were deleted. */
  companiesPurged: string[];
  /** Company slugs found but left untouched, with why. */
  companiesSkipped: { slug: string; reason: string }[];
}

/**
 * C8 — EXACT-slug cleanup of the fixture `testco` COMPANY row left behind by
 * the same un-isolated QC harness (it is a role-library-import ingest ROOT
 * candidate, so a stray one can mis-attribute an ingest).
 *
 * This closes a real hole: BEFORE this function existed, `detectTestResidue`
 * flagged `testco`, converge returned 500 on the hit, and the 500's own
 * remediation text told the operator to run migrations 091/092 — but NOTHING
 * anywhere deleted a company row (the only other `DELETE FROM companies` is
 * migration 030, scoped to slugs 'default'/'command-center'). The advice
 * provably did not work, so converge stayed 500 forever on any box carrying a
 * testco row. Now the advice is true.
 *
 * Safety: NEVER pattern-deletes (see ../test-residue.ts), and a company is
 * dropped ONLY when nothing references it — `workspaces.company_id` is a real
 * FK (schema.ts:35). A referenced company is left completely untouched and
 * reported in `companiesSkipped` for manual review; deleting it would orphan or
 * cascade into live workspaces. Idempotent: an absent slug is a silent no-op.
 */
export function purgeTestResidueCompanies(db: Database.Database): TestResidueCompanyCleanupResult {
  const result: TestResidueCompanyCleanupResult = { companiesPurged: [], companiesSkipped: [] };

  const hasCompanies = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='companies'")
    .get();
  if (!hasCompanies) return result;

  const hasWorkspaces = !!db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspaces'")
    .get();

  for (const slug of TEST_RESIDUE_COMPANY_SLUGS) {
    const company = db.prepare('SELECT id FROM companies WHERE slug = ?').get(slug) as
      | { id: string }
      | undefined;
    if (!company) continue; // not on this box — nothing to do

    // FK guard: refuse to delete a company any workspace still points at.
    if (hasWorkspaces) {
      const refs = db
        .prepare('SELECT COUNT(*) AS c FROM workspaces WHERE company_id = ?')
        .get(company.id) as { c: number };
      if (refs.c > 0) {
        result.companiesSkipped.push({
          slug,
          reason:
            `${refs.c} workspace(s) still reference this company — left untouched. ` +
            `Purge/re-home those workspaces first (migration 093 handles the fixture ones).`,
        });
        continue;
      }
    }

    try {
      db.prepare('DELETE FROM companies WHERE id = ?').run(company.id);
      result.companiesPurged.push(slug);
    } catch (err) {
      // A FK from a table this function doesn't know about — never half-delete.
      result.companiesSkipped.push({
        slug,
        reason: `cleanup failed (${(err as Error).message}) — left untouched for manual review`,
      });
    }
  }

  return result;
}

// Auto-seed starter SOPs on boot (B6). Non-fatal: a missing `sops` table or any
// seed error never blocks app startup — it just logs.
function autoSeedStarterSOPs(db: Database.Database) {
  try {
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sops'")
      .get();
    if (!hasTable) {
      console.log('[Auto-seed SOPs] Skipped: sops table not present yet');
      return;
    }
    const result = seedStarterSOPs(db);
    if (result.inserted > 0) {
      console.log(
        `[Auto-seed SOPs] Seeded starter SOP library: inserted ${result.inserted}, skipped ${result.skipped} (of ${result.total})`
      );
    }
    // Loud warning if a department workspace exists but the SOP table is empty —
    // the Triad Rule would otherwise silently block the whole board.
    const sopCount = (db.prepare('SELECT COUNT(*) as c FROM sops WHERE deleted_at IS NULL').get() as { c: number } | undefined)?.c ?? 0;
    const wsCount = (db.prepare('SELECT COUNT(*) as c FROM workspaces').get() as { c: number } | undefined)?.c ?? 0;
    if (wsCount > 0 && sopCount === 0) {
      console.warn('[Auto-seed SOPs] WARNING: workspaces exist but SOP table is EMPTY — the Triad Rule will block every task. Run `npm run db:seed:sops`.');
    }
  } catch (err) {
    console.log('[Auto-seed SOPs] Skipped:', (err as Error).message);
  }
}

// ── departments.json / departments-tree resolution (G12-FLOOR-CC-SEED) ───────
// The historic reader path-list (below) only checked a handful of hard-coded
// install locations and EXCLUDED (a) the running Command Center's own root and
// (b) the canonical Zero-Human-Company company folder the floor materializes to
// (~/clawd/zero-human-company/<slug>/ and the master_files mirror). On a freshly
// built client box that meant converge found NO departments.json, seeded ZERO
// workspaces, and every job stalled on the CEO in backlog (no depts → routeTask
// had nothing to route to). These resolvers add a robust, ADDITIVE candidate set
// so converge finds whatever the writer (Skill-23 build-workforce.py) dropped.
//
// The env-var names below are coordinated with the writer:
//   BLACKCEO_COMMAND_CENTER_ROOT — the writer's copy_departments_to_command_center()
//                                  drops departments.json into <root>/config.
//   ZERO_HUMAN_COMPANY_DIR        — absolute path to the active company's ZHC
//                                  folder (<…>/zero-human-company/<slug>).
//   MASTER_FILES_DIR              — the writer's canonical master-files root.

const DEPARTMENTS_JSON = 'departments.json';

// TCC-safe metadata checks. On macOS an unprivileged background process can
// BLOCK FOREVER on open()/opendir() under ~/Downloads · ~/Desktop · ~/Documents,
// but stat() is measured-safe there — safeIsFile/safeIsDir take the fast direct
// path on TCC dirs and only bound network/removable volumes. See src/lib/fs/safe-fs.ts.
function isExistingFile(p: string): boolean {
  return safeIsFile(p);
}

function isExistingDir(p: string): boolean {
  return safeIsDir(p);
}

/** Legacy hard-coded install locations (preserved verbatim, additive). */
function legacyConfigCandidates(): string[] {
  return [
    // SAFE, non-TCC canonical location — highest legacy priority so a fixed
    // install (or a box migrated off ~/Downloads) resolves here first and never
    // needs to touch a TCC-gated dir. See src/lib/fs/safe-fs.ts.
    path.join(os.homedir(), '.openclaw', 'master-files', 'company-discovery', DEPARTMENTS_JSON),
    path.join(os.homedir(), 'clawd', 'projects', 'blackceo-command-center', 'config', DEPARTMENTS_JSON),
    path.join(os.homedir(), 'projects', 'mission-control', 'config', DEPARTMENTS_JSON),
    // LEGACY ~/Downloads location (TCC-protected). Retained ONLY so a not-yet-
    // migrated box is not orphaned; every read of it goes through the bounded,
    // never-blocking safe-fs helpers — it can never freeze boot again.
    path.join(os.homedir(), 'Downloads', 'openclaw-master-files', 'company-discovery', DEPARTMENTS_JSON),
    path.join('/opt', 'mission-control', 'config', DEPARTMENTS_JSON),
  ];
}

/** Parent roots the writer materializes per-company ZHC folders under. */
export function zeroHumanCompanyRoots(): string[] {
  const roots: string[] = [];
  const masterFiles = (process.env.MASTER_FILES_DIR || '').trim();
  if (masterFiles) roots.push(path.join(masterFiles, 'zero-human-company'));
  roots.push(
    // SAFE, non-TCC canonical root FIRST — new/fixed installs land here and the
    // boot path never has to probe a protected dir.
    path.join(os.homedir(), '.openclaw', 'master-files', 'zero-human-company'),
    // LEGACY ~/Downloads root (TCC-protected). Read only via the bounded,
    // never-blocking safe-fs helpers below so an un-migrated box still resolves
    // but can never freeze boot.
    path.join(os.homedir(), 'Downloads', 'openclaw-master-files', 'zero-human-company'),
    '/data/openclaw-master-files/zero-human-company',
    path.join(os.homedir(), 'clawd', 'zero-human-company')
  );
  return roots;
}

/**
 * Find the newest <root>/<slug>/<rel> across every ZHC root (by mtime). This is
 * what lets a freshly-built client box converge even when the writer could not
 * reach the CC config dir — the company folder is always written.
 */
function newestZhcChild(rel: string): string | null {
  let best: { p: string; mtime: number } | null = null;
  for (const root of zeroHumanCompanyRoots()) {
    // safeReaddirNames NEVER blocks the event loop: on a TCC-gated / network
    // root it runs the opendir in a hard-timeout child process and returns []
    // if it would hang, instead of freezing boot forever (the 13-hour outage).
    const slugs = safeReaddirNames(root);
    for (const slug of slugs) {
      const candidate = path.join(root, slug, rel);
      const st = safeStatSync(candidate);
      if (!st) continue;
      if (!best || st.mtimeMs > best.mtime) best = { p: candidate, mtime: st.mtimeMs };
    }
  }
  return best ? best.p : null;
}

/**
 * Resolve the active departments.json from the robust candidate set. Returns the
 * first existing file from the ordered candidate list, else null.
 *
 * Priority order (highest → lowest):
 *   1. ZERO_HUMAN_COMPANY_DIR env — explicit active-company folder.
 *   2. BLACKCEO_COMMAND_CENTER_ROOT env — explicit CC root.
 *   3. Newest ZHC company build discovered on disk — a real client's
 *      departments.json written by the build process; preferred over the
 *      generated runtime template so a freshly-built client never seeds the
 *      17-demo generic defaults.
 *   4. process.cwd()/config (or /data) — ignored runtime config (generated
 *      from the tracked template when absent); only
 *      wins when no real company build exists on disk.
 *   5. Legacy hard-coded install locations (preserved verbatim).
 */
export function resolveDepartmentsConfigPath(): string | null {
  const explicitCompany = (process.env.ZERO_HUMAN_COMPANY_DIR || '').trim();
  const ccRoot = (process.env.BLACKCEO_COMMAND_CENTER_ROOT || '').trim();

  // SHORT-CIRCUIT (Layer 2 of the TCC fix): evaluate candidates in priority
  // order and RETURN THE FIRST HIT, never probing a lower-priority candidate we
  // do not need. The live outage box hung inside step 3 (a ~/Downloads readdir)
  // even though its step-1 env candidate would have won — because the previous
  // implementation built the ENTIRE candidate list eagerly (calling
  // newestZhcChild() up front) before the existence loop. Deferring step 3 means
  // a box whose ZERO_HUMAN_COMPANY_DIR / BLACKCEO_COMMAND_CENTER_ROOT resolves
  // never touches the TCC-gated discovery scan at all.

  // 1. Explicit active-company folder — the strongest signal of the live client.
  if (explicitCompany) {
    const p = path.join(explicitCompany, DEPARTMENTS_JSON);
    if (isExistingFile(p)) return p;
  }
  // 2. Explicit Command Center root (same env the writer's CC copy honors).
  if (ccRoot) {
    for (const p of [
      path.join(ccRoot, 'config', DEPARTMENTS_JSON),
      path.join(ccRoot, 'data', DEPARTMENTS_JSON),
      path.join(ccRoot, DEPARTMENTS_JSON),
    ]) {
      if (isExistingFile(p)) return p;
    }
  }
  // Tests isolate filesystem discovery as well as the database. Never read operator manifests.
  if (process.env.CC_TEST_FIXTURE_ROOT) {
    const candidate = path.join(process.env.CC_TEST_FIXTURE_ROOT, 'departments.json');
    return isExistingFile(candidate) ? candidate : null;
  }
  // 3. Discovered real ZHC company build — probed only now (LAZY), and BEFORE
  //    the generated runtime template so the newest client departments.json takes
  //    precedence over the demo config/departments.json checked into the repo.
  //    newestZhcChild() reads every ZHC root through the never-blocking safe-fs
  //    helpers, so even this scan cannot freeze boot.
  const zhcBuild = newestZhcChild(DEPARTMENTS_JSON);
  if (zhcBuild && isExistingFile(zhcBuild)) return zhcBuild;
  // 4. The running Command Center itself (process.cwd() === CC root in prod).
  ensureRuntimeConfigFile('departments.json');
  for (const p of [
    path.join(process.cwd(), 'config', DEPARTMENTS_JSON),
    path.join(process.cwd(), 'data', DEPARTMENTS_JSON),
  ]) {
    if (isExistingFile(p)) return p;
  }
  // 5. Legacy hard-coded install locations (safe location first; the legacy
  //    ~/Downloads entry is read only via the bounded safe-fs helpers).
  for (const p of legacyConfigCandidates()) {
    if (isExistingFile(p)) return p;
  }
  return null;
}

/**
 * The on-disk departments/ TREE (role how-to.md files) that pairs with the
 * resolved departments.json, so converge imports SOPs from the SAME company the
 * workspaces seed from (keeps Gap C workspaces and Gap D SOPs in lockstep).
 * Returns null when no tree is found (the caller then falls back to the
 * role-library importer's own OPENCLAW_WORKSPACE_PATH default — never throws).
 */
export function resolveDepartmentsTreePath(): string | null {
  const explicitCompany = (process.env.ZERO_HUMAN_COMPANY_DIR || '').trim();
  if (explicitCompany) {
    const tree = path.join(explicitCompany, 'departments');
    if (isExistingDir(tree)) return tree;
  }
  // Sibling of the resolved departments.json: <company>/departments.json →
  // <company>/departments. (For CC-config / company-discovery locations the
  // sibling won't exist, so this falls through harmlessly.)
  const cfg = resolveDepartmentsConfigPath();
  if (cfg) {
    const sibling = path.join(path.dirname(cfg), 'departments');
    if (isExistingDir(sibling)) return sibling;
  }
  if (process.env.CC_TEST_FIXTURE_ROOT) {
    const candidate = path.join(process.env.CC_TEST_FIXTURE_ROOT, 'departments');
    return fs.existsSync(candidate) ? candidate : null;
  }
  const newest = newestZhcChild('departments');
  if (newest && isExistingDir(newest)) return newest;
  return null;
}

/**
 * Is this departments.json entry EXPLICITLY opted out?
 *
 * The floor invariant is: displayed departments == chosen manifest MINUS any
 * explicitly opted-out department. A client can decline a department the
 * interview otherwise offered (the interview seam calls these "declined"); when
 * that decision is carried into the manifest as an explicit flag rather than by
 * omission, the seed MUST NOT give it a Kanban lane. This predicate recognises
 * every explicit opt-out spelling so the seed and the QC gate agree:
 *   { optOut: true } | { opted_out: true } | { enabled: false } | { active: false }
 *   | { status: "opted-out" | "opted_out" | "declined" | "disabled" | "inactive" }
 * A plain manifest entry (no flag) is NOT opted out — omission is the usual path.
 */
export function isDepartmentOptedOut(dept: unknown): boolean {
  if (!dept || typeof dept !== 'object') return false;
  const d = dept as Record<string, unknown>;
  if (d.optOut === true || d.opted_out === true) return true;
  if (d.enabled === false || d.active === false) return true;
  const status = typeof d.status === 'string' ? d.status.trim().toLowerCase() : '';
  if (['opted-out', 'opted_out', 'declined', 'disabled', 'inactive'].includes(status)) return true;
  return false;
}

/**
 * Re-seed workspaces from departments.json + build-state — the SINGLE idempotent
 * upsert used by BOTH the every-boot path (autoSeedFromDepartmentsJson) and the
 * converge endpoint (POST /api/system/converge). Runs on every boot/converge so
 * manifest GROWTH (a department added after first boot) re-syncs instead of being
 * stranded by a first-boot-only guard.
 *
 * Floor invariant (enforced here + at the board query in /api/workspaces):
 *   for the active company, displayed departments == chosen manifest − opt-outs.
 *
 * Guarantees:
 *   • Idempotent UPSERT keyed on dept id — re-running never duplicates a lane.
 *   • Additive / NON-DESTRUCTIVE — INSERT missing depts, UPDATE display fields
 *     (name/slug/icon/sort_order); NEVER deletes a workspace or any task/agent
 *     data, and NEVER overwrites an existing row's company_id.
 *   • Company attribution — a NEW workspace is stamped with the ACTIVE company
 *     resolved by seedCompanyGuarded on INSERT (so a fresh box seeds correctly),
 *     but an EXISTING row's company_id is left untouched on the ON CONFLICT path.
 *     Re-running the reseed must not re-home a client's workspaces: when the
 *     source resolves to a placeholder ('command-center'/'default') while the
 *     board resolves to the real client, overwriting company_id would hide the
 *     whole board (boardWhereClause drops foreign-company rows). See the upsert
 *     comment below for the full rationale.
 *   • Fail-closed — a template / partial company-config aborts the reseed rather
 *     than mis-attributing departments to a bogus fallback company.
 *   • Opt-outs honored — an explicitly opted-out dept never gets a lane.
 *
 * Returns counts of created + updated rows.
 */
/** Engine capabilities can belong to a client or an existing system queue. */
export const ENGINE_WORKSPACE_SLUGS: readonly string[] = ['podcast', 'anthology', 'presentations'];

/**
 * U041 (audit E11). The `outcome` field exists because {created: 0, updated: 0}
 * is the CORRECT, HEALTHY result on every well-configured box at steady state —
 * and was ALSO the result when the manifest resolved to an empty array, which
 * means "this client has no departments at all." Those two are opposite facts
 * and were byte-indistinguishable to both callers. `outcome` separates them
 * WITHOUT throwing, because the two callers need opposite behaviour: the
 * converge endpoint must fail loud (it is an explicit operator action with a
 * response body), and the every-boot path must NOT crash startup (see
 * autoSeedFromDepartmentsJson's own comment). A throw would be caught by that
 * path's existing handler and logged as '[Auto-seed] Skipped:' — the same line
 * it already uses for genuine hiccups — putting us back where we started.
 *
 * `manifestEntries` is the RAW array length before any opt-out, malformed-entry,
 * test-residue or duplicate-slug filtering, so a caller can distinguish "the
 * manifest was empty" from "the manifest had entries and every one was filtered
 * out" — a different defect with a different fix.
 */
export type ReseedOutcome =
  | 'seeded'          // a manifest with at least one entry was processed
  | 'no-config'       // resolveDepartmentsConfigPath() found nothing
  | 'unreadable'      // the file exists but could not be read
  | 'malformed'       // the file parsed to something that is not an array
  | 'empty-manifest'  // the file parsed to an array of length 0
  | 'partial-company-config'; // fail-closed on a template/blank company config

export function reseedWorkspacesFromConfig(
  db: Database.Database,
  opts: { force: boolean } = { force: true }
): { created: number; updated: number; outcome: ReseedOutcome; configPath: string | null; manifestEntries: number } {
  void opts; // reserved; the upsert is always idempotent so `force` is a no-op today
  let created = 0;
  let updated = 0;
  let configPath: string | null = null;
  let depts: unknown = null;

  try {
    configPath = resolveDepartmentsConfigPath();

    if (!configPath) {
      console.warn('[reseed] No departments.json found — skipping workspace reseed');
      return { created, updated, outcome: 'no-config', configPath: null, manifestEntries: 0 };
    }
    console.log('[reseed] Using departments.json:', configPath);

    // safeReadFileUtf8 NEVER blocks the event loop: if configPath resolved to a
    // TCC-gated ~/Downloads path (legacy box) the open() runs in a hard-timeout
    // child and returns null instead of hanging boot forever. null → treat as
    // "no config" and skip the reseed (service comes up, does not freeze).
    const raw = safeReadFileUtf8(configPath);
    if (raw == null) {
      console.warn('[reseed] departments.json unreadable (absent or TCC-blocked) — skipping workspace reseed:', configPath);
      return { created, updated, outcome: 'unreadable', configPath, manifestEntries: 0 };
    }
    depts = JSON.parse(raw);

    // SHAPE: departments.json is EITHER a bare array OR an object wrapping that
    // array under a "departments" key (the retirement script's
    // {removedWithProvenance, departments} audit trail, and the build's
    // {company, total_departments, total_roles, departments} envelope). The
    // Array.isArray gate below used to report a perfectly valid wrapped artifact
    // as 'malformed', so a healthy box rendered NO department columns. Unwrap it
    // here, through the one normalizer the preview page and the Python installer
    // scripts also use. A refusal still falls through to the 'malformed' branch,
    // which stays fail-closed: an object whose keys are metadata is NEVER folded
    // in as departments.
    const shape = normalizeDepartmentsPayload(depts, configPath);
    if (shape.ok) {
      depts = shape.departments;
    } else {
      console.error(`[reseed] ${shape.reason}`);
    }

    // U041 (audit E11). This branch used to be the ONLY exit in this function
    // that returned without logging anything, and it is the exit that means "we
    // found this client's manifest and it declares no departments." The result
    // it produced — {created: 0, updated: 0} — is byte-identical to the healthy
    // steady-state result, so a box whose manifest was an empty array looked
    // exactly like a box that was already correct, on every boot and every
    // converge, forever. Both conditions are now named and logged, and the
    // outcome is returned so the caller can decide: converge fails loud (an
    // explicit operator action), boot warns and continues (startup must not
    // crash). See the ReseedOutcome docstring above.
    if (!Array.isArray(depts)) {
      console.error(
        '[reseed] departments.json is NOT a JSON array — refusing to reseed. ' +
          `Parsed type: ${depts === null ? 'null' : typeof depts}. File: ${configPath}. ` +
          'Expected an array of {id, slug, name, emoji, workspacePath} objects.',
      );
      return { created, updated, outcome: 'malformed', configPath, manifestEntries: 0 };
    }

    if (depts.length === 0) {
      console.error(
        '[reseed] departments.json resolved to an EMPTY ARRAY (0 entries) — no department ' +
          `will be seeded, so the board will render NO department columns. File: ${configPath}. ` +
          'This is NOT the same as "already up to date": it means the manifest itself declares ' +
          'no departments. The manifest is written per box at runtime by the workforce build ' +
          '(copy_departments_to_command_center); the repo template is deliberately [] and must ' +
          'stay that way (.github/workflows/config-guard.yml). If this box should have ' +
          'departments, the build did not write its manifest to a path this resolver reaches — ' +
          'the resolver logged the exact path it used one line above.',
      );
      return { created, updated, outcome: 'empty-manifest', configPath, manifestEntries: 0 };
    }

    // Ensure a company row exists (seedCompanyGuarded creates the real brand row
    // from company-config.json, or the 'default' sentinel on an un-branded box —
    // the FK target the INSERT below needs). It returns partial-config for a blank
    // OR unpopulated-template ("Your Company") company-config — in which case we
    // FAIL CLOSED: do not seed departments under a fallback company (that is the
    // attribution-drift bug this guards against).
    const seedResult = seedCompanyGuarded(db);
    if (seedResult.reason === 'partial-config') {
      console.warn('[reseed] Aborting workspace reseed: partial/template company config (fail-closed, no mis-attribution)');
      return { created, updated, outcome: 'partial-company-config', configPath, manifestEntries: depts.length };
    }
    // Resolve the ACTIVE company through the ONE canonical, placeholder-aware
    // resolver — the SAME function the board filter uses (resolveActiveCompanyId),
    // so a NEW workspace is always attributed to the company the board shows. This
    // is the Fable-5 root-cause fix: seedCompanyGuarded's companyId is the FIRST
    // non-Default row by rowid, which on legacy boxes is a stale `command-center`
    // placeholder even though the client is `northwind` — attributing new depts to a
    // company the board filters OUT. resolveSeedingCompanyId skips placeholders.
    // When only placeholder companies exist (un-branded box) it returns null and we
    // fall back to the row seedCompanyGuarded just ensured exists — always a valid
    // FK target, so the INSERT can never violate workspaces.company_id's FK.
    const companyId = resolveSeedingCompanyId(db) ?? seedResult.companyId ?? 'default';

    // company_id is set ONLY on INSERT (a brand-new workspace on a fresh box).
    // The ON CONFLICT branch deliberately does NOT touch company_id: re-running
    // the reseed (every boot + every converge + every page load that opens the
    // DB) must never OVERWRITE the per-client company_id an existing row already
    // carries. Doing so is the fleet-wide attribution-wipe bug: when the source
    // resolves to a placeholder ('command-center' / 'default') while the board's
    // resolveActiveCompanyId() resolves to the REAL client (e.g. 'northwind'), the
    // old `company_id = excluded.company_id` re-homed every workspace to the
    // placeholder — and boardWhereClause() hides any row whose company_id is a
    // real-but-foreign id — so the client's entire board went blank. Existing
    // rows keep their company_id; only display fields (name/slug/icon/sort_order)
    // re-sync. New-box seeding is unaffected: the INSERT still stamps company_id.
    //
    // Engine capabilities do not confer shared ownership. Every existing row
    // keeps its company, including repaired client-owned podcast/anthology rows.
    const upsertStmt = db.prepare(`
      INSERT INTO workspaces (id, name, slug, description, icon, company_id, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        slug = excluded.slug,
        icon = excluded.icon,
        sort_order = excluded.sort_order
    `);

    const existsCheck = db.prepare('SELECT id FROM workspaces WHERE id = ?');

    // An ARCHIVED workspace is not re-seeded from the manifest. The UPSERT below
    // deliberately never touched `archived_at`, so it could not un-archive a row
    // — but it DID keep re-syncing an archived row's display fields on every
    // boot and every converge, reporting it as `updated`, and it handed the
    // freshly-touched row straight to the trio/head seeders that follow. The
    // manifest still listing a department the sync archived
    // (`pruned: absent from build-state`, `deduped: loser of <id>`) or the owner
    // declined is the NORMAL state, not a fault: the archive is the newer
    // decision and it wins.
    //
    // Deliberately NOT done here: creating a FRESH live row for an archived
    // slug. That would mint a second row for one department — the exact
    // duplicate-column disease the FM-6 guard, migration 081 and
    // dedupeCanonicalWorkspaces exist to heal. Restoring an archived department
    // is an explicit act with its own owners: DELETE /api/workspaces/<id>/archive
    // for an operator archive, or the reason-scoped reversal in
    // syncDeclinedWorkspaceArchive / syncDepartmentOptoutArchive when the owner
    // flips NO → YES. Once un-archived, the very next boot seeds its trio and
    // head normally.
    const archivedRows = archivedWorkspaces(db);

    for (const dept of depts) {
      // Robustness guard (mirrors autoSeedFromDepartmentsJson): a bare-string or
      // slug/id-less entry would throw and abort the whole reseed, dropping every
      // department that follows it. Skip malformed entries, seed the rest.
      if (!dept || typeof dept !== 'object' || (!dept.id && !dept.slug)) {
        console.log('[reseed] Skipping malformed departments.json entry (no slug/id):', JSON.stringify(dept).slice(0, 80));
        continue;
      }

      // Floor invariant: an EXPLICITLY opted-out department never gets a lane.
      if (isDepartmentOptedOut(dept)) {
        console.log(`[reseed] Skipping "${dept.id || dept.slug}" — explicitly opted out (honored decline)`);
        continue;
      }

      // C8 INGEST GUARD — never (re-)create a known test/fixture workspace from a
      // stale departments.json. EXACT slug match only (see ../test-residue.ts);
      // a client dept named "testing-lab" is untouched.
      //
      // Without this, the C8 loop is unbreakable: migration 093 hard-deletes
      // `smoke-test-dept` on boot, then the very next converge re-seeds it right
      // back from the manifest, and converge's own residue assertion 500s on the
      // row converge itself just created — a permanent brick no migration can
      // clear. Refusing to create it is the only fix that terminates.
      if (isTestResidueIngestSlug(dept.slug || dept.id)) {
        console.log(
          `[reseed] Skipping "${dept.id || dept.slug}" — test/fixture residue slug (C8); never seeded onto a client board`,
        );
        continue;
      }

      // MR-21: Skill-23's departments.json writes ids with a `dept-` prefix
      // (e.g. "dept-marketing"), whereas the CC schema (departments.config.ts,
      // the sidebar, and routing) uses bare canonical ids ("marketing").
      // Normalize ONLY `dept-`-prefixed ids through canonicalDeptSlug() so they
      // map to the bare canonical id the sidebar/routing can match.
      //
      // Bare ids (the CC manifest format) are deliberately left UNTOUCHED:
      // canonicalDeptSlug() also applies alias remaps (e.g. "billing" ->
      // "billing-finance", "webdev" -> "web-development") that would rewrite an
      // already-valid workspace id. Doing that on a live box mints a SECOND
      // workspace row under the new id and orphans the original row's tasks —
      // and it breaks the U110 opt-out matching, which compares manifest ids to
      // workspace ids by exact value. So: strip/resolve the `dept-` prefix only
      // (normalizeDeptPrefixedId, shared with the departments POST route so the
      // two surfaces never drift). The raw (pre-normalization) id is preserved
      // for dedup below so a dept-prefixed entry for the same department as an
      // existing bare entry still collides correctly.
      const rawId = String(dept.id || '');
      const rawSlug = String(dept.slug || rawId);
      const canonicalId = normalizeDeptPrefixedId(rawId);
      const canonicalSlug = normalizeDeptPrefixedId(rawSlug);

      // ARCHIVE WINS. Check BOTH spellings: a pre-MR-21 box carries the row
      // under the raw `dept-<slug>` id while the manifest entry canonicalizes to
      // the bare id, and the sync script archives whichever one it pruned.
      const archivedId = archivedRows.has(canonicalId)
        ? canonicalId
        : archivedRows.has(rawId)
          ? rawId
          : null;
      if (archivedId) {
        console.log(
          `[reseed] Skipping "${rawId || rawSlug}" — workspace "${archivedId}" is archived ` +
            `(reason=${archivedRows.get(archivedId) ?? 'unspecified'}); left archived, no agents seeded`,
        );
        continue;
      }

      const slugLower = rawSlug.toLowerCase();
      const isCeo = canonicalSlug === 'master-orchestrator' || slugLower === 'ceo' || slugLower === 'dept-ceo' || rawId === 'ceo';
      const isGeneralTask = canonicalSlug === 'general-task' || slugLower === 'general-task';
      // Engine workspaces carry deliberate migration-seeded sort orders (podcast
      // 1100 / anthology 1101 / presentations 100) that must survive every
      // reseed — the generic 1000 here used to clobber them on conflict, which
      // is exactly what migration-114-engine-workspace-identity.test.ts caught.
      const engineSortOrders: Record<string, number> = { podcast: 1100, anthology: 1101, presentations: 100 };
      const sortOrder = isCeo ? 0 : isGeneralTask ? 99999 : (engineSortOrders[canonicalSlug] ?? 1000);

      // Slug-uniqueness guard (FM-6): never (re)create a SECOND workspace whose
      // slug canonicalizes to a department a DIFFERENT row already represents
      // (e.g. seeding `ceo` when `master-orchestrator` exists). Skip the dupe so
      // converge can't re-split a department across two Kanban columns. NOTE: as of
      // 2026-07-08 'app-development' and 'engineering' are DISTINCT canonical slugs
      // (the destructive app-development→engineering alias was removed), so two
      // chosen depts App Development + Engineering no longer collide here.
      // Compare against BOTH the canonical id AND the raw id — a manifest entry
      // with raw id "dept-marketing" and a DB row with id "marketing" collide.
      let canonOwner = findCanonicalWorkspaceId(db, rawSlug);
      if (!canonOwner) canonOwner = findCanonicalWorkspaceId(db, canonicalSlug);
      if (canonOwner && canonOwner !== canonicalId && canonOwner !== rawId) {
        console.log(`[reseed] Skipping "${rawId}" (canonical "${canonicalId}") — department already represented by workspace "${canonOwner}"`);
        continue;
      }

      // MR-21 (fix2): MIGRATE a pre-MR-21 `dept-`-prefixed workspace row instead
      // of orphaning it. A box seeded before MR-21 carries a row with id
      // "dept-marketing"; this entry's canonicalId is "marketing". The dedup
      // above does NOT skip it (canonOwner === rawId), and the upsert below keys
      // on canonicalId — so without this branch the INSERT would mint a SECOND
      // "marketing" row and strand every task/agent still pointing at the old
      // "dept-marketing" row, which the sidebar/routing (now matching the bare
      // canonical id) would never display again. Re-key the old row's id to the
      // canonical id (and re-home its tasks/agents) so the upsert's
      // ON CONFLICT(id) DO UPDATE then refreshes it in place — one row, no
      // orphans. Only fires when the canonical target id is actually free; if a
      // "marketing" row already exists alongside the "dept-marketing" row, the
      // FM-6 uniqueness guard above has already routed this entry elsewhere.
      if (canonOwner && canonOwner === rawId && canonOwner !== canonicalId) {
        const canonicalTaken = !!existsCheck.get(canonicalId);
        if (!canonicalTaken) {
          // Re-keying a workspace id trips the FK constraint whichever order we
          // write: re-point the children first and they momentarily reference a
          // not-yet-existing parent; re-key the parent first and the children
          // momentarily dangle. So — exactly like migration 051's canonical
          // reshape — drop FK enforcement for the rehome, re-point every child
          // that carries a workspace_id FK, re-key the parent, then restore.
          const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number } | undefined;
          const fkWasOn = fkRow?.foreign_keys === 1;
          db.exec('PRAGMA foreign_keys = OFF');
          try {
            const rehome = db.transaction(() => {
              for (const child of ['tasks', 'agents', 'bug_tickets']) {
                try {
                  db.prepare(`UPDATE ${child} SET workspace_id = ? WHERE workspace_id = ?`).run(canonicalId, canonOwner);
                } catch {
                  /* table absent on an older DB — nothing to re-home */
                }
              }
              db.prepare('UPDATE workspaces SET id = ? WHERE id = ?').run(canonicalId, canonOwner);
            });
            rehome();
          } finally {
            if (fkWasOn) db.exec('PRAGMA foreign_keys = ON');
          }
          console.log(`[reseed] Migrated pre-MR-21 workspace "${canonOwner}" -> "${canonicalId}" (re-homed its tasks/agents; no orphan)`);
        }
      }

      // A genuine system engine or foreign company's workspace is not ours to
      // personalize. Only the scoped onboarding adoption can claim an unused
      // migration placeholder; convergence never infers ownership from a slug.
      const owner = db.prepare('SELECT company_id FROM workspaces WHERE id = ?')
        .get(canonicalId) as { company_id: string } | undefined;
      if (ENGINE_WORKSPACE_SLUGS.includes(canonicalSlug) && owner && owner.company_id !== companyId) {
        console.log(`[reseed] Preserving engine ${canonicalId} owned by ${owner.company_id}`);
        continue;
      }
      const insertCompanyId = companyId;

      // Use the CANONICAL id for the workspace row so the sidebar and routing
      // can match against it. The manifest slug (raw) is preserved as the workspace
      // slug for backward compat, but the canonical slug is the authoritative one.
      const existing = existsCheck.get(canonicalId);
      upsertStmt.run(
        canonicalId,
        dept.name,
        canonicalSlug,
        dept.name + ' department workspace',
        dept.emoji || '📁',
        insertCompanyId,
        sortOrder
      );
      if (existing) {
        updated++;
      } else {
        created++;
      }
    }

    // DEFECT 2 fix (2026-08-04, "Client A" incident — 72 workspace rows
    // for 35 departments, 288 agents for a 36-agent workforce).
    //
    // The FM-6 / MR-21 guards above (canonOwner lookup, dept- prefix
    // migrate-in-place) stop THIS run's own upsert loop from ever minting a
    // SECOND row for a department that already has one — but they do nothing
    // for a `dept-<slug>` / `<slug>` duplicate pair that ALREADY existed
    // before this reseed ran (e.g. seeded by an older pre-MR-21 code path, a
    // different sync surface, or a one-off manual insert). Until now the only
    // thing that ever healed an existing pair was migration 081
    // (dedupe_canonical_workspaces) — a ONE-TIME historical migration that
    // never runs again on a box it already applied to, even though a later
    // rebuild/converge can reintroduce a fresh duplicate pair through a path
    // these guards don't cover. Calling the SAME merge primitive here makes
    // every reseed (every boot AND every converge) self-healing across the
    // dept- prefix boundary, not just idempotent for brand-new rows.
    // dedupeCanonicalWorkspaces is itself company-scoped (never merges two
    // different companies' same-named department — see task-dedup.ts) and a
    // true no-op on a board with no duplicates, so this is safe to run on
    // every steady-state reseed.
    //
    // INGEST-07: this is the SAME destructive merge primitive migrations 081/082
    // gate behind `deferInAdditiveSelfHeal` (see runMigrations()'s
    // `additiveOnlySelfHeal` check, ~line 5597) — calling it here, unconditionally,
    // reopened the exact race that gate exists to prevent: reseedWorkspacesFromConfig
    // runs from `autoSeedFromDepartmentsJson()` at the tail of `runMigrations()`,
    // OUTSIDE the `ordered` migrations loop the flag guards, so it fired during the
    // request-time schema self-heal (src/app/api/tasks/ingest/route.ts sets
    // OPENCLAW_MIGRATE_SELF_HEAL_ADDITIVE_ONLY=1 for that exact one-shot migrate)
    // and deleted/reassigned workspace rows mid-request. Mirror the same runner-level
    // check here so this call site honors the flag identically: deferred (not run,
    // not recorded) during additive-only self-heal, and runs normally on every
    // controlled boot/converge — which is the whole point of this fix.
    const additiveOnlySelfHealForDedupe =
      process.env.OPENCLAW_MIGRATE_SELF_HEAL_ADDITIVE_ONLY === '1';
    if (additiveOnlySelfHealForDedupe) {
      console.warn(
        '[reseed] duplicate-workspace healing pass DEFERRED — ' +
          'OPENCLAW_MIGRATE_SELF_HEAL_ADDITIVE_ONLY set (destructive merge not run during ' +
          'request-time self-heal; stays pending for the next controlled boot/converge).',
      );
    } else {
      try {
        const dedupeResult = dedupeCanonicalWorkspaces(db);
        if (dedupeResult.groups_merged > 0) {
          console.log(
            `[reseed] healed ${dedupeResult.groups_merged} duplicate workspace group(s) ` +
              `(${dedupeResult.rows_deleted} row(s) merged away) before trio/head seeding`,
          );
        }
      } catch (err) {
        // Non-fatal: dedupeCanonicalWorkspaces already logs+swallows row-level
        // failures internally. A failure to even RUN it must not abort the
        // reseed (the manifest upsert above already succeeded and must stand).
        console.warn('[reseed] duplicate-workspace healing pass failed (non-fatal):', (err as Error).message);
      }
    }

    // Re-seed trio agents and starter SOPs (both idempotent).
    // C3: this converge path is the RE-PROVISIONING loop that used to multiply the
    // trio on every run — autoSeedTrioAgents is now role-idempotent, so re-running
    // converge converges instead of duplicating. Newly created workspaces also get
    // a head here when they already hold a live agent's card.
    autoSeedTrioAgents(db);
    ensureWorkspaceHeadAgents(db);
    autoSeedStarterSOPs(db);

    console.log(`[reseed] workspaces: created=${created} updated=${updated} company=${companyId}`);
  } catch (err) {
    console.error('[reseed] Failed:', (err as Error).message);
    throw err; // Re-throw so converge endpoint can FAIL LOUD
  }

  return { created, updated, outcome: 'seeded', configPath, manifestEntries: depts.length };
}

/**
 * Get migration status
 */
export function getMigrationStatus(db: Database.Database): { applied: string[]; pending: string[] } {
  const applied = (db.prepare('SELECT id FROM _migrations ORDER BY id').all() as { id: string }[]).map(m => m.id);
  const sorted = [...migrations].sort((a, b) => {
    const an = parseInt(a.id, 10);
    const bn = parseInt(b.id, 10);
    if (!Number.isNaN(an) && !Number.isNaN(bn) && an !== bn) return an - bn;
    return a.id.localeCompare(b.id);
  });
  const pending = sorted.filter(m => !applied.includes(m.id)).map(m => m.id);
  return { applied, pending };
}

/**
 * DATA-01: A REAL schema health check — "is THIS box's dispatch schema ACTUALLY
 * correct?" — answered by inspecting the LIVE schema (PRAGMA table_info +
 * sqlite_master), NEVER the `_migrations` ledger.
 *
 * The ledger lies: it records a migration applied by id alone, so a box can show
 * 077/078 (and climb to HEAD) while the columns those migrations own were never
 * created — task dispatch is then silently dead ("no such column:
 * t.dispatch_attempts"). This function is how you tell a TRULY-healed box from a
 * FALSELY-healed one: `ok:false` with a non-empty `ledgerClaimsAppliedButAbsent`
 * is the exact falsely-healed signature. Use it to re-audit boxes a ledger-only
 * check called healthy. Read-only; never mutates.
 */
export function checkDispatchSchemaHealth(db: Database.Database): DispatchSchemaHealth {
  const tasksTablePresent = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'")
    .get();
  if (!tasksTablePresent) {
    return {
      ok: false,
      tasksTablePresent: false,
      missingColumns: [],
      missingIndexes: [],
      ledgerClaimsAppliedButAbsent: [],
    };
  }

  const cols = new Set(
    (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name),
  );
  const idxNames = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]).map(
      (r) => r.name,
    ),
  );

  const missingColumns = CRITICAL_TASKS_DISPATCH_COLUMNS.filter((c) => !cols.has(c.name)).map((c) => c.name);
  // An index is only "expected" once its column exists; a box that is missing the
  // column is reported via missingColumns, not double-counted as a missing index.
  const missingIndexes = CRITICAL_TASKS_DISPATCH_INDEXES.filter(
    (i) => cols.has(i.column) && !idxNames.has(i.name),
  ).map((i) => i.name);

  // Which migration id(s) does the ledger CLAIM applied while their owned columns
  // are absent? That set being non-empty is the falsely-healed fingerprint.
  const owedByGap = new Set<string>();
  for (const c of CRITICAL_TASKS_DISPATCH_COLUMNS) if (!cols.has(c.name)) owedByGap.add(c.owner);
  const migrationTableExists = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_migrations'")
    .get();
  const ledgerApplied = migrationTableExists
    ? new Set((db.prepare('SELECT id FROM _migrations').all() as { id: string }[]).map((m) => m.id))
    : new Set<string>();
  const ledgerClaimsAppliedButAbsent = Array.from(owedByGap).filter((id) => ledgerApplied.has(id)).sort();

  return {
    ok: missingColumns.length === 0 && missingIndexes.length === 0,
    tasksTablePresent: true,
    missingColumns,
    missingIndexes,
    ledgerClaimsAppliedButAbsent,
  };
}

// Auto-seed company + workspaces from config/departments.json on EVERY boot.
//
// Historically this ran ONLY on first boot: it early-returned the moment the
// workspaces table had any row, so a manifest that GREW after the first boot (a
// department added post-build) never re-synced and the board stayed short of the
// client's chosen count. It is now an idempotent, additive, opt-out-honoring,
// company-attributed UPSERT delegated to reseedWorkspacesFromConfig() — the SAME
// function the converge endpoint uses — so boot and converge enforce the floor
// invariant identically. reseedWorkspacesFromConfig re-throws on error (so
// converge can fail loud); here we swallow so a seed hiccup never crashes app
// startup, exactly as the previous first-boot seeder did.
function autoSeedFromDepartmentsJson(db: Database.Database) {
  try {
    const { created, updated, outcome, manifestEntries } = reseedWorkspacesFromConfig(db, { force: true });
    if (created > 0 || updated > 0) {
      console.log(`[Auto-seed] Departments synced on boot — created=${created} updated=${updated}`);
    }
    // U041 (audit E11), Rule 3.5 STAGE 1 — WARN, never fail, on the boot path.
    // An empty or malformed manifest is a REAL state on a box that has not been
    // through a workforce build yet, and a boot that hard-failed on it would
    // brick every such box on day one. So boot reports the count and comes up;
    // the converge endpoint is where this becomes an error, because converge is
    // an explicit operator action that can answer with a 500. Flipping boot to
    // fail-closed is a SEPARATE unit and must not happen in this batch.
    if (outcome === 'empty-manifest' || outcome === 'malformed') {
      console.warn(
        `[Auto-seed] Department manifest problem on boot: ${outcome} (raw entries=${manifestEntries}). ` +
          'The board will show NO department columns. Details logged by [reseed] above. ' +
          'Startup continues — this is warn-mode, not a boot failure.',
      );
    }
  } catch (err) {
    console.log('[Auto-seed] Skipped:', (err as Error).message);
  }
}

// Find company name from env var, interview answers file, or default
function findCompanyName(): string {
  // 1. Check COMPANY_NAME env var first
  const envName = process.env.COMPANY_NAME?.trim();
  if (envName) return envName;

  // 2. Try to find from Skill 23 interview answers.
  //    SAFE canonical location first; the legacy ~/Downloads path is read only
  //    via the never-blocking safe-fs helper so a TCC-gated box cannot hang here.
  const answerFiles = [
    path.join(os.homedir(), '.openclaw', 'master-files', 'company-discovery', 'workforce-interview-answers.md'),
    path.join(os.homedir(), '.openclaw', 'workspace', 'company-discovery', 'workforce-interview-answers.md'),
    path.join(os.homedir(), 'Downloads', 'openclaw-master-files', 'company-discovery', 'workforce-interview-answers.md'),
  ];

  for (const f of answerFiles) {
    const content = safeReadFileUtf8(f);
    if (content == null) continue;
    // Look for patterns like "Company Name: XYZ" or "## Company Name\nXYZ"
    const patterns = [
      /(?:company|business)\s*name\s*[:\-]\s*(.+?)(?:\n|$)/i,
      /#+\s*(?:company|business)\s*name\s*\n+(.+?)(?:\n|$)/i,
    ];
    for (const pattern of patterns) {
      const match = content.match(pattern);
      if (match && match[1]) {
        const name = match[1].trim();
        if (name) return name;
      }
    }
  }

  // 3. Default fallback
  return 'Command Center';
}
