// api/save-profile.js
import { Pool } from 'pg';
import crypto from 'crypto';
import { del } from '@vercel/blob';
import { requireAuth, screenMedia, ensureUserSchema } from './_lib.js';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false }
});

const OWNER_PASS = process.env.owner_password;

function parseProfile(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value) || {}; } catch (e) { return {}; }
  }
  return value;
}
const VALID_BADGES = ['bot','member','premium','hoster','verified','discord-member','coder','developer','bug-hunter','ppa','staff','owner','hidden','banned','terminated','christmas-2026'];

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) reject(err);
      else resolve(salt + ':' + key.toString('hex'));
    });
  });
}

async function audit(action, targetUserId, details) {
  try {
    await pool.query(
      'INSERT INTO admin_audit (action, target_user_id, details, created_at) VALUES ($1,$2,$3,NOW())',
      [action, targetUserId || null, JSON.stringify(details || {})]
    );
  } catch (e) { /* audit table might not exist, ignore */ }
}

/* ═══════════════════════════════════════════════════════
   HIDDEN ALIASES — one handle, one owner, no takeover
   ═══════════════════════════════════════════════════════ */
const RESERVED_ALIASES = new Set([
  'www', 'api', 'app', 'admin', 'dashboard', 'mail', 'cdn', 'assets', 'static', 'report',
  'account', 'accounts', 'login', 'signup', 'register', 'profile', 'help', 'support',
  'status', 'docs', 'blog', 'about', 'terms', 'privacy', 'settings', 'me', 'you'
]);
const ALIAS_TAKEN_MESSAGE = 'unfortunately ion want you to steal the user so nah, someone has this.';
const ALIAS_MAX = 32;

function cleanAlias(v) {
  return String(v || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[-_]+|[-_]+$/g, '').slice(0, ALIAS_MAX);
}
function aliasSeed(user) {
  const raw = String((user && user.id) != null ? user.id : '') + '|' + String((user && user.username) || '');
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) { h ^= raw.charCodeAt(i); h = Math.imul(h, 16777619); }
  return Math.abs(h);
}
/* the same shapes profile.js renders, so what the dashboard saves is what the page shows */
function aliasForUser(user, hidden) {
  const h = hidden || {};
  const style = ['auto', 'sequential', 'random', 'custom', 'invite'].includes(h.aliasStyle) ? h.aliasStyle : 'auto';
  if (style === 'custom') return cleanAlias(h.customAlias);
  const seed = aliasSeed(user);
  if (style === 'sequential') {
    const n = Number(user && user.id);
    return 'anon-' + String(Number.isFinite(n) && n > 0 ? n : (seed % 9999) + 1).padStart(4, '0');
  }
  if (style === 'invite') return 'invite-' + String(seed % 100000).padStart(5, '0');
  return 'ghost-' + String((seed % 9000) + 1000);
}
async function aliasOwner(alias) {
  const r = await pool.query(
    `SELECT id FROM users WHERE (LOWER(username) = $1 OR LOWER(alias) = $1) AND deleted_at IS NULL LIMIT 1`,
    [alias]
  );
  return r.rows[0] || null;
}
async function suggestAlias(base) {
  const stem = (cleanAlias(base) || 'ghost').slice(0, ALIAS_MAX - 5);
  for (let i = 0; i < 6; i++) {
    const candidate = stem + '-' + (Math.floor(Math.random() * 9000) + 1000);
    if (!(await aliasOwner(candidate))) return candidate;
  }
  return stem + '-' + crypto.randomBytes(2).toString('hex');
}

/* ═══════════════════════════════════════════════════════
   NORMAL PROFILE SAVE
   ═══════════════════════════════════════════════════════ */
// An avatar or og:image can be a pasted URL instead of an upload. Those never
// went through /api/upload, so the classifier never saw them even though the
// page (and the Discord unfurl) displays them. screenMedia in _lib.js does the
// checking for both this and the layout save.
/* ═══════════════════════════════════════════════════════
   NORMAL PROFILE SAVE
   ═══════════════════════════════════════════════════════ */
