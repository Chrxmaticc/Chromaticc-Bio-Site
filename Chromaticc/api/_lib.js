// api/_lib.js
//
// Shared server helpers: the pg pool, session lookup and upload moderation.
// Every server-side function imports from here so the project stays under the
// Vercel function limit.

import crypto from 'crypto';
import { Pool } from 'pg';


export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false },
  // Serverless scales by instance, so every instance must stay small. Without a
  // cap a burst of traffic opens one connection per request and the database
  // refuses them all, which is how a traffic spike turns into an outage.
  max: 3,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 5_000,
  query_timeout: 8_000
});

/* ═════════ THROTTLING ═════════ */
//
// A speed bump, honestly labelled. Serverless instances are short-lived and
// there can be several of them, so this stops one client hammering one warm
// instance; it is not a distributed rate limiter. The real limits belong in
// front of the app (Cloudflare / Vercel firewall).

const buckets = new Map();

export function clientIp(req) {
  const fwd = req.headers && req.headers['x-forwarded-for'];
  const ip = (Array.isArray(fwd) ? fwd[0] : String(fwd || '')).split(',')[0].trim()
    || (req.headers && req.headers['x-real-ip'])
    || (req.socket && req.socket.remoteAddress)
    || 'unknown';
  return ip.slice(0, 64);
}

export function throttle(bucket, key, limit, windowMs) {
  const now = Date.now();
  const id = bucket + ':' + String(key || 'unknown');
  let b = buckets.get(id);
  if (!b || now - b.start >= windowMs) {
    b = { start: now, count: 0 };
    buckets.set(id, b);
  }
  b.count++;

  // keep a runaway key space from being its own memory leak
  if (buckets.size > 2000) {
    for (const [k, v] of buckets) if (now - v.start > 3_600_000) buckets.delete(k);
  }

  const retryAfter = Math.max(1, Math.ceil((b.start + windowMs - now) / 1000));
  return { ok: b.count <= limit, retryAfter, remaining: Math.max(0, limit - b.count) };
}

export function tooMany(res, gate, message) {
  res.setHeader('Retry-After', String(gate.retryAfter));
  return res.status(429).json({ error: message || 'Too many requests, slow down.' });
}

/* The session lives in an httpOnly cookie, so page script can never read it.
   The Authorization header is still accepted for API clients that hold a token themselves. */
