'use client';

import { useEffect, useState } from 'react';
import { write } from './api';

const temporary = new Map<string, string>();

export function deviceKey(installationId: string) {
  const name = 'ats-device:' + installationId;
  for (const storage of ['localStorage', 'sessionStorage'] as const) {
    try {
      const store = window[storage];
      const key = store.getItem(name) || crypto.randomUUID();
      store.setItem(name, key);
      return key;
    } catch { /* Try tab storage when persistent storage is blocked. */ }
  }
  const key = temporary.get(name) || crypto.randomUUID();
  temporary.set(name, key);
  return key;
}

export function Pair({ installationId, csrf, id, safe }: {
  installationId: string; csrf: string; id: string; safe: boolean;
}) {
  const [paired, setPaired] = useState(false);
  const [changing, setChanging] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!safe || changing) return;
    let mounted = true;
    let busy = false;
    function idle() {
      return document.visibilityState === 'visible' &&
        !document.querySelector('dialog[open]') &&
        !document.activeElement?.matches('input,textarea,select,[contenteditable=true]') &&
        !Array.from(document.querySelectorAll('video')).some(player => !player.paused && !player.ended);
    }
    async function receive() {
      if (busy || document.visibilityState !== 'visible' || (paired && !idle())) return;
      busy = true;
      try {
        const next = await write<{ paired: boolean; ticket?: string }>('/pending', csrf, { device: deviceKey(installationId) });
        if (!mounted) return;
        setPaired(next.paired);
        if (!next.ticket || !idle()) return;
        const url = new URL('/ad-to-text', location.origin);
        url.hash = new URLSearchParams({ ticket: next.ticket }).toString();
        // A hash-only navigation would leave the previous campaign mounted.
        history.replaceState({}, '', url);
        window.location.reload();
      } catch { /* The owner's private chat link remains available. */ }
      finally { busy = false; }
    }
    void receive();
    const timer = paired ? setInterval(() => void receive(), 5000) : undefined;
    const onVisibilityChange = () => { void receive(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      mounted = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [installationId, csrf, id, safe, paired, changing]);

  async function toggle() {
    setChanging(true);
    try {
      await write('/pair', csrf, { enabled: !paired, device: deviceKey(installationId) });
      setPaired(!paired);
      setMessage(paired ? 'Device unlinked.' : 'Keep this page open to receive campaigns from your assistant.');
    } catch {
      setMessage('Private links are unavailable. Use your campaign list.');
    } finally { setChanging(false); }
  }

  return <>
    <button type="button" disabled={changing || !safe} onClick={() => void toggle()}>
      {paired ? 'Unlink this device' : 'Link this device'}
    </button>
    <span role="status">{message}</span>
  </>;
}
