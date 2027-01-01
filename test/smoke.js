// API tests: register/login/wrong password, progress validation with
// sequential unlocking, leaderboard privacy, certificate gate + public
// verification, content version, account export/delete.
// Runs against a temporary SQLite DB; no DATABASE_URL needed.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3217;
const BASE = 'http://127.0.0.1:' + PORT;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prg-test-'));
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
  return { status: res.status, headers: res.headers, data: await res.json().catch(() => ({})) };
}

let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  passed++;
  console.log('ok -', msg);
}

(async () => {
  try {
    for (let i = 0; i < 50; i++) {
      try { const h = await req('GET', '/api/health'); if (h.data.ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    const health = await req('GET', '/api/health');
    assert(health.data.ok && health.data.service === 'fixmaster' && health.data.gameName === 'FixMaster', 'health');
    assert(health.data.storage === 'sqlite', 'sqlite fallback without DATABASE_URL');
    assert(health.headers.get('x-content-type-options') === 'nosniff', 'security header nosniff');
    assert((health.headers.get('content-security-policy') || '').includes("default-src 'self'"),
      'security header CSP');
    assert(health.headers.get('access-control-allow-origin') === null,
      'no wildcard CORS by default');

    const page = await fetch(BASE + '/');
    const html = await page.text();
    assert(page.status === 200 && html.length > 100, 'game page served from public/');

    // --- content version ---
    const cv = await req('GET', '/api/content-version');
    assert(cv.data.ok && cv.data.totalLevels === 100 && cv.data.maxStars === 300,
      'content-version basics');
    const packIds = cv.data.contentPacks.map((p) => p.id);
    assert(packIds.includes('mobile-technology-knowledge') &&
           packIds.includes('mobile-mechanic-service'),
      'content-version lists knowledge + mechanic service packs');
    assert(cv.data.languages.join(',') === 'my,en,hi,zh,ja,ko', 'content-version languages');
    assert(cv.data.phoneRequirements.minimum.chipset === 'Snapdragon 665' &&
           cv.data.phoneRequirements.recommended.chipset === 'Snapdragon 680' && cv.data.phoneRequirements.recommended.ramGb === 8,
      'content-version phone requirements');
    assert(cv.data.economy.startingBalance === 1000 &&
           cv.data.economy.lockMinutes === 60 &&
           cv.data.economy.tiers.budget.reward === 120,
      'content-version economy manifest');

    // --- register / login ---
    const reg = await req('POST', '/api/register',
      { name: 'စမ်းသပ်သူ', phone: '09123456789', password: 'secret1' });
    assert(reg.status === 201 && reg.data.token && reg.data.player.name === 'စမ်းသပ်သူ',
      'register');
    assert(reg.data.goldCoins === 1000 && reg.data.tutorialOnly === false,
      'register starts with 1000 Gold Coins');
    assert(!JSON.stringify(reg.data).includes('secret1') &&
           !('pass_hash' in reg.data.player), 'register never returns password/hash');

    const dup = await req('POST', '/api/register',
      { name: 'အခြား', phone: '+959123456789', password: 'secret1' });
    assert(dup.status === 409, 'duplicate phone rejected (Myanmar formats normalised)');

    const badPhone = await req('POST', '/api/register',
      { name: 'အခြား', phone: '123', password: 'secret1' });
    assert(badPhone.status === 400, 'invalid phone rejected');

    const intl = await req('POST', '/api/register',
      { name: 'Intl User', phone: '+91 98765 43210', password: 'secret9' });
    assert(intl.status === 201 && intl.data.player.phone === '+919876543210',
      'international phone accepted');

    const bad = await req('POST', '/api/login',
      { phone: '09123456789', password: 'wrong-pass' });
    assert(bad.status === 401, 'wrong password rejected');
    const ghost = await req('POST', '/api/login',
      { phone: '09000000000', password: 'secret1' });
    assert(ghost.status === 401, 'unknown phone rejected the same way');

    const login = await req('POST', '/api/login',
      { phone: '959123456789', password: 'secret1' });
    assert(login.status === 200 && login.data.token, 'login with 959 format');
    const token = login.data.token;

    const meNoAuth = await req('GET', '/api/me');
    assert(meNoAuth.status === 401, 'me requires auth');

    // --- progress validation + sequential unlocking ---
    const skip = await req('PUT', '/api/progress', { stars: { 99: 3 } }, token);
    assert(skip.data.progress.completed === 0 && skip.data.progress.totalStars === 0 &&
           skip.data.droppedLevels.includes(100),
      'level 100 stars dropped before sequential completion');

    // Anti-MOD: client progress sync cannot fabricate stars/score/coins.
    const cheatPut = await req('PUT', '/api/progress', {
      stars: { 0: 3, 1: 2 },
      results: { 0: { stars: 3, score: 900, timeSec: 120, mistakes: 1 } },
      unlocked: 3, score: 900, coins: 50000, rep: 6, upgrades: { lamp: true },
    }, token);
    assert(cheatPut.data.progress.completed === 0 &&
           cheatPut.data.progress.totalStars === 0 &&
           cheatPut.data.droppedLevels.includes(1),
      'client-submitted stars ignored (server-authoritative progress)');
    assert(cheatPut.data.progress.coins === 1000 && cheatPut.data.goldCoins === 1000,
      'client-sent coins ignored; server Gold Coin balance kept');
    // Real progress is earned through level-result only.
    const win1 = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      score: 900, timeSec: 120, mistakes: 1, clientResultId: 'smoke-win-1',
    }, token);
    const win2 = await req('POST', '/api/level-result', {
      level: 2, phoneTier: 'budget', outcome: 'success', stars: 3,
      score: 0, timeSec: 120, mistakes: 2, clientResultId: 'smoke-win-2',
    }, token);
    assert(win1.data.progress.completed === 1 && win2.data.progress.completed === 2 &&
           win2.data.progress.totalStars === 6 && win2.data.progress.unlocked === 3,
      'progress earned sequentially via level-result');
    assert(win2.data.progress.best[0].timeSec === 120 &&
           win2.data.progress.best[0].mistakes === 1, 'per-level time/mistakes stored');
    const put = win2;

    const gap = await req('PUT', '/api/progress', { stars: { 5: 3 } }, token);
    assert(gap.data.progress.completed === 2 && gap.data.droppedLevels.includes(6),
      'stars past a gap are dropped');

    const badStars = await req('PUT', '/api/progress', { stars: { 2: 4 } }, token);
    assert(badStars.status === 400, 'stars above 3 rejected');
    const badLevel = await req('PUT', '/api/progress', { stars: { 100: 3 } }, token);
    assert(badLevel.status === 400, 'level key above 99 rejected');
    const badScore = await req('PUT', '/api/progress', { score: 999999999 }, token);
    assert(badScore.status === 400, 'unbounded score rejected');
    const badTime = await req('PUT', '/api/progress',
      { results: { 2: { stars: 3, timeSec: 999999 } } }, token);
    assert(badTime.status === 400, 'unbounded timeSec rejected');
    const badMistakes = await req('PUT', '/api/progress',
      { results: { 2: { stars: 3, mistakes: -1 } } }, token);
    assert(badMistakes.status === 400, 'negative mistakes rejected');

    const put2 = await req('PUT', '/api/progress', { stars: { 0: 1 }, score: 100 }, token);
    assert(put2.data.progress.stars[0] === 3 && put2.data.progress.score === 900,
      'progress merge keeps best');

    const noauth = await req('PUT', '/api/progress', { stars: { 0: 3 } });
    assert(noauth.status === 401, 'progress requires auth');

    const me = await req('GET', '/api/me', null, token);
    assert(me.data.player.phone === '09123456789' && me.data.progress.totalStars === 6,
      'me + progress');

    // --- leaderboard privacy ---
    const lb = await req('GET', '/api/leaderboard', null, token);
    assert(lb.data.players.length === 2 && lb.data.players[0].isMe &&
           lb.data.players[0].totalStars === 6, 'leaderboard sorted + isMe');
    const lbJson = JSON.stringify(lb.data);
    assert(!lbJson.includes('09123456789') && !lbJson.includes('919876543210') &&
           !lbJson.includes('phone'), 'leaderboard never exposes phone numbers');
    assert(lb.data.players[0].level === 3 && !('score' in lb.data.players[0]) &&
           !('goldCoins' in lb.data.players[0]) && !('coins' in lb.data.players[0]),
      'leaderboard shows name/stars/level only, no coins');

    // --- certificate gate ---
    const certEarly = await req('GET', '/api/certificate', null, token);
    assert(certEarly.status === 403 && certEarly.data.eligible === false,
      'certificate locked before level 100');

    let finish = null;
    for (let lvl = 3; lvl <= 100; lvl++) {
      finish = await req('POST', '/api/level-result', {
        level: lvl, phoneTier: 'budget', outcome: 'success', stars: 3,
        score: 100, timeSec: 120, mistakes: 0,
        clientResultId: 'smoke-win-' + lvl,
      }, token);
      if (finish.status !== 200) break;
    }
    assert(finish.data.progress.completed === 100 &&
           finish.data.progress.totalStars === 300, 'all 100 levels complete, 300 stars max');

    const cert = await req('GET', '/api/certificate', null, token);
    assert(cert.status === 200 && cert.data.eligible === true &&
           cert.data.certificate.name === 'စမ်းသပ်သူ' &&
           cert.data.certificate.totalStars === 300 &&
           /^PRG-/.test(cert.data.certificate.verificationCode),
      'certificate issued in registered name with verification code');

    const certAgain = await req('GET', '/api/certificate', null, token);
    assert(certAgain.data.certificate.verificationCode ===
           cert.data.certificate.verificationCode, 'certificate code is stable');

    // --- public verification (no auth, no private data) ---
    const verify = await req('GET',
      '/api/certificate/verify/' + cert.data.certificate.verificationCode);
    assert(verify.status === 200 && verify.data.valid === true &&
           verify.data.certificate.name === 'စမ်းသပ်သူ',
      'public certificate verification by code');
    assert(!JSON.stringify(verify.data).includes('09123456789'),
      'verification exposes no phone number');
    const verifyBad = await req('GET', '/api/certificate/verify/PRG-XXXX-XXXX-XXXX');
    assert(verifyBad.status === 404 && verifyBad.data.valid === false,
      'unknown certificate code rejected');

    // --- export ---
    const exp = await req('GET', '/api/me/export', null, token);
    assert(exp.status === 200 && exp.data.account.name === 'စမ်းသပ်သူ' &&
           exp.data.progress.completed === 100 &&
           exp.data.certificate.verificationCode === cert.data.certificate.verificationCode,
      'account export includes progress + certificate');
    assert(!JSON.stringify(exp.data).includes('pass_hash') &&
           !JSON.stringify(exp.data).includes('secret1'),
      'export contains no password material');
    const expNoAuth = await req('GET', '/api/me/export');
    assert(expNoAuth.status === 401, 'export requires auth');

    // --- delete ---
    const delWrong = await req('POST', '/api/me/delete', { password: 'nope-nope' }, token);
    assert(delWrong.status === 401, 'delete requires correct password');
    const del = await req('DELETE', '/api/me', { password: 'secret1' }, token);
    assert(del.status === 200 && del.data.deleted === true, 'account deleted');
    const meAfter = await req('GET', '/api/me', null, token);
    assert(meAfter.status === 401, 'session gone after delete');
    const loginAfter = await req('POST', '/api/login',
      { phone: '09123456789', password: 'secret1' });
    assert(loginAfter.status === 401, 'cannot login after delete');
    const verifyAfter = await req('GET',
      '/api/certificate/verify/' + cert.data.certificate.verificationCode);
    assert(verifyAfter.status === 404, 'certificate gone after account delete');

    console.log('\nALL ' + passed + ' TESTS PASSED');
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
