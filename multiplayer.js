// FixMaster Multiplayer Mode + Rank System (server-authoritative).
//
// Unlock: level 50 completed (contiguous stars>0 prefix >= 50).
// Matchmaking: real players only (no bots), nearest rank points first,
// the allowed point gap widens the longer either side has waited.
// Match: both players get the same server-chosen challenge (level 51-100,
// phone model, fault seed), a ready phase, a countdown, then a fixed
// repair window. Scoring uses server timestamps only; the client reports
// mistakes / QC / stars which are validated and capped server-side.
// Rank: 9 original FixMaster tiers x 3 divisions, Elo-style points.
// Season: stored in config; Admin can reset (points halved by default).
//
// Tables are created lazily on first use with portable SQL ('?' params,
// translated for Postgres by the store) so both SQLite and Postgres work
// without touching the main schema migrations in server.js.
'use strict';

const crypto = require('crypto');

const UNLOCK_COMPLETED = 50;
const QUEUE_TIMEOUT_MS = intEnv('MP_QUEUE_TIMEOUT_MS', 5 * 60 * 1000);
const READY_TIMEOUT_MS = intEnv('MP_READY_TIMEOUT_MS', 60 * 1000);
const COUNTDOWN_MS = intEnv('MP_COUNTDOWN_MS', 5000);
const MATCH_DURATION_MS = intEnv('MP_MATCH_DURATION_MS', 10 * 60 * 1000);
const MIN_SUBMIT_MS = intEnv('MP_MIN_SUBMIT_MS', 30 * 1000);

function intEnv(name, dflt) {
  const n = parseInt(process.env[name] || '', 10);
  return Number.isInteger(n) && n >= 0 ? n : dflt;
}

// 9 original tiers (not Mobile Legends names), III -> II -> I per tier.
const RANKS = [
  { tier: 1, nameMy: 'လက်သင်ပြင်ဆရာ', nameEn: 'Apprentice', minPoints: 0 },
  { tier: 2, nameMy: 'အလုပ်သင်ပြင်ဆရာ', nameEn: 'Trainee Technician', minPoints: 100 },
  { tier: 3, nameMy: 'ကျွမ်းကျင်ပြင်ဆရာ', nameEn: 'Skilled Technician', minPoints: 250 },
  { tier: 4, nameMy: 'အတွေ့အကြုံရင့်ပြင်ဆရာ', nameEn: 'Seasoned Technician', minPoints: 450 },
  { tier: 5, nameMy: 'ပညာရှင်ပြင်ဆရာ', nameEn: 'Expert Technician', minPoints: 700 },
  { tier: 6, nameMy: 'ဆရာကြီး', nameEn: 'Master Technician', minPoints: 1000 },
  { tier: 7, nameMy: 'ဂုရုပြင်ဆရာ', nameEn: 'Guru Technician', minPoints: 1400 },
  { tier: 8, nameMy: 'ဒဏ္ဍာရီပြင်ဆရာ', nameEn: 'Legendary Technician', minPoints: 1900 },
  { tier: 9, nameMy: 'FixMaster အထွတ်အထိပ်', nameEn: 'Grand FixMaster', minPoints: 2500 },
];

function rankOfPoints(points) {
  const p = Math.max(0, Math.floor(Number(points) || 0));
  let idx = 0;
  for (let i = 0; i < RANKS.length; i++) {
    if (p >= RANKS[i].minPoints) idx = i;
  }
  const cur = RANKS[idx];
  const next = RANKS[idx + 1] || null;
  const tierWidth = next ? next.minPoints - cur.minPoints : 900;
  const within = p - cur.minPoints;
  const divisionIndex = Math.min(2, Math.floor(within / (tierWidth / 3)));
  const division = ['III', 'II', 'I'][divisionIndex];
  const divisionMin = cur.minPoints + Math.floor(tierWidth / 3) * divisionIndex;
  const divisionMax = divisionIndex === 2
    ? (next ? next.minPoints : cur.minPoints + tierWidth)
    : cur.minPoints + Math.floor(tierWidth / 3) * (divisionIndex + 1);
  return {
    tier: cur.tier, nameMy: cur.nameMy, nameEn: cur.nameEn, division,
    labelMy: cur.nameMy + ' ' + division,
    labelEn: cur.nameEn + ' ' + division,
    points: p,
    pointsToNextDivision: Math.max(0, divisionMax - p),
    nextDivisionAt: divisionMax,
    divisionProgress: divisionMax > divisionMin
      ? Math.min(1, (p - divisionMin) / (divisionMax - divisionMin)) : 1,
  };
}

// Elo-style delta. Winner gains more against a stronger opponent;
// loser loses the same amount (floored at 0 points overall).
function eloDeltas(winnerPoints, loserPoints) {
  const expected = 1 / (1 + Math.pow(10, (loserPoints - winnerPoints) / 400));
  const gain = Math.max(8, Math.round(32 * (1 - expected)));
  return { winner: gain, loser: -gain };
}
function drawDeltas(aPoints, bPoints) {
  const expectedA = 1 / (1 + Math.pow(10, (bPoints - aPoints) / 400));
  const a = Math.round(16 * (0.5 - expectedA));
  return { a, b: -a };
}

// Server score. elapsedSec comes from server timestamps only.
function scoreOf({ stars, mistakes, qcPass, elapsedSec }) {
  const durationSec = MATCH_DURATION_MS / 1000;
  const timeBonus = Math.max(0, Math.min(1200,
    Math.round((durationSec - elapsedSec) * 2)));
  const total = stars * 1000 + (qcPass ? 500 : 0) - mistakes * 75 + timeBonus;
  return { total, timeBonus };
}

// Effective stars are capped by mistakes/QC so a client cannot claim
// 3 stars with many mistakes or a failed QC.
function effectiveStars(stars, mistakes, qcPass) {
  if (!qcPass) return 0;
  const cap = mistakes === 0 ? 3 : (mistakes <= 2 ? 2 : 1);
  return Math.max(0, Math.min(3, stars, cap));
}

// Allowed rank-point gap grows with waiting time: 200 + 100 per 30s.
function allowedGap(waitMs) {
  return Math.min(3000, 200 + Math.floor(Math.max(0, waitMs) / 30000) * 100);
}

let sharedStore = null;
let schemaPromise = null;

