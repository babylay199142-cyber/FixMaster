// Player Profile / Friends / Block / Chat / Milestone Rewards.
//
// Server-authoritative social layer for the phone-repair game. Registered
// from server.js with shared helpers; storage goes through the portable
// store.sqlAll/sqlGet/sqlRun/sqlTransaction interface so the same code
// runs on SQLite (local) and Postgres (production).
//
// Privacy rules enforced here:
//  - Public profiles never contain phone numbers or email addresses.
//  - Profile photos are DB blobs served only to authenticated players
//    (no public URL); blocked players cannot see each other's photo.
//  - Player search is by Game ID / display name only, never by phone.
//  - Admin can view chat ONLY through a player report that references a
//    chat message, and every such view is written to the audit log.
//    There is deliberately no general admin chat-reading endpoint.
//  - Blocking is two-sided: friend requests, chat and trade offers are
//    refused in both directions while a block exists either way.
'use strict';

const crypto = require('crypto');

const PHOTO_MAX_BYTES = 1024 * 1024; // 1MB decoded
const DISPLAY_NAME_MIN = 2;
const DISPLAY_NAME_MAX = 30;
const NAME_CHANGE_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const BIO_MAX = 160;
const CHAT_MAX_CHARS = 500;
const FRIEND_CAP = 200;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

const FRAMES = {
  frame_level10: { id: 'frame_level10', name: 'Bronze Technician Frame',
    nameMy: 'ကြေးဝါ နည်းပညာရှင် ဘောင်', quality: 'standard', milestoneLevel: 10 },
  frame_level20: { id: 'frame_level20', name: 'Silver Technician Frame',
    nameMy: 'ငွေ နည်းပညာရှင် ဘောင်', quality: 'standard', milestoneLevel: 20 },
  frame_level50_premium: { id: 'frame_level50_premium',
    name: 'Golden Master Frame', nameMy: 'ရွှေ ပညာရှင် ဘောင်',
    quality: 'premium', milestoneLevel: 50 },
  frame_level100_expert: { id: 'frame_level100_expert',
    name: 'Expert Legend Frame', nameMy: 'ပညာရှင် ဒဏ္ဍာရီ ဘောင်',
    quality: 'expert', milestoneLevel: 100 },
};
const THEMES = {
  default: { id: 'default', name: 'Default Theme', nameMy: 'ပုံမှန် Theme',
    liveAnimation: false },
  live_animation_expert: { id: 'live_animation_expert',
    name: 'Live Animation Expert Theme',
    nameMy: 'Live Animation ပညာရှင် Theme', liveAnimation: true,
    milestoneLevel: 100 },
};

// Default milestone rewards (NayZin's specification). The owner can edit
// coin amounts / tool SKU / random-part category in Admin; frame and
// theme ids stay fixed so owned cosmetics are never orphaned.
const DEFAULT_MILESTONE_CONFIG = {
  levels: {
    10: { frameId: 'frame_level10' },
    20: { frameId: 'frame_level20' },
    50: { frameId: 'frame_level50_premium' },
    60: { toolSku: 'precision-screwdriver-set-professional' },
    70: { coins: 3000 },
    90: { randomPartCategory: 'spare_parts' },
    100: { frameId: 'frame_level100_expert',
      themeId: 'live_animation_expert', coins: 10000 },
  },
};
const MILESTONE_LEVELS = [10, 20, 50, 60, 70, 90, 100];

const REPORT_CATEGORIES = ['harassment', 'spam', 'scam',
  'inappropriate_profile', 'inappropriate_chat', 'cheating', 'other'];

// Basic banned-word filter. Latin words match on word boundaries so
// innocent words containing them are not flagged; Burmese entries match
// as substrings. This is a first line only — reports + admin review are
// the real moderation path.
const BANNED_LATIN = ['fuck', 'shit', 'bitch', 'bastard', 'asshole',
  'nigger', 'nigga', 'porn', 'xxx', 'casino', 'betting'];
const BANNED_SUBSTRINGS = ['လီးး', 'စောက်ရူး', 'ဖာသည်'];
const RESERVED_NAME_WORDS = ['admin', 'administrator', 'official',
  'moderator', 'support team', 'system', 'deliforce', 'owner'];

function containsBanned(text) {
  const lower = String(text || '').toLowerCase();
  for (const w of BANNED_SUBSTRINGS) if (lower.includes(w)) return true;
  for (const w of BANNED_LATIN) {
    if (new RegExp('\\b' + w + '\\b').test(lower)) return true;
  }
  return false;
}
function maskBanned(text) {
  let out = String(text || '');
  for (const w of BANNED_SUBSTRINGS) out = out.split(w).join('***');
  for (const w of BANNED_LATIN) {
    out = out.replace(new RegExp('\\b' + w + '\\b', 'gi'), '***');
  }
  return out;
}

