'use client';

import { useRouter } from 'next/navigation';

/**
 * The guest Back button (F24). It sits in the sticky guest header (layout), so
 * it stays in view on every guest page. History back returns the guest to the
 * step they came from; with no history (a link opened cold) it goes to the
 * guest connect screen.
 */
export default function GuestBackButton() {
  const router = useRouter();

  function goBack() {
    if (typeof window !== 'undefined' && window.history.length > 1) {
      router.back();
    } else {
      router.push('/guest/connect');
    }
  }

  return (
    <button
      type="button"
      onClick={goBack}
      className="inline-flex shrink-0 items-center justify-center rounded-lg border border-gray-300 bg-white px-4 text-base font-semibold text-gray-900 hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-900 focus-visible:ring-offset-2"
      style={{ minHeight: 44 }}
      aria-label="Back"
    >
      Back
    </button>
  );
}