async function ensureSchema(store) {
  if (schemaPromise) return schemaPromise;
  schemaPromise = (async () => {
    const pg = store.kind === 'postgres';
    const PK = pg ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY';
    const INT = pg ? 'BIGINT' : 'INTEGER';
    await store.sqlRun(`CREATE TABLE IF NOT EXISTS mp_ratings(
      player_id ${INT} PRIMARY KEY,
      points ${INT} NOT NULL DEFAULT 0,
      wins ${INT} NOT NULL DEFAULT 0,
      losses ${INT} NOT NULL DEFAULT 0,
      draws ${INT} NOT NULL DEFAULT 0,
      season ${INT} NOT NULL DEFAULT 1,
      updated_at ${INT} NOT NULL DEFAULT 0)`);
    await store.sqlRun(`CREATE TABLE IF NOT EXISTS mp_queue(
      player_id ${INT} PRIMARY KEY,
      points_snapshot ${INT} NOT NULL DEFAULT 0,
      queued_at ${INT} NOT NULL,
      expires_at ${INT} NOT NULL)`);
    await store.sqlRun(`CREATE TABLE IF NOT EXISTS mp_matches(
      id ${PK},
      player_a ${INT} NOT NULL,
      player_b ${INT} NOT NULL,
      level ${INT} NOT NULL,
      phone_model_id ${INT},
      phone_label TEXT,
      fault_seed ${INT} NOT NULL,
      status TEXT NOT NULL DEFAULT 'ready',
      season ${INT} NOT NULL DEFAULT 1,
      created_at ${INT} NOT NULL,
      ready_deadline ${INT} NOT NULL,
      starts_at ${INT},
      ends_at ${INT},
      finished_at ${INT},
      winner_id ${INT},
      result_reason TEXT,
      a_points_before ${INT} NOT NULL DEFAULT 0,
      b_points_before ${INT} NOT NULL DEFAULT 0,
      a_points_delta ${INT},
      b_points_delta ${INT},
      rematch_a ${INT} NOT NULL DEFAULT 0,
      rematch_b ${INT} NOT NULL DEFAULT 0,
      rematch_match_id ${INT})`);
    await store.sqlRun(`CREATE TABLE IF NOT EXISTS mp_participants(
      match_id ${INT} NOT NULL,
      player_id ${INT} NOT NULL,
      ready_at ${INT},
      progress_pct ${INT} NOT NULL DEFAULT 0,
      stage ${INT} NOT NULL DEFAULT 0,
      mistakes ${INT} NOT NULL DEFAULT 0,
      qc_pass ${INT},
      stars ${INT},
      score ${INT},
      time_bonus ${INT},
      elapsed_sec ${INT},
      submitted_at ${INT},
      client_submit_id TEXT,
      last_seen_at ${INT},
      PRIMARY KEY(match_id, player_id))`);
    await store.sqlRun(
      'CREATE INDEX IF NOT EXISTS idx_mp_matches_players ' +
      'ON mp_matches(player_a, player_b, status)');
  })();
  try {
    await schemaPromise;
  } catch (e) {
    schemaPromise = null;
    throw e;
  }
}

// Rank lookup for profile/leaderboard integration (null before register).
async function rankForPlayer(playerId) {
  if (!sharedStore) return null;
  await ensureSchema(sharedStore);
  const row = await sharedStore.sqlGet(
    'SELECT * FROM mp_ratings WHERE player_id=?', [playerId]);
  return ratingPayload(row, await currentSeason(sharedStore));
}
async function ranksForPlayers(playerIds) {
  const out = new Map();
  if (!sharedStore || !playerIds.length) return out;
  await ensureSchema(sharedStore);
  const season = await currentSeason(sharedStore);
  const rows = await sharedStore.sqlAll(
    'SELECT * FROM mp_ratings WHERE player_id IN (' +
    playerIds.map(() => '?').join(',') + ')', playerIds);
  for (const row of rows) {
    out.set(Number(row.player_id), ratingPayload(row, season));
  }
  return out;
}

async function currentSeason(store) {
  try {
    const raw = await store.getConfig('mp_season');
    const n = parseInt(raw || '1', 10);
    return Number.isInteger(n) && n >= 1 ? n : 1;
  } catch {
    return 1;
  }
}

function ratingPayload(row, season) {
  const points = row ? Math.max(0, Number(row.points) || 0) : 0;
  return {
    ...rankOfPoints(points),
    wins: row ? Number(row.wins) || 0 : 0,
    losses: row ? Number(row.losses) || 0 : 0,
    draws: row ? Number(row.draws) || 0 : 0,
    matches: row
      ? (Number(row.wins) || 0) + (Number(row.losses) || 0) +
        (Number(row.draws) || 0)
      : 0,
    season: season || (row ? Number(row.season) || 1 : 1),
  };
}

