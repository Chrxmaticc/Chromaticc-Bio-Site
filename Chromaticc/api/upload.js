// api/upload.js
//
// Two upload surfaces, one file (the API is capped at seven files):
//
//   1. /api/upload            media for a page. Signed in. Scanned. Blob URL back.
//   2. /api/upload?host=1     the content host, in slices (init, chunk, finish)
//                             because a function body stops at 4.5 MB. Bytes
//                             live in our own database and stream back out at
//                             /f/<id>, so no blob store is involved.
//
// and one read surface:
//
//   GET /f/<id>               streams the bytes one slice at a time, Range aware,
//                             ~302 to blob storage for old rows and as the
//                             emergency fallback when our storage will not answer
//
// A file moderation refuses never reaches storage: the temp file is deleted and
// only a hash + metadata row is kept. When no scanner is configured there is
// nothing to run, so media is accepted and recorded as unscanned — unless the
// operator set MODERATION_ENFORCE=1, which makes that a refusal.

import { put } from '@vercel/blob';
import formidable from 'formidable';
import crypto from 'crypto';
import fs from 'fs';
import {
  pool,
  getSession, scanUpload, recordEvent, clientIp, throttle, tooMany,
  banState, banResponse, hostTier, HOST_CHUNK_BYTES, HOST_BLOB_MAX,
  isConfigured,
  BLOCK, REVIEW, ALLOW, IMAGE_SCAN_LIMIT, VIDEO_SCAN_LIMIT
} from './_lib.js';

export const config = {
  api: { bodyParser: false },
};

function sanitizeFilename(name) {
  return String(name || 'file')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 100)
    || 'file';
}

function getExtension(name) {
  const m = String(name || '').match(/\.([a-z0-9]+)$/i);
  return m ? '.' + m[1].toLowerCase() : '';
}

/* ═══════════════════════════════════════════════════════
   FILE HOST — what may exist, and what it may be
   ═══════════════════════════════════════════════════════
   Kind is decided by the bytes, never by the filename or the browser's
   Content-Type: both are attacker-controlled and both are only a suggestion.
   Nothing on this list is executable, and nothing on it can carry script
   (which is why SVG, HTML and PDF are absent, and why archives — the usual
   way to move a large set of files in one request — are absent too). Every
   type is stored and served with the type the bytes proved, under nosniff. */
const HOST_TYPES = {
  'image/png':  '.png',
  'image/jpeg': '.jpg',
  'image/gif':  '.gif',
  'image/webp': '.webp',
  'video/mp4':  '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/ogg':  '.ogg',
  'audio/wav':  '.wav',
  'audio/flac': '.flac',
  'audio/mp4':  '.m4a',
};

const MP4_VIDEO_BRANDS = new Set([
  'isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ',
  'dash', 'MSNV', 'mmp4'
]);

function sniffType(buf) {
  const at = (o, n) => buf.subarray(o, o + n).toString('latin1');
  if (buf.length >= 8 && buf[0] === 0x89 && at(1, 3) === 'PNG') return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (at(0, 6) === 'GIF87a' || at(0, 6) === 'GIF89a') return 'image/gif';
  if (at(0, 4) === 'RIFF' && at(8, 4) === 'WEBP') return 'image/webp';
  if (at(0, 4) === 'RIFF' && at(8, 4) === 'WAVE') return 'audio/wav';
  if (at(0, 4) === 'fLaC') return 'audio/flac';
  if (at(0, 4) === 'OggS') return 'audio/ogg';
  if (at(0, 3) === 'ID3') return 'audio/mpeg';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  /* the MP4 box header is shared by audio and video — and by HEIC/AVIF stills —
     so only the brands below are known video */
  if (buf.length >= 12 && at(4, 4) === 'ftyp') {
    const brand = at(8, 4);
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
    if (MP4_VIDEO_BRANDS.has(brand)) {
      /* an .m4a usually carries a plain MP4 brand (isom, mp42), not 'M4A '. A
         file with an audio sample entry and no video one is sound, not video. */
      const head = buf.subarray(0, 8192);
      const hasAudio = head.includes('mp4a');
      const hasVideo = head.includes('avc1') || head.includes('hev1') || head.includes('hvc1')
        || head.includes('vp09') || head.includes('av01') || head.includes('vp08');
      if (hasAudio && !hasVideo) return 'audio/mp4';
      return 'video/mp4';
    }
  }
  /* WebM and Matroska are the same container; the DocType near the start says
     which one, and only the WebM profile is on the list */
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    if (buf.subarray(0, 64).includes('webm')) return 'video/webm';
    return null;
  }
  return null;
}

