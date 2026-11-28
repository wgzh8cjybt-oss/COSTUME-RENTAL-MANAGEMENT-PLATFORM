-- Part 3/4: audit log and Telegram update deduplication.

-- Who did what, append-only. Keep `data` free of secrets and of personal data that is not needed to understand the action.
CREATE TABLE audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_type  actor_type NOT NULL,
  actor_id    uuid,
  action      text NOT NULL,
  entity_type text NOT NULL,
  entity_id   uuid,
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_entity_idx ON audit_log (entity_type, entity_id, created_at);
CREATE INDEX audit_log_created_idx ON audit_log (created_at);
CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_modification();

-- One row per Telegram update, so a redelivered webhook (or a polling restart) is processed once.
-- A FAILED row, or a PROCESSING row whose lease expired, may be claimed again until attempts runs out.
CREATE TYPE telegram_update_status AS ENUM ('PROCESSING', 'DONE', 'FAILED');

CREATE TABLE telegram_updates (
  bot          text NOT NULL CHECK (bot IN ('client', 'admin')),
  update_id    bigint NOT NULL,
  status       telegram_update_status NOT NULL DEFAULT 'PROCESSING',
  attempts     integer NOT NULL DEFAULT 1,
  last_error   text,
  locked_until timestamptz NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  PRIMARY KEY (bot, update_id)
);
CREATE INDEX telegram_updates_received_idx ON telegram_updates (received_at);
