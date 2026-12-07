// api/upload.js
//
// Two upload surfaces, one file (the API is capped at seven files):
//
//   1. /api/upload            media for a page. Signed in. Scanned. Blob URL back.
//   2. /api/upload?host=1     the content host. Signed in. Scanned. /f/<id> back.
//
// and one read surface:
//
//   GET /f/<id>               resolves a host link, ~302 to blob storage
//
// Every path stores nothing until moderation has seen it. A refused file never
// reaches blob storage: the temp file is deleted and only a hash + metadata row
// is kept.

import { put, del } from '@vercel/blob';
import formidable from 'formidable';
import crypto from 'crypto';
import fs from 'fs';
import {
  pool,
  getSession, scanUpload, recordEvent, clientIp, throttle, tooMany,
  banState, banResponse, hostTier,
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
   way to move a large set of files in one request — are absent too).
   Video is absent on purpose: no serverless scan can look inside it, and
   storing what was never looked at is exactly the hole the rest of this file
   closes. */
const HOST_TYPES = {
  'image/png':  '.png',
  'image/jpeg': '.jpg',
  'image/gif':  '.gif',
  'image/webp': '.webp',
  'audio/mpeg': '.mp3',
  'audio/ogg':  '.ogg',
  'audio/wav':  '.wav',
  'audio/flac': '.flac',
  'audio/mp4':  '.m4a',
};
const HOST_MAX_AUDIO = 25 * 1024 * 1024;

/* Words that must never become a short link: they either shadow a real path or
   they are the kind of link someone would forge to look official. */
