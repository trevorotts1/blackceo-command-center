import { redirect } from 'next/navigation';
import { resolveGuestPageAccess } from '@/lib/guest/state';
import {
  GUEST_VOICE_CONSENT_LABEL,
  GUEST_VOICE_DELETE_TEXT,
  GUEST_VOICE_EXTRA_SENTENCE_PROMPT,
  GUEST_VOICE_GOAL_MAX_SECONDS,
  GUEST_VOICE_GOAL_MIN_SECONDS,
  GUEST_VOICE_KEEP_TEXT,
  GUEST_VOICE_MAX_RECORD_SECONDS,
  GUEST_VOICE_MIN_USABLE_SECONDS,
  GUEST_VOICE_QUIET_MESSAGE,
  GUEST_VOICE_SCOPE_TEXT,
  GUEST_VOICE_USE_TEXT,
  readGuestSampleState,
  voicePermissionStatement,
} from '@/lib/guest/voice';
import { loadGuestShow, readGuestJobProfile } from '@/lib/guest/show';
import { loadGuestQuestionContext } from '@/components/guest/questions/question-context';
import { ROUNDTABLE_PRODUCT_NAME } from '@/components/guest/questions/roundtable-questions';
import GuestLocalTime from '../../connect/GuestLocalTime';
import VoiceRecorder from '@/components/guest/voice/VoiceRecorder';

export const dynamic = 'force-dynamic';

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
 * /guest/[token]/voice (F24): the voice sample page.
 *
 * Shows the statement to read (guest first name and show name filled in) and
 * asks for one more sentence in a normal voice in the same take. Beside the
 * record button it shows how the recording is used, where it is kept and when
 * it is deleted, in the words of SPEC section 3. The checkbox "I am 18 or
 * older and I say yes" stays beside the record button. A Roundtable guest
 * also keeps the host's main question and the group deadline in view (F34).
 */
export default async function GuestVoicePage(props: { params: Promise<{ token: string }> }) {
  const { token } = await props.params;
  const access = await resolveGuestPageAccess(token);

  if (access.kind === 'exchange') {
    redirect(`/api/guest/session?token=${encodeURIComponent(access.token)}`);
  }
  if (access.kind !== 'ok') return <InactiveLink />;

  const invitation = access.invitation;
  const show = await loadGuestShow(invitation.job_id, invitation.show_name);
  const job = readGuestJobProfile(invitation.job_id, invitation.contact_id);
  const sampleState = readGuestSampleState(invitation.job_id, invitation.contact_id);
  const statement = voicePermissionStatement(job.firstName, show.showName);
  const context = loadGuestQuestionContext(invitation);
  const pagePath = `/guest/${encodeURIComponent(token)}/voice`;
  const receiptPath = `/guest/${encodeURIComponent(token)}/progress`;

  return (
    <section className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-bold text-gray-900">Record your voice sample</h1>
        <p className="text-base text-gray-700">
          Record in one take. First read the statement below, then say one more sentence in your
          normal voice. Aim for {GUEST_VOICE_GOAL_MIN_SECONDS} to {GUEST_VOICE_GOAL_MAX_SECONDS}{' '}
          seconds.
        </p>
      </div>

      {/* Roundtable (F34 steps 2 and 4): the host's main question and the group
          deadline stay in view on every screen, the voice step included. */}
      {context.isRoundtable ? (
        <div className="rounded-xl border border-gray-200 bg-gray-50 p-4">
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

      <div className="rounded-xl border border-gray-200 bg-gray-50 p-4">
        <p className="text-base font-semibold text-gray-900">Read this aloud</p>
        <p className="mt-2 text-lg text-gray-900">{statement}</p>
        <p className="mt-3 text-base text-gray-800">{GUEST_VOICE_EXTRA_SENTENCE_PROMPT}</p>
      </div>

      <div className="grid gap-6 md:grid-cols-2">
        <VoiceRecorder
          initialSampleState={sampleState}
          pagePath={pagePath}
          receiptPath={receiptPath}
          consentLabel={GUEST_VOICE_CONSENT_LABEL}
          quietMessage={GUEST_VOICE_QUIET_MESSAGE}
          goalMinSeconds={GUEST_VOICE_GOAL_MIN_SECONDS}
          goalMaxSeconds={GUEST_VOICE_GOAL_MAX_SECONDS}
          minUsableSeconds={GUEST_VOICE_MIN_USABLE_SECONDS}
          maxRecordSeconds={GUEST_VOICE_MAX_RECORD_SECONDS}
        />

        <aside aria-label="How your recording is used" className="flex flex-col gap-3 rounded-xl border border-gray-200 p-4">
          <p className="text-base font-semibold text-gray-900">How your recording is used</p>
          <p className="text-base text-gray-800">{GUEST_VOICE_USE_TEXT}</p>
          <p className="text-base font-semibold text-gray-900">Where it is kept</p>
          <p className="text-base text-gray-800">{GUEST_VOICE_KEEP_TEXT}</p>
          <p className="text-base font-semibold text-gray-900">When it is deleted</p>
          <p className="text-base text-gray-800">{GUEST_VOICE_DELETE_TEXT}</p>
          <p className="text-base text-gray-800">{GUEST_VOICE_SCOPE_TEXT}</p>
        </aside>
      </div>
    </section>
  );
}
