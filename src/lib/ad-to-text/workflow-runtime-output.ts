/**
 * Pure, read-only validation for the saved GHL workflow's guard reply-to-claim
 * branch. The guard reply is the only thing that may make a sender eligible
 * for assignment; this module proves the branch is exact and extracts the
 * trigger's message and conversation identities without guessing.
 *
 * The optional GUARD4 pilot path admits exactly one additional contact_detail
 * email equality only for a signed location and a single pilot contact whose
 * exact email came from the independent authenticated CRM contact GET. With no
 * pilot context the original exact three-condition path is unchanged. The
 * receiver's requirePilotContact(p,b) remains the mandatory contact-ID gate.
 *
 * It never sends, writes or changes ownership/DND/suppression state. Callers
 * must keep the existing inbound permission checks and claim transaction in
 * src/lib/ad-to-text/events.ts authoritative.
 */

export type AuthenticatedPilotContactEmail = Readonly<{
  source: 'authenticated-crm-get';
  authenticated: true;
  locationId: string;
  contactId: string;
  email: string;
  observedAtMs: number;
  evidenceRef: string;
}>;

export type Guard4PilotContext = Readonly<{
  pilotOnly: true;
  pilotContactIds: readonly string[];
  emailEvidence: AuthenticatedPilotContactEmail;
}>;

export type ClaimExpectation = Readonly<{
  campaignId: string;
  revision: number;
  decisionField: string;
  responseCampaignField: string;
  responseRevisionField: string;
  claimedBranch?: string;
  /** The signed scope location, required only for the optional pilot mode. */
  locationId?: string;
  /** Optional GUARD4 pilot evidence; absent preserves the exact three-condition path. */
  pilot?: Guard4PilotContext;
}>;

export type BranchCheck =
  | {ok: true; branch: string}
  | {ok: false; reason: string};

export type IdentityCheck =
  | {ok: true; messageId: string; conversationId: string}
  | {ok: false; reason: string};

export type SavedReplyCheck =
  | {ok: true; decision: 'claimed'; campaignId: string; revision: number}
  | {ok: false; reason: string};

export type RuntimeOutputCheck =
  | {ok: true; decision: 'claimed'; campaignId: string; revision: number; messageId: string; conversationId: string}
  | {ok: false; reason: string};

export type WorkflowRuntimeOutputInput = Readonly<{
  expected: ClaimExpectation;
  ifElse: unknown;
  savedActionOutput: unknown;
  triggerOutput: unknown;
}>;

const UNRESOLVED_EXPRESSION = /\{\{|\}\}|\$\{|<%=|%>|\$ATS\.[A-Za-z0-9_]+/;
const UNRESOLVED_LITERAL = /^(?:undefined|null)$/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** True for a template placeholder or another value that cannot be trusted as data. */
export function hasUnresolvedExpression(value: unknown): boolean {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || UNRESOLVED_EXPRESSION.test(value) || UNRESOLVED_LITERAL.test(trimmed)) return true;
  }
  if (Array.isArray(value)) return value.some(hasUnresolvedExpression);
  const object = asRecord(value);
  if (object) return Object.values(object).some(hasUnresolvedExpression);
  return value === undefined || value === null;
}

function expectationProblem(expected: ClaimExpectation): string | null {
  const value = asRecord(expected);
  if (!value) return 'expected must be an object';
  if (typeof value.campaignId !== 'string' || !value.campaignId || value.campaignId !== value.campaignId.trim()) {
    return 'expected.campaignId is invalid';
  }
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) <= 0) {
    return 'expected.revision is invalid';
  }
  const fields = [value.decisionField, value.responseCampaignField, value.responseRevisionField];
  if (fields.some(field => typeof field !== 'string' || !field || field !== field.trim())) {
    return 'expected response fields are invalid';
  }
  if (new Set(fields).size !== 3) return 'expected response fields must be distinct';
  if (value.claimedBranch !== undefined && (typeof value.claimedBranch !== 'string' || !value.claimedBranch)) {
    return 'expected.claimedBranch is invalid';
  }
  if (value.locationId !== undefined && (typeof value.locationId !== 'string' || !value.locationId ||
      value.locationId !== value.locationId.trim())) {
    return 'expected.locationId is invalid';
  }
  if (value.pilot !== undefined && !asRecord(value.pilot)) return 'expected.pilot is invalid';
  return null;
}

