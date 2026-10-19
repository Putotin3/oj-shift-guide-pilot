# Performance and schedule UI patch for review

This document records the completed pre-deployment review. The user subsequently
authorized deployment; execution and live verification are recorded separately.

Base: `f012347cdda195c66f39df0c3f665022dd191ccf` in
`Putotin3/oj-shift-guide-pilot`. Local branch: `perf/focused-load-review`.
Prepared in a fresh checkout; no unrelated local changes were touched.
At review preparation, no commit, push, pull request, deployment, production data/configuration change,
hosting change, credential rotation or authentication/TLS weakening was performed.

## Changes

- `server.mjs`, `lib/session-maintenance.mjs`: remove the unconditional session
  DELETE from ordinary HTTP requests. Once listening, run at most one sweep per
  minute, deleting at most 500 expired rows per sweep. Skip overlapping ticks,
  log a sanitized failure, retry on a later tick, and drain work before DB close.
  Expiry, deactivated-account checks, targeted invalid-session deletion, CSRF,
  logout and revocation still run through the existing authentication code.
  Maintenance uses the existing adapter transaction and global advisory write lock.
- `server.mjs`: batch tasks for authorized shift rows in groups of 400 IDs.
  Batch tour assignments, report status and validated photo references through
  joins, plus one company-scoped type lookup. Apply this to tour lists and own
  tour reports. Preserve parent ordering, task ordering, assignment ordering,
  fallback colors, permissions, publication filters and JSON payloads. Existing
  single-record mutation/audit serialization and sequential mutation loops remain.
- `index.html`: display authenticated identity/logout before schedule or optional
  requests complete. Load the current month and one next own shift beyond that
  month, using a new `next=1` list option with `LIMIT 1`. This retains distant
  next-shift visibility without downloading a year of shifts. Staff and visible
  schedule reads are independent after authorization. Load optional panels after
  visible schedule rendering, reuse identity for notifications, remove duplicate
  availability/month requests, and load the staff day board when opened.
- `manager.html`: reuse the resolved identity for company branding and notification
  CSRF, start optional initialization after role resolution, and remove duplicate
  Today/review-queue requests already initiated by `switchView`.
- `tests/`: regression tests use the actual server HTTP callback and functions
  extracted with Acorn, avoiding startup seeds, private storage and production
  connections. Browser boot tests execute the actual boot expressions with
  controlled fetch/DOM seams. No production credentials or staff data are used.
- `package.json`, `package-lock.json`: pin PGlite 0.5.10 as a dev-only dependency
  and add `test:postgres`. Production `--omit=dev` installs exclude it.
  `README.md` describes the added tests; no migration changes are required.

## Measured local results

These are query counts and behavioral checks, not production latency estimates.

| Scenario | Before | After |
| --- | --- | --- |
| Related task SELECTs for 12 shifts | 12 | 1 |
| Related SELECTs for 12 tours, including photo/type fallbacks | 32 | 2 |
| PostgreSQL adapter calls for unconditional cleanup per ordinary request | 5 | 0 |
| Guide initial auth identity requests | 2 | 1 |
| Manager initial auth identity requests | 3 | 1 |
| Manager Today/review-queue startup calls | 2 each | 1 each |
| Home shift range | current month through roughly one year ahead | current month plus one future row |

The startup-request baseline counts are derived from the original boot code;
the changed counts are asserted by the controlled boot tests. The database
counts come from executing the original single-row paths and the changed batch
paths on the same synthetic fixture.

The original five regression tests were run before the fix and failed: 12 vs 1
shift reads, 32 vs 2 tour reads, per-request cleanup present, identity hidden while
optional data was pending, and year-sized home loading. They pass after the fix.
The PostgreSQL adapter test executes the old cleanup statement on synthetic data
and confirms its five calls: session setup, BEGIN, advisory lock, DELETE, COMMIT.
The HTTP login test then confirms zero DB calls after the patch.

## Validation

