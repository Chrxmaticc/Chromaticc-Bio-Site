// api/auth.js
//
// One function, four operations. vercel.json rewrites the old paths:
//   /api/login  → /api/auth?op=login
//   /api/signup → /api/auth?op=signup
//   /api/verify → /api/auth?op=verify
//   /api/logout → /api/auth?op=logout
//   /api/logout-all      → /api/auth?op=logout-all
//   /api/change-password → /api/auth?op=change-password
//   /api/delete-account  → /api/auth?op=delete-account

import crypto from 'crypto';
import { pool, getSession, readRawToken, requireAuth, ensureUserSchema, banState, banResponse } from './_lib.js';

const COOKIE_MAX_AGE = 2592000; // 30 days

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) reject(err);
      else resolve(salt + ':' + key.toString('hex'));
    });
  });
}

function verifyPassword(password, stored) {
  return new Promise((resolve, reject) => {
    const [salt, key] = String(stored || '').split(':');
    if (!salt || !key) return resolve(false);
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(key === derivedKey.toString('hex'));
    });
  });
}

function clientMeta(req) {
  return {
    userAgent: (req.headers['user-agent'] || '').slice(0, 200),
    ip: (req.headers['x-forwarded-for'] || '').split(',')[0].trim().slice(0, 60) || null
  };
}

function secureFlag(req) {
  return req.headers.host && !req.headers.host.includes('localhost') ? '; Secure' : '';
}

function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

/* HttpOnly is the whole point: JS cannot read this cookie, so even a future XSS
   or a hostile widget has no token to steal. The token is still stored in the
   sessions table and users.token, which is what the server checks. */
function setSessionCookie(req, res, token) {
  res.setHeader(
    'Set-Cookie',
    `token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}${secureFlag(req)}`
  );
}

