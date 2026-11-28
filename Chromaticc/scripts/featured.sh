#!/usr/bin/env bash
# Chromaticc — who the homepage is showing this hour.
#
# /api/pages orders real users by md5(id + hour), so the deck is stable for an
# hour and reshuffles at the top of the next. This prints the same list without
# going through the API — handy for checking what the homepage will show.
#
#   export DATABASE_URL='postgresql://user:pass@host/db?sslmode=require'
#   ./scripts/featured.sh              # this hour
#   ./scripts/featured.sh 2026-11-28T19 # a specific hour (UTC)
#   LIMIT=6 ./scripts/featured.sh      # fewer names
#
# The SQL matches api/data.js: skipped are banned, terminated and hidden users,
# plus accounts with neither a bio nor a single widget.

set -euo pipefail

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set." >&2
  echo "  export DATABASE_URL='postgresql://user:pass@host/db?sslmode=require'" >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "psql not found. Install the Postgres client first:" >&2
  echo "  brew install postgresql                 # macOS" >&2
  echo "  sudo apt-get install postgresql-client  # Debian/Ubuntu" >&2
  exit 1
fi

HOUR="${1:-$(date -u +%Y-%m-%dT%H)}"
LIMIT="${LIMIT:-12}"

echo "→ hour $HOUR (UTC), up to $LIMIT pages"
echo

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v hour="$HOUR" -v lim="$LIMIT" <<'SQL'
WITH picks AS (
  SELECT u.id,
         u.username,
         u.profile_data::jsonb AS profile,
         COALESCE(p.view_count, 0) AS views,
         COALESCE(jsonb_array_length(
           CASE WHEN jsonb_typeof(p.layout_data::jsonb -> 'layout') = 'array'
                THEN p.layout_data::jsonb -> 'layout' END
         ), 0) AS widgets
  FROM users u
  LEFT JOIN profiles p ON p.user_id = u.id
  WHERE COALESCE(u.terminated, false) = false
    AND COALESCE(u.banned_permanent, false) = false
    AND (u.banned_until IS NULL OR u.banned_until < NOW())
    AND NOT COALESCE((u.profile_data::jsonb -> 'hidden' ->> 'enabled')::boolean, false)
  ORDER BY md5(u.id::text || :'hour')
  LIMIT 120
)
SELECT ROW_NUMBER() OVER () AS "#",
       username,
       COALESCE(NULLIF(profile ->> 'displayName', ''), username) AS name,
       COALESCE(NULLIF(profile ->> 'tagline', ''), NULLIF(profile ->> 'bio', ''), '') AS bio,
       views,
       widgets
FROM picks
WHERE widgets > 0 OR COALESCE(NULLIF(profile ->> 'tagline', ''), NULLIF(profile ->> 'bio', ''), '') <> ''
LIMIT :'lim';
SQL