Final runtime: Node **24.21.0**, installed only in a temporary test directory.
The machine default Node 24.19 was used for the initial baseline; the final
checks use the required supported runtime.

- `npm test`: **29 passed, 0 failed, 0 skipped**, including a rendered Edge test
  (about four seconds locally). The first performance-only version had 18 passes.
- `npm run test:postgres`: two of those tests use the real PostgreSQL adapter
  with PGlite's PostgreSQL **18.6** engine. SQL, aliases, bindings, payload
  equivalence, transaction control, advisory lock acquisition and logout execute
  against that engine. The pool transport is a test shim.
- SQLite tests cover full HTTP role/company/publication/date/ended filters,
  archived/cancelled tours, own tour reports, expiry at the exact boundary,
  inactive users, wrong CSRF, logout and reuse of revoked sessions.
- Maintenance tests cover the 500-row bound, active rows, non-overlap, failure
  recovery and shutdown draining. Batch tests cover 805 rows across two companies,
  <=402 bound parameters, empty lists, missing types, ordering and photo isolation.
- Boot tests cover auth gating, immediate identity/logout, independent visible
  reads, optional loads, failed auth, and duplicate manager boot requests.
- `node --check server.mjs`, `node --check lib/session-maintenance.mjs`, HTML
  script parsing and `git -c core.whitespace=cr-at-eol diff --check`: pass
  (the README retains its existing CRLF line endings).
- Existing `npm run test:supabase`: **0 tests**. The original historical and
  live-adapter suites are absent from this runtime repository, as its README
  explains. This is not evidence of hosted Supabase acceptance.

## Review and remaining validation

From the checkout, with supported Node 24 on PATH:

```sh
npm ci --ignore-scripts
npm test
npm run test:postgres
git diff HEAD -- server.mjs index.html manager.html lib/session-maintenance.mjs
```

Review the new files under `tests/` and this note as well; they are untracked in
the local checkout and included in the separately supplied unified patch.

Before any separately authorized deployment, exercise a non-production instance
with synthetic migrated data: login/logout, guide home/current shift/next shift
(including beyond the current month), month/day navigation, tours and report
status, manager Today, leader self-service links and optional panels. Compare an
authenticated network trace at the same dataset and warm/cold service state.

No authenticated deployed end-to-end timing, live browser acceptance, hosted
TLS/pool validation, multi-instance lock contention test or exact speedup claim is
included. The rendered browser test uses local synthetic APIs. Embedded PostgreSQL
is not the hosted Supabase instance. The existing
global write lock can still serialize real writes; other endpoint serializers
and free-tier cold starts may remain sources of latency. The timer does not run
while a host sleeps, but request-time expiry enforcement remains authoritative.

No implementation action remains denied or pending. Production access was not
needed. At review preparation, deployment and production measurement were outside
the authorization; the subsequent deployment was approved separately.

## Screenshot-reported schedule defects

The reported UI belongs to the manager schedule/calendar. The screenshots are
reports, not proof that all dates and filters were identical. Six focused tests
were run and failed before the UI changes; all now pass, together with additional
race, malformed-response, deduplication and browser regressions.

Verified causes and fixes in `manager.html`:

1. `loadTodayShifts` waited for the full staff roster before rendering shifts,
   with no request timeout. It now reads shifts alone, using identity already in
   each shift row; roster/photo enrichment can arrive separately. Concurrent
   Today loads share one request. A stalled read or JSON body terminates within
   12 seconds, aborts the read, and shows an explicit Retry action. HTTP failures
   and malformed payloads also leave loading immediately. This is a timeout
   bound, not a promise that a sleeping hosted service becomes warm in 12 seconds.
2. Month hydration discarded the entire shared `managerTours` cache. Calendar
   navigation could therefore erase tours needed by a different selected schedule
   date. Hydration now merges only the requested date range, and day schedules
   fetch tours for their selected day. Per-date request generations prevent stale
   month responses from overwriting newer day data or a confirmed assignment.
   Optional tour-type metadata no longer blocks tour data that already carries
   its display color. The day list uses actual assignment names, independent of
   which names happen to be present in the current roster cache.
