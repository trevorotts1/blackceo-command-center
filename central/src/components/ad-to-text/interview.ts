import { draftIssue } from '../../templates/browser';
import source from './interview.json';
import { safeLink, type Answers, type Session } from './api';

export const steps = source.steps;
export const goalNames: Record<string, string> = { book: 'Book an appointment', qualify: 'Qualify a lead', guide: 'Guide a sale', close: 'Close a sale' };
export const reentryDefault = 'once-per-campaign';
export const reviewStep = steps.length - 1;
export const goalsAt = 8;
export const designsAt = 9;

export const customOptions = [
  { key: 'customLayout', label: 'Page layout', values: [['center', 'Centered vertically'], ['top', 'Content near the top'], ['bottom', 'Content near the bottom']] },
  { key: 'customAlign', label: 'Text alignment', values: [['center', 'Centered'], ['left', 'Left aligned']] },
  { key: 'customHierarchy', label: 'Headline size', values: [['balanced', 'Balanced'], ['compact', 'Compact'], ['display', 'Large display']] },
  { key: 'customSpacing', label: 'Spacing', values: [['comfortable', 'Comfortable'], ['tight', 'Tight'], ['roomy', 'Roomy']] },
  { key: 'customCtaShape', label: 'Button shape', values: [['rounded', 'Rounded'], ['square', 'Square corners'], ['pill', 'Pill']] },
  { key: 'customCtaPosition', label: 'Button placement', values: [['after-copy', 'After the supporting text'], ['bottom', 'At the bottom of the page']] },
] as const;

export const customLimits = { customHeadline: 160, customSupporting: 360 };
export const customColors = { customBackground: '#f6f3ed', customButton: '#174b42' };

export function customDesign(answers: Answers) {
  const facts = (answers.facts || '').split('\n').map(line => line.trim()).filter(Boolean);
  return {
    values: Object.fromEntries(customOptions.map(({ key, values }) => [
      key, values.find(([value]) => value === answers[key])?.[0] || values[0][0],
    ])),
    background: /^#[a-f0-9]{6}$/.test(answers.customBackground || '') ? answers.customBackground : customColors.customBackground,
    button: /^#[a-f0-9]{6}$/.test(answers.customButton || '') ? answers.customButton : customColors.customButton,
    headline: answers.customHeadline?.trim() || answers.offer?.trim() || 'Your offer',
    supporting: answers.customSupporting?.trim() || facts[0] || 'Text us to learn more.',
  };
}


// The destination prompts depend on the goal. Preserve the rest of the
// interview history, including cursors saved by older clients.
export function sameBranch(step: number, from?: string, to?: string) {
  return step !== goalsAt || from === to;
}

export function questionAt(step: number, goal?: string) {
  const question = steps[step];
  if (step !== goalsAt) return question;
  const alternate = goal === 'qualify' ? source.alternateDestination[0]
    : goal === 'guide' || goal === 'close' ? source.alternateDestination[1] : undefined;
  if (!alternate) return question;
  return {
    ...question, ...alternate,
    title: goal === 'close' ? 'How should your AI help someone buy?' : alternate.title,
    help: goal === 'close' ? 'Enter the approved price, terms, checkout and event that confirms a sale.' : alternate.help,
    example: goal === 'qualify' ? 'Do you manage a business with at least two employees?' : 'Recommend a starter package and offer a quote.',
  };
}

export const goalFields: Record<string, string[]> = {
  book: ['calendarId', 'bookingLink'], qualify: ['question', 'qualifyingAnswer', 'crmField', 'qualifyPositiveValues', 'qualifyDisqualifyingValues', 'stage', 'nextStep'],
  guide: ['price', 'nextStep', 'destination'], close: ['price', 'terms', 'destination', 'paymentSource', 'successEvent'],
};