/* The allowlist above already excludes these; naming them is for the error
   message, so someone who tried to host an .html gets told why. */
function dangerousKind(buf) {
  const head = buf.subarray(0, 128).toString('latin1').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<?xml') || head.startsWith('<svg') || head.includes('<svg')) return 'markup';
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return 'archive';
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return 'document'; // %PDF
  if (buf.subarray(0, 4).toString('latin1') === '\x7fELF') return 'executable';
  if (buf[0] === 0x4d && buf[1] === 0x5a) return 'executable';
  return null;
}

function publicOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const safeProto = proto === 'http' ? 'http' : 'https';
  /* a header is not trusted input: it ends up in a URL we hand back */
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(host)) return '';
  return safeProto + '://' + host;
}
/* ── the file host, hosted by us ────────────────────────────────
   Vercel functions cap a request body at 4.5 MB, so "50 MB uploads" through
   one POST was never true. The browser now sends 3 MB slices, each its own
   request, and the bytes land in our own Postgres in a host_chunks table.
   Downloads stream back out of the same table: a streaming response has no
   4.5 MB cap, so a 50 MB file works in both directions without a blob store.

   The link still resolves through the database, so a takedown still works
   whether the bytes are ours or an old blob's. */
const HOST_RESERVED = new Set([
  'api', 'www', 'admin', 'dashboard', 'account', 'accounts', 'report', 'host',
  'p', 'f', 'login', 'signup', 'logout', 'terms', 'privacy', 'support',
  'moderation', 'staff', 'chromaticc', 'index', 'help', 'new', 'edit', 'delete',
  'static', 'assets', 'cdn', 'files', 'file', 'paste', 'pastes'
]);

function fmtBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = Number(n) || 0;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i ? v.toFixed(v < 10 ? 1 : 0) : v) + ' ' + units[i];
}

/* "never", a preset, or a real timestamp. A deadline is a courtesy to the
   uploader and one less file to pay for after nobody needs it. */
function parseExpiry(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw || raw === 'never') return null;
  const presets = { '1h': 3600e3, '1d': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3 };
  if (presets[raw]) return new Date(Date.now() + presets[raw]).toISOString();
  const when = new Date(raw);
  const ms = when.getTime() - Date.now();
  if (isNaN(when.getTime()) || ms < 60_000 || ms > 366 * 86400e3) return 'bad';
  return when.toISOString();
}

function fileIdOk(id) {
  return /^[a-z0-9][a-z0-9_-]{2,31}$/.test(String(id || ''));
}

/* a body we read ourselves: the parser is off for this whole file so a chunk
   can arrive as raw bytes */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        const err = new Error('too large');
        err.code = 'too-large';
        reject(err);
        req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

async function jsonBody(req, limit) {
  const raw = await readBody(req, limit || 64 * 1024);
  if (!raw.length) return {};
  return JSON.parse(raw.toString('utf8'));
}

async function dropUpload(id) {
  await pool.query('DELETE FROM host_chunks WHERE id = $1', [id]).catch(() => {});
  await pool.query('DELETE FROM host_uploads WHERE id = $1', [id]).catch(() => {});
}

/* an abandoned upload must not hold storage forever */
async function pruneUploads(userId) {
  await pool.query(
    `DELETE FROM host_chunks WHERE id IN (
       SELECT id FROM host_uploads
        WHERE user_id = $1 AND created_at < NOW() - INTERVAL '1 hour')`,
    [userId]
  ).catch(() => {});
  await pool.query(
    `DELETE FROM host_uploads WHERE user_id = $1 AND created_at < NOW() - INTERVAL '1 hour'`,
    [userId]
  ).catch(() => {});
}

