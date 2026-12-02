# PCO Authoritative People Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Once Planning Center is the people source, lists alone decide who is an active regular in LMPG. Off-list
regulars are archived without review, and turn-on has one required "not found" step backed by a stored
PCO directory for manual linking.

**Architecture:** New rules live in small pure modules under `server/services/peopleSync/` and
`server/services/planningCenter/`, wired into the existing plan → review → apply engine, so every change keeps
the plan digest, run history and audit trail. A per-church marker
(`people_sync_settings.authoritative_rules_confirmed_at`) gates automatic off-list archiving until the
not-found step is complete.

**Tech Stack:** Node/Express, better-sqlite3 (per-church SQLite), `node:test`; React 19 + TypeScript, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-02-pco-authoritative-people-sync-design.md`

## Global Constraints

- Applies only when `getAuthority(churchId).active === 'planning_center'`. Elvanto behaviour is unchanged.
- **Visitors (`local_visitor`, `traveller_visitor`) are never archived by the sync.**
- **Lists are the only way to stay a regular.** There are no stored "keep" choices or exceptions.
- Schema is additive only. New columns are added in `config/schema.js` **and** guarded with
  `PRAGMA table_info` + `ALTER TABLE` in `ensureProviderNeutralSyncSchema` (`config/database.js:320`).
  New tables use `CREATE TABLE IF NOT EXISTS` with a `church_id` column.
- Every new query filters by `church_id` (CLAUDE.md church isolation).
- The block on regulars returns HTTP 403 with `lockedResponse(active, '<operation>')` from
  `services/peopleSync/authority.js`, so the existing client locked message renders.
- The stored PCO directory holds only: person id, first name, last name, status, child flag, household
  ids, household name(s), `fetched_at`. No emails, phones or custom fields.
- Mass-archive threshold: hold automatic off-list archives when the count is **> 10%** of active linked
  regulars **and > 5** people.
- Archive is soft (`is_active = 0`) and never deletes attendance.
- Test commands. Builds/type-checks only run in Docker:
  - Pure server unit tests: `cd server && node --test <file>`.
  - Server DB tests (`*.dbintegration.test.js`) and client tests run in the dev containers from the
    worktree root. Copy `docker-compose.dev.yml` from the main checkout, and
    `docker-compose.worktree-override.yml.example` to `docker-compose.worktree-override.yml`. Then use
    `DC="docker-compose -f docker-compose.dev.yml -f docker-compose.worktree-override.yml"`:
    - server: `$DC exec server node --test <file>`
    - client: `$DC exec client npx vitest run <file>`
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A bad PCO read on a scheduled night** (one list returns 0 members or errors). Expect zero automatic
   archives and a single review notification. Test lives in Task 10.
2. **Deleting the only list.** Expect a warning naming the count before deletion, then archives held by
   the threshold rather than applied silently. Tests in Tasks 5 and 10.
3. **A visitor who shares a name with an off-list PCO person.** Expect the visitor untouched and absent from
   the not-found step. Test in Task 6.
4. **Admin restores an auto-archived linked person from the People page.** Expect a 403 telling them to add
   the person to a list in PCO, whatever "Lock People page editing" says. Test in Task 1.
5. **Two admins link the same PCO person to two LMPG people** (People page link while a review is open).
   Expect the second link refused with a clear message, and the open review flagged stale on apply. Test in
   Task 12.

---

### Task 0: Commit the existing household-link fix

The working tree already holds the reviewed fix to `services/peopleSync/reconciliation.js` (+ test) and the
help-text change in `client/src/components/peopleSync/SyncDecisionList.tsx`. Commit it on its own first, so
later tasks build on it.

- [ ] **Step 1: Verify:** `cd server && node --test services/peopleSync/reconciliation.test.js`. Expected: `fail 0`.
- [ ] **Step 2: Commit**

```bash
git add server/services/peopleSync/reconciliation.js server/services/peopleSync/reconciliation.test.js client/src/components/peopleSync/SyncDecisionList.tsx
git commit -m "fix(sync): link exact unlinked families despite unknown outside-list relatives"
```

---

### Task 1: Server block on creating, promoting and restoring regulars

**Files:**
- Create: `server/services/peopleSync/regularGuard.js`
- Test: `server/services/peopleSync/regularGuard.test.js`
- Modify: `server/routes/individuals.js` (POST create ~793, PUT update type ~898, restore ~1076)
- Modify: `server/routes/families.js` (POST ~294)
- Modify: `server/routes/csv-import.js` (upload, copy-paste, `mass-update-type`, `mass-update-people-type`)
- Modify: `server/routes/attendance.js` (`POST /:gatheringTypeId/:date/regulars`, ~2715)

**Interfaces:**
- Produces:
  - `regularGuard.evaluate({ active, operation, person }) -> null | { status: 403, body }`. Pure. `operation`
    is one of `'create-regular' | 'promote-to-regular' | 'restore'`. `person` (restore/promote only) is
    `{ peopleType, isLinked }`. Returns `null` when `active !== 'planning_center'`.
  - `regularGuard.check(churchId, operation, person?) -> Promise<null | {status, body}>`. Loads
    `getAuthority` and calls `evaluate`.

Rules for `evaluate` when PCO is active:
- `create-regular` → block.
- `promote-to-regular` on an unlinked person → block.
- `restore` of a linked person → block. Message: "Planning Center manages this person. Add them to a list in
  Planning Center and they'll be restored at the next sync." (Restoring a linked person on a list is
  pointless because the sync reactivates them.)
- `restore` of an unlinked regular → block unless the request restores them as a visitor.

These blocks apply regardless of `peopleEditingLocked`.

- [ ] **Step 1: Write failing tests** in `regularGuard.test.js`:
  - `evaluate allows everything when authority is none or elvanto`: `evaluate({active:'none',operation:'create-regular'}) === null`
  - `blocks creating regulars under planning_center`: result `.status === 403`, `.body.code === 'PCO_MODE_LOCKED'`
  - `blocks promoting an unlinked person`: `{operation:'promote-to-regular', person:{peopleType:'local_visitor', isLinked:false}}` → 403
  - `allows promotion of a linked person` (the sync's job): → `null`
  - `blocks restoring a linked person with list guidance`: `.body.error` contains `'add them to a list in Planning Center'`
  - `allows restoring an unlinked regular as a visitor`: `{operation:'restore', person:{peopleType:'regular', isLinked:false}, restoreAs:'local_visitor'}` → `null`; without `restoreAs` → 403
- [ ] **Step 2:** `cd server && node --test services/peopleSync/regularGuard.test.js`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement `regularGuard.js` per the Interfaces block. `isLinked` means the individual has a
  `people_sync_person_links` row for planning_center, or a non-empty `planning_center_id`; reuse
  `getManagedLinks` from `authority.js`.
- [ ] **Step 4:** Wire `check()` into each route before any write. Mass type updates check every target id, and
  reject the whole request if any would be blocked. The individuals restore endpoint accepts an optional
  `restoreAs: 'local_visitor' | 'traveller_visitor'` body field and sets `people_type` when present.
- [ ] **Step 5: Write a route-level DB test** `server/services/peopleSync/regularGuard.dbintegration.test.js`,
  following the pattern in `authority.dbintegration.test.js`. Under authority `planning_center` with
  `people_editing_locked = 0`:
  - `POST /api/attendance/:gt/:date/regulars` → 403;
  - `POST /api/individuals` with `peopleType: 'local_visitor'` → 201;
  - restore of a linked archived person → 403.
- [ ] **Step 6:** Run both tests (unit locally, dbintegration in the server container). Expected: PASS.
- [ ] **Step 7: Commit** `feat(sync): block LMPG-created regulars while Planning Center owns people`.

---

### Task 2: Client hides add-regular paths under PCO

**Files:**
- Modify: `client/src/utils/pcoLock.ts` (add `canAddRegulars(authorityProvider): boolean`)
- Modify: attendance add-regular UI in `client/src/pages/AttendancePage.tsx`, the People page add-person form,
  the CSV import page, and the people-type selector for unlinked people. Find each by the API calls Task 1
  guards.
- Test: `client/src/utils/pcoLock.test.ts`

**Interfaces:**
- Consumes: `peopleSyncSettings.authorityProvider` (already loaded via
  `GET /api/integrations/people-sync/settings`).
- Produces: `canAddRegulars(provider: 'none' | 'planning_center' | 'elvanto'): boolean`.

- [ ] **Step 1: Failing test:** `canAddRegulars('planning_center') === false`, `canAddRegulars('none') === true`.
- [ ] **Step 2:** Run `$DC exec client npx vitest run src/utils/pcoLock.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. In each UI path, when `false`:
  - remove the "regular" choice, leaving visitor choices;
  - show the line "Regulars come from your Planning Center lists.";
  - in the type selector for unlinked people, disable "Regular".