function readToken(req) {
  if (req.headers.cookie) {
    const m = req.headers.cookie.match(/(?:^|;\s*)token=([^;]+)/);
    if (m) return decodeURIComponent(m[1]);
  }
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

/* The app depends on columns and two small tables an older install predates:
   soft delete, the hidden alias, the ban fields, the guestbook and what tells
   people about it. setup-db.sh creates them for new installs; this covers a
   deploy that lands before the script is run, so a ban cannot be bypassed (or
   the guestbook stay empty) just because a column was never added. Idempotent,
   and one round trip per process. */
let userSchema = null;
export function ensureUserSchema() {
  if (!userSchema) {
    userSchema = Promise.resolve()
      .then(() => pool.query(`
        ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
        ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS deleted_username text;
        ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS alias text;
        ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS banned_until timestamptz;
        ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS banned_permanent boolean DEFAULT false;
        ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS ban_reason text;
        ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS ban_keep_profile boolean DEFAULT true;
        ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS terminated boolean DEFAULT false;
        ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS terminated_reason text;
        ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS terminated_at timestamptz;

        CREATE TABLE IF NOT EXISTS guestbook (
          id         bigserial PRIMARY KEY,
          user_id    bigint NOT NULL,
          author     text NOT NULL DEFAULT 'Anonymous',
          text       text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS guestbook_user_idx
          ON guestbook (user_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS notifications (
          id         bigserial PRIMARY KEY,
          user_id    bigint NOT NULL,
          kind       text NOT NULL,
          title      text NOT NULL,
          body       text,
          link       text,
          read_at    timestamptz,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS notifications_user_idx
          ON notifications (user_id, created_at DESC);

        /* Follows: one row per direction. The pair is the primary key, so a
           double click cannot make two rows. */
        CREATE TABLE IF NOT EXISTS follows (
          follower_id  bigint NOT NULL,
          following_id bigint NOT NULL,
          created_at   timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (follower_id, following_id)
        );
        CREATE INDEX IF NOT EXISTS follows_following_idx
          ON follows (following_id);

        /* Signup keys: accounts are invite only, and a key is made in admin. */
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

        /* The feedback survey. It was only ever created by setup-db.sh, so a
           deploy that landed before the script was run answered "surveys are
           not set up yet" and the dashboard showed "feedback failed". */
        CREATE TABLE IF NOT EXISTS surveys (
          id         bigserial PRIMARY KEY,
          user_id    bigint NOT NULL,
          rating     smallint,
          liked      text,
          feedback   text,
          interest   text,
          wants      text,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        ALTER TABLE IF EXISTS surveys ADD COLUMN IF NOT EXISTS rating smallint;
        ALTER TABLE IF EXISTS surveys ADD COLUMN IF NOT EXISTS liked text;
        ALTER TABLE IF EXISTS surveys ADD COLUMN IF NOT EXISTS feedback text;
        ALTER TABLE IF EXISTS surveys ADD COLUMN IF NOT EXISTS interest text;
        ALTER TABLE IF EXISTS surveys ADD COLUMN IF NOT EXISTS wants text;
        CREATE INDEX IF NOT EXISTS surveys_user_idx
          ON surveys (user_id, created_at DESC);

        /* The file host. Rows outlive the bytes: status is the kill switch. */
        CREATE TABLE IF NOT EXISTS host_files (
          id         text PRIMARY KEY,
          user_id    bigint,
          url        text NOT NULL,
          hash       text,
          mimetype   text NOT NULL,
          bytes      bigint NOT NULL,
          verdict    text NOT NULL DEFAULT 'allow',
          status     text NOT NULL DEFAULT 'live',
          ip_hash    text,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS host_files_user_idx
          ON host_files (user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS host_files_hash_idx
          ON host_files (hash);
        /* bytes live in our own database now; the column says which rows still
           point at the old blob store so both kinds keep resolving */
        ALTER TABLE IF EXISTS host_files ADD COLUMN IF NOT EXISTS storage text NOT NULL DEFAULT 'blob';
        /* A file can carry a deadline. The row is still the kill switch, so an
           expired file is refused at serve time and its slices are freed. */
        ALTER TABLE IF EXISTS host_files ADD COLUMN IF NOT EXISTS expires_at timestamptz;
        /* review-first: every file is listed for a human, and this is the
           switch that says one was looked at */
        ALTER TABLE IF EXISTS host_files ADD COLUMN IF NOT EXISTS reviewed boolean NOT NULL DEFAULT false;
        CREATE INDEX IF NOT EXISTS host_files_reviewed_idx
          ON host_files (reviewed, created_at DESC);
        ALTER TABLE IF EXISTS host_uploads ADD COLUMN IF NOT EXISTS expires_at timestamptz;
        /* what a report is about: a page, or a file we host */
        ALTER TABLE IF EXISTS reports ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'page';

        /* An upload in progress: the id here is the file id it will get, so a
           custom link is reserved before the first byte is sent. */
        CREATE TABLE IF NOT EXISTS host_uploads (
          id         text PRIMARY KEY,
          user_id    bigint NOT NULL,
          size       bigint NOT NULL,
          slug       text,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS host_uploads_user_idx
          ON host_uploads (user_id, created_at DESC);

        /* One row per 3 MB slice. 3 MB is under the 4.5 MB request cap that a
           serverless function enforces, which is why this exists at all. */
        CREATE TABLE IF NOT EXISTS host_chunks (
          id         text NOT NULL,
          idx        integer NOT NULL,
          bytes      bytea NOT NULL,
          PRIMARY KEY (id, idx)
        );

        /* Pastes: the text side of the file host, for content hosters. */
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
      `))
      .catch((err) => {
        userSchema = null; // let the next request try again
        console.error('[schema] ensure tables/columns:', err.message);
      });
  }
  return userSchema;
}

/* ═════════ HOST TIERS ═════════
   What a badge buys. Free is the baseline, premium multiplies it and adds
   custom links, and content hoster adds pastes on top. The numbers are real
   ceilings — a page that promised a petabyte and then refused a 30 MB clip
   would be worse than one that is honest about 25 GB. */
export const HOST_TIERS = {
  free:    { key: 'free',    label: 'Free',           perDay: 20,  storage: 500 * 1024 * 1024,       maxFile: 50 * 1024 * 1024,  pastes: 0,   vanity: false, expiry: false },
  premium: { key: 'premium', label: 'Premium',        perDay: 60,  storage: 5 * 1024 * 1024 * 1024,  maxFile: 50 * 1024 * 1024,  pastes: 0,   vanity: true,  expiry: false },
  hoster:  { key: 'hoster',  label: 'Content Hoster', perDay: 250, storage: 50 * 1024 * 1024 * 1024, maxFile: 200 * 1024 * 1024, pastes: 500, vanity: true,  expiry: true },
};

/* 3 MB: under the 4.5 MB body cap a serverless function enforces, with room
   for multipart framing. Both the uploader and the streamer use it. */
export const HOST_CHUNK_BYTES = 3 * 1024 * 1024;

/* The emergency path: a whole file in one blob request is bounded by the
   function's 4.5 MB body cap, so the fallback stops short of it. */
export const HOST_BLOB_MAX = 4 * 1024 * 1024 - 128 * 1024;

export async function hostTier(userId) {
  try {
    const r = await pool.query(
      `SELECT badge_id FROM user_badges WHERE user_id = $1 AND badge_id IN ('hoster','premium')`,
      [userId]
    );
    const ids = r.rows.map(x => x.badge_id);
    if (ids.includes('hoster')) return HOST_TIERS.hoster;
    if (ids.includes('premium')) return HOST_TIERS.premium;
  } catch (err) {
    /* no user_badges yet is not an error worth failing an upload over */
    console.error('[tier]', err.message);
  }
  return HOST_TIERS.free;
}

export async function getSession(req) {
  const token = readToken(req);
  if (!token) return null;

  await ensureUserSchema();

  // Primary: sessions table
  try {
    const r = await pool.query(
      `SELECT u.id, u.username, u.email, u.created_at,
              u.banned_until, u.banned_permanent, u.ban_reason,
              u.terminated, u.terminated_reason,
              s.token, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = $1 AND s.expires_at > NOW() AND u.deleted_at IS NULL
       LIMIT 1`,
      [token]
    );
    if (r.rows.length) return { user: r.rows[0], token };
  } catch (err) {
    console.error('[auth] session lookup failed:', err.message);
  }

  // Fallback: users.token column
  try {
    const r = await pool.query(
      `SELECT id, username, email, created_at, token,
              banned_until, banned_permanent, ban_reason,
              terminated, terminated_reason
         FROM users WHERE token = $1 AND deleted_at IS NULL LIMIT 1`,
      [token]
    );
    if (r.rows.length) {
      // Auto-repair: if sessions row is missing but user.token matches, create it
      try {
        await pool.query(
          `INSERT INTO sessions (token, user_id, user_agent, ip)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (token) DO NOTHING`,
          [token, r.rows[0].id, (req.headers['user-agent'] || '').slice(0, 200), null]
        );
      } catch (e) { /* silent */ }
      return { user: r.rows[0], token };
    }
  } catch (err) {
    console.error('[auth] fallback lookup failed:', err.message);
  }

  return null;
}

/* ═════════ BANS ═════════ */
//
// A ban has to hold everywhere, not just at the login form. Every authed
// endpoint goes through requireAuth (data.js repeats the check for its own
// token lookup), so a session that was already open, a second device or a
// token still sitting in the users row all stop working the moment the ban is
// written. The public page is a 404 for the same window.
export function banState(user) {
  if (!user) return null;
  if (user.terminated) {
    return { kind: 'terminated', permanent: true, until: null, reason: user.terminated_reason || '' };
  }
  const until = user.banned_until ? new Date(user.banned_until) : null;
  const active = !!until && !Number.isNaN(until.getTime()) && until.getTime() > Date.now();
  if (user.banned_permanent === true || active) {
    return {
      kind: 'banned',
      permanent: user.banned_permanent === true,
      until: user.banned_permanent === true ? null : until.toISOString(),
      reason: user.ban_reason || ''
    };
  }
  return null;
}

export function banResponse(res, ban) {
  res.setHeader('Cache-Control', 'no-store');
  const message = ban.kind === 'terminated'
    ? 'This account has been terminated.'
    : ban.permanent
      ? 'This account is permanently banned.'
      : 'This account is banned.';
  return res.status(403).json({ error: 'banned', banned: true, message, ban });
}

export async function requireAuth(req, res) {
  const session = await getSession(req);
  if (!session) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(401).json({ message: 'Invalid or expired token' });
    return null;
  }
  const ban = banState(session.user);
  if (ban) {
    banResponse(res, ban);
    return null;
  }
  return session;
}

