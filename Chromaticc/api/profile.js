// api/profile.js
import { Pool } from 'pg';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false }
});

/* Soft-deleted accounts keep their row. This file has its own pool rather than
   importing _lib.js, so it ensures the two columns itself — setup-db.sh adds
   them as well; this only covers a deploy that lands first. */
const userSchema = Promise.resolve()
  .then(() => pool.query(`
    ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
    ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS deleted_username text;
    ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS alias text;
    ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS banned_until timestamptz;
    ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS banned_permanent boolean DEFAULT false;
    ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS ban_reason text;
    ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS ban_keep_profile boolean DEFAULT true;
    ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS terminated boolean DEFAULT false;
    ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS terminated_reason text;
    ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS terminated_at timestamptz;
  `))
  .catch((err) => console.error('[schema] users columns:', err.message));

/* ═════════ PASTE VIEW ═════════
   Public by design — the link is the secret. Expired, deleted, or owned by a
   banned account all answer the same 404, and nothing is cached, so a takedown
   is immediate. */
async function renderPaste(res, id) {
  const miss = () => {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.end('No such paste.');
  };
  if (!/^[a-f0-9]{6,32}$/.test(String(id || ''))) return miss();

  let row;
  try {
    const r = await pool.query(
      `SELECT p.id, p.title, p.body, p.bytes, p.views, p.created_at, p.expires_at,
              u.username, u.banned_until, u.banned_permanent, u.terminated
         FROM pastes p LEFT JOIN users u ON u.id = p.user_id
        WHERE p.id = $1 AND p.status = 'live'
          AND (p.expires_at IS NULL OR p.expires_at > NOW())
        LIMIT 1`,
      [id]
    );
    row = r.rows[0];
  } catch (err) {
    console.error('[paste:view]', err.message);
    res.statusCode = 503;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('Pastes are not available right now.');
  }

  /* a banned account takes its pastes off the web with it */
  const banned = row && (row.terminated === true || row.banned_permanent === true
    || (row.banned_until && new Date(row.banned_until).getTime() > Date.now()));
  if (!row || banned) return miss();

  pool.query('UPDATE pastes SET views = views + 1 WHERE id = $1', [id]).catch(() => {});

  const body = String(row.body || '');
  const lines = body.split('\n').length;
  const kb = (Number(row.bytes) / 1024).toFixed(Number(row.bytes) >= 10240 ? 0 : 1) + ' KB';
  const when = new Date(row.created_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const exp = row.expires_at
    ? 'expires ' + new Date(row.expires_at).toISOString().slice(0, 10)
    : 'no expiry';
  const title = row.title ? String(row.title) : 'untitled paste';

  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.end(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)} — paste</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#080808;color:#f2f2f2;font:400 15px/1.6 Inter,system-ui,-apple-system,Segoe UI,sans-serif;min-height:100vh}
a{color:inherit}
.wrap{width:min(860px,92vw);margin:0 auto;padding:34px 0 60px}
.top{display:flex;align-items:center;gap:12px;margin-bottom:26px}
.brand{font:700 13px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.2em;text-transform:uppercase;text-decoration:none}
.tag{font:600 10px/1 ui-monospace,monospace;letter-spacing:.14em;text-transform:uppercase;color:#8a8a8a;border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:6px 10px}
.actions{margin-left:auto;display:flex;gap:8px}
.actions button,.actions a{font:700 10px/1 ui-monospace,monospace;letter-spacing:.12em;text-transform:uppercase;border-radius:999px;padding:10px 14px;cursor:pointer;border:1px solid rgba(255,255,255,.16);background:transparent;color:#f2f2f2;text-decoration:none}
.actions button:hover,.actions a:hover{border-color:#fff}
h1{font-size:clamp(20px,3.4vw,28px);line-height:1.15;letter-spacing:-.02em;margin:0 0 8px;overflow-wrap:anywhere}
.meta{font:500 11px/1.7 ui-monospace,monospace;color:#8a8a8a;letter-spacing:.03em;margin:0 0 20px}
pre{margin:0;background:#0d0d0d;border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:18px;overflow:auto;
  font:400 12.5px/1.65 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:74vh;tab-size:4}
.foot{margin-top:22px;font:500 11px/1.8 ui-monospace,monospace;color:#6f6f6f}
.foot a{color:#a9a9a9}
</style></head><body><div class="wrap">
  <div class="top">
    <a class="brand" href="/">chromaticc</a><span class="tag">paste</span>
    <div class="actions"><button type="button" id="copy">copy link</button><a href="/">site</a></div>
  </div>
  <h1>${esc(title)}</h1>
  <p class="meta">@${esc(row.username || 'unknown')} &middot; ${kb} &middot; ${lines} lines &middot; ${Number(row.views || 0)} views &middot; ${esc(exp)} &middot; ${esc(when)}</p>
  <pre>${esc(body)}</pre>
  <div class="foot">Raw text, escaped — nothing here runs. Wrong? <a href="/report.html">Report it</a>.</div>
</div>
<script>
(function(){
  var b = document.getElementById('copy');
  if (!b) return;
  b.onclick = function(){
    var t = location.href;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).then(function(){ b.textContent = 'copied'; });
    } else { b.textContent = t; }
  };
})();
</script>
</body></html>`);
}

/* ═════════ HELPERS ═════════ */
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function toArr(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return v.split(',').map(s => s.trim()).filter(Boolean);
  return [];
}
/* only real links: a widget url must never run script in the page origin */
function safeHref(url) {
  const raw = String(url || '').trim();
  if (!raw) return '#';
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return /^(https?:\/\/|mailto:|tel:)/i.test(raw) ? raw : '#';
  return raw;
}
function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); }
  catch { return url || ''; }
}
function timeAgoServer(date) {
  if (!date) return 'recently';
  const diff = (Date.now() - new Date(date).getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
  if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
  if (diff < 604800) return Math.floor(diff / 86400) + 'd ago';
  if (diff < 2592000) return Math.floor(diff / 604800) + 'w ago';
  if (diff < 31536000) return Math.floor(diff / 2592000) + 'mo ago';
  return Math.floor(diff / 31536000) + 'y ago';
}

/* ═════════ BADGES CATALOG ═════════ */
/* badge art is inline SVG on a 24px grid — nothing to download, nothing to lose */
const BADGE_ART = {
  'bot': '<rect class="bf" x="4.2" y="8.2" width="15.6" height="11.2" rx="4"/><path d="M12 8.2V5.6"/><circle cx="12" cy="4" r="1.5"/><circle class="bs" cx="9.4" cy="12.9" r="1.1"/><circle class="bs" cx="14.6" cy="12.9" r="1.1"/><path d="M9.6 16.6h4.8"/><path d="M4.4 11.9H2.9M19.6 11.9H21.1"/>',
  'member': '<rect class="bf" x="2.9" y="4.9" width="18.2" height="14.2" rx="3"/><circle cx="8.5" cy="10.4" r="1.9"/><path d="M5.5 16.2c.5-1.7 1.7-2.6 3-2.6s2.5.9 3 2.6"/><path d="M14.4 9.9h4.3M14.4 13.3h4.3"/>',
  'verified': '<path class="bf" d="M12 2.7l2.4 1.6 2.9-.2.9 2.8 2.4 1.7-1 2.8 1 2.8-2.4 1.7-.9 2.8-2.9-.2L12 21.3l-2.4-1.7-2.9.2-.9-2.8L3.4 15.4l1-2.8-1-2.8 2.4-1.7.9-2.8 2.9.2z"/><path d="M8.5 12.3l2.3 2.3 4.7-4.6"/>',
  'premium': '<path class="bf" d="M7.5 3.7h9l4.1 5.4L12 21.2 3.4 9.1z"/><path d="M3.4 9.1h17.2"/><path d="M7.5 3.7L12 9.1l4.5-5.4M12 9.1v12.1"/>',
  'hoster': '<rect class="bf" x="3.2" y="4.4" width="17.6" height="6.2" rx="2"/><rect class="bf" x="3.2" y="13.4" width="17.6" height="6.2" rx="2"/><circle class="bs" cx="6.8" cy="7.5" r="1"/><circle class="bs" cx="6.8" cy="16.5" r="1"/><path d="M11.4 7.5h5.8M11.4 16.5h5.8"/>',
  'discord-member': '<path class="bf" d="M5.2 4.7h13.6a3 3 0 013 3v6.5a3 3 0 01-3 3H11l-4.7 3.3.5-3.3H5.2a3 3 0 01-3-3V7.7a3 3 0 013-3z"/><circle class="bs" cx="8.9" cy="10.9" r="1.05"/><circle class="bs" cx="15.1" cy="10.9" r="1.05"/>',
  'coder': '<path d="M8.6 7.9L3.7 12l4.9 4.1M15.4 7.9L20.3 12l-4.9 4.1"/><path d="M13.6 5.9l-3.2 12.2"/>',
  'developer': '<rect class="bf" x="2.9" y="4.4" width="18.2" height="15.2" rx="3"/><path d="M2.9 8.7h18.2"/><path d="M5.7 6.55h3.4"/><path d="M8.2 12.2l-1.9 2 1.9 2M12.3 12.1l4 4.1"/>',
  'bug-hunter': '<ellipse class="bf" cx="12" cy="13.3" rx="4.6" ry="6"/><path d="M9.1 7.8l-1.2-2M14.9 7.8l1.2-2M12 7.3v12M7.4 10.6H3.7M16.6 10.6h3.7M7.4 13.7H3.9M16.6 13.7h3.5M7.8 16.9l-3 1M16.2 16.9l3 1"/>',
  'ppa': '<path class="bf" d="M12 2.7l7.6 4.4v9.8L12 21.3l-7.6-4.4V7.1z"/><path d="M9 15.9V8.1h3a2.45 2.45 0 010 4.9H9"/>',
  'staff': '<path d="M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z"/>',
  'owner': '<path class="bf" d="M3.4 8l4.2 3.3L12 5l4.4 6.3L20.6 8l-1.7 9.6H5.1z"/><path d="M5.4 20.2h13.2"/><circle class="bs" cx="12" cy="13.9" r=".95"/>',
  'hidden': '<path class="bf" d="M2.6 12S6.4 6.2 12 6.2 21.4 12 21.4 12 17.6 17.8 12 17.8 2.6 12 2.6 12z"/><circle cx="12" cy="12" r="2.7"/><path d="M4.7 19.3L19.3 4.7"/>',
  'banned': '<circle class="bf" cx="12" cy="12" r="8.6"/><path d="M5.9 18.1L18.1 5.9"/>',
  'terminated': '<path class="bf" d="M8.4 2.9h7.2l5.4 5.4v7.2l-5.4 5.4H8.4l-5.4-5.4V8.3z"/><path d="M9.4 9.4l5.2 5.2M14.6 9.4l-5.2 5.2"/>',
  'christmas-2026': '<path class="bf" d="M12 2.3l4.1 5.8h-2.3l3.5 4.8h-2.5l4.1 5.3H5.1l4.1-5.3H6.7l3.5-4.8H7.9z"/><path d="M12 18.2v3.3M9.4 21.5h5.2"/><circle class="bs" cx="12" cy="2.9" r="1.1"/>'
};
const BADGES = {
  'bot':            { name: 'Bot',            rarity: 'common' },
  'member':         { name: 'Member',         rarity: 'uncommon' },
  'premium':        { name: 'Premium',        rarity: 'rare' },
  'hoster':         { name: 'Content Hoster', rarity: 'rare' },
  'verified':       { name: 'Verified',       rarity: 'epic' },
  'discord-member': { name: 'Discord Member', rarity: 'common' },
  'coder':          { name: 'Coder',          rarity: 'uncommon' },
  'developer':      { name: 'Developer',      rarity: 'uncommon' },
  'bug-hunter':     { name: 'Bug Hunter',     rarity: 'rare' },
  'ppa':            { name: 'PPA',            rarity: 'epic' },
  'staff':          { name: 'Staff',          rarity: 'epic' },
  'owner':          { name: 'Owner',          rarity: 'mythic' },
  'hidden':         { name: 'Hidden',         rarity: 'special' },
  'banned':         { name: 'Banned',         rarity: 'special' },
  'terminated':     { name: 'Terminated',     rarity: 'special' },
  'christmas-2026': { name: 'Christmas 2026', rarity: 'special' },
};

/* ═════════ BADGE PAINT — white by default, solid or gradient when asked ═════════ */
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
function badgeColor(v, fallback) {
  const s = String(v || '').trim();
  return HEX_COLOR.test(s) ? s.toLowerCase() : fallback;
}
function badgePaint(id, style) {
  const st = (style && typeof style === 'object') ? style : {};
  const per = (st.per && typeof st.per === 'object') ? st.per : {};
  const own = per[id];
  const cfg = own && typeof own === 'object' ? own : (typeof own === 'string' ? { mode: 'solid', color: own } : st);
  let mode = (cfg.mode === 'solid' || cfg.mode === 'gradient') ? cfg.mode : 'white';
  const from = badgeColor(cfg.color || cfg.from, '#ffffff');
  const to = badgeColor(cfg.to, from);
  const angle = Math.max(0, Math.min(360, parseInt(cfg.angle, 10) || 135));
  if (mode === 'gradient' && from === to) mode = 'solid';
  return { mode, from, to, angle };
}
function badgeDesc(b) {
  if (b.id === 'bot') return 'Automated account.';
  if (b.id === 'member') return 'Member of Chromaticc.';
  if (b.id === 'premium') return 'Premium member.';
  if (b.id === 'hoster') return 'Runs a content host.';
  if (b.id === 'verified') return 'Verified creator.';
  if (b.id === 'christmas-2026') return 'Here for Christmas 2026.';
  const r = String(b.rarity || 'common');
  return r.charAt(0).toUpperCase() + r.slice(1) + ' badge';
}
let badgePaintSeq = 0;
function renderBadges(badgeIds, size, style) {
  if (!badgeIds || !badgeIds.length) return '';
  const px = Math.round(size || 22);
  const order = ['mythic', 'epic', 'rare', 'uncommon', 'common', 'special'];
  return [...new Set(badgeIds)]
    .map(id => ({ id, ...BADGES[id] }))
    .filter(b => b.name && BADGE_ART[b.id])
    .sort((a, b) => order.indexOf(a.rarity) - order.indexOf(b.rarity))
    .map(b => {
      const paint = badgePaint(b.id, style);
      const gid = 'badge-grad-' + (++badgePaintSeq);
      const defs = paint.mode === 'gradient'
        ? `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1" gradientTransform="rotate(${paint.angle - 45} .5 .5)"><stop offset="0" stop-color="${paint.from}"/><stop offset="1" stop-color="${paint.to}"/></linearGradient></defs>`
        : '';
      const stroke = paint.mode === 'gradient' ? `url(#${gid})` : paint.mode === 'solid' ? paint.from : '#ffffff';
      const glow = paint.mode === 'gradient' ? paint.from : stroke;
      /* scoped per icon so one badge's paint never leaks into another */
      const uid = 'badge-art-' + badgePaintSeq;
      const sw = px >= 44 ? 1.5 : px >= 30 ? 1.65 : 1.9;
      const tone = `<style>#${uid} .bf{fill:${stroke};fill-opacity:.17}#${uid} .bs{fill:${stroke};stroke:none}</style>`;
      return `<svg id="${uid}" class="badge-ic" data-badge-id="${esc(b.id)}" data-badge-name="${esc(b.name)}" data-badge-desc="${esc(badgeDesc(b))}" role="button" tabindex="0" aria-label="${esc(b.name)}: ${esc(badgeDesc(b))}" viewBox="0 0 24 24" style="width:${px}px;height:${px}px;flex:none;overflow:visible;filter:drop-shadow(0 0 4px ${glow}66);" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"><title>${esc(b.name)}</title>${defs}${tone}${BADGE_ART[b.id]}</svg>`;
    })
    .join('');
}

/* ═════════ HIDDEN MODE — the alias a hidden page is allowed to show ═════════ */
const HIDDEN_ALIAS_STYLES = ['auto', 'sequential', 'random', 'custom', 'invite'];
function cleanAlias(v) {
  return String(v || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[-_]+|[-_]+$/g, '').slice(0, 32);
}
function aliasSeed(userRow) {
  const raw = String(userRow && userRow.id != null ? userRow.id : '') + '|' + String((userRow && userRow.username) || '');
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) { h ^= raw.charCodeAt(i); h = Math.imul(h, 16777619); }
  return Math.abs(h);
}
function hiddenAliasFor(userRow, hidden) {
  const h = hidden || {};
  const style = HIDDEN_ALIAS_STYLES.includes(h.aliasStyle) ? h.aliasStyle : 'auto';
  const custom = cleanAlias(h.customAlias);
  if (style === 'custom') return custom;
  const seed = aliasSeed(userRow);
  if (style === 'sequential') {
    const n = Number(userRow && userRow.id);
    return 'anon-' + String(Number.isFinite(n) && n > 0 ? n : (seed % 9999) + 1).padStart(4, '0');
  }
  if (style === 'invite') return 'invite-' + String(seed % 100000).padStart(5, '0');
  /* random and auto both stay stable for one account */
  return 'ghost-' + String((seed % 9000) + 1000);
}

/* ═════════ AUTO BADGES ═════════ */
function computeAutoBadges(userRow, profileData, layout) {
  const auto = new Set(['bot']);
  /* December 2026 only: everyone gets the badge. */
  auto.add('christmas-2026');
  if (userRow.discord_id || profileData.discordId) auto.add('discord-member');
  if (JSON.stringify(layout).includes('"type":"code"')) auto.add('coder');
  const socials = Array.isArray(profileData.socials) ? profileData.socials : [];
  if (socials.some(s => /github\.com/i.test(s.url || ''))) auto.add('developer');
  if (profileData.hidden && profileData.hidden.enabled) auto.add('hidden');
  return Array.from(auto);
}

/* ═════════ INTERPOLATION ═════════ */
function interpolate(str, ctx) {
  if (typeof str !== 'string') return str;
  return str.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, p) => {
    let cur = ctx;
    for (const k of p.split('.')) {
      if (cur == null) return '';
      cur = cur[k];
    }
    return cur == null ? '' : String(cur);
  });
}