export function activeAnswers(answers: Answers) {
  const inactive = new Set(Object.values(goalFields).flat());
  for (const key of goalFields[answers.goal] || []) inactive.delete(key);
  if ((answers.voice || '').toLowerCase() !== 'custom') inactive.add('custom');
  if (answers.style !== '8') { inactive.add('quote'); inactive.add('attribution'); inactive.add('quoteRights'); }
  if (!['3', '6', '7', 'custom'].includes(answers.style)) inactive.add('assetId');
  if (answers.style !== 'custom') for (const key of [
    ...customOptions.map(option => option.key), ...Object.keys(customColors), ...Object.keys(customLimits),
  ]) inactive.add(key);
  return Object.fromEntries(Object.entries(answers).filter(([key]) => !inactive.has(key)));
}

// Draft steps remain 0–10. A field cursor splits the stage into one prompt
// at a time without changing saved campaigns, guide IDs or launch receipts.
export function promptsAt(step: number, a: Answers): string[] {
  switch (step) {
    case 0: return ['offer', 'facts'];
    case 6: return (a.voice || '').toLowerCase() === 'custom' ? ['voice', 'custom'] : ['voice'];
    case 8: return [...(goalFields[a.goal] || []), 'timeZone', 'owner', 'backupOwner', 'helpContact', 'handoverLanguages'];
    case 9: return [
      'style',
      ...(['3', '6', '7'].includes(a.style) ? ['assetId'] : []),
      ...(a.style === 'custom' ? ['customEditor'] : []),
      ...(a.style === '8' ? ['quote', 'attribution', 'quoteRights'] : []),
      'founder', 'domain', 'path',
    ];
    default: return [steps[step].id];
  }
}

export function promptCopy(step: number, key: string, a: Answers) {
  const base = questionAt(step, a.goal);
  const copy: Record<string, [string, string, string?]> = {
    offer: ['What are you advertising?', 'Start with the name you want customers to see.', 'Free 15-minute brand review'],
    facts: ['What does the offer include?', 'Lead with one short benefit. Add each approved fact, price or limit on a new line.', 'Get one clear way to explain your offer.'],
    line: ['Which number should receive the texts?', 'Choose the connected Convert and Flow Go High Level number that should receive messages from this campaign.'],
    custom: ['How would you describe your voice?', 'Write a short instruction your assistant can use in every reply.', 'Warm and personal. Use short sentences and skip the slang.'],
    calendarId: ['Which calendar should we book on?', 'Choose a Convert and Flow Go High Level calendar or paste its public booking link.', 'Brand review · 15 minutes'],
    bookingLink: ['Where can customers book online?', 'Use the public HTTPS link for the calendar you selected. Your assistant can share it if a booking needs another step.'],
    question: ['What should we ask each lead?', 'Pick one question that tells you whether someone is a good fit.', 'Does your business have at least two employees?'],
    qualifyingAnswer: ['Which answers qualify?', 'Explain when to move someone forward and when to offer another option.', 'A team of two or more qualifies.'],
    crmField: ['Where should we save the answer?', 'Use the contact field for this answer in Convert and Flow Go High Level.', 'Team size'],
    qualifyPositiveValues: ['Which exact CRM values qualify?', 'Enter one exact saved contact value per line. Only these values count as qualified. The contact owner is tracked separately.', 'One exact value per line'],
    qualifyDisqualifyingValues: ['Which exact CRM values disqualify?', 'Optional. Enter one exact saved contact value per line. These never qualify, even if also listed above.'],
    stage: ['Where should qualified leads go?', 'Name the pipeline stage for a lead who qualifies.', 'Ready for a call'],
    nextStep: a.goal === 'qualify'
      ? ['What happens after a lead qualifies?', 'Tell the assistant what to offer next.', 'Offer an introduction to our sales team.']
      : ['What should your AI recommend?', 'Describe when to suggest your offer and what to do next.', 'Offer a custom quote for teams of five or more.'],
    price: ['What price can your AI quote?', 'Include the currency and how often customers pay.', '$49 a month'],
    terms: ['What terms should customers know?', 'Include any limits, renewal terms and refund conditions your team has approved.'],
    destination: a.goal === 'close'
      ? ['Where can someone buy?', 'Enter your approved HTTPS checkout or sales appointment link.']
      : ['Where can someone see your offer?', 'Enter your approved HTTPS offer or quote link.'],
    paymentSource: ['Where is payment confirmed?', 'Name the payment record your team uses to verify a sale.', 'Convert and Flow Go High Level orders'],
    successEvent: ['What confirms a completed sale?', 'Use the event that records a successful payment. Opening a link alone does not count.', 'Order paid'],
    timeZone: ['What time zone does your team use?', 'Enter the region and city used for appointments and reports.', 'America/New_York'],
    owner: ['Who should take over when someone asks for help?', 'Your AI pauses when a person takes over. Name the first person or team to notify.', 'Customer care'],
    backupOwner: ['Who is the backup?', 'If the first person has not accepted the conversation in 30 minutes, we’ll notify this person or team.', 'Customer care manager'],
    helpContact: ['Where can people get help?', 'Optional. A phone number or email your AI gives to someone who texts HELP. Leave it blank if you have none.', 'help@yourbusiness.com'],
    handoverLanguages: ['Which other languages can your team take over in?', 'Optional. Leave blank and your AI answers in the customer’s language. Enter none to have a person take those conversations instead.', 'Spanish, French, or none'],
    assetId: a.style === '7'
      ? ['Would you like to add a product image?', 'Upload an approved photo or keep the illustrated cover.']
      : ['Which photo should appear on this page?', 'Upload an approved image to use in your selected design.'],
    customEditor: ['How does your custom page look?', 'Adjust any detail or continue with the suggested design. The original mockup stays private.'],
    quote: ['Which client quote should appear?', 'Enter the exact words you have permission to share.'],
    attribution: ['Who should get credit for the quote?', 'Use the name and title the client approved.'],
    quoteRights: ['Do you have permission to publish this quote?', 'Confirm the exact wording and credit before continuing.'],
    founder: ['Who represents this offer?', 'Enter the name to use as the page author and spokesperson.', 'Jordan Smith'],
    domain: ['Which domain will host the page?', 'Use the connected domain for this business.'],
    path: ['What should come after your domain?', 'Start with a slash. Use letters, numbers, hyphens or underscores.', '/brand-review'],
  };
  const prompt = copy[key];
  return prompt ? { ...base, title: prompt[0], help: prompt[1], example: prompt[2] || '' } : base;
}

