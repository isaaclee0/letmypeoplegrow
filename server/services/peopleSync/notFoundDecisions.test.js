'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateNotFoundDecisions } = require('./notFoundDecisions');

const notFound = (individualId) => ({
  id: `unmatchedLocalRegulars:${individualId}`, individualId, group: 'not_in_pco', externalPersonId: null,
});
const offList = (individualId, externalPersonId) => ({
  id: `unmatchedLocalRegulars:${individualId}`, individualId, group: 'in_pco_off_list', externalPersonId,
});
const plan = (rows, identities = {}) => ({ unmatchedLocalRegulars: rows, reviewContext: { version: 2, identities } });
const directory = (...ids) => ({ directoryExternalIds: new Set(ids), linkedExternalIds: new Set() });

test('rejects missing decisions', () => {
  const signed = plan([offList(1, 'nora'), notFound(2)]);
  assert.throws(
    () => validateNotFoundDecisions(signed, { notFoundDecisions: { 1: { action: 'archive' } } }, directory()),
    (error) => error.code === 'SYNC_NOT_FOUND_UNDECIDED' && /needs a decision/i.test(error.message) &&
      JSON.stringify(error.individualIds) === '[2]'
  );
  assert.throws(() => validateNotFoundDecisions(signed, {}, directory()), { code: 'SYNC_NOT_FOUND_UNDECIDED' });
  assert.throws(
    () => validateNotFoundDecisions(signed, { notFoundDecisions: { 1: { action: 'archive' }, 2: { action: 'later' } } }, directory()),
    /unsupported/i
  );
});

test('rejects link for in_pco_off_list rows', () => {
  const signed = plan([offList(1, 'nora')]);
  assert.throws(
    () => validateNotFoundDecisions(signed, { notFoundDecisions: { 1: { action: 'link', externalPersonId: 'nora' } } }, directory('nora')),
    /add them to a list/i
  );
});

test('rejects linking one PCO person twice', () => {
  const signed = plan([notFound(1), notFound(2)]);
  const twice = { notFoundDecisions: {
    1: { action: 'link', externalPersonId: 'p1' }, 2: { action: 'link', externalPersonId: 'p1' },
  } };
  assert.throws(() => validateNotFoundDecisions(signed, twice, directory('p1')), /chosen more than once/i);

  const once = { notFoundDecisions: { 1: { action: 'link', externalPersonId: 'p1' }, 2: { action: 'archive' } } };
  assert.throws(
    () => validateNotFoundDecisions(signed, once, { ...directory('p1'), linkedExternalIds: new Set(['p1']) }),
    /already linked/i
  );
  assert.throws(
    () => validateNotFoundDecisions(signed, once, { ...directory('p1'), claimedExternalIds: new Set(['p1']) }),
    /already linked/i
  );
  assert.throws(() => validateNotFoundDecisions(signed, once, directory('other')), /not in the Planning Center directory/i);
});

test('accepts one decision per row', () => {
  const signed = plan([offList(1, 'nora'), notFound(2), notFound(3), notFound(4)]);
  const accepted = validateNotFoundDecisions(signed, { notFoundDecisions: {
    1: { action: 'keep_visitor' },
    2: { action: 'link', externalPersonId: 'gus' },
    3: { action: 'archive' },
    4: { action: 'keep_visitor' },
  } }, directory('gus'));
  assert.deepEqual([...accepted], [
    [1, { action: 'keep_visitor' }],
    [2, { action: 'link', externalPersonId: 'gus' }],
    [3, { action: 'archive' }],
    [4, { action: 'keep_visitor' }],
  ]);
  // An empty not-found list needs no decisions (the one-click confirmation).
  assert.equal(validateNotFoundDecisions(plan([]), {}, directory()).size, 0);
});

test('rejects a decision for a person outside the signed rows (stale review)', () => {
  const signed = plan([notFound(2)]);
  assert.throws(
    () => validateNotFoundDecisions(signed, { notFoundDecisions: { 2: { action: 'archive' }, 9: { action: 'archive' } } }, directory()),
    /not in this review/i
  );
  assert.throws(
    () => validateNotFoundDecisions(signed, { notFoundDecisions: { '02': { action: 'archive' } } }, directory()),
    /not in this review/i
  );
});

test('a row linked by an identity decision in the same review needs no not-found decision', () => {
  const signed = plan([notFound(2), notFound(3)]);
  const context = { ...directory(), claimedIndividualIds: new Set([2]) };
  assert.deepEqual([...validateNotFoundDecisions(signed, { notFoundDecisions: { 3: { action: 'archive' } } }, context)], [
    [3, { action: 'archive' }],
  ]);
  assert.throws(
    () => validateNotFoundDecisions(signed, { notFoundDecisions: { 2: { action: 'archive' }, 3: { action: 'archive' } } }, context),
    /already linked by a match decision/i
  );
});

test('rejects malformed decisions and extra fields', () => {
  const signed = plan([notFound(2)]);
  for (const decision of [
    null, 'archive', { action: 'archive', externalPersonId: 'x' }, { action: 'link' }, { action: 'link', externalPersonId: '' },
    { action: 'keep_visitor', extra: true },
  ]) {
    assert.throws(() => validateNotFoundDecisions(signed, { notFoundDecisions: { 2: decision } }, directory('x')), Error);
  }
  assert.throws(() => validateNotFoundDecisions(signed, { notFoundDecisions: [] }, directory()), /must be an object/i);
});
