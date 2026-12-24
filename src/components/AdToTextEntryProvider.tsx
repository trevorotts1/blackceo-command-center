'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { shouldShowAdToTextEntry } from '@/lib/nav-gating';

const AdToTextEntry = createContext(false);

export function AdToTextEntryProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [allowed, setAllowed] = useState(false);

  useEffect(() => {
    setAllowed(false);
    if (!enabled) return;
    const request = new AbortController();
    async function loadCapability() {
      try {
        const response = await fetch('/api/ad-to-text/session?probe=1', {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: request.signal,
        });
        if (!response.ok) return;
        const payload: unknown = await response.json();
        if (!request.signal.aborted) setAllowed(shouldShowAdToTextEntry(payload));
      } catch {
        // The owner session or campaign setup is unavailable.
      }
    }
    void loadCapability();
    return () => request.abort();
  }, [enabled]);

  return <AdToTextEntry.Provider value={enabled && allowed}>{children}</AdToTextEntry.Provider>;
}

export function useAdToTextEntry(): boolean {
  return useContext(AdToTextEntry);
}