function registerSocialRoutes(app, deps) {
  const { store, playerFromReq, requireAdmin, audit, nowMs, asyncHandler,
    actionRateOk, rateLimited, progressOf, goldCoinsOf, withPlayerLock,
    sniffImageMime, publicInventoryRow, rankOf } = deps;

  const iso = (ms) => (ms == null ? null : new Date(Number(ms)).toISOString());
  const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
  const lowHigh = (a, b) => [Math.min(Number(a), Number(b)),
    Math.max(Number(a), Number(b))];

  async function requirePlayer(req, res) {
    const player = await playerFromReq(req);
    if (!player) {
      res.status(401).json({ ok: false, error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
      return null;
    }
    return player;
  }

  // Player row by Game ID (profile columns only — never phone/pass_hash).
  const PROFILE_COLS = `id, name, game_id, bio, avatar_frame, profile_theme,
    profile_photo_mime, profile_photo_updated_at, show_online, show_last_seen,
    last_seen_at, stars, score, disabled, suspended, created_at`;
  async function playerByGameId(gameId) {
    const gid = String(gameId || '').trim().toUpperCase().slice(0, 20);
    if (!/^PR-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(gid)) return null;
    return store.sqlGet(
      `SELECT ${PROFILE_COLS} FROM players WHERE game_id=?`, [gid]);
  }
  async function profileRowById(id) {
    return store.sqlGet(
      `SELECT ${PROFILE_COLS} FROM players WHERE id=?`, [id]);
  }
  async function blockedEither(a, b) {
    const row = await store.sqlGet(
      `SELECT COUNT(*) AS n FROM player_blocks
       WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)`,
      [a, b, b, a]);
    return Number(row && row.n) > 0;
  }
  async function iBlocked(me, other) {
    const row = await store.sqlGet(
      'SELECT COUNT(*) AS n FROM player_blocks WHERE blocker_id=? AND blocked_id=?',
      [me, other]);
    return Number(row && row.n) > 0;
  }
  async function areFriends(a, b) {
    const [low, high] = lowHigh(a, b);
    const row = await store.sqlGet(
      'SELECT COUNT(*) AS n FROM friendships WHERE player_low=? AND player_high=?',
      [low, high]);
    return Number(row && row.n) > 0;
  }
  async function relationship(me, otherId) {
    if (Number(me) === Number(otherId)) return 'self';
    if (await iBlocked(me, otherId)) return 'blocked_by_me';
    if (await areFriends(me, otherId)) return 'friend';
    const sent = await store.sqlGet(
      `SELECT id FROM friend_requests WHERE from_id=? AND to_id=? AND status='pending'`,
      [me, otherId]);
    if (sent) return 'request_sent';
    const received = await store.sqlGet(
      `SELECT id FROM friend_requests WHERE from_id=? AND to_id=? AND status='pending'`,
      [otherId, me]);
    if (received) return 'request_received';
    return 'none';
  }

  // Privacy-safe public profile. Never includes phone/email/coins.
  function publicProfile(row, opts) {
    const o = opts || {};
    const prog = progressOf({ stars: row.stars, best: '{}', score: row.score,
      gold_coins: 0, rep: 5, upgrades: '{}' });
    const atMs = nowMs();
    const lastSeen = row.last_seen_at ? Number(row.last_seen_at) : null;
    const showOnline = !!Number(row.show_online) && !o.hidePresence;
    const showLastSeen = !!Number(row.show_last_seen) && !o.hidePresence;
    return {
      gameId: row.game_id,
      displayName: row.name,
      bio: row.bio || '',
      hasPhoto: !!row.profile_photo_mime,
      photoUrl: row.profile_photo_mime
        ? '/api/players/' + row.game_id + '/photo' : null,
      avatarFrame: row.avatar_frame || null,
      profileTheme: row.profile_theme || 'default',
      level: Math.min(100, prog.completed + 1),
      completedLevels: prog.completed,
      totalStars: prog.totalStars,
      online: showOnline && lastSeen != null &&
        atMs - lastSeen <= ONLINE_WINDOW_MS,
      lastSeenAt: showLastSeen ? iso(lastSeen) : null,
      memberSince: iso(row.created_at),
      ...(o.relationship ? { relationship: o.relationship } : {}),
    };
  }

  async function ownedFrames(playerId) {
    const rows = await store.sqlAll(
      'SELECT frame_id, source, acquired_at FROM player_frames WHERE player_id=? ORDER BY acquired_at',
      [playerId]);
    return rows.map((r) => ({ ...(FRAMES[r.frame_id] ||
      { id: r.frame_id, name: r.frame_id, nameMy: r.frame_id }),
      source: r.source, acquiredAt: iso(r.acquired_at) }));
  }
  async function ownedThemes(playerId) {
    const rows = await store.sqlAll(
      'SELECT theme_id, source, acquired_at FROM player_themes WHERE player_id=? ORDER BY acquired_at',
      [playerId]);
    const out = [{ ...THEMES.default, source: 'default', acquiredAt: null }];
    for (const r of rows) {
      if (r.theme_id === 'default') continue;
      out.push({ ...(THEMES[r.theme_id] ||
        { id: r.theme_id, name: r.theme_id, nameMy: r.theme_id }),
        source: r.source, acquiredAt: iso(r.acquired_at) });
    }
    return out;
  }

  async function ownProfilePayload(player) {
    const row = await profileRowById(player.id);
    const full = await store.sqlGet(
      `SELECT display_name_changed_at, profile_name_blocked,
              profile_photo_blocked FROM players WHERE id=?`, [player.id]);
    const changedAt = full && full.display_name_changed_at
      ? Number(full.display_name_changed_at) : null;
    const nameChangeAvailableAt = changedAt &&
      changedAt + NAME_CHANGE_COOLDOWN_MS > nowMs()
      ? iso(changedAt + NAME_CHANGE_COOLDOWN_MS) : null;
    return {
      ...publicProfile(row, { relationship: 'self' }),
      photoUrl: row.profile_photo_mime ? '/api/profile/photo' : null,
      ownedFrames: await ownedFrames(player.id),
      ownedThemes: await ownedThemes(player.id),
      availableFrames: Object.values(FRAMES),
      availableThemes: Object.values(THEMES),
      privacy: {
        showOnline: !!Number(row.show_online),
        showLastSeen: !!Number(row.show_last_seen),
      },
      nameChangeAvailableAt,
      nameBlocked: !!Number(full && full.profile_name_blocked),
      photoBlocked: !!Number(full && full.profile_photo_blocked),
      rank: rankOf ? await rankOf(player.id) : null,
      goldCoins: goldCoinsOf(player),
    };
  }

  // ---- manifest for the game UI ----
  app.get('/api/social/manifest', asyncHandler(async (req, res) => {
    res.json({
      ok: true,
      frames: Object.values(FRAMES),
      themes: Object.values(THEMES),
      reportCategories: REPORT_CATEGORIES,
      limits: {
        photoMaxBytes: PHOTO_MAX_BYTES,
        photoMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
        displayNameMin: DISPLAY_NAME_MIN,
        displayNameMax: DISPLAY_NAME_MAX,
        nameChangeCooldownDays: NAME_CHANGE_COOLDOWN_MS / 86400000,
        bioMax: BIO_MAX,
        chatMaxChars: CHAT_MAX_CHARS,
        friendCap: FRIEND_CAP,
      },
      privacy: {
        publicProfileFields: ['gameId', 'displayName', 'bio', 'hasPhoto',
          'avatarFrame', 'profileTheme', 'level', 'completedLevels',
          'totalStars', 'online', 'lastSeenAt', 'memberSince'],
        neverPublic: ['phone', 'email', 'goldCoins'],
        searchByPhone: false,
        photoRequiresAuth: true,
      },
    });
  }));

  app.post('/api/presence/heartbeat', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    await store.sqlRun('UPDATE players SET last_seen_at=? WHERE id=?',
      [nowMs(), player.id]);
    res.json({ ok: true, online: true });
  }));

  // ---- own profile ----
  app.get('/api/profile', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    res.json({ ok: true, profile: await ownProfilePayload(player) });
  }));

  app.put('/api/profile', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const body = bodyOf(req);
    const atMs = nowMs();
    const full = await store.sqlGet(
      `SELECT name, display_name_changed_at, profile_name_blocked
       FROM players WHERE id=?`, [player.id]);
    const sets = [];
    const vals = [];

    if (body.displayName !== undefined) {
      const name = String(body.displayName || '').trim()
        .replace(/\s+/g, ' ');
      if (name.length < DISPLAY_NAME_MIN || name.length > DISPLAY_NAME_MAX ||
          /[\u0000-\u001f\u007f]/.test(name)) {
        return res.status(400).json({ ok: false, code: 'INVALID_DISPLAY_NAME',
          error: 'အမည်သည် ' + DISPLAY_NAME_MIN + '–' + DISPLAY_NAME_MAX +
            ' လုံး အတွင်း ဖြစ်ရပါမည်။' });
      }
      if (containsBanned(name) ||
          RESERVED_NAME_WORDS.some((w) => name.toLowerCase().includes(w))) {
        return res.status(400).json({ ok: false, code: 'NAME_NOT_ALLOWED',
          error: 'ဤအမည်ကို သုံး၍ မရပါ။ အခြားအမည် ရွေးပါ။' });
      }
      if (/\d{7,}/.test(name.replace(/[\s-]/g, ''))) {
        return res.status(400).json({ ok: false, code: 'NAME_NOT_ALLOWED',
          error: 'အမည်ထဲတွင် ဖုန်းနံပါတ် ထည့်၍ မရပါ။' });
      }
      if (name !== full.name) {
        if (Number(full.profile_name_blocked)) {
          return res.status(403).json({ ok: false, code: 'NAME_BLOCKED',
            error: 'အမည်ပြောင်းခွင့်ကို စီမံသူက ပိတ်ထားပါသည်။' });
        }
        const changedAt = full.display_name_changed_at
          ? Number(full.display_name_changed_at) : null;
        if (changedAt && atMs - changedAt < NAME_CHANGE_COOLDOWN_MS) {
          return res.status(429).json({ ok: false, code: 'NAME_CHANGE_COOLDOWN',
            error: 'အမည်ကို ၇ ရက်တစ်ကြိမ်သာ ပြောင်းနိုင်ပါသည်။',
            nameChangeAvailableAt: iso(changedAt + NAME_CHANGE_COOLDOWN_MS) });
        }
        sets.push('name=?', 'display_name_changed_at=?');
        vals.push(name, atMs);
      }
    }
    if (body.bio !== undefined) {
      const bio = String(body.bio || '').trim()
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
      if (bio.length > BIO_MAX) {
        return res.status(400).json({ ok: false, code: 'BIO_TOO_LONG',
          error: 'Bio သည် ' + BIO_MAX + ' လုံးထက် မကျော်ရပါ။' });
      }
      if (containsBanned(bio)) {
        return res.status(400).json({ ok: false, code: 'BIO_NOT_ALLOWED',
          error: 'Bio ထဲတွင် မသင့်လျော်သော စာလုံး ပါနေပါသည်။' });
      }
      sets.push('bio=?'); vals.push(bio);
    }
    if (body.avatarFrame !== undefined) {
      if (body.avatarFrame === null || body.avatarFrame === '') {
        sets.push('avatar_frame=?'); vals.push(null);
      } else {
        const frameId = String(body.avatarFrame);
        if (!FRAMES[frameId]) {
          return res.status(400).json({ ok: false, code: 'UNKNOWN_FRAME',
            error: 'Avatar frame မမှန်ပါ။' });
        }
        const owned = await store.sqlGet(
          'SELECT frame_id FROM player_frames WHERE player_id=? AND frame_id=?',
          [player.id, frameId]);
        if (!owned) {
          return res.status(403).json({ ok: false, code: 'FRAME_NOT_OWNED',
            error: 'ဤ Avatar frame ကို မရရှိသေးပါ။' });
        }
        sets.push('avatar_frame=?'); vals.push(frameId);
      }
    }
    if (body.profileTheme !== undefined) {
      const themeId = String(body.profileTheme || 'default');
      if (!THEMES[themeId]) {
        return res.status(400).json({ ok: false, code: 'UNKNOWN_THEME',
          error: 'Profile theme မမှန်ပါ။' });
      }
      if (themeId !== 'default') {
        const owned = await store.sqlGet(
          'SELECT theme_id FROM player_themes WHERE player_id=? AND theme_id=?',
          [player.id, themeId]);
        if (!owned) {
          return res.status(403).json({ ok: false, code: 'THEME_NOT_OWNED',
            error: 'ဤ Profile theme ကို မရရှိသေးပါ။' });
        }
      }
      sets.push('profile_theme=?'); vals.push(themeId);
    }
    if (body.showOnline !== undefined) {
      sets.push('show_online=?'); vals.push(body.showOnline ? 1 : 0);
    }
    if (body.showLastSeen !== undefined) {
      sets.push('show_last_seen=?'); vals.push(body.showLastSeen ? 1 : 0);
    }
    if (sets.length) {
      sets.push('updated_at=?'); vals.push(atMs, player.id);
      await store.sqlRun(
        `UPDATE players SET ${sets.join(', ')} WHERE id=?`, vals);
    }
    const fresh = await store.playerById(player.id);
    res.json({ ok: true, profile: await ownProfilePayload(fresh) });
  }));

  // ---- profile photo (authenticated blob, no public URL) ----
  app.post('/api/profile/photo', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    if (!actionRateOk('photo:' + player.id, 10, 60 * 60 * 1000)) {
      return rateLimited(res);
    }
    const full = await store.sqlGet(
      'SELECT profile_photo_blocked FROM players WHERE id=?', [player.id]);
    if (Number(full && full.profile_photo_blocked)) {
      return res.status(403).json({ ok: false, code: 'PHOTO_BLOCKED',
        error: 'ပရိုဖိုင်ဓာတ်ပုံ တင်ခွင့်ကို စီမံသူက ပိတ်ထားပါသည်။' });
    }
    const body = bodyOf(req);
    const b64 = String(body.photoBase64 || body.imageBase64 ||
      body.photo || '').replace(/^data:[^;]+;base64,/, '');
    if (!b64) {
      return res.status(400).json({ ok: false,
        error: 'photoBase64 လိုအပ်ပါသည်။' });
    }
    let buf;
    try { buf = Buffer.from(b64, 'base64'); } catch { buf = null; }
    if (!buf || !buf.length) {
      return res.status(400).json({ ok: false, error: 'ဓာတ်ပုံ ဖတ်၍ မရပါ။' });
    }
    if (buf.length > PHOTO_MAX_BYTES) {
      return res.status(413).json({ ok: false, code: 'PHOTO_TOO_LARGE',
        error: 'ဓာတ်ပုံသည် 1MB ထက် မကြီးရပါ။' });
    }
    const mime = sniffImageMime(buf);
    if (!mime) {
      return res.status(400).json({ ok: false, code: 'PHOTO_TYPE_NOT_ALLOWED',
        error: 'PNG / JPEG / WebP ဓာတ်ပုံသာ တင်နိုင်ပါသည်။' });
    }
    if (body.mimeType && String(body.mimeType) !== mime) {
      return res.status(400).json({ ok: false, code: 'PHOTO_TYPE_MISMATCH',
        error: 'ဓာတ်ပုံ အမျိုးအစား မကိုက်ညီပါ။' });
    }
    await store.sqlRun(
      `UPDATE players SET profile_photo_mime=?, profile_photo_data=?,
       profile_photo_updated_at=?, updated_at=? WHERE id=?`,
      [mime, buf, nowMs(), nowMs(), player.id]);
    res.json({ ok: true, hasPhoto: true, mimeType: mime,
      photoUrl: '/api/profile/photo' });
  }));

  async function sendPhoto(res, playerId) {
    const row = await store.sqlGet(
      'SELECT profile_photo_mime, profile_photo_data FROM players WHERE id=?',
      [playerId]);
    if (!row || !row.profile_photo_mime || !row.profile_photo_data) {
      return res.status(404).json({ ok: false, error: 'ဓာတ်ပုံ မရှိပါ။' });
    }
    const buf = Buffer.isBuffer(row.profile_photo_data)
      ? row.profile_photo_data : Buffer.from(row.profile_photo_data);
    res.setHeader('Content-Type', row.profile_photo_mime);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Content-Length', buf.length);
    return res.send(buf);
  }

  app.get('/api/profile/photo', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    return sendPhoto(res, player.id);
  }));

  app.delete('/api/profile/photo', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    await store.sqlRun(
      `UPDATE players SET profile_photo_mime=NULL, profile_photo_data=NULL,
       profile_photo_updated_at=NULL, updated_at=? WHERE id=?`,
      [nowMs(), player.id]);
    res.json({ ok: true, hasPhoto: false });
  }));

  // ---- player search / public profile ----
  app.get('/api/players/search', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    if (!actionRateOk('search:' + player.id, 20, 60 * 1000)) {
      return rateLimited(res);
    }
    const q = String(req.query.q || '').trim().slice(0, 40);
    if (q.length < 2) {
      return res.status(400).json({ ok: false,
        error: 'Game ID သို့မဟုတ် အမည် အနည်းဆုံး ၂ လုံး ထည့်ပါ။' });
    }
    if (/^[+\d][\d\s-]{6,}$/.test(q)) {
      return res.status(400).json({ ok: false,
        code: 'SEARCH_BY_PHONE_NOT_ALLOWED',
        error: 'ဖုန်းနံပါတ်ဖြင့် ရှာ၍ မရပါ။ Game ID သို့မဟုတ် အမည်ဖြင့် ရှာပါ။' });
    }
    const like = '%' + q.replace(/[%_\\]/g, '') + '%';
    const rows = await store.sqlAll(
      `SELECT ${PROFILE_COLS} FROM players
       WHERE id<>? AND COALESCE(disabled,0)=0 AND COALESCE(suspended,0)=0
         AND (UPPER(game_id) LIKE UPPER(?) OR LOWER(name) LIKE LOWER(?))
         AND id NOT IN (SELECT blocked_id FROM player_blocks WHERE blocker_id=?)
         AND id NOT IN (SELECT blocker_id FROM player_blocks WHERE blocked_id=?)
       ORDER BY CASE WHEN UPPER(game_id)=UPPER(?) THEN 0 ELSE 1 END, name
       LIMIT 20`,
      [player.id, like, like, player.id, player.id, q]);
    const players = [];
    for (const row of rows) {
      players.push(publicProfile(row,
        { relationship: await relationship(player.id, row.id) }));
    }
    res.json({ ok: true, players });
  }));

  app.get('/api/players/:gameId', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const row = await playerByGameId(req.params.gameId);
    if (!row || Number(row.disabled) || Number(row.suspended)) {
      return res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
    }
    // Blocked-by-them is invisible; blocked-by-me stays viewable so the
    // player can review/unblock, but presence is hidden.
    if (Number(row.id) !== Number(player.id) &&
        !(await iBlocked(player.id, row.id)) &&
        await blockedEither(player.id, row.id)) {
      return res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
    }
    const rel = await relationship(player.id, row.id);
    res.json({ ok: true, profile: { ...publicProfile(row, {
      relationship: rel, hidePresence: rel === 'blocked_by_me' }),
      rank: rankOf ? await rankOf(row.id) : null } });
  }));

  app.get('/api/players/:gameId/photo', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const row = await playerByGameId(req.params.gameId);
    if (!row || Number(row.disabled) || Number(row.suspended)) {
      return res.status(404).json({ ok: false, error: 'ဓာတ်ပုံ မရှိပါ။' });
    }
    if (Number(row.id) !== Number(player.id) &&
        await blockedEither(player.id, row.id)) {
      return res.status(404).json({ ok: false, error: 'ဓာတ်ပုံ မရှိပါ။' });
    }
    return sendPhoto(res, row.id);
  }));

  // ---- friends ----
  async function friendCount(playerId) {
    const row = await store.sqlGet(
      `SELECT COUNT(*) AS n FROM friendships
       WHERE player_low=? OR player_high=?`, [playerId, playerId]);
    return Number(row && row.n) || 0;
  }
  async function resolveTarget(req, res) {
    const body = bodyOf(req);
    const gameId = body.gameId || body.targetGameId || req.params.gameId;
    const row = await playerByGameId(gameId);
    if (!row || Number(row.disabled) || Number(row.suspended)) {
      res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
      return null;
    }
    return row;
  }

  app.post('/api/friends/requests', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    if (!actionRateOk('friendreq:' + player.id, 20, 60 * 60 * 1000)) {
      return rateLimited(res);
    }
    const target = await resolveTarget(req, res);
    if (!target) return;
    if (Number(target.id) === Number(player.id)) {
      return res.status(400).json({ ok: false,
        error: 'ကိုယ့်ကိုယ်ကို မိတ်ဆွေ တောင်း၍ မရပါ။' });
    }
    if (await blockedEither(player.id, target.id)) {
      return res.status(403).json({ ok: false, code: 'BLOCKED',
        error: 'ဤကစားသမားထံ မိတ်ဆွေ တောင်း၍ မရပါ။' });
    }
    if (await areFriends(player.id, target.id)) {
      return res.status(409).json({ ok: false, code: 'ALREADY_FRIENDS',
        error: 'မိတ်ဆွေ ဖြစ်ပြီးသားပါ။' });
    }
    const reverse = await store.sqlGet(
      `SELECT id FROM friend_requests
       WHERE from_id=? AND to_id=? AND status='pending'`,
      [target.id, player.id]);
    if (reverse) {
      return res.status(409).json({ ok: false,
        code: 'REQUEST_ALREADY_RECEIVED', requestId: Number(reverse.id),
        error: 'ဤကစားသမားက သင့်ထံ တောင်းထားပြီးပါပြီ။ လက်ခံပေးပါ။' });
    }
    if (await friendCount(player.id) >= FRIEND_CAP ||
        await friendCount(target.id) >= FRIEND_CAP) {
      return res.status(409).json({ ok: false, code: 'FRIEND_CAP',
        error: 'မိတ်ဆွေ အရေအတွက် ပြည့်နေပါသည်။' });
    }
    const atMs = nowMs();
    await store.sqlRun(
      `INSERT INTO friend_requests(from_id, to_id, status, created_at, updated_at)
       VALUES(?,?,'pending',?,?)
       ON CONFLICT(from_id, to_id)
       DO UPDATE SET status='pending', created_at=excluded.created_at,
         updated_at=excluded.updated_at`,
      [player.id, target.id, atMs, atMs]);
    const row = await store.sqlGet(
      'SELECT id, status FROM friend_requests WHERE from_id=? AND to_id=?',
      [player.id, target.id]);
    res.status(201).json({ ok: true, requestId: Number(row.id),
      status: 'pending', profile: publicProfile(target,
        { relationship: 'request_sent' }) });
  }));

  app.get('/api/friends/requests', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const incomingRows = await store.sqlAll(
      `SELECT r.id AS request_id, r.created_at AS requested_at, ${PROFILE_COLS.split(',').map((c) => 'p.' + c.trim()).join(', ')}
       FROM friend_requests r JOIN players p ON p.id=r.from_id
       WHERE r.to_id=? AND r.status='pending'
         AND COALESCE(p.disabled,0)=0 AND COALESCE(p.suspended,0)=0
       ORDER BY r.id DESC`, [player.id]);
    const outgoingRows = await store.sqlAll(
      `SELECT r.id AS request_id, r.created_at AS requested_at, ${PROFILE_COLS.split(',').map((c) => 'p.' + c.trim()).join(', ')}
       FROM friend_requests r JOIN players p ON p.id=r.to_id
       WHERE r.from_id=? AND r.status='pending'
         AND COALESCE(p.disabled,0)=0 AND COALESCE(p.suspended,0)=0
       ORDER BY r.id DESC`, [player.id]);
    const mapReq = (r, rel) => ({
      requestId: Number(r.request_id),
      requestedAt: iso(r.requested_at),
      profile: publicProfile(r, { relationship: rel }),
    });
    res.json({ ok: true,
      incoming: incomingRows.map((r) => mapReq(r, 'request_received')),
      outgoing: outgoingRows.map((r) => mapReq(r, 'request_sent')) });
  }));

  app.post('/api/friends/requests/:id/:action', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const action = String(req.params.action || '');
    if (!['accept', 'decline', 'cancel'].includes(action)) {
      return res.status(404).json({ ok: false, error: 'မတွေ့ပါ။' });
    }
    const requestId = Number(req.params.id);
    if (!Number.isInteger(requestId) || requestId < 1) {
      return res.status(400).json({ ok: false, error: 'request id မမှန်ပါ။' });
    }
    const row = await store.sqlGet(
      'SELECT * FROM friend_requests WHERE id=?', [requestId]);
    if (!row || row.status !== 'pending') {
      return res.status(404).json({ ok: false,
        error: 'မိတ်ဆွေ တောင်းဆိုမှု မတွေ့ပါ။' });
    }
    const atMs = nowMs();
    if (action === 'cancel') {
      if (Number(row.from_id) !== Number(player.id)) {
        return res.status(403).json({ ok: false, error: 'ခွင့်မပြုပါ။' });
      }
      await store.sqlRun(
        "UPDATE friend_requests SET status='cancelled', updated_at=? WHERE id=?",
        [atMs, requestId]);
      return res.json({ ok: true, status: 'cancelled' });
    }
    if (Number(row.to_id) !== Number(player.id)) {
      return res.status(403).json({ ok: false, error: 'ခွင့်မပြုပါ။' });
    }
    if (action === 'decline') {
      await store.sqlRun(
        "UPDATE friend_requests SET status='declined', updated_at=? WHERE id=?",
        [atMs, requestId]);
      return res.json({ ok: true, status: 'declined' });
    }
    // accept
    if (await blockedEither(player.id, row.from_id)) {
      return res.status(403).json({ ok: false, code: 'BLOCKED',
        error: 'ပိတ်ထားသော ကစားသမားနှင့် မိတ်ဆွေ ဖွဲ့၍ မရပါ။' });
    }
    if (await friendCount(player.id) >= FRIEND_CAP ||
        await friendCount(row.from_id) >= FRIEND_CAP) {
      return res.status(409).json({ ok: false, code: 'FRIEND_CAP',
        error: 'မိတ်ဆွေ အရေအတွက် ပြည့်နေပါသည်။' });
    }
    const [low, high] = lowHigh(player.id, row.from_id);
    await store.sqlTransaction(async (tx) => {
      await tx.sqlRun(
        `INSERT INTO friendships(player_low, player_high, created_at)
         VALUES(?,?,?) ON CONFLICT DO NOTHING`, [low, high, atMs]);
      await tx.sqlRun(
        "UPDATE friend_requests SET status='accepted', updated_at=? WHERE id=?",
        [atMs, requestId]);
    });
    const other = await profileRowById(row.from_id);
    res.json({ ok: true, status: 'accepted',
      profile: publicProfile(other, { relationship: 'friend' }) });
  }));

  app.get('/api/friends', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const rows = await store.sqlAll(
      `SELECT f.created_at AS friends_since,
              ${PROFILE_COLS.split(',').map((c) => 'p.' + c.trim()).join(', ')}
       FROM friendships f
       JOIN players p ON p.id = CASE WHEN f.player_low=? THEN f.player_high
                                     ELSE f.player_low END
       WHERE (f.player_low=? OR f.player_high=?)
         AND COALESCE(p.disabled,0)=0 AND COALESCE(p.suspended,0)=0
       ORDER BY p.name`,
      [player.id, player.id, player.id]);
    res.json({ ok: true, friendCap: FRIEND_CAP,
      friends: rows.map((r) => ({
        ...publicProfile(r, { relationship: 'friend' }),
        friendsSince: iso(r.friends_since),
      })) });
  }));

  async function unfriend(req, res) {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const target = await resolveTarget(req, res);
    if (!target) return;
    const [low, high] = lowHigh(player.id, target.id);
    const out = await store.sqlRun(
      'DELETE FROM friendships WHERE player_low=? AND player_high=?',
      [low, high]);
    res.json({ ok: true, unfriended: out.changes > 0 });
  }
  app.delete('/api/friends/:gameId', asyncHandler(unfriend));
  app.post('/api/friends/:gameId/unfriend', asyncHandler(unfriend));

  // ---- blocks ----
  async function applyBlock(meId, otherId, blocked) {
    const atMs = nowMs();
    if (blocked) {
      await store.sqlRun(
        `INSERT INTO player_blocks(blocker_id, blocked_id, created_at)
         VALUES(?,?,?) ON CONFLICT DO NOTHING`, [meId, otherId, atMs]);
      const [low, high] = lowHigh(meId, otherId);
      await store.sqlRun(
        'DELETE FROM friendships WHERE player_low=? AND player_high=?',
        [low, high]);
      await store.sqlRun(
        `UPDATE friend_requests SET status='cancelled', updated_at=?
         WHERE status='pending'
           AND ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?))`,
        [atMs, meId, otherId, otherId, meId]);
    } else {
      await store.sqlRun(
        'DELETE FROM player_blocks WHERE blocker_id=? AND blocked_id=?',
        [meId, otherId]);
    }
  }

  app.get('/api/blocks', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const rows = await store.sqlAll(
      `SELECT b.created_at AS blocked_at, p.game_id, p.name, p.avatar_frame,
              p.profile_photo_mime
       FROM player_blocks b JOIN players p ON p.id=b.blocked_id
       WHERE b.blocker_id=? ORDER BY b.created_at DESC`, [player.id]);
    res.json({ ok: true, blocks: rows.map((r) => ({
      gameId: r.game_id, displayName: r.name,
      avatarFrame: r.avatar_frame || null,
      hasPhoto: !!r.profile_photo_mime, blockedAt: iso(r.blocked_at),
    })) });
  }));

  app.post('/api/blocks', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const target = await resolveTarget(req, res);
    if (!target) return;
    if (Number(target.id) === Number(player.id)) {
      return res.status(400).json({ ok: false,
        error: 'ကိုယ့်ကိုယ်ကို ပိတ်၍ မရပါ။' });
    }
    await applyBlock(player.id, target.id, true);
    res.json({ ok: true, blocked: true, gameId: target.game_id });
  }));

  async function unblock(req, res) {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const target = await resolveTarget(req, res);
    if (!target) return;
    await applyBlock(player.id, target.id, false);
    res.json({ ok: true, blocked: false, gameId: target.game_id });
  }
  app.delete('/api/blocks/:gameId', asyncHandler(unblock));
  app.post('/api/blocks/:gameId/unblock', asyncHandler(unblock));

  // ---- reports ----
  app.post('/api/reports', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    if (!actionRateOk('report:' + player.id, 10, 60 * 60 * 1000)) {
      return rateLimited(res);
    }
    const body = bodyOf(req);
    const target = await resolveTarget(req, res);
    if (!target) return;
    if (Number(target.id) === Number(player.id)) {
      return res.status(400).json({ ok: false,
        error: 'ကိုယ့်ကိုယ်ကို တိုင်ကြား၍ မရပါ။' });
    }
    const category = String(body.category || '');
    if (!REPORT_CATEGORIES.includes(category)) {
      return res.status(400).json({ ok: false, code: 'INVALID_CATEGORY',
        error: 'တိုင်ကြားမှု အမျိုးအစား ရွေးပါ။', categories: REPORT_CATEGORIES });
    }
    const details = String(body.details || '').trim().slice(0, 500);
    let contextType = null;
    let contextId = null;
    if (body.contextType === 'chat_message' && body.contextId != null) {
      const msgId = Number(body.contextId);
      const msg = Number.isInteger(msgId) ? await store.sqlGet(
        `SELECT m.id, m.sender_id, c.player_low, c.player_high
         FROM chat_messages m
         JOIN chat_conversations c ON c.id=m.conversation_id
         WHERE m.id=?`, [msgId]) : null;
      const participant = msg &&
        (Number(msg.player_low) === Number(player.id) ||
         Number(msg.player_high) === Number(player.id));
      if (!msg || !participant ||
          Number(msg.sender_id) !== Number(target.id)) {
        return res.status(400).json({ ok: false, code: 'INVALID_CONTEXT',
          error: 'Chat message ကို စစ်၍ မရပါ။' });
      }
      contextType = 'chat_message';
      contextId = msgId;
    } else if (body.contextType === 'profile') {
      contextType = 'profile';
    }
    const out = await store.sqlRun(
      `INSERT INTO player_reports(reporter_id, reported_id, category, details,
       context_type, context_id, status, created_at)
       VALUES(?,?,?,?,?,?,'open',?) RETURNING id`,
      [player.id, target.id, category, details, contextType, contextId,
       nowMs()]);
    res.status(201).json({ ok: true,
      reportId: Number(out.rows[0].id), status: 'open' });
  }));

  app.get('/api/reports/mine', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const rows = await store.sqlAll(
      `SELECT r.id, r.category, r.status, r.created_at, r.reviewed_at,
              p.game_id, p.name
       FROM player_reports r JOIN players p ON p.id=r.reported_id
       WHERE r.reporter_id=? ORDER BY r.id DESC LIMIT 50`, [player.id]);
    res.json({ ok: true, reports: rows.map((r) => ({
      reportId: Number(r.id), category: r.category, status: r.status,
      reportedGameId: r.game_id, reportedName: r.name,
      createdAt: iso(r.created_at), reviewedAt: iso(r.reviewed_at),
    })) });
  }));

  // ---- chat (friends only) ----
  function publicMessage(m, meId) {
    return {
      id: Number(m.id),
      senderGameId: m.sender_game_id || null,
      mine: Number(m.sender_id) === Number(meId),
      body: m.body,
      readAt: iso(m.read_at),
      createdAt: iso(m.created_at),
    };
  }
  async function conversationFor(meId, conversationId) {
    const id = Number(conversationId);
    if (!Number.isInteger(id) || id < 1) return null;
    const conv = await store.sqlGet(
      'SELECT * FROM chat_conversations WHERE id=?', [id]);
    if (!conv) return null;
    if (Number(conv.player_low) !== Number(meId) &&
        Number(conv.player_high) !== Number(meId)) return null;
    return conv;
  }
  const otherOf = (conv, meId) =>
    Number(conv.player_low) === Number(meId)
      ? Number(conv.player_high) : Number(conv.player_low);

  app.get('/api/chat/conversations', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const convs = await store.sqlAll(
      `SELECT * FROM chat_conversations
       WHERE player_low=? OR player_high=? ORDER BY updated_at DESC`,
      [player.id, player.id]);
    const out = [];
    for (const conv of convs) {
      const otherId = otherOf(conv, player.id);
      const other = await profileRowById(otherId);
      if (!other) continue;
      const last = await store.sqlGet(
        `SELECT m.*, p.game_id AS sender_game_id FROM chat_messages m
         JOIN players p ON p.id=m.sender_id
         WHERE m.conversation_id=? ORDER BY m.id DESC LIMIT 1`, [conv.id]);
      const unread = await store.sqlGet(
        `SELECT COUNT(*) AS n FROM chat_messages
         WHERE conversation_id=? AND sender_id<>? AND read_at IS NULL`,
        [conv.id, player.id]);
      out.push({
        conversationId: Number(conv.id),
        profile: publicProfile(other, {
          relationship: await relationship(player.id, otherId) }),
        blocked: await blockedEither(player.id, otherId),
        unreadCount: Number(unread && unread.n) || 0,
        lastMessage: last ? publicMessage(last, player.id) : null,
        updatedAt: iso(conv.updated_at),
      });
    }
    res.json({ ok: true, conversations: out });
  }));

  app.post('/api/chat/conversations', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const target = await resolveTarget(req, res);
    if (!target) return;
    if (Number(target.id) === Number(player.id)) {
      return res.status(400).json({ ok: false,
        error: 'ကိုယ့်ကိုယ်နှင့် စာပို့၍ မရပါ။' });
    }
    if (await blockedEither(player.id, target.id)) {
      return res.status(403).json({ ok: false, code: 'BLOCKED',
        error: 'ဤကစားသမားနှင့် စာပို့၍ မရပါ။' });
    }
    if (!(await areFriends(player.id, target.id))) {
      return res.status(403).json({ ok: false, code: 'NOT_FRIENDS',
        error: 'မိတ်ဆွေ ဖြစ်ပြီးမှသာ စာပို့နိုင်ပါသည်။' });
    }
    const [low, high] = lowHigh(player.id, target.id);
    const atMs = nowMs();
    await store.sqlRun(
      `INSERT INTO chat_conversations(player_low, player_high, created_at, updated_at)
       VALUES(?,?,?,?) ON CONFLICT(player_low, player_high) DO NOTHING`,
      [low, high, atMs, atMs]);
    const conv = await store.sqlGet(
      'SELECT * FROM chat_conversations WHERE player_low=? AND player_high=?',
      [low, high]);
    res.json({ ok: true, conversationId: Number(conv.id),
      profile: publicProfile(target, { relationship: 'friend' }) });
  }));

  app.get('/api/chat/conversations/:id/messages',
    asyncHandler(async (req, res) => {
      const player = await requirePlayer(req, res);
      if (!player) return;
      const conv = await conversationFor(player.id, req.params.id);
      if (!conv) {
        return res.status(404).json({ ok: false,
          error: 'စကားဝိုင်း မတွေ့ပါ။' });
      }
      const limitRaw = parseInt(req.query.limit, 10);
      const limit = Number.isInteger(limitRaw)
        ? Math.min(100, Math.max(1, limitRaw)) : 50;
      const beforeRaw = parseInt(req.query.before, 10);
      const before = Number.isInteger(beforeRaw) && beforeRaw > 0
        ? beforeRaw : null;
      const rows = before
        ? await store.sqlAll(
            `SELECT m.*, p.game_id AS sender_game_id FROM chat_messages m
             JOIN players p ON p.id=m.sender_id
             WHERE m.conversation_id=? AND m.id<? ORDER BY m.id DESC LIMIT ?`,
            [conv.id, before, limit + 1])
        : await store.sqlAll(
            `SELECT m.*, p.game_id AS sender_game_id FROM chat_messages m
             JOIN players p ON p.id=m.sender_id
             WHERE m.conversation_id=? ORDER BY m.id DESC LIMIT ?`,
            [conv.id, limit + 1]);
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit).reverse();
      // Fetching the latest page marks incoming messages read (receipt).
      if (!before) {
        await store.sqlRun(
          `UPDATE chat_messages SET read_at=?
           WHERE conversation_id=? AND sender_id<>? AND read_at IS NULL`,
          [nowMs(), conv.id, player.id]);
      }
      res.json({ ok: true, conversationId: Number(conv.id),
        messages: page.map((m) => publicMessage(m, player.id)),
        hasMore,
        nextBefore: hasMore && page.length ? Number(page[0].id) : null });
    }));

  app.post('/api/chat/conversations/:id/messages',
    asyncHandler(async (req, res) => {
      const player = await requirePlayer(req, res);
      if (!player) return;
      const conv = await conversationFor(player.id, req.params.id);
      if (!conv) {
        return res.status(404).json({ ok: false,
          error: 'စကားဝိုင်း မတွေ့ပါ။' });
      }
      const otherId = otherOf(conv, player.id);
      if (await blockedEither(player.id, otherId)) {
        return res.status(403).json({ ok: false, code: 'BLOCKED',
          error: 'ပိတ်ထားသဖြင့် စာပို့၍ မရပါ။' });
      }
      if (!(await areFriends(player.id, otherId))) {
        return res.status(403).json({ ok: false, code: 'NOT_FRIENDS',
          error: 'မိတ်ဆွေ မဟုတ်တော့သဖြင့် စာပို့၍ မရပါ။' });
      }
      const other = await profileRowById(otherId);
      if (!other || Number(other.disabled) || Number(other.suspended)) {
        return res.status(403).json({ ok: false,
          error: 'ဤကစားသမားထံ စာပို့၍ မရပါ။' });
      }
      if (!actionRateOk('chat:' + player.id, 30, 60 * 1000)) {
        return rateLimited(res);
      }
      const rawBody = String(bodyOf(req).body || '').trim();
      if (!rawBody) {
        return res.status(400).json({ ok: false, error: 'စာသား ထည့်ပါ။' });
      }
      if (rawBody.length > CHAT_MAX_CHARS) {
        return res.status(400).json({ ok: false, code: 'MESSAGE_TOO_LONG',
          error: 'စာသည် ' + CHAT_MAX_CHARS + ' လုံးထက် မကျော်ရပါ။' });
      }
      // Spam guard: identical message repeated rapidly.
      const recentSame = await store.sqlGet(
        `SELECT COUNT(*) AS n FROM chat_messages
         WHERE conversation_id=? AND sender_id=? AND body=? AND created_at>?`,
        [conv.id, player.id, maskBanned(rawBody), nowMs() - 60000]);
      if (Number(recentSame && recentSame.n) >= 5) {
        return res.status(429).json({ ok: false, code: 'SPAM_DETECTED',
          error: 'တူညီသောစာကို အကြိမ်ကြိမ် ပို့နေပါသည်။ ခဏစောင့်ပါ။' });
      }
      const atMs = nowMs();
      const out = await store.sqlRun(
        `INSERT INTO chat_messages(conversation_id, sender_id, body, created_at)
         VALUES(?,?,?,?) RETURNING id`,
        [conv.id, player.id, maskBanned(rawBody), atMs]);
      await store.sqlRun(
        'UPDATE chat_conversations SET updated_at=? WHERE id=?',
        [atMs, conv.id]);
      const msg = await store.sqlGet(
        `SELECT m.*, p.game_id AS sender_game_id FROM chat_messages m
         JOIN players p ON p.id=m.sender_id WHERE m.id=?`,
        [out.rows[0].id]);
      res.status(201).json({ ok: true,
        message: publicMessage(msg, player.id) });
    }));

  app.post('/api/chat/conversations/:id/read', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const conv = await conversationFor(player.id, req.params.id);
    if (!conv) {
      return res.status(404).json({ ok: false, error: 'စကားဝိုင်း မတွေ့ပါ။' });
    }
    const out = await store.sqlRun(
      `UPDATE chat_messages SET read_at=?
       WHERE conversation_id=? AND sender_id<>? AND read_at IS NULL`,
      [nowMs(), conv.id, player.id]);
    res.json({ ok: true, markedRead: out.changes });
  }));

  app.get('/api/chat/unread-count', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const row = await store.sqlGet(
      `SELECT COUNT(*) AS n FROM chat_messages m
       JOIN chat_conversations c ON c.id=m.conversation_id
       WHERE (c.player_low=? OR c.player_high=?)
         AND m.sender_id<>? AND m.read_at IS NULL`,
      [player.id, player.id, player.id]);
    res.json({ ok: true, unreadCount: Number(row && row.n) || 0 });
  }));

  // ---- milestone rewards ----
  async function milestoneConfig() {
    let stored = null;
    try {
      const raw = await store.getConfig('milestone_rewards');
      if (raw) stored = JSON.parse(raw);
    } catch { stored = null; }
    const levels = {};
    for (const level of MILESTONE_LEVELS) {
      levels[level] = { ...DEFAULT_MILESTONE_CONFIG.levels[level],
        ...((stored && stored.levels && stored.levels[level]) || {}) };
      // Frame/theme ids are fixed by design, never admin-editable.
      if (DEFAULT_MILESTONE_CONFIG.levels[level].frameId) {
        levels[level].frameId = DEFAULT_MILESTONE_CONFIG.levels[level].frameId;
      }
      if (DEFAULT_MILESTONE_CONFIG.levels[level].themeId) {
        levels[level].themeId = DEFAULT_MILESTONE_CONFIG.levels[level].themeId;
      }
    }
    return { levels };
  }

  function rewardDescription(level, cfg) {
    const parts = [];
    if (cfg.frameId && FRAMES[cfg.frameId]) {
      parts.push({ type: 'avatar_frame', frame: FRAMES[cfg.frameId] });
    }
    if (cfg.themeId && THEMES[cfg.themeId]) {
      parts.push({ type: 'profile_theme', theme: THEMES[cfg.themeId] });
    }
    if (cfg.toolSku) {
      parts.push({ type: 'repair_tool', toolSku: cfg.toolSku, quantity: 1 });
    }
    if (cfg.randomPartCategory) {
      parts.push({ type: 'random_spare_part',
        category: cfg.randomPartCategory, quantity: 1 });
    }
    if (cfg.coins) parts.push({ type: 'gold_coins', coins: cfg.coins });
    return parts;
  }

  app.get('/api/rewards/milestones', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const cfg = await milestoneConfig();
    const completed = progressOf(player).completed;
    const claims = await store.sqlAll(
      'SELECT level, reward_json, claimed_at FROM milestone_claims WHERE player_id=?',
      [player.id]);
    const byLevel = {};
    for (const c of claims) byLevel[Number(c.level)] = c;
    res.json({ ok: true, completedLevels: completed,
      milestones: MILESTONE_LEVELS.map((level) => ({
        level,
        reward: rewardDescription(level, cfg.levels[level]),
        eligible: completed >= level,
        claimed: !!byLevel[level],
        claimedAt: byLevel[level] ? iso(byLevel[level].claimed_at) : null,
        granted: byLevel[level]
          ? JSON.parse(byLevel[level].reward_json || '{}') : null,
      })) });
  }));

  app.post('/api/rewards/claim', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const level = Number(bodyOf(req).level);
    if (!MILESTONE_LEVELS.includes(level)) {
      return res.status(400).json({ ok: false, code: 'INVALID_MILESTONE',
        error: 'Milestone အဆင့် မမှန်ပါ။', levels: MILESTONE_LEVELS });
    }
    await withPlayerLock(player.id, async () => {
      const fresh = await store.playerById(player.id);
      const completed = progressOf(fresh).completed;
      const existing = await store.sqlGet(
        'SELECT * FROM milestone_claims WHERE player_id=? AND level=?',
        [player.id, level]);
      if (existing) {
        // Idempotent: repeat claims return the original grant, no re-pay.
        return res.json({ ok: true, alreadyClaimed: true, level,
          claimedAt: iso(existing.claimed_at),
          granted: JSON.parse(existing.reward_json || '{}'),
          goldCoins: goldCoinsOf(fresh) });
      }
      if (completed < level) {
        return res.status(403).json({ ok: false,
          code: 'MILESTONE_NOT_REACHED',
          error: 'အဆင့် ' + level + ' ပြီးမြောက်မှ ရယူနိုင်ပါသည်။',
          completedLevels: completed, requiredLevel: level });
      }
      const cfg = (await milestoneConfig()).levels[level];
      const atMs = nowMs();
      let granted;
      try {
        granted = await store.sqlTransaction(async (tx) => {
          const g = { level, items: [] };
          // Claim row first: the UNIQUE(player_id, level) index is the
          // hard guarantee against double-claims, even across instances.
          await tx.sqlRun(
            `INSERT INTO milestone_claims(player_id, level, reward_json, claimed_at)
             VALUES(?,?,'{}',?)`, [player.id, level, atMs]);
          if (cfg.frameId) {
            await tx.sqlRun(
              `INSERT INTO player_frames(player_id, frame_id, source, acquired_at)
               VALUES(?,?,'milestone',?) ON CONFLICT DO NOTHING`,
              [player.id, cfg.frameId, atMs]);
            g.items.push({ type: 'avatar_frame', frame: FRAMES[cfg.frameId] });
          }
          if (cfg.themeId) {
            await tx.sqlRun(
              `INSERT INTO player_themes(player_id, theme_id, source, acquired_at)
               VALUES(?,?,'milestone',?) ON CONFLICT DO NOTHING`,
              [player.id, cfg.themeId, atMs]);
            g.items.push({ type: 'profile_theme', theme: THEMES[cfg.themeId] });
          }
          let itemRow = null;
          let itemType = null;
          if (cfg.toolSku) {
            itemRow = await tx.sqlGet(
              'SELECT * FROM shop_items WHERE sku=? AND active=1',
              [cfg.toolSku]);
            itemType = 'repair_tool';
            if (!itemRow) {
              // Fallback: any active professional hand tool.
              itemRow = await tx.sqlGet(
                `SELECT * FROM shop_items
                 WHERE category='hand_tools' AND active=1
                 ORDER BY buy_price DESC LIMIT 1`, []);
            }
          } else if (cfg.randomPartCategory) {
            const parts = await tx.sqlAll(
              'SELECT * FROM shop_items WHERE category=? AND active=1 ORDER BY id',
              [cfg.randomPartCategory]);
            if (parts.length) {
              itemRow = parts[crypto.randomInt(parts.length)];
            }
            itemType = 'random_spare_part';
          }
          if (itemRow) {
            const inv = await tx.sqlGet(
              'SELECT * FROM player_inventory WHERE player_id=? AND item_id=?',
              [player.id, itemRow.id]);
            const newQty = (inv ? Number(inv.quantity) : 0) + 1;
            await tx.sqlRun(
              `INSERT INTO player_inventory(player_id, item_id, quantity,
                 durability_percent, updated_at) VALUES(?,?,?,100,?)
               ON CONFLICT(player_id, item_id)
               DO UPDATE SET quantity=excluded.quantity,
                 updated_at=excluded.updated_at`,
              [player.id, itemRow.id, newQty, atMs]);
            g.items.push({ type: itemType, quantity: 1, item: {
              itemId: Number(itemRow.id), sku: itemRow.sku || null,
              name: itemRow.name, category: itemRow.category,
              quality: itemRow.quality } });
          }
          if (cfg.coins) {
            const prow = await tx.sqlGet(
              'SELECT gold_coins FROM players WHERE id=?', [player.id]);
            const balanceAfter = Number(prow.gold_coins) + cfg.coins;
            await tx.sqlRun(
              'UPDATE players SET gold_coins=?, coins=?, updated_at=? WHERE id=?',
              [balanceAfter, balanceAfter, atMs, player.id]);
            await tx.sqlRun(
              `INSERT INTO coin_transactions(player_id, type, amount,
                 balance_after, level, phone_tier, reason, client_result_id,
                 created_at)
               VALUES(?,'milestone_reward',?,?,?,NULL,?,?,?)`,
              [player.id, cfg.coins, balanceAfter, level,
               'milestone_level_' + level, 'milestone:' + level, atMs]);
            g.items.push({ type: 'gold_coins', coins: cfg.coins,
              balanceAfter });
            g.goldCoins = balanceAfter;
          }
          await tx.sqlRun(
            'UPDATE milestone_claims SET reward_json=? WHERE player_id=? AND level=?',
            [JSON.stringify(g), player.id, level]);
          return g;
        });
      } catch (e) {
        if (/unique|duplicate/i.test(String(e && e.message))) {
          const again = await store.sqlGet(
            'SELECT * FROM milestone_claims WHERE player_id=? AND level=?',
            [player.id, level]);
          if (again) {
            return res.json({ ok: true, alreadyClaimed: true, level,
              claimedAt: iso(again.claimed_at),
              granted: JSON.parse(again.reward_json || '{}') });
          }
        }
        throw e;
      }
      const after = await store.playerById(player.id);
      const inventory = await store.inventoryOf(player.id);
      res.json({ ok: true, alreadyClaimed: false, level,
        claimedAt: iso(atMs), granted,
        goldCoins: goldCoinsOf(after),
        inventory: inventory.map(publicInventoryRow),
        profile: await ownProfilePayload(after) });
    });
  }));

  // ---- admin: profile moderation, reports, reward config/claims ----
  app.post('/api/admin/players/:id/profile-moderation',
    asyncHandler(async (req, res) => {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const playerId = Number(req.params.id);
      const target = Number.isInteger(playerId)
        ? await profileRowById(playerId) : null;
      if (!target) {
        return res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
      }
      const body = bodyOf(req);
      const action = String(body.action || '');
      const reason = String(body.reason || '').trim().slice(0, 300);
      const atMs = nowMs();
      const placeholder = 'Player ' + String(target.game_id || '').slice(-4);
      const actions = {
        remove_photo: `UPDATE players SET profile_photo_mime=NULL,
          profile_photo_data=NULL, profile_photo_updated_at=NULL,
          updated_at=? WHERE id=?`,
        block_photo: `UPDATE players SET profile_photo_mime=NULL,
          profile_photo_data=NULL, profile_photo_updated_at=NULL,
          profile_photo_blocked=1, updated_at=? WHERE id=?`,
        unblock_photo: `UPDATE players SET profile_photo_blocked=0,
          updated_at=? WHERE id=?`,
        reset_name: null, // handled below (placeholder name)
        block_name: null,
        unblock_name: `UPDATE players SET profile_name_blocked=0,
          updated_at=? WHERE id=?`,
      };
      if (!(action in actions)) {
        return res.status(400).json({ ok: false, code: 'INVALID_ACTION',
          error: 'action မမှန်ပါ။', actions: Object.keys(actions) });
      }
      if (action === 'reset_name' || action === 'block_name') {
        await store.sqlRun(
          `UPDATE players SET name=?, bio='', display_name_changed_at=NULL,
           profile_name_blocked=?, updated_at=? WHERE id=?`,
          [placeholder, action === 'block_name' ? 1 : 0, atMs, playerId]);
      } else {
        await store.sqlRun(actions[action], [atMs, playerId]);
      }
      await audit(admin, 'profile_moderation_' + action, 'player', playerId,
        { gameId: target.game_id, reason });
      const fresh = await profileRowById(playerId);
      res.json({ ok: true, action,
        profile: publicProfile(fresh, { hidePresence: true }) });
    }));

  app.get('/api/admin/reports', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const status = String(req.query.status || '').trim();
    const rows = status
      ? await store.sqlAll(
          `SELECT r.*, a.game_id AS reporter_game_id, a.name AS reporter_name,
                  b.game_id AS reported_game_id, b.name AS reported_name
           FROM player_reports r
           JOIN players a ON a.id=r.reporter_id
           JOIN players b ON b.id=r.reported_id
           WHERE r.status=? ORDER BY r.id DESC LIMIT 200`, [status])
      : await store.sqlAll(
          `SELECT r.*, a.game_id AS reporter_game_id, a.name AS reporter_name,
                  b.game_id AS reported_game_id, b.name AS reported_name
           FROM player_reports r
           JOIN players a ON a.id=r.reporter_id
           JOIN players b ON b.id=r.reported_id
           ORDER BY r.id DESC LIMIT 200`, []);
    res.json({ ok: true, reports: rows.map((r) => ({
      reportId: Number(r.id), category: r.category, details: r.details,
      contextType: r.context_type || null,
      contextId: r.context_id == null ? null : Number(r.context_id),
      status: r.status,
      reporter: { playerId: Number(r.reporter_id),
        gameId: r.reporter_game_id, displayName: r.reporter_name },
      reported: { playerId: Number(r.reported_id),
        gameId: r.reported_game_id, displayName: r.reported_name },
      reviewedBy: r.reviewed_by || null,
      reviewedAt: iso(r.reviewed_at),
      reviewNote: r.review_note || null,
      createdAt: iso(r.created_at),
    })) });
  }));

  app.post('/api/admin/reports/:id/review', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const reportId = Number(req.params.id);
    const report = Number.isInteger(reportId) ? await store.sqlGet(
      'SELECT * FROM player_reports WHERE id=?', [reportId]) : null;
    if (!report) {
      return res.status(404).json({ ok: false, error: 'Report မတွေ့ပါ။' });
    }
    const body = bodyOf(req);
    const status = String(body.status || '');
    if (!['reviewed', 'dismissed', 'actioned', 'open'].includes(status)) {
      return res.status(400).json({ ok: false, code: 'INVALID_STATUS',
        error: 'status မမှန်ပါ။' });
    }
    const note = String(body.note || '').trim().slice(0, 500);
    await store.sqlRun(
      `UPDATE player_reports SET status=?, reviewed_by=?, reviewed_at=?,
       review_note=? WHERE id=?`,
      [status, admin.username, nowMs(), note || null, reportId]);
    await audit(admin, 'report_review', 'player_report', reportId,
      { status, category: report.category,
        reportedId: Number(report.reported_id) });
    res.json({ ok: true, reportId, status });
  }));

  // Admin may read chat ONLY for a report that references a chat message.
  // The view is limited to that conversation and is audit-logged.
  app.get('/api/admin/reports/:id/chat', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const reportId = Number(req.params.id);
    const report = Number.isInteger(reportId) ? await store.sqlGet(
      'SELECT * FROM player_reports WHERE id=?', [reportId]) : null;
    if (!report) {
      return res.status(404).json({ ok: false, error: 'Report မတွေ့ပါ။' });
    }
    if (report.context_type !== 'chat_message' || !report.context_id) {
      return res.status(403).json({ ok: false, code: 'NO_CHAT_CONTEXT',
        error: 'ဤ Report တွင် Chat အထောက်အထား မပါသဖြင့် Chat ကို ကြည့်၍ မရပါ။' });
    }
    const anchor = await store.sqlGet(
      'SELECT conversation_id FROM chat_messages WHERE id=?',
      [report.context_id]);
    if (!anchor) {
      return res.status(404).json({ ok: false, error: 'Message မတွေ့ပါ။' });
    }
    const rows = await store.sqlAll(
      `SELECT m.*, p.game_id AS sender_game_id, p.name AS sender_name
       FROM chat_messages m JOIN players p ON p.id=m.sender_id
       WHERE m.conversation_id=? AND m.id BETWEEN ? AND ?
       ORDER BY m.id LIMIT 100`,
      [anchor.conversation_id,
       Math.max(1, Number(report.context_id) - 25),
       Number(report.context_id) + 25]);
    await audit(admin, 'report_chat_view', 'player_report', reportId,
      { conversationId: Number(anchor.conversation_id),
        anchorMessageId: Number(report.context_id),
        messagesShown: rows.length });
    res.json({ ok: true, reportId,
      conversationId: Number(anchor.conversation_id),
      anchorMessageId: Number(report.context_id),
      messages: rows.map((m) => ({
        id: Number(m.id), senderGameId: m.sender_game_id,
        senderName: m.sender_name, body: m.body,
        createdAt: iso(m.created_at),
        reported: Number(m.id) === Number(report.context_id),
      })) });
  }));

  app.get('/api/admin/rewards/config', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const cfg = await milestoneConfig();
    res.json({ ok: true, config: cfg,
      milestones: MILESTONE_LEVELS.map((level) => ({
        level, reward: rewardDescription(level, cfg.levels[level]) })) });
  }));

  app.put('/api/admin/rewards/config', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const body = bodyOf(req);
    const incoming = (body.levels && typeof body.levels === 'object')
      ? body.levels : {};
    const current = await milestoneConfig();
    for (const level of MILESTONE_LEVELS) {
      const patch = incoming[level] || incoming[String(level)];
      if (!patch || typeof patch !== 'object') continue;
      if (patch.coins !== undefined) {
        const coins = Number(patch.coins);
        if (!Number.isInteger(coins) || coins < 0 || coins > 1000000) {
          return res.status(400).json({ ok: false,
            error: 'coins ပမာဏ မမှန်ပါ (level ' + level + ')။' });
        }
        current.levels[level].coins = coins;
      }
      if (patch.toolSku !== undefined) {
        const sku = String(patch.toolSku || '').trim().slice(0, 120);
        const item = sku ? await store.shopItemBySku(sku) : null;
        if (!item) {
          return res.status(400).json({ ok: false,
            error: 'toolSku မတွေ့ပါ (level ' + level + ')။' });
        }
        current.levels[level].toolSku = sku;
      }
      if (patch.randomPartCategory !== undefined) {
        const cat = String(patch.randomPartCategory || '').trim();
        if (!['spare_parts', 'hand_tools', 'diagnostics',
              'soldering_rework', 'opening_heat', 'cleaning_safety',
              'software_calibration', 'consumables'].includes(cat)) {
          return res.status(400).json({ ok: false,
            error: 'randomPartCategory မမှန်ပါ (level ' + level + ')။' });
        }
        current.levels[level].randomPartCategory = cat;
      }
    }
    await store.setConfig('milestone_rewards',
      JSON.stringify(current), nowMs());
    await audit(admin, 'milestone_config_update', 'config',
      'milestone_rewards', { levels: current.levels });
    res.json({ ok: true, config: current });
  }));
  app.get('/api/admin/rewards/claims', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const gameId = String(req.query.gameId || '').trim().toUpperCase();
    const rows = gameId
      ? await store.sqlAll(
          `SELECT c.*, p.game_id, p.name FROM milestone_claims c
           JOIN players p ON p.id=c.player_id
           WHERE p.game_id=? ORDER BY c.id DESC LIMIT 200`, [gameId])
      : await store.sqlAll(
          `SELECT c.*, p.game_id, p.name FROM milestone_claims c
           JOIN players p ON p.id=c.player_id
           ORDER BY c.id DESC LIMIT 200`, []);
    res.json({ ok: true, claims: rows.map((r) => ({
      claimId: Number(r.id), playerId: Number(r.player_id),
      gameId: r.game_id, displayName: r.name, level: Number(r.level),
      granted: JSON.parse(r.reward_json || '{}'),
      claimedAt: iso(r.claimed_at),
    })) });
  }));
  // ---- admin: full player control (Development Admin Dashboard) ----
  // One place for the owner to see/control everything about a player:
  // profile, friends, blocks, reports, milestone claims, coins,
  // inventory, trades, coin orders, progress and certificate.
  // Passwords/hashes are never selected or returned. Private chat is
  // NOT included here — only via a report (see /reports/:id/chat).
  app.get('/api/admin/players/:id/full', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const playerId = Number(req.params.id);
    const player = Number.isInteger(playerId)
      ? await store.playerById(playerId) : null;
    if (!player) {
      return res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
    }
    const row = await profileRowById(playerId);
    const friendRows = await store.sqlAll(
      `SELECT f.created_at AS friends_since,
              ${PROFILE_COLS.split(',').map((c) => 'p.' + c.trim()).join(', ')}
       FROM friendships f
       JOIN players p ON p.id = CASE WHEN f.player_low=? THEN f.player_high
                                     ELSE f.player_low END
       WHERE f.player_low=? OR f.player_high=? ORDER BY p.name`,
      [playerId, playerId, playerId]);
    const blockRows = await store.sqlAll(
      `SELECT b.created_at AS blocked_at, p.game_id, p.name
       FROM player_blocks b JOIN players p ON p.id=b.blocked_id
       WHERE b.blocker_id=? ORDER BY b.created_at DESC`, [playerId]);
    const blockedByRows = await store.sqlAll(
      `SELECT b.created_at AS blocked_at, p.game_id, p.name
       FROM player_blocks b JOIN players p ON p.id=b.blocker_id
       WHERE b.blocked_id=? ORDER BY b.created_at DESC`, [playerId]);
    const requestRows = await store.sqlAll(
      `SELECT r.id, r.from_id, r.to_id, r.status, r.created_at,
              a.game_id AS from_game_id, b.game_id AS to_game_id
       FROM friend_requests r
       JOIN players a ON a.id=r.from_id JOIN players b ON b.id=r.to_id
       WHERE r.from_id=? OR r.to_id=? ORDER BY r.id DESC LIMIT 50`,
      [playerId, playerId]);
    const reportRows = await store.sqlAll(
      `SELECT r.id, r.category, r.details, r.context_type, r.context_id,
              r.status, r.created_at, r.reporter_id, r.reported_id,
              a.game_id AS reporter_game_id, b.game_id AS reported_game_id
       FROM player_reports r
       JOIN players a ON a.id=r.reporter_id
       JOIN players b ON b.id=r.reported_id
       WHERE r.reporter_id=? OR r.reported_id=?
       ORDER BY r.id DESC LIMIT 50`, [playerId, playerId]);
    const claimRows = await store.sqlAll(
      `SELECT level, reward_json, claimed_at FROM milestone_claims
       WHERE player_id=? ORDER BY level`, [playerId]);
    const tradeRows = await store.sqlAll(
      `SELECT t.*, a.game_id AS initiator_game_id,
              b.game_id AS recipient_game_id
       FROM trades t
       JOIN players a ON a.id=t.initiator_id
       JOIN players b ON b.id=t.recipient_id
       WHERE t.initiator_id=? OR t.recipient_id=?
       ORDER BY t.id DESC LIMIT 50`, [playerId, playerId]);
    const orderRows = await store.sqlAll(
      `SELECT id, order_code, coins, bonus_coins, total_coins, price_mmk,
              status, payment_method, transaction_id, sender_phone,
              slip_hash, submitted_at, reviewed_at, review_reason,
              expires_at, created_at
       FROM coin_orders WHERE player_id=? ORDER BY id DESC LIMIT 50`,
      [playerId]);
    const levelRows = await store.sqlAll(
      `SELECT level, phone_tier, outcome, stars, score, coin_delta,
              reward_kind, created_at
       FROM level_results WHERE player_id=? ORDER BY id DESC LIMIT 50`,
      [playerId]);
    const txs = await store.coinTransactions(playerId, 100);
    const inventory = await store.inventoryOf(playerId);
    const prog = progressOf(player);
    await audit(admin, 'admin_player_full_view', 'player', playerId,
      { gameId: player.game_id });
    res.json({
      ok: true,
      player: {
        id: Number(player.id), gameId: player.game_id,
        displayName: player.name, bio: player.bio || '',
        hasPhoto: !!player.profile_photo_mime,
        photoUrl: player.profile_photo_mime
          ? '/api/admin/players/' + playerId + '/photo' : null,
        avatarFrame: player.avatar_frame || null,
        profileTheme: player.profile_theme || 'default',
        ownedFrames: await ownedFrames(playerId),
        ownedThemes: await ownedThemes(playerId),
        privacy: { showOnline: !!Number(player.show_online),
          showLastSeen: !!Number(player.show_last_seen) },
        nameBlocked: !!Number(player.profile_name_blocked),
        photoBlocked: !!Number(player.profile_photo_blocked),
        online: player.last_seen_at != null &&
          nowMs() - Number(player.last_seen_at) <= ONLINE_WINDOW_MS,
        lastSeenAt: iso(player.last_seen_at),
        goldCoins: goldCoinsOf(player),
        reputation: prog.reputation,
        level: prog.unlocked, completedLevels: prog.completed,
        totalStars: prog.totalStars, score: prog.score,
        lockedUntil: player.locked_until &&
          Number(player.locked_until) > nowMs()
          ? iso(player.locked_until) : null,
        disabled: !!Number(player.disabled),
        suspended: !!Number(player.suspended),
        suspendedReason: player.suspended_reason || null,
        tradeFrozen: !!Number(player.trade_frozen),
        certificate: player.cert_code ? {
          code: player.cert_code, revoked: !!Number(player.cert_revoked),
          issuedAt: iso(player.cert_issued_at) } : null,
        createdAt: iso(player.created_at),
        updatedAt: iso(player.updated_at),
        // Phone is not included here; full number only via the
        // audited reveal-phone endpoint, masked in the player list.
      },
      profile: publicProfile(row, { hidePresence: true }),
      progress: prog,
      friends: friendRows.map((r) => ({
        ...publicProfile(r, { relationship: 'friend' }),
        friendsSince: iso(r.friends_since) })),
      blocks: blockRows.map((r) => ({ gameId: r.game_id,
        displayName: r.name, blockedAt: iso(r.blocked_at) })),
      blockedBy: blockedByRows.map((r) => ({ gameId: r.game_id,
        displayName: r.name, blockedAt: iso(r.blocked_at) })),
      friendRequests: requestRows.map((r) => ({
        requestId: Number(r.id),
        direction: Number(r.from_id) === playerId ? 'outgoing' : 'incoming',
        fromGameId: r.from_game_id, toGameId: r.to_game_id,
        status: r.status, createdAt: iso(r.created_at) })),
      reports: reportRows.map((r) => ({
        reportId: Number(r.id), category: r.category,
        details: r.details, contextType: r.context_type || null,
        contextId: r.context_id == null ? null : Number(r.context_id),
        status: r.status,
        direction: Number(r.reporter_id) === playerId ? 'made' : 'received',
        reporterGameId: r.reporter_game_id,
        reportedGameId: r.reported_game_id,
        createdAt: iso(r.created_at) })),
      milestoneClaims: claimRows.map((r) => ({
        level: Number(r.level),
        granted: JSON.parse(r.reward_json || '{}'),
        claimedAt: iso(r.claimed_at) })),
      coinTransactions: txs.map(deps.publicCoinTransaction),
      inventory: inventory.map(publicInventoryRow),
      trades: tradeRows.map((t) => ({
        id: Number(t.id), status: t.status,
        initiatorGameId: t.initiator_game_id,
        recipientGameId: t.recipient_game_id,
        initiatorCoins: Number(t.initiator_coins),
        recipientCoins: Number(t.recipient_coins),
        feeCoins: Number(t.fee_coins || 0),
        expiresAt: iso(t.expires_at), createdAt: iso(t.created_at),
        completedAt: iso(t.completed_at) })),
      coinOrders: orderRows.map((o) => ({
        id: Number(o.id), orderCode: o.order_code,
        coins: Number(o.coins), bonusCoins: Number(o.bonus_coins || 0),
        totalCoins: Number(o.total_coins), priceMMK: Number(o.price_mmk),
        status: o.status, paymentMethod: o.payment_method || null,
        transactionId: o.transaction_id || null,
        senderPhone: o.sender_phone || null,
        hasSlip: !!o.slip_hash,
        slipUrl: o.slip_hash
          ? '/api/admin/coin-orders/' + Number(o.id) + '/slip' : null,
        submittedAt: iso(o.submitted_at), reviewedAt: iso(o.reviewed_at),
        reviewReason: o.review_reason || null,
        expiresAt: iso(o.expires_at), createdAt: iso(o.created_at) })),
      recentLevelResults: levelRows.map((r) => ({
        level: Number(r.level), phoneTier: r.phone_tier,
        outcome: r.outcome, stars: Number(r.stars),
        score: Number(r.score), coinDelta: Number(r.coin_delta),
        rewardKind: r.reward_kind, createdAt: iso(r.created_at) })),
    });
  }));

  app.get('/api/admin/players/:id/photo', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const playerId = Number(req.params.id);
    if (!Number.isInteger(playerId)) {
      return res.status(404).json({ ok: false, error: 'ဓာတ်ပုံ မရှိပါ။' });
    }
    await audit(admin, 'admin_player_photo_view', 'player', playerId, {});
    return sendPhoto(res, playerId);
  }));

  // Admin edit of profile fields (name/bio/frame/theme/privacy).
  app.put('/api/admin/players/:id/profile', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const playerId = Number(req.params.id);
    const target = Number.isInteger(playerId)
      ? await profileRowById(playerId) : null;
    if (!target) {
      return res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
    }
    const body = bodyOf(req);
    const sets = []; const vals = []; const changed = {};
    if (body.displayName !== undefined) {
      const name = String(body.displayName || '').trim().replace(/\s+/g, ' ');
      if (name.length < DISPLAY_NAME_MIN || name.length > DISPLAY_NAME_MAX) {
        return res.status(400).json({ ok: false,
          error: 'အမည် အရှည် မမှန်ပါ။' });
      }
      sets.push('name=?'); vals.push(name); changed.displayName = name;
    }
    if (body.bio !== undefined) {
      const bio = String(body.bio || '').trim().slice(0, BIO_MAX);
      sets.push('bio=?'); vals.push(bio); changed.bio = bio;
    }
    if (body.avatarFrame !== undefined) {
      const frameId = body.avatarFrame ? String(body.avatarFrame) : null;
      if (frameId && !FRAMES[frameId]) {
        return res.status(400).json({ ok: false, error: 'Frame မမှန်ပါ။' });
      }
      if (frameId) {
        await store.sqlRun(
          `INSERT INTO player_frames(player_id, frame_id, source, acquired_at)
           VALUES(?,?,'admin',?) ON CONFLICT DO NOTHING`,
          [playerId, frameId, nowMs()]);
      }
      sets.push('avatar_frame=?'); vals.push(frameId);
      changed.avatarFrame = frameId;
    }
    if (body.profileTheme !== undefined) {
      const themeId = String(body.profileTheme || 'default');
      if (!THEMES[themeId]) {
        return res.status(400).json({ ok: false, error: 'Theme မမှန်ပါ။' });
      }
      if (themeId !== 'default') {
        await store.sqlRun(
          `INSERT INTO player_themes(player_id, theme_id, source, acquired_at)
           VALUES(?,?,'admin',?) ON CONFLICT DO NOTHING`,
          [playerId, themeId, nowMs()]);
      }
      sets.push('profile_theme=?'); vals.push(themeId);
      changed.profileTheme = themeId;
    }
    if (body.showOnline !== undefined) {
      sets.push('show_online=?'); vals.push(body.showOnline ? 1 : 0);
      changed.showOnline = !!body.showOnline;
    }
    if (body.showLastSeen !== undefined) {
      sets.push('show_last_seen=?'); vals.push(body.showLastSeen ? 1 : 0);
      changed.showLastSeen = !!body.showLastSeen;
    }
    if (sets.length) {
      sets.push('updated_at=?'); vals.push(nowMs(), playerId);
      await store.sqlRun(
        `UPDATE players SET ${sets.join(', ')} WHERE id=?`, vals);
    }
    await audit(admin, 'admin_profile_edit', 'player', playerId, changed);
    const fresh = await profileRowById(playerId);
    res.json({ ok: true,
      profile: publicProfile(fresh, { hidePresence: true }) });
  }));

  // Admin grant/revoke avatar frames and profile themes.
  app.post('/api/admin/players/:id/cosmetics', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const playerId = Number(req.params.id);
    const target = Number.isInteger(playerId)
      ? await profileRowById(playerId) : null;
    if (!target) {
      return res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
    }
    const body = bodyOf(req);
    const action = String(body.action || 'grant');
    if (!['grant', 'revoke'].includes(action)) {
      return res.status(400).json({ ok: false, error: 'action မမှန်ပါ။' });
    }
    if (body.frameId) {
      const frameId = String(body.frameId);
      if (!FRAMES[frameId]) {
        return res.status(400).json({ ok: false, error: 'Frame မမှန်ပါ။' });
      }
      if (action === 'grant') {
        await store.sqlRun(
          `INSERT INTO player_frames(player_id, frame_id, source, acquired_at)
           VALUES(?,?,'admin',?) ON CONFLICT DO NOTHING`,
          [playerId, frameId, nowMs()]);
      } else {
        await store.sqlRun(
          'DELETE FROM player_frames WHERE player_id=? AND frame_id=?',
          [playerId, frameId]);
        await store.sqlRun(
          'UPDATE players SET avatar_frame=NULL WHERE id=? AND avatar_frame=?',
          [playerId, frameId]);
      }
      await audit(admin, 'admin_frame_' + action, 'player', playerId,
        { frameId });
    } else if (body.themeId) {
      const themeId = String(body.themeId);
      if (!THEMES[themeId] || themeId === 'default') {
        return res.status(400).json({ ok: false, error: 'Theme မမှန်ပါ။' });
      }
      if (action === 'grant') {
        await store.sqlRun(
          `INSERT INTO player_themes(player_id, theme_id, source, acquired_at)
           VALUES(?,?,'admin',?) ON CONFLICT DO NOTHING`,
          [playerId, themeId, nowMs()]);
      } else {
        await store.sqlRun(
          'DELETE FROM player_themes WHERE player_id=? AND theme_id=?',
          [playerId, themeId]);
        await store.sqlRun(
          `UPDATE players SET profile_theme='default'
           WHERE id=? AND profile_theme=?`, [playerId, themeId]);
      }
      await audit(admin, 'admin_theme_' + action, 'player', playerId,
        { themeId });
    } else {
      return res.status(400).json({ ok: false,
        error: 'frameId သို့မဟုတ် themeId လိုအပ်ပါသည်။' });
    }
    res.json({ ok: true, action,
      ownedFrames: await ownedFrames(playerId),
      ownedThemes: await ownedThemes(playerId) });
  }));

  // Admin force-remove friendship / force block-unblock between players.
  app.post('/api/admin/players/:id/social-control',
    asyncHandler(async (req, res) => {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const playerId = Number(req.params.id);
      const target = Number.isInteger(playerId)
        ? await profileRowById(playerId) : null;
      if (!target) {
        return res.status(404).json({ ok: false,
          error: 'ကစားသမား မတွေ့ပါ။' });
      }
      const body = bodyOf(req);
      const other = await playerByGameId(body.gameId);
      if (!other || Number(other.id) === playerId) {
        return res.status(400).json({ ok: false,
          error: 'အခြားကစားသမား Game ID မမှန်ပါ။' });
      }
      const action = String(body.action || '');
      if (action === 'unfriend') {
        const [low, high] = lowHigh(playerId, other.id);
        await store.sqlRun(
          'DELETE FROM friendships WHERE player_low=? AND player_high=?',
          [low, high]);
      } else if (action === 'block') {
        await applyBlock(playerId, other.id, true);
      } else if (action === 'unblock') {
        await applyBlock(playerId, other.id, false);
      } else {
        return res.status(400).json({ ok: false,
          error: 'action မမှန်ပါ။',
          actions: ['unfriend', 'block', 'unblock'] });
      }
      await audit(admin, 'admin_social_' + action, 'player', playerId,
        { otherGameId: other.game_id });
      res.json({ ok: true, action, gameId: other.game_id });
    }));

  // Admin adjust a player's inventory quantity (set or delta).
  app.post('/api/admin/players/:id/inventory', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const playerId = Number(req.params.id);
    const target = Number.isInteger(playerId)
      ? await profileRowById(playerId) : null;
    if (!target) {
      return res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
    }
    const body = bodyOf(req);
    let item = null;
    if (body.sku) item = await store.shopItemBySku(String(body.sku));
    else if (body.itemId) item = await store.shopItemById(Number(body.itemId));
    if (!item) {
      return res.status(404).json({ ok: false, error: 'ပစ္စည်း မတွေ့ပါ။' });
    }
    const inv = await store.inventoryRow(playerId, item.id);
    const current = inv ? Number(inv.quantity) : 0;
    let next;
    if (body.quantity !== undefined) next = Number(body.quantity);
    else if (body.delta !== undefined) next = current + Number(body.delta);
    else {
      return res.status(400).json({ ok: false,
        error: 'quantity သို့မဟုတ် delta လိုအပ်ပါသည်။' });
    }
    if (!Number.isInteger(next) || next < 0 || next > 100000) {
      return res.status(400).json({ ok: false,
        error: 'အရေအတွက် မမှန်ပါ။' });
    }
    const reserved = inv ? Number(inv.reserved_quantity || 0) : 0;
    if (next < reserved) {
      return res.status(409).json({ ok: false, code: 'ITEM_RESERVED',
        error: 'Trade escrow တွင် သိမ်းထားသော ပစ္စည်းဖြစ်သဖြင့် လျှော့၍ မရပါ။',
        reservedQuantity: reserved });
    }
    await store.setInventoryQty(playerId, item.id, next,
      inv ? Number(inv.durability_percent) : 100, nowMs());
    await audit(admin, 'admin_inventory_adjust', 'player', playerId,
      { itemId: Number(item.id), sku: item.sku, from: current, to: next,
        reason: String(body.reason || '').slice(0, 300) });
    const inventory = await store.inventoryOf(playerId);
    res.json({ ok: true, inventory: inventory.map(publicInventoryRow) });
  }));

}

module.exports = { registerSocialRoutes, FRAMES, THEMES,
  DEFAULT_MILESTONE_CONFIG, MILESTONE_LEVELS, REPORT_CATEGORIES };
