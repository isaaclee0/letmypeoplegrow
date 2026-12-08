'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { listPlanningCenterSources, fetchPlanningCenterSourceSnapshot, fetchPlanningCenterAllSnapshot } = require('./sourceAdapter');
const { buildReviewDirectory } = require('../peopleSync/reviewContext');

const API = 'https://api.planningcenteronline.com/people/v2';
const response = (status, data, headers) => ({ status, data, headers });

function person(id, { firstName = 'Ada', lastName = 'Lovelace', householdId = 'h1', fieldDataIds = [] } = {}) {
  return {
    type: 'Person', id,
    attributes: { first_name: firstName, last_name: lastName, status: 'active', membership: 'Member', child: false },
    relationships: {
      households: { data: householdId ? [{ type: 'Household', id: householdId }] : [] },
      field_data: { data: fieldDataIds.map((fieldDataId) => ({ type: 'FieldDatum', id: fieldDataId })) },
    },
  };
}

for (const kind of ['list', 'directory']) {
  test(`${kind} rejects explicit household disagreement when context becomes a later source member`, async () => {
    let page = 0;
    const options = { accessToken: 'token', sourceKind: 'planning_center_list', sourceExternalId: '42',
      request: async ({ url }) => {
        if (url === `${API}/lists/42`) return response(200, { data: { type: 'List', id: '42', attributes: { name: 'Members' } } });
        page++;
        const household = { type: 'Household', id: 'h1', attributes: { name: 'Example' },
          relationships: { people: { data: [{ type: 'Person', id: 'p1' }, { type: 'Person', id: 'p2' }] } } };
        return response(200, { data: [person(page === 1 ? 'p1' : 'p2')],
          included: page === 1 ? [household, person('p2', { householdId: null })] : [household],
          links: { next: page === 1 ? `${API}/people?page=2` : null } });
      } };
    await assert.rejects(() => kind === 'list' ? fetchPlanningCenterSourceSnapshot(options) : fetchPlanningCenterAllSnapshot(options),
      { code: 'SYNC_SOURCE_INCOMPLETE' });
    assert.equal(page, 2);
  });

  for (const issue of ['malformed roster', 'partial roster', 'contradictory roster', 'contradictory lifecycle']) {
    test(`${kind} reads reject ${issue} evidence before automatic reconciliation`, async () => {
      let page = 0;
      const options = { accessToken: 'token', sourceKind: 'planning_center_list', sourceExternalId: '42',
        request: async ({ url }) => {
          if (url === `${API}/lists/42`) return response(200, { data: { type: 'List', id: '42', attributes: { name: 'Members' } } });
          page++;
          const household = { type: 'Household', id: 'h1', attributes: { name: 'Test household', member_count: 1 },
            relationships: { people: { data: [{ type: 'Person', id: 'p1' }] } } };
          if (issue === 'malformed roster') household.relationships.people.data = [{ type: 'Person' }];
          if (issue === 'partial roster') household.attributes.member_count = 2;
          if (issue === 'contradictory roster' && page === 2) household.relationships.people.data = [{ type: 'Person', id: 'other' }];
          const related = person('p1');
          if (issue === 'contradictory lifecycle') related.attributes.status = 'inactive';
          return response(200, { data: [person('p1')], included: [household, related],
            links: { next: page === 1 && issue === 'contradictory roster' ? `${API}/people?page=2` : null } });
        } };
      await assert.rejects(() => kind === 'list' ? fetchPlanningCenterSourceSnapshot(options) : fetchPlanningCenterAllSnapshot(options),
        { code: 'SYNC_SOURCE_INCOMPLETE' });
    });
  }
}