3. Schedule hydration loaded work-shift tasks but omitted tour assignments and
   discarded the API's tour end time. Timeline overlays now derive from the same
   tour state as the calendar and day list, using the actual end time. They do
   not create/extend paid work shifts or persist duplicate tasks. Tour chips can
   still be dragged to reassign a guide; times and paid shift bounds stay fixed.
4. A failed assignment-drawer save left optimistic guide names in memory, while
   board drops only changed local state. Both paths now use the existing CSRF-
   protected, versioned assignment endpoint and apply the returned tour after
   confirmation. Failures keep the prior names; conflicts refresh the tour.
   All affected views redraw together. No backend permission/audit rules changed.
5. Browser integration exposed demo/cache UIDs shadowing live tour IDs. Local-only
   demo rows are removed when authenticated tour hydration starts, and incoming
   IDs are unique across the retained ranges, including rescheduled tours.

`tests/manager-schedule-ui.test.mjs` covers these state and request paths.
`tests/browser-ui.test.mjs` runs the actual complete manager HTML in a fresh
headless Edge profile, intercepting every API with synthetic data. It confirms:

- Remaining shifts render before a deliberately stalled roster is released.
- October 19 remains the Japan business date while the browser timezone is Los
  Angeles (whose local date is still October 18 in the fixture).
- The day list contains Food Tour and Bar Hopping with zero guests; zero guests
  are valid and were not replaced with fabricated values.
- Calendar assignment labels and timeline overlays agree after assignment save.
- The Food Tour overlay ends at 20:15, without half-hour rounding or a guessed
  duration, and explicit 13:00–22:00 / 16:00–22:00 paid shifts remain unchanged.
- Browsing November does not remove the selected October day's tour list.
- Real browser drag/drop persists reassignment through the intercepted endpoint.
- Needs-guide versus All filters work, and a simulated 503 exits loading and
  recovers through Retry. There are no browser page errors in this flow.

Synthetic screenshots are supplied separately in `../ui-evidence/`:
`manager-schedule.png` shows Food Tour assigned to Leader Test and Bar Hopping
assigned to Guide Test. `manager-calendar.png` is after the subsequent drag
reassignment of Food Tour to Guide Test; it intentionally reflects that later
state. These are test fixtures, not staff data or deployed acceptance evidence.

The browser driver `playwright-core` 1.64.1 is dev-only. The browser test uses
installed Edge, or `UI_BROWSER_PATH`; it skips explicitly if that binary is absent.
Set `UI_EVIDENCE_DIR` to choose where screenshots are saved. It needs permission
to launch a fresh browser process; no personal browser profile is opened.

Coverage limits: the verified mutation paths are the assignment drawer and tour
chip/overlay drag-drop. This focused patch does not claim full acceptance of the
legacy shift-editor's tour metadata, custom-task persistence, or all multi-step
shift-editing workflows. The guide page's Today panel intentionally shows only
the current user's assigned tours, as its existing description states; its All
calendar can include unassigned team tours. That filter difference alone is not
treated as missing server data. A live instance must still be checked with the
specific dates/filters in the original report before separately authorized rollout.

## Follow-up: staff roster stalls after the first deployment

The October 19 screenshots exposed a remaining expensive GET:
`/api/schedule/staff?date=2026-10-19`. `staffSelectorRows` called
`refreshCurrentGuideLevels`, which initialized training and updated level projections
for every guide profile, including inactive profiles, under the existing write lock.
The date route then repeated the entire roster whenever any shift existed, and
profile photos were fetched separately per person. The earlier browser fixture
returned this roster immediately, so it did not exercise this server bottleneck.

