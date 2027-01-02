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
// Display-name changes: first change free, later changes consume one
// Name Change Card (Shop SKU below). No time cooldown any more.
const NAME_CHANGE_CARD_SKU = 'name-change-card';
const NAME_CHANGE_CARD_PRICE = 4500;
const CHARACTER_PRICE = 8666;
const BIO_MAX = 160;
const CHAT_MAX_CHARS = 500;
const FRIEND_CAP = 200;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

// Avatar frames: exactly 80. Distribution: starter 1, game_level 19
// (completed game levels), account_level 30 (Account Level from Gold
// Coin spending, see account XP below), random_reward 30 (only from
// the Account Level 50 random reward / future events; equip only when
// owned). Existing frame ids are preserved for compatibility.
const FRAMES = (() => {
  const palettes = [
    ['#2563eb', '#93c5fd', '#facc15'], ['#dc2626', '#fca5a5', '#fde68a'],
    ['#16a34a', '#86efac', '#fef08a'], ['#9333ea', '#d8b4fe', '#f0abfc'],
    ['#f97316', '#fdba74', '#fde68a'], ['#0891b2', '#67e8f9', '#a5f3fc'],
    ['#ec4899', '#f9a8d4', '#fbcfe8'], ['#111827', '#6b7280', '#d4af37'],
    ['#d4af37', '#fde68a', '#fff7ed'], ['#0d9488', '#5eead4', '#ccfbf1'],
    ['#7f1d1d', '#ef4444', '#fca5a5'], ['#1e3a8a', '#3b82f6', '#93c5fd'],
    ['#65a30d', '#bef264', '#ecfccb'], ['#be185d', '#f472b6', '#fbcfe8'],
    ['#475569', '#cbd5e1', '#f8fafc'],
  ];
  const motifs = [
    ['screwdriver', 'ဝက်အူလှည့်'], ['wrench', 'ဂွင်း'], ['gear', 'ဂီယာ'],
    ['circuit', 'ဆားကစ်'], ['flame', 'မီးတောက်'], ['lightning', 'လျှပ်စီး'],
    ['star', 'ကြယ်'], ['crown', 'သရဖူ'], ['diamond', 'စိန်'],
    ['shield', 'ဒိုင်း'], ['microchip', 'ချစ်ပ်'], ['battery', 'ဘက်ထရီ'],
    ['camera', 'ကင်မရာ'], ['screen', 'မှန်'], ['speaker', 'စပီကာ'],
    ['gold_coin', 'ရွှေဒင်္ဂါး'], ['dragon', 'နဂါး'], ['phoenix', 'ဖီးနစ်'],
    ['lotus', 'ကြာပန်း'], ['wave', 'လှိုင်း'], ['aurora', 'အော်ရိုရာ'],
    ['comet', 'ကြယ်တံခွန်'], ['moon', 'လ'], ['sun', 'နေ'],
    ['tiger', 'ကျား'], ['eagle', 'လင်းယုန်'], ['ruby', 'ပတ္တမြား'],
    ['emerald', 'မြ'], ['sapphire', 'နီလာ'], ['pearl', 'ပုလဲ'],
    ['trophy', 'ဆုဖလား'], ['medal', 'ဆုတံဆိပ်'], ['rocket', 'ဒုံးပျံ'],
    ['robot', 'စက်ရုပ်'], ['headphones', 'နားကြပ်'], ['antenna', 'အင်တင်နာ'],
    ['magnet', 'သံလိုက်'], ['crystal', 'သလင်းကျောက်'],
    ['rainbow', 'သက်တံ့'], ['galaxy', 'ဂလက်ဆီ'],
  ];
  const effects = ['spin_glow', 'flame', 'lightning', 'stardust', 'wave',
    'gold_flow', 'sparkle', 'aurora'];
  const adjectives = [
    ['တောက်ပသော', 'Bright'], ['ခံ့ညားသော', 'Grand'],
    ['ထူးခြားသော', 'Unique'], ['ကျက်သရေရှိသော', 'Elegant'],
    ['ရဲရင့်သော', 'Bold'], ['နူးညံ့သော', 'Soft'],
    ['ခေတ်မီသော', 'Modern'], ['ဒဏ္ဍာရီလာ', 'Legendary'],
  ];
  const qualityFor = (level) => level >= 90 ? 'legend'
    : level >= 50 ? 'expert' : level >= 30 ? 'premium' : 'standard';
  const frames = {};
  let seq = 0;
  function add(frame) {
    const i = seq++;
    const motif = motifs[(i * 7) % motifs.length];
    const animated = frame.animated !== undefined ? frame.animated
      : (frame.unlockType === 'random_reward' ? i % 5 !== 4
        : frame.unlockLevel >= 10);
    frames[frame.id] = {
      quality: qualityFor(frame.unlockLevel || 1),
      tier: qualityFor(frame.unlockLevel || 1),
      milestoneLevel: frame.unlockType === 'game_level' ||
          frame.unlockType === 'starter' ? frame.unlockLevel : undefined,
      animated,
      effect: animated ? effects[i % effects.length] : 'none',
      colors: palettes[(i * 4) % palettes.length],
      motif: motif[0],
      ...frame,
    };
    if (frames[frame.id].milestoneLevel === undefined) {
      delete frames[frame.id].milestoneLevel;
    }
    frames[frame.id].tier = frames[frame.id].quality;
    return frames[frame.id];
  }
  function generatedName(i, suffixMy, suffixEn) {
    const adj = adjectives[i % adjectives.length];
    const motif = motifs[(i * 7) % motifs.length];
    return {
      name: adj[1] + ' ' + motif[0].replace(/_/g, ' ') + ' ' + suffixEn,
      nameMy: adj[0] + ' ' + motif[1] + ' ' + suffixMy,
    };
  }
  // Starter (every player, from game level 1).
  add({ id: 'frame_starter', name: 'Starter Frame', nameMy: 'အစပြုသူ ဘောင်',
    quality: 'standard', unlockType: 'starter', unlockLevel: 1,
    animated: false, motif: 'screwdriver' });
  // Game-level milestones (existing ids kept, plus new levels).
  const gameFrames = [
    [5, 'frame_level5'], [10, 'frame_level10'], [15, 'frame_level15'],
    [20, 'frame_level20'], [25, 'frame_level25'], [30, 'frame_level30'],
    [35, 'frame_level35'], [40, 'frame_level40'], [45, 'frame_level45'],
    [50, 'frame_level50_premium'], [55, 'frame_level55'],
    [60, 'frame_level60'], [65, 'frame_level65'], [70, 'frame_level70'],
    [75, 'frame_level75'], [80, 'frame_level80'], [85, 'frame_level85'],
    [90, 'frame_level90'], [100, 'frame_level100_expert'],
  ];
  const keptGameNames = {
    frame_level10: ['Bronze Technician Frame', 'ကြေးဝါ နည်းပညာရှင် ဘောင်'],
    frame_level20: ['Silver Technician Frame', 'ငွေ နည်းပညာရှင် ဘောင်'],
    frame_level30: ['Skilled Technician Frame', 'ကျွမ်းကျင် နည်းပညာရှင် ဘောင်'],
    frame_level50_premium: ['Golden Master Frame', 'ရွှေ ပညာရှင် ဘောင်'],
    frame_level70: ['Master Technician Frame', 'ဆရာကြီး နည်းပညာရှင် ဘောင်'],
    frame_level90: ['Grand Master Frame', 'မဟာပညာရှင် ဘောင်'],
    frame_level100_expert: ['Expert Legend Frame', 'ပညာရှင် ဒဏ္ဍာရီ ဘောင်'],
  };
  for (const [level, id] of gameFrames) {
    const kept = keptGameNames[id];
    const gen = generatedName(seq, 'ဘောင်', 'Frame');
    add({ id, name: kept ? kept[0] : gen.name,
      nameMy: kept ? kept[1] : gen.nameMy,
      quality: id === 'frame_level50_premium' ? 'premium'
        : id === 'frame_level100_expert' ? 'expert' : qualityFor(level),
      unlockType: 'game_level', unlockLevel: level });
  }
  // Account-level frames (30).
  for (const level of [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 20,
      25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100]) {
    const gen = generatedName(seq, 'အကောင့်ဘောင်', 'Account Frame');
    add({ id: 'frame_account' + level, name: gen.name, nameMy: gen.nameMy,
      unlockType: 'account_level', unlockLevel: level });
  }
  // Random-reward pool (30): Account Level 50 reward / future events.
  for (let n = 1; n <= 30; n++) {
    const gen = generatedName(seq, 'ကျပန်းဘောင်', 'Random Frame');
    add({ id: 'frame_random_' + String(n).padStart(2, '0'),
      name: gen.name, nameMy: gen.nameMy,
      quality: n > 25 ? 'legend' : n > 18 ? 'expert'
        : n > 10 ? 'premium' : 'standard',
      unlockType: 'random_reward', unlockLevel: 50 });
  }
  return frames;
})();

const THEMES = {
  default: { id: 'default', name: 'Default Theme', nameMy: 'ပုံမှန် Theme',
    liveAnimation: false, unlockLevel: 0 },
  live_animation_expert: { id: 'live_animation_expert',
    name: 'Live Animation Expert Theme',
    nameMy: 'Live Animation ပညာရှင် Theme', liveAnimation: true,
    milestoneLevel: 100, unlockLevel: 100 },
  floating_tools_expert: { id: 'floating_tools_expert',
    name: 'Floating Tools Expert Theme',
    nameMy: 'ပျံဝဲကိရိယာ Theme', liveAnimation: true,
    milestoneLevel: 100, unlockLevel: 100 },
};

// Playable profile characters. The first character a player picks is
// free; each additional character costs CHARACTER_PRICE Gold Coins.
const CHARACTERS = [
  { id: 'laung_chi', name: 'Laung Chi', nameMy: 'လောင်ချီး', gender: 'male',
    descMy: 'NayZin ကိုယ်တိုင် ဖန်တီးထားသော ဟာသကာတွန်း ဇာတ်လိုက်ကျော်ကြီး။',
    styleMy: 'အုန်းမုတ်ခွက်ကေ၊ ခြုံထားသော အနက်ရောင်ဝတ်ရုံနှင့် ရယ်စရာ စပ်ဖြီးဖြီး မျက်နှာ။' },
  { id: 'ko_aung', name: 'Ko Aung', nameMy: 'ကိုအောင်', gender: 'male',
    descMy: 'စိတ်ရှည်ပြီး လက်ရာသေသပ်သော ဖုန်းပြုပြင်ရေးဆရာ။',
    styleMy: 'ဆံပင်တို၊ သပ်ရပ်သော အင်္ကျီနှင့် ယုံကြည်မှုရှိသော အပြုံး။' },
  { id: 'min_khant', name: 'Min Khant', nameMy: 'မင်းခန့်', gender: 'male',
    descMy: 'နည်းပညာအသစ်များကို အမြဲလေ့လာနေသော လူငယ်ပညာရှင်။',
    styleMy: 'ခေတ်မီဆံပင်ပုံစံ၊ နားကြပ်နှင့် စမတ်ကျသော ဝတ်စုံ။' },
  { id: 'zaw_lin', name: 'Zaw Lin', nameMy: 'ဇော်လင်း', gender: 'male',
    descMy: 'ဘုတ်အဆင့် ပြုပြင်မှုတွင် အထူးကျွမ်းကျင်သူ။',
    styleMy: 'မျက်မှန်တပ်၊ လက်အိတ်ဝတ်ပြီး အာရုံစိုက်နေသော ပုံစံ။' },
  { id: 'thet_naing', name: 'Thet Naing', nameMy: 'သက်နိုင်', gender: 'male',
    descMy: 'ဖောက်သည်ကို စေတနာထားသော ဆိုင်ရှင်ဆရာ။',
    styleMy: 'ပုဆိုးနှင့် တိုက်ပုံ ဝတ်ဆင်ထားသော မြန်မာဆန်ဆန် ပုံစံ။' },
  { id: 'ma_myat', name: 'Ma Myat', nameMy: 'မမြတ်', gender: 'female',
    descMy: 'တိကျသေချာပြီး လက်မြန်သော ဖုန်းပြုပြင်ရေးဆရာမ။',
    styleMy: 'ဆံပင်ရှည် စည်းထားပြီး သပ်ရပ်သော အလုပ်ဝတ်စုံ။' },
  { id: 'thandar_win', name: 'Thandar Win', nameMy: 'သန္တာဝင်း', gender: 'female',
    descMy: 'မှန်လဲခြင်းနှင့် ကင်မရာပြုပြင်မှုတွင် ကျွမ်းကျင်သူ။',
    styleMy: 'နူးညံ့သော အပြုံးနှင့် ခေတ်မီ ဝတ်စုံ။' },
  { id: 'ei_ei_phyo', name: 'Ei Ei Phyo', nameMy: 'အိအိဖြိုး', gender: 'female',
    descMy: 'Software ပြဿနာများကို မြန်ဆန်စွာ ဖြေရှင်းနိုင်သူ။',
    styleMy: 'ဆံပင်တို၊ မျက်မှန်နှင့် စမတ်ကျသော ပုံစံ။' },
  { id: 'hnin_si', name: 'Hnin Si', nameMy: 'နှင်းဆီ', gender: 'female',
    descMy: 'ဖောက်သည်ဝန်ဆောင်မှုတွင် အကောင်းဆုံးဟု နာမည်ကြီးသူ။',
    styleMy: 'ထမီနှင့် ရင်ဖုံးအင်္ကျီ ဝတ်ဆင်ထားသော မြန်မာဆန်ဆန် ပုံစံ။' },
  { id: 'may_thu', name: 'May Thu', nameMy: 'မေသူ', gender: 'female',
    descMy: 'စိန်ခေါ်မှုအသစ်များကို မကြောက်သော ရဲရင့်သည့် ပညာရှင်။',
    styleMy: 'ဂျာကင်ဝတ်ပြီး ယုံကြည်မှုအပြည့်ရှိသော ပုံစံ။' },
];
const CHARACTER_BY_ID = Object.fromEntries(CHARACTERS.map((c) => [c.id, c]));