- [ ] **Step 4:** Run the test plus the existing tests for any component touched. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): hide add-regular options while Planning Center owns people`.

---

### Task 3: Authoritative-rules marker

**Files:**
- Modify: `server/config/schema.js` (`people_sync_settings`: add `authoritative_rules_confirmed_at TEXT`)
- Modify: `server/config/database.js` (`ensureProviderNeutralSyncSchema`: guarded `ALTER TABLE`)
- Modify: `server/services/peopleSync/authority.js`
- Test: `server/services/peopleSync/authority.dbintegration.test.js` (add cases)

**Interfaces:**
- Produces, in `authority.js`:
  - `getPeopleSyncPolicy(churchId)` additionally returns `authoritativeRulesConfirmed: boolean`;
  - `confirmAuthoritativeRules(churchId, conn?) -> Promise<void>` sets the column to `datetime('now')`;
  - `clearAuthoritativeRules(churchId, conn?)`, called from `disableAuthority` and when authority switches
    away from planning_center.

- [ ] **Step 1: Failing tests:**
  - `policy reports authoritativeRulesConfirmed false by default`;
  - `confirmAuthoritativeRules sets it true`;
  - `disableAuthority clears it`.
- [ ] **Step 2:** Run in the server container. Expected: FAIL.
- [ ] **Step 3:** Implement the column, migration and functions.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): add authoritative rules confirmation marker`.

