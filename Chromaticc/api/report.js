// api/report.js
//
// Public reporting endpoint. Anyone can flag a page; the report is stored and
// optionally pushed to a Discord webhook. Reports about illegal imagery are
// marked critical and never include the media itself — only the page and the
// reporter's description.

import crypto from 'crypto';
import { pool, alert, clientIp, throttle, tooMany } from './_lib.js';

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

function clean(value, max) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const ip = clientIp(req);
  const reporterHash = crypto.createHash('sha256').update(ip + '|' + (process.env.REPORT_SALT || 'chromaticc')).digest('hex').slice(0, 16);

  // one every four seconds, and a hard ceiling per reporter per hour, so a
  // grudge can't be turned into a flood of reports against one page
  const burst = throttle('report-burst', reporterHash, 1, 4000);
  if (!burst.ok) return tooMany(res, burst, 'One report at a time, please.');
  const hourly = throttle('report-hour', reporterHash, 20, 3_600_000);
  if (!hourly.ok) return tooMany(res, hourly, 'That is a lot of reports. Try again later.');
  const perPage = throttle('report-page', reporterHash + '|' + clean((req.body || {}).file || (req.body || {}).username || (req.body || {}).page, 300).toLowerCase(), 3, 3_600_000);
  if (!perPage.ok) return tooMany(res, perPage, 'You already reported that page.');

  const body = req.body || {};
  const kind = body.kind === 'file' ? 'file' : 'page';
  /* a hosted file arrives as /f/<id>, a bare id, or the whole link */
  const raw = clean(kind === 'file' ? (body.file || body.page) : (body.username || body.page), 300).toLowerCase();
  const fileId = kind === 'file' ? (raw.match(/(?:^|\/)f\/([a-z0-9][a-z0-9_-]{2,31})(?:[?#]|$)/) || raw.match(/^([a-z0-9][a-z0-9_-]{2,31})$/)) : null;
  const page = kind === 'file' ? (fileId ? 'f/' + fileId[1] : '') : raw.replace(/^@/, '');
  const reason = clean(body.reason, 40);
  const details = clean(body.details, 2000);

  if (kind === 'file') {
    if (!page) return res.status(400).json({ error: 'Which file? Paste the /f/ link.' });
    /* a report against a link that does not exist is noise in the queue */
    try {
      const f = await pool.query('SELECT 1 FROM host_files WHERE id = $1 LIMIT 1', [fileId[1]]);
      if (!f.rows[0]) return res.status(404).json({ error: 'That file link does not exist.' });
    } catch (err) {
      console.error('[report] file lookup failed:', err.message);
      return res.status(503).json({ error: 'Could not check that link. Try again.' });
    }
  } else if (!/^[a-z0-9_.-]{1,40}$/.test(page)) {
    return res.status(400).json({ error: 'Which page?' });
  }
  if (!REASONS.has(reason)) {
    return res.status(400).json({ error: 'Pick a reason.' });
  }

  const critical = CRITICAL.has(reason);
  let id = null;

  try {
    const r = await pool.query(
      `INSERT INTO reports (page, reason, details, reporter_hash, status, severity, kind)
       VALUES ($1, $2, $3, $4, 'open', $5, $6)
       RETURNING id`,
      [page, reason, details || null, reporterHash, critical ? 'critical' : 'normal', kind]
    );
    id = r.rows[0]?.id || null;
  } catch (err) {
    console.error('[report] insert failed:', err.message);
    return res.status(500).json({ error: 'Could not file that report.' });
  }

  await alert(critical ? 'CRITICAL report — possible illegal imagery' : 'Page reported', {
    id,
    page: '/' + page,
    kind,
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