// Preset profile avatars (client-drawn). Choosing one clears any
// uploaded profile photo, and uploading a photo clears the preset.
const PRESET_AVATARS = [
  ['preset_01', 'နည်းပညာရှင်', 'Technician', '#2563eb', '#93c5fd'],
  ['preset_02', 'ပညာရှင်', 'Master', '#d4af37', '#fef3c7'],
  ['preset_03', 'လျှပ်စစ်ဆရာ', 'Circuit Pro', '#0d9488', '#99f6e4'],
  ['preset_04', 'မှန်ဆရာ', 'Screen Pro', '#7c3aed', '#ddd6fe'],
  ['preset_05', 'ဘုတ်ဆရာ', 'Board Pro', '#16a34a', '#bbf7d0'],
  ['preset_06', 'ကင်မရာဆရာ', 'Camera Pro', '#ec4899', '#fbcfe8'],
  ['preset_07', 'အားသွင်းဆရာ', 'Charging Pro', '#f97316', '#fed7aa'],
  ['preset_08', 'အသံဆရာ', 'Audio Pro', '#0891b2', '#a5f3fc'],
  ['preset_09', 'မြန်ဆန်သူ', 'Speedster', '#dc2626', '#fecaca'],
  ['preset_10', 'တိကျသူ', 'Precision', '#475569', '#e2e8f0'],
  ['preset_11', 'ရွှေလက်', 'Golden Hand', '#b45309', '#fde68a'],
  ['preset_12', 'ဒဏ္ဍာရီ', 'Legend', '#111827', '#d4af37'],
].map(([id, nameMy, nameEn, primary, secondary], i) => ({
  id, index: i + 1, name: nameEn, nameMy, nameEn, primary, secondary,
  styleMy: nameMy + ' ပုံစံ ကြိုတင်သတ်မှတ် Avatar',
}));
const PRESET_AVATAR_IDS = new Set(PRESET_AVATARS.map((a) => a.id));

// 120 outfits, one global catalog: the same outfit can be worn by male
// and female characters (the client renders the gender variant).
// 20 free, then common x40 / rare x30 / special x20 / legend x10.
const OUTFITS = (() => {
  const garments = [
    ['တီရှပ်နှင့် ဂျင်းဘောင်းဘီ', 'T-Shirt & Jeans'],
    ['ရှပ်အင်္ကျီနှင့် စတိုင်ပန်', 'Shirt & Trousers'],
    ['ပုဆိုးနှင့် တိုက်ပုံ', 'Longyi & Taikpon'],
    ['ထမီနှင့် ရင်ဖုံးအင်္ကျီ', 'Htamein & Yinphone'],
    ['ဟူဒီနှင့် အားကစားဘောင်းဘီ', 'Hoodie & Joggers'],
    ['ဂျာကင်နှင့် ကာဂိုဘောင်းဘီ', 'Jacket & Cargo Pants'],
    ['ဂါဝန်ရှည်', 'Long Dress'],
    ['အားကစားဝတ်စုံ', 'Sportswear Set'],
    ['လုပ်ငန်းခွင် ယူနီဖောင်း', 'Work Uniform'],
    ['နည်းပညာရှင် အင်္ကျီ', 'Technician Shirt'],
    ['သားရေဂျာကင် ဝတ်စုံ', 'Leather Jacket Set'],
    ['ဂျင်းဂျာကင် ဝတ်စုံ', 'Denim Jacket Set'],
    ['ပွဲတက်ဝတ်စုံ', 'Formal Suit Set'],
    ['မြန်မာရိုးရာ ပွဲဝတ်စုံ', 'Traditional Ceremony Set'],
    ['ကုတ်အင်္ကျီ ဝတ်စုံ', 'Coat Set'],
    ['ဆွယ်တာနှင့် ဘောင်းဘီရှည်', 'Sweater & Long Pants'],
    ['ဘောင်းဘီတို ဝတ်စုံ', 'Shorts Set'],
    ['ခရီးသွား ဝတ်စုံ', 'Travel Outfit'],
    ['မိုးကာဝတ်စုံ', 'Raincoat Set'],
    ['ရွှေချည်ထိုး အထူးဝတ်စုံ', 'Gold-Embroidery Special Set'],
  ];
  const adjectives = [
    ['နူးညံ့သော', 'Soft'], ['တောက်ပသော', 'Bright'],
    ['ခေတ်မီသော', 'Modern'], ['ရိုးရှင်းသော', 'Simple'],
    ['ကျက်သရေရှိသော', 'Elegant'], ['အေးမြသော', 'Cool'],
    ['နွေးထွေးသော', 'Warm'], ['ရဲရင့်သော', 'Bold'],
    ['သန့်ရှင်းသော', 'Clean'], ['ထူးခြားသော', 'Unique'],
    ['ပေါ့ပါးသော', 'Light'], ['ခံ့ညားသော', 'Grand'],
  ];
  const colors = [
    ['အပြာ', 'Blue', '#2563eb'], ['အနီ', 'Red', '#dc2626'],
    ['အစိမ်း', 'Green', '#16a34a'], ['အဝါ', 'Yellow', '#eab308'],
    ['လိမ္မော်', 'Orange', '#f97316'], ['ခရမ်း', 'Purple', '#9333ea'],
    ['ပန်းရောင်', 'Pink', '#ec4899'], ['အနက်', 'Black', '#111827'],
    ['အဖြူ', 'White', '#f8fafc'], ['မီးခိုး', 'Gray', '#6b7280'],
    ['ရွှေ', 'Gold', '#d4af37'], ['ငွေ', 'Silver', '#c0c0c0'],
    ['ကြက်သွေး', 'Maroon', '#7f1d1d'], ['စိမ်းပြာ', 'Teal', '#0d9488'],
    ['နက်ပြာ', 'Navy', '#1e3a8a'],
  ];
  const patterns = [
    ['solid', 'တစ်ရောင်တည်း'], ['stripes', 'အစင်းပါ'],
    ['check', 'အကွက်ပါ'], ['floral', 'ပန်းပွင့်ပုံ'],
    ['geometric', 'ဂျီဩမေတြီပုံ'], ['gradient', 'အရောင်ပြေး'],
    ['dots', 'အစက်ပါ'], ['camo', 'စစ်ဝတ်ပုံ'],
    ['traditional', 'ရိုးရာပုံ'], ['embroidery', 'ချည်ထိုးပုံ'],
  ];
  const tierOf = (index) => index <= 20
    ? { tier: 'free', tierMy: 'အခမဲ့', price: 0 }
    : index <= 60 ? { tier: 'common', tierMy: 'ပုံမှန်', price: 999 }
    : index <= 90 ? { tier: 'rare', tierMy: 'ရှားပါး', price: 2499 }
    : index <= 110 ? { tier: 'special', tierMy: 'အထူး', price: 4999 }
    : { tier: 'legend', tierMy: 'ဒဏ္ဍာရီ', price: 8888 };
  const out = [];
  for (let index = 1; index <= 120; index++) {
    const i = index - 1;
    const garment = garments[(i * 11 + Math.floor(i / 20)) % garments.length];
    const adj = adjectives[i % adjectives.length];
    const color = colors[(i * 7) % colors.length];
    const secondary = colors[(i * 7 + 5) % colors.length];
    const accent = colors[(i * 7 + 10) % colors.length];
    const pattern = patterns[(i * 3) % patterns.length];
    const t = tierOf(index);
    out.push({
      id: 'outfit_' + String(index).padStart(3, '0'),
      index,
      nameMy: adj[0] + ' ' + color[0] + ' ' + garment[0],
      nameEn: adj[1] + ' ' + color[1] + ' ' + garment[1],
      tier: t.tier,
      price: t.price,
      primary: color[2],
      secondary: secondary[2],
      accent: accent[2],
      pattern: pattern[0],
      styleMy: color[0] + 'အရောင် ' + pattern[1] + ' ပုံစံ ' + t.tierMy +
        ' ဝတ်စုံ — ယောက်ျားလေး/မိန်းကလေး နှစ်မျိုးလုံး ဝတ်ဆင်နိုင်ပါသည်။',
    });
  }
  return out;
})();
const OUTFIT_BY_ID = Object.fromEntries(OUTFITS.map((o) => [o.id, o]));

