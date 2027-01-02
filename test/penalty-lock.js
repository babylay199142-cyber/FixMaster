// Penalty lock tests (2027-01-02 owner instruction):
// 3+ mistakes = phone damaged + immediate 1-hour account lock, even if
// compensation is paid in full; client claiming success cannot dodge it.
// While locked: level-result / shop buy / multiplayer / coin order /
// profile purchase rejected server-side; me/tutorial/content open;
// lock expiry reopens play.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prg-penalty-test-'));
process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.DATA_DIR = dataDir;
process.env.DATABASE_URL = '';
process.env.ADMIN_USERNAME = 'owner-test';
process.env.ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');

const { start, _test } = require('../server');
let BASE = '';
let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  passed++; console.log('ok -', msg);
}
async function req(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { _text: text }; }
  return { status: res.status, data };
}
let seq = 20000000;
async function register(name) {
  seq += 1;
  const r = await req('POST', '/api/register',
    { name, phone: '09' + String(seq), password: 'secret1' });
  assert(r.status === 201, 'register ' + name);
  return r.data;
}

(async () => {
  const server = await start();
  BASE = 'http://127.0.0.1:' + server.address().port;
  let clock = Date.UTC(2027, 0, 2, 12, 0, 0);
  _test.setNow(clock);
  const advanceMin = (m) => { clock += m * 60 * 1000; _test.setNow(clock); };
  try {
    // 1) Client lies: claims success with 3 mistakes -> forced damaged+lock
    const a = await register('Penalty A');
    const lie = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      score: 900, timeSec: 120, mistakes: 3,
      clientResultId: 'pen-lie-1' }, a.token);
    assert(lie.status === 200 && lie.data.outcome === 'damaged' &&
      lie.data.severity === 'severe' && lie.data.stars === 0,
      '3 mistakes: server forces damaged/severe despite success claim');
    assert(lie.data.penaltyLocked === true &&
      lie.data.lockReason === 'mistakes_3_plus' &&
      lie.data.tutorialOnly === true && lie.data.lockRemainingSec > 3500,
      '3 mistakes: 1-hour penalty lock even though compensation paid');
    assert(lie.data.compensationDue === 400 && lie.data.goldCoins === 600,
      'budget severe compensation 400 paid, balance 600, still locked');

    // 2) While locked everything competitive is rejected server-side
    const lr = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      score: 900, timeSec: 120, mistakes: 0,
      clientResultId: 'pen-locked-1' }, a.token);
    assert(lr.status === 423 && lr.data.code === 'ACCOUNT_LOCKED',
      'locked: level-result rejected 423');
    const shop = await req('GET', '/api/shop', null, a.token);
    const item = shop.data.items[0];
    const buy = await req('POST', '/api/shop/buy',
      { itemId: item.id, quantity: 1 }, a.token);
    assert(buy.status === 423, 'locked: shop buy rejected 423');
    const mp = await req('POST', '/api/multiplayer/queue', {}, a.token);
    assert(mp.status === 423 && mp.data.code === 'ACCOUNT_LOCKED',
      'locked: multiplayer queue rejected 423 (before level-50 gate)');
    const coin = await req('POST', '/api/coin-orders',
      { packageId: 1 }, a.token);
    assert(coin.status === 423, 'locked: coin order rejected 423');
    const name = await req('POST', '/api/profile/name',
      { displayName: 'Penalty A2' }, a.token);
    assert(name.status === 423, 'locked: profile name purchase rejected 423');
    const reward = await req('POST', '/api/rewards/claim',
      { level: 10 }, a.token);
    assert(reward.status === 423, 'locked: reward claim rejected 423');

    // 3) Tutorial/Knowledge-side reads stay open while locked
    const me = await req('GET', '/api/me', null, a.token);
    assert(me.status === 200 && me.data.tutorialOnly === true &&
      me.data.lockRemainingSec > 0,
      'locked: /api/me open with countdown (Tutorial/Setting/Knowledge)');
    const cv = await req('GET', '/api/content-version', null, a.token);
    assert(cv.status === 200, 'locked: content-version open');

    // 4) 2 mistakes do NOT lock (boundary)
    const b = await register('Penalty B');
    const two = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 2,
      score: 800, timeSec: 120, mistakes: 2,
      clientResultId: 'pen-two-1' }, b.token);
    assert(two.status === 200 && two.data.outcome === 'success' &&
      !two.data.penaltyLocked && two.data.tutorialOnly === false,
      '2 mistakes: success stands, no lock');

    // 5) Unpaid compensation (0 mistakes claim, huge tier) also locks
    const c = await register('Penalty C');
    const unpaid = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'data_critical_rare', outcome: 'damaged',
      severity: 'severe', stars: 0, score: 0, timeSec: 120, mistakes: 1,
      clientResultId: 'pen-unpaid-1' }, c.token);
    assert(unpaid.data.penaltyLocked === true &&
      unpaid.data.lockReason === 'compensation_unpaid' &&
      unpaid.data.goldCoins === 0 && unpaid.data.tutorialOnly === true,
      'unpaid compensation: balance 0 + real 1-hour lock');

    // 6) Lock expiry reopens play automatically
    advanceMin(61);
    const meAfter = await req('GET', '/api/me', null, a.token);
    assert(meAfter.data.tutorialOnly === false,
      'after 61 minutes: lock expired automatically');
    const play = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      score: 900, timeSec: 120, mistakes: 0,
      clientResultId: 'pen-after-1' }, a.token);
    assert(play.status === 200 && play.data.outcome === 'success',
      'after lock expiry: level play works again');

    console.log('PENALTY LOCK TESTS PASS (' + passed + ' assertions)');
  } finally {
    server.close();
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
