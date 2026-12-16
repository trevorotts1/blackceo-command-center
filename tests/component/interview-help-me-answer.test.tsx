/**
 * "Help me answer": follow-up questions, then a suggested answer with
 * "Use this answer" (fills the box only), "Copy" and "Tell me more" (at most
 * three times). The helper never calls the answer, turn or skip routes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import HelpMeAnswer, { HELP_TEXT } from '@/components/interview/HelpMeAnswer';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Reply = Record<string, unknown>;

function stubAssist(replies: Reply[]) {
  const bodies: Record<string, unknown>[] = [];
  const urls: string[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    urls.push(url);
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(replies.shift() ?? { ok: true, kind: 'answer', answer: 'Last idea' });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { bodies, urls };
}

describe('Help me answer', () => {
  it('asks a follow-up, then offers an idea that only fills the box', async () => {
    const { bodies, urls } = stubAssist([
      { ok: true, kind: 'ask', question: 'Who buys from you?' },
      { ok: true, kind: 'answer', answer: 'We bake cakes for busy parents.' },
    ]);
    const onUse = vi.fn();
    render(<HelpMeAnswer questionId="what_you_sell" draft="cakes" onUse={onUse} />);

    fireEvent.click(screen.getByRole('button', { name: HELP_TEXT.button }));
    expect(await screen.findByText(HELP_TEXT.intro)).toBeTruthy();
    expect(await screen.findByText('Who buys from you?')).toBeTruthy();
    expect(bodies[0]).toMatchObject({ questionId: 'what_you_sell', mode: 'coach', draft: 'cakes', exchanges: [] });

    fireEvent.change(screen.getByLabelText(HELP_TEXT.replyLabel), { target: { value: 'busy parents' } });
    fireEvent.click(screen.getByRole('button', { name: HELP_TEXT.next }));
    expect(await screen.findByText('We bake cakes for busy parents.')).toBeTruthy();
    expect(bodies[1].exchanges).toEqual([{ q: 'Who buys from you?', a: 'busy parents' }]);

    fireEvent.click(screen.getByRole('button', { name: HELP_TEXT.use }));
    expect(onUse).toHaveBeenCalledWith('We bake cakes for busy parents.');
    for (const url of urls) {
      expect(url).toBe('/api/interview/assist');
      expect(url).not.toMatch(/\/api\/interview\/(answer|turn|skip)/);
    }
  });

  it('Copy puts the idea on the clipboard and says Copied', async () => {
    stubAssist([{ ok: true, kind: 'answer', answer: 'Idea to copy' }]);
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<HelpMeAnswer questionId="what_you_sell" draft="" onUse={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: HELP_TEXT.button }));
    await screen.findByText('Idea to copy');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: HELP_TEXT.copy }));
    });
    expect(writeText).toHaveBeenCalledWith('Idea to copy');
    expect(screen.getByRole('button', { name: HELP_TEXT.copied })).toBeTruthy();
  });

  it('Tell me more sends more:true and hides after three rounds', async () => {
    const { bodies } = stubAssist([
      { ok: true, kind: 'answer', answer: 'Idea 0' },
      { ok: true, kind: 'answer', answer: 'Idea 1' },
      { ok: true, kind: 'answer', answer: 'Idea 2' },
      { ok: true, kind: 'answer', answer: 'Idea 3' },
    ]);
    render(<HelpMeAnswer questionId="what_you_sell" draft="" onUse={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: HELP_TEXT.button }));
    await screen.findByText('Idea 0');
    for (let round = 1; round <= 3; round++) {
      fireEvent.click(screen.getByRole('button', { name: HELP_TEXT.more }));
      await screen.findByText(`Idea ${round}`);
      expect(bodies[round].more).toBe(true);
    }
    expect(screen.queryByRole('button', { name: HELP_TEXT.more })).toBeNull();
  });

  it('a failure shows the plain line and tap-to-fill ideas', async () => {
    stubAssist([{ ok: true, kind: 'fallback', suggestions: ['Idea A'] }]);
    const onUse = vi.fn();
    render(<HelpMeAnswer questionId="industry" draft="" onUse={onUse} />);
    fireEvent.click(screen.getByRole('button', { name: HELP_TEXT.button }));
    expect(await screen.findByText(HELP_TEXT.failed)).toBeTruthy();
    fireEvent.click(screen.getByText('Idea A'));
    expect(onUse).toHaveBeenCalledWith('Idea A');
  });
});