// ---------------------------------------------------------------------
// Account Level (separate from Game Level 1-100).
// Spending Gold Coins on shop items / Name Change Card (via shop) /
// characters / outfits grants Account XP: 100 coins spent = 1 XP.
// Cumulative spend is stored (account_spend_total) so the sub-100
// remainder is never lost; account_xp is stored alongside it.
// Level curve: cumulative XP required for level L = 2*(L-1)*L.
//   L2=4 XP (400 coins), L10=180, L50=4,900 XP (490,000 coins spent,
//   a heavy-spender milestone), L100=19,800 XP (1,980,000 coins).
// Level is always derived from XP on the server, never client-supplied.
// Sell-back grants no XP.
// ---------------------------------------------------------------------
const ACCOUNT_XP_COINS_PER_XP = 100;
const ACCOUNT_LEVEL50_XP = 4900; // 2*49*50
function accountXpForLevel(level) {
  const l = Math.max(1, Math.floor(Number(level) || 1));
  return 2 * (l - 1) * l;
}
function accountLevelForXp(xp) {
  const x = Math.max(0, Math.floor(Number(xp) || 0));
  return Math.max(1, Math.floor((1 + Math.sqrt(1 + 2 * x)) / 2));
}
function accountProgress(xpRaw) {
  const xp = Math.max(0, Math.floor(Number(xpRaw) || 0));
  const level = accountLevelForXp(xp);
  const into = xp - accountXpForLevel(level);
  const nextAt = accountXpForLevel(level + 1);
  const span = nextAt - accountXpForLevel(level);
  return {
    accountLevel: level,
    accountXp: xp,
    accountXpIntoLevel: into,
    accountXpForNextLevel: nextAt,
    accountXpNeededForNextLevel: Math.max(0, nextAt - xp),
    accountLevelProgress: span > 0 ? Math.min(1, into / span) : 0,
  };
}
function frameUnlockConditionMy(frame) {
  if (!frame) return '';
  if (frame.price > 0 && frame.unlockType === 'price') {
    return frame.price.toLocaleString('en-US') +
      ' Gold Coins ဖြင့် ဝယ်ယူရမည်';
  }
  if (frame.unlockType === 'starter') {
    return frame.price > 0
      ? frame.price.toLocaleString('en-US') + ' Gold Coins ဖြင့် ဝယ်ယူရမည်'
      : 'အစပြုသူတိုင်း ရရှိသည်';
  }
  if (frame.unlockType === 'account_level') {
    return 'အကောင့်အဆင့် ' + frame.unlockLevel + ' ရောက်လျှင် Unlock ဖြစ်သည်';
  }
  if (frame.unlockType === 'random_reward') return 'ကျပန်းဆု';
  return 'ဂိမ်းအဆင့် ' + frame.unlockLevel + ' ပြီးမြောက်လျှင် Unlock ဖြစ်သည်';
}
// Grant the one-time Account Level 50 random frame inside a DB
// transaction (tx = portable sqlAll/sqlGet/sqlRun). Returns the frame
// object when granted now, otherwise null. Idempotent: the claimed
// flag is checked and set in the same transaction.
async function maybeGrantAccountLevel50FrameTx(tx, playerId, atMs) {
  const row = await tx.sqlGet(
    `SELECT account_xp, account_level50_frame_claimed,
            account_level50_frame_id FROM players WHERE id=?`, [playerId]);
  if (!row || Number(row.account_level50_frame_claimed)) return null;
  if (accountLevelForXp(row.account_xp) < 50) return null;
  const ownedRows = await tx.sqlAll(
    'SELECT frame_id FROM player_frames WHERE player_id=?', [playerId]);
  const owned = new Set(ownedRows.map((r) => r.frame_id));
  let pool = Object.values(FRAMES).filter(
    (f) => f.unlockType === 'random_reward' && !owned.has(f.id));
  if (!pool.length) {
    pool = Object.values(FRAMES).filter((f) => !owned.has(f.id));
  }
  if (!pool.length) {
    pool = Object.values(FRAMES).filter(
      (f) => f.unlockType === 'random_reward');
  }
  const frame = pool[crypto.randomInt(pool.length)];
  await tx.sqlRun(
    `INSERT INTO player_frames(player_id, frame_id, source, acquired_at)
     VALUES(?,?,'account_level50_random',?) ON CONFLICT DO NOTHING`,
    [playerId, frame.id, atMs]);
  await tx.sqlRun(
    `UPDATE players SET account_level50_frame_claimed=1,
     account_level50_frame_id=?, updated_at=? WHERE id=?`,
    [frame.id, atMs, playerId]);
  return { ...frame, unlockConditionMy: frameUnlockConditionMy(frame) };
}
// Add spend/XP for a coin purchase inside a DB transaction and grant
// the Level-50 frame if this purchase crosses the threshold.
// XP gain uses the stored spend remainder so nothing is lost, and is
// added to stored XP (preserving any backfilled/manually set XP).
async function grantAccountXpTx(tx, playerId, coinsSpent, atMs) {
  const spent = Math.max(0, Math.floor(Number(coinsSpent) || 0));
  const row = await tx.sqlGet(
    `SELECT account_xp, account_spend_total FROM players WHERE id=?`,
    [playerId]);
  const oldSpend = Math.max(0, Math.floor(Number(row && row.account_spend_total) || 0));
  const oldXp = Math.max(0, Math.floor(Number(row && row.account_xp) || 0));
  const newSpend = oldSpend + spent;
  const xpGain = Math.floor(((oldSpend % ACCOUNT_XP_COINS_PER_XP) + spent) /
    ACCOUNT_XP_COINS_PER_XP);
  const newXp = oldXp + xpGain;
  if (spent > 0) {
    await tx.sqlRun(
      `UPDATE players SET account_spend_total=?, account_xp=?,
       updated_at=? WHERE id=?`, [newSpend, newXp, atMs, playerId]);
  }
  const rewardFrame = await maybeGrantAccountLevel50FrameTx(
    tx, playerId, atMs);
  return {
    ...accountProgress(newXp),
    accountSpendTotal: newSpend,
    accountXpGained: xpGain,
    accountLevelReward: rewardFrame ? { frame: rewardFrame } : null,
  };
}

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


// ---------------------------------------------------------------------
// Admin-managed remote content (custom_content table). Active custom
// items are merged into the built-in catalogs at request time, so the
// owner can add frames/outfits/characters/themes/announcements from
// Admin without an app update. Built-in ids can never be overwritten.
// Validation is strict and server-side; unknown fields are stripped.
// ---------------------------------------------------------------------
const CUSTOM_KINDS = ['frame', 'outfit', 'character', 'theme',
  'announcement'];
const CUSTOM_ID_RE = /^[a-z0-9_]{3,48}$/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const FRAME_EFFECTS = ['none', 'spin_glow', 'flame', 'lightning',
  'stardust', 'wave', 'gold_flow', 'sparkle', 'aurora'];
const FRAME_UNLOCK_TYPES = ['starter', 'game_level', 'account_level',
  'random_reward', 'price'];
const FRAME_QUALITIES = ['standard', 'premium', 'expert', 'legend'];
const OUTFIT_TIERS = ['free', 'common', 'rare', 'special', 'legend'];
const OUTFIT_TIER_PRICES = { free: 0, common: 999, rare: 2499,
  special: 4999, legend: 8888 };
const OUTFIT_PATTERNS = ['solid', 'stripes', 'check', 'floral',
  'geometric', 'gradient', 'dots', 'camo', 'traditional', 'embroidery'];
// Admin-client aliases (Web + Native admin already built against these
// spellings); canonical values are what gets stored/served.
const EFFECT_ALIASES = { glow: 'spin_glow', rainbow: 'aurora',
  pulse: 'sparkle' };
const UNLOCK_TYPE_ALIASES = { free: 'starter', level: 'game_level',
  milestone: 'game_level', coins: 'price', purchase: 'price',
  premium: 'random_reward', event: 'random_reward' };
const OUTFIT_TIER_ALIASES = { epic: 'special', legendary: 'legend',
  mythic: 'legend' };
const FRAME_QUALITY_ALIASES = { epic: 'expert', legendary: 'legend',
  mythic: 'legend', special: 'expert' };
function canonicalUnlockType(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const t = String(raw);
  return UNLOCK_TYPE_ALIASES[t] || t;
}
function builtinKindOf(id) {
  for (const kind of CUSTOM_KINDS) {
    if (builtinIdExists(kind, id)) return kind;
  }
  return null;
}

