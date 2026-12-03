/**
 * UI-10 — /hq department summary tiles (logic).
 *
 * The page composes client-only chrome (`HeadquartersShell` imports a stylesheet),
 * so its module cannot be imported directly by the Node test runner. The test
 * bundles the REAL `src/app/hq/page.tsx` with esbuild (stylesheet emptied, the
 * two Next routing entry points stubbed — neither is touched by the projection),
 * imports the bundle, and exercises `hqDepartmentSummaryTiles` against frozen
 * `HqDepartment` shapes:
 *  - one tile per department, in roster order;
 *  - the head is the named agent, else the `isHead` agent, else null;
 *  - agent and active-task counts; active tasks are distinct, so a task shared
 *    by two agents is counted once;
 *  - working/busy agents counted as working;
 *  - an empty roster yields no tiles.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import type { HqDepartment } from '../../src/lib/hq/types';

type Tile = {
  id: string;
  slug: string;
  name: string;
  headName: string | null;
  agentCount: number;
  workingCount: number;
  activeTaskCount: number;
};

const ROOT = path.resolve(__dirname, '..', '..');

function stubPlugin(specifier: string): esbuild.Plugin {
  const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    name: `stub-${specifier.replace(/\W/g, '_')}`,
    setup(build) {
      build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({ path: specifier, namespace: 'stub' }));
      build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents:
          'export default function Stub(){return null};' +
          'export const useRouter=()=>({});' +
          'export const useSearchParams=()=>new URLSearchParams();' +
          'export const usePathname=()=>"/";',
        loader: 'js',
      }));
    },
  };
}

async function loadPageModule(): Promise<{ hqDepartmentSummaryTiles: (roster: HqDepartment[]) => Tile[] }> {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/app/hq/page.tsx')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    loader: { '.css': 'empty' },
    absWorkingDir: ROOT,
    tsconfig: path.join(ROOT, 'tsconfig.json'),
    jsx: 'automatic',
    logLevel: 'silent',
    plugins: [stubPlugin('next/navigation'), stubPlugin('next/link')],
  });
  const out = path.join(os.tmpdir(), `wfc-ui-10-page-${process.pid}.mjs`);
  fs.writeFileSync(out, result.outputFiles[0].text);
  try {
    return (await import(pathToFileURL(out).href)) as Awaited<ReturnType<typeof loadPageModule>>;
  } finally {
    fs.rmSync(out, { force: true });
  }
}

function agent(
  id: string,
  over: Partial<HqDepartment['agents'][number]> = {},
): HqDepartment['agents'][number] {
  return {
    id,
    workspaceId: 'dept',
    displayName: id,
    role: 'Specialist',
    isHead: false,
    staffing: 'permanent',
    runtimeBound: true,
    canTalk: true,
    runtimeAgentId: null,
    bindingKind: 'explicit',
    sharedRoleIds: [],
    status: 'standby',
    observedAt: null,
    activeTaskIds: [],
    ...over,
  };
}

test('hqDepartmentSummaryTiles projects one tile per department, in roster order', async () => {
  const { hqDepartmentSummaryTiles } = await loadPageModule();

  const roster: HqDepartment[] = [
    {
      id: 'dept-engineering',
      slug: 'engineering',
      name: 'Engineering',
      headAgentId: 'head-eng',
      provisioning: 'ready',
      agents: [
        agent('head-eng', { workspaceId: 'dept-engineering', displayName: 'Ada', isHead: true, status: 'working', activeTaskIds: ['t1', 't2'] }),
        agent('eng-2', { workspaceId: 'dept-engineering', displayName: 'Bo', status: 'busy', activeTaskIds: ['t2', 't3'] }),
        agent('eng-3', { workspaceId: 'dept-engineering', displayName: 'Cy', status: 'standby' }),
      ],
    },
    {
      id: 'dept-sales',
      slug: 'sales',
      name: 'Sales',
      headAgentId: null,
      provisioning: 'unknown',
      agents: [agent('sales-1', { workspaceId: 'dept-sales', displayName: 'Dee', isHead: true })],
    },
    {
      id: 'dept-custom',
      slug: 'custom',
      name: 'Your custom teams',
      headAgentId: null,
      provisioning: 'incomplete',
      agents: [],
    },
  ];

  const tiles = hqDepartmentSummaryTiles(roster);
  assert.deepEqual(tiles.map((tile) => tile.id), ['dept-engineering', 'dept-sales', 'dept-custom']);

  // Named head wins; counts are real; shared task ids counted once.
  assert.deepEqual(tiles[0], {
    id: 'dept-engineering',
    slug: 'engineering',
    name: 'Engineering',
    headName: 'Ada',
    agentCount: 3,
    workingCount: 2,
    activeTaskCount: 3,
  });

  // No named head: falls back to the agent flagged isHead.
  assert.equal(tiles[1].headName, 'Dee');
  assert.equal(tiles[1].agentCount, 1);
  assert.equal(tiles[1].activeTaskCount, 0);

  // No agents at all: honest empty tile, never an invented head.
  assert.deepEqual(tiles[2], {
    id: 'dept-custom',
    slug: 'custom',
    name: 'Your custom teams',
    headName: null,
    agentCount: 0,
    workingCount: 0,
    activeTaskCount: 0,
  });

  // An empty roster is no tiles, not a placeholder.
  assert.deepEqual(hqDepartmentSummaryTiles([]), []);
});
