'use client';

/**
 * DictateAnswerButton — SPEAK-your-answer affordance for the /interview surface.
 *
 * Every question can be answered by typing OR by voice. This wrapper is shared
 * by the structured QuestionCard and the free-form ConversationPane so neither
 * duplicates the merge rule.
 *
 * Voice goes through <RecordAnswerButton>: the browser records, the box's own
 * POST /api/interview/transcribe turns the recording into text on the server
 * (through the fleet n8n voice service), and the words are ADDED to the end of
 * the SAME controlled field the owner could have typed into. It used to rely on
 * the browser's own speech service, which is missing in app web views and
 * failed without a word to the owner.
 *
 * The text is submitted through the SAME write path (/api/interview/answer or
 * /api/interview/turn) as a typed answer, and only when the owner presses
 * Continue — voice input never invents a new persistence route, so every
 * anti-fabrication/provenance gate is inherited unchanged.
 */

import { useCallback, useEffect, useRef } from 'react';
import RecordAnswerButton from './RecordAnswerButton';

export interface DictateAnswerButtonProps {
  /** The current value of the controlled field this button dictates into. */
  value: string;
  /** Setter for the controlled field (receives the merged text). */
  onChange: (next: string) => void;
  /** Disable while the field is submitting. */
  disabled?: boolean;
  /** Kept for callers; the button names itself ("Tap to talk"). */
  label?: string;
  /** Extra classes for the underlying button. */
  className?: string;
  /** A plain sentence about the mic to show under the box (null clears it). */
  onStatus?: (message: string | null) => void;
}

/** Merge a dictation chunk onto the base text with a natural separator. */
export function mergeChunk(base: string, chunk: string): string {
  const separator = base && !base.endsWith(' ') && !base.endsWith('\n') ? ' ' : '';
  return base + separator + chunk;
}

export default function DictateAnswerButton({
  value,
  onChange,
  disabled = false,
  className = '',
  onStatus,
}: DictateAnswerButtonProps) {
  // The text arrives after the upload; merge onto what is in the box THEN.
  const valueRef = useRef(value);
  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  const handleText = useCallback(
    (text: string) => onChange(mergeChunk(valueRef.current, text)),
    [onChange],
  );

  return (
    <RecordAnswerButton
      onText={handleText}
      onStatus={onStatus}
      disabled={disabled}
      className={className}
    />
  );
}
