/**
 * 22-a (G6) — every screen says errors plainly, proven by scanning the code.
 *
 * A failed action must never show a file path, a machine code or raw server
 * text. This test scans the files this unit owns (the ten listed in
 * `tickets/WS22-files.txt`) for the two shapes that leak machine text:
 *
 *   1. `alert(` — the browser's own box, which the old code fed with paths,
 *      HTTP statuses and server `error` strings.
 *   2. `setError(<response>.error | .message | .note | .detail | .dispatchError)`
 *      — a server string placed straight on the screen.
 *
 * On `main` this scan finds 25 (9 alerts + 16 raw server strings). It must find
 * 0 here. `src/lib/plain-error.ts` and `src/components/interview/QuestionCard.tsx`
 * are excluded: the first IS the fix, the second is WS18-c's file, not this
 * unit's.
 *
 *   node --import tsx --test tests/unit/plain-error-scan.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkPlainMessage } from '../../src/lib/plain-message';

/** The ten files this unit owns, exactly as `tickets/WS22-files.txt` lists them. */
const OWNED_FILES = [
  'src/app/sops/proposals/page.tsx',
  'src/components/DeliverablesList.tsx',
  'src/components/WorkspaceDashboard.tsx',
  'src/components/ceo-board/KPIEntryPanel.tsx',
  'src/components/AudienceConfirmPanel.tsx',
  'src/components/PlanningTab.tsx',
  'src/components/setup/SetupReadinessPanel.tsx',
  'src/components/interview/ColorPickerCard.tsx',
  'src/components/interview/LogoDropCard.tsx',
  'src/components/operator/ResearchSearch.tsx',
];

/** A server string: a property of a response body, never a caught Error. */
const RAW_SERVER_TEXT = /\.(error|dispatchError|note|detail|message)\b/;

const REPO = join(import.meta.dirname, '..', '..');

/** Every raw-error site in the given files, as `path:line` strings. */
export function rawErrorSites(files: string[]): string[] {
  const hits: string[] = [];
  for (const file of files) {
    const lines = readFileSync(join(REPO, file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (line.includes('alert(')) {
        hits.push(`${file}:${index + 1}`);
        return;
      }
      if (line.includes('setError(') && RAW_SERVER_TEXT.test(line)) {
        hits.push(`${file}:${index + 1}`);
      }
    });
  }
  return hits;
}

test('22-a: no alert() and no raw server text in the files this unit owns', () => {
  const hits = rawErrorSites(OWNED_FILES);
  assert.deepEqual(hits, [], `raw-error sites left: ${hits.join(', ')}`);
});

test('22-a: every changed component routes its failure through plain-error', () => {
  const missing = OWNED_FILES.filter(
    (file) => !readFileSync(join(REPO, file), 'utf8').includes("from '@/lib/plain-error'"),
  );
  assert.deepEqual(missing, [], `components not using plain-error: ${missing.join(', ')}`);
});

test('22-a: every support code a screen shows passes checkPlainMessage', () => {
  // A code is printed on the last line and the checker reads it too: a code
  // holding a banned word ("SOP", "dispatch") makes the whole message fail.
  const codes = new Set<string>();
  for (const file of OWNED_FILES) {
    const source = readFileSync(join(REPO, file), 'utf8');
    for (const match of source.matchAll(/(?:plainError|showPlainError)\([^)]*?'([A-Z][A-Z0-9-]+)'/g)) {
      codes.add(match[1]);
    }
  }
  assert.ok(codes.size > 0, 'no support codes found — the guard would be vacuous');
  const banned = [...codes].filter((code) => {
    const message = `Code: ${code}\n`;
    return checkPlainMessage(
      `That did not go through.\nThis is on our side. Nothing was lost.\n\n` +
      `Best next step: Try it once more or tap Try again.\n\n${message}`,
    ).ok === false;
  });
  assert.deepEqual(banned, [], `support codes that fail the checker: ${banned.join(', ')}`);
});
