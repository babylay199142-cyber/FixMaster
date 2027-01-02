// Gold Coin economy + shop + Admin Dashboard tests.
// Runs the real server in-process against a temporary SQLite DB with an
// injectable test clock (NODE_ENV=test only; no HTTP clock endpoint).
// Admin credentials are generated per-run and passed via env vars only.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prg-eco-test-'));
process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.DATA_DIR = dataDir;
process.env.DATABASE_URL = '';
process.env.ADMIN_USERNAME = 'owner-test';
process.env.ADMIN_PASSWORD = 'test-' + crypto.randomBytes(12).toString('hex');
delete process.env.PAYMENT_WAVEPAY_NUMBER;
delete process.env.PAYMENT_WAVEPAY_NAME;
delete process.env.PAYMENT_KBZPAY_NUMBER;
delete process.env.PAYMENT_KBZPAY_NAME;

const { start, _test } = require('../server');

let BASE = '';
let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  passed++;
  console.log('ok -', msg);
}
async function req(method, p, body, token, extraHeaders) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(extraHeaders || {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { _text: text }; }
  return { status: res.status, data, text };
}
let phoneSeq = 10000000;
async function register(name) {
  phoneSeq += 1;
  const phone = '09' + String(phoneSeq);
  const r = await req('POST', '/api/register',
    { name, phone, password: 'secret1' });
  assert(r.status === 201, 'register ' + name);
  return { ...r.data, phone };
}
function findItem(items, sku) {
  const item = items.find((i) => i.sku === sku);
  assert(!!item, 'shop has item ' + sku);
  return item;
}