test('enumerates visible Planning Center Lists by stable ID with defensive sorted DTO mapping', async () => {
  const calls = [];
  const sources = await listPlanningCenterSources({
    accessToken: 'secret',
    request: async (request) => {
      calls.push(request);
      return response(200, { data: [
        { type: 'List', id: '20', attributes: { name: '  Zebra  ', total_people: 8.4, refreshed_at: 'not-a-date', invalid: false } },
        { type: 'List', id: '10', attributes: { name: ' Alpha ', total_people: 3, refreshed_at: '2026-07-29T00:00:00.000Z', invalid: false } },
        { type: 'List', id: '11', attributes: { name: 'Broken rules', total_people: 99, invalid: true } },
        { type: 'Person', id: '30', attributes: { name: 'Ignored', total_people: 1 } },
      ], links: { next: null } });
    },
  });

  assert.deepEqual(sources, [
    { kind: 'planning_center_list', externalId: '10', name: 'Alpha', memberCount: 3, providerRefreshedAt: '2026-07-29T00:00:00.000Z' },
    { kind: 'planning_center_list', externalId: '20', name: 'Zebra', memberCount: null, providerRefreshedAt: null },
  ]);
  assert.equal(calls[0].url, `${API}/lists?per_page=100`);
  assert.ok(calls.every((call) => call.method === 'GET'));
});

test('fetches every List member page while keeping household-only context separate', async () => {
  const calls = [];
  const pages = new Map([
    [`${API}/lists/42`, response(200, { data: {
      type: 'List', id: '42', attributes: { name: ' Sunday Team ', total_people: 2, refreshed_at: '2026-07-29T01:02:03.000Z', invalid: false },
    } })],
    [`${API}/lists/42/people?per_page=100&include=households.people,field_data`, response(200, {
      data: [person('p1', { fieldDataIds: ['fd1'] })],
      included: [
        { type: 'FieldDatum', id: 'fd1', attributes: { value: 'Soprano' }, relationships: { field_definition: { data: { id: 'choir' } } } },
        { type: 'Household', id: 'h1', attributes: {
          name: 'Lovelace Household', primary_contact_id: 'p1', contact_email: 'hidden@example.test',
        } },
        person('p2', { firstName: 'Grace', lastName: 'Hopper', fieldDataIds: ['fd2'] }),
        { type: 'FieldDatum', id: 'fd2', attributes: { value: 'Context value' }, relationships: { field_definition: { data: { id: 'context-field' } } } },
      ],
      links: { next: 'https://api.planningcenteronline.com/people/v2/lists/42/people?page=2' },
    })],
    ['https://api.planningcenteronline.com/people/v2/lists/42/people?page=2', response(200, {
      data: [person('p3', { firstName: 'Lin', lastName: 'Q', householdId: 'h2' })],
      included: [{ type: 'Household', id: 'h2', attributes: { name: 'Q Household', primary_contact_id: 'p3' } }],
      links: { next: null },
    })],
  ]);
  const snapshot = await fetchPlanningCenterSourceSnapshot({
    accessToken: 'secret', sourceKind: 'planning_center_list', sourceExternalId: '42',
    request: async (request) => {
      calls.push(request);
      return pages.get(request.url);
    },
  });

  assert.deepEqual(snapshot.source, {
    kind: 'planning_center_list', externalId: '42', name: 'Sunday Team', memberCount: 2,
    providerRefreshedAt: '2026-07-29T01:02:03.000Z',
  });
  assert.equal(snapshot.complete, true);
  assert.equal(typeof snapshot.fetchedAt, 'string');
  assert.deepEqual(snapshot.memberExternalIds, ['p1', 'p3']);
  assert.deepEqual(snapshot.people.map((member) => member.id), ['p1', 'p3']);
  assert.deepEqual(snapshot.contextPeople.map((member) => member.id), ['p2']);
  assert.equal(snapshot.people[0].attributes.fieldValues.choir[0], 'Soprano');
  assert.equal(snapshot.contextPeople[0].attributes.fieldValues['context-field'][0], 'Context value');
  assert.deepEqual(snapshot.families, [
    { id: 'h1', name: 'Lovelace Household', memberExternalIds: ['p1', 'p2'], primaryContactExternalId: 'p1' },
    { id: 'h2', name: 'Q Household', memberExternalIds: ['p3'], primaryContactExternalId: 'p3' },
  ]);
  const directory = buildReviewDirectory({
    externalPeople: [...snapshot.people, ...snapshot.contextPeople],
    externalFamilies: snapshot.families,
  });
  assert.deepEqual(directory.external.p1.family, {
    state: 'known', name: 'Lovelace Household',
    members: [{ firstName: 'Grace', lastName: 'Hopper' }], totalOtherMembers: 1,
  });
  assert.equal(JSON.stringify(directory).includes('hidden@example.test'), false);
  assert.ok(calls.every((call) => call.method === 'GET'));
  assert.ok(calls.every((call) => !call.url.includes('/run')));
  assert.deepEqual(calls.map((call) => call.url), [
    `${API}/lists/42`,
    `${API}/lists/42/people?per_page=100&include=households.people,field_data`,
    'https://api.planningcenteronline.com/people/v2/lists/42/people?page=2',
  ]);
});

