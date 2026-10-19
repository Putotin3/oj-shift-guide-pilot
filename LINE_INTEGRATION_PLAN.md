# Verified LINE integration — local preparation only

Live receipt/sending remain off. No account settings, credentials, production
records, scheduler, push or deployment are changed by this work.

Use the official Messaging API account-link flow, with an additional app-bound
short-lived connection code. A guide/leader starts in an authenticated app
session, sends `LINK <code>` to the staff bot, receives a provider-issued linking
URL, signs in/confirms the same app identity, and completes LINE's ownership
check. Only a valid signed `accountLink` webhook consumes the nonce and installs
a verified recipient. Never accept a pasted LINE user ID as ownership proof.

One configured channel maps to one configured company. Explicit app-user delivery
allowlisting is required for the later own-account pilot. Receive and send flags
default off independently. All automated tests use fake secrets and injected mock
transport; no environment secrets are inspected.

New versioned migration 003 is prepared and tested locally, not applied to
production. Existing migration fingerprints are immutable. Runtime must refuse
to start on an unapplied/mismatched migration; it must not run DDL itself.

New state covers verified links/revocation generations, expiring link requests,
webhook event-ID deduplication/order, outbox claims/leases/retry keys/backoff, and
assignment-version acknowledgments. Short-lived provider link/ack payloads are
encrypted using a context-separated key derived from the server channel secret.
Rotation intentionally invalidates unfinished flows, without granting access.

Published assignment/change/cancellation intents are stored transactionally with
business changes; no LINE network call runs inside an assignment save. Messages
use fixed schedule labels, date/time and an authenticated app link, never
guest contact/free-form notes/pay/private management data. Acknowledgment means
receipt of the current assignment version, not attendance, pay approval or a tour
report. Old versions, inactive users/staff, wrong companies and revoked links fail.

The sender claims one due row under the existing write serialization, releases
the transaction before network I/O, uses a stable provider retry UUID, and records
accepted/retry/dead outcomes. Leases recover crashed work. Event-key deduplication
is distinct from provider delivery idempotency; API acceptance is not proof of
human receipt. Revocation cannot recall an already accepted LINE message.

A bounded `--once` worker and optional `--reconcile-reminders` entry point are prepared. Do not
create/enable a production scheduler. A sleeping Render Free web process cannot
provide reliable unattended reminders; a separately approved durable scheduler
must run the worker independently of app traffic.

Protocol sources:
- https://developers.line.biz/en/docs/messaging-api/linking-accounts/
- https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/
- https://developers.line.biz/en/docs/messaging-api/retrying-api-request/

See [LINE_INTEGRATION_REVIEW.md](LINE_INTEGRATION_REVIEW.md) for final evidence,
deployment prerequisites, rollback compatibility and the later own-account test.
