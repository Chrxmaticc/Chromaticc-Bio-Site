// api/data.js
//
// One function, six operations. vercel.json rewrites the old paths:
//   /api/get-layout      → /api/data?op=layout
//   /api/save-layout     → /api/data?op=save-layout
//   /api/get-badges      → /api/data?op=badges
//   /api/increment-view  → /api/data?op=view
//   /api/guestbook       → /api/data?op=guestbook
//   /api/pages           → /api/data?op=pages

import crypto from 'crypto';
import {
  pool, requireAuth, readRawToken, clientIp, throttle, tooMany,
  screenMedia, ensureUserSchema, banState, banResponse, hostTier
} from './_lib.js';

/* ───────── read a user from the session cookie (or a legacy bearer token) ───────── */
async function userFromToken(req) {
  const token = readRawToken(req);
  if (!token) return null;
  try {
    const s = await pool.query(
      `SELECT u.id, u.username, u.profile_data, u.created_at,
              u.banned_until, u.banned_permanent, u.ban_reason,
              u.terminated, u.terminated_reason
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token = $1 AND s.expires_at > NOW() LIMIT 1`,
      [token]
    );
    if (s.rows[0]) return s.rows[0];
  } catch (err) {
    console.error('[auth] session lookup failed:', err.message);
  }
  const userRes = await pool.query(
    `SELECT id, username, profile_data, created_at,
            banned_until, banned_permanent, ban_reason,
            terminated, terminated_reason
       FROM users WHERE token = $1 AND deleted_at IS NULL LIMIT 1`,
    [token]
  );
  return userRes.rows[0] || null;
}

/* ───────── GET the editor layout ───────── */
async function getLayout(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });

  const user = await userFromToken(req);
  if (!user) return res.status(401).json({ message: 'Unauthorized' });
  const ban = banState(user);
  if (ban) return banResponse(res, ban);

  const layoutRes = await pool.query(
    'SELECT layout_data, view_count FROM profiles WHERE user_id = $1 LIMIT 1',
    [user.id]
  );

  const layoutData = layoutRes.rows[0]?.layout_data || {};

  return res.status(200).json({
    layout: layoutData.layout || [],
    settings: layoutData.settings || {},
    profile: user.profile_data || {},
    views: layoutRes.rows[0]?.view_count || 0,
    createdAt: user.created_at || null
  });
}

/* ───────── media embedded in a layout ───────── */
// Page backgrounds and image/video widgets can be pasted URLs. Nothing used to
// look at them, so a page could display media the classifier never saw. Collect
// them (bounded), keep the ones we host out of it, and scan the rest.
function parseStored(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value) || {}; } catch (e) { return {}; }
  }
  return value;
}

function findBlock(blocks, id, depth = 0) {
  if (!Array.isArray(blocks) || depth > 3) return null;
  for (const b of blocks) {
    if (!b) continue;
    if (b.id === id) return b;
    const hit = findBlock(b.children, id, depth + 1);
    if (hit) return hit;
  }
  return null;
}

// Each entry can read the value that is already stored (`previous`) and put it
// back (`apply`), so a URL that cannot be checked in time never blanks a page.
function layoutMedia(settings, layout) {
  const seen = new Set();
  const out = [];
  const push = (field, url, previous, apply) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
    if (seen.has(url) || out.length >= 8) return;
    seen.add(url);
    out.push({ field, url, previous, apply });
  };

  if (settings.background && settings.background.type === 'image') {
    push('background', settings.background.value,
      old => (old.settings && old.settings.background && old.settings.background.value) || '',
      value => { settings.background = { type: 'image', value }; });
  }

  const walk = (blocks, depth) => {
    if (!Array.isArray(blocks) || depth > 3) return;
    for (const b of blocks) {
      if (!b || !b.settings || typeof b.settings !== 'object') continue;
      const label = 'widget:' + (b.id || b.type || '?');
      const id = b.id;
      push(label, b.settings.src,
        old => { const was = findBlock(old.layout, id); return (was && was.settings && was.settings.src) || ''; },
        value => { b.settings.src = value; });
      if (typeof b.settings.background === 'string') {
        push(label, b.settings.background,
          old => {
            const was = findBlock(old.layout, id);
            return (was && was.settings && typeof was.settings.background === 'string' && was.settings.background) || '';
          },
          value => { b.settings.background = value; });
      }
      if (Array.isArray(b.children)) walk(b.children, depth + 1);
    }
  };
  walk(layout, 0);
  return out;
}

