import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractTriggerIdentity,
  hasUnresolvedExpression,
  validateClaimedBranch,
  validateSavedActionOutput,
  validateWorkflowRuntimeOutput,
  type ClaimExpectation,
  type WorkflowRuntimeOutputInput
} from '../../src/lib/ad-to-text/workflow-runtime-output';

const EXPECTED: ClaimExpectation = {
  campaignId: 'campaign-one',
  revision: 4,
  decisionField: '1.response.decision',
  responseCampaignField: '1.response.campaignId',
  responseRevisionField: '1.response.revision'
};

type Condition = {
  conditionType: string;
  conditionSubType: string;
  conditionOperator: string;
  conditionValue: unknown;
};

function condition(field: string, value: unknown): Condition {
  return {conditionType: 'custom_webhook', conditionSubType: field, conditionOperator: '==', conditionValue: value};
}

function conditions(): Condition[] {
  return [
    condition(EXPECTED.decisionField, 'claimed'),
    condition(EXPECTED.responseCampaignField, EXPECTED.campaignId),
    condition(EXPECTED.responseRevisionField, String(EXPECTED.revision))
  ];
}

function ifElse(items: Condition[] = conditions()): Record<string, unknown> {
  return {operator: 'and', branches: [{name: 'claimed', segments: [{operator: 'and', conditions: items}]}]};
}

function saved(data: Record<string, unknown> = {}): Record<string, unknown> {
  return {status: 200, data: {decision: 'claimed', campaignId: EXPECTED.campaignId, revision: String(EXPECTED.revision),
    code: 'TEST-CODE', variant: 'U', ...data}};
}

function validInput(): WorkflowRuntimeOutputInput {
  return {
    expected: EXPECTED,
    ifElse: ifElse(),
    savedActionOutput: saved(),
    triggerOutput: {message: {id: 'message-1'}, conversation: {id: 'conversation-1'}}
  };
}

test('accepts the exact claimed branch and returns the extracted trigger identities', () => {
  const result = validateWorkflowRuntimeOutput(validInput());
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.decision, 'claimed');
    assert.equal(result.campaignId, 'campaign-one');
    assert.equal(result.revision, 4);
    assert.equal(result.messageId, 'message-1');
    assert.equal(result.conversationId, 'conversation-1');
  }
});

test('claim branch validation is order independent but requires exactly the three exact comparisons', () => {
  const reordered = conditions().reverse();
  assert.equal(validateClaimedBranch(ifElse(reordered), EXPECTED).ok, true);
  assert.equal(validateClaimedBranch({branches: ifElse().branches as unknown[]}, EXPECTED).ok, true);

  for (const bad of [
    conditions().slice(0, 2),
    [...conditions(), condition('contact.email', 'owner@example.test')],
    [conditions()[0], conditions()[0], conditions()[1]],
    conditions().map(c => ({...c, conditionOperator: '!='})),
    conditions().map(c => ({...c, conditionType: 'contact_detail'})),
    [condition(EXPECTED.decisionField, 'review'), conditions()[1], conditions()[2]],
    [conditions()[0], condition(EXPECTED.responseCampaignField, 'other-campaign'), conditions()[2]],
    [conditions()[0], conditions()[1], condition(EXPECTED.responseRevisionField, '5')],
    conditions().map(c => ({...c, conditionValue: '{{1.response.decision}}'}))
  ]) {
    const check = validateClaimedBranch(ifElse(bad), EXPECTED);
    assert.equal(check.ok, false, JSON.stringify(bad));
  }
});

test('claim branch refuses OR or mixed groups and invalid shape without throwing', () => {
  const or = ifElse();
  const branches = or.branches as any[];
  branches[0].segments[0].operator = 'or';
  assert.equal(validateClaimedBranch(or, EXPECTED).ok, false);
  assert.equal(validateClaimedBranch({operator: 'or', branches: (ifElse().branches) as unknown[]}, EXPECTED).ok, false);
  assert.equal(validateClaimedBranch(null, EXPECTED).ok, false);
  assert.equal(validateClaimedBranch({}, EXPECTED).ok, false);
  assert.equal(validateClaimedBranch(ifElse([condition(EXPECTED.decisionField, 'claimed')] as Condition[]), EXPECTED).ok, false);
});

test('saved action output must be a 200 reply with exact claim fields and no unresolved values', () => {
  assert.equal(validateSavedActionOutput(saved(), EXPECTED).ok, true);
  assert.equal(validateSavedActionOutput(saved({revision: EXPECTED.revision}), EXPECTED).ok, true);
  for (const bad of [
    saved({decision: 'review'}),
    saved({campaignId: 'other-campaign'}),
    saved({revision: '5'}),
    saved({code: '{{1.response.code}}'}),
    {status: 500, data: saved().data},
    {status: 200, data: null},
    null
  ]) {
    assert.equal(validateSavedActionOutput(bad, EXPECTED).ok, false);
  }
});

test('trigger identity extraction accepts flat or native nested values and rejects ambiguity', () => {
  assert.deepEqual(extractTriggerIdentity({messageId: 'm1', conversationId: 'c1'}),
    {ok: true, messageId: 'm1', conversationId: 'c1'});
  assert.deepEqual(extractTriggerIdentity({message: {id: 'm1'}, conversation: {id: 'c1'}}),
    {ok: true, messageId: 'm1', conversationId: 'c1'});
  assert.equal(extractTriggerIdentity({messageId: 'm1'}).ok, false);
  assert.equal(extractTriggerIdentity({message: {id: '{{message.id}}'}, conversation: {id: 'c1'}}).ok, false);
  assert.equal(extractTriggerIdentity({messageId: 'm1', message: {id: 'm2'}, conversationId: 'c1'}).ok, false);
  assert.equal(extractTriggerIdentity({messageId: 'm1', conversationId: ''}).ok, false);
  assert.equal(extractTriggerIdentity(null).ok, false);
});

test('unresolved expression detection is recursive and rejects blank/template placeholders', () => {
  assert.equal(hasUnresolvedExpression('claimed'), false);
  assert.equal(hasUnresolvedExpression(3), false);
  assert.equal(hasUnresolvedExpression('{{message.id}}'), true);
  assert.equal(hasUnresolvedExpression('$ATS.REVISION'), true);
  assert.equal(hasUnresolvedExpression(''), true);
  assert.equal(hasUnresolvedExpression({nested: ['ok', '{{x}}']}), true);
  assert.equal(hasUnresolvedExpression({nested: ['ok', 'done']}), false);
});

test('full validator bubbles the branch, reply and identity failures closed', () => {
  assert.equal(validateWorkflowRuntimeOutput({...validInput(), ifElse: ifElse(conditions().slice(0, 2))}).ok, false);
  assert.equal(validateWorkflowRuntimeOutput({...validInput(), savedActionOutput: saved({decision: 'review'})}).ok, false);
  assert.equal(validateWorkflowRuntimeOutput({...validInput(), triggerOutput: null}).ok, false);
  assert.equal(validateWorkflowRuntimeOutput({...validInput(), expected: {...EXPECTED, campaignId: ''}}).ok, false);
  assert.equal(validateWorkflowRuntimeOutput(null as unknown as WorkflowRuntimeOutputInput).ok, false);
});