function sameRevision(value: unknown, expected: number): boolean {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value === expected;
  if (typeof value === 'string' && (value === '0' || /^[1-9][0-9]*$/.test(value))) {
    return Number(value) === expected;
  }
  return false;
}

function responseKey(field: string): string {
  const dot = field.lastIndexOf('.');
  return dot < 0 ? field : field.slice(dot + 1);
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length < 256 &&
    value === value.trim() && !/[\x00-\x1f]/.test(value) && !hasUnresolvedExpression(value);
}

function isEmailAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length < 256 && value === value.trim() &&
    !/[\x00-\x1f\s]/.test(value) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) &&
    !hasUnresolvedExpression(value);
}

/** The optional GUARD4 pilot path is only trusted with these exact scoped facts. */
function pilotProblem(expected: ClaimExpectation): string | null {
  const value = asRecord(expected);
  const pilot = asRecord(value?.pilot);
  if (!pilot) return 'pilot evidence is invalid';
  if (pilot.pilotOnly !== true) return 'pilot mode requires pilotOnly';
  if (!Array.isArray(pilot.pilotContactIds) || pilot.pilotContactIds.length !== 1) {
    return 'pilot mode requires one pilot contact ID';
  }
  const contactId = pilot.pilotContactIds[0];
  if (!isIdentifier(contactId)) return 'pilot contact ID is invalid';
  if (typeof value?.locationId !== 'string' || !value.locationId || value.locationId !== value.locationId.trim()) {
    return 'pilot mode requires the signed location';
  }
  const evidence = asRecord(pilot.emailEvidence);
  if (!evidence) return 'pilot email evidence is invalid';
  if (evidence.source !== 'authenticated-crm-get' || evidence.authenticated !== true) {
    return 'pilot email must come from the authenticated CRM read';
  }
  if (evidence.locationId !== value.locationId) return 'pilot email evidence is for another location';
  if (evidence.contactId !== contactId) return 'pilot email evidence is for another contact';
  if (!isEmailAddress(evidence.email)) return 'pilot contact email is invalid';
  if (typeof evidence.observedAtMs !== 'number' || !Number.isSafeInteger(evidence.observedAtMs) ||
      evidence.observedAtMs <= 0) return 'pilot email observation time is invalid';
  if (typeof evidence.evidenceRef !== 'string' || !evidence.evidenceRef || evidence.evidenceRef.length > 512 ||
      evidence.evidenceRef !== evidence.evidenceRef.trim()) return 'pilot email evidence reference is invalid';
  return null;
}

/** True when a saved branch contains the optional contact_detail/email comparison. */
export function hasPilotContactEmailCondition(ifElse: unknown): boolean {
  const action = asRecord(ifElse);
  if (!action) return false;
  const attributes = asRecord(action.attributes) ?? action;
  const branches = Array.isArray(attributes.branches) ? attributes.branches : [attributes];
  for (const branchValue of branches) {
    const branch = asRecord(branchValue);
    if (!branch || !Array.isArray(branch.segments)) continue;
    for (const segmentValue of branch.segments) {
      const segment = asRecord(segmentValue);
      if (!segment || !Array.isArray(segment.conditions)) continue;
      for (const conditionValue of segment.conditions) {
        const condition = asRecord(conditionValue);
        if (condition?.conditionType === 'contact_detail' && condition.conditionSubType === 'email' &&
            condition.conditionOperator === '==') return true;
      }
    }
  }
  return false;
}

/**
 * Prove the claimed branch compares exactly: decision == claimed,
 * campaignId == expected.campaignId, revision == expected.revision.
 * With the optional GUARD4 pilot context it also requires exactly one extra
 * contact_detail/email/exact-equality condition whose value is the trusted CRM
 * contact email for the singleton pilot contact. Any missing, duplicated,
 * order-breaking, OR-joined or extra condition fails closed. The if_else
 * action, its attributes, or a direct branch are accepted.
 */