function builtinIdExists(kind, id) {
  if (kind === 'frame') return !!FRAMES[id];
  if (kind === 'theme') return !!THEMES[id];
  if (kind === 'character') return !!CHARACTER_BY_ID[id];
  if (kind === 'outfit') return !!OUTFIT_BY_ID[id];
  return false;
}
// Returns { item } (normalized) or { error } (Burmese message).
function validateCustomContent(kind, raw) {
  const bad = (error) => ({ error });
  if (!CUSTOM_KINDS.includes(kind)) {
    return bad('အမျိုးအစား (kind) မမှန်ပါ။ frame/outfit/character/' +
      'theme/announcement တစ်ခုခု ဖြစ်ရပါမည်။');
  }
  const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!b) return bad('အချက်အလက် (item) ထည့်ရပါမည်။');
  const id = String(b.id || '').trim();
  if (!CUSTOM_ID_RE.test(id)) {
    return bad('id သည် a-z, 0-9, _ သာ ပါဝင်ပြီး ၃–၄၈ လုံး ' +
      'ဖြစ်ရပါမည်။');
  }
  const cleanStr = (v, max) => {
    if (v === undefined || v === null) return undefined;
    const t = String(v).trim().replace(/[\u0000-\u001f\u007f]/g, '');
    return t.length > max ? null : t;
  };
  const intIn = (v, min, max) => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  };
  const colorsOf = (v) => {
    if (v === undefined || v === null) return undefined;
    if (!Array.isArray(v) || v.length < 1 || v.length > 5 ||
        !v.every((c) => HEX_RE.test(String(c)))) return null;
    return v.map((c) => String(c).toLowerCase());
  };
  const price = intIn(b.price, 0, 1000000);
  if (price === null) {
    return bad('ဈေးနှုန်း (price) သည် 0–1,000,000 အတွင်း ' +
      'ကိန်းပြည့် ဖြစ်ရပါမည်။');
  }
  const nameMyRaw = kind === 'announcement'
    ? (b.titleMy !== undefined ? b.titleMy : b.nameMy) : b.nameMy;
  const nameMy = cleanStr(nameMyRaw, kind === 'announcement' ? 120 : 60);
  if (!nameMy) {
    return bad(kind === 'announcement'
      ? 'ခေါင်းစဉ် (titleMy) လိုအပ်ပြီး ၁၂၀ လုံးထက် မကျော်ရပါ။'
      : 'အမည် (nameMy) လိုအပ်ပြီး ၆၀ လုံးထက် မကျော်ရပါ။');
  }
  const name = cleanStr(b.name !== undefined ? b.name : b.nameEn, 60);
  if (name === null) return bad('အင်္ဂလိပ်အမည် ၆၀ လုံးထက် မကျော်ရပါ။');
  const aliasColors = [b.color1, b.color2, b.color3]
    .filter((c) => c !== undefined && c !== null && c !== '');
  const colors = aliasColors.length
    ? colorsOf(aliasColors) : colorsOf(b.colors);
  if (colors === null) {
    return bad('အရောင် (colors) သည် #RRGGBB ပုံစံ ၁–၅ ခု ဖြစ်ရပါမည်။');
  }
  const effect = b.effect === undefined ? undefined
    : (EFFECT_ALIASES[String(b.effect)] || String(b.effect));
  if (effect !== undefined && !FRAME_EFFECTS.includes(effect)) {
    return bad('effect မမှန်ပါ။ သုံးနိုင်သည်များမှာ ' +
      FRAME_EFFECTS.join(', ') + ' ဖြစ်သည်။');
  }
  const motif = cleanStr(b.motif, 32);
  if (motif === null || (motif && !/^[a-z0-9_]+$/.test(motif))) {
    return bad('motif သည် a-z, 0-9, _ သာ ဖြစ်ရပါမည်။');
  }
  const unlockLevelRaw = intIn(
    b.unlockLevel !== undefined ? b.unlockLevel : b.level, 0, 200);
  if (unlockLevelRaw === null) {
    return bad('unlockLevel သည် 0–200 အတွင်း ကိန်းပြည့် ဖြစ်ရပါမည်။');
  }
  const base = { id, nameMy, custom: true };
  if (name) { base.name = name; base.nameEn = name; }

  if (kind === 'frame') {
    let unlockType = canonicalUnlockType(b.unlockType);
    if (unlockType !== undefined &&
        !FRAME_UNLOCK_TYPES.includes(unlockType)) {
      return bad('unlockType မမှန်ပါ။ သုံးနိုင်သည်များမှာ ' +
        FRAME_UNLOCK_TYPES.join(', ') + ' ဖြစ်သည်။');
    }
    const p = String(b.unlockType || '') === 'free' ? 0
      : (price === undefined ? 0 : price);
    if (!unlockType) unlockType = p > 0 ? 'price' : 'starter';
    const maxLevel = unlockType === 'account_level' ? 200 : 100;
    const unlockLevel = String(b.unlockType || '') === 'free' ? 0
      : unlockLevelRaw === undefined
        ? (unlockType === 'starter' || unlockType === 'price' ? 0 : 1)
        : unlockLevelRaw;
    if (unlockLevel > maxLevel) {
      return bad('unlockLevel သည် ' + maxLevel + ' ထက် မကျော်ရပါ။');
    }
    const qualityRaw = b.quality !== undefined ? String(b.quality)
      : (b.tier !== undefined ? String(b.tier) : undefined);
    const quality = qualityRaw === undefined ? undefined
      : (FRAME_QUALITY_ALIASES[qualityRaw] || qualityRaw);
    if (quality !== undefined && !FRAME_QUALITIES.includes(quality)) {
      return bad('quality/tier မမှန်ပါ။');
    }
    const eff = effect === undefined
      ? (b.animated ? 'sparkle' : 'none') : effect;
    const animated = b.animated !== undefined ? !!b.animated
      : eff !== 'none';
    const q = quality || (unlockLevel >= 90 ? 'legend'
      : unlockLevel >= 50 ? 'expert' : unlockLevel >= 30 ? 'premium'
      : 'standard');
    return { item: { ...base, name: base.name || id,
      quality: q, tier: q, unlockType, unlockLevel,
      price: p, animated, effect: animated ? eff : 'none',
      colors: colors || ['#2563eb', '#93c5fd', '#facc15'],
      motif: motif || 'star' } };
  }
  if (kind === 'outfit') {
    let tier = b.tier === undefined ? undefined
      : (OUTFIT_TIER_ALIASES[String(b.tier)] || String(b.tier));
    if (tier !== undefined && !OUTFIT_TIERS.includes(tier)) {
      return bad('tier မမှန်ပါ။ သုံးနိုင်သည်များမှာ ' +
        OUTFIT_TIERS.join(', ') + ' ဖြစ်သည်။');
    }
    const outfitUnlock = canonicalUnlockType(b.unlockType);
    if (outfitUnlock !== undefined &&
        !FRAME_UNLOCK_TYPES.includes(outfitUnlock)) {
      return bad('unlockType မမှန်ပါ။');
    }
    const p = String(b.unlockType || '') === 'free' ? 0
      : price === undefined
        ? (tier ? OUTFIT_TIER_PRICES[tier] : 0) : price;
    if (!tier) tier = p === 0 ? 'free' : 'common';
    if (tier === 'free' && p > 0) tier = 'common';
    const pattern = b.pattern === undefined ? 'solid' : String(b.pattern);
    if (!OUTFIT_PATTERNS.includes(pattern)) {
      return bad('pattern မမှန်ပါ။');
    }
    const hexField = (v, fallback) => {
      if (v === undefined || v === null) return fallback;
      return HEX_RE.test(String(v)) ? String(v).toLowerCase() : null;
    };
    const primary = hexField(
      b.color1 !== undefined ? b.color1 : b.primary, colors && colors[0]);
    const secondary = hexField(
      b.color2 !== undefined ? b.color2 : b.secondary,
      colors && colors[1]);
    const accent = hexField(
      b.color3 !== undefined ? b.color3 : b.accent, colors && colors[2]);
    if (primary === null || secondary === null || accent === null) {
      return bad('ဝတ်စုံအရောင်များသည် #RRGGBB ပုံစံ ဖြစ်ရပါမည်။');
    }
    const styleMy = cleanStr(b.styleMy, 300);
    if (styleMy === null) return bad('styleMy ၃၀၀ လုံးထက် မကျော်ရပါ။');
    return { item: { ...base, nameEn: base.nameEn || id, tier,
      price: p, free: p === 0,
      primary: primary || '#2563eb',
      secondary: secondary || '#93c5fd',
      accent: accent || '#facc15', pattern,
      styleMy: styleMy || 'ယောက်ျားလေး/မိန်းကလေး နှစ်မျိုးလုံး ' +
        'ဝတ်ဆင်နိုင်ပါသည်။' } };
  }
  if (kind === 'character') {
    const gender = String(b.gender || '');
    if (!['male', 'female'].includes(gender)) {
      return bad('gender သည် male သို့မဟုတ် female ဖြစ်ရပါမည်။');
    }
    const descMy = cleanStr(b.descMy, 300);
    const styleMy = cleanStr(b.styleMy, 300);
    if (descMy === null || styleMy === null) {
      return bad('descMy/styleMy ၃၀၀ လုံးထက် မကျော်ရပါ။');
    }
    const charUnlock = canonicalUnlockType(b.unlockType);
    if (charUnlock !== undefined &&
        !FRAME_UNLOCK_TYPES.includes(charUnlock)) {
      return bad('unlockType မမှန်ပါ။');
    }
    return { item: { ...base, name: base.name || id, gender,
      price: String(b.unlockType || '') === 'free' ? 0
        : price === undefined ? CHARACTER_PRICE : price,
      descMy: descMy || '', styleMy: styleMy || '',
      ...(colors ? { colors } : {}) } };
  }
  if (kind === 'theme') {
    const themeUnlock = canonicalUnlockType(b.unlockType);
    if (themeUnlock !== undefined &&
        !FRAME_UNLOCK_TYPES.includes(themeUnlock)) {
      return bad('unlockType မမှန်ပါ။');
    }
    const unlockLevel = String(b.unlockType || '') === 'free' ? 0
      : unlockLevelRaw === undefined ? 0 : unlockLevelRaw;
    if (unlockLevel > 100) {
      return bad('unlockLevel သည် 100 ထက် မကျော်ရပါ။');
    }
    return { item: { ...base, name: base.name || id,
      liveAnimation: !!b.liveAnimation, unlockLevel,
      ...(unlockLevel ? { milestoneLevel: unlockLevel } : {}),
      colors: colors || ['#2563eb', '#93c5fd', '#facc15'],
      effect: effect || 'none', motif: motif || 'star' } };
  }
  // announcement
  const bodyMy = cleanStr(
    b.messageMy !== undefined ? b.messageMy
      : b.bodyMy !== undefined ? b.bodyMy : b.message, 1000);
  if (!bodyMy) {
    return bad('အကြောင်းအရာ (bodyMy) လိုအပ်ပြီး ၁၀၀၀ လုံးထက် ' +
      'မကျော်ရပါ။');
  }
  const timeOf = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = typeof v === 'number' ? v : Date.parse(String(v));
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  };
  const startsAt = timeOf(b.startsAt);
  const endsAt = timeOf(b.endsAt);
  if (startsAt === undefined || endsAt === undefined) {
    return bad('startsAt/endsAt အချိန် ပုံစံ မမှန်ပါ။');
  }
  if (startsAt && endsAt && endsAt <= startsAt) {
    return bad('endsAt သည် startsAt ထက် နောက်ကျရပါမည်။');
  }
  return { item: { id, titleMy: nameMy, nameMy, bodyMy,
    startsAt, endsAt, custom: true } };
}

