# Planning Center as the authoritative people source

**Date:** 2026-12-02
**Status:** Ready for approval
**Area:** `server/services/peopleSync/*`, `server/services/planningCenter/*`, people routes, PCO admin UI

## Intent

A church that turns on Planning Center (PCO) people sync wants Planning Center to manage its people. The
lists the church picks decide who appears in Let My People Grow (LMPG). Today the sync still leaves a lot
of work on the LMPG side. The admin at CRC South Tas had to archive people by hand who were on no list
but had been added to LMPG at some point.

The intended model: **turning PCO sync on is the one moment that needs a person.** LMPG matches the people
it already has to their PCO records, asks about anyone it can't find, and from then on PCO is trusted.
Membership changes happen without anyone reviewing them.

## Goals

- After turn-on, PCO owns **regulars**:
  - on at least one enabled list → active regular in LMPG (restored automatically if archived);
  - on no enabled list → archived automatically;
  - inactive/terminal in PCO → archived automatically (already true today).
- These lifecycle changes apply **without review**, on both the scheduled sync and Review & sync.
- At turn-on, a one-time warning lists every active LMPG regular who can't be found in PCO. The admin
  must decide for each one: **link to a PCO person**, **archive**, or **keep as visitor**.
- Admins can manually link an LMPG person to *any* PCO person, using a stored copy of the church's PCO
  directory so search is instant.
- Adding or promoting regulars in LMPG is blocked while PCO is the people source. Visitors can still be
  added everywhere.
- Saving a list keeps going straight to the single, all-lists Review & sync (already true; keep it).

## Non-goals

- **Visitors are never archived by the sync.** LMPG owns visitors.
- No automatic merging of a visitor into a PCO person. The existing review suggestion
  (`matcher.js`, `visitorMatches`) stays a review item. Accepting it links the *existing* visitor record,
  which moves it to regular and keeps its attendance, so no data merge is needed.
- No change to how identity matching works (name + household corroboration). Ambiguous or name-only
  matches still wait for review.
- No change to Elvanto.
- No change to what the "Lock People page editing" toggle does for *linked* people (name/age edits,
  merges, etc.).

## Anti-goals (would make this a failure even if it technically works)

- **Silent mass archiving from a bad read.** A failed, partial, or empty PCO fetch, a list that disappears,
  or a token problem must never archive a large part of the church without anyone seeing it.
- Archiving a visitor.
- Archives that can't be traced: every automatic archive/restore must be in the run history and audit
  trail like any other sync change.
- Any irreversible step. Archive stays a soft archive (`is_active = 0`), and attendance history is
  kept.

## How it works today (facts the builder needs)

- **Authority**: `people_sync_settings` / `services/peopleSync/authority.js`. `getAuthority(churchId).active`
  is `'planning_center'` when PCO is the people source. `getPeopleSyncPolicy` returns `syncEnabled` and
  `peopleEditingLocked`.
- **Linked people who leave every list are deliberately left alone**: `plan.js` ~line 274, comment "Linked
  people outside all configured sources retain their local lifecycle". Only terminal PCO states archive
  (`plan.archive`, `automatic: true` when the link is established).
- **"Outside all lists" archive suggestions** exist in `outsideSourceReview.js`
  (`reason: 'outside_all_sync_sources'`). They are:
  - only for active regulars;
  - only when the person is linked, or has a unique exact-name match in the full PCO directory;
  - never automatic (`archive` is in `HELD_REVIEW_BUCKETS`, `orchestrator.js:74`);
  - never computed on scheduled or authority-switch runs: the full directory snapshot is only fetched
    when `trigger` is not `'scheduled'` / `'authority_switch'` (`orchestrator.js:1010`).
- **People in LMPG but not in PCO at all** are never touched. They're only counted
  (`coverage.unlinkedActiveLocalRegulars`, shown in `SyncPlanSections.tsx`).
- **Held items mark a run `review_required`** (`orchestrator.js:483`, `hasHeldItems`), and scheduled runs
  send a review notification.
