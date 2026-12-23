/**
 * funnel-card-link.test.ts (K02): a card opens the campaign.
 * Test names carry the acceptance row they prove.
 *
 * Runs under Node's own runner (no Vitest, no browser): the real components are
 * server-rendered with react-dom/server, exactly as registered cards are built.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FUNNEL_OPEN_PATH_PREFIX, funnelOpenPath } from '../../src/lib/funnel-surfaces';
import {
  FUNNEL_CAMPAIGN_SOURCE,
  funnelCardHref,
  funnelCardLinkInfo,
  funnelPiecesLine,
  funnelRunFromLine,
  isFunnelCampaignCard,
  runIdFromCampaignId,
} from '../../src/lib/funnel-card-link';
import { FunnelCardLink } from '../../src/components/kanban/FunnelCardLink';
import { TaskCard } from '../../src/components/MissionQueue';
import { WhoIsWorkingPanel } from '../../src/components/TaskOverviewPanels';
import type { Task } from '../../src/lib/types';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

const NOW = '2026-12-23T12:00:00.000Z';

function task(over: Partial<Task> = {}): Task {
  return {
    id: 'ufa-run-abc:plan',
    title: 'Plan',
    status: 'in_progress',
    priority: 'medium',
    assigned_agent_id: null,
    created_by_agent_id: null,
    workspace_id: 'ws-1',
    business_id: 'biz-1',
    created_at: NOW,
    updated_at: NOW,
    dependencies: [],
    parallel_candidates: [],
    ...over,
  };
}

/** One stage card exactly as K01/K04 write it: run + stage line, "Run from", tucked pieces. */
const FUNNEL_DESCRIPTION =
  '[funnel-campaign] run=run-abc stage=plan\nPlanning the campaign\nRun from: chat\n2 pieces inside, 1 done';

function funnelTask(over: Partial<Task> = {}): Task {
  return task({
    source: FUNNEL_CAMPAIGN_SOURCE,
    campaign_id: 'ufa-run-abc',
    description: FUNNEL_DESCRIPTION,
    ...over,
  });
}

function renderCard(t: Task): string {
  return renderToStaticMarkup(
    createElement(TaskCard, {
      task: t,
      onDragStart: () => {},
      onClick: () => {},
      isDragging: false,
      columns: [{ id: 'in_progress', label: 'In Progress' }],
      currentColumnId: 'in_progress',
      onMove: () => {},
    }),
  );
}

function renderLink(
  t: Partial<Task>,
  variant: 'face' | 'detail' = 'face',
): string {
  return renderToStaticMarkup(createElement(FunnelCardLink, { task: t, variant }));
}

/** The funnel block inside a larger rendered card. */
function funnelBlock(html: string): string {
  const start = html.indexOf('data-testid="funnel-card-link"');
  assert.ok(start >= 0, 'the card carries the funnel link block');
  const end = html.indexOf('</div>', start);
  assert.ok(end > start, 'the funnel link block is closed');
  return html.slice(start, end);
}

// ── K02-A1: the link on the face and in the detail; other sources untouched ──

test('K02-A1 a funnel card shows "Open campaign", the Run from line and the tucked-pieces line on its face', () => {
  const html = renderCard(funnelTask());
  const block = funnelBlock(html);
  // F118: "Open campaign" leads to the Funnel Studio frame page with the run in `campaign`.
  assert.ok(block.includes(`href="${funnelOpenPath('run-abc')}"`));
  assert.match(block, />Open campaign<\/a>/);
  assert.match(block, /Run from: chat/);
  assert.match(block, /2 pieces inside, 1 done/);
});

test('K02-A1 a funnel card shows the link in its detail', () => {
  const html = renderToStaticMarkup(createElement(WhoIsWorkingPanel, { task: funnelTask() }));
  const block = funnelBlock(html);
  assert.match(html, /data-variant="detail"/);
  // F118: the detail links to the Funnel Studio frame page with the run in `campaign`.
  assert.ok(block.includes(`href="${funnelOpenPath('run-abc')}"`));
  assert.match(block, />Open campaign<\/a>/);
  assert.match(block, /Run from: chat/);
  assert.match(block, /2 pieces inside, 1 done/);
});

test('K02-A1 a funnel card with no tucked cards shows the link and Run from but no pieces line', () => {
  const html = renderCard(
    funnelTask({
      description: '[funnel-campaign] run=run-abc stage=main\nWorking on the campaign\nRun from: the app',
    }),
  );
  const block = funnelBlock(html);
  assert.match(block, />Open campaign<\/a>/);
  assert.match(block, /Run from: the app/);
  assert.doesNotMatch(block, /pieces? inside/);
});

