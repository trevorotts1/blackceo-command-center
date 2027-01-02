/**
 * Guest question screens: /guest/<token>/questions
 *
 * The private link opens this page. The raw token is resolved through
 * src/lib/guest/token.ts (never logged). A valid interview invitation whose
 * 2-hour guest session is open (src/lib/guest/session.ts) gets its question
 * set from the question library by the version saved on the invitation:
 *   - Duo (F52): the story style the guest picked in the survey, minus what
 *     the survey already answered.
 *   - Roundtable (F34): the three Roundtable questions, with the host's main
 *     question and the group deadline (in the guest's own time zone) kept in
 *     view above every question screen.
 *
 * Resume: the screen starts at the first question with no saved answer.
 * When every question is saved, the next unfinished step is the voice page.
 * When the voice recording is saved too, the event interview_finished is sent
 * and the guest goes to the receipt page.
 */

import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { verifyGuestToken, getGuestInvitationById } from '@/lib/guest/token';
import { readGuestPageSession } from '@/lib/guest/session';
import { sendEvent } from '@/lib/guest/events';
import GuestQuestionsFlow from '@/components/guest/questions/GuestQuestionsFlow';
import { loadGuestQuestionContext } from '@/components/guest/questions/question-context';
import { answersByQuestion, readGuestAnswers } from '@/components/guest/questions/answers-store';
import { ROUNDTABLE_PRODUCT_NAME } from '@/components/guest/questions/roundtable-questions';
import GuestLocalTime from '../../connect/GuestLocalTime';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export const metadata: Metadata = {
  title: 'Your questions',
  robots: { index: false, follow: false },
};

function LinkNotActive() {
  return (
    <div className="w-full py-6">
      <h1 className="text-xl font-semibold text-gray-900">This private link is not active</h1>
      <p className="mt-2 text-base text-gray-700">
        Check your texts and email for your private link, or ask the host for a new one.
      </p>
    </div>
  );
}

function FinishNotStored({ questionsHref }: { questionsHref: string }) {
  return (
    <div className="w-full py-6">
      <h1 className="text-xl font-semibold text-gray-900">We could not finish your interview just now</h1>
      <p className="mt-2 text-base text-gray-700">
        Your answers and your recording are saved. Please try again.
      </p>
      <a
        href={questionsHref}
        className="mt-4 inline-flex min-h-[44px] items-center rounded-lg bg-gray-900 px-5 text-base font-semibold text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-900 focus-visible:ring-offset-2"
      >
        Try again
      </a>
    </div>
  );
}

export default async function GuestQuestionsPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;

  // The private link carries the raw token; the connect screen later lands
  // on /guest/<invitation_id> with a session and no raw token. Both resolve
  // to the same invitation row, read only.
  const session = await readGuestPageSession();
  let invitation = verifyGuestToken(token);
  if (invitation) {
    if (!session || session.invitationId !== invitation.invitation_id) {
      // First valid open of the private link: trade the token for the 2-hour
      // session cookie through the session route.
      redirect(`/api/guest/session?token=${encodeURIComponent(token)}`);
    }
  } else if (session) {
    const byId = getGuestInvitationById(token);
    if (byId && byId.invitation_id === session.invitationId) invitation = byId;
  }
  if (!invitation) {
    return <LinkNotActive />;
  }
  const linkToken = encodeURIComponent(token);

  // Only an interview invitation opens the question screens. A progress link
  // stays with the invitation home.
  if (invitation.purpose !== 'interview') {
    redirect(`/guest/${linkToken}`);
  }

  const context = loadGuestQuestionContext(invitation);
  const questions = context.questions;

  const stored = readGuestAnswers(invitation.invitation_id);
  const savedFile = stored.ok ? stored.data : null;
  const savedAnswers = answersByQuestion(savedFile);

  const allAnswered =
    questions.length > 0 &&
    questions.every((q) => typeof savedAnswers[q.id] === 'string' && savedAnswers[q.id].trim().length > 0);

  if (allAnswered) {
    if (context.voiceSaved) {
      // The recording is saved. Tell the engine the guest is finished (the
      // engine handles an event once) and go to the receipt page.
      if (invitation.state !== 'finished') {
        try {
          await sendEvent('interview_finished', {
            job_id: invitation.job_id,
            contact_id: invitation.contact_id,
            invitation_id: invitation.invitation_id,
          });
        } catch {
          // The finished notice was not stored. The saved answers and recording
          // stay on disk; the guest retries on this page and is not asked again.
          return <FinishNotStored questionsHref={`/guest/${linkToken}/questions`} />;
        }
      }
      redirect(`/guest/${linkToken}/progress`);
    }
    redirect(`/guest/${linkToken}/voice`);
  }

  return (
    <div className="w-full">
      {context.isRoundtable ? (
        <div className="mb-5 rounded-xl border border-gray-200 bg-gray-50 p-4">
          <p className="text-base font-semibold text-gray-900">{ROUNDTABLE_PRODUCT_NAME}</p>
          {context.roundtableMainQuestion ? (
            <p className="mt-1 text-base text-gray-800">
              <span className="font-medium">Your host asks: </span>
              {context.roundtableMainQuestion}
            </p>
          ) : null}
          {context.roundtableDeadlineIso ? (
            <p className="mt-1 text-base text-gray-800">
              Please finish by <GuestLocalTime iso={context.roundtableDeadlineIso} /> (your time zone).
            </p>
          ) : null}
        </div>
      ) : null}
      <GuestQuestionsFlow
        questions={questions}
        savedAnswers={savedAnswers}
        savedPronunciationHint={savedFile?.pronunciation_hint ?? null}
      />
    </div>
  );
}