- **Manual linking exists only from the PCO side.** In the review, a PCO person on a list can be pointed
  at a different LMPG person (`reviewContext.manualCandidateIndividualIds`, `linkCorrections`). There is
  no way to start from an LMPG person and search all of PCO.
- **PCO people cache**: an in-memory 10-minute cache in `planningCenterSync.js`. There is no persisted
  directory. `metadataCache.js` is the existing pattern for a persisted PCO cache (filter-picker metadata).
- **Turn-on** is the authority-switch flow (`trigger: 'authority_switch'`, `AuthorityReviewWorkspace`,
  route `/app/settings/integrations/planning-center/authority-review`).
- **Where regulars can be created or promoted today**, and whether that's guarded:

  | Entry point | Guarded today? |
  |---|---|
  | `POST /api/individuals` (`individuals.js:793`) | Only when `peopleEditingLocked` is on |
  | `POST /api/families` non-visitor (`families.js:294`) | Only when `peopleEditingLocked` is on |
  | CSV / copy-paste import (`csv-import.js:17`) | Only when `peopleEditingLocked` is on |
  | `POST /api/attendance/:gt/:date/regulars` (`attendance.js:2715`, inserts `people_type 'regular'`) | **No** |
  | `PUT /api/individuals/:id` with `peopleType: 'regular'` on an unlinked person (`individuals.js:898`) | **No** (the lock only covers linked people) |
  | `PUT /api/csv-import/mass-update-people-type` / `mass-update-type` | **No** |
  | `POST /api/individuals/:id/restore` on an unlinked archived regular (`individuals.js:1076`) | **No** (only linked people with the lock on) |
  | `POST /api/individuals/:id/restore` on a linked person on no enabled list | Only with the lock on |
  | Onboarding inserts | n/a, runs before PCO is on |

## Approaches considered

**A. Build it into the existing sync engine — chosen.** Change the lifecycle rule in `plan.js`. Let the
outside-all-lists logic act automatically when it's clear-cut and run on schedule. Add the turn-on warning
as a step of the existing authority review. Add a persisted PCO directory for search. Enforce "no new
regulars" on the server. *Trade-off:* careful work in a dense, heavily tested engine, but every change goes
through the existing plan, digest, run history, audit and undo machinery.

**B. A separate cleanup sweep after each sync.** Archive any active regular not linked to a list member
once the sync has applied. Rejected: it bypasses the plan, so archives don't show in review or run history.
It would also trip the engine's "nothing changed between review and apply" checks. Matching and eligibility
bugs have shipped in this feature before, so untraceable silent changes are the wrong direction.

**C. Auto-accept today's outside-all-lists suggestions.** Rejected as incomplete: it only catches people
with an exact unique name match in PCO, and misses the people who aren't in PCO at all (the ones archived
by hand at CRC South Tas). It's a slice of A.

## Design

### 1. Lifecycle rules once PCO is authoritative

For every **established** link (existing `automaticLinks` notion) to an active regular:

- **On ≥1 enabled list, PCO active** → stays/becomes active (`reactivate`, automatic).
- **On no enabled list, PCO active** → `archive` with a new reason, `outside_all_sync_sources`
  (reuse the existing reason), marked `automatic: true`.
- **PCO terminal state** → unchanged (already automatic).

Replace the "retain their local lifecycle" branch in `plan.js` with the archive rule above, for regulars
only. Visitors and anyone whose `people_type` isn't `regular` are skipped.

Unlinked active regulars should not exist after turn-on (see §2 and §4). If one appears anyway (for
example, a link removed through `IdentityRemovalDialog` or a correction), it is **never auto-archived**.
It shows in a persistent "Not linked to Planning Center" banner on the PCO panel, which opens the same
not-found step (§2) for just those people. The §2 marker stays set, so automatic archiving continues for
everyone else. These people are **not** held review items, so they don't make runs `review_required` or
send nightly notifications.

Non-established links (review-only suggestions, name-only matches, ambiguous people) keep today's
behaviour: held for review.

### 2. The turn-on review: "Not found in Planning Center"