/* ═════════ BRAND ICONS ═════════ */
/* auto-detected from a url · used by links, link lists, social icons and the profile card */
const BRAND_ICONS = {
  discord: "<svg viewBox=\"0 0 24 24\" fill=\"#5865F2\" style=\"width:100%;height:100%\"><path d=\"M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z\"/></svg>",
  github: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12\"/></svg>",
  gitlab: "<svg viewBox=\"0 0 24 24\" fill=\"#FC6D26\" style=\"width:100%;height:100%\"><path d=\"m23.6004 9.5927-.0337-.0862L20.3.9814a.851.851 0 0 0-.3362-.405.8748.8748 0 0 0-.9997.0539.8748.8748 0 0 0-.29.4399l-2.2055 6.748H7.5375l-2.2057-6.748a.8573.8573 0 0 0-.29-.4412.8748.8748 0 0 0-.9997-.0537.8585.8585 0 0 0-.3362.4049L.4332 9.5015l-.0325.0862a6.0657 6.0657 0 0 0 2.0119 7.0105l.0113.0087.03.0213 4.976 3.7264 2.462 1.8633 1.4995 1.1321a1.0085 1.0085 0 0 0 1.2197 0l1.4995-1.1321 2.4619-1.8633 5.006-3.7489.0125-.01a6.0682 6.0682 0 0 0 2.0094-7.003z\"/></svg>",
  youtube: "<svg viewBox=\"0 0 24 24\" fill=\"#FF0000\" style=\"width:100%;height:100%\"><path d=\"M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z\"/></svg>",
  x: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z\"/></svg>",
  instagram: "<svg viewBox=\"0 0 24 24\" fill=\"#FF0069\" style=\"width:100%;height:100%\"><path d=\"M7.0301.084c-1.2768.0602-2.1487.264-2.911.5634-.7888.3075-1.4575.72-2.1228 1.3877-.6652.6677-1.075 1.3368-1.3802 2.127-.2954.7638-.4956 1.6365-.552 2.914-.0564 1.2775-.0689 1.6882-.0626 4.947.0062 3.2586.0206 3.6671.0825 4.9473.061 1.2765.264 2.1482.5635 2.9107.308.7889.72 1.4573 1.388 2.1228.6679.6655 1.3365 1.0743 2.1285 1.38.7632.295 1.6361.4961 2.9134.552 1.2773.056 1.6884.069 4.9462.0627 3.2578-.0062 3.668-.0207 4.9478-.0814 1.28-.0607 2.147-.2652 2.9098-.5633.7889-.3086 1.4578-.72 2.1228-1.3881.665-.6682 1.0745-1.3378 1.3795-2.1284.2957-.7632.4966-1.636.552-2.9124.056-1.2809.0692-1.6898.063-4.948-.0063-3.2583-.021-3.6668-.0817-4.9465-.0607-1.2797-.264-2.1487-.5633-2.9117-.3084-.7889-.72-1.4568-1.3876-2.1228C21.2982 1.33 20.628.9208 19.8378.6165 19.074.321 18.2017.1197 16.9244.0645 15.6471.0093 15.236-.005 11.977.0014 8.718.0076 8.31.0215 7.0301.0839m.1402 21.6932c-1.17-.0509-1.8053-.2453-2.2287-.408-.5606-.216-.96-.4771-1.3819-.895-.422-.4178-.6811-.8186-.9-1.378-.1644-.4234-.3624-1.058-.4171-2.228-.0595-1.2645-.072-1.6442-.079-4.848-.007-3.2037.0053-3.583.0607-4.848.05-1.169.2456-1.805.408-2.2282.216-.5613.4762-.96.895-1.3816.4188-.4217.8184-.6814 1.3783-.9003.423-.1651 1.0575-.3614 2.227-.4171 1.2655-.06 1.6447-.072 4.848-.079 3.2033-.007 3.5835.005 4.8495.0608 1.169.0508 1.8053.2445 2.228.408.5608.216.96.4754 1.3816.895.4217.4194.6816.8176.9005 1.3787.1653.4217.3617 1.056.4169 2.2263.0602 1.2655.0739 1.645.0796 4.848.0058 3.203-.0055 3.5834-.061 4.848-.051 1.17-.245 1.8055-.408 2.2294-.216.5604-.4763.96-.8954 1.3814-.419.4215-.8181.6811-1.3783.9-.4224.1649-1.0577.3617-2.2262.4174-1.2656.0595-1.6448.072-4.8493.079-3.2045.007-3.5825-.006-4.848-.0608M16.953 5.5864A1.44 1.44 0 1 0 18.39 4.144a1.44 1.44 0 0 0-1.437 1.4424M5.8385 12.012c.0067 3.4032 2.7706 6.1557 6.173 6.1493 3.4026-.0065 6.157-2.7701 6.1506-6.1733-.0065-3.4032-2.771-6.1565-6.174-6.1498-3.403.0067-6.156 2.771-6.1496 6.1738M8 12.0077a4 4 0 1 1 4.008 3.9921A3.9996 3.9996 0 0 1 8 12.0077\"/></svg>",
  tiktok: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z\"/></svg>",
  spotify: "<svg viewBox=\"0 0 24 24\" fill=\"#1ED760\" style=\"width:100%;height:100%\"><path d=\"M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z\"/></svg>",
  twitch: "<svg viewBox=\"0 0 24 24\" fill=\"#9146FF\" style=\"width:100%;height:100%\"><path d=\"M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z\"/></svg>",
  reddit: "<svg viewBox=\"0 0 24 24\" fill=\"#FF4500\" style=\"width:100%;height:100%\"><path d=\"M12 0C5.373 0 0 5.373 0 12c0 3.314 1.343 6.314 3.515 8.485l-2.286 2.286C.775 23.225 1.097 24 1.738 24H12c6.627 0 12-5.373 12-12S18.627 0 12 0Zm4.388 3.199c1.104 0 1.999.895 1.999 1.999 0 1.105-.895 2-1.999 2-.946 0-1.739-.657-1.947-1.539v.002c-1.147.162-2.032 1.15-2.032 2.341v.007c1.776.067 3.4.567 4.686 1.363.473-.363 1.064-.58 1.707-.58 1.547 0 2.802 1.254 2.802 2.802 0 1.117-.655 2.081-1.601 2.531-.088 3.256-3.637 5.876-7.997 5.876-4.361 0-7.905-2.617-7.998-5.87-.954-.447-1.614-1.415-1.614-2.538 0-1.548 1.255-2.802 2.803-2.802.645 0 1.239.218 1.712.585 1.275-.79 2.881-1.291 4.64-1.365v-.01c0-1.663 1.263-3.034 2.88-3.207.188-.911.993-1.595 1.959-1.595Zm-8.085 8.376c-.784 0-1.459.78-1.506 1.797-.047 1.016.64 1.429 1.426 1.429.786 0 1.371-.369 1.418-1.385.047-1.017-.553-1.841-1.338-1.841Zm7.406 0c-.786 0-1.385.824-1.338 1.841.047 1.017.634 1.385 1.418 1.385.785 0 1.473-.413 1.426-1.429-.046-1.017-.721-1.797-1.506-1.797Zm-3.703 4.013c-.974 0-1.907.048-2.77.135-.147.015-.241.168-.183.305.483 1.154 1.622 1.964 2.953 1.964 1.33 0 2.47-.81 2.953-1.964.057-.137-.037-.29-.184-.305-.863-.087-1.795-.135-2.769-.135Z\"/></svg>",
  steam: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M11.979 0C5.678 0 .511 4.86.022 11.037l6.432 2.658c.545-.371 1.203-.59 1.912-.59.063 0 .125.004.188.006l2.861-4.142V8.91c0-2.495 2.028-4.524 4.524-4.524 2.494 0 4.524 2.031 4.524 4.527s-2.03 4.525-4.524 4.525h-.105l-4.076 2.911c0 .052.004.105.004.159 0 1.875-1.515 3.396-3.39 3.396-1.635 0-3.016-1.173-3.331-2.727L.436 15.27C1.862 20.307 6.486 24 11.979 24c6.627 0 11.999-5.373 11.999-12S18.605 0 11.979 0zM7.54 18.21l-1.473-.61c.262.543.714.999 1.314 1.25 1.297.539 2.793-.076 3.332-1.375.263-.63.264-1.319.005-1.949s-.75-1.121-1.377-1.383c-.624-.26-1.29-.249-1.878-.03l1.523.63c.956.4 1.409 1.5 1.009 2.455-.397.957-1.497 1.41-2.454 1.012H7.54zm11.415-9.303c0-1.662-1.353-3.015-3.015-3.015-1.665 0-3.015 1.353-3.015 3.015 0 1.665 1.35 3.015 3.015 3.015 1.663 0 3.015-1.35 3.015-3.015zm-5.273-.005c0-1.252 1.013-2.266 2.265-2.266 1.249 0 2.266 1.014 2.266 2.266 0 1.251-1.017 2.265-2.266 2.265-1.253 0-2.265-1.014-2.265-2.265z\"/></svg>",
  facebook: "<svg viewBox=\"0 0 24 24\" fill=\"#0866FF\" style=\"width:100%;height:100%\"><path d=\"M9.101 23.691v-7.98H6.627v-3.667h2.474v-1.58c0-4.085 1.848-5.978 5.858-5.978.401 0 .955.042 1.468.103a8.68 8.68 0 0 1 1.141.195v3.325a8.623 8.623 0 0 0-.653-.036 26.805 26.805 0 0 0-.733-.009c-.707 0-1.259.096-1.675.309a1.686 1.686 0 0 0-.679.622c-.258.42-.374.995-.374 1.752v1.297h3.919l-.386 2.103-.287 1.564h-3.246v8.245C19.396 23.238 24 18.179 24 12.044c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.628 3.874 10.35 9.101 11.647Z\"/></svg>",
  snapchat: "<svg viewBox=\"0 0 24 24\" fill=\"#FFFC00\" style=\"width:100%;height:100%\"><path d=\"M12.206.793c.99 0 4.347.276 5.93 3.821.529 1.193.403 3.219.299 4.847l-.003.06c-.012.18-.022.345-.03.51.075.045.203.09.401.09.3-.016.659-.12 1.033-.301.165-.088.344-.104.464-.104.182 0 .359.029.509.09.45.149.734.479.734.838.015.449-.39.839-1.213 1.168-.089.029-.209.075-.344.119-.45.135-1.139.36-1.333.81-.09.224-.061.524.12.868l.015.015c.06.136 1.526 3.475 4.791 4.014.255.044.435.27.42.509 0 .075-.015.149-.045.225-.24.569-1.273.988-3.146 1.271-.059.091-.12.375-.164.57-.029.179-.074.36-.134.553-.076.271-.27.405-.555.405h-.03c-.135 0-.313-.031-.538-.074-.36-.075-.765-.135-1.273-.135-.3 0-.599.015-.913.074-.6.104-1.123.464-1.723.884-.853.599-1.826 1.288-3.294 1.288-.06 0-.119-.015-.18-.015h-.149c-1.468 0-2.427-.675-3.279-1.288-.599-.42-1.107-.779-1.707-.884-.314-.045-.629-.074-.928-.074-.54 0-.958.089-1.272.149-.211.043-.391.074-.54.074-.374 0-.523-.224-.583-.42-.061-.192-.09-.389-.135-.567-.046-.181-.105-.494-.166-.57-1.918-.222-2.95-.642-3.189-1.226-.031-.063-.052-.15-.055-.225-.015-.243.165-.465.42-.509 3.264-.54 4.73-3.879 4.791-4.02l.016-.029c.18-.345.224-.645.119-.869-.195-.434-.884-.658-1.332-.809-.121-.029-.24-.074-.346-.119-1.107-.435-1.257-.93-1.197-1.273.09-.479.674-.793 1.168-.793.146 0 .27.029.383.074.42.194.789.3 1.104.3.234 0 .384-.06.465-.105l-.046-.569c-.098-1.626-.225-3.651.307-4.837C7.392 1.077 10.739.807 11.727.807l.419-.015h.06z\"/></svg>",
  telegram: "<svg viewBox=\"0 0 24 24\" fill=\"#26A5E4\" style=\"width:100%;height:100%\"><path d=\"M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z\"/></svg>",
  whatsapp: "<svg viewBox=\"0 0 24 24\" fill=\"#25D366\" style=\"width:100%;height:100%\"><path d=\"M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z\"/></svg>",
  pinterest: "<svg viewBox=\"0 0 24 24\" fill=\"#BD081C\" style=\"width:100%;height:100%\"><path d=\"M12.017 0C5.396 0 .029 5.367.029 11.987c0 5.079 3.158 9.417 7.618 11.162-.105-.949-.199-2.403.041-3.439.219-.937 1.406-5.957 1.406-5.957s-.359-.72-.359-1.781c0-1.663.967-2.911 2.168-2.911 1.024 0 1.518.769 1.518 1.688 0 1.029-.653 2.567-.992 3.992-.285 1.193.6 2.165 1.775 2.165 2.128 0 3.768-2.245 3.768-5.487 0-2.861-2.063-4.869-5.008-4.869-3.41 0-5.409 2.562-5.409 5.199 0 1.033.394 2.143.889 2.741.099.12.112.225.085.345-.09.375-.293 1.199-.334 1.363-.053.225-.172.271-.401.165-1.495-.69-2.433-2.878-2.433-4.646 0-3.776 2.748-7.252 7.92-7.252 4.158 0 7.392 2.967 7.392 6.923 0 4.135-2.607 7.462-6.233 7.462-1.214 0-2.354-.629-2.758-1.379l-.749 2.848c-.269 1.045-1.004 2.352-1.498 3.146 1.123.345 2.306.535 3.55.535 6.607 0 11.985-5.365 11.985-11.987C23.97 5.39 18.592.026 11.985.026L12.017 0z\"/></svg>",
  soundcloud: "<svg viewBox=\"0 0 24 24\" fill=\"#FF5500\" style=\"width:100%;height:100%\"><path d=\"M23.999 14.165c-.052 1.796-1.612 3.169-3.4 3.169h-8.18a.68.68 0 0 1-.675-.683V7.862a.747.747 0 0 1 .452-.724s.75-.513 2.333-.513a5.364 5.364 0 0 1 2.763.755 5.433 5.433 0 0 1 2.57 3.54c.282-.08.574-.121.868-.12.884 0 1.73.358 2.347.992s.948 1.49.922 2.373ZM10.721 8.421c.247 2.98.427 5.697 0 8.672a.264.264 0 0 1-.53 0c-.395-2.946-.22-5.718 0-8.672a.264.264 0 0 1 .53 0ZM9.072 9.448c.285 2.659.37 4.986-.006 7.655a.277.277 0 0 1-.55 0c-.331-2.63-.256-5.02 0-7.655a.277.277 0 0 1 .556 0Zm-1.663-.257c.27 2.726.39 5.171 0 7.904a.266.266 0 0 1-.532 0c-.38-2.69-.257-5.21 0-7.904a.266.266 0 0 1 .532 0Zm-1.647.77a26.108 26.108 0 0 1-.008 7.147.272.272 0 0 1-.542 0 27.955 27.955 0 0 1 0-7.147.275.275 0 0 1 .55 0Zm-1.67 1.769c.421 1.865.228 3.5-.029 5.388a.257.257 0 0 1-.514 0c-.21-1.858-.398-3.549 0-5.389a.272.272 0 0 1 .543 0Zm-1.655-.273c.388 1.897.26 3.508-.01 5.412-.026.28-.514.283-.54 0-.244-1.878-.347-3.54-.01-5.412a.283.283 0 0 1 .56 0Zm-1.668.911c.4 1.268.257 2.292-.026 3.572a.257.257 0 0 1-.514 0c-.241-1.262-.354-2.312-.023-3.572a.283.283 0 0 1 .563 0Z\"/></svg>",
  kick: "<svg viewBox=\"0 0 24 24\" fill=\"#53FC19\" style=\"width:100%;height:100%\"><path d=\"M1.333 0h8v5.333H12V2.667h2.667V0h8v8H20v2.667h-2.667v2.666H20V16h2.667v8h-8v-2.667H12v-2.666H9.333V24h-8Z\"/></svg>",
  roblox: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M18.926 23.998 0 18.892 5.075.002 24 5.108ZM15.348 10.09l-5.282-1.453-1.414 5.273 5.282 1.453z\"/></svg>",
  mastodon: "<svg viewBox=\"0 0 24 24\" fill=\"#6364FF\" style=\"width:100%;height:100%\"><path d=\"M23.268 5.313c-.35-2.578-2.617-4.61-5.304-5.004C17.51.242 15.792 0 11.813 0h-.03c-3.98 0-4.835.242-5.288.309C3.882.692 1.496 2.518.917 5.127.64 6.412.61 7.837.661 9.143c.074 1.874.088 3.745.26 5.611.118 1.24.325 2.47.62 3.68.55 2.237 2.777 4.098 4.96 4.857 2.336.792 4.849.923 7.256.38.265-.061.527-.132.786-.213.585-.184 1.27-.39 1.774-.753a.057.057 0 0 0 .023-.043v-1.809a.052.052 0 0 0-.02-.041.053.053 0 0 0-.046-.01 20.282 20.282 0 0 1-4.709.545c-2.73 0-3.463-1.284-3.674-1.818a5.593 5.593 0 0 1-.319-1.433.053.053 0 0 1 .066-.054c1.517.363 3.072.546 4.632.546.376 0 .75 0 1.125-.01 1.57-.044 3.224-.124 4.768-.422.038-.008.077-.015.11-.024 2.435-.464 4.753-1.92 4.989-5.604.008-.145.03-1.52.03-1.67.002-.512.167-3.63-.024-5.545zm-3.748 9.195h-2.561V8.29c0-1.309-.55-1.976-1.67-1.976-1.23 0-1.846.79-1.846 2.35v3.403h-2.546V8.663c0-1.56-.617-2.35-1.848-2.35-1.112 0-1.668.668-1.67 1.977v6.218H4.822V8.102c0-1.31.337-2.35 1.011-3.12.696-.77 1.608-1.164 2.74-1.164 1.311 0 2.302.5 2.962 1.498l.638 1.06.638-1.06c.66-.999 1.65-1.498 2.96-1.498 1.13 0 2.043.395 2.74 1.164.675.77 1.012 1.81 1.012 3.12z\"/></svg>",
  bluesky: "<svg viewBox=\"0 0 24 24\" fill=\"#1185FE\" style=\"width:100%;height:100%\"><path d=\"M5.202 2.857C7.954 4.922 10.913 9.11 12 11.358c1.087-2.247 4.046-6.436 6.798-8.501C20.783 1.366 24 .213 24 3.883c0 .732-.42 6.156-.667 7.037-.856 3.061-3.978 3.842-6.755 3.37 4.854.826 6.089 3.562 3.422 6.299-5.065 5.196-7.28-1.304-7.847-2.97-.104-.305-.152-.448-.153-.327 0-.121-.05.022-.153.327-.568 1.666-2.782 8.166-7.847 2.97-2.667-2.737-1.432-5.473 3.422-6.3-2.777.473-5.899-.308-6.755-3.369C.42 10.04 0 4.615 0 3.883c0-3.67 3.217-2.517 5.202-1.026\"/></svg>",
  threads: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M18.263 11.097c-.03-3.486-1.92-5.586-5.111-5.586-2.13 0-3.922.963-4.863 2.499l2.062 1.438c.535-.843 1.272-1.543 2.628-1.543 1.528 0 2.318.85 2.544 2.431a15 15 0 0 0-2.236-.173c-4.125 0-6.068 1.867-6.068 4.336s1.943 3.99 4.804 3.99c3.139 0 5.013-2.115 5.781-4.735.798.361 1.348 1.204 1.348 2.47 0 3.387-3.907 5.232-7.22 5.232-4.885 0-8.077-3.207-8.077-8.424 0-6.392 4.223-10.487 9.9-10.487 3.808 0 5.69 1.671 6.97 3.914l2.108-1.475C21.44 2.078 18.331 0 13.663 0 6.227 0 1.168 5.277 1.168 12.934c0 7 4.953 11.066 10.856 11.066 4.878 0 9.809-2.846 9.809-7.716 0-2.545-1.46-4.231-3.569-5.187m-6.33 4.855c-1.077 0-2.026-.512-2.026-1.453 0-1.483 1.822-1.934 3.606-1.934.678 0 1.34.045 1.927.173-.422 1.927-1.671 3.215-3.508 3.214Z\"/></svg>",
  tumblr: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M14.563 24c-5.093 0-7.031-3.756-7.031-6.411V9.747H5.116V6.648c3.63-1.313 4.512-4.596 4.71-6.469C9.84.051 9.941 0 9.999 0h3.517v6.114h4.801v3.633h-4.82v7.47c.016 1.001.375 2.371 2.207 2.371h.09c.631-.02 1.486-.205 1.936-.419l1.156 3.425c-.436.636-2.4 1.374-4.156 1.404h-.178l.011.002z\"/></svg>",
  medium: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M4.21 0A4.201 4.201 0 0 0 0 4.21v15.58A4.201 4.201 0 0 0 4.21 24h15.58A4.201 4.201 0 0 0 24 19.79v-1.093c-.137.013-.278.02-.422.02-2.577 0-4.027-2.146-4.09-4.832a7.592 7.592 0 0 1 .022-.708c.093-1.186.475-2.241 1.105-3.022a3.885 3.885 0 0 1 1.395-1.1c.468-.237 1.127-.367 1.664-.367h.023c.101 0 .202.004.303.01V4.211A4.201 4.201 0 0 0 19.79 0Zm.198 5.583h4.165l3.588 8.435 3.59-8.435h3.864v.146l-.019.004c-.705.16-1.063.397-1.063 1.254h-.003l.003 10.274c.06.676.424.885 1.063 1.03l.02.004v.145h-4.923v-.145l.019-.005c.639-.144.994-.353 1.054-1.03V7.267l-4.745 11.15h-.261L6.15 7.569v9.445c0 .857.358 1.094 1.063 1.253l.02.004v.147H4.405v-.147l.019-.004c.705-.16 1.065-.397 1.065-1.253V6.987c0-.857-.358-1.094-1.064-1.254l-.018-.004zm19.25 3.668c-1.086.023-1.733 1.323-1.813 3.124H24V9.298a1.378 1.378 0 0 0-.342-.047Zm-1.862 3.632c-.1 1.756.86 3.239 2.204 3.634v-3.634z\"/></svg>",
  deviantart: "<svg viewBox=\"0 0 24 24\" fill=\"#05CC47\" style=\"width:100%;height:100%\"><path d=\"M19.207 4.794l.23-.43V0H15.07l-.436.44-2.058 3.925-.646.436H4.58v5.993h4.04l.36.436-4.175 7.98-.24.43V24H8.93l.436-.44 2.07-3.925.644-.436h7.35v-5.993h-4.05l-.36-.438 4.186-7.977z\"/></svg>",
  behance: "<svg viewBox=\"0 0 24 24\" fill=\"#1769FF\" style=\"width:100%;height:100%\"><path d=\"M16.969 16.927a2.561 2.561 0 0 0 1.901.677 2.501 2.501 0 0 0 1.531-.475c.362-.235.636-.584.779-.99h2.585a5.091 5.091 0 0 1-1.9 2.896 5.292 5.292 0 0 1-3.091.88 5.839 5.839 0 0 1-2.284-.433 4.871 4.871 0 0 1-1.723-1.211 5.657 5.657 0 0 1-1.08-1.874 7.057 7.057 0 0 1-.383-2.393c-.005-.8.129-1.595.396-2.349a5.313 5.313 0 0 1 5.088-3.604 4.87 4.87 0 0 1 2.376.563c.661.362 1.231.87 1.668 1.485a6.2 6.2 0 0 1 .943 2.133c.194.821.263 1.666.205 2.508h-7.699c-.063.79.184 1.574.688 2.187ZM6.947 4.084a8.065 8.065 0 0 1 1.928.198 4.29 4.29 0 0 1 1.49.638c.418.303.748.711.958 1.182.241.579.357 1.203.341 1.83a3.506 3.506 0 0 1-.506 1.961 3.726 3.726 0 0 1-1.503 1.287 3.588 3.588 0 0 1 2.027 1.437c.464.747.697 1.615.67 2.494a4.593 4.593 0 0 1-.423 2.032 3.945 3.945 0 0 1-1.163 1.413 5.114 5.114 0 0 1-1.683.807 7.135 7.135 0 0 1-1.928.259H0V4.084h6.947Zm-.235 12.9c.308.004.616-.029.916-.099a2.18 2.18 0 0 0 .766-.332c.228-.158.411-.371.534-.619.142-.317.208-.663.191-1.009a2.08 2.08 0 0 0-.642-1.715 2.618 2.618 0 0 0-1.696-.505h-3.54v4.279h3.471Zm13.635-5.967a2.13 2.13 0 0 0-1.654-.619 2.336 2.336 0 0 0-1.163.259 2.474 2.474 0 0 0-.738.62 2.359 2.359 0 0 0-.396.792c-.074.239-.12.485-.137.734h4.769a3.239 3.239 0 0 0-.679-1.785l-.002-.001Zm-13.813-.648a2.254 2.254 0 0 0 1.423-.433c.399-.355.607-.88.56-1.413a1.916 1.916 0 0 0-.178-.891 1.298 1.298 0 0 0-.495-.533 1.851 1.851 0 0 0-.711-.274 3.966 3.966 0 0 0-.835-.073H3.241v3.631h3.293v-.014ZM21.62 5.122h-5.976v1.527h5.976V5.122Z\"/></svg>",
  dribbble: "<svg viewBox=\"0 0 24 24\" fill=\"#EA4C89\" style=\"width:100%;height:100%\"><path d=\"M12 24C5.385 24 0 18.615 0 12S5.385 0 12 0s12 5.385 12 12-5.385 12-12 12zm10.12-10.358c-.35-.11-3.17-.953-6.384-.438 1.34 3.684 1.887 6.684 1.992 7.308 2.3-1.555 3.936-4.02 4.395-6.87zm-6.115 7.808c-.153-.9-.75-4.032-2.19-7.77l-.066.02c-5.79 2.015-7.86 6.025-8.04 6.4 1.73 1.358 3.92 2.166 6.29 2.166 1.42 0 2.77-.29 4-.814zm-11.62-2.58c.232-.4 3.045-5.055 8.332-6.765.135-.045.27-.084.405-.12-.26-.585-.54-1.167-.832-1.74C7.17 11.775 2.206 11.71 1.756 11.7l-.004.312c0 2.633.998 5.037 2.634 6.855zm-2.42-8.955c.46.008 4.683.026 9.477-1.248-1.698-3.018-3.53-5.558-3.8-5.928-2.868 1.35-5.01 3.99-5.676 7.17zM9.6 2.052c.282.38 2.145 2.914 3.822 6 3.645-1.365 5.19-3.44 5.373-3.702-1.81-1.61-4.19-2.586-6.795-2.586-.825 0-1.63.1-2.4.285zm10.335 3.483c-.218.29-1.935 2.493-5.724 4.04.24.49.47.985.68 1.486.08.18.15.36.22.53 3.41-.43 6.8.26 7.14.33-.02-2.42-.88-4.64-2.31-6.38z\"/></svg>",
  figma: "<svg viewBox=\"0 0 24 24\" fill=\"#F24E1E\" style=\"width:100%;height:100%\"><path d=\"M15.852 8.981h-4.588V0h4.588c2.476 0 4.49 2.014 4.49 4.49s-2.014 4.491-4.49 4.491zM12.735 7.51h3.117c1.665 0 3.019-1.355 3.019-3.019s-1.355-3.019-3.019-3.019h-3.117V7.51zm0 1.471H8.148c-2.476 0-4.49-2.014-4.49-4.49S5.672 0 8.148 0h4.588v8.981zm-4.587-7.51c-1.665 0-3.019 1.355-3.019 3.019s1.354 3.02 3.019 3.02h3.117V1.471H8.148zm4.587 15.019H8.148c-2.476 0-4.49-2.014-4.49-4.49s2.014-4.49 4.49-4.49h4.588v8.98zM8.148 8.981c-1.665 0-3.019 1.355-3.019 3.019s1.355 3.019 3.019 3.019h3.117V8.981H8.148zM8.172 24c-2.489 0-4.515-2.014-4.515-4.49s2.014-4.49 4.49-4.49h4.588v4.441c0 2.503-2.047 4.539-4.563 4.539zm-.024-7.51a3.023 3.023 0 0 0-3.019 3.019c0 1.665 1.365 3.019 3.044 3.019 1.705 0 3.093-1.376 3.093-3.068v-2.97H8.148zm7.704 0h-.098c-2.476 0-4.49-2.014-4.49-4.49s2.014-4.49 4.49-4.49h.098c2.476 0 4.49 2.014 4.49 4.49s-2.014 4.49-4.49 4.49zm-.097-7.509c-1.665 0-3.019 1.355-3.019 3.019s1.355 3.019 3.019 3.019h.098c1.665 0 3.019-1.355 3.019-3.019s-1.355-3.019-3.019-3.019h-.098z\"/></svg>",
  npm: "<svg viewBox=\"0 0 24 24\" fill=\"#CB3837\" style=\"width:100%;height:100%\"><path d=\"M1.763 0C.786 0 0 .786 0 1.763v20.474C0 23.214.786 24 1.763 24h20.474c.977 0 1.763-.786 1.763-1.763V1.763C24 .786 23.214 0 22.237 0zM5.13 5.323l13.837.019-.009 13.836h-3.464l.01-10.382h-3.456L12.04 19.17H5.113z\"/></svg>",
  itchdotio: "<svg viewBox=\"0 0 24 24\" fill=\"#FA5C5C\" style=\"width:100%;height:100%\"><path d=\"M3.13 1.338C2.08 1.96.02 4.328 0 4.95v1.03c0 1.303 1.22 2.45 2.325 2.45 1.33 0 2.436-1.102 2.436-2.41 0 1.308 1.07 2.41 2.4 2.41 1.328 0 2.362-1.102 2.362-2.41 0 1.308 1.137 2.41 2.466 2.41h.024c1.33 0 2.466-1.102 2.466-2.41 0 1.308 1.034 2.41 2.363 2.41 1.33 0 2.4-1.102 2.4-2.41 0 1.308 1.106 2.41 2.435 2.41C22.78 8.43 24 7.282 24 5.98V4.95c-.02-.62-2.082-2.99-3.13-3.612-3.253-.114-5.508-.134-8.87-.133-3.362 0-7.945.053-8.87.133zm6.376 6.477a2.74 2.74 0 0 1-.468.602c-.5.49-1.19.795-1.947.795a2.786 2.786 0 0 1-1.95-.795c-.182-.178-.32-.37-.446-.59-.127.222-.303.412-.486.59a2.788 2.788 0 0 1-1.95.795c-.092 0-.187-.025-.264-.052-.107 1.113-.152 2.176-.168 2.95v.005l-.006 1.167c.02 2.334-.23 7.564 1.03 8.85 1.952.454 5.545.662 9.15.663 3.605 0 7.198-.21 9.15-.664 1.26-1.284 1.01-6.514 1.03-8.848l-.006-1.167v-.004c-.016-.775-.06-1.838-.168-2.95-.077.026-.172.052-.263.052a2.788 2.788 0 0 1-1.95-.795c-.184-.178-.36-.368-.486-.59-.127.22-.265.412-.447.59a2.786 2.786 0 0 1-1.95.794c-.76 0-1.446-.303-1.948-.793a2.74 2.74 0 0 1-.468-.602 2.738 2.738 0 0 1-.463.602 2.787 2.787 0 0 1-1.95.794h-.16a2.787 2.787 0 0 1-1.95-.793 2.738 2.738 0 0 1-.464-.602zm-2.004 2.59v.002c.795.002 1.5 0 2.373.953.687-.072 1.406-.108 2.125-.107.72 0 1.438.035 2.125.107.873-.953 1.578-.95 2.372-.953.376 0 1.876 0 2.92 2.934l1.123 4.028c.832 2.995-.266 3.068-1.636 3.07-2.03-.075-3.156-1.55-3.156-3.025-1.124.184-2.436.276-3.748.277-1.312 0-2.624-.093-3.748-.277 0 1.475-1.125 2.95-3.156 3.026-1.37-.004-2.468-.077-1.636-3.072l1.122-4.027c1.045-2.934 2.545-2.934 2.92-2.934zM12 12.714c-.002.002-2.14 1.964-2.523 2.662l1.4-.056v1.22c0 .056.56.033 1.123.007.562.026 1.124.05 1.124-.008v-1.22l1.4.055C14.138 14.677 12 12.713 12 12.713z\"/></svg>",
  applemusic: "<svg viewBox=\"0 0 24 24\" fill=\"#FA243C\" style=\"width:100%;height:100%\"><path d=\"M23.994 6.124a9.23 9.23 0 00-.24-2.19c-.317-1.31-1.062-2.31-2.18-3.043a5.022 5.022 0 00-1.877-.726 10.496 10.496 0 00-1.564-.15c-.04-.003-.083-.01-.124-.013H5.986c-.152.01-.303.017-.455.026-.747.043-1.49.123-2.193.4-1.336.53-2.3 1.452-2.865 2.78-.192.448-.292.925-.363 1.408-.056.392-.088.785-.1 1.18 0 .032-.007.062-.01.093v12.223c.01.14.017.283.027.424.05.815.154 1.624.497 2.373.65 1.42 1.738 2.353 3.234 2.801.42.127.856.187 1.293.228.555.053 1.11.06 1.667.06h11.03a12.5 12.5 0 001.57-.1c.822-.106 1.596-.35 2.295-.81a5.046 5.046 0 001.88-2.207c.186-.42.293-.87.37-1.324.113-.675.138-1.358.137-2.04-.002-3.8 0-7.595-.003-11.393zm-6.423 3.99v5.712c0 .417-.058.827-.244 1.206-.29.59-.76.962-1.388 1.14-.35.1-.706.157-1.07.173-.95.045-1.773-.6-1.943-1.536a1.88 1.88 0 011.038-2.022c.323-.16.67-.25 1.018-.324.378-.082.758-.153 1.134-.24.274-.063.457-.23.51-.516a.904.904 0 00.02-.193c0-1.815 0-3.63-.002-5.443a.725.725 0 00-.026-.185c-.04-.15-.15-.243-.304-.234-.16.01-.318.035-.475.066-.76.15-1.52.303-2.28.456l-2.325.47-1.374.278c-.016.003-.032.01-.048.013-.277.077-.377.203-.39.49-.002.042 0 .086 0 .13-.002 2.602 0 5.204-.003 7.805 0 .42-.047.836-.215 1.227-.278.64-.77 1.04-1.434 1.233-.35.1-.71.16-1.075.172-.96.036-1.755-.6-1.92-1.544-.14-.812.23-1.685 1.154-2.075.357-.15.73-.232 1.108-.31.287-.06.575-.116.86-.177.383-.083.583-.323.6-.714v-.15c0-2.96 0-5.922.002-8.882 0-.123.013-.25.042-.37.07-.285.273-.448.546-.518.255-.066.515-.112.774-.165.733-.15 1.466-.296 2.2-.444l2.27-.46c.67-.134 1.34-.27 2.01-.403.22-.043.442-.088.663-.106.31-.025.523.17.554.482.008.073.012.148.012.223.002 1.91.002 3.822 0 5.732z\"/></svg>",
  bandcamp: "<svg viewBox=\"0 0 24 24\" fill=\"#408294\" style=\"width:100%;height:100%\"><path d=\"M0 18.75l7.437-13.5H24l-7.438 13.5H0z\"/></svg>",
  vimeo: "<svg viewBox=\"0 0 24 24\" fill=\"#1AB7EA\" style=\"width:100%;height:100%\"><path d=\"M23.9765 6.4168c-.105 2.338-1.739 5.5429-4.894 9.6088-3.2679 4.247-6.0258 6.3699-8.2898 6.3699-1.409 0-2.578-1.294-3.553-3.881l-1.9179-7.1138c-.719-2.584-1.488-3.878-2.312-3.878-.179 0-.806.378-1.8809 1.132l-1.129-1.457a315.06 315.06 0 003.501-3.1279c1.579-1.368 2.765-2.085 3.5539-2.159 1.867-.18 3.016 1.1 3.447 3.838.465 2.953.789 4.789.971 5.5069.5389 2.45 1.1309 3.674 1.7759 3.674.502 0 1.256-.796 2.265-2.385 1.004-1.589 1.54-2.797 1.612-3.628.144-1.371-.395-2.061-1.614-2.061-.574 0-1.167.121-1.777.391 1.186-3.8679 3.434-5.7568 6.7619-5.6368 2.4729.06 3.6279 1.664 3.4929 4.7969z\"/></svg>",
  patreon: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M22.957 7.21c-.004-3.064-2.391-5.576-5.191-6.482-3.478-1.125-8.064-.962-11.384.604C2.357 3.231 1.093 7.391 1.046 11.54c-.039 3.411.302 12.396 5.369 12.46 3.765.047 4.326-4.804 6.068-7.141 1.24-1.662 2.836-2.132 4.801-2.618 3.376-.836 5.678-3.501 5.673-7.031Z\"/></svg>",
  kofi: "<svg viewBox=\"0 0 24 24\" fill=\"#FF6433\" style=\"width:100%;height:100%\"><path d=\"M11.351 2.715c-2.7 0-4.986.025-6.83.26C2.078 3.285 0 5.154 0 8.61c0 3.506.182 6.13 1.585 8.493 1.584 2.701 4.233 4.182 7.662 4.182h.83c4.209 0 6.494-2.234 7.637-4a9.5 9.5 0 0 0 1.091-2.338C21.792 14.688 24 12.22 24 9.208v-.415c0-3.247-2.13-5.507-5.792-5.87-1.558-.156-2.65-.208-6.857-.208m0 1.947c4.208 0 5.09.052 6.571.182 2.624.311 4.13 1.584 4.13 4v.39c0 2.156-1.792 3.844-3.87 3.844h-.935l-.156.649c-.208 1.013-.597 1.818-1.039 2.546-.909 1.428-2.545 3.064-5.922 3.064h-.805c-2.571 0-4.831-.883-6.078-3.195-1.09-2-1.298-4.155-1.298-7.506 0-2.181.857-3.402 3.012-3.714 1.533-.233 3.559-.26 6.39-.26m6.547 2.287c-.416 0-.65.234-.65.546v2.935c0 .311.234.545.65.545 1.324 0 2.051-.754 2.051-2s-.727-2.026-2.052-2.026m-10.39.182c-1.818 0-3.013 1.48-3.013 3.142 0 1.533.858 2.857 1.949 3.897.727.701 1.87 1.429 2.649 1.896a1.47 1.47 0 0 0 1.507 0c.78-.467 1.922-1.195 2.623-1.896 1.117-1.039 1.974-2.364 1.974-3.897 0-1.662-1.247-3.142-3.039-3.142-1.065 0-1.792.545-2.338 1.298-.493-.753-1.246-1.298-2.312-1.298\"/></svg>",
  buymeacoffee: "<svg viewBox=\"0 0 24 24\" fill=\"#FFDD00\" style=\"width:100%;height:100%\"><path d=\"M20.216 6.415l-.132-.666c-.119-.598-.388-1.163-1.001-1.379-.197-.069-.42-.098-.57-.241-.152-.143-.196-.366-.231-.572-.065-.378-.125-.756-.192-1.133-.057-.325-.102-.69-.25-.987-.195-.4-.597-.634-.996-.788a5.723 5.723 0 00-.626-.194c-1-.263-2.05-.36-3.077-.416a25.834 25.834 0 00-3.7.062c-.915.083-1.88.184-2.75.5-.318.116-.646.256-.888.501-.297.302-.393.77-.177 1.146.154.267.415.456.692.58.36.162.737.284 1.123.366 1.075.238 2.189.331 3.287.37 1.218.05 2.437.01 3.65-.118.299-.033.598-.073.896-.119.352-.054.578-.513.474-.834-.124-.383-.457-.531-.834-.473-.466.074-.96.108-1.382.146-1.177.08-2.358.082-3.536.006a22.228 22.228 0 01-1.157-.107c-.086-.01-.18-.025-.258-.036-.243-.036-.484-.08-.724-.13-.111-.027-.111-.185 0-.212h.005c.277-.06.557-.108.838-.147h.002c.131-.009.263-.032.394-.048a25.076 25.076 0 013.426-.12c.674.019 1.347.067 2.017.144l.228.031c.267.04.533.088.798.145.392.085.895.113 1.07.542.055.137.08.288.111.431l.319 1.484a.237.237 0 01-.199.284h-.003c-.037.006-.075.01-.112.015a36.704 36.704 0 01-4.743.295 37.059 37.059 0 01-4.699-.304c-.14-.017-.293-.042-.417-.06-.326-.048-.649-.108-.973-.161-.393-.065-.768-.032-1.123.161-.29.16-.527.404-.675.701-.154.316-.199.66-.267 1-.069.34-.176.707-.135 1.056.087.753.613 1.365 1.37 1.502a39.69 39.69 0 0011.343.376.483.483 0 01.535.53l-.071.697-1.018 9.907c-.041.41-.047.832-.125 1.237-.122.637-.553 1.028-1.182 1.171-.577.131-1.165.2-1.756.205-.656.004-1.31-.025-1.966-.022-.699.004-1.556-.06-2.095-.58-.475-.458-.54-1.174-.605-1.793l-.731-7.013-.322-3.094c-.037-.351-.286-.695-.678-.678-.336.015-.718.3-.678.679l.228 2.185.949 9.112c.147 1.344 1.174 2.068 2.446 2.272.742.12 1.503.144 2.257.156.966.016 1.942.053 2.892-.122 1.408-.258 2.465-1.198 2.616-2.657.34-3.332.683-6.663 1.024-9.995l.215-2.087a.484.484 0 01.39-.426c.402-.078.787-.212 1.074-.518.455-.488.546-1.124.385-1.766zm-1.478.772c-.145.137-.363.201-.578.233-2.416.359-4.866.54-7.308.46-1.748-.06-3.477-.254-5.207-.498-.17-.024-.353-.055-.47-.18-.22-.236-.111-.71-.054-.995.052-.26.152-.609.463-.646.484-.057 1.046.148 1.526.22.577.088 1.156.159 1.737.212 2.48.226 5.002.19 7.472-.14.45-.06.899-.13 1.345-.21.399-.072.84-.206 1.08.206.166.281.188.657.162.974a.544.544 0 01-.169.364zm-6.159 3.9c-.862.37-1.84.788-3.109.788a5.884 5.884 0 01-1.569-.217l.877 9.004c.065.78.717 1.38 1.5 1.38 0 0 1.243.065 1.658.065.447 0 1.786-.065 1.786-.065.783 0 1.434-.6 1.499-1.38l.94-9.95a3.996 3.996 0 00-1.322-.238c-.826 0-1.491.284-2.26.613z\"/></svg>",
  cashapp: "<svg viewBox=\"0 0 24 24\" fill=\"#00C244\" style=\"width:100%;height:100%\"><path d=\"M23.59 3.475a5.1 5.1 0 00-3.05-3.05c-1.31-.42-2.5-.42-4.92-.42H8.36c-2.4 0-3.61 0-4.9.4a5.1 5.1 0 00-3.05 3.06C0 4.765 0 5.965 0 8.365v7.27c0 2.41 0 3.6.4 4.9a5.1 5.1 0 003.05 3.05c1.3.41 2.5.41 4.9.41h7.28c2.41 0 3.61 0 4.9-.4a5.1 5.1 0 003.06-3.06c.41-1.3.41-2.5.41-4.9v-7.25c0-2.41 0-3.61-.41-4.91zm-6.17 4.63l-.93.93a.5.5 0 01-.67.01 5 5 0 00-3.22-1.18c-.97 0-1.94.32-1.94 1.21 0 .9 1.04 1.2 2.24 1.65 2.1.7 3.84 1.58 3.84 3.64 0 2.24-1.74 3.78-4.58 3.95l-.26 1.2a.49.49 0 01-.48.39H9.63l-.09-.01a.5.5 0 01-.38-.59l.28-1.27a6.54 6.54 0 01-2.88-1.57v-.01a.48.48 0 010-.68l1-.97a.49.49 0 01.67 0c.91.86 2.13 1.34 3.39 1.32 1.3 0 2.17-.55 2.17-1.42 0-.87-.88-1.1-2.54-1.72-1.76-.63-3.43-1.52-3.43-3.6 0-2.42 2.01-3.6 4.39-3.71l.25-1.23a.48.48 0 01.48-.38h1.78l.1.01c.26.06.43.31.37.57l-.27 1.37c.9.3 1.75.77 2.48 1.39l.02.02c.19.2.19.5 0 .68z\"/></svg>",
  paypal: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M15.607 4.653H8.941L6.645 19.251H1.82L4.862 0h7.995c3.754 0 6.375 2.294 6.473 5.513-.648-.478-2.105-.86-3.722-.86m6.57 5.546c0 3.41-3.01 6.853-6.958 6.853h-2.493L11.595 24H6.74l1.845-11.538h3.592c4.208 0 7.346-3.634 7.153-6.949a5.24 5.24 0 0 1 2.848 4.686M9.653 5.546h6.408c.907 0 1.942.222 2.363.541-.195 2.741-2.655 5.483-6.441 5.483H8.714Z\"/></svg>",
  venmo: "<svg viewBox=\"0 0 24 24\" fill=\"#008CFF\" style=\"width:100%;height:100%\"><path d=\"M21.772 13.119c-.267 0-.381-.251-.38-.655 0-.533.121-1.575.712-1.575.267 0 .357.243.357.598 0 .533-.13 1.632-.689 1.632Zm.502-3.377c-1.677 0-2.405 1.285-2.405 2.658 0 1.042.421 1.874 1.693 1.874 1.717 0 2.438-1.406 2.438-2.763 0-1.025-.462-1.769-1.726-1.769Zm-3.833 0c-.558 0-.964.17-1.393.477-.154-.275-.462-.477-.932-.477-.542 0-.947.219-1.247.437l-.04-.364H13.54l-.688 4.354h1.506l.479-3.053c.129-.065.323-.154.518-.154.145 0 .267.049.267.267 0 .056-.016.145-.024.218l-.429 2.722h1.498l.478-3.053c.138-.073.324-.154.51-.154.146 0 .268.049.268.267 0 .056-.017.145-.025.218l-.429 2.722h1.499l.461-2.908c.025-.153.049-.388.049-.549 0-.582-.267-.97-1.037-.97Zm-6.871 0c-.575 0-.98.219-1.287.421l-.017-.348H8.962l-.689 4.354H9.78l.478-3.053c.13-.065.324-.154.518-.154.147 0 .268.049.268.242 0 .081-.024.227-.032.299l-.422 2.666h1.499l.462-2.908c.024-.153.049-.388.049-.549 0-.582-.268-.97-1.03-.97Zm-5.631 1.834c.041-.485.413-.824.697-.824.162 0 .299.097.299.291 0 .404-.713.533-.996.533Zm.843-1.834c-1.604 0-2.382 1.39-2.382 2.698 0 1.01.478 1.817 1.814 1.817.527 0 1.07-.113 1.418-.282l.186-1.26c-.494.25-.874.347-1.271.347-.365 0-.64-.194-.64-.687.826-.008 2.252-.347 2.252-1.453 0-.687-.494-1.18-1.377-1.18Zm-4.239.267c.089.186.146.412.146.743 0 .606-.429 1.494-.777 2.06l-.373-2.989L0 9.969l.705 4.2h1.757c.77-1.01 1.718-2.448 1.718-3.554 0-.347-.073-.622-.235-.889l-1.402.283Z\"/></svg>",
  letterboxd: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M8.224 14.352a4.447 4.447 0 0 1-3.775 2.092C1.992 16.444 0 14.454 0 12s1.992-4.444 4.45-4.444c1.592 0 2.988.836 3.774 2.092-.427.682-.673 1.488-.673 2.352s.246 1.67.673 2.352zM15.101 12c0-.864.247-1.67.674-2.352-.786-1.256-2.183-2.092-3.775-2.092s-2.989.836-3.775 2.092c.427.682.674 1.488.674 2.352s-.247 1.67-.674 2.352c.786 1.256 2.183 2.092 3.775 2.092s2.989-.836 3.775-2.092A4.42 4.42 0 0 1 15.1 12zm4.45-4.444a4.447 4.447 0 0 0-3.775 2.092c.427.682.673 1.488.673 2.352s-.246 1.67-.673 2.352a4.447 4.447 0 0 0 3.775 2.092C22.008 16.444 24 14.454 24 12s-1.992-4.444-4.45-4.444z\"/></svg>",
  lastdotfm: "<svg viewBox=\"0 0 24 24\" fill=\"#D51007\" style=\"width:100%;height:100%\"><path d=\"M10.584 17.21l-.88-2.392s-1.43 1.594-3.573 1.594c-1.897 0-3.244-1.649-3.244-4.288 0-3.382 1.704-4.591 3.381-4.591 2.42 0 3.189 1.567 3.849 3.574l.88 2.749c.88 2.666 2.529 4.81 7.285 4.81 3.409 0 5.718-1.044 5.718-3.793 0-2.227-1.265-3.381-3.63-3.931l-1.758-.385c-1.21-.275-1.567-.77-1.567-1.595 0-.934.742-1.484 1.952-1.484 1.32 0 2.034.495 2.144 1.677l2.749-.33c-.22-2.474-1.924-3.492-4.729-3.492-2.474 0-4.893.935-4.893 3.932 0 1.87.907 3.051 3.189 3.601l1.87.44c1.402.33 1.869.907 1.869 1.704 0 1.017-.99 1.43-2.86 1.43-2.776 0-3.93-1.457-4.59-3.464l-.907-2.75c-1.155-3.573-2.997-4.893-6.653-4.893C2.144 5.333 0 7.89 0 12.233c0 4.18 2.144 6.434 5.993 6.434 3.106 0 4.591-1.457 4.591-1.457z\"/></svg>",
  strava: "<svg viewBox=\"0 0 24 24\" fill=\"#FC4C02\" style=\"width:100%;height:100%\"><path d=\"M15.387 17.944l-2.089-4.116h-3.065L15.387 24l5.15-10.172h-3.066m-7.008-5.599l2.836 5.598h4.172L10.463 0l-7 13.828h4.169\"/></svg>",
  goodreads: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M17.346.026c.422-.083.859.037 1.179.325.346.284.55.705.557 1.153-.023.457-.247.88-.612 1.156l-2.182 1.748a.601.601 0 0 0-.255.43.52.52 0 0 0 .11.424 5.886 5.886 0 0 1 .832 6.58c-1.394 2.79-4.503 3.99-7.501 2.927a.792.792 0 0 0-.499-.01c-.224.07-.303.18-.453.383l-.014.02-.941 1.254s-.792.985.457.935c3.027-.119 3.817-.119 5.439-.01 2.641.18 3.806 1.903 3.806 3.275 0 1.623-1.036 3.383-3.809 3.383a117.46 117.46 0 0 0-5.517-.03c-.31.005-.597.013-.835.02-.228.006-.41.011-.52.011-.712 0-1.648-.186-1.66-1.068-.008-.729.624-1.12 1.11-1.172.43-.045.815.007 1.24.064.252.034.518.07.815.088.185.011.366.025.552.038.53.038 1.102.08 1.926.087.427.005.759.01 1.025.015.695.012.941.016 1.28-.015 1.248-.112 1.832-.61 1.832-1.376 0-.805-.584-1.264-1.698-1.414-1.564-.213-2.33-.163-3.72-.074a87.66 87.66 0 0 1-1.669.095c-.608.029-2.449.026-2.682-1.492-.053-.416-.073-1.116.807-2.325l.75-1.003c.36-.49.582-.898.053-1.559 0 0-.39-.468-.52-.638-1.215-1.587-1.512-4.08-.448-6.114 1.577-3.011 5.4-4.26 8.37-2.581.253.143.438.203.655.163.201-.032.27-.167.363-.344.02-.04.042-.082.067-.126.004-.01.241-.465.535-1.028l.734-1.41a1.493 1.493 0 0 1 1.041-.785ZM9.193 13.243c1.854.903 3.912.208 5.254-2.47 1.352-2.699.827-5.11-1.041-6.023C10.918 3.537 8.81 5.831 8.017 7.41c-1.355 2.698-.717 4.886 1.147 5.818Z\"/></svg>",
  notion: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z\"/></svg>",
  stackoverflow: "<svg viewBox=\"0 0 24 24\" fill=\"#F58025\" style=\"width:100%;height:100%\"><path d=\"M15.725 0l-1.72 1.277 6.39 8.588 1.716-1.277L15.725 0zm-3.94 3.418l-1.369 1.644 8.225 6.85 1.369-1.644-8.225-6.85zm-3.15 4.465l-.905 1.94 9.702 4.517.904-1.94-9.701-4.517zm-1.85 4.86l-.44 2.093 10.473 2.201.44-2.092-10.473-2.203zM1.89 15.47V24h19.19v-8.53h-2.133v6.397H4.021v-6.396H1.89zm4.265 2.133v2.13h10.66v-2.13H6.154Z\"/></svg>",
  epicgames: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M3.537 0C2.165 0 1.66.506 1.66 1.879V18.44a4.262 4.262 0 00.02.433c.031.3.037.59.316.92.027.033.311.245.311.245.153.075.258.13.43.2l8.335 3.491c.433.199.614.276.928.27h.002c.314.006.495-.071.928-.27l8.335-3.492c.172-.07.277-.124.43-.2 0 0 .284-.211.311-.243.28-.33.285-.621.316-.92a4.261 4.261 0 00.02-.434V1.879c0-1.373-.506-1.88-1.878-1.88zm13.366 3.11h.68c1.138 0 1.688.553 1.688 1.696v1.88h-1.374v-1.8c0-.369-.17-.54-.523-.54h-.235c-.367 0-.537.17-.537.539v5.81c0 .369.17.54.537.54h.262c.353 0 .523-.171.523-.54V8.619h1.373v2.143c0 1.144-.562 1.71-1.7 1.71h-.694c-1.138 0-1.7-.566-1.7-1.71V4.82c0-1.144.562-1.709 1.7-1.709zm-12.186.08h3.114v1.274H6.117v2.603h1.648v1.275H6.117v2.774h1.74v1.275h-3.14zm3.816 0h2.198c1.138 0 1.7.564 1.7 1.708v2.445c0 1.144-.562 1.71-1.7 1.71h-.799v3.338h-1.4zm4.53 0h1.4v9.201h-1.4zm-3.13 1.235v3.392h.575c.354 0 .523-.171.523-.54V4.965c0-.368-.17-.54-.523-.54zm-3.74 10.147a1.708 1.708 0 01.591.108 1.745 1.745 0 01.49.299l-.452.546a1.247 1.247 0 00-.308-.195.91.91 0 00-.363-.068.658.658 0 00-.28.06.703.703 0 00-.224.163.783.783 0 00-.151.243.799.799 0 00-.056.299v.008a.852.852 0 00.056.31.7.7 0 00.157.245.736.736 0 00.238.16.774.774 0 00.303.058.79.79 0 00.445-.116v-.339h-.548v-.565H7.37v1.255a2.019 2.019 0 01-.524.307 1.789 1.789 0 01-.683.123 1.642 1.642 0 01-.602-.107 1.46 1.46 0 01-.478-.3 1.371 1.371 0 01-.318-.455 1.438 1.438 0 01-.115-.58v-.008a1.426 1.426 0 01.113-.57 1.449 1.449 0 01.312-.46 1.418 1.418 0 01.474-.309 1.58 1.58 0 01.598-.111 1.708 1.708 0 01.045 0zm11.963.008a2.006 2.006 0 01.612.094 1.61 1.61 0 01.507.277l-.386.546a1.562 1.562 0 00-.39-.205 1.178 1.178 0 00-.388-.07.347.347 0 00-.208.052.154.154 0 00-.07.127v.008a.158.158 0 00.022.084.198.198 0 00.076.066.831.831 0 00.147.06c.062.02.14.04.236.061a3.389 3.389 0 01.43.122 1.292 1.292 0 01.328.17.678.678 0 01.207.24.739.739 0 01.071.337v.008a.865.865 0 01-.081.382.82.82 0 01-.229.285 1.032 1.032 0 01-.353.18 1.606 1.606 0 01-.46.061 2.16 2.16 0 01-.71-.116 1.718 1.718 0 01-.593-.346l.43-.514c.277.223.578.335.9.335a.457.457 0 00.236-.05.157.157 0 00.082-.142v-.008a.15.15 0 00-.02-.077.204.204 0 00-.073-.066.753.753 0 00-.143-.062 2.45 2.45 0 00-.233-.062 5.036 5.036 0 01-.413-.113 1.26 1.26 0 01-.331-.16.72.72 0 01-.222-.243.73.73 0 01-.082-.36v-.008a.863.863 0 01.074-.359.794.794 0 01.214-.283 1.007 1.007 0 01.34-.185 1.423 1.423 0 01.448-.066 2.006 2.006 0 01.025 0zm-9.358.025h.742l1.183 2.81h-.825l-.203-.499H8.623l-.198.498h-.81zm2.197.02h.814l.663 1.08.663-1.08h.814v2.79h-.766v-1.602l-.711 1.091h-.016l-.707-1.083v1.593h-.754zm3.469 0h2.235v.658h-1.473v.422h1.334v.61h-1.334v.442h1.493v.658h-2.255zm-5.3.897l-.315.793h.624zm-1.145 5.19h8.014l-4.09 1.348z\"/></svg>",
  osu: "<svg viewBox=\"0 0 24 24\" fill=\"#FF66AA\" style=\"width:100%;height:100%\"><path d=\"M7.698 10.362c-.1855-.2184-.4189-.3905-.7002-.5162-.2813-.1257-.6104-.1885-.9874-.1885s-.7046.0628-.9829.1885-.5088.2978-.6912.5162c-.1827.2185-.3203.4773-.413.7765-.0928.2993-.1391.6194-.1391.9605 0 .3412.0463.6584.1391.9516.0927.2933.2303.5491.413.7675.1824.2185.4129.3891.6912.5116.2783.1226.6059.1841.9829.1841s.7061-.0615.9875-.1841c.2813-.1226.5146-.2931.7002-.5116.1855-.2184.3231-.4742.413-.7675.0897-.2931.1346-.6104.1346-.9516 0-.3411-.0449-.6612-.1346-.9605-.0899-.2992-.2276-.558-.4131-.7765zm-.965 2.8096c-.1467.2484-.3875.3725-.7227.3725-.3291 0-.567-.1241-.7136-.3725-.1467-.2483-.2199-.6059-.2199-1.0727s.0732-.8243.2199-1.0727c.1466-.2482.3844-.3725.7136-.3725.3352 0 .5759.1243.7227.3725.1466.2484.2199.6059.2199 1.0727.0001.4668-.0733.8245-.2199 1.0727zm11.8894-.8303-.0898-4.3896a4.5409 4.5409 0 0 1 .6912-.0539c.2334 0 .4668.0179.7002.0539l-.0898 4.3896c-.2096.0359-.41.0538-.6015.0538a3.4957 3.4957 0 0 1-.6103-.0538zm1.3196 1.4003c0 .2215-.0179.443-.0538.6643a4.2055 4.2055 0 0 1-.6553.0538 4.1414 4.1414 0 0 1-.6642-.0538 4.0882 4.0882 0 0 1-.0539-.6553c0-.2154.018-.4367.0539-.6643a4.0876 4.0876 0 0 1 .6552-.0538c.2155 0 .4368.018.6643.0538.0359.2276.0538.446.0538.6553zm-3.2226-4.0305c.2095 0 .422.018.6373.0539v4.4614c-.1916.0659-.4443.1302-.7585.193-.3141.0629-.6418.0943-.9829.0943-.3052 0-.5985-.024-.8798-.0718-.2813-.0479-.5282-.1495-.7405-.3052-.2125-.1555-.3815-.3829-.5072-.6823-.1257-.2991-.1885-.697-.1885-1.1938V9.765a3.8725 3.8725 0 0 1 .6373-.0539c.2094 0 .4219.018.6373.0539v2.4596c0 .2455.0194.4474.0584.6059.0388.1586.0988.2843.1795.377a.6606.6606 0 0 0 .3007.1974c.1197.0391.2603.0584.4219.0584.2214 0 .407-.0209.5566-.0628V9.765a3.8218 3.8218 0 0 1 .6284-.0539zm-4.3625 2.6841c.0538.1497.0808.3321.0808.5476 0 .2215-.0464.428-.1392.6194-.0928.1916-.2274.3577-.4039.4982-.1766.1407-.3905.2514-.6418.3322-.2514.0808-.5356.1212-.8528.1212a5.2984 5.2984 0 0 1-.395-.0135 3.1226 3.1226 0 0 1-.3456-.0448 4.0482 4.0482 0 0 1-.3277-.0763 3.9336 3.9336 0 0 1-.35-.1166 2.5768 2.5768 0 0 1 .0852-.4893 3.0737 3.0737 0 0 1 .1751-.4802c.1975.0779.3844.1362.561.1751.1765.039.3605.0584.5521.0584.0838 0 .175-.0075.2738-.0225a.9945.9945 0 0 0 .2737-.0808.6467.6467 0 0 0 .2109-.1526c.0569-.0628.0853-.145.0853-.2469 0-.1436-.0434-.2469-.1302-.3097-.0868-.0628-.208-.1181-.3636-.1661l-.5565-.1616c-.3352-.0956-.5969-.2379-.7855-.4263-.1885-.1886-.2827-.4713-.2827-.8484 0-.4547.163-.8108.4892-1.0682.3261-.2573.7705-.386 1.333-.386.2334 0 .4638.0211.6913.0629.2273.0419.4578.1048.6912.1885-.012.1557-.0419.3173-.0897.4847-.048.1676-.1048.3142-.1706.4398a3.58 3.58 0 0 0-.4757-.1571 2.18 2.18 0 0 0-.5477-.0673c-.2034 0-.3621.0314-.4758.0943-.1137.0629-.1705.1631-.1705.3007 0 .1317.0403.2244.1211.2783.0809.0538.1959.1048.3456.1526l.5117.1526c.1675.048.3187.1063.4533.1751.1347.0688.2498.1541.3456.2558.0958.1016.1707.2272.2246.3768zM12 0C5.3726 0 0 5.3726 0 12.0001 0 18.6273 5.3726 24 12 24c6.6275 0 12-5.3727 12-11.9999C24 5.3726 18.6275 0 12 0zm0 22.8c-5.9647 0-10.8-4.8354-10.8-10.7999C1.2 6.0353 6.0353 1.2 12 1.2s10.8 4.8353 10.8 10.8001C22.8 17.9646 17.9647 22.8 12 22.8z\"/></svg>",
  playstation: "<svg viewBox=\"0 0 24 24\" fill=\"#0070D1\" style=\"width:100%;height:100%\"><path d=\"M8.984 2.596v17.547l3.915 1.261V6.688c0-.69.304-1.151.794-.991.636.18.76.814.76 1.505v5.875c2.441 1.193 4.362-.002 4.362-3.152 0-3.237-1.126-4.675-4.438-5.827-1.307-.448-3.728-1.186-5.39-1.502zm4.656 16.241l6.296-2.275c.715-.258.826-.625.246-.818-.586-.192-1.637-.139-2.357.123l-4.205 1.5V14.98l.24-.085s1.201-.42 2.913-.615c1.696-.18 3.785.03 5.437.661 1.848.601 2.04 1.472 1.576 2.072-.465.6-1.622 1.036-1.622 1.036l-8.544 3.107V18.86zM1.807 18.6c-1.9-.545-2.214-1.668-1.352-2.32.801-.586 2.16-1.052 2.16-1.052l5.615-2.013v2.313L4.205 17c-.705.271-.825.632-.239.826.586.195 1.637.15 2.343-.12L8.247 17v2.074c-.12.03-.256.044-.39.073-1.939.331-3.996.196-6.038-.479z\"/></svg>",
  riotgames: "<svg viewBox=\"0 0 24 24\" fill=\"#EB0029\" style=\"width:100%;height:100%\"><path d=\"M13.458.86 0 7.093l3.353 12.761 2.552-.313-.701-8.024.838-.373 1.447 8.202 4.361-.535-.775-8.857.83-.37 1.591 9.025 4.412-.542-.849-9.708.84-.374 1.74 9.87L24 17.318V3.5Zm.316 19.356.222 1.256L24 23.14v-4.18l-10.22 1.256Z\"/></svg>",
  devdotto: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M7.42 10.05c-.18-.16-.46-.23-.84-.23H6l.02 2.44.04 2.45.56-.02c.41 0 .63-.07.83-.26.24-.24.26-.36.26-2.2 0-1.91-.02-1.96-.29-2.18zM0 4.94v14.12h24V4.94H0zM8.56 15.3c-.44.58-1.06.77-2.53.77H4.71V8.53h1.4c1.67 0 2.16.18 2.6.9.27.43.29.6.32 2.57.05 2.23-.02 2.73-.47 3.3zm5.09-5.47h-2.47v1.77h1.52v1.28l-.72.04-.75.03v1.77l1.22.03 1.2.04v1.28h-1.6c-1.53 0-1.6-.01-1.87-.3l-.3-.28v-3.16c0-3.02.01-3.18.25-3.48.23-.31.25-.31 1.88-.31h1.64v1.3zm4.68 5.45c-.17.43-.64.79-1 .79-.18 0-.45-.15-.67-.39-.32-.32-.45-.63-.82-2.08l-.9-3.39-.45-1.67h.76c.4 0 .75.02.75.05 0 .06 1.16 4.54 1.26 4.83.04.15.32-.7.73-2.3l.66-2.52.74-.04c.4-.02.73 0 .73.04 0 .14-1.67 6.38-1.8 6.68z\"/></svg>",
  hashnode: "<svg viewBox=\"0 0 24 24\" fill=\"#2962FF\" style=\"width:100%;height:100%\"><path d=\"M22.351 8.019l-6.37-6.37a5.63 5.63 0 0 0-7.962 0l-6.37 6.37a5.63 5.63 0 0 0 0 7.962l6.37 6.37a5.63 5.63 0 0 0 7.962 0l6.37-6.37a5.63 5.63 0 0 0 0-7.962zM12 15.953a3.953 3.953 0 1 1 0-7.906 3.953 3.953 0 0 1 0 7.906z\"/></svg>",
  tidal: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M12.012 3.992L8.008 7.996 4.004 3.992 0 7.996 4.004 12l4.004-4.004L12.012 12l-4.004 4.004 4.004 4.004 4.004-4.004L12.012 12l4.004-4.004-4.004-4.004zM16.042 7.996l3.979-3.979L24 7.996l-3.979 3.979z\"/></svg>",
  linkedin: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433c-1.144 0-2.063-.926-2.063-2.065 0-1.138.92-2.063 2.063-2.063 1.14 0 2.064.925 2.064 2.063 0 1.139-.925 2.065-2.064 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z\"/></svg>",
  codepen: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M18.144 13.067v-2.134L16.55 12zm1.276 1.194a.628.628 0 01-.006.083l-.005.028-.011.053-.01.031c-.005.016-.01.031-.017.047l-.014.03a.78.78 0 01-.021.043l-.019.03a.57.57 0 01-.08.1l-.026.025a.602.602 0 01-.036.03l-.029.022-.01.008-6.782 4.522a.637.637 0 01-.708 0L4.864 14.79l-.01-.008a.599.599 0 01-.065-.052l-.026-.025-.032-.034-.021-.028a.588.588 0 01-.067-.11l-.014-.031a.644.644 0 01-.017-.047l-.01-.03c-.004-.018-.008-.036-.01-.054l-.006-.028a.628.628 0 01-.006-.083V9.739c0-.028.002-.055.006-.083l.005-.027.011-.054.01-.03a.574.574 0 01.12-.217l.031-.034.026-.025a.62.62 0 01.065-.052l.01-.008 6.782-4.521a.638.638 0 01.708 0l6.782 4.521.01.008.03.022.035.03c.01.008.017.016.026.025a.545.545 0 01.08.1l.019.03a.633.633 0 01.021.043l.014.03c.007.016.012.032.017.047l.01.031c.004.018.008.036.01.054l.006.027a.619.619 0 01.006.083zM12 0C5.373 0 0 5.372 0 12 0 18.627 5.373 24 12 24c6.628 0 12-5.372 12-12 0-6.627-5.372-12-12-12m0 10.492L9.745 12 12 13.51 14.255 12zm.638 4.124v2.975l4.996-3.33-2.232-1.493zm-6.272-.356l4.996 3.33v-2.974l-2.764-1.849zm11.268-4.52l-4.996-3.33v2.974l2.764 1.85zm-6.272-.356V6.41L6.366 9.74l2.232 1.493zm-5.506 1.549v2.134L7.45 12Z\"/></svg>",
  hackernews: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M0 24V0h24v24H0zM6.951 5.896l4.112 7.708v5.064h1.583v-4.972l4.148-7.799h-1.749l-2.457 4.875c-.372.745-.688 1.434-.688 1.434s-.297-.708-.651-1.434L8.831 5.896h-1.88z\"/></svg>",
  xbox: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M4.102 21.033C6.211 22.881 8.977 24 12 24c3.026 0 5.789-1.119 7.902-2.967 1.877-1.912-4.316-8.709-7.902-11.417-3.582 2.708-9.779 9.505-7.898 11.417zm11.16-14.406c2.5 2.961 7.484 10.313 6.076 12.912C23.002 17.48 24 14.861 24 12.004c0-3.34-1.365-6.362-3.57-8.536 0 0-.027-.022-.082-.042-.063-.022-.152-.045-.281-.045-.592 0-1.985.434-4.805 3.246zM3.654 3.426c-.057.02-.082.041-.086.042C1.365 5.642 0 8.664 0 12.004c0 2.854.998 5.473 2.661 7.533-1.401-2.605 3.579-9.951 6.08-12.91-2.82-2.813-4.216-3.245-4.806-3.245-.131 0-.223.021-.281.046v-.002zM12 3.551S9.055 1.828 6.755 1.746c-.903-.033-1.454.295-1.521.339C7.379.646 9.659 0 11.984 0H12c2.334 0 4.605.646 6.766 2.085-.068-.046-.615-.372-1.52-.339C14.946 1.828 12 3.545 12 3.545v.006z\"/></svg>",
  nintendo: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M14.176 24h3.674c3.376 0 6.15-2.774 6.15-6.15V6.15C24 2.775 21.226 0 17.85 0H14.1c-.074 0-.15.074-.15.15v23.7c-.001.076.075.15.226.15zm4.574-13.199c1.351 0 2.399 1.125 2.399 2.398 0 1.352-1.125 2.4-2.399 2.4-1.35 0-2.4-1.049-2.4-2.4-.075-1.349 1.05-2.398 2.4-2.398zM11.4 0H6.15C2.775 0 0 2.775 0 6.15v11.7C0 21.226 2.775 24 6.15 24h5.25c.074 0 .15-.074.15-.149V.15c.001-.076-.075-.15-.15-.15zM9.676 22.051H6.15c-2.326 0-4.201-1.875-4.201-4.201V6.15c0-2.326 1.875-4.201 4.201-4.201H9.6l.076 20.102zM3.75 7.199c0 1.275.975 2.25 2.25 2.25s2.25-.975 2.25-2.25c0-1.273-.975-2.25-2.25-2.25s-2.25.977-2.25 2.25z\"/></svg>",
  minecraft: "<svg viewBox=\"0 0 24 24\" fill=\"#e8e8f0\" style=\"width:100%;height:100%\"><path d=\"M23.7397 10.0058l-2.4424.0023-.076.1198-.03-.1175h-2.4586l-.0599.136-.023-.136-2.4793.0023-.0438.1613-.0161-.1613-2.5023.0023-.023.265-.007-.265-2.5184.0046-.0092.242-.0254-.242-2.4954.0023-.016.1567-.0439-.1567H7.2673l-.0968.6705-.0553-.1382-.0254-.0024-.2096-.53-1.189.0024-.023.129-.0622-.129H4.431l-.03.1198-.0691-.1198-1.1659.0023-.136.523h-.3156l-.06.2282-.5506-.7512-1.1337.0023L0 13.0403l1.03.954h1.1244l.1774-.6706.0876.0968h.2995l.5.5737h1.1544l.023-.1082.0807.1082h1.1636l.0207-.1175.0737.1175h1.1751l.09-.629.3018.629h1.1889l.0138-.1451.0507.1451H11.03l.0093-.228.0276.228h2.4954l.023-.2511.0093.2511h1.2235l.0392-.175.0115.175h1.2097l.0506-.152.0139.152h1.1958l.0622-.1336.0185.1336h1.1843l.0714-.122.0208.122h1.175l.6798-.9677-.0323-.1544h.3756l.5346-.7396.4562 1.8594h1.152L24 13.0334l-.0184-.0737-.0738-.2535-.069-.2327s-.219-.712-.2466-.8065c-.0346-.1152-.0714-.2327-.1037-.3456l-.0046-.0184.4838-.583zm-2.325.1682h2.2005l.1567.493h-.6383l.0046.0162c.0254.1083.0554.2189.0853.3295.03.1129.0645.2258.0968.3433.0345.1152.069.235.106.3525.0368.1199.0737.2374.1083.3572.023.0737.0438.1451.0668.2189.023.0737.046.1497.0691.2235l.0692.228c.023.0761.0437.1522.0667.2282h-.9976l-.6268-2.2973h-.6405zm-.3548.0023l.1222.493h-1.295l.1175.56h1.3134l.136.553h-1.3342l.2466 1.182-.9954.0023-.5093-2.788zm-2.553.0023l.4816 2.788h-.9954l-.129-.8986h-.3733l.1221.8986h-.9954l-.3064-2.7857zm-2.5484.0023l.1037 1.0322h-.3272l.03.3111h.3272l.1451 1.4424h-.993l-.09-1.1751-.3686-.0092.076 1.1843h-.993l-.1037-2.7834zm-2.546.0023l.0138.493h-1.272l-.0299 1.719h1.3503l.016.5737h-2.364l.0945-2.7834zm-2.5438.0023l-.0208.493H9.56l-.0415.5692 1.3042.0023-.023.5369-1.3296.0023-.0437.6014 1.3456.0045-.0253.5738H8.387l.2926-2.7811zm-2.5392.0023l-.3226 2.781h-.9908l.1245-.8847-.3273-.0092.083-.5737-.3594-.007-.235 1.477H5.311l.5184-2.7811h.917l-.0806.5138.3157.0092-.076.5369.3548.0046L7.41 10.19zm-5.0346.0046h.9171l-.6475 2.7788h-.9884l.2972-1.1797H2.516l-.1543.5737h-.6406l.159-.5737h-.3595l-.3502 1.1797h-.97l.8917-2.7765h.8986l-.1475.5046.3134.0115L2 11.257h.6959l.1451-.5391h.318zm2.182.0046l-.546 2.7811h-.9885l.6175-2.7788zm12.1683.4217l.0391.3248-.341-.0023-.0437-.3202h-.4217l.0438.3525h.387l.0185.129h-.1936l.0715.5461h.2327l-.0184-.1843.3456-.0023.03.1866h.2373l-.083-.5414h-.1935l-.0162-.1314.3963-.0023-.0553-.3548zm-2.9286.0553l.0369.5737h.364l-.0438-.5737zm-1.1958 1.0046l.0184.5484-1.2166-.0023.0115-.4102h1.1774Z\"/></svg>",
};
const BRAND_HOSTS = {
  "discord.com": "discord",
  "discord.gg": "discord",
  "discordapp.com": "discord",
  "github.com": "github",
  "gitlab.com": "gitlab",
  "youtube.com": "youtube",
  "youtu.be": "youtube",
  "youtube-nocookie.com": "youtube",
  "x.com": "x",
  "twitter.com": "x",
  "instagram.com": "instagram",
  "tiktok.com": "tiktok",
  "spotify.com": "spotify",
  "spotify.link": "spotify",
  "twitch.tv": "twitch",
  "reddit.com": "reddit",
  "redd.it": "reddit",
  "steamcommunity.com": "steam",
  "steampowered.com": "steam",
  "facebook.com": "facebook",
  "fb.com": "facebook",
  "snapchat.com": "snapchat",
  "telegram.org": "telegram",
  "t.me": "telegram",
  "telegram.me": "telegram",
  "whatsapp.com": "whatsapp",
  "wa.me": "whatsapp",
  "pinterest.com": "pinterest",
  "pin.it": "pinterest",
  "soundcloud.com": "soundcloud",
  "kick.com": "kick",
  "roblox.com": "roblox",
  "mastodon.social": "mastodon",
  "mastodon.online": "mastodon",
  "bsky.app": "bluesky",
  "threads.net": "threads",
  "threads.com": "threads",
  "tumblr.com": "tumblr",
  "medium.com": "medium",
  "deviantart.com": "deviantart",
  "behance.net": "behance",
  "dribbble.com": "dribbble",
  "figma.com": "figma",
  "npmjs.com": "npm",
  "itch.io": "itchdotio",
  "music.apple.com": "applemusic",
  "itunes.apple.com": "applemusic",
  "bandcamp.com": "bandcamp",
  "vimeo.com": "vimeo",
  "patreon.com": "patreon",
  "ko-fi.com": "kofi",
  "buymeacoffee.com": "buymeacoffee",
  "cash.app": "cashapp",
  "paypal.com": "paypal",
  "paypal.me": "paypal",
  "venmo.com": "venmo",
  "letterboxd.com": "letterboxd",
  "last.fm": "lastdotfm",
  "strava.com": "strava",
  "goodreads.com": "goodreads",
  "notion.so": "notion",
  "notion.site": "notion",
  "stackoverflow.com": "stackoverflow",
  "epicgames.com": "epicgames",
  "osu.ppy.sh": "osu",
  "playstation.com": "playstation",
  "riotgames.com": "riotgames",
  "dev.to": "devdotto",
  "hashnode.com": "hashnode",
  "tidal.com": "tidal",
  "linkedin.com": "linkedin",
  "codepen.io": "codepen",
  "news.ycombinator.com": "hackernews",
  "xbox.com": "xbox",
  "nintendo.com": "nintendo",
  "minecraft.net": "minecraft",
};

