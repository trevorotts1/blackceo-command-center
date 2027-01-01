/**
 * Database Schema for Command Center
 * 
 * This defines the current desired schema state.
 * For existing databases, migrations handle schema updates.
 * 
 * IMPORTANT: When adding new tables or columns:
 * 1. Add them here for new databases
 * 2. Create a migration in migrations.ts for existing databases
 */

export const schema = `
-- Companies table (Multi-company support)
CREATE TABLE IF NOT EXISTS companies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  industry TEXT,
  logo_url TEXT,
  config TEXT DEFAULT '{}',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  -- Migration 199: soft-archive marker for a placeholder company row. The
  -- row is KEPT (audit trail, never DELETE); its workspaces are re-homed to the
  -- real company. Mirrors workspaces.archived_at (migration 095).
  archived_at TEXT,
  archived_reason TEXT
);

-- Index for companies
CREATE INDEX IF NOT EXISTS idx_companies_slug ON companies(slug);

-- Workspaces table
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT,
  icon TEXT DEFAULT '📁',
  company_id TEXT DEFAULT 'default' REFERENCES companies(id),
  user_md TEXT,
  sort_order INTEGER DEFAULT 1000,
  head_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  -- C6 (migration 095): soft-archive marker. IS NOT NULL = the department is off
  -- the board but its row (and all its history) is PRESERVED. Stamped when the
  -- owner's provenanced NO lands in the honored declined set. archived_reason
  -- scopes the converge un-archive to declines only, so an operator's manual
  -- archive is never undone by a resync. Mirrors tasks.archived_at (migration 058).
  archived_at TEXT,
  archived_reason TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Migration 134: provenance and transactional backup for unused engine adoption.
CREATE TABLE IF NOT EXISTS engine_workspace_bootstrap (
  workspace_id TEXT PRIMARY KEY,
  source_migration TEXT NOT NULL,
  original_workspace_json TEXT NOT NULL,
  adopted_company_id TEXT,
  adoption_backup_json TEXT,
  adopted_at TEXT
);

-- NOTE (v5.16.1 — the migration-deadlock class): NO CREATE INDEX for
-- company_id / archived_at / archived_reason lives here, and none ever may.
-- schema.ts is exec'd BEFORE runMigrations() (src/lib/db/index.ts), so on an
-- EXISTING database the CREATE TABLE IF NOT EXISTS above is a no-op and the
-- table still has its OLD column set. An index here on a column that a migration
-- ALTERs in later throws "no such column" *before* that migration can ever run —
-- and because db.exec() aborts the whole script at the first failing statement,
-- the DB layer never comes up, boot fail-closes, and the migration that would fix
-- it is unreachable. A permanent deadlock: the box cannot upgrade its way out.
-- That is exactly what idx_workspaces_archived_at did in v5.14.0–v5.16.0 (it
-- bricked every in-place upgrade from below v5.14.0).
-- These indexes are owned by the migrations that add their columns, and each one
-- creates its index UNCONDITIONALLY so fresh installs get it too:
--   idx_workspaces_company      -> migration 012 (company_id)
--   idx_workspaces_archived_at  -> migration 095 (archived_at)
-- Enforced by src/lib/db/__tests__/schema-migration-ordering.test.ts.

-- Agents table
-- NOTE: agents.role_type TEXT column is added by migration 060.
-- It is intentionally NOT declared here to avoid a conflict with migration 034's
-- table-rebuild path (migration 034 uses colList from PRAGMA table_info at
-- run-time to INSERT rows into agents_new; if schema.ts added role_type before
-- migration 034 ran, agents_new would lack it and the INSERT would fail on fresh DBs).
-- Fresh DBs run schema.ts (without role_type) → migration 034 rebuilds cleanly
-- → migration 060 adds role_type. Existing DBs skip schema.ts entirely for this
-- table (CREATE TABLE IF NOT EXISTS is a no-op) and migration 060 does ALTER ADD.
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  description TEXT,
  avatar_emoji TEXT DEFAULT '🤖',
  status TEXT DEFAULT 'standby' CHECK (status IN ('standby', 'working', 'offline')),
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

-- Tasks table (Mission Queue)
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  -- 10-status board model, in lockstep with TaskStatus (src/lib/types.ts) and
  -- validation.ts. Fresh databases get the widened CHECK directly; existing
  -- databases were rebuilt by migration 076, which detects this widened form
  -- and skips (its explicit "a future schema.ts ships the widened CHECK" path).
  status TEXT DEFAULT 'backlog' CHECK (status IN ('backlog', 'inbox', 'planning', 'pending_dispatch', 'assigned', 'in_progress', 'review', 'testing', 'blocked', 'done')),
  priority TEXT DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  assigned_agent_id TEXT REFERENCES agents(id),
  created_by_agent_id TEXT REFERENCES agents(id),
  workspace_id TEXT DEFAULT 'default' REFERENCES workspaces(id),
  business_id TEXT DEFAULT 'default',
  department TEXT,
  due_date TEXT,
  planning_session_key TEXT,
  planning_messages TEXT,
  planning_complete INTEGER DEFAULT 0,
  planning_spec TEXT,
  planning_agents TEXT,
  planning_dispatch_error TEXT,
  sop_id TEXT,
  completed_at TEXT,
  archived_at TEXT,
  -- QC loop guard (migration 061): counts how many times this task has been
  -- returned to backlog by the QC scorer. Capped at QC_MAX_REROUTES (default 5)
  -- before the task is set to blocked status and the CEO is notified.
  qc_reroute_attempts INTEGER DEFAULT 0,
  -- QC cap-alert marker (migration 159): the attempt count at which the owner
  -- was last told this card had STOPPED retrying. NULL = never alerted. Guards
  -- the alert against sweep ticks and restarts; a resumed card that fails again
  -- arrives with a higher attempt count and earns one more alert.
  qc_cap_alert_attempts INTEGER,
  -- PRD 2.12-cc dispatch-time SOP authoring link (migration 066 owns this for
  -- existing DBs; this base CREATE covers fresh installs). When set, this task
  -- is the "Author SOP" sub-task for the referenced original task. The fast-loop
  -- recursion guard skips SOP authoring for any task with this column set.
  sop_authoring_for_task_id TEXT,
  -- Ad-campaign assembly-line stage slug (migration 074). Identifies each stage
  -- card within an ad-run campaign; NULL for all non-ad tasks. The supporting
  -- partial indexes live ONLY in migration 074 because they reference
  -- campaign_id, which is added by migration 017 (not present in this base
  -- CREATE on a fresh DB before migrations run).
  stage_slug TEXT,
  -- DATA-01: dispatch/board attempt-accounting columns. These are read by HOT
  -- runtime paths (task-dispatcher.ts, the intake-advance / backlog-redispatch /
  -- stale-task sweeps) on every board tick. They were previously added ONLY by
  -- late ALTERs (migrations 077/078/083/084), so a fresh install that began
  -- serving traffic before those migrations completed would throw
  -- "no such column" on the very first dispatch read. Declaring them in the base
  -- CREATE makes a fresh DB self-sufficient. Existing DBs still receive them via
  -- the (idempotent, PRAGMA-guarded) migrations — this CREATE is a no-op there.
  -- NOTE: no CREATE INDEX for these is added to this base schema — schema.ts runs
  -- BEFORE migrations, so an index referencing one of these columns would throw
  -- on a pre-migration existing DB. Migration 077 creates
  -- idx_tasks_next_dispatch_eligible unconditionally (safe on both paths).
  dispatch_attempts INTEGER DEFAULT 0,        -- migration 077
  last_dispatch_attempt_at TEXT,              -- migration 077
  next_dispatch_eligible_at TEXT,             -- migration 077 (backoff gate)
  block_reason TEXT,                          -- migration 078
  block_gaps TEXT,                            -- migration 073 (added to CRITICAL registry by U061 step 4)
  block_needs TEXT,                           -- migration 073 (added to CRITICAL registry by U061 step 4)
  block_audience TEXT CHECK (block_audience IN ('OWNER', 'SYSTEM')),  -- migration 073 (added to CRITICAL registry by U061 step 4)
  blocked_reason TEXT CHECK (blocked_reason IN ('decision','approval','credential','payment') OR blocked_reason IS NULL),  -- migration 072
  blocked_on_human TEXT CHECK (blocked_on_human IN ('owner','operator') OR blocked_on_human IS NULL),  -- migration 072
  ask TEXT,                                   -- migration 072 (answerable instruction for the blocked_on_human)
  -- NOTE: last_progress_at is deliberately NOT in this base CREATE. Migration 072
  -- creates idx_tasks_last_progress INSIDE its column-absence guard; declaring the
  -- column here would skip that guard on fresh installs and silently lose the index
  -- (the exact defect class db-upgrade-migration-ordering.test.ts locks against —
  -- see migration 096's "Family B"). Migration 072 runs on fresh installs too, so
  -- its guard fires and adds the column + index + backfill.
  redispatch_count INTEGER DEFAULT 0,         -- migration 084
  persona_fallback INTEGER DEFAULT 0,         -- migration 083 (defaulted-pin audit flag)
  -- P2-02 (migration 099 owns this for existing DBs; this base CREATE covers
  -- fresh installs). The stored one-sentence WHY for the persona pick, written
  -- at persona-selection time (buildPersonaReason) and surfaced in the TaskModal
  -- "Who's Working On This" panel. Nullable + additive.
  persona_reason TEXT,
  -- Immutable board-producer provenance (migration 089 / INGEST-10). Stamped
  -- ONLY at creation from the validated ingest 'source' field; never exposed
  -- on UpdateTaskSchema / the PATCH surface. /api/tasks/[id]/status uses this
  -- (never the caller-editable description) as the authoritative scope gate.
  source TEXT,
  -- Persona-blend + audience-confirm mirror columns (migration 090 owns these for
  -- existing DBs; this base CREATE covers fresh installs). Nullable + additive:
  -- the resolved VOICE decision (voice_persona_id / topic_persona_id / voice_collapsed
  -- / blend_directive) and the confirmed audience (audience_id / label / source). The
  -- full bundle lives in task_persona_bundle; tasks.persona_id/name/mode stay the
  -- back-compat mirror of the resolved VOICE persona.
  voice_persona_id TEXT,
  topic_persona_id TEXT,
  audience_id TEXT,
  audience_label TEXT,
  audience_source TEXT,
  voice_collapsed INTEGER,
  blend_directive TEXT,
  -- Trust engine / report-back loop (migration 098 owns these for existing DBs;
  -- this base CREATE covers fresh installs). Nullable + additive. requester_channel
  -- / requester_chat_id capture the ORIGINATING client channel so the trust engine
  -- (src/lib/jobs/trust-engine.ts) can report acknowledge -> in-progress -> done
  -- back to the client. The *_sent_at columns are the crash-safe idempotency
  -- stamps (a stamped row never re-sends; an unstamped row is re-attempted by the
  -- 2-minute sweep). eta_estimate / result_summary / result_location carry the
  -- honest status detail surfaced to the client. See P1-04.
  requester_channel TEXT,
  requester_chat_id TEXT,
  -- Migration 127 owns this for existing DBs; this base CREATE covers fresh
  -- installs. The SECOND requester address: the OpenClaw gateway session key
  -- (agent:AGENT_ID:PEER) of the conversation the request came from. A
  -- webchat requester has no chat id, so without this the trust engine had
  -- nothing to address and the report-back loop fell silent. Nullable +
  -- additive; the chat id still wins when both are present.
  requester_session_key TEXT,
  -- FIX 52 (MASTER Part 8 / [R5A §H5]) — migration 130 owns this for existing
  -- DBs; this base CREATE covers fresh installs. Presentation deck-run cards
  -- carry the deck's slide count so the board and the re-ingest gate can show
  -- and compare progress without re-reading the producer manifest. Nullable +
  -- additive: no DEFAULT, no CHECK, so the ALTER can never fail on existing
  -- data; every non-presentation task keeps slide_count NULL.
  slide_count INTEGER,
  ack_sent_at TEXT,
  progress_last_sent_at TEXT,
  eta_estimate TEXT,
  completion_sent_at TEXT,
  result_summary TEXT,
  result_location TEXT,
  -- FIX-17 (Error 12 / Rule R12 — migration 123 owns this for existing DBs;
  -- this base CREATE covers fresh installs). The authoritative owner-kill
  -- timestamp: when set, the task is terminal-for-dispatch — every re-dispatch
  -- path (stale-task-sweep returnToOrchestrator, autoDispatchTask, the manual
  -- dispatch route) treats it as dead and writes a dispatch_blocked_owner_killed
  -- event on any attempt. Nullable + additive: a NULL value means "not killed"
  -- and the text-marker fallback (OWNER KILLED in the description/notes,
  -- src/lib/owner-killed.ts) still guards independently.
  killed_at TEXT,
  -- WI-15b (D1 Option B — NESTED subtasks): tree column for the presentations
  -- department's parent+child board rendering. NULL = parent or plain flat task;
  -- non-NULL = child row keyed to its parent. Indexed by migration 124.
  parent_task_id TEXT REFERENCES tasks(id),
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Persona-blend bundle (migration 090 also creates this for existing DBs;
-- CREATE TABLE IF NOT EXISTS is idempotent). One row per task: the matcher's
-- persona-bundle SUPERSET (bundle_json), the catalog schemaVersion it reasoned
-- over, and the audience confirm lifecycle state (pending gates dispatch).
CREATE TABLE IF NOT EXISTS task_persona_bundle (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
  bundle_json TEXT,
  catalog_version TEXT,
  confirm_state TEXT,
  client_persona_id TEXT,
  client_persona_source TEXT CHECK (client_persona_source IS NULL OR client_persona_source IN
    ('client-choice','client','locked','config-named','express')),
  client_persona_set_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_task_persona_bundle_task ON task_persona_bundle(task_id);
CREATE INDEX IF NOT EXISTS idx_task_persona_bundle_confirm ON task_persona_bundle(confirm_state);

-- A-U5 per-page/scoped persona blends (master spec v2 Section A.6), extended
-- by U115 (E6-1, closes G7) to per-PART governance. Migration 105 also
-- creates this base table for existing DBs; migration 107 adds the 5 U115
-- mirror columns (part_role, stage, topic_persona_id, audience_label,
-- audience_source) for existing DBs. CREATE TABLE/ADD COLUMN IF NOT EXISTS is
-- idempotent. One row per (task, page/part/scope) — the additive companion to
-- task_persona_bundle above, which stays exactly one row per task (its
-- UNIQUE(task_id) is NEVER altered by this table's existence).
CREATE TABLE IF NOT EXISTS task_persona_bundle_scope (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  page_role TEXT,
  page_slug TEXT,
  conversion_goal TEXT,
  voice_persona_id TEXT,
  voice_persona_name TEXT,
  bundle_json TEXT,
  catalog_version TEXT,
  scope_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- U115 (migration 107) — mirror columns for the 5 ONB govern_task_parts()
  -- map-record fields migration 105 had no home for. Nullable/additive; NULL
  -- on every pre-U115 row and on any scope row a caller writes without them.
  part_role TEXT,
  stage TEXT,
  topic_persona_id TEXT,
  audience_label TEXT,
  audience_source TEXT,
  UNIQUE (task_id, scope)
);
CREATE INDEX IF NOT EXISTS idx_task_persona_bundle_scope_task ON task_persona_bundle_scope(task_id);

-- "My AI CEO" chat transcript (P5-01). Migration 101 also creates this for
-- existing DBs; CREATE TABLE IF NOT EXISTS is idempotent. One row per chat event:
-- the client's messages, the agent's streamed replies, upload receipts, and the
-- trust-engine report-back events (requester_channel='ceo-chat') that the sweep
-- writes back into this channel. Only an upload's PATH is stored here — the file
-- itself lands under <workspace>/inbox/ceo-chat/<date>/.
-- usage_input/usage_output/usage_total (migration 110 / U62): the gateway's
-- exact per-turn token accounting (U61/S3), populated on an assistant row
-- only when a real usage frame was captured mid-stream — NULL otherwise
-- (never a fabricated estimate). Lets GET /api/ceo-chat/history echo the
-- last known exact usage so the ContextMeter can resume exact mode after a
-- page reload without waiting on a new turn.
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
  usage_input INTEGER,
  usage_output INTEGER,
  usage_total INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ceo_chat_session ON ceo_chat_messages(session_id, created_at);

-- Cron job liveness ledger (C-09 / U40 -- "watch the watchers"). Migration 102
-- also creates this for existing DBs; CREATE TABLE IF NOT EXISTS is idempotent.
-- One row per registered scheduler.ts job name, upserted on every tick (success
-- or failure) by wrap(). src/lib/jobs/board-jobs-watchdog.ts reads this to detect an
-- advancer (intake-advance) or qc-review-sweep gone silent for 3x its cadence.
CREATE TABLE IF NOT EXISTS job_liveness (
  job_name TEXT PRIMARY KEY,
  last_ran_at TEXT NOT NULL,
  last_status TEXT NOT NULL DEFAULT 'ok' CHECK (last_status IN ('ok', 'error', 'disabled')),
  last_error TEXT
);

-- Task history table — every status transition is recorded here for
-- performance analytics (avg completion time, throughput, agent attribution).
CREATE TABLE IF NOT EXISTS task_history (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  status_from TEXT,
  status_to TEXT NOT NULL,
  changed_at TEXT NOT NULL DEFAULT (datetime('now')),
  changed_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  agent_name TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_history_task ON task_history(task_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_history_changed ON task_history(changed_at DESC);

-- Auto-set completed_at when a task transitions into 'done'.
CREATE TRIGGER IF NOT EXISTS trg_tasks_completed_at
AFTER UPDATE OF status ON tasks
FOR EACH ROW
WHEN NEW.status = 'done' AND (OLD.status IS NULL OR OLD.status <> 'done')
BEGIN
  UPDATE tasks SET completed_at = datetime('now') WHERE id = NEW.id;
END;

-- Planning questions table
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

-- Planning specs table (locked specifications)
CREATE TABLE IF NOT EXISTS planning_specs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
  spec_markdown TEXT NOT NULL,
  locked_at TEXT NOT NULL,
  locked_by TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Conversations table (agent-to-agent or task-related)
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT,
  type TEXT DEFAULT 'direct' CHECK (type IN ('direct', 'group', 'task')),
  task_id TEXT REFERENCES tasks(id),
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Conversation participants
CREATE TABLE IF NOT EXISTS conversation_participants (
  conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  joined_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (conversation_id, agent_id)
);

-- Messages table
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  sender_agent_id TEXT REFERENCES agents(id),
  content TEXT NOT NULL,
  message_type TEXT DEFAULT 'text' CHECK (message_type IN ('text', 'system', 'task_update', 'file')),
  metadata TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Events table (for live feed)
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  agent_id TEXT REFERENCES agents(id),
  task_id TEXT REFERENCES tasks(id),
  message TEXT NOT NULL,
  metadata TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Businesses/Workspaces table (legacy - kept for compatibility)
CREATE TABLE IF NOT EXISTS businesses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- OpenClaw session mapping
CREATE TABLE IF NOT EXISTS openclaw_sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT REFERENCES agents(id),
  openclaw_session_id TEXT NOT NULL,
  channel TEXT,
  status TEXT DEFAULT 'active',
  session_type TEXT DEFAULT 'persistent',
  task_id TEXT REFERENCES tasks(id),
  ended_at TEXT,
  -- MR-05: soft-delete column. Sessions must never be hard-deleted while a
  -- dispatched task is in_progress, because the completion webhook reads
  -- task_id from the session row to attribute the completion. A hard-deleted
  -- row loses that attribution and the task stays in_progress forever.
  -- Soft-delete is set at the SAME instant as status='deleted' so queries
  -- filtering status='active' AND deleted_at IS NULL always return exactly
  -- one live row per agent.
  deleted_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Task activities table (for real-time activity log)
CREATE TABLE IF NOT EXISTS task_activities (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id),
  activity_type TEXT NOT NULL,
  message TEXT NOT NULL,
  metadata TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Task deliverables table (files, URLs, artifacts)
-- NOTE: mime_type, file_size_bytes, sha256 added by migration 070 on existing DBs.
-- NOTE: execution_id added by migration 158 on existing DBs. It names the
-- attempt that registered the row, so the persona artifact-snapshot gate can
-- ask a producer to account for ITS OWN artifacts and not for the ones earlier
-- QC re-routes left behind (see persona-conformance.ts).
CREATE TABLE IF NOT EXISTS task_deliverables (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  execution_id TEXT,
  deliverable_type TEXT NOT NULL,
  title TEXT NOT NULL,
  path TEXT,
  description TEXT,
  mime_type TEXT,
  file_size_bytes INTEGER,
  sha256 TEXT,
  -- Retired by a later attempt (migration 161). NEVER deleted: a client's file
  -- record survives, it simply stops counting as the current attempt's output.
  superseded_at TEXT,
  superseded_by_execution_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- §3 task_events: structured audit trail for every lifecycle transition.
-- Written atomically with the DB update by task-lifecycle.ts transition().
-- The legacy events table remains for backwards compat; this table gives
-- the board and feed a clean query surface without parsing message strings.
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

-- T-33 / cc-conversation-operations. Versioned pause/retry/handoff state lives
-- on its OWN row so a task's board status can never be mistaken for the
-- fulfillment control state, and every applied transition keeps a receipt
-- whose proof is a sha256 over the exact step. Migration 175 owns existing DBs;
-- this base CREATE keeps a fresh DB self-sufficient. Purely additive.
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

-- CANC-101 (finding 10 — migration 168 owns existing DBs; base CREATE covers
-- fresh installs). Kill-fence acknowledgement: ONE row per task (UNIQUE on
-- task_id, INSERT OR IGNORE), so cancelling twice never double-writes.
-- Audit-only: no fence reads this table.
CREATE TABLE IF NOT EXISTS task_kill_acks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
  killed_at TEXT NOT NULL,
  execution_found INTEGER NOT NULL DEFAULT 0,
  notice_delivered INTEGER NOT NULL DEFAULT 0,
  notice_error TEXT,
  created_at TEXT NOT NULL
);

-- Agent daily memory logs
CREATE TABLE IF NOT EXISTS agent_memory_logs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  log_date TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(agent_id, log_date)
);

-- Recommendations table (Proactive Intelligence)
CREATE TABLE IF NOT EXISTS recommendations (
  id TEXT PRIMARY KEY,
  department_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('do-more', 'stop', 'watch', 'try')),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  supporting_data TEXT,
  confidence REAL DEFAULT 0.7,
  status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed', 'saved')),
  approved_at TEXT,
  effectiveness_score INTEGER,
  measured_at TEXT,
  outcome_notes TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Index for recommendations
CREATE INDEX IF NOT EXISTS idx_recommendations_status ON recommendations(status);
CREATE INDEX IF NOT EXISTS idx_recommendations_category ON recommendations(category);
CREATE INDEX IF NOT EXISTS idx_recommendations_department ON recommendations(department_id);

-- Recommendation outcomes table (Effectiveness Tracking)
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

CREATE INDEX IF NOT EXISTS idx_outcomes_rec ON recommendation_outcomes(recommendation_id);
CREATE INDEX IF NOT EXISTS idx_outcomes_measured ON recommendation_outcomes(measured_at DESC);

-- DA Challenges table (Devil's Advocate Feed) is created in migration 020.
-- The legacy shape that used to live here drifted from migration 020 and
-- broke fresh installs (see migration 024 for the reconciliation path).

-- Execution Queue table (Out-of-Hours Task Queue)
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

-- Index for execution queue
CREATE INDEX IF NOT EXISTS idx_execution_queue_status ON execution_queue(status);
CREATE INDEX IF NOT EXISTS idx_execution_queue_queued ON execution_queue(queued_at DESC);

-- Department Memory table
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

CREATE INDEX IF NOT EXISTS idx_dept_memory_workspace ON dept_memory(workspace_id);
CREATE INDEX IF NOT EXISTS idx_dept_memory_type ON dept_memory(memory_type);
CREATE INDEX IF NOT EXISTS idx_dept_memory_importance ON dept_memory(importance DESC);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_assigned ON tasks(assigned_agent_id);
-- idx_tasks_workspace / idx_agents_workspace are NOT declared here: workspace_id
-- is ALTER-added by migration 002, so an index on it in this pre-migration script
-- would deadlock any database predating 002 (same class as idx_workspaces_archived_at).
-- Migration 002 owns both indexes and creates them unconditionally.
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);
CREATE INDEX IF NOT EXISTS idx_activities_task ON task_activities(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deliverables_task ON task_deliverables(task_id);
CREATE INDEX IF NOT EXISTS idx_openclaw_sessions_task ON openclaw_sessions(task_id);
CREATE INDEX IF NOT EXISTS idx_planning_questions_task ON planning_questions(task_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_agent_memory_logs_agent ON agent_memory_logs(agent_id, log_date DESC);

-- Agent Settings table (Intelligence Settings - model/persona per department/role)
CREATE TABLE IF NOT EXISTS agent_settings (
  id TEXT PRIMARY KEY,
  department_id TEXT NOT NULL,
  role_id TEXT,
  setting_type TEXT NOT NULL CHECK (setting_type IN ('model', 'persona')),
  value TEXT NOT NULL,
  locked_by TEXT,
  lock_reason TEXT,
  locked_at TEXT,
  lock_token TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_agent_settings_dept ON agent_settings(department_id);
CREATE INDEX IF NOT EXISTS idx_agent_settings_role ON agent_settings(role_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_settings_unique ON agent_settings(department_id, role_id, setting_type);

-- SOPs table (Hybrid SOP system — Triad Rule: Task + SOP + Persona)
CREATE TABLE IF NOT EXISTS sops (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  department TEXT,
  department_original TEXT,
  specialty TEXT,
  home_department TEXT,
  task_keywords TEXT,
  steps TEXT NOT NULL,
  success_criteria TEXT,
  persona_hints TEXT,
  deleted_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
-- WS6 (migration 188): department_original / specialty / home_department are
-- declared here so a FRESH database has the post-move shape from its first
-- statement. On an existing database this whole CREATE is a no-op and migration
-- 188 adds the three columns itself. Their INDEXES live ONLY in migration 188 —
-- never here — because a CREATE INDEX on a column a pre-existing legacy table
-- lacks would throw inside db.exec(schema) and deadlock the boot (the same trap
-- migration 050 documents for role/source below).
-- NOTE: the role + source columns and their indexes (idx_sops_role,
-- idx_sops_source) are intentionally NOT declared in this base CREATE TABLE.
-- They are added by migration 050 (add_sops_role_and_source) for BOTH fresh and
-- existing databases. If they lived here, db.exec(schema) on every getDb() call
-- would run CREATE INDEX ... ON sops(role) against a pre-existing legacy sops
-- table (CREATE TABLE IF NOT EXISTS is a no-op on it), throwing
-- "no such column: role" before migration 050 could add the column -- crashing
-- the upgrade path for every database created before v4.3.0.
CREATE INDEX IF NOT EXISTS idx_sops_department ON sops(department);
CREATE INDEX IF NOT EXISTS idx_sops_slug ON sops(slug);
CREATE INDEX IF NOT EXISTS idx_sops_deleted ON sops(deleted_at);

-- Task QC Results table (PRD 2.10 — migration 068 also creates this for existing DBs)
-- Persists each scored QC result so the grading module can compute real pass-rates
-- without parsing free-text event messages. One row per scoring event; scoring_path
-- discriminates LLM results (gradeable) from heuristic/no-criteria (not graded).
-- SAFE to declare here AND in migration 068 — CREATE TABLE IF NOT EXISTS is idempotent.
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
  scored_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- A40 (migration 164 adds this to existing DBs): the judge's content-adherence
  -- verdict from the SAME reply as the score. NULL = not judged, never blocks;
  -- 0 = judged non-adherent, refuses done at the lifecycle door.
  content_adherence INTEGER
);
CREATE INDEX IF NOT EXISTS idx_qc_results_task ON task_qc_results(task_id, scored_at DESC);
CREATE INDEX IF NOT EXISTS idx_qc_results_dept ON task_qc_results(department_slug, scored_at DESC);
CREATE INDEX IF NOT EXISTS idx_qc_results_workspace ON task_qc_results(workspace_id, scored_at DESC);

-- Presentation verification-receipt registry (PRES-022 — migration 136 also
-- creates this for existing DBs). The trusted PROOF of record behind the
-- presentations no-skip completion gate: one row per exact
-- (task, company, presentation, run, attempt, manifest_revision); status
-- active|invalidated so a legitimate retry/repair invalidates the prior
-- approval while retaining audit history. Validated/registered only through
-- src/lib/presentation-proof-registry.ts — never trusted from a client body.
-- SAFE to declare here AND in migration 136 — CREATE TABLE IF NOT EXISTS is idempotent.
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
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pvr_active_revision
  ON presentation_verification_receipts
    (task_id, IFNULL(run_id,''), attempt, IFNULL(manifest_revision,''))
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_pvr_task_status
  ON presentation_verification_receipts (task_id, status);

-- LSS Control Reviews table (PRD 2.14 — migration 069 also creates this for existing DBs)
-- Persists monthly Lean Six Sigma control-review artifacts: company score/grade,
-- defect/rework/waste summary, per-dept breakdown, and narrative markdown.
-- SAFE to declare here AND in migration 069 — CREATE TABLE IF NOT EXISTS is idempotent.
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

-- Bug Tickets (ZHC Bugs Department -- dedicated lifecycle, NOT tasks.status)
-- Migration 071 also creates these for existing DBs (CREATE TABLE IF NOT EXISTS is idempotent).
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

-- Bug ticket lane-transition audit trail (mirrors task_events shape)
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

-- Block-event history (MR-30). Every time a task enters the blocked column,
-- a snapshot of its block metadata is recorded here so the operator can see
-- WHY a card was blocked AND what was needed, even after the card leaves
-- blocked (the tasks.block_reason/block_needs/block_audience/block_gaps
-- columns MUST be cleared on unblock — leaving them populated made an
-- unblocked card still read as SYSTEM-blocked on the board).
CREATE TABLE IF NOT EXISTS task_block_events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  block_reason TEXT,       -- snapshotted reason from tasks.block_reason
  block_gaps TEXT,          -- snapshotted gap detail from tasks.block_gaps
  block_needs TEXT,         -- snapshotted resolve action from tasks.block_needs
  block_audience TEXT,      -- snapshotted audience from tasks.block_audience
  blocked_on_human TEXT,    -- snapshotted human-block target (owner/operator)
  ask TEXT,                 -- snapshotted human-block ask
  actor TEXT,               -- who initiated the block (agent id, sweep name, or 'manual')
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_task_block_events_task ON task_block_events(task_id, created_at DESC);

-- Skill 71 run tracking (fix plan Items 24-26). Populated ONLY by event
-- ingestion (src/lib/skill71-runs.ts): the file importer
-- (scripts/import-skill71-runs.ts) and POST /api/skill-runs/ingest.
-- Stores IDs, verdicts, hashes, and score aggregates: never page copy,
-- prompt text, review notes, or credential values.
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

-- Owner questions (migration 180): what the Command Center asks the client,
-- with a plain-English recommendation, one chat push, and the answer.
-- E10 (migration 185): two social kinds — a failed connection and a parked
-- campaign post — plus the target each points at.
CREATE TABLE IF NOT EXISTS owner_questions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('audience','owner_block','account_reconnect','campaign_approval')),
  company_id TEXT,
  target_ref TEXT,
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

-- Ultimate Funnel AI data model (F51). Every table carries company_id and
-- location_id: reads and writes are scoped to both. No funnel table joins or
-- foreign-keys into workspaces, so the campaign view never depends on a seeded
-- workspace row, and projections may land out of order. Indexes live ONLY in
-- migration 193 (schema.ts runs BEFORE migrations, so an index here on a
-- column a migration ALTER-adds would deadlock an older database).

-- Campaign links: one campaign_run_id tied to its distinct funnel_epic_id and
-- ad_job_id (the Skill 48 job id is preserved as a separate value, never
-- re-keyed). campaign_row_id is 'ufa-<run id>', the campaign row K01 writes on
-- the board; it is unique within a company. authority: 'box' (default, the
-- only value phase one sends) or 'cloud'; nothing in phase one acts on it.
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

-- Campaign event log: step, card and every named event. An event_id is unique
-- within a company (two companies with the same event id stay separate).
-- The five optional board fields (stage, stage_state, approval_id, result_ref,
-- origin) are stored in their own columns for step events exactly as sent, and
-- the whole event is kept in payload_json. Pruned by src/lib/jobs/db-retention.ts.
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

-- Client ledger observations (F38 figure shape). source is limited to verified
-- sources: department KPI aggregates (kpi_snapshots, recommendations) are never
-- the client ledger and cannot be stored here.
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

-- What the calculation said about one test (F44 decision shape), written once.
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

-- Client-scoped projection of one owner approval (the seven frozen
-- approval_kind values). The engine's approval records stay the source of truth.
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

-- Named incidents/alerts (F46 alert shape): fixed alert kinds, a state, a
-- repeat_key that stops repeats (unique within a company), and first/last seen.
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

-- Report delivery receipts (F49 report shape), one row per report revision and
-- one row per delivery_key so a repeated request cannot send twice.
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

-- Page routing read model (Skill 86's engine stays the source of truth):
-- destinations, their audience pages with Convert & Flow addresses and rule
-- sections, each page's two versions, the default page and the active test.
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

-- F117 — Command Center pairing with Funnel Studio (CC1). One row per box,
-- written only after the app accepts the pairing code. Holds the public key,
-- the app's box/company ids and the two addresses — never the private half.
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
);
`;
