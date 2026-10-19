# Verified LINE integration: review before release

Prepared locally on `feature/verified-line-integration`, based on
`f27430b2b467b7a3806fadf209b9423650ca9139`. No push, deployment, production
migration/data/configuration change, account-setting change, credential use or
rotation, scheduler activation, plan change, or live LINE message occurred.
The source defaults `GUIDEPAY_LINE_ENABLED`, `GUIDEPAY_LINE_RECEIVE_ENABLED` and
`GUIDEPAY_LINE_SEND_ENABLED` to off. This is a reviewable patch, not a release.

## Delivered behavior

- Guides, training guides and leaders can use `/line/connect` without manager
  settings access. Managers cannot link using their manager-only identity.
  Existing staff account roles and permissions are unchanged.
- An authenticated, CSRF-protected start creates a random, hashed, 10-minute
  connection code. A signed private LINE message claims that code. The worker
  obtains a provider-issued link token and sends an invitation. The same app user
  must confirm; only the signed, successful official account-link event with the
  matching nonce and LINE identity installs a verified recipient. Pasted-ID
  linking returns HTTP 410. Existing unverified links and their old queue are
  neither migrated nor consumed.
- Channel configuration selects one company and explicitly allowlists app user
  IDs. Active user and linked active staff eligibility are checked again at send
  and acknowledgment time. A LINE identity supplies no application permissions.
  Private links are unique per company/LINE identity. Automatic transfer between
  different staff accounts is deliberately refused, including inactive reserved
  links; any account transfer needs a separate reviewed workflow.
- Raw-body HMAC verification precedes JSON parsing. HTTP input is limited to
  256 KiB. Destination, private source, event IDs and timestamps are validated.
  Webhook event receipts and effects commit together. Repeated IDs cannot repeat
  effects. Identity watermarks reject reordered events; blocking wins ties and a
  follow does not reactivate a revoked link. Empty signed verification events work.
- Publication and changes write an outbox in the business transaction. Published
  shifts and tours, changes, removals/cancellations, tomorrow reminders and open/
  closing request-window reminders use fixed minimal messages. Drafts are excluded.
  Tour acknowledgments bind the company, user, exact tour version and verified-link
  generation. Other users, archived/cancelled tours, changed versions, inactive
  recipients and revoked links cannot acknowledge. Acknowledgment records receipt
  of that schedule version, not attendance, pay approval or tour reporting.
- Messages contain fixed schedule labels, date/time in JST and an authenticated
  app link. They do not include guest counts/contacts, freeform titles/notes,
  meeting points, management notices or pay data. There is no blanket forwarding
  of in-app notification bodies. LINE messages are currently in fixed English;
  the connection page includes Japanese guidance and labels.
- Sending runs only in the explicit worker, never an assignment HTTP request.
  Claims use the existing global write serialization, then commit before HTTP.
  Sixty-second leases, stable UUID retry keys, frozen encrypted recipients/messages,
  exponential backoff (30 seconds to one hour), at most eight attempts, and a
  24-hour job lifetime bound retries. A provider-confirmed duplicate acceptance
  resolves as accepted. A failed local acceptance checkpoint leaves a recoverable
  lease. Active final attempts cannot be stolen by cleanup. Obsolete versions are
  skipped before sending. Tomorrow reminders expire at Japan midnight; changed
  or disabled request windows invalidate queued reminders.
- Provider tokens and acknowledgment payloads are encrypted at rest with a
  context-separated key derived from the channel secret. Codes/nonces/capabilities
  are indexed by hashes. Expired unfinished link invitations are cleared by worker
  maintenance. Logs and admin status do not return secrets or message payloads.
  Provider link tokens arrive in a fragment that the connection page removes
  immediately, retaining it only in tab session storage for up to ten minutes.
  Login return navigation accepts only the fixed `next=line-link` destination.

## Files

