# OJ Shift — private Guide pilot

Internal scheduling and workforce operations for Osaka JOINER. This private repository
contains the server and browser files for the isolated Supabase pilot, not staff records
or the original SQLite application. Public test hosting is being configured on Render Free.

![Sign-in screen](assets/login-preview.jpg)

Guides can view published schedules and assigned tours, submit availability, track training
and submit transportation claims. Managers plan/publish schedules, assign tours, manage
accounts, notices and operational boards. English and Japanese UI are supported.

## Runtime and persistence

Node 24.21.0 and pinned `pg` 8.23.1. PostgreSQL records and private Storage files live in
the separate Supabase project. The existing password/session/CSRF/permission architecture
remains authoritative on the server; Supabase Auth is not used. Private keys and database
connections are supplied only through server environment configuration.

## Run locally

```sh
npm ci --omit=dev --ignore-scripts
node --env-file=/path/to/private-runtime.env server.mjs
```

The default local address is http://127.0.0.1:4173/login; the separate pilot configuration
uses port 4174. The operator must provide a previously migrated/imported database and
private Storage bucket. Startup refuses mismatched migration history and unsafe fixtures.
This runtime package omits operator migration tools and the historical test suite. Import/setup
must be completed outside the application host. The current source passed the recorded
337-check migration suite: 334 passed, zero failed, three live-adapter skips previously
covered by a separate 17-pass run. These counts are not rendered browser acceptance.

Focused performance regressions are now included in `tests/`. With Node 24.21 or
a supported newer Node 24 release, run `npm ci --ignore-scripts` and `npm test`.
The tests use synthetic SQLite fixtures and an embedded PostgreSQL engine;
they need no runtime credentials or hosted services. See `PERFORMANCE_REVIEW.md`
for the patch scope, measurements, limitations and review steps.

## Render Free

Build: `npm ci --omit=dev --ignore-scripts`. Start: `npm start`. Health: `/health`.
Use Node 24.21.0, `NODE_ENV=production`, `GUIDEPAY_BIND_HOST=0.0.0.0` and
`GUIDEPAY_TRUST_PROXY=1`; Render supplies `PORT`. Keep BOKUN and LINE disabled.
Provide server-only `SUPABASE_DB_URL`, `SUPABASE_DB_CA` (full PEM), `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_STORAGE_BUCKET`. Never commit real values.
The app host receives the restricted runtime DB login, not the operator DB login.

The locally prepared verified LINE integration requires additive migration 003
before its matching runtime can start. All LINE flags remain off. See
[LINE_INTEGRATION_REVIEW.md](LINE_INTEGRATION_REVIEW.md) for tests, private grants,
the explicit worker, later own-account testing and rollback compatibility.

Free hosting sleeps after inactivity; data/files persist in Supabase. This is a tester
pilot with hosted HTTPS/cookie/mobile/recovery acceptance still required. No paid disk,
Render database, scheduled worker or upgrade is included. Auto-deploy is disabled.

## Files

`server.mjs`: protected HTTP/API server. Browser pages: `login.html`, `index.html`,
`manager.html`, `accounts.html`. `lib/`: database/storage/auth/production policy.
`migrations/postgres/`: immutable runtime schema fingerprints. `render.yaml`: Free
service candidate. `assets/`: sign-in preview only, without staff data.

The source is private Osaka JOINER application work; no reuse license is granted.
Dependencies retain their upstream licenses. Source publication is not a claim of
production readiness. Backups, credentials, sessions and business data are excluded.

References: [Render Free](https://render.com/docs/free),
[Supabase server API keys](https://supabase.com/docs/guides/getting-started/api-keys).
