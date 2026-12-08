'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const { createPlanningCenterPeopleSyncRouter } = require('./planningCenterPeopleSync');
const { OrchestratorError } = require('../../services/peopleSync/orchestrator');

const ADMIN = { id: 9, church_id: 'pcoch1', role: 'admin' };

async function requestJson(url, { method = 'GET', body } = {}) {
  const response = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const responseBody = response.headers.get('content-type')?.includes('application/json')
    ? await response.json()
    : await response.text();
  return { status: response.status, body: responseBody };
}

async function withServer(deps, fn, user = ADMIN) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = user; next(); });
  app.use(createPlanningCenterPeopleSyncRouter(deps));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('POST correction preview delegates the signed correction request in church scope', async () => {
  const calls = [];
  await withServer({
    previewLinkCorrections: async (args) => {
      calls.push(args);
      return { reviewToken: 'corrected-review', decisionContractVersion: 2, summary: {}, plan: {}, snapshot: {} };
    },
  }, async (base) => {
    const response = await requestJson(`${base}/sync-batches/12/preview-link-corrections`, {
      method: 'POST',
      body: {
        baseReviewToken: 'base-review',
        linkCorrections: {
          'ext-a': { outcome: 'relink', fromIndividualId: 10, individualId: 11 },
          'ext-b': { outcome: 'relink', fromIndividualId: 11, individualId: 10 },
        },
      },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.reviewToken, 'corrected-review');
  });
  assert.deepEqual(calls, [{
    churchId: ADMIN.church_id,
    provider: 'planning_center',
    batchId: 12,
    baseReviewToken: 'base-review',
    linkCorrections: {
      'ext-a': { outcome: 'relink', fromIndividualId: 10, individualId: 11 },
      'ext-b': { outcome: 'relink', fromIndividualId: 11, individualId: 10 },
    },
  }]);
});

test('POST household preview uses authenticated church scope and returns the signed preview', async () => {
  const choices = { card: { destination: { kind: 'existing', familyId: 20 }, displayName: 'Local family' } };
  await withServer({ previewHouseholdChoices: async (input) => {
    assert.deepEqual(input, { churchId: ADMIN.church_id, provider: 'planning_center', batchId: 12,
      baseReviewToken: 'base', householdChoices: choices });
    return { reviewToken: 'household-preview', plan: { householdChoices: { edits: choices } } };
  } }, async (base) => {
    const result = await requestJson(`${base}/sync-batches/12/preview-household-choices`, {
      method: 'POST', body: { churchId: 'another-church', baseReviewToken: 'base', householdChoices: choices },
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.reviewToken, 'household-preview');
  });
});

test('POST household preview rejects malformed requests and non-admins before orchestration', async () => {
  const deps = { previewHouseholdChoices: async () => { assert.fail('invalid request reached orchestration'); } };
  await withServer(deps, async (base) => {
    for (const body of [{ householdChoices: {} }, { baseReviewToken: 'base', householdChoices: [] }, { baseReviewToken: 'base', householdChoices: null }]) {
      assert.equal((await requestJson(`${base}/sync-batches/12/preview-household-choices`, { method: 'POST', body })).status, 400);
    }
  });
  await withServer(deps, async (base) => {
    assert.equal((await requestJson(`${base}/sync-batches/12/preview-household-choices`, {
      method: 'POST', body: { baseReviewToken: 'base', householdChoices: {} },
    })).status, 403);
  }, { ...ADMIN, role: 'coordinator' });
});

test('POST correction preview rejects missing base tokens before orchestration', async () => {
  let calls = 0;
  await withServer({ previewLinkCorrections: async () => { calls += 1; return {}; } }, async (base) => {
    const response = await requestJson(`${base}/sync-batches/12/preview-link-corrections`, {
      method: 'POST', body: { linkCorrections: {} },
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'SYNC_REVIEW_TOKEN_REQUIRED');
  });
  assert.equal(calls, 0);
});

test('POST correction preview rejects non-object corrections before orchestration', async () => {
  let calls = 0;
  await withServer({ previewLinkCorrections: async () => { calls += 1; return {}; } }, async (base) => {
    for (const linkCorrections of [null, [], 'unlink']) {
      const response = await requestJson(`${base}/sync-batches/12/preview-link-corrections`, {
        method: 'POST', body: { baseReviewToken: 'base-review', linkCorrections },
      });
      assert.equal(response.status, 400);
      assert.equal(response.body.code, 'SYNC_SELECTIONS_INVALID');
    }
  });
  assert.equal(calls, 0);
});

test('POST correction preview rejects unsafe batch identifiers before orchestration', async () => {
  let calls = 0;
  await withServer({ previewLinkCorrections: async () => { calls += 1; return {}; } }, async (base) => {
    for (const id of ['0', '-1', '1.5', '9007199254740992', '1e309']) {
      const response = await requestJson(`${base}/sync-batches/${id}/preview-link-corrections`, {
        method: 'POST', body: { baseReviewToken: 'base-review', linkCorrections: {} },
      });
      assert.equal(response.status, 400, id);
    }
  });
  assert.equal(calls, 0);
});

test('POST correction preview maps route timeouts like plan and apply', async () => {
  await withServer({
    previewLinkCorrections: async () => new Promise(() => {}),
    routeTimeoutMs: 5,
  }, async (base) => {
    const response = await requestJson(`${base}/sync-batches/12/preview-link-corrections`, {
      method: 'POST', body: { baseReviewToken: 'base-review', linkCorrections: {} },
    });
    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'SYNC_ROUTE_TIMEOUT');
  });
});

test('POST correction preview passes through orchestrator error status and code', async () => {
  await withServer({
    previewLinkCorrections: async () => {
      throw new OrchestratorError('SYNC_REVIEW_STALE', 'Review changed.', 409);
    },
  }, async (base) => {
    const response = await requestJson(`${base}/sync-batches/12/preview-link-corrections`, {
      method: 'POST', body: { baseReviewToken: 'base-review', linkCorrections: {} },
    });
    assert.deepEqual(response, {
      status: 409,
      body: { error: 'Review changed.', code: 'SYNC_REVIEW_STALE' },
    });
  });
});

test('POST correction preview and apply expose typed selection errors while stale plans remain conflicts', async () => {
  await withServer({
    previewLinkCorrections: async () => {
      throw new OrchestratorError('SYNC_SELECTIONS_INVALID', 'Relink target is invalid.', 400);
    },
    applyReviewed: async () => {
      throw new OrchestratorError('SYNC_PLAN_STALE', 'The correction base changed.', 409);
    },
  }, async (base) => {
    const preview = await requestJson(`${base}/sync-batches/12/preview-link-corrections`, {
      method: 'POST',
      body: { baseReviewToken: 'base-review', linkCorrections: { 'ext-a': { outcome: 'unlink', fromIndividualId: 1 } } },
    });
    assert.deepEqual(preview, {
      status: 400,
      body: { error: 'Relink target is invalid.', code: 'SYNC_SELECTIONS_INVALID' },
    });

    const apply = await requestJson(`${base}/sync-batches/12/apply`, {
      method: 'POST',
      body: { reviewToken: 'corrected-review', selections: {} },
    });
    assert.deepEqual(apply, {
      status: 409,
      body: { error: 'The correction base changed.', code: 'SYNC_PLAN_STALE' },
    });
  });
});

test('POST correction preview remains protected by admin and church middleware', async () => {
  let calls = 0;
  const deps = { previewLinkCorrections: async () => { calls += 1; return {}; } };
  const sendPreview = async (base) => requestJson(`${base}/sync-batches/12/preview-link-corrections`, {
    method: 'POST', body: { baseReviewToken: 'base-review', linkCorrections: {} },
  });
  await withServer(deps, async (base) => {
    assert.equal((await sendPreview(base)).status, 403);
  }, { ...ADMIN, role: 'coordinator' });
  await withServer(deps, async (base) => {
    const response = await sendPreview(base);
    assert.equal(response.status, 401);
    assert.equal(response.body.code, 'MISSING_CHURCH_CONTEXT');
  }, { id: ADMIN.id, role: 'admin' });
  assert.equal(calls, 0);
});

test('GET batch plan passes the decision contract version through without applying', async () => {
  const calls = [];
  let applyCalls = 0;
  await withServer({
    buildReview: async (args) => {
      calls.push(args);
      return { runId: 4, reviewToken: 'pco-review', decisionContractVersion: 2, summary: {}, plan: {}, snapshot: {} };
    },
    applyReviewed: async () => { applyCalls++; },
  }, async (base) => {
    const response = await requestJson(`${base}/sync-batches/12/plan`);
    assert.equal(response.status, 200);
    assert.equal(response.body.reviewToken, 'pco-review');
    assert.equal(response.body.decisionContractVersion, 2);
  });
  assert.deepEqual(calls, [{ churchId: 'pcoch1', provider: 'planning_center', batchId: 12, trigger: 'manual' }]);
  assert.equal(applyCalls, 0);
});

test('GET batch plan exposes a prepared operational-state conflict', async () => {
  await withServer({
    buildReview: async () => {
      throw Object.assign(
        new Error('This batch is prepared for a different people source. Switch source of truth before reviewing or running it.'),
        { code: 'SYNC_BATCH_PREPARED', status: 409 }
      );
    },
  }, async (base) => {
    const response = await requestJson(`${base}/sync-batches/12/plan`);
    assert.deepEqual(response, {
      status: 409,
      body: {
        error: 'This batch is prepared for a different people source. Switch source of truth before reviewing or running it.',
        code: 'SYNC_BATCH_PREPARED',
      },
    });
  });
});

test('POST batch apply rejects a direct blind apply and forwards legacy and v2 selections verbatim', async () => {
  const calls = [];
  await withServer({
    buildReview: async () => ({}),
    applyReviewed: async (args) => { calls.push(args); return { runId: 4, status: 'applied', applied: {}, summary: {} }; },
  }, async (base) => {
    const blind = await requestJson(`${base}/sync-batches/12/apply`, { method: 'POST', body: { selections: {} } });
    assert.equal(blind.status, 400);
    assert.equal(blind.body.code, 'SYNC_REVIEW_TOKEN_REQUIRED');
    assert.equal(calls.length, 0);

    const legacySelections = { skipExternalPersonIds: ['pco-1'] };
    const legacy = await requestJson(`${base}/sync-batches/12/apply`, {
      method: 'POST', body: { reviewToken: 'pco-review', selections: legacySelections },
    });
    assert.equal(legacy.status, 200);

    const v2Selections = {
      decisionContractVersion: 2,
      identityDecisions: { 'pco-1': { outcome: 'defer', excludeIndividualId: 12 } },
    };
    const reviewed = await requestJson(`${base}/sync-batches/12/apply`, {
      method: 'POST', body: { reviewToken: 'pco-review', selections: v2Selections },
    });
    assert.equal(reviewed.status, 200);
  });
  assert.deepEqual(calls, [
    {
      churchId: 'pcoch1', provider: 'planning_center', batchId: 12,
      reviewToken: 'pco-review', selections: { skipExternalPersonIds: ['pco-1'] }, userId: 9,
    },
    {
      churchId: 'pcoch1', provider: 'planning_center', batchId: 12,
      reviewToken: 'pco-review',
      selections: {
        decisionContractVersion: 2,
        identityDecisions: { 'pco-1': { outcome: 'defer', excludeIndividualId: 12 } },
      },
      userId: 9,
    },
  ]);
});

test('plan and apply reject unsafe batch identifiers before invoking orchestration', async () => {
  let calls = 0;
  await withServer({
    buildReview: async () => { calls += 1; return {}; },
    applyReviewed: async () => { calls += 1; return {}; },
  }, async (base) => {
    for (const id of ['0', '-1', '1.5', '9007199254740992', '1e309']) {
      assert.equal((await requestJson(`${base}/sync-batches/${id}/plan`)).status, 400, id);
      assert.equal((await requestJson(`${base}/sync-batches/${id}/apply`, { method: 'POST', body: { reviewToken: 'token' } })).status, 400, id);
    }
  });
  assert.equal(calls, 0);
});

test('integration review endpoints use null scope and force people-sync apply in authenticated church scope', async () => {
  const calls = [];
  const deps = Object.fromEntries(['buildReview', 'previewLinkCorrections', 'previewHouseholdChoices', 'applyReviewed'].map((method) => [method, async (input) => {
    calls.push({ method, input });
    return { reviewToken: 'combined', decisionContractVersion: 2, plan: {} };
  }]));
  await withServer(deps, async (base) => {
    assert.equal((await requestJson(`${base}/sync/plan`)).status, 200);
    assert.equal((await requestJson(`${base}/sync/preview-link-corrections`, { method: 'POST', body: { baseReviewToken: 'base', linkCorrections: {}, churchId: 'foreign', batchId: 99 } })).status, 200);
    assert.equal((await requestJson(`${base}/sync/preview-household-choices`, { method: 'POST', body: { baseReviewToken: 'base', householdChoices: {} } })).status, 200);
    assert.equal((await requestJson(`${base}/sync/apply`, { method: 'POST', body: { reviewToken: 'combined', selections: { decisionContractVersion: 2, identityDecisions: {} }, operationKind: 'authority_switch', batchId: 99 } })).status, 200);
  });
  const scope = { churchId: ADMIN.church_id, provider: 'planning_center', batchId: null };
  assert.deepEqual(calls, [
    { method: 'buildReview', input: { ...scope, trigger: 'manual' } },
    { method: 'previewLinkCorrections', input: { ...scope, baseReviewToken: 'base', linkCorrections: {} } },
    { method: 'previewHouseholdChoices', input: { ...scope, baseReviewToken: 'base', householdChoices: {} } },
    { method: 'applyReviewed', input: { ...scope, operationKind: 'people_sync', reviewToken: 'combined', selections: { decisionContractVersion: 2, identityDecisions: {} }, userId: ADMIN.id } },
  ]);
});

test('integration preview/apply reject missing tokens and malformed edits before orchestration', async () => {
  const fail = async () => assert.fail('invalid request reached orchestration');
  await withServer({ previewLinkCorrections: fail, previewHouseholdChoices: fail, applyReviewed: fail }, async (base) => {
    for (const [path, body] of [
      ['apply', {}], ['preview-link-corrections', { linkCorrections: {} }], ['preview-household-choices', { householdChoices: {} }],
      ['preview-link-corrections', { baseReviewToken: 'base', linkCorrections: [] }], ['preview-household-choices', { baseReviewToken: 'base', householdChoices: null }],
    ]) assert.equal((await requestJson(`${base}/sync/${path}`, { method: 'POST', body })).status, 400);
  });
});

test('all integration endpoints retain admin and church-isolation middleware', async () => {
  const fail = async () => assert.fail('unauthorized request reached orchestration');
  const deps = { buildReview: fail, previewLinkCorrections: fail, previewHouseholdChoices: fail, applyReviewed: fail };
  for (const [user, status] of [[{ ...ADMIN, role: 'coordinator' }, 403], [{ id: 9, role: 'admin' }, 401]]) {
    await withServer(deps, async (base) => {
      assert.equal((await requestJson(`${base}/sync/plan`)).status, status);
      for (const path of ['preview-link-corrections', 'preview-household-choices', 'apply']) assert.equal((await requestJson(`${base}/sync/${path}`, { method: 'POST', body: { baseReviewToken: 'base', reviewToken: 'token', linkCorrections: {}, householdChoices: {} } })).status, status);
    }, user);
  }
});

test('a slow background review reconnects, survives the route deadline, and publishes only the complete review', async () => {
  let finish;
  let builds = 0;
  await withServer({
    routeTimeoutMs: 1,
    buildReview: async ({ signal }) => {
      assert.ok(signal instanceof AbortSignal);
      builds++;
      return new Promise(resolve => { finish = resolve; });
    },
  }, async base => {
    const start = () => requestJson(base + '/sync/plan?background=1');
    const pending = await start();
    assert.equal(pending.status, 202);
    const statusUrl = base + '/sync/jobs/' + pending.body.jobId;
    assert.deepEqual(await start(), pending);
    assert.deepEqual(await requestJson(statusUrl), pending);
    assert.equal(builds, 1);
    finish({ reviewToken: 'signed-complete-plan' });
    // Reload after completion but before the first successful poll also rejoins.
    assert.deepEqual(await start(), pending);
    assert.deepEqual(await requestJson(statusUrl), { status: 200, body: { success: true, reviewToken: 'signed-complete-plan' } });
    const fresh = await start();
    assert.notEqual(fresh.body.jobId, pending.body.jobId);
    finish({ reviewToken: 'fresh-plan' });
  });
});

test('background results are private to the authenticated church and admin', async () => {
  const user = { ...ADMIN };
  await withServer({ buildReview: async () => ({ reviewToken: 'private' }) }, async base => {
    const { body } = await requestJson(base + '/sync-batches/12/plan?background=1');
    const url = base + '/sync/jobs/' + body.jobId;
    user.church_id = 'otherch1';
    assert.equal((await requestJson(url)).status, 404);
    Object.assign(user, ADMIN, { id: ADMIN.id + 1 });
    assert.equal((await requestJson(url)).status, 404);
    Object.assign(user, ADMIN, { role: 'coordinator' });
    assert.equal((await requestJson(url)).status, 403);
    Object.assign(user, ADMIN);
    assert.equal((await requestJson(url)).body.reviewToken, 'private');
  }, user);
});

test('signed apply can be polled repeatedly without replaying writes, and failed previews retain their typed error', async () => {
  let applies = 0;
  await withServer({
    applyReviewed: async ({ reviewToken, selections }) => {
      assert.equal(reviewToken, 'signed');
      assert.deepEqual(selections, { decisionContractVersion: 2 });
      applies++;
      return { runId: 8, status: 'applied' };
    },
    previewHouseholdChoices: async () => { throw new OrchestratorError('SYNC_PLAN_STALE', 'Refresh this review.', 409); },
  }, async base => {
    const applyUrl = base + '/sync/apply?background=1';
    const options = { method: 'POST', body: { reviewToken: 'signed', selections: { decisionContractVersion: 2 } } };
    const start = await requestJson(applyUrl, options);
    assert.equal(start.status, 202);
    const statusUrl = base + '/sync/jobs/' + start.body.jobId;
    assert.equal((await requestJson(statusUrl)).body.status, 'applied');
    assert.deepEqual(await requestJson(applyUrl, options), start);
    assert.equal((await requestJson(statusUrl)).body.runId, 8);
    assert.equal(applies, 1);
    const edit = await requestJson(base + '/sync/preview-household-choices?background=1', {
      method: 'POST', body: { baseReviewToken: 'signed', householdChoices: {} },
    });
    assert.deepEqual(await requestJson(base + '/sync/jobs/' + edit.body.jobId), {
      status: 409, body: { code: 'SYNC_PLAN_STALE', error: 'Refresh this review.' },
    });
  });
});

test('POST setup-review starts a whole-integration setup review as a background job polled like the plan', async () => {
  let finish;
  const calls = [];
  await withServer({
    getAuthority: async (churchId) => { assert.equal(churchId, ADMIN.church_id); return { active: 'planning_center', pending: null }; },
    buildReview: async ({ signal, ...input }) => {
      calls.push(input);
      return new Promise((resolve) => { finish = resolve; });
    },
  }, async (base) => {
    const pending = await requestJson(`${base}/setup-review?background=1`, { method: 'POST', body: { churchId: 'foreign' } });
    assert.equal(pending.status, 202);
    const statusUrl = `${base}/sync/jobs/${pending.body.jobId}`;
    assert.equal((await requestJson(statusUrl)).status, 202);
    finish({ reviewToken: 'setup-review-token', plan: { unmatchedLocalRegulars: [] } });
    assert.deepEqual(await requestJson(statusUrl), {
      status: 200, body: { success: true, reviewToken: 'setup-review-token', plan: { unmatchedLocalRegulars: [] } },
    });
  });
  assert.deepEqual(calls, [{ churchId: ADMIN.church_id, provider: 'planning_center', batchId: null, trigger: 'setup_review' }]);
});

test('POST setup-review requires Planning Center as the active people source and no batch scope', async () => {
  const fail = async () => assert.fail('a rejected setup review reached orchestration');
  for (const active of ['none', 'elvanto']) {
    await withServer({ getAuthority: async () => ({ active, pending: null }), buildReview: fail }, async (base) => {
      const response = await requestJson(`${base}/setup-review?background=1`, { method: 'POST' });
      assert.equal(response.status, 409);
      assert.equal(response.body.code, 'SYNC_AUTHORITY_MISMATCH');
    });
  }
  await withServer({ getAuthority: fail, buildReview: fail }, async (base) => {
    const response = await requestJson(`${base}/setup-review`, { method: 'POST', body: { batchId: 4 } });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'SYNC_SETUP_REVIEW_SCOPE');
  });
  for (const [user, status] of [[{ ...ADMIN, role: 'coordinator' }, 403], [{ id: 9, role: 'admin' }, 401]]) {
    await withServer({ getAuthority: fail, buildReview: fail }, async (base) => {
      assert.equal((await requestJson(`${base}/setup-review`, { method: 'POST' })).status, status);
    }, user);
  }
});

test('setup-review previews and apply echo the review trigger, integration scope only', async () => {
  const calls = [];
  const deps = Object.fromEntries(['previewLinkCorrections', 'previewHouseholdChoices', 'applyReviewed'].map((method) => [method, async (input) => {
    calls.push({ method, input });
    return { reviewToken: 'setup' };
  }]));
  const selections = { decisionContractVersion: 2, identityDecisions: {}, notFoundDecisions: { 7: { action: 'archive' } } };
  await withServer(deps, async (base) => {
    const post = (path, body) => requestJson(`${base}${path}`, { method: 'POST', body });
    assert.equal((await post('/sync/preview-link-corrections', { baseReviewToken: 'base', linkCorrections: {}, reviewTrigger: 'setup_review' })).status, 200);
    assert.equal((await post('/sync/preview-household-choices', { baseReviewToken: 'base', householdChoices: {}, reviewTrigger: 'setup_review' })).status, 200);
    assert.equal((await post('/sync/apply', { reviewToken: 'setup', selections, reviewTrigger: 'setup_review' })).status, 200);
    for (const [path, body] of [
      ['/sync-batches/3/apply', { reviewToken: 'setup', reviewTrigger: 'setup_review' }],
      ['/sync/apply', { reviewToken: 'setup', reviewTrigger: 'scheduled' }],
      ['/sync-batches/3/preview-link-corrections', { baseReviewToken: 'base', linkCorrections: {}, reviewTrigger: 'setup_review' }],
    ]) assert.equal((await post(path, body)).status, 400, path);
  });
  const scope = { churchId: ADMIN.church_id, provider: 'planning_center', batchId: null };
  assert.deepEqual(calls, [
    { method: 'previewLinkCorrections', input: { ...scope, baseReviewToken: 'base', linkCorrections: {}, trigger: 'setup_review' } },
    { method: 'previewHouseholdChoices', input: { ...scope, baseReviewToken: 'base', householdChoices: {}, trigger: 'setup_review' } },
    { method: 'applyReviewed', input: { ...scope, operationKind: 'people_sync', reviewTrigger: 'setup_review', reviewToken: 'setup', selections, userId: ADMIN.id } },
  ]);
});

test('an undecided not-found row surfaces its typed code from apply', async () => {
  await withServer({
    applyReviewed: async () => {
      throw new OrchestratorError('SYNC_NOT_FOUND_UNDECIDED', 'Every regular not found in Planning Center needs a decision.', 400);
    },
  }, async (base) => {
    const response = await requestJson(`${base}/sync/apply`, { method: 'POST', body: { reviewToken: 'setup', reviewTrigger: 'setup_review' } });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'SYNC_NOT_FOUND_UNDECIDED');
  });
});
