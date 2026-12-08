/**
 * WS5 step 1 — /ceo-board/departments, rendered over the seeded database.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { buildSeedDb } from './seed-db';
import { makeFetch } from './fetch-stub';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import DepartmentBreakdownsPage from '../../../src/app/ceo-board/departments/page';

let dbPath = '';
beforeAll(() => { dbPath = buildSeedDb().dbPath; });
afterEach(cleanup);

describe('WS5 step 1 — ceo-board/departments headings', () => {
  it('records every top-level heading and where each specialty sits', async () => {
    const f = makeFetch(dbPath);
    global.fetch = f.stub as unknown as typeof fetch;
    render(<DepartmentBreakdownsPage />);
    await waitFor(() => screen.getByText('Ten Departments'));

    const buttons = Array.from(document.querySelectorAll('button[aria-expanded]')) as HTMLButtonElement[];
    const cards = [];
    for (const b of buttons) {
      const label = b.querySelector('.font-semibold')?.textContent?.trim() ?? '';
      const sub = b.querySelector('.text-xs')?.textContent?.trim() ?? '';
      fireEvent.click(b);
      await waitFor(() => expect(b.getAttribute('aria-expanded')).toBe('true'));
      const container = b.parentElement!;
      const specialties = Array.from(container.querySelectorAll('.rounded-full')).map((c) => c.textContent?.trim() ?? '');
      cards.push({ label, sub, specialties });
    }
    const customBlock = screen.queryByText('Your custom teams')?.closest('div.rounded-2xl') ?? null;
    const custom = customBlock
      ? Array.from(customBlock.querySelectorAll('.rounded-full')).map((c) => c.textContent?.trim() ?? '')
      : [];
    console.log('WS5-DEPT-PAGE ' + JSON.stringify({ headingCount: cards.length + (custom.length ? 1 : 0), cards, custom }));
    expect(cards.length).toBeGreaterThan(0);
  });
});