test('fetches every Planning Center person page as one normalized all-people snapshot', async () => {
  const calls = [];
  const allPeopleUrl = `${API}/people?per_page=100&include=households.people,field_data`;
  const snapshot = await fetchPlanningCenterAllSnapshot({
    accessToken: 'secret',
    request: async ({ url, method }) => {
      calls.push({ url, method });
      if (url === allPeopleUrl) return response(200, {
        data: [person('p1', { fieldDataIds: ['fd1'] })],
        included: [
          { type: 'FieldDatum', id: 'fd1', attributes: { value: 'Soprano' }, relationships: { field_definition: { data: { id: 'choir' } } } },
          { type: 'Household', id: 'h1', attributes: { name: 'Lovelace Household', primary_contact_id: 'p1' } },
        ],
        links: { next: `${API}/people?page=2&per_page=100&include=households.people,field_data` },
      });
      if (url === `${API}/people?page=2&per_page=100&include=households.people,field_data`) return response(200, {
        data: [person('p2', { firstName: 'Grace', lastName: 'Hopper' })],
        included: [{ type: 'Household', id: 'h1', attributes: { name: 'Lovelace Household', primary_contact_id: 'p1' } }],
        links: { next: null },
      });
      return undefined;
    },
  });

  assert.deepEqual(snapshot.source, {
    kind: 'all', externalId: 'all', name: 'Everyone', memberCount: 2, providerRefreshedAt: null,
  });
  assert.equal(snapshot.complete, true);
  assert.deepEqual(snapshot.memberExternalIds, ['p1', 'p2']);
  assert.deepEqual(snapshot.people.map((member) => member.id), ['p1', 'p2']);
  assert.equal(snapshot.people[0].attributes.fieldValues.choir[0], 'Soprano');
  assert.deepEqual(snapshot.families, [
    { id: 'h1', name: 'Lovelace Household', memberExternalIds: ['p1', 'p2'], primaryContactExternalId: 'p1' },
  ]);
  assert.deepEqual(calls.map((call) => call.url), [
    allPeopleUrl,
    `${API}/people?page=2&per_page=100&include=households.people,field_data`,
  ]);
  assert.ok(calls.every((call) => call.method === 'GET'));
});

