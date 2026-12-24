import type { ReactNode } from 'react';

// Dedicated hosts select the private shell at request time, never at build time.
export const dynamic = 'force-dynamic';
export default function AdToTextLayout({children}: {children: ReactNode}) {
  return children;
}