test('K02-A1 a card of any other source renders byte for byte as before', () => {
  const others: Array<string | null | undefined> = [
    'funnel',
    'survey',
    'web-development',
    'anthology',
    'build_deck',
    'build_deck_phase',
    'podcast-engine',
    null,
    undefined,
  ];
  for (const source of others) {
    // The link contributes zero bytes, even when the card carries funnel-like fields.
    assert.equal(
      renderLink({ source, campaign_id: 'ufa-run-abc', description: FUNNEL_DESCRIPTION }),
      '',
      `${String(source)}: face adds nothing`,
    );
    assert.equal(
      renderLink({ source, campaign_id: 'ufa-run-abc', description: FUNNEL_DESCRIPTION }, 'detail'),
      '',
      `${String(source)}: detail adds nothing`,
    );

    // Card face: the funnel fields are ignored entirely and the markup is unchanged.
    const plain = task({ source, description: 'A plain card.' });
    const withFunnelFields = task({ source, description: 'A plain card.', campaign_id: 'ufa-run-abc' });
    const face = renderCard(plain);
    assert.equal(renderCard(withFunnelFields), face);
    assert.ok(!face.includes('Open campaign'));
    assert.ok(!face.includes('data-testid="funnel-card-link"'));

    // Card detail: byte-identical too.
    const detail = renderToStaticMarkup(createElement(WhoIsWorkingPanel, { task: plain }));
    assert.equal(
      renderToStaticMarkup(createElement(WhoIsWorkingPanel, { task: withFunnelFields })),
      detail,
    );
    assert.ok(!detail.includes('Open campaign'));
  }
});

test('K02-A1 the card face and the card detail each wire the link in exactly one place', () => {
  const queue = read('src/components/MissionQueue.tsx');
  assert.equal(count(queue, '<FunnelCardLink'), 1);
  assert.equal(count(queue, "from './kanban/FunnelCardLink'"), 1);
  const faceStart = queue.indexOf('export function TaskCard(');
  const faceEnd = queue.indexOf('function ModelPill(', faceStart);
  const faceAt = queue.indexOf('<FunnelCardLink', faceStart);
  assert.ok(faceStart >= 0 && faceEnd > faceStart && faceAt > faceStart && faceAt < faceEnd);

  const panels = read('src/components/TaskOverviewPanels.tsx');
  assert.equal(count(panels, '<FunnelCardLink'), 1);
  assert.equal(count(panels, "from './kanban/FunnelCardLink'"), 1);
  const detailStart = panels.indexOf('export function WhoIsWorkingPanel(');
  const detailEnd = panels.indexOf('export function PersonaPlanPanel(', detailStart);
  const detailAt = panels.indexOf('<FunnelCardLink', detailStart);
  assert.ok(detailStart >= 0 && detailEnd > detailStart && detailAt > detailStart && detailAt < detailEnd);
});

// ── K02-A2: the address comes only from funnel-surfaces.ts ────────────────────

test('K02-A2 the run id is read from the card campaign id in both forms K01 writes', () => {
  assert.equal(runIdFromCampaignId('ufa-run-abc'), 'run-abc');
  assert.equal(runIdFromCampaignId('ufa-run:2026:a'), 'run:2026:a');
  assert.equal(runIdFromCampaignId('ufa-co-1:run-abc'), 'co-1:run-abc');
  assert.equal(runIdFromCampaignId('not-a-campaign-id'), null);
  assert.equal(runIdFromCampaignId('ufa-'), null);
  assert.equal(runIdFromCampaignId('ufa-co-1:'), null);
  assert.equal(runIdFromCampaignId(null), null);
  assert.equal(runIdFromCampaignId(undefined), null);
  // F118: funnelOpenPath encodes the run id once; the card does not encode it a second time.
  assert.equal(funnelCardHref('ufa-co-1:run-abc'), funnelOpenPath('co-1:run-abc'));
  assert.equal(isFunnelCampaignCard({ source: 'funnel-campaign' }), true);
  assert.equal(isFunnelCampaignCard({ source: 'funnel' }), false);
  assert.equal(isFunnelCampaignCard(null), false);
  assert.equal(funnelCardLinkInfo({ source: 'funnel-campaign', campaign_id: 'bogus', description: '' }), null);
});

test('K02-A2 the Run from line and the pieces line are read as K01 and K04 wrote them', () => {
  assert.equal(funnelRunFromLine(FUNNEL_DESCRIPTION), 'Run from: chat');
  assert.equal(funnelRunFromLine('no door line'), null);
  assert.equal(funnelPiecesLine(FUNNEL_DESCRIPTION), '2 pieces inside, 1 done');
  assert.equal(funnelPiecesLine('desc\n1 piece inside, 0 done'), '1 piece inside, 0 done');
  assert.equal(funnelPiecesLine('[funnel-campaign] run=x stage=plan\nRunning'), null);
  assert.deepEqual(funnelCardLinkInfo(funnelTask()), {
    href: funnelOpenPath('run-abc'),
    runFrom: 'Run from: chat',
    pieces: '2 pieces inside, 1 done',
  });
});

