// Profile upgrade tests: name-change card, characters, outfits,
// frames (80), themes, preset avatars, Account Level XP + Level-50
// random frame, app-version. Real server, temporary SQLite DB.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prg-profile-test-'));
process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.DATA_DIR = dataDir;
process.env.DATABASE_URL = '';
process.env.ADMIN_USERNAME = 'owner-profile-test';
process.env.ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');

const { start, _test } = require('../server');
const social = require('../social');

let BASE = '';
let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  passed++;
  console.log('ok -', msg);
}
async function req(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { _text: text }; }
  return { status: res.status, data };
}
let phoneSeq = 40000000;
async function register(name) {
  phoneSeq += 1;
  const phone = '09' + String(phoneSeq);
  const r = await req('POST', '/api/register',
    { name, phone, password: 'secret1' });
  assert(r.status === 201, 'register ' + name);
  return { ...r.data, phone };
}
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64');

(async () => {
  const server = await start();
  BASE = 'http://127.0.0.1:' + server.address().port;
  _test.setNow(Date.UTC(2027, 0, 3, 0, 0, 0));
  try {
    const adminLogin = await req('POST', '/api/admin/login', {
      username: 'owner-profile-test',
      password: process.env.ADMIN_PASSWORD });
    assert(adminLogin.status === 200, 'admin login');
    const admin = adminLogin.data.token;
    async function grantCoins(player, amount) {
      const r = await req('POST',
        '/api/admin/players/' + player.player.id + '/adjust-coins',
        { amount, reason: 'profile-upgrade test grant' }, admin);
      assert(r.status === 200, 'admin grants ' + amount + ' coins');
      return r.data.goldCoins;
    }
    async function shopItem(sku, token) {
      const r = await req('GET', '/api/shop', null, token);
      const item = r.data.items.find((i) => i.sku === sku);
      assert(!!item, 'shop has ' + sku);
      return item;
    }

    // ---------- catalog unit checks ----------
    const frames = Object.values(social.FRAMES);
    assert(frames.length === 80, 'frames catalog exactly 80');
    assert(frames.filter((f) => f.animated).length > 0,
      'animated frames exist (' +
      frames.filter((f) => f.animated).length + ')');
    for (const [type, n] of [['starter', 1], ['game_level', 19],
        ['account_level', 30], ['random_reward', 30]]) {
      assert(frames.filter((f) => f.unlockType === type).length === n,
        'frames ' + type + ' = ' + n);
    }
    assert(social.CHARACTERS.length === 10 &&
      social.CHARACTERS.filter((c) => c.gender === 'male').length === 5 &&
      social.CHARACTERS.filter((c) => c.gender === 'female').length === 5 &&
      social.CHARACTERS.some((c) => c.id === 'laung_chi' &&
        c.nameMy === 'လောင်ချီး'), 'characters 10 (5M/5F incl. လောင်ချီး)');
    const outfits = social.OUTFITS;
    assert(outfits.length === 120 &&
      outfits.filter((o) => o.price === 0).length === 20 &&
      outfits.filter((o) => o.tier === 'common' && o.price === 999)
        .length === 40 &&
      outfits.filter((o) => o.tier === 'rare' && o.price === 2499)
        .length === 30 &&
      outfits.filter((o) => o.tier === 'special' && o.price === 4999)
        .length === 20 &&
      outfits.filter((o) => o.tier === 'legend' && o.price === 8888)
        .length === 10, 'outfits 120 = 20 free + 40/30/20/10 paid tiers');
    assert(social.accountXpForLevel(50) === 4900 &&
      social.accountXpForLevel(100) === 19800 &&
      social.accountLevelForXp(4900) === 50 &&
      social.accountLevelForXp(4899) === 49,
      'account XP curve 2*(L-1)*L (L50=4900, L100=19800)');

    // ---------- app-version + manifest ----------
    const av = await req('GET', '/api/app-version');
    assert(av.status === 200 && av.data.ok === true &&
      av.data.versionCode === 17 &&
      av.data.versionName === '2.9-native' &&
      av.data.apkUrl.includes('drive.google.com') &&
      av.data.mandatory === false &&
      av.data.minSupportedVersionCode === 16 &&
      av.data.notesMy.includes('Profile'),
      'GET /api/app-version public defaults');
    const manifest = await req('GET', '/api/social/manifest');
    assert(manifest.data.frames.length === 80 &&
      manifest.data.outfits.length === 120 &&
      manifest.data.characters.length === 10 &&
      manifest.data.presetAvatars.length === 12 &&
      manifest.data.themes.some((t) => t.id === 'floating_tools_expert'),
      'manifest serves frames/outfits/characters/presets/themes');

    // ---------- profile payload ----------
    const a = await register('Alpha One');
    const b = await register('Bee Bee');
    const prof0 = (await req('GET', '/api/profile', null, a.token)).data.profile;
    assert(prof0.availableFrames.length === 80 &&
      prof0.outfits.length === 120 && prof0.characters.length === 10 &&
      prof0.presetAvatars.length === 12 &&
      prof0.availableThemes.some((t) => t.id === 'floating_tools_expert' &&
        t.unlockLevel === 100 && t.owned === false),
      'profile payload catalogs');
    assert(prof0.nameChangeCount === 0 &&
      prof0.freeNameChangeAvailable === true &&
      prof0.nameChangeCards === 0 &&
      prof0.nameChangeCardPrice === 4500 &&
      prof0.characterPrice === 8666 &&
      prof0.nameChangeAvailableAt === null,
      'profile payload name-change fields');
    assert(prof0.accountLevel === 1 && prof0.accountXp === 0 &&
      prof0.accountSpendTotal === 0 &&
      prof0.accountLevelProgress === 0 &&
      prof0.accountLevel50Frame.claimed === false,
      'profile payload account level fields');
    assert(prof0.outfits.filter((o) => o.free && o.owned).length === 20,
      'free outfits shown owned/free');

    // ---------- name change: free, card, duplicate ----------
    const rename1 = await req('PUT', '/api/profile',
      { displayName: 'Alpha Master', bio: 'ဖုန်းဆရာ' }, a.token);
    assert(rename1.status === 200 &&
      rename1.data.profile.displayName === 'Alpha Master' &&
      rename1.data.profile.nameChangeCount === 1 &&
      rename1.data.profile.freeNameChangeAvailable === false,
      'first name change free');
    const renameNoCard = await req('PUT', '/api/profile',
      { displayName: 'Alpha Two' }, a.token);
    assert(renameNoCard.status === 403 &&
      renameNoCard.data.code === 'NAME_CHANGE_CARD_REQUIRED' &&
      renameNoCard.data.error.includes('4,500'),
      'second name change without card rejected');
    const dup = await req('POST', '/api/profile/name',
      { displayName: 'bee bee' }, a.token);
    assert(dup.status === 409 && dup.data.code === 'NAME_TAKEN',
      'duplicate name (case-insensitive) rejected');
    const reserved = await req('POST', '/api/profile/name',
      { displayName: 'Admin Official' }, a.token);
    assert(reserved.status === 400, 'reserved name still rejected');

    await grantCoins(a, 20000); // balance 21000
    const card = await shopItem('name-change-card', a.token);
    assert(card.buyPrice === 4500 && card.sellPrice === 1350 &&
      card.category === 'consumables' && card.requiredLevel === 1 &&
      card.active === true && card.stock >= 999999,
      'name-change-card in shop at 4500');
    const buyCard = await req('POST', '/api/shop/buy',
      { itemId: card.id, quantity: 1 }, a.token);
    assert(buyCard.status === 200 && buyCard.data.goldCoins === 16500 &&
      buyCard.data.accountSpendTotal === 4500 &&
      buyCard.data.accountXp === 45 && buyCard.data.accountLevel === 5,
      'buying card grants Account XP (4500 spend = 45 XP, level 5)');
    const rename2 = await req('PUT', '/api/profile',
      { displayName: 'Alpha Two' }, a.token);
    assert(rename2.status === 200 &&
      rename2.data.profile.nameChangeCount === 2 &&
      rename2.data.profile.nameChangeCards === 0,
      'rename consumes one card');
    const buyCard2 = await req('POST', '/api/shop/buy',
      { itemId: card.id, quantity: 1 }, a.token);
    assert(buyCard2.data.goldCoins === 12000 &&
      buyCard2.data.accountXp === 90, 'second card buy XP accumulates');
    const rename3 = await req('POST', '/api/profile/name',
      { displayName: 'Alpha Three' }, a.token);
    assert(rename3.status === 200 &&
      rename3.data.profile.displayName === 'Alpha Three' &&
      rename3.data.profile.nameChangeCount === 3 &&
      rename3.data.profile.nameChangeCards === 0,
      'POST /api/profile/name consumes card');
    const sameName = await req('POST', '/api/profile/name',
      { displayName: 'Alpha Three' }, a.token);
    assert(sameName.status === 200 &&
      sameName.data.profile.nameChangeCount === 3,
      'same-name change is a no-op without card');

    // ---------- characters ----------
    const charFree = await req('POST', '/api/profile/character',
      { characterId: 'laung_chi' }, a.token);
    assert(charFree.status === 200 && charFree.data.charged === 0 &&
      charFree.data.goldCoins === 12000 &&
      charFree.data.profile.equippedCharacter === 'laung_chi' &&
      charFree.data.profile.ownedCharacters.length === 1,
      'first character free + equipped');
    const charBuy = await req('POST', '/api/profile/character',
      { characterId: 'ko_aung' }, a.token);
    assert(charBuy.status === 200 && charBuy.data.charged === 8666 &&
      charBuy.data.goldCoins === 3334 &&
      charBuy.data.profile.accountSpendTotal === 9000 + 8666 &&
      charBuy.data.profile.accountXp === 176,
      'second character costs 8666 and grants XP');
    const charReequip = await req('POST', '/api/profile/character',
      { characterId: 'laung_chi' }, a.token);
    assert(charReequip.data.charged === 0 &&
      charReequip.data.goldCoins === 3334,
      're-equip owned character free');
    const charUnknown = await req('POST', '/api/profile/character',
      { characterId: 'nobody' }, a.token);
    assert(charUnknown.status === 400, 'unknown character rejected');

    // ---------- outfits ----------
    const outfitFree = await req('POST', '/api/profile/outfit',
      { outfitId: 'outfit_001' }, a.token);
    assert(outfitFree.status === 200 && outfitFree.data.charged === 0 &&
      outfitFree.data.profile.equippedOutfit === 'outfit_001' &&
      outfitFree.data.profile.ownedOutfits.some(
        (o) => o.id === 'outfit_001' && o.source === 'free'),
      'free outfit equipped + recorded');
    const outfitBuy = await req('POST', '/api/profile/outfit',
      { outfitId: 'outfit_021' }, a.token);
    assert(outfitBuy.status === 200 && outfitBuy.data.charged === 999 &&
      outfitBuy.data.goldCoins === 2335 &&
      outfitBuy.data.profile.accountSpendTotal === 17666 + 999 &&
      outfitBuy.data.profile.accountXp === 186,
      'paid outfit deducts 999 and grants XP');
    const outfitAgain = await req('POST', '/api/profile/outfit',
      { outfitId: 'outfit_021' }, a.token);
    assert(outfitAgain.data.charged === 0 &&
      outfitAgain.data.goldCoins === 2335,
      're-equip owned outfit no double charge');
    const outfitPoor = await req('POST', '/api/profile/outfit',
      { outfitId: 'outfit_120' }, a.token);
    assert(outfitPoor.status === 403 &&
      outfitPoor.data.code === 'INSUFFICIENT_COINS',
      'insufficient coins outfit rejected');
    const outfitUnknown = await req('POST', '/api/profile/outfit',
      { outfitId: 'outfit_999' }, a.token);
    assert(outfitUnknown.status === 400, 'unknown outfit rejected');

    // ---------- frames / themes / preset ----------
    const frameStarter = await req('POST', '/api/profile/frame',
      { avatarFrame: 'frame_starter' }, a.token);
    assert(frameStarter.status === 200 &&
      frameStarter.data.profile.avatarFrame === 'frame_starter',
      'starter frame equippable');
    const frameLocked = await req('POST', '/api/profile/frame',
      { avatarFrame: 'frame_level10' }, a.token);
    assert(frameLocked.status === 403 &&
      frameLocked.data.code === 'FRAME_NOT_OWNED',
      'game-level frame locked before completing level 10');
    const frameRandom = await req('POST', '/api/profile/frame',
      { avatarFrame: 'frame_random_01' }, a.token);
    assert(frameRandom.status === 403, 'random frame locked when unowned');
    // A is Account Level 10 (186 XP): account10 ok, account12 locked.
    const frameAcctLocked = await req('POST', '/api/profile/frame',
      { avatarFrame: 'frame_account12' }, a.token);
    assert(frameAcctLocked.status === 403,
      'account-level frame rejected below its account level');
    const frameAcct = await req('POST', '/api/profile/frame',
      { avatarFrame: 'frame_account10' }, a.token);
    assert(frameAcct.status === 200 &&
      frameAcct.data.profile.avatarFrame === 'frame_account10',
      'account-level frame allowed at its account level');
    const themeLocked = await req('POST', '/api/profile/theme',
      { themeId: 'floating_tools_expert' }, a.token);
    assert(themeLocked.status === 403 &&
      themeLocked.data.code === 'THEME_LOCKED_LEVEL100' &&
      themeLocked.data.error.includes('အဆင့် 100'),
      'floating tools theme locked below level 100');
    const themeDefault = await req('POST', '/api/profile/theme',
      { themeId: 'default' }, a.token);
    assert(themeDefault.status === 200, 'default theme equippable');

    const preset = await req('POST', '/api/profile/preset-avatar',
      { presetAvatar: 'preset_03' }, a.token);
    assert(preset.status === 200 &&
      preset.data.profile.presetAvatar === 'preset_03',
      'preset avatar set');
    const photo = await req('POST', '/api/profile/photo',
      { photoBase64: PNG_1PX.toString('base64') }, a.token);
    assert(photo.status === 200, 'photo upload');
    const afterPhoto = (await req('GET', '/api/profile', null, a.token))
      .data.profile;
    assert(afterPhoto.hasPhoto === true &&
      afterPhoto.presetAvatar === null, 'photo upload clears preset');
    const preset2 = await req('POST', '/api/profile/preset-avatar',
      { presetAvatar: 'preset_05' }, a.token);
    assert(preset2.data.profile.presetAvatar === 'preset_05' &&
      preset2.data.profile.hasPhoto === false,
      'preset avatar clears photo');
    const presetBad = await req('POST', '/api/profile/preset-avatar',
      { presetAvatar: 'preset_99' }, a.token);
    assert(presetBad.status === 400, 'unknown preset rejected');

    // ---------- sell grants no XP ----------
    const sim = await shopItem('sim-ejector-tool-basic', a.token);
    const buySim = await req('POST', '/api/shop/buy',
      { itemId: sim.id, quantity: 1 }, a.token);
    assert(buySim.status === 200 &&
      buySim.data.accountSpendTotal === 18665 + sim.buyPrice,
      'small shop buy adds spend (remainder tracked)');
    const xpBeforeSell = buySim.data.accountXp;
    const spendBeforeSell = buySim.data.accountSpendTotal;
    const sellSim = await req('POST', '/api/shop/sell',
      { itemId: sim.id, quantity: 1 }, a.token);
    assert(sellSim.status === 200 &&
      sellSim.data.accountXp === xpBeforeSell &&
      sellSim.data.accountSpendTotal === spendBeforeSell &&
      sellSim.data.accountXpGained === 0,
      'sell-back grants no Account XP');

    // ---------- low-coin account ----------
    const bChar = await req('POST', '/api/profile/character',
      { characterId: 'ma_myat' }, b.token);
    assert(bChar.status === 200 && bChar.data.charged === 0,
      'low-coin first character free');
    const bChar2 = await req('POST', '/api/profile/character',
      { characterId: 'may_thu' }, b.token);
    assert(bChar2.status === 403 &&
      bChar2.data.code === 'INSUFFICIENT_COINS',
      'second character insufficient on fresh account');
    const bOutfit = await req('POST', '/api/profile/outfit',
      { outfitId: 'outfit_022' }, b.token);
    assert(bOutfit.status === 200 && bOutfit.data.goldCoins === 1,
      'common outfit buy on fresh account');
    const bOutfit2 = await req('POST', '/api/profile/outfit',
      { outfitId: 'outfit_023' }, b.token);
    assert(bOutfit2.status === 403, 'second outfit insufficient');

    // game-level frame unlock via real completed levels
    for (let level = 1; level <= 10; level++) {
      const r = await req('POST', '/api/level-result', {
        level, phoneTier: 'budget', outcome: 'success', stars: 3,
        score: 500, timeSec: 60, mistakes: 0,
        clientResultId: 'prof-b-' + level,
      }, b.token);
      assert(r.status === 200, 'B completes level ' + level);
    }
    const bFrame = await req('POST', '/api/profile/frame',
      { avatarFrame: 'frame_level10' }, b.token);
    assert(bFrame.status === 200 &&
      bFrame.data.profile.completedLevels === 10 &&
      bFrame.data.profile.availableFrames.find(
        (f) => f.id === 'frame_level10').owned === true,
      'level-10 frame unlocks from real completed levels');

    // ---------- public profile equipped fields ----------
    const pub = await req('GET', '/api/players/' + a.player.gameId,
      null, b.token);
    assert(pub.data.profile.equippedCharacter === 'laung_chi' &&
      pub.data.profile.equippedOutfit === 'outfit_021' &&
      pub.data.profile.presetAvatar === 'preset_05' &&
      !('goldCoins' in pub.data.profile),
      'public profile shows equipped character/outfit/preset, no coins');

    // ---------- Account Level 50 random frame via purchase ----------
    const c = await register('Charlie Fifty');
    await grantCoins(c, 600000);
    await _test.store.sqlRun(
      `UPDATE players SET account_xp=4890, account_spend_total=489000
       WHERE id=?`, [c.player.id]);
    const cProf = (await req('GET', '/api/profile', null, c.token))
      .data.profile;
    assert(cProf.accountLevel === 49 &&
      cProf.accountLevel50Frame.claimed === false,
      'seeded XP 4890 = Account Level 49');
    const cBuy = await req('POST', '/api/shop/buy',
      { itemId: card.id, quantity: 1 }, c.token);
    assert(cBuy.status === 200 && cBuy.data.accountLevel === 50 &&
      cBuy.data.accountLevelReward &&
      cBuy.data.accountLevelReward.frame.unlockType === 'random_reward',
      'purchase crossing Account Level 50 grants random frame');
    const rewardFrameId = cBuy.data.accountLevelReward.frame.id;
    const cProf2 = (await req('GET', '/api/profile', null, c.token))
      .data.profile;
    assert(cProf2.accountLevel50Frame.claimed === true &&
      cProf2.accountLevel50Frame.frameId === rewardFrameId &&
      cProf2.ownedFrames.some((f) => f.id === rewardFrameId),
      'level-50 frame recorded + owned');
    const cEquip = await req('POST', '/api/profile/frame',
      { avatarFrame: rewardFrameId }, c.token);
    assert(cEquip.status === 200, 'random reward frame equippable');
    const cBuy2 = await req('POST', '/api/shop/buy',
      { itemId: card.id, quantity: 1 }, c.token);
    assert(cBuy2.status === 200 && !cBuy2.data.accountLevelReward,
      'second purchase grants no second level-50 frame');
    const cClaim = await req('POST',
      '/api/profile/account-level50-frame/claim', {}, c.token);
    assert(cClaim.status === 200 &&
      cClaim.data.alreadyClaimed === true &&
      cClaim.data.accountLevelReward.frame.id === rewardFrameId,
      'claim endpoint idempotent after grant');

    // claim fallback path
    const d = await register('Delta Claim');
    await _test.store.sqlRun(
      `UPDATE players SET account_xp=4900, account_spend_total=490000
       WHERE id=?`, [d.player.id]);
    const dClaim = await req('POST',
      '/api/profile/account-level50-frame/claim', {}, d.token);
    assert(dClaim.status === 200 &&
      dClaim.data.alreadyClaimed === false &&
      dClaim.data.accountLevelReward.frame.unlockType === 'random_reward',
      'claim endpoint grants frame at Account Level 50');
    const dClaim2 = await req('POST',
      '/api/profile/account-level50-frame/claim', {}, d.token);
    assert(dClaim2.data.alreadyClaimed === true &&
      dClaim2.data.accountLevelReward.frame.id ===
        dClaim.data.accountLevelReward.frame.id,
      'claim endpoint second call returns same frame');
    const e = await register('Echo Low');
    const eClaim = await req('POST',
      '/api/profile/account-level50-frame/claim', {}, e.token);
    assert(eClaim.status === 403 &&
      eClaim.data.code === 'ACCOUNT_LEVEL50_NOT_REACHED',
      'claim rejected below Account Level 50');

    console.log('\nALL ' + passed + ' PROFILE-UPGRADE TESTS PASSED');
  } catch (err) {
    console.error(err.stack || err.message);
    process.exitCode = 1;
  } finally {
    _test.resetNow();
    server.close();
    setTimeout(() => {
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    }, 300);
  }
})();