/* ───────── login ───────── */
async function login(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });

  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ message: 'Missing fields' });

  try {
    const result = await pool.query(
      `SELECT id, username, password_hash,
              banned_until, banned_permanent, ban_reason,
              terminated, terminated_reason
         FROM users WHERE (username = $1 OR email = $1) AND deleted_at IS NULL`,
      [username]
    );
    const user = result.rows[0];
    if (!user) return res.status(401).json({ message: 'Invalid credentials' });

    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) return res.status(401).json({ message: 'Invalid credentials' });

    /* the password being right does not make a banned account usable: no
       session is written, so the ban holds on every device */
    const ban = banState(user);
    if (ban) return banResponse(res, ban);

    const token = newToken();
    const { userAgent, ip } = clientMeta(req);

    // Write to BOTH places so either auth path works
    let sessionOk = false;
    try {
      await pool.query(
        `INSERT INTO sessions (token, user_id, user_agent, ip)
         VALUES ($1, $2, $3, $4)`,
        [token, user.id, userAgent, ip]
      );
      sessionOk = true;
    } catch (err) {
      console.error('[login] sessions insert failed:', err.message);
    }

    try {
      await pool.query('UPDATE users SET token = $1 WHERE id = $2', [token, user.id]);
    } catch (err) {
      console.error('[login] users.token update failed:', err.message);
      // If BOTH writes fail, this login is useless — bail loudly
      if (!sessionOk) return res.status(500).json({ message: 'Session write failed' });
    }

    // Opportunistic cleanup, fire and forget
    pool.query('DELETE FROM sessions WHERE user_id = $1 AND expires_at < NOW()', [user.id]).catch(() => {});

    setSessionCookie(req, res, token);

    /* the token is intentionally NOT in the body: it lives only in the httpOnly
       cookie and in the sessions table, so page script cannot read or leak it */
    return res.status(200).json({ user: { id: user.id, username: user.username } });
  } catch (err) {
    console.error('[login] error:', err.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
}

/* ───────── signup ───────── */
async function signup(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });

  const { username, email, password } = req.body || {};
  const keyCode = String((req.body && req.body.key) || '').trim().toUpperCase();
  if (!username || !email || !password) return res.status(400).json({ message: 'Missing fields' });
  if (!keyCode) return res.status(400).json({ message: 'An invite key is required to make an account' });

  if (!/^[a-zA-Z0-9_.-]{2,32}$/.test(username)) {
    return res.status(400).json({ message: 'Username: 2-32 chars, letters/numbers/._- only' });
  }
  if (password.length < 6) {
    return res.status(400).json({ message: 'Password must be 6+ characters' });
  }

  try {
    /* accounts are invite only: a key made in the admin panel. check it first,
       then claim it atomically after the user row exists, so two signups racing
       for the same key cannot both win. */
    const keyR = await pool.query(
      'SELECT code, used_at, revoked, expires_at FROM signup_keys WHERE code = $1',
      [keyCode]
    );
    const key = keyR.rows[0];
    if (!key) return res.status(403).json({ message: 'That invite key is not valid' });
    if (key.revoked) return res.status(403).json({ message: 'That invite key was revoked' });
    if (key.used_at) return res.status(403).json({ message: 'That invite key was already used' });
    if (key.expires_at && new Date(key.expires_at) <= new Date()) {
      return res.status(403).json({ message: 'That invite key has expired' });
    }

    /* A deleted account still owns its row, so it still owns its email address.
       Its username is free: the old row is renamed to a tombstone first and the
       name it had stays in deleted_username, so the record is still findable. */
    const existing = await pool.query(
      `SELECT id, username, email, deleted_at FROM users
        WHERE (LOWER(username) = LOWER($1) AND deleted_at IS NULL)
           OR LOWER(email) = LOWER($2)
        LIMIT 1`,
      [username, email]
    );
    const taken = existing.rows[0];
    if (taken) {
      const holderIsDeleted = !!taken.deleted_at;
      const sameName = String(taken.username || '').toLowerCase() === username.toLowerCase();
      const sameEmail = String(taken.email || '').toLowerCase() === email.toLowerCase();

      if (!holderIsDeleted || sameEmail || !sameName) {
        return res.status(409).json({ message: 'Username or email already taken' });
      }

      await pool.query(
        'UPDATE users SET username = $1 WHERE id = $2 AND deleted_at IS NOT NULL',
        [('deleted-' + taken.id + '-' + username.slice(0, 12)).slice(0, 32), taken.id]
      ).catch(() => {});
    }

    const password_hash = await hashPassword(password);

    const created = await pool.query(
      'INSERT INTO users (username, email, password_hash) VALUES ($1, $2, $3) RETURNING id, username, created_at',
      [username, email, password_hash]
    );
    const user = created.rows[0];

    const claimed = await pool.query(
      `UPDATE signup_keys
          SET used_at = NOW(), used_by = $1, used_by_username = $2
        WHERE code = $3 AND used_at IS NULL AND revoked = FALSE
          AND (expires_at IS NULL OR expires_at > NOW())`,
      [user.id, user.username, keyCode]
    );
    if (!claimed.rowCount) {
      /* lost the race for the key, or it was revoked mid-signup */
      await pool.query('DELETE FROM profiles WHERE user_id = $1', [user.id]).catch(() => {});
      await pool.query('DELETE FROM users WHERE id = $1', [user.id]).catch(() => {});
      return res.status(403).json({ message: 'That invite key is no longer valid' });
    }

    // seed empty profile row
    await pool.query(
      'INSERT INTO profiles (user_id, layout_data, view_count) VALUES ($1, $2, 0) ON CONFLICT (user_id) DO NOTHING',
      [user.id, JSON.stringify({ layout: [], settings: {} })]
    );

    const token = newToken();
    const { userAgent, ip } = clientMeta(req);

    await pool.query(
      'INSERT INTO sessions (token, user_id, user_agent, ip) VALUES ($1, $2, $3, $4)',
      [token, user.id, userAgent, ip]
    );

    setSessionCookie(req, res, token);

    return res.status(200).json({ user: { id: user.id, username: user.username } });
  } catch (err) {
    console.error('[signup] error:', err.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
}

/* ───────── verify ───────── */
async function verify(req, res) {
  const session = await getSession(req);
  if (!session) return res.status(401).json({ valid: false });

  const ban = banState(session.user);
  if (ban) return banResponse(res, ban);

  return res.status(200).json({
    valid: true,
    user: {
      id: session.user.id,
      username: session.user.username,
      email: session.user.email,
      createdAt: session.user.created_at
    }
  });
}

/* ───────── logout ───────── */
async function logout(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });

  const token = readRawToken(req);
  if (token) {
    try {
      await pool.query('DELETE FROM sessions WHERE token = $1', [token]);
      await pool.query('UPDATE users SET token = NULL WHERE token = $1', [token]);
    } catch (err) {
      console.error('[logout] error:', err.message);
    }
  }

  // clear cookie regardless
  res.setHeader('Set-Cookie', 'token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  return res.status(200).json({ ok: true });
}