---

### Task 4: Stored PCO directory with search and refresh

**Files:**
- Modify: `server/config/schema.js` + `database.js`. New table `planning_center_directory(church_id TEXT NOT NULL,
  external_person_id TEXT NOT NULL, first_name TEXT, last_name TEXT, status TEXT, is_child INTEGER,
  household_ids TEXT, household_names TEXT, fetched_at TEXT NOT NULL, PRIMARY KEY (church_id, external_person_id))`
  plus index on `(church_id, last_name, first_name)`.
- Create: `server/services/planningCenter/directoryStore.js`
- Test: `server/services/planningCenter/directoryStore.dbintegration.test.js`
- Modify: `server/services/peopleSync/orchestrator.js` (after a complete `fetchReconciliationSnapshot`, ~1011)
- Modify: `server/routes/integrations.js` (two routes)

**Interfaces:**
- Produces:
  - `directoryStore.replaceDirectory(churchId, people, fetchedAt) -> Promise<{count}>`. One transaction:
    delete the church's rows, insert projected rows. `people` is normalized PCO people
    (`{id, firstName, lastName, state, child, householdIds}`) plus a `householdNamesById: Map`.
  - `directoryStore.searchDirectory(churchId, query, { limit = 20 }) -> Promise<Array<{externalPersonId, firstName,
    lastName, status, isChild, householdNames: string[], linkedIndividualId: number|null}>>`. Case-insensitive
    prefix match on first name, last name and "first last". `linkedIndividualId` comes from
    `people_sync_person_links`.
  - `directoryStore.getDirectoryFetchedAt(churchId) -> Promise<string|null>`.
  - Route `GET /api/integrations/planning-center/directory/search?q=` → `{ results, fetchedAt }`. Admin only;
    returns 400 if `q` is shorter than 2 characters.
  - Route `POST /api/integrations/planning-center/directory/refresh` → runs
    `adapter.fetchReconciliationSnapshot`, then `replaceDirectory`, and returns `{ count, fetchedAt }`. Admin
    only; reject with 409 if a refresh is already running for the church.

