// api/profile.js
import { Pool } from 'pg';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false }
});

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
  'bot': '<rect x="4.6" y="8.4" width="14.8" height="11" rx="3.6"/><path d="M12 8.2V4.8"/><circle cx="12" cy="3.5" r="1.3"/><path d="M9.4 12.6v1.6M14.6 12.6v1.6"/><path d="M9.8 16.6h4.4"/>',
  'verified': '<path d="M12 2.9l2.3 1.6 2.8-.2.9 2.7 2.3 1.6-1 2.7 1 2.7-2.3 1.6-.9 2.7-2.8-.2L12 21.1l-2.3-1.6-2.8.2-.9-2.7-2.3-1.6 1-2.7-1-2.7 2.3-1.6.9-2.7 2.8.2z"/><path d="M8.7 12.2l2.2 2.2 4.5-4.4"/>',
  'discord-member': '<path d="M8.2 6.6h7.6l3 10.6-4.2-1.5-2.4 1.5-2.4-1.5-4.2 1.5z"/><circle cx="9.8" cy="11.8" r=".95"/><circle cx="14.2" cy="11.8" r=".95"/>',
  'coder': '<path d="M8.4 8.2L3.8 12l4.6 3.8M15.6 8.2L20.2 12l-4.6 3.8"/><path d="M13.4 6.4l-2.8 11.2"/>',
  'developer': '<rect x="3.2" y="4.6" width="17.6" height="14.8" rx="2.6"/><path d="M3.2 8.6h17.6M8.3 12.2l-1.8 1.9 1.8 1.9"/><path d="M12.2 12l4.2 4"/><circle cx="6" cy="6.6" r=".6" fill="currentColor" stroke="none"/>',
  'bug-hunter': '<rect x="7" y="7.6" width="10" height="11.2" rx="5"/><path d="M9.4 7.2L8.2 4.9M14.6 7.2L15.8 4.9M7 11.2H3.6M17 11.2h3.4M7 15.4H3.9M17 15.4h3.1M12 7.6v11.4"/>',
  'ppa': '<path d="M12 2.8l7.4 4.3v9.8L12 21.2l-7.4-4.3V7.1z"/><path d="M8.7 15.7V8.5h2.9a2.4 2.4 0 010 4.8H8.7"/>',
  'staff': '<path d="M14.4 3.3a5.7 5.7 0 00-5 7.6L3.6 16.7v3.7h3.7l5.8-5.8a5.7 5.7 0 007.6-7.3l-3 3-2.7-.7-.7-2.7z"/>',
  'owner': '<path d="M3.6 8.2l4 3.4 4.4-6 4.4 6 4-3.4-1.8 10.4H5.4z"/><path d="M6.4 21h11.2"/>',
  'hidden': '<path d="M2.4 12S6.2 5.8 12 5.8 21.6 12 21.6 12 17.8 18.2 12 18.2 2.4 12 2.4 12z"/><circle cx="12" cy="12" r="2.8"/><path d="M4.4 20L19.6 4"/>',
  'banned': '<circle cx="12" cy="12" r="8.6"/><path d="M5.9 18.1L18.1 5.9"/>',
  'terminated': '<path d="M8.2 2.9h7.6l5.3 5.3v7.6l-5.3 5.3H8.2l-5.3-5.3V8.2z"/><path d="M9.2 9.2l5.6 5.6M14.8 9.2l-5.6 5.6"/>'
};
const BADGES = {
  'bot':            { name: 'Bot',            rarity: 'common' },
  'verified':       { name: 'Verified',       rarity: 'uncommon' },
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
  if (b.id === 'bot') return 'Unverified account.';
  if (b.id === 'verified') return 'Verified account.';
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
      return `<svg class="badge-ic" data-badge-id="${esc(b.id)}" data-badge-name="${esc(b.name)}" data-badge-desc="${esc(badgeDesc(b))}" role="button" tabindex="0" aria-label="${esc(b.name)}: ${esc(badgeDesc(b))}" viewBox="0 0 24 24" style="width:${px}px;height:${px}px;flex:none;overflow:visible;filter:drop-shadow(0 0 4px ${glow}66);" fill="none" stroke="${stroke}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><title>${esc(b.name)}</title>${defs}${BADGE_ART[b.id]}</svg>`;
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

/* ═════════ FAVICON MAP ═════════ */
const FAVICON_MAP = {
  'discord.com': '<svg viewBox="0 0 24 24" fill="#9a9a9a" style="width:100%;height:100%"><path d="M20.317 4.37a19.79 19.79 0 00-4.885-1.515.074.074 0 00-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 00-5.487 0 12.64 12.64 0 00-.617-1.25.077.077 0 00-.079-.037A19.736 19.736 0 003.677 4.37a.07.07 0 00-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 00.031.057 19.9 19.9 0 005.993 3.03.078.078 0 00.084-.028 14.09 14.09 0 001.226-1.994.076.076 0 00-.041-.106 13.107 13.107 0 01-1.872-.892.077.077 0 01-.008-.128 10.2 10.2 0 00.372-.292.074.074 0 01.077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 01.078.01c.12.098.246.198.373.292a.077.077 0 01-.006.127 12.3 12.3 0 01-1.873.892.077.077 0 00-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 00.084.028 19.84 19.84 0 006.002-3.03.077.077 0 00.032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 00-.031-.03z"/></svg>',
  'github.com': '<svg viewBox="0 0 24 24" fill="#e8e8f0" style="width:100%;height:100%"><path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z"/></svg>',
  'youtube.com': '<svg viewBox="0 0 24 24" fill="#ff0000" style="width:100%;height:100%"><path d="M23.5 6.2a3 3 0 00-2.1-2.1C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.4.6A3 3 0 00.5 6.2 31.4 31.4 0 000 12a31.4 31.4 0 00.5 5.8 3 3 0 002.1 2.1c1.9.6 9.4.6 9.4.6s7.5 0 9.4-.6a3 3 0 002.1-2.1A31.4 31.4 0 0024 12a31.4 31.4 0 00-.5-5.8zM9.6 15.6V8.4l6.3 3.6z"/></svg>',
  'twitter.com': '<svg viewBox="0 0 24 24" fill="#1DA1F2" style="width:100%;height:100%"><path d="M23.95 4.57a10 10 0 01-2.82.77 4.96 4.96 0 002.16-2.72c-.95.56-2 .96-3.13 1.18a4.92 4.92 0 00-8.38 4.48A13.94 13.94 0 011.64 3.16a4.92 4.92 0 001.52 6.57 4.9 4.9 0 01-2.23-.61v.06a4.92 4.92 0 003.95 4.83 4.93 4.93 0 01-2.21.08 4.93 4.93 0 004.6 3.42A9.87 9.87 0 010 19.54a13.94 13.94 0 007.55 2.21c9.06 0 14.01-7.5 14.01-14.01 0-.21 0-.42-.02-.63A10 10 0 0024 4.59z"/></svg>',
  'x.com': '<svg viewBox="0 0 24 24" fill="#e8e8f0" style="width:100%;height:100%"><path d="M18.9 1.15h3.68l-8.04 9.19L24 22.85h-7.41l-5.8-7.58-6.64 7.58H.46l8.6-9.83L0 1.15h7.6l5.24 6.93zm-1.29 19.5h2.04L6.49 3.24H4.3z"/></svg>',
  'spotify.com': '<svg viewBox="0 0 24 24" fill="#1DB954" style="width:100%;height:100%"><path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.52 17.34c-.24.36-.66.48-1.02.24-2.82-1.74-6.36-2.1-10.56-1.14-.42.12-.78-.18-.9-.54-.12-.42.18-.78.54-.9 4.56-1.02 8.52-.6 11.64 1.32.42.18.48.66.3 1.02zm1.44-3.3c-.3.42-.84.6-1.26.3-3.24-1.98-8.16-2.58-11.94-1.38-.48.12-1.02-.12-1.14-.6-.12-.48.12-1.02.6-1.14C9.6 9.9 15 10.56 18.72 12.84c.36.18.54.78.24 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.3c-.6.18-1.2-.18-1.38-.72-.18-.6.18-1.2.72-1.38 4.26-1.26 11.28-1.02 15.72 1.62.54.3.72 1.02.42 1.56-.3.42-1.02.6-1.56.3z"/></svg>',
  'twitch.tv': '<svg viewBox="0 0 24 24" fill="#9146FF" style="width:100%;height:100%"><path d="M11.57 4.71h1.72v5.14h-1.72zm4.72 0H18v5.14h-1.71zM6 0L1.71 4.29v15.43h5.15V24l4.28-4.29h3.43L22.29 12V0H6zm14.57 11.14l-3.43 3.43h-3.43l-3 3v-3H6.86V1.71h13.71v9.43z"/></svg>',
  'instagram.com': '<svg viewBox="0 0 24 24" fill="#E4405F" style="width:100%;height:100%"><path d="M12 2.16c3.2 0 3.58.01 4.85.07 3.25.15 4.77 1.69 4.92 4.92.06 1.27.07 1.65.07 4.85 0 3.2-.01 3.58-.07 4.85-.15 3.23-1.66 4.77-4.92 4.92-1.27.06-1.64.07-4.85.07-3.2 0-3.58-.01-4.85-.07-3.26-.15-4.77-1.7-4.92-4.92C2.17 15.58 2.16 15.2 2.16 12c0-3.2.01-3.58.07-4.85.15-3.23 1.66-4.77 4.92-4.92C8.42 2.17 8.8 2.16 12 2.16z"/></svg>',
  'reddit.com': '<svg viewBox="0 0 24 24" fill="#FF4500" style="width:100%;height:100%"><path d="M24 11.78c0-1.46-1.19-2.65-2.66-2.65-.71 0-1.36.29-1.84.75-1.81-1.19-4.26-1.95-6.97-2.05l1.48-4.67 4.02.94c0 1.19.97 2.16 2.17 2.16 1.2 0 2.17-.97 2.17-2.16 0-1.2-.97-2.16-2.17-2.16-.92 0-1.7.57-2.02 1.38l-4.33-1.02c-.19-.05-.38.06-.44.25l-1.65 5.21c-2.84.03-5.41.8-7.3 2.02-.47-.44-1.1-.71-1.8-.71C1.19 9.13 0 10.32 0 11.78c0 1.02.59 1.91 1.45 2.36-.03.21-.05.42-.05.63 0 3.57 4.17 6.47 9.31 6.47 5.14 0 9.31-2.9 9.31-6.47 0-.21-.02-.42-.05-.63.86-.45 1.45-1.34 1.45-2.36z"/></svg>',
  'tiktok.com': '<svg viewBox="0 0 24 24" fill="#e8e8f0" style="width:100%;height:100%"><path d="M12.53.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z"/></svg>',
};
function getFavicon(url) {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    if (FAVICON_MAP[host]) return FAVICON_MAP[host];
    for (const k in FAVICON_MAP) if (host === k || host.endsWith('.' + k)) return FAVICON_MAP[k];
    return null;
  } catch { return null; }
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
  if (st.hideMobile) cls.push('w-hide-mobile');
  if (st.customClass) cls.push(...st.customClass.split(/\s+/).filter(Boolean));
  return cls.join(' ');
}

