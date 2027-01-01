import { cookies, headers } from 'next/headers';
import { Breadcrumb } from '@/components/Breadcrumb';
import { PODCAST_SESSION_COOKIE, resolveViewer } from '@/lib/podcast/auth';
import QuestionLibrary from './QuestionLibrary';

export const dynamic = 'force-dynamic';

/**
 * /podcast/questions: the host question library (F56).
 *
 * Sits behind the Command Center login and the /podcast podcast session. The
 * /podcast layout already shows the token gate when there is no session, and
 * every /api/podcast/questions route checks the viewer again. Signed-in hosts
 * record or replace a question clip, add captions, choose the Duo question
 * set and preview the guest question screen on a phone.
 */
export default async function PodcastQuestionsPage() {
  const viewer = resolveViewer(
    await headers(),
    (await cookies()).get(PODCAST_SESSION_COOKIE)?.value ?? null
  );
  if (viewer.kind === 'none') return null;
  return (
    <div>
      <Breadcrumb
        items={[
          { label: 'Home', href: '/' },
          { label: 'Podcast', href: '/podcast' },
          { label: 'Questions' },
        ]}
      />
      <QuestionLibrary />
    </div>
  );
}