- [ ] **Step 1: Failing tests:**
  - `replaceDirectory stores only allowed columns`: insert a person with `email`; assert the table has no
    email column and the row has `first_name`.
  - `replaceDirectory replaces previous rows`.
  - `searchDirectory matches "jo sm" against "John Smith"` and `marks linked people`.
  - `rows are isolated per church`.
- [ ] **Step 2:** Run in the server container. Expected: FAIL.
- [ ] **Step 3:** Implement the store, routes, and the orchestrator hook. Call `replaceDirectory` whenever
  `directorySnapshot` is complete. Ignore store failures with a `logger.warn`, so a cache write can't fail a
  sync.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(pco): persist a searchable Planning Center directory`.

---

### Task 5: Persist list membership and warn before deleting or disabling a list

**Files:**
- Modify: `server/config/schema.js` + `database.js`. New table `people_sync_source_members(church_id TEXT NOT NULL,
  provider TEXT NOT NULL, batch_id INTEGER NOT NULL, external_person_id TEXT NOT NULL, recorded_at TEXT NOT NULL,
  PRIMARY KEY (church_id, provider, batch_id, external_person_id))`.
- Create: `server/services/peopleSync/sourceMembers.js`
- Test: `server/services/peopleSync/sourceMembers.dbintegration.test.js`
- Modify: `server/services/peopleSync/orchestrator.js`. After a run whose every source snapshot is complete,
  record `memberIdsByBatch`.
- Modify: `server/routes/integrations.js` (new route)
- Modify: `client/src/components/integrations/PlanningCenterIntegrationPanel.tsx` (delete), and the disable
  control in `client/src/components/planningCenter/PlanningCenterBatchEditor.tsx`

**Interfaces:**
- Produces:
  - `sourceMembers.recordBatchMembers(churchId, provider, batchId, externalIds: string[])`: replaces that
    batch's rows.
  - `sourceMembers.countOnlyInBatch(churchId, provider, batchId) -> Promise<number>`: active linked regulars
    whose external id is in this batch and in no other **enabled** batch.
  - Route `GET /api/integrations/planning-center/sync-batches/:id/removal-impact` → `{ onlyOnThisList: number }`.
- The client fetches removal impact before deleting or disabling. It shows a confirmation: "N people are only on
  this list. They'll be archived at the next sync." When N is 0 it confirms without the archive line. This
  replaces the current zero-confirmation delete.

- [ ] **Step 1: Failing tests:**
  - `countOnlyInBatch excludes people on another enabled list`;
  - `counts people whose other list is disabled`;
  - `ignores visitors and unlinked people`.
- [ ] **Step 2:** Run in the server container. Expected: FAIL.
- [ ] **Step 3:** Implement the table, module, orchestrator hook, route and client confirmation.
- [ ] **Step 4:** Run the server test plus `$DC exec client npx vitest run src/components/integrations`. Expected:
  PASS.
- [ ] **Step 5: Commit** `feat(sync): warn how many people a list removal will archive`.

---

### Task 6: Classify not-found regulars at turn-on and in the setup review

**Files:**
- Create: `server/services/peopleSync/notFoundRegulars.js`
- Test: `server/services/peopleSync/notFoundRegulars.test.js`
- Modify: `server/services/peopleSync/orchestrator.js`:
  - `trigger: 'authority_switch'` and a new `trigger: 'setup_review'` both fetch the full directory (relax
    the `orchestrator.js:1010` condition for these two triggers);
  - populate `plan.unmatchedLocalRegulars` after `addOutsideSourceArchiveProposals`.

**Interfaces:**
- Produces: `classifyUnlinkedRegulars({ individuals, personLinks, directorySnapshot, memberExternalIds: Set<string>,
  pendingIndividualIds: Set<number> }) -> Array<{ id: string, individualId: number, group: 'in_pco_off_list' |
  'not_in_pco', externalPersonId: string | null }>`.
  - Considers active individuals with `peopleType === 'regular'` and no planning_center link.
  - Skips `pendingIndividualIds`: individuals named by any pending identity suggestion in `linkPeople`,
    `ambiguousPeople` or visitor matches.
  - `in_pco_off_list`: unique exact-name match in `directorySnapshot.people`, with status active, that is
    neither in `memberExternalIds` nor linked. Reuse `exactName` logic from `outsideSourceReview.js` (export
    it).
  - Everyone else: `not_in_pco`.
  - `id` is `` `unmatchedLocalRegulars:${individualId}` ``. Output is sorted by `individualId`.
- The not-found step **replaces** the `outside_all_sync_sources` archive proposals for unlinked people on
  these two triggers. Strip `plan.archive` entries with `reason === 'outside_all_sync_sources' && linkRequired`,
  so one person never appears twice.

- [ ] **Step 1: Failing tests:**
  - `classifies an unlinked regular with a unique off-list directory match as in_pco_off_list`;
  - `classifies no match or a duplicate-name match as not_in_pco`;
  - `ignores visitors even when their name matches an off-list PCO person` (Review Focus 3);
  - `ignores linked, inactive, and pending-suggestion people`.
- [ ] **Step 2:** `cd server && node --test services/peopleSync/notFoundRegulars.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement the module and orchestrator wiring.
- [ ] **Step 4:** Run the unit tests, plus `orchestrator.test.js` and `outsideSourceReview.test.js` in the
  server container. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): classify regulars not found in Planning Center`.

---

### Task 7: Not-found decisions: validate, apply, confirm the marker

**Files:**
- Create: `server/services/peopleSync/notFoundDecisions.js`
- Test: `server/services/peopleSync/notFoundDecisions.test.js`; extend
  `server/services/peopleSync/apply.dbintegration.test.js`
- Modify: `server/services/peopleSync/apply.js` (`validateSelections` ~265, and the apply transaction)
- Modify: `server/services/peopleSync/orchestrator.js` (call `confirmAuthoritativeRules` in the same
  transaction after a complete authority-switch or setup-review apply)
- Modify: `server/routes/integrations.js` (`POST /planning-center/setup-review` starts a `setup_review` run,
  using the same background job + polling shape as `sync/plan?background=1`)

**Interfaces:**
- Consumes: `plan.unmatchedLocalRegulars` (Task 6); `confirmAuthoritativeRules` (Task 3).
- Produces:
  - Selections field `notFoundDecisions: Record<string /* individualId */, { action: 'link', externalPersonId:
    string } | { action: 'archive' } | { action: 'keep_visitor' }>`.
  - `validateNotFoundDecisions(plan, selections) -> Map<number, decision>`. It throws when:
    - any row lacks a decision ("decide later" isn't allowed);
    - an `in_pco_off_list` row chooses `link`;
    - a `link` targets an external id already linked, or chosen twice;
    - the target is absent from the directory.
  - Apply: `link` creates the link through the same path as identity links (audited, `planning_center_id`
    set); `archive` sets `is_active = 0`; `keep_visitor` sets `people_type = 'local_visitor'`.
- The marker is confirmed only when the apply completes with zero `unmatchedLocalRegulars` left undecided. An
  empty not-found list still confirms (the one-click case).

- [ ] **Step 1: Failing unit tests:**
  - `rejects missing decisions`;
  - `rejects link for in_pco_off_list rows`;
  - `rejects linking one PCO person twice`;
  - `accepts one decision per row`.
- [ ] **Step 2: Failing DB tests:**
  - `apply links, archives and converts to visitor per decision`;
  - `apply confirms authoritative rules after a setup review`;
  - `stale review is rejected when a target was linked after the plan was signed` (Review Focus 5, server side).
- [ ] **Step 3:** Run both. Expected: FAIL.
- [ ] **Step 4:** Implement. Include `notFoundDecisions` in the digest/selection signing that
  `identityDecisions` already uses.
- [ ] **Step 5:** Run both. Expected: PASS.
- [ ] **Step 6: Commit** `feat(sync): require a decision for every regular not found in Planning Center`.

---

### Task 8: Client not-found step, directory picker, setup banner

**Files:**
- Create: `client/src/components/peopleSync/PcoPersonPicker.tsx` (+ `.test.tsx`)
- Create: `client/src/components/peopleSync/NotFoundRegularsStep.tsx` (+ `.test.tsx`)
- Modify: `client/src/components/peopleSync/AuthorityReviewWorkspace.tsx` (render the step; block apply until
  complete)
- Modify: `client/src/components/integrations/PlanningCenterIntegrationPanel.tsx` (banner when
  `!authoritativeRulesConfirmed`, opening route `/app/settings/integrations/planning-center/setup-review`)
- Modify: `client/src/services/api.ts` (`searchPlanningCenterDirectory(q)`, `refreshPlanningCenterDirectory()`,
  `startPlanningCenterSetupReview()`)
- Modify: client router (new route reusing the review page shell)

**Interfaces:**
- Consumes: Task 4 routes, Task 7 `notFoundDecisions` shape, `peopleSyncSettings.authoritativeRulesConfirmed`
  (expose it in `GET /api/integrations/people-sync/settings` as part of this task).
- Produces:
  - `<PcoPersonPicker onSelect={(p: {externalPersonId, firstName, lastName}) => void} />`. Debounced search
    (≥ 2 characters), a "Refresh now" button that shows "Updated <relative time>", and already-linked results
    shown disabled with "Linked to <name>".
  - `<NotFoundRegularsStep rows decisions onChange />`, with two sections:
    - "In Planning Center, but on none of your lists": default Archive, or Keep as visitor. Helper text:
      "To keep them as a regular, add them to a list in Planning Center and refresh."
    - "Not found in Planning Center": Link to a PCO person (opens the picker), Archive, or Keep as visitor.
  - Linking a picked person who isn't a member of any enabled list shows: "This person isn't on any of your
    lists, so they'll be archived at the next sync unless you add them to a list in Planning Center."
  - Banner copy: "Finish setting up: N regulars weren't found in Planning Center." When N is 0: "Planning
    Center now decides who's a regular. People on none of your lists will be archived automatically." with a
    "Confirm" button.

- [ ] **Step 1: Failing tests:**
  - `apply stays disabled until every row has a decision`;
  - `off-list rows default to archive`;
  - `picker shows linked people as disabled`;
  - `banner hidden once authoritativeRulesConfirmed`.
- [ ] **Step 2:** Run `$DC exec client npx vitest run src/components/peopleSync`. Expected: FAIL.
- [ ] **Step 3:** Implement, following the existing review component styles (`ReconciliationDecisions.tsx`).
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): add the not-found step and Planning Center person picker`.

