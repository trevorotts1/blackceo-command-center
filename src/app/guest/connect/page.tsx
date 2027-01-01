import ConnectScreen from './ConnectScreen';

export const dynamic = 'force-dynamic';

/**
 * /guest/connect (F24). The survey sends a Duo guest here right after they
 * submit, passing only the contact ID. The screen asks /api/guest/session
 * every 3 seconds for up to 60 seconds for a fresh, never-opened invitation.
 * When one is found a session opens and the guest lands on the invitation
 * home; in every other case the guest is told to check their texts and email
 * and can press Send it again.
 */
export default async function GuestConnectPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const searchParams = await props.searchParams;
  const raw = searchParams.contact_id ?? searchParams.contactId;
  const contactId = typeof raw === 'string' ? raw.trim() : '';
  return <ConnectScreen contactId={contactId} />;
}
