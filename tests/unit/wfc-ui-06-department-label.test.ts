/**
 * UI-06 — Department label next to specialty (MissionQueue card).
 *
 * Asserts the REAL exported helper from MissionQueue.tsx resolves a task's
 * specialty identity to its one home department through CC-01's resolver
 * (`departmentOf` + the ten-department map). Unknown identities stay `custom`
 * and render no department label.
 *
 * Run: node --import tsx --import ./tests/setup/no-owner-telegram.ts --test tests/unit/wfc-ui-06-department-label.test.ts
 */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';

describe('UI-06 — department label for a specialty identity', () => {
  let departmentLabelOf: (identity: string | null | undefined) => string | null;

  before(async () => {
    // Same unwrap as u038: under `node --import tsx --test` the namespace's
    // only key can be `default`.
    const ns = (await import('../../src/components/MissionQueue')) as Record<string, unknown>;
    const mq = (ns.default ?? ns) as Record<string, unknown>;
    departmentLabelOf = mq.departmentLabelOf as typeof departmentLabelOf;
    assert.equal(
      typeof departmentLabelOf,
      'function',
      'MissionQueue must export departmentLabelOf so this test asserts the real implementation',
    );
  });

  it('resolves one specialty from each of the ten departments', () => {
    const cases: Array<[string, string]> = [
      ['research', 'Leadership & Planning'],
      ['marketing', 'Marketing & Growth'],
      ['sales', 'Sales & Partnerships'],
      ['graphics', 'Creative & Media'],
      ['web-development', 'Technology & Automation'],
      ['customer-support', 'Customer Success'],
      ['scheduling-dispatch', 'Operations & Delivery'],
      ['billing-finance', 'Finance & Legal'],
      ['openclaw-maintenance', 'Quality & Reliability'],
      ['personal-assistant', 'Personal Assistance'],
    ];
    for (const [identity, label] of cases) {
      assert.equal(departmentLabelOf(identity), label, `${identity} -> ${label}`);
    }
  });

  it('applies the canonical aliases before lookup', () => {
    assert.equal(departmentLabelOf('video-production'), 'Creative & Media');
    assert.equal(departmentLabelOf('audio-production'), 'Creative & Media');
    assert.equal(departmentLabelOf('billing'), 'Finance & Legal');
    assert.equal(departmentLabelOf('legal-compliance'), 'Finance & Legal');
    assert.equal(departmentLabelOf('ceo-com'), 'Leadership & Planning');
    assert.equal(departmentLabelOf('support'), 'Customer Success');
    assert.equal(departmentLabelOf('paid-ads'), 'Marketing & Growth');
  });

  it('keeps a client-created identity custom, with no department label', () => {
    assert.equal(departmentLabelOf('my-client-invented-team'), null);
    assert.equal(departmentLabelOf('my-custom-dept'), null);
  });

  it('returns null for empty input', () => {
    assert.equal(departmentLabelOf(null), null);
    assert.equal(departmentLabelOf(undefined), null);
    assert.equal(departmentLabelOf(''), null);
  });

  it('every department label is non-empty and distinct', () => {
    const labels = [
      'research',
      'marketing',
      'sales',
      'graphics',
      'web-development',
      'customer-support',
      'scheduling-dispatch',
      'billing-finance',
      'openclaw-maintenance',
      'personal-assistant',
    ].map((identity) => departmentLabelOf(identity));
    assert.equal(new Set(labels).size, 10, 'ten distinct department labels');
    for (const label of labels) {
      assert.ok(label && label.length > 0, 'label must be non-empty');
    }
  });
});