---

### Task 9: Off-list linked regulars are archived automatically

**Files:**
- Modify: `server/services/peopleSync/plan.js` (~line 274, the "retain their local lifecycle" branch)
- Modify: `server/services/peopleSync/orchestrator.js` (pass `settings.authoritativeRulesConfirmed` into
  `computePeopleSyncPlan`)
- Test: `server/services/peopleSync/plan.test.js`

**Interfaces:**
- Consumes: `input.settings.authoritativeRulesConfirmed: boolean` (Task 3, via `getSyncSettings`).
- Produces: `plan.archive` entries `{ id: actionId('archive', externalPersonId, individualId), externalPersonId,
  individualId, reason: 'outside_all_sync_sources', automatic: true }` when **all** hold:
  - `input.provider === 'planning_center'` and `input.authoritative`;
  - `authoritativeRulesConfirmed`;
  - the link is established;
  - PCO state is active;
  - the person isn't in `populationIds`;
  - the local person is active with `peopleType === 'regular'`.

  Otherwise the existing "retain" behaviour is kept.

- [ ] **Step 1: Failing tests:**
  - `archives an established off-list regular once rules are confirmed`: one archive, `automatic === true`;
  - `keeps today's behaviour before confirmation`: no archive;
  - `never archives an off-list visitor`;
  - `does not archive a review-only suggested link`;
  - `reactivates an archived regular who is back on a list` (existing `provider_reappearance`; assert it
    still applies).
