/** The board's tour opened just before the owner left for Funnel Studio must not lie over Funnel Studio. */
import { it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import AppWalkthrough from '../../src/components/walkthrough/AppWalkthrough';

let pathname = '/tasks/all';
vi.mock('next/navigation', () => ({ usePathname: () => pathname, useRouter: () => ({ push: () => {} }) }));

beforeEach(() => localStorage.clear());

it('the tour shows on its own page and goes away when the owner leaves it', async () => {
  const { rerender } = render(<AppWalkthrough />);
  await act(async () => { await new Promise((done) => setTimeout(done, 600)); });
  expect(screen.getByRole('dialog').textContent).toContain('Your Mission Queue');
  pathname = '/funnel-studio';
  rerender(<AppWalkthrough />);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 3000 });
});
