// Player Profile / Friends / Block / Chat / Milestone Rewards tests,
// including Admin Dashboard full control and payment-account privacy.
// Runs the real server in-process against a temporary SQLite DB.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prg-social-test-'));
process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.DATA_DIR = dataDir;
process.env.DATABASE_URL = '';
process.env.ADMIN_USERNAME = 'owner-social-test';
process.env.ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');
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
async function req(method, p, body, token, raw) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) return { status: res.status, headers: res.headers,
    buf: Buffer.from(await res.arrayBuffer()) };
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { _text: text }; }
  return { status: res.status, data, text };
}
let phoneSeq = 30000000;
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
  let clock = Date.UTC(2027, 0, 3, 0, 0, 0);
  _test.setNow(clock);
  const advanceMin = (m) => { clock += m * 60 * 1000; _test.setNow(clock); };
  const advanceDays = (d) => advanceMin(d * 24 * 60);

  try {
    const adminLogin = await req('POST', '/api/admin/login', {
      username: 'owner-social-test',
      password: process.env.ADMIN_PASSWORD });
    assert(adminLogin.status === 200, 'admin login');
    const admin = adminLogin.data.token;

    // ---------- profile basics ----------
    const a = await register('Aung Aung');
    const b = await register('Bee Bee');
    const c = await register('Cee Cee');
    assert(/^PR-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(a.player.gameId),
      'register assigns human-readable Game ID');
    assert(a.player.gameId !== b.player.gameId, 'Game IDs are unique');

    const noAuth = await req('GET', '/api/profile');
    assert(noAuth.status === 401, 'profile requires auth');

    const profA = await req('GET', '/api/profile', null, a.token);
    assert(profA.data.profile.gameId === a.player.gameId &&
      profA.data.profile.displayName === 'Aung Aung' &&
      profA.data.profile.hasPhoto === false &&
      profA.data.profile.ownedThemes.some((t) => t.id === 'default'),
      'own profile payload');
    assert(!('phone' in profA.data.profile) &&
      !JSON.stringify(profA.data.profile).includes(a.phone),
      'own profile payload has no phone number');

    const upd = await req('PUT', '/api/profile',
      { displayName: 'Aung Master', bio: 'ဖုန်းပြုပြင်သူ 🔧',
        showOnline: true, showLastSeen: false }, a.token);
    assert(upd.status === 200 &&
      upd.data.profile.displayName === 'Aung Master' &&
      upd.data.profile.privacy.showLastSeen === false,
      'profile update name/bio/privacy');

    const renameAgain = await req('PUT', '/api/profile',
      { displayName: 'Aung Two' }, a.token);
    assert(renameAgain.status === 403 &&
      renameAgain.data.code === 'NAME_CHANGE_CARD_REQUIRED',
      'second display name change requires Name Change Card');
    const badName = await req('PUT', '/api/profile',
      { displayName: 'x' }, b.token);
    assert(badName.status === 400, 'too-short display name rejected');
    const reserved = await req('PUT', '/api/profile',
      { displayName: 'Admin Official' }, b.token);
    assert(reserved.status === 400 &&
      reserved.data.code === 'NAME_NOT_ALLOWED',
      'reserved/impersonation name rejected');
    const phoneName = await req('PUT', '/api/profile',
      { displayName: 'Call 09123456789' }, b.token);
    assert(phoneName.status === 400, 'phone number in name rejected');
    const longBio = await req('PUT', '/api/profile',
      { bio: 'x'.repeat(161) }, b.token);
    assert(longBio.status === 400, 'over-long bio rejected');
    const unownedFrame = await req('PUT', '/api/profile',
      { avatarFrame: 'frame_level10' }, b.token);
    assert(unownedFrame.status === 403 &&
      unownedFrame.data.code === 'FRAME_NOT_OWNED',
      'cannot equip unowned frame');
    const unownedTheme = await req('PUT', '/api/profile',
      { profileTheme: 'live_animation_expert' }, b.token);
    assert(unownedTheme.status === 403, 'cannot select unowned theme');

    // ---------- profile photo ----------
    const badPhoto = await req('POST', '/api/profile/photo',
      { photoBase64: Buffer.from('not an image at all').toString('base64') },
      a.token);
    assert(badPhoto.status === 400 &&
      badPhoto.data.code === 'PHOTO_TYPE_NOT_ALLOWED',
      'non-image photo rejected by magic bytes');
    const bigPhoto = await req('POST', '/api/profile/photo',
      { photoBase64: Buffer.concat([PNG_1PX,
        Buffer.alloc(1024 * 1024)]).toString('base64') }, a.token);
    assert(bigPhoto.status === 413, 'photo over 1MB rejected');
    const mismatch = await req('POST', '/api/profile/photo',
      { photoBase64: PNG_1PX.toString('base64'),
        mimeType: 'image/jpeg' }, a.token);
    assert(mismatch.status === 400 &&
      mismatch.data.code === 'PHOTO_TYPE_MISMATCH',
      'declared mime mismatch rejected');
    const photo = await req('POST', '/api/profile/photo',
      { photoBase64: PNG_1PX.toString('base64') }, a.token);
    assert(photo.status === 200 && photo.data.hasPhoto === true,
      'PNG profile photo uploaded');
    const ownPhoto = await req('GET', '/api/profile/photo', null, a.token, true);
    assert(ownPhoto.status === 200 &&
      ownPhoto.headers.get('content-type') === 'image/png' &&
      ownPhoto.buf.equals(PNG_1PX), 'own photo served to owner');
    const anonPhoto = await req('GET',
      '/api/players/' + a.player.gameId + '/photo', null, null, true);
    assert(anonPhoto.status === 401, 'photo has no public access');
    const otherPhoto = await req('GET',
      '/api/players/' + a.player.gameId + '/photo', null, b.token, true);
    assert(otherPhoto.status === 200, 'authenticated player can view photo');

    // ---------- search / public profile privacy ----------
    const byPhone = await req('GET',
      '/api/players/search?q=' + encodeURIComponent(a.phone), null, b.token);
    assert(byPhone.status === 400 &&
      byPhone.data.code === 'SEARCH_BY_PHONE_NOT_ALLOWED',
      'search by phone number refused');
    const byGameId = await req('GET',
      '/api/players/search?q=' + a.player.gameId, null, b.token);
    assert(byGameId.data.players.length === 1 &&
      byGameId.data.players[0].gameId === a.player.gameId,
      'search by Game ID');
    const byName = await req('GET', '/api/players/search?q=Aung', null, b.token);
    assert(byName.data.players.some((p) => p.gameId === a.player.gameId),
      'search by display name');
    assert(!JSON.stringify(byName.data).includes(a.phone) &&
      !JSON.stringify(byName.data).includes('goldCoins'),
      'search results never expose phone/coins');
    const pub = await req('GET', '/api/players/' + a.player.gameId,
      null, b.token);
    assert(pub.data.profile.displayName === 'Aung Master' &&
      pub.data.profile.relationship === 'none' &&
      pub.data.profile.lastSeenAt === null &&
      !('phone' in pub.data.profile) && !('email' in pub.data.profile),
      'public profile privacy (last-seen hidden by setting)');
    const pubSelf = await req('GET', '/api/players/' + b.player.gameId,
      null, b.token);
    assert(pubSelf.data.profile.relationship === 'self', 'self relationship');

    // ---------- friends ----------
    const selfReq = await req('POST', '/api/friends/requests',
      { gameId: a.player.gameId }, a.token);
    assert(selfReq.status === 400, 'cannot friend self');
    const reqAB = await req('POST', '/api/friends/requests',
      { gameId: b.player.gameId }, a.token);
    assert(reqAB.status === 201 && reqAB.data.requestId > 0,
      'friend request sent');
    const dupReq = await req('POST', '/api/friends/requests',
      { gameId: b.player.gameId }, a.token);
    assert(dupReq.status === 201, 'repeat request is idempotent pending');
    const reverseReq = await req('POST', '/api/friends/requests',
      { gameId: a.player.gameId }, b.token);
    assert(reverseReq.status === 409 &&
      reverseReq.data.code === 'REQUEST_ALREADY_RECEIVED',
      'reverse pending request points to accept');
    const inboxB = await req('GET', '/api/friends/requests', null, b.token);
    assert(inboxB.data.incoming.length === 1 &&
      inboxB.data.incoming[0].profile.gameId === a.player.gameId,
      'incoming request listed');
    const wrongAccept = await req('POST',
      '/api/friends/requests/' + reqAB.data.requestId + '/accept',
      {}, a.token);
    assert(wrongAccept.status === 403, 'sender cannot accept own request');
    const accept = await req('POST',
      '/api/friends/requests/' + reqAB.data.requestId + '/accept',
      {}, b.token);
    assert(accept.status === 200 && accept.data.status === 'accepted',
      'friend request accepted');
    const friendsA = await req('GET', '/api/friends', null, a.token);
    assert(friendsA.data.friends.length === 1 &&
      friendsA.data.friends[0].gameId === b.player.gameId &&
      friendsA.data.friends[0].online === true,
      'friend list with online status');
    const againReq = await req('POST', '/api/friends/requests',
      { gameId: b.player.gameId }, a.token);
    assert(againReq.status === 409 &&
      againReq.data.code === 'ALREADY_FRIENDS', 'already friends conflict');

    // decline + cancel flows with C
    const reqAC = await req('POST', '/api/friends/requests',
      { gameId: c.player.gameId }, a.token);
    const decline = await req('POST',
      '/api/friends/requests/' + reqAC.data.requestId + '/decline',
      {}, c.token);
    assert(decline.data.status === 'declined', 'request declined');
    const reqCA = await req('POST', '/api/friends/requests',
      { gameId: a.player.gameId }, c.token);
    const cancel = await req('POST',
      '/api/friends/requests/' + reqCA.data.requestId + '/cancel',
      {}, c.token);
    assert(cancel.data.status === 'cancelled', 'request cancelled by sender');
    const reqCA2 = await req('POST', '/api/friends/requests',
      { gameId: a.player.gameId }, c.token);
    assert(reqCA2.status === 201, 're-request after cancel works');
    await req('POST',
      '/api/friends/requests/' + reqCA2.data.requestId + '/accept', {}, a.token);

    // ---------- chat ----------
    const chatNoFriend = await register('Dee Dee');
    const convNoFriend = await req('POST', '/api/chat/conversations',
      { gameId: chatNoFriend.player.gameId }, a.token);
    assert(convNoFriend.status === 403 &&
      convNoFriend.data.code === 'NOT_FRIENDS',
      'chat requires friendship');
    const conv = await req('POST', '/api/chat/conversations',
      { gameId: b.player.gameId }, a.token);
    assert(conv.status === 200 && conv.data.conversationId > 0,
      'conversation created with friend');
    const convAgain = await req('POST', '/api/chat/conversations',
      { gameId: a.player.gameId }, b.token);
    assert(convAgain.data.conversationId === conv.data.conversationId,
      'conversation get-or-create is shared');
    const cid = conv.data.conversationId;
    const msg1 = await req('POST',
      '/api/chat/conversations/' + cid + '/messages',
      { body: 'မင်္ဂလာပါ 😀🔧' }, a.token);
    assert(msg1.status === 201 && msg1.data.message.body.includes('😀'),
      'emoji chat message sent');
    const longMsg = await req('POST',
      '/api/chat/conversations/' + cid + '/messages',
      { body: 'x'.repeat(501) }, a.token);
    assert(longMsg.status === 400, 'over-long message rejected');
    const masked = await req('POST',
      '/api/chat/conversations/' + cid + '/messages',
      { body: 'this is shit talk' }, a.token);
    assert(masked.data.message.body === 'this is *** talk',
      'banned word masked in chat');
    const unreadB = await req('GET', '/api/chat/unread-count', null, b.token);
    assert(unreadB.data.unreadCount === 2, 'unread count for recipient');
    const msgsB = await req('GET',
      '/api/chat/conversations/' + cid + '/messages', null, b.token);
    assert(msgsB.data.messages.length === 2 &&
      msgsB.data.messages[0].mine === false, 'messages listed');
    const unreadB2 = await req('GET', '/api/chat/unread-count', null, b.token);
    assert(unreadB2.data.unreadCount === 0,
      'fetching messages marks read (receipt)');
    const msgsA = await req('GET',
      '/api/chat/conversations/' + cid + '/messages', null, a.token);
    assert(msgsA.data.messages[0].readAt !== null,
      'sender sees read receipt');
    for (let i = 0; i < 5; i++) {
      await req('POST', '/api/chat/conversations/' + cid + '/messages',
        { body: 'page ' + i }, b.token);
    }
    const page1 = await req('GET',
      '/api/chat/conversations/' + cid + '/messages?limit=3', null, a.token);
    assert(page1.data.messages.length === 3 && page1.data.hasMore === true &&
      page1.data.nextBefore > 0, 'chat pagination first page');
    const page2 = await req('GET',
      '/api/chat/conversations/' + cid + '/messages?limit=3&before=' +
      page1.data.nextBefore, null, a.token);
    assert(page2.data.messages.length === 3 &&
      page2.data.messages[2].id < page1.data.messages[0].id,
      'chat pagination older page');
    const outsider = await req('GET',
      '/api/chat/conversations/' + cid + '/messages', null, c.token);
    assert(outsider.status === 404, 'non-participant cannot read chat');
    const convList = await req('GET', '/api/chat/conversations', null, a.token);
    assert(convList.data.conversations.length === 1 &&
      convList.data.conversations[0].lastMessage.body === 'page 4',
      'conversation list with last message');

    // ---------- block (two-sided) ----------
    const blockC = await req('POST', '/api/blocks',
      { gameId: c.player.gameId }, a.token);
    assert(blockC.data.blocked === true, 'block applied');
    const friendsAfterBlock = await req('GET', '/api/friends', null, a.token);
    assert(!friendsAfterBlock.data.friends.some(
      (f) => f.gameId === c.player.gameId),
      'blocking removes friendship');
    const reqFromBlocked = await req('POST', '/api/friends/requests',
      { gameId: a.player.gameId }, c.token);
    assert(reqFromBlocked.status === 403 &&
      reqFromBlocked.data.code === 'BLOCKED',
      'blocked player cannot send friend request');
    const reqToBlocked = await req('POST', '/api/friends/requests',
      { gameId: c.player.gameId }, a.token);
    assert(reqToBlocked.status === 403,
      'blocker cannot send request either (two-sided)');
    const searchBlocked = await req('GET',
      '/api/players/search?q=' + c.player.gameId, null, a.token);
    assert(searchBlocked.data.players.length === 0,
      'blocked player hidden from search');
    const pubBlockedBy = await req('GET',
      '/api/players/' + a.player.gameId, null, c.token);
    assert(pubBlockedBy.status === 404,
      'blocked-by player cannot view profile');
    const tradeOfferBlocked = await req('POST', '/api/trade/offers',
      { recipientId: c.player.id, initiatorCoins: 0, recipientCoins: 0,
        initiatorItems: [], recipientItems: [] }, a.token);
    assert(tradeOfferBlocked.status === 403,
      'trade offer refused while blocked');
    const blocksList = await req('GET', '/api/blocks', null, a.token);
    assert(blocksList.data.blocks.length === 1 &&
      blocksList.data.blocks[0].gameId === c.player.gameId,
      'block list');
    const unblock = await req('POST',
      '/api/blocks/' + c.player.gameId + '/unblock', {}, a.token);
    assert(unblock.data.blocked === false, 'unblock works');

    // block stops existing chat both ways
    await req('POST', '/api/blocks', { gameId: b.player.gameId }, b.token)
      .catch(() => {});
    const blockB = await req('POST', '/api/blocks',
      { gameId: a.player.gameId }, b.token);
    assert(blockB.data.blocked === true, 'B blocks A');
    const chatBlocked = await req('POST',
      '/api/chat/conversations/' + cid + '/messages',
      { body: 'hello?' }, a.token);
    assert(chatBlocked.status === 403 &&
      chatBlocked.data.code === 'BLOCKED',
      'chat refused while blocked');
    const photoBlocked = await req('GET',
      '/api/players/' + a.player.gameId + '/photo', null, b.token, true);
    assert(photoBlocked.status === 404,
      'blocked player cannot view photo');
    await req('DELETE', '/api/blocks/' + a.player.gameId, null, b.token);
    // friendship was removed by block; re-friend for later report test
    const reReq = await req('POST', '/api/friends/requests',
      { gameId: b.player.gameId }, a.token);
    await req('POST', '/api/friends/requests/' + reReq.data.requestId +
      '/accept', {}, b.token);
    const chatAgain = await req('POST',
      '/api/chat/conversations/' + cid + '/messages',
      { body: 'back again 🙏' }, a.token);
    assert(chatAgain.status === 201, 'chat works after unblock + re-friend');

    // ---------- reports + admin chat privacy ----------
    const badReport = await req('POST', '/api/reports',
      { gameId: b.player.gameId, category: 'nonsense' }, a.token);
    assert(badReport.status === 400, 'invalid report category rejected');
    const profileReport = await req('POST', '/api/reports',
      { gameId: c.player.gameId, category: 'inappropriate_profile',
        details: 'bad bio', contextType: 'profile' }, a.token);
    assert(profileReport.status === 201, 'profile report filed');
    const chatReport = await req('POST', '/api/reports',
      { gameId: a.player.gameId, category: 'inappropriate_chat',
        details: 'see message', contextType: 'chat_message',
        contextId: chatAgain.data.message.id }, b.token);
    assert(chatReport.status === 201, 'chat report filed with context');
    const fakeContext = await req('POST', '/api/reports',
      { gameId: b.player.gameId, category: 'inappropriate_chat',
        contextType: 'chat_message',
        contextId: chatAgain.data.message.id }, a.token);
    assert(fakeContext.status === 400,
      'report context must be a message from the reported player');
    const adminReports = await req('GET', '/api/admin/reports?status=open',
      null, admin);
    assert(adminReports.data.reports.length >= 2 &&
      adminReports.data.reports.some(
        (r) => r.reportId === chatReport.data.reportId),
      'admin report queue');
    const adminChatNoCtx = await req('GET',
      '/api/admin/reports/' + profileReport.data.reportId + '/chat',
      null, admin);
    assert(adminChatNoCtx.status === 403 &&
      adminChatNoCtx.data.code === 'NO_CHAT_CONTEXT',
      'admin cannot read chat without chat report context');
    const adminChat = await req('GET',
      '/api/admin/reports/' + chatReport.data.reportId + '/chat',
      null, admin);
    assert(adminChat.status === 200 &&
      adminChat.data.messages.some((m) => m.reported === true),
      'admin reads reported chat segment only');
    const review = await req('POST',
      '/api/admin/reports/' + chatReport.data.reportId + '/review',
      { status: 'actioned', note: 'warned' }, admin);
    assert(review.data.status === 'actioned', 'admin reviews report');
    const myReports = await req('GET', '/api/reports/mine', null, b.token);
    assert(myReports.data.reports[0].status === 'actioned',
      'reporter sees review outcome');

    // ---------- admin profile moderation ----------
    const modPhoto = await req('POST',
      '/api/admin/players/' + a.player.id + '/profile-moderation',
      { action: 'block_photo', reason: 'inappropriate' }, admin);
    assert(modPhoto.status === 200 &&
      modPhoto.data.profile.hasPhoto === false,
      'admin removes + blocks photo');
    const reupload = await req('POST', '/api/profile/photo',
      { photoBase64: PNG_1PX.toString('base64') }, a.token);
    assert(reupload.status === 403 &&
      reupload.data.code === 'PHOTO_BLOCKED',
      'blocked photo cannot be re-uploaded');
    await req('POST', '/api/admin/players/' + a.player.id +
      '/profile-moderation', { action: 'unblock_photo' }, admin);
    const reupload2 = await req('POST', '/api/profile/photo',
      { photoBase64: PNG_1PX.toString('base64') }, a.token);
    assert(reupload2.status === 200, 'photo upload after admin unblock');
    const modName = await req('POST',
      '/api/admin/players/' + c.player.id + '/profile-moderation',
      { action: 'reset_name', reason: 'offensive' }, admin);
    assert(/^Player /.test(modName.data.profile.displayName),
      'admin resets display name to placeholder');

    // ---------- milestone rewards ----------
    const m0 = await req('GET', '/api/rewards/milestones', null, a.token);
    assert(m0.data.milestones.length === 7 &&
      m0.data.milestones.every((m) => !m.eligible && !m.claimed),
      'milestone list before progress');
    const earlyClaim = await req('POST', '/api/rewards/claim',
      { level: 10 }, a.token);
    assert(earlyClaim.status === 403 &&
      earlyClaim.data.code === 'MILESTONE_NOT_REACHED',
      'cannot claim before reaching level');
    const badClaim = await req('POST', '/api/rewards/claim',
      { level: 11 }, a.token);
    assert(badClaim.status === 400, 'invalid milestone level rejected');

    async function completeLevels(token, from, to, tag) {
      for (let level = from; level <= to; level++) {
        const r = await req('POST', '/api/level-result', {
          level, phoneTier: 'budget', outcome: 'success', stars: 3,
          score: 500, timeSec: 60, mistakes: 0,
          clientResultId: tag + '-' + level,
        }, token);
        assert(r.status === 200, 'complete level ' + level);
        if (level % 40 === 0) advanceMin(2);
      }
    }
    await completeLevels(a.token, 1, 10, 'soc-a');
    const claim10 = await req('POST', '/api/rewards/claim',
      { level: 10 }, a.token);
    assert(claim10.status === 200 && claim10.data.alreadyClaimed === false &&
      claim10.data.granted.items[0].frame.id === 'frame_level10',
      'level 10 frame claimed');
    const claim10Again = await req('POST', '/api/rewards/claim',
      { level: 10 }, a.token);
    assert(claim10Again.data.alreadyClaimed === true,
      'repeat claim idempotent');
    const profFrame = await req('PUT', '/api/profile',
      { avatarFrame: 'frame_level10' }, a.token);
    assert(profFrame.data.profile.avatarFrame === 'frame_level10',
      'claimed frame can be equipped');
    const removeFrame = await req('PUT', '/api/profile',
      { avatarFrame: null }, a.token);
    assert(removeFrame.data.profile.avatarFrame === null,
      'frame can be removed');
    await req('PUT', '/api/profile',
      { avatarFrame: 'frame_level10' }, a.token);

    await completeLevels(a.token, 11, 100, 'soc-a');
    const coinsBefore = (await req('GET', '/api/me', null, a.token))
      .data.goldCoins;
    for (const level of [20, 50, 60]) {
      const r = await req('POST', '/api/rewards/claim', { level }, a.token);
      assert(r.status === 200 && r.data.alreadyClaimed === false,
        'claim level ' + level);
      if (level === 60) {
        assert(r.data.granted.items[0].type === 'repair_tool' &&
          r.data.inventory.some(
            (i) => i.sku === 'precision-screwdriver-set-professional'),
          'level 60 free repair tool in inventory');
      }
    }
    const claim70 = await req('POST', '/api/rewards/claim',
      { level: 70 }, a.token);
    assert(claim70.data.goldCoins === coinsBefore + 3000,
      'level 70 grants 3000 Gold Coins');
    const claim70Again = await req('POST', '/api/rewards/claim',
      { level: 70 }, a.token);
    assert(claim70Again.data.alreadyClaimed === true &&
      claim70Again.data.goldCoins === coinsBefore + 3000,
      'level 70 coins not paid twice');
    const claim90 = await req('POST', '/api/rewards/claim',
      { level: 90 }, a.token);
    assert(claim90.data.granted.items[0].type === 'random_spare_part' &&
      claim90.data.granted.items[0].item.category === 'spare_parts',
      'level 90 random spare part granted by server');
    const claim100 = await req('POST', '/api/rewards/claim',
      { level: 100 }, a.token);
    const types100 = claim100.data.granted.items.map((i) => i.type);
    assert(types100.includes('avatar_frame') &&
      types100.includes('profile_theme') &&
      types100.includes('gold_coins') &&
      claim100.data.goldCoins === coinsBefore + 3000 + 10000,
      'level 100 expert frame + live theme + 10000 coins');
    const themeSet = await req('PUT', '/api/profile',
      { profileTheme: 'live_animation_expert',
        avatarFrame: 'frame_level100_expert' }, a.token);
    assert(themeSet.data.profile.profileTheme === 'live_animation_expert' &&
      themeSet.data.profile.avatarFrame === 'frame_level100_expert',
      'expert theme/frame equipped');
    const txs = await req('GET', '/api/me/coin-transactions?limit=50',
      null, a.token);
    const milestoneTxs = txs.data.transactions.filter(
      (t) => t.type === 'milestone_reward');
    assert(milestoneTxs.length === 2 &&
      milestoneTxs.some((t) => t.amount === 3000) &&
      milestoneTxs.some((t) => t.amount === 10000),
      'milestone coins in transaction history');
    const mDone = await req('GET', '/api/rewards/milestones', null, a.token);
    assert(mDone.data.milestones.every((m) => m.claimed && m.eligible),
      'all milestones claimed');

    // admin reward config + claims
    const cfg = await req('GET', '/api/admin/rewards/config', null, admin);
    assert(cfg.data.config.levels['70'].coins === 3000,
      'admin reads reward config');
    const cfgPut = await req('PUT', '/api/admin/rewards/config',
      { levels: { 70: { coins: 3500 } } }, admin);
    assert(cfgPut.data.config.levels['70'].coins === 3500,
      'admin edits reward config');
    await req('PUT', '/api/admin/rewards/config',
      { levels: { 70: { coins: 3000 } } }, admin);
    const adminClaims = await req('GET',
      '/api/admin/rewards/claims?gameId=' + a.player.gameId, null, admin);
    assert(adminClaims.data.claims.length === 7,
      'admin sees claim history');

    // ---------- admin full player control ----------
    const full = await req('GET',
      '/api/admin/players/' + a.player.id + '/full', null, admin);
    assert(full.status === 200 &&
      full.data.player.gameId === a.player.gameId &&
      full.data.player.completedLevels === 100 &&
      full.data.friends.length >= 1 &&
      full.data.milestoneClaims.length === 7 &&
      full.data.coinTransactions.length > 0 &&
      full.data.inventory.length > 0 &&
      Array.isArray(full.data.trades) &&
      Array.isArray(full.data.coinOrders) &&
      full.data.reports.length >= 1,
      'admin full player view covers all data');
    assert(!JSON.stringify(full.data).includes('pass_hash') &&
      !JSON.stringify(full.data).includes('secret1') &&
      !JSON.stringify(full.data).includes(a.phone),
      'admin full view never exposes password or full phone');
    const adminPhoto = await req('GET',
      '/api/admin/players/' + a.player.id + '/photo', null, admin, true);
    assert(adminPhoto.status === 200, 'admin can view profile photo');
    const adminEdit = await req('PUT',
      '/api/admin/players/' + b.player.id + '/profile',
      { bio: 'admin set bio', avatarFrame: 'frame_level50_premium' },
      admin);
    assert(adminEdit.data.profile.bio === 'admin set bio' &&
      adminEdit.data.profile.avatarFrame === 'frame_level50_premium',
      'admin edits profile + grants frame');
    const revoke = await req('POST',
      '/api/admin/players/' + b.player.id + '/cosmetics',
      { action: 'revoke', frameId: 'frame_level50_premium' }, admin);
    assert(!revoke.data.ownedFrames.some(
      (f) => f.id === 'frame_level50_premium'),
      'admin revokes frame');
    const invAdjust = await req('POST',
      '/api/admin/players/' + b.player.id + '/inventory',
      { sku: 'tweezers-basic', quantity: 3, reason: 'test grant' }, admin);
    assert(invAdjust.data.inventory.some(
      (i) => i.sku === 'tweezers-basic' && i.quantity === 3),
      'admin adjusts inventory');
    const socialCtl = await req('POST',
      '/api/admin/players/' + a.player.id + '/social-control',
      { action: 'unfriend', gameId: b.player.gameId }, admin);
    assert(socialCtl.data.action === 'unfriend',
      'admin force-unfriends');
    const auditLog = await req('GET', '/api/admin/audit?limit=100',
      null, admin);
    const actions = auditLog.data.audit.map((x) => x.action);
    for (const expected of ['profile_moderation_block_photo',
      'report_review', 'report_chat_view', 'milestone_config_update',
      'admin_player_full_view', 'admin_profile_edit',
      'admin_inventory_adjust', 'admin_social_unfriend']) {
      assert(actions.includes(expected), 'audit log has ' + expected);
    }

    // ---------- payment accounts privacy ----------
    const pkgs = await req('GET', '/api/coin-packages', null, a.token);
    assert(!JSON.stringify(pkgs.data).includes('paymentAccounts'),
      'package list never contains payment accounts');
    const orderNoCfg = await req('POST', '/api/coin-orders',
      { packageId: pkgs.data.packages[0].id }, a.token);
    assert(orderNoCfg.status === 503 &&
      orderNoCfg.data.code === 'PAYMENT_NOT_CONFIGURED',
      'order refused until owner sets payment accounts in Admin');
    const paySet = await req('PUT', '/api/admin/payment-accounts', {
      wavepay: { number: '09000000001', name: 'Test Owner Wave' },
      kbzpay: { number: '09000000002', name: 'Test Owner Kpay' },
    }, admin);
    assert(paySet.status === 200, 'owner sets payment accounts in Admin');
    const order = await req('POST', '/api/coin-orders',
      { packageId: pkgs.data.packages[0].id }, a.token);
    assert(order.status === 201 &&
      order.data.order.paymentAccounts.wavepay.number === '09000000001' &&
      order.data.order.paymentAccounts.kbzpay.name === 'Test Owner Kpay',
      'authenticated player sees owner Kpay/WavePay after creating order');
    const anonOrder = await req('POST', '/api/coin-orders',
      { packageId: pkgs.data.packages[0].id });
    assert(anonOrder.status === 401,
      'unauthenticated cannot create order / see payment accounts');

    // ---------- unfriend + presence privacy ----------
    const hb = await req('POST', '/api/presence/heartbeat', {}, b.token);
    assert(hb.data.online === true, 'presence heartbeat');
    await req('PUT', '/api/profile', { showOnline: false }, b.token);
    const pubB = await req('GET', '/api/players/' + b.player.gameId,
      null, a.token);
    assert(pubB.data.profile.online === false,
      'showOnline off hides online status');
    advanceDays(8);
    const shopForCard = await req('GET', '/api/shop', null, a.token);
    const nameCard = shopForCard.data.items.find(
      (i) => i.sku === 'name-change-card');
    const buyNameCard = await req('POST', '/api/shop/buy',
      { itemId: nameCard.id, quantity: 1 }, a.token);
    assert(buyNameCard.status === 200, 'buy Name Change Card');
    const renameWithCard = await req('PUT', '/api/profile',
      { displayName: 'Aung Final' }, a.token);
    assert(renameWithCard.status === 200 &&
      renameWithCard.data.profile.nameChangeCards === 0,
      'name change allowed with Name Change Card (no cooldown)');

    // ---------- owner credits coins personally (custom amount) ----------
    // Admin session (12h) expired during the 8-day clock advance.
    const adminRelogin = await req('POST', '/api/admin/login', {
      username: 'owner-social-test',
      password: process.env.ADMIN_PASSWORD });
    assert(adminRelogin.status === 200, 'admin re-login');
    const admin2 = adminRelogin.data.token;
    const buyer = await register('Coin Buyer');
    const buyerOrder = await req('POST', '/api/coin-orders',
      { packageId: pkgs.data.packages[0].id }, buyer.token);
    const pkgCoins = buyerOrder.data.order.totalCoins;
    const coinsAtStart = (await req('GET', '/api/me', null, buyer.token))
      .data.goldCoins;
    const slip = Buffer.concat([PNG_1PX,
      Buffer.from('custom-credit-slip'), Buffer.alloc(200, 3)]).toString('base64');
    const submit = await req('POST',
      '/api/coin-orders/' + buyerOrder.data.order.id + '/submit', {
        paymentMethod: 'kbzpay', transactionId: 'TXN-CUSTOM-1',
        senderPhone: buyer.phone, slipImageBase64: slip,
        slipMime: 'image/png' }, buyer.token);
    assert(submit.status === 200, 'buyer submits slip');
    assert((await req('GET', '/api/me', null, buyer.token)).data.goldCoins ===
      coinsAtStart, 'coins not credited before owner approval');
    const customNoReason = await req('POST',
      '/api/admin/coin-orders/' + buyerOrder.data.order.id + '/approve',
      { customCoins: pkgCoins + 250 }, admin2);
    assert(customNoReason.status === 400 &&
      customNoReason.data.code === 'REASON_REQUIRED',
      'custom amount without reason refused');
    const customBad = await req('POST',
      '/api/admin/coin-orders/' + buyerOrder.data.order.id + '/approve',
      { customCoins: -5, reason: 'x' }, admin2);
    assert(customBad.status === 400, 'invalid custom amount refused');
    const customApprove = await req('POST',
      '/api/admin/coin-orders/' + buyerOrder.data.order.id + '/approve',
      { customCoins: pkgCoins + 250, reason: 'bonus for loyal player' },
      admin2);
    assert(customApprove.status === 200 &&
      customApprove.data.creditedCoins === pkgCoins + 250 &&
      customApprove.data.order.creditedCoins === pkgCoins + 250 &&
      customApprove.data.goldCoins === coinsAtStart + pkgCoins + 250,
      'owner credits custom coin amount');
    const customAgain = await req('POST',
      '/api/admin/coin-orders/' + buyerOrder.data.order.id + '/approve',
      { customCoins: 9999, reason: 'again' }, admin2);
    assert(customAgain.data.alreadyApproved === true &&
      customAgain.data.goldCoins === coinsAtStart + pkgCoins + 250,
      'double approve never double-credits');
    const buyerTxs = await req('GET',
      '/api/me/coin-transactions?limit=10', null, buyer.token);
    assert(buyerTxs.data.transactions.some((t) =>
      t.type === 'coin_purchase' && t.amount === pkgCoins + 250 &&
      t.reason.includes(buyerOrder.data.order.orderCode) &&
      t.reason.includes('bonus for loyal player')),
      'custom credit recorded in coin transactions with reason + order code');
    const notif = await req('GET', '/api/me/notifications', null, buyer.token);
    assert(notif.data.notifications.some((n) =>
      n.type === 'coin_order_approved' &&
      n.creditedCoins === pkgCoins + 250 &&
      n.message.includes(String(pkgCoins + 250))),
      'player notified of credited coins');
    const revokeNoReason = await req('POST',
      '/api/admin/coin-orders/' + buyerOrder.data.order.id + '/refund',
      {}, admin2);
    assert(revokeNoReason.status === 400, 'revoke requires reason');
    const revokeCoins = await req('POST',
      '/api/admin/coin-orders/' + buyerOrder.data.order.id + '/refund',
      { reason: 'credited by mistake' }, admin2);
    assert(revokeCoins.status === 200 &&
      revokeCoins.data.deducted === pkgCoins + 250 &&
      revokeCoins.data.goldCoins === coinsAtStart,
      'revoke deducts the credited custom amount');
    const revokeAgain = await req('POST',
      '/api/admin/coin-orders/' + buyerOrder.data.order.id + '/refund',
      { reason: 'again' }, admin2);
    assert(revokeAgain.data.alreadyRefunded === true &&
      revokeAgain.data.goldCoins === coinsAtStart,
      'double revoke idempotent');
    const audit2 = await req('GET', '/api/admin/audit?limit=100', null, admin2);
    assert(audit2.data.audit.some((x) =>
      x.action === 'coin_order_approve' &&
      x.details.creditedCoins === pkgCoins + 250 &&
      x.details.customAmount === true) &&
      audit2.data.audit.some((x) => x.action === 'coin_order_refund' &&
        x.details.creditedCoins === pkgCoins + 250),
      'custom credit + revoke in audit log');

    // FixMaster naming
    const cv = await req('GET', '/api/content-version');
    assert(cv.data.gameName === 'FixMaster' &&
      cv.data.gameSubtitle === 'ဖုန်းပြုပြင်ရေးဂိမ်း',
      'content-version carries FixMaster name');
    const cert = await req('GET', '/api/certificate', null, a.token);
    assert(cert.data.certificate.gameName === 'FixMaster' &&
      cert.data.certificate.title.includes('FixMaster'),
      'certificate carries FixMaster name');

    // account deletion cleans social data
    const del = await register('Del Social');
    await req('POST', '/api/friends/requests',
      { gameId: a.player.gameId }, del.token);
    const delRes = await req('DELETE', '/api/me',
      { password: 'secret1' }, del.token);
    assert(delRes.data.deleted === true, 'social account deleted');
    const searchDel = await req('GET',
      '/api/players/search?q=' + del.player.gameId, null, a.token);
    assert(searchDel.data.players.length === 0,
      'deleted player gone from search');

    console.log('\nALL ' + passed + ' SOCIAL TESTS PASSED');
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