export function validateClaimedBranch(ifElse: unknown, expected: ClaimExpectation): BranchCheck {
  const problem = expectationProblem(expected);
  if (problem) return {ok: false, reason: problem};
  const pilot = expected.pilot;
  if (pilot) {
    const pilotIssue = pilotProblem(expected);
    if (pilotIssue) return {ok: false, reason: pilotIssue};
  }
  const action = asRecord(ifElse);
  if (!action) return {ok: false, reason: 'claimed branch is invalid'};
  const attributes = asRecord(action.attributes) ?? action;
  if (attributes.operator !== undefined && attributes.operator !== 'and') {
    return {ok: false, reason: 'claimed branch must be an AND group'};
  }
  const candidates = Array.isArray(attributes.branches)
    ? attributes.branches
    : Array.isArray(attributes.segments) ? [attributes] : null;
  if (!candidates) return {ok: false, reason: 'claimed branch list is missing'};
  const branchName = expected.claimedBranch ?? 'claimed';
  const matches = candidates.filter(candidate => asRecord(candidate)?.name === branchName);
  if (matches.length !== 1) return {ok: false, reason: 'claimed branch must exist exactly once'};
  const branch = asRecord(matches[0])!;
  if (!Array.isArray(branch.segments) || branch.segments.length === 0) {
    return {ok: false, reason: 'claimed branch has no condition segment'};
  }
  const conditions: Record<string, unknown>[] = [];
  for (const segmentValue of branch.segments) {
    const segment = asRecord(segmentValue);
    if (!segment) return {ok: false, reason: 'claimed branch segment is invalid'};
    if (segment.operator !== 'and') return {ok: false, reason: 'claimed branch segment must be an AND group'};
    if (!Array.isArray(segment.conditions) || segment.conditions.length === 0) {
      return {ok: false, reason: 'claimed branch segment has no conditions'};
    }
    for (const conditionValue of segment.conditions) {
      const condition = asRecord(conditionValue);
      if (!condition) return {ok: false, reason: 'claimed branch condition is invalid'};
      conditions.push(condition);
    }
  }
  if (conditions.length !== (pilot ? 4 : 3)) {
    return {ok: false, reason: pilot
      ? 'pilot claimed branch must contain exactly the decision, campaign, revision and pilot email comparisons'
      : 'claimed branch must contain exactly the decision, campaign and revision comparisons'};
  }
  const allowed = new Set([expected.decisionField, expected.responseCampaignField, expected.responseRevisionField]);
  const byField = new Map<string, Record<string, unknown>>();
  let pilotEmail: Record<string, unknown> | undefined;
  for (const condition of conditions) {
    if (hasUnresolvedExpression(condition.conditionValue)) {
      return {ok: false, reason: 'claimed branch contains an unresolved expression'};
    }
    if (condition.conditionType === 'contact_detail' && pilot) {
      if (pilotEmail) return {ok: false, reason: 'claimed branch contains a duplicate pilot email comparison'};
      if (condition.conditionSubType !== 'email') {
        return {ok: false, reason: 'pilot contact_detail condition must be the exact email equality'};
      }
      if (condition.conditionOperator !== '==') {
        return {ok: false, reason: 'pilot email comparison must be exact equality'};
      }
      if (condition.conditionValue !== pilot.emailEvidence.email) {
        return {ok: false, reason: 'pilot email does not match the authenticated CRM contact email'};
      }
      pilotEmail = condition;
      continue;
    }
    if (condition.conditionType !== 'custom_webhook') {
      return {ok: false, reason: 'claimed branch contains a non-guard condition'};
    }
    if (condition.conditionOperator !== '==') {
      return {ok: false, reason: 'claimed branch comparison must be exact equality'};
    }
    const field = condition.conditionSubType;
    if (typeof field !== 'string' || !field || !allowed.has(field)) {
      return {ok: false, reason: 'claimed branch contains an unexpected response field'};
    }
    if (byField.has(field)) return {ok: false, reason: 'claimed branch contains a duplicate comparison'};
    byField.set(field, condition);
  }
  if (pilot && !pilotEmail) {
    return {ok: false, reason: 'pilot claimed branch lacks the exact pilot contact email comparison'};
  }
  const decision = byField.get(expected.decisionField);
  const campaign = byField.get(expected.responseCampaignField);
  const revision = byField.get(expected.responseRevisionField);
  if (!decision || !campaign || !revision) {
    return {ok: false, reason: 'claimed branch lacks a required decision, campaign or revision comparison'};
  }
  if (decision.conditionValue !== 'claimed') {
    return {ok: false, reason: 'claimed branch decision is not exactly claimed'};
  }
  if (campaign.conditionValue !== expected.campaignId) {
    return {ok: false, reason: 'claimed branch campaign does not match the expected campaign'};
  }
  if (!sameRevision(revision.conditionValue, expected.revision)) {
    return {ok: false, reason: 'claimed branch revision does not match the expected revision'};
  }
  return {ok: true, branch: branchName};
}