const HOST_RESERVED = new Set([
  'api', 'www', 'admin', 'dashboard', 'account', 'accounts', 'report', 'host',
  'p', 'f', 'login', 'signup', 'logout', 'terms', 'privacy', 'support',
  'moderation', 'staff', 'chromaticc', 'index', 'help', 'new', 'edit', 'delete',
  'static', 'assets', 'cdn', 'files', 'file', 'paste', 'pastes'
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
  /* m4a only — an mp4 video shares the box header, so the brand decides */
  if (at(4, 4) === 'ftyp' && at(8, 4) === 'M4A ') return 'audio/mp4';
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

/* ═══════════════════════════════════════════════════════
   CONTENT HOST
   ═══════════════════════════════════════════════════════ */
async function handleHostUpload(req, res) {
  if (process.env.HOSTING_DISABLED === '1') {
    return res.status(503).json({ error: 'The file host is paused right now.', code: 'paused' });
  }

  /* Anonymous hosting is how a file host becomes someone else's problem.
     An account is free and takes a minute; abuse has to be attributable. */
  const session = await getSession(req).catch(() => null);
  if (!session) return res.status(401).json({ error: 'Sign in to upload files.', code: 'auth' });
  const ban = banState(session.user);
  if (ban) return banResponse(res, ban);
  const userId = session.user.id;

  const burst = throttle('host-burst', String(userId) + '|' + clientIp(req), 1, 5000);
  if (!burst.ok) return tooMany(res, burst, 'One file at a time, please.');

  const tier = await hostTier(userId);
  let usedBytes = 0;

  try {
    /* authoritative quota lives in the database, not in one lambda's memory */
    const usage = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')::int AS today,
              COALESCE(SUM(bytes), 0)::bigint AS used
         FROM host_files
        WHERE user_id = $1 AND status <> 'deleted'`,
      [userId]
    );
    if (usage.rows[0].today >= tier.perDay) {
      return res.status(429).json({
        error: 'That is ' + tier.perDay + ' files in a day on ' + tier.label + '. Try again tomorrow.',
        code: 'quota'
      });
    }
    usedBytes = Number(usage.rows[0].used) || 0;
  } catch (err) {
    console.error('[host] quota check failed:', err.message);
    return res.status(503).json({ error: 'The file host is not set up yet.', code: 'host-unavailable' });
  }

  const form = formidable({ multiples: false, maxFileSize: HOST_MAX_AUDIO + 1024 * 1024 });
  let tempPath = null;

  try {
    const [fields, files] = await form.parse(req);
    const file = files.file?.[0];
    if (!file) return res.status(400).json({ error: 'No file uploaded', code: 'empty' });
    tempPath = file.filepath;

    const buffer = fs.readFileSync(file.filepath);
    const claimed = String(file.mimetype || 'application/octet-stream');
    const originalName = file.originalFilename || file.newFilename || 'file';

    if (!buffer.length) return res.status(400).json({ error: 'That file is empty.', code: 'empty' });

    const bad = dangerousKind(buffer);
    if (bad) {
      const why = bad === 'markup' ? 'Web pages and SVG are not accepted — they can run code from our domain.'
        : bad === 'archive' ? 'Archives are not accepted. Upload the files one at a time.'
        : bad === 'document' ? 'PDFs are not accepted.'
        : 'Executables are not accepted.';
      return res.status(415).json({ error: why, code: 'type' });
    }

    const type = sniffType(buffer);
    if (!type || !HOST_TYPES[type]) {
      return res.status(415).json({
        error: 'Only PNG, JPEG, GIF, WebP, MP3, OGG, WAV, FLAC and M4A can be hosted. Video cannot be scanned, so it is not accepted.',
        code: 'type'
      });
    }
    /* the declared type is allowed to be wrong, but not allowed to disagree
       about whether this is an image or a sound */
    if (claimed !== type && claimed.split('/')[0] !== type.split('/')[0]) {
      return res.status(415).json({ error: 'That file is not what it says it is.', code: 'mismatch' });
    }

    const isImage = type.startsWith('image/');
    const cap = isImage ? IMAGE_SCAN_LIMIT : HOST_MAX_AUDIO;
    if (buffer.length > cap) {
      return res.status(413).json({
        error: isImage
          ? 'Images are capped at 12 MB — past that they cannot be scanned.'
          : 'Audio is capped at 25 MB.',
        code: 'too-large'
      });
    }

    /* the tier's total ceiling, checked on the real byte count */
    if (usedBytes + buffer.length > tier.storage) {
      return res.status(413).json({
        error: 'That would pass the ' + (tier.storage / (1024 * 1024 * 1024)).toFixed(0) +
          ' GB the ' + tier.label + ' tier gets. Delete a file first.',
        code: 'storage'
      });
    }

    /* ── moderation, identical gate to a page upload ── */
    let verdictId = null;
    let verdict = 'allow';
    let fileHash = null;
    if (isImage) {
      const scan = await scanUpload({ buffer, mimetype: type, filename: originalName, userId, page: null });

      if (scan.verdict === BLOCK) {
        return res.status(422).json({ error: 'That file was refused by automated moderation.', code: 'rejected' });
      }
      /* A scan that did not happen is not a pass. The page uploader allows an
         unscanned file when moderation is unconfigured because a broken avatar
         is not a public hazard; a public file host is, so this fails closed. */
      if (scan.unscanned || /^provider-error/.test(String(scan.reason || ''))) {
        return res.status(422).json({
          error: 'That image could not be scanned, so it was not stored.',
          code: 'unscanned'
        });
      }
      verdict = scan.verdict;
      fileHash = scan.hash || null;
      res.setHeader('X-Moderation', verdict);
    } else {
      /* sound cannot carry an image; still on the record */
      verdictId = await recordEvent({
        hash: null, verdict: ALLOW, reason: 'audio-not-scannable',
        provider: 'none', mimetype: type, bytes: buffer.length, userId, page: null
      });
    }

    /* a random link by default; premium and hoster may name their own */
    let id = crypto.randomBytes(7).toString('hex');             // 14 hex chars
    /* formidable hands fields back as arrays in v3 and as strings earlier */
    const slugField = fields && fields.slug;
    const wanted = String(Array.isArray(slugField) ? (slugField[0] || '') : (slugField || '')).trim().toLowerCase();
    if (wanted) {
      if (!tier.vanity) {
        return res.status(403).json({ error: 'Custom links are a premium feature.', code: 'tier' });
      }
      if (!/^[a-z0-9][a-z0-9_-]{2,23}$/.test(wanted)) {
        return res.status(400).json({ error: 'Links are 3–24 characters: letters, numbers, - or _.', code: 'slug' });
      }
      if (HOST_RESERVED.has(wanted)) {
        return res.status(409).json({ error: 'That word is not available as a link.', code: 'slug' });
      }
      const taken = await pool.query('SELECT 1 FROM host_files WHERE id = $1 LIMIT 1', [wanted]);
      if (taken.rows[0]) {
        return res.status(409).json({ error: 'That link is taken.', code: 'slug' });
      }
      id = wanted;
    }

    const safeName = 'host-' + id + HOST_TYPES[type];
    const blob = await put(safeName, buffer, {
      access: 'public',
      contentType: type,          // ours, from the bytes — never the client's
      addRandomSuffix: true,
    });

    const ipHash = crypto.createHash('sha256')
      .update(clientIp(req) + '|' + (process.env.REPORT_SALT || 'chromaticc'))
      .digest('hex').slice(0, 16);

    try {
      await pool.query(
        `INSERT INTO host_files (id, user_id, url, hash, mimetype, bytes, verdict, status, ip_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'live',$8)`,
        [id, userId, blob.url, fileHash, type, buffer.length, verdict, ipHash]
      );
    } catch (err) {
      /* two people picked the same custom link at the same moment */
      if (err.code === '23505') {
        await del(blob.url).catch(() => {});
        return res.status(409).json({ error: 'That link is taken.', code: 'slug' });
      }
      throw err;
    }

    const origin = publicOrigin(req);
    return res.status(201).json({
      ok: true,
      id,
      url: (origin || '') + '/f/' + id,
      mimetype: type,
      bytes: buffer.length,
      moderation: verdict,
    });
  } catch (err) {
    console.error('[host] error:', err.message);
    return res.status(500).json({ error: 'Upload failed.' });
  } finally {
    if (tempPath) {
      try { fs.unlinkSync(tempPath); } catch (_) { /* already gone */ }
    }
  }
}

/* GET /f/<id> — the shortlink. Resolving through the database is the whole
   point: the link is the kill switch. A blocked row stops serving even though
   the blob still exists, so a takedown does not depend on finding the blob. */
async function resolveHostFile(req, res) {
  const id = String(req.query.f || '').trim().toLowerCase();
  /* random ids are 14 hex chars; custom links are 3–24 of [a-z0-9_-] */
  if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(id)) {
    return res.status(400).json({ error: 'That is not a file link.' });
  }

  let row;
  try {
    const r = await pool.query('SELECT url, status FROM host_files WHERE id = $1 LIMIT 1', [id]);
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

  /* no-store: a cached redirect would outlive a takedown */
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.statusCode = 302;
  res.setHeader('Location', row.url);
  return res.end();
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
    const isImage = /^image\//i.test(mimetype);
    const isVideo = /^video\//i.test(mimetype);
    const isAudio = /^audio\//i.test(mimetype);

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
        provider: 'none', mimetype, bytes: buffer.length, userId, page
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
      contentType: mimetype,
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

  if (String(req.query.host || '') === '1') return handleHostUpload(req, res);
  return handleProfileUpload(req, res);
}
