/**
 * WS5 — /ceo-board/departments rendered over the seeded database: exactly the
 * twelve top-level headings (ten, General, Your custom teams), each with its
 * head line, and the roster count shown (never the specialty count).
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { buildSeedDb, ROSTER_SIZE } from './seed-db';
import { makeFetch } from './fetch-stub';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import DepartmentBreakdownsPage from '../../../src/app/ceo-board/departments/page';

let dbPath = '';
beforeAll(() => { dbPath = buildSeedDb().dbPath; });
afterEach(cleanup);

describe('WS5 — ceo-board/departments headings', () => {
  it('renders exactly the twelve top-level headings, each with a head line', async () => {
    const f = makeFetch(dbPath);
    global.fetch = f.stub as unknown as typeof fetch;
    render(<DepartmentBreakdownsPage />);
    await waitFor(() => screen.getByTestId('heading-leadership-planning'));

    const cards = Array.from(document.querySelectorAll('[data-testid^="heading-"]')).filter(
      (el) => /^heading-[a-z]/.test(el.getAttribute('data-testid') ?? '') &&
        !(el.getAttribute('data-testid') ?? '').startsWith('heading-head-'),
    );
    const ids = cards.map((el) => el.getAttribute('data-testid')!.replace('heading-', ''));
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
    expect(ids.length).toBeLessThanOrEqual(12);

    for (const id of ids.slice(0, 11)) {
      const head = document.querySelector(`[data-testid="heading-head-${id}"]`)?.textContent?.trim() ?? '';
      expect(head.startsWith('Head Of '), `${id} head line`).toBe(true);
    }
    // Custom teams have no fabricated head.
    expect(document.querySelector('[data-testid="heading-head-custom"]')).toBeNull();

    // General Task is filed under General: expand that card and see it there,
    // never under Operations.
    const generalBtn = document
      .querySelector('[data-testid="heading-general"]')
      ?.querySelector('button[aria-expanded]') as HTMLButtonElement | null;
    expect(generalBtn).not.toBeNull();
    fireEvent.click(generalBtn!);
    await waitFor(() =>
      expect(generalBtn!.getAttribute('aria-expanded')).toBe('true'),
    );
    const generalText = document.querySelector('[data-testid="heading-general"]')?.textContent ?? '';
    expect(generalText).toMatch(/general-task/i);

    const opsText = document.querySelector('[data-testid="heading-operations-delivery"]')?.textContent ?? '';
    expect(opsText).not.toMatch(/general-task/i);

    console.log('WS5-DEPT-PAGE ' + JSON.stringify({ ids, roster: ROSTER_SIZE }));
  });

  it('shows the ROSTER count, not the specialty count', async () => {
    const f = makeFetch(dbPath);
    global.fetch = f.stub as unknown as typeof fetch;
    render(<DepartmentBreakdownsPage />);
    await waitFor(() => screen.getByTestId('dept-roster-count'));
    const text = screen.getByTestId('dept-roster-count').textContent ?? '';
    expect(Number(text.match(/\d+/)?.[0])).toBe(ROSTER_SIZE);
  });

  it('no specialty is a top-level card (the card labels are the twelve headings)', async () => {
    const f = makeFetch(dbPath);
    global.fetch = f.stub as unknown as typeof fetch;
    render(<DepartmentBreakdownsPage />);
    await waitFor(() => screen.getByTestId('heading-leadership-planning'));
    const labels = Array.from(document.querySelectorAll('[data-testid^="heading-"]'))
      .filter((el) => !(el.getAttribute('data-testid') ?? '').startsWith('heading-head-'))
      .map((el) => el.querySelector('.font-semibold')?.textContent?.trim() ?? '');
    // A specialty like "Graphics" or "Sales" never appears as a top-level label.
    expect(labels).not.toContain('Graphics');
    expect(labels).not.toContain('Sales');
    expect(labels).toContain('Your custom teams');
  });
});
