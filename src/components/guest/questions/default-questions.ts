/**
 * Default Duo question set for the guest question screens.
 *
 * A Duo invitation uses the story style the guest picked in the survey and
 * asks only for what the survey did not already answer. A survey-backed
 * question names the survey answer that already covers it: buildDuoQuestionSet
 * drops that question when the survey payload holds a non-empty answer.
 *
 * The survey wording for the survey-backed questions matches the survey the
 * guest already saw (F13), so a guest who skipped a survey question sees it
 * asked once here, in plain words.
 *
 * Guest words are data. Nothing in this file interprets an answer.
 */

export type GuestStoryStyle = 'counter_intuitive' | 'vulnerable' | 'provocative' | 'passionate';

/** Version tag of the built-in Duo set; stored beside each saved answer file. */
export const DUO_QUESTION_SET_VERSION = 'duo-default-1';

/** The follow-up every Duo guest is asked. Card F52 step 4. */
export const DUO_FOLLOW_UP_QUESTION = 'Can you take me back to the moment that changed things?';

export interface DuoQuestion {
  id: string;
  /** The question shown in text right away. */
  text: string;
  /** Captions shown with the host clip. The question text is the caption. */
  captions: string;
  /**
   * The survey answer field that already covers this question, or null for
   * the questions the survey never asked. The intake routes the selected
   * style's ordered survey keys positionally into q1_answer, q2_answer and so
   * on, so the position beside it is where the answer lands in the payload.
   */
  surveyField: string | null;
  /** 1-based position of surveyField in the style's survey list; fills q<N>_answer. */
  surveyPosition: number | null;
  /**
   * Short clip of the host asking. Null until the host question library
   * supplies one (wave 5, F56); the screen lets the guest go on without it.
   */
  clipUrl: string | null;
}

/** A question handed to the screen. */
export interface GuestQuestion {
  id: string;
  text: string;
  captions: string;
  /** The host clip id at the pinned question-library version, or null. */
  clipId: string | null;
  /** Guest audio URL for that clip (set by the question context), or null. */
  clipUrl: string | null;
}

/**
 * Guest audio URL for a host question clip, served by the guest clip route
 * `src/app/api/guest/answers/clip/[clipId]/route.ts`. The host clip route
 * needs a Command Center login, so guest screens play the same pinned clip
 * through their own session-scoped route.
 */
export function guestClipUrl(clipId: string): string {
  return `/api/guest/answers/clip/${encodeURIComponent(clipId)}`;
}

const FOLLOW_UP: DuoQuestion = {
  id: 'turning_point',
  text: DUO_FOLLOW_UP_QUESTION,
  captions: DUO_FOLLOW_UP_QUESTION,
  surveyField: null,
  surveyPosition: null,
  clipUrl: null,
};

/**
 * The Duo question bank by story style. The survey-backed questions carry the
 * survey field that covers them; the rest fill what the survey never asked.
 */
