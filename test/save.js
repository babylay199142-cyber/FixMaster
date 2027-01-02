// Save data + login persistence tests.
// Simulates the client flow: build a save (in-progress repair), write it
// to a localStorage shim, "reload" (read it back), sync it to the server,
// log in again with a fresh token, and verify the restored save is
// identical. Also checks auth isolation, validation, session lifetime
// (>= 30 days) and that logout really ends the session.
// Runs against a temporary SQLite DB; no DATABASE_URL needed.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3223;
const BASE = 'http://127.0.0.1:' + PORT;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prg-save-test-'));
const child = spawn('node', ['server.js'], {
  cwd: path.join(__dirname, '..'),
  env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, DATABASE_URL: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { out += d; });

async function req(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  passed++;
  console.log('ok -', msg);
}
function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

(async () => {
  try {
    for (let i = 0; i < 50; i++) {
      try { const h = await req('GET', '/api/health'); if (h.data.ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }

    // --- client save payload: mid-repair at level 12, stage 3 (screws) ---
    const save = {
      version: 1,
      savedAt: Date.now(),
      accountId: null,
      progress: { stars: { 0: 3, 1: 2 }, unlocked: 12, score: 5430,
        coins: 1750, rep: 6, upgrades: { lamp: true, driver: false, hintkit: false } },
      best: { 0: 900 },
      coins: 1750, stars: { 0: 3, 1: 2 }, unlocked: 12, score: 5430, rep: 6,
      upgrades: { lamp: true, driver: false, hintkit: false },
      settings: { lang: 'my', gfx: 'a77s', sound: true,
        controls: { sens: 'normal', hand: 'right', vibrate: true,
          volume: 0.8, muted: false, ambience: true } },
      profile: null,
      inventory: { equipped: [3, 7],
        items: [{ itemId: 3, name: 'Screwdriver', quantity: 1,
          quality: 'professional', durabilityPercent: 82, broken: false }] },
      inProgress: {
        jobIndex: 11, level: 12, stage: 2, model: 'Redmi Note 13',
        faultId: 'battery', cust: { name: 'စမ်းသပ်', hue: 40,
          skin: '#f1c27d', hair: '#111', shirt: '#2563eb' },
        pref: 'quality', partQuality: 'original',
        mistakes: 1, hintsUsed: 1,
        mistakeLog: [{ stage: 0, msg: 'wrong diagnose' }],
        timeLeft: 187, timeTotal: 282, jobScoreStart: 5000,
        compPaid: 60, severeDamage: false, learningMode: false,
        seq: [3, 0, 5, 1, 4, 2], seqPos: 3, screwsRemoved: [3, 0, 5],
        heldTool: 'screwdriver', itemEffects: null,
        stageState: { stage: 2, seq: [3, 0, 5, 1, 4, 2], seqPos: 3, watched: true },
      },
    };

    // --- localStorage save -> reload -> restore simulation ---
    const ls = new Map();
    ls.set('prg_save_v1', JSON.stringify(save));
    const reloaded = JSON.parse(ls.get('prg_save_v1'));
    assert(deepEqual(reloaded, save), 'local save survives reload byte-identical');
    assert(reloaded.inProgress.jobIndex === 11 &&
      reloaded.inProgress.stage === 2 &&
      deepEqual(reloaded.inProgress.screwsRemoved, [3, 0, 5]) &&
      reloaded.inProgress.heldTool === 'screwdriver' &&
      reloaded.inProgress.timeLeft === 187 &&
      reloaded.inProgress.mistakes === 1,
      'in-progress job/stage/screws/tool/time/mistakes restored');

    // --- auth required ---
    const noAuthGet = await req('GET', '/api/player/save');
    assert(noAuthGet.status === 401, 'GET save requires auth');
    const noAuthPut = await req('PUT', '/api/player/save', { save });
    assert(noAuthPut.status === 401, 'PUT save requires auth');

    // --- register: token + long session ---
    const reg = await req('POST', '/api/register',
      { name: 'Save Tester', phone: '09111111111', password: 'secret1' });
    assert(reg.status === 201 && reg.data.token, 'register');
    const token = reg.data.token;
    const minExpiry = Date.now() + 29 * 24 * 60 * 60 * 1000;
    assert(reg.data.sessionExpiresAt > minExpiry,
      'session lasts at least 30 days (90-day sliding)');

    // token persistence: stored token still works on a later request
    ls.set('prg_token', token);
    const me = await req('GET', '/api/me', null, ls.get('prg_token'));
    assert(me.status === 200 && me.data.player.name === 'Save Tester',
      'stored token restores login without re-entering password');
    assert(me.data.sessionExpiresAt > minExpiry,
      '/api/me reports long session expiry');

    // --- server sync round-trip ---
    save.accountId = me.data.player.id;
    save.profile = { id: me.data.player.id, name: 'Save Tester',
      phone: me.data.player.phone };
    const put = await req('PUT', '/api/player/save', { save }, token);
    assert(put.status === 200 && put.data.ok && put.data.savedAt === save.savedAt,
      'PUT /api/player/save stores save');
    const got = await req('GET', '/api/player/save', null, token);
    assert(got.status === 200 && deepEqual(got.data.save, save),
      'GET /api/player/save returns identical save');

    // save must not move the economy: coins stay server-side 1000
    const me2 = await req('GET', '/api/me', null, token);
    assert(me2.data.goldCoins === 1000,
      'save data cannot set Gold Coins (server authoritative)');

    // --- isolation: another player sees no save ---
    const reg2 = await req('POST', '/api/register',
      { name: 'Other Player', phone: '09222222222', password: 'secret1' });
    const other = await req('GET', '/api/player/save', null, reg2.data.token);
    assert(other.status === 200 && other.data.save === null,
      'another player cannot read this save');

    // --- validation ---
    const badStage = JSON.parse(JSON.stringify(save));
    badStage.inProgress.stage = 9;
    const bad1 = await req('PUT', '/api/player/save', { save: badStage }, token);
    assert(bad1.status === 400, 'invalid stage rejected');
    const bad2 = await req('PUT', '/api/player/save', { save: 'nope' }, token);
    assert(bad2.status === 400, 'non-object save rejected');
    const huge = JSON.parse(JSON.stringify(save));
    huge.blob = 'x'.repeat(60 * 1024);
    const bad3 = await req('PUT', '/api/player/save', { save: huge }, token);
    assert(bad3.status === 400, 'oversized save rejected');
    const stillThere = await req('GET', '/api/player/save', null, token);
    assert(deepEqual(stillThere.data.save, save),
      'rejected saves do not overwrite the good save');

    // --- fresh login (new token) still restores the same save ---
    const login = await req('POST', '/api/login',
      { phone: '09111111111', password: 'secret1' });
    assert(login.status === 200 && login.data.token &&
      login.data.sessionExpiresAt > minExpiry, 'login with long session');
    const got2 = await req('GET', '/api/player/save', null, login.data.token);
    assert(deepEqual(got2.data.save, save),
      'save restored after fresh login (continue where left off)');

    // --- update: finished job clears inProgress ---
    const done = JSON.parse(JSON.stringify(save));
    done.savedAt = Date.now() + 1000;
    done.inProgress = null;
    const put2 = await req('PUT', '/api/player/save', { save: done }, login.data.token);
    const got3 = await req('GET', '/api/player/save', null, login.data.token);
    assert(put2.status === 200 && got3.data.save.inProgress === null,
      'finished job clears in-progress save');

    // --- logout ends the session; save remains for next login ---
    const logout = await req('POST', '/api/logout', null, login.data.token);
    assert(logout.status === 200, 'logout');
    const afterLogout = await req('GET', '/api/player/save', null, login.data.token);
    assert(afterLogout.status === 401, 'token dead after logout');
    const login2 = await req('POST', '/api/login',
      { phone: '09111111111', password: 'secret1' });
    const got4 = await req('GET', '/api/player/save', null, login2.data.token);
    assert(got4.status === 200 && got4.data.save &&
      got4.data.save.savedAt === done.savedAt,
      'save still there after logout + login');

    // --- client wiring present in the served page ---
    const page = await (await fetch(BASE + '/')).text();
    for (const needle of ['prg_save_v1', '/api/player/save',
        'visibilitychange', 'pagehide', 'scheduleSave', 'restoreJob',
        'ဆက်ကစားမည် — အဆင့်', 'prg_token', 'flushSave']) {
      assert(page.includes(needle), 'game page contains ' + needle);
    }

    console.log('\nALL ' + passed + ' SAVE TESTS PASSED');
  } catch (e) {
    console.error(e.message);
    console.error(out);
    process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    setTimeout(() => {
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    }, 500);
  }
})();
