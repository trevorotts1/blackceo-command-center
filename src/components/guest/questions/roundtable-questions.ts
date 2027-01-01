/**
 * Roundtable question set for the guest question screens (card F34).
 *
 * A Podcast Roundtable guest answers the host's main question from their own
 * life, in three short answers. The three questions are fixed by card F34
 * step 3: what the guest believes about the host's question, what happened in
 * their life that made them believe it, and what they want people to do next.
 * The host's main question stays in view beside them on every screen.
 *
 * The host's question clips come from the question library (F56) by the
 * version saved on the invitation. A Roundtable question carries a host clip
 * only when that pinned version holds a question with the same id; otherwise
 * the screen says there is no clip yet and the guest goes on without it.
 *
 * Guest words are data. Nothing in this file interprets an answer.
 */

import { guestClipUrl, type GuestQuestion } from './default-questions';

/**
 * The guest-visible product name, in one place so it is easy to change (the
 * owner gate G11 suggested name; the stored product value stays roundtable).
 */
export const ROUNDTABLE_PRODUCT_NAME = 'Podcast Roundtable';

/**
 * Version tag of the built-in Roundtable set, stored beside saved answers when
 * the invitation has no saved question-library version.
 */
export const ROUNDTABLE_QUESTION_SET_VERSION = 'roundtable-default-1';

export interface RoundtableQuestionSeed {
  id: string;
  text: string;
}

/** The three Roundtable questions, in order (card F34 step 3). */
export const ROUNDTABLE_QUESTIONS: RoundtableQuestionSeed[] = [
  { id: 'what_you_believe', text: 'What do you believe about this?' },
  { id: 'what_made_you_believe_it', text: 'What happened in your life that made you believe it?' },
  { id: 'what_people_do_next', text: 'What do you want people to do next?' },
];

/** One question from the pinned question-library version, as far as clips need it. */
export interface PinnedLibraryQuestion {
  id: string;
  text: string;
  captions: string | null;
  clipId: string | null;
}

/**
 * The Roundtable question set for one guest. The three question texts are the
 * fixed card texts; the host clip and its captions come from the pinned
 * library version when that version holds a question with the same id.
 */
export function buildRoundtableQuestionSet(libraryQuestions: PinnedLibraryQuestion[]): GuestQuestion[] {
  return ROUNDTABLE_QUESTIONS.map((seed) => {
    const libQ = libraryQuestions.find((q) => q.id === seed.id);
    const clipId = libQ?.clipId ?? null;
    return {
      id: seed.id,
      text: seed.text,
      captions: libQ?.captions ?? seed.text,
      clipId,
      clipUrl: clipId ? guestClipUrl(clipId) : null,
    };
  });
}