for (const sourceKind of ['planning_center_list', 'all']) {
  test(`${sourceKind} preserves household options without promoting contextual people or household display references to membership`, async () => {
    const calls = [];
    const baseUrl = sourceKind === 'all' ? `${API}/people` : `${API}/lists/42/people`;
    const firstUrl = `${baseUrl}?per_page=100&include=households.people,field_data`;
    const secondUrl = `${baseUrl}?page=2`;
    const multipleHouseholds = person('p1');
    multipleHouseholds.relationships.households.data.push({ type: 'Household', id: 'h2' });
    const contextWithoutMembership = person('p2');
    delete contextWithoutMembership.relationships.households;
    const household = (id, ids) => ({
      type: 'Household', id,
      attributes: { name: 'Lovelace Household', contact_email: 'private@example.test' },
      relationships: { people: { data: ids.map((id) => ({ type: 'Person', id })) } },
    });
    const request = async ({ url, method }) => {
      calls.push({ url, method });
      if (url === `${API}/lists/42`) return response(200, {
        data: { type: 'List', id: '42', attributes: { name: 'Sunday Team', total_people: 2 } },
      });
      if (url === firstUrl) return response(200, {
        data: [multipleHouseholds],
        included: [
          household('h1', ['p1', 'p2', 'p3']), household('h2', ['p1', 'p3']),
          household('h3', ['p2']), { type: 'Household', id: 'h4', attributes: {} },
          contextWithoutMembership, person('p3', { firstName: 'Earlier context', householdId: 'h2' }),
        ],
        links: { next: secondUrl },
      });
      if (url === secondUrl) return response(200, {
        data: [person('p3', { firstName: 'Source member', householdId: 'h2' })],
        included: [person('p3', { firstName: 'Later context', householdId: 'h2' })],
        links: { next: null },
      });
      throw new Error(`Unexpected provider call: ${url}`);
    };
    const snapshot = sourceKind === 'all'
      ? await fetchPlanningCenterAllSnapshot({ accessToken: 'secret', request })
      : await fetchPlanningCenterSourceSnapshot({ accessToken: 'secret', sourceKind, sourceExternalId: '42', request });

    assert.deepEqual(snapshot.memberExternalIds, ['p1', 'p3']);
    assert.deepEqual(snapshot.people.map(({ id }) => id), ['p1', 'p3']);
    assert.deepEqual(snapshot.people[0].householdIds, ['h1', 'h2']);
    assert.equal(snapshot.people[1].firstName, 'Source member');
    assert.deepEqual(snapshot.people[1].householdIds, ['h2']);
    assert.deepEqual(snapshot.contextPeople.map(({ id, householdIds }) => ({ id, householdIds })), [{ id: 'p2', householdIds: null }]);
    assert.deepEqual(snapshot.families, [
      { id: 'h1', name: 'Lovelace Household', memberExternalIds: ['p1'], householdMemberExternalIds: ['p1', 'p2', 'p3'], primaryContactExternalId: null },
      { id: 'h2', name: 'Lovelace Household', memberExternalIds: ['p1', 'p3'], householdMemberExternalIds: ['p1', 'p3'], primaryContactExternalId: null },
      { id: 'h3', name: 'Lovelace Household', memberExternalIds: [], householdMemberExternalIds: ['p2'], primaryContactExternalId: null },
      { id: 'h4', memberExternalIds: [], primaryContactExternalId: null },
    ]);
    assert.equal(JSON.stringify(snapshot).includes('private@example.test'), false);
    assert.deepEqual(calls.map(({ url }) => url), sourceKind === 'all'
      ? [firstUrl, secondUrl] : [`${API}/lists/42`, firstUrl, secondUrl]);
    assert.ok(calls.every(({ method }) => method === 'GET'));
  });
}

test('fails closed instead of returning accumulated people when an all-people page is malformed', async () => {
  await assert.rejects(
    () => fetchPlanningCenterAllSnapshot({
      accessToken: 'secret',
      request: async () => response(200, {
        data: [{ type: 'Person', id: 'p1', attributes: {} }, { type: 'Household', id: 'h1', attributes: {} }],
        links: { next: null },
      }),
    }),
    (error) => error.code === 'SYNC_SOURCE_INCOMPLETE'
  );
});

test('fails closed when List resolution is absent, invalid, archived, or not a List', async () => {
  for (const resolution of [
    response(404, { data: null }),
    response(200, { data: { type: 'List', id: '42', attributes: { name: 'Invalid rules', invalid: true } } }),
    response(200, { data: { type: 'List', id: '42', attributes: { name: 'Old', archived: true } } }),
    response(200, { data: { type: 'List', id: '42', attributes: { name: 'Archived date', archived_at: '2026-07-01T00:00:00.000Z' } } }),
    response(200, { data: { type: 'Person', id: '42', attributes: { name: 'Wrong' } } }),
  ]) {
    await assert.rejects(
      () => fetchPlanningCenterSourceSnapshot({
        accessToken: 'secret', sourceKind: 'planning_center_list', sourceExternalId: '42',
        request: async () => resolution,
      }),
      (err) => err.code === 'SYNC_SOURCE_UNAVAILABLE'
    );
  }
});