(async () => {
  const server = await start();
  BASE = 'http://127.0.0.1:' + server.address().port;
  // Fixed server time: 2027-01-02 00:00 UTC.
  let clock = Date.UTC(2027, 0, 2, 0, 0, 0);
  _test.setNow(clock);
  const advanceMin = (m) => { clock += m * 60 * 1000; _test.setNow(clock); };

  try {
    // ---------- content-version / economy manifest ----------
    const cv = await req('GET', '/api/content-version');
    assert(cv.data.economy.startingBalance === 1000, 'starting balance 1000 in manifest');
    assert(cv.data.economy.lockMinutes === 60, 'lock 60 minutes in manifest');
    assert(cv.data.economy.tutorialOnlyWhenLocked === true, 'tutorial-only rule in manifest');
    const tiers = cv.data.economy.tiers;
    assert(tiers.budget.reward === 120 && tiers.budget.compensation === 400, 'budget tier +120/-400');
    assert(tiers.midrange.reward === 300 && tiers.midrange.compensation === 1200, 'midrange tier +300/-1200');
    assert(tiers.flagship.reward === 800 && tiers.flagship.compensation === 3500, 'flagship tier +800/-3500');
    assert(tiers.foldable_premium.reward === 1500 && tiers.foldable_premium.compensation === 7000,
      'foldable/premium tier +1500/-7000');
    assert(tiers.data_critical_rare.reward === 2500 && tiers.data_critical_rare.compensation === 12000,
      'data-critical/rare tier +2500/-12000');
    assert(tiers.budget.models.includes('Orbit A12') &&
           tiers.flagship.models.includes('Titan X1') &&
           tiers.foldable_premium.models.includes('Orbit Fold Z'),
      'fictional tier catalog models');
    assert(cv.data.announcement === null, 'no announcement initially');
    assert(cv.data.contentPacks.some((p) => p.id === 'tutorial'), 'tutorial content pack listed');

    // ---------- admin not configured / lockout ----------
    const savedAdminPass = process.env.ADMIN_PASSWORD;
    delete process.env.ADMIN_PASSWORD;
    const notCfg = await req('POST', '/api/admin/login',
      { username: 'owner-test', password: 'whatever' });
    assert(notCfg.status === 503 && notCfg.data.code === 'ADMIN_NOT_CONFIGURED',
      'admin login disabled with clear message when env missing');
    process.env.ADMIN_PASSWORD = savedAdminPass;

    const noAdmin = await req('GET', '/api/admin/overview');
    assert(noAdmin.status === 401, 'admin API requires admin auth');

    for (let i = 1; i <= 4; i++) {
      const badLogin = await req('POST', '/api/admin/login',
        { username: 'owner-test', password: 'wrong-' + i });
      assert(badLogin.status === 401, 'admin wrong password rejected ' + i);
    }
    const fifth = await req('POST', '/api/admin/login',
      { username: 'owner-test', password: 'wrong-5' });
    assert(fifth.status === 429 && fifth.data.code === 'ADMIN_LOCKED_OUT',
      'admin login lockout after 5 failures');
    const correctDuringLockout = await req('POST', '/api/admin/login',
      { username: 'owner-test', password: savedAdminPass });
    assert(correctDuringLockout.status === 429, 'correct password still locked out');
    advanceMin(16);
    const adminLogin = await req('POST', '/api/admin/login',
      { username: 'owner-test', password: savedAdminPass });
    assert(adminLogin.status === 200 && adminLogin.data.token, 'admin login after lockout expiry');
    const admin = adminLogin.data.token;
    const adminMe = await req('GET', '/api/admin/me', null, admin);
    assert(adminMe.data.username === 'owner-test', 'admin me');

    const adminPage = await fetch(BASE + '/admin');
    const adminHtml = await adminPage.text();
    assert(adminPage.status === 200 && adminHtml.includes('Admin') &&
           adminHtml.includes('ကစားသမားများ'), 'admin dashboard page served (Burmese)');
    const gamePage = await (await fetch(BASE + '/')).text();
    assert(!gamePage.includes('href="/admin"') && !gamePage.includes("href='/admin'"),
      'player game does not link to /admin');

    // ---------- economy: rewards, damage, partial, replay, idempotency ----------
    const econ = await register('Economy User');
    assert(econ.goldCoins === 1000 && econ.tutorialOnly === false &&
           econ.lockedUntil === null && econ.lockRemainingSec === 0,
      'new account starts with 1000 Gold Coins, not locked');
    const et = econ.token;

    const playerTokenAdmin = await req('GET', '/api/admin/overview', null, et);
    assert(playerTokenAdmin.status === 401, 'player token cannot access admin API');

    const cheat = await req('PUT', '/api/progress',
      { coins: 99999, goldCoins: 99999, rep: 9 }, et);
    assert(cheat.data.progress.coins === 1000 && cheat.data.goldCoins === 1000,
      'client-sent coin balance is ignored (server-enforced)');

    const badTier = await req('POST', '/api/level-result',
      { level: 1, phoneTier: 'spaceship', outcome: 'success', stars: 3 }, et);
    assert(badTier.status === 400, 'invalid phoneTier rejected');
    const badOutcome = await req('POST', '/api/level-result',
      { level: 1, phoneTier: 'budget', outcome: 'exploded' }, et);
    assert(badOutcome.status === 400, 'invalid outcome rejected');
    const badSeverity = await req('POST', '/api/level-result',
      { level: 1, phoneTier: 'budget', outcome: 'damaged', severity: 'huge' }, et);
    assert(badSeverity.status === 400, 'invalid severity rejected');
    const noSeverity = await req('POST', '/api/level-result',
      { level: 1, phoneTier: 'budget', outcome: 'damaged' }, et);
    assert(noSeverity.status === 400, 'damaged without severity rejected');
    const skipLevel = await req('POST', '/api/level-result',
      { level: 5, phoneTier: 'budget', outcome: 'success', stars: 3 }, et);
    assert(skipLevel.status === 403 && skipLevel.data.code === 'LEVEL_NOT_UNLOCKED',
      'sequential level logic preserved');

    const win1 = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      score: 900, timeSec: 120, mistakes: 1, clientResultId: 'eco-win-1',
      coinDelta: 999999,
    }, et);
    assert(win1.data.coinDelta === 120 && win1.data.goldCoins === 1120 &&
           win1.data.rewardKind === 'full' && win1.data.progress.completed === 1,
      'first success pays full tier reward (client coin amount ignored)');
    const win1Retry = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      clientResultId: 'eco-win-1',
    }, et);
    assert(win1Retry.data.duplicate === true && win1Retry.data.goldCoins === 1120,
      'idempotent retry returns original, no double reward');
    const meAfterRetry = await req('GET', '/api/me', null, et);
    assert(meAfterRetry.data.goldCoins === 1120, 'balance unchanged after retry');

    const replay1 = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      clientResultId: 'eco-replay-1',
    }, et);
    assert(replay1.data.coinDelta === 12 && replay1.data.goldCoins === 1132 &&
           replay1.data.rewardKind === 'practice',
      'replay success pays 10% practice bonus');
    const replay2 = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      clientResultId: 'eco-replay-2',
    }, et);
    assert(replay2.data.coinDelta === 0 && replay2.data.goldCoins === 1132,
      'replay farming prevented: practice bonus once per day per level');

    const dmgMinor = await req('POST', '/api/level-result', {
      level: 2, phoneTier: 'budget', outcome: 'damaged', severity: 'minor',
      clientResultId: 'eco-dmg-1',
    }, et);
    assert(dmgMinor.data.compensationDue === 100 && dmgMinor.data.coinDelta === -100 &&
           dmgMinor.data.goldCoins === 1032 && dmgMinor.data.reputation === 4,
      'minor damage deducts 25% of tier compensation, reputation -1');
    const partial = await req('POST', '/api/level-result', {
      level: 2, phoneTier: 'midrange', outcome: 'partial', stars: 1,
      clientResultId: 'eco-partial-1',
    }, et);
    assert(partial.data.compensationDue === 180 && partial.data.goldCoins === 852 &&
           partial.data.progress.completed === 1,
      'partial success deducts 15% compensation and does not complete level');
    const failure = await req('POST', '/api/level-result', {
      level: 2, phoneTier: 'flagship', outcome: 'failure',
      clientResultId: 'eco-fail-1',
    }, et);
    assert(failure.data.coinDelta === 0 && failure.data.goldCoins === 852,
      'plain failure has no coin change');
    const win2 = await req('POST', '/api/level-result', {
      level: 2, phoneTier: 'midrange', outcome: 'success', stars: 2,
      clientResultId: 'eco-win-2',
    }, et);
    assert(win2.data.coinDelta === 300 && win2.data.goldCoins === 1152,
      'first success after damage/partial still pays full reward');

    // ---------- shop catalog ----------
    const shop = await req('GET', '/api/shop', null, et);
    assert(shop.data.items.length >= 236, 'shop catalog has 236 quality variants');
    const cats = new Set(shop.data.items.map((i) => i.category));
    for (const c of ['hand_tools', 'opening_heat', 'diagnostics',
                     'soldering_rework', 'cleaning_safety', 'spare_parts',
                     'software_calibration', 'consumables']) {
      assert(cats.has(c), 'shop category present: ' + c);
    }
    const screwBasic = findItem(shop.data.items, 'precision-screwdriver-set-basic');
    const screwStd = findItem(shop.data.items, 'precision-screwdriver-set-standard');
    const screwPro = findItem(shop.data.items, 'precision-screwdriver-set-professional');
    const screwMaster = findItem(shop.data.items, 'precision-screwdriver-set-master');
    assert(screwBasic.buyPrice === 150 && screwStd.buyPrice > screwBasic.buyPrice &&
           screwPro.buyPrice > screwStd.buyPrice &&
           screwMaster.buyPrice > screwPro.buyPrice,
      'tool quality variants have rising prices');
    assert(screwMaster.precision > screwBasic.precision &&
           screwMaster.successBonus > screwBasic.successBonus &&
           screwMaster.damageRiskReduction > screwBasic.damageRiskReduction &&
           screwMaster.durabilityMax > screwBasic.durabilityMax &&
           screwMaster.requiredLevel > screwBasic.requiredLevel,
      'higher quality = better precision/bonus/risk/durability/required level');
    const dispCopy = findItem(shop.data.items, 'display-screen-copy');
    const dispOem = findItem(shop.data.items, 'display-screen-oem');
    const dispGenuine = findItem(shop.data.items, 'display-screen-genuine');
    const dispMaster = findItem(shop.data.items, 'display-screen-master');
    assert(dispCopy.buyPrice === 400 && dispOem.buyPrice > dispCopy.buyPrice &&
           dispGenuine.buyPrice > dispOem.buyPrice &&
           dispMaster.buyPrice > dispGenuine.buyPrice,
      'part quality variants copy/oem/genuine/master priced apart');
    assert(shop.data.items.every((i) => {
      const ratio = i.sellPrice / i.buyPrice;
      return ratio >= 0.29 && ratio <= 0.61;
    }), 'all sell-back prices are 30-60% of buy price');
    const flashTool = findItem(shop.data.items, 'firmware-flash-tool-basic');
    assert(/lawful|owner-authorized/i.test(flashTool.description),
      'software items carry lawful-owner-use note');
    const filtered = await req('GET',
      '/api/shop?category=spare_parts&quality=genuine', null, et);
    assert(filtered.data.items.length > 0 &&
           filtered.data.items.every((i) => i.category === 'spare_parts' &&
             i.quality === 'genuine'),
      'player shop filter by category/quality');

    const requiredLevel = await req('POST', '/api/shop/buy',
      { itemId: screwMaster.id, quantity: 1 }, et);
    assert(requiredLevel.status === 400 &&
           requiredLevel.data.code === 'REQUIRED_LEVEL',
      'buy blocked below required level');

    const buyScrew = await req('POST', '/api/shop/buy', {
      itemId: screwBasic.id, quantity: 1, clientResultId: 'eco-buy-1',
    }, et);
    assert(buyScrew.data.coinDelta === -150 && buyScrew.data.goldCoins === 1002 &&
           buyScrew.data.owned === 1 && buyScrew.data.durabilityPercent === 100,
      'buy deducts coins, adds inventory at 100% durability');
    const buyRetry = await req('POST', '/api/shop/buy', {
      itemId: screwBasic.id, quantity: 1, clientResultId: 'eco-buy-1',
    }, et);
    assert(buyRetry.data.duplicate === true && buyRetry.data.goldCoins === 1002,
      'buy retry idempotent, no double charge');
    const shopAfterBuy = await req('GET', '/api/shop?category=hand_tools', null, et);
    assert(findItem(shopAfterBuy.data.items, 'precision-screwdriver-set-basic').stock ===
           screwBasic.stock - 1, 'stock decreases on buy');

    const useScrew = await req('POST', '/api/me/inventory/use',
      { itemIds: [screwBasic.id] }, et);
    assert(useScrew.data.usedItems[0].durabilityPercent === 93,
      'using a basic tool wears durability (100 -> 93)');
    const maintain = await req('POST', '/api/shop/maintain',
      { itemId: screwBasic.id, clientResultId: 'eco-maintain-1' }, et);
    assert(maintain.data.durabilityPercent === 100 &&
           maintain.data.coinDelta === -10 && maintain.data.goldCoins === 992,
      'maintain restores durability for coins (min cost 10)');
    const maintainFull = await req('POST', '/api/shop/maintain',
      { itemId: screwBasic.id }, et);
    assert(maintainFull.status === 400 &&
           maintainFull.data.code === 'ALREADY_FULL_DURABILITY',
      'maintain at 100% rejected without charge');

    // ---------- lockout: compensation above balance ----------
    const bigDamage = await req('POST', '/api/level-result', {
      level: 3, phoneTier: 'flagship', outcome: 'damaged', severity: 'severe',
      usedItemIds: [screwBasic.id], clientResultId: 'eco-big-damage',
    }, et);
    // 3500 compensation, -2% risk reduction from basic screwdriver = 3430.
    assert(bigDamage.data.compensationDue === 3430 &&
           bigDamage.data.compensationPaid === 992 &&
           bigDamage.data.unpaidCompensation === 2438 &&
           bigDamage.data.goldCoins === 0 && bigDamage.data.tutorialOnly === true &&
           bigDamage.data.lockRemainingSec > 3500 &&
           bigDamage.data.lockRemainingSec <= 3600,
      'unpaid compensation -> balance 0 + locked ~60 minutes (risk reduction applied)');
    assert(bigDamage.data.usedItems[0].durabilityPercent === 93,
      'used item wears during level-result');
    const bigRetry = await req('POST', '/api/level-result', {
      level: 3, phoneTier: 'flagship', outcome: 'damaged', severity: 'severe',
      clientResultId: 'eco-big-damage',
    }, et);
    assert(bigRetry.data.duplicate === true,
      'retry of locking result returns original, not 423');

    const lockedMe = await req('GET', '/api/me', null, et);
    assert(lockedMe.data.tutorialOnly === true && lockedMe.data.goldCoins === 0 &&
           lockedMe.data.lockRemainingSec > 0,
      'me allowed while locked, shows tutorialOnly + countdown');
    const lockedProgress = await req('PUT', '/api/progress',
      { stars: { 2: 3 } }, et);
    assert(lockedProgress.status === 423 && lockedProgress.data.tutorialOnly === true,
      'progress rejected 423 while locked');
    const lockedResult = await req('POST', '/api/level-result', {
      level: 3, phoneTier: 'budget', outcome: 'success', stars: 3,
      clientResultId: 'eco-while-locked',
    }, et);
    assert(lockedResult.status === 423, 'level-result rejected 423 while locked');
    const lockedBuy = await req('POST', '/api/shop/buy',
      { itemId: screwBasic.id }, et);
    assert(lockedBuy.status === 423, 'shop buy blocked while locked');
    const lockedSell = await req('POST', '/api/shop/sell',
      { itemId: screwBasic.id }, et);
    assert(lockedSell.status === 423, 'shop sell blocked while locked');
    const lockedMaintain = await req('POST', '/api/shop/maintain',
      { itemId: screwBasic.id }, et);
    assert(lockedMaintain.status === 423, 'maintain blocked while locked');
    const lockedUse = await req('POST', '/api/me/inventory/use',
      { itemIds: [screwBasic.id] }, et);
    assert(lockedUse.status === 423, 'inventory use blocked while locked (tutorial practice is free)');
    const tutorial = await req('GET', '/api/tutorial', null, et);
    assert(tutorial.status === 200 && tutorial.data.tutorialOnly === true &&
           tutorial.data.practiceAffectsProgress === false &&
           tutorial.data.practiceAffectsCoins === false,
      'tutorial allowed while locked, practice affects nothing');
    const cvLocked = await req('GET', '/api/content-version');
    assert(cvLocked.status === 200 && cvLocked.data.economy.lockMinutes === 60,
      'content-version allowed while locked');
    const exportLocked = await req('GET', '/api/me/export', null, et);
    assert(exportLocked.status === 200 &&
           exportLocked.data.coinTransactions.length >= 8 &&
           exportLocked.data.inventory.length === 1,
      'export allowed while locked with coin history + inventory');
    const txList = await req('GET', '/api/me/coin-transactions', null, et);
    assert(txList.data.transactions.some((t) => t.type === 'shop_buy') &&
           txList.data.transactions.some((t) => t.type === 'compensation'),
      'coin transaction history records shop + compensation');

    const lb = await req('GET', '/api/leaderboard', null, et);
    const lbJson = JSON.stringify(lb.data);
    assert(!lbJson.includes('goldCoins') && !lbJson.includes('"coins"') &&
           !lbJson.includes(econ.phone) && !lbJson.includes('phone'),
      'leaderboard exposes no coins or phone');

    // ---------- Second Chance ----------
    advanceMin(61);
    const comeback = await req('GET', '/api/me', null, et);
    assert(comeback.data.secondChanceGranted === 200 &&
           comeback.data.goldCoins === 200 && comeback.data.tutorialOnly === false,
      'second chance +200 on first me after lock expiry');
    const comebackAgain = await req('GET', '/api/me', null, et);
    assert(comebackAgain.data.secondChanceGranted === 0 &&
           comebackAgain.data.goldCoins === 200,
      'second chance not repeated by refreshing');

    const secondLock = await req('POST', '/api/level-result', {
      level: 3, phoneTier: 'flagship', outcome: 'damaged', severity: 'severe',
      clientResultId: 'eco-second-lock',
    }, et);
    assert(secondLock.data.tutorialOnly === true && secondLock.data.goldCoins === 0,
      'second unpaid compensation locks again');
    advanceMin(61);
    const noSecondGrant = await req('GET', '/api/me', null, et);
    assert(noSecondGrant.data.secondChanceGranted === 0 &&
           noSecondGrant.data.goldCoins === 0 &&
           noSecondGrant.data.tutorialOnly === false,
      'second chance at most once per UTC day');
    const recover = await req('POST', '/api/level-result', {
      level: 3, phoneTier: 'budget', outcome: 'success', stars: 1,
      clientResultId: 'eco-recover',
    }, et);
    assert(recover.data.coinDelta === 120 && recover.data.goldCoins === 120,
      'player can recover by completing a budget level');

    // ---------- exact-zero rule + second chance via level-result ----------
    const zero = await register('Zero User');
    const zt = zero.token;
    const z1 = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'midrange', outcome: 'damaged', severity: 'moderate',
      clientResultId: 'zero-1',
    }, zt);
    assert(z1.data.compensationDue === 600 && z1.data.goldCoins === 400,
      'moderate damage deducts 50% of tier compensation');
    const z2 = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'damaged', severity: 'severe',
      clientResultId: 'zero-2',
    }, zt);
    assert(z2.data.goldCoins === 0 && z2.data.tutorialOnly === false &&
           z2.data.lockedUntil === null,
      'paying in full down to exactly 0 does NOT lock');
    const z3 = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'damaged', severity: 'minor',
      clientResultId: 'zero-3',
    }, zt);
    assert(z3.data.goldCoins === 0 && z3.data.tutorialOnly === true,
      'later unpaid compensation at 0 locks the account');
    advanceMin(61);
    const zWin = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 2,
      clientResultId: 'zero-win',
    }, zt);
    assert(zWin.data.secondChanceGranted === 200 &&
           zWin.data.coinDelta === 120 && zWin.data.goldCoins === 320,
      'second chance granted on first level-result after expiry');

    // ---------- shop: sell scaling, broken, consumables, stock/balance ----------
    const shopper = await register('Shop User');
    const st = shopper.token;
    const shopList = (await req('GET', '/api/shop', null, st)).data.items;
    const simTool = findItem(shopList, 'sim-ejector-tool-basic');
    const tape = findItem(shopList, 'adhesive-tape-basic');
    const screw2 = findItem(shopList, 'precision-screwdriver-set-basic');

    const buyScrew2 = await req('POST', '/api/shop/buy',
      { itemId: screw2.id, clientResultId: 'shop-buy-screw' }, st);
    assert(buyScrew2.data.goldCoins === 850, 'shopper buys screwdriver');
    await req('POST', '/api/me/inventory/use', { itemIds: [screw2.id] }, st);
    await req('POST', '/api/me/inventory/use', { itemIds: [screw2.id] }, st);
    const invWorn = await req('GET', '/api/me/inventory', null, st);
    const wornRow = invWorn.data.inventory.find((i) => i.itemId === screw2.id);
    assert(wornRow.durabilityPercent === 86 && wornRow.currentSellPrice === 47,
      'inventory shows durability and durability-scaled sell price');
    const sellWorn = await req('POST', '/api/shop/sell',
      { itemId: screw2.id, clientResultId: 'shop-sell-screw' }, st);
    assert(sellWorn.data.unitPrice === 47 && sellWorn.data.goldCoins === 897 &&
           sellWorn.data.owned === 0,
      'sell-back scales with durability (55 at 100% -> 47 at 86%)');
    const sellNotOwned = await req('POST', '/api/shop/sell',
      { itemId: screw2.id }, st);
    assert(sellNotOwned.status === 400 && sellNotOwned.data.code === 'NOT_OWNED',
      'selling unowned item rejected');

    const buySim = await req('POST', '/api/shop/buy',
      { itemId: simTool.id, clientResultId: 'shop-buy-sim' }, st);
    assert(buySim.data.goldCoins === 867, 'buy SIM ejector');
    for (let i = 0; i < 15; i++) {
      await req('POST', '/api/me/inventory/use', { itemIds: [simTool.id] }, st);
    }
    const invBroken = await req('GET', '/api/me/inventory', null, st);
    const brokenRow = invBroken.data.inventory.find((i) => i.itemId === simTool.id);
    assert(brokenRow.durabilityPercent === 0 && brokenRow.broken === true,
      'item breaks at 0% durability after repeated use');
    const useBroken = await req('POST', '/api/me/inventory/use',
      { itemIds: [simTool.id] }, st);
    assert(useBroken.status === 400 && useBroken.data.code === 'ITEM_BROKEN',
      'broken item use rejected');
    const levelBroken = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      usedItemIds: [simTool.id], clientResultId: 'shop-broken-level',
    }, st);
    assert(levelBroken.status === 400 && levelBroken.data.code === 'ITEM_BROKEN',
      'broken item in level-result rejected, no progress change');
    const maintainBroken = await req('POST', '/api/shop/maintain',
      { itemId: simTool.id, clientResultId: 'shop-maintain-sim' }, st);
    assert(maintainBroken.data.durabilityPercent === 100 &&
           maintainBroken.data.coinDelta === -10,
      'broken item can be maintained back to 100%');
    const useFixed = await req('POST', '/api/me/inventory/use',
      { itemIds: [simTool.id] }, st);
    assert(useFixed.status === 200, 'maintained item usable again');

    const shopperWin = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      clientResultId: 'shop-win-1',
    }, st);
    assert(shopperWin.data.progress.unlocked === 2, 'shopper unlocks level 2');
    const buyTape = await req('POST', '/api/shop/buy',
      { itemId: tape.id, quantity: 2, clientResultId: 'shop-buy-tape' }, st);
    assert(buyTape.data.owned === 2, 'buy consumable x2');
    const useTape = await req('POST', '/api/me/inventory/use',
      { itemIds: [tape.id] }, st);
    assert(useTape.data.usedItems[0].quantity === 1,
      'consumable is consumed on use (quantity -1)');

    // Insufficient balance + stock via an admin-created limited item.
    const limited = await req('POST', '/api/admin/shop/items', {
      name: 'Limited Test Tool', category: 'hand_tools', quality: 'standard',
      buyPrice: 100000, sellPrice: 40000, stock: 1, requiredLevel: 1,
      durabilityMax: 100, precision: 60, successBonus: 5,
      damageRiskReduction: 5, timeReduction: 5, description: 'test item',
    }, admin);
    assert(limited.status === 201, 'admin creates shop item variant');
    const tooExpensive = await req('POST', '/api/shop/buy',
      { itemId: limited.data.item.id }, st);
    assert(tooExpensive.status === 400 &&
           tooExpensive.data.code === 'INSUFFICIENT_COINS',
      'buy with insufficient balance rejected');
    const cheapLimited = await req('PUT',
      '/api/admin/shop/items/' + limited.data.item.id,
      { buyPrice: 10, sellPrice: 4 }, admin);
    assert(cheapLimited.data.item.buyPrice === 10, 'admin edits item price');
    const buyLimited = await req('POST', '/api/shop/buy',
      { itemId: limited.data.item.id, clientResultId: 'shop-buy-limited' }, st);
    assert(buyLimited.status === 200 && buyLimited.data.item.stock === 0,
      'buy last stock unit');
    const outOfStock = await req('POST', '/api/shop/buy',
      { itemId: limited.data.item.id, clientResultId: 'shop-buy-limited-2' }, st);
    assert(outOfStock.status === 400 && outOfStock.data.code === 'OUT_OF_STOCK',
      'buy out-of-stock item rejected');

    // ---------- admin: overview, players, adjust, lock/disable/reset ----------
    const overview = await req('GET', '/api/admin/overview', null, admin);
    assert(overview.data.overview.players >= 3 &&
           overview.data.overview.totalCoins > 0 &&
           overview.data.overview.shopSales.count >= 4 &&
           overview.data.overview.shopItems >= 236,
      'admin overview counts players/coins/sales/items');

    const players = await req('GET', '/api/admin/players?q=Shop', null, admin);
    const shopperRow = players.data.players.find((p) => p.name === 'Shop User');
    assert(!!shopperRow && shopperRow.phoneMasked.includes('***') &&
           !JSON.stringify(players.data).includes(shopper.phone),
      'admin player list masks phone numbers');
    const detail = await req('GET',
      '/api/admin/players/' + shopperRow.id, null, admin);
    assert(detail.data.coinTransactions.length >= 4 &&
           detail.data.inventory.length >= 2 &&
           !JSON.stringify(detail.data).includes('pass_hash'),
      'admin player detail has transactions + inventory, no password material');
    const reveal = await req('POST',
      '/api/admin/players/' + shopperRow.id + '/reveal-phone', {}, admin);
    assert(reveal.data.phone === shopper.phone, 'admin can reveal phone (audited)');

    const adjustNoReason = await req('POST',
      '/api/admin/players/' + shopperRow.id + '/adjust-coins',
      { amount: 500 }, admin);
    assert(adjustNoReason.status === 400, 'coin adjust requires a reason');
    const balanceBeforeAdjust = detail.data.player.goldCoins;
    const adjust = await req('POST',
      '/api/admin/players/' + shopperRow.id + '/adjust-coins',
      { amount: 500, reason: 'test bonus' }, admin);
    assert(adjust.data.goldCoins === balanceBeforeAdjust + 500,
      'admin adjusts coins with reason');
    const adjustTooMuch = await req('POST',
      '/api/admin/players/' + shopperRow.id + '/adjust-coins',
      { amount: -999999, reason: 'test' }, admin);
    assert(adjustTooMuch.status === 400, 'admin cannot deduct below zero');

    const adminLock = await req('POST',
      '/api/admin/players/' + shopperRow.id + '/lock',
      { minutes: 60, reason: 'test' }, admin);
    assert(adminLock.data.player.tutorialOnly === true, 'admin locks player');
    const shopperLockedMe = await req('GET', '/api/me', null, st);
    assert(shopperLockedMe.data.tutorialOnly === true,
      'admin-locked player is tutorial-only');
    const adminUnlock = await req('POST',
      '/api/admin/players/' + shopperRow.id + '/unlock', {}, admin);
    assert(adminUnlock.data.player.tutorialOnly === false, 'admin unlocks player');

    const disable = await req('POST',
      '/api/admin/players/' + shopperRow.id + '/disable', {}, admin);
    assert(disable.data.player.disabled === true, 'admin disables player');
    const disabledMe = await req('GET', '/api/me', null, st);
    assert(disabledMe.status === 401, 'disabled player session no longer works');
    const disabledLogin = await req('POST', '/api/login',
      { phone: shopper.phone, password: 'secret1' });
    assert(disabledLogin.status === 403 &&
           disabledLogin.data.code === 'ACCOUNT_DISABLED',
      'disabled player cannot login');
    await req('POST', '/api/admin/players/' + shopperRow.id + '/enable', {}, admin);
    const relogin = await req('POST', '/api/login',
      { phone: shopper.phone, password: 'secret1' });
    assert(relogin.status === 200, 're-enabled player can login again');
    const st2 = relogin.data.token;

    // Progress + reset (coins kept, first-success history kept).
    // Shopper already completed level 1; complete level 2 for real.
    await req('POST', '/api/level-result', {
      level: 2, phoneTier: 'budget', outcome: 'success', stars: 3,
      timeSec: 120, clientResultId: 'shop-win-2',
    }, st2);
    const resetNoConfirm = await req('POST',
      '/api/admin/players/' + shopperRow.id + '/reset-progress', {}, admin);
    assert(resetNoConfirm.status === 400, 'reset progress requires confirm');
    const coinsBeforeReset = (await req('GET', '/api/me', null, st2)).data.goldCoins;
    const reset = await req('POST',
      '/api/admin/players/' + shopperRow.id + '/reset-progress',
      { confirm: true }, admin);
    assert(reset.data.player.completed === 0 &&
           reset.data.player.goldCoins === coinsBeforeReset,
      'admin resets progress, coins kept');

    // ---------- admin shop CRUD / bulk / sales / low stock ----------
    const adminItems = await req('GET',
      '/api/admin/shop/items?category=diagnostics&quality=master', null, admin);
    assert(adminItems.data.items.length > 0 &&
           adminItems.data.items.every((i) => i.category === 'diagnostics' &&
             i.quality === 'master'),
      'admin shop filter by category/quality');
    const lowStock = await req('GET', '/api/admin/shop/items?lowStock=1', null, admin);
    assert(lowStock.data.items.every((i) => i.stock <= 10) &&
           lowStock.data.items.some((i) => i.id === limited.data.item.id),
      'admin low-stock view');

    const bulkItem = await req('POST', '/api/admin/shop/items', {
      name: 'Bulk Test Item', category: 'cleaning_safety', quality: 'industrial',
      buyPrice: 1000, sellPrice: 400, stock: 5, requiredLevel: 1,
    }, admin);
    const bulk = await req('POST', '/api/admin/shop/bulk-price',
      { quality: 'industrial', percent: 10 }, admin);
    assert(bulk.data.changed === 1, 'bulk price adjustment by quality');
    const bulkCheck = await req('GET',
      '/api/admin/shop/items?q=Bulk%20Test', null, admin);
    assert(bulkCheck.data.items[0].buyPrice === 1100 &&
           bulkCheck.data.items[0].sellPrice === 440,
      'bulk price +10% applied to buy and sell');
    const deleteBulk = await req('POST',
      '/api/admin/shop/items/' + bulkItem.data.item.id + '/delete', {}, admin);
    assert(deleteBulk.data.deleted === true, 'admin deletes unused item');
    const deleteOwned = await req('POST',
      '/api/admin/shop/items/' + limited.data.item.id + '/delete', {}, admin);
    assert(deleteOwned.data.deleted === false &&
           deleteOwned.data.deactivated === true,
      'owned/referenced item is deactivated, not deleted');

    const sales = await req('GET', '/api/admin/shop/sales?limit=50', null, admin);
    assert(sales.data.sales.some((s) => s.action === 'buy') &&
           sales.data.sales.some((s) => s.action === 'sell') &&
           sales.data.sales.some((s) => s.action === 'maintain'),
      'admin sales history shows buy/sell/maintain');

    // ---------- admin economy config affects new accounts/results ----------
    const ecoChange = await req('PUT', '/api/admin/economy', {
      startingCoins: 1500, lockMinutes: 45,
      tiers: { budget: { reward: 200, compensation: 400 } },
    }, admin);
    assert(ecoChange.data.economy.startingCoins === 1500 &&
           ecoChange.data.economy.tiers.budget.reward === 200 &&
           ecoChange.data.economy.tiers.flagship.reward === 800,
      'admin edits economy config (partial update keeps other tiers)');
    const newRich = await register('Config User');
    assert(newRich.goldCoins === 1500, 'new starting balance applies to new accounts');
    const configWin = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      clientResultId: 'config-win',
    }, newRich.token);
    assert(configWin.data.coinDelta === 200 && configWin.data.goldCoins === 1700,
      'new tier reward applies to level results');
    const configLock = await req('POST', '/api/level-result', {
      level: 2, phoneTier: 'data_critical_rare', outcome: 'damaged',
      severity: 'severe', clientResultId: 'config-lock',
    }, newRich.token);
    // Owner rule 2027-01-02: penalty lock is always at least 1 hour,
    // even if economy config says 45 minutes.
    assert(configLock.data.tutorialOnly === true &&
           configLock.data.lockRemainingSec > 3500 &&
           configLock.data.lockRemainingSec <= 3600,
      'penalty lock floor is 60 minutes despite config 45');
    const ecoRestore = await req('PUT', '/api/admin/economy', {
      startingCoins: 1000, lockMinutes: 60,
      tiers: { budget: { reward: 120, compensation: 400 } },
    }, admin);
    assert(ecoRestore.data.economy.startingCoins === 1000, 'economy config restored');

    // ---------- announcements ----------
    const ann = await req('POST', '/api/admin/announcements',
      { message: 'ဂိမ်းအသစ် မကြာမီ လာမည်။', active: true }, admin);
    assert(ann.status === 201, 'admin creates announcement');
    const cvAnn = await req('GET', '/api/content-version');
    assert(cvAnn.data.announcement &&
           cvAnn.data.announcement.message.includes('မကြာမီ'),
      'active announcement shown via content-version');
    await req('POST', '/api/admin/announcements/' + ann.data.announcement.id,
      { active: false }, admin);
    const cvAnnOff = await req('GET', '/api/content-version');
    assert(cvAnnOff.data.announcement === null,
      'deactivated announcement hidden from content-version');
    await req('POST',
      '/api/admin/announcements/' + ann.data.announcement.id + '/delete',
      {}, admin);

    // ---------- certificates: list / revoke / restore ----------
    const certUser = await register('Cert User');
    advanceMin(2); // stay under per-minute rate limits for 100 results
    for (let lvl = 1; lvl <= 100; lvl++) {
      const r = await req('POST', '/api/level-result', {
        level: lvl, phoneTier: 'budget', outcome: 'success', stars: 3,
        timeSec: 120, clientResultId: 'cert-win-' + lvl,
      }, certUser.token);
      if (r.status !== 200) throw new Error('cert level ' + lvl + ' failed');
    }
    const cert = await req('GET', '/api/certificate', null, certUser.token);
    assert(cert.status === 200 && cert.data.certificate.verificationCode,
      'certificate issued');
    const code = cert.data.certificate.verificationCode;
    const certList = await req('GET', '/api/admin/certificates', null, admin);
    const certRow = certList.data.certificates.find(
      (c) => c.verificationCode === code);
    assert(!!certRow && certRow.phoneMasked.includes('***'),
      'admin certificate list with masked phone');
    const verifyBefore = await req('GET', '/api/certificate/verify/' + code);
    assert(verifyBefore.data.valid === true, 'certificate verifies before revoke');
    await req('POST',
      '/api/admin/certificates/' + certRow.playerId + '/revoke', {}, admin);
    const verifyRevoked = await req('GET', '/api/certificate/verify/' + code);
    assert(verifyRevoked.status === 404 && verifyRevoked.data.revoked === true,
      'revoked certificate fails public verification');
    await req('POST',
      '/api/admin/certificates/' + certRow.playerId + '/restore', {}, admin);
    const verifyRestored = await req('GET', '/api/certificate/verify/' + code);
    assert(verifyRestored.data.valid === true, 'restored certificate verifies again');

    // ---------- audit log ----------
    const audit = await req('GET', '/api/admin/audit?limit=200', null, admin);
    const actions = new Set(audit.data.audit.map((a) => a.action));
    for (const action of ['admin_login', 'admin_login_failed', 'phone_reveal',
                          'adjust_coins', 'lock_player', 'unlock_player',
                          'disable_player', 'enable_player', 'reset_progress',
                          'shop_item_create', 'shop_item_update',
                          'shop_bulk_price', 'economy_update',
                          'announcement_create', 'certificate_revoke']) {
      assert(actions.has(action), 'audit log contains ' + action);
    }

    // ================= Coin purchases (real-money top-up) =================
    const adminToken = admin;
    const eq = (a, b, m) => assert(a === b, m + ' (got ' + a + ', want ' + b + ')');
    const ok = (c, m) => assert(!!c, m);
    const me = async (t) => {
      const d = (await req('GET', '/api/me', null, t)).data;
      return { ...d, ...(d.player || {}) };
    };
    const registerPlayer = register;
    const nextPhone = () => { phoneSeq += 1; return '09' + String(phoneSeq); };
    advanceMin(2);
    function slipPng(label) {
      const buf = Buffer.alloc(300, 7);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf);
      buf.write(label, 50);
      return buf.toString('base64');
    }
    let r = await req('GET', '/api/coin-packages');
    eq(r.status, 200, 'coin packages public');
    eq(r.data.packages.length, 5, 'five seeded coin packages');
    eq(r.data.packages.map((x) => x.coins + '=' + x.priceMMK).join(','),
      '500=2500,1000=5000,2500=11000,5000=20000,12000=45000',
      'seeded package prices');
    ok(r.data.terms && r.data.terms.cashOut === false, 'coin terms no cash-out');
    ok(!JSON.stringify(r.data).includes('09123456789'),
      'no payment number in public packages');
    const pkg1000 = r.data.packages.find((x) => x.coins === 1000);

    const buyer = await registerPlayer('Coin Buyer');
    r = await req('POST', '/api/coin-orders', { packageId: pkg1000.id }, buyer.token);
    eq(r.status, 503, 'order blocked before payment accounts configured');
    eq(r.data.code, 'PAYMENT_NOT_CONFIGURED', 'payment not configured code');

    r = await req('PUT', '/api/admin/payment-accounts', {
      wavepay: { number: '09123456789', name: 'Test Owner' },
      kbzpay: { number: '09987654321', name: 'Test Owner' },
    }, adminToken);
    eq(r.status, 200, 'admin sets payment accounts');
    eq(r.data.paymentAccounts.wavepay.number, '09123456789',
      'admin sees full payment number');

    r = await req('GET', '/api/coin-packages', null, buyer.token);
    ok(!JSON.stringify(r.data).includes('09123456789'),
      'payment hidden from authenticated package list before order');
    r = await req('GET', '/api/content-version');
    ok(!JSON.stringify(r.data).includes('09123456789'),
      'payment hidden from content-version');
    eq(r.data.orientation, 'landscape', 'content-version landscape');
    ok(r.data.trade && r.data.trade.feePercent === 2, 'trade fee in content');

    r = await req('POST', '/api/coin-orders', { packageId: pkg1000.id }, buyer.token);
    eq(r.status, 201, 'coin order created');
    const order1 = r.data.order;
    ok(/^COIN-/.test(order1.orderCode), 'order code format');
    eq(order1.amountMMK, 5000, 'order amount');
    eq(r.data.order.paymentAccounts.wavepay.number, '09123456789',
      'payment shown to order creator');
    eq((await me(buyer.token)).goldCoins, 1000, 'coins not credited on order');

    r = await req('POST', '/api/coin-orders/' + order1.id + '/submit', {
      paymentMethod: 'wavepay', transactionId: 'TXN-ABC-123',
      senderPhone: '09111111111',
      slipImageBase64: Buffer.alloc(300, 1).toString('base64'),
    }, buyer.token);
    eq(r.status, 400, 'invalid slip magic bytes rejected');
    eq(r.data.code, 'SLIP_TYPE_INVALID', 'slip type code');

    r = await req('POST', '/api/coin-orders/' + order1.id + '/submit', {
      paymentMethod: 'wavepay', transactionId: 'TXN-ABC-123',
      senderPhone: '09111111111', slipImageBase64: slipPng('order-one'),
      slipMime: 'image/png',
    }, buyer.token);
    eq(r.status, 200, 'valid slip submitted');
    eq(r.data.order.status, 'submitted', 'order submitted status');
    eq((await me(buyer.token)).goldCoins, 1000,
      'coins not credited before approval');

    r = await req('POST', '/api/coin-orders', { packageId: pkg1000.id }, buyer.token);
    const orderDupTxn = r.data.order;
    r = await req('POST', '/api/coin-orders/' + orderDupTxn.id + '/submit', {
      paymentMethod: 'kbzpay', transactionId: 'TXN-ABC-123',
      senderPhone: '09111111111', slipImageBase64: slipPng('other-slip'),
    }, buyer.token);
    eq(r.status, 409, 'duplicate transaction id rejected');
    r = await req('POST', '/api/coin-orders/' + orderDupTxn.id + '/submit', {
      paymentMethod: 'kbzpay', transactionId: 'TXN-DIFFERENT-9',
      senderPhone: '09111111111', slipImageBase64: slipPng('order-one'),
    }, buyer.token);
    eq(r.status, 409, 'duplicate slip rejected');

    r = await req('GET', '/api/admin/coin-orders?status=submitted', null, adminToken);
    ok(r.data.orders.some((o) => o.id === order1.id), 'admin queue shows order');
    r = await req('GET', '/api/admin/coin-orders/' + order1.id + '/slip',
      null, buyer.token);
    eq(r.status, 401, 'player token cannot view slip');
    const slipRes = await fetch(BASE + '/api/admin/coin-orders/' + order1.id + '/slip',
      { headers: { Authorization: 'Bearer ' + adminToken } });
    eq(slipRes.status, 200, 'admin views slip');
    ok((slipRes.headers.get('content-type') || '').includes('image/png'),
      'slip content type png');
    ok((await slipRes.arrayBuffer()).byteLength >= 300, 'slip bytes returned');

    r = await req('POST', '/api/admin/coin-orders/' + order1.id + '/approve',
      {}, adminToken);
    eq(r.status, 200, 'admin approves order');
    eq((await me(buyer.token)).goldCoins, 2000, 'approve credits 1000 coins');
    r = await req('POST', '/api/admin/coin-orders/' + order1.id + '/approve',
      {}, adminToken);
    eq(r.data.alreadyApproved, true, 'double approve idempotent flag');
    eq((await me(buyer.token)).goldCoins, 2000, 'double approve no double credit');

    r = await req('GET', '/api/admin/coin-orders/report', null, adminToken);
    eq(r.data.report.todayMMK, 5000, 'sales report today');
    eq(r.data.report.monthMMK, 5000, 'sales report month');
    eq(r.data.report.totalMMK, 5000, 'sales report total');
    ok(r.data.report.packagesSold.some(
      (x) => x.packageId === pkg1000.id && x.count === 1), 'packages sold count');

    r = await req('POST', '/api/coin-orders/' + orderDupTxn.id + '/submit', {
      paymentMethod: 'wavepay', transactionId: 'TXN-REJECT-1',
      senderPhone: '09111111111', slipImageBase64: slipPng('reject-me'),
    }, buyer.token);
    eq(r.status, 200, 'second order submitted for reject test');
    r = await req('POST', '/api/admin/coin-orders/' + orderDupTxn.id + '/reject',
      {}, adminToken);
    eq(r.status, 400, 'reject requires reason');
    r = await req('POST', '/api/admin/coin-orders/' + orderDupTxn.id + '/reject',
      { reason: 'slip unclear' }, adminToken);
    eq(r.status, 200, 'admin rejects with reason');
    eq((await me(buyer.token)).goldCoins, 2000, 'reject does not credit');

    r = await req('POST', '/api/admin/coin-orders/' + order1.id + '/refund',
      { reason: 'payment reversed' }, adminToken);
    eq(r.status, 200, 'admin refunds order');
    eq((await me(buyer.token)).goldCoins, 1000, 'refund revokes coins');
    r = await req('POST', '/api/admin/coin-orders/' + order1.id + '/refund',
      { reason: 'again' }, adminToken);
    eq(r.data.alreadyRefunded, true, 'double refund idempotent');
    eq((await me(buyer.token)).goldCoins, 1000, 'double refund no double deduct');
    r = await req('GET', '/api/admin/coin-orders/report', null, adminToken);
    eq(r.data.report.refundedMMK, 5000, 'report refunded total');
    eq(r.data.report.netMMK, 0, 'report net after refund');

    r = await req('POST', '/api/admin/coin-packages', {
      coins: 300, priceMMK: 1500, bonusCoins: 50, active: true,
    }, adminToken);
    eq(r.status, 201, 'admin creates package');
    const customPkg = r.data.package;
    eq(customPkg.totalCoins, 350, 'package total includes bonus');
    r = await req('PUT', '/api/admin/coin-packages/' + customPkg.id,
      { priceMMK: 1400 }, adminToken);
    eq(r.data.package.priceMMK, 1400, 'admin edits package price');
    r = await req('DELETE', '/api/admin/coin-packages/' + customPkg.id,
      null, adminToken);
    eq(r.status, 200, 'admin deletes unused package');

    // ================= Anti-MOD/HACK security =================
    advanceMin(2);
    r = await req('POST', '/api/register', {
      name: 'Device User', phone: nextPhone(), password: 'secret1',
      deviceId: 'device-aaa',
    });
    eq(r.status, 201, 'register with deviceId');
    const deviceToken = r.data.token;
    r = await req('GET', '/api/me', null, deviceToken,
      { 'X-Device-Id': 'device-bbb' });
    eq(r.status, 401, 'wrong device rejected');
    r = await req('GET', '/api/me', null, deviceToken,
      { 'X-Device-Id': 'device-aaa' });
    eq(r.status, 200, 'correct device accepted');
    r = await req('POST', '/api/session/rotate', {}, deviceToken,
      { 'X-Device-Id': 'device-aaa' });
    eq(r.status, 200, 'session rotate works');
    const rotatedToken = r.data.token;
    r = await req('GET', '/api/me', null, deviceToken,
      { 'X-Device-Id': 'device-aaa' });
    eq(r.status, 401, 'old token invalid after rotation');
    r = await req('GET', '/api/me', null, rotatedToken,
      { 'X-Device-Id': 'device-aaa' });
    eq(r.status, 200, 'rotated token works');
    r = await req('PUT', '/api/progress', {
      unlocked: 50, goldCoins: 999999, coins: 999999,
      stars: { 1: 3, 2: 3 }, completed: { 1: true },
    }, rotatedToken, { 'X-Device-Id': 'device-aaa' });
    eq(r.data.goldCoins, 1000, 'client balance ignored');
    r = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      score: 900, timeSec: 1, mistakes: 0,
    }, rotatedToken, { 'X-Device-Id': 'device-aaa' });
    eq(r.status, 400, 'impossible speed rejected');
    eq(r.data.code, 'IMPLAUSIBLE_RESULT', 'implausible result code');
    r = await req('GET', '/api/admin/anomalies', null, adminToken);
    ok(r.data.anomalies.some((a) => a.type === 'impossible_speed'),
      'impossible speed anomaly flagged');
    ok(r.data.anomalies.some((a) => a.type === 'duplicate_transaction_id'),
      'duplicate transaction anomaly flagged');
    ok(r.data.anomalies.some((a) => a.type === 'duplicate_slip'),
      'duplicate slip anomaly flagged');
    const speedFlag = r.data.anomalies.find((a) => a.type === 'impossible_speed');
    r = await req('POST', '/api/admin/anomalies/' + speedFlag.id + '/resolve',
      {}, adminToken);
    eq(r.status, 200, 'admin resolves anomaly');

    const lockPhone = nextPhone();
    await req('POST', '/api/register', {
      name: 'Login Lock', phone: lockPhone, password: 'secret1',
    });
    for (let i = 0; i < 5; i++) {
      await req('POST', '/api/login', { phone: lockPhone, password: 'wrong-pass' });
    }
    r = await req('POST', '/api/login', { phone: lockPhone, password: 'secret1' });
    eq(r.status, 429, 'player login lockout after 5 failures');
    advanceMin(16);
    r = await req('POST', '/api/login', { phone: lockPhone, password: 'secret1' });
    eq(r.status, 200, 'login works after lockout expires');

    const bad = await registerPlayer('Bad Actor');
    const badId = (await me(bad.token)).id;
    r = await req('POST', '/api/admin/players/' + badId + '/suspend',
      {}, adminToken);
    eq(r.status, 400, 'suspend requires reason');
    r = await req('POST', '/api/admin/players/' + badId + '/suspend',
      { reason: 'cheating' }, adminToken);
    eq(r.status, 200, 'admin suspends player');
    r = await req('GET', '/api/me', null, bad.token);
    eq(r.status, 401, 'suspended session blocked');
    r = await req('POST', '/api/login',
      { phone: bad.phone, password: 'secret1' });
    eq(r.status, 403, 'suspended login blocked');
    eq(r.data.code, 'ACCOUNT_SUSPENDED', 'suspended code');
    r = await req('POST', '/api/admin/players/' + badId + '/unban', {}, adminToken);
    eq(r.status, 200, 'admin unbans player');
    r = await req('POST', '/api/login',
      { phone: bad.phone, password: 'secret1' });
    eq(r.status, 200, 'unbanned login works');

    // ================= Player-to-player Trade =================
    advanceMin(2);
    const traderA = await registerPlayer('Trader A');
    const traderB = await registerPlayer('Trader B');
    const aId = (await me(traderA.token)).id;
    const bId = (await me(traderB.token)).id;
    for (const t of [traderA, traderB]) {
      r = await req('POST', '/api/level-result', {
        level: 1, phoneTier: 'budget', outcome: 'success', stars: 2,
        score: 800, timeSec: 60, mistakes: 1,
      }, t.token);
      eq(r.status, 200, 'trader completes level 1');
    }
    const shopAll = (await req('GET', '/api/shop', null, traderA.token)).data.items;
    const screw = findItem(shopAll, 'precision-screwdriver-set-basic');
    const tweezer = findItem(shopAll, 'tweezers-basic');
    const multi = findItem(shopAll, 'pry-tool-spudger-set-basic');
    await req('POST', '/api/shop/buy', { itemId: screw.id, quantity: 1 }, traderA.token);
    await req('POST', '/api/shop/buy', { itemId: tweezer.id, quantity: 1 }, traderB.token);
    eq((await me(traderA.token)).goldCoins, 970, 'trader A balance after buy');
    eq((await me(traderB.token)).goldCoins, 1040, 'trader B balance after buy');

    r = await req('POST', '/api/trade/listings', {
      itemId: screw.id, quantity: 1, askingCoins: 500,
      wantedDescription: 'want tweezers',
    }, traderA.token);
    eq(r.status, 201, 'listing created');
    const listing1 = r.data.listing;
    r = await req('GET', '/api/trade/listings?category=hand_tools&quality=basic');
    ok(r.data.listings.some((l) => l.id === listing1.id), 'listing browse/filter');
    r = await req('POST', '/api/shop/sell',
      { itemId: screw.id, quantity: 1 }, traderA.token);
    eq(r.status, 400, 'reserved listed item cannot sell');
    eq(r.data.code, 'ITEM_RESERVED', 'reserved sell code');
    r = await req('POST', '/api/me/inventory/use',
      { itemId: screw.id }, traderA.token);
    eq(r.status, 400, 'reserved listed item cannot use');
    r = await req('POST', '/api/trade/listings/' + listing1.id + '/cancel',
      {}, traderA.token);
    eq(r.data.listing.status, 'cancelled', 'listing cancelled');
    r = await req('GET', '/api/me/inventory', null, traderA.token);
    eq(r.data.inventory.find((i) => i.itemId === screw.id).availableQuantity, 1,
      'cancel releases reservation');

    r = await req('POST', '/api/trade/listings', {
      itemId: screw.id, quantity: 1, askingCoins: 500,
    }, traderA.token);
    const listing2 = r.data.listing;
    r = await req('POST', '/api/trade/listings/' + listing2.id + '/buy',
      {}, traderB.token);
    eq(r.status, 200, 'listing instant buy');
    eq(r.data.feeCoins, 10, 'listing buy fee 2%');
    eq((await me(traderA.token)).goldCoins, 1460, 'seller receives price minus fee');
    eq((await me(traderB.token)).goldCoins, 540, 'buyer pays asking price');
    r = await req('GET', '/api/me/inventory', null, traderB.token);
    ok(r.data.inventory.some((i) => i.itemId === screw.id), 'buyer owns item');

    await req('POST', '/api/shop/buy', { itemId: multi.id, quantity: 1 }, traderA.token);
    eq((await me(traderA.token)).goldCoins, 1370, 'A buys pry tool');
    r = await req('POST', '/api/trade/offers', {
      recipientId: bId,
      initiatorItems: [{ itemId: multi.id, quantity: 1 }],
      initiatorCoins: 100,
      recipientItems: [{ itemId: screw.id, quantity: 1 }],
      recipientCoins: 0,
    }, traderA.token);
    eq(r.status, 201, 'trade offer created');
    const trade1 = r.data.trade;
    r = await req('POST', '/api/trade/offers/' + trade1.id + '/counter', {
      initiatorItems: [{ itemId: multi.id, quantity: 1 }],
      initiatorCoins: 100,
      recipientItems: [{ itemId: screw.id, quantity: 1 }],
      recipientCoins: 50,
    }, traderB.token);
    eq(r.data.trade.status, 'countered', 'counter-offer status');
    eq(r.data.trade.recipientCoins, 50, 'counter terms applied');

    r = await req('POST', '/api/trade/offers/' + trade1.id + '/lock',
      {}, traderA.token);
    eq(r.data.trade.initiatorLocked, true, 'A locks escrow');
    eq((await me(traderA.token)).goldCoins, 1270, 'A coins escrowed');
    r = await req('POST', '/api/shop/sell',
      { itemId: multi.id, quantity: 1 }, traderA.token);
    eq(r.status, 400, 'escrow item cannot sell');
    r = await req('POST', '/api/me/inventory/use',
      { itemId: multi.id }, traderA.token);
    eq(r.status, 400, 'escrow item cannot use');
    r = await req('POST', '/api/trade/offers/' + trade1.id + '/confirm',
      {}, traderA.token);
    eq(r.status, 400, 'confirm blocked before both lock');
    r = await req('POST', '/api/trade/offers/' + trade1.id + '/lock',
      {}, traderB.token);
    eq(r.data.trade.status, 'locked', 'both locked status');
    eq((await me(traderB.token)).goldCoins, 490, 'B coins escrowed');
    r = await req('POST', '/api/trade/offers/' + trade1.id + '/confirm',
      {}, traderA.token);
    eq(r.data.trade.initiatorConfirmed, true, 'A confirms');
    eq(r.data.trade.status, 'locked', 'not executed until both confirm');
    r = await req('POST', '/api/trade/offers/' + trade1.id + '/confirm',
      {}, traderB.token);
    eq(r.data.trade.status, 'completed', 'atomic swap completed');
    eq(r.data.trade.feeCoins, 3, 'trade fee total');
    eq((await me(traderA.token)).goldCoins, 1319, 'A receives coins minus fee');
    eq((await me(traderB.token)).goldCoins, 588, 'B receives coins minus fee');
    r = await req('GET', '/api/me/inventory', null, traderA.token);
    ok(r.data.inventory.some((i) => i.itemId === screw.id && i.quantity >= 1),
      'A received screwdriver');
    r = await req('GET', '/api/me/inventory', null, traderB.token);
    ok(r.data.inventory.some((i) => i.itemId === multi.id && i.quantity >= 1),
      'B received multimeter');
    r = await req('POST', '/api/trade/offers/' + trade1.id + '/confirm',
      {}, traderB.token);
    eq(r.data.alreadyCompleted, true, 'double confirm idempotent');
    eq((await me(traderB.token)).goldCoins, 588, 'double confirm no double swap');
    r = await req('GET', '/api/me/trades', null, traderA.token);
    ok(r.data.trades.some((t) => t.id === trade1.id && t.status === 'completed'),
      'trade history visible');

    r = await req('POST', '/api/trade/offers', {
      recipientId: bId, initiatorCoins: 10, recipientCoins: 10,
      initiatorItems: [], recipientItems: [],
    }, traderA.token);
    const trade2 = r.data.trade;
    await req('POST', '/api/trade/offers/' + trade2.id + '/lock', {}, traderA.token);
    await req('POST', '/api/trade/offers/' + trade2.id + '/lock', {}, traderB.token);
    eq((await me(traderA.token)).goldCoins, 1309, 'trade2 A escrow deducted');
    r = await req('POST', '/api/trade/offers/' + trade2.id + '/counter', {
      initiatorCoins: 20, recipientCoins: 10,
      initiatorItems: [], recipientItems: [],
    }, traderB.token);
    eq(r.data.trade.initiatorLocked, false, 'change unlocks A');
    eq(r.data.trade.recipientLocked, false, 'change unlocks B');
    eq(r.data.trade.initiatorConfirmed, false, 'change resets confirmations');
    eq((await me(traderA.token)).goldCoins, 1319, 'change releases A escrow');
    eq((await me(traderB.token)).goldCoins, 588, 'change releases B escrow');
    r = await req('POST', '/api/trade/offers/' + trade2.id + '/cancel',
      {}, traderA.token);
    eq(r.data.trade.status, 'cancelled', 'trade cancel');

    r = await req('POST', '/api/trade/offers', {
      recipientId: bId, initiatorCoins: 99999, recipientCoins: 0,
      initiatorItems: [], recipientItems: [],
    }, traderA.token);
    const trade3 = r.data.trade;
    r = await req('POST', '/api/trade/offers/' + trade3.id + '/lock',
      {}, traderA.token);
    eq(r.status, 400, 'lock with insufficient coins rejected');
    eq((await me(traderA.token)).goldCoins, 1319, 'failed lock keeps balance');
    await req('POST', '/api/trade/offers/' + trade3.id + '/cancel', {}, traderA.token);

    r = await req('POST', '/api/trade/report', {
      reportedId: aId, tradeId: trade1.id, reason: 'suspicious',
    }, traderB.token);
    eq(r.status, 201, 'trade report created');
    r = await req('POST', '/api/trade/block', { playerId: aId }, traderB.token);
    eq(r.data.blocked, true, 'block player');
    r = await req('POST', '/api/trade/offers', {
      recipientId: bId, initiatorCoins: 1, recipientCoins: 0,
      initiatorItems: [], recipientItems: [],
    }, traderA.token);
    eq(r.status, 403, 'blocked player cannot offer');
    await req('POST', '/api/trade/unblock', { playerId: aId }, traderB.token);

    r = await req('GET', '/api/admin/trade/trades', null, adminToken);
    ok(r.data.trades.some((t) => t.id === trade1.id), 'admin trade monitor');
    r = await req('GET', '/api/admin/trade/reports', null, adminToken);
    ok(r.data.reports.length >= 1, 'admin trade reports');
    r = await req('PUT', '/api/admin/trade/settings',
      { feePercent: 5 }, adminToken);
    eq(r.data.settings.feePercent, 5, 'admin sets trade fee');
    r = await req('PUT', '/api/admin/trade/settings',
      { feePercent: 2 }, adminToken);
    eq(r.data.settings.feePercent, 2, 'admin restores trade fee');
    r = await req('POST', '/api/admin/players/' + bId + '/trade-freeze',
      {}, adminToken);
    eq(r.data.player.tradeFrozen, true, 'admin freezes trade');
    r = await req('POST', '/api/trade/listings', {
      itemId: tweezer.id, quantity: 1, askingCoins: 100,
    }, traderB.token);
    eq(r.status, 403, 'frozen account cannot list');
    await req('POST', '/api/admin/players/' + bId + '/trade-unfreeze',
      {}, adminToken);

    await req('POST', '/api/admin/players/' + aId + '/lock',
      { minutes: 60 }, adminToken);
    r = await req('POST', '/api/trade/listings', {
      itemId: screw.id, quantity: 1, askingCoins: 100,
    }, traderA.token);
    eq(r.status, 423, 'tutorial-locked cannot list');
    r = await req('POST', '/api/trade/offers', {
      recipientId: bId, initiatorCoins: 1, recipientCoins: 0,
      initiatorItems: [], recipientItems: [],
    }, traderA.token);
    eq(r.status, 423, 'tutorial-locked cannot offer');
    await req('POST', '/api/admin/players/' + aId + '/unlock', {}, adminToken);

    r = await req('POST', '/api/admin/trade/trades/' + trade1.id + '/reverse',
      {}, adminToken);
    eq(r.status, 400, 'reverse requires reason');
    r = await req('POST', '/api/admin/trade/trades/' + trade1.id + '/reverse',
      { reason: 'scam report verified' }, adminToken);
    eq(r.status, 200, 'admin reverses trade');
    eq(r.data.trade.status, 'reversed', 'trade reversed status');
    eq((await me(traderA.token)).goldCoins, 1370, 'reverse restores A coins');
    eq((await me(traderB.token)).goldCoins, 540, 'reverse restores B coins');
    r = await req('GET', '/api/me/inventory', null, traderA.token);
    ok(r.data.inventory.some((i) => i.itemId === multi.id),
      'reverse returns A item');
    r = await req('GET', '/api/me/inventory', null, traderB.token);
    ok(r.data.inventory.some((i) => i.itemId === screw.id),
      'reverse returns B item');

    // ================= Phone model catalog =================
    advanceMin(2);
    r = await req('GET', '/api/phone-models');
    eq(r.status, 200, 'phone models public');
    ok(r.data.models.length >= 200, 'catalog has 200+ models');
    for (const brand of ['Huawei', 'Xiaomi', 'Oppo', 'Vivo', 'OnePlus',
                         'Infinix', 'Tecno', 'Redmi', 'Samsung', 'iPhone']) {
      ok(r.data.models.some((m) => m.brand === brand), 'brand present ' + brand);
    }
    for (const era of ['2010-2013', '2014-2017', '2018-2020',
                       '2021-2023', '2024-current']) {
      ok(r.data.models.some((m) => m.era === era), 'era present ' + era);
    }
    const iphone4 = r.data.models.find((m) => m.model === 'iPhone 4');
    eq(iphone4.releaseYear, 2010, 'iPhone 4 from 2010');
    eq(iphone4.valueTier, 'budget', 'old model budget tier');
    const iphone16pm = r.data.models.find(
      (m) => m.model === 'iPhone 16 Pro Max');
    eq(iphone16pm.valueTier, 'flagship', 'current flagship tier');
    ok(r.data.models.some((m) => m.valueTier === 'foldable_premium'),
      'foldable models present');
    ok(r.data.disclaimer && /education/.test(r.data.disclaimer.text),
      'catalog disclaimer present');
    const note18pm = r.data.models.find(
      (m) => m.model === 'Redmi Note 18 Pro Max');
    ok(!!note18pm, 'Redmi Note 18 Pro Max in catalog');
    eq(note18pm.availability, 'regional', 'Note 18 Pro Max availability marked');
    ok(note18pm.repairTraits.some((t) => t.includes('10080mah')),
      'Note 18 Pro Max battery trait');
    ok(note18pm.repairTraits.some((t) => t.includes('ip69k')),
      'Note 18 Pro Max IP69K trait');
    for (const name of ['Note 60 Ultra', 'Camon 50 Ultra',
                        'Galaxy S26 Ultra', 'iPhone 17 Pro Max',
                        'Xiaomi 17 Pro Max', 'Poco F7', 'Find X9 Pro',
                        'X300 Pro', 'OnePlus 15', 'Pura 80 Ultra']) {
      ok(r.data.models.some((m) => m.model === name), 'latest model ' + name);
    }
    const rumoured = r.data.models.find((m) => m.model === 'iPhone 18 Pro Max');
    eq(rumoured.availability, 'rumoured',
      'unreleased model not claimed released');
    r = await req('GET', '/api/phone-models?brand=Samsung&era=2024-current');
    ok(r.data.models.length >= 5 &&
       r.data.models.every((m) => m.brand === 'Samsung'),
      'phone model brand/era filter');
    r = await req('GET', '/api/content-version');
    ok(Array.isArray(r.data.phoneModels) && r.data.phoneModels.length >= 200,
      'content-version carries phone models');

    // Level-result with modelId: catalog tier is authoritative.
    const modelUser = await registerPlayer('Model User');
    r = await req('POST', '/api/level-result', {
      level: 1, modelId: iphone16pm.id, phoneTier: 'budget',
      outcome: 'success', stars: 3, score: 900, timeSec: 120, mistakes: 0,
    }, modelUser.token);
    eq(r.status, 200, 'level result with modelId');
    eq(r.data.phoneTier, 'flagship', 'catalog tier overrides client tier');
    eq(r.data.coinDelta, 800, 'flagship reward from catalog model');
    eq(r.data.phoneModel.model, 'iPhone 16 Pro Max', 'response phone model');
    r = await req('POST', '/api/level-result', {
      level: 2, modelId: 99999999, outcome: 'success', stars: 3,
      score: 900, timeSec: 120, mistakes: 0,
    }, modelUser.token);
    eq(r.status, 400, 'unknown modelId rejected');

    // Admin CRUD + override + deactivate with audit.
    r = await req('POST', '/api/admin/phone-models', {
      brand: 'TestBrand', model: 'TestPhone X1', releaseYear: 2026,
      valueTier: 'midrange', rewardOverride: 350,
      repairTraits: ['screen', 'battery'],
    }, adminToken);
    eq(r.status, 201, 'admin creates phone model');
    const customModel = r.data.model;
    eq(customModel.era, '2024-current', 'era derived from year');
    r = await req('PUT', '/api/admin/phone-models/' + customModel.id,
      { valueTier: 'flagship' }, adminToken);
    eq(r.data.model.valueTier, 'flagship', 'admin edits model tier');
    eq(r.data.model.rewardOverride, 350, 'reward override kept');
    r = await req('POST', '/api/level-result', {
      level: 2, modelId: customModel.id, outcome: 'success', stars: 2,
      score: 800, timeSec: 120, mistakes: 1,
    }, modelUser.token);
    eq(r.data.coinDelta, 350, 'reward override applied');
    r = await req('DELETE', '/api/admin/phone-models/' + customModel.id,
      null, adminToken);
    eq(r.data.deactivated, true, 'admin deactivates model');
    r = await req('GET', '/api/phone-models?q=TestPhone');
    eq(r.data.models.length, 0, 'deactivated model hidden from public');
    r = await req('POST', '/api/level-result', {
      level: 3, modelId: customModel.id, outcome: 'success', stars: 2,
      score: 800, timeSec: 120, mistakes: 1,
    }, modelUser.token);
    eq(r.status, 400, 'deactivated model rejected in level result');
    r = await req('GET', '/api/admin/audit?limit=200', null, adminToken);
    const auditActions = new Set(r.data.audit.map((a) => a.action));
    for (const action of ['phone_model_create', 'phone_model_update',
                          'phone_model_deactivate', 'coin_package_create',
                          'payment_accounts_update', 'coin_order_approve',
                          'coin_order_reject', 'coin_order_refund',
                          'suspend_player', 'trade_settings_update',
                          'trade_freeze', 'trade_reverse']) {
      ok(auditActions.has(action), 'audit contains ' + action);
    }
    ok(!JSON.stringify(r.data.audit).includes('09123456789'),
      'audit does not expose full payment number');

    // ---------- next-day replay practice bonus ----------
    clock = Date.UTC(2027, 0, 3, 0, 1, 0);
    _test.setNow(clock);
    const econMeNextDay = await req('GET', '/api/me', null, et);
    const replayNextDay = await req('POST', '/api/level-result', {
      level: 1, phoneTier: 'budget', outcome: 'success', stars: 3,
      clientResultId: 'eco-replay-next-day',
    }, et);
    assert(replayNextDay.data.coinDelta === 12 &&
           replayNextDay.data.goldCoins === econMeNextDay.data.goldCoins + 12,
      'practice bonus available again next UTC day');

    // ---------- account delete removes economy/shop data ----------
    const delUser = await register('Delete User');
    const del = await req('DELETE', '/api/me',
      { password: 'secret1' }, delUser.token);
    assert(del.data.deleted === true, 'account deleted');
    const delLogin = await req('POST', '/api/login',
      { phone: delUser.phone, password: 'secret1' });
    assert(delLogin.status === 401, 'deleted account cannot login');

    console.log('\nALL ' + passed + ' ECONOMY/SHOP/ADMIN TESTS PASSED');
  } catch (e) {
    console.error(e.stack || e.message);
    process.exitCode = 1;
  } finally {
    _test.resetNow();
    server.close();
    setTimeout(() => {
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    }, 300);
  }
})();
