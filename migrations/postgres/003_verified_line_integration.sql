-- Prepared migration only. Apply/stamp through the approved operator workflow;
-- never auto-run DDL from the web process. Legacy pasted-ID links are not trusted.
CREATE TABLE guidepay.line_verified_links (
  company_id BIGINT NOT NULL REFERENCES guidepay.companies(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES guidepay.users(id) ON DELETE CASCADE,
  line_user_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  is_active BIGINT NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  notify_assignments BIGINT NOT NULL DEFAULT 1 CHECK(notify_assignments IN (0,1)),
  notify_reminders BIGINT NOT NULL DEFAULT 1 CHECK(notify_reminders IN (0,1)),
  verified_at BIGINT NOT NULL,
  revoked_at BIGINT,
  PRIMARY KEY(company_id,user_id),
  UNIQUE(company_id,line_user_id)
);
CREATE TABLE guidepay.line_identity_state (
  company_id BIGINT NOT NULL REFERENCES guidepay.companies(id) ON DELETE CASCADE,
  line_user_id TEXT NOT NULL,
  blocked BIGINT NOT NULL DEFAULT 0 CHECK(blocked IN (0,1)),
  last_event_at BIGINT NOT NULL,
  PRIMARY KEY(company_id,line_user_id)
);
CREATE TABLE guidepay.line_link_requests (
  id TEXT PRIMARY KEY,
  company_id BIGINT NOT NULL REFERENCES guidepay.companies(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES guidepay.users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,
  token_hash TEXT UNIQUE,
  nonce_hash TEXT UNIQUE,
  line_user_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending','claimed','invited','confirming','linked','cancelled','failed')),
  encrypted_invite TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE TABLE guidepay.line_webhook_events (
  company_id BIGINT NOT NULL REFERENCES guidepay.companies(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_at BIGINT NOT NULL,
  processed_at BIGINT NOT NULL,
  outcome TEXT NOT NULL,
  PRIMARY KEY(company_id,event_id)
);
CREATE TABLE guidepay.line_outbox_v2 (
  id TEXT PRIMARY KEY,
  company_id BIGINT NOT NULL REFERENCES guidepay.companies(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES guidepay.users(id) ON DELETE CASCADE,
  link_generation TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('link','tour','ack_result','reminder')),
  request_id TEXT REFERENCES guidepay.line_link_requests(id) ON DELETE CASCADE,
  tour_id BIGINT REFERENCES guidepay.tours(id) ON DELETE CASCADE,
  tour_version BIGINT,
  event_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  sealed_message TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending','leased','retry','accepted','skipped','dead')),
  attempts BIGINT NOT NULL DEFAULT 0 CHECK(attempts>=0),
  due_at BIGINT NOT NULL,
  lease_id TEXT,
  lease_until BIGINT,
  retry_key TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  error_code TEXT,
  UNIQUE(company_id,event_key)
);
CREATE INDEX line_outbox_v2_due ON guidepay.line_outbox_v2(company_id,status,due_at,lease_until);
CREATE TABLE guidepay.line_ack_tokens (
  token_hash TEXT PRIMARY KEY,
  company_id BIGINT NOT NULL REFERENCES guidepay.companies(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES guidepay.users(id) ON DELETE CASCADE,
  tour_id BIGINT NOT NULL REFERENCES guidepay.tours(id) ON DELETE CASCADE,
  tour_version BIGINT NOT NULL,
  link_generation TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT
);
CREATE TABLE guidepay.line_assignment_acknowledgments (
  company_id BIGINT NOT NULL REFERENCES guidepay.companies(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES guidepay.users(id) ON DELETE CASCADE,
  tour_id BIGINT NOT NULL REFERENCES guidepay.tours(id) ON DELETE CASCADE,
  tour_version BIGINT NOT NULL,
  link_generation TEXT NOT NULL,
  event_id TEXT,
  acknowledged_at BIGINT NOT NULL,
  PRIMARY KEY(company_id,user_id,tour_id,tour_version)
);

-- Same server-only boundary as migration 001. No browser policies are created.
ALTER TABLE guidepay.line_verified_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE guidepay.line_identity_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE guidepay.line_link_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE guidepay.line_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE guidepay.line_outbox_v2 ENABLE ROW LEVEL SECURITY;
ALTER TABLE guidepay.line_ack_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE guidepay.line_assignment_acknowledgments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON guidepay.line_verified_links,guidepay.line_identity_state,guidepay.line_link_requests,guidepay.line_webhook_events,guidepay.line_outbox_v2,guidepay.line_ack_tokens,guidepay.line_assignment_acknowledgments FROM PUBLIC;
DO $private$ DECLARE browser_role TEXT; BEGIN
  FOREACH browser_role IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=browser_role) THEN
      EXECUTE format('REVOKE ALL ON guidepay.line_verified_links,guidepay.line_identity_state,guidepay.line_link_requests,guidepay.line_webhook_events,guidepay.line_outbox_v2,guidepay.line_ack_tokens,guidepay.line_assignment_acknowledgments FROM %I',browser_role);
    END IF;
  END LOOP;
END $private$;
