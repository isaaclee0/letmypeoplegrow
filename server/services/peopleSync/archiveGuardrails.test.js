'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { holdUnsafeArchives } = require('./archiveGuardrails');

for (const [count, regulars, healthy, enabled, expected] of [
  [6, 40, true, true, 'mass_archive'], [5, 20, true, true, null],
  [6, 60, true, true, null], [6, 100, true, true, null],
  [1, 20, false, true, 'unhealthy_source'], [1, 20, true, false, 'sync_paused'],
]) {
  test(`guard ${count} of ${regulars} linked regulars, healthy=${healthy}, enabled=${enabled}`, () => {
    const offList = Array.from({ length: count }, (_, i) => ({
      id: 'archive:' + i, individualId: i + 1, reason: 'outside_all_sync_sources', automatic: true,
    }));
    const terminal = { reason: 'provider_state_archived', automatic: true };
    const result = holdUnsafeArchives({ archive: [...offList, terminal] }, {
      activeLinkedRegularCount: regulars, allSourcesHealthy: healthy, syncEnabled: enabled,
    });
    assert.equal(result.held, expected);
    assert.equal(result.plan.archive.filter(a => a.automatic).length, expected ? 1 : count + 1);
    assert.deepEqual(result.plan.archive.at(-1), terminal);
  });
}