test('K02-A2 the address comes only from src/lib/funnel-surfaces.ts', () => {
  assert.equal(funnelCardHref('ufa-run-abc'), funnelOpenPath('run-abc'));
  // F118: the open path is the Funnel Studio frame page with the run in `campaign`.
  assert.equal(funnelCardHref('ufa-run-abc'), `${FUNNEL_OPEN_PATH_PREFIX}?campaign=run-abc`);
  assert.ok(renderCard(funnelTask()).includes(`href="${funnelOpenPath('run-abc')}"`));

  const linkSource = read('src/lib/funnel-card-link.ts');
  const componentSource = read('src/components/kanban/FunnelCardLink.tsx');
  assert.match(linkSource, /from '\.\/funnel-surfaces'/);
  assert.ok(linkSource.includes('funnelOpenPath('));
  assert.ok(!linkSource.includes('/funnel-runs'), 'no route literal in funnel-card-link.ts');
  assert.ok(!componentSource.includes('/funnel-runs'), 'no route literal in FunnelCardLink.tsx');
  const surfacesSource = read('src/lib/funnel-surfaces.ts');
  assert.ok(surfacesSource.includes(`FUNNEL_OPEN_PATH_PREFIX = '${FUNNEL_OPEN_PATH_PREFIX}'`));
});

test('K02-A2 changing the open path in funnel-surfaces.ts changes the link with no other edit', async () => {
  const surfaces = read('src/lib/funnel-surfaces.ts');
  const literal = `export const FUNNEL_OPEN_PATH_PREFIX = '${FUNNEL_OPEN_PATH_PREFIX}';`;
  const changed = surfaces.replace(literal, "export const FUNNEL_OPEN_PATH_PREFIX = '/campaigns-changed';");
  assert.notEqual(changed, surfaces, 'the open-path literal was found in funnel-surfaces.ts');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'funnel-card-link-'));
  try {
    // Only funnel-surfaces.ts changes; funnel-card-link.ts is copied untouched.
    fs.writeFileSync(path.join(dir, 'funnel-surfaces.ts'), changed);
    fs.writeFileSync(path.join(dir, 'funnel-card-link.ts'), read('src/lib/funnel-card-link.ts'));
    const mod = await import(pathToFileURL(path.join(dir, 'funnel-card-link.ts')).href);
    const info = mod.funnelCardLinkInfo({
      source: 'funnel-campaign',
      campaign_id: 'ufa-run-abc',
      description: '',
    });
    // F118: the open path puts the run in `campaign`; only the prefix changed here.
    assert.equal(info.href, '/campaigns-changed?campaign=run-abc');
    // The real module still follows the real funnel-surfaces.ts.
    assert.equal(funnelCardLinkInfo(funnelTask())?.href, `${FUNNEL_OPEN_PATH_PREFIX}?campaign=run-abc`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── K02-A3: at 390px, touch + keyboard reachable, nothing scrolls sideways ────

test('K02-A3 at 390 pixels wide the link is reachable by touch and by keyboard and nothing scrolls sideways', () => {
  const componentSource = read('src/components/kanban/FunnelCardLink.tsx');
  const html = renderLink(funnelTask());
  const anchor = html.match(/<a [^>]*>Open campaign<\/a>/)?.[0] ?? '';

  // Keyboard: a native anchor stays in the tab order and opens on Enter, with a visible focus ring.
  assert.ok(anchor.startsWith('<a '), 'the link is a native anchor');
  assert.ok(anchor.includes(`href="${funnelOpenPath('run-abc')}"`));
  assert.ok(anchor.includes('focus-visible:ring-2'), 'keyboard focus is visible');
  assert.ok(anchor.includes('focus-visible:outline-none'));
  assert.ok(!/tabindex="-1"/i.test(html), 'the link is not removed from the tab order');

  // Touch: at least 44px tall and comfortably wide.
  assert.ok(anchor.includes('min-h-[44px]'), 'touch target is at least 44px tall');
  assert.ok(anchor.includes('px-3'));

  // 390px: the row wraps, text can break, and nothing has a fixed width or nowrap.
  const containerClass =
    html.match(/<div data-testid="funnel-card-link"[^>]*class="([^"]*)"/)?.[1] ?? '';
  assert.ok(containerClass.includes('flex-wrap'));
  assert.ok(containerClass.includes('max-w-full'));
  assert.ok(containerClass.includes('min-w-0'));
  assert.ok(containerClass.includes('gap-y-1'));
  assert.ok(html.includes('break-words'), 'the meta lines can break inside the card');
  assert.ok(!html.includes('whitespace-nowrap'));
  assert.ok(!componentSource.includes('whitespace-nowrap'));
  assert.ok(!/\bw-\[/.test(componentSource), 'no fixed pixel width');
  assert.ok(!/\bmin-w-\[\d/.test(componentSource), 'no fixed pixel min-width');
  assert.ok(!componentSource.includes('overflow-x'));

  // The same holds in the detail variant.
  const detail = renderLink(funnelTask(), 'detail');
  assert.ok(detail.includes('data-variant="detail"'));
  assert.ok(detail.includes('min-h-[44px]'));
  assert.ok(detail.includes('break-words'));

  // Clicking the link must not also open the card modal (it stops propagation).
  assert.ok(componentSource.includes('stopPropagation()'));
});