A new required step in the authority review, shown after matching.

**The step needs a full-directory read.** Today, turn-on (`trigger: 'authority_switch'`) skips the full
PCO read (`orchestrator.js:1010`) and only matches against list members (`memberOnlyMatcherResult`). Turn-on
(and the standalone version of this step) must do the full-directory read. That read also fills the stored
directory (§3), so it isn't wasted. Using it, the step splits unlinked active regulars into two groups:

- **In Planning Center, but on none of your lists**: a unique exact-name match in the directory, as
  `outsideSourceReview.js` does today. Default: **Archive**. Also offered: **Keep as visitor**. The row
  explains that to keep them as a regular, add them to a list in Planning Center and refresh.
- **Not found in Planning Center**: everyone else. Choices: **Link to a PCO person** (search, §3),
  **Archive**, **Keep as visitor** (sets `people_type` to `local_visitor`).

Rules:

- There is no "decide later": an undecided regular would sit outside the rules forever.
- **Linking to a PCO person who is on no enabled list** is allowed but shows a warning: "This person isn't
  on any of your lists, so they'll be archived at the next sync unless you add them to a list in Planning
  Center." The same warning applies on the People page (§3).
- **Pending match suggestions** (name-only, ambiguous, visitor matches) in the same review are handled in
  their own sections. A person with a pending suggestion doesn't appear in this step. Accepting the
  suggestion counts as their link. Rejecting it moves them into this step within the same review, so the
  step's rows follow decisions made elsewhere in the review. This replaces the role of the existing
  `unmatchedLocalRegulars` bucket for authoritative PCO; the builder decides whether to reuse or replace
  that bucket.
- The turn-on can't finish until every row has a decision. The decisions apply in the same reviewed apply
  as the rest of the authority review, and are covered by the plan digest and stale-review checks like the
  other decisions.

**Churches already running PCO sync** (e.g. CRC South Tas) never pass through turn-on again. For them:

- Store a per-church marker, e.g. `people_sync_settings.authoritative_rules_confirmed_at` (nullable).
- While it's null, the new automatic archiving of §1 is **off**, and the Planning Center settings panel
  shows a banner: "Finish setting up: N regulars weren't found in Planning Center." The banner opens the same
  not-found step as a standalone review.
- Completing that step (or completing a fresh turn-on) sets the marker. From then on, §1 runs
  automatically.
- If there are zero not-found regulars, the step is a one-click confirmation that explains the new rules
  ("people on no list will now be archived automatically") before setting the marker.

### 3. Stored PCO directory and manual linking

- New per-church table (in `config/schema.js`, additive), e.g. `planning_center_directory`, holding the
  minimum needed to search and show a person:
  - PCO person id, first/last name, status, child flag;
  - household id(s) and name;
  - `fetched_at`.

  No emails, phones or custom fields (matching never uses them, and it limits stored personal data).
- Refreshed from the full-directory read whenever a sync performs one, plus on demand.
- **Search endpoint** (PCO routes): name search over the stored directory. Returns whether each PCO person
  is already linked, and to whom.
- **Refresh now** button next to the search box, for someone added to PCO minutes ago.
- **Where manual linking appears:**
  - the not-found step (§2);
  - the People page, on an unlinked regular or a visitor (admin only), as "Link to Planning Center
    person…".

  Linking from the People page creates the link through the same link/correction path the review uses, so
  it is audited and digest-safe. A visitor linked this way becomes a regular at the next sync, as with the
  existing visitor-match acceptance.
- Linking to a PCO person who is already linked to someone else is refused with a clear message (one PCO
  person ↔ one LMPG person, as today).

### 4. Blocking regulars in LMPG

While `getAuthority(...).active === 'planning_center'`, **regardless of the "Lock People page editing"
toggle**:

- Reject creating a regular, changing an unlinked person's type to regular, or restoring an unlinked
  archived regular (restoring them *as a visitor* is allowed) at every entry point in the table above. Return 403 with the existing `lockedResponse` shape/code so the client shows the existing
  locked message.
