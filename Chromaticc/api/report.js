// api/report.js
//
// Public reporting endpoint. Anyone can flag a page; the report is stored and
// optionally pushed to a Discord webhook. Reports about illegal imagery are
// marked critical and never include the media itself — only the page and the
// reporter's description.

import crypto from 'crypto';
import { pool } from './_auth.js';
import { alert } from './_moderation.js';

const REASONS = new Set([
  'csam',
  'gore',
  'sexual-content',
  'harassment',
  'hate',
  'impersonation',
  'spam',
  'other'
]);

const CRITICAL = new Set(['csam']);

// Very small in-process throttle. Serverless instances are short-lived, so this
// is a speed bump, not a real rate limiter.
const seen = new Map();

function throttled(key) {
  const now = Date.now();
  const last = seen.get(key) || 0;
  seen.set(key, now);
  if (seen.size > 500) {
    for (const [k, t] of seen) if (now - t > 60_000) seen.delete(k);
  }
  return now - last < 4000;
}

function clean(value, max) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
  const reporterHash = crypto.createHash('sha256').update(ip + '|' + (process.env.REPORT_SALT || 'chromaticc')).digest('hex').slice(0, 16);

  if (throttled(reporterHash)) {
    return res.status(429).json({ error: 'One report at a time, please.' });
  }

  const body = req.body || {};
  const page = clean(body.username || body.page, 40).toLowerCase().replace(/^@/, '');
  const reason = clean(body.reason, 40);
  const details = clean(body.details, 2000);

  if (!/^[a-z0-9_.-]{1,40}$/.test(page)) {
    return res.status(400).json({ error: 'Which page?' });
  }
  if (!REASONS.has(reason)) {
    return res.status(400).json({ error: 'Pick a reason.' });
  }

  const critical = CRITICAL.has(reason);
  let id = null;

  try {
    const r = await pool.query(
      `INSERT INTO reports (page, reason, details, reporter_hash, status, severity)
       VALUES ($1, $2, $3, $4, 'open', $5)
       RETURNING id`,
      [page, reason, details || null, reporterHash, critical ? 'critical' : 'normal']
    );
    id = r.rows[0]?.id || null;
  } catch (err) {
    console.error('[report] insert failed:', err.message);
    return res.status(500).json({ error: 'Could not file that report.' });
  }

  await alert(critical ? 'CRITICAL report — possible illegal imagery' : 'Page reported', {
    id,
    page: '/' + page,
    reason,
    details: details ? details.slice(0, 300) : null
  });

  return res.status(200).json({
    ok: true,
    id,
    // Nothing about the report is echoed back beyond the reference.
    message: critical
      ? 'Reported. This one goes to the top of the queue.'
      : 'Reported. Thank you.'
  });
}
