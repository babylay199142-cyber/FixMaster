// Admin remote content + app-update tests: custom frames/outfits/
// characters/themes/announcements merged into catalogs, server-
// authoritative buy/equip rules, app update draft/publish/rollout/
// rollback, audit log. Real server, temporary SQLite DB.
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prg-admin-content-'));
process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.DATA_DIR = dataDir;
process.env.DATABASE_URL = '';
process.env.ADMIN_USERNAME = 'owner-content-test';
process.env.ADMIN_PASSWORD = 'content-test-pass';

const { start, _test } = require('../server');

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

(async () => {
  const server = await start();
  BASE = 'http://127.0.0.1:' + server.address().port;
  _test.setNow(Date.UTC(2027, 0, 3, 0, 0, 0));
  try {
    // ---------- auth required ----------
    for (const [method, p, body] of [
      ['GET', '/api/admin/content', null],
      ['POST', '/api/admin/content',
        { kind: 'frame', item: { id: 'x_frame', nameMy: 'x' } }],
      ['GET', '/api/admin/app-updates', null],
      ['POST', '/api/admin/app-updates',
        { versionCode: 99, versionName: 'x', apkUrl: 'https://e.com/a.apk' }],
    ]) {
      const r = await req(method, p, body);
      assert(r.status === 401, 'admin auth required: ' + method + ' ' + p);
    }
    const player = await req('POST', '/api/register',
      { name: 'Content Tester', phone: '09410000001', password: 'secret1' });
    assert(player.status === 201, 'register player');
    const pToken = player.data.token;
    const playerAdmin = await req('GET', '/api/admin/content', null, pToken);
    assert(playerAdmin.status === 401,
      'player token cannot use admin content API');

    const login = await req('POST', '/api/admin/login',
      { username: 'owner-content-test', password: 'content-test-pass' });
    assert(login.status === 200, 'admin login');
    const admin = login.data.token;
    const grant = await req('POST',
      '/api/admin/players/' + player.data.player.id + '/adjust-coins',
      { amount: 50000, reason: 'admin-content test grant' }, admin);
    assert(grant.status === 200 && grant.data.goldCoins === 51000,
      'admin grants coins (balance 51000)');
    let balance = 51000;

    // ---------- validation + built-in protection ----------
    for (const [label, item] of [
      ['bad id', { id: 'Bad ID!', nameMy: 'x' }],
      ['missing nameMy', { id: 'ok_frame_1' }],
      ['bad color', { id: 'ok_frame_2', nameMy: 'x', colors: ['red'] }],
      ['bad effect', { id: 'ok_frame_3', nameMy: 'x', effect: 'explode' }],
      ['bad unlockType', { id: 'ok_frame_4', nameMy: 'x', unlockType: 'bogus_type' }],
      ['unlockLevel too high',
        { id: 'ok_frame_5', nameMy: 'x', unlockType: 'game_level', unlockLevel: 101 }],
      ['negative price', { id: 'ok_frame_6', nameMy: 'x', price: -5 }],
    ]) {
      const r = await req('POST', '/api/admin/content',
        { kind: 'frame', item }, admin);
      assert(r.status === 400 && !!r.data.error,
        'invalid frame rejected: ' + label);
    }
    const badKind = await req('POST', '/api/admin/content',
      { kind: 'weapon', item: { id: 'ok_item', nameMy: 'x' } }, admin);
    assert(badKind.status === 400, 'invalid kind rejected');
    const badGender = await req('POST', '/api/admin/content',
      { kind: 'character', item: { id: 'ok_char', nameMy: 'x', gender: 'x' } },
      admin);
    assert(badGender.status === 400, 'invalid character gender rejected');
    const builtinCreate = await req('POST', '/api/admin/content',
      { kind: 'frame', item: { id: 'frame_starter', nameMy: 'x' } }, admin);
    assert(builtinCreate.status === 409, 'built-in frame create 409');
    const builtinPut = await req('PUT',
      '/api/admin/content/frame/frame_starter', { item: { nameMy: 'x' } },
      admin);
    assert(builtinPut.status === 409, 'built-in frame edit 409');
    const builtinDelete = await req('DELETE',
      '/api/admin/content/frame/frame_starter', null, admin);
    assert(builtinDelete.status === 409, 'built-in frame delete 409');

    // ---------- locked custom frame: draft -> publish -> locked ----------
    const locked = await req('POST', '/api/admin/content', {
      kind: 'frame',
      item: { id: 'frame_test_locked', nameMy: 'စမ်းသပ် သော့ခတ်ဘောင်',
        unlockType: 'game_level', unlockLevel: 50, animated: true,
        effect: 'flame', colors: ['#dc2626', '#fca5a5'], motif: 'flame' },
    }, admin);
    assert(locked.status === 201 && locked.data.active === false,
      'custom frame created as draft (inactive)');
    let manifest = (await req('GET', '/api/social/manifest')).data;
    assert(manifest.frames.length === 80 &&
      !manifest.frames.some((f) => f.id === 'frame_test_locked'),
      'draft frame not in manifest');
    const previewDraft = await req('GET',
      '/api/admin/content/preview?kind=frame&id=frame_test_locked',
      null, admin);
    assert(previewDraft.status === 200 &&
      previewDraft.data.item.nameMy === 'စမ်းသပ် သော့ခတ်ဘောင်' &&
      previewDraft.data.active === false,
      'preview shows draft as players would see it');
    const pub = await req('POST',
      '/api/admin/content/frame/frame_test_locked/publish',
      { active: true }, admin);
    assert(pub.status === 200 && pub.data.active === true,
      'publish custom frame');
    manifest = (await req('GET', '/api/social/manifest')).data;
    assert(manifest.frames.length === 81 &&
      manifest.frames.some((f) => f.id === 'frame_test_locked' &&
        f.custom === true && f.effect === 'flame'),
      'published frame in manifest');
    let profile = (await req('GET', '/api/profile', null, pToken)).data.profile;
    const lockedEntry = profile.availableFrames
      .find((f) => f.id === 'frame_test_locked');
    assert(profile.availableFrames.length === 81 && lockedEntry &&
      lockedEntry.owned === false,
      'published frame in profile availableFrames, not owned');
    const equipLocked = await req('POST', '/api/profile/frame',
      { avatarFrame: 'frame_test_locked' }, pToken);
    assert(equipLocked.status === 403, 'locked custom frame equip rejected');
    const buyLocked = await req('POST', '/api/profile/frame',
      { avatarFrame: 'frame_test_locked', buy: true }, pToken);
    assert(buyLocked.status === 403,
      'level-locked frame cannot be bought past its gate');

    // edit + preview reflects
    const edited = await req('PUT',
      '/api/admin/content/frame/frame_test_locked',
      { item: { nameMy: 'ပြင်ထားသော ဘောင်' } }, admin);
    assert(edited.status === 200 &&
      edited.data.item.nameMy === 'ပြင်ထားသော ဘောင်' &&
      edited.data.item.unlockLevel === 50,
      'partial PUT edits custom frame, keeps other fields');
    const preview = await req('GET',
      '/api/admin/content/preview?kind=frame&id=frame_test_locked',
      null, admin);
    assert(preview.data.item.nameMy === 'ပြင်ထားသော ဘောင်' &&
      !!preview.data.item.unlockConditionMy,
      'preview reflects edit with unlock condition');
    const dup = await req('POST', '/api/admin/content', {
      kind: 'outfit',
      item: { id: 'frame_test_locked', nameMy: 'x', price: 10 },
    }, admin);
    assert(dup.status === 409, 'custom id reuse across kinds 409');

    // ---------- priced custom frame purchase ----------
    const priced = await req('POST', '/api/admin/content', {
      kind: 'frame', active: true,
      item: { id: 'frame_test_gold', nameMy: 'ရွှေစမ်းဘောင်',
        unlockType: 'price', price: 1500, effect: 'gold_flow',
        animated: true, colors: ['#d4af37', '#fde68a'] },
    }, admin);
    assert(priced.status === 201 && priced.data.active === true,
      'priced frame created active');
    const equipNoBuy = await req('POST', '/api/profile/frame',
      { avatarFrame: 'frame_test_gold' }, pToken);
    assert(equipNoBuy.status === 403 && equipNoBuy.data.price === 1500,
      'priced frame equip without buy rejected with price');
    const buyFrame = await req('POST', '/api/profile/frame',
      { avatarFrame: 'frame_test_gold', buy: true }, pToken);
    balance -= 1500;
    assert(buyFrame.status === 200 && buyFrame.data.charged === 1500 &&
      buyFrame.data.goldCoins === balance &&
      buyFrame.data.profile.avatarFrame === 'frame_test_gold' &&
      buyFrame.data.profile.availableFrames
        .find((f) => f.id === 'frame_test_gold').owned === true,
      'buy:true deducts 1500, owns and equips frame');
    const reequip = await req('POST', '/api/profile/frame',
      { avatarFrame: 'frame_test_gold', buy: true }, pToken);
    assert(reequip.status === 200 && reequip.data.charged === 0 &&
      reequip.data.goldCoins === balance,
      're-equip owned frame charges nothing');

    // ---------- custom outfit purchase ----------
    const outfit = await req('POST', '/api/admin/content', {
      kind: 'outfit', active: true,
      item: { id: 'outfit_test_royal', nameMy: 'တော်ဝင် စမ်းဝတ်စုံ',
        tier: 'rare', price: 1234, primary: '#7f1d1d',
        secondary: '#d4af37', accent: '#fde68a', pattern: 'embroidery' },
    }, admin);
    assert(outfit.status === 201, 'custom outfit created');
    profile = (await req('GET', '/api/profile', null, pToken)).data.profile;
    assert(profile.outfits.length === 121 &&
      profile.outfits.some((o) => o.id === 'outfit_test_royal' &&
        o.price === 1234 && o.owned === false && o.free === false),
      'custom outfit in profile catalog');
    const buyOutfit = await req('POST', '/api/profile/outfit',
      { outfitId: 'outfit_test_royal' }, pToken);
    balance -= 1234;
    assert(buyOutfit.status === 200 && buyOutfit.data.charged === 1234 &&
      buyOutfit.data.goldCoins === balance &&
      buyOutfit.data.profile.equippedOutfit === 'outfit_test_royal',
      'custom outfit buy deducts its price and equips');

    // ---------- custom character price ----------
    const firstChar = await req('POST', '/api/profile/character',
      { characterId: 'laung_chi' }, pToken);
    assert(firstChar.status === 200 && firstChar.data.charged === 0,
      'first character free');
    const character = await req('POST', '/api/admin/content', {
      kind: 'character', active: true,
      item: { id: 'char_test_hero', nameMy: 'စမ်းသူရဲကောင်း',
        gender: 'female', price: 2222, descMy: 'စမ်းသပ် ဇာတ်ကောင်' },
    }, admin);
    assert(character.status === 201, 'custom character created');
    manifest = (await req('GET', '/api/social/manifest')).data;
    assert(manifest.characters.length === 11 &&
      manifest.characters.some((c) => c.id === 'char_test_hero' &&
        c.price === 2222),
      'custom character in manifest with its price');
    const buyChar = await req('POST', '/api/profile/character',
      { characterId: 'char_test_hero' }, pToken);
    balance -= 2222;
    assert(buyChar.status === 200 && buyChar.data.charged === 2222 &&
      buyChar.data.goldCoins === balance &&
      buyChar.data.profile.equippedCharacter === 'char_test_hero' &&
      buyChar.data.profile.characters
        .find((c) => c.id === 'char_test_hero').price === 2222,
      'custom character buy deducts custom price (not 8666)');

    // ---------- custom themes ----------
    await req('POST', '/api/admin/content', {
      kind: 'theme', active: true,
      item: { id: 'theme_test_free', nameMy: 'စမ်း Theme',
        unlockLevel: 0, liveAnimation: true, colors: ['#0891b2'] },
    }, admin);
    await req('POST', '/api/admin/content', {
      kind: 'theme', active: true,
      item: { id: 'theme_test_locked', nameMy: 'သော့ခတ် Theme',
        unlockLevel: 50 },
    }, admin);
    const equipTheme = await req('POST', '/api/profile/theme',
      { themeId: 'theme_test_free' }, pToken);
    assert(equipTheme.status === 200 &&
      equipTheme.data.profile.profileTheme === 'theme_test_free',
      'custom theme (unlockLevel 0) equips');
    const equipLockedTheme = await req('POST', '/api/profile/theme',
      { themeId: 'theme_test_locked' }, pToken);
    assert(equipLockedTheme.status === 403,
      'locked custom theme equip rejected');

    // ---------- announcement ----------
    const ann = await req('POST', '/api/admin/content', {
      kind: 'announcement',
      item: { id: 'ann_test_event', titleMy: 'ပွဲတော် ကြေညာချက်',
        bodyMy: 'စမ်းသပ် ကြေညာချက် အကြောင်းအရာ' },
    }, admin);
    assert(ann.status === 201 && ann.data.active === false,
      'announcement created as draft');
    let anns = (await req('GET', '/api/announcements')).data.announcements;
    assert(!anns.some((a) => a.id === 'ann_test_event'),
      'draft announcement not served');
    await req('POST', '/api/admin/content/announcement/ann_test_event/publish',
      { active: true }, admin);
    await req('POST', '/api/admin/content', {
      kind: 'announcement', active: true,
      item: { id: 'ann_test_future', titleMy: 'အနာဂတ်',
        bodyMy: 'နောက်မှ ပေါ်မည်',
        startsAt: new Date(Date.UTC(2027, 5, 1)).toISOString() },
    }, admin);
    anns = (await req('GET', '/api/announcements')).data.announcements;
    assert(anns.some((a) => a.id === 'ann_test_event' &&
        a.titleMy === 'ပွဲတော် ကြေညာချက်') &&
      !anns.some((a) => a.id === 'ann_test_future'),
      'published announcement served, future one held back');
    manifest = (await req('GET', '/api/social/manifest')).data;
    assert(manifest.announcements.some((a) => a.id === 'ann_test_event'),
      'announcement also in manifest');

    const list = await req('GET', '/api/admin/content?kind=frame',
      null, admin);
    assert(list.status === 200 && list.data.items.length === 2 &&
      list.data.items.every((i) => i.kind === 'frame'),
      'admin content list filters by kind');

    // ---------- app updates ----------
    let av = (await req('GET', '/api/app-version')).data;
    assert(av.versionCode === 17 && av.source === 'config',
      'app-version config defaults before any update');
    const badUpdate = await req('POST', '/api/admin/app-updates',
      { versionCode: 18, versionName: '3.0',
        apkUrl: 'http://example.com/a.apk' }, admin);
    assert(badUpdate.status === 400, 'non-https apkUrl rejected');
    const draft = await req('POST', '/api/admin/app-updates', {
      versionCode: 18, versionName: '3.0-test',
      changelogMy: 'အသစ်များ ပါဝင်သည်',
      apkUrl: 'https://example.com/fixmaster-18.apk',
    }, admin);
    assert(draft.status === 201 && draft.data.update.status === 'draft' &&
      draft.data.update.rolloutPercent === 100,
      'app update created as draft');
    av = (await req('GET', '/api/app-version')).data;
    assert(av.versionCode === 17, 'draft update not in app-version');
    const draftId = draft.data.update.id;
    const editedUpdate = await req('PUT',
      '/api/admin/app-updates/' + draftId,
      { changelogMy: 'ပြင်ထားသော မှတ်ချက်' }, admin);
    assert(editedUpdate.status === 200 &&
      editedUpdate.data.update.changelogMy === 'ပြင်ထားသော မှတ်ချက်' &&
      editedUpdate.data.update.versionCode === 18,
      'app update partial PUT');
    await req('POST', '/api/admin/app-updates/' + draftId + '/publish',
      {}, admin);
    av = (await req('GET', '/api/app-version')).data;
    assert(av.versionCode === 18 && av.versionName === '3.0-test' &&
      av.notesMy === 'ပြင်ထားသော မှတ်ချက်' &&
      av.apkUrl === 'https://example.com/fixmaster-18.apk' &&
      av.mandatory === false && av.updateAvailable === true &&
      av.minSupportedVersionCode === 16,
      'published update served by app-version');

    const rollout = await req('POST', '/api/admin/app-updates', {
      versionCode: 19, versionName: '3.1-test', changelogMy: 'rollout',
      apkUrl: 'https://example.com/fixmaster-19.apk', rolloutPercent: 0,
    }, admin);
    const rolloutId = rollout.data.update.id;
    await req('POST', '/api/admin/app-updates/' + rolloutId + '/publish',
      {}, admin);
    av = (await req('GET', '/api/app-version')).data;
    assert(av.versionCode === 19 && av.updateAvailable === true &&
      av.rolloutPercent === 0,
      'no identifier: update reported available with rolloutPercent');
    av = (await req('GET', '/api/app-version?gameId=PR-TEST-0001')).data;
    assert(av.updateAvailable === false && av.versionCode === 0,
      'rollout 0% with gameId: updateAvailable false, versionCode 0');
    av = (await req('GET', '/api/app-version?device=device-abc')).data;
    assert(av.updateAvailable === false && av.versionCode === 0,
      'rollout 0% with device: updateAvailable false');

    const forced = await req('POST', '/api/admin/app-updates', {
      versionCode: 20, versionName: '3.2-test', changelogMy: 'force',
      apkUrl: 'https://example.com/fixmaster-20.apk',
      rolloutPercent: 0, forceUpdate: true,
    }, admin);
    const forcedId = forced.data.update.id;
    await req('POST', '/api/admin/app-updates/' + forcedId + '/publish',
      {}, admin);
    av = (await req('GET', '/api/app-version?gameId=PR-TEST-0001')).data;
    assert(av.versionCode === 20 && av.updateAvailable === true &&
      av.mandatory === true,
      'force update bypasses rollout');

    const rollback = await req('POST',
      '/api/admin/app-updates/' + forcedId + '/rollback', {}, admin);
    assert(rollback.status === 200 &&
      rollback.data.current.versionCode === 19,
      'rollback re-publishes previous update');
    av = (await req('GET', '/api/app-version')).data;
    assert(av.versionCode === 19, 'app-version back to 19 after rollback');
    await req('POST', '/api/admin/app-updates/' + rolloutId + '/unpublish',
      {}, admin);
    av = (await req('GET', '/api/app-version')).data;
    assert(av.versionCode === 18,
      'unpublish current reveals previous published');
    await req('POST', '/api/admin/app-updates/' + draftId + '/rollback',
      {}, admin);
    av = (await req('GET', '/api/app-version')).data;
    assert(av.versionCode === 17 && av.source === 'config',
      'rollback with no previous returns to config defaults');
    const updatesList = await req('GET', '/api/admin/app-updates',
      null, admin);
    assert(updatesList.data.updates.length === 3 &&
      updatesList.data.currentPublishedId === null,
      'admin app-updates list');

    // ---------- audit ----------
    const auditRows = (await req('GET', '/api/admin/audit?limit=200',
      null, admin)).data.audit;
    const actions = new Set(auditRows.map((a) => a.action));
    for (const action of ['content_create', 'content_update',
        'content_publish', 'app_update_create', 'app_update_update',
        'app_update_publish', 'app_update_unpublish',
        'app_update_rollback']) {
      assert(actions.has(action), 'audit has ' + action);
    }

    // ---------- cleanup: deactivate everything ----------
    for (const [kind, id] of [
      ['frame', 'frame_test_locked'], ['frame', 'frame_test_gold'],
      ['outfit', 'outfit_test_royal'], ['character', 'char_test_hero'],
      ['theme', 'theme_test_free'], ['theme', 'theme_test_locked'],
      ['announcement', 'ann_test_event'],
      ['announcement', 'ann_test_future'],
    ]) {
      const r = await req('DELETE',
        '/api/admin/content/' + kind + '/' + id, null, admin);
      assert(r.status === 200 && r.data.active === false,
        'cleanup deactivate ' + kind + '/' + id);
    }
    manifest = (await req('GET', '/api/social/manifest')).data;
    assert(manifest.frames.length === 80 &&
      manifest.outfits.length === 120 &&
      manifest.characters.length === 10 &&
      !manifest.announcements.some((a) => a.id === 'ann_test_event'),
      'catalogs back to built-ins after cleanup');
    anns = (await req('GET', '/api/announcements')).data.announcements;
    assert(!anns.some((a) => a.id === 'ann_test_event'),
      'announcement gone after cleanup');


    // ---------- admin client aliases (Web + Native) ----------
    // unlockType/effect/color/tier aliases normalize to canonical.
    const aliasFrame = await req('POST', '/api/admin/content', {
      kind: 'frame', active: true,
      item: { id: 'frame_alias_coins', nameMy: 'Alias ဘောင်',
        unlockType: 'coins', price: 777, effect: 'glow',
        color1: '#111111', color2: '#222222', color3: '#333333',
        tier: 'mythic' },
    }, admin);
    assert(aliasFrame.status === 201 &&
      aliasFrame.data.item.unlockType === 'price' &&
      aliasFrame.data.item.effect === 'spin_glow' &&
      aliasFrame.data.item.animated === true &&
      aliasFrame.data.item.colors.join(',') ===
        '#111111,#222222,#333333' &&
      aliasFrame.data.item.quality === 'legend',
      'aliases coins/glow/color1-3/mythic normalize (frame)');
    for (const [alias, canonical, level] of [
      ['free', 'starter', 0], ['level', 'game_level', 7],
      ['milestone', 'game_level', 7], ['premium', 'random_reward', 7],
      ['event', 'random_reward', 7],
    ]) {
      const r = await req('POST', '/api/admin/content', {
        kind: 'frame',
        item: { id: 'frame_alias_' + alias, nameMy: 'Alias ' + alias,
          unlockType: alias, unlockLevel: 7, price: 500,
          effect: alias === 'free' ? 'rainbow' : 'pulse' },
      }, admin);
      assert(r.status === 201 &&
        r.data.item.unlockType === canonical &&
        r.data.item.unlockLevel === level &&
        r.data.item.effect ===
          (alias === 'free' ? 'aurora' : 'sparkle') &&
        (alias !== 'free' || r.data.item.price === 0),
        'unlockType alias ' + alias + ' -> ' + canonical);
    }
    const aliasOutfit = await req('POST', '/api/admin/content', {
      kind: 'outfit', active: true,
      item: { id: 'outfit_alias_epic', nameMy: 'Alias ဝတ်စုံ',
        unlockType: 'coins', tier: 'epic', price: 4321,
        color1: '#101010', color2: '#202020', color3: '#303030' },
    }, admin);
    assert(aliasOutfit.status === 201 &&
      aliasOutfit.data.item.tier === 'special' &&
      aliasOutfit.data.item.primary === '#101010' &&
      aliasOutfit.data.item.price === 4321,
      'aliases epic->special + color1-3 (outfit)');
    const aliasOutfit2 = await req('POST', '/api/admin/content', {
      kind: 'outfit',
      item: { id: 'outfit_alias_legendary', nameMy: 'Alias ဝတ်စုံ ၂',
        tier: 'legendary' },
    }, admin);
    assert(aliasOutfit2.data.item.tier === 'legend' &&
      aliasOutfit2.data.item.price === 8888,
      'alias legendary->legend with tier price');
    const aliasAnn = await req('POST', '/api/admin/content', {
      kind: 'announcement', active: true,
      item: { id: 'ann_alias_msg', titleMy: 'Alias ကြေညာချက်',
        messageMy: 'messageMy ဖြင့် ပို့ထားသည်' },
    }, admin);
    assert(aliasAnn.status === 201 &&
      aliasAnn.data.item.bodyMy === 'messageMy ဖြင့် ပို့ထားသည်',
      'alias messageMy -> bodyMy (announcement)');
    anns = (await req('GET', '/api/announcements')).data.announcements;
    assert(anns.some((a) => a.id === 'ann_alias_msg'),
      'alias announcement served');

    // /:id route aliases (kind looked up by id)
    const putAlias = await req('PUT',
      '/api/admin/content/frame_alias_coins',
      { item: { nameMy: 'PUT alias ပြင်', color1: '#abcdef' } }, admin);
    assert(putAlias.status === 200 && putAlias.data.kind === 'frame' &&
      putAlias.data.item.nameMy === 'PUT alias ပြင်' &&
      putAlias.data.item.colors[0] === '#abcdef',
      'PUT /api/admin/content/:id edit alias');
    const postEditAlias = await req('POST',
      '/api/admin/content/frame_alias_coins',
      { item: { nameMy: 'POST alias ပြင်', effect: 'rainbow' } }, admin);
    assert(postEditAlias.status === 200 &&
      postEditAlias.data.item.nameMy === 'POST alias ပြင်' &&
      postEditAlias.data.item.effect === 'aurora',
      'POST /api/admin/content/:id edit alias');
    const unpubAlias = await req('POST',
      '/api/admin/content/frame_alias_coins/unpublish', {}, admin);
    assert(unpubAlias.status === 200 && unpubAlias.data.active === false,
      'POST /:id/unpublish alias');
    manifest = (await req('GET', '/api/social/manifest')).data;
    assert(!manifest.frames.some((f) => f.id === 'frame_alias_coins'),
      'unpublished alias frame out of manifest');
    const pubAlias = await req('POST',
      '/api/admin/content/frame_alias_coins/publish', {}, admin);
    assert(pubAlias.status === 200 && pubAlias.data.active === true,
      'POST /:id/publish alias');
    const builtinAlias = await req('PUT',
      '/api/admin/content/frame_starter', { item: { nameMy: 'x' } }, admin);
    assert(builtinAlias.status === 409,
      'PUT /:id on built-in id 409');
    const missingAlias = await req('DELETE',
      '/api/admin/content/no_such_item_xyz', null, admin);
    assert(missingAlias.status === 404, 'DELETE /:id unknown id 404');
    const deleteAlias = await req('DELETE',
      '/api/admin/content/outfit_alias_epic', null, admin);
    assert(deleteAlias.status === 200 && deleteAlias.data.active === false,
      'DELETE /api/admin/content/:id alias');
    const postDeleteAlias = await req('POST',
      '/api/admin/content/ann_alias_msg/delete', {}, admin);
    assert(postDeleteAlias.status === 200 &&
      postDeleteAlias.data.active === false,
      'POST /:id/delete alias');
    const kindUnpub = await req('POST',
      '/api/admin/content/frame/frame_alias_coins/unpublish', {}, admin);
    assert(kindUnpub.status === 200 && kindUnpub.data.active === false,
      'POST /:kind/:id/unpublish also works');

    // app-update aliases: changelog/rollout/forceUpdate + POST edit
    const aliasUpdate = await req('POST', '/api/admin/app-updates', {
      versionCode: 21, versionName: '3.3-alias',
      changelog: 'alias changelog', rollout: 25, forceUpdate: false,
      apkUrl: 'https://example.com/fixmaster-21.apk',
    }, admin);
    assert(aliasUpdate.status === 201 &&
      aliasUpdate.data.update.changelogMy === 'alias changelog' &&
      aliasUpdate.data.update.rolloutPercent === 25 &&
      aliasUpdate.data.update.rollout === 25,
      'app update alias fields changelog/rollout accepted');
    const aliasUpdateId = aliasUpdate.data.update.id;
    const postEditUpdate = await req('POST',
      '/api/admin/app-updates/' + aliasUpdateId,
      { changelog: 'POST alias ပြင်', rollout: 50, forceUpdate: true },
      admin);
    assert(postEditUpdate.status === 200 &&
      postEditUpdate.data.update.changelogMy === 'POST alias ပြင်' &&
      postEditUpdate.data.update.rolloutPercent === 50 &&
      postEditUpdate.data.update.forceUpdate === true,
      'POST /api/admin/app-updates/:id edit alias');
    const putUpdate = await req('PUT',
      '/api/admin/app-updates/' + aliasUpdateId,
      { messageMy: 'messageMy changelog', rollout: 100,
        forceUpdate: false }, admin);
    assert(putUpdate.status === 200 &&
      putUpdate.data.update.changelogMy === 'messageMy changelog' &&
      putUpdate.data.update.rolloutPercent === 100,
      'PUT app update with messageMy alias');

    // alias cleanup
    for (const id of ['frame_alias_coins', 'frame_alias_free',
        'frame_alias_level', 'frame_alias_milestone',
        'frame_alias_premium', 'frame_alias_event',
        'outfit_alias_epic', 'outfit_alias_legendary', 'ann_alias_msg']) {
      await req('POST', '/api/admin/content/' + id + '/delete', {}, admin);
    }
    manifest = (await req('GET', '/api/social/manifest')).data;
    assert(manifest.frames.length === 80 &&
      manifest.outfits.length === 120,
      'catalogs back to built-ins after alias cleanup');

    console.log('\nadmin-content: ' + passed + ' passed');
  } finally {
    _test.resetNow();
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
