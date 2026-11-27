-- Moderation schema. Run once against DATABASE_URL:
--   psql "$DATABASE_URL" -f sql/moderation.sql
--
-- Only hashes and metadata are stored here. No media, ever.

CREATE TABLE IF NOT EXISTS blocked_hashes (
  hash       text PRIMARY KEY,
  reason     text NOT NULL,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS moderation_events (
  id          bigserial PRIMARY KEY,
  user_id     bigint,
  hash        text,
  verdict     text NOT NULL,          -- allow | review | block
  reason      text,
  score       numeric,
  provider    text,
  mimetype    text,
  bytes       bigint,
  page        text,
  severity    text NOT NULL DEFAULT 'normal',
  reviewed    boolean NOT NULL DEFAULT false,
  reviewed_by text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS moderation_events_created_idx
  ON moderation_events (created_at DESC);
CREATE INDEX IF NOT EXISTS moderation_events_open_idx
  ON moderation_events (verdict, created_at DESC)
  WHERE reviewed = false;
CREATE INDEX IF NOT EXISTS moderation_events_hash_idx
  ON moderation_events (hash);

CREATE TABLE IF NOT EXISTS reports (
  id            bigserial PRIMARY KEY,
  page          text NOT NULL,
  reason        text NOT NULL,
  details       text,
  reporter_hash text,
  status        text NOT NULL DEFAULT 'open',   -- open | actioned | dismissed
  severity      text NOT NULL DEFAULT 'normal', -- normal | critical
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS reports_open_idx
  ON reports (severity DESC, created_at DESC)
  WHERE status = 'open';