function buildWidgetStyleString(w) {
  const st = w.style || {};
  const bg = st.bg || {}, b = st.border || {}, sh = st.shadow || {}, ty = st.typography || {};
  const css = [];
  if (bg.type === 'color' && bg.value) css.push(`background:${bg.value}`);
  else if (bg.type === 'gradient' && bg.value) css.push(`background:${bg.value}`);
  else if (bg.type === 'image' && bg.value) css.push(`background:url('${bg.value}') center/cover`);
  else if (bg.type === 'flowing') {
    css.push(`background:linear-gradient(135deg,rgba(255,255,255,0.15),transparent,rgba(255,255,255,0.15))`);
    css.push(`background-size:300% 300%`);
  } else if (bg.type === 'none') {
    css.push(`background:transparent`);
  } else {
    css.push(`background:rgba(255,255,255,0.08)`);
    css.push(`backdrop-filter:blur(${bg.blur || 12}px)`);
    css.push(`-webkit-backdrop-filter:blur(${bg.blur || 12}px)`);
  }
  css.push(`opacity:${bg.opacity ?? 1}`);
  css.push(`border-radius:${b.radius ?? 14}px`);
  if (b.style && b.style !== 'none' && b.width > 0) css.push(`border:${b.width}px ${b.style} ${b.color}`);
  css.push(`padding:${st.padding ?? 0}px`);
  css.push(`z-index:${st.zIndex ?? 1}`);
  if (sh.type === 'soft') css.push(`box-shadow:0 8px 24px rgba(0,0,0,0.35)`);
  else if (sh.type === 'hard') css.push(`box-shadow:4px 4px 0 rgba(0,0,0,0.6)`);
  else if (sh.type === 'glow') css.push(`box-shadow:0 0 ${sh.blur}px ${sh.color}`);
  else if (sh.type === 'custom') css.push(`box-shadow:${sh.x}px ${sh.y}px ${sh.blur}px ${sh.color}`);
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
  .badge-tip { position:fixed; z-index:10000; pointer-events:none; display:none; transform:translate(-50%,-100%); background:rgba(0,0,0,.92); border:1px solid rgba(255,255,255,.16); border-radius:10px; padding:7px 11px; box-shadow:0 10px 30px rgba(0,0,0,.55); backdrop-filter:blur(8px); -webkit-backdrop-filter:blur(8px); text-align:center; max-width:220px; }
  .badge-tip.on { display:block; }
  .badge-tip b { display:block; font:700 11px/1.3 Inter,system-ui,sans-serif; color:#fff; letter-spacing:.01em; }
  .badge-tip span { display:block; margin-top:2px; font:500 9.5px/1.4 'JetBrains Mono',monospace; color:rgba(255,255,255,.55); }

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
  const accent = a.accent || '#ffffff';
  const glowMap = { low: '16px', medium: '32px', high: '55px', extreme: '80px' };
  const glow = glowMap[a.glow] || '32px';
  const speedMap = { slow: '6s', normal: '3s', fast: '1.5s' };
  const dur = speedMap[a.speed] || '3s';
  const glass = a.glass ? 'backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);' : '';
  const shimmer = a.shimmer ? `
    .chroma-widget::after { content:''; position:absolute; top:0; left:-100%; width:100%; height:100%; background:linear-gradient(90deg,transparent,rgba(255,255,255,0.12),transparent); animation:auroraShimmer ${dur} infinite; pointer-events:none; border-radius:inherit; }
    @keyframes auroraShimmer { to { left:100%; } }
  ` : '';
  return `<style>
    .chroma-widget { border:1.5px solid transparent !important; background-clip:padding-box,border-box !important; background-origin:border-box !important;
      background-image: linear-gradient(rgba(0,0,1,0.4),rgba(0,0,1,0.4)), linear-gradient(135deg, ${accent}, #ffffff, ${accent}, #ffffff, ${accent}) !important;
      background-size:100% 100%, 300% 300% !important;
      ${glass} box-shadow:0 0 ${glow} rgba(255,255,255,0.3), 0 8px 24px rgba(0,0,0,0.4) !important;
      animation: auroraBorder ${dur} ease infinite, auroraPulse ${dur} ease infinite !important; }
    ${a.hover ? `.chroma-widget:hover { transform:translateY(-3px) !important; box-shadow:0 0 ${glow} rgba(255,255,255,0.6), 0 12px 32px rgba(0,0,0,0.5) !important; transition: transform 0.25s ease, box-shadow 0.25s ease; }` : ''}
    @keyframes auroraBorder { 0%,100% { background-position:0% 50%,0% 50%; } 50% { background-position:0% 50%,100% 50%; } }
    @keyframes auroraPulse { 0%,100% { box-shadow:0 0 ${glow} rgba(255,255,255,0.25); } 50% { box-shadow:0 0 ${glow} rgba(255,255,255,0.65); } }
    ${shimmer}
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
      return `<img src="${esc(s.src)}" alt="${esc(s.alt || '')}" style="width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block;" onerror="this.style.opacity='0.2'">`;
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
        <img src="${esc(avatar)}" style="width:100%;height:100%;border-radius:50%;border:3px solid ${esc(s.borderColor || '#fff')};object-fit:cover;box-shadow:0 0 24px rgba(255,255,255,0.35);display:block;">
        ${dot}
      </div>`;
    }

    case 'profile-card': {
      const preset = s.preset || 'minimal';
      const slots = toArr(s.slots || 'avatar,name,badges,tagline,location,socials,views');
      const u = ctx.user, p = ctx.profile;
      const avatar = p.avatar || u.avatar || '';
      const displayName = p.displayName || u.username;
      const tagline = p.tagline || '';
      const location = p.location || '';
      const socials = (p.socials || []).filter(x => x.url);
      const parts = [];

      if (slots.includes('avatar')) {
        const sz = preset === 'discord-focused' ? 'clamp(52px,20vw,96px)' : 'clamp(48px,18vw,88px)';
        parts.push(`<div style="position:relative;width:${sz};height:${sz};margin:0 auto 10px;flex-shrink:0;">
          <img src="${esc(avatar)}" style="width:100%;height:100%;border-radius:50%;object-fit:cover;border:2px solid rgba(255,255,255,0.35);box-shadow:0 0 32px rgba(255,255,255,0.2);display:block;">
        </div>`);
      }
      if (slots.includes('name')) {
        parts.push(`<div style="font-size:clamp(18px,5.4vw,27px);font-weight:800;letter-spacing:-0.5px;line-height:1.15;text-align:center;margin-bottom:8px;color:#fff;">${esc(displayName)}</div>`);
      }
      if (slots.includes('badges') && ctx.badges && ctx.badges.length) {
        parts.push(`<div style="display:flex;gap:6px;justify-content:center;margin-bottom:12px;flex-wrap:wrap;">${renderBadges(ctx.badges, 22, ctx.badgeStyle)}</div>`);
      }
      if (slots.includes('tagline') && tagline) {
        parts.push(`<div style="font-size:clamp(11px,2.9vw,15px);color:rgba(255,255,255,0.72);text-align:center;line-height:1.5;margin-bottom:12px;max-width:92%;margin-left:auto;margin-right:auto;">${esc(tagline)}</div>`);
      }
      if (slots.includes('location') && location) {
        parts.push(`<div style="display:flex;align-items:center;justify-content:center;gap:6px;font-size:.82rem;color:rgba(255,255,255,0.55);margin-bottom:16px;">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:14px;height:14px;"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>${esc(location)}
        </div>`);
      }
      if (slots.includes('socials') && socials.length) {
        parts.push(`<div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-bottom:16px;">${socials.map(so => `<a href="${esc(safeHref(so.url))}" target="_blank" rel="noopener" style="width:clamp(30px,9vw,40px);height:clamp(30px,9vw,40px);border-radius:11px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);display:flex;align-items:center;justify-content:center;text-decoration:none;overflow:hidden;">${so.iconUrl ? `<img src="${esc(so.iconUrl)}" style="width:70%;height:70%;object-fit:contain;">` : (getFavicon(so.url) || `<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" style="width:18px;height:18px;"><circle cx="12" cy="12" r="10"/></svg>`)}</a>`).join('')}</div>`);
      }
      if (slots.includes('views')) {
        parts.push(`<div style="display:flex;align-items:center;justify-content:center;gap:6px;font-size:.72rem;color:rgba(255,255,255,0.5);font-weight:600;margin-top:4px;">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:14px;height:14px;"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>${(ctx.user.views || 0).toLocaleString()}
        </div>`);
      }

      return `<div style="position:relative;width:100%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;box-sizing:border-box;overflow:hidden;">${parts.join('')}</div>`;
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
        <script>(async function(){const el=document.getElementById('wx-${wid}');if(!el)return;try{const c=el.dataset.city;const r=await fetch('https://wttr.in/'+encodeURIComponent(c)+'?format=j1');const d=await r.json();const t=d.current_condition[0]['temp_${unit}'];const desc=d.current_condition[0].weatherDesc[0].value;el.querySelector('.wx-temp').textContent=t+'°${unit}';el.querySelector('.wx-desc').textContent=desc;}catch(e){el.querySelector('.wx-desc').textContent='Unavailable';}})();<\/script>
      </div>`;
    }
    case 'quote-ticker':
      return `<div style="width:100%;height:100%;display:flex;align-items:center;overflow:hidden;"><marquee scrollamount="${s.speed||5}" style="color:inherit;font-weight:600;width:100%;">${esc(rc('text')||'')}</marquee></div>`;
    case 'random-quote': {
      const wid = widget.id;
      return `<div id="rq-${wid}" data-api="${esc(s.api||'https://api.quotable.io/random')}" style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:100%;text-align:center;gap:6px;">
        <div class="rq-text" style="font-size:.82rem;line-height:1.5;font-style:italic;">Loading…</div>
        <div class="rq-author" style="font-size:.68rem;opacity:0.55;"></div>
        <script>(async function(){const el=document.getElementById('rq-${wid}');if(!el)return;try{const r=await fetch(el.dataset.api);const d=await r.json();el.querySelector('.rq-text').textContent='"'+d.content+'"';el.querySelector('.rq-author').textContent='— '+(d.author||'Unknown');}catch(e){el.querySelector('.rq-text').textContent='Quote unavailable';}})();<\/script>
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
        <script>(async function(){const el=document.getElementById('ln-${widget.id}');if(!el)return;const uid=el.dataset.user;if(!uid){el.textContent='Set userId';return;}try{const r=await fetch('https://api.lanyard.rest/v1/users/'+uid);const d=await r.json();if(!d.success)throw 0;const u=d.data;const color=u.discord_status==='online'?'#4ade80':u.discord_status==='idle'?'#fbbf24':u.discord_status==='dnd'?'#ff5566':'#666';el.innerHTML='<span style="width:10px;height:10px;border-radius:50%;background:'+color+';display:inline-block;"></span><span>'+u.discord_status+'</span>';}catch(e){el.textContent='N/A';}})();<\/script>`;
    case 'github-stats':
      return `<div id="gh-${widget.id}" data-user="${esc(s.username)}" style="display:flex;align-items:center;justify-content:center;gap:14px;width:100%;height:100%;font-size:.8rem;font-weight:600;"></div>
        <script>(async function(){const el=document.getElementById('gh-${widget.id}');if(!el)return;const uid=el.dataset.user;if(!uid){el.textContent='Set username';return;}try{const r=await fetch('https://api.github.com/users/'+uid);if(!r.ok)throw 0;const d=await r.json();el.innerHTML='<div><div style="font-size:1rem;">'+(d.followers||0)+'</div><div style="font-size:.62rem;opacity:0.6;">Followers</div></div><div><div style="font-size:1rem;">'+(d.public_repos||0)+'</div><div style="font-size:.62rem;opacity:0.6;">Repos</div></div>';}catch(e){el.textContent='N/A';}})();<\/script>`;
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
      return `<div id="${wid}" style="display:flex;flex-direction:column;width:100%;height:100%;overflow:hidden;box-sizing:border-box;">
        <h4 style="margin:0 0 10px;font-size:.88rem;font-weight:700;">${esc(rc('title') || 'Leave a message')}</h4>
        <div id="${wid}-msgs" style="flex:1;overflow-y:auto;margin-bottom:8px;font-size:.74rem;display:flex;flex-direction:column;gap:8px;"></div>
        <input id="${wid}-name" placeholder="Name" style="width:100%;padding:7px 10px;margin-bottom:5px;border-radius:8px;border:1px solid rgba(255,255,255,0.15);background:rgba(0,0,0,0.3);color:#fff;font-size:.72rem;outline:none;box-sizing:border-box;font-family:inherit;">
        <textarea id="${wid}-text" placeholder="Message" rows="2" style="width:100%;padding:7px 10px;margin-bottom:5px;border-radius:8px;border:1px solid rgba(255,255,255,0.15);background:rgba(0,0,0,0.3);color:#fff;font-size:.72rem;outline:none;resize:none;font-family:inherit;box-sizing:border-box;"></textarea>
        <button id="${wid}-send" style="background:linear-gradient(135deg,#fff,#b0b0b0);color:#000;border:none;padding:7px;border-radius:8px;font-weight:700;font-size:.72rem;cursor:pointer;font-family:inherit;">Send</button>
        <script>(function(){const u='${esc(ctx.user.username)}';const msgs=document.getElementById('${wid}-msgs');const ni=document.getElementById('${wid}-name');const ti=document.getElementById('${wid}-text');const sb=document.getElementById('${wid}-send');const e2=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');async function load(){try{const r=await fetch('/api/guestbook?username='+u);const a=await r.json();msgs.innerHTML=(a||[]).map(m=>'<div><b style="color:#fff;">'+e2(m.author||'Anon')+'</b>: <span style="opacity:0.75;">'+e2(m.text)+'</span></div>').join('');}catch(e){}}sb.onclick=async()=>{const t=ti.value.trim();if(!t)return;try{await fetch('/api/guestbook',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:u,text:t,author:ni.value.trim()||'Anonymous'})});ti.value='';load();}catch(e){}};load();})();<\/script>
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
      const doc = '<!doctype html><html><head><meta charset="utf-8">' +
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
         FROM users WHERE LOWER(username) = $1 OR LOWER(alias) = $1 LIMIT 1`,
        [slug]
      );
      userRow = r.rows[0];
    } catch (e) {
      console.warn('[profile] full user query failed:', e.message);
      const r = await pool.query(`SELECT id, username, created_at FROM users WHERE LOWER(username) = $1 LIMIT 1`, [slug]);
      userRow = r.rows[0];
    }

    if (!userRow) { res.statusCode = 404; return res.end(); }
    if (userRow.terminated) { res.statusCode = 404; return res.end(); }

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

    const isBanned = userRow.banned_permanent
      || (userRow.banned_until && new Date(userRow.banned_until).getTime() > Date.now());
    if (isBanned && userRow.ban_keep_profile === false) { res.statusCode = 404; return res.end(); }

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

    // Banned always adds banned badge
    if (isBanned && !badges.includes('banned')) badges.push('banned');

    // hidden mode can keep its own badge off the page
    if (hiddenOn && hidden.hideBadge === true) badges = badges.filter(b => b !== 'hidden');

    pool.query(`UPDATE profiles SET view_count = COALESCE(view_count, 0) + 1 WHERE user_id = $1`, [userRow.id]).catch(() => {});
    // Fetch updated view count for widget rendering
    let currentViews = 0;
    try {
      const vr = await pool.query(`SELECT view_count FROM profiles WHERE user_id = $1`, [userRow.id]);
      currentViews = vr.rows[0]?.view_count || 0;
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
      stats: { views: currentViews, widgets: widgets.length },
      badges,
      badgeStyle: (profileData.badgeStyle && typeof profileData.badgeStyle === 'object') ? profileData.badgeStyle : {},
    };

    const widgetsHTML = widgets.map(w => renderWidget(w, ctx)).join('\n');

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
    const deckHTML = deckMode
      ? `<div class="page-deck${pageNavHTML ? ' with-nav' : ''}" id="pageDeck" data-index="${deckIndex}" data-base="${esc(basePath)}" data-dir="${deckDirection}">
          <div class="deck-dots">${deckEntries.map((p, i) => `<button class="deck-dot${i === deckIndex ? ' on' : ''}" type="button" data-go="${i}" aria-label="Page ${i + 1}: ${esc(p.title)}"></button>`).join('')}</div>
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
    else globalStyles += `<link rel="icon" type="image/png" href="Chromaticc.png">`;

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

    /* ── Ban banner ── */
    let banBanner = '';
    if (isBanned) {
      const until = userRow.banned_permanent ? 'permanently' : 'until ' + new Date(userRow.banned_until).toLocaleString();
      banBanner = `<div style="position:fixed;top:0;left:0;right:0;z-index:9999;background:linear-gradient(90deg,rgba(176,0,32,0.95),rgba(255,68,68,0.95));color:#fff;padding:10px 20px;text-align:center;font-family:Inter,sans-serif;font-size:0.82rem;font-weight:600;">This account is banned ${until}.</div>`;
    }

    /* ── Click to enter ── */
    let clickEnterHTML = '';
const hasClickEnterWidget = widgets.some(w => w.type === 'click-enter');
if (settings.clickToEnter && !hasClickEnterWidget) {
  const audioUrl = settings.clickAudioUrl || settings.audioUrl || '';
  const shouldPlayAudio = audioUrl && (settings.autoplay !== false);
  clickEnterHTML = `
    ${shouldPlayAudio ? `<audio id="clickEnterAudio" src="${esc(audioUrl)}" preload="auto" loop playsinline webkit-playsinline crossorigin="anonymous" style="position:fixed;top:0;left:0;width:1px;height:1px;opacity:0.001;pointer-events:none;"></audio>` : ''}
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
    const ogImage = seo.ogImage || profileData.avatar || '';
    const themeColor = seo.themeColor || '#000001';
    const isIndexable = seo.indexable !== false;

    const html = `<!DOCTYPE html>
<html lang="en"${ctx.stack ? ' data-layout="stack"' : ''}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<title>${esc(pageTitle)}</title>
<meta name="description" content="${esc(pageDesc)}">
<meta name="theme-color" content="${esc(themeColor)}">
${isIndexable ? '' : '<meta name="robots" content="noindex,nofollow">'}
<meta property="og:title" content="${esc(seo.ogTitle || pageTitle)}">
<meta property="og:description" content="${esc(seo.ogDesc || pageDesc)}">
${ogImage ? `<meta property="og:image" content="${esc(ogImage)}">` : ''}
<meta property="og:type" content="profile">
<meta name="twitter:card" content="${esc(seo.twitterCard || 'summary_large_image')}">
<meta name="twitter:title" content="${esc(seo.ogTitle || pageTitle)}">
<meta name="twitter:description" content="${esc(seo.ogDesc || pageDesc)}">
${ogImage ? `<meta name="twitter:image" content="${esc(ogImage)}">` : ''}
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
  <template id="verifiedBadgeTpl">${renderBadges(['verified'], 22, ctx.badgeStyle)}</template>
  ${darkenOverlay}
  ${banBanner}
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
    /* clicking any block on the page turns the bot badge into a verified one */
    function verify(){
      var bots = document.querySelectorAll('svg.badge-ic[data-badge-id="bot"]');
      if (!bots.length) return;
      var tpl = document.getElementById('verifiedBadgeTpl');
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
  <a href="${onSubdomain ? `https://${wildcardBase}/report.html` : '/report.html'}?u=${encodeURIComponent(publicSlug)}" rel="nofollow"
     style="position:fixed;left:50%;bottom:10px;transform:translateX(-50%);z-index:9999;font:600 9.5px/1 'Inter',system-ui,sans-serif;letter-spacing:.1em;text-transform:uppercase;color:rgba(255,255,255,.34);background:rgba(0,0,0,.45);border:1px solid rgba(255,255,255,.12);border-radius:999px;padding:6px 12px;text-decoration:none;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);">report</a>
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
