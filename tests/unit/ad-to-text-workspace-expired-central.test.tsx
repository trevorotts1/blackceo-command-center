/**
 * Central copy of the expired portal page (Trevor's surface): same rules as
 * the board copy — a 403 refusal on an action shows the server reason and
 * keeps the button; a 401 shows the timed-out line; a good read clears it.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ getSession: vi.fn(), write: vi.fn() }));

vi.mock('../../central/src/components/ad-to-text/api', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, getSession: mocks.getSession, write: mocks.write };
});
vi.mock('../../central/src/components/ad-to-text/interview', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, issueAt: () => undefined };
});
vi.mock('@/components/ad-to-text/interview', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, issueAt: () => undefined };
});

import { Workspace } from '../../central/src/components/ad-to-text/Workspace';
import { ApiError } from '../../central/src/components/ad-to-text/api';
import { reviewStep } from '../../central/src/components/ad-to-text/interview';

afterEach(() => cleanup());
beforeEach(() => { mocks.getSession.mockReset(); mocks.write.mockReset(); mocks.write.mockResolvedValue({ draft: undefined }); });

const ANSWERS: Record<string, string> = {
  style: '', offer: 'the Skill 87 text walkthrough', founder: '', facts: 'See how a Priority Code starts a conversation.',
  draft: '', domain: 'blackceo.us', path: '/guide-pilot', quote: '', attribution: '', quoteRights: '',
  customLayout: '', customAlign: '', customHierarchy: '', customSpacing: '', customCtaShape: '',
  customCtaPosition: '', customBackground: '', customButton: '', customHeadline: '', customSupporting: '',
  line: '+12026174181', goal: 'leads', reentry: 'again',
};

function draftSession(patch: any = {}): any {
  return {
    companyId: 'company-1', workspaceId: 'workspace-1', locationId: 'location-1',
    companyName: 'BlackCEO LLC', locationName: 'BlackCEO LLC', userId: 'user-1',
    commandOrigin: 'https://command.example', installationId: 'inst-1', boardUrl: '/tasks/all',
    campaigns: [], lines: ['+12026174181'], calendars: [], domain: 'blackceo.us',
    guideBase: '', csrf: 'csrf-token',
    draft: { id: 'camp-1', status: 'Draft', revision: 20, step: reviewStep + 5, answers: { ...ANSWERS } },
    ...patch,
  };
}

async function approveAll() {
  for (const label of [/Approve this campaign plan/i, /Approve translating/i, /Approve creating or updating/i, /Approve publishing/i]) {
    fireEvent.click(screen.getByLabelText(label));
  }
}

describe('expired Ad to Text page (central copy)', () => {
  it('403 on Build & Publish shows the server reason and keeps the button', async () => {
    const session = draftSession();
    mocks.getSession.mockResolvedValue(session);
    mocks.write.mockImplementation(async (path: string) => {
      if (path === '/draft') return { draft: session.draft };
      if (path === '/submit') throw new ApiError('Keep the existing conversation responder.', 403);
      return {};
    });
    render(<Workspace initial={session} />);
    await approveAll();
    fireEvent.click(screen.getByRole('button', { name: /Build & Publish/i }));
    expect(await screen.findByText(/Keep the existing conversation responder\./)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Build & Publish/i })).toBeTruthy();
    expect(screen.queryByText('This page timed out. Your answers are saved.')).toBeNull();
  });

  it('401 on Build & Publish shows the timed-out line', async () => {
    const session = draftSession();
    mocks.getSession.mockResolvedValue(session);
    mocks.write.mockImplementation(async (path: string) => {
      if (path === '/draft') return { draft: session.draft };
      if (path === '/submit') throw new ApiError('Your session has expired. Reload the page and sign in again.', 401);
      return {};
    });
    render(<Workspace initial={session} />);
    await approveAll();
    fireEvent.click(screen.getByRole('button', { name: /Build & Publish/i }));
    expect(await screen.findByText('This page timed out. Your answers are saved.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Build & Publish/i })).toBeNull();
  });

  it('a good session read after a bad one brings the button back', async () => {
    mocks.getSession.mockRejectedValueOnce(new ApiError('denied', 403)).mockResolvedValue(draftSession());
    render(<Workspace initial={draftSession()} />);
    fireEvent.focus(window);
    expect(await screen.findByText('This page timed out. Your answers are saved.')).toBeTruthy();
    fireEvent.focus(window);
    await waitFor(() => expect(screen.getByRole('button', { name: /Build & Publish/i })).toBeTruthy());
    expect(screen.queryByText('This page timed out. Your answers are saved.')).toBeNull();
  });
});
