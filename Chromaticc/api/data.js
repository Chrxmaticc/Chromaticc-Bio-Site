// api/data.js
//
// One function, six operations. vercel.json rewrites the old paths:
//   /api/get-layout      → /api/data?op=layout
//   /api/save-layout     → /api/data?op=save-layout
//   /api/get-badges      → /api/data?op=badges
//   /api/increment-view  → /api/data?op=view
//   /api/guestbook       → /api/data?op=guestbook
//   /api/pages           → /api/data?op=pages

import { pool, requireAuth, readRawToken } from './_lib.js';

/* ───────── read a user from the session cookie (or a legacy bearer token) ───────── */
async function userFromToken(req) {
  const token = readRawToken(req);
  if (!token) return null;
  try {
    const s = await pool.query(
      `SELECT u.id, u.username, u.profile_data, u.created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token = $1 AND s.expires_at > NOW() LIMIT 1`,
      [token]
    );
    if (s.rows[0]) return s.rows[0];
  } catch (err) {
    console.error('[auth] session lookup failed:', err.message);
  }
  const userRes = await pool.query(
    'SELECT id, username, profile_data, created_at FROM users WHERE token = $1 LIMIT 1',
    [token]
  );
  return userRes.rows[0] || null;
}

/* ───────── GET the editor layout ───────── */
async function getLayout(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });

  const user = await userFromToken(req);
  if (!user) return res.status(401).json({ message: 'Unauthorized' });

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

/* ───────── POST the editor layout ───────── */
async function saveLayout(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });

  const user = await userFromToken(req);
  if (!user) return res.status(401).json({ message: 'Unauthorized' });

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

  await pool.query(
    `INSERT INTO profiles (user_id, layout_data) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET layout_data = EXCLUDED.layout_data`,
    [user.id, JSON.stringify({ layout, settings: clean })]
  );

  return res.status(200).json({ success: true });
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
async function guestbook(req, res) {
  if (req.method === 'GET') {
    const username = String((req.query && req.query.username) || '').trim();
    if (!username) return res.status(400).json({ message: 'Username required' });

    try {
      const r = await pool.query(
        `SELECT g.author, g.text, g.created_at AS "createdAt"
         FROM guestbook g
         JOIN users u ON u.id = g.user_id
         WHERE LOWER(u.username) = LOWER($1) OR LOWER(u.alias) = LOWER($1)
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

    try {
      const owner = await pool.query(
        'SELECT id FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(alias) = LOWER($1) LIMIT 1',
        [username]
      );
      if (!owner.rows.length) return res.status(404).json({ message: 'No such user' });

      const r = await pool.query(
        `INSERT INTO guestbook (user_id, author, text)
         VALUES ($1, $2, $3)
         RETURNING author, text, created_at AS "createdAt"`,
        [owner.rows[0].id, author, text]
      );
      return res.status(200).json({ success: true, entry: r.rows[0] });
    } catch (err) {
      console.error('[guestbook:write]', err.message);
      return res.status(500).json({ message: 'Server error' });
    }
  }

  return res.status(405).json({ message: 'Method not allowed' });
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
       WHERE COALESCE(u.terminated, false) = false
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
      verified: badges.some(b => b === 'verified' || b === 'owner' || b === 'staff')
    });
  }

  // one page is not a deck: repeat the picks until a row can fill a screen
  for (let n = out.length; n > 0 && out.length < 6; n = out.length) out.push(...out.slice(0, Math.min(n, 6 - out.length)));

  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=3600');
  return res.status(200).json({ hour: bucket, rotatesAt, count: out.length, pages: out });
}

/* ───────── router ───────── */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') return res.status(204).end();

  const op = String((req.query && req.query.op) || '').toLowerCase();

  try {
    switch (op) {
      case 'layout': return await getLayout(req, res);
      case 'save-layout': return await saveLayout(req, res);
      case 'badges': return await badges(req, res);
      case 'view': return await viewCount(req, res);
      case 'guestbook': return await guestbook(req, res);
      case 'pages': return await pages(req, res);
      default: return res.status(404).json({ message: 'Unknown data operation' });
    }
  } catch (err) {
    console.error('[data:' + op + ']', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
}
