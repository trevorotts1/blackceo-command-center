import { redirect } from 'next/navigation';
import {
  readGuestAnswersProgress,
  readGuestRoundtableDeadline,
  resolveGuestPageAccess,
} from '@/lib/guest/state';
import { parseGuestTime } from '@/lib/guest/token';
import { readGuestSampleState } from '@/lib/guest/voice';
import { loadGuestShow } from '@/lib/guest/show';
import { sendEvent } from '@/lib/guest/events';
import { loadGuestQuestionContext } from '@/components/guest/questions/question-context';
import GuestLocalTime from '../connect/GuestLocalTime';

export const dynamic = 'force-dynamic';

const PRIMARY_BUTTON =
  'inline-flex items-center justify-center rounded-lg px-5 text-base font-bold text-white ' +
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-900 focus-visible:ring-offset-2';

function InactiveLink() {
  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold text-gray-900">This link is not active any more</h1>
      <p className="text-base text-gray-700">
        Your private link is good for 7 days. If it has expired or been replaced, ask for a new
        link: reply to the text or email that sent you the link, or contact the show for help.
      </p>
      <p className="text-base text-gray-700">A new link keeps all your progress.</p>
    </section>
  );
}

/**
 * /guest/[token] (F24): the invitation home.
 *
 * A valid private link is traded for the 2 hour guest session on first open
 * and then lands here. The connect screen lands here by invitation id while
 * it holds a valid session. The page shows what is left (for example
 * "Question 2 of 3" and "Then: record your voice"), a Roundtable deadline in
 * the guest's own time zone, and one button, Continue my interview, which
 * opens the next unfinished step.
 */
export default async function GuestInvitationHome(props: { params: Promise<{ token: string }> }) {
  const { token } = await props.params;
  const access = await resolveGuestPageAccess(token);

  if (access.kind === 'exchange') {
    // First valid open: trade the raw link token for the short /guest session.
    redirect(`/api/guest/session?token=${encodeURIComponent(access.token)}`);
  }
  if (access.kind !== 'ok') return <InactiveLink />;

  const invitation = access.invitation;
  if (invitation.purpose === 'progress') {
    // A progress link belongs to the receipt and progress page (F35).
    redirect(`/guest/${encodeURIComponent(token)}/progress`);
  }

  // The total comes from the guest's real question set (Duo and Roundtable
  // both build their set here) so the count is right before the first save.
  const questionContext = loadGuestQuestionContext(invitation);
  const progress = readGuestAnswersProgress(invitation.invitation_id, questionContext.questions.length);
  const show = await loadGuestShow(invitation.job_id, invitation.show_name);
  const sampleState = readGuestSampleState(invitation.job_id, invitation.contact_id);
  const questionsDone = progress.answered >= progress.total;
  const voiceReady = sampleState === 'ready';

  if (questionsDone && voiceReady && invitation.state !== 'finished') {
    // The same finish door the question screens call: reaching the receipt
    // with answers and a stored recording sends interview_finished (the engine
    // handles an event once).
    try {
      await sendEvent('interview_finished', {
        job_id: invitation.job_id,
        contact_id: invitation.contact_id,
        invitation_id: invitation.invitation_id,
      });
    } catch {
      /* sendEvent saves the event file first; a failed post stays for the sweep */
    }
  }

  let nextHref = `/guest/${encodeURIComponent(token)}/questions`;
  let whatIsLeft = `Question ${progress.answered + 1} of ${progress.total}`;
  let thenLine = 'Then: record your voice';

  if (questionsDone && !voiceReady) {
    nextHref = `/guest/${encodeURIComponent(token)}/voice`;
    whatIsLeft = 'Questions done';
    thenLine = 'Next: record your voice';
  } else if (questionsDone && voiceReady) {
    nextHref = `/guest/${encodeURIComponent(token)}/progress`;
    whatIsLeft = 'Questions and voice sample done';
    thenLine = 'Next: your receipt';
  }

  const deadlineRaw = invitation.product === 'roundtable' ? readGuestRoundtableDeadline(invitation.job_id) : null;
  const deadlineIso = parseGuestTime(deadlineRaw)?.toISOString() ?? null;

  return (
    <section className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">
          {progress.answered === 0 && !voiceReady ? `Welcome to ${show.showName}` : show.showName}
        </h1>
        {show.hostName ? <p className="text-base text-gray-600">with {show.hostName}</p> : null}
      </div>

      <div className="rounded-xl border border-gray-200 p-4">
        <p className="text-lg font-semibold text-gray-900">{whatIsLeft}</p>
        <p className="text-base text-gray-700">{thenLine}</p>
      </div>

      {deadlineIso ? (
        <p className="text-base text-gray-800">
          Please finish by <GuestLocalTime iso={deadlineIso} /> (your time zone).
        </p>
      ) : null}

      <div>
        <a
          href={nextHref}
          className={PRIMARY_BUTTON}
          style={{ minHeight: 44, backgroundColor: 'var(--guest-primary, #43A047)' }}
        >
          Continue my interview
        </a>
      </div>
    </section>
  );
}
