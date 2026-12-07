/**
 * Plain message: one builder and one checker for any message a client can see.
 *
 * The rule (Fable every-channel report, section 3). Every block, error, hold or
 * approval message has four parts, in this order:
 *   1. What happened. Name the real thing and the real numbers.
 *   2. Why it matters. Whose side, work saved, money spent or not.
 *   3. "Best next step:" with the exact reply or button.
 *   4. One or two other choices, each with its reply, then the code.
 *
 * Hard limits, checkable by a machine: sentences of 15 words or fewer; reading
 * grade 6 or lower (Flesch-Kincaid); never a reason code, file path, web
 * request or command; never the banned words below; never end without something
 * the client can do ("Tell support" counts). If nothing is needed from the
 * client, say exactly "Nothing for you to do."
 *
 * Pure text, no sending, no server imports.
 */

export interface PlainChoice {
  /** The action in plain words, without a trailing full stop. */
  text: string;
  /** The exact word the client replies. */
  reply?: string;
  /** The exact button the client taps. */
  button?: string;
}

export interface PlainMessageParts {
  /** Part 1: what happened. */
  happened: string;
  /** Part 2: why it matters. */
  why: string;
  /** Part 3: the best next step. Omit when nothing is needed from the client. */
  best?: PlainChoice;
  /** Part 4: one or two other choices. */
  others?: PlainChoice[];
  /** The item code the reply is matched on. */
  code: string;
  /** Say "Nothing for you to do." instead of a next step. */
  nothingNeeded?: boolean;
}

export interface PlainMessageCheck {
  ok: boolean;
  problems: string[];
}

/** Words that never reach a client. Section 3 of the every-channel report. */
const BANNED_WORDS = [
  'SOP', 'gateway', 'runtime', 'schema', 'migration', 'token', 'dispatch',
  'lease', 'sovereign', 'triad', 'persona', 'QC', 'PATCH', 'npm', 'backlog',
];

const BANNED_PATTERNS = BANNED_WORDS.map(
  (word) => new RegExp(`\\b${word.toLowerCase()}(?:s|es|ed|ing)?\\b`, 'i'),
);

/** snake_case tokens are machine reason codes, never client words. */
const REASON_CODE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/;
const FILE_PATH =
  /(^|\s)~\/|\/[A-Za-z0-9._-]+\/|\b[A-Za-z]:[\\/]|\b[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|py|sh|txt|sql|db|sqlite|ya?ml|env|log|pdf|png|jpe?g|csv)\b/;
const WEB_REQUEST = /https?:\/\/|\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/|\b(?:curl|wget)\b/i;
const COMMAND =
  /`|\$\s|\b(?:npm|npx|node|git|bash|python3?|pip|brew|apt|pm2|docker|systemctl|launchctl|sqlite3|psql|chmod|sudo|mkdir|curl|wget)\s/;

function sentenceLimitProblems(sentence: string): string[] {
  const words = sentence.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w));
  return words.length > 15 ? [`sentence over 15 words: "${sentence.trim()}"`] : [];
}

/** Standard English syllable heuristic. Good enough for a grade, not a dictionary. */
function syllables(word: string): number {
  const w = word.toLowerCase().replace(/[^a-z0-9']/g, '');
  if (!w) return 0;
  if (/^\d+$/.test(w)) return w.length <= 2 ? 1 : w.length <= 4 ? 2 : 3;
  if (w.length <= 3) return 1;
  const stripped = w
    .replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '')
    .replace(/^y/, '');
  const groups = stripped.match(/[aeiouy]+/g);
  return Math.max(1, groups ? groups.length : 1);
}

/**
 * Flesch-Kincaid grade level. `ponytail:` plain 0.39/11.8/15.59 constants on a
 * syllable heuristic; swap in a real dictionary only if a message is disputed.
 */
export function readingGrade(text: string): number {
  const sentences = splitSentences(text);
  if (sentences.length === 0) return 0;
  const words = sentences.flatMap((s) => s.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)));
  if (words.length === 0) return 0;
  const totalSyllables = words.reduce((n, w) => n + syllables(w), 0);
  const grade =
    0.39 * (words.length / sentences.length) +
    11.8 * (totalSyllables / words.length) -
    15.59;
  return Math.round(grade * 10) / 10;
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => /[A-Za-z0-9]/.test(s));
}

function checkBannedWords(text: string, problems: string[]): void {
  for (const pattern of BANNED_PATTERNS) {
    const hit = text.match(pattern);
    if (hit) problems.push(`banned word: "${hit[0]}"`);
  }
  if (REASON_CODE.test(text)) problems.push('contains a reason code');
  if (FILE_PATH.test(text)) problems.push('contains a file path');
  if (WEB_REQUEST.test(text)) problems.push('contains a web request');
  if (COMMAND.test(text)) problems.push('contains a command');
}

/** One action line: "Best next step: <text>. Reply <WORD> or tap <Button>." */
function actionLine(prefix: 'Best next step:' | 'Or:', choice: PlainChoice): string {
  let line = `${prefix} ${choice.text.trim().replace(/[.\s]+$/, '')}.`;
  if (choice.reply) line += ` Reply ${choice.reply}.`;
  if (choice.button) {
    line = choice.reply
      ? line.replace(/\.$/, ` or tap ${choice.button}.`)
      : `${line.replace(/\.$/, '')} or tap ${choice.button}.`;
  }
  return line;
}

/**
 * Build the four-part message. Pure text; the caller decides whether to send.
 * The output is exactly the template in section 3 of the every-channel report.
 */
export function buildPlainMessage(parts: PlainMessageParts): string {
  const blocks: string[] = [`${parts.happened.trim()}\n${parts.why.trim()}`];

  if (parts.nothingNeeded || !parts.best) {
    blocks.push('Nothing for you to do.');
  } else {
    const action = [actionLine('Best next step:', parts.best)];
    for (const other of (parts.others ?? []).slice(0, 2)) {
      action.push(actionLine('Or:', other));
    }
    blocks.push(action.join('\n'));
  }

  blocks.push(`Code: ${parts.code.trim()}`);
  return `${blocks.join('\n\n')}\n`;
}

/** Check one message against every hard limit in section 3. */
export function checkPlainMessage(text: string): PlainMessageCheck {
  const problems: string[] = [];

  for (const sentence of splitSentences(text)) {
    problems.push(...sentenceLimitProblems(sentence));
  }

  const grade = readingGrade(text);
  if (grade > 6) problems.push(`reading grade ${grade} is above 6`);

  checkBannedWords(text, problems);

  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!/^Code: \S+$/.test(lines[lines.length - 1] ?? '')) {
    problems.push('must end with a "Code:" line');
  }
  const last = lines[lines.length - 2] ?? '';
  const endsWithAction = /^(?:Best next step:|Or:)/.test(last) || last === 'Nothing for you to do.';
  if (!endsWithAction) {
    problems.push('ends without an action line or "Nothing for you to do."');
  }

  return { ok: problems.length === 0, problems };
}