/* ───────── change password ───────── */
async function changePassword(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });

  const session = await requireAuth(req, res);
  if (!session) return;

  const newPassword = String((req.body && req.body.newPassword) || '');
  if (newPassword.length < 6) {
    return res.status(400).json({ message: 'Password must be 6+ characters' });
  }

  try {
    const password_hash = await hashPassword(newPassword);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [password_hash, session.user.id]);

    // every other device is signed out; this session stays alive
    await pool.query(
      'DELETE FROM sessions WHERE user_id = $1 AND token <> $2',
      [session.user.id, session.token]
    ).catch(() => {});

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[change-password] error:', err.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
}

/* ───────── logout everywhere ───────── */
async function logoutAll(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });

  const session = await requireAuth(req, res);
  if (!session) return;

  try {
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [session.user.id]);
    await pool.query('UPDATE users SET token = NULL WHERE id = $1', [session.user.id]);
  } catch (err) {
    console.error('[logout-all] error:', err.message);
  }

  res.setHeader('Set-Cookie', 'token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  return res.status(200).json({ ok: true });
}

/* ───────── delete account ───────── */
async function deleteAccount(req, res) {
  if (req.method !== 'DELETE' && req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const session = await requireAuth(req, res);
  if (!session) return;

  const id = session.user.id;

  try {
    // Externally this is a delete: the page, the badges and the guestbook go,
    // the session goes, and the username becomes reusable. The users row itself
    // stays, marked, so the account can still be found after it is gone.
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
    /* pastes go with the account; hosted files keep their row as the record of
       what was served, but stop resolving */
    await pool.query("UPDATE pastes SET status = 'deleted', body = '' WHERE user_id = $1", [id]).catch(() => {});
    await pool.query("UPDATE host_files SET status = 'deleted' WHERE user_id = $1", [id]).catch(() => {});
    await pool.query(
      'DELETE FROM host_chunks WHERE id IN (SELECT id FROM host_files WHERE user_id = $1)',
      [id]
    ).catch(() => {});
  } catch (err) {
    console.error('[delete-account] error:', err.message);
    return res.status(500).json({ message: 'Internal server error' });
  }

  res.setHeader('Set-Cookie', 'token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  return res.status(200).json({ ok: true });
}

/* ───────── router ───────── */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');

  if (req.method === 'OPTIONS') return res.status(204).end();

  await ensureUserSchema();

  const op = String((req.query && req.query.op) || '').toLowerCase();

  switch (op) {
    case 'login': return login(req, res);
    case 'signup': return signup(req, res);
    case 'verify': return verify(req, res);
    case 'logout': return logout(req, res);
    case 'logout-all': return logoutAll(req, res);
    case 'change-password': return changePassword(req, res);
    case 'delete-account': return deleteAccount(req, res);
    default: return res.status(404).json({ message: 'Unknown auth operation' });
  }
}
