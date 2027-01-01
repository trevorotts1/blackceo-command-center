import { redirect } from 'next/navigation';
import GuestLinkClosed from '@/components/guest/progress/GuestLinkClosed';
import GuestProgressView from '@/components/guest/progress/GuestProgressView';
import { resolveGuestProgressLink } from '@/components/guest/progress/guest-access';
import { loadGuestProgress, readGuestLinkOutcome } from '@/components/guest/progress/guest-progress-data';

export const dynamic = 'force-dynamic';

/**
 * /guest/[token]/progress (F35): the guest's receipt and progress page.
 *
 * Get in: after the voice sample is saved, or from the guest's progress link.
 * Leave: Listen when the show is ready. The page stays available, and a new
 * link keeps the guest's progress. When a link has expired the page shows how
 * to reach support and how to ask for a new link, and "Delete my voice" still
 * works. Nothing here shows costs, errors or another guest's details.
 */
export default async function GuestProgressPage(props: { params: Promise<{ token: string }> }) {
  const { token } = await props.params;
  const link = await resolveGuestProgressLink(token);

  if (link.state === 'exchange' && link.exchangeToken) {
    // First valid open: F24 trades the raw token for the short guest session.
    redirect('/api/guest/session?token=' + encodeURIComponent(link.exchangeToken));
  }

  if (link.state === 'ok' && link.invitation) {
    const view = await loadGuestProgress(link.invitation, token);
    return <GuestProgressView initial={view} token={token} />;
  }

  if (link.state === 'expired' && link.invitation) {
    const outcome = readGuestLinkOutcome(link.invitation);
    return (
      <GuestLinkClosed
        kind="expired"
        showName={outcome.showName}
        help={outcome.help}
        deletion={outcome.deletion}
        token={token}
      />
    );
  }

  const outcome = readGuestLinkOutcome(null);
  return (
    <GuestLinkClosed
      kind="gone"
      showName={null}
      help={outcome.help}
      deletion={outcome.deletion}
      token={null}
    />
  );
}