async function handleSaveProfile(req, res) {
  const session = await requireAuth(req, res);
  if (!session) return;

  const { profile } = req.body || {};
  if (!profile || typeof profile !== 'object') {
    return res.status(400).json({ message: 'profile object required' });
  }

  try {
    const screen = await screenMedia([
      { field: 'avatar', url: profile.avatar },
      { field: 'seo.ogImage', url: profile.seo && profile.seo.ogImage }
    ], { userId: session.user.id, page: session.user.username });

    if (screen.blocked) {
      return res.status(422).json({
        message: 'That image was refused by automated moderation.',
        field: screen.blocked,
        code: 'rejected'
      });
    }
    // Not checked in time: keep whatever was stored before instead of blanking
    // the field, and say so. A slow CDN must not cost someone their avatar.
    const kept = [];
    if (screen.unverified.length) {
      const current = await pool.query('SELECT profile_data FROM users WHERE id = $1', [session.user.id]);
      const previous = parseProfile(current.rows[0] && current.rows[0].profile_data);

      for (const entry of screen.unverified) {
        if (entry.field === 'avatar') {
          const was = previous.avatar || '';
          profile.avatar = was;
          kept.push({ field: 'avatar', attempted: entry.url, previous: was });
        } else if (entry.field === 'seo.ogImage') {
          const was = (previous.seo && previous.seo.ogImage) || '';
          profile.seo = profile.seo || {};
          profile.seo.ogImage = was;
          kept.push({ field: 'seo.ogImage', attempted: entry.url, previous: was });
        } else {
          kept.push({ field: entry.field, attempted: entry.url, previous: '' });
        }
      }
    }

    const hidden = (profile.hidden && typeof profile.hidden === 'object') ? profile.hidden : null;
    let savedAlias = '';

    if (hidden && hidden.enabled === true) {
      const wanted = aliasForUser(session.user, hidden);
      if (!wanted) return res.status(400).json({ message: 'pick an alias for hidden mode' });

      const owner = RESERVED_ALIASES.has(wanted) ? { id: -1 } : await aliasOwner(wanted);
      if (owner && owner.id !== session.user.id) {
        const suggestion = await suggestAlias(wanted);
        return res.status(409).json({
          message: ALIAS_TAKEN_MESSAGE,
          suggestion,
          alias: wanted
        });
      }

      /* free, or already ours — one statement so two saves cannot both win */
      await pool.query(
        `UPDATE users SET alias = $1 WHERE id = $2
           AND NOT EXISTS (
             SELECT 1 FROM users u2
             WHERE u2.id <> $2 AND u2.deleted_at IS NULL
               AND (LOWER(u2.username) = $1 OR LOWER(u2.alias) = $1)
           )`,
        [wanted, session.user.id]
      );
      profile.hidden.customAlias = hidden.aliasStyle === 'custom' ? wanted : (hidden.customAlias || '');
      profile.hidden.alias = wanted;
      savedAlias = wanted;
    }

    await pool.query(
      `UPDATE users SET profile_data = $1 WHERE id = $2`,
      [JSON.stringify(profile), session.user.id]
    );
    return res.status(200).json({ ok: true, alias: savedAlias, kept });
  } catch (err) {
    console.error('[save-profile]', err.message);
    return res.status(500).json({ message: err.message });
  }
}

/* ═══════════════════════════════════════════════════════
   ADMIN — gated behind ?admin=1 and X-Admin-Pass header
   ═══════════════════════════════════════════════════════ */