function brandKeyFromUrl(url) {
  if (!url) return null;
  let host = '';
  try {
    const raw = String(url).trim();
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'https://' + raw).hostname.replace(/^www\./i, '').toLowerCase();
  } catch { return null; }
  if (BRAND_HOSTS[host]) return BRAND_HOSTS[host];
  for (const k in BRAND_HOSTS) if (host.endsWith('.' + k)) return BRAND_HOSTS[k];
  return null;
}
function getFavicon(url) {
  const key = brandKeyFromUrl(url);
  return key ? BRAND_ICONS[key] : null;
}

/* ═════════ WIDGET STYLE ENGINE ═════════ */
function buildWidgetClasses(st) {
  const cls = [];
  if (st.animation && st.animation !== 'none') cls.push('w-anim-' + st.animation);
  if (st.hover && st.hover !== 'none') cls.push('w-hover-' + st.hover);
  if (st.textEffect === 'gradient') cls.push('w-text-gradient');
  else if (st.textEffect === 'neon') cls.push('w-text-neon');
  else if (st.textEffect === 'glitch') cls.push('w-text-glitch');
  else if (st.textEffect === 'shimmer') cls.push('w-text-shimmer');
  if (st.transparent === true) cls.push('w-clear');
  if (st.border && (st.border.style === 'none' || !(st.border.width > 0))) cls.push('w-noborder');
  const bgType = (st.bg || {}).type;
  if (st.transparent !== true && (bgType === 'none' || bgType === 'clear')) cls.push('w-nobg');
  if (['color', 'gradient', 'image', 'flowing'].includes(bgType)) cls.push('w-bg');
  if (st.hideMobile) cls.push('w-hide-mobile');
  if (st.customClass) cls.push(...st.customClass.split(/\s+/).filter(Boolean));
  return cls.join(' ');
}