- [ ] **Step 2:** `cd server && node --test services/peopleSync/plan.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement. Confirm `orchestrator.js` `hasHeldItems` treats automatic archives as not held
  (it filters `!action.automatic`). No change should be needed there.
- [ ] **Step 4:** Run `plan.test.js`, `reconciliation.test.js`, then `orchestrator.test.js` in the container.
  Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): archive regulars on no Planning Center list automatically`.

---

### Task 10: Guardrails for silent archiving

**Files:**
- Create: `server/services/peopleSync/archiveGuardrails.js`
- Test: `server/services/peopleSync/archiveGuardrails.test.js`
- Modify: `server/services/peopleSync/orchestrator.js` (apply the guardrail to the plan before
  `hasHeldItems`/apply, for every trigger)
- Modify: `server/services/peopleSync/reviewNotification.js` + `people_sync_settings` (add
  `last_held_archive_digest TEXT`, schema + guarded migration)

**Interfaces:**
- Produces:
  - `holdUnsafeArchives(plan, { activeLinkedRegularCount: number, allSourcesHealthy: boolean, syncEnabled:
    boolean }) -> { plan, held: null | 'unhealthy_source' | 'sync_paused' | 'mass_archive' }`. When held, every
    archive with `reason === 'outside_all_sync_sources'` loses `automatic`. Terminal-state archives are left
    alone.
  - Constants `MASS_ARCHIVE_SHARE = 0.10`, `MASS_ARCHIVE_MIN = 5`; trip when `count > MASS_ARCHIVE_MIN && count
    > activeLinkedRegularCount * MASS_ARCHIVE_SHARE`.
  - `allSourcesHealthy` is false if any enabled batch snapshot is incomplete or has `sourceStatus` in
    `missing | error`, or `operationalState === 'source_review_required'`.
  - `notifyReviewRequired` skips sending when the held set's digest (sorted held archive ids, sha256) equals
    `last_held_archive_digest`, and stores the new digest when it sends.