export function readRawToken(req) {
  return readToken(req);
}

/* ═════════ MODERATION ═════════ */
//
// Upload moderation for Chromaticc.
//
// What this is:
//   - a vendor classifier pass (Sightengine) for gore, explicit nudity and
//     offensive imagery on every uploaded file
//   - an exact-hash blocklist, so media that was already confirmed bad is
//     refused the moment it is uploaded again
//   - an event log + review queue + optional alert webhook
//
// What this is NOT:
//   it cannot detect CSAM. No image classifier can, reliably or safely.
//   Detecting known child sexual abuse material means matching per-file
//   hashes against a vetted database (PhotoDNA / Google CSAI Match) and
//   reporting to the authorities. See MODERATION.md before touching that.
//
// Design rule: a file that is refused is never written to blob storage and
// never copied anywhere. Only its hash and metadata are kept.


const SE_USER = process.env.SIGHTENGINE_USER || '';
const SE_SECRET = process.env.SIGHTENGINE_SECRET || '';
const SE_MODELS = process.env.MODERATION_MODELS || 'nudity-2.1,offensive-2.0,gore-2.0';

// Documented provider ceilings. A file above these is NOT "probably fine":
// check.json caps images at 12 MB and the synchronous video endpoint at 50 MB,
// so anything bigger comes back as an error. Sending it anyway and storing the
// result is how an unscanned file reaches a live page.
export const IMAGE_SCAN_LIMIT = 12 * 1024 * 1024;
export const VIDEO_SCAN_LIMIT = 50 * 1024 * 1024;