function registerMultiplayerRoutes(app, deps) {
  const { store, playerFromReq, requireAdmin, audit, nowMs, asyncHandler,
    actionRateOk, rateLimited, progressOf } = deps;
  sharedStore = store;

  const iso = (ms) => (ms == null ? null : new Date(Number(ms)).toISOString());
  const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

  // Serialize matchmaking / finalize / submit so two concurrent polls
  // can never pair the same player twice or apply rank points twice.
  let chain = Promise.resolve();
  function withLock(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(() => {}, () => {});
    return run;
  }

  async function requirePlayer(req, res) {
    const player = await playerFromReq(req);
    if (!player) {
      res.status(401).json({ ok: false, error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
      return null;
    }
    await ensureSchema(store);
    return player;
  }

  function completedOf(player) {
    return progressOf(player).completed;
  }

  // Returns true when unlocked; otherwise writes the 403 gate response.
  function gateOr403(player, res) {
    // Penalty lock: 1-hour account lock closes Multiplayer entirely.
    const lockedUntil = Number(player && player.locked_until) || 0;
    if (lockedUntil > nowMs()) {
      res.status(423).json({
        ok: false, code: 'ACCOUNT_LOCKED', penaltyLocked: true,
        lockedUntil: new Date(lockedUntil).toISOString(),
        lockedUntilMs: lockedUntil,
        lockRemainingSec: Math.ceil((lockedUntil - nowMs()) / 1000),
        tutorialOnly: true,
        error: 'အကောင့် ၁ နာရီ ပိတ်ထားပါသည်။ Multiplayer Mode ' +
          'ပိတ်ထားပြီး Tutorial / Setting / Knowledge Mode သာ ပွင့်ပါသည်။',
      });
      return false;
    }
    const completed = completedOf(player);
    if (completed >= UNLOCK_COMPLETED) return true;
    res.status(403).json({
      ok: false,
      code: 'MULTIPLAYER_LOCKED',
      unlocked: false,
      completed,
      required: UNLOCK_COMPLETED,
      error: 'Multiplayer Mode ကို အဆင့် ၅၀ ပြီးမြောက်မှ ဖွင့်နိုင်ပါမည်။ ' +
        'လက်ရှိ ပြီးမြောက်အဆင့် ' + completed + ' / ' + UNLOCK_COMPLETED + ' ဖြစ်သည်။',
    });
    return false;
  }

  async function ratingRow(playerId) {
    let row = await store.sqlGet(
      'SELECT * FROM mp_ratings WHERE player_id=?', [playerId]);
    if (!row) {
      const season = await currentSeason(store);
      await store.sqlRun(
        `INSERT INTO mp_ratings(player_id, points, wins, losses, draws,
           season, updated_at) VALUES(?,0,0,0,0,?,?)
         ON CONFLICT(player_id) DO NOTHING`,
        [playerId, season, nowMs()]);
      row = await store.sqlGet(
        'SELECT * FROM mp_ratings WHERE player_id=?', [playerId]);
    }
    return row;
  }

  async function publicPlayerMini(playerId) {
    const row = await store.sqlGet(
      `SELECT id, name, game_id, avatar_frame, profile_photo_mime
       FROM players WHERE id=?`, [playerId]);
    if (!row) return { name: 'ကစားသူ', gameId: null, hasPhoto: false };
    return {
      name: row.name, gameId: row.game_id || null,
      avatarFrame: row.avatar_frame || null,
      hasPhoto: !!row.profile_photo_mime,
      photoUrl: row.profile_photo_mime && row.game_id
        ? '/api/players/' + row.game_id + '/photo' : null,
    };
  }

  async function blockedEither(a, b) {
    const row = await store.sqlGet(
      `SELECT COUNT(*) AS n FROM player_blocks
       WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)`,
      [a, b, b, a]);
    return Number(row && row.n) > 0;
  }

  function participantPayload(row, mini, rating) {
    if (!row) return null;
    return {
      ...mini,
      rank: rating,
      ready: !!row.ready_at,
      progressPct: Number(row.progress_pct) || 0,
      stage: Number(row.stage) || 0,
      mistakes: Number(row.mistakes) || 0,
      qcPass: row.qc_pass == null ? null : !!Number(row.qc_pass),
      stars: row.stars == null ? null : Number(row.stars),
      score: row.score == null ? null : Number(row.score),
      timeBonus: row.time_bonus == null ? null : Number(row.time_bonus),
      elapsedSec: row.elapsed_sec == null ? null : Number(row.elapsed_sec),
      submitted: !!row.submitted_at,
      submittedAt: iso(row.submitted_at),
    };
  }

  async function matchPayload(match, meId) {
    const atMs = nowMs();
    const [aMini, bMini, parts, season] = await Promise.all([
      publicPlayerMini(match.player_a),
      publicPlayerMini(match.player_b),
      store.sqlAll(
        'SELECT * FROM mp_participants WHERE match_id=?', [match.id]),
      currentSeason(store),
    ]);
    const partA = parts.find((p) => Number(p.player_id) === Number(match.player_a));
    const partB = parts.find((p) => Number(p.player_id) === Number(match.player_b));
    const ratingA = ratingPayload(
      await store.sqlGet('SELECT * FROM mp_ratings WHERE player_id=?',
        [match.player_a]), season);
    const ratingB = ratingPayload(
      await store.sqlGet('SELECT * FROM mp_ratings WHERE player_id=?',
        [match.player_b]), season);
    const meIsA = Number(meId) === Number(match.player_a);
    let phase = match.status;
    if (match.status === 'ready') phase = 'waiting_ready';
    else if (match.status === 'playing') {
      phase = match.starts_at && atMs < Number(match.starts_at)
        ? 'countdown' : 'playing';
    }
    const me = participantPayload(meIsA ? partA : partB,
      meIsA ? aMini : bMini, meIsA ? ratingA : ratingB);
    const opponent = participantPayload(meIsA ? partB : partA,
      meIsA ? bMini : aMini, meIsA ? ratingB : ratingA);
    me.pointsBefore = Number(meIsA ? match.a_points_before : match.b_points_before);
    me.pointsDelta = (meIsA ? match.a_points_delta : match.b_points_delta) == null
      ? null : Number(meIsA ? match.a_points_delta : match.b_points_delta);
    opponent.pointsBefore = Number(meIsA ? match.b_points_before : match.a_points_before);
    opponent.pointsDelta = (meIsA ? match.b_points_delta : match.a_points_delta) == null
      ? null : Number(meIsA ? match.b_points_delta : match.a_points_delta);
    me.rematchRequested = !!Number(meIsA ? match.rematch_a : match.rematch_b);
    opponent.rematchRequested = !!Number(meIsA ? match.rematch_b : match.rematch_a);
    return {
      id: Number(match.id),
      status: match.status,
      phase,
      season: Number(match.season) || season,
      challenge: {
        level: Number(match.level),
        phoneModelId: match.phone_model_id == null
          ? null : Number(match.phone_model_id),
        phoneLabel: match.phone_label || null,
        faultSeed: Number(match.fault_seed),
      },
      createdAt: iso(match.created_at),
      readyDeadlineAt: iso(match.ready_deadline),
      readyDeadlineMs: Number(match.ready_deadline),
      startsAt: iso(match.starts_at),
      startsAtMs: match.starts_at == null ? null : Number(match.starts_at),
      endsAt: iso(match.ends_at),
      endsAtMs: match.ends_at == null ? null : Number(match.ends_at),
      finishedAt: iso(match.finished_at),
      serverNowMs: atMs,
      durationMs: MATCH_DURATION_MS,
      winner: match.status !== 'finished' ? null
        : (match.winner_id == null ? 'draw'
          : (Number(match.winner_id) === Number(meId) ? 'me' : 'opponent')),
      resultReason: match.result_reason || null,
      rematchMatchId: match.rematch_match_id == null
        ? null : Number(match.rematch_match_id),
      me,
      opponent,
    };
  }

  async function getMatch(matchId) {
    return store.sqlGet('SELECT * FROM mp_matches WHERE id=?', [matchId]);
  }

  async function activeMatchFor(playerId) {
    return store.sqlGet(
      `SELECT * FROM mp_matches
       WHERE (player_a=? OR player_b=?) AND status IN ('ready','playing')
       ORDER BY id DESC LIMIT 1`, [playerId, playerId]);
  }

  // Apply rank points exactly once (guarded by status transition + lock).
  async function finalizeMatch(match, winnerId, reason) {
    if (match.status === 'finished' || match.status === 'cancelled') {
      return match;
    }
    const atMs = nowMs();
    const aBefore = Number(match.a_points_before) || 0;
    const bBefore = Number(match.b_points_before) || 0;
    let aDelta = 0;
    let bDelta = 0;
    if (winnerId == null) {
      const d = drawDeltas(aBefore, bBefore);
      aDelta = d.a; bDelta = d.b;
    } else if (Number(winnerId) === Number(match.player_a)) {
      const d = eloDeltas(aBefore, bBefore);
      aDelta = d.winner; bDelta = d.loser;
    } else {
      const d = eloDeltas(bBefore, aBefore);
      bDelta = d.winner; aDelta = d.loser;
    }
    const season = await currentSeason(store);
    await store.sqlTransaction(async (tx) => {
      const upd = await tx.sqlRun(
        `UPDATE mp_matches SET status='finished', finished_at=?,
           winner_id=?, result_reason=?, a_points_delta=?, b_points_delta=?
         WHERE id=? AND status IN ('ready','playing')`,
        [atMs, winnerId, reason, aDelta, bDelta, match.id]);
      if (!upd.changes) return; // already finalized elsewhere
      for (const side of [
        { id: match.player_a, delta: aDelta },
        { id: match.player_b, delta: bDelta },
      ]) {
        await tx.sqlRun(
          `INSERT INTO mp_ratings(player_id, points, wins, losses, draws,
             season, updated_at) VALUES(?,0,0,0,0,?,?)
           ON CONFLICT(player_id) DO NOTHING`, [side.id, season, atMs]);
        const cur = await tx.sqlGet(
          'SELECT points FROM mp_ratings WHERE player_id=?', [side.id]);
        const nextPoints = Math.max(0, (Number(cur.points) || 0) + side.delta);
        // Store the actually-applied delta (floor at 0 may shrink a loss).
        const applied = nextPoints - (Number(cur.points) || 0);
        if (Number(side.id) === Number(match.player_a)) aDelta = applied;
        else bDelta = applied;
        const w = winnerId != null && Number(winnerId) === Number(side.id) ? 1 : 0;
        const l = winnerId != null && Number(winnerId) !== Number(side.id) ? 1 : 0;
        const dr = winnerId == null ? 1 : 0;
        await tx.sqlRun(
          `UPDATE mp_ratings SET points=?, wins=wins+?, losses=losses+?,
             draws=draws+?, season=?, updated_at=? WHERE player_id=?`,
          [nextPoints, w, l, dr, season, atMs, side.id]);
      }
      await tx.sqlRun(
        'UPDATE mp_matches SET a_points_delta=?, b_points_delta=? WHERE id=?',
        [aDelta, bDelta, match.id]);
    });
    return getMatch(match.id);
  }

  async function cancelMatch(match, reason) {
    if (match.status === 'finished' || match.status === 'cancelled') {
      return match;
    }
    await store.sqlRun(
      `UPDATE mp_matches SET status='cancelled', finished_at=?,
         result_reason=? WHERE id=? AND status IN ('ready','playing')`,
      [nowMs(), reason, match.id]);
    return getMatch(match.id);
  }

  // Lazy expiry: ready timeout cancels (no points), play timeout decides
  // by submissions (one submitted = that player wins; none = draw).
  async function refreshMatch(match) {
    if (!match) return null;
    const atMs = nowMs();
    if (match.status === 'ready' && atMs > Number(match.ready_deadline)) {
      return cancelMatch(match, 'ready_timeout');
    }
    if (match.status === 'playing' && match.ends_at &&
        atMs > Number(match.ends_at)) {
      const parts = await store.sqlAll(
        'SELECT * FROM mp_participants WHERE match_id=?', [match.id]);
      const sub = parts.filter((p) => p.submitted_at);
      if (sub.length === 1) {
        return finalizeMatch(match, sub[0].player_id, 'opponent_timeout');
      }
      if (sub.length === 0) return finalizeMatch(match, null, 'timeout_both');
      return decideByScore(match, parts);
    }
    return match;
  }

  async function decideByScore(match, parts) {
    const a = parts.find((p) => Number(p.player_id) === Number(match.player_a));
    const b = parts.find((p) => Number(p.player_id) === Number(match.player_b));
    const scoreA = Number(a && a.score) || 0;
    const scoreB = Number(b && b.score) || 0;
    if (scoreA !== scoreB) {
      return finalizeMatch(match,
        scoreA > scoreB ? match.player_a : match.player_b, 'score');
    }
    const tA = Number(a && a.submitted_at) || Infinity;
    const tB = Number(b && b.submitted_at) || Infinity;
    if (tA !== tB) {
      return finalizeMatch(match, tA < tB ? match.player_a : match.player_b,
        'score_tie_faster');
    }
    return finalizeMatch(match, null, 'draw');
  }

  async function createMatch(playerA, playerB) {
    const atMs = nowMs();
    const season = await currentSeason(store);
    const level = 51 + crypto.randomInt(50); // 51..100
    const faultSeed = crypto.randomInt(1, 2147483647);
    let phoneModelId = null;
    let phoneLabel = null;
    try {
      const models = await store.sqlAll(
        `SELECT id, brand, model FROM phone_models
         WHERE active=1 AND COALESCE(availability,'released')='released'`);
      if (models.length) {
        const m = models[crypto.randomInt(models.length)];
        phoneModelId = Number(m.id);
        phoneLabel = (m.brand + ' ' + m.model).trim();
      }
    } catch { /* catalog optional */ }
    const [ra, rb] = await Promise.all([ratingRow(playerA), ratingRow(playerB)]);
    let matchId = null;
    await store.sqlTransaction(async (tx) => {
      const ins = await tx.sqlRun(
        `INSERT INTO mp_matches(player_a, player_b, level, phone_model_id,
           phone_label, fault_seed, status, season, created_at,
           ready_deadline, a_points_before, b_points_before)
         VALUES(?,?,?,?,?,?,'ready',?,?,?,?,?) RETURNING id`,
        [playerA, playerB, level, phoneModelId, phoneLabel, faultSeed,
          season, atMs, atMs + READY_TIMEOUT_MS,
          Number(ra.points) || 0, Number(rb.points) || 0]);
      matchId = Number(ins.rows[0].id);
      for (const pid of [playerA, playerB]) {
        await tx.sqlRun(
          `INSERT INTO mp_participants(match_id, player_id, last_seen_at)
           VALUES(?,?,?)`, [matchId, pid, atMs]);
      }
      await tx.sqlRun(
        'DELETE FROM mp_queue WHERE player_id IN (?,?)', [playerA, playerB]);
    });
    return getMatch(matchId);
  }

  // Try to pair `player` with the closest-points waiting opponent whose
  // (widened) allowed gap covers the difference. Real players only.
  async function tryMatchmake(player) {
    const atMs = nowMs();
    await store.sqlRun('DELETE FROM mp_queue WHERE expires_at<?', [atMs]);
    const mine = await store.sqlGet(
      'SELECT * FROM mp_queue WHERE player_id=?', [player.id]);
    if (!mine) return null;
    const candidates = await store.sqlAll(
      `SELECT q.*, p.stars AS p_stars, p.disabled AS p_disabled,
              p.suspended AS p_suspended
       FROM mp_queue q JOIN players p ON p.id=q.player_id
       WHERE q.player_id<>? AND q.expires_at>=?
       ORDER BY q.queued_at ASC`, [player.id, atMs]);
    const myPoints = Number(mine.points_snapshot) || 0;
    const myWait = atMs - Number(mine.queued_at);
    let best = null;
    for (const c of candidates) {
      if (Number(c.p_disabled) || Number(c.p_suspended)) continue;
      const candCompleted = progressOf(
        { stars: c.p_stars, best: '{}', score: 0, gold_coins: 0, rep: 5,
          upgrades: '{}' }).completed;
      if (candCompleted < UNLOCK_COMPLETED) continue;
      if (await blockedEither(player.id, c.player_id)) continue;
      if (await activeMatchFor(c.player_id)) continue;
      const diff = Math.abs((Number(c.points_snapshot) || 0) - myPoints);
      const gap = Math.max(allowedGap(myWait),
        allowedGap(atMs - Number(c.queued_at)));
      if (diff > gap) continue;
      if (!best || diff < best.diff ||
          (diff === best.diff &&
            Number(c.queued_at) < Number(best.row.queued_at))) {
        best = { row: c, diff };
      }
    }
    if (!best) return null;
    return createMatch(player.id, best.row.player_id);
  }

  function queuePayload(row) {
    if (!row) return null;
    const atMs = nowMs();
    return {
      queuedAt: iso(row.queued_at),
      expiresAt: iso(row.expires_at),
      waitedMs: Math.max(0, atMs - Number(row.queued_at)),
      timeoutMs: QUEUE_TIMEOUT_MS,
      allowedGap: allowedGap(atMs - Number(row.queued_at)),
      pointsSnapshot: Number(row.points_snapshot) || 0,
    };
  }

  async function statusPayload(player) {
    const completed = completedOf(player);
    const season = await currentSeason(store);
    const rating = ratingPayload(await ratingRow(player.id), season);
    let match = await activeMatchFor(player.id);
    if (match) match = await refreshMatch(match);
    let queue = null;
    let queueExpired = false;
    if (!match || (match.status !== 'ready' && match.status !== 'playing')) {
      const row = await store.sqlGet(
        'SELECT * FROM mp_queue WHERE player_id=?', [player.id]);
      if (row && Number(row.expires_at) < nowMs()) {
        queueExpired = true;
        await store.sqlRun('DELETE FROM mp_queue WHERE player_id=?',
          [player.id]);
      } else if (row) {
        queue = queuePayload(row);
      }
      match = (match && (match.status === 'ready' || match.status === 'playing'))
        ? match : null;
    }
    return {
      ok: true,
      unlocked: completed >= UNLOCK_COMPLETED,
      completed,
      required: UNLOCK_COMPLETED,
      season,
      rank: rating,
      ranks: RANKS,
      queue,
      queueExpired,
      match: match ? await matchPayload(match, player.id) : null,
      serverNowMs: nowMs(),
      config: {
        queueTimeoutMs: QUEUE_TIMEOUT_MS,
        readyTimeoutMs: READY_TIMEOUT_MS,
        countdownMs: COUNTDOWN_MS,
        matchDurationMs: MATCH_DURATION_MS,
        minSubmitMs: MIN_SUBMIT_MS,
      },
    };
  }

  // ---------------- player endpoints ----------------

  app.get('/api/multiplayer/ranks', asyncHandler(async (req, res) => {
    await ensureSchema(store);
    res.json({
      ok: true,
      season: await currentSeason(store),
      unlockRequiredCompleted: UNLOCK_COMPLETED,
      ranks: RANKS.map((r) => ({ ...r, divisions: ['III', 'II', 'I'] })),
    });
  }));

  app.get('/api/multiplayer/me', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    res.json(await statusPayload(player));
  }));

  app.get('/api/multiplayer/status', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    // Polling also drives matchmaking for widened-gap pairing.
    const out = await withLock(async () => {
      let st = await statusPayload(player);
      if (!st.match && st.queue && st.unlocked) {
        const match = await tryMatchmake(player);
        if (match) st = await statusPayload(player);
      }
      return st;
    });
    res.json(out);
  }));

  app.post('/api/multiplayer/queue', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    if (!gateOr403(player, res)) return;
    if (!actionRateOk('mp-queue:' + player.id, 30, 60000)) {
      return rateLimited(res);
    }
    const out = await withLock(async () => {
      let match = await activeMatchFor(player.id);
      if (match) match = await refreshMatch(match);
      if (match && (match.status === 'ready' || match.status === 'playing')) {
        return { status: 200, body: await statusPayload(player) };
      }
      const rating = await ratingRow(player.id);
      const atMs = nowMs();
      const existing = await store.sqlGet(
        'SELECT * FROM mp_queue WHERE player_id=?', [player.id]);
      if (!existing || Number(existing.expires_at) < atMs) {
        await store.sqlRun(
          `INSERT INTO mp_queue(player_id, points_snapshot, queued_at,
             expires_at) VALUES(?,?,?,?)
           ON CONFLICT(player_id) DO UPDATE SET
             points_snapshot=excluded.points_snapshot,
             queued_at=excluded.queued_at,
             expires_at=excluded.expires_at`,
          [player.id, Number(rating.points) || 0, atMs,
            atMs + QUEUE_TIMEOUT_MS]);
      }
      await tryMatchmake(player);
      return { status: 200, body: await statusPayload(player) };
    });
    res.status(out.status).json(out.body);
  }));

  async function cancelQueue(req, res) {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const out = await withLock(async () => {
      await store.sqlRun('DELETE FROM mp_queue WHERE player_id=?',
        [player.id]);
      return statusPayload(player);
    });
    res.json(out);
  }
  app.delete('/api/multiplayer/queue', asyncHandler(cancelQueue));
  app.post('/api/multiplayer/queue/cancel', asyncHandler(cancelQueue));

  app.get('/api/multiplayer/leaderboard', asyncHandler(async (req, res) => {
    const me = await playerFromReq(req);
    await ensureSchema(store);
    const season = await currentSeason(store);
    const rows = await store.sqlAll(
      `SELECT r.*, p.name, p.game_id, p.avatar_frame, p.profile_photo_mime
       FROM mp_ratings r JOIN players p ON p.id=r.player_id
       WHERE COALESCE(p.disabled,0)=0
         AND (r.wins + r.losses + r.draws) > 0
       ORDER BY r.points DESC, r.wins DESC, r.updated_at ASC LIMIT 50`);
    res.json({
      ok: true,
      season,
      players: rows.map((r, i) => ({
        position: i + 1,
        name: r.name,
        gameId: r.game_id || null,
        avatarFrame: r.avatar_frame || null,
        hasPhoto: !!r.profile_photo_mime,
        isMe: !!(me && Number(me.id) === Number(r.player_id)),
        rank: ratingPayload(r, season),
      })),
    });
  }));

  app.get('/api/multiplayer/matches', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Number.isInteger(limitRaw)
      ? Math.min(50, Math.max(1, limitRaw)) : 20;
    const rows = await store.sqlAll(
      `SELECT * FROM mp_matches WHERE player_a=? OR player_b=?
       ORDER BY id DESC LIMIT ?`, [player.id, player.id, limit]);
    const matches = [];
    for (const row of rows) {
      matches.push(await matchPayload(await refreshMatch(row), player.id));
    }
    res.json({ ok: true, matches });
  }));

  async function loadOwnMatch(req, res) {
    const player = await requirePlayer(req, res);
    if (!player) return null;
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) {
      res.status(400).json({ ok: false, error: 'Match ID မမှန်ပါ။' });
      return null;
    }
    const match = await getMatch(id);
    if (!match || (Number(match.player_a) !== Number(player.id) &&
        Number(match.player_b) !== Number(player.id))) {
      res.status(404).json({ ok: false, error: 'Match မတွေ့ပါ။' });
      return null;
    }
    return { player, match };
  }

  app.get('/api/multiplayer/matches/:id', asyncHandler(async (req, res) => {
    const ctx = await loadOwnMatch(req, res);
    if (!ctx) return;
    const match = await withLock(() => refreshMatch(ctx.match));
    res.json({ ok: true, match: await matchPayload(match, ctx.player.id) });
  }));

  app.post('/api/multiplayer/matches/:id/ready', asyncHandler(async (req, res) => {
    const ctx = await loadOwnMatch(req, res);
    if (!ctx) return;
    if (!gateOr403(ctx.player, res)) return;
    const out = await withLock(async () => {
      let match = await refreshMatch(await getMatch(ctx.match.id));
      if (match.status !== 'ready') return { status: 200, match };
      const atMs = nowMs();
      await store.sqlRun(
        `UPDATE mp_participants SET ready_at=?, last_seen_at=?
         WHERE match_id=? AND player_id=? AND ready_at IS NULL`,
        [atMs, atMs, match.id, ctx.player.id]);
      const parts = await store.sqlAll(
        'SELECT * FROM mp_participants WHERE match_id=?', [match.id]);
      if (parts.length === 2 && parts.every((p) => p.ready_at)) {
        const startsAt = atMs + COUNTDOWN_MS;
        await store.sqlRun(
          `UPDATE mp_matches SET status='playing', starts_at=?, ends_at=?
           WHERE id=? AND status='ready'`,
          [startsAt, startsAt + MATCH_DURATION_MS, match.id]);
        match = await getMatch(match.id);
      }
      return { status: 200, match };
    });
    res.status(out.status).json({
      ok: true, match: await matchPayload(out.match, ctx.player.id),
    });
  }));

  app.post('/api/multiplayer/matches/:id/progress',
    asyncHandler(async (req, res) => {
      const ctx = await loadOwnMatch(req, res);
      if (!ctx) return;
      const body = bodyOf(req);
      const pct = Math.max(0, Math.min(100,
        Math.floor(Number(body.progressPct) || 0)));
      const stage = Math.max(0, Math.min(6,
        Math.floor(Number(body.stage) || 0)));
      const mistakes = Math.max(0, Math.min(1000,
        Math.floor(Number(body.mistakes) || 0)));
      const match = await withLock(async () => {
        const m = await refreshMatch(await getMatch(ctx.match.id));
        if (m.status === 'playing') {
          // Progress is monotonic; a stale client cannot rewind it.
          await store.sqlRun(
            `UPDATE mp_participants
             SET progress_pct=CASE WHEN progress_pct<? THEN ? ELSE progress_pct END,
                 stage=CASE WHEN stage<? THEN ? ELSE stage END,
                 mistakes=CASE WHEN mistakes<? THEN ? ELSE mistakes END,
                 last_seen_at=?
             WHERE match_id=? AND player_id=? AND submitted_at IS NULL`,
            [pct, pct, stage, stage, mistakes, mistakes, nowMs(),
              m.id, ctx.player.id]);
        }
        return m;
      });
      res.json({ ok: true, match: await matchPayload(match, ctx.player.id) });
    }));

  app.post('/api/multiplayer/matches/:id/submit',
    asyncHandler(async (req, res) => {
      const ctx = await loadOwnMatch(req, res);
      if (!ctx) return;
      if (!gateOr403(ctx.player, res)) return;
      if (!actionRateOk('mp-submit:' + ctx.player.id, 30, 60000)) {
        return rateLimited(res);
      }
      const body = bodyOf(req);
      const starsRaw = Number(body.stars);
      const mistakesRaw = Number(body.mistakes);
      if (!Number.isInteger(starsRaw) || starsRaw < 0 || starsRaw > 3 ||
          !Number.isInteger(mistakesRaw) || mistakesRaw < 0 ||
          mistakesRaw > 100 || typeof body.qcPass !== 'boolean') {
        return res.status(400).json({
          ok: false,
          error: 'stars (0-3), mistakes (0-100), qcPass (true/false) လိုအပ်ပါသည်။',
        });
      }
      const clientSubmitId = body.clientSubmitId == null ? null
        : String(body.clientSubmitId).slice(0, 128);
      const out = await withLock(async () => {
        let match = await refreshMatch(await getMatch(ctx.match.id));
        const parts = await store.sqlAll(
          'SELECT * FROM mp_participants WHERE match_id=?', [match.id]);
        const mine = parts.find(
          (p) => Number(p.player_id) === Number(ctx.player.id));
        if (mine && mine.submitted_at) {
          return { status: 200, match, idempotent: true };
        }
        if (match.status === 'cancelled') {
          return { status: 409, code: 'MATCH_CANCELLED', match,
            error: 'ဤ Match ပယ်ဖျက်ပြီးပါပြီ။' };
        }
        if (match.status === 'finished') {
          return { status: 409, code: 'MATCH_FINISHED', match,
            error: 'ဤ Match ပြီးဆုံးပြီးပါပြီ (အချိန်ကျော်သွားပါသည်)။' };
        }
        if (match.status !== 'playing' || !match.starts_at ||
            nowMs() < Number(match.starts_at)) {
          return { status: 409, code: 'MATCH_NOT_STARTED', match,
            error: 'Match မစတင်သေးပါ။ Countdown ပြီးမှ ပြင်ဆင်ပါ။' };
        }
        const elapsedMs = nowMs() - Number(match.starts_at);
        if (elapsedMs < MIN_SUBMIT_MS) {
          return { status: 422, code: 'IMPLAUSIBLE_TOO_FAST', match,
            error: 'ပြီးစီးချိန် မြန်လွန်းသဖြင့် လက်မခံပါ။ ' +
              'အနည်းဆုံး ' + Math.round(MIN_SUBMIT_MS / 1000) +
              ' စက္ကန့် ကြာရပါမည်။' };
        }
        const elapsedSec = Math.floor(elapsedMs / 1000);
        const stars = effectiveStars(starsRaw, mistakesRaw, body.qcPass);
        const scored = scoreOf({ stars, mistakes: mistakesRaw,
          qcPass: body.qcPass, elapsedSec });
        await store.sqlRun(
          `UPDATE mp_participants SET progress_pct=100, stage=6,
             mistakes=?, qc_pass=?, stars=?, score=?, time_bonus=?,
             elapsed_sec=?, submitted_at=?, client_submit_id=?,
             last_seen_at=?
           WHERE match_id=? AND player_id=? AND submitted_at IS NULL`,
          [mistakesRaw, body.qcPass ? 1 : 0, stars, scored.total,
            scored.timeBonus, elapsedSec, nowMs(), clientSubmitId, nowMs(),
            match.id, ctx.player.id]);
        const after = await store.sqlAll(
          'SELECT * FROM mp_participants WHERE match_id=?', [match.id]);
        if (after.every((p) => p.submitted_at)) {
          match = await decideByScore(match, after);
        } else {
          match = await getMatch(match.id);
        }
        return { status: 200, match, idempotent: false };
      });
      res.status(out.status).json({
        ok: out.status === 200,
        ...(out.code ? { code: out.code } : {}),
        ...(out.error ? { error: out.error } : {}),
        idempotent: !!out.idempotent,
        match: await matchPayload(out.match, ctx.player.id),
      });
    }));

  app.post('/api/multiplayer/matches/:id/forfeit',
    asyncHandler(async (req, res) => {
      const ctx = await loadOwnMatch(req, res);
      if (!ctx) return;
      const match = await withLock(async () => {
        let m = await refreshMatch(await getMatch(ctx.match.id));
        if (m.status === 'ready') {
          m = await cancelMatch(m, 'left_before_start');
        } else if (m.status === 'playing') {
          const winner = Number(m.player_a) === Number(ctx.player.id)
            ? m.player_b : m.player_a;
          m = await finalizeMatch(m, winner, 'forfeit');
        }
        return m;
      });
      res.json({ ok: true, match: await matchPayload(match, ctx.player.id) });
    }));

  app.post('/api/multiplayer/matches/:id/rematch',
    asyncHandler(async (req, res) => {
      const ctx = await loadOwnMatch(req, res);
      if (!ctx) return;
      if (!gateOr403(ctx.player, res)) return;
      const out = await withLock(async () => {
        let match = await refreshMatch(await getMatch(ctx.match.id));
        if (match.rematch_match_id) {
          const existing = await getMatch(match.rematch_match_id);
          return { status: 200, match: existing, idempotent: true };
        }
        if (match.status !== 'finished' && match.status !== 'cancelled') {
          return { status: 409, code: 'MATCH_NOT_FINISHED', match,
            error: 'Match ပြီးဆုံးမှသာ Rematch တောင်းနိုင်ပါမည်။' };
        }
        const opponentId = Number(match.player_a) === Number(ctx.player.id)
          ? match.player_b : match.player_a;
        if (await blockedEither(ctx.player.id, opponentId)) {
          return { status: 403, code: 'BLOCKED', match,
            error: 'Block ထားသောသူနှင့် Rematch မရပါ။' };
        }
        const col = Number(match.player_a) === Number(ctx.player.id)
          ? 'rematch_a' : 'rematch_b';
        await store.sqlRun(
          `UPDATE mp_matches SET ${col}=1 WHERE id=?`, [match.id]);
        match = await getMatch(match.id);
        if (Number(match.rematch_a) && Number(match.rematch_b)) {
          for (const pid of [match.player_a, match.player_b]) {
            const active = await activeMatchFor(pid);
            if (active) {
              return { status: 409, code: 'ALREADY_IN_MATCH', match,
                error: 'ကစားသူတစ်ဦး အခြား Match တွင် ရှိနေပါသည်။' };
            }
          }
          const fresh = await createMatch(match.player_a, match.player_b);
          await store.sqlRun(
            'UPDATE mp_matches SET rematch_match_id=? WHERE id=?',
            [fresh.id, match.id]);
          return { status: 201, match: fresh, rematchCreated: true };
        }
        return { status: 200, match, waitingOpponent: true };
      });
      res.status(out.status).json({
        ok: out.status < 300,
        ...(out.code ? { code: out.code } : {}),
        ...(out.error ? { error: out.error } : {}),
        idempotent: !!out.idempotent,
        waitingOpponent: !!out.waitingOpponent,
        rematchCreated: !!out.rematchCreated,
        match: await matchPayload(out.match, ctx.player.id),
      });
    }));

  // ---------------- admin endpoints ----------------

  app.get('/api/admin/multiplayer/matches', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    await ensureSchema(store);
    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Number.isInteger(limitRaw)
      ? Math.min(200, Math.max(1, limitRaw)) : 50;
    const rows = await store.sqlAll(
      `SELECT m.*, pa.name AS a_name, pa.game_id AS a_game_id,
              pb.name AS b_name, pb.game_id AS b_game_id
       FROM mp_matches m
       JOIN players pa ON pa.id=m.player_a
       JOIN players pb ON pb.id=m.player_b
       ORDER BY m.id DESC LIMIT ?`, [limit]);
    const matches = [];
    for (const m of rows) {
      const parts = await store.sqlAll(
        'SELECT * FROM mp_participants WHERE match_id=?', [m.id]);
      const pa = parts.find((p) => Number(p.player_id) === Number(m.player_a));
      const pb = parts.find((p) => Number(p.player_id) === Number(m.player_b));
      matches.push({
        id: Number(m.id), status: m.status, season: Number(m.season),
        level: Number(m.level), phoneLabel: m.phone_label,
        faultSeed: Number(m.fault_seed),
        createdAt: iso(m.created_at), finishedAt: iso(m.finished_at),
        resultReason: m.result_reason,
        winnerId: m.winner_id == null ? null : Number(m.winner_id),
        playerA: { id: Number(m.player_a), name: m.a_name,
          gameId: m.a_game_id, score: pa && pa.score != null ? Number(pa.score) : null,
          stars: pa && pa.stars != null ? Number(pa.stars) : null,
          mistakes: pa ? Number(pa.mistakes) : null,
          elapsedSec: pa && pa.elapsed_sec != null ? Number(pa.elapsed_sec) : null,
          pointsDelta: m.a_points_delta == null ? null : Number(m.a_points_delta) },
        playerB: { id: Number(m.player_b), name: m.b_name,
          gameId: m.b_game_id, score: pb && pb.score != null ? Number(pb.score) : null,
          stars: pb && pb.stars != null ? Number(pb.stars) : null,
          mistakes: pb ? Number(pb.mistakes) : null,
          elapsedSec: pb && pb.elapsed_sec != null ? Number(pb.elapsed_sec) : null,
          pointsDelta: m.b_points_delta == null ? null : Number(m.b_points_delta) },
      });
    }
    const queue = await store.sqlGet(
      'SELECT COUNT(*) AS n FROM mp_queue WHERE expires_at>=?', [nowMs()]);
    res.json({
      ok: true, season: await currentSeason(store),
      queueWaiting: Number(queue && queue.n) || 0, matches,
    });
  }));

  app.get('/api/admin/multiplayer/players', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    await ensureSchema(store);
    const season = await currentSeason(store);
    const rows = await store.sqlAll(
      `SELECT r.*, p.name, p.game_id FROM mp_ratings r
       JOIN players p ON p.id=r.player_id
       ORDER BY r.points DESC LIMIT 200`);
    res.json({
      ok: true, season,
      players: rows.map((r) => ({
        id: Number(r.player_id), name: r.name, gameId: r.game_id,
        rank: ratingPayload(r, season),
      })),
    });
  }));

  app.post('/api/admin/players/:id/rank-points',
    asyncHandler(async (req, res) => {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      await ensureSchema(store);
      const id = parseInt(req.params.id, 10);
      const body = bodyOf(req);
      const hasPoints = body.points !== undefined;
      const hasDelta = body.delta !== undefined;
      if (!Number.isInteger(id) || id < 1 || hasPoints === hasDelta) {
        return res.status(400).json({ ok: false,
          error: 'points (အတိအကျ) သို့မဟုတ် delta (အတိုးအလျော့) တစ်ခုသာ ပေးပါ။' });
      }
      const value = Number(hasPoints ? body.points : body.delta);
      if (!Number.isInteger(value) || value < -100000 || value > 100000) {
        return res.status(400).json({ ok: false, error: 'တန်ဖိုး မမှန်ပါ။' });
      }
      const target = await store.sqlGet(
        'SELECT id, name, game_id FROM players WHERE id=?', [id]);
      if (!target) {
        return res.status(404).json({ ok: false, error: 'ကစားသူ မတွေ့ပါ။' });
      }
      const out = await withLock(async () => {
        const before = await ratingRow(id);
        const beforePoints = Number(before.points) || 0;
        const afterPoints = Math.max(0, Math.min(100000,
          hasPoints ? value : beforePoints + value));
        await store.sqlRun(
          'UPDATE mp_ratings SET points=?, updated_at=? WHERE player_id=?',
          [afterPoints, nowMs(), id]);
        return { beforePoints, afterPoints };
      });
      await audit(admin, 'multiplayer_rank_points_adjust', 'player', id, {
        before: out.beforePoints, after: out.afterPoints,
        reason: String(body.reason || '').slice(0, 200),
      });
      const season = await currentSeason(store);
      res.json({
        ok: true,
        player: { id, name: target.name, gameId: target.game_id },
        beforePoints: out.beforePoints,
        rank: ratingPayload(await ratingRow(id), season),
      });
    }));

  app.post('/api/admin/multiplayer/season-reset',
    asyncHandler(async (req, res) => {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      await ensureSchema(store);
      const body = bodyOf(req);
      if (body.confirm !== true) {
        return res.status(400).json({ ok: false,
          error: 'Season reset အတွက် confirm: true လိုအပ်ပါသည်။' });
      }
      const keepRatio = body.keepRatio === undefined ? 0.5 : Number(body.keepRatio);
      if (!Number.isFinite(keepRatio) || keepRatio < 0 || keepRatio > 1) {
        return res.status(400).json({ ok: false,
          error: 'keepRatio 0-1 အတွင်း ဖြစ်ရပါမည်။' });
      }
      const out = await withLock(async () => {
        const before = await currentSeason(store);
        const after = before + 1;
        const rows = await store.sqlAll('SELECT player_id, points FROM mp_ratings');
        for (const r of rows) {
          await store.sqlRun(
            `UPDATE mp_ratings SET points=?, season=?, updated_at=?
             WHERE player_id=?`,
            [Math.floor((Number(r.points) || 0) * keepRatio), after,
              nowMs(), r.player_id]);
        }
        await store.sqlRun('DELETE FROM mp_queue');
        await store.setConfig('mp_season', String(after), nowMs());
        return { before, after, players: rows.length };
      });
      await audit(admin, 'multiplayer_season_reset', 'config', 'mp_season', {
        beforeSeason: out.before, afterSeason: out.after,
        keepRatio, players: out.players,
      });
      res.json({ ok: true, ...out, keepRatio });
    }));

  app.post('/api/admin/multiplayer/matches/:id/cancel',
    asyncHandler(async (req, res) => {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      await ensureSchema(store);
      const id = parseInt(req.params.id, 10);
      const match = Number.isInteger(id) ? await getMatch(id) : null;
      if (!match) {
        return res.status(404).json({ ok: false, error: 'Match မတွေ့ပါ။' });
      }
      const cancelled = await withLock(() =>
        cancelMatch(match, 'admin_cancelled'));
      await audit(admin, 'multiplayer_match_cancel', 'match', id, {
        previousStatus: match.status,
        reason: String(bodyOf(req).reason || '').slice(0, 200),
      });
      res.json({ ok: true, matchId: id, status: cancelled.status });
    }));
}

module.exports = {
  registerMultiplayerRoutes,
  rankForPlayer,
  ranksForPlayers,
  RANKS,
  rankOfPoints,
  UNLOCK_COMPLETED,
};