- [ ] **Step 1: Failing tests:**
  - `holds all off-list archives when one source returned incomplete` (Review Focus 1);
  - `holds when archiving 6 of 40` (15% and > 5);
  - `allows 5 of 20` (25% but not > 5);
  - `allows 6 of 100` (6%);
  - `leaves terminal-state archives automatic`;
  - `deleting the only list holds instead of archiving everyone` (Review Focus 2: all linked off-list).
- [ ] **Step 2:** `cd server && node --test services/peopleSync/archiveGuardrails.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement, plus a DB test in `reviewNotification.dbintegration.test.js`: `second run with the
  same held set sends no notification`.
- [ ] **Step 4:** Run both. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): hold silent archives on bad reads and mass changes`.

---

### Task 11: Banner for regulars unlinked after setup

**Files:**
- Modify: `server/routes/integrations.js`: `GET /planning-center/unlinked-regulars` → `{ count }`, counting
  active unlinked regulars. Only meaningful when the marker is set.
- Modify: `client/src/components/integrations/PlanningCenterIntegrationPanel.tsx`
- Test: extend `client/src/components/integrations/*.test.tsx` (or create
  `PlanningCenterIntegrationPanel.test.tsx`)

**Interfaces:**
- Consumes: Task 8's setup-review route (the same step lists just these people).
- Banner copy when count > 0 and the marker is set: "N regulars aren't linked to Planning Center. They won't be
  archived automatically until you decide." Link: "Review them".

