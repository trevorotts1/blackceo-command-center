import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasPilotContactEmailCondition,
  validateClaimedBranch,
  type ClaimExpectation,
  type Guard4PilotContext
} from '../../src/lib/ad-to-text/workflow-runtime-output';
import {guard4PilotAuthority, validateWorkflowRuntimeDraft} from '../../src/lib/ad-to-text/workflow-approval';
import {requirePilotContact} from '../../src/lib/ad-to-text/events';

const LOCATION = 'synthetic-location';
const CONTACT = 'synthetic-pilot-contact';
const EMAIL = 'approved-contact@example.test';

type Condition = {conditionType: string; conditionSubType: string; conditionOperator: string; conditionValue: unknown};

function condition(field: string, value: unknown): Condition {
  return {conditionType: 'custom_webhook', conditionSubType: field, conditionOperator: '==', conditionValue: value};
}

function baseConditions(): Condition[] {
  return [
    condition('1.response.decision', 'claimed'),
    condition('1.response.campaignId', 'campaign-one'),
    condition('1.response.revision', '4')
  ];
}

function emailCondition(value: unknown = EMAIL): Condition {
  return {conditionType: 'contact_detail', conditionSubType: 'email', conditionOperator: '==', conditionValue: value};
}

function pilotContext(over: Partial<Guard4PilotContext> = {}): Guard4PilotContext {
  return {
    pilotOnly: true, pilotContactIds: [CONTACT],
    emailEvidence: {source: 'authenticated-crm-get', authenticated: true, locationId: LOCATION, contactId: CONTACT,
      email: EMAIL, observedAtMs: 1700000000000, evidenceRef: 'crm-contact-v4-get:synthetic'},
    ...over
  };
}

function expected(over: Partial<ClaimExpectation> = {}): ClaimExpectation {
  return {campaignId: 'campaign-one', revision: 4, decisionField: '1.response.decision',
    responseCampaignField: '1.response.campaignId', responseRevisionField: '1.response.revision',
    locationId: LOCATION, ...over};
}

function ifElse(conditions: Condition[] = [...baseConditions(), emailCondition()]): Record<string, unknown> {
  return {operator: 'and', branches: [{name: 'claimed', segments: [{operator: 'and', conditions}]}]};
}

function intent(conditions: Condition[] = [...baseConditions(), emailCondition()]): any {
  return {scope: {campaignId: 'campaign-one', revision: 4, locationId: LOCATION}, draft: {templates: [
    {type: 'if_else', attributes: ifElse(conditions)},
    {type: 'custom_webhook', attributes: {webhookResponse: {status: 200, data: {decision: 'claimed',
      campaignId: 'campaign-one', revision: '4', code: 'TEST-CODE', variant: 'U'}}}}
  ]}};
}

test('GUARD4 admits exactly the four-condition branch only with valid pilot context', () => {
  assert.equal(validateClaimedBranch(ifElse(), expected()).ok, false, 'base path still refuses the 4th condition');
  assert.equal(validateWorkflowRuntimeDraft(intent()).ok, false, 'no pilot context means no email condition');
  assert.equal(validateClaimedBranch(ifElse(), expected({pilot: pilotContext()})).ok, true);
  assert.equal(validateWorkflowRuntimeDraft(intent(), pilotContext()).ok, true);
  assert.equal(validateClaimedBranch(ifElse(baseConditions()), expected({pilot: pilotContext()})).ok, false,
    'pilot mode with only the three base conditions is not the four-condition path');
});

test('GUARD4 requires every scoped pilot fact and independent authenticated email provenance', () => {
  const valid = pilotContext();
  const cases: Guard4PilotContext[] = [
    {...valid, pilotOnly: false as unknown as true},
    {...valid, pilotContactIds: [CONTACT, 'second-contact']},
    {...valid, pilotContactIds: []},
    {...valid, emailEvidence: {...valid.emailEvidence, locationId: 'other-location'}},
    {...valid, emailEvidence: {...valid.emailEvidence, contactId: 'other-contact'}},
    {...valid, emailEvidence: {...valid.emailEvidence, source: 'untrusted-callback' as 'authenticated-crm-get'}},
    {...valid, emailEvidence: {...valid.emailEvidence, authenticated: false as unknown as true}},
    {...valid, emailEvidence: {...valid.emailEvidence, email: ''}},
    {...valid, emailEvidence: {...valid.emailEvidence, email: '{{contact.email}}'}},
    {...valid, emailEvidence: {...valid.emailEvidence, observedAtMs: 0}},
    {...valid, emailEvidence: {...valid.emailEvidence, evidenceRef: ''}}
  ];
  for (const pilot of cases) {
    assert.equal(validateClaimedBranch(ifElse(), expected({pilot})).ok, false, JSON.stringify(pilot));
  }
  const noLocation = expected({pilot: valid});
  delete (noLocation as any).locationId;
  assert.equal(validateClaimedBranch(ifElse(), noLocation).ok, false);
});

