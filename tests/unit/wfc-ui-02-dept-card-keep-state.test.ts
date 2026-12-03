import test from 'node:test';
import assert from 'node:assert/strict';
import {
  summarizeKeptSpecialties,
  type DeptSpecialty,
} from '../../src/components/interview/DeptCard';

function specialty(id: string, kept: boolean, hidden?: boolean): DeptSpecialty {
  return { id, name: id, kept, ...(hidden === undefined ? {} : { hidden }) };
}

test('no specialties has no keep state', () => {
  assert.deepEqual(summarizeKeptSpecialties(undefined), { state: null, kept: 0, total: 0 });
  assert.deepEqual(summarizeKeptSpecialties(null), { state: null, kept: 0, total: 0 });
  assert.deepEqual(summarizeKeptSpecialties([]), { state: null, kept: 0, total: 0 });
});

test('every specialty kept is the all state', () => {
  assert.deepEqual(summarizeKeptSpecialties([specialty('a', true), specialty('b', true)]), {
    state: 'all',
    kept: 2,
    total: 2,
  });
});

test('a mix of kept and removed is the some state', () => {
  assert.deepEqual(
    summarizeKeptSpecialties([specialty('a', true), specialty('b', false), specialty('c', true)]),
    { state: 'some', kept: 2, total: 3 },
  );
});

test('no specialty kept is the none state', () => {
  assert.deepEqual(summarizeKeptSpecialties([specialty('a', false), specialty('b', false)]), {
    state: 'none',
    kept: 0,
    total: 2,
  });
});

test('hide is visibility only: a hidden specialty never becomes a decline', () => {
  assert.deepEqual(
    summarizeKeptSpecialties([specialty('a', true, true), specialty('b', true)]),
    { state: 'all', kept: 2, total: 2 },
  );
});

test('hide never rescues a removed specialty either', () => {
  assert.deepEqual(
    summarizeKeptSpecialties([specialty('a', true), specialty('b', false, true)]),
    { state: 'some', kept: 1, total: 2 },
  );
});