const GORE_T = Number(process.env.MODERATION_GORE_THRESHOLD || 0.6);
const NSFW_T = Number(process.env.MODERATION_NSFW_THRESHOLD || 0.65);
const SUGGESTIVE_T = Number(process.env.MODERATION_SUGGESTIVE_THRESHOLD || 0.9);

// When enforcement is on, uploads that cannot be scanned are refused as well.
const ENFORCE = process.env.MODERATION_ENFORCE === '1';
const WEBHOOK = process.env.MODERATION_WEBHOOK_URL || '';

export const ALLOW = 'allow';
export const REVIEW = 'review';
export const BLOCK = 'block';

export function hashBuffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function isConfigured() {
  return Boolean(SE_USER && SE_SECRET);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function maxValue(obj) {
  if (!obj || typeof obj !== 'object') return 0;
  return Object.values(obj).reduce((m, v) => (typeof v === 'number' && v > m ? v : m), 0);
}

/* ── Sightengine ─────────────────────────────────────────── */

async function checkWithSightengine(buffer, mimetype, filename) {
  // check.json is image-only; video has its own synchronous endpoint. Posting a
  // video to check.json just returns an error, which used to be logged as
  // "review" and stored anyway.
  const isVideo = /^video\//i.test(String(mimetype || ''));
  const endpoint = isVideo
    ? 'https://api.sightengine.com/1.0/video/check-sync.json'
    : 'https://api.sightengine.com/1.0/check.json';

  const form = new FormData();
  form.append('api_user', SE_USER);
  form.append('api_secret', SE_SECRET);
  form.append('models', SE_MODELS);
  if (isVideo) form.append('interval', '1');
  form.append('media', new Blob([buffer], { type: mimetype || 'application/octet-stream' }), filename || 'upload');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), isVideo ? 12_000 : 9000);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      body: form,
      signal: controller.signal
    });
    if (!res.ok) throw new Error('provider returned ' + res.status);
    const json = await res.json();
    if (json.status !== 'success') throw new Error('provider error: ' + (json.error?.message || 'unknown'));
    return json;
  } finally {
    clearTimeout(timer);
  }
}

