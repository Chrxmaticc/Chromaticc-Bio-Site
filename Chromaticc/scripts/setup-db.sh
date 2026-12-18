#!/usr/bin/env bash
# Chromaticc — database setup.
#
# Creates the moderation and reporting tables in the database pointed at by
# $DATABASE_URL. Every statement is IF NOT EXISTS, so it is safe to re-run.
#
#   export DATABASE_URL='postgresql://user:pass@host/db?sslmode=require'
#   ./scripts/setup-db.sh
#
# Neon: the pooled connection string works here, and is the one the app uses.
# Only hashes and metadata are stored. No media, ever.

set -euo pipefail

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set." >&2
  echo "  export DATABASE_URL='postgresql://user:pass@host/db?sslmode=require'" >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "psql not found. Install the Postgres client first:" >&2
  echo "  brew install postgresql              # macOS" >&2
  echo "  sudo apt-get install postgresql-client # Debian/Ubuntu" >&2
  exit 1
fi

echo "→ applying schema"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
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

CREATE TABLE IF NOT EXISTS guestbook (
  id         bigserial PRIMARY KEY,
  user_id    bigint NOT NULL,
  author     text NOT NULL DEFAULT 'Anonymous',
  text       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS guestbook_user_idx
  ON guestbook (user_id, created_at DESC);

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

-- Follows: one row per direction, the pair is the primary key.
CREATE TABLE IF NOT EXISTS follows (
  follower_id  bigint NOT NULL,
  following_id bigint NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (follower_id, following_id)
);
CREATE INDEX IF NOT EXISTS follows_following_idx
  ON follows (following_id);

-- The content host. A row per file, keyed by the id in /f/<id>, so a link can
-- be killed without hunting down the blob it points at. status: live | blocked
-- | deleted. The url is blob storage; the shortlink is the switch.
CREATE TABLE IF NOT EXISTS host_files (
  id         text PRIMARY KEY,
  user_id    bigint,
  url        text NOT NULL,
  hash       text,                             -- so a takedown can block the bytes everywhere
  mimetype   text NOT NULL,
  bytes      bigint NOT NULL,
  verdict    text NOT NULL DEFAULT 'allow',   -- allow | review
  status     text NOT NULL DEFAULT 'live',
  ip_hash    text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS host_files_user_idx
  ON host_files (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS host_files_review_idx
  ON host_files (verdict, created_at DESC)
  WHERE verdict <> 'allow';
CREATE INDEX IF NOT EXISTS host_files_live_idx
  ON host_files (status, created_at DESC)
  WHERE status = 'live';
CREATE INDEX IF NOT EXISTS host_files_hash_idx
  ON host_files (hash);

-- Pastes: the text half of the file host, for content hosters. The row stays
-- after a delete so the record survives; the body is blanked, the link dies.
CREATE TABLE IF NOT EXISTS pastes (
  id         text PRIMARY KEY,
  user_id    bigint NOT NULL,
  title      text,
  body       text NOT NULL,
  bytes      integer NOT NULL,
  views      integer NOT NULL DEFAULT 0,
  status     text NOT NULL DEFAULT 'live',
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pastes_user_idx
  ON pastes (user_id, created_at DESC);

-- Something worth telling someone about: a guestbook note, a badge, a reply.
-- The dashboard polls the unread ones for the corner popup.
CREATE TABLE IF NOT EXISTS notifications (
  id         bigserial PRIMARY KEY,
  user_id    bigint NOT NULL,
  kind       text NOT NULL,             -- guestbook | badge | system
  title      text NOT NULL,
  body       text,
  link       text,                      -- a dashboard view name
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS notifications_user_idx
  ON notifications (user_id, created_at DESC);

-- Signup keys: accounts are invite only, and a key is made in the admin panel.
-- A key is single-use. The row stays after use so the admin list shows who
-- joined with it; revoked keys stop working before they are used.
CREATE TABLE IF NOT EXISTS signup_keys (
  code             text PRIMARY KEY,
  note             text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz,
  used_at          timestamptz,
  used_by          bigint,
  used_by_username text,
  revoked          boolean NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS signup_keys_created_idx
  ON signup_keys (created_at DESC);

-- The feedback survey. interest is which subscription they asked about, so the
-- answers double as a waiting list.
CREATE TABLE IF NOT EXISTS surveys (
  id         bigserial PRIMARY KEY,
  user_id    bigint NOT NULL,
  rating     smallint,                  -- 1..5, how it is going
  liked      text,                      -- what they like
  feedback   text,                      -- free text
  interest   text,                      -- none | premium | hoster | verified
  wants      text,                      -- what they would want
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS surveys_user_idx
  ON surveys (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS surveys_created_idx
  ON surveys (created_at DESC);

-- Soft delete: the users row stays after an account is deleted, so the account
-- can still be found. deleted_username keeps the name even after it is reused.
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS deleted_username text;

-- Hidden aliases and the ban fields. The app adds these itself on first
-- request too (api/_lib.js), so a deploy that lands before this script still
-- enforces bans and serves the guestbook.
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS alias text;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS banned_until timestamptz;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS banned_permanent boolean DEFAULT false;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS ban_reason text;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS ban_keep_profile boolean DEFAULT true;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS terminated boolean DEFAULT false;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS terminated_reason text;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS terminated_at timestamptz;
-- A hosted file can be given a deadline, and a report says what it is about.
ALTER TABLE IF EXISTS host_files ADD COLUMN IF NOT EXISTS storage text NOT NULL DEFAULT 'blob';
ALTER TABLE IF EXISTS host_files ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE IF EXISTS host_files ADD COLUMN IF NOT EXISTS reviewed boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS host_files_reviewed_idx
  ON host_files (reviewed, created_at DESC);
ALTER TABLE IF EXISTS host_uploads ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE IF EXISTS reports ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'page';

CREATE INDEX IF NOT EXISTS users_deleted_idx
  ON users (deleted_at);
CREATE INDEX IF NOT EXISTS users_live_username_idx
  ON users (LOWER(username))
  WHERE deleted_at IS NULL;

-- Verified now means "verified creator", so the old verified badge became
-- Member. Every verified row predates that split and moves over; the DO block
-- keeps this script runnable on a database that has no user_badges yet.
DO $$
BEGIN
  IF to_regclass('public.user_badges') IS NOT NULL THEN
    DELETE FROM user_badges ub
     WHERE ub.badge_id = 'verified'
       AND EXISTS (
         SELECT 1 FROM user_badges m
          WHERE m.user_id = ub.user_id AND m.badge_id = 'member'
       );
    UPDATE user_badges SET badge_id = 'member' WHERE badge_id = 'verified';
  END IF;
END $$;
SQL

echo "→ tables present:"
psql "$DATABASE_URL" -c "\dt blocked_hashes" -c "\dt moderation_events" -c "\dt guestbook" -c "\dt reports"
echo "done."
