/**
 * 22-a (G6) — real render proof: a failed action shows plain words.
 *
 * One render test per changed component that has a screen. Each feeds a
 * response carrying machine text (a path, a snake_case code, a status) and
 * proves the screen shows none of it and the text passes `checkPlainMessage`.
 *
 * `npx vitest run --config vitest.component.config.ts tests/component/plain-error-render.test.tsx`
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { checkPlainMessage } from '../../src/lib/plain-message';
import { plainError } from '../../src/lib/plain-error';

const MACHINE = '/Users/trevor/.openclaw/workspace/dead.tsx gateway_down QC PATCH';

const json = (body: unknown, status = 500) =>
  Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }));

/** The plain words, and a check that they carry no machine text. */
function assertPlain(text: string | null): void {
  expect(text).toBeTruthy();
  const value = String(text);
  expect(value).not.toContain('/Users/');
  expect(value).not.toContain('/sentinel/');
  expect(value).not.toContain('gateway_down');
  expect(value).not.toContain('dead.tsx');
  expect(value).toMatch(/Try again/i);
  expect(checkPlainMessage(value).ok).toBe(true);
}

beforeEach(() => {
  // jsdom has no clipboard; the file-open fallback writes to it.
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('plainError()', () => {
  it('turns any failure into plain words that pass the checker', () => {
    const text = plainError(new Error(MACHINE), 'KPI-SAVE');
    assertPlain(text);
    expect(text).toContain('Code: KPI-SAVE');
  });

  it('never reads the failed response text', () => {
    const text = plainError({ error: MACHINE, message: MACHINE }, 'PROCEDURE-ADD');
    expect(text).not.toContain('dead.tsx');
  });
});

describe('DeliverablesList', () => {
  it('a missing file says so plainly, without the path', async () => {
    const { DeliverablesList } = await import('../../src/components/DeliverablesList');
    const alerts: string[] = [];
    vi.stubGlobal('alert', (t: string) => alerts.push(t));
    // The path check must be unambiguous: only the sentinel path appears.
    const path = '/sentinel/dead-deck.tsx';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/deliverables')) {
        return json([{ id: 'd1', task_id: 't1', deliverable_type: 'file', title: 'Deck', path, created_at: '2026-10-01T10:00:00.000Z' }], 200);
      }
      return json({ error: path }, 404);
    }));
    render(<DeliverablesList taskId="t1" />);
    fireEvent.click(await screen.findByTitle('Reveal in Finder'));
    await waitFor(() => expect(alerts.length).toBe(1));
    expect(alerts[0]).not.toContain('/sentinel/');
    assertPlain(alerts[0]);
  });
});

describe('ResearchSearch', () => {
  it('a provider failure is plain, not the server text', async () => {
    const ResearchSearch = (await import('../../src/components/operator/ResearchSearch')).default;
    vi.stubGlobal('fetch', vi.fn(async () => json({ message: MACHINE, empty_state: true })));
    render(<ResearchSearch />);
    fireEvent.change(screen.getByLabelText('Research query'), { target: { value: 'coffee' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Research search form' }));
    const alertBox = await screen.findByRole('alert');
    assertPlain(alertBox.textContent);
  });
});

describe('KPIEntryPanel', () => {
  it('a failed save says so plainly', async () => {
    const { KPIEntryPanel } = await import('../../src/components/ceo-board/KPIEntryPanel');
    const alerts: string[] = [];
    vi.stubGlobal('alert', (t: string) => alerts.push(t));
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).includes('/api/kpi-snapshots')) return json({ error: MACHINE }, 500);
      return json({}, 200);
    }) as unknown as typeof fetch;
    render(<KPIEntryPanel isOpen onClose={() => undefined} onSaved={() => undefined} />);
    const inputs = await screen.findAllByPlaceholderText('0');
    fireEvent.change(inputs[0], { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Numbers/i }));
    await waitFor(() => expect(alerts.length).toBeGreaterThan(0));
    assertPlain(alerts[0]);
  });
});

describe('SetupReadinessPanel', () => {
  it('an unreadable readiness says so plainly', async () => {
    const SetupReadinessPanel = (await import('../../src/components/setup/SetupReadinessPanel')).default;
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: MACHINE, detail: MACHINE }, 500)));
    render(<SetupReadinessPanel />);
    const line = await screen.findByText(/Readiness could not be read:/);
    assertPlain(line.textContent!.replace('Readiness could not be read: ', ''));
  });
});