const BLEND_MODES = ['normal', 'multiply', 'screen', 'overlay', 'soft-light', 'hard-light', 'luminosity', 'difference', 'exclusion', 'hue', 'color'];
function buildWidgetStyleString(w) {
  const st = w.style || {};
  const bg = st.bg || {}, b = st.border || {}, sh = st.shadow || {}, ty = st.typography || {};
  /* a clear widget has no box at all: no background, no border, no padding, no shadow */
  const clear = st.transparent === true || bg.type === 'clear';
  const css = [];
  if (clear) css.push(`background:transparent`);
  else if (bg.type === 'color' && bg.value) css.push(`background:${bg.value}`);
  else if (bg.type === 'gradient' && bg.value) css.push(`background:${bg.value}`);
  else if (bg.type === 'image' && bg.value) css.push(`background:url('${bg.value}') center/cover`);
  else if (bg.type === 'flowing') {
    css.push(`background:linear-gradient(135deg,rgba(255,255,255,0.15),transparent,rgba(255,255,255,0.15))`);
    css.push(`background-size:300% 300%`);
  } else if (bg.type === 'none' || bg.type === 'glass') {
    /* the bare look is the default: a block draws no box unless it asked for one.
       glass stays available in the style panel, but it is no longer the default. */
    css.push(`background:transparent`);
  } else {
    css.push(`background:transparent`);
  }
  css.push(`opacity:${bg.opacity ?? 1}`);
  css.push(`border-radius:${clear ? 0 : (b.radius ?? 14)}px`);
  /* the old default ring (1px solid rgba(255,255,255,.15)) is bare now, like the
     rest of the bare look; any other border the owner picks still draws */
  const legacyRing = b.style === 'solid' && Number(b.width) === 1 && /rgba\(255,\s*255,\s*255,\s*0?\.15\)/.test(String(b.color || ''));
  if (!clear && !legacyRing && b.style && b.style !== 'none' && b.width > 0) css.push(`border:${b.width}px ${b.style} ${b.color}`);
  css.push(`padding:${clear ? 0 : (st.padding ?? 0)}px`);
  css.push(`z-index:${st.zIndex ?? 1}`);
  if (clear) { /* no drop shadow on a clear block */ }
  else if (sh.type === 'soft') css.push(`box-shadow:0 8px 24px rgba(0,0,0,0.35)`);
  else if (sh.type === 'hard') css.push(`box-shadow:4px 4px 0 rgba(0,0,0,0.6)`);
  else if (sh.type === 'glow') css.push(`box-shadow:0 0 ${sh.blur}px ${sh.color}`);
  else if (sh.type === 'custom') css.push(`box-shadow:${sh.x}px ${sh.y}px ${sh.blur}px ${sh.color}`);
  if (st.blend && st.blend !== 'normal' && BLEND_MODES.includes(st.blend)) css.push(`mix-blend-mode:${st.blend}`);
  if (ty.family && ty.family !== 'inherit') css.push(`font-family:'${ty.family}',sans-serif`);
  if (ty.size) css.push(`font-size:${ty.size}px`);
  if (ty.weight) css.push(`font-weight:${ty.weight}`);
  if (ty.spacing !== undefined) css.push(`letter-spacing:${ty.spacing}px`);
  if (ty.lineHeight) css.push(`line-height:${ty.lineHeight}`);
  if (ty.align) css.push(`text-align:${ty.align}`);
  if (ty.color && ty.color !== 'inherit') css.push(`color:${ty.color}`);
  return css.join(';');
}

function wrapStyled(widget, inner, ctx) {
  const st = widget.style || {};
  const classes = ['chroma-widget', buildWidgetClasses(st)].filter(Boolean).join(' ');
  /* stack mode publishes blocks as a botghost-style column: same order, full width */
  const base = ctx && ctx.stack
    ? `position:relative;left:auto;top:auto;width:100%;height:auto;min-height:${Math.max(38, Math.round((Number(widget.h) || 12) * 6))}px;transform:none;`
    : `position:absolute;left:${widget.x}%;top:${widget.y}%;width:${widget.w}%;height:${widget.h}%;transform:rotate(${widget.rotation || 0}deg);`;
  const styleStr = buildWidgetStyleString(widget);
  const customCSS = st.customCSS ? `<style>${st.customCSS}</style>` : '';
  const childrenHTML = (widget.children && widget.children.length)
    ? widget.children.map(c => renderWidget(c, ctx)).join('')
    : '';
  return `${customCSS}<div class="${classes}" style="${base}${styleStr}">${inner}${childrenHTML}</div>`;
}

/* ═════════ GLOBAL CSS ═════════ */
const GLOBAL_WIDGET_CSS = `<style>
  .chroma-widget { position: absolute; overflow: hidden; }
  .pc-fit { transform-origin:top left; }
  /* free-canvas cards size to their block. a short block drops the slots that
     would only be unreadable tiny, then the fit script scales the remainder. */
  [data-card-fit] { container-type:size; }
  .pc-free .pc-part { margin-bottom:1.6cqh !important; }
  .pc-free .pc-name { margin-bottom:.7cqh !important; }
  .pc-free .pc-stats { margin-top:2cqh !important; }
  .pc-free .pc-stat { min-width:0; padding:1.5cqh 3.2cqw; gap:.6cqh; }
  .pc-free .pc-stat b { font-size:clamp(9px,4.4cqh,14px); }
  .pc-free .pc-stat span { font-size:clamp(4.5px,1.7cqh,8px); letter-spacing:.1em; }
  .pc-follow { font:800 11px/1 'Inter',system-ui,sans-serif; letter-spacing:.1em; text-transform:uppercase; color:rgba(255,255,255,.9); background:rgba(255,255,255,.08); border:1px solid rgba(255,255,255,.2); border-radius:999px; padding:7px 16px; cursor:pointer; transition:background .18s,color .18s,translate .18s; }
  .pc-follow:hover { background:rgba(255,255,255,.16); translate:0 -1px; }
  .pc-follow.on { background:rgba(255,255,255,.92); color:#08080a; border-color:transparent; }
  .pc-free .pc-follow { font-size:clamp(9px,4cqh,12px); padding:1.4cqh 4.5cqw; }
  @container (max-height:340px) {
    .pc-free .pc-loc, .pc-free .pc-soc-row { display:none !important; }
  }
  @container (max-height:210px) {
    .pc-free .pc-tag { display:none !important; }
  }
  .w-anim-float { animation: wFloat 4s ease-in-out infinite; }
  .w-anim-pulse { animation: wPulse 2.4s ease-in-out infinite; }
  .w-anim-shimmer { animation: wShimmer 4s linear infinite; background-size:300% 300% !important; }
  .w-anim-wobble { animation: wWobble 3s ease-in-out infinite; }
  .w-anim-glitch { animation: wGlitch 2.5s steps(2,end) infinite; }
  @keyframes wFloat { 0%,100% { translate:0 0; } 50% { translate:0 -6px; } }
  @keyframes wPulse { 0%,100% { opacity:1; } 50% { opacity:0.75; } }
  @keyframes wShimmer { 0% { background-position:0% 50%; } 100% { background-position:300% 50%; } }
  @keyframes wWobble { 0%,100% { transform:rotate(-1deg); } 50% { transform:rotate(1deg); } }
  @keyframes wGlitch { 0%,100% { transform:translate(0); } 20% { transform:translate(-1px,1px); } 40% { transform:translate(1px,-1px); } 60% { transform:translate(-1px,-1px); } 80% { transform:translate(1px,1px); } }
  .w-hover-lift:hover { translate:0 -4px; transition:translate 0.25s ease; }
  .w-hover-scale:hover { scale:1.03; transition:scale 0.25s ease; }
  .w-hover-glow:hover { box-shadow:0 0 32px rgba(255,255,255,0.5) !important; transition:box-shadow 0.25s ease; }
  .w-hover-tilt:hover { transform:perspective(800px) rotateX(4deg) rotateY(-4deg); transition:transform 0.3s ease; }
  .w-text-gradient { background:linear-gradient(90deg,#fff,#aaa,#fff); background-size:200% auto; -webkit-background-clip:text; -webkit-text-fill-color:transparent; background-clip:text; animation:wShimmer 4s linear infinite; }
  .w-text-neon { text-shadow:0 0 8px currentColor,0 0 20px currentColor; }
  .w-text-glitch { animation:wGlitch 2.5s steps(2,end) infinite; }
  .w-text-shimmer { background:linear-gradient(90deg,transparent,rgba(255,255,255,0.6),transparent); background-size:200% auto; -webkit-background-clip:text; background-clip:text; -webkit-text-fill-color:transparent; animation:wShimmer 3s linear infinite; }
  @media (max-width:640px) { .w-hide-mobile { display:none !important; } }
  /* fully transparent block — nothing drawn behind the content, inner tiles go too */
  .chroma-widget.w-clear { background:transparent !important; border:0 !important; box-shadow:none !important; border-radius:0 !important; padding:0 !important; -webkit-backdrop-filter:none !important; backdrop-filter:none !important; }
  .chroma-widget.w-clear .link-inner,
  .chroma-widget.w-clear .link-inner:hover,
  .chroma-widget.w-clear .link-inner-avatar,
  .chroma-widget.w-clear .link-inner-arrow,
  .chroma-widget.w-clear .w-row,
  .chroma-widget.w-clear .w-row-link,
  .chroma-widget.w-clear .w-social,
  .chroma-widget.w-clear .w-pill,
  .chroma-widget.w-clear .w-linkbtn,
  .chroma-widget.w-clear .w-linkbtn:hover,
  .chroma-widget.w-clear .w-faq-item { background:transparent !important; border-color:transparent !important; box-shadow:none !important; }

  .link-inner { container-type:size; display:flex; align-items:center; gap:clamp(7px,2.4vw,12px); width:100%; height:100%; padding:clamp(5px,1.5vw,10px) clamp(8px,2.8vw,14px); background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.1); border-radius:12px; text-decoration:none; color:#fff; font-family:inherit; transition:translate .2s ease, background 0.2s ease; box-sizing:border-box; cursor:pointer; overflow:hidden; }
  .link-inner:hover { translate:3px 0; background:rgba(255,255,255,0.12); }
  .link-inner-avatar { width:clamp(20px,64cqh,40px); height:clamp(20px,64cqh,40px); border-radius:10px; background:rgba(255,255,255,0.08); display:flex; align-items:center; justify-content:center; flex-shrink:0; overflow:hidden; }
  .link-inner-avatar img { width:100%; height:100%; object-fit:contain; }
  .link-inner-avatar svg { width:60%; height:60%; }
  .link-inner-body { flex:1; min-width:0; }
  .link-inner-name { font-size:clamp(9px,32cqh,14px); font-weight:700; line-height:1.2; color:#fff; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .link-inner-domain { font-size:clamp(7px,21cqh,11px); color:rgba(255,255,255,0.55); line-height:1.2; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .link-inner-arrow { width:24px; height:24px; border-radius:7px; background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.1); display:flex; align-items:center; justify-content:center; flex-shrink:0; color:rgba(255,255,255,0.5); transition:all 0.2s ease; }
  .link-inner:hover .link-inner-arrow { background:rgba(255,255,255,0.16); color:#fff; }
  .link-inner-arrow svg { width:12px; height:12px; }

  /* audio-lyric widget */
  .al-wrap { display:flex; flex-direction:column; width:100%; height:100%; box-sizing:border-box; gap:10px; padding:2px; }
  .al-top { display:flex; align-items:center; gap:12px; }
  .al-art { width:52px; height:52px; border-radius:12px; object-fit:cover; flex-shrink:0; background:rgba(255,255,255,0.06); }
  .al-art-fallback { display:flex; align-items:center; justify-content:center; font-size:1.4rem; }
  .al-info { flex:1; min-width:0; }
  .al-track { font-size:.88rem; font-weight:700; color:#fff; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .al-artist { font-size:.72rem; color:rgba(255,255,255,0.55); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .al-play { width:38px; height:38px; border-radius:50%; background:rgba(255,255,255,0.1); border:1px solid rgba(255,255,255,0.15); color:#fff; cursor:pointer; font-size:0.9rem; flex-shrink:0; display:flex; align-items:center; justify-content:center; }
  .al-play:hover { background:#fff; color:#000; }
  .al-progress { height:3px; background:rgba(255,255,255,0.1); border-radius:2px; overflow:hidden; }
  .al-fill { height:100%; width:0; background:#fff; border-radius:2px; transition:width 0.1s linear; }
  .al-lyrics { flex:1; overflow-y:auto; display:flex; flex-direction:column; gap:6px; padding:4px 0; font-size:.85rem; line-height:1.4; text-align:center; }
  .al-lyric-line { color:rgba(255,255,255,0.4); transition:all 0.2s ease; padding:2px 0; }
  .al-lyric-line.active { color:#fff; font-weight:700; font-size:.95rem; text-shadow:0 0 12px rgba(255,255,255,0.5); }
  .al-loading { color:rgba(255,255,255,0.3); font-style:italic; }

  /* badge showcase */
  .bs-wrap { display:flex; flex-wrap:wrap; gap:14px; align-items:center; justify-content:center; width:100%; height:100%; padding:8px; }
  .bs-badge { position:relative; display:flex; flex-direction:column; align-items:center; gap:4px; }
  .bs-badge svg { transition:scale 0.2s ease; }
  .bs-badge:hover svg { scale:1.12; }
  .bs-badge span { font-size:0.58rem; color:rgba(255,255,255,0.55); text-transform:uppercase; letter-spacing:0.08em; }

  /* badges answer a click: name + what the badge means */
  .badge-ic { cursor:pointer; transition:scale .18s ease; }
  .badge-ic:hover { scale:1.12; }
  .badge-ic:focus-visible { outline:1px solid rgba(255,255,255,.5); outline-offset:2px; border-radius:4px; }
  /* no box, no fill — the tip is just its text, in the small mono face. The font
     is set here, so it still applies when the page runs a custom font. */
  .badge-tip { position:fixed; z-index:10000; pointer-events:none; display:none; transform:translate(-50%,-100%); background:transparent; border:0; border-radius:0; padding:0; box-shadow:none; backdrop-filter:none; -webkit-backdrop-filter:none; text-align:center; max-width:220px; font-family:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; }
  .badge-tip.on { display:block; }
  .badge-tip b { display:block; font:700 10px/1.35 'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; color:#fff; letter-spacing:.12em; text-transform:uppercase; text-shadow:0 1px 6px rgba(0,0,0,.9); }
  .badge-tip span { display:block; margin-top:3px; font:500 9.5px/1.45 'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; color:rgba(255,255,255,.7); text-shadow:0 1px 6px rgba(0,0,0,.9); }

  /* level widget */
  .lv-wrap { display:flex; flex-direction:column; align-items:center; justify-content:center; width:100%; height:100%; gap:8px; padding:6px; }
  .lv-num { font-family:'JetBrains Mono',monospace; font-size:2rem; font-weight:800; color:#fff; text-shadow:0 0 20px rgba(255,255,255,0.3); line-height:1; }
  .lv-label { font-size:0.68rem; color:rgba(255,255,255,0.55); text-transform:uppercase; letter-spacing:0.15em; font-family:'JetBrains Mono',monospace; }
  .lv-bar { width:100%; height:6px; background:rgba(255,255,255,0.08); border-radius:3px; overflow:hidden; }
  .lv-fill { height:100%; background:linear-gradient(90deg,#fff,#8a8a92); border-radius:3px; transition:width 0.6s ease; }
  .lv-xp { font-size:0.62rem; color:rgba(255,255,255,0.4); font-family:'JetBrains Mono',monospace; }

  /* ═══ shared pieces used by the newer widgets ═══ */
  .w-ph { display:flex;align-items:center;justify-content:center;width:100%;height:100%;font-size:clamp(9px,2vw,11px);line-height:1.5;opacity:.45;border:1px dashed rgba(255,255,255,.2);border-radius:10px;padding:8px;text-align:center;box-sizing:border-box; }
  .w-scroll { overflow:auto; scrollbar-width:thin; scrollbar-color:rgba(255,255,255,.2) transparent; }
  .w-scroll::-webkit-scrollbar { width:4px; }
  .w-scroll::-webkit-scrollbar-thumb { background:rgba(255,255,255,.18); border-radius:2px; }
  .w-btn { transition:translate .18s ease, filter .18s ease; white-space:nowrap; flex:0 0 auto; max-width:100%; }
  .w-btn:hover { translate:0 -2px; filter:brightness(1.04); }
  .w-faq-item { border:1px solid rgba(255,255,255,.1); border-radius:10px; background:rgba(255,255,255,.04); padding:8px 11px; flex-shrink:0; }
  .w-faq-item summary { cursor:pointer; font-weight:650; font-size:clamp(10px,2.3vw,13px); color:#fff; list-style:none; display:flex; justify-content:space-between; align-items:center; gap:8px; }
  .w-faq-item summary::-webkit-details-marker { display:none; }
  .w-faq-item summary::after { content:'+'; color:rgba(255,255,255,.45); font-weight:700; }
  .w-faq-item[open] summary::after { content:'-'; }
  .w-faq-a { font-size:clamp(9px,2vw,12px); color:rgba(255,255,255,.6); line-height:1.55; margin-top:6px; }
  .w-tl { position:relative; display:flex; gap:10px; padding:0 0 14px 16px; border-left:1.5px solid rgba(255,255,255,.16); }
  .w-tl:last-child { padding-bottom:0; }
  .w-tl-dot { position:absolute; left:-5px; top:3px; width:8px; height:8px; border-radius:50%; background:#fff; box-shadow:0 0 0 3px rgba(255,255,255,.12); }
  .w-tl-when { font-size:clamp(7px,1.7vw,10px); letter-spacing:.13em; text-transform:uppercase; color:rgba(255,255,255,.45); font-family:'JetBrains Mono',monospace; }
  .w-tl-title { font-size:clamp(10px,2.3vw,13px); font-weight:700; color:#fff; margin-top:1px; }
  .w-tl-desc { font-size:clamp(9px,2vw,11.5px); color:rgba(255,255,255,.58); line-height:1.5; margin-top:2px; }
  .w-row, .w-row-link { display:flex; align-items:center; gap:10px; padding:8px 11px; border-radius:9px; background:rgba(255,255,255,.045); border:1px solid rgba(255,255,255,.08); text-decoration:none; color:#fff; }
  .w-row-link:hover { background:rgba(255,255,255,.09); }
  .w-row-k { font-size:clamp(6.5px,1.5vw,9px); letter-spacing:.12em; text-transform:uppercase; color:rgba(255,255,255,.42); min-width:36px; flex-shrink:0; }
  .w-row-v { font-size:clamp(10px,2.2vw,12.5px); font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:0; }
  .w-social { width:clamp(30px,8vw,38px); height:clamp(30px,8vw,38px); border-radius:clamp(8px,2.4vw,11px); display:flex; align-items:center; justify-content:center; background:rgba(255,255,255,.07); border:1px solid rgba(255,255,255,.12); overflow:hidden; text-decoration:none; transition:translate .18s, background .18s; }
  .w-social:hover { translate:0 -2px; background:rgba(255,255,255,.14); }
  .w-social img, .w-social svg { width:60%; height:60%; object-fit:contain; }
  .w-social-letter { font-size:clamp(10px,2.4vw,13px); font-weight:800; color:#fff; }
  .w-stat { flex:1; min-width:0; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:0 clamp(4px,1.6vw,8px); }
  .w-stat[data-div] { border-left:1px solid rgba(255,255,255,.12); }
  .w-stat-v { font-size:clamp(12px,3.2vw,20px); font-weight:800; color:#fff; line-height:1.05; font-variant-numeric:tabular-nums; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .w-stat-k { font-size:clamp(6.5px,1.6vw,9.5px); letter-spacing:.12em; text-transform:uppercase; color:rgba(255,255,255,.45); margin-top:3px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:100%; }
  .w-pill { display:inline-flex; align-items:center; padding:clamp(5px,1.6vw,7px) clamp(9px,3vw,13px); border-radius:99px; background:rgba(255,255,255,.07); border:1px solid rgba(255,255,255,.13); color:#fff; font-size:clamp(8px,2vw,11.5px); font-weight:650; text-decoration:none; transition:background .18s, translate .18s; }
  .w-pill:hover { background:rgba(255,255,255,.15); translate:0 -1px; }
</style>`;