A full-schema PostgreSQL fixture with 13 profiles and two shifts reproduced **589
driver calls**, including **328 write/transaction/lock-control calls**, before this
follow-up. The same dated GET now uses **six driver calls and zero writes**:
session, roster and historical-shift IDs, each with adapter session setup. Missing
inactive historical staff can require one additional bounded roster read. Effective
current levels and validated photos are projected in the roster SELECT; ordinary
mutations retain their original global write safety. No migration is required.
An existing unmatched parenthesis in the optional role filter was also corrected.

Loading/error counters now show em dashes instead of loaded zeros, shift requests
show an explicit waiting message, and failures identify roster/shifts/tours versus
rendering. Retry remains available; the 12-second limit was not increased.

Added regression coverage executes the actual HTTP handlers and PostgreSQL adapter,
checks company/private-field/photo isolation, current versus future level dates,
inactive historical staff, no training writes, and SQLite/PostgreSQL projection
equivalence including optional role filters. A fresh Edge browser renders the real
staff and shift endpoints with 25 ms synthetic latency per driver call; optional
APIs remain synthetic. It verifies two shift bars, correct counters and no page
errors. `../ui-evidence/staff-roster-correction.png` is synthetic evidence.

Read-only hosted diagnostics found 13 profiles but only four active roster rows;
the all-profile refresh still visited inactive guides. The new joined projection
executes successfully on hosted PostgreSQL. No protected live HTTP 200 or signed-in
browser acceptance is claimed: the available browser session redirects to login.
Logs contained no server errors during the reported interval, so a specific live
timeout response/status was not captured. Query-count reproduction and the exact
blocking code path support this diagnosis; the local latency test is not a hosted
speedup measurement. Production business data was not changed for diagnosis/tests.

Follow-up validation on Node 24.21: **35 passed, zero failed/skipped**; server
syntax and whitespace checks passed. Full output: `../roster-correction-tests.txt`.

## Leader tour eligibility correction

The user confirmed that active leaders also guide tours. Both assignment input
validators now accept active linked `leader` targets alongside `guide` and
`training_guide`. Both the user account and staff record must be active in the
same company; manager, unlinked and cross-company targets remain ineligible.
The existing actor permission, CSRF, version/conflict, transaction, audit and
notification paths remain in place. Staff roles and management permissions do
not change, and assigning a tour does not create or extend a paid shift.

The tour-creation picker now obtains eligible active linked staff from the
existing shared schedule-roster API. Leaders can use it with their existing
schedule permissions, without account-management access. Existing drawer and
drag/drop paths already offered leaders; they now persist successfully. A
confirmed drawer save closes without an incorrect discard-unsaved-changes
prompt. Failed saves retain the open drawer and previous confirmed assignment.

Assignment errors now explain unavailable staff, version conflicts, session/CSRF,
permission, missing-tour and transient failures in English/Japanese. Messages
come from fixed categories and do not display raw names or server error details.

New actual-handler PostgreSQL regressions cover manager and leader actors,
leader targets by name/ID, persistence, audit/notifications, unchanged roles and
permissions, guide/training-guide behavior, inactive accounts/staff records,
unlinked/cross-company/manager rejection, CSRF and stale/missing versions.
SQLite and PostgreSQL eligibility results agree. The new Edge test executes
the real staff/shift/tour/assignment handlers against embedded PostgreSQL;
identity and unrelated optional APIs use synthetic fixtures. For both actor
roles it saves via the drawer, checks calendar/timeline agreement, drags from
leader to guide and back, checks persisted IDs and unchanged paid shift bounds,
and checks the creation catalog. It observes six real HTTP 200 assignment
responses and no browser errors or unexpected dialogs. Screenshots:
`../ui-evidence/leader-assignment-manager.png` and `leader-assignment-leader.png`.

All writes in these tests use isolated synthetic local data. No live business
assignments are changed. Authenticated live acceptance still requires a signed-in
session, unavailable in the connected browser; no credentials are requested.

Leader-correction validation on Node 24.21: **42 passed, zero failed/skipped**,
including three browser tests. Server syntax and whitespace checks pass. Output:
`../leader-eligibility-tests.txt`. No schema migration or configuration change.
