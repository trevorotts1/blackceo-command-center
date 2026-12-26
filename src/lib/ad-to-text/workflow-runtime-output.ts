/**
 * Pure, read-only validation for the saved GHL workflow's guard reply-to-claim
 * branch. The guard reply is the only thing that may make a sender eligible
 * for assignment; this module proves the branch is exact and extracts the
 * trigger's message and conversation identities without guessing.
 *
 * It never sends, writes or changes ownership/DND/suppression state. Callers
 * must keep the existing inbound permission checks and claim transaction in
 * src/lib/ad-to-text/events.ts authoritative.
 */

export type ClaimExpectation = Readonly<{
  campaignId: string;
  revision: number;
  decisionField: string;
  responseCampaignField: string;
  responseRevisionField: string;
  claimedBranch?: string;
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

/**
 * Prove the claimed branch compares exactly: decision == claimed,
 * campaignId == expected.campaignId, revision == expected.revision.
 * Any missing, duplicated, order-breaking, OR-joined or extra condition fails
 * closed. The if_else action, its attributes, or a direct branch are accepted.
 */
export function validateClaimedBranch(ifElse: unknown, expected: ClaimExpectation): BranchCheck {
  const problem = expectationProblem(expected);
  if (problem) return {ok: false, reason: problem};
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
  if (conditions.length !== 3) {
    return {ok: false, reason: 'claimed branch must contain exactly the decision, campaign and revision comparisons'};
  }
  const allowed = new Set([expected.decisionField, expected.responseCampaignField, expected.responseRevisionField]);
  const byField = new Map<string, Record<string, unknown>>();
  for (const condition of conditions) {
    if (hasUnresolvedExpression(condition.conditionValue)) {
      return {ok: false, reason: 'claimed branch contains an unresolved expression'};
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