function buildChromaticcCSS(a) {
  const glowMap = { low: '16px', medium: '32px', high: '55px', extreme: '80px' };
  const glow = glowMap[a.glow] || '32px';
  /* Aurora is light only now. It never paints a ring, a fill or a pane over a
     block — a box is something the style panel adds, not something the site
     adds. Bare blocks stay bare; a block with its own background gets a soft
     glow so the theme still reads as on. */
  return `<style>
    .chroma-widget.w-bg:not(.w-clear):not(.w-nobg) { box-shadow:0 0 ${glow} rgba(255,255,255,0.22), 0 10px 28px rgba(0,0,0,0.4) !important; }
    ${a.hover ? `.chroma-widget.w-bg:not(.w-clear):hover { transform:translateY(-3px) !important; box-shadow:0 0 ${glow} rgba(255,255,255,0.5), 0 12px 32px rgba(0,0,0,0.5) !important; transition: transform 0.25s ease, box-shadow 0.25s ease; }` : ''}
  </style>`;
}

/* ═════════ RENDER WIDGET ═════════ */
function renderWidget(widget, ctx) {
  if (!widget) return '';
  const s = widget.settings || {};
  const inner = renderWidgetInner(widget, s, ctx);
  return wrapStyled(widget, inner, ctx);
}

