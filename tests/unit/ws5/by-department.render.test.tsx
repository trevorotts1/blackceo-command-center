/**
 * WS5 — /tasks/by-department rendered over the seeded database: exactly the
 * twelve top-level sections (ten, General, Your custom teams), each with its
 * head line, and the roster count shown next to the team count.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { buildSeedDb, ROSTER_SIZE } from './seed-db';
import { makeFetch } from './fetch-stub';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import DepartmentPickerPage from '../../../src/app/tasks/by-department/page';

let dbPath = '';
beforeAll(() => { dbPath = buildSeedDb().dbPath; });
afterEach(cleanup);

describe('WS5 — tasks/by-department headings', () => {
  it('renders exactly the twelve top-level sections, each with a head line', async () => {
    const f = makeFetch(dbPath);
    global.fetch = f.stub as unknown as typeof fetch;
    render(<DepartmentPickerPage />);
    await waitFor(() => screen.getByText('Pick a Department'));

    const sections = Array.from(document.querySelectorAll('main section[aria-label]'));
    const labels = sections.map((s) => s.getAttribute('aria-label') ?? '');
    expect(labels).toEqual([
      'Leadership & Planning',
      'Marketing & Growth',
      'Sales & Partnerships',
      'Creative & Media',
      'Technology & Automation',
      'Customer Success',
      'Operations & Delivery',
      'Finance & Legal',
      'Quality & Reliability',
      'Personal Assistance',
      'General',
      'Your custom teams',
    ]);
    expect(labels.length).toBeLessThanOrEqual(12);

    for (const s of sections.slice(0, 11)) {
      const head = s.querySelector('[data-testid^="heading-head-"]')?.textContent?.trim() ?? '';
      expect(head.startsWith('Head Of '), `${s.getAttribute('aria-label')} head line`).toBe(true);
    }

    console.log('WS5-BY-DEPARTMENT ' + JSON.stringify({ labels, roster: ROSTER_SIZE }));
  });

  it('the footer shows the ROSTER count, never the specialty count', async () => {
    const f = makeFetch(dbPath);
    global.fetch = f.stub as unknown as typeof fetch;
    render(<DepartmentPickerPage />);
    await waitFor(() => screen.getByTestId('dept-roster-count'));
    const text = screen.getByTestId('dept-roster-count').textContent ?? '';
    expect(Number(text.match(/\d+/)?.[0])).toBe(ROSTER_SIZE);
  });

  it('an empty department_group row appears under Your custom teams, reported', async () => {
    const f = makeFetch(dbPath);
    global.fetch = f.stub as unknown as typeof fetch;
    render(<DepartmentPickerPage />);
    await waitFor(() => screen.getByTestId('heading-custom'));
    const custom = document.querySelector('[data-testid="heading-custom"]');
    expect(custom?.textContent ?? '').toMatch(/Branding|Podcast Sandbox Canary/);
  });
});
