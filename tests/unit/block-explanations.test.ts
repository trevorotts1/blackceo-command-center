/**
 * E2 — the words on a stopped card are words a client can read.
 *
 * Acceptance, verbatim from section 7 of the build doc:
 *   Test A: every reason passed to `recordDispatchFailure` or
 *           `stopCardPermanently` in the source has a table entry (a source
 *           scan, same style as the existing silent-stop guard).
 *   Test B: every entry passes the E1 checker.
 *   Render test: an A1 card shows no code and no file path.
 *
 * Runs on the Node built-in runner:
 *   node --import tsx --test tests/unit/block-explanations.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  BLOCK_EXPLANATIONS,
  explainBlock,
  blockMessage,
  whoFixesText,
} from '../../src/lib/block-explanations';
import { checkPlainMessage } from '../../src/lib/plain-message';
import { BlockedPanel } from '../../src/components/kanban/BlockedPanel';
import type { Task } from '../../src/lib/types';

const ROOT = path.resolve(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src');

// ── Test A — the source scan ────────────────────────────────────────────────
//
// Same style as scripts/guard-silent-terminal-stops.ts: walk src/, find each
// call to either chokepoint, read the `reason:` argument, and require that a
// MACHINE reason (an identifier-like token, the thing a client must never see)
// is covered by the table. A reason that is already a plain English sentence —
// a QC stop, a campaign hold, a "who is this for?" timeout — is not a machine
// code and is excluded by the same test the UI uses (`explainBlock` returns
// null for it, and the panel renders it unchanged).

function walk(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.next') walk(full, out);
    } else if (entry.isFile() && (full.endsWith('.ts') || full.endsWith('.tsx'))) {
      out.push(full);
    }
  }
}

/** The balanced `( … )` argument text of the call whose `(` is at `open`. */
function callArgs(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

/**
 * The reason a call passes, or null when it does not pass one literally (a
 * variable that holds caller text — those are the plain-sentence callers and
 * are excluded by construction, exactly like `explainBlock`'s null branch).
 */
function reasonLiteral(args: string): string | null {
  const m = /\breason\s*:\s*(`[^`]*`|'[^']*'|"[^"]*")/.exec(args);
  if (!m) return null;
  const raw = m[1].slice(1, -1);
  // A template with a hole is a built reason ('model_sovereignty_' + kind):
  // keep the literal head so the prefix row can be matched.
  return raw.includes('${') ? raw.slice(0, raw.indexOf('${')) : raw;
}

/** True for a reason a client must never read: an identifier, not a sentence. */
function isMachineReason(reason: string): boolean {
  return /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(reason);
}

test('A: every machine reason at either chokepoint has a table entry', () => {
  const files: string[] = [];
  walk(SRC, files);
  assert.ok(files.length > 100, `the source walk found ${files.length} files`);

  const uncovered: string[] = [];
  let machineReasons = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const name of ['recordDispatchFailure', 'stopCardPermanently']) {
      const re = new RegExp(`\\b${name}\\s*\\(`, 'g');
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const reason = reasonLiteral(callArgs(text, m.index + m[0].length - 1));
        if (reason === null || !isMachineReason(reason)) continue;
        machineReasons++;
        if (!explainBlock(reason)) {
          const line = text.slice(0, m.index).split('\n').length;
          uncovered.push(`${path.relative(ROOT, file)}:${line} ${name}(${reason})`);
        }
      }
    }
  }

  assert.ok(machineReasons >= 15, `the scan found ${machineReasons} machine reasons`);
  assert.deepEqual(uncovered, [], `machine reasons with no client words:\n${uncovered.join('\n')}`);
});

test('A: the scan rejects a planted uncovered reason (negative control)', () => {
  // Proves the scanner discriminates: a fresh machine reason is not covered…
  assert.equal(explainBlock('brand_new_machine_reason'), null);
  // …and the same shape the table holds IS covered.
  assert.ok(explainBlock('no_specialist_runtime'));
  // A plain sentence is not a machine reason and never needs an entry.
  assert.equal(isMachineReason('We stopped this work because it failed twice.'), false);
});

// ── Test B — every entry passes the E1 checker ──────────────────────────────

test('B: every table entry builds a message that passes the plain-message checker', () => {
  for (const [reason, entry] of Object.entries(BLOCK_EXPLANATIONS)) {
    const check = checkPlainMessage(blockMessage(entry));
    assert.deepEqual(check.problems, [], `${reason}: ${check.problems.join('; ')}`);
  }
  for (const [prefix, entry] of Object.entries({ model_sovereignty_: explainBlock('model_sovereignty_refused')! })) {
    assert.ok(entry, prefix);
    assert.deepEqual(checkPlainMessage(blockMessage(entry)).problems, [], prefix);
  }
});

test('B: every entry names who fixes it, and the three answers are distinct', () => {
  const all = [
    ...Object.values(BLOCK_EXPLANATIONS),
    explainBlock('model_sovereignty_refused')!,
  ];
  const answers = new Set(all.map((e) => e.who));
  assert.deepEqual([...answers].sort(), ['itself', 'support', 'you']);
  assert.match(whoFixesText('you'), /^You /);
  assert.match(whoFixesText('support'), /^Support /);
  assert.match(whoFixesText('itself'), /Nothing for you to do/);
});

test('B: an entry never leaks a code, a path, a request or a command', () => {
  for (const [reason, entry] of Object.entries(BLOCK_EXPLANATIONS)) {
    const visible = [entry.happened, entry.why, entry.best ?? '', ...(entry.others ?? [])].join(' ');
    assert.doesNotMatch(visible, /[a-z]+_[a-z]+/, `${reason} leaks a reason code`);
    assert.doesNotMatch(visible, /\/(?:Users|Volumes|private)\//, `${reason} leaks a path`);
    assert.doesNotMatch(visible, /https?:\/\/|PATCH |npm |git /, `${reason} leaks a request or command`);
  }
});

// ── Render test — an A1 card shows no code and no file path ─────────────────

function blockedTask(over: Partial<Task> = {}): Task {
  return {
    id: 'task-a1',
    title: 'Spring sale email',
    status: 'blocked',
    priority: 'medium',
    assigned_agent_id: null,
    created_by_agent_id: null,
    workspace_id: 'ws-fixture',
    business_id: 'biz-fixture',
    created_at: '2026-12-06T00:00:00.000Z',
    updated_at: '2026-12-06T00:00:00.000Z',
    dependencies: [],
    parallel_candidates: [],
    ...over,
  } as Task;
}

/** The A1 card exactly as the dispatcher stores it (report 2.1 row A1). */
const A1 = blockedTask({
  block_reason: 'no_specialist_runtime',
  block_audience: 'SYSTEM',
  block_needs:
    'No OpenClaw runtime for "Marketing". Wire ~/.openclaw/agents/<dept-slug>/ to release this department.',
});

test('render: an A1 card shows no reason code, no file path, no command', () => {
  const html = renderToStaticMarkup(h(BlockedPanel, { task: A1 }));
  assert.match(html, /helper for this job is not running/);
  assert.match(html, /Support fixes this for you/);
  assert.doesNotMatch(html, /no_specialist_runtime/);
  assert.doesNotMatch(html, /~\/|\/Users\/|\/Volumes\/|\/opt\//);
  assert.doesNotMatch(html, /OpenClaw|runtime|dept-slug|Wire /);
});

test('render: a plain-sentence reason is rendered unchanged (fallback intact)', () => {
  const html = renderToStaticMarkup(
    h(BlockedPanel, {
      task: blockedTask({
        block_reason: 'This work did not pass our quality check after 3 attempts, so it has stopped rather than go out wrong.',
        block_needs: 'Tell us whether to try again.',
        block_audience: 'OWNER',
      }),
    }),
  );
  assert.match(html, /did not pass our quality check/);
  assert.match(html, /Next step: Tell us whether to try again\./);
});