/* ───────── POST the editor layout ───────── */
async function saveLayout(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });

  const user = await userFromToken(req);
  if (!user) return res.status(401).json({ message: 'Unauthorized' });
  const ban = banState(user);
  if (ban) return banResponse(res, ban);

  const { layout, settings } = req.body || {};
  if (!Array.isArray(layout)) return res.status(400).json({ message: 'Invalid layout' });

  const clean = settings && typeof settings === 'object' ? settings : {};
  /* extra pages ride along in settings.pages — keep them bounded and boring */
  if (Array.isArray(clean.pages)) {
    clean.pages = clean.pages.slice(0, 12).map((p, i) => {
      const slug = String((p && p.slug) || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
      return {
        id: String((p && p.id) || 'pg' + i).slice(0, 32),
        slug: slug || 'page-' + (i + 1),
        title: String((p && p.title) || slug || 'page').slice(0, 40),
        layout: Array.isArray(p && p.layout) ? p.layout.slice(0, 120) : []
      };
    });
  } else {
    delete clean.pages;
  }

  /* page motion + a custom font stay bounded and boring too */
  if (!['down', 'up', 'left', 'right'].includes(String(clean.deckDirection))) delete clean.deckDirection;
  if (clean.customFont && typeof clean.customFont === 'object') {
    clean.customFont = {
      family: String(clean.customFont.family || '').replace(/[^a-zA-Z0-9 \-]/g, '').slice(0, 60),
      url: /^https:\/\/fonts\.googleapis\.com\//i.test(String(clean.customFont.url || '')) ? String(clean.customFont.url).slice(0, 400) : ''
    };
  } else {
    delete clean.customFont;
  }
  if (clean.fontFamily) clean.fontFamily = String(clean.fontFamily).replace(/[^a-zA-Z0-9 \-]/g, '').slice(0, 60);
  /* the wildcard subdomain is a switch, not a string */
  if ('wildcard' in clean) clean.wildcard = clean.wildcard !== false;

  const screen = await screenMedia(layoutMedia(clean, layout), { userId: user.id, page: user.username });
  if (screen.blocked) {
    return res.status(422).json({
      message: 'That media was refused by automated moderation.',
      field: screen.blocked,
      code: 'rejected'
    });
  }
  // Couldn't be checked in time: keep what was already stored rather than
  // blanking the page, and report each one so the dashboard can say so.
  const kept = [];
  if (screen.unverified.length) {
    let old = {};
    try {
      const r = await pool.query('SELECT layout_data FROM profiles WHERE user_id = $1 LIMIT 1', [user.id]);
      old = parseStored(r.rows[0] && r.rows[0].layout_data);
    } catch (err) {
      console.error('[data:save-layout] previous layout lookup failed:', err.message);
    }
    old.settings = old.settings || {};
    old.layout = Array.isArray(old.layout) ? old.layout : [];

    for (const entry of screen.unverified) {
      const was = String(entry.previous(old) || '');
      entry.apply(was);
      kept.push({ field: entry.field, attempted: entry.url, previous: was });
    }
  }

  await pool.query(
    `INSERT INTO profiles (user_id, layout_data) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET layout_data = EXCLUDED.layout_data`,
    [user.id, JSON.stringify({ layout, settings: clean })]
  );

  return res.status(200).json({ success: true, kept });
}

/* ───────── GET earned badges ───────── */
async function computeBadges(userId) {
  // manual badges (admin-granted)
  const manualR = await pool.query(
    'SELECT badge_id FROM user_badges WHERE user_id = $1',
    [userId]
  );
  const manual = manualR.rows.map(r => r.badge_id);

  // user profile + discord
  const userR = await pool.query(
    'SELECT profile_data, discord_id FROM users WHERE id = $1',
    [userId]
  );
  const row = userR.rows[0] || {};
  const profile = typeof row.profile_data === 'string'
    ? (() => { try { return JSON.parse(row.profile_data); } catch (e) { return {}; } })()
    : (row.profile_data || {});
  const discordId = row.discord_id || profile.discordId;

  // layout (for coder check)
  const layoutR = await pool.query(
    'SELECT layout_data FROM profiles WHERE user_id = $1',
    [userId]
  );
  let layout = [];
  try {
    const ld = typeof layoutR.rows[0]?.layout_data === 'string'
      ? JSON.parse(layoutR.rows[0].layout_data)
      : (layoutR.rows[0]?.layout_data || {});
    layout = ld.layout || [];
  } catch (e) {}

  const auto = new Set();
  auto.add('bot'); // default for everyone
  auto.add('christmas-2026'); // December 2026, everyone

  if (discordId) auto.add('discord-member');

  if (JSON.stringify(layout).includes('"type":"code"')) auto.add('coder');

  const socials = Array.isArray(profile.socials) ? profile.socials : [];
  if (socials.some(s => /github\.com/i.test(s.url || ''))) auto.add('developer');

  if (profile.hidden && profile.hidden.enabled) auto.add('hidden');

  // union
  return Array.from(new Set([...manual, ...auto]));
}

async function badges(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });

  const session = await requireAuth(req, res);
  if (!session) return;

  const list = await computeBadges(session.user.id);
  return res.status(200).json({ badges: list });
}