async function hostQuota(userId, tier) {
  const usage = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')::int AS today,
            COALESCE(SUM(bytes), 0)::bigint AS used
       FROM host_files
      WHERE user_id = $1 AND status <> 'deleted'`,
    [userId]
  );
  return { today: Number(usage.rows[0].today) || 0, used: Number(usage.rows[0].used) || 0 };
}

/* ── 1. reserve: check the tier, pick the link, hand back the slice size ── */
async function hostInit(req, res) {
  if (process.env.HOSTING_DISABLED === '1') {
    return res.status(503).json({ error: 'The file host is paused right now.', code: 'paused' });
  }

  const session = await getSession(req).catch(() => null);
  if (!session) return res.status(401).json({ error: 'Sign in to upload files.', code: 'auth' });
  const ban = banState(session.user);
  if (ban) return banResponse(res, ban);
  const userId = session.user.id;
  const tier = await hostTier(userId);

  let body;
  try { body = await jsonBody(req); }
  catch (e) { return res.status(400).json({ error: 'That is not a valid request.', code: 'protocol' }); }

  const size = Math.floor(Number(body.size) || 0);
  if (!size) return res.status(400).json({ error: 'That file is empty.', code: 'empty' });
  if (size > tier.maxFile) {
    return res.status(413).json({
      error: 'Files are capped at ' + fmtBytes(tier.maxFile) + ' on ' + tier.label + '.',
      code: 'too-large'
    });
  }

  const expiresAt = parseExpiry(body.expires);
  if (expiresAt === 'bad') {
    return res.status(400).json({ error: 'Pick a deadline in the next year.', code: 'expiry' });
  }

  let quota;
  try {
    quota = await hostQuota(userId, tier);
    await pruneUploads(userId);
  } catch (err) {
    console.error('[host] quota check failed:', err.message);
    /* our own storage is not answering; the uploader may use the blob path */
    return res.status(503).json({
      error: 'The file host is not set up yet.',
      code: 'host-unavailable',
      fallback: 'blob'
    });
  }
  if (quota.today >= tier.perDay) {
    return res.status(429).json({
      error: 'That is ' + tier.perDay + ' files in a day on ' + tier.label + '. Try again tomorrow.',
      code: 'quota'
    });
  }
  if (quota.used + size > tier.storage) {
    return res.status(413).json({
      error: 'That would pass the ' + fmtBytes(tier.storage) + ' the ' + tier.label + ' tier gets. Delete a file first.',
      code: 'storage'
    });
  }

  /* the final id is decided here, so a custom link is reserved before the
     first byte is sent and two people cannot both take it */
  let id = crypto.randomBytes(7).toString('hex');
  const wanted = String(body.slug || '').trim().toLowerCase();
  if (wanted) {
    if (!tier.vanity) {
      return res.status(403).json({ error: 'Custom links are a premium feature.', code: 'tier' });
    }
    if (!fileIdOk(wanted)) {
      return res.status(400).json({ error: 'Links are 3-24 characters: letters, numbers, - or _.', code: 'slug' });
    }
    if (HOST_RESERVED.has(wanted)) {
      return res.status(409).json({ error: 'That word is not available as a link.', code: 'slug' });
    }
    const taken = await pool.query(
      'SELECT 1 FROM host_files WHERE id = $1 UNION SELECT 1 FROM host_uploads WHERE id = $1 LIMIT 1',
      [wanted]
    );
    if (taken.rows[0]) return res.status(409).json({ error: 'That link is taken.', code: 'slug' });
    id = wanted;
  }

  try {
    await pool.query(
      'INSERT INTO host_uploads (id, user_id, size, slug, expires_at) VALUES ($1,$2,$3,$4,$5)',
      [id, userId, size, wanted || null, expiresAt]
    );
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That link is taken.', code: 'slug' });
    console.error('[host:init]', err.message);
    return res.status(503).json({ error: 'The file host is not available right now.', code: 'host-unavailable' });
  }

  return res.status(201).json({
    ok: true,
    id,
    chunkSize: HOST_CHUNK_BYTES,
    chunks: Math.ceil(size / HOST_CHUNK_BYTES)
  });
}

/* ── 2. one slice, straight into the database ── */
async function hostChunk(req, res) {
  const session = await getSession(req).catch(() => null);
  if (!session) return res.status(401).json({ error: 'Sign in to upload files.', code: 'auth' });
  const ban = banState(session.user);
  if (ban) return banResponse(res, ban);

  const uid = String(req.query.uid || '').trim().toLowerCase();
  const idx = parseInt(req.query.chunk, 10);
  if (!fileIdOk(uid) || !Number.isInteger(idx) || idx < 0 || idx > 2000) {
    return res.status(400).json({ error: 'That is not a chunk.', code: 'protocol' });
  }

  let row;
  try {
    const r = await pool.query(
      'SELECT size FROM host_uploads WHERE id = $1 AND user_id = $2 LIMIT 1',
      [uid, session.user.id]
    );
    row = r.rows[0];
  } catch (err) {
    console.error('[host:chunk]', err.message);
    return res.status(503).json({ error: 'The file host is not available right now.', code: 'host-unavailable' });
  }
  if (!row) return res.status(404).json({ error: 'That upload expired. Start again.', code: 'expired' });

  let buf;
  try {
    buf = await readBody(req, HOST_CHUNK_BYTES + 1024);
  } catch (err) {
    return res.status(413).json({ error: 'That slice was too large.', code: 'too-large' });
  }
  if (!buf.length) return res.status(400).json({ error: 'Empty slice.', code: 'empty' });

  try {
    await pool.query(
      `INSERT INTO host_chunks (id, idx, bytes) VALUES ($1,$2,$3)
       ON CONFLICT (id, idx) DO UPDATE SET bytes = EXCLUDED.bytes`,
      [uid, idx, buf]
    );
    const n = await pool.query('SELECT COUNT(*)::int AS n FROM host_chunks WHERE id = $1', [uid]);
    return res.status(200).json({ ok: true, got: n.rows[0].n });
  } catch (err) {
    console.error('[host:chunk] write failed:', err.message);
    return res.status(503).json({ error: 'That slice did not save. Try again.', code: 'unavailable' });
  }
}

/* ── 3. assemble, scan, publish ── */
async function hostFinish(req, res) {
  const session = await getSession(req).catch(() => null);
  if (!session) return res.status(401).json({ error: 'Sign in to upload files.', code: 'auth' });
  const ban = banState(session.user);
  if (ban) return banResponse(res, ban);
  const userId = session.user.id;

  let body;
  try { body = await jsonBody(req); }
  catch (e) { return res.status(400).json({ error: 'That is not a valid request.', code: 'protocol' }); }

  const uid = String(body.uid || '').trim().toLowerCase();
  if (!fileIdOk(uid)) return res.status(400).json({ error: 'That is not an upload.', code: 'protocol' });

  let pending;
  try {
    const r = await pool.query(
      'SELECT size, slug, expires_at FROM host_uploads WHERE id = $1 AND user_id = $2 LIMIT 1',
      [uid, userId]
    );
    pending = r.rows[0];
  } catch (err) {
    console.error('[host:finish]', err.message);
    return res.status(503).json({ error: 'The file host is not available right now.', code: 'host-unavailable' });
  }
  if (!pending) return res.status(404).json({ error: 'That upload expired. Start again.', code: 'expired' });

  const expected = Number(pending.size) || 0;

  try {
    /* count and sum, not the bytes: a 200 MB upload is never held in memory
       just to prove it arrived whole */
    const weighed = await pool.query(
      `SELECT COALESCE(SUM(octet_length(bytes)), 0)::bigint AS total
         FROM host_chunks WHERE id = $1`,
      [uid]
    );
    const total = Number(weighed.rows[0].total) || 0;
    if (!total || total !== expected) {
      await dropUpload(uid);
      return res.status(400).json({ error: 'The upload arrived incomplete. Try again.', code: 'incomplete' });
    }

    const originalName = String(pending.slug || uid);

    /* the first slice is all the sniffing needs */
    const headR = await pool.query('SELECT bytes FROM host_chunks WHERE id = $1 AND idx = 0', [uid]);
    const head = headR.rows[0] ? Buffer.from(headR.rows[0].bytes) : Buffer.alloc(0);

    const bad = dangerousKind(head);
    if (bad) {
      await dropUpload(uid);
      const why = bad === 'markup' ? 'Web pages and SVG are not accepted — they can run code from our domain.'
        : bad === 'archive' ? 'Archives are not accepted. Upload the files one at a time.'
        : bad === 'document' ? 'PDFs are not accepted.'
        : 'Executables are not accepted.';
      return res.status(415).json({ error: why, code: 'type' });
    }

    const type = sniffType(head);
    if (!type || !HOST_TYPES[type]) {
      await dropUpload(uid);
      return res.status(415).json({
        error: 'Only PNG, JPEG, GIF, WebP, MP4, WebM, MOV, MP3, OGG, WAV, FLAC and M4A can be hosted.',
        code: 'type'
      });
    }

    const isImage = type.startsWith('image/');
    const isVideo = type.startsWith('video/');
    const scanCeiling = isVideo ? VIDEO_SCAN_LIMIT : IMAGE_SCAN_LIMIT;

    /* Review-first, not gate-first: the file is stored and listed for a human,
       and a scan only decides how loudly it is flagged. The type allowlist
       above is the check that cannot be skipped — it is what keeps script off
       our origin — but a model's opinion cannot be what decides whether a
       50 MB image or a video is allowed to exist. The admin Files tab shows
       every row and can remove one; that is the moderation here. */
    let verdict = ALLOW;
    let fileHash = null;
    let unscanned = false;
    if (!isImage && !isVideo) {
      await recordEvent({
        hash: null, verdict: ALLOW, reason: 'audio-not-scannable',
        provider: 'none', mimetype: type, bytes: total, userId, page: 'f/' + uid
      });
    } else if (!isConfigured()) {
      unscanned = true;
      await recordEvent({
        hash: null, verdict: ALLOW, reason: 'moderation-not-configured',
        provider: 'none', mimetype: type, bytes: total, userId, page: 'f/' + uid
      });
    } else if (total > scanCeiling) {
      /* past the provider's ceiling there is nothing to run: keep the file and
         record why it was not read, instead of refusing a size the tier sold */
      verdict = REVIEW;
      await recordEvent({
        hash: null, verdict: REVIEW, reason: 'too-large-to-scan',
        provider: 'size', mimetype: type, bytes: total, userId, page: 'f/' + uid
      });
    } else {
      const all = await pool.query('SELECT bytes FROM host_chunks WHERE id = $1 ORDER BY idx', [uid]);
      const buffer = Buffer.concat(all.rows.map(r2 => Buffer.from(r2.bytes)));
      const scan = await scanUpload({ buffer, mimetype: type, filename: originalName, userId, page: 'f/' + uid });
      verdict = scan.verdict || ALLOW;
      fileHash = scan.hash || null;
      unscanned = Boolean(scan.unscanned);
      if (verdict !== ALLOW) res.setHeader('X-Moderation', verdict);
    }

    const ipHash = crypto.createHash('sha256')
      .update(clientIp(req) + '|' + (process.env.REPORT_SALT || 'chromaticc'))
      .digest('hex').slice(0, 16);

    await pool.query(
      `INSERT INTO host_files (id, user_id, url, hash, mimetype, bytes, verdict, status, ip_hash, storage, expires_at)
       VALUES ($1,$2,'',$3,$4,$5,$6,'live',$7,'db',$8)`,
      [uid, userId, fileHash, type, total, verdict, ipHash, pending.expires_at || null]
    );
    await pool.query('DELETE FROM host_uploads WHERE id = $1', [uid]).catch(() => {});

    const origin = publicOrigin(req);
    return res.status(201).json({
      ok: true,
      id: uid,
      url: (origin || '') + '/f/' + uid,
      mimetype: type,
      bytes: total,
      expiresAt: pending.expires_at || null,
      moderation: unscanned ? 'unscanned' : verdict
    });
  } catch (err) {
    console.error('[host:finish] error:', err.message);
    if (err.code === '23505') {
      await dropUpload(uid);
      return res.status(409).json({ error: 'That link is taken.', code: 'slug' });
    }
    return res.status(500).json({ error: 'Upload failed.' });
  }
}

/* ── GET /f/<id> — the shortlink, and now the bytes too ── */
async function resolveHostFile(req, res) {
  const id = String(req.query.f || '').trim().toLowerCase();
  if (!fileIdOk(id)) {
    return res.status(400).json({ error: 'That is not a file link.' });
  }

  let row;
  try {
    const r = await pool.query(
      'SELECT url, status, storage, mimetype, bytes, expires_at FROM host_files WHERE id = $1 LIMIT 1',
      [id]
    );
    row = r.rows[0];
  } catch (err) {
    console.error('[host] resolve failed:', err.message);
    return res.status(503).json({ error: 'The file host is not available.' });
  }

  if (!row) return res.status(404).json({ error: 'No such file.' });
  if (row.status === 'blocked') {
    return res.status(451).json({ error: 'This file was removed for a policy violation.' });
  }
  if (row.status !== 'live') return res.status(404).json({ error: 'No such file.' });

  /* no-store: a cached redirect (or a cached body) would outlive a takedown */
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  /* a deadline that passed kills the link and frees the slices it held */
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    await pool.query("UPDATE host_files SET status = 'expired' WHERE id = $1 AND status = 'live'", [id]).catch(() => {});
    await pool.query('DELETE FROM host_chunks WHERE id = $1', [id]).catch(() => {});
    return res.status(410).json({ error: 'That file expired.' });
  }

  /* rows from before the move still point at blob storage */
  if (row.storage !== 'db') {
    res.statusCode = 302;
    res.setHeader('Location', row.url);
    return res.end();
  }

  const total = Number(row.bytes) || 0;
  const type = row.mimetype || 'application/octet-stream';
  let start = 0;
  let end = total - 1;
  let status = 200;

  const range = String(req.headers.range || '');
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (m && total > 0) {
    if (m[1] === '' && m[2] !== '') {
      start = Math.max(0, total - Number(m[2]));
    } else {
      start = Number(m[1] || 0);
      if (m[2] !== '') end = Math.min(Number(m[2]), total - 1);
    }
    if (!(start >= 0 && start < total && end >= start)) {
      res.statusCode = 416;
      res.setHeader('Content-Range', 'bytes */' + total);
      return res.end();
    }
    status = 206;
  }

  const firstIdx = Math.floor(start / HOST_CHUNK_BYTES);
  const lastIdx = Math.floor(end / HOST_CHUNK_BYTES);

  /* Read the first slice before promising a body. If our storage will not
     answer and an old blob copy exists, a redirect beats a broken download. */
  let first;
  try {
    const r = await pool.query('SELECT bytes FROM host_chunks WHERE id = $1 AND idx = $2', [id, firstIdx]);
    if (!r.rows[0]) throw new Error('slice ' + firstIdx + ' is missing');
    first = Buffer.from(r.rows[0].bytes);
  } catch (err) {
    console.error('[host:stream] cannot read the first slice:', err.message);
    if (/^https?:\/\//.test(String(row.url || ''))) {
      res.statusCode = 302;
      res.setHeader('Location', row.url);
      return res.end();
    }
    return res.status(503).json({ error: 'The file host is not available right now.' });
  }

  res.statusCode = status;
  res.setHeader('Content-Type', type);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Length', String(Math.max(0, end - start + 1)));
  if (status === 206) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + total);

  /* One slice at a time, written as it is read, and only the slices the range
     touches: a 200 MB file never exists in memory as a whole. */
  try {
    for (let idx = firstIdx; idx <= lastIdx; idx++) {
      let raw = first;
      if (idx !== firstIdx) {
        const r = await pool.query('SELECT bytes FROM host_chunks WHERE id = $1 AND idx = $2', [id, idx]);
        raw = r.rows[0] ? r.rows[0].bytes : null;
      }
      if (!raw) {
        /* a gap mid-stream is corruption: cut the response rather than finish
           short and look like a complete file */
        console.error('[host:stream] slice ' + idx + ' vanished mid-stream');
        return res.destroy ? res.destroy() : res.end();
      }
      const piece = Buffer.from(raw);
      const base = idx * HOST_CHUNK_BYTES;
      const slice = (base < start || base + piece.length - 1 > end)
        ? piece.subarray(Math.max(0, start - base), Math.min(piece.length, end - base + 1))
        : piece;
      if (!res.write(slice)) {
        await new Promise(resolve => res.once('drain', resolve));
      }
    }
  } catch (err) {
    console.error('[host:stream]', err.message);
    return res.destroy ? res.destroy() : res.end();
  }
  return res.end();
}

/* ── the emergency door: one request, blob storage ──
   The sliced path is ours and it is the one that gets used. If our storage is
   refusing writes, the uploader may fall back here: a single request, so the
   function's 4.5 MB body cap is the ceiling, and the same allowlist and scan
   apply. A fallback, not a second home — the row still resolves through us. */
async function hostBlob(req, res) {
  const session = await getSession(req).catch(() => null);
  if (!session) return res.status(401).json({ error: 'Sign in to upload files.', code: 'auth' });
  const ban = banState(session.user);
  if (ban) return banResponse(res, ban);
  const userId = session.user.id;

  let buf;
  try { buf = await readBody(req, HOST_BLOB_MAX); }
  catch (err) { return res.status(413).json({ error: 'The fallback takes 4 MB a file. Try again later.', code: 'too-large' }); }
  if (!buf.length) return res.status(400).json({ error: 'That file is empty.', code: 'empty' });

  const bad = dangerousKind(buf);
  if (bad) return res.status(415).json({ error: 'That kind of file is not accepted.', code: 'type' });
  const type = sniffType(buf);
  if (!type || !HOST_TYPES[type]) {
    return res.status(415).json({ error: 'Only PNG, JPEG, GIF, WebP, MP4, WebM, MOV, MP3, OGG, WAV, FLAC and M4A can be hosted.', code: 'type' });
  }

  const tier = await hostTier(userId);
  let quota;
  try { quota = await hostQuota(userId, tier); }
  catch (err) {
    console.error('[host:blob] quota:', err.message);
    return res.status(503).json({ error: 'The file host is not available right now.', code: 'host-unavailable' });
  }
  if (quota.used + buf.length > tier.storage) {
    return res.status(413).json({ error: 'That would pass the ' + fmtBytes(tier.storage) + ' the ' + tier.label + ' tier gets.', code: 'storage' });
  }

  const expiresAt = parseExpiry(req.query.expires);
  if (expiresAt === 'bad') return res.status(400).json({ error: 'Pick a deadline in the next year.', code: 'expiry' });

  const id = crypto.randomBytes(7).toString('hex');

  /* The fallback is capped at 4 MB, so it always fits the provider's ceiling;
     the same review-first rule as the sliced path applies here. */
  const isImage = type.startsWith('image/');
  const isVideo = type.startsWith('video/');
  let verdict = ALLOW;
  let fileHash = null;
  let unscanned = false;
  if (!isImage && !isVideo) {
    await recordEvent({
      hash: null, verdict: ALLOW, reason: 'audio-not-scannable',
      provider: 'none', mimetype: type, bytes: buf.length, userId, page: 'f/' + id
    });
  } else if (!isConfigured()) {
    unscanned = true;
    await recordEvent({
      hash: null, verdict: ALLOW, reason: 'moderation-not-configured',
      provider: 'none', mimetype: type, bytes: buf.length, userId, page: 'f/' + id
    });
  } else {
    const scan = await scanUpload({ buffer: buf, mimetype: type, filename: 'fallback', userId, page: 'f/' + id });
    verdict = scan.verdict || ALLOW;
    fileHash = scan.hash || null;
    unscanned = Boolean(scan.unscanned);
    if (verdict !== ALLOW) res.setHeader('X-Moderation', verdict);
  }
  try {
    const blob = await put(id + HOST_TYPES[type], buf, {
      access: 'public', contentType: type, addRandomSuffix: false
    });
    await pool.query(
      `INSERT INTO host_files (id, user_id, url, hash, mimetype, bytes, verdict, status, storage, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'live','blob',$8)`,
      [id, userId, blob.url, fileHash, type, buf.length, verdict, expiresAt]
    );
    return res.status(201).json({
      ok: true,
      id,
      url: (publicOrigin(req) || '') + '/f/' + id,
      mimetype: type,
      bytes: buf.length,
      expiresAt,
      moderation: unscanned ? 'unscanned' : verdict,
      storage: 'blob'
    });
  } catch (err) {
    console.error('[host:blob]', err.message);
    return res.status(500).json({ error: 'Upload failed.' });
  }
}

/* ═══════════════════════════════════════════════════════
   PAGE MEDIA
   ═══════════════════════════════════════════════════════ */
async function handleProfileUpload(req, res) {
  // Kill switch for the day someone decides to flood the site: set
  // UPLOADS_DISABLED=1 in Vercel and every upload stops, without a deploy.
  if (process.env.UPLOADS_DISABLED === '1') {
    return res.status(503).json({ error: 'Uploads are paused right now.', code: 'paused' });
  }

  // Uploading used to be anonymous, which meant anyone could push a file into
  // this project's blob storage without ever making an account. There is no
  // reason a signed-out visitor needs to write media.
  const session = await getSession(req).catch(() => null);
  if (!session) return res.status(401).json({ error: 'Sign in before uploading files.', code: 'auth' });
  const ban = banState(session.user);
  if (ban) return banResponse(res, ban);

  const pace = throttle('upload', String(session.user.id) + '|' + clientIp(req), 20, 60_000);
  if (!pace.ok) return tooMany(res, pace, 'Too many uploads. Give it a minute.');

  const form = formidable({ multiples: false, maxFileSize: 200 * 1024 * 1024 });
  let tempPath = null;

  try {
    const [fields, files] = await form.parse(req);
    const file = files.file?.[0];

    if (!file) return res.status(400).json({ error: 'No file uploaded' });
    tempPath = file.filepath;

    const originalName = file.originalFilename || file.newFilename || 'upload';
    const buffer = fs.readFileSync(file.filepath);
    const mimetype = file.mimetype || 'application/octet-stream';
    const ext = getExtension(originalName);
    const base = sanitizeFilename(originalName.replace(/\.[^.]+$/, ''));
    const safeName = `${base || 'upload'}${ext}`;

    const userId = session.user.id;
    const page = (fields.page && String(fields.page).slice(0, 40)) || null;

    // ── only media, and only media that can actually be scanned ──────
    /* Browsers are inconsistent about sound: an .mp3 can arrive as
       application/octet-stream, and an .m4a as video/mp4 because it shares the
       MP4 container. A known audio extension counts as audio, and an MP4 that
       was uploaded as sound is stored as audio/mp4 so <audio> plays it. */
    const AUDIO_EXT = /\.(mp3|m4a|m4b|aac|ogg|oga|opus|wav|flac|aiff?|weba|wma|mid|midi)$/i;
    const audioExt = AUDIO_EXT.test(safeName);
    let isImage = /^image\//i.test(mimetype);
    let isVideo = /^video\//i.test(mimetype);
    let isAudio = /^audio\//i.test(mimetype) || audioExt;
    if (isAudio) isVideo = false;
    /* the type the file is stored and served with: sound never goes out as video */
    const servedType = !isAudio ? mimetype
      : (/^audio\//i.test(mimetype) ? mimetype
        : /\.(m4a|m4b|mp4|aac)$/i.test(safeName) ? 'audio/mp4'
        : /\.(ogg|oga|opus|weba)$/i.test(safeName) ? 'audio/ogg'
        : /\.(wav)$/i.test(safeName) ? 'audio/wav'
        : /\.(flac)$/i.test(safeName) ? 'audio/flac'
        : 'audio/mpeg');

    if (!isImage && !isVideo && !isAudio) {
      return res.status(415).json({ error: 'Only images, video and audio can be uploaded.', code: 'type' });
    }
    // SVG is an image that can carry script. It is never worth the risk on a
    // public upload endpoint; a PNG does the same job.
    if (/svg/i.test(mimetype) || /\.svg$/i.test(safeName)) {
      return res.status(415).json({ error: 'SVG is not accepted — upload a PNG instead.', code: 'type' });
    }

    // Above the provider's documented ceiling the scan cannot succeed. Refuse
    // instead of storing a file nobody looked at.
    if (isImage && buffer.length > IMAGE_SCAN_LIMIT) {
      return res.status(413).json({ error: 'That image is too large to scan (12 MB limit).', code: 'too-large' });
    }
    if (isVideo && buffer.length > VIDEO_SCAN_LIMIT) {
      return res.status(413).json({ error: 'That video is too large to scan (50 MB limit).', code: 'too-large' });
    }

    if (isAudio) {
      // Sound cannot carry an image, so there is nothing for the image models
      // to see. It is still logged so the upload is on the record.
      await recordEvent({
        hash: null, verdict: ALLOW, reason: 'audio-not-scannable',
        provider: 'none', mimetype: servedType, bytes: buffer.length, userId, page
      });
    } else {
      const verdict = await scanUpload({ buffer, mimetype, filename: originalName, userId, page });

      if (verdict.verdict === BLOCK) {
        return res.status(422).json({
          error: 'That file was refused by automated moderation.',
          code: 'rejected'
        });
      }

      // A failed scan is not a review — it is an unscanned file. Sightengine
      // errors on long videos and on anything above its size cap, and storing
      // those is exactly the hole this closes.
      if (/^provider-error/.test(String(verdict.reason || ''))) {
        return res.status(422).json({
          error: 'That file could not be scanned, so it was not stored. Try a shorter clip or a smaller image.',
          code: 'unscanned'
        });
      }

      // REVIEW (suggestive, logged for a human) is deliberately still stored.
      res.setHeader('X-Moderation', verdict.verdict);
    }

    const blob = await put(safeName, buffer, {
      access: 'public',
      contentType: servedType,
      addRandomSuffix: true,
    });

    return res.status(200).json({ url: blob.url });
  } catch (err) {
    console.error('[upload] error:', err);
    return res.status(500).json({ error: err.message || 'Upload failed' });
  } finally {
    // Never leave a copy of an upload on the function's disk, refused or not.
    if (tempPath) {
      try { fs.unlinkSync(tempPath); } catch (_) { /* already gone */ }
    }
  }
}

export default async function handler(req, res) {
  if (req.method === 'GET') return resolveHostFile(req, res);
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (String(req.query.host || '') === '1') {
    if (req.query.init) return hostInit(req, res);
    if (req.query.chunk !== undefined) return hostChunk(req, res);
    if (req.query.finish) return hostFinish(req, res);
    if (req.query.blob) return hostBlob(req, res);
    return res.status(400).json({
      error: 'Uploads go in slices: init, then each chunk, then finish.',
      code: 'protocol'
    });
  }
  return handleProfileUpload(req, res);
}
