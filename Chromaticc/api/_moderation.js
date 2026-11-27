// api/_moderation.js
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

import crypto from 'crypto';
import { pool } from './_auth.js';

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