const exactValueLines = (value?: string) => (value || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);

export function promptIssue(step: number, key: string, a: Answers, session: Session): string | undefined {
  const value = a[key]?.trim();
  switch (key) {
    case 'review': return (['once-per-campaign', 'repeat'].includes(a.reentry) ||
      (session.pilotEveryMessage === true && a.reentry === 'pilot-every-message')) ? undefined : 'Choose when a new conversation can start.';
    case 'goal': return Object.hasOwn(goalNames, a.goal) ? undefined : 'Choose a campaign goal.';
    case 'line': return session.lines.includes(a.line) ? undefined : 'Choose a connected Convert and Flow Go High Level number.';
    case 'draft':
      if (value) return draftIssue(a.draft);
      break;
    case 'calendarId':
      return session.calendars.some(item => item.id === a.calendarId) ? undefined : 'Choose a connected calendar.';
    case 'bookingLink':
      return safeLink(value) && session.calendars.some(item => item.id === a.calendarId && item.url === a.bookingLink)
        ? undefined : 'Use the public HTTPS link for the selected calendar.';
    case 'destination': return safeLink(value) ? undefined : 'Enter an approved HTTPS destination.';
    case 'qualifyPositiveValues': {
      const lines = exactValueLines(a.qualifyPositiveValues);
      if (!lines.length) return 'Enter at least one exact CRM value that qualifies, one per line.';
      if (lines.some(line => /^\*+$/.test(line))) return 'Enter exact CRM values, one per line. A wildcard cannot count every answer.';
      return;
    }
    case 'qualifyDisqualifyingValues': {
      const lines = exactValueLines(a.qualifyDisqualifyingValues);
      if (lines.some(line => /^\*+$/.test(line))) return 'Enter exact disqualifying values, one per line, or leave blank. A wildcard is not allowed.';
      return;
    }
    case 'helpContact': case 'handoverLanguages': return;
    case 'timeZone':
      if (!value) return 'Enter your business time zone.';
      if (/^[+-]/.test(value)) {
        if (a.goal === 'book') return 'Use a region and city for appointments, such as America/New_York.';
        return /^[+-](?:[01][0-9]|2[0-3])(?::?[0-5][0-9])?$/.test(a.timeZone) ? undefined : 'Choose a valid time zone.';
      }
      try { new Intl.DateTimeFormat('en', { timeZone: a.timeZone }); }
      catch { return 'Choose a valid time zone, such as America/New_York.'; }
      return;
    case 'style':
      if (!/^(10|[1-9]|custom)$/.test(a.style || '')) return 'Choose a page design.';
      if (a.style === 'custom' && !a.assetId) return 'Upload your private design mockup.';
      return;
    case 'assetId': return a.style === '7' || value ? undefined : 'Add an approved photo for this design.';
    case 'customEditor':
      if (Object.entries(customLimits).some(([name, limit]) => (a[name]?.trim().length || 0) > limit)) return 'Shorten the custom headline or supporting copy.';
      if (customOptions.some(({ key: name, values }) => a[name] && !values.some(([choice]) => choice === a[name]))) return 'Choose an available layout setting.';
      if (Object.keys(customColors).some(name => a[name] && !/^#[a-f0-9]{6}$/.test(a[name]))) return 'Choose valid page and button colors.';
      return;
    case 'quoteRights': return value === 'confirmed' ? undefined : 'Confirm permission to publish this quote and attribution.';
    case 'domain': return value && a.domain === session.domain ? undefined : 'Use the connected domain for this location.';
    case 'path': return /^\/[a-zA-Z0-9_-]+$/.test(a.path || '') ? undefined : 'Start the path with / and use letters, numbers, hyphens or underscores.';
  }
  if (!value) return promptCopy(step, key, a).title;
}

export function firstMissing(step: number, answers: Answers, session: Session) {
  return promptsAt(step, answers).find(key => promptIssue(step, key, answers, session));
}

/**
 * Where a saved draft resumes when this browser has no valid field cursor:
 * the first unanswered prompt at or after the saved step, never an already
 * answered prompt in a completed step. Once every prompt is fulfilled, resume
 * at the review step.
 */
export function firstMissingPosition(step: number, answers: Answers, session: Session) {
  const start = Math.min(reviewStep, Math.max(0, Number.isInteger(step) ? step : 0));
  for (let target = start; target <= reviewStep; target++) {
    const key = firstMissing(target, answers, session);
    if (key) return { step: target, key };
  }
  return { step: reviewStep, key: promptsAt(reviewStep, answers)[0] };
}

export function issueAt(step: number, answers: Answers, session: Session): string | undefined {
  const key = firstMissing(step, answers, session);
  return key ? promptIssue(step, key, answers, session) : undefined;
}

export function sampleDraft(answers: Answers) {
  const offer = answers.offer?.trim() || 'your offer';
  const question: Record<string, string> = {
    book: 'How can I book a time?', qualify: 'How can I find out if I qualify?',
    guide: 'Can you help me choose?', close: 'How can I buy it?',
  };
  return 'Hi! I saw your ad about ' + offer + '. ' + (question[answers.goal] || 'Can you tell me more?');
}

export function sampleReply(answers: Answers) {
  const actions: Record<string, string> = {
    book: 'I can help you find a time.', qualify: 'I can help you find out if it’s a fit.',
    guide: 'I can help you decide which option fits.', close: 'I can help you with the purchase.',
  };
  return 'Thanks for reaching out about ' + (answers.offer?.trim() || 'our offer') + '. ' +
    (actions[answers.goal] || 'I’m happy to help.') + ' What first name should I use?';
}
