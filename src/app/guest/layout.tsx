import type { CSSProperties } from 'react';
import type { Metadata } from 'next';
import { BLACKCEO_GREEN } from '@/lib/branding';
import { loadGuestShow, type GuestShow } from '@/lib/guest/show';
import { getGuestInvitationById } from '@/lib/guest/token';
import { readGuestPageSession } from '@/lib/guest/session';
import GuestBackButton from './connect/GuestBackButton';

export const dynamic = 'force-dynamic';

/**
 * The guest mini app shell (F24).
 *
 * Guests never sign in to the Command Center. The shell carries the show's
 * identity (host photo, colors and wording from the show record) so the move
 * from the survey feels like the same show:
 *   - text is at least 16 pixels and every button is at least 44 pixels tall;
 *   - every page is keyboard reachable, and the sticky header keeps a Back
 *     button in view on every page;
 *   - no analytics scripts are loaded here;
 *   - responses carry Referrer-Policy: no-referrer (middleware header plus
 *     the metadata referrer below).
 */

async function currentShow(): Promise<GuestShow> {
  try {
    const session = await readGuestPageSession();
    const invitation = session ? getGuestInvitationById(session.invitationId) : null;
    return await loadGuestShow(invitation?.job_id ?? null, invitation?.show_name ?? null);
  } catch {
    try {
      return await loadGuestShow(null, null);
    } catch {
      return { showName: 'This show', hostName: null, hostPhotoUrl: null, primaryColor: BLACKCEO_GREEN, secondaryColor: null };
    }
  }
}

export async function generateMetadata(): Promise<Metadata> {
  const show = await currentShow();
  return {
    title: show.showName,
    description: 'Your private guest interview page.',
    referrer: 'no-referrer',
  };
}

export default async function GuestLayout({ children }: { children: React.ReactNode }) {
  const show = await currentShow();
  const monogram = (show.showName.trim().charAt(0) || 'G').toUpperCase();
  const accent = show.secondaryColor || show.primaryColor;

  return (
    <div
      className="flex min-h-dvh flex-col bg-white text-gray-900"
      style={{ fontSize: '16px', lineHeight: 1.6 }}
    >
      <header
        className="sticky top-0 z-20 border-b bg-white"
        style={{ borderColor: accent, borderBottomWidth: 3 }}
      >
        <div className="mx-auto flex w-full max-w-2xl items-center gap-3 px-4 py-3">
          <GuestBackButton />
          {show.hostPhotoUrl ? (
            // The host's photo from the show record; plain img, no image optimizer or analytics.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={show.hostPhotoUrl}
              alt=""
              width={44}
              height={44}
              className="h-11 w-11 shrink-0 rounded-full border border-gray-200 object-cover"
            />
          ) : (
            <span
              aria-hidden="true"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-lg font-bold text-white"
              style={{ backgroundColor: show.primaryColor }}
            >
              {monogram}
            </span>
          )}
          <div className="min-w-0">
            <p className="truncate text-base font-bold text-gray-900">{show.showName}</p>
            {show.hostName ? (
              <p className="truncate text-base text-gray-600">with {show.hostName}</p>
            ) : null}
          </div>
        </div>
      </header>

      <main
        className="mx-auto w-full max-w-2xl flex-1 px-4 pb-16 pt-6 text-base text-gray-900"
        style={{ '--guest-primary': show.primaryColor, '--guest-secondary': accent } as unknown as CSSProperties}
      >
        {children}
      </main>
    </div>
  );
}
