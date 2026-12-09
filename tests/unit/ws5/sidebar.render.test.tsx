/**
 * WS5 — AgentsSidebar rendered over the seeded database: exactly the twelve
 * top-level headings, the head line on each, and the header count equal to the
 * ROSTER's agent count (never the specialty count).
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { buildSeedDb, ROSTER_SIZE } from './seed-db';
import { makeFetch } from './fetch-stub';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { AgentsSidebar } from '../../../src/components/AgentsSidebar';
import { sidebarHeadingLabels } from '../../../src/components/AgentsSidebar';

let dbPath = '';
beforeAll(() => { dbPath = buildSeedDb().dbPath; });
afterEach(cleanup);

describe('WS5 — AgentsSidebar headings', () => {
  it('renders exactly the twelve headings, each with its head line', async () => {
    const f = makeFetch(dbPath);
    global.fetch = f.stub as unknown as typeof fetch;
    render(<AgentsSidebar isOpen />);
    await waitFor(() => screen.getByTestId('dept-group-leadership-planning'));

    const groups = Array.from(document.querySelectorAll('[data-testid^="dept-group-"]'));
    const ids = groups.map((el) => el.getAttribute('data-testid')!.replace('dept-group-', ''));
    expect(ids).toHaveLength(12);
    expect(ids).toEqual([
      'leadership-planning',
      'marketing-growth',
      'sales-partnerships',
      'creative-media',
      'technology-automation',
      'customer-success',
      'operations-delivery',
      'finance-legal',
      'quality-reliability',
      'personal-assistance',
      'general',
      'custom',
    ]);

    const labels = groups.map((el) => el.querySelector('.uppercase')?.textContent?.trim() ?? '');
    expect(labels).toEqual(sidebarHeadingLabels());
    expect(labels.slice(-2)).toEqual(['General', 'Your custom teams']);

    // Each department heading (not custom) carries a "Head Of ..." line.
    for (const id of ids.slice(0, 11)) {
      const head = el(`dept-head-${id}`);
      expect(head.length, `${id} head line`).toBeGreaterThan(0);
      expect(head.startsWith('Head Of '), `${id} head line starts "Head Of "`).toBe(true);
    }
    // Custom teams have no single head: no fabricated "Head Of Your custom teams".
    expect(document.querySelector('[data-testid="dept-head-custom"]')).toBeNull();
    expect([...document.querySelectorAll('div')].some((d) => d.textContent?.trim() === 'Head Of Your custom teams')).toBe(false);

    console.log('WS5-SIDEBAR ' + JSON.stringify({ ids, labels, roster: ROSTER_SIZE }));
  });

  it('the header badge shows the ROSTER count, never the specialty count', async () => {
    const f = makeFetch(dbPath);
    global.fetch = f.stub as unknown as typeof fetch;
    render(<AgentsSidebar isOpen />);
    await waitFor(() => screen.getByTestId('dept-roster-count'));
    const badge = screen.getByTestId('dept-roster-count').textContent?.trim();
    expect(Number(badge)).toBe(ROSTER_SIZE);
    expect(Number(badge)).toBeGreaterThanOrEqual(15);
  });
});

function el(testid: string): string {
  return document.querySelector(`[data-testid="${testid}"]`)?.textContent?.trim() ?? '';
}