function pathValue(root: unknown, keys: readonly string[]): {found: boolean; value: unknown} {
  let current: unknown = root;
  for (const key of keys) {
    const object = asRecord(current);
    if (!object || !Object.prototype.hasOwnProperty.call(object, key)) return {found: false, value: undefined};
    current = object[key];
  }
  return {found: true, value: current};
}

function collectIdentity(root: unknown, paths: readonly (readonly string[])[]): {ok: true; id: string} | {ok: false; reason: string} {
  const found: string[] = [];
  for (const path of paths) {
    const result = pathValue(root, path);
    if (!result.found) continue;
    if (!isIdentifier(result.value)) return {ok: false, reason: path.join('.') + ' is missing or unresolved'};
    found.push(result.value);
  }
  if (found.length === 0) return {ok: false, reason: 'trigger output is missing ' + paths[0].join('.')};
  if (new Set(found).size !== 1) return {ok: false, reason: 'trigger output has conflicting identity values'};
  return {ok: true, id: found[0]};
}

/**
 * Extract messageId and conversationId from an observed trigger output.
 * The native template paths are message.id and conversation.id; the flat
 * receiver names are also accepted. Missing, malformed, template-valued or
 * conflicting candidates fail closed instead of guessing.
 */
export function extractTriggerIdentity(triggerOutput: unknown): IdentityCheck {
  if (!asRecord(triggerOutput)) return {ok: false, reason: 'trigger output is invalid'};
  const message = collectIdentity(triggerOutput, [
    ['messageId'], ['message', 'id'], ['message', 'messageId']
  ]);
  if (!message.ok) return message;
  const conversation = collectIdentity(triggerOutput, [
    ['conversationId'], ['conversation', 'id'], ['message', 'conversationId']
  ]);
  if (!conversation.ok) return conversation;
  return {ok: true, messageId: message.id, conversationId: conversation.id};
}

/**
 * Validate the saved webhook action's response output. The response status must
 * be 200, every string in the response data must be a real value (no unresolved
 * template), and the claimed decision/campaign/revision must equal the expected
 * claim. The response fields are the final path components of the guard's
 * decisionField, responseCampaignField and responseRevisionField.
 */
export function validateSavedActionOutput(savedActionOutput: unknown, expected: ClaimExpectation): SavedReplyCheck {
  const problem = expectationProblem(expected);
  if (problem) return {ok: false, reason: problem};
  const wrapper = asRecord(savedActionOutput);
  if (!wrapper) return {ok: false, reason: 'saved action output is invalid'};
  if (wrapper.status !== 200) return {ok: false, reason: 'saved action output status must be 200'};
  const data = asRecord(wrapper.data);
  if (!data) return {ok: false, reason: 'saved action output data is missing'};
  if (hasUnresolvedExpression(data)) return {ok: false, reason: 'saved action output contains an unresolved expression'};
  const decisionKey = responseKey(expected.decisionField);
  const campaignKey = responseKey(expected.responseCampaignField);
  const revisionKey = responseKey(expected.responseRevisionField);
  if (data[decisionKey] !== 'claimed') return {ok: false, reason: 'saved action output decision is not exactly claimed'};
  if (data[campaignKey] !== expected.campaignId) return {ok: false, reason: 'saved action output campaign does not match'};
  if (!sameRevision(data[revisionKey], expected.revision)) {
    return {ok: false, reason: 'saved action output revision does not match'};
  }
  return {ok: true, decision: 'claimed', campaignId: expected.campaignId, revision: expected.revision};
}

/** Compose the complete pure check: branch + saved reply + trigger identity. */
export function validateWorkflowRuntimeOutput(input: WorkflowRuntimeOutputInput): RuntimeOutputCheck {
  const value = asRecord(input);
  if (!value) return {ok: false, reason: 'workflow runtime output input is invalid'};
  const expected = value.expected as ClaimExpectation;
  const branch = validateClaimedBranch(value.ifElse, expected);
  if (!branch.ok) return branch;
  const reply = validateSavedActionOutput(value.savedActionOutput, expected);
  if (!reply.ok) return reply;
  const identity = extractTriggerIdentity(value.triggerOutput);
  if (!identity.ok) return identity;
  return {
    ok: true, decision: reply.decision, campaignId: reply.campaignId, revision: reply.revision,
    messageId: identity.messageId, conversationId: identity.conversationId
  };
}