/* ───────── view counter ───────── */
async function viewCount(req, res) {
  const user = await userFromToken(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const ban = banState(user);
  if (ban) return banResponse(res, ban);

  if (req.method === 'POST') {
    const { username } = req.body || {};
    if (!username) return res.status(400).json({ error: 'Username required' });

    await pool.query(
      `INSERT INTO profiles (user_id, layout_data) VALUES ($1, '{}'::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET view_count = COALESCE(profiles.view_count, 0) + 1`,
      [user.id]
    );
    const result = await pool.query('SELECT view_count FROM profiles WHERE user_id = $1', [user.id]);
    return res.status(200).json({ count: result.rows[0]?.view_count || 1 });
  }

  if (req.method === 'GET') {
    const result = await pool.query('SELECT view_count FROM profiles WHERE user_id = $1', [user.id]);
    return res.status(200).json({ count: result.rows[0]?.view_count || 0 });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}

/* ───────── guestbook ───────── */
// Public: profiles embed this widget for signed-out visitors, so there is no
// session. Reads and writes are keyed by the profile owner's username, and
// every field is capped so a stranger cannot grow the row without limit.

/* profile_data.notify is the settings bag the dashboard writes. A missing key
   means "on", so an account from before notifications existed still gets them. */
function notifyAllows(profileData, key) {
  let p = profileData;
  if (typeof p === 'string') { try { p = JSON.parse(p); } catch (e) { p = {}; } }
  const n = p && typeof p === 'object' && p.notify && typeof p.notify === 'object' ? p.notify : null;
  return !n || n[key] !== false;
}

async function guestbook(req, res) {
  if (req.method === 'GET') {
    const username = String((req.query && req.query.username) || '').trim();
    if (!username) return res.status(400).json({ message: 'Username required' });

    try {
      const r = await pool.query(
        `SELECT g.author, g.text, g.created_at AS "createdAt"
         FROM guestbook g
         JOIN users u ON u.id = g.user_id
         WHERE (LOWER(u.username) = LOWER($1) OR LOWER(u.alias) = LOWER($1))
           AND u.deleted_at IS NULL
           AND COALESCE(u.banned_permanent, false) = false
           AND (u.banned_until IS NULL OR u.banned_until < NOW())
           AND COALESCE(u.terminated, false) = false
         ORDER BY g.created_at DESC
         LIMIT 200`,
        [username]
      );
      return res.status(200).json(r.rows);
    } catch (err) {
      console.error('[guestbook:read]', err.message);
      return res.status(500).json({ message: 'Server error' });
    }
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const username = String(body.username || '').trim();
    const text = String(body.text || '').trim().slice(0, 500);
    const author = String(body.author || '').trim().slice(0, 40) || 'Anonymous';

    if (!username || !text) return res.status(400).json({ message: 'Missing fields' });

    /* an unsigned visitor can write here, so keep the write path small:
       one message every couple of minutes per guestbook, and a ceiling per IP
       so one address can't walk a list of pages. */
    const ip = clientIp(req);
    const perPage = throttle('guestbook', ip + '|' + username.toLowerCase(), 5, 10 * 60_000);
    if (!perPage.ok) return tooMany(res, perPage, 'That guestbook has had enough of you for now.');
    const perIp = throttle('guestbook-ip', ip, 12, 10 * 60_000);
    if (!perIp.ok) return tooMany(res, perIp, 'Too many messages from here. Try again later.');
    res.setHeader('X-RateLimit-Remaining', String(Math.min(perPage.remaining, perIp.remaining)));

    try {
      /* a banned or terminated page is a 404, so its guestbook must be too */
      const owner = await pool.query(
        `SELECT id, profile_data FROM users
          WHERE (LOWER(username) = LOWER($1) OR LOWER(alias) = LOWER($1))
            AND deleted_at IS NULL
            AND COALESCE(banned_permanent, false) = false
            AND (banned_until IS NULL OR banned_until < NOW())
            AND COALESCE(terminated, false) = false
          LIMIT 1`,
        [username]
      );
      if (!owner.rows.length) return res.status(404).json({ message: 'No such user' });
      const ownerRow = owner.rows[0];

      const r = await pool.query(
        `INSERT INTO guestbook (user_id, author, text)
         VALUES ($1, $2, $3)
         RETURNING author, text, created_at AS "createdAt"`,
        [owner.rows[0].id, author, text]
      );

      /* the owner should hear about it without sitting on the guestbook tab —
         unless they muted guestbook notes, in which case no row is written and
         neither the inbox nor the corner popup ever sees it */
      if (notifyAllows(ownerRow.profile_data, 'guestbook')) {
        await pool.query(
          `INSERT INTO notifications (user_id, kind, title, body, link)
           VALUES ($1, 'guestbook', $2, $3, 'guests')`,
          [ownerRow.id, author + ' signed your guestbook', text.slice(0, 140)]
        ).catch(() => {});
      }

      return res.status(200).json({ success: true, entry: r.rows[0] });
    } catch (err) {
      console.error('[guestbook:write]', err.message);
      return res.status(500).json({ message: 'Server error' });
    }
  }

  return res.status(405).json({ message: 'Method not allowed' });
}

/* ───────── notifications ───────── */
// Signed in only: these rows are yours. The dashboard polls the list for the
// unread count, so it stays one small query.
async function notifications(req, res) {
  const session = await requireAuth(req, res);
  if (!session) return;

  try {
    if (req.method === 'GET') {
      const r = await pool.query(
        `SELECT id, kind, title, body, link, read_at, created_at
           FROM notifications
          WHERE user_id = $1
          ORDER BY created_at DESC
          LIMIT 40`,
        [session.user.id]
      );
      const unread = r.rows.filter(n => !n.read_at).length;
      return res.status(200).json({ items: r.rows, unread });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      if (body.all === true) {
        await pool.query(
          'UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL',
          [session.user.id]
        );
        return res.status(200).json({ ok: true, unread: 0 });
      }
      const id = parseInt(body.id, 10);
      if (!id) return res.status(400).json({ message: 'id required' });
      await pool.query(
        'UPDATE notifications SET read_at = NOW() WHERE id = $1 AND user_id = $2',
        [id, session.user.id]
      );
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ message: 'Method not allowed' });
  } catch (err) {
    /* the table lands with setup-db.sh; until then an empty inbox is a fair
       answer and the dashboard keeps working */
    console.error('[notifications]', err.message);
    return res.status(200).json({ items: [], unread: 0, unavailable: true });
  }
}

/* ───────── feedback survey ───────── */
const SURVEY_INTEREST = new Set(['none', 'premium', 'hoster', 'verified']);

async function survey(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });

  const session = await requireAuth(req, res);
  if (!session) return;

  const pace = throttle('survey', String(session.user.id), 3, 10 * 60_000);
  if (!pace.ok) return tooMany(res, pace, 'You already told us. Give it a few minutes.');

  const body = req.body || {};
  const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
  const rating = Math.max(0, Math.min(5, parseInt(body.rating, 10) || 0));
  const liked = clean(body.liked, 500);
  const feedback = clean(body.feedback, 2000);
  const wants = clean(body.wants, 500);
  const interest = SURVEY_INTEREST.has(String(body.interest)) ? String(body.interest) : 'none';

  if (!rating && !liked && !feedback && !wants) {
    return res.status(400).json({ message: 'Say something first.' });
  }

  try {
    const r = await pool.query(
      `INSERT INTO surveys (user_id, rating, liked, feedback, interest, wants)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING id`,
      [session.user.id, rating || null, liked || null, feedback || null, interest, wants || null]
    );
    return res.status(200).json({ ok: true, id: r.rows[0].id });
  } catch (err) {
    console.error('[survey]', err.message);
    return res.status(503).json({ message: 'Feedback could not be saved — try again in a moment.', code: 'unavailable' });
  }
}

