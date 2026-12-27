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


export function questionAt(step: number, goal: string) {
  const question = steps[step];
  if (step !== goalsAt || goal === 'book') return question;
  const alternate = source.alternateDestination[goal === 'qualify' ? 0 : 1];
  return {
    ...question, ...alternate,
    title: goal === 'close' ? 'How should your AI help someone buy?' : alternate.title,
    help: goal === 'close' ? 'Enter the approved price, terms, checkout and event that confirms a sale.' : alternate.help,
    example: goal === 'qualify' ? 'Do you manage a business with at least two employees?' : 'Recommend a starter package and offer a quote.',
  };
}

const goalFields: Record<string, string[]> = {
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

export function issueAt(step: number, answers: Answers, session: Session): string | undefined {
  const has = (...keys: string[]) => keys.every(key => Boolean(answers[key]?.trim()));
  switch (step) {
    case 0: return has('offer', 'facts') ? undefined : 'Enter your offer and the approved facts it includes.';
    case 1: return has('audience') ? undefined : 'Describe your audience.';
    case 2: return goalNames[answers.goal] ? undefined : 'Choose a campaign goal.';
    case 3: return session.lines.includes(answers.line) ? undefined : 'Choose a connected business texting line.';
    case 4: return has('draft') ? undefined : 'Write the message the customer sees.';
    case 5: return has('reply') ? undefined : 'Enter your AI’s first reply.';
    case 6: return has('voice') && ((answers.voice || '').toLowerCase() !== 'custom' || has('custom')) ? undefined : 'Choose a voice and describe it if custom.';
    case 7: return has('objection') ? undefined : 'Choose an approach to hesitation.';
    case 8: {
      if (answers.goal === 'book' && /^[+-]/.test(answers.timeZone?.trim() || '')) return 'Use a region and city for appointments, such as America/New_York.';
      if (!has('owner', 'backupOwner', 'timeZone')) return 'Enter a time zone and name both people who can take over.';
      const requiredGoalFields = (goalFields[answers.goal] || []).filter(key => !['qualifyPositiveValues', 'qualifyDisqualifyingValues'].includes(key));
      if (!has(...requiredGoalFields)) return 'Complete the fields for your conversation goal.';
      if (answers.goal === 'qualify') {
        const lines = (answers.qualifyPositiveValues || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        if (!lines.length) return 'Enter at least one exact CRM value that qualifies, one per line.';
        if (lines.some(line => /^\*+$/.test(line))) return 'Enter exact CRM values, one per line. A wildcard cannot count every answer.';
        const disqualified = (answers.qualifyDisqualifyingValues || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        if (disqualified.some(line => /^\*+$/.test(line))) return 'Enter exact disqualifying values, one per line, or leave blank. A wildcard is not allowed.';
      }
      if (answers.goal === 'book' && (!session.calendars.some(calendar => calendar.id === answers.calendarId) || !safeLink(answers.bookingLink))) return 'Choose a connected calendar and enter its HTTPS booking link.';
      if (['guide', 'close'].includes(answers.goal) && !safeLink(answers.destination)) return 'Enter an approved HTTPS destination.';
      return;
    }
    case 9: {
      if (!/^(10|[1-9]|custom)$/.test(answers.style || '')) return 'Choose a page design.';
      if (['3', '6', 'custom'].includes(answers.style) && !has('assetId')) return 'Add an approved image for this design.';
      if (answers.style === 'custom') {
        if (Object.entries(customLimits).some(([key, limit]) => (answers[key]?.trim().length || 0) > limit)) return 'Shorten the custom headline or supporting copy.';
        if (customOptions.some(({ key, values }) => answers[key] && !values.some(([value]) => value === answers[key]))) return 'Choose the available custom layout settings.';
        if (Object.keys(customColors).some(key => answers[key] && !/^#[a-f0-9]{6}$/.test(answers[key]))) return 'Choose valid page and button colors.';
      }
      if (answers.style === '8' && (!has('quote', 'attribution') || answers.quoteRights !== 'confirmed')) return 'Enter the quote and attribution and confirm you have permission to publish both.';
      return;
    }
    default: return has('domain', 'path', 'founder') ? undefined : 'Enter the domain, page path and spokesperson.';
  }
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