| Area | Files |
| --- | --- |
| Protocol, configuration, cryptography | `lib/line-integration.mjs`, `lib/line-config.mjs`, `lib/line-security.mjs`, `lib/line.mjs` |
| Authenticated routes and transaction hooks | `server.mjs`, `lib/production-config.mjs` |
| Connection page and entry points | `line-connect.html`, `index.html`, `manager.html`, `login.html` |
| Additive private schema | `migrations/postgres/003_verified_line_integration.sql` |
| Explicit bounded worker; disabled source configuration | `scripts/line-worker.mjs`, `render.yaml` |
| Regression coverage | `tests/line-security.test.mjs`, `tests/line-integration.test.mjs`, `tests/line-adapters.test.mjs`, `tests/line-mobile.test.mjs` |
| Design and operating instructions | `LINE_INTEGRATION_PLAN.md`, this file, README link |

## Verification

Final combined result: **75 tests passed, zero failures, zero skips**, including
11 browser tests (8 existing and 3 new LINE mobile tests). The 24 new tests are
6 security/transport, 12 backend, 3 adapter/migration and 3 mobile tests. Output is
recorded in `../line-integration-tests.txt` and the final handoff report. Run with Node 24.21.x:

```text
node --test tests/*.test.mjs
```

The regression set includes all 51 prior tests, crypto/configuration/transport
tests, real HTTP raw webhook handling, the real PostgreSQL adapter with a local
PostgreSQL 18.6 PGlite engine, SQLite DML equivalence, RLS/grant restrictions,
transaction rollback, actual runtime migration fingerprints, CSRF/role/tenant
isolation, link ownership/replay/expiry, duplicate and reordered events, tour
versions and revocation, queue failures/leases/concurrent workers/checkpoint
recovery, frozen retry messages, publication/reminder deduplication, and mobile
guide/leader flows at 320/390/844-pixel widths. All LINE transport calls are fake
or intercepted. Browser tests use fresh synthetic Edge profiles and local APIs.

A normal sandbox run could not connect to its localhost HTTP fixture (`EACCES`).
The combined suite was run with permission for local HTTP/browser testing. This
was a local test access issue; no production action was attempted or denied.

## Migration and release prerequisites — not executed

1. Review this patch and back up through the existing approved operator workflow.
   Keep all three LINE flags off, stop any LINE worker, and preserve BOKUN settings,
   authentication, TLS, hosting plan and region.
2. Use the existing operator migration process, outside the app host, to verify
   immutable migration 001/002 hashes and apply 003 inside a transaction. It creates
   seven new tables and an index; it does not rewrite existing business records,
   import legacy links, change source migration history 1–35, or send messages.
   RLS is enabled, PUBLIC access is revoked, and existing `anon`/`authenticated`
   roles explicitly lose access even if default privileges would have granted it.
3. Grant the existing restricted server DB role only the new tables' required
   `SELECT, INSERT, UPDATE` privileges, using the current private server access
   model. No new DDL, browser grants, browser policies or broader RLS bypass should
   be introduced. The actual hosted role/grants have not been inspected here.
4. In the same transaction, stamp version `3`, name `verified_line_integration`,
   and the SHA-256 of the exact reviewed SQL bytes in
   `guidepay.postgres_schema_migrations`. Do not overwrite an existing stamp or
   change old migration files. The SQL file intentionally does not self-stamp.
   Its reviewed hash is recorded in the handoff report. For example, the operator
   computes the file hash locally and supplies it as a value to the existing
   migration tool; do not invent or copy credentials into this repository.
5. Only after a separately authorized release, start the matching app revision.
   Both web and worker refuse a missing/mismatched 003 fingerprint. The web process
   never applies DDL. The disabled worker exits before connecting to a database.
   No scheduler resource is included or activated by `render.yaml`.

## Smallest later own-account test — requires separate live authorization

1. Use one existing eligible guide/leader staff account the tester controls in an
   approved HTTPS test deployment. A manager-only account is not an eligible LINE
   recipient. Choose its existing company ID and exactly one app-user ID for the
   allowlist; do not change roles or create production assignments just to test.
2. An authorized operator supplies the current channel secret/access token
   directly to the server secret store, never chat, source, screenshots or browser
   code. Supply public bot user ID, public OA ID (including `@`), company ID,
   one allowed user ID, approved HTTPS app origin, and the official live transport.
   Variable names are in `lib/line-config.mjs`. No values were obtained here.