/* ───────── content host: your own files, your own pastes ─────────
   Uploading lives in upload.js (same allowlist, same scans). This is the read
   and delete side: see what you are hosting, copy a link again, or pull a file
   without asking staff. Pastes are the text half, and they belong to content
   hosters — a paste can be 100 KB of anything, so the tier that gets it is the
   one that paid for the moderation queue. */
const PASTE_MAX_BYTES = 100 * 1024;
const PASTE_TITLE_MAX = 120;
const PASTE_EXPIRY_DAYS = { '1d': 1, '7d': 7, '30d': 30 };

function publicOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const safeProto = proto === 'http' ? 'http' : 'https';
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(host)) return '';
  return safeProto + '://' + host;
}

async function hostList(req, res) {
  const session = await requireAuth(req, res);
  if (!session) return;

  try {
    const tier = await hostTier(session.user.id);
    const [filesR, usedR, pastesR] = await Promise.all([
      pool.query(
        `SELECT id, mimetype, bytes, verdict, status, created_at, expires_at
           FROM host_files
          WHERE user_id = $1 AND status <> 'deleted'
          ORDER BY created_at DESC LIMIT 100`,
        [session.user.id]
      ),
      pool.query(
        `SELECT COALESCE(SUM(bytes),0)::bigint AS used,
                COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')::int AS today
           FROM host_files
          WHERE user_id = $1 AND status <> 'deleted'`,
        [session.user.id]
      ),
      tier.pastes > 0
        ? pool.query(
            `SELECT id, title, bytes, views, expires_at, created_at
               FROM pastes
              WHERE user_id = $1 AND status = 'live'
              ORDER BY created_at DESC LIMIT 200`,
            [session.user.id]
          )
        : Promise.resolve({ rows: [] }),
    ]);

    const origin = publicOrigin(req);
    return res.status(200).json({
      ok: true,
      tier: { key: tier.key, label: tier.label, perDay: tier.perDay, storage: tier.storage, maxFile: tier.maxFile, pastes: tier.pastes, vanity: tier.vanity, expiry: tier.expiry },
      used: Number(usedR.rows[0].used) || 0,
      today: Number(usedR.rows[0].today) || 0,
      files: filesR.rows.map(f => ({
        id: f.id,
        url: origin + '/f/' + f.id,
        mimetype: f.mimetype,
        bytes: Number(f.bytes),
        verdict: f.verdict,
        status: f.status,
        createdAt: f.created_at,
        expiresAt: f.expires_at,
        expired: !!(f.expires_at && new Date(f.expires_at).getTime() <= Date.now())
      })),
      pastes: pastesR.rows.map(p => ({
        id: p.id,
        url: origin + '/p/' + p.id,
        title: p.title,
        bytes: Number(p.bytes),
        views: Number(p.views) || 0,
        expiresAt: p.expires_at,
        createdAt: p.created_at
      })),
    });
  } catch (err) {
    console.error('[host:list]', err.message);
    return res.status(503).json({ message: 'The file host is not set up yet.', code: 'unavailable' });
  }
}

async function hostDelete(req, res) {
  const session = await requireAuth(req, res);
  if (!session) return;

  const id = String((req.body && req.body.id) || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(id)) {
    return res.status(400).json({ message: 'That is not one of your files.' });
  }

  try {
    /* the row is the kill switch, so this is the whole takedown */
    const r = await pool.query(
      `UPDATE host_files SET status = 'deleted'
        WHERE id = $1 AND user_id = $2 AND status <> 'deleted'
        RETURNING id`,
      [id, session.user.id]
    );
    if (!r.rows[0]) return res.status(404).json({ message: 'That link is already gone.' });
    /* the bytes are ours now, so deleting actually frees the storage */
    await pool.query('DELETE FROM host_chunks WHERE id = $1', [id]).catch(() => {});
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[host:delete]', err.message);
    return res.status(503).json({ message: 'Could not delete that just now.' });
  }
}

