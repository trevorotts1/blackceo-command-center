/**
 * WS5 step 1 — AgentsSidebar, rendered over the seeded database.
 * Records: top-level heading count, which headings, where every specialty sits.
 * Change NO production screen.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { buildSeedDb } from './seed-db';
import { makeFetch } from './fetch-stub';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { AgentsSidebar } from '../../../src/components/AgentsSidebar';

let dbPath = '';
beforeAll(() => { dbPath = buildSeedDb().dbPath; });
afterEach(cleanup);

describe('WS5 step 1 — AgentsSidebar headings', () => {
  it('records every top-level heading and where each specialty sits', async () => {
    const f = makeFetch(dbPath);
    global.fetch = f.stub as unknown as typeof fetch;
    render(<AgentsSidebar isOpen />);
    await waitFor(() => screen.getByTestId('dept-group-leadership-planning'));

    const out = Array.from(document.querySelectorAll('[data-testid^="dept-group-"]')).map((el) => {
      const id = el.getAttribute('data-testid')!.replace('dept-group-', '');
      const label = el.querySelector('.uppercase')?.textContent?.trim() ?? '';
      const head = el.querySelector(`[data-testid="dept-head-${id}"]`)?.textContent?.trim() ?? '';
      const specialties = Array.from(el.querySelectorAll('button')).map((b) =>
        b.querySelector('.font-medium')?.textContent?.trim() ?? '',
      );
      return { id, label, head, specialties };
    });
    const badge = Array.from(document.querySelectorAll('span')).map((e) => e.textContent?.trim() ?? '').find((t) => /^\d+$/.test(t) && Number(t) > 10) ?? null;
    console.log('WS5-SIDEBAR ' + JSON.stringify({ headings: out, headerBadge: badge }));
    expect(out.length).toBeGreaterThan(0);
  });
});
