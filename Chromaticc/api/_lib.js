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

export async function getSession(req) {
  const token = readToken(req);
  if (!token) return null;

  // Primary: sessions table
  try {
    const r = await pool.query(
      `SELECT u.id, u.username, u.email, u.created_at, s.token, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = $1 AND s.expires_at > NOW()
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
      'SELECT id, username, email, created_at, token FROM users WHERE token = $1 LIMIT 1',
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

export async function requireAuth(req, res) {
  const session = await getSession(req);
  if (!session) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(401).json({ message: 'Invalid or expired token' });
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
  const form = new FormData();
  form.append('api_user', SE_USER);
  form.append('api_secret', SE_SECRET);
  form.append('models', SE_MODELS);
  form.append('media', new Blob([buffer], { type: mimetype || 'application/octet-stream' }), filename || 'upload');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);

  try {
    const res = await fetch('https://api.sightengine.com/1.0/check.json', {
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
