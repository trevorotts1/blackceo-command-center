/**
 * Expired portal page: when the session ends (403 from the session read on
 * tab focus), the Build & Publish area is replaced by the timeout line and
 * an "Open it again" link, and no Build & Publish button remains.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('@/components/ad-to-text/api', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    getSession: vi.fn(async () => { throw new actual.ApiError('denied', 403); }),
    write: vi.fn(async () => ({})),
  };
});

import { Workspace } from '@/components/ad-to-text/Workspace';
import { reviewStep } from '@/components/ad-to-text/interview';

afterEach(() => cleanup());

const ANSWERS: Record<string, string> = {
  style: '', offer: 'the Skill 87 text walkthrough', founder: '', facts: 'See how a Priority Code starts a conversation.',
  draft: '', domain: 'blackceo.us', path: '/guide-pilot', quote: '', attribution: '', quoteRights: '',
  customLayout: '', customAlign: '', customHierarchy: '', customSpacing: '', customCtaShape: '',
  customCtaPosition: '', customBackground: '', customButton: '', customHeadline: '', customSupporting: '',
  line: '+12026174181', goal: 'leads', reentry: 'again',
};

function draftSession(): any {
  return {
    companyId: 'company-1', workspaceId: 'workspace-1', locationId: 'location-1',
    companyName: 'BlackCEO LLC', locationName: 'BlackCEO LLC', userId: 'user-1',
    commandOrigin: 'https://command.example', boardUrl: '/tasks/all',
    campaigns: [], lines: ['+12026174181'], calendars: [], domain: 'blackceo.us',
    guideBase: '', csrf: 'csrf-token',
    draft: { id: 'camp-1', status: 'Draft', revision: 20, step: reviewStep + 5, answers: { ...ANSWERS } },
  };
}

describe('expired Ad to Text page', () => {
  it('replaces Build & Publish with the timeout line and reopen link when the session read answers 403 on focus', async () => {
    render(<Workspace initial={draftSession()} />);
    expect(screen.getByRole('button', { name: /Build & Publish/i })).toBeTruthy();
    fireEvent.focus(window);
    const line = await screen.findByText('This page timed out. Your answers are saved.');
    expect(line).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Open it again' });
    expect(link.getAttribute('href')).toBe('https://command.example/ad-to-text/board');
    expect(screen.queryByRole('button', { name: /Build & Publish/i })).toBeNull();
  });
});