function renderWidgetInner(widget, s, ctx) {
  const rc = (key) => interpolate(s[key] ?? '', ctx);

  switch (widget.type) {

    /* ═══ TEXT ═══ */
    case 'text': {
      const t = [];
      const fs = Number(s.fontSize);
      if (fs) t.push(`font-size:${Math.max(8, Math.min(72, fs))}px`);
      if (s.heading || s.bold) t.push('font-weight:800', 'letter-spacing:-.02em', 'line-height:1.15');
      if (s.quote || s.italic) t.push('font-style:italic');
      return `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:${s.align || 'center'};overflow:hidden;${t.join(';')}">${esc(rc('content'))}</div>`;
    }
    case 'gradient-text':
      return `<div style="background:${esc(s.gradient || 'linear-gradient(90deg,#fff,#aaa)')};-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;">${esc(rc('content'))}</div>`;
    case 'neon-text':
      return `<div style="color:${esc(s.color || '#fff')};text-shadow:0 0 10px currentColor,0 0 20px currentColor;width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;">${esc(rc('content'))}</div>`;
    case 'marquee-text':
      return `<div style="width:100%;height:100%;display:flex;align-items:center;overflow:hidden;"><marquee scrollamount="${s.speed || 5}" style="color:inherit;width:100%;">${esc(rc('content'))}</marquee></div>`;
    case 'typewriter':
      return `<div id="tw-${widget.id}" style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;"></div>
        <script>(function(){const el=document.getElementById('tw-${widget.id}');if(!el)return;const t=${JSON.stringify(rc('text') || '')};let i=0;(function go(){if(i<t.length){el.textContent+=t.charAt(i++);setTimeout(go,${s.speed || 80});}})();})();<\/script>`;
    case 'glitch-text':
      return `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;"><span class="w-text-glitch" style="color:${esc(s.color || '#fff')};">${esc(rc('content'))}</span></div>`;

    /* ═══ MEDIA ═══ */
    case 'image':
      return `<img src="${esc(s.src)}" alt="${esc(s.alt || '')}" style="width:100%;height:100%;object-fit:contain;border-radius:inherit;display:block;" onerror="this.style.opacity='0.2'">`;
    case 'video':
      return `<video src="${esc(s.src)}" ${s.controls ? 'controls' : 'autoplay muted loop playsinline'} style="width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block;"></video>`;
    case 'video-embed':
      return `<video src="${esc(s.src)}" controls playsinline webkit-playsinline style="width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block;"></video>`;
    case 'audio':
      return `<div style="width:100%;height:100%;display:flex;flex-direction:column;justify-content:center;gap:6px;overflow:hidden;"><strong style="font-size:.8rem;">${esc(rc('title') || 'Track')}</strong><audio controls src="${esc(s.src)}" style="width:100%;"></audio></div>`;
    case 'audio-embed':
      return `<audio src="${esc(s.src)}" controls style="width:100%;height:100%;"></audio>`;
    case 'audio-player': {
      const imgSrc = s.albumArt || s.fallbackImage || 'AudioImage.png';
      const wid = widget.id;
      return `<div style="display:flex;align-items:center;gap:12px;width:100%;height:100%;box-sizing:border-box;overflow:hidden;">
        <div style="width:56px;height:56px;border-radius:12px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);display:flex;align-items:center;justify-content:center;flex-shrink:0;overflow:hidden;">
          <img src="${esc(imgSrc)}" alt="" style="width:100%;height:100%;object-fit:cover;" onerror="this.style.display='none'">
        </div>
        <div style="flex:1;min-width:0;">
          <div style="font-size:.88rem;font-weight:700;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(rc('trackName') || 'Track')}</div>
          <div style="display:flex;align-items:center;gap:8px;margin-top:6px;font-size:.65rem;color:rgba(255,255,255,0.55);font-variant-numeric:tabular-nums;font-weight:600;">
            <span class="ap-cur-${wid}">0:00</span>
            <div class="ap-bar-${wid}" style="flex:1;height:4px;background:rgba(255,255,255,0.12);border-radius:3px;overflow:hidden;cursor:pointer;"><div class="ap-fill-${wid}" style="height:100%;width:0;background:linear-gradient(90deg,#fff,#b0b0b0);border-radius:3px;transition:width 0.1s linear;"></div></div>
            <span class="ap-dur-${wid}">0:00</span>
          </div>
        </div>
        <button class="ap-play-${wid}" style="background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.12);border-radius:50%;color:#fff;cursor:pointer;width:40px;height:40px;display:flex;align-items:center;justify-content:center;flex-shrink:0;">
          <svg class="ap-icon-${wid}" viewBox="0 0 24 24" fill="currentColor" style="width:18px;height:18px;"><path d="M6 4l15 8-15 8z"/></svg>
        </button>
        <audio class="ap-audio-${wid}" src="${esc(s.src)}" preload="metadata"></audio>
        <script>(function(){const a=document.querySelector('.ap-audio-${wid}'),btn=document.querySelector('.ap-play-${wid}'),icon=document.querySelector('.ap-icon-${wid}'),fill=document.querySelector('.ap-fill-${wid}'),bar=document.querySelector('.ap-bar-${wid}'),cur=document.querySelector('.ap-cur-${wid}'),dur=document.querySelector('.ap-dur-${wid}');if(!a)return;const fmt=t=>{const m=Math.floor(t/60),s=Math.floor(t%60);return m+':'+(s<10?'0':'')+s;};btn.onclick=()=>a.paused?a.play():a.pause();a.onplay=()=>icon.innerHTML='<path d="M6 4h4v16H6zM14 4h4v16h-4z"/>';a.onpause=()=>icon.innerHTML='<path d="M6 4l15 8-15 8z"/>';a.onloadedmetadata=()=>dur.textContent=fmt(a.duration);a.ontimeupdate=()=>{fill.style.width=(a.currentTime/a.duration*100)+'%';cur.textContent=fmt(a.currentTime);};bar.onclick=e=>{const r=bar.getBoundingClientRect();a.currentTime=((e.clientX-r.left)/r.width)*a.duration;};})();<\/script>
      </div>`;
    }
    case 'audio-viz':
      return `<canvas class="audio-viz-canvas" data-src="${esc(s.src)}" data-color="${esc(s.color || '#fff')}" style="width:100%;height:100%;background:rgba(255,255,255,0.04);border-radius:inherit;cursor:pointer;"></canvas>`;

    case 'audio-lyric': {
  const wid = widget.id;
  const audioSrc = s.src || '';
  const trackName = rc('trackName') || 'Track';
  const artistName = rc('artistName') || 'Artist';
  const albumArt = s.albumArt || '';
  const loopAttr = s.loop ? 'loop' : '';
  const autoplayAttr = s.autoplay ? 'data-autoplay="1"' : '';
  const trackJSON = JSON.stringify(trackName);
  const artistJSON = JSON.stringify(artistName);
  return `<div class="al-wrap" data-wid="${wid}">
    <div class="al-top">
      ${albumArt ? `<img src="${esc(albumArt)}" class="al-art" alt="" onerror="this.style.display='none'">` : `<div class="al-art al-art-fallback">♪</div>`}
      <div class="al-info">
        <div class="al-track">${esc(trackName)}</div>
        <div class="al-artist">${esc(artistName)}</div>
      </div>
      <button class="al-play" data-play="${wid}" type="button">▶</button>
    </div>
    <div class="al-progress"><div class="al-fill" id="alf-${wid}"></div></div>
    <div class="al-lyrics" id="all-${wid}"><div class="al-lyric-line al-loading">loading lyrics…</div></div>
    <audio id="ala-${wid}" src="${esc(audioSrc)}" preload="metadata" ${loopAttr} ${autoplayAttr}></audio>
    <script>
    (function(){
      var wid='${wid}';
      var audio=document.getElementById('ala-'+wid);
      var box=document.getElementById('all-'+wid);
      var fill=document.getElementById('alf-'+wid);
      var btn=document.querySelector('[data-play="'+wid+'"]');
      if(!audio||!box)return;
      var lines=[],cur=-1;
      var track=${trackJSON},artist=${artistJSON};

      /* ── Button sync ── */
      function setBtn(playing){ btn.textContent = playing ? '❚❚' : '▶'; }
      audio.onplay = function(){ setBtn(true); };
      audio.onpause = function(){ setBtn(false); };
      audio.onended = function(){ setBtn(false); if(audio.loop)setBtn(true); };

      /* ── Lyrics fetch ── */
      if(track && artist && track !== 'Track' && artist !== 'Artist'){
        fetch('https://lrclib.net/api/get?artist_name='+encodeURIComponent(artist)+'&track_name='+encodeURIComponent(track))
          .then(function(r){if(!r.ok)throw 0;return r.json();})
          .then(function(d){
            var src=d.syncedLyrics||d.plainLyrics;
            if(!src)throw 0;
            if(d.syncedLyrics){
              lines=src.split('\\n').map(function(l){var m=l.match(/\\[(\\d+):(\\d+\\.\\d+)\\](.*)/);if(!m)return null;return {t:parseInt(m[1])*60+parseFloat(m[2]),x:m[3].trim()};}).filter(Boolean);
            } else {
              lines=src.split('\\n').map(function(l){return {t:null,x:l.trim()};});
            }
            box.innerHTML=lines.map(function(l,i){return '<div class="al-lyric-line" data-i="'+i+'">'+l.x.replace(/</g,'&lt;')+'</div>';}).join('');
            if(lines.length&&lines[0].t!==null)setInterval(sync,200);
          })
          .catch(function(){box.innerHTML='<div class="al-lyric-line al-loading">no lyrics found</div>';});
      } else {
        box.innerHTML='<div class="al-lyric-line al-loading">set track + artist for lyrics</div>';
      }

      function sync(){
        if(audio.paused)return;
        var t=audio.currentTime;
        var idx=-1;
        for(var i=0;i<lines.length;i++){if(lines[i].t!==null&&lines[i].t<=t)idx=i;else if(lines[i].t!==null)break;}
        if(idx!==cur){cur=idx;var els=box.querySelectorAll('.al-lyric-line');els.forEach(function(e,i){e.classList.toggle('active',i===idx);});if(els[idx])els[idx].scrollIntoView({block:'center',behavior:'smooth'});}
      }

      /* ── Play / pause ── */
      btn.onclick=function(){
        if(audio.paused){audio.play().catch(function(){});}
        else{audio.pause();}
      };
      audio.ontimeupdate=function(){if(audio.duration)fill.style.width=(audio.currentTime/audio.duration*100)+'%';};

      /* ── Autoplay ── */
      if(audio.dataset.autoplay === '1'){
        var started = false;
        var tryPlay = function(){
          if(started) return;
          audio.play().then(function(){ started = true; }).catch(function(){});
        };

        var overlay = document.getElementById('globalClickEnter');
        if(overlay && overlay.style.display !== 'none'){
          /* Wait for click-to-enter to dismiss */
          document.addEventListener('chroma-entered', function(){
            setTimeout(tryPlay, 150);
          }, { once: true });
        } else {
          /* Try immediately (might work on some browsers) */
          setTimeout(tryPlay, 300);
          /* Fall back to first user interaction */
          var unlock = function(){
            tryPlay();
            document.removeEventListener('click', unlock, true);
            document.removeEventListener('touchstart', unlock, true);
            document.removeEventListener('keydown', unlock, true);
          };
          document.addEventListener('click', unlock, true);
          document.addEventListener('touchstart', unlock, true);
          document.addEventListener('keydown', unlock, true);
        }
      }
    })();
    <\/script>
  </div>`;
}
    case 'image-carousel': {
      const imgs = toArr(s.images);
      if (!imgs.length) return `<div style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;color:rgba(255,255,255,0.4);font-size:.78rem;">No images</div>`;
      const wid = widget.id;
      return `<div id="car-${wid}" style="width:100%;height:100%;overflow:hidden;border-radius:inherit;position:relative;">
        <img src="${esc(imgs[0])}" style="width:100%;height:100%;object-fit:cover;transition:opacity 0.4s ease;display:block;">
        <script>(function(){const el=document.getElementById('car-${wid}');if(!el)return;const imgs=${JSON.stringify(imgs)};let i=0;const img=el.querySelector('img');setInterval(()=>{i=(i+1)%imgs.length;img.style.opacity='0';setTimeout(()=>{img.src=imgs[i];img.style.opacity='1';},200);},${s.interval||3500});})();<\/script>
      </div>`;
    }

    /* ═══ PROFILE ═══ */
    case 'profile-circle': {
      const avatar = rc('src') || ctx.user.avatar || '';
      const dot = s.showPresence !== false ? `<span style="position:absolute;bottom:6%;right:6%;width:16%;height:16%;border-radius:50%;background:#4ade80;border:2px solid #000;box-shadow:0 0 10px #4ade80;"></span>` : '';
      return `<div style="width:100%;height:100%;position:relative;display:flex;align-items:center;justify-content:center;">
        <img src="${esc(avatar)}" style="width:100%;height:100%;border-radius:50%;border:3px solid ${esc(s.borderColor || '#fff')};object-fit:contain;box-shadow:0 0 24px rgba(255,255,255,0.35);display:block;">
        ${dot}
      </div>`;
    }

    case 'profile-card': {
      const preset = s.preset || 'minimal';
      const slots = toArr(s.slots || 'avatar,name,handle,badges,tagline,location,socials,stats');
      const u = ctx.user, p = ctx.profile;
      const avatar = p.avatar || u.avatar || '';
      const displayName = p.displayName || u.username;
      const handle = '@' + String(u.username || '');
      const tagline = p.tagline || '';
      const location = p.location || '';
      const socials = (p.socials || []).filter(x => x.url);
      const num = n => Number(n || 0).toLocaleString('en-US');
      /* A saved card that predates these slots still gets them: the handle rides
         with the name, and anyone who wanted a view count gets the full pill. */
      const showName = slots.includes('name');
      const showHandle = slots.includes('handle') || showName;
      /* card options: the avatar ring, the badge list, the follow pill and the
         followers/following/views bar are all optional. a card saved before the
         bar switch existed keeps the slots rule, so old pages look the same. */
      const showStats = s.showStats !== false
        && (slots.includes('stats') || slots.includes('views') || s.showStats === true);
      const showRing = s.showRing !== false;
      const showBadges = s.showBadges !== false;
      const showFollow = s.showFollow !== false;
      const parts = [];

      if (slots.includes('avatar')) {
        const sz = !ctx.stack ? 'min(21vw, 100px, 44cqh)'
          : preset === 'discord-focused' ? 'clamp(64px,24vw,112px)' : 'clamp(58px,21vw,100px)';
        parts.push(`<div class="pc-part pc-avatar" style="position:relative;width:${sz};height:${sz};margin:0 auto 14px;flex-shrink:0;">
          ${showRing ? '<span aria-hidden="true" style="position:absolute;inset:-5px;border-radius:50%;background:conic-gradient(from 140deg,rgba(255,255,255,.92),rgba(255,255,255,.06),rgba(255,255,255,.55),rgba(255,255,255,.05),rgba(255,255,255,.92));opacity:.7;"></span>' : ''}
          <img src="${esc(avatar)}" alt="${esc(displayName)}" style="position:relative;width:100%;height:100%;object-fit:contain;border-radius:50%;border:3px solid rgba(6,6,8,.92);box-shadow:0 16px 40px rgba(0,0,0,.55);display:block;">
        </div>`);
      }
      if (showName) {
        const nameSize = ctx.stack ? 'clamp(21px,6vw,31px)' : 'clamp(13px, min(6vw, 9.5cqh), 31px)';
        parts.push(`<div class="pc-part pc-name" style="font-size:${nameSize};font-weight:800;letter-spacing:-.03em;line-height:1.08;text-align:center;margin-bottom:5px;color:#fff;background:linear-gradient(180deg,#fff 35%,rgba(255,255,255,.68));-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;">${esc(displayName)}</div>`);
      }
      if (showHandle) {
        const handleSize = ctx.stack ? 'clamp(10px,2.7vw,12px)' : 'clamp(8px, 3.2cqh, 12px)';
        parts.push(`<div class="pc-part pc-handle" style="font-size:${handleSize};font-weight:600;letter-spacing:.1em;color:rgba(255,255,255,.42);text-align:center;margin-bottom:12px;">${esc(handle)}</div>`);
      }
      if (showBadges && ctx.badges && ctx.badges.length) {
        parts.push(`<div class="pc-part pc-badges" style="display:flex;gap:6px;justify-content:center;margin-bottom:12px;flex-wrap:wrap;">${renderBadges(ctx.badges, 22, ctx.badgeStyle)}</div>`);
      }
      if (slots.includes('tagline') && tagline) {
        const tagSize = ctx.stack ? 'clamp(11px,2.9vw,15px)' : 'clamp(9px, 3.9cqh, 15px)';
        parts.push(`<div class="pc-part pc-tag" style="font-size:${tagSize};color:rgba(255,255,255,.68);text-align:center;line-height:1.55;margin-bottom:12px;max-width:92%;margin-left:auto;margin-right:auto;">${esc(tagline)}</div>`);
      }
      if (slots.includes('location') && location) {
        const locSize = ctx.stack ? '.78rem' : 'clamp(8px, 2.8cqh, 12px)';
        parts.push(`<div class="pc-part pc-loc" style="display:flex;align-items:center;justify-content:center;gap:6px;font-size:${locSize};color:rgba(255,255,255,.5);margin-bottom:14px;">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:13px;height:13px;"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>${esc(location)}
        </div>`);
      }
      if (slots.includes('socials') && socials.length) {
        const socSize = ctx.stack ? 'clamp(36px,10vw,44px)' : 'clamp(22px, 11cqh, 44px)';
        parts.push(`<div class="pc-part pc-soc-row" style="display:flex;gap:9px;justify-content:center;flex-wrap:wrap;">${socials.map(so => `<a class="pc-soc" href="${esc(safeHref(so.url))}" target="_blank" rel="noopener" aria-label="${esc(domainOf(so.url) || 'link')}" style="width:${socSize};height:${socSize};border-radius:50%;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.13);display:flex;align-items:center;justify-content:center;text-decoration:none;overflow:hidden;-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);">${so.iconUrl ? `<img src="${esc(so.iconUrl)}" alt="" style="width:64%;height:64%;object-fit:contain;">` : (getFavicon(so.url) || `<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" style="width:17px;height:17px;"><circle cx="12" cy="12" r="10"/></svg>`)}</a>`).join('')}</div>`);
      }
      if (showFollow) {
        parts.push(`<div class="pc-part pc-follow-row" style="display:flex;justify-content:center;">
          <button class="pc-follow" type="button" data-follow-btn data-user="${esc(u.username)}" aria-label="Follow @${esc(u.username)}" aria-pressed="false">follow</button>
        </div>`);
      }
      if (showStats) {
        parts.push(`<div class="pc-stats pc-part" style="margin-top:14px;">
          <div class="pc-stat"><b>${num(ctx.stats?.followers)}</b><span>followers</span></div>
          <div class="pc-stat"><b>${num(ctx.stats?.following)}</b><span>following</span></div>
          <div class="pc-stat"><b>${num(u.views)}</b><span>views</span></div>
        </div>`);
      }

      /* a free-canvas block has a fixed height that is often shorter than the
         card. in stack mode the block grows; in free mode a small script scales
         the card down until it fits, so nothing hangs over the block below. */
      const boxSize = ctx.stack ? 'min-height:100%;height:auto;' : 'height:100%;';
      return `<div${ctx.stack ? '' : ' data-card-fit'} style="position:relative;width:100%;${boxSize}display:flex;align-items:flex-start;justify-content:center;box-sizing:border-box;padding:8px;overflow:hidden;">
        <div class="pc-fit${ctx.stack ? '' : ' pc-free'}" style="display:flex;flex-direction:column;align-items:center;width:100%;flex:none;">${parts.join('')}</div>
      </div>`;
    }

    case 'badges':
    case 'badges-row': {
      const list = toArr(s.badges);
      const ids = s.autoFromAccount ? (ctx.badges || []) : list;
      return `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:center;width:100%;height:100%;">${renderBadges(ids, parseInt(s.size, 10) || 22, ctx.badgeStyle)}</div>`;
    }

    case 'badges-showcase': {
      const ids = ctx.badges || [];
      const showLocked = s.showLocked === true;
      const size = parseInt(s.size) || 44;
      if (!ids.length && !showLocked) {
        return `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:rgba(255,255,255,0.4);font-size:.8rem;font-family:'JetBrains Mono',monospace;">no badges yet</div>`;
      }
      const all = showLocked ? Object.keys(BADGES) : ids;
      const wrap = all.map(id => {
        const b = BADGES[id];
        if (!b) return '';
        const owned = ids.includes(id);
        return `<div class="bs-badge" title="${esc(b.name)}" style="opacity:${owned ? 1 : 0.25}">
          ${renderBadges([id], size, ctx.badgeStyle)}
          <span>${esc(b.name)}</span>
        </div>`;
      }).join('');
      return `<div class="bs-wrap">${wrap}</div>`;
    }

    case 'level': {
      // simple XP: views + badges*50 + widgets*25
      const views = ctx.user.views || 0;
      const badgeCount = (ctx.badges || []).length;
      const widgetCount = ctx.stats?.widgets || 0;
      const xp = views + badgeCount * 50 + widgetCount * 25;
      const level = Math.max(1, Math.floor(Math.sqrt(xp / 10)) + 1);
      const xpForNext = Math.pow(level, 2) * 10;
      const xpForCurr = Math.pow(level - 1, 2) * 10;
      const pct = Math.min(100, Math.round(((xp - xpForCurr) / Math.max(1, xpForNext - xpForCurr)) * 100));
      return `<div class="lv-wrap">
        <div class="lv-num">${level}</div>
        <div class="lv-label">level</div>
        <div class="lv-bar"><div class="lv-fill" style="width:${pct}%"></div></div>
        <div class="lv-xp">${xp} xp · ${pct}% to next</div>
      </div>`;
    }

    /* ═══ LINKS ═══ */
    case 'link-list': {
      const rows = widget.children || [];
      if (!rows.length) return `<div style="padding:14px;text-align:center;color:rgba(255,255,255,0.4);font-size:.78rem;">Empty link list</div>`;
      return `<div style="display:flex;flex-direction:column;gap:10px;width:100%;height:100%;">${rows.map(r => renderWidget(r, ctx)).join('')}</div>`;
    }
    case 'link-row':
    case 'link-embed':
    case 'social-link': {
      const url = rc('url') || '#';
      const label = rc('label') || rc('title') || domainOf(url) || 'Link';
      const iconUrl = s.iconUrl || '';
      const domain = domainOf(url);
      let iconHTML = '';
      if (iconUrl) iconHTML = `<img src="${esc(iconUrl)}" alt="">`;
      else {
        const fav = getFavicon(url);
        iconHTML = fav || `<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" style="opacity:0.7;"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 010 20 15.3 15.3 0 010-20z"/></svg>`;
      }
      return `<a class="link-inner" href="${esc(safeHref(url))}" target="_blank" rel="noopener">
        <div class="link-inner-avatar">${iconHTML}</div>
        <div class="link-inner-body">
          <div class="link-inner-name">${esc(label)}</div>
          ${domain ? `<div class="link-inner-domain">${esc(domain)}</div>` : ''}
        </div>
        <div class="link-inner-arrow">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17L17 7M9 7h8v8"/></svg>
        </div>
      </a>`;
    }

    case 'link-button': {
      /* icon-only link button · no label, no name, just the icon */
      const url = rc('url') || '';
      const iconUrl = s.iconUrl || '';
      const box = s.iconSize === 'lg' ? 'clamp(52px,14vw,74px)' : s.iconSize === 'sm' ? 'clamp(28px,7vw,38px)' : 'clamp(40px,11vw,58px)';
      const auto = getFavicon(url);
      const iconHTML = iconUrl
        ? `<img src="${esc(iconUrl)}" alt="">`
        : (auto || `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:100%;height:100%;"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 010 20 15.3 15.3 0 010-20z"/></svg>`);
      const name = domainOf(url) || 'link';
      /* the tile around the icon is chrome, not content: a clear block, a block with
         no background, or one whose border was turned off leaves the icon floating */
      const wst = widget.style || {};
      const wb = wst.border;
      const noBorder = wb && (wb.style === 'none' || !(wb.width > 0));
      const tileBare = wst.transparent === true || ['none', 'clear'].includes((wst.bg || {}).type);
      const tileBg = tileBare ? 'transparent' : 'rgba(255,255,255,0.07)';
      const tileBorder = tileBare || noBorder ? 'none' : (wb && wb.style && wb.width > 0 ? `${wb.width}px ${wb.style} ${wb.color}` : '1px solid rgba(255,255,255,0.14)');
      return `<div style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;">
        <a class="w-linkbtn" href="${esc(safeHref(url || '#'))}"${/^https?:/i.test(url) ? ' target="_blank" rel="noopener"' : ''} title="${esc(name)}" aria-label="${esc(name)}" style="width:${box};height:${box};border-radius:30%;background:${tileBg};border:${tileBorder};display:flex;align-items:center;justify-content:center;padding:14%;box-sizing:border-box;text-decoration:none;color:#fff;overflow:hidden;transition:translate .18s,background .18s;">${iconHTML}</a>
      </div>`;
    }

    /* ═══ BUTTONS / CARDS / LISTS ═══ */
    case 'button':
    case 'cta-button':
    case 'tip-button': {
      const url = safeHref(rc('url') || rc('href') || '#');
      const label = rc('label') || 'Open';
      const variant = s.variant || 'solid';
      const sizeCss = s.size === 'lg' ? 'padding:13px 22px;font-size:clamp(12px,2.9vw,15px);'
        : s.size === 'sm' ? 'padding:8px 14px;font-size:clamp(10px,2.2vw,12px);'
        : 'padding:10px 18px;font-size:clamp(11px,2.5vw,13.5px);';
      const looks = {
        solid: 'background:#fff;color:#0a0a0c;border:1px solid #fff;',
        outline: 'background:transparent;color:#fff;border:1.5px solid rgba(255,255,255,.6);',
        ghost: 'background:rgba(255,255,255,.09);color:#fff;border:1px solid rgba(255,255,255,.16);',
        dark: 'background:rgba(0,0,0,.55);color:#fff;border:1px solid rgba(255,255,255,.22);'
      };
      const arrow = s.arrow === false ? '' : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="width:15px;height:15px;flex-shrink:0;"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
      return `<div style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;">
        <a class="w-btn" href="${esc(url)}"${/^https?:/i.test(url) ? ' target="_blank" rel="noopener"' : ''} style="display:inline-flex;align-items:center;justify-content:center;gap:9px;${sizeCss}border-radius:12px;font-weight:750;letter-spacing:.01em;text-decoration:none;font-family:inherit;max-width:100%;overflow:hidden;${looks[variant] || looks.solid}">${esc(label)}${arrow}</a>
      </div>`;
    }
    case 'note-card': {
      const accent = s.accent || '#ffffff';
      return `<div style="width:100%;height:100%;display:flex;flex-direction:column;gap:5px;padding:10px 13px;border-left:3px solid ${esc(accent)};border-radius:10px;background:rgba(255,255,255,.05);overflow:auto;box-sizing:border-box;text-align:left;">
        ${s.title ? `<div style="font-size:clamp(11px,2.4vw,14px);font-weight:750;color:#fff;">${esc(s.title)}</div>` : ''}
        <div style="font-size:clamp(10px,2.1vw,12.5px);line-height:1.55;color:rgba(255,255,255,.65);">${esc(s.body || '')}</div>
      </div>`;
    }
    case 'faq': {
      const rows = String(s.items || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => l.split('|'));
      if (!rows.length) return `<div class="w-ph">add “question|answer” lines</div>`;
      return `<div class="w-scroll" style="display:flex;flex-direction:column;gap:6px;width:100%;height:100%;">
        ${rows.map(([q, a]) => `<details class="w-faq-item"><summary>${esc(q || '')}</summary>${a ? `<div class="w-faq-a">${esc(a)}</div>` : ''}</details>`).join('')}
      </div>`;
    }
    case 'timeline': {
      const rows = String(s.items || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => l.split('|'));
      if (!rows.length) return `<div class="w-ph">add “when|title|detail” lines</div>`;
      return `<div class="w-scroll" style="width:100%;height:100%;padding-left:3px;text-align:left;">
        ${rows.map(([when, title, desc], i) => `<div class="w-tl">
          <span class="w-tl-dot"></span>
          <div>
            <div class="w-tl-when">${esc((when || '').trim())}</div>
            <div class="w-tl-title">${esc((title || '').trim())}</div>
            ${desc ? `<div class="w-tl-desc">${esc(desc.trim())}</div>` : ''}
          </div>
        </div>`).join('')}
      </div>`;
    }
    case 'contact-card': {
      const rows = [
        s.email ? { k: 'email', v: s.email, href: 'mailto:' + String(s.email).trim() } : null,
        s.phone ? { k: 'phone', v: s.phone, href: 'tel:' + String(s.phone).replace(/[^\d+]/g, '') } : null,
        s.location ? { k: 'where', v: s.location, href: '' } : null,
        s.website ? { k: 'site', v: String(s.website).replace(/^https?:\/\//i, ''), href: safeHref(s.website) } : null
      ].filter(Boolean);
      if (!rows.length) return `<div class="w-ph">set an email, phone or location in the panel</div>`;
      return `<div class="w-scroll" style="display:flex;flex-direction:column;gap:6px;width:100%;height:100%;text-align:left;">
        ${rows.map(r => `<${r.href ? 'a href="' + esc(r.href) + '" class="w-row-link"' : 'div class="w-row"'}>${r.href ? '' : ''}<span class="w-row-k">${esc(r.k)}</span><span class="w-row-v">${esc(String(r.v))}</span></${r.href ? 'a' : 'div'}>`).join('')}
      </div>`;
    }
    case 'social-row':
    case 'socials': {
      const list = String(s.urls || s.items || '').split(/[\n,]+/).map(u => u.trim()).filter(Boolean).slice(0, 14);
      if (!list.length) return `<div class="w-ph">add profile links, one per line</div>`;
      return `<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:${s.align === 'left' ? 'flex-start' : s.align === 'right' ? 'flex-end' : 'center'};width:100%;height:100%;overflow:hidden;">
        ${list.map(u => {
          const icon = getFavicon(u);
          const initial = (domainOf(u) || '?').charAt(0).toUpperCase();
          return `<a class="w-social" href="${esc(safeHref(u))}" target="_blank" rel="noopener" title="${esc(domainOf(u) || u)}">${icon || `<span class="w-social-letter">${esc(initial)}</span>`}</a>`;
        }).join('')}
      </div>`;
    }
    case 'stat-strip': {
      const rows = String(s.items || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => l.split(':')).slice(0, 6);
      if (!rows.length) return `<div class="w-ph">add “label:value” lines</div>`;
      return `<div style="display:flex;align-items:stretch;justify-content:center;width:100%;height:100%;overflow:hidden;">
        ${rows.map(([label, value], i) => `<div class="w-stat"${i ? ' data-div="1"' : ''}>
          <div class="w-stat-v">${esc((value || '0').trim())}</div>
          <div class="w-stat-k">${esc((label || '').trim())}</div>
        </div>`).join('')}
      </div>`;
    }
    case 'music-links': {
      const items = [
        s.spotify ? ['spotify', s.spotify] : null,
        s.apple ? ['apple music', s.apple] : null,
        s.youtube ? ['youtube', s.youtube] : null,
        s.soundcloud ? ['soundcloud', s.soundcloud] : null
      ].filter(Boolean);
      if (!items.length) return `<div class="w-ph">add a spotify, apple music or youtube link</div>`;
      return `<div class="w-scroll" style="display:flex;flex-wrap:wrap;gap:7px;align-items:center;align-content:center;justify-content:center;width:100%;height:100%;">
        ${items.map(([name, url]) => `<a class="w-pill" href="${esc(safeHref(url))}" target="_blank" rel="noopener">${esc(name)}</a>`).join('')}
      </div>`;
    }
    case 'spacer':
      return `<div style="width:100%;height:100%;"></div>`;

    /* ═══ EMBEDS ═══ */
    case 'youtube':
      return `<iframe src="https://www.youtube.com/embed/${esc(s.videoId)}" style="width:100%;height:100%;border:0;border-radius:inherit;" allowfullscreen></iframe>`;
    case 'spotify':
      return `<iframe src="https://open.spotify.com/embed/track/${esc(s.uri)}" style="width:100%;height:100%;border:0;border-radius:inherit;" allowfullscreen></iframe>`;
    case 'twitch':
      return `<iframe src="https://player.twitch.tv/?channel=${esc(s.channel)}&parent=${esc(ctx.host)}" style="width:100%;height:100%;border:0;border-radius:inherit;" allowfullscreen></iframe>`;
    case 'soundcloud':
      return `<iframe src="https://w.soundcloud.com/player/?url=${encodeURIComponent(s.trackUrl || '')}" style="width:100%;height:100%;border:0;border-radius:inherit;"></iframe>`;
    case 'instagram':
      return `<iframe src="https://www.instagram.com/${esc(s.username)}/embed" style="width:100%;height:100%;border:0;border-radius:inherit;"></iframe>`;
    case 'reddit':
      return `<iframe src="https://www.reddit.com/r/${esc(s.subreddit)}/hot?embed=true" style="width:100%;height:100%;border:0;border-radius:inherit;"></iframe>`;
    case 'tiktok':
      return `<blockquote class="tiktok-embed" cite="https://www.tiktok.com/@${esc(s.username)}" style="width:100%;height:100%;"><section></section></blockquote><script async src="https://www.tiktok.com/embed.js"><\/script>`;

    /* ═══ UTILITY ═══ */
    case 'clock':
      return `<div id="clk-${widget.id}" style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;font-variant-numeric:tabular-nums;font-size:clamp(14px,4.4vw,26px);font-weight:700;letter-spacing:-0.01em;"></div>
        <script>(function(){const el=document.getElementById('clk-${widget.id}');if(!el)return;const o={hour12:${s.format !== '24h'},hour:'2-digit',minute:'2-digit'};${s.showSeconds !== false ? "o.second='2-digit';" : ''}function tick(){el.textContent=new Date().toLocaleTimeString('en-US',o);}tick();setInterval(tick,1000);})();<\/script>`;
    case 'countdown':
      return `<div id="cd-${widget.id}" data-target="${s.targetDate ? new Date(s.targetDate).getTime() : 0}" style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;font-weight:700;font-size:clamp(12px,3.5vw,20px);font-variant-numeric:tabular-nums;">loading...</div>
        <script>(function(){const el=document.getElementById('cd-${widget.id}');if(!el)return;const t=+el.dataset.target;function tick(){const d=t-Date.now();if(d<=0){el.textContent='passed';return;}const D=Math.floor(d/86400000),H=Math.floor((d%86400000)/3600000),M=Math.floor((d%3600000)/60000),S=Math.floor((d%60000)/1000);el.textContent=D+'d '+H+'h '+M+'m '+S+'s';}tick();setInterval(tick,1000);})();<\/script>`;
    case 'days-counter': {
      const start = new Date(s.startDate);
      const days = s.startDate && !isNaN(start.getTime()) ? Math.floor((Date.now() - start.getTime()) / 86400000) : 0;
      return `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:100%;gap:4px;"><span style="font-size:.7rem;opacity:0.6;">${esc(s.label || 'Since')}</span><span style="font-size:1.6rem;font-weight:800;">${days}d</span></div>`;
    }
    case 'visitor-counter':
      return `<div style="display:flex;align-items:center;justify-content:center;gap:6px;width:100%;height:100%;font-weight:700;font-size:clamp(12px,3.2vw,18px);">${(ctx.user.views || 0).toLocaleString()}<span style="font-size:.62em;font-weight:600;opacity:.5;text-transform:uppercase;letter-spacing:.12em;">views</span></div>`;
    case 'progress-bar': {
      const pct = Math.min(100, Math.round(((s.value || 0) / (s.max || 100)) * 100));
      return `<div style="display:flex;align-items:center;width:100%;height:100%;box-sizing:border-box;"><div style="width:100%;height:14px;background:rgba(255,255,255,0.1);border-radius:8px;overflow:hidden;"><div style="width:${pct}%;height:100%;background:${esc(s.color || '#fff')};border-radius:8px;"></div></div></div>`;
    }
    case 'qr-code':
      return `<img src="https://api.qrserver.com/v1/create-qr-code/?size=${s.size || 200}x${s.size || 200}&data=${encodeURIComponent(rc('url'))}" style="width:100%;height:100%;object-fit:contain;display:block;">`;
    case 'weather': {
      const wid = widget.id;
      const unit = s.unit === 'F' ? 'F' : 'C';
      return `<div id="wx-${wid}" data-city="${esc(s.city||'London')}" data-unit="${unit}" style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:100%;gap:4px;">
        <div style="font-size:1.8rem;font-weight:800;" class="wx-temp">--</div>
        <div style="font-size:.7rem;opacity:0.6;" class="wx-desc">Loading…</div>
        <div style="font-size:.65rem;opacity:0.4;" class="wx-city">${esc(s.city||'London')}</div>
        <script>(async function(){const el=document.getElementById('wx-${wid}');if(!el)return;try{const c=el.dataset.city;const r=await fetch('/api/data?op=enrich&kind=weather&id='+encodeURIComponent(c));const d=await r.json();if(!d||d.ok===false)throw 0;const t=d.temp${unit};const desc=d.desc||'';el.querySelector('.wx-temp').textContent=t+'°${unit}';el.querySelector('.wx-desc').textContent=desc;}catch(e){el.querySelector('.wx-desc').textContent='Unavailable';}})();<\/script>
      </div>`;
    }
    case 'quote-ticker':
      return `<div style="width:100%;height:100%;display:flex;align-items:center;overflow:hidden;"><marquee scrollamount="${s.speed||5}" style="color:inherit;font-weight:600;width:100%;">${esc(rc('text')||'')}</marquee></div>`;
    case 'random-quote': {
      const wid = widget.id;
      return `<div id="rq-${wid}" data-api="${esc(s.api||'https://dummyjson.com/quotes/random')}" style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:100%;text-align:center;gap:6px;">
        <div class="rq-text" style="font-size:.82rem;line-height:1.5;font-style:italic;">Loading…</div>
        <div class="rq-author" style="font-size:.68rem;opacity:0.55;"></div>
        <script>(async function(){const el=document.getElementById('rq-${wid}');if(!el)return;try{const r=await fetch(el.dataset.api);const d=await r.json();const q=d.content||d.quote||d.text||'';if(!q)throw 0;el.querySelector('.rq-text').textContent='"'+q+'"';el.querySelector('.rq-author').textContent='— '+(d.author||'Unknown');}catch(e){el.querySelector('.rq-text').textContent='Quote unavailable';}})();<\/script>
      </div>`;
    }
    case 'news-ticker':
      return `<div style="width:100%;height:100%;display:flex;align-items:center;overflow:hidden;"><marquee scrollamount="5" style="color:inherit;width:100%;">${esc(s.source || 'News coming soon...')}</marquee></div>`;
    case 'click-counter': {
      const wid = widget.id;
      return `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;width:100%;height:100%;">
        <div id="cc-${wid}" style="font-size:1.3rem;font-weight:800;color:#fff;">${s.startCount || 0}</div>
        <button onclick="(function(){const el=document.getElementById('cc-${wid}');el.textContent=+el.textContent+1;})()" style="background:linear-gradient(135deg,#fff,#b0b0b0);color:#000;border:none;padding:8px 18px;border-radius:10px;cursor:pointer;font-weight:700;font-size:.8rem;font-family:inherit;">${esc(s.buttonText || 'Click me')}</button>
      </div>`;
    }
    case 'streak-counter': {
      const start = new Date(s.startDate);
      const days = s.startDate && !isNaN(start.getTime()) ? Math.floor((Date.now() - start.getTime()) / 86400000) + 1 : 0;
      return `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;width:100%;height:100%;"><span style="font-size:.7rem;opacity:0.6;">${esc(s.label || 'Streak')}</span><span style="font-size:1.6rem;font-weight:800;">${days}d</span></div>`;
    }
    case 'stopwatch': {
      const wid = widget.id;
      return `<div id="sw-${wid}" style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;font-weight:700;font-size:1.2rem;font-variant-numeric:tabular-nums;cursor:pointer;" onclick="(function(el){if(el._t){clearInterval(el._t);el._t=null;}else{let s=parseInt(el.dataset.s||'0');el._t=setInterval(()=>{s++;el.dataset.s=s;const m=Math.floor(s/60),sec=s%60;el.textContent=m+':'+(sec<10?'0':'')+sec;},1000);}})(this)" data-s="0">0:00</div>`;
    }
    case 'pomodoro':
      return `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;width:100%;height:100%;">
        <div style="font-size:1.4rem;font-weight:800;">${s.work||25}:00</div>
        <div style="font-size:.65rem;opacity:0.5;">Work</div>
      </div>`;
    case 'color-picker':
      return `<div style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;font-weight:700;background:${esc(s.color || '#fff')};border-radius:inherit;color:#000;font-size:.82rem;">${esc(s.color || '#ffffff')}</div>`;

    /* ═══ SOCIAL ═══ */
    case 'discord-presence': {
      const d = ctx.discord || {};
      const showAvatar = s.showAvatar !== false;
      const showBadges = s.showBadges !== false;
      const showActivity = s.showActivity !== false;
      const showArt = s.showArt !== false;
      const showElapsed = s.showElapsed !== false;
      const showStatusDot = s.showStatusDot !== false;

      if (!d.userId || d.enabled === false) {
        return `<div style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;color:rgba(255,255,255,0.35);font-size:.7rem;">No Discord linked</div>`;
      }

      const statusColors = { online:'#4ade80', idle:'#fbbf24', dnd:'#ff5566', offline:'#666' };
      const statusLabels = { online:'Online', idle:'Idle', dnd:'Do Not Disturb', offline:'Offline' };
      const statusColor = statusColors[d.status] || '#666';
      const statusLabel = statusLabels[d.status] || 'Offline';

      const avatarHTML = d.avatar
        ? `<img src="${esc(d.avatar)}" style="width:100%;height:100%;object-fit:cover;display:block;">`
        : `<div style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;background:#2a2a2a;color:#fff;font-weight:800;font-size:1.3rem;">${esc((d.username || '?').charAt(0).toUpperCase())}</div>`;

      const isSpotify = d.listeningToSpotify && d.spotify;
      const activities = d.activities || [];
      const game = activities.find(a => a.type === 0);
      const stream = activities.find(a => a.type === 1);
      const custom = activities.find(a => a.type === 4);
      const primary = game || stream;

      let statusLine = statusLabel;
      let mainLine = '';
      let subLine = '';
      let timeLine = '';
      let artHTML = '';

      if (isSpotify && showActivity) {
        statusLine = 'Listening on Spotify';
        mainLine = d.spotify.song || 'Unknown';
        subLine = d.spotify.artist ? `by ${d.spotify.artist}` : '';
        if (showArt && d.spotify.albumArt) artHTML = `<img src="${esc(d.spotify.albumArt)}" style="width:56px;height:56px;border-radius:12px;object-fit:cover;flex-shrink:0;">`;
      } else if (primary && showActivity) {
        statusLine = primary.typeName || 'Playing';
        mainLine = primary.name || '';
        if (primary.details) subLine = primary.details;
        if (primary.state) subLine = subLine ? `${subLine} · ${primary.state}` : primary.state;
        if (showElapsed && primary.startedAt) {
          const elapsed = Math.floor((Date.now() - primary.startedAt) / 1000);
          if (elapsed > 0) {
            const h = Math.floor(elapsed / 3600);
            const m = Math.floor((elapsed % 3600) / 60);
            timeLine = h > 0 ? `${h}h ${m}m elapsed` : `${m}m elapsed`;
          }
        }
        if (showArt && primary.largeImage) {
          const img = primary.largeImage.startsWith('http') ? primary.largeImage : 'https://cdn.discordapp.com/' + primary.largeImage;
          artHTML = `<img src="${esc(img)}" style="width:56px;height:56px;border-radius:12px;object-fit:cover;flex-shrink:0;">`;
        }
      } else if (custom && custom.state && showActivity) {
        statusLine = statusLabel;
        mainLine = custom.state;
      }

      const displayName = d.globalName || d.username || 'Unknown';
      const avatarBlock = showAvatar
        ? `<div style="position:relative;width:56px;height:56px;border-radius:14px;overflow:hidden;flex-shrink:0;">${avatarHTML}
            ${showStatusDot ? `<span style="position:absolute;bottom:0;right:0;width:16px;height:16px;border-radius:50%;background:${statusColor};border:3px solid #12121a;box-shadow:0 0 8px ${statusColor};"></span>` : ''}
          </div>`
        : '';

      return `<div style="display:flex;align-items:center;gap:14px;width:100%;height:100%;box-sizing:border-box;font-family:Inter,sans-serif;overflow:hidden;">
        ${avatarBlock}
        <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;">
          <div style="display:flex;align-items:center;flex-wrap:wrap;line-height:1.2;">
            <span style="font-size:.9rem;font-weight:700;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%;">${esc(displayName)}</span>
          </div>
          <div style="font-size:.6rem;color:rgba(255,255,255,0.5);font-weight:600;text-transform:uppercase;letter-spacing:.5px;">${esc(statusLine)}</div>
          ${mainLine ? `<div style="font-size:.82rem;color:#fff;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(mainLine)}</div>` : ''}
          ${subLine ? `<div style="font-size:.7rem;color:rgba(255,255,255,0.6);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(subLine)}</div>` : ''}
          ${timeLine ? `<div style="font-size:.6rem;color:rgba(255,255,255,0.4);">${esc(timeLine)}</div>` : ''}
        </div>
        ${artHTML}
      </div>`;
    }

    case 'lanyard':
      return `<div id="ln-${widget.id}" data-user="${esc(s.userId || '')}" style="display:flex;align-items:center;justify-content:center;gap:8px;width:100%;height:100%;font-size:.8rem;font-weight:600;"></div>
        <script>(async function(){const el=document.getElementById('ln-${widget.id}');if(!el)return;const uid=el.dataset.user;if(!uid){el.textContent='Set userId';return;}try{const r=await fetch('/api/data?op=enrich&kind=lanyard&id='+encodeURIComponent(uid));const d=await r.json();if(!d.success)throw 0;const u=d.data;const color=u.discord_status==='online'?'#4ade80':u.discord_status==='idle'?'#fbbf24':u.discord_status==='dnd'?'#ff5566':'#666';el.innerHTML='<span style="width:10px;height:10px;border-radius:50%;background:'+color+';display:inline-block;"></span><span>'+u.discord_status+'</span>';}catch(e){el.textContent='N/A';}})();<\/script>`;
    case 'github-stats':
      return `<div id="gh-${widget.id}" data-user="${esc(s.username)}" style="display:flex;align-items:center;justify-content:center;gap:14px;width:100%;height:100%;font-size:.8rem;font-weight:600;"></div>
        <script>(async function(){const el=document.getElementById('gh-${widget.id}');if(!el)return;const uid=el.dataset.user;if(!uid){el.textContent='Set username';return;}try{const r=await fetch('/api/data?op=enrich&kind=github&id='+encodeURIComponent(uid));if(!r.ok)throw 0;const d=await r.json();if(!d||d.ok===false)throw 0;el.innerHTML='<div><div style="font-size:1rem;">'+(d.followers||0)+'</div><div style="font-size:.62rem;opacity:0.6;">Followers</div></div><div><div style="font-size:1rem;">'+(d.public_repos||0)+'</div><div style="font-size:.62rem;opacity:0.6;">Repos</div></div>';}catch(e){el.textContent='N/A';}})();<\/script>`;
    case 'tech-stack': {
      const list = toArr(s.items);
      const cols = s.columns || 3;
      return `<div style="display:grid;grid-template-columns:repeat(${cols},1fr);grid-auto-rows:minmax(0,1fr);gap:5px;place-items:center;width:100%;height:100%;overflow:hidden;">${(list.length ? list : ['React','Node','TS']).map(i => `<span style="background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.14);padding:4px 9px;border-radius:9px;font-size:clamp(8px,1.9vw,12px);font-weight:650;color:#fff;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(i)}</span>`).join('')}</div>`;
    }
    case 'game-library': {
      const games = toArr(s.games);
      const list = games.length ? games : ['Valorant','Minecraft'];
      return `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:center;width:100%;height:100%;overflow:hidden;">${list.map(g => `<span style="background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);padding:4px 10px;border-radius:20px;font-size:.7rem;color:#fff;font-weight:600;">${esc(g)}</span>`).join('')}</div>`;
    }
    case 'friend-code':
      return `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;width:100%;height:100%;"><span style="font-size:.65rem;opacity:0.55;">${esc(s.label || 'Friend Code')}</span><span style="font-size:1rem;font-weight:700;letter-spacing:1px;">${esc(s.code || 'YOUR-CODE')}</span></div>`;

    /* ═══ INTERACTIVE ═══ */
    case 'guestbook': {
      const wid = 'gb-' + widget.id;
      const who = JSON.stringify(String(ctx.user.username || ''));
      return `<div id="${wid}" style="display:flex;flex-direction:column;width:100%;height:100%;overflow:hidden;box-sizing:border-box;">
        <h4 style="margin:0 0 10px;font-size:.88rem;font-weight:700;">${esc(rc('title') || 'Leave a message')}</h4>
        <div id="${wid}-msgs" style="flex:1;overflow-y:auto;margin-bottom:8px;font-size:.74rem;display:flex;flex-direction:column;gap:8px;"></div>
        <input id="${wid}-name" placeholder="Name" style="width:100%;padding:7px 10px;margin-bottom:5px;border-radius:8px;border:1px solid rgba(255,255,255,0.15);background:rgba(0,0,0,0.3);color:#fff;font-size:.72rem;outline:none;box-sizing:border-box;font-family:inherit;">
        <textarea id="${wid}-text" placeholder="Message" rows="2" style="width:100%;padding:7px 10px;margin-bottom:5px;border-radius:8px;border:1px solid rgba(255,255,255,0.15);background:rgba(0,0,0,0.3);color:#fff;font-size:.72rem;outline:none;resize:none;font-family:inherit;box-sizing:border-box;"></textarea>
        <button id="${wid}-send" style="background:linear-gradient(135deg,#fff,#b0b0b0);color:#000;border:none;padding:7px;border-radius:8px;font-weight:700;font-size:.72rem;cursor:pointer;font-family:inherit;">Send</button>
        <div id="${wid}-state" style="min-height:14px;margin-top:5px;font-size:.64rem;opacity:0.8;color:#fff;"></div>
        <script>(function(){
          var u=${who};
          var msgs=document.getElementById('${wid}-msgs');
          var ni=document.getElementById('${wid}-name');
          var ti=document.getElementById('${wid}-text');
          var sb=document.getElementById('${wid}-send');
          var st=document.getElementById('${wid}-state');
          function say(t){ if(st) st.textContent=t||''; }
          function clean(v){ return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
          function paint(list){
            if(!list.length){ msgs.innerHTML='<div style="opacity:0.55;font-size:.7rem;">no messages yet</div>'; return; }
            msgs.innerHTML=list.map(function(m){
              return '<div><b style="color:#fff;">'+clean(m.author||'Anonymous')+'</b>: <span style="opacity:0.78;">'+clean(m.text)+'</span></div>';
            }).join('');
          }
          function load(){
            fetch('/api/guestbook?username='+encodeURIComponent(u),{cache:'no-store'})
              .then(function(r){ if(!r.ok) throw 0; return r.json(); })
              .then(function(a){ paint(Array.isArray(a)?a:[]); })
              .catch(function(){ msgs.innerHTML='<div style="opacity:0.6;font-size:.7rem;">guestbook could not load</div>'; });
          }
          sb.onclick=function(){
            var t=ti.value.trim();
            if(!t || sb.disabled) return;
            say('');
            sb.disabled=true; sb.textContent='sending...';
            fetch('/api/guestbook',{
              method:'POST',
              headers:{'Content-Type':'application/json'},
              cache:'no-store',
              body:JSON.stringify({username:u,text:t,author:(ni.value.trim()||'Anonymous')})
            }).then(function(r){
              return r.json().catch(function(){ return {}; }).then(function(d){
                if(!r.ok) throw new Error((d && (d.message||d.error))||'could not post');
                return d;
              });
            }).then(function(){
              ti.value='';
              say('posted');
              load();
            }).catch(function(e){
              say((e && e.message)||'could not post');
            }).then(function(){
              sb.disabled=false; sb.textContent='Send';
            });
          };
          load();
        })();<\/script>
      </div>`;
    }
    case 'mini-poll': {
      const opts = toArr(s.options);
      const list = opts.length ? opts : ['Yes','No'];
      return `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff;gap:8px;width:100%;height:100%;box-sizing:border-box;">
        <div style="font-weight:700;font-size:.85rem;text-align:center;">${esc(s.question || 'What do you think?')}</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;justify-content:center;">${list.map(o => `<button onclick="this.style.background='#fff';this.style.color='#000';" style="background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.25);color:#fff;padding:5px 12px;border-radius:8px;cursor:pointer;font-size:.72rem;font-weight:600;font-family:inherit;">${esc(o)}</button>`).join('')}</div>
      </div>`;
    }
    case 'flip-card':
      return `<div style="display:flex;align-items:center;justify-content:center;color:#fff;font-weight:600;font-size:.85rem;cursor:pointer;width:100%;height:100%;box-sizing:border-box;" onclick="(function(el){const f=el.dataset.front==='1';el.dataset.front=f?'0':'1';el.textContent=f?'${esc(s.front)}':'${esc(s.back)}';})(this)" data-front="1">${esc(s.front)}</div>`;
    case 'accordion': {
      const items = toArr(s.items);
      const list = items.length ? items : ['Item 1','Item 2','Item 3'];
      return `<div style="display:flex;flex-direction:column;gap:4px;width:100%;height:100%;overflow:auto;box-sizing:border-box;">${list.map(i => `<details style="background:rgba(255,255,255,0.06);border-radius:8px;padding:6px 10px;font-size:.78rem;color:#fff;"><summary style="cursor:pointer;font-weight:600;">${esc(i)}</summary><div style="padding-top:4px;opacity:0.75;">Content</div></details>`).join('')}</div>`;
    }
    case 'virtual-pet':
      return `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;color:#fff;font-weight:600;cursor:pointer;width:100%;height:100%;" onclick="(function(el){el.style.transform=el.style.transform.includes('scale(1.2)')?'rotate(0deg)':'scale(1.2) rotate(10deg)';})(this)"><span style="font-size:2rem;">◉◡◉</span><span style="font-size:.75rem;">${esc(s.name || 'Pet')}</span></div>`;
    case 'soundboard': {
      const sounds = toArr(s.sounds);
      return `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:center;width:100%;height:100%;overflow:hidden;box-sizing:border-box;">${(sounds.length ? sounds : ['🔊','🔔','🎵','🚀']).map((snd, i) => `<button onclick="try{new Audio('${esc(snd)}').play();}catch(e){}" style="background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);color:#fff;padding:8px 14px;border-radius:10px;cursor:pointer;font-weight:700;font-family:inherit;">${i + 1}</button>`).join('')}</div>`;
    }
    case 'mood-tracker': {
      const moods = { happy: '◕‿◕', sad: '◕︵◕', neutral: '◕_◕', angry: '◕皿◕', excited: '★‿★' };
      return `<div style="display:flex;align-items:center;justify-content:center;font-size:1.8rem;color:#fff;font-weight:700;width:100%;height:100%;">${moods[s.mood] || moods.happy}</div>`;
    }

    /* ═══ DECORATION ═══ */
    case 'divider':
    case 'section-divider':
      return `<div style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;"><hr style="border:none;border-top:${s.thickness || 2}px ${esc(s.style || 'solid')} ${esc(s.color || '#fff')};width:100%;margin:0;"></div>`;
    case 'shape': {
      const r = s.shape === 'circle' ? 'border-radius:50%;' : s.shape === 'square' ? '' : 'border-radius:14px;';
      return `<div style="width:100%;height:100%;background:${esc(s.color || '#fff')};${r}"></div>`;
    }

    /* ═══ ADVANCED ═══ */
    case 'code': {
      const html = String(s.html || '');
      const css = String(s.css || '');
      const js = String(s.js || '');
      if (!html && !css && !js) return `<div style="width:100%;height:100%;"></div>`;
      /* Sandboxed on purpose: srcdoc + sandbox="allow-scripts" (and no allow-same-origin)
         gives the widget an opaque origin, so it cannot read this page's localStorage
         (chromaticc_token), cookies or DOM, and cannot navigate the top window or submit forms. */
      /* Images are the one thing no file scanner can see inside hand-written
         markup, so the frame gets a policy instead: it may only load media from
         this site's blob store, where every file already passed the upload
         gate. That holds for CSS url() and for anything the widget's own JS
         builds at runtime. data: is excluded too — base64 is still an image. */
      const mediaPolicy = "default-src 'none'; script-src 'unsafe-inline'; " +
        "style-src 'unsafe-inline'; img-src https://*.blob.vercel-storage.com; " +
        "media-src https://*.blob.vercel-storage.com; connect-src https:";
      const doc = '<!doctype html><html><head><meta charset="utf-8">' +
        '<meta http-equiv="Content-Security-Policy" content="' + mediaPolicy + '">' +
        '<style>html,body{margin:0;min-height:100%;background:transparent;color:#fff;' +
        'font-family:Inter,system-ui,sans-serif;box-sizing:border-box}' +
        '*,*::before,*::after{box-sizing:border-box}a{color:inherit}</style>' +
        (css ? '<style>' + css + '</style>' : '') +
        '</head><body>' + html +
        (js ? '<script>' + js + '</script>' : '') +
        '</body></html>';
      return `<iframe class="chroma-code-frame" title="custom code widget" loading="lazy" referrerpolicy="no-referrer" sandbox="allow-scripts" style="width:100%;height:100%;min-height:40px;border:0;display:block;background:transparent;" srcdoc="${esc(doc)}"></iframe>`;
    }
    case 'custom-cursor':
      return `<style>body{cursor:url('${esc(s.url)}'),auto;}</style>`;
    case 'font-selector':
      return `<style>body * { font-family: '${esc(s.font)}', sans-serif !important; }</style>`;
    case 'theme-switcher': {
      const themes = toArr(s.themes).length ? toArr(s.themes) : ['dark','light'];
      return `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:center;width:100%;height:100%;">
        ${themes.map(t => `<button onclick="document.documentElement.setAttribute('data-theme','${esc(t)}')" style="background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.14);color:#fff;padding:5px 12px;border-radius:8px;cursor:pointer;font-size:.72rem;font-weight:600;text-transform:capitalize;font-family:inherit;">${esc(t)}</button>`).join('')}
      </div>`;
    }
    case 'page-indicator': {
      const total = s.total || 3, current = s.current || 1;
      return `<div style="display:flex;align-items:center;justify-content:center;gap:6px;width:100%;height:100%;">${Array.from({length: total}, (_, i) => `<span style="width:8px;height:8px;border-radius:50%;background:${i === current - 1 ? '#fff' : 'rgba(255,255,255,0.25)'};"></span>`).join('')}</div>`;
    }

    /* ═══ FUN ═══ */
    case 'sparkle-button':
      return `<div style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;"><button onclick="(function(el){for(let i=0;i<20;i++){const s=document.createElement('span');s.textContent='✦';s.style.cssText='position:fixed;left:'+el.getBoundingClientRect().left+'px;top:'+el.getBoundingClientRect().top+'px;font-size:'+(10+Math.random()*20)+'px;pointer-events:none;transition:all 1s ease;color:#fff;';document.body.appendChild(s);const a=Math.random()*Math.PI*2,r=60+Math.random()*100;setTimeout(()=>{s.style.transform='translate('+Math.cos(a)*r+'px,'+Math.sin(a)*r+'px)';s.style.opacity='0';},10);setTimeout(()=>s.remove(),1100);}})(this)" style="background:linear-gradient(135deg,#fff,#b0b0b0);color:#000;border:none;padding:10px 22px;border-radius:12px;cursor:pointer;font-weight:800;font-size:.82rem;font-family:inherit;">${esc(s.label || 'Sparkle!')}</button></div>`;
    case 'confetti-button':
      return `<div style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;"><button onclick="(function(el){const colors=['#fff','#e6e6e6','#b8b8b8','#8a8a8a','#4a4a4a'];for(let i=0;i<40;i++){const c=document.createElement('div');c.style.cssText='position:fixed;left:'+el.getBoundingClientRect().left+'px;top:'+el.getBoundingClientRect().top+'px;width:8px;height:8px;background:'+colors[i%colors.length]+';pointer-events:none;transition:all 1.5s ease;';document.body.appendChild(c);const a=Math.random()*Math.PI*2,r=80+Math.random()*180;setTimeout(()=>{c.style.transform='translate('+Math.cos(a)*r+'px,'+(Math.sin(a)*r+120)+'px) rotate('+(Math.random()*720)+'deg)';c.style.opacity='0';},10);setTimeout(()=>c.remove(),1600);}})(this)" style="background:linear-gradient(135deg,#fff,#b0b0b0);color:#000;border:none;padding:10px 22px;border-radius:12px;cursor:pointer;font-weight:800;font-size:.82rem;font-family:inherit;">${esc(s.label || 'Confetti!')}</button></div>`;
    case 'matrix-rain': {
      const wid = widget.id;
      return `<canvas id="mr-${wid}" style="width:100%;height:100%;background:#000;border-radius:inherit;display:block;"></canvas>
        <script>(function(){const c=document.getElementById('mr-${wid}');if(!c)return;const ctx=c.getContext('2d');const chars='01';const fs=14;function resize(){c.width=c.offsetWidth;c.height=c.offsetHeight;}resize();window.addEventListener('resize',resize);const cols=Math.floor(c.width/fs);const drops=Array(cols).fill(0);function draw(){ctx.fillStyle='rgba(0,0,0,0.05)';ctx.fillRect(0,0,c.width,c.height);ctx.fillStyle='${esc(s.color || '#c8c8d2')}';ctx.font=fs+'px monospace';for(let i=0;i<drops.length;i++){ctx.fillText(chars[Math.floor(Math.random()*chars.length)],i*fs,drops[i]*fs);if(drops[i]*fs>c.height&&Math.random()>0.975)drops[i]=0;drops[i]++;}}setInterval(draw,50);})();<\/script>`;
    }

    default:
      return `<div style="display:flex;align-items:center;justify-content:center;width:100%;height:100%;font-size:.72rem;opacity:0.5;border:1px dashed currentColor;border-radius:8px;">${esc(widget.type)}</div>`;
  }
}

/* ═════════ MAIN HANDLER ═════════ */
export default async function handler(req, res) {
  await userSchema;

  /* ── wildcard usernames: chrx.chromati.cc.cd → /chrx ── */
  const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
  const hostname = hostHeader.split(':')[0].toLowerCase();
  const wildcardBases = String(process.env.PROFILE_WILDCARD_DOMAINS || 'chromati.cc.cd')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const reservedSubs = new Set(['www', 'api', 'app', 'admin', 'dashboard', 'mail', 'cdn', 'assets', 'static', 'report', 'account', 'accounts']);
      let subdomainUser = '';
  let wildcardBase = wildcardBases[0] || '';
  for (const base of wildcardBases) {
    if (!hostname.endsWith('.' + base)) continue;
    const sub = hostname.slice(0, hostname.length - base.length - 1);
    if (!sub || sub.includes('.') || reservedSubs.has(sub)) continue;
    subdomainUser = sub;
    wildcardBase = base;
    break;
  }
  const onSubdomain = !!subdomainUser;

  const url = new URL(req.url, `http://${hostHeader || 'localhost'}`);
  const segments = url.pathname.split('/').filter(Boolean);

  /* ═════════ PASTES: /p/<id> ═════════
     A paste is text, so it is rendered escaped inside a <pre> and nothing else
     runs on this origin. It is served here because the catch-all already sends
     every non-API path to this file, and the API is capped at seven files. */
  if (!onSubdomain && segments.length === 2 && String(segments[0]).toLowerCase() === 'p') {
    let pasteId = '';
    try { pasteId = decodeURIComponent(segments[1] || '').toLowerCase(); } catch (e) { pasteId = ''; }
    return await renderPaste(res, pasteId);
  }

  let slug, pageSlug;
  if (onSubdomain) {
    if (segments.length > 1) { res.statusCode = 404; return res.end(); }
    slug = subdomainUser.replace(/[^a-z0-9_.-]/g, '');
    pageSlug = segments[0] ? decodeURIComponent(segments[0]).toLowerCase() : '';
  } else {
    if (segments.length < 1 || segments.length > 2) { res.statusCode = 404; return res.end(); }
    slug = decodeURIComponent(segments[0]).toLowerCase();
    pageSlug = segments[1] ? decodeURIComponent(segments[1]).toLowerCase() : '';
  }

  try {
    let userRow = null;
    try {
      const r = await pool.query(
        `SELECT id, username, alias, created_at, banned_until, banned_permanent,
                ban_reason, ban_keep_profile, terminated, profile_data, discord_id
         FROM users WHERE (LOWER(username) = $1 OR LOWER(alias) = $1) AND deleted_at IS NULL LIMIT 1`,
        [slug]
      );
      userRow = r.rows[0];
    } catch (e) {
      console.warn('[profile] full user query failed:', e.message);
      const r = await pool.query(`SELECT id, username, created_at FROM users WHERE LOWER(username) = $1 AND deleted_at IS NULL LIMIT 1`, [slug]);
      userRow = r.rows[0];
    }

    if (!userRow) { res.statusCode = 404; return res.end(); }
    if (userRow.terminated) {
      res.statusCode = 404;
      res.setHeader('Cache-Control', 'no-store');
      return res.end();
    }

    let profileData = {};
    if (userRow.profile_data) {
      profileData = typeof userRow.profile_data === 'string'
        ? JSON.parse(userRow.profile_data)
        : userRow.profile_data;
    }

    const hidden = profileData.hidden || {};
    const hiddenOn = hidden.enabled === true;
    const isRealUsername = slug === userRow.username.toLowerCase();
    const isAlias = !!userRow.alias && slug === userRow.alias.toLowerCase();
    /* hidden mode hides the real handle unless the owner turns the 404 off */
    if (hiddenOn && hidden['404RealUsername'] !== false && isRealUsername && !isAlias) {
      res.statusCode = 404; return res.end();
    }
    /* the alias is the public identity: name and, once saved, the url */
    const storedAlias = cleanAlias(userRow.alias);
    const generatedAlias = hiddenOn ? hiddenAliasFor(userRow, hidden) : '';
    const shownAlias = hiddenOn ? (storedAlias || generatedAlias) : '';
    const publicSlug = (hiddenOn && storedAlias) ? storedAlias : userRow.username;
    const publicName = shownAlias || profileData.displayName || userRow.username;

    const isBanned = userRow.banned_permanent === true
      || (!!userRow.banned_until && new Date(userRow.banned_until).getTime() > Date.now());
    /* A ban takes the page off the web for its whole duration: no banner, no
       "keep profile" exception, nothing to link to or screenshot. The account
       and every session are locked server-side as well, so this is not only a
       hidden page. no-store so a stale 404 can never outlive the ban. */
    if (isBanned) {
      res.statusCode = 404;
      res.setHeader('Cache-Control', 'no-store');
      return res.end();
    }

    let layoutData = { layout: [], settings: {} };
    try {
      const layoutRow = (await pool.query(`SELECT layout_data FROM profiles WHERE user_id = $1`, [userRow.id])).rows[0];
      if (layoutRow?.layout_data) {
        layoutData = typeof layoutRow.layout_data === 'string' ? JSON.parse(layoutRow.layout_data) : layoutRow.layout_data;
      }
    } catch (e) { console.warn('[profile] layout fetch failed:', e.message); }

    const settings = layoutData.settings || {};
    settings.background = settings.background || {};
    settings.aurora = settings.aurora || { enabled: false };

    /* wildcard subdomains are opt-out: owners can keep their page off <name>.<base> */
    if (onSubdomain && settings.wildcard === false) {
      const target = `https://${wildcardBase}/${encodeURIComponent(publicSlug)}${pageSlug ? '/' + encodeURIComponent(pageSlug) : ''}`;
      res.statusCode = 302;
      res.setHeader('Location', target);
      res.setHeader('Cache-Control', 'no-store');
      return res.end();
    }

    /* ── extra pages: /username/slug ── */
    const sitePages = Array.isArray(settings.pages)
      ? settings.pages.filter(p => p && typeof p === 'object' && p.slug)
      : [];
    const activePage = pageSlug
      ? sitePages.find(p => String(p.slug).toLowerCase() === pageSlug)
      : null;
    if (pageSlug && !activePage) { res.statusCode = 404; return res.end(); }
    const activeWidgets = activePage ? activePage.layout : layoutData.layout;
    const widgets = Array.isArray(activeWidgets) ? activeWidgets : [];

    // Manual badges from DB
    let manualBadges = [];
    try {
      const br = await pool.query(`SELECT badge_id FROM user_badges WHERE user_id = $1`, [userRow.id]);
      manualBadges = br.rows.map(r => r.badge_id);
    } catch (e) {}

    // Auto badges
    const autoBadges = computeAutoBadges(userRow, profileData, widgets);

    // Union
    let badges = Array.from(new Set([...manualBadges, ...autoBadges]));

    // hidden mode can keep its own badge off the page
    if (hiddenOn && hidden.hideBadge === true) badges = badges.filter(b => b !== 'hidden');

    pool.query(`UPDATE profiles SET view_count = COALESCE(view_count, 0) + 1 WHERE user_id = $1`, [userRow.id]).catch(() => {});
    // Fetch updated view count for widget rendering
    let currentViews = 0;
    try {
      const vr = await pool.query(`SELECT view_count FROM profiles WHERE user_id = $1`, [userRow.id]);
      currentViews = vr.rows[0]?.view_count || 0;
    } catch (e) {}

    /* Follow counts are public and shown on the card. A deploy that predates
       the follows table still renders — it just shows zero. */
    let followerCount = 0, followingCount = 0;
    try {
      const [fr, fg] = await Promise.all([
        pool.query('SELECT COUNT(*)::int AS n FROM follows WHERE following_id = $1', [userRow.id]),
        pool.query('SELECT COUNT(*)::int AS n FROM follows WHERE follower_id = $1', [userRow.id])
      ]);
      followerCount = fr.rows[0]?.n || 0;
      followingCount = fg.rows[0]?.n || 0;
    } catch (e) {}

    const avatar = profileData.avatar
      || `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(publicSlug)}&backgroundColor=1a1a1a&textColor=ffffff`;

    /* ── Discord presence fetch ── */
    let discordPresence = null;
    const BOT_URL = (process.env.CHROMATICC_BOT_URL || 'https://chronic-bot.onrender.com').replace(/\/+$/, '');
    const discordId = profileData.discordId || userRow.discord_id;

    if (discordId) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      try {
        const r = await fetch(`${BOT_URL}/presence/${discordId}?_=${Date.now()}`, { signal: controller.signal });
        if (r.ok) {
          discordPresence = await r.json();
          if (!discordPresence.userId) discordPresence = null;
        }
      } catch (e) {
        // silent
      } finally {
        clearTimeout(timeout);
      }
    }

    const ctx = {
      stack: String((settings || {}).layoutMode || '').toLowerCase() === 'stack',
      host: req.headers.host || 'localhost',
      user: {
        username: publicSlug,
        displayName: publicName,
        avatar,
        views: currentViews,
        createdAt: userRow.created_at,
      },
      profile: {
        displayName: publicName,
        tagline: profileData.tagline || '',
        bio: profileData.bio || '',
        location: profileData.location || '',
        pronouns: profileData.pronouns || '',
        avatar,
        socials: profileData.socials || [],
        discordId: discordId || null,
      },
      discord: discordPresence || {},
      stats: { views: currentViews, widgets: widgets.length, followers: followerCount, following: followingCount },
      badges,
      badgeStyle: (profileData.badgeStyle && typeof profileData.badgeStyle === 'object') ? profileData.badgeStyle : {},
    };

    const widgetsHTML = widgets.map(w => renderWidget(w, ctx)).join('\n');

    /* the card can carry its own follow pill. when it does, the floating one
       would only repeat it, so it stays for pages that have no such card. */
    const cardsFollow = (list) => (Array.isArray(list) ? list : []).some(w => {
      if (!w) return false;
      if (w.type === 'profile-card' && (w.settings || {}).showFollow !== false) return true;
      return cardsFollow(w.children);
    });
    const cardFollowShown = cardsFollow(layoutData.layout) || sitePages.some(p => cardsFollow(p.layout));

    /* ── pages: every page lives on one deck you can scroll, swipe or arrow through ── */
    const basePath = onSubdomain ? '' : '/' + encodeURIComponent(publicSlug);
    const deckDirection = ['up', 'down', 'left', 'right'].includes(String(settings.deckDirection)) ? String(settings.deckDirection) : 'down';
    const deckGlyph = { down: '&#8595;', up: '&#8593;', left: '&#8592;', right: '&#8594;' }[deckDirection];
    const deckEntries = [{ slug: '', title: settings.homeTitle || 'home', widgets: Array.isArray(layoutData.layout) ? layoutData.layout : [] }]
      .concat(sitePages.map(p => ({
        slug: String(p.slug).toLowerCase(),
        title: String(p.title || p.slug),
        widgets: Array.isArray(p.layout) ? p.layout : []
      })));
    const deckIndex = activePage ? Math.max(1, deckEntries.findIndex(p => p.slug === String(activePage.slug).toLowerCase())) : 0;
    const deckMode = sitePages.length > 0;
    const pageNavHTML = sitePages.length && settings.pageNav !== 'off'
      ? `<nav class="pnav" aria-label="Pages">
          <a class="pnav-brand" href="${basePath || '/'}">${esc(publicName)}</a>
          <div class="pnav-tabs">
            <a class="pnav-tab${activePage ? '' : ' on'}" data-deck="0" href="${basePath || '/'}">home</a>
            ${sitePages.map((p, i) => `<a class="pnav-tab${activePage === p ? ' on' : ''}" data-deck="${i + 1}" href="${basePath}/${esc(String(p.slug).toLowerCase())}">${esc(p.title || p.slug)}</a>`).join('')}
          </div>
        </nav>`
      : '';
    const canvasHTML = `<div class="profile-canvas${pageNavHTML ? ' with-nav' : ''}">${widgetsHTML}</div>`;
    const showPageDots = settings.pageDots !== false;
    const deckHTML = deckMode
      ? `<div class="page-deck${pageNavHTML ? ' with-nav' : ''}" id="pageDeck" data-index="${deckIndex}" data-base="${esc(basePath)}" data-dir="${deckDirection}">
          ${showPageDots ? `<div class="deck-dots">${deckEntries.map((p, i) => `<button class="deck-dot${i === deckIndex ? ' on' : ''}" type="button" data-go="${i}" aria-label="Page ${i + 1}: ${esc(p.title)}"></button>`).join('')}</div>` : ''}
          ${deckEntries.map((p, i) => `<section class="page-slide${i === deckIndex ? ' on' : ''}" data-slug="${esc(p.slug)}" aria-hidden="${i === deckIndex ? 'false' : 'true'}">
            ${p.widgets.map(w => renderWidget(w, ctx)).join('\n')}
          </section>`).join('')}
          <div class="deck-hint" aria-hidden="true">${deckGlyph} scroll \u00b7 swipe \u00b7 arrows</div>
        </div>`
      : '';

    /* ── Custom font: opt-in only, inherited — it never forces itself over a widget's own font ── */
    let fontLink = '', fontCSS = '';
    const customFont = (settings.customFont && typeof settings.customFont === 'object') ? settings.customFont : {};
    const builtInFonts = ['inter', 'arial', 'georgia', 'helvetica', 'system-ui', 'sans-serif', 'serif', 'monospace'];
    const cleanFontName = v => String(v || '').replace(/[^a-zA-Z0-9 \-]/g, '').trim().slice(0, 60);
    const customFontName = cleanFontName(customFont.family);
    const themeFontName = cleanFontName(settings.fontFamily);
    /* a custom font has to be named; the old dropdown only counts when it is not a system font */
    const pageFont = customFontName || (themeFontName && !builtInFonts.includes(themeFontName.toLowerCase()) ? themeFontName : '');
    if (pageFont) {
      const rawFontUrl = String(customFont.url || '');
      const safeFontUrl = /^https:\/\/fonts\.googleapis\.com\//i.test(rawFontUrl) ? rawFontUrl : '';
      const href = safeFontUrl || ('https://fonts.googleapis.com/css2?family=' + encodeURIComponent(pageFont).replace(/%20/g, '+') + ':wght@300;400;500;600;700;800;900&display=swap');
      fontLink = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="${esc(href)}">`;
      /* body only and no !important: per-widget font-family (inline on the wrapper) still wins */
      fontCSS = `<style>html body{font-family:'${pageFont}',Inter,system-ui,sans-serif;}</style>`;
    }

    /* ── Global styles ── */
    let globalStyles = '';
    globalStyles += fontLink;
    if (settings.cursor) globalStyles += `<style>body{cursor:url('${settings.cursor}'),auto;}</style>`;
    if (settings.favicon) globalStyles += `<link rel="icon" href="${settings.favicon}">`;
    else globalStyles += `<link rel="icon" type="image/svg+xml" href="/chromaticc-cat.svg">`;

    /* ── Background ── */
    let bodyStyle = 'background:#000;';
    if (settings.background && settings.background.value) {
      const bg = settings.background;
      const raw = String(bg.value).trim();
      let rule = '';
      if (/^(https?:\/\/|blob:|data:)/i.test(raw)) rule = `url('${raw}') center/cover fixed`;
      else if (bg.type === 'image' || bg.type === 'video') rule = `url('${raw}') center/cover fixed`;
      else rule = raw;
      bodyStyle = `background:${rule} !important;`;
    }

    /* ── Darken overlay ── */
    const darkenAmt = Math.max(0, Math.min(100, parseInt(settings.backgroundDarken) || 0));
    const darkenOverlay = darkenAmt > 0
      ? `<div style="position:fixed;inset:0;z-index:-1;pointer-events:none;background:rgba(0,0,0,${(darkenAmt/100).toFixed(2)});"></div>`
      : '';

    const auroraCSS = settings.aurora.enabled ? buildChromaticcCSS(settings.aurora) : '';

    /* ── Click to enter ── */
    let clickEnterHTML = '';
const hasClickEnterWidget = widgets.some(w => w.type === 'click-enter');
const enterAudioUrl = settings.clickAudioUrl || settings.audioUrl || '';
/* a link in the field is the intent. Browsers will not start sound without a
   gesture anyway, so autoplay-off is not a reason to render no player at all. */
const shouldPlayAudio = !!enterAudioUrl;
/* no crossorigin here: a link served without CORS headers refuses to load (and
   so refuses to play) once the media request is made in CORS mode */
const enterAudioHTML = shouldPlayAudio
  ? `<audio id="clickEnterAudio" src="${esc(enterAudioUrl)}" preload="auto" loop playsinline webkit-playsinline style="position:fixed;top:0;left:0;width:1px;height:1px;opacity:0.001;pointer-events:none;"></audio>`
  : '';
if (settings.clickToEnter && !hasClickEnterWidget) {
  clickEnterHTML = `
    ${enterAudioHTML}
    <div id="globalClickEnter" style="position:fixed;inset:0;background:rgba(0,0,0,0.96);display:flex;align-items:center;justify-content:center;z-index:9998;cursor:pointer;flex-direction:column;gap:16px;font-family:Inter,sans-serif;-webkit-tap-highlight-color:transparent;">
      <div style="font-size:1.4rem;font-weight:800;color:#fff;text-align:center;padding:0 20px;">${esc(settings.clickEnterMessage || 'Click anywhere to enter')}</div>
      <div style="font-size:0.75rem;color:rgba(255,255,255,0.5);">tap to continue</div>
    </div>
    <script>
      (function(){
        var overlay = document.getElementById('globalClickEnter');
        var audio = document.getElementById('clickEnterAudio');
        var dismissed = false;
        function dismiss() {
          if (dismissed) return;
          dismissed = true;
          try { document.dispatchEvent(new CustomEvent('chroma-entered')); } catch(e) {}
          if (audio) {
            audio.volume = 1; audio.muted = false;
            try { var p = audio.play(); if (p && p.then) p.catch(function(){ setTimeout(function(){ audio.play().catch(function(){}); },100); }); } catch(e){}
          }
          overlay.style.transition = 'opacity 0.3s';
          overlay.style.opacity = '0';
          overlay.style.pointerEvents = 'none';
          setTimeout(function(){ overlay.style.display = 'none'; }, 300);
        }
        overlay.addEventListener('touchend', dismiss, { once: true });
        overlay.addEventListener('click', dismiss, { once: true });
        overlay.addEventListener('pointerup', dismiss, { once: true });
      })();
    <\/script>`;
} else if (shouldPlayAudio) {
  /* the same audio with no enter screen: browsers will not start sound on their
     own, so the first tap, click or key starts the track */
  clickEnterHTML = `${enterAudioHTML}
    <script>
      (function(){
        var audio = document.getElementById('clickEnterAudio');
        if (!audio) return;
        function start(){
          try { audio.volume = 1; audio.muted = false; var p = audio.play(); if (p && p.catch) p.catch(function(){}); } catch(e){}
        }
        ['pointerdown','keydown','touchstart'].forEach(function(k){
          document.addEventListener(k, start, { once: true, passive: true });
        });
      })();
    <\/script>`;
}

    /* ── Promo footer (opt-in) ── */
    let promoHTML = '';
    if (settings.promo && settings.promo.enabled === true) {
      promoHTML = `<div id="chromaPromo" style="position:fixed;bottom:16px;right:16px;z-index:9997;background:rgba(0,0,0,0.94);border:1px solid rgba(255,255,255,0.14);border-radius:16px;padding:12px 16px;font-family:Inter,sans-serif;font-size:0.75rem;color:#fff;max-width:280px;backdrop-filter:blur(20px);display:flex;align-items:center;gap:10px;box-shadow:0 12px 40px rgba(0,0,0,0.6);">
        <div style="flex:1;line-height:1.4;">Made with <b>Chromaticc</b>! Join users today and make your own link in bio page!</div>
        <button onclick="this.parentElement.remove();try{localStorage.setItem('chromaPromoDismissed_${esc(publicSlug)}','1')}catch(e){}" style="background:none;border:none;color:rgba(255,255,255,0.5);cursor:pointer;font-size:1.1rem;padding:0 4px;flex-shrink:0;">×</button>
      </div>
      <script>try{if(localStorage.getItem('chromaPromoDismissed_${esc(publicSlug)}')){document.getElementById('chromaPromo').remove();}}catch(e){}<\/script>`;
    }

    /* ── SEO ── */
    const seo = profileData.seo || {};
    const pageTitle = (seo.title || `${publicName} — Chromaticc`) + (activePage ? ` · ${activePage.title || activePage.slug}` : '');
    const pageDesc = seo.description || profileData.tagline || `Check out ${publicName}'s profile on Chromaticc`;
    const themeColor = seo.themeColor || '#000001';
    const isIndexable = seo.indexable !== false;
    /* unfurlers (Discord, Slack, iMessage) will not load a relative og:image */
    const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim() || 'https';
    const origin = `${proto}://${hostHeader}`;
    const absUrl = (u) => {
      const raw = String(u || '').trim();
      if (!raw) return '';
      if (/^https?:\/\//i.test(raw)) return raw.replace(/^http:\/\//i, 'https://');
      if (raw.startsWith('//')) return 'https:' + raw;
      return origin + '/' + raw.replace(/^\/+/, '');
    };
    /* Discord needs a raster image: an svg avatar draws nothing, so use the site logo instead */
    const isRasterImage = (u) => !!u && !/\.svg(\?|#|$)/i.test(u) && !/dicebear\.com\/[^?]*svg/i.test(u);
    const userOgImage = absUrl(seo.ogImage || profileData.avatar);
    const ogImage = isRasterImage(userOgImage) ? userOgImage : absUrl('Chromaticc.png');
    const canonical = origin + (basePath || '') + (activePage ? '/' + encodeURIComponent(String(activePage.slug).toLowerCase()) : '/');

    const html = `<!DOCTYPE html>
<html lang="en"${ctx.stack ? ' data-layout="stack"' : ''}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<title>${esc(pageTitle)}</title>
<meta name="description" content="${esc(pageDesc)}">
<link rel="canonical" href="${esc(canonical)}">
<meta name="theme-color" content="${esc(themeColor)}">
${isIndexable ? '' : '<meta name="robots" content="noindex,nofollow">'}
<meta property="og:title" content="${esc(seo.ogTitle || pageTitle)}">
<meta property="og:description" content="${esc(seo.ogDesc || pageDesc)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:site_name" content="Chromaticc">
<meta property="og:image" content="${esc(ogImage)}">
${/^https:/i.test(ogImage) ? `<meta property="og:image:secure_url" content="${esc(ogImage)}">` : ''}
<meta property="og:image:alt" content="${esc(publicName)} on Chromaticc">
<meta property="og:type" content="profile">
<meta name="twitter:card" content="${esc(seo.twitterCard || 'summary_large_image')}">
<meta name="twitter:title" content="${esc(seo.ogTitle || pageTitle)}">
<meta name="twitter:description" content="${esc(seo.ogDesc || pageDesc)}">
<meta name="twitter:image" content="${esc(ogImage)}">
<meta name="twitter:image:alt" content="${esc(publicName)} on Chromaticc">
${globalStyles}
${GLOBAL_WIDGET_CSS}
${fontCSS}
${auroraCSS}
<style>
  *{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent;}
  html,body{overflow:hidden;height:100%;font-family:'Inter',system-ui,sans-serif;color:#fff;}
  .profile-canvas{position:relative;width:100vw;height:100vh;overflow:hidden;}
  a{color:inherit;-webkit-tap-highlight-color:transparent;}
  img{max-width:100%;}
  /* profile card — the hero at the top of a page */
  .pc-soc{transition:transform .18s ease,background .18s ease,border-color .18s ease;}
  .pc-soc:hover,.pc-soc:focus-visible{transform:translateY(-2px);background:rgba(255,255,255,.16);border-color:rgba(255,255,255,.3);}
  .pc-stats{display:inline-flex;align-items:stretch;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.05);border-radius:999px;overflow:hidden;-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);}
  .pc-stat{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;min-width:68px;padding:8px 13px;}
  .pc-stat+.pc-stat{border-left:1px solid rgba(255,255,255,.1);}
  .pc-stat b{font-size:.86rem;font-weight:800;letter-spacing:-.01em;line-height:1;font-variant-numeric:tabular-nums;color:#fff;}
  .pc-stat span{font-size:.5rem;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:rgba(255,255,255,.42);line-height:1;}
  @media(prefers-reduced-motion:reduce){.pc-soc{transition:none;}}
  @media(max-width:768px){ .profile-canvas{font-size:90%;} }
  /* page tabs */
  .pnav{position:fixed;top:0;left:0;right:0;height:54px;z-index:9990;display:flex;align-items:center;gap:14px;padding:0 16px;background:rgba(0,0,0,.6);-webkit-backdrop-filter:blur(18px) saturate(1.2);backdrop-filter:blur(18px) saturate(1.2);border-bottom:1px solid rgba(255,255,255,.1);font-family:Inter,system-ui,sans-serif;overflow-x:auto;scrollbar-width:none;}
  .pnav::-webkit-scrollbar{display:none;}
  .pnav-brand{font-size:.8rem;font-weight:800;letter-spacing:-.02em;color:#fff;text-decoration:none;white-space:nowrap;}
  .pnav-tabs{display:flex;gap:4px;margin-left:auto;}
  .pnav-tab{font-size:.72rem;color:rgba(255,255,255,.55);text-decoration:none;padding:6px 11px;border-radius:99px;white-space:nowrap;border:1px solid transparent;transition:color .2s,background .2s;}
  .pnav-tab:hover{color:#fff;background:rgba(255,255,255,.08);}
  .pnav-tab.on{color:#000;background:#fff;font-weight:700;}
  .profile-canvas.with-nav{height:calc(100vh - 54px);margin-top:54px;}
  /* stack layout — the botghost-style page the builder publishes */
  html[data-layout="stack"] .profile-canvas{width:100%;max-width:600px;margin:0 auto;height:100vh;height:100dvh;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column;gap:10px;padding:26px 16px 48px;}
  html[data-layout="stack"] .profile-canvas.with-nav{height:calc(100dvh - 54px);margin-top:54px;}
  html[data-layout="stack"] .profile-canvas .chroma-widget,
  html[data-layout="stack"] .page-slide .chroma-widget{position:relative!important;left:auto!important;top:auto!important;width:100%!important;height:auto!important;transform:none!important;}
  /* a top-level block keeps its full height instead of being squeezed by the column */
  html[data-layout="stack"] .profile-canvas > .chroma-widget,
  html[data-layout="stack"] .page-slide > .chroma-widget{flex:none!important;}
  html[data-layout="stack"] .page-slide{overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column;gap:10px;padding:26px 16px 48px;}
  /* page deck — one page per screen, scroll / swipe / arrow to move */
  .page-deck{position:fixed;inset:0;overflow:hidden;z-index:1;}
  .page-deck.with-nav{top:54px;}
  .page-slide{position:absolute;inset:0;width:100%;height:100%;overflow:hidden;opacity:0;pointer-events:none;transition:opacity .42s ease,transform .6s cubic-bezier(.22,1,.36,1);will-change:opacity,transform;}
  .page-slide.on{opacity:1;pointer-events:auto;}
  .deck-dots{position:fixed;right:12px;top:50%;transform:translateY(-50%);z-index:9991;display:flex;flex-direction:column;gap:7px;}
  .deck-dot{width:8px;height:8px;padding:0;border-radius:50%;border:1px solid rgba(255,255,255,.6);background:transparent;cursor:pointer;display:block;transition:transform .25s,background .25s,border-color .25s;}
  .deck-dot.on{background:#fff;border-color:#fff;transform:scale(1.3);}
  .deck-hint{position:fixed;left:50%;bottom:42px;transform:translateX(-50%);z-index:9991;font:600 9px/1 Inter,system-ui,sans-serif;letter-spacing:.18em;text-transform:uppercase;color:rgba(255,255,255,.45);pointer-events:none;transition:opacity .6s;text-shadow:0 1px 8px rgba(0,0,0,.5);}
  .deck-hint.off{opacity:0;}
  @media(prefers-reduced-motion:reduce){.page-slide{transition:opacity .18s;}}
  @media(max-width:640px){ .pnav-brand{display:none;} .pnav{padding:0 10px;} .pnav-tabs{margin-left:0;} }
</style>
</head>
<body style="${bodyStyle}">
  <template id="memberBadgeTpl">${renderBadges(['member'], 22, ctx.badgeStyle)}</template>
  ${darkenOverlay}
  ${clickEnterHTML}
  ${pageNavHTML}
  ${deckHTML || canvasHTML}
  ${promoHTML}
  <script>
  (function(){
    document.querySelectorAll('.audio-viz-canvas').forEach(function(canvas){
      const ctx = canvas.getContext('2d');
      const audio = new Audio(canvas.dataset.src || '');
      audio.crossOrigin = 'anonymous';
      const color = canvas.dataset.color || '#fff';
      let started = false, audioCtx, analyser, source;
      function start(){
        if(started) return; started = true;
        if(!audioCtx){
          audioCtx = new (window.AudioContext || window.webkitAudioContext)();
          analyser = audioCtx.createAnalyser();
          try { source = audioCtx.createMediaElementSource(audio); source.connect(analyser); analyser.connect(audioCtx.destination); } catch(e){}
        }
        canvas.width = canvas.offsetWidth;
        canvas.height = canvas.offsetHeight;
        const buf = analyser.frequencyBinCount;
        const data = new Uint8Array(buf);
        function draw(){
          requestAnimationFrame(draw);
          analyser.getByteFrequencyData(data);
          ctx.clearRect(0,0,canvas.width,canvas.height);
          ctx.fillStyle = color;
          const bw = (canvas.width / buf) * 2.5;
          let x = 0;
          for(let i=0;i<buf;i++){ const h=(data[i]/255)*canvas.height; ctx.fillRect(x,canvas.height-h,bw,h); x+=bw+1; }
        }
        audio.play().catch(()=>{});
        draw();
      }
      canvas.addEventListener('click', start);
    });
  })();
  <\/script>
  <script>
  (function(){
    var deck = document.getElementById('pageDeck');
    if (!deck) return;
    var slides = Array.prototype.slice.call(deck.querySelectorAll('.page-slide'));
    if (slides.length < 2) return;
    var idx = Math.max(0, Math.min(slides.length - 1, parseInt(deck.getAttribute('data-index'), 10) || 0));
    var base = deck.getAttribute('data-base') || '';
    var tabs = Array.prototype.slice.call(document.querySelectorAll('.pnav-tab[data-deck]'));
    var dots = Array.prototype.slice.call(deck.querySelectorAll('.deck-dot'));
    var hint = deck.querySelector('.deck-hint');
    var dir = deck.getAttribute('data-dir') || 'down';
    var axis = (dir === 'right' || dir === 'left') ? 'x' : 'y';
    var reverse = (dir === 'up' || dir === 'left');
    var lock = 0, acc = 0, accTimer = null;
    function sync(){
      slides.forEach(function(s, i){
        s.classList.toggle('on', i === idx);
        s.setAttribute('aria-hidden', i === idx ? 'false' : 'true');
        var off = i < idx ? -6 : 6;
        if (reverse) off = -off;
        s.style.transform = i === idx ? 'translate3d(0,0,0)' : (axis === 'x' ? 'translate3d(' + off + '%,0,0)' : 'translate3d(0,' + off + '%,0)');
      });
      tabs.forEach(function(t){ t.classList.toggle('on', (parseInt(t.getAttribute('data-deck'), 10) || 0) === idx); });
      dots.forEach(function(d, i){
        d.classList.toggle('on', i === idx);
        if (i === idx) d.setAttribute('aria-current', 'true'); else d.removeAttribute('aria-current');
      });
      try {
        var slug = slides[idx].getAttribute('data-slug');
        var target = base + (slug ? '/' + slug : '');
        if (!target) target = '/';
        history.replaceState(null, '', target);
      } catch (e) {}
    }
    function go(i){
      if (i < 0 || i >= slides.length || i === idx) return;
      idx = i;
      lock = Date.now();
      if (hint) hint.classList.add('off');
      sync();
    }
    function next(){ go(idx + 1); }
    function prev(){ go(idx - 1); }
    window.addEventListener('wheel', function(e){
      if (Date.now() - lock < 700) return;
      var primary = axis === 'x' ? e.deltaX : e.deltaY;
      var secondary = axis === 'x' ? e.deltaY : e.deltaX;
      var d = Math.abs(primary) >= Math.abs(secondary) ? primary : secondary;
      if (Math.abs(d) < 2) return;
      acc += d;
      clearTimeout(accTimer);
      accTimer = setTimeout(function(){ acc = 0; }, 220);
      if (Math.abs(acc) > 55) {
        var forward = (acc > 0 ? 1 : -1) * (reverse ? -1 : 1);
        acc = 0;
        if (forward > 0) next(); else prev();
      }
    }, { passive: true });
    var sx = 0, sy = 0;
    window.addEventListener('touchstart', function(e){
      var t = e.touches && e.touches[0];
      if (!t) return;
      sx = t.clientX; sy = t.clientY;
    }, { passive: true });
    window.addEventListener('touchend', function(e){
      var t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      if (Date.now() - lock < 550) return;
      var dx = t.clientX - sx, dy = t.clientY - sy;
      var delta = axis === 'x' ? dx : dy;
      if (Math.abs(delta) < 46) {
        var alt = axis === 'x' ? dy : dx;
        if (Math.abs(alt) < 46) return;
        delta = alt;
      }
      var forward = (delta < 0 ? 1 : -1) * (reverse ? -1 : 1);
      if (forward > 0) next(); else prev();
    }, { passive: true });
    window.addEventListener('keydown', function(e){
      var el = document.activeElement;
      var tag = (el && el.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (el && el.isContentEditable)) return;
      var k = e.key;
      if (k === 'PageDown' || k === ' ') { e.preventDefault(); next(); }
      else if (k === 'PageUp') { e.preventDefault(); prev(); }
      else if (k === 'ArrowDown' || k === 'ArrowRight') { e.preventDefault(); if (reverse) prev(); else next(); }
      else if (k === 'ArrowUp' || k === 'ArrowLeft') { e.preventDefault(); if (reverse) next(); else prev(); }
      else if (k === 'Home') { e.preventDefault(); go(0); }
      else if (k === 'End') { e.preventDefault(); go(slides.length - 1); }
    });
    tabs.forEach(function(t){ t.addEventListener('click', function(e){ e.preventDefault(); go(parseInt(t.getAttribute('data-deck'), 10) || 0); }); });
    dots.forEach(function(d, i){ d.addEventListener('click', function(){ go(i); }); });
    sync();
  })();
  <\/script>
  <script>
  (function(){
    var tip = null;
    function tipEl(){
      if (tip) return tip;
      tip = document.createElement('div');
      tip.className = 'badge-tip';
      tip.setAttribute('role', 'status');
      document.body.appendChild(tip);
      return tip;
    }
    function hideTip(){ if (tip) tip.classList.remove('on'); }
    function showTip(svg){
      var t = tipEl();
      t.textContent = '';
      var b = document.createElement('b');
      b.textContent = svg.getAttribute('data-badge-name') || 'Badge';
      var s = document.createElement('span');
      s.textContent = svg.getAttribute('data-badge-desc') || '';
      t.appendChild(b); t.appendChild(s);
      t.classList.add('on');
      var r = svg.getBoundingClientRect();
      var x = Math.max(90, Math.min(window.innerWidth - 90, r.left + r.width / 2));
      t.style.left = x + 'px';
      t.style.top = Math.max(44, r.top - 6) + 'px';
    }
    /* clicking any block on the page turns the bot badge into a member one */
    function verify(){
      var bots = document.querySelectorAll('svg.badge-ic[data-badge-id="bot"]');
      if (!bots.length) return;
      var tpl = document.getElementById('memberBadgeTpl');
      var v = tpl && tpl.content && tpl.content.firstElementChild;
      if (!v) return;
      Array.prototype.forEach.call(bots, function(b){
        var n = v.cloneNode(true);
        n.style.width = b.style.width;
        n.style.height = b.style.height;
        b.parentNode.replaceChild(n, b);
      });
      hideTip();
    }
    document.addEventListener('click', function(e){
      var t = e.target;
      var svg = t && t.closest ? t.closest('svg.badge-ic') : null;
      if (svg) { e.preventDefault(); e.stopPropagation(); showTip(svg); return; }
      hideTip();
      if (t && t.closest && t.closest('.chroma-widget')) verify();
    }, true);
    document.addEventListener('keydown', function(e){
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var svg = e.target && e.target.closest ? e.target.closest('svg.badge-ic') : null;
      if (!svg) return;
      e.preventDefault(); showTip(svg);
    });
    window.addEventListener('scroll', hideTip, { passive:true });
  })();
  <\/script>
  ${cardFollowShown ? '' : `<a id="followBtn" data-follow-btn href="/accounts.html" data-user="${esc(publicSlug)}" aria-label="Follow @${esc(publicSlug)}" aria-pressed="false" style="position:fixed;left:10px;bottom:10px;z-index:9999;font:600 10px/1 'Inter',system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:rgba(255,255,255,.85);background:rgba(0,0,0,.45);border:1px solid rgba(255,255,255,.18);border-radius:999px;padding:8px 14px;text-decoration:none;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);transition:background .18s,color .18s;">follow</a>`}
  <script>
  (function(){
    /* every follow control on the page shares one state, so the card pill and
       the floating one never disagree */
    var btns = Array.prototype.slice.call(document.querySelectorAll('[data-follow-btn]'));
    if (!btns.length) return;
    var u = btns[0].getAttribute('data-user');
    function paint(d){
      btns.forEach(function(b){
        b.classList.toggle('on', !!d.following);
        b.textContent = (d.following ? 'following' : 'follow') + (d.followers ? ' \u00b7 ' + d.followers : '');
        b.setAttribute('aria-pressed', d.following ? 'true' : 'false');
        if (b.id === 'followBtn') {
          b.style.background = d.following ? 'rgba(255,255,255,.92)' : 'rgba(0,0,0,.45)';
          b.style.color = d.following ? '#000' : 'rgba(255,255,255,.85)';
        }
      });
    }
    fetch('/api/data?op=follow-state&user=' + encodeURIComponent(u), { credentials: 'same-origin', cache: 'no-store' })
      .then(function(r){ return r.ok ? r.json() : null; }).then(function(d){ if (d) paint(d); }).catch(function(){});
    document.addEventListener('click', function(e){
      var b = e.target && e.target.closest ? e.target.closest('[data-follow-btn]') : null;
      if (!b) return;
      e.preventDefault();
      fetch('/api/data?op=follow', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: u }) })
        .then(function(r){ if (r.status === 401) { location.href = '/accounts.html'; throw new Error('auth'); } return r.ok ? r.json() : null; })
        .then(function(d){ if (d) paint(d); }).catch(function(){});
    });
  })();
  <\/script>
  <a href="${onSubdomain ? `https://${wildcardBase}/report.html` : '/report.html'}?u=${encodeURIComponent(publicSlug)}" rel="nofollow"
     style="position:fixed;left:50%;bottom:10px;transform:translateX(-50%);z-index:9999;font:600 9.5px/1 'Inter',system-ui,sans-serif;letter-spacing:.1em;text-transform:uppercase;color:rgba(255,255,255,.34);background:rgba(0,0,0,.45);border:1px solid rgba(255,255,255,.12);border-radius:999px;padding:6px 12px;text-decoration:none;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);">report</a>
  <script>
  (function(){
    /* fit a profile card inside its block instead of letting it spill over the
       block below. measures once the fonts are in, then on every resize. */
    function fitCard(box){
      var content = box.querySelector('.pc-fit');
      if(!content) return;
      content.style.transform = '';
      content.style.marginTop = '';
      content.style.width = '100%';
      var cs = getComputedStyle(box);
      var padL = parseFloat(cs.paddingLeft) || 0, padR = parseFloat(cs.paddingRight) || 0;
      var padT = parseFloat(cs.paddingTop) || 0, padB = parseFloat(cs.paddingBottom) || 0;
      var bw = box.clientWidth - padL - padR;
      var bh = box.clientHeight - padT - padB;
      if(bw < 4 || bh < 4) return;
      content.style.width = bw + 'px';
      var ch = Math.max(1, content.scrollHeight);
      var k = Math.min(1, bh / ch);
      if(k >= 0.999){ content.style.width = '100%'; return; }
      content.style.width = (bw / k) + 'px';
      content.style.transform = 'scale(' + k.toFixed(4) + ')';
      content.style.marginTop = Math.max(0, (bh - ch * k) / 2) + 'px';
    }
    function fitAll(){
      var list = document.querySelectorAll('[data-card-fit]');
      for(var i = 0; i < list.length; i++) fitCard(list[i]);
    }
    fitAll();
    window.addEventListener('resize', fitAll, { passive:true });
    window.addEventListener('orientationchange', fitAll);
    if(document.fonts && document.fonts.ready){ document.fonts.ready.then(fitAll).catch(function(){}); }
  })();
  <\/script>
  ${settings.catEnabled === false ? '' : '<script src="/cat.js" defer></script>'}
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=30');
    return res.status(200).send(html);

  } catch (err) {
    console.error('[profile] unhandled error:', err);
    res.statusCode = 404;
    return res.end();
  }
}
