const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PEOPLE_SOURCE_LOCKED } = require('./authority');
const { evaluate } = require('./regularGuard');

test('evaluate allows everything when authority is none or elvanto', () => {
  assert.equal(evaluate({ active: 'none', operation: 'create-regular' }), null);
  assert.equal(evaluate({ active: 'elvanto', operation: 'create-regular' }), null);
  assert.equal(
    evaluate({ active: 'elvanto', operation: 'restore', person: { peopleType: 'regular', isLinked: true } }),
    null
  );
});

test('blocks creating regulars under planning_center', () => {
  const result = evaluate({ active: 'planning_center', operation: 'create-regular' });
  assert.equal(result.status, 403);
  assert.equal(result.body.code, PEOPLE_SOURCE_LOCKED);
});

test('blocks promoting an unlinked person', () => {
  const result = evaluate({
    active: 'planning_center',
    operation: 'promote-to-regular',
    person: { peopleType: 'local_visitor', isLinked: false },
  });
  assert.equal(result.status, 403);
  assert.equal(result.body.code, PEOPLE_SOURCE_LOCKED);
});

test('allows promotion of a linked person (the sync decides)', () => {
  assert.equal(
    evaluate({
      active: 'planning_center',
      operation: 'promote-to-regular',
      person: { peopleType: 'local_visitor', isLinked: true },
    }),
    null
  );
});

test('blocks restoring a linked person with list guidance', () => {
  const result = evaluate({
    active: 'planning_center',
    operation: 'restore',
    person: { peopleType: 'regular', isLinked: true },
  });
  assert.equal(result.status, 403);
  assert.equal(result.body.code, PEOPLE_SOURCE_LOCKED);
  assert.ok(result.body.error.includes('add them to a list in Planning Center'));
});

test('restoring an unlinked regular is blocked unless restored as a visitor', () => {
  const person = { peopleType: 'regular', isLinked: false };
  assert.equal(
    evaluate({ active: 'planning_center', operation: 'restore', person, restoreAs: 'local_visitor' }),
    null
  );
  assert.equal(
    evaluate({ active: 'planning_center', operation: 'restore', person, restoreAs: 'traveller_visitor' }),
    null
  );
  assert.equal(evaluate({ active: 'planning_center', operation: 'restore', person }).status, 403);
});

test('restoring an unlinked visitor is allowed', () => {
  assert.equal(
    evaluate({
      active: 'planning_center',
      operation: 'restore',
      person: { peopleType: 'local_visitor', isLinked: false },
    }),
    null
  );
});