- Client: hide or disable "add regular" options (attendance page add-regular, People page add,
  CSV import for regulars, type → regular on unlinked people). Show a one-line explanation pointing to
  Planning Center. Visitor flows are unchanged.
- The sync itself (`peopleSync/apply.js`) still creates and promotes regulars. The block applies to user
  actions only.

### 5. Guardrails for silent archiving

Automatic archiving under §1 only happens when all of these hold; otherwise those archives are **held for
review** and the run is `review_required`, with a notification:

- every enabled list was read completely in this run (existing completeness checks), and none is in
  `source_review_required` / `missing` / `error`;
- people sync is enabled (`syncEnabled`) and the §2 marker is set;
- the run would archive no more than a safety threshold of the church's active linked regulars.
  Builder's call on the exact number; suggested: hold if more than 10% **and** more than 5 people.

When archives are held, the admin can **approve** them or **leave them for now**. Leaving them isn't
stored as a permanent "keep". The held set comes back on the next run, but the notification is sent only
once per distinct held set, not every night. A held set usually clears itself on the next complete read
if it was caused by a bad read.

Deleting or disabling a list makes its people off-list. The delete/disable confirmation must say how many
people are on no other list and will be archived at the next sync. The threshold above still applies.

### 6. Visibility

- Automatic archives/restores appear in run history and the existing results line on each list
  ("Last run …: 3 people archived · 1 person reactivated").
- They do **not** appear as review decisions and don't make the run `review_required` (unless held by §5).

### 7. Keep: list edits go to the global review

Saving a list already navigates to the single all-lists Review & sync when PCO is authoritative
(`PlanningCenterIntegrationPanel.tsx`, `onSaved`), and there is no per-list "Run now" in the UI. Keep this.
`integrationsAPI.runBatchNow` remains an alias for building the review and should not get a UI entry point.

## Decided in conversation

- Visitors are never archived by the sync; a visitor who later appears in PCO is handled by the existing
  link suggestion (no merge).
- Regulars can't be added or promoted in LMPG while PCO is the people source.
- At turn-on, unfound regulars get a required warning step with link / archive / keep as visitor.
- Manual linking from the LMPG side, backed by a stored copy of the PCO directory.
- Saving a list goes straight to the one Review & sync for all lists.
- Approach A.
- **Lists are the only way to stay a regular.** There are no exceptions or stored "keep" choices in
  LMPG. Restoring an auto-archived linked person who is on no enabled list is blocked, whatever the
  "Lock People page editing" toggle says. The message tells the admin to add them to a list in Planning
  Center. Restoring them as a visitor isn't offered for a linked person.

## My calls (correct if wrong)

- Automatic archiving also runs on the scheduled sync, not only when someone opens Review & sync.
- No "decide later" option at turn-on.
- Existing PCO churches get a banner and the same not-found step; automatic archiving waits until they
  finish it.
- The "no new regulars" block is independent of the "Lock People page editing" toggle.
- Manual linking is also available on the People page (admin only).
- The stored directory keeps names, status, child flag and households only.
- §5 guardrails, including a mass-archive threshold and a warning when deleting/disabling a list.
- Turn-on does a full PCO directory read, so the step can separate "in PCO but on no list" from "not in PCO".
- An unlinked regular who appears after setup is never auto-archived. They show in a banner, without
  notifications, and automatic archiving keeps running for everyone else.
- Restoring an unlinked archived regular is blocked (restoring as a visitor is allowed).
- Held archives can be left for now, which isn't remembered, with one notification per distinct held set.
- People with pending match suggestions are handled in those sections, not in the not-found step.

## Left to the builder

- Exact table/column names and migration shape (additive only, per project convention).
- The mass-archive threshold value.
- How the directory refresh is scheduled within existing sync runs (it must not add a second full read
  when the run already does one).
- UI layout of the not-found step and the People page link dialog, following existing review components.
- Splitting the work into phases. Suggested order: §4 block → §3 directory + search → §2 not-found step
  and marker → §1 rule + §5 guardrails → §6 visibility.
