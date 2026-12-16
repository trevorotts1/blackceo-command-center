/**
 * Interview mic: the recording goes to the box's own /api/interview/transcribe,
 * the words land in the answer box, nothing is submitted, and every failure
 * shows a plain sentence while the box stays usable.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import ConversationPane from '@/components/interview/ConversationPane';
import { MIC_MESSAGES } from '@/components/interview/RecordAnswerButton';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

class FakeRecorder {
  static last: FakeRecorder | null = null;
  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() {
    FakeRecorder.last = this;
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob([new Uint8Array(4096)], { type: 'audio/webm' }) });
    this.onstop?.();
  }
}

const trackStop = vi.fn();

function installMic(getUserMedia: () => Promise<unknown>) {
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(getUserMedia) },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  trackStop.mockReset();
});

function Harness({ onSend }: { onSend: () => void }) {
  const [input, setInput] = useState('My start');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  return (
    <ConversationPane
      currentReaction=""
      currentQuestion="What do you sell?"
      input={input}
      onInput={setInput}
      onSend={onSend}
      onIDontKnow={vi.fn()}
      sending={false}
      sessionId={null}
      scrollRef={scrollRef}
    />
  );
}

const box = () => screen.getByPlaceholderText('Type or speak your answer…') as HTMLTextAreaElement;

describe('interview mic', () => {
  it('puts the spoken words in the box and submits nothing', async () => {
    installMic(async () => ({ getTracks: () => [{ stop: trackStop }] }));
    const fetchMock = vi.fn(async () => Response.json({ ok: true, text: 'we sell cakes' }));
    vi.stubGlobal('fetch', fetchMock);
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);

    fireEvent.click(screen.getByRole('button', { name: MIC_MESSAGES.idle }));
    await screen.findByText(MIC_MESSAGES.recording);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop talking' }));
    });

    await waitFor(() => expect(box().value).toBe('My start we sell cakes'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/interview/transcribe');
    expect((init.body as FormData).get('audio')).toBeInstanceOf(Blob);
    expect(onSend).not.toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a denied microphone shows the Allow message, not silence', async () => {
    installMic(async () => {
      throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    });
    vi.stubGlobal('fetch', vi.fn());
    render(<Harness onSend={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: MIC_MESSAGES.idle }));
    expect(await screen.findByText(MIC_MESSAGES.permission)).toBeTruthy();
  });

  it('a page with no microphone access says to open Chrome or Safari', async () => {
    vi.stubGlobal('MediaRecorder', undefined);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
    render(<Harness onSend={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: MIC_MESSAGES.idle }));
    expect(await screen.findByText(MIC_MESSAGES.noMic)).toBeTruthy();
  });

  it('a failed transcription shows the typing message and the box still works', async () => {
    installMic(async () => ({ getTracks: () => [{ stop: trackStop }] }));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false, error: 'voice_unavailable' }, { status: 503 })));
    render(<Harness onSend={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: MIC_MESSAGES.idle }));
    await screen.findByText(MIC_MESSAGES.recording);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop talking' }));
    });
    expect(await screen.findByText("Talking isn't working right now. Please type your answer.")).toBeTruthy();
    expect(box().disabled).toBe(false);
    fireEvent.change(box(), { target: { value: 'typed instead' } });
    expect(box().value).toBe('typed instead');
  });
});