function registerSocialRoutes(app, deps) {
  const { store, playerFromReq, requireAdmin, audit, nowMs, asyncHandler,
    actionRateOk, rateLimited, progressOf, goldCoinsOf, withPlayerLock,
    sniffImageMime, publicInventoryRow, rankOf, insertCoinTransaction } = deps;

  const iso = (ms) => (ms == null ? null : new Date(Number(ms)).toISOString());
  // Penalty lock (1 hour): shop-like spending and reward claims are
  // closed server-side while locked; Tutorial/Setting/Knowledge stay open.
  function penaltyLockedResponse(player, res) {
    const until = Number(player && player.locked_until) || 0;
    if (!(until > nowMs())) return false;
    res.status(423).json({ ok: false, code: 'ACCOUNT_LOCKED',
      penaltyLocked: true, tutorialOnly: true,
      lockedUntil: iso(until), lockedUntilMs: until,
      lockRemainingSec: Math.ceil((until - nowMs()) / 1000),
      error: 'အကောင့် ၁ နာရီ ပိတ်ထားပါသည်။ Tutorial / Setting / ' +
        'Knowledge Mode သာ ပွင့်ပါသည်။' });
    return true;
  }
  const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
  const lowHigh = (a, b) => [Math.min(Number(a), Number(b)),
    Math.max(Number(a), Number(b))];

  // ---- admin-managed remote content (custom_content) ----
  // Loaded fresh per request (small table) so Admin publish/unpublish
  // takes effect immediately with no restart or app update.
  async function customContentRows(kind) {
    try {
      return kind
        ? await store.sqlAll(
            'SELECT * FROM custom_content WHERE kind=? ORDER BY created_at, id',
            [kind])
        : await store.sqlAll(
            'SELECT * FROM custom_content ORDER BY kind, created_at, id');
    } catch { return []; } // table not migrated yet: built-ins only
  }
  function parseCustomItem(row) {
    try {
      const item = JSON.parse(row.data_json || '{}');
      return item && typeof item === 'object' ? item : null;
    } catch { return null; }
  }
  // Merged catalogs: built-ins first, active custom items appended.
  // Custom ids can never collide with built-ins (enforced on write).
  async function mergedCatalogs() {
    const rows = (await customContentRows())
      .filter((r) => Number(r.active) === 1);
    const frames = { ...FRAMES };
    const themes = { ...THEMES };
    const characters = [...CHARACTERS];
    const outfits = [...OUTFITS];
    const announcements = [];
    for (const row of rows) {
      const item = parseCustomItem(row);
      if (!item || item.id !== row.id) continue;
      if (row.kind === 'frame' && !frames[item.id]) frames[item.id] = item;
      else if (row.kind === 'theme' && !themes[item.id]) {
        themes[item.id] = item;
      } else if (row.kind === 'character' &&
          !characters.some((c) => c.id === item.id)) characters.push(item);
      else if (row.kind === 'outfit' &&
          !outfits.some((o) => o.id === item.id)) outfits.push(item);
      else if (row.kind === 'announcement') announcements.push(item);
    }
    return { frames, themes, characters, outfits, announcements,
      characterById: Object.fromEntries(
        characters.map((c) => [c.id, c])),
      outfitById: Object.fromEntries(outfits.map((o) => [o.id, o])) };
  }
  function announcementInWindow(item, atMs) {
    if (item.startsAt && atMs < Number(item.startsAt)) return false;
    if (item.endsAt && atMs > Number(item.endsAt)) return false;
    return true;
  }
  function publicCustomAnnouncement(item) {
    return { id: item.id, titleMy: item.titleMy || item.nameMy || '',
      bodyMy: item.bodyMy || '',
      message: item.bodyMy || '',
      startsAt: item.startsAt ? iso(item.startsAt) : null,
      endsAt: item.endsAt ? iso(item.endsAt) : null,
      active: true, source: 'custom' };
  }
  async function liveAnnouncements(catalogsOpt) {
    const catalogs = catalogsOpt || await mergedCatalogs();
    const atMs = nowMs();
    const out = catalogs.announcements
      .filter((a) => announcementInWindow(a, atMs))
      .map(publicCustomAnnouncement);
    try {
      const legacy = await store.activeAnnouncement();
      if (legacy) {
        out.push({ id: 'legacy-' + Number(legacy.id),
          titleMy: 'ကြေညာချက်', bodyMy: legacy.message,
          message: legacy.message, startsAt: null, endsAt: null,
          active: true, source: 'legacy' });
      }
    } catch { /* legacy announcements optional */ }
    return out;
  }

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
    last_seen_at, stars, best, score, gold_coins, name_change_count,
    preset_avatar, equipped_character, equipped_outfit,
    account_xp, account_spend_total, account_level50_frame_claimed,
    account_level50_frame_id,
    disabled, suspended, created_at`;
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
    const prog = progressOf({ stars: row.stars, best: row.best || '{}',
      score: row.score, gold_coins: 0, rep: 5, upgrades: '{}' });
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
      presetAvatar: row.preset_avatar || null,
      equippedCharacter: row.equipped_character || null,
      equippedCharacterDetail: row.equipped_character
        ? ((o.catalogs && o.catalogs.characterById[row.equipped_character]) ||
           CHARACTER_BY_ID[row.equipped_character] || null) : null,
      equippedOutfit: row.equipped_outfit || null,
      equippedOutfitDetail: row.equipped_outfit
        ? ((o.catalogs && o.catalogs.outfitById[row.equipped_outfit]) ||
           OUTFIT_BY_ID[row.equipped_outfit] || null) : null,
      accountLevel: accountLevelForXp(row.account_xp),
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

  function completedOfRow(row) {
    if (!row) return 0;
    return progressOf({ stars: row.stars, best: row.best || '{}',
      score: row.score, gold_coins: row.gold_coins || 0, rep: 5,
      upgrades: '{}' }).completed;
  }
  // A frame is usable when owned by row, or unlocked by game progress
  // (starter/game_level) or Account Level (account_level). Random
  // frames are usable only when owned.
  // Level/progress gate only (ignores price and ownership).
  function frameLevelMet(frame, ctx) {
    if (!frame) return false;
    if (frame.unlockType === 'starter' || frame.unlockType === 'price') {
      return true;
    }
    if (frame.unlockType === 'account_level') {
      return ctx.accountLevel >= frame.unlockLevel;
    }
    if (frame.unlockType === 'random_reward') return false;
    return ctx.completed >= frame.unlockLevel;
  }
  function frameUnlocked(frame, ctx) {
    if (!frame) return false;
    if (ctx.ownedFrameIds && ctx.ownedFrameIds.has(frame.id)) return true;
    // A priced custom frame must be bought (POST /api/profile/frame
    // with buy:true) even when its level gate is already met.
    if (frame.price > 0) return false;
    return frameLevelMet(frame, ctx);
  }
  async function frameContext(playerId, rowOpt) {
    const row = rowOpt || await profileRowById(playerId);
    const rows = await store.sqlAll(
      'SELECT frame_id, source, acquired_at FROM player_frames WHERE player_id=? ORDER BY acquired_at',
      [playerId]);
    return {
      row,
      completed: completedOfRow(row),
      accountLevel: accountLevelForXp(row && row.account_xp),
      ownedFrameRows: rows,
      ownedFrameIds: new Set(rows.map((r) => r.frame_id)),
    };
  }
  async function ownedFrames(playerId, ctxOpt, catalogsOpt) {
    const ctx = ctxOpt || await frameContext(playerId);
    const allFrames = catalogsOpt ? catalogsOpt.frames : FRAMES;
    const byId = new Map();
    for (const r of ctx.ownedFrameRows) {
      const frame = allFrames[r.frame_id] || FRAMES[r.frame_id] ||
        { id: r.frame_id, name: r.frame_id, nameMy: r.frame_id };
      byId.set(r.frame_id, { ...frame,
        unlockConditionMy: frameUnlockConditionMy(frame),
        source: r.source, acquiredAt: iso(r.acquired_at) });
    }
    for (const frame of Object.values(allFrames)) {
      if (!byId.has(frame.id) && frameUnlocked(frame, ctx)) {
        byId.set(frame.id, { ...frame,
          unlockConditionMy: frameUnlockConditionMy(frame),
          source: frame.unlockType === 'account_level'
            ? 'account_level' : 'milestone_level', acquiredAt: null });
      }
    }
    return [...byId.values()];
  }
  async function ownedThemes(playerId, completedOpt, catalogsOpt) {
    const rows = await store.sqlAll(
      'SELECT theme_id, source, acquired_at FROM player_themes WHERE player_id=? ORDER BY acquired_at',
      [playerId]);
    const completed = completedOpt !== undefined ? completedOpt
      : completedOfRow(await profileRowById(playerId));
    const allThemes = catalogsOpt ? catalogsOpt.themes : THEMES;
    const out = [{ ...THEMES.default, source: 'default', acquiredAt: null }];
    const seen = new Set(['default']);
    for (const r of rows) {
      if (seen.has(r.theme_id)) continue;
      seen.add(r.theme_id);
      out.push({ ...(allThemes[r.theme_id] || THEMES[r.theme_id] ||
        { id: r.theme_id, name: r.theme_id, nameMy: r.theme_id }),
        source: r.source, acquiredAt: iso(r.acquired_at) });
    }
    for (const theme of Object.values(allThemes)) {
      if (!seen.has(theme.id) &&
          (theme.unlockLevel === 0 ||
           (theme.unlockLevel && completed >= theme.unlockLevel))) {
        out.push({ ...theme, source: 'milestone_level', acquiredAt: null });
      }
    }
    return out;
  }
  async function ownedCharacterRows(playerId) {
    return store.sqlAll(
      `SELECT character_id, source, acquired_at FROM player_characters
       WHERE player_id=? ORDER BY acquired_at`, [playerId]);
  }
  async function ownedOutfitRows(playerId) {
    return store.sqlAll(
      `SELECT outfit_id, source, acquired_at FROM player_outfits
       WHERE player_id=? ORDER BY acquired_at`, [playerId]);
  }
  async function nameChangeCardCount(playerId) {
    const row = await store.sqlGet(
      `SELECT i.quantity, i.reserved_quantity FROM player_inventory i
       JOIN shop_items s ON s.id=i.item_id
       WHERE i.player_id=? AND s.sku=?`, [playerId, NAME_CHANGE_CARD_SKU]);
    if (!row) return 0;
    return Math.max(0, Number(row.quantity || 0) -
      Number(row.reserved_quantity || 0));
  }

  async function ownProfilePayload(player) {
    const row = await profileRowById(player.id);
    const full = await store.sqlGet(
      `SELECT display_name_changed_at, profile_name_blocked,
              profile_photo_blocked FROM players WHERE id=?`, [player.id]);
    const completed = completedOfRow(row);
    const acct = accountProgress(row.account_xp);
    const ctx = await frameContext(player.id, row);
    const charRows = await ownedCharacterRows(player.id);
    const outfitRows = await ownedOutfitRows(player.id);
    const ownedCharIds = new Set(charRows.map((r) => r.character_id));
    const ownedOutfitIds = new Set(outfitRows.map((r) => r.outfit_id));
    const themeRows = await store.sqlAll(
      'SELECT theme_id FROM player_themes WHERE player_id=?', [player.id]);
    const ownedThemeIds = new Set(themeRows.map((r) => r.theme_id));
    const nameChangeCount = Math.max(0,
      Math.floor(Number(row.name_change_count) || 0));
    const cards = await nameChangeCardCount(player.id);
    const level50FrameId = row.account_level50_frame_id || null;
    const catalogs = await mergedCatalogs();
    return {
      ...publicProfile(row, { relationship: 'self', catalogs }),
      photoUrl: row.profile_photo_mime ? '/api/profile/photo' : null,
      ownedFrames: await ownedFrames(player.id, ctx, catalogs),
      ownedThemes: await ownedThemes(player.id, completed, catalogs),
      availableFrames: Object.values(catalogs.frames).map((frame) => ({
        ...frame,
        price: frame.price || 0,
        unlockConditionMy: frameUnlockConditionMy(frame),
        owned: frameUnlocked(frame, ctx),
        purchasable: frame.price > 0 &&
          !ctx.ownedFrameIds.has(frame.id) &&
          (frameLevelMet(frame, ctx) ||
           frame.unlockType === 'random_reward'),
        equipped: row.avatar_frame === frame.id,
      })),
      availableThemes: Object.values(catalogs.themes).map((theme) => ({
        ...theme,
        unlockLevel: theme.unlockLevel || 0,
        owned: theme.id === 'default' || ownedThemeIds.has(theme.id) ||
          theme.unlockLevel === 0 ||
          (!!theme.unlockLevel && completed >= theme.unlockLevel),
        equipped: (row.profile_theme || 'default') === theme.id,
      })),
      announcements: await liveAnnouncements(catalogs),
      nameChangeCount,
      nameChangeCards: cards,
      freeNameChangeAvailable: nameChangeCount === 0,
      nameChangeCardPrice: NAME_CHANGE_CARD_PRICE,
      nameChangeCardSku: NAME_CHANGE_CARD_SKU,
      characterPrice: CHARACTER_PRICE,
      presetAvatars: PRESET_AVATARS.map((a) => ({
        ...a, selected: row.preset_avatar === a.id,
        equipped: row.preset_avatar === a.id,
      })),
      characters: catalogs.characters.map((c) => ({
        ...c, price: Number.isInteger(c.price) ? c.price : CHARACTER_PRICE,
        owned: ownedCharIds.has(c.id),
        equipped: row.equipped_character === c.id,
      })),
      ownedCharacters: charRows.map((r) => ({
        ...(catalogs.characterById[r.character_id] ||
          CHARACTER_BY_ID[r.character_id] ||
          { id: r.character_id, nameMy: r.character_id }),
        price: catalogs.characterById[r.character_id] &&
            Number.isInteger(catalogs.characterById[r.character_id].price)
          ? catalogs.characterById[r.character_id].price : CHARACTER_PRICE,
        owned: true,
        equipped: row.equipped_character === r.character_id,
        source: r.source, acquiredAt: iso(r.acquired_at),
      })),
      ownedCharacterIds: [...ownedCharIds],
      outfits: catalogs.outfits.map((o) => ({
        ...o, free: o.price === 0,
        owned: o.price === 0 || ownedOutfitIds.has(o.id),
        equipped: row.equipped_outfit === o.id,
      })),
      ownedOutfits: outfitRows.map((r) => ({
        ...(catalogs.outfitById[r.outfit_id] ||
          OUTFIT_BY_ID[r.outfit_id] ||
          { id: r.outfit_id, nameMy: r.outfit_id }),
        free: !!(catalogs.outfitById[r.outfit_id] &&
          catalogs.outfitById[r.outfit_id].price === 0),
        owned: true, equipped: row.equipped_outfit === r.outfit_id,
        source: r.source, acquiredAt: iso(r.acquired_at),
      })),
      ownedOutfitIds: [...ownedOutfitIds],
      ...acct,
      accountSpendTotal: Math.max(0,
        Math.floor(Number(row.account_spend_total) || 0)),
      accountLevel50Frame: {
        claimed: !!Number(row.account_level50_frame_claimed),
        frameId: level50FrameId,
        frame: level50FrameId
          ? (catalogs.frames[level50FrameId] || FRAMES[level50FrameId] ||
             null) : null,
      },
      privacy: {
        showOnline: !!Number(row.show_online),
        showLastSeen: !!Number(row.show_last_seen),
      },
      // Kept for old clients; name changes no longer have a cooldown.
      nameChangeAvailableAt: null,
      nameBlocked: !!Number(full && full.profile_name_blocked),
      photoBlocked: !!Number(full && full.profile_photo_blocked),
      rank: rankOf ? await rankOf(player.id) : null,
      goldCoins: goldCoinsOf(row),
    };
  }

  async function profileResponse(res, playerId, extra) {
    const fresh = await store.playerById(playerId);
    const profile = await ownProfilePayload(fresh);
    return res.json({ ok: true, profile, goldCoins: profile.goldCoins,
      ...(extra || {}) });
  }
  function sendError(res, e) {
    return res.status(e.status).json({ ok: false, code: e.code,
      error: e.error, ...(e.extra || {}) });
  }

  // ---- manifest for the game UI ----
  app.get('/api/social/manifest', asyncHandler(async (req, res) => {
    const catalogs = await mergedCatalogs();
    res.json({
      ok: true,
      frames: Object.values(catalogs.frames).map((f) => ({ ...f,
        price: f.price || 0,
        unlockConditionMy: frameUnlockConditionMy(f) })),
      themes: Object.values(catalogs.themes),
      characters: catalogs.characters.map((c) => ({ ...c,
        price: Number.isInteger(c.price) ? c.price : CHARACTER_PRICE })),
      characterPrice: CHARACTER_PRICE,
      outfits: catalogs.outfits.map((o) => ({ ...o,
        free: o.price === 0 })),
      announcements: await liveAnnouncements(catalogs),
      presetAvatars: PRESET_AVATARS,
      nameChangeCard: { sku: NAME_CHANGE_CARD_SKU,
        price: NAME_CHANGE_CARD_PRICE, nameMy: 'နာမည်ပြောင်းကဒ်',
        firstChangeFree: true },
      accountLevel: {
        coinsPerXp: ACCOUNT_XP_COINS_PER_XP,
        xpForLevelFormula: '2*(L-1)*L',
        level50Xp: ACCOUNT_LEVEL50_XP,
        level50Reward: 'random_avatar_frame_once',
      },
      reportCategories: REPORT_CATEGORIES,
      limits: {
        photoMaxBytes: PHOTO_MAX_BYTES,
        photoMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
        displayNameMin: DISPLAY_NAME_MIN,
        displayNameMax: DISPLAY_NAME_MAX,
        nameChangeCooldownDays: 0,
        bioMax: BIO_MAX,
        chatMaxChars: CHAT_MAX_CHARS,
        friendCap: FRIEND_CAP,
      },
      privacy: {
        publicProfileFields: ['gameId', 'displayName', 'bio', 'hasPhoto',
          'avatarFrame', 'profileTheme', 'presetAvatar',
          'equippedCharacter', 'equippedOutfit', 'accountLevel',
          'level', 'completedLevels', 'totalStars', 'online',
          'lastSeenAt', 'memberSince'],
        neverPublic: ['phone', 'email', 'goldCoins'],
        searchByPhone: false,
        photoRequiresAuth: true,
      },
    });
  }));

  // Active announcements (custom, in their time window, + legacy).
  app.get('/api/announcements', asyncHandler(async (req, res) => {
    res.json({ ok: true, announcements: await liveAnnouncements() });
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

  function validateDisplayName(raw) {
    const name = String(raw || '').trim().replace(/\s+/g, ' ');
    if (name.length < DISPLAY_NAME_MIN || name.length > DISPLAY_NAME_MAX ||
        /[\u0000-\u001f\u007f]/.test(name)) {
      return { error: { status: 400, code: 'INVALID_DISPLAY_NAME',
        error: 'အမည်သည် ' + DISPLAY_NAME_MIN + '–' + DISPLAY_NAME_MAX +
          ' လုံး အတွင်း ဖြစ်ရပါမည်။' } };
    }
    if (containsBanned(name) ||
        RESERVED_NAME_WORDS.some((w) => name.toLowerCase().includes(w))) {
      return { error: { status: 400, code: 'NAME_NOT_ALLOWED',
        error: 'ဤအမည်ကို သုံး၍ မရပါ။ အခြားအမည် ရွေးပါ။' } };
    }
    if (/\d{7,}/.test(name.replace(/[\s-]/g, ''))) {
      return { error: { status: 400, code: 'NAME_NOT_ALLOWED',
        error: 'အမည်ထဲတွင် ဖုန်းနံပါတ် ထည့်၍ မရပါ။' } };
    }
    return { name };
  }

  // Apply a display-name change plus any extra profile column updates
  // atomically. First change free; later changes consume one Name
  // Change Card. Caller must hold withPlayerLock(playerId).
  // Returns null on success or an error object {status, code, error}.
  async function applyNameChange(playerId, rawName, extraSets, extraVals) {
    const v = validateDisplayName(rawName);
    if (v.error) return v.error;
    const name = v.name;
    const atMs = nowMs();
    const full = await store.sqlGet(
      `SELECT name, profile_name_blocked, name_change_count
       FROM players WHERE id=?`, [playerId]);
    const sets = [...(extraSets || [])];
    const vals = [...(extraVals || [])];
    let cardItemId = null;
    if (name !== full.name) {
      if (Number(full.profile_name_blocked)) {
        return { status: 403, code: 'NAME_BLOCKED',
          error: 'အမည်ပြောင်းခွင့်ကို စီမံသူက ပိတ်ထားပါသည်။' };
      }
      const dup = await store.sqlGet(
        `SELECT id FROM players WHERE id<>? AND LOWER(name)=LOWER(?)`,
        [playerId, name]);
      if (dup) {
        return { status: 409, code: 'NAME_TAKEN',
          error: 'ဤအမည်ကို အခြားကစားသမား သုံးထားပြီးဖြစ်သည်။ ' +
            'အခြားအမည် ရွေးပါ။' };
      }
      const count = Math.max(0, Math.floor(Number(full.name_change_count) || 0));
      if (count > 0) {
        const card = await store.sqlGet(
          `SELECT s.id AS item_id, i.quantity, i.reserved_quantity
           FROM shop_items s
           LEFT JOIN player_inventory i
             ON i.item_id=s.id AND i.player_id=?
           WHERE s.sku=?`, [playerId, NAME_CHANGE_CARD_SKU]);
        const available = card
          ? Number(card.quantity || 0) - Number(card.reserved_quantity || 0)
          : 0;
        if (!card || available < 1) {
          return { status: 403, code: 'NAME_CHANGE_CARD_REQUIRED',
            error: 'နာမည်ပြောင်းရန် Name Change Card (နာမည်ပြောင်းကဒ်) ' +
              'လိုအပ်ပါသည်။ Shop တွင် 4,500 Gold Coins ဖြင့် ' +
              'ဝယ်ယူနိုင်ပါသည်။',
            extra: { nameChangeCardPrice: NAME_CHANGE_CARD_PRICE,
              nameChangeCardSku: NAME_CHANGE_CARD_SKU } };
        }
        cardItemId = Number(card.item_id);
      }
      sets.push('name=?', 'display_name_changed_at=?',
        'name_change_count=COALESCE(name_change_count,0)+1');
      vals.push(name, atMs);
    }
    if (!sets.length && !cardItemId) return null; // same-name no-op
    await store.sqlTransaction(async (tx) => {
      if (cardItemId) {
        const upd = await tx.sqlRun(
          `UPDATE player_inventory SET quantity=quantity-1, updated_at=?
           WHERE player_id=? AND item_id=?
             AND quantity>COALESCE(reserved_quantity,0)`,
          [atMs, playerId, cardItemId]);
        if (!upd.changes) {
          const e = new Error('name change card unavailable');
          e.profileError = { status: 403,
            code: 'NAME_CHANGE_CARD_REQUIRED',
            error: 'နာမည်ပြောင်းရန် Name Change Card (နာမည်ပြောင်းကဒ်) ' +
              'လိုအပ်ပါသည်။ Shop တွင် 4,500 Gold Coins ဖြင့် ' +
              'ဝယ်ယူနိုင်ပါသည်။' };
          throw e;
        }
      }
      if (sets.length) {
        await tx.sqlRun(
          `UPDATE players SET ${sets.join(', ')}, updated_at=? WHERE id=?`,
          [...vals, atMs, playerId]);
      }
    }).catch((e) => {
      if (e && e.profileError) throw e.profileError;
      throw e;
    });
    return null;
  }

  async function checkFrameEquip(playerId, frameId, catalogsOpt) {
    const catalogs = catalogsOpt || await mergedCatalogs();
    const frame = catalogs.frames[frameId];
    if (!frame) {
      return { status: 400, code: 'UNKNOWN_FRAME',
        error: 'Avatar frame မမှန်ပါ။' };
    }
    const ctx = await frameContext(playerId);
    if (!frameUnlocked(frame, ctx)) {
      return { status: 403, code: 'FRAME_NOT_OWNED',
        error: 'ဤ Avatar frame ကို မရရှိသေးပါ။ ' +
          frameUnlockConditionMy(frame) + '။',
        extra: { unlockType: frame.unlockType,
          unlockLevel: frame.unlockLevel, price: frame.price || 0,
          purchasable: frame.price > 0,
          unlockConditionMy: frameUnlockConditionMy(frame) } };
    }
    return null;
  }
  async function checkThemeEquip(playerId, themeId, catalogsOpt) {
    const catalogs = catalogsOpt || await mergedCatalogs();
    const theme = catalogs.themes[themeId];
    if (!theme) {
      return { status: 400, code: 'UNKNOWN_THEME',
        error: 'Profile theme မမှန်ပါ။' };
    }
    if (themeId === 'default') return null;
    const owned = await store.sqlGet(
      'SELECT theme_id FROM player_themes WHERE player_id=? AND theme_id=?',
      [playerId, themeId]);
    if (owned) return null;
    const completed = completedOfRow(await profileRowById(playerId));
    if (theme.unlockLevel === 0) return null;
    if (theme.unlockLevel && completed >= theme.unlockLevel) return null;
    if (theme.unlockLevel >= 100) {
      return { status: 403, code: 'THEME_LOCKED_LEVEL100',
        error: 'အဆင့် 100 တွင် Unlock ဖြစ်မည်',
        extra: { unlockLevel: 100, completedLevels: completed } };
    }
    return { status: 403, code: 'THEME_NOT_OWNED',
      error: 'ဤ Profile theme ကို မရရှိသေးပါ။' };
  }

  app.put('/api/profile', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const body = bodyOf(req);
    await withPlayerLock(player.id, async () => {
      const sets = [];
      const vals = [];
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
          const err = await checkFrameEquip(player.id, frameId);
          if (err) return sendError(res, err);
          sets.push('avatar_frame=?'); vals.push(frameId);
        }
      }
      if (body.profileTheme !== undefined) {
        const themeId = String(body.profileTheme || 'default');
        const err = await checkThemeEquip(player.id, themeId);
        if (err) return sendError(res, err);
        sets.push('profile_theme=?'); vals.push(themeId);
      }
      if (body.showOnline !== undefined) {
        sets.push('show_online=?'); vals.push(body.showOnline ? 1 : 0);
      }
      if (body.showLastSeen !== undefined) {
        sets.push('show_last_seen=?'); vals.push(body.showLastSeen ? 1 : 0);
      }
      try {
        if (body.displayName !== undefined) {
          const err = await applyNameChange(
            player.id, body.displayName, sets, vals);
          if (err) return sendError(res, err);
        } else if (sets.length) {
          await store.sqlRun(
            `UPDATE players SET ${sets.join(', ')}, updated_at=? WHERE id=?`,
            [...vals, nowMs(), player.id]);
        }
      } catch (e) {
        if (e && e.status && e.code) return sendError(res, e);
        throw e;
      }
      return profileResponse(res, player.id);
    });
  }));

  app.post('/api/profile/name', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    if (penaltyLockedResponse(player, res)) return;
    const body = bodyOf(req);
    const raw = body.displayName !== undefined ? body.displayName : body.name;
    if (raw === undefined) {
      return res.status(400).json({ ok: false,
        code: 'INVALID_DISPLAY_NAME', error: 'အမည်အသစ် ထည့်ပါ။' });
    }
    await withPlayerLock(player.id, async () => {
      try {
        const err = await applyNameChange(player.id, raw, [], []);
        if (err) return sendError(res, err);
      } catch (e) {
        if (e && e.status && e.code) return sendError(res, e);
        throw e;
      }
      return profileResponse(res, player.id);
    });
  }));

  // Deduct coins + record purchase + equip + Account XP in one DB
  // transaction. Caller holds withPlayerLock and has checked balance
  // is only re-checked here against the fresh row.
  async function purchaseCosmetic(playerId, opts) {
    const atMs = nowMs();
    let result = null;
    await store.sqlTransaction(async (tx) => {
      const prow = await tx.sqlGet(
        'SELECT gold_coins FROM players WHERE id=?', [playerId]);
      const balance = Math.max(0, Math.floor(Number(prow.gold_coins) || 0));
      if (balance < opts.price) {
        const e = new Error('insufficient coins');
        e.profileError = { status: 403, code: 'INSUFFICIENT_COINS',
          error: 'Gold Coin မလုံလောက်ပါ။ လိုအပ်သော ပမာဏမှာ ' +
            opts.price.toLocaleString('en-US') + ' Gold Coins ဖြစ်သည်။',
          extra: { goldCoins: balance, price: opts.price } };
        throw e;
      }
      const balanceAfter = balance - opts.price;
      await tx.sqlRun(
        'UPDATE players SET gold_coins=?, coins=?, updated_at=? WHERE id=?',
        [balanceAfter, balanceAfter, atMs, playerId]);
      await tx.sqlRun(opts.insertSql, opts.insertParams(atMs));
      await tx.sqlRun(opts.equipSql, [opts.equipId, atMs, playerId]);
      await tx.sqlRun(
        `INSERT INTO coin_transactions(player_id, type, amount,
         balance_after, level, phone_tier, reason, client_result_id,
         created_at) VALUES(?,?,?, ?,NULL,NULL,?,NULL,?)`,
        [playerId, opts.txType, -opts.price, balanceAfter, opts.reason,
          atMs]);
      const acct = await grantAccountXpTx(tx, playerId, opts.price, atMs);
      result = { balanceAfter, charged: opts.price, ...acct };
    }).catch((e) => {
      if (e && e.profileError) throw e.profileError;
      throw e;
    });
    return result;
  }

  app.post('/api/profile/character', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    if (penaltyLockedResponse(player, res)) return;
    const body = bodyOf(req);
    const characterId = String(body.characterId || body.id || '');
    const catalogs = await mergedCatalogs();
    const character = catalogs.characterById[characterId];
    const characterPrice = character &&
        Number.isInteger(character.price)
      ? character.price : CHARACTER_PRICE;
    if (!character) {
      return res.status(400).json({ ok: false, code: 'UNKNOWN_CHARACTER',
        error: 'ဇာတ်ကောင် မမှန်ပါ။' });
    }
    await withPlayerLock(player.id, async () => {
      const atMs = nowMs();
      const ownedRows = await ownedCharacterRows(player.id);
      const owned = ownedRows.some((r) => r.character_id === characterId);
      let extra = { charged: 0 };
      try {
        if (owned) {
          await store.sqlRun(
            `UPDATE players SET equipped_character=?, updated_at=?
             WHERE id=?`, [characterId, atMs, player.id]);
        } else if (!ownedRows.length) {
          await store.sqlTransaction(async (tx) => {
            await tx.sqlRun(
              `INSERT INTO player_characters(player_id, character_id,
               source, acquired_at) VALUES(?,?,'free',?)
               ON CONFLICT DO NOTHING`, [player.id, characterId, atMs]);
            await tx.sqlRun(
              `UPDATE players SET equipped_character=?, updated_at=?
               WHERE id=?`, [characterId, atMs, player.id]);
          });
          extra = { charged: 0, freeFirstCharacter: true };
        } else {
          extra = await purchaseCosmetic(player.id, {
            price: characterPrice,
            insertSql: `INSERT INTO player_characters(player_id,
              character_id, source, acquired_at)
              VALUES(?,?,'purchase',?) ON CONFLICT DO NOTHING`,
            insertParams: (t) => [player.id, characterId, t],
            equipSql: `UPDATE players SET equipped_character=?,
              updated_at=? WHERE id=?`,
            equipId: characterId,
            txType: 'character_purchase',
            reason: 'character_purchase:' + characterId,
          });
        }
      } catch (e) {
        if (e && e.status && e.code) return sendError(res, e);
        throw e;
      }
      return profileResponse(res, player.id, extra);
    });
  }));

  app.post('/api/profile/outfit', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    if (penaltyLockedResponse(player, res)) return;
    const body = bodyOf(req);
    const outfitId = String(body.outfitId || body.id || '');
    const catalogs = await mergedCatalogs();
    const outfit = catalogs.outfitById[outfitId];
    if (!outfit) {
      return res.status(400).json({ ok: false, code: 'UNKNOWN_OUTFIT',
        error: 'ဝတ်စုံ မမှန်ပါ။' });
    }
    await withPlayerLock(player.id, async () => {
      const atMs = nowMs();
      const owned = await store.sqlGet(
        `SELECT outfit_id FROM player_outfits
         WHERE player_id=? AND outfit_id=?`, [player.id, outfitId]);
      let extra = { charged: 0 };
      try {
        if (owned) {
          await store.sqlRun(
            `UPDATE players SET equipped_outfit=?, updated_at=? WHERE id=?`,
            [outfitId, atMs, player.id]);
        } else if (outfit.price === 0) {
          await store.sqlTransaction(async (tx) => {
            await tx.sqlRun(
              `INSERT INTO player_outfits(player_id, outfit_id, source,
               acquired_at) VALUES(?,?,'free',?) ON CONFLICT DO NOTHING`,
              [player.id, outfitId, atMs]);
            await tx.sqlRun(
              `UPDATE players SET equipped_outfit=?, updated_at=?
               WHERE id=?`, [outfitId, atMs, player.id]);
          });
        } else {
          extra = await purchaseCosmetic(player.id, {
            price: outfit.price,
            insertSql: `INSERT INTO player_outfits(player_id, outfit_id,
              source, acquired_at) VALUES(?,?,'purchase',?)
              ON CONFLICT DO NOTHING`,
            insertParams: (t) => [player.id, outfitId, t],
            equipSql: `UPDATE players SET equipped_outfit=?,
              updated_at=? WHERE id=?`,
            equipId: outfitId,
            txType: 'outfit_purchase',
            reason: 'outfit_purchase:' + outfitId,
          });
        }
      } catch (e) {
        if (e && e.status && e.code) return sendError(res, e);
        throw e;
      }
      return profileResponse(res, player.id, extra);
    });
  }));

  app.post('/api/profile/frame', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const body = bodyOf(req);
    const raw = body.avatarFrame !== undefined ? body.avatarFrame
      : body.frameId;
    await withPlayerLock(player.id, async () => {
      if (raw === null || raw === '' || raw === undefined) {
        await store.sqlRun(
          'UPDATE players SET avatar_frame=NULL, updated_at=? WHERE id=?',
          [nowMs(), player.id]);
        return profileResponse(res, player.id);
      }
      const frameId = String(raw);
      const catalogs = await mergedCatalogs();
      const frame = catalogs.frames[frameId];
      if (!frame) {
        return res.status(400).json({ ok: false, code: 'UNKNOWN_FRAME',
          error: 'Avatar frame မမှန်ပါ။' });
      }
      const ctx = await frameContext(player.id);
      if (frameUnlocked(frame, ctx)) {
        await store.sqlRun(
          'UPDATE players SET avatar_frame=?, updated_at=? WHERE id=?',
          [frameId, nowMs(), player.id]);
        return profileResponse(res, player.id, { charged: 0 });
      }
      // Priced custom frame: buy:true deducts Gold Coins, records
      // ownership and equips, all server-authoritatively.
      const buyable = frame.price > 0 &&
        (frameLevelMet(frame, ctx) ||
         frame.unlockType === 'random_reward');
      if (body.buy === true && buyable) {
        try {
          const extra = await purchaseCosmetic(player.id, {
            price: frame.price,
            insertSql: `INSERT INTO player_frames(player_id, frame_id,
              source, acquired_at) VALUES(?,?,'purchase',?)
              ON CONFLICT DO NOTHING`,
            insertParams: (t) => [player.id, frameId, t],
            equipSql: `UPDATE players SET avatar_frame=?,
              updated_at=? WHERE id=?`,
            equipId: frameId,
            txType: 'frame_purchase',
            reason: 'frame_purchase:' + frameId,
          });
          return profileResponse(res, player.id, extra);
        } catch (e) {
          if (e && e.status && e.code) return sendError(res, e);
          throw e;
        }
      }
      const err = await checkFrameEquip(player.id, frameId, catalogs);
      if (err) return sendError(res, err);
      await store.sqlRun(
        'UPDATE players SET avatar_frame=?, updated_at=? WHERE id=?',
        [frameId, nowMs(), player.id]);
      return profileResponse(res, player.id);
    });
  }));

  app.post('/api/profile/theme', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const body = bodyOf(req);
    const themeId = String(body.themeId || body.profileTheme || 'default');
    await withPlayerLock(player.id, async () => {
      const err = await checkThemeEquip(player.id, themeId);
      if (err) return sendError(res, err);
      await store.sqlRun(
        'UPDATE players SET profile_theme=?, updated_at=? WHERE id=?',
        [themeId, nowMs(), player.id]);
      return profileResponse(res, player.id);
    });
  }));

  app.post('/api/profile/preset-avatar', asyncHandler(async (req, res) => {
    const player = await requirePlayer(req, res);
    if (!player) return;
    const body = bodyOf(req);
    const raw = body.presetAvatar !== undefined ? body.presetAvatar
      : body.presetAvatarId;
    await withPlayerLock(player.id, async () => {
      if (raw === null || raw === '') {
        await store.sqlRun(
          'UPDATE players SET preset_avatar=NULL, updated_at=? WHERE id=?',
          [nowMs(), player.id]);
        return profileResponse(res, player.id);
      }
      const presetId = String(raw || '');
      if (!PRESET_AVATAR_IDS.has(presetId)) {
        return res.status(400).json({ ok: false,
          code: 'UNKNOWN_PRESET_AVATAR', error: 'Preset Avatar မမှန်ပါ။' });
      }
      await store.sqlRun(
        `UPDATE players SET preset_avatar=?, profile_photo_mime=NULL,
         profile_photo_data=NULL, profile_photo_updated_at=NULL,
         updated_at=? WHERE id=?`, [presetId, nowMs(), player.id]);
      return profileResponse(res, player.id);
    });
  }));

  // Fallback claim for the one-time Account Level 50 random frame
  // (normally granted automatically by the purchase that crosses 50).
  app.post('/api/profile/account-level50-frame/claim',
    asyncHandler(async (req, res) => {
      const player = await requirePlayer(req, res);
      if (!player) return;
      if (penaltyLockedResponse(player, res)) return;
      await withPlayerLock(player.id, async () => {
        const row = await profileRowById(player.id);
        if (Number(row.account_level50_frame_claimed)) {
          const frameId = row.account_level50_frame_id;
          return profileResponse(res, player.id, {
            alreadyClaimed: true,
            accountLevelReward: frameId && FRAMES[frameId]
              ? { frame: { ...FRAMES[frameId],
                  unlockConditionMy:
                    frameUnlockConditionMy(FRAMES[frameId]) } }
              : null,
          });
        }
        if (accountLevelForXp(row.account_xp) < 50) {
          return res.status(403).json({ ok: false,
            code: 'ACCOUNT_LEVEL50_NOT_REACHED',
            error: 'အကောင့်အဆင့် 50 ရောက်မှ ကျပန်း Avatar Frame ' +
              'ဆုကို ရယူနိုင်ပါသည်။',
            accountLevel: accountLevelForXp(row.account_xp),
            accountXp: Math.max(0, Math.floor(Number(row.account_xp) || 0)),
            requiredAccountLevel: 50 });
        }
        const frame = await store.sqlTransaction((tx) =>
          maybeGrantAccountLevel50FrameTx(tx, player.id, nowMs()));
        return profileResponse(res, player.id, {
          alreadyClaimed: false,
          accountLevelReward: frame ? { frame } : null,
        });
      });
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
       profile_photo_updated_at=?, preset_avatar=NULL, updated_at=?
       WHERE id=?`,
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
    if (penaltyLockedResponse(player, res)) return;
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
        ownedFrames: await ownedFrames(playerId, null,
          await mergedCatalogs()),
        ownedThemes: await ownedThemes(playerId, undefined,
          await mergedCatalogs()),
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
      const catalogs = await mergedCatalogs();
      if (frameId && !catalogs.frames[frameId]) {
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
      const catalogs = await mergedCatalogs();
      if (!catalogs.themes[themeId]) {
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
      const catalogs = await mergedCatalogs();
      if (!catalogs.frames[frameId]) {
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
      const catalogs = await mergedCatalogs();
      if (!catalogs.themes[themeId] || themeId === 'default') {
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
    const catalogs2 = await mergedCatalogs();
    res.json({ ok: true, action,
      ownedFrames: await ownedFrames(playerId, null, catalogs2),
      ownedThemes: await ownedThemes(playerId, undefined, catalogs2) });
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

  // ---- Admin remote content CRUD (custom_content) ----
  // Every mutation is audit-logged. Built-in catalog ids are read-only:
  // create/edit/delete/publish on a built-in id returns 409.
  function publicCustomRow(row) {
    return { kind: row.kind, id: row.id,
      active: Number(row.active) === 1,
      item: parseCustomItem(row),
      createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
      createdBy: row.created_by || null };
  }
  async function customRowById(id) {
    try {
      return await store.sqlGet(
        'SELECT * FROM custom_content WHERE id=?', [id]);
    } catch { return null; }
  }
  function builtinConflict(res, kind, id) {
    return res.status(409).json({ ok: false, code: 'BUILTIN_READ_ONLY',
      error: 'မူလပါဝင်ပြီးသား ' + kind + ' (' + id + ') ကို ' +
        'ပြင်/ဖျက်၍ မရပါ။ အသစ်တစ်ခုသာ ဖန်တီးနိုင်ပါသည်။' });
  }

  app.get('/api/admin/content', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const kind = req.query.kind ? String(req.query.kind) : null;
    if (kind && !CUSTOM_KINDS.includes(kind)) {
      return res.status(400).json({ ok: false,
        error: 'kind မမှန်ပါ။', kinds: CUSTOM_KINDS });
    }
    const rows = await customContentRows(kind);
    res.json({ ok: true, kinds: CUSTOM_KINDS,
      items: rows.map(publicCustomRow),
      content: rows.map(publicCustomRow) });
  }));

  // Preview: the merged catalog entry exactly as players see it
  // (works for built-ins too; inactive custom items preview as they
  // would appear once published, with active:false noted).
  app.get('/api/admin/content/preview', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const kind = String(req.query.kind || '');
    const id = String(req.query.id || '');
    if (!CUSTOM_KINDS.includes(kind) || !id) {
      return res.status(400).json({ ok: false,
        error: 'kind နှင့် id လိုအပ်ပါသည်။', kinds: CUSTOM_KINDS });
    }
    const catalogs = await mergedCatalogs();
    let entry = null;
    if (kind === 'frame') {
      const f = catalogs.frames[id];
      if (f) entry = { ...f, price: f.price || 0,
        unlockConditionMy: frameUnlockConditionMy(f) };
    } else if (kind === 'theme') entry = catalogs.themes[id] || null;
    else if (kind === 'character') {
      const c = catalogs.characterById[id];
      if (c) entry = { ...c,
        price: Number.isInteger(c.price) ? c.price : CHARACTER_PRICE };
    } else if (kind === 'outfit') {
      const o = catalogs.outfitById[id];
      if (o) entry = { ...o, free: o.price === 0 };
    } else if (kind === 'announcement') {
      const a = catalogs.announcements.find((x) => x.id === id);
      if (a) entry = publicCustomAnnouncement(a);
    }
    const row = await customRowById(id);
    if (!entry && row && row.kind === kind) {
      const item = parseCustomItem(row);
      if (item) {
        entry = kind === 'announcement'
          ? publicCustomAnnouncement(item)
          : { ...item, ...(kind === 'frame'
              ? { price: item.price || 0,
                  unlockConditionMy: frameUnlockConditionMy(item) }
              : {}) };
      }
    }
    if (!entry) {
      return res.status(404).json({ ok: false,
        error: 'အကြောင်းအရာ မတွေ့ပါ။' });
    }
    res.json({ ok: true, kind, id,
      active: row ? Number(row.active) === 1 : true,
      builtin: builtinIdExists(kind, id), item: entry, preview: entry });
  }));

  app.post('/api/admin/content', asyncHandler(async (req, res) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const body = bodyOf(req);
    const kind = String(body.kind || '');
    const rawItem = body.item && typeof body.item === 'object'
      ? body.item : body;
    const v = validateCustomContent(kind, rawItem);
    if (v.error) {
      return res.status(400).json({ ok: false, code: 'INVALID_CONTENT',
        error: v.error });
    }
    const item = v.item;
    if (builtinIdExists(kind, item.id)) {
      return builtinConflict(res, kind, item.id);
    }
    const existing = await customRowById(item.id);
    if (existing) {
      return res.status(409).json({ ok: false, code: 'CONTENT_EXISTS',
        error: 'id (' + item.id + ') ကို ' + existing.kind +
          ' အဖြစ် သုံးထားပြီးဖြစ်သည်။ ပြင်ရန် PUT သုံးပါ။' });
    }
    // New content starts unpublished unless active:true is sent;
    // publish with POST /api/admin/content/:kind/:id/publish.
    const active = body.active !== undefined ? !!body.active
      : (rawItem.active !== undefined ? !!rawItem.active : false);
    const atMs = nowMs();
    await store.sqlRun(
      `INSERT INTO custom_content(id, kind, data_json, active,
       created_at, updated_at, created_by) VALUES(?,?,?,?,?,?,?)`,
      [item.id, kind, JSON.stringify(item), active ? 1 : 0,
       atMs, atMs, admin.username || null]);
    await audit(admin, 'content_create', 'custom_content',
      kind + ':' + item.id, { kind, id: item.id, active, item });
    const row = await customRowById(item.id);
    res.status(201).json({ ok: true, ...publicCustomRow(row) });
  }));

  // Shared handlers for /:kind/:id and the /:id aliases the Web and
  // Native admin clients use (kind is looked up by id for aliases).
  async function resolveContentTarget(req, res, kindParam) {
    const id = String(req.params.id || '');
    if (kindParam) {
      const kind = String(kindParam);
      if (!CUSTOM_KINDS.includes(kind)) {
        res.status(400).json({ ok: false, error: 'kind မမှန်ပါ။',
          kinds: CUSTOM_KINDS });
        return null;
      }
      if (builtinIdExists(kind, id)) {
        builtinConflict(res, kind, id);
        return null;
      }
      const existing = await customRowById(id);
      if (!existing || existing.kind !== kind) {
        res.status(404).json({ ok: false,
          error: 'အကြောင်းအရာ မတွေ့ပါ။' });
        return null;
      }
      return { kind, id, existing };
    }
    const existing = await customRowById(id);
    if (existing) return { kind: existing.kind, id, existing };
    const builtinKind = builtinKindOf(id);
    if (builtinKind) {
      builtinConflict(res, builtinKind, id);
      return null;
    }
    res.status(404).json({ ok: false, error: 'အကြောင်းအရာ မတွေ့ပါ။' });
    return null;
  }

  async function editCustomContent(req, res, kindParam) {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const target = await resolveContentTarget(req, res, kindParam);
    if (!target) return;
    const { kind, id, existing } = target;
    const body = bodyOf(req);
    const rawItem = body.item && typeof body.item === 'object'
      ? body.item : body;
    if (rawItem.id !== undefined && String(rawItem.id) !== id) {
      return res.status(400).json({ ok: false,
        error: 'id ကို ပြောင်း၍ မရပါ။' });
    }
    // Partial edits merge over the stored item, then re-validate whole.
    const merged = { ...(parseCustomItem(existing) || {}), ...rawItem, id };
    const v = validateCustomContent(kind, merged);
    if (v.error) {
      return res.status(400).json({ ok: false, code: 'INVALID_CONTENT',
        error: v.error });
    }
    const active = body.active !== undefined ? !!body.active
      : (rawItem.active !== undefined ? !!rawItem.active
        : Number(existing.active) === 1);
    await store.sqlRun(
      `UPDATE custom_content SET data_json=?, active=?, updated_at=?
       WHERE id=?`,
      [JSON.stringify(v.item), active ? 1 : 0, nowMs(), id]);
    await audit(admin, 'content_update', 'custom_content',
      kind + ':' + id, { kind, id, active, item: v.item });
    const row = await customRowById(id);
    res.json({ ok: true, ...publicCustomRow(row) });
  }
  app.put('/api/admin/content/:kind/:id',
    asyncHandler((req, res) => editCustomContent(req, res, req.params.kind)));
  app.put('/api/admin/content/:id',
    asyncHandler((req, res) => editCustomContent(req, res, null)));
  app.post('/api/admin/content/:id',
    asyncHandler((req, res) => editCustomContent(req, res, null)));

  // Soft delete: deactivate only, so owned cosmetics are never orphaned
  // and the item can be re-published later.
  async function deleteCustomContent(req, res, kindParam) {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const target = await resolveContentTarget(req, res, kindParam);
    if (!target) return;
    const { kind, id } = target;
    await store.sqlRun(
      'UPDATE custom_content SET active=0, updated_at=? WHERE id=?',
      [nowMs(), id]);
    await audit(admin, 'content_delete', 'custom_content',
      kind + ':' + id, { kind, id, softDelete: true });
    const row = await customRowById(id);
    res.json({ ok: true, deleted: true, deactivated: true,
      ...publicCustomRow(row) });
  }
  app.delete('/api/admin/content/:kind/:id',
    asyncHandler((req, res) =>
      deleteCustomContent(req, res, req.params.kind)));
  app.delete('/api/admin/content/:id',
    asyncHandler((req, res) => deleteCustomContent(req, res, null)));
  app.post('/api/admin/content/:kind/:id/delete',
    asyncHandler((req, res) =>
      deleteCustomContent(req, res, req.params.kind)));
  app.post('/api/admin/content/:id/delete',
    asyncHandler((req, res) => deleteCustomContent(req, res, null)));

  async function publishCustomContent(req, res, kindParam, forceActive) {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const target = await resolveContentTarget(req, res, kindParam);
    if (!target) return;
    const { kind, id } = target;
    const body = bodyOf(req);
    const active = forceActive !== undefined ? forceActive
      : body.active !== undefined ? !!body.active : true;
    await store.sqlRun(
      'UPDATE custom_content SET active=?, updated_at=? WHERE id=?',
      [active ? 1 : 0, nowMs(), id]);
    await audit(admin, active ? 'content_publish' : 'content_unpublish',
      'custom_content', kind + ':' + id, { kind, id, active });
    const row = await customRowById(id);
    res.json({ ok: true, ...publicCustomRow(row) });
  }
  app.post('/api/admin/content/:kind/:id/publish',
    asyncHandler((req, res) =>
      publishCustomContent(req, res, req.params.kind, undefined)));
  app.post('/api/admin/content/:kind/:id/unpublish',
    asyncHandler((req, res) =>
      publishCustomContent(req, res, req.params.kind, false)));
  app.post('/api/admin/content/:id/publish',
    asyncHandler((req, res) => publishCustomContent(req, res, null, true)));
  app.post('/api/admin/content/:id/unpublish',
    asyncHandler((req, res) => publishCustomContent(req, res, null, false)));

}

module.exports = { registerSocialRoutes, FRAMES, THEMES, CHARACTERS,
  OUTFITS, PRESET_AVATARS, NAME_CHANGE_CARD_SKU, NAME_CHANGE_CARD_PRICE,
  CHARACTER_PRICE, ACCOUNT_XP_COINS_PER_XP, ACCOUNT_LEVEL50_XP,
  accountXpForLevel, accountLevelForXp, accountProgress,
  frameUnlockConditionMy, maybeGrantAccountLevel50FrameTx,
  CUSTOM_KINDS, validateCustomContent, builtinIdExists, builtinKindOf,
  EFFECT_ALIASES, UNLOCK_TYPE_ALIASES, OUTFIT_TIER_ALIASES,
  grantAccountXpTx,
  DEFAULT_MILESTONE_CONFIG, MILESTONE_LEVELS, REPORT_CATEGORIES };