function readScores(json) {
  const nudity = (json && json.nudity) || {};
  const gore = (json && json.gore) || {};

  const goreScore = Math.max(num(gore.prob), num(maxValue(gore.classes)) * 0.9);
  const explicit = Math.max(
    num(nudity.sexual_activity),
    num(nudity.sexual_display),
    num(nudity.explicit)
  );
  const suggestive = Math.max(
    num(nudity.erotica),
    num(nudity.very_suggestive),
    num(nudity.suggestive)
  );

  return { gore: goreScore, explicit, suggestive, raw: { gore, nudity } };
}

export function decide(scores) {
  if (scores.gore >= GORE_T) {
    return { verdict: BLOCK, reason: 'gore', score: scores.gore };
  }
  if (scores.explicit >= NSFW_T) {
    return { verdict: BLOCK, reason: 'explicit-nudity', score: scores.explicit };
  }
  if (scores.suggestive >= SUGGESTIVE_T) {
    return { verdict: REVIEW, reason: 'suggestive', score: scores.suggestive };
  }
  return { verdict: ALLOW, reason: null, score: 0 };
}

/* ── storage helpers (all fail soft: moderation must not break uploads) ── */

export async function isBlockedHash(hash) {
  try {
    const r = await pool.query('SELECT 1 FROM blocked_hashes WHERE hash = $1 LIMIT 1', [hash]);
    return r.rowCount > 0;
  } catch (err) {
    console.error('[moderation] blocklist lookup failed:', err.message);
    return false;
  }
}

export async function addBlockedHash(hash, reason, note) {
  await pool.query(
    `INSERT INTO blocked_hashes (hash, reason, note) VALUES ($1, $2, $3)
     ON CONFLICT (hash) DO UPDATE SET reason = EXCLUDED.reason, note = EXCLUDED.note`,
    [hash, reason || 'manual', note || null]
  );
}

export async function recordEvent(event) {
  try {
    const r = await pool.query(
      `INSERT INTO moderation_events
         (user_id, hash, verdict, reason, score, provider, mimetype, bytes, page, severity)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id`,
      [
        event.userId || null,
        event.hash || null,
        event.verdict,
        event.reason || null,
        event.score == null ? null : Number(event.score),
        event.provider || null,
        event.mimetype || null,
        event.bytes || null,
        event.page || null,
        event.severity || 'normal'
      ]
    );
    return r.rows[0]?.id || null;
  } catch (err) {
    console.error('[moderation] event insert failed:', err.message);
    return null;
  }
}

/* ── alerts: metadata only, never the media ──────────────── */