test('distinguishes account-wide List-enumeration 403s from source-specific membership 403s', async () => {
  await assert.rejects(
    () => listPlanningCenterSources({
      accessToken: 'secret', request: async () => response(403, { data: null }),
    }),
    (err) => err.code === 'SYNC_SOURCE_AUTH'
  );

  const sourceUrl = `${API}/lists/42`;
  const membersUrl = `${API}/lists/42/people?per_page=100&include=households.people,field_data`;
  await assert.rejects(
    () => fetchPlanningCenterSourceSnapshot({
      accessToken: 'secret', sourceKind: 'planning_center_list', sourceExternalId: '42',
      request: async ({ url }) => url === sourceUrl
        ? response(200, { data: { type: 'List', id: '42', attributes: { name: 'Sunday' } } })
        : url === membersUrl ? response(403, { data: null }) : undefined,
    }),
    (err) => err.code === 'SYNC_SOURCE_UNAVAILABLE'
  );
});

test('fails closed when a List-membership page contains a non-Person or ID-less resource', async () => {
  const sourceUrl = `${API}/lists/42`;
  const membersUrl = `${API}/lists/42/people?per_page=100&include=households.people,field_data`;
  for (const member of [
    { type: 'Household', id: 'h1', attributes: {} },
    { type: 'Person', attributes: {} },
    { type: 'Person', id: '   ', attributes: {} },
  ]) {
    await assert.rejects(
      () => fetchPlanningCenterSourceSnapshot({
        accessToken: 'secret', sourceKind: 'planning_center_list', sourceExternalId: '42',
        request: async ({ url }) => url === sourceUrl
          ? response(200, { data: { type: 'List', id: '42', attributes: { name: 'Sunday' } } })
          : url === membersUrl ? response(200, { data: [member], links: { next: null } }) : undefined,
      }),
      (err) => err.code === 'SYNC_SOURCE_INCOMPLETE'
    );
  }
});

test('basic reconciliation directory excludes custom field data while reading complete identities', async () => {
  const calls = [];
  const snapshot = await fetchPlanningCenterAllSnapshot({accessToken:'secret', includeFieldData:false,
    request:async ({url})=>{
      calls.push(url);
      return response(200,{data:[person('outside')],included:[],links:{next:null}});
    }});
  assert.deepEqual(calls,[`${API}/people?per_page=100&include=households.people`]);
  assert.equal(snapshot.complete,true);
  assert.deepEqual(snapshot.memberExternalIds,['outside']);
});

// A page chain that ends early must not be mistaken for the complete roster:
// automatic off-list archives depend on list membership being whole.
for (const kind of ['list', 'directory']) {
  const firstUrl = kind === 'list'
    ? `${API}/lists/42/people?per_page=100&include=households.people,field_data`
    : `${API}/people?per_page=100&include=households.people,field_data`;
  const secondUrl = `${firstUrl}&page=2`;
  const read = (meta) => {
    const options = { accessToken: 'secret', sourceKind: 'planning_center_list', sourceExternalId: '42',
      request: async ({ url }) => {
        if (url === `${API}/lists/42`) return response(200, { data: { type: 'List', id: '42', attributes: { name: 'Members' } } });
        if (url === firstUrl) return response(200, {
          data: [person('p1')], included: [], links: { next: secondUrl }, ...(meta ? { meta } : {}),
        });
        if (url === secondUrl) return response(200, { data: [person('p2')], included: [], links: { next: null }, meta: { total_count: 2 } });
        return undefined;
      } };
    return kind === 'list' ? fetchPlanningCenterSourceSnapshot(options) : fetchPlanningCenterAllSnapshot(options);
  };

  test(`${kind} read fails as incomplete when the page chain yields fewer people than total_count`, async () => {
    await assert.rejects(() => read({ total_count: 3 }), { code: 'SYNC_SOURCE_INCOMPLETE' });
  });

  test(`${kind} read succeeds when the page chain yields exactly total_count people`, async () => {
    const snapshot = await read({ total_count: 2 });
    assert.deepEqual(snapshot.memberExternalIds, ['p1', 'p2']);
  });

  test(`${kind} read keeps current behaviour when total_count is absent`, async () => {
    const snapshot = await read(null);
    assert.deepEqual(snapshot.memberExternalIds, ['p1', 'p2']);
  });
}