- [ ] **Step 1: Failing test:** `shows the unlinked banner only when count > 0 and rules are confirmed`.
- [ ] **Step 2:** Run in the client container. Expected: FAIL.
- [ ] **Step 3:** Implement the route and banner.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): surface regulars that lost their Planning Center link`.

---

### Task 12: Link to a Planning Center person from the People page

**Files:**
- Modify: `server/routes/integrations.js`: `POST /planning-center/links` with body `{ individualId,
  externalPersonId }`. Admin only.
- Create: `server/services/peopleSync/manualLink.js` (+ `manualLink.dbintegration.test.js`)
- Modify: People page person actions (admin only, unlinked regulars and visitors): "Link to Planning Center
  person…" opens `PcoPersonPicker`.

**Interfaces:**
- Consumes: `PcoPersonPicker` (Task 8), `directoryStore.searchDirectory` (Task 4).
- Produces: `manualLink.linkPerson(churchId, { individualId, externalPersonId, actorUserId }) -> Promise<{
  linked: true }>`. It writes the link via the same link repository function the apply path uses (look up
  `linkRepository.js`) and writes an audit row. It throws an error with code `PCO_ALREADY_LINKED` (HTTP 409,
  message "That Planning Center person is already linked to <name>.") if either side is already linked.
  Visitors are linked as they are; the next sync promotes them.

- [ ] **Step 1: Failing DB tests:**
  - `links an unlinked regular`;
  - `refuses a PCO person already linked to someone else` (Review Focus 5);
  - `refuses an individual already linked`;
  - `isolates churches`.
- [ ] **Step 2:** Run in the server container. Expected: FAIL.
- [ ] **Step 3:** Implement the module, route and People page action. Show the Task 8 off-list warning when the
  picked person isn't on an enabled list.
- [ ] **Step 4:** Run server and client tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): link LMPG people to Planning Center from the People page`.

---

### Task 13: Show automatic archive and restore counts on each list

**Files:**
- Modify: `server/services/peopleSync/batchRepository.js` `recordBatchResult` (~468), so `last_sync_result`
  stores JSON `{ status, counts }`, where `counts` uses the existing `PCO_SYNC_RESULT_LABELS` keys
  (`archive`, `reactivate`, …).
- Modify: `server/services/peopleSync/scheduler.js` (~197) and the interactive apply path to pass `counts`.
- Modify: `client/src/components/integrations/PlanningCenterIntegrationPanel.tsx` `formatLastSyncResult`
  (accept the new shape; still accept legacy plain strings).
- Test: `server/services/peopleSync/batchRepository.dbintegration.test.js`, plus a client unit test for
  `formatLastSyncResult`.

**Interfaces:**
- Produces: `last_sync_result` JSON. The batches API returns `lastSyncResult: { status, counts } | string`.

- [ ] **Step 1: Failing tests:**
  - `recordBatchResult stores counts`;
  - `formatLastSyncResult renders "3 people archived · 1 person reactivated"`;
  - `formatLastSyncResult still renders legacy "applied"`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): show automatic archive counts on each list`.

---

### Task 14: Whole-branch verification

- [ ] **Step 1:** In the server container, run
  `node --test services/peopleSync/ services/planningCenter/`. Expected: `fail 0`. Report any failure by name.
- [ ] **Step 2:** In the client container, run `npm test`. Expected: all pass.
- [ ] **Step 3:** Rebuild the dev stack (`$DC build server client && $DC up -d`) and check logs for errors.
- [ ] **Step 4:** Manual check against the dev data:
  - open the Planning Center panel and see the setup banner;
  - run the setup review and see the two groups;
  - confirm, then build a review: off-list linked regulars show as automatic archives, not decisions;
  - adding a regular on the attendance page is refused.