export async function alert(message, fields) {
  if (!WEBHOOK) return;
  const lines = Object.entries(fields || {})
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `**${k}**: ${v}`);
  try {
    await fetch(WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'chromaticc moderation',
        content: `**${message}**\n${lines.join('\n')}`,
        allowed_mentions: { parse: [] }
      })
    });
  } catch (err) {
    console.error('[moderation] webhook failed:', err.message);
  }
}

/* ── remote media: the images people paste as a URL ─────── */
//
// A profile avatar, page background or image widget can be a hotlinked URL.
// Those never touch /api/upload, so nothing scanned them. This fetches the URL
// server-side and runs the same pipeline, with the obvious SSRF guards: https
// only, no IP literals or internal names, no redirects, media content-type only
// and a hard byte cap. A URL that cannot be fetched is not blocked (a dead link
// is not a crime), but a URL that scans bad is.

const REMOTE_CACHE = new Map();
const REMOTE_TTL = 10 * 60_000;

function isInternalHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;      // IPv4 literal
  if (h.includes(':') || h.startsWith('[')) return true;     // IPv6 literal
  if (!h.includes('.')) return true;
  return false;
}

function isOwnBlobUrl(url) {
  try {
    const h = new URL(String(url)).hostname.toLowerCase();
    return h === 'blob.vercel-storage.com' || h.endsWith('.blob.vercel-storage.com');
  } catch (e) {
    return false;
  }
}

async function scanRemoteMedia(url, { userId, page, timeoutMs = 4500 } = {}) {
  const raw = String(url || '').trim();
  if (!/^https:\/\//i.test(raw)) return { skipped: 'not-https' };

  let parsed;
  try { parsed = new URL(raw); } catch (e) { return { skipped: 'bad-url' }; }
  if (isInternalHost(parsed.hostname)) {
    return { blocked: true, verdict: BLOCK, reason: 'internal-host', provider: 'guard' };
  }

  const cached = REMOTE_CACHE.get(raw);
  if (cached && Date.now() - cached.at < REMOTE_TTL) return cached.result;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const r = await fetch(parsed.toString(), {
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'image/*,video/*', 'User-Agent': 'Chromaticc/1.0' }
    });
    if (r.status >= 300 && r.status < 400) return { skipped: 'redirect' };
    if (!r.ok) return { skipped: 'fetch-' + r.status };

    const type = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!/^(image|video)\//.test(type)) return { skipped: 'not-media' };

    const claimed = Number(r.headers.get('content-length') || 0);
    const limit = type.startsWith('video/') ? VIDEO_SCAN_LIMIT : IMAGE_SCAN_LIMIT;
    if (claimed && claimed > limit) {
      const result = { blocked: true, verdict: BLOCK, reason: 'too-large-to-scan', provider: 'size' };
      REMOTE_CACHE.set(raw, { at: Date.now(), result });
      return result;
    }

    const buffer = Buffer.from(await r.arrayBuffer());
    if (buffer.length > limit) {
      const result = { blocked: true, verdict: BLOCK, reason: 'too-large-to-scan', provider: 'size' };
      REMOTE_CACHE.set(raw, { at: Date.now(), result });
      return result;
    }

    const scanned = await scanUpload({ buffer, mimetype: type, filename: parsed.pathname.split('/').pop() || 'remote', userId, page });
    const result = {
      verdict: scanned.verdict,
      reason: scanned.reason,
      provider: scanned.provider,
      blocked: scanned.verdict === BLOCK
    };

    if (REMOTE_CACHE.size > 300) REMOTE_CACHE.clear();
    REMOTE_CACHE.set(raw, { at: Date.now(), result });
    return result;
  } catch (err) {
    // A timeout is not a clean bill of health. Callers must decide what to do
    // with it instead of treating it like an unreachable-but-harmless link.
    if (err && (err.name === 'AbortError' || /abort/i.test(String(err.message)))) {
      return { unverified: true, reason: 'timeout' };
    }
    return { skipped: 'error' };
  } finally {
    clearTimeout(timer);
  }
}

