// api/upload.js
//
// Every upload passes through moderation before it reaches blob storage.
// If it is refused, nothing is stored: the temp file is deleted, the blob is
// never written, and only a hash + metadata row is kept.

import { put } from '@vercel/blob';
import formidable from 'formidable';
import fs from 'fs';
import {
  getSession, scanUpload, recordEvent, clientIp, throttle, tooMany,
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

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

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
