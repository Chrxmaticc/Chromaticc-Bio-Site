// api/data.js
//
// One function, four operations. vercel.json rewrites the old paths:
//   /api/get-layout      → /api/data?op=layout
//   /api/save-layout     → /api/data?op=save-layout
//   /api/get-badges      → /api/data?op=badges
//   /api/increment-view  → /api/data?op=view
//   /api/guestbook       → /api/data?op=guestbook

import { pool, requireAuth } from './_lib.js';

/* ───────── read a user from a bearer token ───────── */
async function userFromToken(req) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return null;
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

  await pool.query(
    `INSERT INTO profiles (user_id, layout_data) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET layout_data = EXCLUDED.layout_data`,
    [user.id, JSON.stringify({ layout, settings: settings || {} })]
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
         WHERE LOWER(u.username) = LOWER($1)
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
        'SELECT id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1',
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
      default: return res.status(404).json({ message: 'Unknown data operation' });
    }
  } catch (err) {
    console.error('[data:' + op + ']', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
}