/* ── one gate for every media URL a save wants to store ──── */
//
// `entries` are { field, url, clear? }. Anything hosted on our own blob was
// already scanned by /api/upload and is skipped. The rest are fetched in
// parallel under one short deadline, so a save costs at most `timeoutMs` no
// matter how many images it references — it can never run into the function
// timeout.
//
// Returns:
//   blocked    the field that scanned bad (the caller refuses the save)
//   unverified fields that could not be checked in time (the caller clears them
//              and still saves, so nothing unscanned is ever stored)
export async function screenMedia(entries, { userId, page, timeoutMs = 4500 } = {}) {
  const list = (entries || []).filter(e =>
    e && typeof e.url === 'string' && /^https?:\/\//i.test(e.url) && !isOwnBlobUrl(e.url)
  );
  if (!list.length) return { blocked: null, unverified: [] };

  const pending = new Map();
  for (const e of list) {
    if (!pending.has(e.url)) pending.set(e.url, scanRemoteMedia(e.url, { userId, page, timeoutMs }));
  }

  const results = await Promise.all(list.map(async e => ({ entry: e, verdict: await pending.get(e.url) })));
  const blocked = results.find(r => r.verdict && r.verdict.blocked);
  const unverified = results.filter(r => r.verdict && r.verdict.unverified).map(r => r.entry);

  return { blocked: blocked ? blocked.entry.field : null, unverified };
}

/* ── the entry point used by upload.js ───────────────────── */

export async function scanUpload({ buffer, mimetype, filename, userId, page }) {
  const hash = hashBuffer(buffer);
  const bytes = buffer.length;

  // 1. exact hash match: already-confirmed material, refused before storage.
  if (await isBlockedHash(hash)) {
    const id = await recordEvent({ hash, verdict: BLOCK, reason: 'hash-match', score: 1, provider: 'blocklist', mimetype, bytes, userId, page, severity: 'high' });
    await alert('Upload blocked — known hash', { id, page, hash, user: userId });
    return { verdict: BLOCK, reason: 'hash-match', score: 1, hash, provider: 'blocklist' };
  }

  // 2. no provider configured: allow by default so the site keeps working,
  //    refuse if the operator opted into strict mode.
  if (!isConfigured()) {
    await recordEvent({ hash, verdict: ENFORCE ? BLOCK : ALLOW, reason: 'moderation-not-configured', score: null, provider: 'none', mimetype, bytes, userId, page });
    if (ENFORCE) return { verdict: BLOCK, reason: 'moderation-not-configured', score: 0, hash, provider: 'none' };
    return { verdict: ALLOW, reason: null, score: 0, hash, provider: 'none', unscanned: true };
  }

  // 3. classifier pass.
  let json;
  try {
    json = await checkWithSightengine(buffer, mimetype, filename);
  } catch (err) {
    const reason = 'provider-error: ' + err.message;
    await recordEvent({ hash, verdict: ENFORCE ? BLOCK : REVIEW, reason, score: null, provider: 'sightengine', mimetype, bytes, userId, page, severity: 'high' });
    return { verdict: ENFORCE ? BLOCK : REVIEW, reason, score: 0, hash, provider: 'sightengine' };
  }

  const scores = readScores(json);
  const verdict = decide(scores);

  const id = await recordEvent({
    hash,
    verdict: verdict.verdict,
    reason: verdict.reason,
    score: verdict.score,
    provider: 'sightengine',
    mimetype,
    bytes,
    userId,
    page,
    severity: verdict.verdict === BLOCK ? 'high' : 'normal'
  });

  if (verdict.verdict !== ALLOW) {
    await alert(`Upload flagged — ${verdict.verdict}`, {
      id,
      page,
      user: userId,
      reason: verdict.reason,
      score: verdict.score?.toFixed?.(3)
    });
  }

  return { ...verdict, hash, provider: 'sightengine', scores };
}