async function pasteCreate(req, res) {
  const session = await requireAuth(req, res);
  if (!session) return;

  const tier = await hostTier(session.user.id);
  if (tier.key !== 'hoster' || tier.pastes <= 0) {
    return res.status(403).json({
      message: 'Pastes come with the content hoster tier.',
      code: 'tier'
    });
  }

  const pace = throttle('paste', String(session.user.id), 12, 10 * 60_000);
  if (!pace.ok) return tooMany(res, pace, 'That is a lot of pastes. Give it a minute.');

  const body = req.body || {};
  /* newlines are the point of a paste; control characters are not */
  const text = String(body.body == null ? '' : body.body)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (!text.trim()) return res.status(400).json({ message: 'There is nothing to paste.', code: 'empty' });

  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > PASTE_MAX_BYTES) {
    return res.status(413).json({ message: 'Pastes are capped at 100 KB.', code: 'too-large' });
  }

  const title = String(body.title || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, PASTE_TITLE_MAX) || null;

  try {
    const countR = await pool.query(
      `SELECT COUNT(*)::int AS n FROM pastes WHERE user_id = $1 AND status <> 'deleted'`,
      [session.user.id]
    );
    if (countR.rows[0].n >= tier.pastes) {
      return res.status(429).json({
        message: 'That is ' + tier.pastes + ' pastes. Delete one first.',
        code: 'quota'
      });
    }

    /* A preset, or a real timestamp when someone wants an exact deadline.
       A paste that dies on its own is one less thing to remember. */
    let expiresAt = null;
    const days = PASTE_EXPIRY_DAYS[String(body.expires || 'never')] || 0;
    if (days) {
      expiresAt = new Date(Date.now() + days * 86400000).toISOString();
    } else if (body.expiresAt) {
      const when = new Date(String(body.expiresAt));
      const ms = when.getTime() - Date.now();
      if (isNaN(when.getTime()) || ms < 60_000 || ms > 366 * 86400000) {
        return res.status(400).json({ message: 'Pick a deadline in the next year.', code: 'expiry' });
      }
      expiresAt = when.toISOString();
    }

    const id = crypto.randomBytes(5).toString('hex');
    await pool.query(
      `INSERT INTO pastes (id, user_id, title, body, bytes, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, session.user.id, title, text, bytes, expiresAt]
    );

    return res.status(201).json({
      ok: true,
      id,
      url: publicOrigin(req) + '/p/' + id,
      title,
      bytes,
      expiresAt
    });
  } catch (err) {
    console.error('[paste:create]', err.message);
    return res.status(503).json({ message: 'Pastes are not set up yet.', code: 'unavailable' });
  }
}

async function pasteDelete(req, res) {
  const session = await requireAuth(req, res);
  if (!session) return;

  const id = String((req.body && req.body.id) || '').trim().toLowerCase();
  if (!/^[a-f0-9]{6,32}$/.test(id)) {
    return res.status(400).json({ message: 'That is not one of your pastes.' });
  }

  try {
    /* the row stays for the record, the text does not */
    const r = await pool.query(
      `UPDATE pastes SET status = 'deleted', body = ''
        WHERE id = $1 AND user_id = $2 AND status <> 'deleted'
        RETURNING id`,
      [id, session.user.id]
    );
    if (!r.rows[0]) return res.status(404).json({ message: 'That paste is already gone.' });
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[paste:delete]', err.message);
    return res.status(503).json({ message: 'Could not delete that just now.' });
  }
}

/* ───────── pages: the hourly rotation ───────── */
//
// Public. The homepage deck of real pages: a dozen or so people who actually
// built something, reshuffled once an hour. The order is md5(id + hour), so
// every visitor inside the hour sees the same set (and it caches), and it
// changes at the top of the next one. No cron, no table, nothing to sync.
// `scripts/featured.sh` prints the same list from a shell.

const HOUR_MS = 3600 * 1000;

function hourBucket(date) {
  return new Date(date || Date.now()).toISOString().slice(0, 13); // 2026-11-28T19
}

const SOCIAL_HOSTS = [
  ['spotify.com', 'spotify'],
  ['twitch.tv', 'twitch'],
  ['youtube.com', 'youtube'],
  ['youtu.be', 'youtube'],
  ['discord', 'discord'],
  ['github.com', 'github']
];

function socialKey(url) {
  const s = String(url || '').toLowerCase();
  for (const [host, key] of SOCIAL_HOSTS) if (s.includes(host)) return key;
  return 'web';
}

async function pages(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });

  const want = Math.min(Math.max(parseInt((req.query && req.query.limit) || '12', 10) || 12, 1), 24);
  const bucket = hourBucket();
  const rotatesAt = new Date(Date.parse(bucket + ':00:00.000Z') + HOUR_MS).toISOString();

  let rows = [];
  try {
    const r = await pool.query(
      `SELECT u.id, u.username, u.profile_data, p.view_count, p.layout_data,
              COALESCE(b.badges, '{}') AS badges
       FROM users u
       LEFT JOIN profiles p ON p.user_id = u.id
       LEFT JOIN LATERAL (
         SELECT array_agg(badge_id) AS badges FROM user_badges WHERE user_id = u.id
       ) b ON TRUE
       WHERE u.deleted_at IS NULL
         AND COALESCE(u.terminated, false) = false
         AND COALESCE(u.banned_permanent, false) = false
         AND (u.banned_until IS NULL OR u.banned_until < NOW())
       ORDER BY md5(u.id::text || $1::text)
       LIMIT 120`,
      [bucket]
    );
    rows = r.rows;
  } catch (err) {
    // older deployments may not carry every moderation column yet
    console.error('[pages] full query failed:', err.message);
    try {
      const r = await pool.query(
        `SELECT u.id, u.username, u.profile_data, p.view_count, p.layout_data
         FROM users u LEFT JOIN profiles p ON p.user_id = u.id
         WHERE u.deleted_at IS NULL
         ORDER BY md5(u.id::text || $1::text) LIMIT 120`,
        [bucket]
      );
      rows = r.rows;
    } catch (e) {
      console.error('[pages]', e.message);
      return res.status(503).json({ pages: [], hour: bucket, rotatesAt, message: 'Pages are offline' });
    }
  }

  const out = [];
  for (const row of rows) {
    if (out.length >= want) break;

    let profile = row.profile_data || {};
    if (typeof profile === 'string') { try { profile = JSON.parse(profile); } catch (e) { profile = {}; } }
    if (profile.hidden && profile.hidden.enabled) continue; // asked not to be listed

    let layout = row.layout_data || {};
    if (typeof layout === 'string') { try { layout = JSON.parse(layout); } catch (e) { layout = {}; } }
    const widgets = Array.isArray(layout.layout) ? layout.layout.length : 0;

    const username = String(row.username || '').trim();
    if (!username) continue;

    const bio = String(profile.tagline || profile.bio || '').trim().slice(0, 140);
    if (!widgets && !bio) continue; // an empty shell is not a page yet

    const name = String(profile.displayName || username).trim().slice(0, 40) || username;
    const socials = (Array.isArray(profile.socials) ? profile.socials : [])
      .map(s => socialKey(typeof s === 'string' ? s : s && s.url))
      .filter((k, i, a) => a.indexOf(k) === i)
      .slice(0, 4);
    const badges = Array.isArray(row.badges) ? row.badges : [];

    out.push({
      username,
      name,
      letter: (name.charAt(0) || '?').toLowerCase(),
      bio,
      views: Number(row.view_count) || 0,
      widgets,
      socials,
      verified: badges.some(b => b === 'verified' || b === 'member' || b === 'premium' || b === 'hoster' || b === 'owner' || b === 'staff')
    });
  }

  // one page is not a deck: repeat the picks until a row can fill a screen
  for (let n = out.length; n > 0 && out.length < 6; n = out.length) out.push(...out.slice(0, Math.min(n, 6 - out.length)));

  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=3600');
  return res.status(200).json({ hour: bucket, rotatesAt, count: out.length, pages: out });
}

/* ───────── live profile enrichment ───────── */
//
// Public profile data, resolved on the server and cached.
//
// Why this exists: the GitHub, Discord and weather widgets used to call their
// upstream from every visitor's browser. GitHub allows 60 unauthenticated
// requests per hour *per IP*, so a page posted in a Discord server started
// showing "N/A" for everybody, and wttr.in is slow enough that widgets timed
// out. One cached server lookup per id fixes both, and lets the site use a
// server-side GITHUB_TOKEN (5000/hr) that the browser never sees.
//
// Only these three fixed upstreams are reachable. `id` is validated against a
// pattern per kind, so this can never be pointed at an arbitrary URL.

const ENRICH = {
  github: { ttl: 5 * 60_000, id: /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i },
  lanyard: { ttl: 15_000, id: /^\d{17,20}$/ },
  weather: { ttl: 10 * 60_000, id: /^[\p{L}\p{N}][\p{L}\p{N} .,'\u2019-]{0,59}$/u }
};

const enrichCache = new Map();

async function getUpstreamJson(url, headers, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms || 6000);
  try {
    const r = await fetch(url, {
      headers: Object.assign({ Accept: 'application/json', 'User-Agent': 'Chromaticc/1.0' }, headers || {}),
      signal: controller.signal
    });
    if (!r.ok) throw new Error('upstream ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGithub(user) {
  const d = await getUpstreamJson('https://api.github.com/users/' + encodeURIComponent(user), {
    Accept: 'application/vnd.github+json',
    // optional: a token lifts the anonymous 60/hour ceiling to 5000/hour
    ...(process.env.GITHUB_TOKEN ? { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN } : {})
  });
  if (!d || !d.login) throw new Error('not found');
  return {
    username: d.login,
    name: d.name || d.login,
    avatar: d.avatar_url || '',
    bio: d.bio || '',
    location: d.location || '',
    company: d.company || '',
    blog: d.blog || '',
    url: d.html_url || '',
    followers: Number(d.followers) || 0,
    following: Number(d.following) || 0,
    public_repos: Number(d.public_repos) || 0,
    repos: Number(d.public_repos) || 0,
    createdAt: d.created_at || null
  };
}

async function fetchLanyard(id) {
  const d = await getUpstreamJson('https://api.lanyard.rest/v1/users/' + encodeURIComponent(id));
  if (!d || !d.success || !d.data) throw new Error('not found');
  const u = d.data;
  const du = u.discord_user || {};
  return {
    success: true,
    data: {
      discord_status: u.discord_status || 'offline',
      activities: (Array.isArray(u.activities) ? u.activities : []).slice(0, 4).map(a => ({
        name: String(a.name || ''),
        details: a.details ? String(a.details).slice(0, 120) : null,
        state: a.state ? String(a.state).slice(0, 120) : null
      })),
      spotify: u.spotify ? {
        song: String(u.spotify.song || ''),
        artist: String(u.spotify.artist || ''),
        album: String(u.spotify.album || '')
      } : null,
      discord_user: {
        id: du.id || id,
        username: du.username || '',
        global_name: du.global_name || null,
        avatar: du.avatar || null
      }
    }
  };
}

async function fetchWeather(city) {
  const d = await getUpstreamJson('https://wttr.in/' + encodeURIComponent(city) + '?format=j1', {}, 8000);
  const c = (d && Array.isArray(d.current_condition) && d.current_condition[0]) || {};
  const tempC = Number(c.temp_C);
  const tempF = Number(c.temp_F);
  if (!Number.isFinite(tempC)) throw new Error('no reading');
  return {
    city: (d.nearest_area && d.nearest_area[0] && d.nearest_area[0].areaName && d.nearest_area[0].areaName[0] && d.nearest_area[0].areaName[0].value) || city,
    tempC,
    tempF: Number.isFinite(tempF) ? tempF : Math.round(tempC * 9 / 5 + 32),
    desc: (c.weatherDesc && c.weatherDesc[0] && c.weatherDesc[0].value) || '',
    humidity: Number(c.humidity) || null
  };
}

function pruneEnrichCache(now) {
  if (enrichCache.size < 500) return;
  for (const [k, v] of enrichCache) if (now - v.at > v.ttl) enrichCache.delete(k);
  // still full: drop the oldest entries, insertion order is oldest-first
  while (enrichCache.size > 400) enrichCache.delete(enrichCache.keys().next().value);
}

async function enrich(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'GET only' });

  const kind = String((req.query && req.query.kind) || '').toLowerCase();
  const id = String((req.query && req.query.id) || '').trim();
  const spec = ENRICH[kind];
  if (!spec) return res.status(400).json({ ok: false, error: 'unknown kind' });
  if (!id || !spec.id.test(id)) return res.status(400).json({ ok: false, error: 'invalid id' });

  const cdnTtl = Math.round(spec.ttl / 1000);
  res.setHeader('Cache-Control', `public, max-age=30, s-maxage=${cdnTtl}, stale-while-revalidate=600`);

  const key = kind + ':' + id.toLowerCase();
  const now = Date.now();
  const hit = enrichCache.get(key);
  if (hit && now - hit.at < hit.ttl) return res.status(200).json(hit.body);

  // one lookup per client per minute; the shared cache above is what actually
  // keeps the upstream happy, this only stops a loop of cold ids
  const gate = throttle('enrich', clientIp(req), 60, 60_000);
  if (!gate.ok) return tooMany(res, gate, 'Too many lookups, give it a minute.');

  let body;
  try {
    if (kind === 'github') body = { ok: true, kind, id, ...(await fetchGithub(id)) };
    else if (kind === 'lanyard') body = { ok: true, kind, id, ...(await fetchLanyard(id)) };
    else body = { ok: true, kind, id, ...(await fetchWeather(id)) };
  } catch (err) {
    // a stale copy beats an error card on someone's page
    if (hit) return res.status(200).json(hit.body);
    // short negative cache so a bad username isn't retried on every pageview
    res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=60');
    return res.status(200).json({ ok: false, kind, id, reason: 'upstream' });
  }

  pruneEnrichCache(now);
  enrichCache.set(key, { at: now, ttl: spec.ttl, body });
  return res.status(200).json(body);
}

/* ───────── follows ───────── */
/* A follow is a pair of user ids. The request names the public slug — the same
   one the profile URL uses — so a username and a hidden alias both resolve. */
async function followTarget(slug) {
  const s = String(slug || '').trim().toLowerCase();
  if (!s) return null;
  const r = await pool.query(
    `SELECT id, username FROM users
      WHERE (LOWER(username) = $1 OR LOWER(alias) = $1) AND deleted_at IS NULL
      LIMIT 1`,
    [s]
  );
  return r.rows[0] || null;
}

async function followCounts(targetId, viewerId) {
  const [countR, mineR] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS n FROM follows WHERE following_id = $1', [targetId]),
    viewerId
      ? pool.query('SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2 LIMIT 1', [viewerId, targetId])
      : Promise.resolve({ rows: [] })
  ]);
  return { followers: countR.rows[0]?.n || 0, following: Boolean(mineR.rows[0]) };
}

async function followState(req, res) {
  const target = await followTarget(req.query.user);
  if (!target) return res.status(404).json({ error: 'No such profile.' });
  const viewer = await userFromToken(req).catch(() => null);
  const state = await followCounts(target.id, viewer && viewer.id);
  return res.status(200).json({ ok: true, ...state });
}

async function followToggle(req, res) {
  const session = await requireAuth(req, res);
  if (!session) return;

  const target = await followTarget((req.body || {}).user);
  if (!target) return res.status(404).json({ error: 'No such profile.' });
  if (Number(target.id) === Number(session.user.id)) {
    return res.status(400).json({ error: 'You cannot follow yourself.' });
  }

  const removed = await pool.query(
    'DELETE FROM follows WHERE follower_id = $1 AND following_id = $2 RETURNING 1',
    [session.user.id, target.id]
  );

  let following;
  if (removed.rows.length) {
    following = false;
  } else {
    await pool.query(
      'INSERT INTO follows (follower_id, following_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [session.user.id, target.id]
    );
    following = true;
    await pool.query(
      `INSERT INTO notifications (user_id, kind, title, body, link)
       VALUES ($1, 'follow', $2, $3, 'profile')`,
      [target.id, '@' + session.user.username + ' followed you', 'Open their page to see who they are.' ]
    ).catch(() => {});
  }

  const state = await followCounts(target.id, session.user.id);
  return res.status(200).json({ ok: true, ...state });
}

/* ───────── public profile ───────── */
/* Read-only JSON for one public page: the same things the page shows, with no
   session and no cookies, so another site or a tool can display a profile.
   Only live accounts answer — deleted, banned and terminated 404 like the page. */
async function publicProfile(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const target = await followTarget(req.query.user);
  if (!target) return res.status(404).json({ error: 'No such profile.' });

  let row = {};
  try {
    const r = await pool.query(
      `SELECT u.profile_data, u.alias, u.created_at, u.banned_until, u.banned_permanent, u.terminated,
              p.view_count
         FROM users u LEFT JOIN profiles p ON p.user_id = u.id
        WHERE u.id = $1 LIMIT 1`,
      [target.id]
    );
    row = r.rows[0] || {};
  } catch (err) {
    console.error('[public-profile]', err.message);
    return res.status(503).json({ error: 'Profile data is not available right now.' });
  }

  const banned = row.terminated === true || row.banned_permanent === true
    || (row.banned_until && new Date(row.banned_until).getTime() > Date.now());
  if (banned) return res.status(404).json({ error: 'No such profile.' });

  const profile = typeof row.profile_data === 'string'
    ? (() => { try { return JSON.parse(row.profile_data); } catch (e) { return {}; } })()
    : (row.profile_data || {});

  /* hidden mode keeps the real handle off the web. The page 404s for it, and
     this API must not hand it out either: answer with the public alias only. */
  const hidden = profile.hidden || {};
  const hiddenOn = hidden.enabled === true;
  const alias = String(row.alias || '').trim();
  const requested = String(req.query.user || '').trim().toLowerCase();
  if (hiddenOn && !alias && requested === target.username.toLowerCase() && hidden['404RealUsername'] !== false) {
    return res.status(404).json({ error: 'No such profile.' });
  }
  const publicUsername = hiddenOn ? (alias || null) : target.username;

  const [counts, badges] = await Promise.all([
    Promise.all([
      pool.query('SELECT COUNT(*)::int AS n FROM follows WHERE following_id = $1', [target.id]),
      pool.query('SELECT COUNT(*)::int AS n FROM follows WHERE follower_id = $1', [target.id])
    ]).then(([a, b]) => ({ followers: a.rows[0]?.n || 0, following: b.rows[0]?.n || 0 }))
      .catch(() => ({ followers: 0, following: 0 })),
    computeBadges(target.id).catch(() => [])
  ]);

  const socials = (Array.isArray(profile.socials) ? profile.socials : [])
    .map(x => (typeof x === 'string' ? x : x && x.url))
    .filter(Boolean)
    .map(url => ({ url: String(url) }));

  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'chromaticc.com').split(',')[0].trim();

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=300');
  return res.status(200).json({
    ok: true,
    user: {
      username: publicUsername,
      displayName: profile.displayName || publicUsername || 'anonymous',
      tagline: profile.tagline || '',
      bio: profile.bio || '',
      location: profile.location || '',
      pronouns: profile.pronouns || '',
      avatar: profile.avatar || '',
      createdAt: row.created_at || null,
      url: publicUsername ? 'https://' + host + '/' + encodeURIComponent(publicUsername) : null
    },
    stats: {
      followers: counts.followers || 0,
      following: counts.following || 0,
      views: row.view_count || 0
    },
    badges,
    socials
  });
}

/* ───────── router ───────── */

/* The session is a cookie, so a cross-origin site must never get credentials
   reflected back at it. Only our own hosts (and local dev) are answered. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function allowedOrigin(origin) {
  if (!origin) return null;
  try {
    const u = new URL(origin);
    const h = u.hostname.toLowerCase();
    if (LOCAL_HOSTS.has(h)) return origin;
    if (h === 'creepers.lol' || h.endsWith('.creepers.lol')) return origin;
    if (h === 'chromaticc.vercel.app' || (h.startsWith('chromaticc') && h.endsWith('.vercel.app'))) return origin;
    if (h === 'chromaticc.xyz' || h.endsWith('.chromaticc.xyz')) return origin;
    return null;
  } catch (e) {
    return null;
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Origin');
  const origin = allowedOrigin(req.headers.origin);
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }

  if (req.method === 'OPTIONS') return res.status(204).end();

  await ensureUserSchema();

  const op = String((req.query && req.query.op) || '').toLowerCase();

  try {
    switch (op) {
      case 'layout': return await getLayout(req, res);
      case 'save-layout': return await saveLayout(req, res);
      case 'badges': return await badges(req, res);
      case 'view': return await viewCount(req, res);
      case 'guestbook': return await guestbook(req, res);
      case 'notifications': return await notifications(req, res);
      case 'survey': return await survey(req, res);
      case 'follow-state': return await followState(req, res);
      case 'follow': return await followToggle(req, res);
      case 'public-profile': return await publicProfile(req, res);
      case 'host-list': return await hostList(req, res);
      case 'host-delete': return await hostDelete(req, res);
      case 'paste': return await pasteCreate(req, res);
      case 'paste-delete': return await pasteDelete(req, res);
      case 'pages': return await pages(req, res);
      case 'enrich': return await enrich(req, res);
      default: return res.status(404).json({ message: 'Unknown data operation' });
    }
  } catch (err) {
    console.error('[data:' + op + ']', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
}