export const DUO_QUESTIONS_BY_STYLE: Record<GuestStoryStyle, DuoQuestion[]> = {
  counter_intuitive: [
    {
      id: 'what_is_true',
      text: 'What do most people get wrong about your topic? Tell us what is true.',
      captions: 'What do most people get wrong about your topic? Tell us what is true.',
      surveyField: 'barry_q1',
      surveyPosition: 1,
      clipUrl: null,
    },
    {
      id: 'first_saw_it',
      text: 'When did you first see that for yourself?',
      captions: 'When did you first see that for yourself?',
      surveyField: null,
      surveyPosition: null,
      clipUrl: null,
    },
    {
      id: 'do_differently',
      text: 'What do you want people to do differently after they hear you?',
      captions: 'What do you want people to do differently after they hear you?',
      surveyField: null,
      surveyPosition: null,
      clipUrl: null,
    },
    FOLLOW_UP,
  ],
  vulnerable: [
    {
      id: 'one_thing',
      text: 'What is the one thing you want people to know when your show ends?',
      captions: 'What is the one thing you want people to know when your show ends?',
      surveyField: 'brene_q1',
      surveyPosition: 1,
      clipUrl: null,
    },
    {
      id: 'what_happened',
      text: 'What happened in your life that made you believe that?',
      captions: 'What happened in your life that made you believe that?',
      surveyField: null,
      surveyPosition: null,
      clipUrl: null,
    },
    {
      id: 'same_thing',
      text: 'What do you want to say to someone going through the same thing?',
      captions: 'What do you want to say to someone going through the same thing?',
      surveyField: null,
      surveyPosition: null,
      clipUrl: null,
    },
    FOLLOW_UP,
  ],
  provocative: [
    {
      id: 'not_true',
      text: 'What do people in your line of work believe that is just not true?',
      captions: 'What do people in your line of work believe that is just not true?',
      surveyField: 'dan_q1',
      surveyPosition: 1,
      clipUrl: null,
    },
    {
      id: 'how_you_know',
      text: 'How do you know it is not true? Tell us what you saw.',
      captions: 'How do you know it is not true? Tell us what you saw.',
      surveyField: 'dan_q2',
      surveyPosition: 2,
      clipUrl: null,
    },
    {
      id: 'do_instead',
      text: 'What should people do instead?',
      captions: 'What should people do instead?',
      surveyField: null,
      surveyPosition: null,
      clipUrl: null,
    },
    {
      id: 'pushback',
      text: 'Who pushes back the hardest on this, and what do you tell them?',
      captions: 'Who pushes back the hardest on this, and what do you tell them?',
      surveyField: null,
      surveyPosition: null,
      clipUrl: null,
    },
    FOLLOW_UP,
  ],
  passionate: [
    {
      id: 'keep_one_thing',
      text: 'If people forget the rest, what one thing should they keep?',
      captions: 'If people forget the rest, what one thing should they keep?',
      surveyField: 'jia_q1',
      surveyPosition: 1,
      clipUrl: null,
    },
    {
      id: 'how_they_feel',
      text: 'How do you want people to feel when they hear you?',
      captions: 'How do you want people to feel when they hear you?',
      surveyField: 'jia_q6',
      surveyPosition: 2,
      clipUrl: null,
    },
    {
      id: 'why_it_matters',
      text: 'What story shows why this matters to you?',
      captions: 'What story shows why this matters to you?',
      surveyField: null,
      surveyPosition: null,
      clipUrl: null,
    },
    {
      id: 'first_step',
      text: 'What should someone do first if they want this too?',
      captions: 'What should someone do first if they want this too?',
      surveyField: null,
      surveyPosition: null,
      clipUrl: null,
    },
    FOLLOW_UP,
  ],
};

const STORY_STYLES: GuestStoryStyle[] = ['counter_intuitive', 'vulnerable', 'provocative', 'passionate'];

/** Normalize the style stored on the job. Unknown or missing reads as counter_intuitive. */
export function normalizeGuestStoryStyle(style: unknown): GuestStoryStyle {
  if (typeof style === 'string' && (STORY_STYLES as string[]).includes(style)) return style as GuestStoryStyle;
  return 'counter_intuitive';
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  return '';
}

/**
 * Was this survey answer already given? The intake routes the selected
 * style's survey keys positionally into the payload slot q<position>_answer
 * (podcast_survey__barry_q1 fills q1_answer). The raw survey key may be
 * kept beside it, so both forms count. Any non-empty value counts as answered.
 */
export function surveyFieldAnswered(
  payload: Record<string, unknown> | null | undefined,
  field: string | null,
  position: number | null,
): boolean {
  if (!payload || !field) return false;
  const candidates = [field, `podcast_survey__${field}`, `podcast_survey_${field}`];
  if (typeof position === 'number' && position >= 1) candidates.push(`q${position}_answer`);
  return candidates.some((key) => textValue(payload[key]).length > 0);
}

export interface BuildDuoQuestionSetInput {
  /** The story style the guest picked in the survey (podcast_jobs.style). */
  style: unknown;
  /** The survey payload stored for the job (podcast_job_payloads.payload_json). */
  surveyAnswers: Record<string, unknown> | null | undefined;
}

/**
 * The Duo question set for one guest: the questions for the guest's story
 * style, minus anything the survey already answered, always ending with the
 * follow-up.
 */
export function buildDuoQuestionSet(input: BuildDuoQuestionSetInput): GuestQuestion[] {
  const style = normalizeGuestStoryStyle(input.style);
  const bank = DUO_QUESTIONS_BY_STYLE[style];
  const asked = bank.filter(
    (q) => !surveyFieldAnswered(input.surveyAnswers, q.surveyField, q.surveyPosition),
  );
  const withFollowUp = asked.some((q) => q.id === FOLLOW_UP.id) ? asked : [...asked, FOLLOW_UP];
  return withFollowUp.map((q) => ({
    id: q.id,
    text: q.text,
    captions: q.captions,
    clipId: null,
    clipUrl: q.clipUrl,
  }));
}

/** First question without a saved answer, or -1 when every question is saved. */
export function firstUnansweredIndex(questions: GuestQuestion[], answers: Record<string, string>): number {
  for (let i = 0; i < questions.length; i += 1) {
    const saved = answers[questions[i].id];
    if (typeof saved !== 'string' || saved.trim().length === 0) return i;
  }
  return -1;
}