async function handleAdmin(req, res) {
  const pass = req.headers['x-admin-pass'];
  if (!OWNER_PASS || pass !== OWNER_PASS) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  await ensureUserSchema();

  const action = req.query.action;
  const body = req.body || {};

  try {
    switch (action) {

      /* ─── LIST USERS ─── */
      case 'list-users': {
        const q = (req.query.q || '').trim();
        const limit = Math.min(parseInt(req.query.limit) || 50, 200);
        const offset = parseInt(req.query.offset) || 0;

        /* deleted accounts are listed too: the row is what makes them findable */
        let sql = `SELECT u.id, u.username, u.email, u.created_at,
                          u.deleted_at, u.deleted_username,
                          u.banned_until, u.banned_permanent, u.ban_reason, u.ban_keep_profile,
                          u.terminated, u.terminated_reason, u.terminated_at,
                          p.view_count,
                          (SELECT COUNT(*) FROM user_badges ub WHERE ub.user_id = u.id) AS badge_count
                   FROM users u
                   LEFT JOIN profiles p ON p.user_id = u.id`;
        const params = [];
        if (q) {
          sql += ` WHERE LOWER(u.username) LIKE $1 OR LOWER(u.email) LIKE $1
                      OR LOWER(COALESCE(u.deleted_username, '')) LIKE $1`;
          params.push('%' + q.toLowerCase() + '%');
        }
        sql += ` ORDER BY u.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        params.push(limit, offset);

        const r = await pool.query(sql, params);

        let totalSql = `SELECT COUNT(*)::int AS n FROM users u`;
        const totalParams = [];
        if (q) {
          totalSql += ` WHERE LOWER(u.username) LIKE $1 OR LOWER(u.email) LIKE $1
                          OR LOWER(COALESCE(u.deleted_username, '')) LIKE $1`;
          totalParams.push('%' + q.toLowerCase() + '%');
        }
        const totalR = await pool.query(totalSql, totalParams);

        return res.status(200).json({ users: r.rows, total: totalR.rows[0].n, limit, offset });
      }

      /* ─── GET ONE USER ─── */
      case 'get-user': {
        const id = parseInt(req.query.id);
        if (!id) return res.status(400).json({ error: 'missing id' });

        const userR = await pool.query(
          `SELECT id, username, email, alias, discord_id, created_at,
                  deleted_at, deleted_username,
                  banned_until, banned_permanent, ban_reason, ban_keep_profile,
                  terminated, terminated_reason, terminated_at, profile_data
           FROM users WHERE id = $1`, [id]
        );
        if (!userR.rows.length) return res.status(404).json({ error: 'user not found' });

        const profileR = await pool.query(
          `SELECT view_count, layout_data FROM profiles WHERE user_id = $1`, [id]
        );
        const badgesR = await pool.query(
          `SELECT badge_id FROM user_badges WHERE user_id = $1`, [id]
        );
        /* what they said about the site is part of the user, not a separate trip */
        const surveysR = await pool.query(
          `SELECT id, rating, liked, feedback, interest, wants, created_at
             FROM surveys WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [id]
        ).catch(() => ({ rows: [] }));
        const sessionsR = await pool.query(
          `SELECT created_at, expires_at, user_agent, ip FROM sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [id]
        ).catch(() => ({ rows: [] }));

        const profile = profileR.rows[0] || {};
        let widgetCount = 0;
        try {
          const ld = typeof profile.layout_data === 'string' ? JSON.parse(profile.layout_data) : profile.layout_data;
          widgetCount = (ld?.layout || []).length;
        } catch (e) {}

        return res.status(200).json({
          user: userR.rows[0],
          profile: {
            viewCount: profile.view_count || 0,
            widgetCount
          },
          badges: badgesR.rows.map(r => r.badge_id),
          surveys: surveysR.rows,
          sessions: sessionsR.rows
        });
      }

      /* ─── BAN ─── */
      case 'ban': {
        const id = parseInt(body.id);
        const duration = body.duration;
        const reason = (body.reason || '').slice(0, 500);
        const keepProfile = body.keepProfile !== false;
        if (!id) return res.status(400).json({ error: 'missing id' });

        if (duration === 'permanent') {
          await pool.query(
            `UPDATE users SET banned_permanent = TRUE, banned_until = NULL,
                              ban_reason = $1, ban_keep_profile = $2 WHERE id = $3`,
            [reason, keepProfile, id]
          );
        } else {
          const hours = Math.max(1, Math.min(parseInt(duration) || 24, 24 * 365 * 5));
          await pool.query(
            `UPDATE users SET banned_permanent = FALSE,
                              banned_until = NOW() + ($1 || ' hours')::interval,
                              ban_reason = $2, ban_keep_profile = $3 WHERE id = $4`,
            [String(hours), reason, keepProfile, id]
          );
        }

        await pool.query(
          `INSERT INTO user_badges (user_id, badge_id) VALUES ($1, 'banned') ON CONFLICT DO NOTHING`,
          [id]
        ).catch(() => {});

        /* kill every door: sessions, and the token the fallback auth path
           still honours, so a ban cannot be walked around with an old cookie */
        await pool.query('DELETE FROM sessions WHERE user_id = $1', [id]).catch(() => {});
        await pool.query('UPDATE users SET token = NULL WHERE id = $1', [id]).catch(() => {});

        await audit('ban', id, { duration, reason, keepProfile });
        return res.status(200).json({ ok: true });
      }

      /* ─── UNBAN ─── */
      case 'unban': {
        const id = parseInt(body.id);
        if (!id) return res.status(400).json({ error: 'missing id' });
        await pool.query(
          `UPDATE users SET banned_permanent = FALSE, banned_until = NULL, ban_reason = NULL WHERE id = $1`,
          [id]
        );
        await pool.query(`DELETE FROM user_badges WHERE user_id = $1 AND badge_id = 'banned'`, [id]).catch(() => {});
        await audit('unban', id, {});
        return res.status(200).json({ ok: true });
      }

      /* ─── TERMINATE ─── */
      case 'terminate': {
        const id = parseInt(body.id);
        const reason = (body.reason || '').slice(0, 500);
        if (!id) return res.status(400).json({ error: 'missing id' });
        await pool.query(
          `UPDATE users SET terminated = TRUE, terminated_reason = $1, terminated_at = NOW() WHERE id = $2`,
          [reason, id]
        );
        await pool.query(
          `INSERT INTO user_badges (user_id, badge_id) VALUES ($1, 'terminated') ON CONFLICT DO NOTHING`,
          [id]
        ).catch(() => {});
        await pool.query('DELETE FROM sessions WHERE user_id = $1', [id]).catch(() => {});
        await audit('terminate', id, { reason });
        return res.status(200).json({ ok: true });
      }

      /* ─── UNTERMINATE ─── */
      case 'unterminate': {
        const id = parseInt(body.id);
        if (!id) return res.status(400).json({ error: 'missing id' });
        await pool.query(
          `UPDATE users SET terminated = FALSE, terminated_reason = NULL, terminated_at = NULL WHERE id = $1`,
          [id]
        );
        await pool.query(`DELETE FROM user_badges WHERE user_id = $1 AND badge_id = 'terminated'`, [id]).catch(() => {});
        await audit('unterminate', id, {});
        return res.status(200).json({ ok: true });
      }

      /* ─── GRANT BADGE ─── */
      case 'grant-badge': {
        const id = parseInt(body.id);
        const badge = String(body.badge || '');
        if (!id || !VALID_BADGES.includes(badge)) return res.status(400).json({ error: 'invalid' });
        await pool.query(
          `INSERT INTO user_badges (user_id, badge_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [id, badge]
        );
        /* paying tiers are permissions someone waited for; say so */
        const TIER = { premium: 'Premium', hoster: 'Content Hoster', verified: 'Verified' };
        if (TIER[badge]) {
          await pool.query(
            `INSERT INTO notifications (user_id, kind, title, body, link)
             VALUES ($1, 'badge', $2, $3, 'badges')`,
            [id, 'You are now ' + TIER[badge], 'Granted by staff. It is on your page now.']
          ).catch(() => {});
        }

        await audit('grant-badge', id, { badge });
        return res.status(200).json({ ok: true });
      }

      /* ─── REVOKE BADGE ─── */
      case 'revoke-badge': {
        const id = parseInt(body.id);
        const badge = String(body.badge || '');
        if (!id || !badge) return res.status(400).json({ error: 'invalid' });
        await pool.query('DELETE FROM user_badges WHERE user_id = $1 AND badge_id = $2', [id, badge]);
        await audit('revoke-badge', id, { badge });
        return res.status(200).json({ ok: true });
      }

      /* ─── RESET PASSWORD ─── */
      case 'reset-password': {
        const id = parseInt(body.id);
        if (!id) return res.status(400).json({ error: 'missing id' });
        const tempPass = crypto.randomBytes(6).toString('base64url').slice(0, 10);
        const hash = await hashPassword(tempPass);
        await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, id]);
        await pool.query('DELETE FROM sessions WHERE user_id = $1', [id]).catch(() => {});
        await audit('reset-password', id, {});
        return res.status(200).json({ ok: true, tempPassword: tempPass });
      }

      /* ─── LOGOUT USER (kill all sessions) ─── */
      case 'logout-user': {
        const id = parseInt(body.id);
        if (!id) return res.status(400).json({ error: 'missing id' });
        const r = await pool.query('DELETE FROM sessions WHERE user_id = $1', [id]);
        await audit('logout-user', id, { killed: r.rowCount });
        return res.status(200).json({ ok: true, killed: r.rowCount });
      }

      /* ─── SET ALIAS ─── */
      case 'set-alias': {
        const id = parseInt(body.id);
        const alias = cleanAlias(String(body.alias || '').slice(0, ALIAS_MAX));
        if (!id) return res.status(400).json({ error: 'missing id' });
        if (alias) {
          const owner = RESERVED_ALIASES.has(alias) ? { id: -1 } : await aliasOwner(alias);
          if (owner && owner.id !== id) {
            const suggestion = await suggestAlias(alias);
            return res.status(409).json({
              error: ALIAS_TAKEN_MESSAGE + ' i recommend ' + suggestion,
              message: ALIAS_TAKEN_MESSAGE,
              suggestion
            });
          }
        }
        await pool.query('UPDATE users SET alias = $1 WHERE id = $2', [alias || null, id]);
        await audit('set-alias', id, { alias });
        return res.status(200).json({ ok: true, alias });
      }

      /* ─── SET DISCORD ID ─── */
      case 'set-discord-id': {
        const id = parseInt(body.id);
        if (!id) return res.status(400).json({ error: 'missing id' });
        const discordId = String(body.discordId || '').trim();
        if (discordId && !/^\d{17,20}$/.test(discordId)) return res.status(400).json({ error: 'invalid discord id' });
        await pool.query('UPDATE users SET discord_id = $1 WHERE id = $2', [discordId || null, id]);
        await audit('set-discord-id', id, { discordId });
        return res.status(200).json({ ok: true });
      }

      /* ─── EDIT PROFILE DATA ─── */
      case 'edit-profile-data': {
        const id = parseInt(body.id);
        if (!id) return res.status(400).json({ error: 'missing id' });
        const profile = body.profile;
        if (!profile || typeof profile !== 'object') return res.status(400).json({ error: 'profile object required' });
        await pool.query('UPDATE users SET profile_data = $1 WHERE id = $2', [JSON.stringify(profile), id]);
        await audit('edit-profile-data', id, {});
        return res.status(200).json({ ok: true });
      }

      /* ─── DELETE USER ─── */
      case 'delete-user': {
        const id = parseInt(body.id);
        if (!id) return res.status(400).json({ error: 'missing id' });
        if (body.confirm !== 'DELETE') return res.status(400).json({ error: 'confirmation required' });

        /* Same trade as a self-delete: everything visible goes, the row stays.
           Hard-deleting the row is what made the last account untraceable. */
        const before = await pool.query('SELECT username, deleted_at FROM users WHERE id = $1', [id]);
        if (!before.rows.length) return res.status(404).json({ error: 'user not found' });

        await pool.query(
          `UPDATE users
              SET deleted_at = COALESCE(deleted_at, NOW()),
                  deleted_username = COALESCE(deleted_username, username),
                  token = NULL
            WHERE id = $1`,
          [id]
        );
        await pool.query('DELETE FROM sessions WHERE user_id = $1', [id]).catch(() => {});
        await pool.query('DELETE FROM user_badges WHERE user_id = $1', [id]).catch(() => {});
        await pool.query('DELETE FROM guestbook WHERE user_id = $1', [id]).catch(() => {});
        await pool.query('DELETE FROM profiles WHERE user_id = $1', [id]).catch(() => {});
        await audit('delete-user', id, { username: before.rows[0].username, soft: true });
        return res.status(200).json({ ok: true });
      }

      /* ─── SURVEY ANSWERS ─── */
      case 'list-surveys': {
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);
        const offset = parseInt(req.query.offset) || 0;

        const r = await pool.query(
          `SELECT s.id, s.user_id, s.rating, s.liked, s.feedback, s.interest, s.wants, s.created_at,
                  u.username, u.email, u.deleted_at IS NOT NULL AS deleted
             FROM surveys s
             LEFT JOIN users u ON u.id = s.user_id
             ORDER BY s.created_at DESC
             LIMIT $1 OFFSET $2`,
          [limit, offset]
        ).catch(() => ({ rows: [] }));

        const totalR = await pool.query(
          'SELECT COUNT(*)::int AS n FROM surveys'
        ).catch(() => ({ rows: [{ n: 0 }] }));

        return res.status(200).json({ surveys: r.rows, total: totalR.rows[0]?.n || 0, limit, offset });
      }

      /* ─── HOSTED FILES: the manual review queue ─── */
      case 'host-files': {
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);
        const offset = parseInt(req.query.offset) || 0;
        const only = req.query.only === 'unreviewed';

        let rows;
        try {
          const r = await pool.query(
            `SELECT f.id, f.user_id, f.mimetype, f.bytes, f.verdict, f.status,
                    f.storage, f.expires_at, f.reviewed, f.created_at,
                    u.username, u.email,
                    (SELECT e.reason FROM moderation_events e
                      WHERE e.page = 'f/' || f.id
                      ORDER BY e.created_at DESC LIMIT 1) AS reason
               FROM host_files f
               LEFT JOIN users u ON u.id = f.user_id
              WHERE f.status = 'live'${only ? ' AND f.reviewed = false' : ''}
              ORDER BY f.reviewed ASC, f.created_at DESC
              LIMIT $1 OFFSET $2`,
            [limit, offset]
          );
          rows = r.rows;
        } catch (err) {
          /* a deploy that lands before the reviewed column exists still lists */
          const r = await pool.query(
            `SELECT f.id, f.user_id, f.mimetype, f.bytes, f.verdict, f.status,
                    f.storage, f.expires_at, f.created_at,
                    u.username, u.email, false AS reviewed, NULL AS reason
               FROM host_files f
               LEFT JOIN users u ON u.id = f.user_id
              WHERE f.status = 'live'
              ORDER BY f.created_at DESC LIMIT $1 OFFSET $2`,
            [limit, offset]
          );
          rows = r.rows;
        }

        const totalR = await pool.query(
          `SELECT COUNT(*)::int AS n,
                  COUNT(*) FILTER (WHERE reviewed = false)::int AS unreviewed
             FROM host_files WHERE status = 'live'`
        ).catch(() => ({ rows: [{ n: rows.length, unreviewed: 0 }] }));

        return res.status(200).json({
          files: rows.map(f => ({
            ...f,
            bytes: Number(f.bytes) || 0,
            url: '/f/' + f.id
          })),
          total: totalR.rows[0]?.n || 0,
          unreviewed: totalR.rows[0]?.unreviewed || 0,
          limit, offset
        });
      }

      /* ─── MARK A HOSTED FILE REVIEWED (or put it back in the queue) ─── */
      case 'host-review': {
        const id = String(body.id || '').trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(id)) return res.status(400).json({ error: 'invalid id' });
        const reviewed = body.reviewed !== false;
        await pool.query('UPDATE host_files SET reviewed = $1 WHERE id = $2', [reviewed, id]);
        await pool.query(
          'UPDATE moderation_events SET reviewed = $1, reviewed_by = $2 WHERE page = $3',
          [reviewed, reviewed ? 'admin' : null, 'f/' + id]
        ).catch(() => {});
        await audit('host-review', null, { file: id, reviewed });
        return res.status(200).json({ ok: true });
      }

      /* ─── REMOVE A HOSTED FILE (block the link, free the bytes) ─── */
      case 'host-remove': {
        const id = String(body.id || '').trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(id)) return res.status(400).json({ error: 'invalid id' });

        const before = await pool.query(
          'SELECT url, storage, user_id FROM host_files WHERE id = $1', [id]
        );
        if (!before.rows.length) return res.status(404).json({ error: 'file not found' });
        const row = before.rows[0];

        /* the row is the switch: blocked answers 451 and stops resolving */
        await pool.query(
          "UPDATE host_files SET status = 'blocked', reviewed = true WHERE id = $1", [id]
        );
        await pool.query('DELETE FROM host_chunks WHERE id = $1', [id]).catch(() => {});
        await pool.query('DELETE FROM host_uploads WHERE id = $1', [id]).catch(() => {});

        /* a legacy row still points at blob storage; take that copy down too */
        if (String(row.storage) !== 'db' && /^https:\/\//.test(String(row.url || ''))) {
          try { await del(row.url); }
          catch (err) { console.error('[admin:host-remove] blob:', err.message); }
        }

        await audit('host-remove', row.user_id ? Number(row.user_id) : null, {
          file: id,
          reason: String(body.reason || '').slice(0, 300)
        });
        return res.status(200).json({ ok: true });
      }

      /* ─── STATS ─── */
      case 'stats': {
        const r = await pool.query(`
          SELECT
            (SELECT COUNT(*)::int FROM users WHERE deleted_at IS NULL) AS total_users,
            (SELECT COUNT(*)::int FROM users WHERE banned_permanent OR (banned_until IS NOT NULL AND banned_until > NOW())) AS banned,
            (SELECT COUNT(*)::int FROM users WHERE terminated) AS terminated,
            (SELECT COUNT(*)::int FROM user_badges) AS total_badges,
            (SELECT COALESCE(SUM(view_count),0)::int FROM profiles) AS total_views,
            (SELECT COUNT(*)::int FROM sessions WHERE expires_at > NOW()) AS active_sessions,
            (SELECT COUNT(*)::int FROM users WHERE deleted_at IS NULL AND created_at > NOW() - INTERVAL '24 hours') AS new_today
        `);
        return res.status(200).json(r.rows[0]);
      }

      /* ─── SIGNUP KEYS: accounts are invite only ─── */
      case 'key-create': {
        const note = String(body.note || '').trim().slice(0, 120);
        const days = Math.max(0, Math.min(parseInt(body.expiresDays) || 0, 365));
        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const pick = () => Array.from(crypto.randomBytes(4), b => alphabet[b % alphabet.length]).join('');
        const code = 'CHRM-' + pick() + '-' + pick() + '-' + pick();
        await pool.query(
          `INSERT INTO signup_keys (code, note, expires_at)
           VALUES ($1, $2, CASE WHEN $3::int > 0 THEN NOW() + ($3::int || ' days')::interval ELSE NULL END)`,
          [code, note || null, days]
        );
        await audit('key-create', null, { note, expiresDays: days, key: code });
        return res.status(200).json({ ok: true, key: code });
      }

      case 'keys-list': {
        const limit = Math.min(parseInt(req.query.limit) || 100, 300);
        const r = await pool.query(
          `SELECT k.code, k.note, k.created_at, k.expires_at, k.used_at, k.used_by,
                  k.used_by_username, k.revoked, u.username AS used_username
             FROM signup_keys k
             LEFT JOIN users u ON u.id = k.used_by
            ORDER BY k.created_at DESC LIMIT $1`, [limit]
        );
        return res.status(200).json({ keys: r.rows });
      }

      case 'key-revoke': {
        const code = String(body.code || '').trim().toUpperCase();
        const revoked = body.revoked !== false;
        if (!code) return res.status(400).json({ error: 'missing key' });
        const r = await pool.query('UPDATE signup_keys SET revoked = $1 WHERE code = $2', [revoked, code]);
        if (!r.rowCount) return res.status(404).json({ error: 'key not found' });
        await audit(revoked ? 'key-revoke' : 'key-restore', null, { key: code });
        return res.status(200).json({ ok: true, revoked });
      }

      case 'key-delete': {
        const code = String(body.code || '').trim().toUpperCase();
        if (!code) return res.status(400).json({ error: 'missing key' });
        const r = await pool.query('DELETE FROM signup_keys WHERE code = $1 AND used_at IS NULL', [code]);
        if (!r.rowCount) return res.status(400).json({ error: 'used keys are kept as a record' });
        await audit('key-delete', null, { key: code });
        return res.status(200).json({ ok: true });
      }

      /* ─── AUDIT LOG ─── */
      case 'audit-log': {
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);
        const r = await pool.query(
          `SELECT a.id, a.action, a.target_user_id, a.details, a.created_at,
                  u.username AS target_username
           FROM admin_audit a
           LEFT JOIN users u ON u.id = a.target_user_id
           ORDER BY a.created_at DESC LIMIT $1`, [limit]
        ).catch(() => ({ rows: [] }));
        return res.status(200).json({ log: r.rows });
      }

      /* ─── KILL ALL SESSIONS ─── */
      case 'kill-all-sessions': {
        const r = await pool.query('DELETE FROM sessions');
        await audit('kill-all-sessions', null, { killed: r.rowCount });
        return res.status(200).json({ ok: true, killed: r.rowCount });
      }

      /* ─── WIPE GUESTBOOK ─── */
      case 'wipe-guestbook': {
        let deleted = 0;
        try {
          const r = await pool.query('DELETE FROM guestbook');
          deleted = r.rowCount;
        } catch (e) {
          try {
            const r = await pool.query('DELETE FROM guestbook_entries');
            deleted = r.rowCount;
          } catch (e2) {
            return res.status(400).json({ error: 'guestbook table not found' });
          }
        }
        await audit('wipe-guestbook', null, { deleted });
        return res.status(200).json({ ok: true, deleted });
      }

      default:
        return res.status(400).json({ error: 'unknown action' });
    }
  } catch (err) {
    console.error('[admin]', action, err.message);
    return res.status(500).json({ error: err.message });
  }
}

/* ═══════════════════════════════════════════════════════
   ROUTER
   ═══════════════════════════════════════════════════════ */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Pass, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') return res.status(204).end();

  if (req.query.admin === '1') {
    return handleAdmin(req, res);
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  return handleSaveProfile(req, res);
}
