/**
 * Plain error: the one way a failed action speaks to a client.
 *
 * Order G6. A screen that fails must say what a person can act on. It must
 * never show a file path, a reason code, a status number or raw server text.
 * The words come from `plain-message.ts` so every message the client sees is
 * built and checked the same way.
 *
 * The failed response is deliberately NOT read. Whatever the server said is
 * machine text, and machine text is what this module exists to keep off the
 * screen. The caller passes the failure only to say "this one failed".
 *
 * Pure text, no sending, no server imports.
 */

import { buildPlainMessage, type PlainMessageParts } from '@/lib/plain-message';

/** Letters, digits and dashes only: a support reference, never a reason code. */
const CODE_SHAPE = /[^A-Z0-9-]/gi;

/**
 * Turn a failed action into words a client can act on.
 *
 * @param _failed The failed response or error. Accepted so a caller reads
 *                naturally; its text is never used.
 * @param code    A support reference for this message. Defaults to `SUPPORT`.
 */
export function plainError(_failed?: unknown, code = 'SUPPORT'): string {
  const safeCode = code.replace(CODE_SHAPE, '').toUpperCase() || 'SUPPORT';
  const parts: PlainMessageParts = {
    happened: 'That did not go through.',
    why: 'This is on our side, not yours. Nothing you typed was lost.',
    best: { text: 'Try it once more', button: 'Try again' },
    others: [{ text: 'Ask support to look at it', button: 'Tell support' }],
    code: safeCode,
  };
  return buildPlainMessage(parts);
}

/**
 * Say a failed action in plain words, once, in the browser's own notice box.
 * The notice box is the shape those screens already used; only the words change.
 * Returns the text so a caller can also put it on the screen.
 */
export function showPlainError(failed?: unknown, code?: string): string {
  const text = plainError(failed, code);
  if (typeof window !== 'undefined' && typeof window.alert === 'function') {
    window.alert(text);
  }
  return text;
}