test('GUARD4 refuses extra, duplicated, OR-joined, wrong-operator or wrong-type email conditions', () => {
  const valid = pilotContext();
  const base = baseConditions();
  const extra = emailCondition();
  for (const conditions of [
    [...base, emailCondition(), condition('1.response.extra', 'x')],
    [...base, emailCondition(), emailCondition()],
    [...base, emailCondition(), emailCondition('other@example.test')],
    [...base, {...emailCondition(), conditionOperator: '!='}],
    [...base, {...emailCondition(), conditionSubType: 'phone'}],
    [...base, {...emailCondition(), conditionType: 'custom_webhook'}],
    [...base, emailCondition('other@example.test')],
    [...base]
  ]) {
    assert.equal(validateClaimedBranch(ifElse(conditions), expected({pilot: valid})).ok, false, JSON.stringify(conditions));
  }
  const orBranch = ifElse();
  ((orBranch.branches as any)[0].segments[0]).operator = 'or';
  assert.equal(validateClaimedBranch(orBranch, expected({pilot: valid})).ok, false);
  assert.equal(validateClaimedBranch({operator: 'or', branches: ifElse().branches as unknown[]}, expected({pilot: valid})).ok, false);
});

test('hasPilotContactEmailCondition only recognizes the exact contact_detail/email/== relation', () => {
  assert.equal(hasPilotContactEmailCondition(ifElse()), true);
  assert.equal(hasPilotContactEmailCondition(ifElse(baseConditions())), false);
  assert.equal(hasPilotContactEmailCondition(ifElse([...baseConditions(), {...emailCondition(), conditionOperator: '!='}])), false);
});

test('guard4PilotAuthority reads the exact email with the authenticated CRM contact GET and never guesses', async () => {
  const oldToken = process.env.GOHIGHLEVEL_API_KEY;
  process.env.GOHIGHLEVEL_API_KEY = 'synthetic-test-token';
  try {
    let calls = 0;
    const fetcher = async (url: string, init: RequestInit) => {
      calls++;
      assert.equal(url, 'https://services.leadconnectorhq.com/contacts/' + CONTACT);
      assert.equal(init.method, 'GET');
      assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer synthetic-test-token');
      assert.equal((init.headers as Record<string, string>).Version, 'v4');
      return new Response(JSON.stringify({contact: {id: CONTACT, locationId: LOCATION, email: EMAIL}}), {status: 200});
    };
    const p: any = {pilotOnly: true, pilotContactIds: [CONTACT], locationId: LOCATION};
    const authority = await guard4PilotAuthority(p, intent(), fetcher);
    assert.ok(authority);
    if (authority) assert.equal(validateWorkflowRuntimeDraft(intent(), authority).ok, true);
    assert.equal(calls, 1);

    const wrongLocation = async () => new Response(JSON.stringify({contact: {id: CONTACT, locationId: 'other', email: EMAIL}}), {status: 200});
    assert.equal(await guard4PilotAuthority(p, intent(), wrongLocation), undefined);
    const wrongContact = async () => new Response(JSON.stringify({contact: {id: 'other-contact', locationId: LOCATION, email: EMAIL}}), {status: 200});
    assert.equal(await guard4PilotAuthority(p, intent(), wrongContact), undefined);
    const wrongShape = async () => new Response(JSON.stringify({contact: {id: CONTACT, locationId: LOCATION}}), {status: 200});
    assert.equal(await guard4PilotAuthority(p, intent(), wrongShape), undefined);
    const otherEmail = async () => new Response(JSON.stringify({contact: {id: CONTACT, locationId: LOCATION, email: 'other@example.test'}}), {status: 200});
    const otherAuthority = await guard4PilotAuthority(p, intent(), otherEmail);
    assert.ok(otherAuthority);
    if (otherAuthority) assert.equal(validateWorkflowRuntimeDraft(intent(), otherAuthority).ok, false);
    let baseCalls = 0;
    const noFetch = async () => { baseCalls++; return new Response('{}', {status: 200}); };
    assert.equal(await guard4PilotAuthority(p, intent(baseConditions()), noFetch), undefined);
    assert.equal(baseCalls, 0, 'base three-condition path must not perform a CRM email read');
    const multi: any = {...p, pilotContactIds: [CONTACT, 'second-contact']};
    assert.equal(await guard4PilotAuthority(multi, intent(), noFetch), undefined);
    assert.equal(baseCalls, 0);
  } finally {
    if (oldToken === undefined) delete process.env.GOHIGHLEVEL_API_KEY;
    else process.env.GOHIGHLEVEL_API_KEY = oldToken;
  }
});

test('the existing receiver pilot gate still requires the matching contact ID before execution', () => {
  const p: any = {pilotOnly: true, pilotContactIds: [CONTACT], locationId: LOCATION};
  assert.doesNotThrow(() => requirePilotContact(p, {pilot: true, contactId: CONTACT}));
  assert.throws(() => requirePilotContact(p, {pilot: true, contactId: 'other-contact'}));
});
