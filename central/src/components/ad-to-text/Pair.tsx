'use client';

import { useEffect, useRef, useState } from 'react';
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

export function Pair({ installationId, csrf, id, safe }: { installationId: string; csrf: string; id: string; safe: boolean }) {
  const [paired, setPaired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const mounted = useRef(false);
  const epoch = useRef(0);
  const actionBusy = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    let polling = false;
    // Keep checking until an idle tab can discover a previously linked device.
    let discovered = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => { if (timer !== undefined) { clearInterval(timer); timer = undefined; } };
    const idle = () => safe && document.visibilityState === 'visible' &&
      !document.querySelector('dialog[open]') &&
      !document.activeElement?.matches('input,textarea,select,[contenteditable]:not([contenteditable="false"])') &&
      !(document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable) &&
      !Array.from(document.querySelectorAll('video')).some(player => !player.paused && !player.ended);
    const current = (n: number) => active && mounted.current && epoch.current === n;

    async function receive() {
      if (!active || polling || actionBusy.current || !idle()) return;
      polling = true;
      const n = ++epoch.current;
      try {
        const next = await write<{ paired: boolean; ticket?: string }>('/pending', csrf, { device: deviceKey(installationId) });
        if (!current(n) || actionBusy.current) return;
        discovered = true;
        if (next.paired !== true) stop();
        setPaired(next.paired === true);
        if (next.paired !== true || typeof next.ticket !== 'string' || !next.ticket || !idle()) return;
        const url = new URL('/ad-to-text', location.origin);
        url.hash = new URLSearchParams({ ticket: next.ticket }).toString();
        // Hash-only history changes do not remount the campaign.
        history.replaceState({}, '', url);
        window.location.reload();
      } catch { /* The owner's private chat link remains available. */ }
      finally { polling = false; }
    }
    function schedule() {
      stop();
      if (active && safe && (!discovered || paired) && document.visibilityState === 'visible') {
        timer = setInterval(() => void receive(), 5000);
      }
    }
    function visibilityChanged() {
      if (document.visibilityState !== 'visible') { if (!actionBusy.current) ++epoch.current; stop(); return; }
      void receive();
      schedule();
    }
    document.addEventListener('visibilitychange', visibilityChanged);
    if (safe) void receive();
    schedule();
    return () => { active = false; if (!actionBusy.current) ++epoch.current; stop(); document.removeEventListener('visibilitychange', visibilityChanged); };
  }, [installationId, csrf, id, safe, paired]);

  async function toggle() {
    if (actionBusy.current || !safe) return;
    actionBusy.current = true;
    const enabled = !paired;
    const n = ++epoch.current;
    setBusy(true);
    setMessage(enabled ? 'Linking this device…' : 'Unlinking this device…');
    try {
      await write('/pair', csrf, { enabled, device: deviceKey(installationId) });
      if (!mounted.current || epoch.current !== n) return;
      setPaired(enabled);
      setMessage(enabled ? 'Keep this page open to receive campaigns from your assistant.' : 'Device unlinked.');
    } catch {
      if (mounted.current && epoch.current === n) setMessage('Private links are unavailable. Use your campaign list.');
    } finally {
      actionBusy.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return <>
    <button type="button" disabled={busy || !safe} aria-busy={busy} onClick={() => void toggle()}>
      {paired ? 'Unlink this device' : 'Link this device'}
    </button>
    <span role="status">{message}</span>
  </>;
}