3. Keep sending off. After approval, enable receipt only and register/verify
   `/api/webhooks/line` on that channel using LINE's signed empty-event check.
   Verify the correct destination and that no send worker is running.
4. Only with approval for messages to that one account, enable sending. In the app
   choose Connect LINE, send the generated `LINK` message to Osaka JOINER Staff,
   then manually run `node scripts/line-worker.mjs --once`. Open the returned link,
   confirm the same displayed staff identity, and complete LINE's official check.
   Return to the app and refresh to verify the link. A second refresh or duplicate
   webhook must not create another link/notification.
5. This first live test needs only the linking invitation to the tester's account.
   Assignment, cancellation and acknowledgment tests are already prepared with
   synthetic data; test them in an approved staging dataset before any production
   business changes. Disconnect and confirm future sends/old acknowledgment
   capabilities stop. Then disable send/receive/root flags again.

The worker handles at most 20 jobs per run and does not reconcile reminders unless
`--reconcile-reminders` is supplied. For a later approved durable scheduler, the
command is `node scripts/line-worker.mjs --once --reconcile-reminders`. No in-web
timer or traffic-triggered reminder runs. Render Free sleep makes a web-process
timer insufficient. Scheduling, service choice, frequency, cost and activation
remain a separate decision; none was purchased, configured or enabled.

## Rollback

- Immediate functional stop: disable all three LINE flags and stop the independent
  sender. Existing LINE messages cannot be recalled; already in-flight network
  requests may finish. Revocation prevents new queued sends and future use of
  acknowledgment capabilities, with the same in-flight limitation.
- Keep migration 003 tables, data and immutable history intact. With LINE disabled,
  the matching app revision continues normal app operation without LINE delivery.
- A direct binary rollback to `f27430b` after applying 003 will fail its old exact
  two-migration startup guard. Use the prepared compatibility rollback patch on
  that base: it includes the identical 003 file and only extends the old guard to
  recognize it. Keep LINE disabled in that rollback, so the legacy unverified
  sender cannot activate. The handoff includes an apply/syntax check of this patch.
  Do not delete the migration stamp or drop tables merely to bypass the guard.
- If migration application fails before commit, roll back that transaction and
  continue the unchanged pre-003 application. Never self-apply or repair DDL from
  the runtime process.

## Limits and remaining decisions

No hosted PostgreSQL/TLS, real LINE signature delivery, LINE app/browser handoff,
account permissions, actual message quotas or production end-to-end timings were
tested. PGlite supplies one physical connection; the independent-worker test uses
a correctly exclusive pool of size one and the actual adapter/advisory-lock SQL.
Cross-host contention, process death and network partition need a later staging
test. SQLite tests cover portable table/DML behavior; this package's deployed
runtime remains PostgreSQL.

LINE API acceptance is not human receipt; the explicit current-version
acknowledgment is separate. Quick-reply text says acknowledgment was requested;
the user checks the app for confirmation or a changed version. There is no
automatic chat reply for every acknowledgment. Shift notifications do not create
tour acknowledgments. Old versions and late/expired reminders are skipped rather
than replayed as current. Dead or exhausted jobs, including an uncertain final
attempt, need operator review; do not blindly reset them with a new retry key or
retry beyond the provider's 24-hour idempotency window.

The existing global write safety remains. With LINE disabled, the new schedule
hooks return before querying LINE tables. No exact production speed or delivery
improvement is claimed. Before widening beyond one user, decide message language,
retention/audit policy, manual account-transfer procedure, monitoring and a durable
scheduler. This review is scoped to the new integration, not a full app audit.

Protocol decisions follow the official documentation:
[account linking](https://developers.line.biz/en/docs/messaging-api/linking-accounts/),
[raw signature verification](https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/),
[retry keys and acceptance](https://developers.line.biz/en/docs/messaging-api/retrying-api-request/),
[OA chat URL format](https://developers.line.biz/en/docs/messaging-api/using-line-url-scheme/).
