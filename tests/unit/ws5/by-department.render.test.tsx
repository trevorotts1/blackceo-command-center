/**
 * WS5 step 1 — /tasks/by-department, rendered over the seeded database.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { buildSeedDb } from './seed-db';
import { makeFetch } from './fetch-stub';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import DepartmentPickerPage from '../../../src/app/tasks/by-department/page';

let dbPath = '';
beforeAll(() => { dbPath = buildSeedDb().dbPath; });
afterEach(cleanup);

describe('WS5 step 1 — tasks/by-department headings', () => {
  it('records every top-level heading and where each specialty sits', async () => {
    const f = makeFetch(dbPath);
    global.fetch = f.stub as unknown as typeof fetch;
    render(<DepartmentPickerPage />);
    await waitFor(() => screen.getByText('Pick a Department'));

    const sections = Array.from(document.querySelectorAll('main section[aria-label]')).map((s) => {
      const label = s.querySelector('h3')?.textContent?.trim() ?? '';
      const count = s.querySelector('.uppercase')?.textContent?.trim() ?? '';
      const cards = Array.from(s.querySelectorAll('h3.text-white')).map((h) => h.textContent?.trim() ?? '');
      return { label, count, cards };
    });
    console.log('WS5-BY-DEPARTMENT ' + JSON.stringify(sections, null, 1));
    expect(sections.length).toBeGreaterThan(0);
  });
});
