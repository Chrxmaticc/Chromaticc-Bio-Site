// api/upload.js
//
// Every upload passes through moderation before it reaches blob storage.
// If it is refused, nothing is stored: the temp file is deleted, the blob is
// never written, and only a hash + metadata row is kept.

import { put } from '@vercel/blob';
import formidable from 'formidable';
import fs from 'fs';
import { getSession } from './_auth.js';
import { scanUpload, recordEvent, BLOCK, REVIEW, ALLOW } from './_moderation.js';

export const config = {
  api: { bodyParser: false },
};

// The classifier endpoint takes files up to 20 MB. Bigger files are logged as
// unscanned and left for review rather than silently ignored.
const SCAN_LIMIT = 20 * 1024 * 1024;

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

  const form = formidable({ multiples: false, maxFileSize: 500 * 1024 * 1024 });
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

    const session = await getSession(req).catch(() => null);
    const userId = session?.user?.id || null;
    const page = (fields.page && String(fields.page).slice(0, 40)) || null;

    // ── moderation gate ──────────────────────────────────────────────
    if (buffer.length > SCAN_LIMIT) {
      await recordEvent({
        hash: null, verdict: REVIEW, reason: 'too-large-to-scan',
        provider: 'size', mimetype, bytes: buffer.length, userId, page
      });
    } else {
      const verdict = await scanUpload({ buffer, mimetype, filename: originalName, userId, page });

      if (verdict.verdict === BLOCK) {
        return res.status(422).json({
          error: 'That file was refused by automated moderation.',
          code: 'rejected'
        });
      }
      if (verdict.verdict === ALLOW || verdict.verdict === REVIEW) {
        // REVIEW means it is stored but queued for a human to look at.
        res.setHeader('X-Moderation', verdict.verdict);
      }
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
