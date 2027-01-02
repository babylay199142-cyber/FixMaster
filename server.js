// FixMaster (ဖုန်းပြုပြင်ရေးဂိမ်း) — online backend.
//
// - Serves the static game from public/ (drop the final game export there).
// - API: register / login / logout / me / progress / leaderboard / certificate.
// - Persistence: Postgres when DATABASE_URL is set (survives redeploys on
//   Render); local SQLite file fallback for development and tests.
// - Passwords are hashed with scrypt. Session tokens are random and only
//   their SHA-256 hash is stored. Passwords and raw tokens are never logged
//   or returned (the raw token is returned once, in register/login responses).
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multiplayer = require('./multiplayer');
const socialModule = require('./social');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATABASE_URL = process.env.DATABASE_URL || '';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

const TOTAL_LEVELS = 100;
const MAX_TOTAL_STARS = 300;
// Login persistence: a session token lives 90 days in the player's
// localStorage and is renewed (sliding) whenever less than 30 days remain,
// so an active player stays logged in until they press Logout.
const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const SESSION_RENEW_BELOW_MS = 30 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Gold Coin economy (server-enforced; the client never sets a balance).
// Success pays a reward by repaired-phone value tier; damage caused by
// haste/thoughtlessness deducts compensation by tier and severity. If the
// compensation is more than the balance, the balance goes to 0 and the
// account is locked from normal play for 1 hour (Tutorial/Learning Mode
// only). Paying compensation in full down to exactly 0 does NOT lock —
// only a later compensation the player cannot fully pay locks the account.
// After a lock expires, a one-off Second Chance of +200 coins is granted
// at most once per UTC day (see maybeGrantSecondChance).
// ---------------------------------------------------------------------------
const STARTING_GOLD_COINS = 1000;
const LOCK_MINUTES = 60;
const LOCK_MS = LOCK_MINUTES * 60 * 1000;
const SECOND_CHANCE_COINS = 200;
const PARTIAL_COMPENSATION_RATE = 0.15;
const REPLAY_PRACTICE_BONUS_RATE = 0.10;
const PHONE_TIERS = {
  budget: { reward: 120, compensation: 400 },
  midrange: { reward: 300, compensation: 1200 },
  flagship: { reward: 800, compensation: 3500 },
  foldable_premium: { reward: 1500, compensation: 7000 },
  data_critical_rare: { reward: 2500, compensation: 12000 },
};
// Accepted spellings from game builds -> canonical tier id above.
const PHONE_TIER_ALIASES = {
  budget: 'budget',
  midrange: 'midrange', mid_range: 'midrange', 'mid-range': 'midrange',
  flagship: 'flagship',
  foldable: 'foldable_premium', premium: 'foldable_premium',
  foldable_premium: 'foldable_premium', 'foldable/premium': 'foldable_premium',
  'foldable-premium': 'foldable_premium',
  data_critical: 'data_critical_rare', rare: 'data_critical_rare',
  data_critical_rare: 'data_critical_rare',
  'data-critical': 'data_critical_rare', 'data-critical/rare': 'data_critical_rare',
  'data_critical/rare': 'data_critical_rare',
};
const SEVERITY_MULTIPLIERS = { minor: 0.25, moderate: 0.5, severe: 1.0 };
const LEVEL_OUTCOMES = ['success', 'partial', 'failure', 'damaged'];

// Fictional phone catalog per tier (no real brands/models). Prices are
// indicative Myanmar market ranges in MMK for the game story only.
const PHONE_TIER_CATALOG = {
  budget: {
    label: 'Budget', models: ['Orbit A12', 'Value Y20', 'Nova Lite 5'],
    mmkRange: '250,000-600,000 MMK',
  },
  midrange: {
    label: 'Midrange', models: ['Nova X50', 'Orbit Note 12', 'Pixel-class M8'],
    mmkRange: '700,000-1,500,000 MMK',
  },
  flagship: {
    label: 'Flagship', models: ['Nova Ultra 15', 'Orbit Pro Max', 'Titan X1'],
    mmkRange: '1,800,000-4,500,000 MMK',
  },
  foldable_premium: {
    label: 'Foldable / Premium', models: ['Orbit Fold Z', 'Nova Flip Ultra'],
    mmkRange: '4,500,000-8,000,000 MMK',
  },
  data_critical_rare: {
    label: 'Data-Critical / Rare',
    models: ['Orbit Vault X', 'Nova Archive Pro'],
    mmkRange: 'Customer data at risk — value beyond the device price',
  },
};

// Live economy config: defaults above, overridable by the owner in the
// Admin Dashboard and stored in the DB `config` table (key 'economy').
// Cached in memory; loaded at startup and refreshed on every admin edit,
// so changes affect new accounts and new level results immediately.
let economyConfig = {
  startingCoins: STARTING_GOLD_COINS,
  lockMinutes: LOCK_MINUTES,
  tiers: JSON.parse(JSON.stringify(PHONE_TIERS)),
};
function econ() { return economyConfig; }
function tierAmounts(phoneTier) {
  return economyConfig.tiers[phoneTier] || PHONE_TIERS[phoneTier];
}

// Server settings (Admin Dashboard): maintenance mode + multiplayer toggle.
// Stored in DB config key 'server_settings', cached in memory.
let serverSettings = {
  maintenanceMode: false,
  maintenanceMessage: 'ဂိမ်းကို ခဏတာ ပြင်ဆင်နေပါတယ်။ ခဏနေမှ ပြန်ဝင်ပါ။',
  multiplayerEnabled: true,
};
function normalizeServerSettings(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  return {
    maintenanceMode: !!o.maintenanceMode,
    maintenanceMessage: String(o.maintenanceMessage || serverSettings.maintenanceMessage).slice(0, 300),
    multiplayerEnabled: o.multiplayerEnabled !== false,
  };
}

// Shop seed catalog: real-world phone-repair categories. Every item type
// has 4 quality variants, each its own shop item with its own buy/sell
// price, stock, durability, precision and gameplay effects:
//   tools/software/consumables: basic / standard / professional / master
//   spare parts:                copy / oem / genuine / master
// Sell-back is 30-60% of buy price (and scales with remaining durability).
// Seeded once (catalog v2); afterwards the owner manages items in Admin.
const SHOP_QUALITY_PROFILES = {
  basic:        { mult: 1.0, sellRate: 0.35, precision: 45, successBonus: 2,  damageRiskReduction: 2,  timeReduction: 0,  durabilityMax: 80,  reqOffset: 0,  stock: 100 },
  standard:     { mult: 1.8, sellRate: 0.40, precision: 60, successBonus: 5,  damageRiskReduction: 5,  timeReduction: 5,  durabilityMax: 100, reqOffset: 5,  stock: 50 },
  professional: { mult: 3.2, sellRate: 0.50, precision: 75, successBonus: 9,  damageRiskReduction: 10, timeReduction: 10, durabilityMax: 130, reqOffset: 15, stock: 25 },
  master:       { mult: 5.5, sellRate: 0.60, precision: 90, successBonus: 14, damageRiskReduction: 16, timeReduction: 15, durabilityMax: 180, reqOffset: 30, stock: 10 },
  copy:         { mult: 1.0, sellRate: 0.30, precision: 45, successBonus: 0,  damageRiskReduction: 0,  timeReduction: 0,  durabilityMax: 100, reqOffset: 0,  stock: 50 },
  oem:          { mult: 1.9, sellRate: 0.40, precision: 65, successBonus: 4,  damageRiskReduction: 5,  timeReduction: 0,  durabilityMax: 120, reqOffset: 5,  stock: 30 },
  genuine:      { mult: 3.2, sellRate: 0.50, precision: 85, successBonus: 8,  damageRiskReduction: 10, timeReduction: 0,  durabilityMax: 150, reqOffset: 12, stock: 20 },
  // parts master uses the master profile price-wise via PARTS_MASTER below
};
const PARTS_MASTER_PROFILE = { mult: 4.5, sellRate: 0.60, precision: 95, successBonus: 12, damageRiskReduction: 15, timeReduction: 0, durabilityMax: 200, reqOffset: 25, stock: 10 };
// v3: adds Sugon / YCS branded bench equipment (professional/master only).
const SHOP_CATALOG_VERSION = '3';

// [name, category, baseBuyPrice, requiredLevel, description]
const SHOP_BASE_ITEMS = [
  // Hand tools
  ['Precision Screwdriver Set', 'hand_tools', 150, 1, 'Phillips, Torx, Pentalobe and tri-point bits for phone opening.'],
  ['Tweezers', 'hand_tools', 80, 1, 'Fine-tip tweezers for screws, flex cables and small parts.'],
  ['Pry Tool / Spudger Set', 'hand_tools', 90, 1, 'Nylon and metal spudgers for safe prying without damage.'],
  ['Opening Picks', 'hand_tools', 60, 1, 'Thin picks to slice adhesive around screens and back glass.'],
  ['Suction Cup', 'hand_tools', 70, 1, 'Lift screens and back glass evenly.'],
  ['SIM Ejector Tool', 'hand_tools', 30, 1, 'SIM tray ejector pins.'],
  ['Anti-Static Brush', 'hand_tools', 60, 2, 'ESD-safe brush for board and connector cleaning.'],
  // Opening / heat
  ['Heat Gun', 'opening_heat', 600, 8, 'Controlled heat for screen and back-glass removal.'],
  ['Hot Plate', 'opening_heat', 900, 12, 'Even pre-heating plate for adhesive softening.'],
  ['Screen Separator', 'opening_heat', 1200, 15, 'Heated separator for display assembly work.'],
  ['OCA Laminator', 'opening_heat', 3500, 30, 'OCA lamination for glass-only refurbishment.'],
  ['Bubble Remover', 'opening_heat', 2500, 25, 'Autoclave bubble removal after lamination.'],
  // Diagnostics
  ['Multimeter', 'diagnostics', 300, 3, 'Voltage, continuity and diode-mode checks.'],
  ['DC Power Supply', 'diagnostics', 1100, 12, 'Bench power with current reading for boot diagnosis.'],
  ['Battery Tester', 'diagnostics', 450, 5, 'Battery health, cycles and internal resistance.'],
  ['USB Current Meter', 'diagnostics', 200, 3, 'Charging current and voltage monitoring.'],
  ['Thermal Camera', 'diagnostics', 5000, 35, 'Find short circuits and hot components fast.'],
  ['Oscilloscope', 'diagnostics', 4000, 40, 'Signal-level board diagnosis.'],
  ['Board Test Fixture', 'diagnostics', 1800, 25, 'Power and test boards outside the housing.'],
  // Soldering / rework
  ['Soldering Station', 'soldering_rework', 2500, 18, 'Temperature-controlled soldering and rework.'],
  ['Hot Air Station', 'soldering_rework', 2200, 18, 'Hot-air rework for ICs and connectors.'],
  ['Solder Wire', 'soldering_rework', 120, 10, 'Leaded/lead-free solder wire for board work.'],
  ['Flux', 'soldering_rework', 90, 10, 'No-clean flux for clean joints.'],
  ['Solder Wick', 'soldering_rework', 70, 10, 'Desoldering braid.'],
  ['Jumper Wire', 'soldering_rework', 80, 20, 'Fine enamelled wire for trace repair.'],
  ['BGA Stencil', 'soldering_rework', 350, 28, 'Reballing stencils for common ICs.'],
  ['Reballing Kit', 'soldering_rework', 800, 28, 'Solder balls, paste and reballing platform.'],
  ['Microscope', 'soldering_rework', 1800, 15, 'Board-level inspection and micro-soldering view.'],
  ['Fume Extractor', 'soldering_rework', 700, 12, 'Solder fume extraction for a safe bench.'],
  // Cleaning / safety
  ['Ultrasonic Cleaner', 'cleaning_safety', 1300, 15, 'Ultrasonic cleaning for boards and parts.'],
  ['IPA Cleaning Kit', 'cleaning_safety', 150, 2, 'Isopropyl alcohol, bottles and cleaning swabs.'],
  ['ESD Mat and Strap', 'cleaning_safety', 250, 2, 'Anti-static mat and wrist strap.'],
  ['Safety Glasses', 'cleaning_safety', 100, 1, 'Eye protection for glass and battery work.'],
  ['Battery Fireproof Bag', 'cleaning_safety', 180, 3, 'Safe storage for swollen/damaged batteries.'],
  ['Magnetic Screw Tray', 'cleaning_safety', 90, 1, 'Keep screws organised by position.'],
  // Spare parts (copy / oem / genuine / master)
  ['Display Screen', 'spare_parts', 400, 5, 'Replacement display. Tell the customer the quality honestly.'],
  ['Battery', 'spare_parts', 250, 3, 'Replacement battery. Check swelling and safety first.'],
  ['Charging Port / Flex', 'spare_parts', 180, 5, 'Charging port board / flex cable.'],
  ['Camera Module', 'spare_parts', 300, 8, 'Front/rear camera module.'],
  ['Speaker', 'spare_parts', 150, 5, 'Earpiece / loudspeaker module.'],
  ['Microphone', 'spare_parts', 120, 5, 'Microphone module / flex.'],
  ['Vibration Motor', 'spare_parts', 100, 5, 'Taptic / vibration motor.'],
  ['Fingerprint Sensor', 'spare_parts', 350, 12, 'Fingerprint sensor / flex. Calibration may be required.'],
  ['Face ID Module', 'spare_parts', 600, 20, 'Face-recognition module. Pairing/calibration may be required.'],
  ['Motherboard', 'spare_parts', 1500, 30, 'Replacement main board. Data and pairing rules apply.'],
  ['Back Glass', 'spare_parts', 300, 8, 'Rear glass panel.'],
  ['Waterproof Seal', 'spare_parts', 80, 5, 'Adhesive waterproof seal for reassembly.'],
  // Software / calibration (lawful, owner-authorized use only)
  ['Firmware Flash Tool', 'software_calibration', 900, 20, 'Firmware restore/flash tool. Lawful owner-authorized repair only; respect data privacy and device ownership.'],
  ['Data Recovery Kit', 'software_calibration', 1600, 30, 'Data recovery for owner-authorized devices only, with customer consent.'],
  ['Display Calibration Tool', 'software_calibration', 1100, 25, 'Display colour/brightness calibration after screen replacement.'],
  ['Battery Programmer', 'software_calibration', 800, 20, 'Battery data programmer for owner-authorized repairs.'],
  ['True Tone Programmer', 'software_calibration', 700, 20, 'True Tone data transfer after display replacement, owner-authorized only.'],
  // Consumables
  ['Thermal Paste', 'consumables', 90, 8, 'Thermal compound for SoC/board cooling.'],
  ['Thermal Pad', 'consumables', 70, 8, 'Thermal pads in assorted thickness.'],
  ['Kapton Tape', 'consumables', 60, 5, 'Heat-resistant polyimide tape.'],
  ['Adhesive Tape', 'consumables', 50, 2, 'Double-sided adhesive for screens and batteries.'],
  ['Cleaning Wipes', 'consumables', 40, 1, 'Lint-free cleaning wipes.'],
  ['Solder Mask', 'consumables', 110, 20, 'UV solder mask for trace insulation.'],
  ['UV Glue', 'consumables', 100, 15, 'UV-cure adhesive for glass and frame work.'],
];

// Branded bench equipment (Sugon / YCS — real repair-shop brands NayZin
// asked for). Professional and Master tiers only: no basic/standard copies.
// Same tuple shape as SHOP_BASE_ITEMS plus a 6th element listing the
// qualities to seed. Brand name stays in the item name.
const SHOP_BRANDED_ITEMS = [
  // Sugon
  ['Sugon 8610DX Pro Hot Air Rework Station', 'soldering_rework', 2800, 25, 'Sugon 8610DX Pro hot-air rework station with digital temperature/airflow display for IC and connector rework.', ['professional', 'master']],
  ['Sugon T21/T26 Soldering Station', 'soldering_rework', 2400, 22, 'Sugon T21/T26 precision soldering station, fast heat-up and stable tip temperature for board-level work.', ['professional', 'master']],
  ['Sugon 3005D DC Power Supply', 'diagnostics', 1600, 18, 'Sugon 3005D bench DC power supply (30V/5A) with voltage/current display for boot-current diagnosis.', ['professional', 'master']],
  ['Sugon Microscope', 'soldering_rework', 2000, 20, 'Sugon trinocular microscope for micro-soldering and board inspection.', ['professional', 'master']],
  ['Sugon Preheater', 'opening_heat', 1400, 18, 'Sugon preheating platform for even board warming before rework.', ['professional', 'master']],
  ['Sugon Fume Extractor', 'soldering_rework', 900, 12, 'Sugon solder fume extractor with carbon filter for a safe bench.', ['professional', 'master']],
  // YCS
  ['YCS 305D DC Power Supply', 'diagnostics', 1500, 18, 'YCS 305D bench DC power supply (30V/5A) with digital display for short-circuit and boot diagnosis.', ['professional', 'master']],
  ['YCS Soldering Iron', 'soldering_rework', 1200, 15, 'YCS temperature-controlled soldering iron for precision board work.', ['professional', 'master']],
  ['YCS Hot Air Station', 'soldering_rework', 2000, 20, 'YCS hot-air rework station with digital temperature display.', ['professional', 'master']],
  ['YCS Multimeter', 'diagnostics', 700, 10, 'YCS digital multimeter for voltage, continuity and diode-mode checks.', ['professional', 'master']],
  ['YCS Microscope Camera', 'diagnostics', 1600, 20, 'YCS microscope camera for magnified board inspection on screen.', ['professional', 'master']],
  ['YCS Heating Platform', 'opening_heat', 1300, 18, 'YCS heating platform for screen separation and board pre-heating.', ['professional', 'master']],
  ['YCS BGA Reballing Kit', 'soldering_rework', 1100, 25, 'YCS BGA reballing kit: stencils, solder balls, paste and platform.', ['professional', 'master']],
];

function shopSlug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

const SHOP_SEED_ITEMS = [];
for (const [name, category, basePrice, reqLevel, description, onlyQualities]
    of [...SHOP_BASE_ITEMS, ...SHOP_BRANDED_ITEMS]) {
  const isPart = category === 'spare_parts';
  const qualities = onlyQualities || (isPart
    ? ['copy', 'oem', 'genuine', 'master']
    : ['basic', 'standard', 'professional', 'master']);
  for (const quality of qualities) {
    const prof = (isPart && quality === 'master')
      ? PARTS_MASTER_PROFILE : SHOP_QUALITY_PROFILES[quality];
    const buyPrice = Math.max(10, Math.round(basePrice * prof.mult / 10) * 10);
    const sellPrice = Math.max(5, Math.round(buyPrice * prof.sellRate / 5) * 5);
    SHOP_SEED_ITEMS.push({
      sku: shopSlug(name) + '-' + quality,
      name: name + ' (' + quality[0].toUpperCase() + quality.slice(1) + ')',
      category,
      quality,
      buyPrice,
      sellPrice,
      stock: category === 'software_calibration' ? 999
        : category === 'consumables' ? prof.stock * 5 : prof.stock,
      active: true,
      description,
      durabilityMax: category === 'consumables' ? 20 : prof.durabilityMax,
      precision: prof.precision,
      successBonus: prof.successBonus,
      damageRiskReduction: prof.damageRiskReduction,
      timeReduction: prof.timeReduction,
      requiredLevel: Math.min(TOTAL_LEVELS, reqLevel + prof.reqOffset),
    });
  }
}
// Name Change Card: consumable spent on display-name changes after the
// first free one (see social.js). No nameMy column exists on shop_items,
// so the Myanmar name rides in the description. ensureNameChangeCard()
// below re-asserts price/active/stock on every startup regardless of the
// shop catalog version, so existing production DBs get it too.
const NAME_CHANGE_CARD_ITEM = {
  sku: 'name-change-card',
  name: 'Name Change Card',
  category: 'consumables',
  quality: 'standard',
  buyPrice: 4500,
  sellPrice: 1350,
  stock: 999999,
  active: true,
  description: 'နာမည်ပြောင်းကဒ် — ပထမအကြိမ် အခမဲ့ပြီးနောက် အမည်ပြောင်းရန် ' +
    'တစ်ကြိမ်လျှင် တစ်ကဒ် သုံးရပါသည်။ (One card per display-name ' +
    'change after the first free change.)',
  durabilityMax: 20,
  precision: 50,
  successBonus: 0,
  damageRiskReduction: 0,
  timeReduction: 0,
  requiredLevel: 1,
};
SHOP_SEED_ITEMS.push({ ...NAME_CHANGE_CARD_ITEM });

// SKUs from the first small seed catalog; deactivated by the v2 migration.
const SHOP_OLD_SEED_SKUS = [
  'tool-screwdriver-set', 'tool-multimeter', 'tool-heat-gun', 'tool-microscope',
  'tool-soldering-station', 'tool-thermal-camera', 'part-screen-copy',
  'part-screen-oem', 'part-screen-genuine', 'part-battery-copy',
  'part-battery-oem', 'part-battery-genuine', 'part-charging-port-copy',
  'part-charging-port-oem', 'part-charging-port-genuine', 'part-camera-copy',
  'part-camera-oem', 'part-camera-genuine',
];

const SHOP_CATEGORIES = ['hand_tools', 'opening_heat', 'diagnostics',
  'soldering_rework', 'cleaning_safety', 'spare_parts',
  'software_calibration', 'consumables'];
const SHOP_QUALITIES = ['basic', 'copy', 'standard', 'professional',
  'oem', 'genuine', 'master', 'industrial'];

// Gold Coin packages sold for real money (MMK) via manual WavePay/KBZPay
// transfer + slip review. Seeded once; the owner edits packages and the
// payment account details in the Admin Dashboard. No real payment numbers
// are ever hardcoded in this repo.
const COIN_PACKAGE_SEED = [
  { coins: 500, priceMMK: 2500, bonusCoins: 0 },
  { coins: 1000, priceMMK: 5000, bonusCoins: 0 },
  { coins: 2500, priceMMK: 11000, bonusCoins: 0 },
  { coins: 5000, priceMMK: 20000, bonusCoins: 0 },
  { coins: 12000, priceMMK: 45000, bonusCoins: 0 },
];
const COIN_ORDER_EXPIRY_MS = 24 * 60 * 60 * 1000;
const SLIP_MAX_BYTES = 2 * 1024 * 1024;
const COIN_TERMS = {
  inGameOnly: true,
  cashOut: false,
  withdrawal: false,
  exchange: false,
  text: 'Gold Coins are for use inside this game only. They cannot be ' +
    'cashed out, withdrawn, transferred or exchanged for real money. ' +
    'Coins are credited only after the owner verifies the payment slip. ' +
    'If a verified payment was credited in error or the payment is ' +
    'reversed by the payment provider, the credited coins may be revoked. ' +
    'Approved coin purchases are otherwise final; contact the owner with ' +
    'your order code for payment problems.',
  textMy: 'Gold Coin များသည် ဤဂိမ်းအတွင်း သုံးရန်သာဖြစ်ပြီး ငွေအဖြစ် ' +
    'ပြန်ထုတ်ခြင်း၊ လွှဲပြောင်းခြင်း၊ လဲလှယ်ခြင်း မပြုနိုင်ပါ။ ' +
    'ငွေလွှဲပြေစာကို ပိုင်ရှင်က စစ်ဆေးအတည်ပြုပြီးမှသာ Coin ထည့်ပေးပါမည်။',
};
const MAX_ACTIVE_SESSIONS = 3;
const TRADE_TERMS = {
  offPlatformRealMoneyProhibited: true,
  coinsCashOut: false,
  text: 'Trade only inside the game through server escrow. Off-platform ' +
    'real-money trades are prohibited. Gold Coins have no cash-out value. ' +
    'Check item quality and durability before final confirmation.',
  textMy: 'ဂိမ်းအတွင်း Server escrow ဖြင့်သာ Trade လုပ်ပါ။ ' +
    'ဂိမ်းပြင်ပ ငွေအမှန်ဖြင့် ရောင်းဝယ်ခြင်း တားမြစ်ထားပြီး ' +
    'Gold Coin ကို ငွေအဖြစ် ပြန်ထုတ်၍ မရပါ။',
};
const DEFAULT_TRADE_SETTINGS = {
  feePercent: 2, minLevel: 2, newAccountCooldownHours: 0,
};


// ---------------------------------------------------------------------------
// Real-world phone model catalog (2010 -> current) for repair education.
// Brand/model names are used for identification/education only; no brand
// logos are included and there is no affiliation with any manufacturer.
// Admin can add/edit/deactivate models; level-result accepts modelId and
// the catalog value tier (plus optional reward/compensation overrides)
// is authoritative over any client-sent phoneTier.
// ---------------------------------------------------------------------------
const PHONE_CATALOG_DISCLAIMER = {
  text: 'Phone brand and model names are used for repair education and ' +
    'identification only. No brand logos are used and this game is not ' +
    'affiliated with or endorsed by any phone manufacturer.',
  textMy: 'ဖုန်း Brand နှင့် Model အမည်များကို ပြုပြင်ရေးပညာပေးနှင့် ' +
    'ခွဲခြားသိမြင်ရန်အတွက်သာ သုံးထားပါသည်။ Brand Logo များ မပါဝင်ဘဲ ' +
    'မည်သည့် ဖုန်းထုတ်လုပ်သူနှင့်မျှ ဆက်စပ်မှု မရှိပါ။',
};
// [brand, model, releaseYear, valueTier]
const PHONE_MODEL_SEED = [
  // 2010-2013 legacy
  ['iPhone', 'iPhone 4', 2010, 'budget'], ['iPhone', 'iPhone 4S', 2011, 'budget'],
  ['iPhone', 'iPhone 5', 2012, 'budget'], ['iPhone', 'iPhone 5s', 2013, 'budget'],
  ['Samsung', 'Galaxy S', 2010, 'budget'], ['Samsung', 'Galaxy S2', 2011, 'budget'],
  ['Samsung', 'Galaxy S3', 2012, 'budget'], ['Samsung', 'Galaxy Note 2', 2012, 'midrange'],
  ['Huawei', 'Ascend P1', 2012, 'budget'], ['Huawei', 'Ascend G300', 2012, 'budget'],
  ['Xiaomi', 'Mi 1', 2011, 'budget'], ['Xiaomi', 'Mi 2', 2012, 'budget'],
  ['Oppo', 'Find 5', 2013, 'midrange'], ['Vivo', 'X1', 2012, 'budget'],
  ['Redmi', 'Redmi 1', 2013, 'budget'],
  // 2014-2017 classic
  ['iPhone', 'iPhone 6', 2014, 'midrange'], ['iPhone', 'iPhone 6s', 2015, 'midrange'],
  ['iPhone', 'iPhone 7', 2016, 'midrange'], ['iPhone', 'iPhone 8', 2017, 'midrange'],
  ['Samsung', 'Galaxy S6', 2015, 'midrange'], ['Samsung', 'Galaxy S7', 2016, 'midrange'],
  ['Samsung', 'Galaxy J7', 2015, 'budget'], ['Samsung', 'Galaxy A5', 2016, 'budget'],
  ['Huawei', 'P8', 2015, 'midrange'], ['Huawei', 'P9', 2016, 'midrange'],
  ['Huawei', 'Mate 9', 2016, 'midrange'], ['Huawei', 'Honor 8', 2016, 'budget'],
  ['Xiaomi', 'Mi 5', 2016, 'midrange'], ['Xiaomi', 'Mi 6', 2017, 'midrange'],
  ['Redmi', 'Redmi Note 4', 2016, 'budget'], ['Redmi', 'Redmi 4A', 2016, 'budget'],
  ['Oppo', 'F1s', 2016, 'budget'], ['Oppo', 'F5', 2017, 'budget'],
  ['Vivo', 'V5', 2016, 'budget'], ['Vivo', 'V7', 2017, 'budget'],
  ['OnePlus', 'OnePlus One', 2014, 'midrange'], ['OnePlus', 'OnePlus 3', 2016, 'midrange'],
  ['OnePlus', 'OnePlus 5', 2017, 'midrange'],
  ['Tecno', 'Camon C8', 2015, 'budget'], ['Tecno', 'Spark', 2017, 'budget'],
  ['Infinix', 'Hot 4', 2016, 'budget'], ['Infinix', 'Note 4', 2017, 'budget'],
  // 2018-2020 modern
  ['iPhone', 'iPhone X', 2017, 'flagship'], ['iPhone', 'iPhone XR', 2018, 'midrange'],
  ['iPhone', 'iPhone 11', 2019, 'flagship'], ['iPhone', 'iPhone SE 2020', 2020, 'midrange'],
  ['Samsung', 'Galaxy S9', 2018, 'flagship'], ['Samsung', 'Galaxy S10', 2019, 'flagship'],
  ['Samsung', 'Galaxy Note 10', 2019, 'flagship'], ['Samsung', 'Galaxy A50', 2019, 'midrange'],
  ['Samsung', 'Galaxy A51', 2019, 'midrange'],
  ['Huawei', 'P20 Pro', 2018, 'flagship'], ['Huawei', 'P30 Pro', 2019, 'flagship'],
  ['Huawei', 'Mate 30 Pro', 2019, 'flagship'], ['Huawei', 'Nova 5T', 2019, 'midrange'],
  ['Xiaomi', 'Mi 9', 2019, 'flagship'], ['Xiaomi', 'Mi 10', 2020, 'flagship'],
  ['Redmi', 'Redmi Note 8', 2019, 'budget'], ['Redmi', 'Redmi Note 9', 2020, 'budget'],
  ['Oppo', 'Reno', 2019, 'midrange'], ['Oppo', 'Reno 4', 2020, 'midrange'],
  ['Oppo', 'A9 2020', 2019, 'budget'],
  ['Vivo', 'V15', 2019, 'midrange'], ['Vivo', 'V19', 2020, 'midrange'],
  ['OnePlus', 'OnePlus 6T', 2018, 'flagship'], ['OnePlus', 'OnePlus 7 Pro', 2019, 'flagship'],
  ['OnePlus', 'OnePlus 8', 2020, 'flagship'],
  ['Tecno', 'Camon 12', 2019, 'budget'], ['Tecno', 'Camon 15', 2020, 'budget'],
  ['Infinix', 'Hot 9', 2020, 'budget'], ['Infinix', 'Note 7', 2020, 'budget'],
  // 2021-2023 recent
  ['iPhone', 'iPhone 12', 2020, 'flagship'], ['iPhone', 'iPhone 13', 2021, 'flagship'],
  ['iPhone', 'iPhone 14', 2022, 'flagship'], ['iPhone', 'iPhone 14 Pro Max', 2022, 'flagship'],
  ['Samsung', 'Galaxy S21', 2021, 'flagship'], ['Samsung', 'Galaxy S22 Ultra', 2022, 'flagship'],
  ['Samsung', 'Galaxy S23', 2023, 'flagship'], ['Samsung', 'Galaxy S23 Ultra', 2023, 'flagship'],
  ['Samsung', 'Galaxy Z Flip 4', 2022, 'foldable_premium'],
  ['Samsung', 'Galaxy Z Fold 4', 2022, 'foldable_premium'],
  ['Samsung', 'Galaxy A54', 2023, 'midrange'],
  ['Huawei', 'P50 Pro', 2021, 'flagship'], ['Huawei', 'Mate 50 Pro', 2022, 'flagship'],
  ['Huawei', 'Nova 10', 2022, 'midrange'],
  ['Xiaomi', 'Xiaomi 11', 2021, 'flagship'], ['Xiaomi', 'Xiaomi 12', 2022, 'flagship'],
  ['Xiaomi', 'Xiaomi 13', 2023, 'flagship'], ['Xiaomi', 'Xiaomi 13 Pro', 2023, 'flagship'],
  ['Redmi', 'Redmi Note 11', 2022, 'budget'], ['Redmi', 'Redmi Note 12', 2023, 'budget'],
  ['Oppo', 'Find X5', 2022, 'flagship'], ['Oppo', 'Find X6 Pro', 2023, 'flagship'],
  ['Oppo', 'Reno 8', 2022, 'midrange'],
  ['Vivo', 'X80', 2022, 'flagship'], ['Vivo', 'X90 Pro', 2023, 'flagship'],
  ['Vivo', 'V27', 2023, 'midrange'],
  ['OnePlus', 'OnePlus 9', 2021, 'flagship'], ['OnePlus', 'OnePlus 10 Pro', 2022, 'flagship'],
  ['OnePlus', 'OnePlus 11', 2023, 'flagship'],
  ['Tecno', 'Camon 19', 2022, 'budget'], ['Tecno', 'Camon 20', 2023, 'budget'],
  ['Infinix', 'Note 12', 2022, 'budget'], ['Infinix', 'Note 30', 2023, 'budget'],
  // 2024-current
  ['iPhone', 'iPhone 15', 2023, 'flagship'], ['iPhone', 'iPhone 15 Pro Max', 2023, 'flagship'],
  ['iPhone', 'iPhone 16', 2024, 'flagship'], ['iPhone', 'iPhone 16 Pro Max', 2024, 'flagship'],
  ['Samsung', 'Galaxy S24', 2024, 'flagship'], ['Samsung', 'Galaxy S24 Ultra', 2024, 'flagship'],
  ['Samsung', 'Galaxy S25', 2025, 'flagship'], ['Samsung', 'Galaxy S25 Ultra', 2025, 'flagship'],
  ['Samsung', 'Galaxy Z Fold 6', 2024, 'foldable_premium'],
  ['Samsung', 'Galaxy Z Flip 6', 2024, 'foldable_premium'],
  ['Samsung', 'Galaxy A55', 2024, 'midrange'],
  ['Huawei', 'Pura 70 Pro', 2024, 'flagship'], ['Huawei', 'Mate 60 Pro', 2023, 'flagship'],
  ['Huawei', 'Mate X5', 2023, 'foldable_premium'], ['Huawei', 'Nova 12', 2024, 'midrange'],
  ['Xiaomi', 'Xiaomi 14', 2024, 'flagship'], ['Xiaomi', 'Xiaomi 14 Ultra', 2024, 'flagship'],
  ['Xiaomi', 'Xiaomi 15', 2025, 'flagship'], ['Xiaomi', 'Xiaomi Mix Flip', 2024, 'foldable_premium'],
  ['Redmi', 'Redmi Note 13', 2024, 'budget'], ['Redmi', 'Redmi Note 14', 2025, 'budget'],
  ['Oppo', 'Find X7 Ultra', 2024, 'flagship'], ['Oppo', 'Find X8', 2024, 'flagship'],
  ['Oppo', 'Find N3 Flip', 2023, 'foldable_premium'], ['Oppo', 'Reno 12', 2024, 'midrange'],
  ['Vivo', 'X100 Pro', 2024, 'flagship'], ['Vivo', 'X200 Pro', 2024, 'flagship'],
  ['Vivo', 'V40', 2024, 'midrange'],
  ['OnePlus', 'OnePlus 12', 2024, 'flagship'], ['OnePlus', 'OnePlus 13', 2025, 'flagship'],
  ['OnePlus', 'OnePlus Open', 2023, 'foldable_premium'],
  ['Tecno', 'Camon 30', 2024, 'budget'], ['Tecno', 'Camon 40', 2025, 'budget'],
  ['Tecno', 'Phantom V Fold', 2023, 'foldable_premium'],
  ['Infinix', 'Note 40', 2024, 'budget'], ['Infinix', 'GT 20 Pro', 2024, 'midrange'],
  ['Infinix', 'Hot 50', 2024, 'budget'],
  // 2025-2026 latest (final levels 81-100). Availability is marked
  // honestly: 'released', 'regional' (some markets only), 'announced'
  // or 'rumoured' — rumoured/unreleased models are never claimed released.
  // Admin can correct availability/tier/traits without code changes.
  ['Redmi', 'Redmi Note 17', 2026, 'budget', 'announced'],
  ['Redmi', 'Redmi Note 17 Pro', 2026, 'midrange', 'announced'],
  ['Redmi', 'Redmi Note 18', 2026, 'budget', 'regional'],
  ['Redmi', 'Redmi Note 18 Pro', 2026, 'midrange', 'regional'],
  ['Redmi', 'Redmi Note 18 Pro Max', 2026, 'midrange', 'regional',
    ['screen_6.83in_1.5k_amoled_120hz', 'battery_10080mah_silicon_carbon',
     'ip69k_water_resistance_seal', 'charging_67w', 'charging_port',
     'battery_safety_large_cell']],
  ['Redmi', 'Redmi 15', 2025, 'budget', 'released'],
  ['Redmi', 'Redmi 15C', 2025, 'budget', 'released'],
  ['Infinix', 'Smart 20', 2026, 'budget', 'announced'],
  ['Infinix', 'Hot 70', 2026, 'budget', 'announced'],
  ['Infinix', 'Hot 70 Pro', 2026, 'budget', 'announced'],
  ['Infinix', 'Note 50', 2025, 'midrange', 'released'],
  ['Infinix', 'Note 50 Pro', 2025, 'midrange', 'released'],
  ['Infinix', 'Note 50 Pro+', 2025, 'midrange', 'released'],
  ['Infinix', 'Note Edge', 2026, 'midrange', 'announced'],
  ['Infinix', 'Note 60', 2026, 'midrange', 'announced'],
  ['Infinix', 'Note 60 Pro', 2026, 'midrange', 'announced'],
  ['Infinix', 'Note 60 Ultra', 2026, 'flagship', 'announced'],
  ['Infinix', 'GT 30', 2025, 'midrange', 'released'],
  ['Infinix', 'GT 30 Pro', 2025, 'midrange', 'released'],
  ['Infinix', 'GT 50 Pro', 2026, 'flagship', 'announced'],
  ['Infinix', 'Zero 40', 2024, 'midrange', 'released'],
  ['Infinix', 'Zero Flip', 2024, 'foldable_premium', 'released'],
  ['Tecno', 'Spark Go 3', 2026, 'budget', 'announced'],
  ['Tecno', 'Spark 50', 2026, 'budget', 'announced'],
  ['Tecno', 'Spark 50 Pro', 2026, 'budget', 'announced'],
  ['Tecno', 'Camon 40', 2025, 'budget', 'released'],
  ['Tecno', 'Camon 40 Pro', 2025, 'midrange', 'released'],
  ['Tecno', 'Camon 50', 2026, 'budget', 'announced'],
  ['Tecno', 'Camon 50 Pro', 2026, 'midrange', 'announced'],
  ['Tecno', 'Camon 50 Ultra', 2026, 'midrange', 'announced'],
  ['Tecno', 'Camon Slim', 2025, 'midrange', 'regional'],
  ['Tecno', 'Camon Air', 2026, 'budget', 'announced'],
  ['Tecno', 'Pova 7', 2025, 'budget', 'released'],
  ['Tecno', 'Pova 8', 2026, 'budget', 'announced'],
  ['Tecno', 'Pova Curve 2', 2026, 'midrange', 'announced'],
  ['Tecno', 'Phantom V Flip 2', 2024, 'foldable_premium', 'released'],
  ['Tecno', 'Phantom V Fold 2', 2024, 'foldable_premium', 'released'],
  ['Samsung', 'Galaxy S25 FE', 2025, 'midrange', 'released'],
  ['Samsung', 'Galaxy S26', 2026, 'flagship', 'announced'],
  ['Samsung', 'Galaxy S26 Ultra', 2026, 'flagship', 'announced'],
  ['Samsung', 'Galaxy S26 FE', 2026, 'midrange', 'rumoured'],
  ['Samsung', 'Galaxy Z Flip 7', 2025, 'foldable_premium', 'released'],
  ['Samsung', 'Galaxy Z Fold 7', 2025, 'foldable_premium', 'released'],
  ['Samsung', 'Galaxy Z Fold 8', 2026, 'foldable_premium', 'rumoured'],
  ['Samsung', 'Galaxy A56', 2025, 'midrange', 'released'],
  ['Samsung', 'Galaxy A36', 2025, 'midrange', 'released'],
  ['iPhone', 'iPhone 17', 2025, 'flagship', 'released'],
  ['iPhone', 'iPhone 17 Pro', 2025, 'flagship', 'released'],
  ['iPhone', 'iPhone 17 Pro Max', 2025, 'flagship', 'released'],
  ['iPhone', 'iPhone Air', 2025, 'flagship', 'released'],
  ['iPhone', 'iPhone 18 Pro', 2026, 'flagship', 'rumoured'],
  ['iPhone', 'iPhone 18 Pro Max', 2026, 'flagship', 'rumoured'],
  ['iPhone', 'iPhone Duo Foldable', 2026, 'foldable_premium', 'rumoured',
    ['screen', 'battery', 'charging_port', 'folding_display', 'hinge',
     'flex_cable_wear', 'face_id_or_touch_id', 'battery_health_pairing',
     'true_tone_calibration']],
  ['Xiaomi', 'Xiaomi 15 Ultra', 2025, 'flagship', 'released'],
  ['Xiaomi', 'Xiaomi 17', 2025, 'flagship', 'regional'],
  ['Xiaomi', 'Xiaomi 17 Pro Max', 2025, 'flagship', 'regional'],
  ['Xiaomi', 'Xiaomi 18', 2026, 'flagship', 'rumoured'],
  ['Xiaomi', 'Xiaomi 18 Ultra', 2026, 'flagship', 'rumoured'],
  ['Poco', 'Poco F7', 2025, 'midrange', 'released'],
  ['Poco', 'Poco X7 Pro', 2025, 'midrange', 'released'],
  ['Poco', 'Poco M7 Pro', 2025, 'budget', 'released'],
  ['Poco', 'Poco F8 Ultra', 2026, 'flagship', 'announced'],
  ['Oppo', 'Find X8 Pro', 2024, 'flagship', 'released'],
  ['Oppo', 'Find X9', 2025, 'flagship', 'released'],
  ['Oppo', 'Find X9 Pro', 2025, 'flagship', 'released'],
  ['Oppo', 'Find X10', 2026, 'flagship', 'rumoured'],
  ['Oppo', 'Reno 13', 2025, 'midrange', 'released'],
  ['Oppo', 'Reno 14', 2025, 'midrange', 'released'],
  ['Oppo', 'Reno 15', 2026, 'midrange', 'announced'],
  ['Oppo', 'Reno 17', 2026, 'midrange', 'rumoured'],
  ['Oppo', 'A5 Pro', 2025, 'budget', 'released'],
  ['Vivo', 'X200', 2024, 'flagship', 'released'],
  ['Vivo', 'X300', 2025, 'flagship', 'released'],
  ['Vivo', 'X300 Pro', 2025, 'flagship', 'released'],
  ['Vivo', 'V50', 2025, 'midrange', 'released'],
  ['Vivo', 'V60', 2025, 'midrange', 'released'],
  ['Vivo', 'V80', 2026, 'midrange', 'rumoured'],
  ['Vivo', 'S70', 2026, 'midrange', 'regional'],
  ['Vivo', 'Y400', 2025, 'budget', 'released'],
  ['OnePlus', 'OnePlus 13R', 2025, 'flagship', 'released'],
  ['OnePlus', 'OnePlus 15', 2025, 'flagship', 'released'],
  ['OnePlus', 'OnePlus 16', 2026, 'flagship', 'rumoured'],
  ['OnePlus', 'Nord 5', 2025, 'midrange', 'released'],
  ['OnePlus', 'Nord 6', 2026, 'midrange', 'announced'],
  ['OnePlus', 'Nord CE 5', 2025, 'midrange', 'released'],
  ['Huawei', 'Pura 80 Pro', 2025, 'flagship', 'released'],
  ['Huawei', 'Pura 80 Ultra', 2025, 'flagship', 'released'],
  ['Huawei', 'Pura X', 2025, 'foldable_premium', 'regional'],
  ['Huawei', 'Pura X Max', 2026, 'foldable_premium', 'rumoured'],
  ['Huawei', 'Mate 70 Pro', 2024, 'flagship', 'regional'],
  ['Huawei', 'Mate X6', 2024, 'foldable_premium', 'released'],
  ['Huawei', 'Mate X7', 2025, 'foldable_premium', 'regional'],
  ['Huawei', 'Nova 13', 2024, 'midrange', 'released'],
  ['Huawei', 'Nova 14', 2025, 'midrange', 'released'],
  ['Huawei', 'Nova 16', 2026, 'midrange', 'rumoured'],
];

function phoneEraOf(year) {
  if (year <= 2013) return '2010-2013';
  if (year <= 2017) return '2014-2017';
  if (year <= 2020) return '2018-2020';
  if (year <= 2023) return '2021-2023';
  return '2024-current';
}
function phoneSlug(brand, model) {
  return (brand + '-' + model).toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
function defaultRepairTraits(brand, tier) {
  const base = ['screen', 'battery', 'charging_port'];
  if (tier === 'foldable_premium') {
    const fold = [...base, 'folding_display', 'hinge', 'flex_cable_wear'];
    return brand === 'iPhone'
      ? [...fold, 'face_id_or_touch_id', 'battery_health_pairing',
         'true_tone_calibration']
      : fold;
  }
  if (brand === 'iPhone') {
    return [...base, 'face_id_or_touch_id', 'battery_health_pairing',
      'true_tone_calibration'];
  }
  if (brand === 'Samsung') return [...base, 'amoled_display', 'water_resistance_seal'];
  return base;
}
function publicPhoneModel(m) {
  let traits = [];
  try { traits = JSON.parse(m.repair_traits || '[]'); } catch { traits = []; }
  return {
    id: Number(m.id),
    slug: m.slug,
    brand: m.brand,
    model: m.model,
    releaseYear: Number(m.release_year),
    era: m.era,
    valueTier: m.value_tier,
    rewardOverride: m.reward_override == null ? null : Number(m.reward_override),
    compensationOverride: m.compensation_override == null
      ? null : Number(m.compensation_override),
    repairTraits: Array.isArray(traits) ? traits : [],
    availability: m.availability || 'released',
    active: !!Number(m.active),
  };
}

// Injectable clock for tests only. Production always uses server time;
// there is deliberately no HTTP endpoint that can move the clock.
let nowOverrideMs = null;
function nowMs() { return nowOverrideMs == null ? Date.now() : nowOverrideMs; }
function utcDayOf(ms) { return new Date(ms).toISOString().slice(0, 10); }

// Content manifest: the game/manual content (levels, Mobile Technology
// Knowledge, Mobile Mechanic Service guides) is versioned so the APK can
// tell whether its bundled/loaded content is current. Bump via env vars on
// the host when new content ships; no code change needed.
const CONTENT_VERSION = process.env.CONTENT_VERSION || '1.0.0';
const GAME_VERSION = process.env.GAME_VERSION || '1.0.0';
const MANUAL_VERSION = process.env.MANUAL_VERSION || '1.0.0';
const CONTENT_UPDATED_AT = process.env.CONTENT_UPDATED_AT || '2027-01-01';

// Human-readable, immutable public Game ID (never the phone number).
// Format PR-XXXX-XXXX with no look-alike characters.
function newGameId() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += '-';
    out += alphabet[bytes[i] % alphabet.length];
  }
  return 'PR-' + out;
}

// ---------------------------------------------------------------------------
// Storage layer: one small async interface, two implementations.
// Player row shape (both backends):
//   { id, name, phone, pass_hash, stars, best, unlocked, score, coins, rep,
//     upgrades, cert_issued_at, cert_code, gold_coins, locked_until,
//     second_chance_pending, last_second_chance_day, created_at, updated_at }
// stars/best/upgrades are JSON strings; timestamps are epoch milliseconds.
// gold_coins is the server-enforced Gold Coin balance; the legacy `coins`
// column is kept only as a mirror of gold_coins for old clients and is
// never accepted from the client as a balance. rep is reputation (1-9).
// coin_transactions is the append-only Gold Coin history; level_results
// stores every scored attempt (idempotency + first-success/replay rules).
// ---------------------------------------------------------------------------

function createSqliteStore() {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS players(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT UNIQUE NOT NULL,
      pass_hash TEXT NOT NULL,
      stars TEXT NOT NULL DEFAULT '{}',
      best TEXT NOT NULL DEFAULT '{}',
      unlocked INTEGER NOT NULL DEFAULT 1,
      score INTEGER NOT NULL DEFAULT 0,
      coins INTEGER NOT NULL DEFAULT 0,
      rep INTEGER NOT NULL DEFAULT 5,
      upgrades TEXT NOT NULL DEFAULT '{}',
      cert_issued_at INTEGER,
      cert_code TEXT UNIQUE,
      gold_coins INTEGER NOT NULL DEFAULT 1000,
      locked_until INTEGER,
      second_chance_pending INTEGER NOT NULL DEFAULT 0,
      last_second_chance_day TEXT,
      disabled INTEGER NOT NULL DEFAULT 0,
      cert_revoked INTEGER NOT NULL DEFAULT 0,
      suspended INTEGER NOT NULL DEFAULT 0,
      suspended_reason TEXT,
      trade_frozen INTEGER NOT NULL DEFAULT 0,
      game_id TEXT UNIQUE,
      bio TEXT NOT NULL DEFAULT '',
      display_name_changed_at INTEGER,
      profile_photo_mime TEXT,
      profile_photo_data BLOB,
      profile_photo_updated_at INTEGER,
      avatar_frame TEXT,
      profile_theme TEXT NOT NULL DEFAULT 'default',
      show_online INTEGER NOT NULL DEFAULT 1,
      show_last_seen INTEGER NOT NULL DEFAULT 1,
      last_seen_at INTEGER,
      profile_name_blocked INTEGER NOT NULL DEFAULT 0,
      profile_photo_blocked INTEGER NOT NULL DEFAULT 0,
      name_change_count INTEGER NOT NULL DEFAULT 0,
      preset_avatar TEXT,
      equipped_character TEXT,
      equipped_outfit TEXT,
      account_xp INTEGER NOT NULL DEFAULT 0,
      account_spend_total INTEGER NOT NULL DEFAULT 0,
      account_level50_frame_claimed INTEGER NOT NULL DEFAULT 0,
      account_level50_frame_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS config(
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shop_items(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT UNIQUE,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      quality TEXT NOT NULL,
      buy_price INTEGER NOT NULL,
      sell_price INTEGER NOT NULL,
      stock INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      description TEXT NOT NULL DEFAULT '',
      durability_max INTEGER NOT NULL DEFAULT 100,
      precision INTEGER NOT NULL DEFAULT 50,
      success_bonus INTEGER NOT NULL DEFAULT 0,
      damage_risk_reduction INTEGER NOT NULL DEFAULT 0,
      time_reduction INTEGER NOT NULL DEFAULT 0,
      required_level INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS player_inventory(
      player_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      reserved_quantity INTEGER NOT NULL DEFAULT 0,
      durability_percent INTEGER NOT NULL DEFAULT 100,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(player_id, item_id));
    CREATE TABLE IF NOT EXISTS shop_transactions(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price INTEGER NOT NULL,
      total INTEGER NOT NULL,
      client_result_id TEXT,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS shop_tx_client_result
      ON shop_transactions(player_id, client_result_id)
      WHERE client_result_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS announcements(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS admin_sessions(
      token_hash TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS admin_audit(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_username TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      details TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS coin_transactions(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      amount INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      level INTEGER,
      phone_tier TEXT,
      reason TEXT NOT NULL,
      client_result_id TEXT,
      created_at INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS coin_tx_client_result
      ON coin_transactions(player_id, client_result_id)
      WHERE client_result_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS level_results(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id INTEGER NOT NULL,
      client_result_id TEXT,
      level INTEGER NOT NULL,
      phone_tier TEXT NOT NULL,
      outcome TEXT NOT NULL,
      severity TEXT,
      stars INTEGER NOT NULL DEFAULT 0,
      score INTEGER NOT NULL DEFAULT 0,
      time_sec INTEGER NOT NULL DEFAULT 0,
      mistakes INTEGER NOT NULL DEFAULT 0,
      coin_delta INTEGER NOT NULL DEFAULT 0,
      balance_after INTEGER NOT NULL,
      compensation_due INTEGER NOT NULL DEFAULT 0,
      compensation_paid INTEGER NOT NULL DEFAULT 0,
      reward_kind TEXT NOT NULL DEFAULT 'none',
      utc_day TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS level_results_client_result
      ON level_results(player_id, client_result_id)
      WHERE client_result_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS coin_packages(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      coins INTEGER NOT NULL,
      price_mmk INTEGER NOT NULL,
      bonus_coins INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS coin_orders(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_code TEXT UNIQUE NOT NULL,
      player_id INTEGER NOT NULL,
      package_id INTEGER NOT NULL,
      coins INTEGER NOT NULL,
      bonus_coins INTEGER NOT NULL DEFAULT 0,
      total_coins INTEGER NOT NULL,
      price_mmk INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_payment',
      payment_method TEXT,
      transaction_id TEXT,
      sender_phone TEXT,
      slip_hash TEXT,
      slip_mime TEXT,
      slip_size INTEGER,
      slip_data BLOB,
      submitted_at INTEGER,
      reviewed_by TEXT,
      reviewed_at INTEGER,
      review_reason TEXT,
      refund_shortfall INTEGER NOT NULL DEFAULT 0,
      credited_coins INTEGER,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS coin_orders_txn
      ON coin_orders(transaction_id) WHERE transaction_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS coin_orders_slip_hash
      ON coin_orders(slip_hash) WHERE slip_hash IS NOT NULL;
    CREATE TABLE IF NOT EXISTS anomaly_flags(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id INTEGER,
      type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'medium',
      details TEXT NOT NULL DEFAULT '{}',
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS phone_models(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      brand TEXT NOT NULL,
      model TEXT NOT NULL,
      release_year INTEGER NOT NULL,
      era TEXT NOT NULL,
      value_tier TEXT NOT NULL,
      reward_override INTEGER,
      compensation_override INTEGER,
      repair_traits TEXT NOT NULL DEFAULT '[]',
      availability TEXT NOT NULL DEFAULT 'released',
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS trade_listings(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seller_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      asking_coins INTEGER NOT NULL DEFAULT 0,
      wanted_description TEXT NOT NULL DEFAULT '',
      durability_percent INTEGER NOT NULL DEFAULT 100,
      status TEXT NOT NULL DEFAULT 'active',
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS trades(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      initiator_id INTEGER NOT NULL,
      recipient_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      initiator_coins INTEGER NOT NULL DEFAULT 0,
      recipient_coins INTEGER NOT NULL DEFAULT 0,
      initiator_locked INTEGER NOT NULL DEFAULT 0,
      recipient_locked INTEGER NOT NULL DEFAULT 0,
      initiator_confirmed INTEGER NOT NULL DEFAULT 0,
      recipient_confirmed INTEGER NOT NULL DEFAULT 0,
      fee_percent REAL NOT NULL DEFAULT 2,
      fee_coins INTEGER NOT NULL DEFAULT 0,
      listing_id INTEGER,
      expires_at INTEGER NOT NULL,
      completed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS trade_items(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trade_id INTEGER NOT NULL,
      owner_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      durability_percent INTEGER NOT NULL DEFAULT 100,
      escrowed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS player_blocks(
      blocker_id INTEGER NOT NULL,
      blocked_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(blocker_id, blocked_id));
    CREATE TABLE IF NOT EXISTS trade_reports(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reporter_id INTEGER NOT NULL,
      reported_id INTEGER NOT NULL,
      trade_id INTEGER,
      listing_id INTEGER,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(
      token_hash TEXT PRIMARY KEY,
      player_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      device_hash TEXT,
      ip TEXT,
      last_seen_at INTEGER);

    CREATE TABLE IF NOT EXISTS player_frames(
      player_id INTEGER NOT NULL,
      frame_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'milestone',
      acquired_at INTEGER NOT NULL,
      PRIMARY KEY(player_id, frame_id));
    CREATE TABLE IF NOT EXISTS player_themes(
      player_id INTEGER NOT NULL,
      theme_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'milestone',
      acquired_at INTEGER NOT NULL,
      PRIMARY KEY(player_id, theme_id));
    CREATE TABLE IF NOT EXISTS player_characters(
      player_id INTEGER NOT NULL,
      character_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'free',
      acquired_at INTEGER NOT NULL,
      PRIMARY KEY(player_id, character_id));
    CREATE TABLE IF NOT EXISTS player_outfits(
      player_id INTEGER NOT NULL,
      outfit_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'free',
      acquired_at INTEGER NOT NULL,
      PRIMARY KEY(player_id, outfit_id));
    CREATE TABLE IF NOT EXISTS friend_requests(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_id INTEGER NOT NULL,
      to_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(from_id, to_id));
    CREATE TABLE IF NOT EXISTS friendships(
      player_low INTEGER NOT NULL,
      player_high INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(player_low, player_high));
    CREATE TABLE IF NOT EXISTS player_reports(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reporter_id INTEGER NOT NULL,
      reported_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      context_type TEXT,
      context_id INTEGER,
      status TEXT NOT NULL DEFAULT 'open',
      reviewed_by TEXT,
      reviewed_at INTEGER,
      review_note TEXT,
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS chat_conversations(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      player_low INTEGER NOT NULL,
      player_high INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(player_low, player_high));
    CREATE TABLE IF NOT EXISTS chat_messages(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      sender_id INTEGER NOT NULL,
      body TEXT NOT NULL,
      read_at INTEGER,
      created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_messages_conv
      ON chat_messages(conversation_id, id);
    CREATE TABLE IF NOT EXISTS milestone_claims(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id INTEGER NOT NULL,
      level INTEGER NOT NULL,
      reward_json TEXT NOT NULL DEFAULT '{}',
      claimed_at INTEGER NOT NULL,
      UNIQUE(player_id, level));
    CREATE TABLE IF NOT EXISTS custom_content(
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      data_json TEXT NOT NULL DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      created_by TEXT);
    CREATE INDEX IF NOT EXISTS custom_content_kind_active
      ON custom_content(kind, active);
    CREATE TABLE IF NOT EXISTS app_updates(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      version_code INTEGER NOT NULL,
      version_name TEXT NOT NULL,
      changelog_my TEXT NOT NULL DEFAULT '',
      apk_url TEXT NOT NULL,
      force_update INTEGER NOT NULL DEFAULT 0,
      rollout_percent INTEGER NOT NULL DEFAULT 100,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      published_at INTEGER,
      created_by TEXT);
    CREATE INDEX IF NOT EXISTS app_updates_status_published
      ON app_updates(status, published_at);
  `);
  // Tolerate a DB file created by an earlier local build.
  const cols = db.prepare('PRAGMA table_info(players)').all().map((c) => c.name);
  if (!cols.includes('best')) db.exec("ALTER TABLE players ADD COLUMN best TEXT NOT NULL DEFAULT '{}'");
  if (!cols.includes('cert_issued_at')) db.exec('ALTER TABLE players ADD COLUMN cert_issued_at INTEGER');
  if (!cols.includes('cert_code')) db.exec('ALTER TABLE players ADD COLUMN cert_code TEXT');
  // Economy migration for DBs created before Gold Coins existed. Existing
  // accounts start at the standard 1000 (their old client-reported `coins`
  // value is not trusted as a balance).
  if (!cols.includes('gold_coins')) {
    db.exec('ALTER TABLE players ADD COLUMN gold_coins INTEGER NOT NULL DEFAULT 1000');
  }
  if (!cols.includes('locked_until')) db.exec('ALTER TABLE players ADD COLUMN locked_until INTEGER');
  if (!cols.includes('second_chance_pending')) {
    db.exec('ALTER TABLE players ADD COLUMN second_chance_pending INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('last_second_chance_day')) {
    db.exec('ALTER TABLE players ADD COLUMN last_second_chance_day TEXT');
  }
  if (!cols.includes('disabled')) {
    db.exec('ALTER TABLE players ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('cert_revoked')) {
    db.exec('ALTER TABLE players ADD COLUMN cert_revoked INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('suspended')) {
    db.exec('ALTER TABLE players ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('suspended_reason')) {
    db.exec('ALTER TABLE players ADD COLUMN suspended_reason TEXT');
  }
  if (!cols.includes('trade_frozen')) {
    db.exec('ALTER TABLE players ADD COLUMN trade_frozen INTEGER NOT NULL DEFAULT 0');
  }
  for (const [col, def] of [
    ['game_id', 'TEXT'], ['bio', "TEXT NOT NULL DEFAULT ''"],
    ['display_name_changed_at', 'INTEGER'], ['profile_photo_mime', 'TEXT'],
    ['profile_photo_data', 'BLOB'], ['profile_photo_updated_at', 'INTEGER'],
    ['avatar_frame', 'TEXT'],
    ['profile_theme', "TEXT NOT NULL DEFAULT 'default'"],
    ['show_online', 'INTEGER NOT NULL DEFAULT 1'],
    ['show_last_seen', 'INTEGER NOT NULL DEFAULT 1'],
    ['last_seen_at', 'INTEGER'],
    ['profile_name_blocked', 'INTEGER NOT NULL DEFAULT 0'],
    ['profile_photo_blocked', 'INTEGER NOT NULL DEFAULT 0'],
    ['name_change_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['preset_avatar', 'TEXT'],
    ['equipped_character', 'TEXT'],
    ['equipped_outfit', 'TEXT'],
    ['account_xp', 'INTEGER NOT NULL DEFAULT 0'],
    ['account_spend_total', 'INTEGER NOT NULL DEFAULT 0'],
    ['account_level50_frame_claimed', 'INTEGER NOT NULL DEFAULT 0'],
    ['account_level50_frame_id', 'TEXT'],
  ]) {
    if (!cols.includes(col)) db.exec(`ALTER TABLE players ADD COLUMN ${col} ${def}`);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS players_game_id ON players(game_id) WHERE game_id IS NOT NULL');
  const shopCols = db.prepare('PRAGMA table_info(shop_items)').all().map((c) => c.name);
  for (const [col, def] of [
    ['durability_max', 'INTEGER NOT NULL DEFAULT 100'],
    ['precision', 'INTEGER NOT NULL DEFAULT 50'],
    ['success_bonus', 'INTEGER NOT NULL DEFAULT 0'],
    ['damage_risk_reduction', 'INTEGER NOT NULL DEFAULT 0'],
    ['time_reduction', 'INTEGER NOT NULL DEFAULT 0'],
    ['required_level', 'INTEGER NOT NULL DEFAULT 1'],
  ]) {
    if (!shopCols.includes(col)) db.exec(`ALTER TABLE shop_items ADD COLUMN ${col} ${def}`);
  }
  const invCols = db.prepare('PRAGMA table_info(player_inventory)').all().map((c) => c.name);
  if (!invCols.includes('durability_percent')) {
    db.exec('ALTER TABLE player_inventory ADD COLUMN durability_percent INTEGER NOT NULL DEFAULT 100');
  }
  if (!invCols.includes('reserved_quantity')) {
    db.exec('ALTER TABLE player_inventory ADD COLUMN reserved_quantity INTEGER NOT NULL DEFAULT 0');
  }
  const pmCols = db.prepare('PRAGMA table_info(phone_models)').all()
    .map((c) => c.name);
  if (pmCols.length && !pmCols.includes('availability')) {
    db.exec("ALTER TABLE phone_models ADD COLUMN availability TEXT NOT NULL DEFAULT 'released'");
  }
  const coCols = db.prepare('PRAGMA table_info(coin_orders)').all().map((c) => c.name);
  if (coCols.length && !coCols.includes('credited_coins')) {
    db.exec('ALTER TABLE coin_orders ADD COLUMN credited_coins INTEGER');
  }
  const scols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  if (!scols.includes('expires_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0');
  }
  if (!scols.includes('device_hash')) db.exec('ALTER TABLE sessions ADD COLUMN device_hash TEXT');
  if (!scols.includes('ip')) db.exec('ALTER TABLE sessions ADD COLUMN ip TEXT');
  if (!scols.includes('last_seen_at')) db.exec('ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER');

  return {
    kind: 'sqlite',
    // Portable SQL for the social module (profile/friends/chat/rewards).
    // '?' placeholders; Postgres implementation translates them.
    async sqlAll(sql, params) {
      return db.prepare(sql).all(...(params || []));
    },
    async sqlGet(sql, params) {
      return db.prepare(sql).get(...(params || [])) || null;
    },
    async sqlRun(sql, params) {
      if (/\bRETURNING\b/i.test(sql)) {
        const rows = db.prepare(sql).all(...(params || []));
        return { rows, changes: rows.length };
      }
      const info = db.prepare(sql).run(...(params || []));
      return { rows: [], changes: Number(info.changes),
        lastInsertRowid: Number(info.lastInsertRowid) };
    },
    async sqlTransaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = await fn(this);
        db.exec('COMMIT');
        return out;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        throw e;
      }
    },
    async init() {
      // Backfill Game IDs for accounts created before profiles existed.
      const missing = db.prepare(
        'SELECT id FROM players WHERE game_id IS NULL OR game_id=\'\'').all();
      for (const row of missing) {
        for (let attempt = 0; attempt < 20; attempt++) {
          try {
            db.prepare('UPDATE players SET game_id=? WHERE id=?')
              .run(newGameId(), row.id);
            break;
          } catch (e) {
            if (!/unique/i.test(String(e && e.message))) throw e;
          }
        }
      }
      await seedShopCatalog(this);
      await ensureNameChangeCard(this);
      await backfillAccountXp(this);
      await seedCoinPackages(this);
      await seedPhoneModels(this);
    },
    async playerByPhone(phone) {
      return db.prepare('SELECT * FROM players WHERE phone=?').get(phone) || null;
    },
    async playerById(id) {
      return db.prepare('SELECT * FROM players WHERE id=?').get(id) || null;
    },
    async createPlayer(name, phone, passHash, now) {
      let info = null;
      for (let attempt = 0; attempt < 20 && !info; attempt++) {
        try {
          info = db.prepare(
            `INSERT INTO players(name, phone, pass_hash, coins, gold_coins, game_id, created_at, updated_at)
             VALUES(?,?,?,?,?,?,?,?)`
          ).run(name, phone, passHash, econ().startingCoins, econ().startingCoins,
            newGameId(), now, now);
        } catch (e) {
          // Retry only Game ID collisions; phone duplicates must surface.
          if (!/game_id/i.test(String(e && e.message))) throw e;
        }
      }
      if (!info) throw new Error('could not allocate game id');
      const player = await this.playerById(Number(info.lastInsertRowid));
      await this.insertCoinTransaction({
        playerId: player.id, type: 'starting_balance', amount: econ().startingCoins,
        balanceAfter: econ().startingCoins, level: null, phoneTier: null,
        reason: 'starting_balance', clientResultId: null, createdAt: now,
      });
      return player;
    },
    async updateProgress(id, p, now) {
      db.prepare(
        `UPDATE players SET stars=?, best=?, unlocked=?, score=?, coins=?, gold_coins=?,
         locked_until=?, second_chance_pending=?, last_second_chance_day=?, rep=?,
         upgrades=?, updated_at=? WHERE id=?`
      ).run(p.stars, p.best, p.unlocked, p.score, p.goldCoins, p.goldCoins,
        p.lockedUntil, p.secondChancePending ? 1 : 0, p.lastSecondChanceDay,
        p.rep, p.upgrades, now, id);
      return this.playerById(id);
    },
    async insertCoinTransaction(tx) {
      const info = db.prepare(
        `INSERT INTO coin_transactions(player_id, type, amount, balance_after, level,
         phone_tier, reason, client_result_id, created_at) VALUES(?,?,?,?,?,?,?,?,?)`
      ).run(tx.playerId, tx.type, tx.amount, tx.balanceAfter, tx.level, tx.phoneTier,
        tx.reason, tx.clientResultId, tx.createdAt);
      return Number(info.lastInsertRowid);
    },
    async coinTransactions(playerId, limit) {
      return db.prepare(
        'SELECT * FROM coin_transactions WHERE player_id=? ORDER BY id DESC LIMIT ?'
      ).all(playerId, limit);
    },
    async levelResultByClientId(playerId, clientResultId) {
      return db.prepare(
        'SELECT * FROM level_results WHERE player_id=? AND client_result_id=?'
      ).get(playerId, clientResultId) || null;
    },
    async insertLevelResult(r) {
      const info = db.prepare(
        `INSERT INTO level_results(player_id, client_result_id, level, phone_tier, outcome,
         severity, stars, score, time_sec, mistakes, coin_delta, balance_after,
         compensation_due, compensation_paid, reward_kind, utc_day, response_json, created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(r.playerId, r.clientResultId, r.level, r.phoneTier, r.outcome, r.severity,
        r.stars, r.score, r.timeSec, r.mistakes, r.coinDelta, r.balanceAfter,
        r.compensationDue, r.compensationPaid, r.rewardKind, r.utcDay,
        r.responseJson, r.createdAt);
      return Number(info.lastInsertRowid);
    },
    async hasSuccessfulLevelResult(playerId, level) {
      const row = db.prepare(
        `SELECT id FROM level_results WHERE player_id=? AND level=? AND outcome='success'
         LIMIT 1`).get(playerId, level);
      return !!row;
    },
    async hasPracticeBonusOnDay(playerId, level, utcDay) {
      const row = db.prepare(
        `SELECT id FROM level_results WHERE player_id=? AND level=?
         AND reward_kind='practice' AND utc_day=? LIMIT 1`).get(playerId, level, utcDay);
      return !!row;
    },
    async setCertificate(id, ts, code) {
      db.prepare(`UPDATE players SET cert_issued_at=COALESCE(cert_issued_at, ?),
                  cert_code=COALESCE(cert_code, ?) WHERE id=?`).run(ts, code, id);
      return this.playerById(id);
    },
    async playerByCertCode(code) {
      return db.prepare('SELECT * FROM players WHERE cert_code=?').get(code) || null;
    },
    // --- config / shop / inventory / announcements / admin (SQLite) ---
    async getConfig(key) {
      const row = db.prepare('SELECT value FROM config WHERE key=?').get(key);
      return row ? row.value : null;
    },
    async setConfig(key, value, now) {
      db.prepare(`INSERT INTO config(key, value, updated_at) VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
        .run(key, value, now);
    },
    async listShopItems(activeOnly) {
      return db.prepare(
        `SELECT * FROM shop_items ${activeOnly ? 'WHERE active=1' : ''}
         ORDER BY category, buy_price, id`).all();
    },
    async shopItemById(id) {
      return db.prepare('SELECT * FROM shop_items WHERE id=?').get(id) || null;
    },
    async shopItemBySku(sku) {
      return db.prepare('SELECT * FROM shop_items WHERE sku=?').get(sku) || null;
    },
    async createShopItem(item, now) {
      const info = db.prepare(
        `INSERT INTO shop_items(sku, name, category, quality, buy_price, sell_price,
         stock, active, description, durability_max, precision, success_bonus,
         damage_risk_reduction, time_reduction, required_level, created_at, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(item.sku || null, item.name, item.category, item.quality, item.buyPrice,
        item.sellPrice, item.stock, item.active === false ? 0 : 1,
        item.description || '', item.durabilityMax ?? 100, item.precision ?? 50,
        item.successBonus ?? 0, item.damageRiskReduction ?? 0,
        item.timeReduction ?? 0, item.requiredLevel ?? 1, now, now);
      return this.shopItemById(Number(info.lastInsertRowid));
    },
    async updateShopItem(id, item, now) {
      db.prepare(
        `UPDATE shop_items SET name=?, category=?, quality=?, buy_price=?, sell_price=?,
         stock=?, active=?, description=?, durability_max=?, precision=?, success_bonus=?,
         damage_risk_reduction=?, time_reduction=?, required_level=?, updated_at=?
         WHERE id=?`
      ).run(item.name, item.category, item.quality, item.buyPrice, item.sellPrice,
        item.stock, item.active ? 1 : 0, item.description || '',
        item.durabilityMax ?? 100, item.precision ?? 50, item.successBonus ?? 0,
        item.damageRiskReduction ?? 0, item.timeReduction ?? 0,
        item.requiredLevel ?? 1, now, id);
      return this.shopItemById(id);
    },
    async bulkAdjustShopPrices(category, quality, percent, now) {
      const where = [];
      const vals = [percent, percent, now];
      if (category) { where.push('category=?'); vals.push(category); }
      if (quality) { where.push('quality=?'); vals.push(quality); }
      const info = db.prepare(
        `UPDATE shop_items SET
           buy_price=MAX(1, CAST(ROUND(buy_price * (100 + ?) / 100.0) AS INTEGER)),
           sell_price=MAX(1, CAST(ROUND(sell_price * (100 + ?) / 100.0) AS INTEGER)),
           updated_at=?
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`).run(...vals);
      return Number(info.changes);
    },
    async listShopTransactions(limit) {
      return db.prepare(
        `SELECT t.*, s.name AS item_name, p.name AS player_name
         FROM shop_transactions t
         LEFT JOIN shop_items s ON s.id=t.item_id
         LEFT JOIN players p ON p.id=t.player_id
         ORDER BY t.id DESC LIMIT ?`).all(limit);
    },
    async deleteShopItem(id) {
      // Referenced items are deactivated instead of deleted so inventory
      // and sales history stay intact.
      const refs = db.prepare(
        `SELECT (SELECT COUNT(*) FROM player_inventory WHERE item_id=? AND quantity>0) +
                (SELECT COUNT(*) FROM shop_transactions WHERE item_id=?) AS n`).get(id, id);
      if (refs && refs.n > 0) {
        db.prepare('UPDATE shop_items SET active=0 WHERE id=?').run(id);
        return { deleted: false, deactivated: true };
      }
      db.prepare('DELETE FROM player_inventory WHERE item_id=?').run(id);
      db.prepare('DELETE FROM shop_items WHERE id=?').run(id);
      return { deleted: true, deactivated: false };
    },
    async setShopStock(id, stock, now) {
      db.prepare('UPDATE shop_items SET stock=?, updated_at=? WHERE id=?').run(stock, now, id);
    },
    async inventoryOf(playerId) {
      return db.prepare(
        `SELECT i.item_id, i.quantity, i.reserved_quantity, i.durability_percent, i.updated_at, s.name, s.sku,
                s.category, s.quality, s.buy_price, s.sell_price, s.active,
                s.durability_max, s.precision, s.success_bonus,
                s.damage_risk_reduction, s.time_reduction, s.required_level
         FROM player_inventory i JOIN shop_items s ON s.id=i.item_id
         WHERE i.player_id=? AND i.quantity>0 ORDER BY s.category, s.name`).all(playerId);
    },
    async inventoryRow(playerId, itemId) {
      return db.prepare(
        'SELECT * FROM player_inventory WHERE player_id=? AND item_id=?')
        .get(playerId, itemId) || null;
    },
    async setInventoryQty(playerId, itemId, quantity, durabilityPercent, now) {
      db.prepare(`INSERT INTO player_inventory(player_id, item_id, quantity,
          durability_percent, updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(player_id, item_id)
        DO UPDATE SET quantity=excluded.quantity,
          durability_percent=excluded.durability_percent,
          updated_at=excluded.updated_at`)
        .run(playerId, itemId, quantity, durabilityPercent, now);
    },
    async shopTxByClientId(playerId, clientResultId) {
      return db.prepare(
        'SELECT * FROM shop_transactions WHERE player_id=? AND client_result_id=?')
        .get(playerId, clientResultId) || null;
    },
    async insertShopTx(tx) {
      const info = db.prepare(
        `INSERT INTO shop_transactions(player_id, item_id, action, quantity, unit_price,
         total, client_result_id, response_json, created_at) VALUES(?,?,?,?,?,?,?,?,?)`
      ).run(tx.playerId, tx.itemId, tx.action, tx.quantity, tx.unitPrice, tx.total,
        tx.clientResultId, tx.responseJson, tx.createdAt);
      return Number(info.lastInsertRowid);
    },
    async shopSalesStats() {
      const row = db.prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS total
         FROM shop_transactions WHERE action='buy'`).get();
      return { count: Number(row.n), totalCoins: Number(row.total) };
    },
    async listAnnouncements() {
      return db.prepare('SELECT * FROM announcements ORDER BY id DESC').all();
    },
    async activeAnnouncement() {
      return db.prepare(
        'SELECT * FROM announcements WHERE active=1 ORDER BY id DESC LIMIT 1').get() || null;
    },
    async createAnnouncement(message, active, now) {
      const info = db.prepare(
        'INSERT INTO announcements(message, active, created_at, updated_at) VALUES(?,?,?,?)')
        .run(message, active ? 1 : 0, now, now);
      return db.prepare('SELECT * FROM announcements WHERE id=?')
        .get(Number(info.lastInsertRowid));
    },
    async updateAnnouncement(id, message, active, now) {
      db.prepare('UPDATE announcements SET message=?, active=?, updated_at=? WHERE id=?')
        .run(message, active ? 1 : 0, now, id);
      return db.prepare('SELECT * FROM announcements WHERE id=?').get(id) || null;
    },
    async deleteAnnouncement(id) {
      db.prepare('DELETE FROM announcements WHERE id=?').run(id);
    },
    async allPlayersAdmin() {
      return db.prepare(
        `SELECT id, name, phone, stars, score, gold_coins, locked_until, disabled,
                cert_issued_at, cert_code, cert_revoked, suspended, suspended_reason, trade_frozen,
                game_id, bio, avatar_frame, profile_theme, profile_photo_mime, last_seen_at,
                created_at, updated_at
         FROM players ORDER BY id`).all();
    },
    async updatePlayerAdmin(id, fields, now) {
      const allowed = {
        gold_coins: 'gold_coins', coins: 'coins', locked_until: 'locked_until',
        second_chance_pending: 'second_chance_pending', disabled: 'disabled',
        stars: 'stars', best: 'best', unlocked: 'unlocked', score: 'score',
        cert_issued_at: 'cert_issued_at', cert_code: 'cert_code',
        cert_revoked: 'cert_revoked', rep: 'rep',
        suspended: 'suspended', suspended_reason: 'suspended_reason',
        trade_frozen: 'trade_frozen',
      };
      const sets = [];
      const vals = [];
      for (const [k, v] of Object.entries(fields)) {
        if (!allowed[k]) continue;
        sets.push(allowed[k] + '=?');
        vals.push(v);
      }
      if (!sets.length) return this.playerById(id);
      sets.push('updated_at=?');
      vals.push(now, id);
      db.prepare(`UPDATE players SET ${sets.join(', ')} WHERE id=?`).run(...vals);
      return this.playerById(id);
    },
    async createAdminSession(tokenHash, username, now, expiresAt) {
      db.prepare(
        'INSERT INTO admin_sessions(token_hash, username, created_at, expires_at) VALUES(?,?,?,?)')
        .run(tokenHash, username, now, expiresAt);
    },
    async adminByTokenHash(tokenHash, now) {
      return db.prepare(
        'SELECT * FROM admin_sessions WHERE token_hash=? AND expires_at>?')
        .get(tokenHash, now) || null;
    },
    async deleteAdminSession(tokenHash) {
      db.prepare('DELETE FROM admin_sessions WHERE token_hash=?').run(tokenHash);
    },
    async insertAudit(username, action, targetType, targetId, details, now) {
      db.prepare(
        `INSERT INTO admin_audit(admin_username, action, target_type, target_id, details, created_at)
         VALUES(?,?,?,?,?,?)`)
        .run(username, action, targetType || null,
          targetId == null ? null : String(targetId),
          JSON.stringify(details || {}), now);
    },
    async listAudit(limit) {
      return db.prepare('SELECT * FROM admin_audit ORDER BY id DESC LIMIT ?').all(limit);
    },
    // --- coin packages / orders / anomalies (SQLite) ---
    async listCoinPackages(activeOnly) {
      return db.prepare(
        `SELECT * FROM coin_packages ${activeOnly ? 'WHERE active=1' : ''}
         ORDER BY sort_order, price_mmk, id`).all();
    },
    async coinPackageById(id) {
      return db.prepare('SELECT * FROM coin_packages WHERE id=?').get(id) || null;
    },
    async createCoinPackage(pkg, now) {
      const info = db.prepare(
        `INSERT INTO coin_packages(coins, price_mmk, bonus_coins, active, sort_order,
         created_at, updated_at) VALUES(?,?,?,?,?,?,?)`)
        .run(pkg.coins, pkg.priceMMK, pkg.bonusCoins || 0,
          pkg.active === false ? 0 : 1, pkg.sortOrder || 0, now, now);
      return this.coinPackageById(Number(info.lastInsertRowid));
    },
    async updateCoinPackage(id, pkg, now) {
      db.prepare(
        `UPDATE coin_packages SET coins=?, price_mmk=?, bonus_coins=?, active=?,
         sort_order=?, updated_at=? WHERE id=?`)
        .run(pkg.coins, pkg.priceMMK, pkg.bonusCoins || 0,
          pkg.active ? 1 : 0, pkg.sortOrder || 0, now, id);
      return this.coinPackageById(id);
    },
    async deleteCoinPackage(id) {
      const refs = db.prepare(
        'SELECT COUNT(*) AS n FROM coin_orders WHERE package_id=?').get(id);
      if (refs && refs.n > 0) {
        db.prepare('UPDATE coin_packages SET active=0 WHERE id=?').run(id);
        return { deleted: false, deactivated: true };
      }
      db.prepare('DELETE FROM coin_packages WHERE id=?').run(id);
      return { deleted: true, deactivated: false };
    },
    async createCoinOrder(order, now) {
      const info = db.prepare(
        `INSERT INTO coin_orders(order_code, player_id, package_id, coins, bonus_coins,
         total_coins, price_mmk, status, expires_at, created_at, updated_at)
         VALUES(?,?,?,?,?,?,?,'pending_payment',?,?,?)`)
        .run(order.orderCode, order.playerId, order.packageId, order.coins,
          order.bonusCoins, order.totalCoins, order.priceMMK,
          order.expiresAt, now, now);
      return this.coinOrderById(Number(info.lastInsertRowid));
    },
    async coinOrderById(id) {
      return db.prepare('SELECT * FROM coin_orders WHERE id=?').get(id) || null;
    },
    async coinOrdersOfPlayer(playerId) {
      return db.prepare(
        'SELECT * FROM coin_orders WHERE player_id=? ORDER BY id DESC').all(playerId);
    },
    async listCoinOrders(status) {
      const rows = status
        ? db.prepare(`SELECT o.*, p.name AS player_name FROM coin_orders o
            LEFT JOIN players p ON p.id=o.player_id WHERE o.status=?
            ORDER BY o.id DESC`).all(status)
        : db.prepare(`SELECT o.*, p.name AS player_name FROM coin_orders o
            LEFT JOIN players p ON p.id=o.player_id ORDER BY o.id DESC`).all();
      return rows;
    },
    async coinOrderByTxnOrSlip(transactionId, slipHash) {
      return db.prepare(
        `SELECT * FROM coin_orders WHERE
           (transaction_id IS NOT NULL AND transaction_id=?)
           OR (slip_hash IS NOT NULL AND slip_hash=?) LIMIT 1`)
        .get(transactionId, slipHash) || null;
    },
    async updateCoinOrder(id, fields, now) {
      const allowed = ['status','payment_method','transaction_id','sender_phone',
        'slip_hash','slip_mime','slip_size','slip_data','submitted_at',
        'reviewed_by','reviewed_at','review_reason','refund_shortfall','credited_coins'];
      const sets = []; const vals = [];
      for (const [k, v] of Object.entries(fields)) {
        if (!allowed.includes(k)) continue;
        sets.push(k + '=?'); vals.push(v);
      }
      if (!sets.length) return this.coinOrderById(id);
      sets.push('updated_at=?'); vals.push(now, id);
      db.prepare(`UPDATE coin_orders SET ${sets.join(', ')} WHERE id=?`).run(...vals);
      return this.coinOrderById(id);
    },
    async insertAnomaly(playerId, type, severity, details, now) {
      const info = db.prepare(
        `INSERT INTO anomaly_flags(player_id, type, severity, details, created_at)
         VALUES(?,?,?,?,?)`)
        .run(playerId || null, type, severity || 'medium',
          JSON.stringify(details || {}), now);
      return Number(info.lastInsertRowid);
    },
    async listAnomalies(limit, unresolvedOnly) {
      return db.prepare(
        `SELECT a.*, p.name AS player_name FROM anomaly_flags a
         LEFT JOIN players p ON p.id=a.player_id
         ${unresolvedOnly ? 'WHERE a.resolved=0' : ''}
         ORDER BY a.id DESC LIMIT ?`).all(limit);
    },
    async resolveAnomaly(id) {
      db.prepare('UPDATE anomaly_flags SET resolved=1 WHERE id=?').run(id);
    },
    async recentLevelResults(playerId, limit) {
      return db.prepare(
        `SELECT * FROM level_results WHERE player_id=? ORDER BY id DESC LIMIT ?`)
        .all(playerId, limit);
    },
    // --- phone models (SQLite) ---
    async listPhoneModels(activeOnly) {
      return activeOnly
        ? db.prepare(`SELECT * FROM phone_models WHERE active=1
            ORDER BY release_year, brand, model`).all()
        : db.prepare(`SELECT * FROM phone_models
            ORDER BY release_year, brand, model`).all();
    },
    async phoneModelById(id) {
      return db.prepare('SELECT * FROM phone_models WHERE id=?').get(id) || null;
    },
    async phoneModelBySlug(slug) {
      return db.prepare('SELECT * FROM phone_models WHERE slug=?').get(slug) || null;
    },
    async createPhoneModel(m, now) {
      const info = db.prepare(
        `INSERT INTO phone_models(slug, brand, model, release_year, era,
         value_tier, reward_override, compensation_override, repair_traits,
         availability, active, created_at, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(m.slug, m.brand, m.model, m.releaseYear, m.era, m.valueTier,
          m.rewardOverride, m.compensationOverride,
          JSON.stringify(m.repairTraits || []),
          m.availability || 'released', m.active ? 1 : 0, now, now);
      return this.phoneModelById(Number(info.lastInsertRowid));
    },
    async updatePhoneModel(id, fields, now) {
      const allowed = { slug:'slug', brand:'brand', model:'model',
        release_year:'release_year', era:'era', value_tier:'value_tier',
        reward_override:'reward_override',
        compensation_override:'compensation_override',
        repair_traits:'repair_traits', availability:'availability', active:'active' };
      const sets=[]; const vals=[];
      for (const [k,v] of Object.entries(fields)) {
        if (!allowed[k]) continue;
        sets.push(allowed[k]+'=?'); vals.push(v);
      }
      if (!sets.length) return this.phoneModelById(id);
      sets.push('updated_at=?'); vals.push(now, id);
      db.prepare(`UPDATE phone_models SET ${sets.join(', ')} WHERE id=?`).run(...vals);
      return this.phoneModelById(id);
    },
    async deletePhoneModel(id) {
      db.prepare('DELETE FROM phone_models WHERE id=?').run(id);
    },
    // --- trade (SQLite) ---
    async setReservedQty(playerId, itemId, reserved, now) {
      db.prepare(`UPDATE player_inventory SET reserved_quantity=?, updated_at=?
        WHERE player_id=? AND item_id=?`).run(reserved, now, playerId, itemId);
    },
    async createListing(l, now) {
      const info = db.prepare(
        `INSERT INTO trade_listings(seller_id, item_id, quantity, asking_coins,
         wanted_description, durability_percent, status, expires_at, created_at, updated_at)
         VALUES(?,?,?,?,?,?,'active',?,?,?)`)
        .run(l.sellerId, l.itemId, l.quantity, l.askingCoins,
          l.wantedDescription, l.durabilityPercent, l.expiresAt, now, now);
      return this.listingById(Number(info.lastInsertRowid));
    },
    async listingById(id) {
      return db.prepare(
        `SELECT l.*, p.name AS seller_name, s.name AS item_name, s.category,
                s.quality, s.buy_price, s.sell_price
         FROM trade_listings l
         LEFT JOIN players p ON p.id=l.seller_id
         LEFT JOIN shop_items s ON s.id=l.item_id WHERE l.id=?`).get(id) || null;
    },
    async listListings(status) {
      const sql = `SELECT l.*, p.name AS seller_name, s.name AS item_name,
          s.category, s.quality, s.buy_price, s.sell_price
        FROM trade_listings l
        LEFT JOIN players p ON p.id=l.seller_id
        LEFT JOIN shop_items s ON s.id=l.item_id
        ${status ? 'WHERE l.status=?' : ''} ORDER BY l.id DESC`;
      return status ? db.prepare(sql).all(status) : db.prepare(sql).all();
    },
    async updateListingStatus(id, status, now) {
      db.prepare('UPDATE trade_listings SET status=?, updated_at=? WHERE id=?')
        .run(status, now, id);
      return this.listingById(id);
    },
    async createTrade(t, items, now) {
      const info = db.prepare(
        `INSERT INTO trades(initiator_id, recipient_id, status, initiator_coins,
         recipient_coins, fee_percent, listing_id, expires_at, created_at, updated_at)
         VALUES(?,?,'pending',?,?,?,?,?,?,?)`)
        .run(t.initiatorId, t.recipientId, t.initiatorCoins, t.recipientCoins,
          t.feePercent, t.listingId || null, t.expiresAt, now, now);
      const tradeId = Number(info.lastInsertRowid);
      for (const item of items) {
        db.prepare(`INSERT INTO trade_items(trade_id, owner_id, item_id, quantity,
            durability_percent, escrowed) VALUES(?,?,?,?,?,0)`)
          .run(tradeId, item.ownerId, item.itemId, item.quantity,
            item.durabilityPercent);
      }
      return this.tradeById(tradeId);
    },
    async tradeById(id) {
      return db.prepare('SELECT * FROM trades WHERE id=?').get(id) || null;
    },
    async tradeItems(tradeId) {
      return db.prepare(
        `SELECT ti.*, s.name AS item_name, s.category, s.quality
         FROM trade_items ti LEFT JOIN shop_items s ON s.id=ti.item_id
         WHERE ti.trade_id=? ORDER BY ti.id`).all(tradeId);
    },
    async tradesOfPlayer(playerId) {
      return db.prepare(
        `SELECT * FROM trades WHERE initiator_id=? OR recipient_id=?
         ORDER BY id DESC`).all(playerId, playerId);
    },
    async listTrades(status) {
      return status
        ? db.prepare('SELECT * FROM trades WHERE status=? ORDER BY id DESC').all(status)
        : db.prepare('SELECT * FROM trades ORDER BY id DESC').all();
    },
    async updateTrade(id, fields, now) {
      const allowed = ['status','initiator_coins','recipient_coins',
        'initiator_locked','recipient_locked','initiator_confirmed',
        'recipient_confirmed','fee_percent','fee_coins','expires_at','completed_at'];
      const sets = []; const vals = [];
      for (const [k, v] of Object.entries(fields)) {
        if (!allowed.includes(k)) continue;
        sets.push(k + '=?'); vals.push(v);
      }
      if (!sets.length) return this.tradeById(id);
      sets.push('updated_at=?'); vals.push(now, id);
      db.prepare(`UPDATE trades SET ${sets.join(', ')} WHERE id=?`).run(...vals);
      return this.tradeById(id);
    },
    async replaceTradeItems(tradeId, items) {
      db.prepare('DELETE FROM trade_items WHERE trade_id=?').run(tradeId);
      for (const item of items) {
        db.prepare(`INSERT INTO trade_items(trade_id, owner_id, item_id, quantity,
            durability_percent, escrowed) VALUES(?,?,?,?,?,0)`)
          .run(tradeId, item.ownerId, item.itemId, item.quantity,
            item.durabilityPercent);
      }
    },
    async setTradeItemsEscrowed(tradeId, ownerId, escrowed) {
      if (ownerId == null) {
        db.prepare('UPDATE trade_items SET escrowed=? WHERE trade_id=?')
          .run(escrowed ? 1 : 0, tradeId);
      } else {
        db.prepare('UPDATE trade_items SET escrowed=? WHERE trade_id=? AND owner_id=?')
          .run(escrowed ? 1 : 0, tradeId, ownerId);
      }
    },
    async setBlock(blockerId, blockedId, blocked, now) {
      if (blocked) {
        db.prepare(`INSERT INTO player_blocks(blocker_id, blocked_id, created_at)
          VALUES(?,?,?) ON CONFLICT DO NOTHING`).run(blockerId, blockedId, now);
      } else {
        db.prepare('DELETE FROM player_blocks WHERE blocker_id=? AND blocked_id=?')
          .run(blockerId, blockedId);
      }
    },
    async isBlockedEither(a, b) {
      const row = db.prepare(
        `SELECT COUNT(*) AS n FROM player_blocks
         WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)`)
        .get(a, b, b, a);
      return Number(row.n) > 0;
    },
    async createTradeReport(r, now) {
      const info = db.prepare(
        `INSERT INTO trade_reports(reporter_id, reported_id, trade_id, listing_id,
         reason, status, created_at) VALUES(?,?,?,?,?,'open',?)`)
        .run(r.reporterId, r.reportedId, r.tradeId || null,
          r.listingId || null, r.reason, now);
      return Number(info.lastInsertRowid);
    },
    async listTradeReports(limit) {
      return db.prepare(
        `SELECT r.*, p.name AS reporter_name, q.name AS reported_name
         FROM trade_reports r
         LEFT JOIN players p ON p.id=r.reporter_id
         LEFT JOIN players q ON q.id=r.reported_id
         ORDER BY r.id DESC LIMIT ?`).all(limit);
    },
    // Atomic trade swap in ONE SQLite transaction. Validates escrow
    // reservations inside the transaction; any failure rolls back all.
    async executeTradeSwap(plan) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const trade = db.prepare('SELECT * FROM trades WHERE id=?').get(plan.tradeId);
        if (!trade || trade.status === 'completed') {
          db.exec('COMMIT');
          return { alreadyCompleted: true };
        }
        for (const tr of plan.itemTransfers) {
          const inv = db.prepare(
            'SELECT * FROM player_inventory WHERE player_id=? AND item_id=?')
            .get(tr.fromId, tr.itemId);
          if (!inv || Number(inv.quantity) < tr.quantity ||
              Number(inv.reserved_quantity) < tr.quantity) {
            throw Object.assign(new Error('escrow item missing'),
              { code: 'ESCROW_MISSING' });
          }
        }
        for (const tr of plan.itemTransfers) {
          const from = db.prepare(
            'SELECT * FROM player_inventory WHERE player_id=? AND item_id=?')
            .get(tr.fromId, tr.itemId);
          db.prepare(`UPDATE player_inventory SET quantity=?, reserved_quantity=?,
              updated_at=? WHERE player_id=? AND item_id=?`)
            .run(Number(from.quantity) - tr.quantity,
              Number(from.reserved_quantity) - tr.quantity,
              plan.now, tr.fromId, tr.itemId);
          const to = db.prepare(
            'SELECT * FROM player_inventory WHERE player_id=? AND item_id=?')
            .get(tr.toId, tr.itemId);
          if (to) {
            const newQty = Number(to.quantity) + tr.quantity;
            const newDur = Math.round(
              (Number(to.durability_percent) * Number(to.quantity) +
               tr.durabilityPercent * tr.quantity) / newQty);
            db.prepare(`UPDATE player_inventory SET quantity=?, durability_percent=?,
                updated_at=? WHERE player_id=? AND item_id=?`)
              .run(newQty, newDur, plan.now, tr.toId, tr.itemId);
          } else {
            db.prepare(`INSERT INTO player_inventory(player_id, item_id, quantity,
                reserved_quantity, durability_percent, updated_at)
              VALUES(?,?,?,0,?,?)`)
              .run(tr.toId, tr.itemId, tr.quantity, tr.durabilityPercent, plan.now);
          }
        }
        const balances = {};
        for (const credit of plan.coinCredits) {
          if (!credit.amount) continue;
          const player = db.prepare('SELECT gold_coins FROM players WHERE id=?')
            .get(credit.playerId);
          const balanceAfter = Number(player.gold_coins) + credit.amount;
          balances[credit.playerId] = balanceAfter;
          db.prepare(`UPDATE players SET gold_coins=?, coins=?, updated_at=?
            WHERE id=?`).run(balanceAfter, balanceAfter, plan.now, credit.playerId);
          db.prepare(`INSERT INTO coin_transactions(player_id, type, amount,
              balance_after, level, phone_tier, reason, client_result_id, created_at)
            VALUES(?, 'trade_settlement', ?, ?, NULL, NULL, ?, ?, ?)`)
            .run(credit.playerId, credit.amount, balanceAfter, credit.reason,
              credit.clientResultId, plan.now);
        }
        db.prepare(`UPDATE trades SET status='completed', fee_coins=?,
            completed_at=?, updated_at=? WHERE id=?`)
          .run(plan.feeCoins, plan.now, plan.now, plan.tradeId);
        db.prepare('UPDATE trade_items SET escrowed=0 WHERE trade_id=?')
          .run(plan.tradeId);
        db.exec('COMMIT');
        return { alreadyCompleted: false, balances };
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        throw e;
      }
    },
    async deletePlayer(id) {
      db.prepare('DELETE FROM coin_transactions WHERE player_id=?').run(id);
      db.prepare('DELETE FROM level_results WHERE player_id=?').run(id);
      db.prepare('DELETE FROM shop_transactions WHERE player_id=?').run(id);
      db.prepare('DELETE FROM coin_orders WHERE player_id=?').run(id);
      db.prepare('DELETE FROM anomaly_flags WHERE player_id=?').run(id);
      db.prepare('DELETE FROM trade_listings WHERE seller_id=?').run(id);
      db.prepare('DELETE FROM player_blocks WHERE blocker_id=? OR blocked_id=?').run(id, id);
      db.prepare('DELETE FROM player_frames WHERE player_id=?').run(id);
      db.prepare('DELETE FROM player_themes WHERE player_id=?').run(id);
      db.prepare('DELETE FROM player_characters WHERE player_id=?').run(id);
      db.prepare('DELETE FROM player_outfits WHERE player_id=?').run(id);
      db.prepare('DELETE FROM friend_requests WHERE from_id=? OR to_id=?').run(id, id);
      db.prepare('DELETE FROM friendships WHERE player_low=? OR player_high=?').run(id, id);
      db.prepare('DELETE FROM player_reports WHERE reporter_id=? OR reported_id=?').run(id, id);
      db.prepare(`DELETE FROM chat_messages WHERE conversation_id IN
        (SELECT id FROM chat_conversations WHERE player_low=? OR player_high=?)`).run(id, id);
      db.prepare('DELETE FROM chat_conversations WHERE player_low=? OR player_high=?').run(id, id);
      db.prepare('DELETE FROM milestone_claims WHERE player_id=?').run(id);
      db.prepare('DELETE FROM player_inventory WHERE player_id=?').run(id);
      db.prepare('DELETE FROM sessions WHERE player_id=?').run(id);
      db.prepare('DELETE FROM config WHERE key=?').run('player_save:' + id);
      db.prepare('DELETE FROM players WHERE id=?').run(id);
    },
    async allPlayersForLeaderboard() {
      return db.prepare(
        'SELECT id, name, stars, score, disabled, updated_at, game_id, avatar_frame, profile_photo_mime FROM players').all();
    },
    async createSession(tokenHash, playerId, now, expiresAt, meta) {
      db.prepare(`INSERT INTO sessions(token_hash, player_id, created_at, expires_at,
          device_hash, ip, last_seen_at) VALUES(?,?,?,?,?,?,?)`)
        .run(tokenHash, playerId, now, expiresAt,
          (meta && meta.deviceHash) || null, (meta && meta.ip) || null, now);
      // Cap active sessions per account (oldest are revoked).
      db.prepare(`DELETE FROM sessions WHERE player_id=? AND token_hash NOT IN
        (SELECT token_hash FROM sessions WHERE player_id=?
         ORDER BY created_at DESC, rowid DESC LIMIT ?)`)
        .run(playerId, playerId, MAX_ACTIVE_SESSIONS);
    },
    async playerByTokenHash(tokenHash, now) {
      const row = db.prepare(
        `SELECT p.id, p.name, p.phone, p.pass_hash, p.stars, p.best, p.unlocked, p.score, p.coins, p.rep, p.upgrades, p.cert_issued_at, p.cert_code, p.gold_coins, p.locked_until, p.second_chance_pending, p.last_second_chance_day, p.disabled, p.cert_revoked, p.suspended, p.suspended_reason, p.trade_frozen, p.game_id, p.bio, p.display_name_changed_at, p.profile_photo_mime, p.profile_photo_updated_at, p.avatar_frame, p.profile_theme, p.show_online, p.show_last_seen, p.last_seen_at, p.profile_name_blocked, p.profile_photo_blocked, p.name_change_count, p.preset_avatar, p.equipped_character, p.equipped_outfit, p.account_xp, p.account_spend_total, p.account_level50_frame_claimed, p.account_level50_frame_id, p.created_at, p.updated_at, s.device_hash AS session_device_hash, s.expires_at AS session_expires_at
         FROM sessions s JOIN players p ON p.id=s.player_id
         WHERE s.token_hash=? AND s.expires_at>?
           AND COALESCE(p.disabled,0)=0 AND COALESCE(p.suspended,0)=0`
      ).get(tokenHash, now);
      return row || null;
    },
    async distinctPlayersByDevice(deviceHash) {
      if (!deviceHash) return 0;
      const row = db.prepare(
        'SELECT COUNT(DISTINCT player_id) AS n FROM sessions WHERE device_hash=?')
        .get(deviceHash);
      return Number(row.n);
    },
    async distinctPlayersByIp(ip) {
      if (!ip) return 0;
      const row = db.prepare(
        'SELECT COUNT(DISTINCT player_id) AS n FROM sessions WHERE ip=?').get(ip);
      return Number(row.n);
    },
    async deleteSession(tokenHash) {
      db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash);
    },
  };
}

function createPostgresStore() {
  // Lazy require so local SQLite development/tests work without pg installed.
  const { Pool } = require('pg');
  const wantSsl = /sslmode=require/i.test(DATABASE_URL) ||
    /^(1|true|yes)$/i.test(process.env.DATABASE_SSL || '');
  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: wantSsl ? { rejectUnauthorized: false } : undefined,
    max: 5,
  });
  const PLAYER_COLS = `id, name, phone, pass_hash, stars, best, unlocked, score,
    coins, rep, upgrades, cert_issued_at, cert_code, gold_coins, locked_until,
    second_chance_pending, last_second_chance_day, disabled, cert_revoked,
    suspended, suspended_reason, trade_frozen, game_id, bio,
    display_name_changed_at, profile_photo_mime, profile_photo_updated_at,
    avatar_frame, profile_theme, show_online, show_last_seen, last_seen_at,
    profile_name_blocked, profile_photo_blocked, name_change_count,
    preset_avatar, equipped_character, equipped_outfit,
    account_xp, account_spend_total, account_level50_frame_claimed,
    account_level50_frame_id, created_at, updated_at`;
  function norm(row) {
    if (!row) return null;
    // pg returns BIGINT as string; normalise the numeric fields we use.
    for (const k of ['id', 'unlocked', 'score', 'coins', 'rep', 'gold_coins',
                     'locked_until', 'second_chance_pending', 'disabled',
                     'cert_revoked', 'suspended', 'trade_frozen',
                     'reserved_quantity', 'asking_coins', 'seller_id',
                     'initiator_id', 'recipient_id', 'initiator_coins',
                     'recipient_coins', 'fee_coins', 'listing_id', 'release_year', 'reward_override',
                     'compensation_override', 'price_mmk', 'bonus_coins',
                     'total_coins', 'package_id', 'slip_size',
                     'submitted_at', 'reviewed_at', 'refund_shortfall', 'credited_coins',
                     'expires_at', 'sort_order', 'resolved', 'buy_price', 'sell_price', 'stock',
                     'active', 'item_id', 'quantity', 'unit_price', 'total',
                     'durability_max', 'precision', 'success_bonus',
                     'damage_risk_reduction', 'time_reduction',
                     'required_level', 'durability_percent',
                     'cert_issued_at', 'created_at', 'updated_at',
                     'player_id', 'amount', 'balance_after', 'level',
                     'coin_delta', 'compensation_due', 'compensation_paid',
                     'from_id', 'to_id', 'player_low', 'player_high',
                     'conversation_id', 'sender_id', 'read_at', 'claimed_at',
                     'reporter_id', 'reported_id', 'context_id', 'reviewed_at',
                     'last_seen_at', 'display_name_changed_at',
                     'profile_photo_updated_at', 'show_online', 'show_last_seen',
                     'profile_name_blocked', 'profile_photo_blocked', 'name_change_count',
                     'account_xp', 'account_spend_total',
                     'account_level50_frame_claimed',
                     'unread_count', 'other_id', 'blocker_id', 'blocked_id',
                     'acquired_at', 'version_code', 'rollout_percent',
                     'force_update', 'published_at']) {
      if (row[k] != null) row[k] = Number(row[k]);
    }
    return row;
  }
  function translateSql(sql) {
    let n = 0;
    return sql.replace(/\?/g, () => '$' + (++n));
  }
  return {
    kind: 'postgres',
    async sqlAll(sql, params) {
      const r = await pool.query(translateSql(sql), params || []);
      return r.rows.map(norm);
    },
    async sqlGet(sql, params) {
      const rows = await this.sqlAll(sql, params);
      return rows[0] || null;
    },
    async sqlRun(sql, params) {
      const r = await pool.query(translateSql(sql), params || []);
      return { rows: r.rows.map(norm), changes: r.rowCount || 0,
        lastInsertRowid: r.rows[0] && r.rows[0].id != null
          ? Number(r.rows[0].id) : null };
    },
    async sqlTransaction(fn) {
      const client = await pool.connect();
      const tx = {
        sqlAll: async (sql, params) => {
          const r = await client.query(translateSql(sql), params || []);
          return r.rows.map(norm);
        },
        sqlGet: async (sql, params) => {
          const rows = await tx.sqlAll(sql, params);
          return rows[0] || null;
        },
        sqlRun: async (sql, params) => {
          const r = await client.query(translateSql(sql), params || []);
          return { rows: r.rows.map(norm), changes: r.rowCount || 0,
            lastInsertRowid: r.rows[0] && r.rows[0].id != null
              ? Number(r.rows[0].id) : null };
        },
      };
      try {
        await client.query('BEGIN');
        const out = await fn(tx);
        await client.query('COMMIT');
        return out;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch {}
        throw e;
      } finally {
        client.release();
      }
    },
    async init() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS players(
          id BIGSERIAL PRIMARY KEY,
          name TEXT NOT NULL,
          phone TEXT UNIQUE NOT NULL,
          pass_hash TEXT NOT NULL,
          stars TEXT NOT NULL DEFAULT '{}',
          best TEXT NOT NULL DEFAULT '{}',
          unlocked INTEGER NOT NULL DEFAULT 1,
          score BIGINT NOT NULL DEFAULT 0,
          coins BIGINT NOT NULL DEFAULT 0,
          rep INTEGER NOT NULL DEFAULT 5,
          upgrades TEXT NOT NULL DEFAULT '{}',
          cert_issued_at BIGINT,
          cert_code TEXT UNIQUE,
          gold_coins BIGINT NOT NULL DEFAULT 1000,
          locked_until BIGINT,
          second_chance_pending INTEGER NOT NULL DEFAULT 0,
          last_second_chance_day TEXT,
          disabled INTEGER NOT NULL DEFAULT 0,
          cert_revoked INTEGER NOT NULL DEFAULT 0,
          suspended INTEGER NOT NULL DEFAULT 0,
          suspended_reason TEXT,
          trade_frozen INTEGER NOT NULL DEFAULT 0,
          name_change_count INTEGER NOT NULL DEFAULT 0,
          preset_avatar TEXT,
          equipped_character TEXT,
          equipped_outfit TEXT,
          account_xp BIGINT NOT NULL DEFAULT 0,
          account_spend_total BIGINT NOT NULL DEFAULT 0,
          account_level50_frame_claimed INTEGER NOT NULL DEFAULT 0,
          account_level50_frame_id TEXT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL);
        ALTER TABLE players ADD COLUMN IF NOT EXISTS best TEXT NOT NULL DEFAULT '{}';
        ALTER TABLE players ADD COLUMN IF NOT EXISTS cert_issued_at BIGINT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS cert_code TEXT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS gold_coins BIGINT NOT NULL DEFAULT 1000;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS locked_until BIGINT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS second_chance_pending INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS last_second_chance_day TEXT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS disabled INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS cert_revoked INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS suspended INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS suspended_reason TEXT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS trade_frozen INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE IF NOT EXISTS config(
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS shop_items(
          id BIGSERIAL PRIMARY KEY,
          sku TEXT UNIQUE,
          name TEXT NOT NULL,
          category TEXT NOT NULL,
          quality TEXT NOT NULL,
          buy_price BIGINT NOT NULL,
          sell_price BIGINT NOT NULL,
          stock BIGINT NOT NULL DEFAULT 0,
          active INTEGER NOT NULL DEFAULT 1,
          description TEXT NOT NULL DEFAULT '',
          durability_max BIGINT NOT NULL DEFAULT 100,
          precision BIGINT NOT NULL DEFAULT 50,
          success_bonus BIGINT NOT NULL DEFAULT 0,
          damage_risk_reduction BIGINT NOT NULL DEFAULT 0,
          time_reduction BIGINT NOT NULL DEFAULT 0,
          required_level BIGINT NOT NULL DEFAULT 1,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS player_inventory(
          player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          item_id BIGINT NOT NULL REFERENCES shop_items(id),
          quantity BIGINT NOT NULL DEFAULT 0,
          reserved_quantity BIGINT NOT NULL DEFAULT 0,
          durability_percent BIGINT NOT NULL DEFAULT 100,
          updated_at BIGINT NOT NULL,
          PRIMARY KEY(player_id, item_id));
        CREATE TABLE IF NOT EXISTS shop_transactions(
          id BIGSERIAL PRIMARY KEY,
          player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          item_id BIGINT NOT NULL,
          action TEXT NOT NULL,
          quantity BIGINT NOT NULL,
          unit_price BIGINT NOT NULL,
          total BIGINT NOT NULL,
          client_result_id TEXT,
          response_json TEXT NOT NULL,
          created_at BIGINT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS shop_tx_client_result
          ON shop_transactions(player_id, client_result_id)
          WHERE client_result_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS announcements(
          id BIGSERIAL PRIMARY KEY,
          message TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS admin_sessions(
          token_hash TEXT PRIMARY KEY,
          username TEXT NOT NULL,
          created_at BIGINT NOT NULL,
          expires_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS admin_audit(
          id BIGSERIAL PRIMARY KEY,
          admin_username TEXT NOT NULL,
          action TEXT NOT NULL,
          target_type TEXT,
          target_id TEXT,
          details TEXT NOT NULL DEFAULT '{}',
          created_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS coin_transactions(
          id BIGSERIAL PRIMARY KEY,
          player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          amount BIGINT NOT NULL,
          balance_after BIGINT NOT NULL,
          level INTEGER,
          phone_tier TEXT,
          reason TEXT NOT NULL,
          client_result_id TEXT,
          created_at BIGINT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS coin_tx_client_result
          ON coin_transactions(player_id, client_result_id)
          WHERE client_result_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS level_results(
          id BIGSERIAL PRIMARY KEY,
          player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          client_result_id TEXT,
          level INTEGER NOT NULL,
          phone_tier TEXT NOT NULL,
          outcome TEXT NOT NULL,
          severity TEXT,
          stars INTEGER NOT NULL DEFAULT 0,
          score INTEGER NOT NULL DEFAULT 0,
          time_sec INTEGER NOT NULL DEFAULT 0,
          mistakes INTEGER NOT NULL DEFAULT 0,
          coin_delta BIGINT NOT NULL DEFAULT 0,
          balance_after BIGINT NOT NULL,
          compensation_due BIGINT NOT NULL DEFAULT 0,
          compensation_paid BIGINT NOT NULL DEFAULT 0,
          reward_kind TEXT NOT NULL DEFAULT 'none',
          utc_day TEXT NOT NULL,
          response_json TEXT NOT NULL,
          created_at BIGINT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS level_results_client_result
          ON level_results(player_id, client_result_id)
          WHERE client_result_id IS NOT NULL;
        ALTER TABLE shop_items ADD COLUMN IF NOT EXISTS durability_max BIGINT NOT NULL DEFAULT 100;
        ALTER TABLE shop_items ADD COLUMN IF NOT EXISTS precision BIGINT NOT NULL DEFAULT 50;
        ALTER TABLE shop_items ADD COLUMN IF NOT EXISTS success_bonus BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE shop_items ADD COLUMN IF NOT EXISTS damage_risk_reduction BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE shop_items ADD COLUMN IF NOT EXISTS time_reduction BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE shop_items ADD COLUMN IF NOT EXISTS required_level BIGINT NOT NULL DEFAULT 1;
        ALTER TABLE player_inventory ADD COLUMN IF NOT EXISTS durability_percent BIGINT NOT NULL DEFAULT 100;
        ALTER TABLE player_inventory ADD COLUMN IF NOT EXISTS reserved_quantity BIGINT NOT NULL DEFAULT 0;
        CREATE TABLE IF NOT EXISTS coin_packages(
          id BIGSERIAL PRIMARY KEY,
          coins BIGINT NOT NULL,
          price_mmk BIGINT NOT NULL,
          bonus_coins BIGINT NOT NULL DEFAULT 0,
          active INTEGER NOT NULL DEFAULT 1,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS coin_orders(
          id BIGSERIAL PRIMARY KEY,
          order_code TEXT UNIQUE NOT NULL,
          player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          package_id BIGINT NOT NULL,
          coins BIGINT NOT NULL,
          bonus_coins BIGINT NOT NULL DEFAULT 0,
          total_coins BIGINT NOT NULL,
          price_mmk BIGINT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending_payment',
          payment_method TEXT,
          transaction_id TEXT,
          sender_phone TEXT,
          slip_hash TEXT,
          slip_mime TEXT,
          slip_size BIGINT,
          slip_data BYTEA,
          submitted_at BIGINT,
          reviewed_by TEXT,
          reviewed_at BIGINT,
          review_reason TEXT,
          refund_shortfall BIGINT NOT NULL DEFAULT 0,
          expires_at BIGINT NOT NULL,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS coin_orders_txn
          ON coin_orders(transaction_id) WHERE transaction_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS coin_orders_slip_hash
          ON coin_orders(slip_hash) WHERE slip_hash IS NOT NULL;
        CREATE TABLE IF NOT EXISTS anomaly_flags(
          id BIGSERIAL PRIMARY KEY,
          player_id BIGINT,
          type TEXT NOT NULL,
          severity TEXT NOT NULL DEFAULT 'medium',
          details TEXT NOT NULL DEFAULT '{}',
          resolved INTEGER NOT NULL DEFAULT 0,
          created_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS phone_models(
          id BIGSERIAL PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          brand TEXT NOT NULL,
          model TEXT NOT NULL,
          release_year BIGINT NOT NULL,
          era TEXT NOT NULL,
          value_tier TEXT NOT NULL,
          reward_override BIGINT,
          compensation_override BIGINT,
          repair_traits TEXT NOT NULL DEFAULT '[]',
          availability TEXT NOT NULL DEFAULT 'released',
          active INTEGER NOT NULL DEFAULT 1,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL);
        ALTER TABLE phone_models ADD COLUMN IF NOT EXISTS availability TEXT NOT NULL DEFAULT 'released';
        CREATE TABLE IF NOT EXISTS trade_listings(
          id BIGSERIAL PRIMARY KEY,
          seller_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          item_id BIGINT NOT NULL,
          quantity BIGINT NOT NULL,
          asking_coins BIGINT NOT NULL DEFAULT 0,
          wanted_description TEXT NOT NULL DEFAULT '',
          durability_percent BIGINT NOT NULL DEFAULT 100,
          status TEXT NOT NULL DEFAULT 'active',
          expires_at BIGINT NOT NULL,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS trades(
          id BIGSERIAL PRIMARY KEY,
          initiator_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          recipient_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'pending',
          initiator_coins BIGINT NOT NULL DEFAULT 0,
          recipient_coins BIGINT NOT NULL DEFAULT 0,
          initiator_locked INTEGER NOT NULL DEFAULT 0,
          recipient_locked INTEGER NOT NULL DEFAULT 0,
          initiator_confirmed INTEGER NOT NULL DEFAULT 0,
          recipient_confirmed INTEGER NOT NULL DEFAULT 0,
          fee_percent DOUBLE PRECISION NOT NULL DEFAULT 2,
          fee_coins BIGINT NOT NULL DEFAULT 0,
          listing_id BIGINT,
          expires_at BIGINT NOT NULL,
          completed_at BIGINT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS trade_items(
          id BIGSERIAL PRIMARY KEY,
          trade_id BIGINT NOT NULL REFERENCES trades(id) ON DELETE CASCADE,
          owner_id BIGINT NOT NULL,
          item_id BIGINT NOT NULL,
          quantity BIGINT NOT NULL,
          durability_percent BIGINT NOT NULL DEFAULT 100,
          escrowed INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS player_blocks(
          blocker_id BIGINT NOT NULL,
          blocked_id BIGINT NOT NULL,
          created_at BIGINT NOT NULL,
          PRIMARY KEY(blocker_id, blocked_id));
        CREATE TABLE IF NOT EXISTS trade_reports(
          id BIGSERIAL PRIMARY KEY,
          reporter_id BIGINT NOT NULL,
          reported_id BIGINT NOT NULL,
          trade_id BIGINT,
          listing_id BIGINT,
          reason TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          created_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions(
          token_hash TEXT PRIMARY KEY,
          player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          created_at BIGINT NOT NULL,
          expires_at BIGINT NOT NULL,
          device_hash TEXT,
          ip TEXT,
          last_seen_at BIGINT);
        ALTER TABLE coin_orders ADD COLUMN IF NOT EXISTS credited_coins BIGINT;
        ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_hash TEXT;
        ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip TEXT;
        ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at BIGINT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS game_id TEXT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS bio TEXT NOT NULL DEFAULT '';
        ALTER TABLE players ADD COLUMN IF NOT EXISTS display_name_changed_at BIGINT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS profile_photo_mime TEXT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS profile_photo_data BYTEA;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS profile_photo_updated_at BIGINT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS avatar_frame TEXT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS profile_theme TEXT NOT NULL DEFAULT 'default';
        ALTER TABLE players ADD COLUMN IF NOT EXISTS show_online INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS show_last_seen INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS last_seen_at BIGINT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS profile_name_blocked INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS profile_photo_blocked INTEGER NOT NULL DEFAULT 0;
        CREATE UNIQUE INDEX IF NOT EXISTS players_game_id ON players(game_id) WHERE game_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS player_frames(
          player_id BIGINT NOT NULL, frame_id TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'milestone', acquired_at BIGINT NOT NULL,
          PRIMARY KEY(player_id, frame_id));
        CREATE TABLE IF NOT EXISTS player_themes(
          player_id BIGINT NOT NULL, theme_id TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'milestone', acquired_at BIGINT NOT NULL,
          PRIMARY KEY(player_id, theme_id));
        ALTER TABLE players ADD COLUMN IF NOT EXISTS name_change_count INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS preset_avatar TEXT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS equipped_character TEXT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS equipped_outfit TEXT;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS account_xp BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS account_spend_total BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS account_level50_frame_claimed INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS account_level50_frame_id TEXT;
        CREATE TABLE IF NOT EXISTS player_characters(
          player_id BIGINT NOT NULL, character_id TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'free', acquired_at BIGINT NOT NULL,
          PRIMARY KEY(player_id, character_id));
        CREATE TABLE IF NOT EXISTS player_outfits(
          player_id BIGINT NOT NULL, outfit_id TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'free', acquired_at BIGINT NOT NULL,
          PRIMARY KEY(player_id, outfit_id));
        CREATE TABLE IF NOT EXISTS friend_requests(
          id BIGSERIAL PRIMARY KEY, from_id BIGINT NOT NULL, to_id BIGINT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
          UNIQUE(from_id, to_id));
        CREATE TABLE IF NOT EXISTS friendships(
          player_low BIGINT NOT NULL, player_high BIGINT NOT NULL,
          created_at BIGINT NOT NULL, PRIMARY KEY(player_low, player_high));
        CREATE TABLE IF NOT EXISTS player_reports(
          id BIGSERIAL PRIMARY KEY, reporter_id BIGINT NOT NULL,
          reported_id BIGINT NOT NULL, category TEXT NOT NULL,
          details TEXT NOT NULL DEFAULT '', context_type TEXT, context_id BIGINT,
          status TEXT NOT NULL DEFAULT 'open', reviewed_by TEXT,
          reviewed_at BIGINT, review_note TEXT, created_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS chat_conversations(
          id BIGSERIAL PRIMARY KEY, player_low BIGINT NOT NULL,
          player_high BIGINT NOT NULL, created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL, UNIQUE(player_low, player_high));
        CREATE TABLE IF NOT EXISTS chat_messages(
          id BIGSERIAL PRIMARY KEY, conversation_id BIGINT NOT NULL,
          sender_id BIGINT NOT NULL, body TEXT NOT NULL, read_at BIGINT,
          created_at BIGINT NOT NULL);
        CREATE INDEX IF NOT EXISTS chat_messages_conv
          ON chat_messages(conversation_id, id);
        CREATE TABLE IF NOT EXISTS milestone_claims(
          id BIGSERIAL PRIMARY KEY, player_id BIGINT NOT NULL,
          level INTEGER NOT NULL, reward_json TEXT NOT NULL DEFAULT '{}',
          claimed_at BIGINT NOT NULL, UNIQUE(player_id, level));
        CREATE TABLE IF NOT EXISTS custom_content(
          id TEXT PRIMARY KEY, kind TEXT NOT NULL,
          data_json TEXT NOT NULL DEFAULT '{}',
          active INTEGER NOT NULL DEFAULT 0,
          created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
          created_by TEXT);
        CREATE INDEX IF NOT EXISTS custom_content_kind_active
          ON custom_content(kind, active);
        CREATE TABLE IF NOT EXISTS app_updates(
          id BIGSERIAL PRIMARY KEY, version_code BIGINT NOT NULL,
          version_name TEXT NOT NULL,
          changelog_my TEXT NOT NULL DEFAULT '',
          apk_url TEXT NOT NULL,
          force_update INTEGER NOT NULL DEFAULT 0,
          rollout_percent INTEGER NOT NULL DEFAULT 100,
          status TEXT NOT NULL DEFAULT 'draft',
          created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
          published_at BIGINT, created_by TEXT);
        CREATE INDEX IF NOT EXISTS app_updates_status_published
          ON app_updates(status, published_at);
      `);
      const missingGameIds = await pool.query(
        "SELECT id FROM players WHERE game_id IS NULL OR game_id=''");
      for (const row of missingGameIds.rows) {
        for (let attempt = 0; attempt < 20; attempt++) {
          try {
            await pool.query('UPDATE players SET game_id=$1 WHERE id=$2',
              [newGameId(), row.id]);
            break;
          } catch (e) {
            if (!/unique|duplicate/i.test(String(e && e.message))) throw e;
          }
        }
      }
      await seedShopCatalog(this);
      await ensureNameChangeCard(this);
      await backfillAccountXp(this);
      await seedCoinPackages(this);
      await seedPhoneModels(this);
    },
    async playerByPhone(phone) {
      const r = await pool.query(`SELECT ${PLAYER_COLS} FROM players WHERE phone=$1`, [phone]);
      return norm(r.rows[0]);
    },
    async playerById(id) {
      const r = await pool.query(`SELECT ${PLAYER_COLS} FROM players WHERE id=$1`, [id]);
      return norm(r.rows[0]);
    },
    async createPlayer(name, phone, passHash, now) {
      let r = null;
      for (let attempt = 0; attempt < 20 && !r; attempt++) {
        try {
          r = await pool.query(
            `INSERT INTO players(name, phone, pass_hash, coins, gold_coins, game_id, created_at, updated_at)
             VALUES($1,$2,$3,$5,$5,$6,$4,$4) RETURNING ${PLAYER_COLS}`,
            [name, phone, passHash, now, econ().startingCoins, newGameId()]);
        } catch (e) {
          if (!/game_id/i.test(String(e && e.message) +
              String(e && e.constraint || ''))) throw e;
        }
      }
      if (!r) throw new Error('could not allocate game id');
      const player = norm(r.rows[0]);
      await this.insertCoinTransaction({
        playerId: player.id, type: 'starting_balance', amount: econ().startingCoins,
        balanceAfter: econ().startingCoins, level: null, phoneTier: null,
        reason: 'starting_balance', clientResultId: null, createdAt: now,
      });
      return player;
    },
    async updateProgress(id, p, now) {
      const r = await pool.query(
        `UPDATE players SET stars=$2, best=$3, unlocked=$4, score=$5, coins=$6,
         gold_coins=$6, locked_until=$7, second_chance_pending=$8,
         last_second_chance_day=$9, rep=$10, upgrades=$11, updated_at=$12
         WHERE id=$1 RETURNING ${PLAYER_COLS}`,
        [id, p.stars, p.best, p.unlocked, p.score, p.goldCoins, p.lockedUntil,
         p.secondChancePending ? 1 : 0, p.lastSecondChanceDay, p.rep,
         p.upgrades, now]);
      return norm(r.rows[0]);
    },
    async insertCoinTransaction(tx) {
      const r = await pool.query(
        `INSERT INTO coin_transactions(player_id, type, amount, balance_after, level,
         phone_tier, reason, client_result_id, created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [tx.playerId, tx.type, tx.amount, tx.balanceAfter, tx.level, tx.phoneTier,
         tx.reason, tx.clientResultId, tx.createdAt]);
      return Number(r.rows[0].id);
    },
    async coinTransactions(playerId, limit) {
      const r = await pool.query(
        'SELECT * FROM coin_transactions WHERE player_id=$1 ORDER BY id DESC LIMIT $2',
        [playerId, limit]);
      return r.rows.map(norm);
    },
    async levelResultByClientId(playerId, clientResultId) {
      const r = await pool.query(
        'SELECT * FROM level_results WHERE player_id=$1 AND client_result_id=$2',
        [playerId, clientResultId]);
      return norm(r.rows[0]);
    },
    async insertLevelResult(r0) {
      const r = await pool.query(
        `INSERT INTO level_results(player_id, client_result_id, level, phone_tier, outcome,
         severity, stars, score, time_sec, mistakes, coin_delta, balance_after,
         compensation_due, compensation_paid, reward_kind, utc_day, response_json, created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
         RETURNING id`,
        [r0.playerId, r0.clientResultId, r0.level, r0.phoneTier, r0.outcome, r0.severity,
         r0.stars, r0.score, r0.timeSec, r0.mistakes, r0.coinDelta, r0.balanceAfter,
         r0.compensationDue, r0.compensationPaid, r0.rewardKind, r0.utcDay,
         r0.responseJson, r0.createdAt]);
      return Number(r.rows[0].id);
    },
    async hasSuccessfulLevelResult(playerId, level) {
      const r = await pool.query(
        `SELECT id FROM level_results WHERE player_id=$1 AND level=$2
         AND outcome='success' LIMIT 1`, [playerId, level]);
      return r.rows.length > 0;
    },
    async hasPracticeBonusOnDay(playerId, level, utcDay) {
      const r = await pool.query(
        `SELECT id FROM level_results WHERE player_id=$1 AND level=$2
         AND reward_kind='practice' AND utc_day=$3 LIMIT 1`,
        [playerId, level, utcDay]);
      return r.rows.length > 0;
    },
    async setCertificate(id, ts, code) {
      await pool.query(
        `UPDATE players SET cert_issued_at=COALESCE(cert_issued_at, $2),
         cert_code=COALESCE(cert_code, $3) WHERE id=$1`, [id, ts, code]);
      return this.playerById(id);
    },
    async playerByCertCode(code) {
      const r = await pool.query(
        `SELECT ${PLAYER_COLS} FROM players WHERE cert_code=$1`, [code]);
      return norm(r.rows[0]);
    },
    // --- config / shop / inventory / announcements / admin (Postgres) ---
    async getConfig(key) {
      const r = await pool.query('SELECT value FROM config WHERE key=$1', [key]);
      return r.rows[0] ? r.rows[0].value : null;
    },
    async setConfig(key, value, now) {
      await pool.query(
        `INSERT INTO config(key, value, updated_at) VALUES($1,$2,$3)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=EXCLUDED.updated_at`,
        [key, value, now]);
    },
    async listShopItems(activeOnly) {
      const r = await pool.query(
        `SELECT * FROM shop_items ${activeOnly ? 'WHERE active=1' : ''}
         ORDER BY category, buy_price, id`);
      return r.rows.map(norm);
    },
    async shopItemById(id) {
      const r = await pool.query('SELECT * FROM shop_items WHERE id=$1', [id]);
      return norm(r.rows[0]);
    },
    async shopItemBySku(sku) {
      const r = await pool.query('SELECT * FROM shop_items WHERE sku=$1', [sku]);
      return norm(r.rows[0]);
    },
    async createShopItem(item, now) {
      const r = await pool.query(
        `INSERT INTO shop_items(sku, name, category, quality, buy_price, sell_price,
         stock, active, description, durability_max, precision, success_bonus,
         damage_risk_reduction, time_reduction, required_level, created_at, updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16)
         RETURNING *`,
        [item.sku || null, item.name, item.category, item.quality, item.buyPrice,
         item.sellPrice, item.stock, item.active === false ? 0 : 1,
         item.description || '', item.durabilityMax ?? 100, item.precision ?? 50,
         item.successBonus ?? 0, item.damageRiskReduction ?? 0,
         item.timeReduction ?? 0, item.requiredLevel ?? 1, now]);
      return norm(r.rows[0]);
    },
    async updateShopItem(id, item, now) {
      const r = await pool.query(
        `UPDATE shop_items SET name=$2, category=$3, quality=$4, buy_price=$5,
         sell_price=$6, stock=$7, active=$8, description=$9, durability_max=$10,
         precision=$11, success_bonus=$12, damage_risk_reduction=$13,
         time_reduction=$14, required_level=$15, updated_at=$16
         WHERE id=$1 RETURNING *`,
        [id, item.name, item.category, item.quality, item.buyPrice, item.sellPrice,
         item.stock, item.active ? 1 : 0, item.description || '',
         item.durabilityMax ?? 100, item.precision ?? 50, item.successBonus ?? 0,
         item.damageRiskReduction ?? 0, item.timeReduction ?? 0,
         item.requiredLevel ?? 1, now]);
      return norm(r.rows[0]);
    },
    async bulkAdjustShopPrices(category, quality, percent, now) {
      const where = [];
      const vals = [percent, now];
      if (category) { vals.push(category); where.push('category=$' + vals.length); }
      if (quality) { vals.push(quality); where.push('quality=$' + vals.length); }
      const r = await pool.query(
        `UPDATE shop_items SET
           buy_price=GREATEST(1, ROUND(buy_price * (100 + $1) / 100.0))::bigint,
           sell_price=GREATEST(1, ROUND(sell_price * (100 + $1) / 100.0))::bigint,
           updated_at=$2
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`, vals);
      return r.rowCount;
    },
    async listShopTransactions(limit) {
      const r = await pool.query(
        `SELECT t.*, s.name AS item_name, p.name AS player_name
         FROM shop_transactions t
         LEFT JOIN shop_items s ON s.id=t.item_id
         LEFT JOIN players p ON p.id=t.player_id
         ORDER BY t.id DESC LIMIT $1`, [limit]);
      return r.rows.map(norm);
    },
    async deleteShopItem(id) {
      const r = await pool.query(
        `SELECT (SELECT COUNT(*) FROM player_inventory WHERE item_id=$1 AND quantity>0) +
                (SELECT COUNT(*) FROM shop_transactions WHERE item_id=$1) AS n`, [id]);
      if (Number(r.rows[0].n) > 0) {
        await pool.query('UPDATE shop_items SET active=0 WHERE id=$1', [id]);
        return { deleted: false, deactivated: true };
      }
      await pool.query('DELETE FROM player_inventory WHERE item_id=$1', [id]);
      await pool.query('DELETE FROM shop_items WHERE id=$1', [id]);
      return { deleted: true, deactivated: false };
    },
    async setShopStock(id, stock, now) {
      await pool.query('UPDATE shop_items SET stock=$2, updated_at=$3 WHERE id=$1',
        [id, stock, now]);
    },
    async inventoryOf(playerId) {
      const r = await pool.query(
        `SELECT i.item_id, i.quantity, i.reserved_quantity, i.durability_percent, i.updated_at, s.name, s.sku,
                s.category, s.quality, s.buy_price, s.sell_price, s.active,
                s.durability_max, s.precision, s.success_bonus,
                s.damage_risk_reduction, s.time_reduction, s.required_level
         FROM player_inventory i JOIN shop_items s ON s.id=i.item_id
         WHERE i.player_id=$1 AND i.quantity>0 ORDER BY s.category, s.name`, [playerId]);
      return r.rows.map(norm);
    },
    async inventoryRow(playerId, itemId) {
      const r = await pool.query(
        'SELECT * FROM player_inventory WHERE player_id=$1 AND item_id=$2',
        [playerId, itemId]);
      return norm(r.rows[0]);
    },
    async setInventoryQty(playerId, itemId, quantity, durabilityPercent, now) {
      await pool.query(
        `INSERT INTO player_inventory(player_id, item_id, quantity, durability_percent, updated_at)
         VALUES($1,$2,$3,$4,$5) ON CONFLICT(player_id, item_id)
         DO UPDATE SET quantity=EXCLUDED.quantity,
           durability_percent=EXCLUDED.durability_percent,
           updated_at=EXCLUDED.updated_at`,
        [playerId, itemId, quantity, durabilityPercent, now]);
    },
    async shopTxByClientId(playerId, clientResultId) {
      const r = await pool.query(
        'SELECT * FROM shop_transactions WHERE player_id=$1 AND client_result_id=$2',
        [playerId, clientResultId]);
      return norm(r.rows[0]);
    },
    async insertShopTx(tx) {
      const r = await pool.query(
        `INSERT INTO shop_transactions(player_id, item_id, action, quantity, unit_price,
         total, client_result_id, response_json, created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [tx.playerId, tx.itemId, tx.action, tx.quantity, tx.unitPrice, tx.total,
         tx.clientResultId, tx.responseJson, tx.createdAt]);
      return Number(r.rows[0].id);
    },
    async shopSalesStats() {
      const r = await pool.query(
        `SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS total
         FROM shop_transactions WHERE action='buy'`);
      return { count: Number(r.rows[0].n), totalCoins: Number(r.rows[0].total) };
    },
    async listAnnouncements() {
      const r = await pool.query('SELECT * FROM announcements ORDER BY id DESC');
      return r.rows.map(norm);
    },
    async activeAnnouncement() {
      const r = await pool.query(
        'SELECT * FROM announcements WHERE active=1 ORDER BY id DESC LIMIT 1');
      return norm(r.rows[0]);
    },
    async createAnnouncement(message, active, now) {
      const r = await pool.query(
        `INSERT INTO announcements(message, active, created_at, updated_at)
         VALUES($1,$2,$3,$3) RETURNING *`, [message, active ? 1 : 0, now]);
      return norm(r.rows[0]);
    },
    async updateAnnouncement(id, message, active, now) {
      const r = await pool.query(
        `UPDATE announcements SET message=$2, active=$3, updated_at=$4
         WHERE id=$1 RETURNING *`, [id, message, active ? 1 : 0, now]);
      return norm(r.rows[0]);
    },
    async deleteAnnouncement(id) {
      await pool.query('DELETE FROM announcements WHERE id=$1', [id]);
    },
    async allPlayersAdmin() {
      const r = await pool.query(
        `SELECT id, name, phone, stars, score, gold_coins, locked_until, disabled,
                cert_issued_at, cert_code, cert_revoked, suspended, suspended_reason, trade_frozen,
                game_id, bio, avatar_frame, profile_theme, profile_photo_mime, last_seen_at,
                created_at, updated_at
         FROM players ORDER BY id`);
      return r.rows.map(norm);
    },
    async updatePlayerAdmin(id, fields, now) {
      const allowed = ['gold_coins', 'coins', 'locked_until', 'second_chance_pending',
        'disabled', 'stars', 'best', 'unlocked', 'score', 'cert_issued_at',
        'cert_code', 'cert_revoked', 'rep', 'suspended', 'suspended_reason',
        'trade_frozen'];
      const sets = [];
      const vals = [id];
      for (const [k, v] of Object.entries(fields)) {
        if (!allowed.includes(k)) continue;
        vals.push(v);
        sets.push(k + '=$' + vals.length);
      }
      if (!sets.length) return this.playerById(id);
      vals.push(now);
      sets.push('updated_at=$' + vals.length);
      await pool.query(`UPDATE players SET ${sets.join(', ')} WHERE id=$1`, vals);
      return this.playerById(id);
    },
    async createAdminSession(tokenHash, username, now, expiresAt) {
      await pool.query(
        'INSERT INTO admin_sessions(token_hash, username, created_at, expires_at) VALUES($1,$2,$3,$4)',
        [tokenHash, username, now, expiresAt]);
    },
    async adminByTokenHash(tokenHash, now) {
      const r = await pool.query(
        'SELECT * FROM admin_sessions WHERE token_hash=$1 AND expires_at>$2',
        [tokenHash, now]);
      return norm(r.rows[0]);
    },
    async deleteAdminSession(tokenHash) {
      await pool.query('DELETE FROM admin_sessions WHERE token_hash=$1', [tokenHash]);
    },
    async insertAudit(username, action, targetType, targetId, details, now) {
      await pool.query(
        `INSERT INTO admin_audit(admin_username, action, target_type, target_id, details, created_at)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [username, action, targetType || null,
          targetId == null ? null : String(targetId),
          JSON.stringify(details || {}), now]);
    },
    async listAudit(limit) {
      const r = await pool.query(
        'SELECT * FROM admin_audit ORDER BY id DESC LIMIT $1', [limit]);
      return r.rows.map(norm);
    },
    // --- coin packages / orders / anomalies (Postgres) ---
    async listCoinPackages(activeOnly) {
      const r = await pool.query(
        `SELECT * FROM coin_packages ${activeOnly ? 'WHERE active=1' : ''}
         ORDER BY sort_order, price_mmk, id`);
      return r.rows.map(norm);
    },
    async coinPackageById(id) {
      const r = await pool.query('SELECT * FROM coin_packages WHERE id=$1', [id]);
      return norm(r.rows[0]);
    },
    async createCoinPackage(pkg, now) {
      const r = await pool.query(
        `INSERT INTO coin_packages(coins, price_mmk, bonus_coins, active, sort_order,
         created_at, updated_at) VALUES($1,$2,$3,$4,$5,$6,$6) RETURNING *`,
        [pkg.coins, pkg.priceMMK, pkg.bonusCoins || 0,
         pkg.active === false ? 0 : 1, pkg.sortOrder || 0, now]);
      return norm(r.rows[0]);
    },
    async updateCoinPackage(id, pkg, now) {
      const r = await pool.query(
        `UPDATE coin_packages SET coins=$2, price_mmk=$3, bonus_coins=$4, active=$5,
         sort_order=$6, updated_at=$7 WHERE id=$1 RETURNING *`,
        [id, pkg.coins, pkg.priceMMK, pkg.bonusCoins || 0,
         pkg.active ? 1 : 0, pkg.sortOrder || 0, now]);
      return norm(r.rows[0]);
    },
    async deleteCoinPackage(id) {
      const r = await pool.query(
        'SELECT COUNT(*) AS n FROM coin_orders WHERE package_id=$1', [id]);
      if (Number(r.rows[0].n) > 0) {
        await pool.query('UPDATE coin_packages SET active=0 WHERE id=$1', [id]);
        return { deleted: false, deactivated: true };
      }
      await pool.query('DELETE FROM coin_packages WHERE id=$1', [id]);
      return { deleted: true, deactivated: false };
    },
    async createCoinOrder(order, now) {
      const r = await pool.query(
        `INSERT INTO coin_orders(order_code, player_id, package_id, coins, bonus_coins,
         total_coins, price_mmk, status, expires_at, created_at, updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,'pending_payment',$8,$9,$9) RETURNING *`,
        [order.orderCode, order.playerId, order.packageId, order.coins,
         order.bonusCoins, order.totalCoins, order.priceMMK,
         order.expiresAt, now]);
      return norm(r.rows[0]);
    },
    async coinOrderById(id) {
      const r = await pool.query('SELECT * FROM coin_orders WHERE id=$1', [id]);
      return norm(r.rows[0]);
    },
    async coinOrdersOfPlayer(playerId) {
      const r = await pool.query(
        'SELECT * FROM coin_orders WHERE player_id=$1 ORDER BY id DESC', [playerId]);
      return r.rows.map(norm);
    },
    async listCoinOrders(status) {
      const r = status
        ? await pool.query(`SELECT o.*, p.name AS player_name FROM coin_orders o
            LEFT JOIN players p ON p.id=o.player_id WHERE o.status=$1
            ORDER BY o.id DESC`, [status])
        : await pool.query(`SELECT o.*, p.name AS player_name FROM coin_orders o
            LEFT JOIN players p ON p.id=o.player_id ORDER BY o.id DESC`);
      return r.rows.map(norm);
    },
    async coinOrderByTxnOrSlip(transactionId, slipHash) {
      const r = await pool.query(
        `SELECT * FROM coin_orders WHERE
           (transaction_id IS NOT NULL AND transaction_id=$1)
           OR (slip_hash IS NOT NULL AND slip_hash=$2) LIMIT 1`,
        [transactionId, slipHash]);
      return norm(r.rows[0]);
    },
    async updateCoinOrder(id, fields, now) {
      const allowed = ['status','payment_method','transaction_id','sender_phone',
        'slip_hash','slip_mime','slip_size','slip_data','submitted_at',
        'reviewed_by','reviewed_at','review_reason','refund_shortfall','credited_coins'];
      const sets = []; const vals = [id];
      for (const [k, v] of Object.entries(fields)) {
        if (!allowed.includes(k)) continue;
        vals.push(v); sets.push(k + '=$' + vals.length);
      }
      if (!sets.length) return this.coinOrderById(id);
      vals.push(now); sets.push('updated_at=$' + vals.length);
      await pool.query(
        `UPDATE coin_orders SET ${sets.join(', ')} WHERE id=$1`, vals);
      return this.coinOrderById(id);
    },
    async insertAnomaly(playerId, type, severity, details, now) {
      const r = await pool.query(
        `INSERT INTO anomaly_flags(player_id, type, severity, details, created_at)
         VALUES($1,$2,$3,$4,$5) RETURNING id`,
        [playerId || null, type, severity || 'medium',
         JSON.stringify(details || {}), now]);
      return Number(r.rows[0].id);
    },
    async listAnomalies(limit, unresolvedOnly) {
      const r = await pool.query(
        `SELECT a.*, p.name AS player_name FROM anomaly_flags a
         LEFT JOIN players p ON p.id=a.player_id
         ${unresolvedOnly ? 'WHERE a.resolved=0' : ''}
         ORDER BY a.id DESC LIMIT $1`, [limit]);
      return r.rows.map(norm);
    },
    async resolveAnomaly(id) {
      await pool.query('UPDATE anomaly_flags SET resolved=1 WHERE id=$1', [id]);
    },
    async recentLevelResults(playerId, limit) {
      const r = await pool.query(
        'SELECT * FROM level_results WHERE player_id=$1 ORDER BY id DESC LIMIT $2',
        [playerId, limit]);
      return r.rows.map(norm);
    },
    // --- phone models (Postgres) ---
    async listPhoneModels(activeOnly) {
      const r = activeOnly
        ? await pool.query(`SELECT * FROM phone_models WHERE active=1
            ORDER BY release_year, brand, model`)
        : await pool.query(`SELECT * FROM phone_models
            ORDER BY release_year, brand, model`);
      return r.rows.map(norm);
    },
    async phoneModelById(id) {
      const r = await pool.query('SELECT * FROM phone_models WHERE id=$1', [id]);
      return norm(r.rows[0]);
    },
    async phoneModelBySlug(slug) {
      const r = await pool.query('SELECT * FROM phone_models WHERE slug=$1', [slug]);
      return norm(r.rows[0]);
    },
    async createPhoneModel(m, now) {
      const r = await pool.query(
        `INSERT INTO phone_models(slug, brand, model, release_year, era,
         value_tier, reward_override, compensation_override, repair_traits,
         availability, active, created_at, updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12) RETURNING id`,
        [m.slug, m.brand, m.model, m.releaseYear, m.era, m.valueTier,
         m.rewardOverride, m.compensationOverride,
         JSON.stringify(m.repairTraits || []),
         m.availability || 'released', m.active ? 1 : 0, now]);
      return this.phoneModelById(Number(r.rows[0].id));
    },
    async updatePhoneModel(id, fields, now) {
      const allowed = ['slug','brand','model','release_year','era','value_tier',
        'reward_override','compensation_override','repair_traits','availability','active'];
      const sets=[]; const vals=[id];
      for (const [k,v] of Object.entries(fields)) {
        if (!allowed.includes(k)) continue;
        vals.push(v); sets.push(k+'=$'+vals.length);
      }
      if (!sets.length) return this.phoneModelById(id);
      vals.push(now); sets.push('updated_at=$'+vals.length);
      await pool.query(`UPDATE phone_models SET ${sets.join(', ')} WHERE id=$1`, vals);
      return this.phoneModelById(id);
    },
    async deletePhoneModel(id) {
      await pool.query('DELETE FROM phone_models WHERE id=$1', [id]);
    },
    // --- trade (Postgres) ---
    async setReservedQty(playerId, itemId, reserved, now) {
      await pool.query(
        `UPDATE player_inventory SET reserved_quantity=$3, updated_at=$4
         WHERE player_id=$1 AND item_id=$2`, [playerId, itemId, reserved, now]);
    },
    async createListing(l, now) {
      const r = await pool.query(
        `INSERT INTO trade_listings(seller_id, item_id, quantity, asking_coins,
         wanted_description, durability_percent, status, expires_at, created_at, updated_at)
         VALUES($1,$2,$3,$4,$5,$6,'active',$7,$8,$8) RETURNING id`,
        [l.sellerId, l.itemId, l.quantity, l.askingCoins, l.wantedDescription,
         l.durabilityPercent, l.expiresAt, now]);
      return this.listingById(Number(r.rows[0].id));
    },
    async listingById(id) {
      const r = await pool.query(
        `SELECT l.*, p.name AS seller_name, s.name AS item_name, s.category,
                s.quality, s.buy_price, s.sell_price
         FROM trade_listings l
         LEFT JOIN players p ON p.id=l.seller_id
         LEFT JOIN shop_items s ON s.id=l.item_id WHERE l.id=$1`, [id]);
      return norm(r.rows[0]);
    },
    async listListings(status) {
      const r = status
        ? await pool.query(`SELECT l.*, p.name AS seller_name, s.name AS item_name,
              s.category, s.quality, s.buy_price, s.sell_price
            FROM trade_listings l
            LEFT JOIN players p ON p.id=l.seller_id
            LEFT JOIN shop_items s ON s.id=l.item_id
            WHERE l.status=$1 ORDER BY l.id DESC`, [status])
        : await pool.query(`SELECT l.*, p.name AS seller_name, s.name AS item_name,
              s.category, s.quality, s.buy_price, s.sell_price
            FROM trade_listings l
            LEFT JOIN players p ON p.id=l.seller_id
            LEFT JOIN shop_items s ON s.id=l.item_id ORDER BY l.id DESC`);
      return r.rows.map(norm);
    },
    async updateListingStatus(id, status, now) {
      await pool.query(
        'UPDATE trade_listings SET status=$2, updated_at=$3 WHERE id=$1',
        [id, status, now]);
      return this.listingById(id);
    },
    async createTrade(t, items, now) {
      const r = await pool.query(
        `INSERT INTO trades(initiator_id, recipient_id, status, initiator_coins,
         recipient_coins, fee_percent, listing_id, expires_at, created_at, updated_at)
         VALUES($1,$2,'pending',$3,$4,$5,$6,$7,$8,$8) RETURNING id`,
        [t.initiatorId, t.recipientId, t.initiatorCoins, t.recipientCoins,
         t.feePercent, t.listingId || null, t.expiresAt, now]);
      const tradeId = Number(r.rows[0].id);
      for (const item of items) {
        await pool.query(
          `INSERT INTO trade_items(trade_id, owner_id, item_id, quantity,
            durability_percent, escrowed) VALUES($1,$2,$3,$4,$5,0)`,
          [tradeId, item.ownerId, item.itemId, item.quantity,
           item.durabilityPercent]);
      }
      return this.tradeById(tradeId);
    },
    async tradeById(id) {
      const r = await pool.query('SELECT * FROM trades WHERE id=$1', [id]);
      return norm(r.rows[0]);
    },
    async tradeItems(tradeId) {
      const r = await pool.query(
        `SELECT ti.*, s.name AS item_name, s.category, s.quality
         FROM trade_items ti LEFT JOIN shop_items s ON s.id=ti.item_id
         WHERE ti.trade_id=$1 ORDER BY ti.id`, [tradeId]);
      return r.rows.map(norm);
    },
    async tradesOfPlayer(playerId) {
      const r = await pool.query(
        `SELECT * FROM trades WHERE initiator_id=$1 OR recipient_id=$1
         ORDER BY id DESC`, [playerId]);
      return r.rows.map(norm);
    },
    async listTrades(status) {
      const r = status
        ? await pool.query('SELECT * FROM trades WHERE status=$1 ORDER BY id DESC', [status])
        : await pool.query('SELECT * FROM trades ORDER BY id DESC');
      return r.rows.map(norm);
    },
    async updateTrade(id, fields, now) {
      const allowed = ['status','initiator_coins','recipient_coins',
        'initiator_locked','recipient_locked','initiator_confirmed',
        'recipient_confirmed','fee_percent','fee_coins','expires_at','completed_at'];
      const sets = []; const vals = [id];
      for (const [k, v] of Object.entries(fields)) {
        if (!allowed.includes(k)) continue;
        vals.push(v); sets.push(k + '=$' + vals.length);
      }
      if (!sets.length) return this.tradeById(id);
      vals.push(now); sets.push('updated_at=$' + vals.length);
      await pool.query(`UPDATE trades SET ${sets.join(', ')} WHERE id=$1`, vals);
      return this.tradeById(id);
    },
    async replaceTradeItems(tradeId, items) {
      await pool.query('DELETE FROM trade_items WHERE trade_id=$1', [tradeId]);
      for (const item of items) {
        await pool.query(
          `INSERT INTO trade_items(trade_id, owner_id, item_id, quantity,
            durability_percent, escrowed) VALUES($1,$2,$3,$4,$5,0)`,
          [tradeId, item.ownerId, item.itemId, item.quantity,
           item.durabilityPercent]);
      }
    },
    async setTradeItemsEscrowed(tradeId, ownerId, escrowed) {
      if (ownerId == null) {
        await pool.query('UPDATE trade_items SET escrowed=$2 WHERE trade_id=$1',
          [tradeId, escrowed ? 1 : 0]);
      } else {
        await pool.query(
          'UPDATE trade_items SET escrowed=$3 WHERE trade_id=$1 AND owner_id=$2',
          [tradeId, ownerId, escrowed ? 1 : 0]);
      }
    },
    async setBlock(blockerId, blockedId, blocked, now) {
      if (blocked) {
        await pool.query(
          `INSERT INTO player_blocks(blocker_id, blocked_id, created_at)
           VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [blockerId, blockedId, now]);
      } else {
        await pool.query(
          'DELETE FROM player_blocks WHERE blocker_id=$1 AND blocked_id=$2',
          [blockerId, blockedId]);
      }
    },
    async isBlockedEither(a, b) {
      const r = await pool.query(
        `SELECT COUNT(*) AS n FROM player_blocks
         WHERE (blocker_id=$1 AND blocked_id=$2)
            OR (blocker_id=$2 AND blocked_id=$1)`, [a, b]);
      return Number(r.rows[0].n) > 0;
    },
    async createTradeReport(r0, now) {
      const r = await pool.query(
        `INSERT INTO trade_reports(reporter_id, reported_id, trade_id, listing_id,
         reason, status, created_at) VALUES($1,$2,$3,$4,$5,'open',$6) RETURNING id`,
        [r0.reporterId, r0.reportedId, r0.tradeId || null,
         r0.listingId || null, r0.reason, now]);
      return Number(r.rows[0].id);
    },
    async listTradeReports(limit) {
      const r = await pool.query(
        `SELECT r.*, p.name AS reporter_name, q.name AS reported_name
         FROM trade_reports r
         LEFT JOIN players p ON p.id=r.reporter_id
         LEFT JOIN players q ON q.id=r.reported_id
         ORDER BY r.id DESC LIMIT $1`, [limit]);
      return r.rows.map(norm);
    },
    // Atomic trade swap in ONE Postgres transaction on a dedicated client.
    async executeTradeSwap(plan) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tr = await client.query(
          'SELECT * FROM trades WHERE id=$1 FOR UPDATE', [plan.tradeId]);
        if (!tr.rows[0] || tr.rows[0].status === 'completed') {
          await client.query('COMMIT');
          return { alreadyCompleted: true };
        }
        for (const item of plan.itemTransfers) {
          const inv = await client.query(
            `SELECT * FROM player_inventory WHERE player_id=$1 AND item_id=$2
             FOR UPDATE`, [item.fromId, item.itemId]);
          if (!inv.rows[0] || Number(inv.rows[0].quantity) < item.quantity ||
              Number(inv.rows[0].reserved_quantity) < item.quantity) {
            throw Object.assign(new Error('escrow item missing'),
              { code: 'ESCROW_MISSING' });
          }
        }
        for (const item of plan.itemTransfers) {
          const from = await client.query(
            'SELECT * FROM player_inventory WHERE player_id=$1 AND item_id=$2',
            [item.fromId, item.itemId]);
          await client.query(
            `UPDATE player_inventory SET quantity=$3, reserved_quantity=$4,
             updated_at=$5 WHERE player_id=$1 AND item_id=$2`,
            [item.fromId, item.itemId,
             Number(from.rows[0].quantity) - item.quantity,
             Number(from.rows[0].reserved_quantity) - item.quantity, plan.now]);
          const to = await client.query(
            `SELECT * FROM player_inventory WHERE player_id=$1 AND item_id=$2
             FOR UPDATE`, [item.toId, item.itemId]);
          if (to.rows[0]) {
            const newQty = Number(to.rows[0].quantity) + item.quantity;
            const newDur = Math.round(
              (Number(to.rows[0].durability_percent) * Number(to.rows[0].quantity) +
               item.durabilityPercent * item.quantity) / newQty);
            await client.query(
              `UPDATE player_inventory SET quantity=$3, durability_percent=$4,
               updated_at=$5 WHERE player_id=$1 AND item_id=$2`,
              [item.toId, item.itemId, newQty, newDur, plan.now]);
          } else {
            await client.query(
              `INSERT INTO player_inventory(player_id, item_id, quantity,
                reserved_quantity, durability_percent, updated_at)
               VALUES($1,$2,$3,0,$4,$5)`,
              [item.toId, item.itemId, item.quantity,
               item.durabilityPercent, plan.now]);
          }
        }
        const balances = {};
        for (const credit of plan.coinCredits) {
          if (!credit.amount) continue;
          const player = await client.query(
            'SELECT gold_coins FROM players WHERE id=$1 FOR UPDATE',
            [credit.playerId]);
          const balanceAfter = Number(player.rows[0].gold_coins) + credit.amount;
          balances[credit.playerId] = balanceAfter;
          await client.query(
            `UPDATE players SET gold_coins=$2, coins=$2, updated_at=$3
             WHERE id=$1`, [credit.playerId, balanceAfter, plan.now]);
          await client.query(
            `INSERT INTO coin_transactions(player_id, type, amount, balance_after,
              level, phone_tier, reason, client_result_id, created_at)
             VALUES($1,'trade_settlement',$2,$3,NULL,NULL,$4,$5,$6)`,
            [credit.playerId, credit.amount, balanceAfter, credit.reason,
             credit.clientResultId, plan.now]);
        }
        await client.query(
          `UPDATE trades SET status='completed', fee_coins=$2, completed_at=$3,
           updated_at=$3 WHERE id=$1`, [plan.tradeId, plan.feeCoins, plan.now]);
        await client.query(
          'UPDATE trade_items SET escrowed=0 WHERE trade_id=$1', [plan.tradeId]);
        await client.query('COMMIT');
        return { alreadyCompleted: false, balances };
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch {}
        throw e;
      } finally {
        client.release();
      }
    },
    async deletePlayer(id) {
      await pool.query('DELETE FROM coin_transactions WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM level_results WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM shop_transactions WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM coin_orders WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM anomaly_flags WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM trade_listings WHERE seller_id=$1', [id]);
      await pool.query('DELETE FROM player_blocks WHERE blocker_id=$1 OR blocked_id=$1', [id]);
      await pool.query('DELETE FROM player_frames WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM player_themes WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM player_characters WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM player_outfits WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM friend_requests WHERE from_id=$1 OR to_id=$1', [id]);
      await pool.query('DELETE FROM friendships WHERE player_low=$1 OR player_high=$1', [id]);
      await pool.query('DELETE FROM player_reports WHERE reporter_id=$1 OR reported_id=$1', [id]);
      await pool.query(`DELETE FROM chat_messages WHERE conversation_id IN
        (SELECT id FROM chat_conversations WHERE player_low=$1 OR player_high=$1)`, [id]);
      await pool.query('DELETE FROM chat_conversations WHERE player_low=$1 OR player_high=$1', [id]);
      await pool.query('DELETE FROM milestone_claims WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM player_inventory WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM sessions WHERE player_id=$1', [id]);
      await pool.query('DELETE FROM config WHERE key=$1', ['player_save:' + id]);
      await pool.query('DELETE FROM players WHERE id=$1', [id]);
    },
    async allPlayersForLeaderboard() {
      const r = await pool.query(
        'SELECT id, name, stars, score, disabled, updated_at, game_id, avatar_frame, profile_photo_mime FROM players');
      return r.rows.map(norm);
    },
    async createSession(tokenHash, playerId, now, expiresAt, meta) {
      await pool.query(
        `INSERT INTO sessions(token_hash, player_id, created_at, expires_at,
          device_hash, ip, last_seen_at) VALUES($1,$2,$3,$4,$5,$6,$3)`,
        [tokenHash, playerId, now, expiresAt,
         (meta && meta.deviceHash) || null, (meta && meta.ip) || null]);
      await pool.query(
        `DELETE FROM sessions WHERE player_id=$1 AND token_hash NOT IN
         (SELECT token_hash FROM sessions WHERE player_id=$1
          ORDER BY created_at DESC LIMIT $2)`, [playerId, MAX_ACTIVE_SESSIONS]);
    },
    async playerByTokenHash(tokenHash, now) {
      const r = await pool.query(
        `SELECT ${PLAYER_COLS.split(',').map((c) => 'p.' + c.trim()).join(', ')},
                s.device_hash AS session_device_hash, s.expires_at AS session_expires_at
         FROM sessions s JOIN players p ON p.id=s.player_id
         WHERE s.token_hash=$1 AND s.expires_at>$2
           AND COALESCE(p.disabled,0)=0 AND COALESCE(p.suspended,0)=0`,
        [tokenHash, now]);
      return norm(r.rows[0]);
    },
    async distinctPlayersByDevice(deviceHash) {
      if (!deviceHash) return 0;
      const r = await pool.query(
        'SELECT COUNT(DISTINCT player_id) AS n FROM sessions WHERE device_hash=$1',
        [deviceHash]);
      return Number(r.rows[0].n);
    },
    async distinctPlayersByIp(ip) {
      if (!ip) return 0;
      const r = await pool.query(
        'SELECT COUNT(DISTINCT player_id) AS n FROM sessions WHERE ip=$1', [ip]);
      return Number(r.rows[0].n);
    },
    async deleteSession(tokenHash) {
      await pool.query('DELETE FROM sessions WHERE token_hash=$1', [tokenHash]);
    },
  };
}

const store = DATABASE_URL ? createPostgresStore() : createSqliteStore();

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored).split('$');
    let salt, expected;
    if (parts.length === 3 && parts[0] === 'scrypt') {
      salt = Buffer.from(parts[1], 'hex');
      expected = Buffer.from(parts[2], 'hex');
    } else if (parts.length === 2) { // earlier local format salt:hash
      salt = parts[0];
      expected = Buffer.from(parts[1], 'hex');
    } else {
      return false;
    }
    const test = crypto.scryptSync(password, salt, expected.length);
    return test.length === expected.length && crypto.timingSafeEqual(test, expected);
  } catch {
    return false;
  }
}

// Precomputed dummy so unknown-phone logins take similar time to real ones.
const DUMMY_HASH = hashPassword(crypto.randomBytes(18).toString('hex'));

// Flexible international phone normalisation.
// Myanmar numbers normalise to local 09… form (+959… / 959… / 09… are the
// same account). Other countries keep +<country><number> form.
function normalizePhone(raw) {
  if (raw == null) return null;
  let d = String(raw).replace(/[\s\-().]/g, '');
  if (!d) return null;
  if (d.startsWith('+')) {
    const digits = d.slice(1);
    if (!/^\d{7,15}$/.test(digits)) return null;
    if (digits.startsWith('959')) d = '09' + digits.slice(3);
    else return '+' + digits;
  } else {
    if (!/^\d{7,15}$/.test(d)) return null;
    if (d.startsWith('959') && d.length >= 11) d = '09' + d.slice(3);
  }
  return /^09\d{7,10}$/.test(d) || /^\d{7,15}$/.test(d) ? d : null;
}

function tokenHashOf(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function newSession(playerId, meta) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = nowMs();
  await store.createSession(
    tokenHashOf(token), playerId, now, now + SESSION_TTL_MS, meta || {});
  return token;
}

async function playerFromReq(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!token || token.length > 200) return null;
  const player = await store.playerByTokenHash(tokenHashOf(token), nowMs());
  if (!player) return null;
  // Device binding: a session created with a deviceId only works from
  // that device. Requests without a device header stay compatible with
  // older/web clients; the game should always send X-Device-Id.
  const sentDevice = deviceHashFrom(req, null);
  if (player.session_device_hash && sentDevice &&
      sentDevice !== player.session_device_hash) {
    return null;
  }
  // Sliding session renewal: keep at least 30 days of login validity.
  const atMs = nowMs();
  if (player.session_expires_at &&
      Number(player.session_expires_at) - atMs < SESSION_RENEW_BELOW_MS) {
    const newExpiry = atMs + SESSION_TTL_MS;
    try {
      await store.sqlRun(
        'UPDATE sessions SET expires_at=?, last_seen_at=? WHERE token_hash=?',
        [newExpiry, atMs, tokenHashOf(token)]);
      player.session_expires_at = newExpiry;
    } catch { /* renewal is best-effort; the token is still valid */ }
  }
  // Presence (online/last-seen), throttled to one write per minute.
  if (!player.last_seen_at || atMs - Number(player.last_seen_at) > 60000) {
    player.last_seen_at = atMs;
    try {
      await store.sqlRun('UPDATE players SET last_seen_at=? WHERE id=?',
        [atMs, player.id]);
    } catch { /* presence is best-effort */ }
  }
  return player;
}

// Many-accounts-same-device/IP anomaly check after register/login.
async function checkAccountSharing(player, meta, context) {
  if (meta && meta.deviceHash) {
    const n = await store.distinctPlayersByDevice(meta.deviceHash);
    if (n >= 3) {
      await flagAnomaly(player.id, 'many_accounts_same_device', 'medium',
        { context, distinctAccounts: n });
    }
  }
  if (meta && meta.ip) {
    const n = await store.distinctPlayersByIp(meta.ip);
    if (n >= 5) {
      await flagAnomaly(player.id, 'many_accounts_same_ip', 'low',
        { context, distinctAccounts: n });
    }
  }
}

// ---------------------------------------------------------------------------
// Progress validation
// Star keys are 0-based level indexes: "0" = level 1 … "99" = level 100
// (the format the game already sends). Levels unlock strictly in sequence:
// stars beyond the first uncompleted level are dropped, never stored.
// ---------------------------------------------------------------------------

class ValidationError extends Error {}

function parseJsonObject(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

function boundedInt(value, lo, hi, field) {
  if (value === undefined || value === null) return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < lo || n > hi) {
    throw new ValidationError(field + ' must be an integer between ' + lo + ' and ' + hi);
  }
  return n;
}

// Validate incoming stars/results; returns { stars: {idx:0..3}, best: {...} }.
function validateIncomingProgress(body) {
  const stars = {};
  const best = {};

  const rawStars = body.stars === undefined ? {} : body.stars;
  if (!rawStars || typeof rawStars !== 'object' || Array.isArray(rawStars)) {
    throw new ValidationError('stars must be an object');
  }
  for (const [key, value] of Object.entries(rawStars)) {
    const idx = Number(key);
    if (!Number.isInteger(idx) || idx < 0 || idx >= TOTAL_LEVELS || String(idx) !== key) {
      throw new ValidationError('stars level key out of range: ' + key);
    }
    stars[idx] = boundedInt(value, 0, 3, 'stars[' + key + ']');
  }

  // Optional per-level results: { "0": { stars, score, timeSec, mistakes } }
  const rawResults = body.results === undefined ? {} : body.results;
  if (!rawResults || typeof rawResults !== 'object' || Array.isArray(rawResults)) {
    throw new ValidationError('results must be an object');
  }
  for (const [key, value] of Object.entries(rawResults)) {
    const idx = Number(key);
    if (!Number.isInteger(idx) || idx < 0 || idx >= TOTAL_LEVELS || String(idx) !== key) {
      throw new ValidationError('results level key out of range: ' + key);
    }
    if (!value || typeof value !== 'object') {
      throw new ValidationError('results[' + key + '] must be an object');
    }
    const entry = {};
    const s = boundedInt(value.stars, 0, 3, 'results[' + key + '].stars');
    const score = boundedInt(value.score, 0, 1000000, 'results[' + key + '].score');
    const timeSec = boundedInt(value.timeSec, 0, 86400, 'results[' + key + '].timeSec');
    const mistakes = boundedInt(value.mistakes, 0, 10000, 'results[' + key + '].mistakes');
    if (s !== undefined) { entry.stars = s; stars[idx] = Math.max(stars[idx] || 0, s); }
    if (score !== undefined) entry.score = score;
    if (timeSec !== undefined) entry.timeSec = timeSec;
    if (mistakes !== undefined) entry.mistakes = mistakes;
    if (Object.keys(entry).length) best[idx] = entry;
  }

  return { stars, best };
}

// Merge stored + incoming keeping the best of everything, then enforce
// sequential unlocking: only the contiguous completed prefix counts.
// trusted=true only for the server's own level-result merge. Client
// progress sync (trusted=false) can never create/raise stars, score, best
// records or upgrades — online progress is earned only via level-result,
// so a MOD client cannot fabricate completions, coins or certificates.
function mergeProgress(player, body, trusted) {
  const incoming = validateIncomingProgress(body);

  const stars = {};
  const storedStars = parseJsonObject(player.stars);
  for (let i = 0; i < TOTAL_LEVELS; i++) {
    const v = Math.max(0, Math.min(3, parseInt(storedStars[i], 10) || 0));
    if (v > 0) stars[i] = v;
  }
  const droppedLevels = [];
  if (trusted) {
    for (const [k, v] of Object.entries(incoming.stars)) {
      if (v > 0) stars[k] = Math.max(stars[k] || 0, v);
    }
  } else {
    for (const [k, v] of Object.entries(incoming.stars)) {
      if (v > (stars[k] || 0)) droppedLevels.push(Number(k) + 1);
    }
  }

  // Sequential gate: drop anything past the first uncompleted level.
  let prefix = 0;
  while (prefix < TOTAL_LEVELS && stars[prefix] > 0) prefix++;
  for (let i = prefix + 1; i < TOTAL_LEVELS; i++) {
    if (stars[i]) { if (!droppedLevels.includes(i + 1)) droppedLevels.push(i + 1); delete stars[i]; }
  }
  // Note: stars[prefix] is empty by definition, so nothing to keep there.
  const completed = prefix;
  const unlocked = Math.min(TOTAL_LEVELS, completed + 1);
  const totalStars = Object.values(stars).reduce((a, b) => a + b, 0);

  // Best per-level score/time/mistakes, only for sequentially valid levels.
  const best = {};
  const storedBest = parseJsonObject(player.best);
  for (const src of (trusted ? [storedBest, incoming.best] : [storedBest])) {
    for (const [k, v] of Object.entries(src)) {
      const idx = Number(k);
      if (!Number.isInteger(idx) || idx < 0 || idx >= completed || !v || typeof v !== 'object') {
        continue;
      }
      const cur = best[idx] || {};
      const next = { ...cur };
      if (Number.isInteger(v.score)) next.score = Math.max(cur.score || 0, Math.min(1000000, v.score));
      if (Number.isInteger(v.timeSec) && v.timeSec > 0) {
        next.timeSec = cur.timeSec ? Math.min(cur.timeSec, v.timeSec) : v.timeSec;
      }
      if (Number.isInteger(v.mistakes)) {
        next.mistakes = cur.mistakes === undefined ? v.mistakes : Math.min(cur.mistakes, v.mistakes);
      }
      if (stars[idx]) next.stars = stars[idx];
      best[idx] = next;
    }
  }

  boundedInt(body.score, 0, 10000000, 'score');
  const score = trusted
    ? Math.max(player.score || 0, body.score || 0)
    : (player.score || 0);
  // Gold Coins and reputation are server-enforced: client-sent coins /
  // goldCoins / rep values are validated for shape (old clients keep
  // working) but never applied as a balance. Only /api/level-result and
  // the Second Chance rule change the balance, with a transaction record.
  boundedInt(body.coins, 0, 100000000, 'coins');
  boundedInt(body.goldCoins, 0, 100000000, 'goldCoins');
  const coins = goldCoinsOf(player);
  boundedInt(body.rep, 1, 9, 'rep');
  boundedInt(body.reputation, 1, 9, 'reputation');
  const rep = reputationOf(player);
  // body.unlocked is advisory only; the server derives it from completions.
  boundedInt(body.unlocked, 1, TOTAL_LEVELS, 'unlocked');
  boundedInt(body.timeSec, 0, 86400 * TOTAL_LEVELS, 'timeSec');
  boundedInt(body.mistakes, 0, 1000000, 'mistakes');

  const storedUp = parseJsonObject(player.upgrades);
  const inUp = trusted && body.upgrades && typeof body.upgrades === 'object'
    ? body.upgrades : {};
  const upgrades = {
    lamp: !!storedUp.lamp || !!inUp.lamp,
    driver: !!storedUp.driver || !!inUp.driver,
    hintkit: !!storedUp.hintkit || !!inUp.hintkit,
  };

  return {
    stars, best, unlocked, score, coins, rep, upgrades,
    totalStars: Math.min(MAX_TOTAL_STARS, totalStars),
    completed, droppedLevels,
  };
}

function progressOf(player) {
  const stars = {};
  const stored = parseJsonObject(player.stars);
  let prefix = 0;
  for (let i = 0; i < TOTAL_LEVELS; i++) {
    const v = Math.max(0, Math.min(3, parseInt(stored[i], 10) || 0));
    if (v > 0 && i === prefix) { stars[i] = v; prefix++; }
    else if (v > 0 && i < prefix) stars[i] = v;
  }
  const totalStars = Object.values(stars).reduce((a, b) => a + b, 0);
  const storedUp = parseJsonObject(player.upgrades);
  return {
    stars,
    best: parseJsonObject(player.best),
    unlocked: Math.min(TOTAL_LEVELS, prefix + 1),
    score: player.score || 0,
    // Legacy field for old clients; mirrors the server Gold Coin balance.
    coins: goldCoinsOf(player),
    goldCoins: goldCoinsOf(player),
    rep: reputationOf(player),
    reputation: reputationOf(player),
    upgrades: { lamp: !!storedUp.lamp, driver: !!storedUp.driver, hintkit: !!storedUp.hintkit },
    totalStars: Math.min(MAX_TOTAL_STARS, totalStars),
    completed: prefix,
  };
}

function publicPlayer(p) {
  return { id: p.id, name: p.name, phone: p.phone, gameId: p.game_id || null };
}

// ---------------------------------------------------------------------------
// Gold Coin economy helpers
// ---------------------------------------------------------------------------

function goldCoinsOf(player) {
  const v = Number(player && player.gold_coins);
  return Number.isFinite(v) ? Math.max(0, Math.floor(v)) : STARTING_GOLD_COINS;
}

function reputationOf(player) {
  return Math.max(1, Math.min(9, Number(player && player.rep) || 5));
}

function lockedUntilMsOf(player) {
  const v = Number(player && player.locked_until);
  return Number.isFinite(v) && v > 0 ? v : null;
}

function isLocked(player, atMs) {
  const until = lockedUntilMsOf(player);
  return until != null && until > atMs;
}

// Account/economy fields every authenticated response carries so the game
// UI can show the balance, the lock countdown and Tutorial-Only mode.
function accountFields(player, atMs) {
  const until = lockedUntilMsOf(player);
  const locked = until != null && until > atMs;
  return {
    goldCoins: goldCoinsOf(player),
    lockedUntil: locked ? new Date(until).toISOString() : null,
    lockedUntilMs: locked ? until : null,
    lockRemainingSec: locked ? Math.ceil((until - atMs) / 1000) : 0,
    tutorialOnly: locked,
    reputation: reputationOf(player),
  };
}

function lockedResponse(res, player, atMs) {
  return res.status(423).json({
    ok: false,
    code: 'ACCOUNT_LOCKED',
    error: 'အကောင့် ၁ နာရီ ပိတ်ထားပါသည်။ ' +
      'ထိုအချိန်အတွင်း Tutorial / Setting / Knowledge Mode ဖြင့်သာ ' +
      'လေ့လာလေ့ကျင့်နိုင်ပါသည်။ Level / Shop / Multiplayer / Trade ' +
      'Mode များ ပိတ်ထားပါသည်။',
    penaltyLocked: true,
    lockReason: 'penalty_lock',
    ...accountFields(player, atMs),
  });
}

// Per-player serialisation for economy mutations (balance, lock, Second
// Chance, idempotent results). The server runs as a single instance; the
// DB unique index on (player_id, client_result_id) is the backstop.
const playerLocks = new Map();
function withPlayerLock(playerId, fn) {
  const key = String(playerId);
  const prev = playerLocks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  playerLocks.set(key, run.catch(() => {}));
  return run;
}

// Build the store.updateProgress payload from a player row plus overrides.
function playerStatePayload(player, overrides) {
  const prog = progressOf(player);
  return {
    stars: JSON.stringify(prog.stars),
    best: JSON.stringify(prog.best),
    unlocked: prog.unlocked,
    score: prog.score,
    goldCoins: goldCoinsOf(player),
    lockedUntil: lockedUntilMsOf(player),
    secondChancePending: !!(player && Number(player.second_chance_pending)),
    lastSecondChanceDay: (player && player.last_second_chance_day) || null,
    rep: reputationOf(player),
    upgrades: JSON.stringify(prog.upgrades),
    ...(overrides || {}),
  };
}

// Second Chance comeback: when a lock has expired, the first authenticated
// GET /api/me or POST /api/level-result afterwards grants +200 coins, at
// most once per UTC day. Refreshing cannot repeat it: granting (or finding
// today's grant already used) clears the pending flag and the lock.
// Returns { player, granted } with the freshest row.
async function maybeGrantSecondChance(player, atMs) {
  const until = lockedUntilMsOf(player);
  const pending = !!(player && Number(player.second_chance_pending));
  if (!pending || until == null || until > atMs) return { player, granted: 0 };
  const today = utcDayOf(atMs);
  const alreadyToday = player.last_second_chance_day === today;
  const granted = alreadyToday ? 0 : SECOND_CHANCE_COINS;
  const balanceAfter = goldCoinsOf(player) + granted;
  const fresh = await store.updateProgress(player.id, playerStatePayload(player, {
    goldCoins: balanceAfter,
    lockedUntil: null,
    secondChancePending: false,
    lastSecondChanceDay: alreadyToday ? player.last_second_chance_day : today,
  }), atMs);
  if (granted > 0) {
    await store.insertCoinTransaction({
      playerId: player.id, type: 'second_chance', amount: granted,
      balanceAfter, level: null, phoneTier: null,
      reason: 'second_chance_after_lock', clientResultId: null, createdAt: atMs,
    });
  }
  return { player: fresh, granted };
}

function publicCoinTransaction(tx) {
  return {
    id: Number(tx.id),
    type: tx.type,
    amount: Number(tx.amount),
    balanceAfter: Number(tx.balance_after),
    level: tx.level == null ? null : Number(tx.level),
    phoneTier: tx.phone_tier || null,
    reason: tx.reason,
    clientResultId: tx.client_result_id || null,
    createdAt: new Date(Number(tx.created_at)).toISOString(),
  };
}

function economyManifest() {
  const cfg = econ();
  return {
    currency: 'Gold Coins',
    startingBalance: cfg.startingCoins,
    lockMinutes: cfg.lockMinutes,
    tutorialOnlyWhenLocked: true,
    exactZeroByFullPaymentLocks: false,
    partialCompensationRate: PARTIAL_COMPENSATION_RATE,
    severityMultipliers: { ...SEVERITY_MULTIPLIERS },
    replayPracticeBonusRate: REPLAY_PRACTICE_BONUS_RATE,
    replayPracticeBonusOncePerUtcDayPerLevel: true,
    secondChance: {
      amount: SECOND_CHANCE_COINS,
      afterLockExpiry: true,
      oncePerUtcDay: true,
      grantedOn: ['GET /api/me', 'POST /api/level-result'],
    },
    tiers: Object.fromEntries(Object.keys(PHONE_TIERS).map((id) => [id, {
      ...PHONE_TIER_CATALOG[id],
      reward: tierAmounts(id).reward,
      compensation: tierAmounts(id).compensation,
    }])),
  };
}

// Validate/normalise an economy config object (admin edit or DB load).
// Missing fields fall back to the current/default values.
function normalizeEconomyConfig(raw, base) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fallback = base || {
    startingCoins: STARTING_GOLD_COINS, lockMinutes: LOCK_MINUTES,
    tiers: JSON.parse(JSON.stringify(PHONE_TIERS)),
  };
  const cfg = {
    startingCoins: boundedInt(src.startingCoins, 0, 100000, 'startingCoins'),
    lockMinutes: boundedInt(src.lockMinutes, 1, 1440, 'lockMinutes'),
    tiers: {},
  };
  if (cfg.startingCoins === undefined) cfg.startingCoins = fallback.startingCoins;
  if (cfg.lockMinutes === undefined) cfg.lockMinutes = fallback.lockMinutes;
  const srcTiers = src.tiers && typeof src.tiers === 'object' ? src.tiers : {};
  for (const id of Object.keys(PHONE_TIERS)) {
    const t = srcTiers[id] && typeof srcTiers[id] === 'object' ? srcTiers[id] : {};
    const reward = boundedInt(t.reward, 0, 1000000, 'tiers.' + id + '.reward');
    const compensation = boundedInt(
      t.compensation, 0, 1000000, 'tiers.' + id + '.compensation');
    cfg.tiers[id] = {
      reward: reward === undefined ? fallback.tiers[id].reward : reward,
      compensation: compensation === undefined
        ? fallback.tiers[id].compensation : compensation,
    };
  }
  return cfg;
}

async function loadEconomyConfig() {
  try {
    const raw = await store.getConfig('economy');
    if (raw) economyConfig = normalizeEconomyConfig(JSON.parse(raw));
  } catch (e) {
    console.error('economy config load failed, using defaults:', e && e.message);
  }
  return economyConfig;
}

async function loadServerSettings() {
  try {
    const raw = await store.getConfig('server_settings');
    if (raw) serverSettings = normalizeServerSettings(JSON.parse(raw));
  } catch (e) {
    console.error('server settings load failed, using defaults:', e && e.message);
  }
  return serverSettings;
}

function publicShopItem(item) {
  return {
    id: Number(item.id),
    sku: item.sku || null,
    name: item.name,
    category: item.category,
    quality: item.quality,
    buyPrice: Number(item.buy_price),
    sellPrice: Number(item.sell_price),
    stock: Number(item.stock),
    active: !!Number(item.active),
    description: item.description || '',
    durabilityMax: Number(item.durability_max ?? 100),
    precision: Number(item.precision ?? 50),
    successBonus: Number(item.success_bonus ?? 0),
    damageRiskReduction: Number(item.damage_risk_reduction ?? 0),
    timeReduction: Number(item.time_reduction ?? 0),
    requiredLevel: Number(item.required_level ?? 1),
  };
}

function publicInventoryRow(row) {
  const durabilityPercent = Number(row.durability_percent ?? 100);
  return {
    itemId: Number(row.item_id),
    sku: row.sku || null,
    name: row.name,
    category: row.category,
    quality: row.quality,
    buyPrice: Number(row.buy_price),
    sellPrice: Number(row.sell_price),
    // Actual sell-back value right now, scaled by remaining durability
    // (broken items still fetch 10% scrap value).
    currentSellPrice: Math.max(1, Math.round(
      Number(row.sell_price) * Math.max(0.1, durabilityPercent / 100))),
    active: !!Number(row.active),
    quantity: Number(row.quantity),
    reservedQuantity: Number(row.reserved_quantity || 0),
    availableQuantity: Math.max(0,
      Number(row.quantity) - Number(row.reserved_quantity || 0)),
    durabilityPercent,
    broken: durabilityPercent <= 0,
    durabilityMax: Number(row.durability_max ?? 100),
    precision: Number(row.precision ?? 50),
    successBonus: Number(row.success_bonus ?? 0),
    damageRiskReduction: Number(row.damage_risk_reduction ?? 0),
    timeReduction: Number(row.time_reduction ?? 0),
    requiredLevel: Number(row.required_level ?? 1),
  };
}

// Seed/migrate the shop catalog. Runs once per catalog version: inserts
// missing seed variants (admin edits to existing items are kept) and
// deactivates the first small catalog's SKUs.
async function seedShopCatalog(storeRef) {
  const version = await storeRef.getConfig('shop_catalog_version');
  if (version === SHOP_CATALOG_VERSION) return;
  const now = nowMs();
  for (const item of SHOP_SEED_ITEMS) {
    if (!(await storeRef.shopItemBySku(item.sku))) {
      await storeRef.createShopItem(item, now);
    }
  }
  for (const sku of SHOP_OLD_SEED_SKUS) {
    const old = await storeRef.shopItemBySku(sku);
    if (old && Number(old.active)) {
      await storeRef.updateShopItem(old.id, {
        ...publicShopItem(old), active: false,
      }, now);
    }
  }
  await storeRef.setConfig('shop_catalog_version', SHOP_CATALOG_VERSION, now);
  await storeRef.setConfig('shop_seeded', '1', now);
}

// Idempotently ensure the Name Change Card exists at its fixed price on
// every startup (seedShopCatalog only runs on catalog-version change).
async function ensureNameChangeCard(storeRef) {
  const now = nowMs();
  const existing = await storeRef.shopItemBySku(NAME_CHANGE_CARD_ITEM.sku);
  if (!existing) {
    await storeRef.createShopItem({ ...NAME_CHANGE_CARD_ITEM }, now);
    return;
  }
  if (Number(existing.buy_price) !== NAME_CHANGE_CARD_ITEM.buyPrice ||
      Number(existing.sell_price) !== NAME_CHANGE_CARD_ITEM.sellPrice ||
      !Number(existing.active) ||
      Number(existing.stock) < 999999 ||
      Number(existing.required_level ?? 1) !== 1 ||
      existing.category !== NAME_CHANGE_CARD_ITEM.category ||
      existing.quality !== NAME_CHANGE_CARD_ITEM.quality ||
      existing.name !== NAME_CHANGE_CARD_ITEM.name) {
    await storeRef.updateShopItem(existing.id,
      { ...NAME_CHANGE_CARD_ITEM }, now);
  }
}

// One-time retroactive Account XP backfill from coin-transaction
// history (shop buys incl. Name Change Card, character/outfit buys).
// Guarded by a config flag and by only touching players whose spend/XP
// are still zero, so it can never double-count or overwrite live XP.
// Afterwards, any player already at Account Level 50+ receives the
// one-time random frame reward.
async function backfillAccountXp(storeRef) {
  if (await storeRef.getConfig('account_xp_backfill_v1')) return;
  const now = nowMs();
  const rows = await storeRef.sqlAll(
    `SELECT player_id, COALESCE(SUM(-amount),0) AS spend
     FROM coin_transactions
     WHERE amount<0 AND type IN
       ('shop_buy','character_purchase','outfit_purchase')
     GROUP BY player_id`, []);
  for (const row of rows) {
    const spend = Math.max(0, Math.floor(Number(row.spend) || 0));
    if (!spend) continue;
    await storeRef.sqlRun(
      `UPDATE players SET account_spend_total=?, account_xp=?,
       updated_at=? WHERE id=?
         AND COALESCE(account_spend_total,0)=0
         AND COALESCE(account_xp,0)=0`,
      [spend, Math.floor(spend / socialModule.ACCOUNT_XP_COINS_PER_XP),
        now, row.player_id]);
  }
  await storeRef.setConfig('account_xp_backfill_v1', '1', now);
  const eligible = await storeRef.sqlAll(
    `SELECT id FROM players WHERE account_xp>=?
       AND COALESCE(account_level50_frame_claimed,0)=0`,
    [socialModule.ACCOUNT_LEVEL50_XP]);
  for (const row of eligible) {
    await storeRef.sqlTransaction((tx) =>
      socialModule.maybeGrantAccountLevel50FrameTx(tx, row.id, now));
  }
}

// Wear from one use, in durability percent. Higher durabilityMax wears
// slower: basic tool (80) -7%, master (180) -3%, consumable (20) -25%.
function wearPercentFor(item) {
  const max = Number(item.durability_max ?? 100) || 100;
  return Math.max(1, Math.ceil(500 / max));
}

const CONSUMED_ON_USE_CATEGORIES = ['spare_parts', 'consumables'];

async function seedPhoneModels(storeRef) {
  const now = nowMs();
  for (const [brand, model, year, tier, availability, traits] of PHONE_MODEL_SEED) {
    const slug = phoneSlug(brand, model);
    const existingModel = await storeRef.phoneModelBySlug(slug);
    if (existingModel) {
      if (traits) {
        let cur = [];
        try { cur = JSON.parse(existingModel.repair_traits || '[]'); } catch { cur = []; }
        if (!traits.every((t) => cur.includes(t))) {
          await storeRef.updatePhoneModel(existingModel.id,
            { repair_traits: JSON.stringify(traits) }, now);
        }
      }
      continue; // preserve admin edits
    }
    await storeRef.createPhoneModel({
      slug, brand, model, releaseYear: year, era: phoneEraOf(year),
      valueTier: tier, rewardOverride: null, compensationOverride: null,
      repairTraits: traits || defaultRepairTraits(brand, tier),
      availability: availability || (year >= 2026 ? 'announced' : 'released'),
      active: true,
    }, now);
  }
}

async function seedCoinPackages(storeRef) {
  if (await storeRef.getConfig('coin_packages_seeded')) return;
  const now = nowMs();
  let i = 0;
  for (const pkg of COIN_PACKAGE_SEED) {
    await storeRef.createCoinPackage({ ...pkg, active: true, sortOrder: i++ }, now);
  }
  await storeRef.setConfig('coin_packages_seeded', '1', now);
}

function publicCoinPackage(pkg) {
  return {
    id: Number(pkg.id),
    coins: Number(pkg.coins),
    bonusCoins: Number(pkg.bonus_coins || 0),
    totalCoins: Number(pkg.coins) + Number(pkg.bonus_coins || 0),
    priceMMK: Number(pkg.price_mmk),
    active: !!Number(pkg.active),
    sortOrder: Number(pkg.sort_order || 0),
  };
}

// Payment accounts live in the DB config table (edited only in Admin) with
// optional env fallback. Never hardcoded, never sent to unauthenticated
// users or in package lists — only to a player who created a coin order.
async function paymentAccounts() {
  let stored = {};
  try {
    const raw = await store.getConfig('payment_accounts');
    if (raw) stored = JSON.parse(raw) || {};
  } catch { stored = {}; }
  const pick = (key, numEnv, nameEnv) => {
    const s = stored[key] && typeof stored[key] === 'object' ? stored[key] : {};
    return {
      number: String(s.number || process.env[numEnv] || '').trim(),
      name: String(s.name || process.env[nameEnv] || '').trim(),
    };
  };
  return {
    wavepay: pick('wavepay', 'PAYMENT_WAVEPAY_NUMBER', 'PAYMENT_WAVEPAY_NAME'),
    kbzpay: pick('kbzpay', 'PAYMENT_KBZPAY_NUMBER', 'PAYMENT_KBZPAY_NAME'),
  };
}
function paymentConfigured(accounts) {
  return !!(accounts.wavepay.number || accounts.kbzpay.number);
}

function publicCoinOrder(order, atMs, includePayment) {
  let status = order.status;
  if ((status === 'pending_payment') && Number(order.expires_at) <= atMs) {
    status = 'expired';
  }
  const out = {
    id: Number(order.id),
    orderCode: order.order_code,
    packageId: Number(order.package_id),
    coins: Number(order.coins),
    bonusCoins: Number(order.bonus_coins || 0),
    totalCoins: Number(order.total_coins),
    priceMMK: Number(order.price_mmk),
    amountMMK: Number(order.price_mmk),
    status,
    paymentMethod: order.payment_method || null,
    transactionId: order.transaction_id || null,
    senderPhone: order.sender_phone || null,
    hasSlip: !!order.slip_hash,
    submittedAt: order.submitted_at
      ? new Date(Number(order.submitted_at)).toISOString() : null,
    reviewedAt: order.reviewed_at
      ? new Date(Number(order.reviewed_at)).toISOString() : null,
    reviewReason: order.review_reason || null,
    refundShortfall: Number(order.refund_shortfall || 0),
    creditedCoins: order.credited_coins == null
      ? null : Number(order.credited_coins),
    notification: status === 'approved'
      ? 'Gold Coin ' + Number(order.credited_coins ?? order.total_coins) +
        ' ထည့်ပေးပြီးပါပြီ။ (Order ' + order.order_code + ')'
      : status === 'rejected'
        ? 'Coin အော်ဒါ ပယ်ချခံရပါသည်။' +
          (order.review_reason ? ' အကြောင်းရင်း: ' + order.review_reason : '')
        : status === 'refunded'
          ? 'Coin အော်ဒါ ပြန်နှုတ်ထားပါသည်။' +
            (order.review_reason ? ' အကြောင်းရင်း: ' + order.review_reason : '')
          : null,
    expiresAt: new Date(Number(order.expires_at)).toISOString(),
    createdAt: new Date(Number(order.created_at)).toISOString(),
  };
  if (order.player_name) out.playerName = order.player_name;
  if (order.player_id) out.playerId = Number(order.player_id);
  if (includePayment) out.paymentAccounts = includePayment;
  return out;
}

// Magic-byte image sniffing for payment slips (PNG/JPEG/WebP only).
function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function flagAnomaly(playerId, type, severity, details) {
  try {
    await store.insertAnomaly(playerId, type, severity, details || {}, nowMs());
  } catch (e) {
    console.error('anomaly flag failed:', e && e.message);
  }
}

// Device identity: client sends a stable random deviceId (body or
// X-Device-Id header); only its SHA-256 hash is stored/bound to sessions.
function deviceHashFrom(req, body) {
  const raw = (body && body.deviceId) || req.headers['x-device-id'] || '';
  const s = String(raw).trim().slice(0, 200);
  return s ? tokenHashOf('device:' + s) : null;
}
function clientIp(req) {
  return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}
// Root/debug/emulator/integrity signals from the Android client. Recorded
// for risk scoring only — never a sole ban reason.
async function recordRiskSignals(playerId, body, context) {
  const sig = body && body.deviceSignals;
  if (!sig || typeof sig !== 'object') return;
  const flags = [];
  if (sig.rooted) flags.push('rooted');
  if (sig.debug) flags.push('debug');
  if (sig.emulator) flags.push('emulator');
  if (sig.integrityFailed) flags.push('integrity_failed');
  if (flags.length) {
    await flagAnomaly(playerId, 'device_risk_signals', 'low',
      { context, signals: flags });
  }
}

function maskPhone(phone) {
  const s = String(phone || '');
  if (s.length <= 5) return '***';
  return s.slice(0, 3) + '***' + s.slice(-2);
}

// ---------------------------------------------------------------------------
// Admin (owner) auth. Credentials come only from ADMIN_USERNAME /
// ADMIN_PASSWORD environment variables — never hardcoded. If either is
// missing, admin login is disabled. Admin session tokens are random and
// only their SHA-256 hash is stored (12-hour expiry), in a separate table
// so player tokens can never access /api/admin/*.
// ---------------------------------------------------------------------------
const ADMIN_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days: owner stays logged in on his phone
const ADMIN_MAX_FAILURES = 5;
const ADMIN_LOCKOUT_MS = 15 * 60 * 1000;
const adminFailures = new Map(); // ip|username -> { count, lockedUntil }

function adminConfigured() {
  return !!(process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD);
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

async function adminFromReq(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!token || token.length > 200) return null;
  return store.adminByTokenHash(tokenHashOf(token), nowMs());
}

async function requireAdmin(req, res) {
  const admin = await adminFromReq(req);
  if (!admin) {
    res.status(401).json({ ok: false, error: 'Admin ဝင်ရောက်ထားခြင်း မရှိပါ။' });
    return null;
  }
  return admin;
}

async function audit(admin, action, targetType, targetId, details) {
  await store.insertAudit(
    admin && admin.username ? admin.username : String(admin || 'admin'),
    action, targetType, targetId, details || {}, nowMs());
}

function publicAnnouncement(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    message: row.message,
    active: !!Number(row.active),
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// HTTP app
// ---------------------------------------------------------------------------

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // The game is a single-page export with inline script/style; keep the CSP
  // as tight as that allows. API calls are same-origin (APK WebView loads
  // this server), so connect-src 'self' is enough.
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; " +
    "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
    "media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; " +
    "object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  // CORS: same-origin by default. Only origins explicitly listed in
  // ALLOWED_ORIGINS (comma separated) are reflected; never a wildcard,
  // because requests carry bearer tokens.
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Device-Id');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

try { app.use(require('compression')()); } catch { /* optional */ }
// Payment-slip submission carries a base64 image (max 2MB decoded), so
// that one route gets a larger JSON limit; everything else stays 64kb.
app.use('/api/coin-orders', express.json({ limit: '3mb' }));
// Profile photo upload carries a base64 image (max 1MB decoded).
app.use('/api/profile/photo', express.json({ limit: '2mb' }));
app.use(express.json({ limit: '64kb' }));

// Basic per-IP rate limiting.
function makeRateLimit(maxPerMinute, message) {
  const hits = new Map();
  return (req, res, next) => {
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    const now = nowMs();
    const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
    arr.push(now);
    hits.set(ip, arr);
    if (hits.size > 10000) hits.clear();
    if (arr.length > maxPerMinute) return res.status(429).json({ error: message });
    next();
  };
}
app.use('/api/', makeRateLimit(300, 'ခဏစောင့်ပြီး ထပ်ကြိုးစားပါ။'));

// Maintenance mode + multiplayer toggle (Admin-controlled). Admin APIs and
// health checks always stay reachable so the owner can turn it back off.
app.use('/api/', (req, res, next) => {
  const p = req.path || '';
  if (p.startsWith('/admin') || p === '/health' || p.startsWith('/resources')) return next();
  if (serverSettings.maintenanceMode) {
    return res.status(503).json({
      ok: false, code: 'MAINTENANCE_MODE',
      error: serverSettings.maintenanceMessage,
      maintenance: true,
    });
  }
  if (!serverSettings.multiplayerEnabled && p.startsWith('/multiplayer') &&
      p !== '/multiplayer/ranks' && p !== '/multiplayer/leaderboard') {
    return res.status(503).json({
      ok: false, code: 'MULTIPLAYER_DISABLED',
      error: 'Multiplayer Mode ကို ခဏတာ ပိတ်ထားပါတယ်။',
    });
  }
  next();
});

// Per-account action rate limits (anti-MOD/HACK): keyed by player id +
// device hash when present. Returns true when the action may proceed.
const actionHits = new Map();
function actionRateOk(key, maxPerWindow, windowMs) {
  const now = nowMs();
  const arr = (actionHits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  actionHits.set(key, arr);
  if (actionHits.size > 20000) actionHits.clear();
  return arr.length <= maxPerWindow;
}
function rateLimited(res) {
  return res.status(429).json({
    ok: false, code: 'RATE_LIMITED',
    error: 'ခဏစောင့်ပြီး ထပ်ကြိုးစားပါ။',
  });
}
const authRateLimit = makeRateLimit(30, 'ကြိုးစားမှု များနေပါတယ်။ ခဏစောင့်ပြီး ထပ်ကြိုးစားပါ။');

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'fixmaster', gameName: 'FixMaster',
    gameSubtitle: 'ဖုန်းပြုပြင်ရေးဂိမ်း', storage: store.kind,
    maintenanceMode: serverSettings.maintenanceMode,
    multiplayerEnabled: serverSettings.multiplayerEnabled });
});
app.get('/health', (req, res) => res.json({ ok: true }));

// In-game resource packs (HD textures / 3D models / audio / tutorials).
// Manifest lives in resource-manifest.json next to server.js and is
// updated whenever packs are re-hosted; sizes are exact bytes.
app.get('/api/resources/manifest', (req, res) => {
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'resource-manifest.json'), 'utf8');
    const manifest = JSON.parse(raw);
    res.json({ ok: true, gameName: 'FixMaster', ...manifest });
  } catch (e) {
    res.json({ ok: true, gameName: 'FixMaster', version: '1.0.0', packs: [] });
  }
});

app.post('/api/register', authRateLimit, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim().slice(0, 60);
  const phone = normalizePhone(body.phone);
  const password = String(body.password || '');
  if (name.length < 2) {
    return res.status(400).json({ error: 'လက်မှတ်ပေါ်တွင် ပေါ်မည့် အမည်ကို ထည့်ပါ။' });
  }
  if (!phone) {
    return res.status(400).json({ error: 'ဖုန်းနံပါတ် မှန်ကန်စွာ ထည့်ပါ (ဥပမာ 09xxxxxxxxx)။' });
  }
  if (password.length < 6 || password.length > 128) {
    return res.status(400).json({ error: 'စကားဝှက် အနည်းဆုံး ၆ လုံး ရှိရပါမည်။' });
  }
  if (await store.playerByPhone(phone)) {
    return res.status(409).json({
      error: 'ဤဖုန်းနံပါတ်ဖြင့် အကောင့် ဖွင့်ထားပြီးပါပြီ။ «ဝင်ရောက်မည်» ဖြင့် ဝင်ပါ။',
    });
  }
  let player;
  try {
    player = await store.createPlayer(name, phone, hashPassword(password), nowMs());
  } catch (e) {
    // Unique-violation race between the check above and the insert.
    if (/unique|duplicate/i.test(String(e && e.message))) {
      return res.status(409).json({
        error: 'ဤဖုန်းနံပါတ်ဖြင့် အကောင့် ဖွင့်ထားပြီးပါပြီ။ «ဝင်ရောက်မည်» ဖြင့် ဝင်ပါ။',
      });
    }
    throw e;
  }
  const meta = { deviceHash: deviceHashFrom(req, body), ip: clientIp(req) };
  const token = await newSession(player.id, meta);
  await checkAccountSharing(player, meta, 'register');
  await recordRiskSignals(player.id, body, 'register');
  const acct = accountFields(player, nowMs());
  res.status(201).json({
    ok: true, token, sessionExpiresAt: nowMs() + SESSION_TTL_MS,
    player: { ...publicPlayer(player), ...acct },
    ...acct, secondChanceGranted: 0, progress: progressOf(player),
  });
}));

const playerLoginFailures = new Map(); // ip|phone -> {count, lockedUntil}
app.post('/api/login', authRateLimit, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const phone = normalizePhone(body.phone);
  const password = String(body.password || '');
  if (!phone) {
    return res.status(400).json({ error: 'ဖုန်းနံပါတ် မှန်ကန်စွာ ထည့်ပါ (ဥပမာ 09xxxxxxxxx)။' });
  }
  const lockKey = clientIp(req) + '|' + phone;
  const lockRecord = playerLoginFailures.get(lockKey);
  if (lockRecord && lockRecord.lockedUntil > nowMs()) {
    return res.status(429).json({
      ok: false, code: 'LOGIN_LOCKED_OUT',
      error: 'ဝင်ရောက်ရန် ကြိုးစားမှု များနေပါသည်။ ခဏစောင့်ပါ။',
      retryAfterSec: Math.ceil((lockRecord.lockedUntil - nowMs()) / 1000),
    });
  }
  const player = await store.playerByPhone(phone);
  const ok = verifyPassword(password, player ? player.pass_hash : DUMMY_HASH);
  if (!player || !ok) {
    const count = (lockRecord ? lockRecord.count : 0) + 1;
    const lockedUntil = count >= 5 ? nowMs() + 15 * 60 * 1000 : 0;
    playerLoginFailures.set(lockKey,
      { count: lockedUntil ? 0 : count, lockedUntil });
    if (lockedUntil) {
      return res.status(429).json({
        ok: false, code: 'LOGIN_LOCKED_OUT',
        error: 'ဝင်ရောက်ရန် ကြိုးစားမှု များနေပါသည်။ ၁၅ မိနစ် စောင့်ပါ။',
        retryAfterSec: 900,
      });
    }
    return res.status(401).json({ error: 'ဖုန်းနံပါတ် သို့မဟုတ် စကားဝှက် မှားနေပါတယ်။' });
  }
  playerLoginFailures.delete(lockKey);
  if (Number(player.disabled)) {
    return res.status(403).json({
      ok: false, code: 'ACCOUNT_DISABLED',
      error: 'ဤအကောင့်ကို ပိတ်ထားပါသည်။ စီမံသူကို ဆက်သွယ်ပါ။',
    });
  }
  if (Number(player.suspended)) {
    return res.status(403).json({
      ok: false, code: 'ACCOUNT_SUSPENDED',
      error: 'ဤအကောင့်ကို ရပ်ဆိုင်းထားပါသည်။ စီမံသူကို ဆက်သွယ်ပါ။',
    });
  }
  const meta = { deviceHash: deviceHashFrom(req, body), ip: clientIp(req) };
  const token = await newSession(player.id, meta);
  await checkAccountSharing(player, meta, 'login');
  await recordRiskSignals(player.id, body, 'login');
  // Login itself does not grant the Second Chance; the game calls
  // GET /api/me right after login, which is where the grant happens.
  const acct = accountFields(player, nowMs());
  res.json({
    ok: true, token, sessionExpiresAt: nowMs() + SESSION_TTL_MS,
    player: { ...publicPlayer(player), ...acct },
    ...acct, secondChanceGranted: 0, progress: progressOf(player),
  });
}));

app.post('/api/logout', asyncHandler(async (req, res) => {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (token) await store.deleteSession(tokenHashOf(token));
  res.json({ ok: true });
}));

// Session token rotation: exchange the current token for a fresh one;
// the old token stops working immediately.
app.post('/api/session/rotate', asyncHandler(async (req, res) => {
  const player = await playerFromReq(req);
  if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const h = req.headers.authorization || '';
  const oldToken = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const meta = {
    deviceHash: deviceHashFrom(req, body) || player.session_device_hash || null,
    ip: clientIp(req),
  };
  const token = await newSession(player.id, meta);
  if (oldToken) await store.deleteSession(tokenHashOf(oldToken));
  res.json({ ok: true, token });
}));

app.get('/api/me', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  await withPlayerLock(authed.id, async () => {
    const atMs = nowMs();
    const fresh = await store.playerById(authed.id);
    if (!fresh) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
    // First /api/me after a lock expires grants the Second Chance (once
    // per UTC day); while locked this is a plain read and stays allowed.
    const { player, granted } = await maybeGrantSecondChance(fresh, atMs);
    const acct = accountFields(player, atMs);
    res.json({
      ok: true,
      sessionExpiresAt: Number(authed.session_expires_at) || null,
      player: { ...publicPlayer(player), ...acct },
      ...acct,
      secondChanceGranted: granted,
      progress: progressOf(player),
    });
  });
}));

// Own Gold Coin history (newest first). Allowed while locked.
app.get('/api/me/coin-transactions', asyncHandler(async (req, res) => {
  const player = await playerFromReq(req);
  if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const limitRaw = parseInt(req.query.limit, 10);
  const limit = Number.isInteger(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;
  const txs = await store.coinTransactions(player.id, limit);
  const acct = accountFields(player, nowMs());
  res.json({
    ok: true, ...acct, transactions: txs.map(publicCoinTransaction),
  });
}));

// Tutorial / Learning Mode manifest. Always allowed — including while the
// account is locked, when it is the only mode the game may open. Tutorial
// practice is client-side study only: it must not call /api/progress or
// /api/level-result, and the server rejects those while locked anyway, so
// practice never changes progress, stars or coins.
app.get('/api/tutorial', asyncHandler(async (req, res) => {
  const player = await playerFromReq(req);
  const acct = player ? accountFields(player, nowMs()) : null;
  res.json({
    ok: true,
    tutorialOnly: acct ? acct.tutorialOnly : false,
    lockedUntil: acct ? acct.lockedUntil : null,
    lockRemainingSec: acct ? acct.lockRemainingSec : 0,
    practiceAffectsProgress: false,
    practiceAffectsCoins: false,
    topics: [
      { id: 'mobile-technology-knowledge', version: MANUAL_VERSION,
        title: 'Mobile Technology Knowledge' },
      { id: 'mobile-mechanic-service', version: MANUAL_VERSION,
        title: 'Mobile Mechanic Service' },
      { id: 'repair-practice', version: GAME_VERSION,
        title: 'Guided Repair Practice (no progress, no coins)' },
    ],
    economy: economyManifest(),
  });
}));

async function saveProgress(req, res) {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  await withPlayerLock(authed.id, async () => {
    const atMs = nowMs();
    const player = await store.playerById(authed.id);
    if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
    // Locked accounts are Tutorial-Only: no progress/star/coin changes.
    // (Progress does not grant the Second Chance; /api/me does.)
    if (isLocked(player, atMs)) return lockedResponse(res, player, atMs);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    let merged;
    try {
      merged = mergeProgress(player, body);
    } catch (e) {
      if (e instanceof ValidationError) return res.status(400).json({ error: e.message });
      throw e;
    }
    const fresh = await store.updateProgress(player.id, playerStatePayload(player, {
      stars: JSON.stringify(merged.stars),
      best: JSON.stringify(merged.best),
      unlocked: merged.unlocked,
      score: merged.score,
      rep: merged.rep,
      upgrades: JSON.stringify(merged.upgrades),
    }), atMs);
    const acct = accountFields(fresh, atMs);
    res.json({
      ok: true,
      ...acct,
      progress: progressOf(fresh),
      droppedLevels: merged.droppedLevels,
    });
  });
}
app.put('/api/progress', asyncHandler(saveProgress));
app.post('/api/progress', asyncHandler(saveProgress));

// ---------------------------------------------------------------------------
// Player save data (auto-save / continue). The client auto-saves its full
// game state (in-progress job/stage/screws/tool/time, stars, settings,
// inventory snapshot, profile) to localStorage and syncs it here so the
// same account can continue on another device. Stored per player in the
// DB `config` table under key 'player_save:<playerId>'.
// NOTE: a save is convenience data only — it never sets Gold Coins, stars
// or any economy value; those stay server-authoritative via /api/progress
// and /api/level-result. Only the owning authenticated player can read it.
const PLAYER_SAVE_MAX_BYTES = 48 * 1024;
function playerSaveKey(playerId) { return 'player_save:' + playerId; }
function validatePlayerSave(body) {
  const save = body && typeof body === 'object' ? body.save : null;
  if (!save || typeof save !== 'object' || Array.isArray(save)) {
    throw new ValidationError('save object လိုအပ်ပါတယ်။');
  }
  const version = Number(save.version);
  if (!Number.isInteger(version) || version < 1 || version > 100) {
    throw new ValidationError('save version မမှန်ပါ။');
  }
  let json;
  try { json = JSON.stringify(save); } catch {
    throw new ValidationError('save data မမှန်ပါ။');
  }
  if (!json || Buffer.byteLength(json, 'utf8') > PLAYER_SAVE_MAX_BYTES) {
    throw new ValidationError('save data အရွယ်အစား ကြီးလွန်းပါတယ်။');
  }
  const ip = save.inProgress;
  if (ip != null) {
    if (typeof ip !== 'object' || Array.isArray(ip) ||
        !Number.isInteger(ip.jobIndex) || ip.jobIndex < 0 ||
        ip.jobIndex >= TOTAL_LEVELS ||
        !Number.isInteger(ip.stage) || ip.stage < 0 || ip.stage > 5) {
      throw new ValidationError('inProgress data မမှန်ပါ။');
    }
  }
  // Clamp the client clock so a wrong device clock cannot win conflicts
  // forever; savedAt is only used for newest-save-wins between devices.
  const now = nowMs();
  const savedAt = Number(save.savedAt);
  save.savedAt = Number.isFinite(savedAt) && savedAt > 0
    ? Math.min(savedAt, now + 5 * 60 * 1000) : now;
  return save;
}
app.get('/api/player/save', asyncHandler(async (req, res) => {
  const player = await playerFromReq(req);
  if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const raw = await store.getConfig(playerSaveKey(player.id));
  let save = null;
  if (raw) { try { save = JSON.parse(raw); } catch { save = null; } }
  res.json({ ok: true, save });
}));
app.put('/api/player/save', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  let save;
  try {
    save = validatePlayerSave(req.body);
  } catch (e) {
    if (e instanceof ValidationError) {
      return res.status(400).json({ error: e.message });
    }
    throw e;
  }
  await withPlayerLock(authed.id, async () => {
    const atMs = nowMs();
    await store.setConfig(playerSaveKey(authed.id), JSON.stringify(save), atMs);
    res.json({ ok: true, savedAt: save.savedAt, serverSavedAt: atMs });
  });
}));

// ---------------------------------------------------------------------------
// POST /api/level-result — the server computes every coin change.
// Body: { level (1-100), phoneTier, outcome, severity, stars, score,
//         timeSec, mistakes, clientResultId }
// Any client-sent coin amount is ignored. Rules:
// - success: full tier reward the first time the level is completed;
//   replaying a completed level pays a 10% practice bonus at most once
//   per UTC day per level, otherwise 0. Stars/progress advance in order.
// - partial: compensation = 15% of the tier compensation; level does not
//   complete. damaged: compensation = tier compensation x severity
//   (minor .25 / moderate .5 / severe 1.0). failure: no coin change.
//   Compensation applies on replays too.
// - Compensation above the balance: balance -> 0 and lockedUntil =
//   now + 60 minutes (Tutorial-Only). Paying in full down to exactly 0
//   does not lock. Reputation: damaged -1 (min 1), otherwise unchanged.
// - clientResultId makes retries idempotent: the original response is
//   returned again with duplicate:true and nothing is charged twice.
// ---------------------------------------------------------------------------
app.post('/api/level-result', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (!actionRateOk('level-result:' + authed.id + ':' +
        (deviceHashFrom(req, body) || clientIp(req)), 120, 60000)) {
    return rateLimited(res);
  }

  // Validate shape/enums before touching state.
  let level, stars, score, timeSec, mistakes;
  try {
    level = boundedInt(body.level, 1, TOTAL_LEVELS, 'level');
    if (level === undefined) throw new ValidationError('level is required (1-' + TOTAL_LEVELS + ')');
    stars = boundedInt(body.stars, 0, 3, 'stars');
    score = boundedInt(body.score, 0, 1000000, 'score') || 0;
    timeSec = boundedInt(body.timeSec, 0, 86400, 'timeSec') || 0;
    mistakes = boundedInt(body.mistakes, 0, 10000, 'mistakes') || 0;
  } catch (e) {
    if (e instanceof ValidationError) return res.status(400).json({ error: e.message });
    throw e;
  }
  // Phone model catalog: modelId/modelSlug is authoritative for the
  // value tier (and any admin reward/compensation override). A client
  // cannot claim a flagship reward for a budget model or vice versa.
  let phoneModel = null;
  const modelIdRaw = body.modelId != null ? body.modelId : body.phoneModelId;
  const modelSlugRaw = body.modelSlug || body.phoneModelSlug || null;
  if (modelIdRaw != null || modelSlugRaw) {
    if (modelIdRaw != null) {
      const mid = boundedInt(modelIdRaw, 1, 1000000000, 'modelId');
      if (mid === undefined) {
        return res.status(400).json({ error: 'modelId မမှန်ပါ။' });
      }
      phoneModel = await store.phoneModelById(mid);
    } else {
      phoneModel = await store.phoneModelBySlug(
        String(modelSlugRaw).trim().toLowerCase());
    }
    if (!phoneModel || !Number(phoneModel.active)) {
      return res.status(400).json({
        ok: false, code: 'PHONE_MODEL_NOT_FOUND',
        error: 'ဖုန်း Model မတွေ့ပါ / ပိတ်ထားပါသည်။',
      });
    }
  }
  const phoneTier = phoneModel
    ? phoneModel.value_tier
    : PHONE_TIER_ALIASES[String(body.phoneTier || '').trim().toLowerCase()];
  if (!phoneTier || !PHONE_TIERS[phoneTier]) {
    return res.status(400).json({
      error: 'phoneTier must be one of: ' + Object.keys(PHONE_TIERS).join(', ') +
        ' (or send a catalog modelId)',
    });
  }
  let outcome = String(body.outcome || '').trim().toLowerCase();
  if (!LEVEL_OUTCOMES.includes(outcome)) {
    return res.status(400).json({
      error: 'outcome must be one of: ' + LEVEL_OUTCOMES.join(', '),
    });
  }
  let severity = body.severity == null ? null
    : String(body.severity).trim().toLowerCase();
  // PENALTY RULE (2027-01-02 owner instruction): 3+ mistaken repairs
  // damage the customer's phone. The server forces damaged/severe no
  // matter what outcome the client claims, and locks the account for
  // 1 hour even if compensation is paid in full. A client that lies
  // about the outcome cannot dodge the penalty; only under-reporting
  // the mistake count itself is beyond server sight, and the client
  // kicks the player out of the match at the 3rd mistake.
  const penaltyDamage = mistakes >= 3;
  if (penaltyDamage) {
    outcome = 'damaged';
    severity = 'severe';
    stars = 0;
  }
  if (severity !== null && !(severity in SEVERITY_MULTIPLIERS)) {
    return res.status(400).json({
      error: 'severity must be one of: ' + Object.keys(SEVERITY_MULTIPLIERS).join(', '),
    });
  }
  if (outcome === 'damaged' && !severity) {
    return res.status(400).json({ error: 'severity is required when outcome is damaged' });
  }
  if (outcome === 'success') {
    if (stars === 0) return res.status(400).json({ error: 'success requires stars 1-3' });
    if (stars === undefined) stars = 1;
  } else {
    if (stars !== undefined && stars > 0 && outcome !== 'partial') {
      return res.status(400).json({ error: outcome + ' cannot award stars' });
    }
    if (stars === undefined) stars = 0;
  }
  // Plausibility (anti-MOD/HACK): impossible durations/scores are
  // rejected and flagged; the server never trusts client totals.
  const minTimeSec = level <= 20 ? 3 : level <= 50 ? 5 : 8;
  if (score > 100000) {
    await flagAnomaly(authed.id, 'implausible_score', 'high', { level, score });
    return res.status(400).json({ ok: false, code: 'IMPLAUSIBLE_RESULT', error: 'ရလဒ် မမှန်ကန်ပါ။' });
  }
  if (timeSec > 3600) {
    await flagAnomaly(authed.id, 'implausible_duration', 'medium', { level, timeSec });
    return res.status(400).json({ ok: false, code: 'IMPLAUSIBLE_RESULT', error: 'ရလဒ် မမှန်ကန်ပါ။' });
  }
  if (outcome === 'success' && timeSec > 0 && timeSec < minTimeSec) {
    await flagAnomaly(authed.id, 'impossible_speed', 'high',
      { level, timeSec, minTimeSec, stars });
    return res.status(400).json({ ok: false, code: 'IMPLAUSIBLE_RESULT', error: 'ရလဒ် မမှန်ကန်ပါ။' });
  }
  if (outcome === 'success' && mistakes > 100) {
    await flagAnomaly(authed.id, 'implausible_mistakes', 'medium',
      { level, mistakes, stars });
    return res.status(400).json({ ok: false, code: 'IMPLAUSIBLE_RESULT', error: 'ရလဒ် မမှန်ကန်ပါ။' });
  }
  await recordRiskSignals(authed.id, body, 'level-result');
  let clientResultId = null;
  if (body.clientResultId != null) {
    clientResultId = String(body.clientResultId).trim();
    if (!clientResultId || clientResultId.length > 128) {
      return res.status(400).json({ error: 'clientResultId must be 1-128 characters' });
    }
  }
  // Optional tools/parts used in this repair. The server validates
  // ownership, required level and broken state, wears/consumes them, and
  // applies their damageRiskReduction (cap 50%) to any compensation due.
  // precision/successBonus/timeReduction are returned for the game UI's
  // simulation; they do not change coin rewards.
  let usedItemIds = [];
  if (body.usedItemIds != null) {
    if (!Array.isArray(body.usedItemIds) || body.usedItemIds.length > 20) {
      return res.status(400).json({ error: 'usedItemIds must be an array of up to 20 item ids' });
    }
    try {
      usedItemIds = [...new Set(body.usedItemIds.map((v) => {
        const n = boundedInt(v, 1, 1000000000, 'usedItemIds');
        if (n === undefined) throw new ValidationError('usedItemIds entries must be item ids');
        return n;
      }))];
    } catch (e) {
      if (e instanceof ValidationError) return res.status(400).json({ error: e.message });
      throw e;
    }
  }

  await withPlayerLock(authed.id, async () => {
    const atMs = nowMs();
    let player = await store.playerById(authed.id);
    if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });

    // Idempotent retry first — even if the original result locked the
    // account, a retry returns the original outcome, never a second charge.
    if (clientResultId) {
      const prior = await store.levelResultByClientId(player.id, clientResultId);
      if (prior) {
        const original = parseJsonObject(prior.response_json);
        return res.json({ ...original, duplicate: true, idempotentReplay: true });
      }
    }

    // First level-result after a lock expires grants the Second Chance.
    const sc = await maybeGrantSecondChance(player, atMs);
    player = sc.player;
    const secondChanceGranted = sc.granted;

    if (isLocked(player, atMs)) return lockedResponse(res, player, atMs);

    const progBefore = progressOf(player);
    const levelIdx = level - 1;
    if (levelIdx > progBefore.completed) {
      return res.status(403).json({
        ok: false,
        code: 'LEVEL_NOT_UNLOCKED',
        error: 'အဆင့်များကို အစဉ်လိုက် ပြီးမြောက်ရပါမည်။',
        unlocked: progBefore.unlocked,
        completed: progBefore.completed,
        ...accountFields(player, atMs),
      });
    }

    let checkedItems = null;
    if (usedItemIds.length) {
      checkedItems = await checkUsableItems(player, usedItemIds, level);
      if (checkedItems.error) {
        return res.status(checkedItems.status).json(checkedItems.error);
      }
    }

    const tierBase = tierAmounts(phoneTier);
    const tier = {
      reward: phoneModel && phoneModel.reward_override != null
        ? Number(phoneModel.reward_override) : tierBase.reward,
      compensation: phoneModel && phoneModel.compensation_override != null
        ? Number(phoneModel.compensation_override) : tierBase.compensation,
    };
    const balanceBefore = goldCoinsOf(player);
    const utcDay = utcDayOf(atMs);
    let coinDelta = 0;
    let compensationDue = 0;
    let compensationPaid = 0;
    let rewardKind = 'none';
    let txType = 'failure';
    let txReason = 'failure_no_coin_change';
    let rep = reputationOf(player);
    let merged = null;

    if (outcome === 'success') {
      const alreadyCompleted = levelIdx < progBefore.completed;
      const priorSuccess = await store.hasSuccessfulLevelResult(player.id, level);
      if (!alreadyCompleted && !priorSuccess) {
        coinDelta = tier.reward;
        rewardKind = 'full';
        txType = 'reward';
        txReason = 'first_success_reward';
      } else if (!(await store.hasPracticeBonusOnDay(player.id, level, utcDay))) {
        coinDelta = Math.round(tier.reward * REPLAY_PRACTICE_BONUS_RATE);
        rewardKind = 'practice';
        txType = 'practice_bonus';
        txReason = 'replay_practice_bonus';
      } else {
        coinDelta = 0;
        rewardKind = 'none';
        txType = 'replay_no_bonus';
        txReason = 'replay_practice_bonus_already_today';
      }
      merged = mergeProgress(player, {
        stars: { [levelIdx]: stars },
        results: { [levelIdx]: { stars, score, timeSec, mistakes } },
        // Total score only grows on a first completion (no replay farming).
        score: rewardKind === 'full' ? progBefore.score + score : progBefore.score,
      }, true);
    } else if (outcome === 'partial' || outcome === 'damaged') {
      compensationDue = outcome === 'partial'
        ? Math.round(tier.compensation * PARTIAL_COMPENSATION_RATE)
        : Math.round(tier.compensation * SEVERITY_MULTIPLIERS[severity]);
      if (checkedItems && checkedItems.effects.damageRiskReduction > 0) {
        compensationDue = Math.round(compensationDue *
          (1 - checkedItems.effects.damageRiskReduction / 100));
      }
      compensationPaid = Math.min(balanceBefore, compensationDue);
      coinDelta = -compensationPaid;
      const unpaid = compensationDue - compensationPaid;
      txType = outcome === 'partial' ? 'partial_compensation' : 'compensation';
      txReason = unpaid > 0
        ? (outcome === 'partial' ? 'partial_compensation_unpaid_lock'
                                 : 'damage_compensation_unpaid_lock')
        : (outcome === 'partial' ? 'partial_compensation' : 'damage_compensation');
      if (outcome === 'damaged') rep = Math.max(1, rep - 1);
    }

    const balanceAfter = balanceBefore + coinDelta;
    const unpaidCompensation = compensationDue - compensationPaid;
    // Lock for 1 hour when (a) 3+ mistakes damaged the phone, even if
    // compensation was paid in full, or (b) compensation could not be
    // paid in full. Message-only with continued play must never happen.
    const penaltyLocked = penaltyDamage || unpaidCompensation > 0;
    const lockedUntil = penaltyLocked
      ? atMs + Math.max(60, econ().lockMinutes) * 60 * 1000 : null;
    const lockReason = penaltyDamage
      ? (unpaidCompensation > 0 ? 'mistakes_3_plus_unpaid' : 'mistakes_3_plus')
      : (unpaidCompensation > 0 ? 'compensation_unpaid' : null);

    const overrides = {
      goldCoins: balanceAfter,
      lockedUntil,
      secondChancePending: lockedUntil != null,
      rep,
    };
    if (merged) {
      overrides.stars = JSON.stringify(merged.stars);
      overrides.best = JSON.stringify(merged.best);
      overrides.unlocked = merged.unlocked;
      overrides.score = merged.score;
      overrides.upgrades = JSON.stringify(merged.upgrades);
    }
    const fresh = await store.updateProgress(player.id,
      playerStatePayload(player, overrides), atMs);
    const wornItems = checkedItems
      ? await applyItemWear(player, checkedItems.items, atMs) : [];

    const acct = accountFields(fresh, atMs);
    const response = {
      ok: true,
      duplicate: false,
      level,
      phoneTier,
      phoneModel: phoneModel ? publicPhoneModel(phoneModel) : null,
      outcome,
      severity: outcome === 'damaged' ? severity : (severity || null),
      stars: outcome === 'success' ? stars : 0,
      coinDelta,
      delta: coinDelta,
      goldCoins: balanceAfter,
      balance: balanceAfter,
      compensationDue,
      compensationPaid,
      unpaidCompensation,
      rewardKind,
      secondChanceGranted,
      lockedUntil: acct.lockedUntil,
      lockedUntilMs: acct.lockedUntilMs,
      lockRemainingSec: acct.lockRemainingSec,
      tutorialOnly: acct.tutorialOnly,
      penaltyLocked,
      lockReason,
      mistakes,
      reputation: acct.reputation,
      usedItems: wornItems,
      itemEffects: checkedItems ? checkedItems.effects : null,
      progress: progressOf(fresh),
    };

    if (outcome === 'success' &&
        ['flagship', 'foldable_premium', 'data_critical_rare'].includes(phoneTier)) {
      const recent = await store.recentLevelResults(player.id, 10);
      const recentFailures = recent.filter((r) =>
        (r.outcome === 'failure' || r.outcome === 'damaged') &&
        atMs - Number(r.created_at) < 60 * 60 * 1000).length;
      if (recentFailures >= 5) {
        await flagAnomaly(player.id, 'failures_then_huge_success', 'medium',
          { level, phoneTier, recentFailures });
      }
    }
    await store.insertCoinTransaction({
      playerId: player.id, type: txType, amount: coinDelta,
      balanceAfter, level, phoneTier, reason: txReason,
      clientResultId, createdAt: atMs,
    });
    await store.insertLevelResult({
      playerId: player.id, clientResultId, level, phoneTier, outcome,
      severity: outcome === 'damaged' ? severity : (severity || null),
      stars: response.stars, score, timeSec, mistakes, coinDelta,
      balanceAfter, compensationDue, compensationPaid, rewardKind,
      utcDay, responseJson: JSON.stringify(response), createdAt: atMs,
    });

    res.json(response);
  });
}));

// ---------------------------------------------------------------------------
// Player shop: buy/sell phone-repair tools and parts with Gold Coins.
// The server validates balance, stock and ownership; locked (Tutorial-
// Only) accounts may view the shop/inventory but cannot buy or sell.
// clientResultId makes buy/sell retries idempotent. Every buy/sell is a
// coin transaction (type shop_buy / shop_sell) plus a shop_transactions
// record. Sell-back prices are set per item (seeded at 30-60% of buy).
// ---------------------------------------------------------------------------
app.get('/api/shop', asyncHandler(async (req, res) => {
  const player = await playerFromReq(req);
  let items = await store.listShopItems(true);
  const category = String(req.query.category || '').trim();
  const quality = String(req.query.quality || '').trim().toLowerCase();
  const q = String(req.query.q || '').trim().toLowerCase();
  if (category) items = items.filter((i) => i.category === category);
  if (quality) items = items.filter((i) => i.quality === quality);
  if (q) items = items.filter((i) => i.name.toLowerCase().includes(q));
  const acct = player ? accountFields(player, nowMs()) : null;
  res.json({
    ok: true,
    currency: 'Gold Coins',
    goldCoins: acct ? acct.goldCoins : null,
    tutorialOnly: acct ? acct.tutorialOnly : false,
    categories: SHOP_CATEGORIES,
    qualities: SHOP_QUALITIES,
    items: items.map(publicShopItem),
  });
}));

app.get('/api/me/inventory', asyncHandler(async (req, res) => {
  const player = await playerFromReq(req);
  if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const rows = await store.inventoryOf(player.id);
  const acct = accountFields(player, nowMs());
  res.json({ ok: true, ...acct, inventory: rows.map(publicInventoryRow) });
}));

async function shopTrade(req, res, action) {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  if (!actionRateOk('shop:' + authed.id, 60, 60000)) return rateLimited(res);
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  let itemId, quantity;
  try {
    itemId = boundedInt(body.itemId, 1, 1000000000, 'itemId');
    if (itemId === undefined) throw new ValidationError('itemId is required');
    quantity = boundedInt(body.quantity, 1, 99, 'quantity');
    if (quantity === undefined) quantity = 1;
  } catch (e) {
    if (e instanceof ValidationError) return res.status(400).json({ error: e.message });
    throw e;
  }
  let clientResultId = null;
  if (body.clientResultId != null) {
    clientResultId = String(body.clientResultId).trim();
    if (!clientResultId || clientResultId.length > 128) {
      return res.status(400).json({ error: 'clientResultId must be 1-128 characters' });
    }
  }

  await withPlayerLock(authed.id, async () => {
    const atMs = nowMs();
    const player = await store.playerById(authed.id);
    if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
    if (clientResultId) {
      const prior = await store.shopTxByClientId(player.id, clientResultId);
      if (prior) {
        const original = parseJsonObject(prior.response_json);
        return res.json({ ...original, duplicate: true, idempotentReplay: true });
      }
    }
    if (isLocked(player, atMs)) return lockedResponse(res, player, atMs);

    const item = await store.shopItemById(itemId);
    if (!item) return res.status(404).json({ ok: false, error: 'ပစ္စည်း မတွေ့ပါ။' });
    const balanceBefore = goldCoinsOf(player);
    const invRow = await store.inventoryRow(player.id, itemId);
    const ownedBefore = invRow ? Number(invRow.quantity) : 0;
    const availableBefore = invRow
      ? ownedBefore - Number(invRow.reserved_quantity || 0) : 0;
    const durabilityBefore = invRow ? Number(invRow.durability_percent ?? 100) : 100;
    let unitPrice, total, coinDelta, balanceAfter, stockAfter, ownedAfter;
    let durabilityAfter = durabilityBefore;

    if (action === 'buy') {
      if (!Number(item.active)) {
        return res.status(400).json({ ok: false, code: 'ITEM_INACTIVE', error: 'ဤပစ္စည်း ရောင်းချခြင်း ရပ်ထားပါသည်။' });
      }
      const playerLevel = progressOf(player).unlocked;
      if (playerLevel < Number(item.required_level ?? 1)) {
        return res.status(400).json({
          ok: false, code: 'REQUIRED_LEVEL',
          error: 'ဤပစ္စည်းအတွက် အဆင့် ' + Number(item.required_level) + ' လိုအပ်ပါသည်။',
          requiredLevel: Number(item.required_level), playerLevel,
        });
      }
      if (Number(item.stock) < quantity) {
        return res.status(400).json({
          ok: false, code: 'OUT_OF_STOCK',
          error: 'ပစ္စည်း လက်ကျန် မလုံလောက်ပါ။', stock: Number(item.stock),
        });
      }
      unitPrice = Number(item.buy_price);
      total = unitPrice * quantity;
      if (balanceBefore < total) {
        return res.status(400).json({
          ok: false, code: 'INSUFFICIENT_COINS',
          error: 'Gold Coin မလုံလောက်ပါ။',
          goldCoins: balanceBefore, total,
        });
      }
      coinDelta = -total;
      balanceAfter = balanceBefore - total;
      stockAfter = Number(item.stock) - quantity;
      ownedAfter = ownedBefore + quantity;
      // New items are at 100%; merging into a worn stack averages out.
      durabilityAfter = ownedBefore > 0
        ? Math.round((durabilityBefore * ownedBefore + 100 * quantity) / ownedAfter)
        : 100;
    } else {
      if (availableBefore < quantity) {
        return res.status(400).json({
          ok: false, code: ownedBefore >= quantity ? 'ITEM_RESERVED' : 'NOT_OWNED',
          error: ownedBefore >= quantity
            ? 'ပစ္စည်းကို Trade/Listing အတွက် သိမ်းထားပါသည်။'
            : 'ရောင်းရန် ပစ္စည်း မလုံလောက်ပါ။',
          owned: ownedBefore, available: availableBefore,
        });
      }
      // Sell-back scales with remaining durability (broken = 10% scrap).
      unitPrice = Math.max(1, Math.round(
        Number(item.sell_price) * Math.max(0.1, durabilityBefore / 100)));
      total = unitPrice * quantity;
      coinDelta = total;
      balanceAfter = balanceBefore + total;
      stockAfter = Number(item.stock) + quantity;
      ownedAfter = ownedBefore - quantity;
    }

    // Balance + stock + inventory + coin/shop transactions + Account
    // XP (buy only; sell-back grants no XP) in one DB transaction.
    const state = playerStatePayload(player, { goldCoins: balanceAfter });
    const response = await store.sqlTransaction(async (tx) => {
      await tx.sqlRun(
        `UPDATE players SET stars=?, best=?, unlocked=?, score=?, coins=?,
         gold_coins=?, locked_until=?, second_chance_pending=?,
         last_second_chance_day=?, rep=?, upgrades=?, updated_at=?
         WHERE id=?`,
        [state.stars, state.best, state.unlocked, state.score,
          state.goldCoins, state.goldCoins, state.lockedUntil,
          state.secondChancePending ? 1 : 0, state.lastSecondChanceDay,
          state.rep, state.upgrades, atMs, player.id]);
      await tx.sqlRun(
        'UPDATE shop_items SET stock=?, updated_at=? WHERE id=?',
        [stockAfter, atMs, itemId]);
      await tx.sqlRun(
        `INSERT INTO player_inventory(player_id, item_id, quantity,
          durability_percent, updated_at) VALUES(?,?,?,?,?)
         ON CONFLICT(player_id, item_id)
         DO UPDATE SET quantity=excluded.quantity,
           durability_percent=excluded.durability_percent,
           updated_at=excluded.updated_at`,
        [player.id, itemId, ownedAfter, durabilityAfter, atMs]);
      const acct = accountFields(
        { ...player, gold_coins: balanceAfter }, atMs);
      let account = null;
      if (action === 'buy') {
        account = await socialModule.grantAccountXpTx(
          tx, player.id, total, atMs);
      } else {
        const prow = await tx.sqlGet(
          `SELECT account_xp, account_spend_total FROM players WHERE id=?`,
          [player.id]);
        account = {
          ...socialModule.accountProgress(prow && prow.account_xp),
          accountSpendTotal: Math.max(0,
            Math.floor(Number(prow && prow.account_spend_total) || 0)),
          accountXpGained: 0,
          accountLevelReward: null,
        };
      }
      const resp = {
        ok: true,
        duplicate: false,
        action,
        item: { ...publicShopItem(item), stock: stockAfter },
        quantity,
        unitPrice,
        total,
        coinDelta,
        goldCoins: balanceAfter,
        balance: balanceAfter,
        owned: ownedAfter,
        durabilityPercent: durabilityAfter,
        lockedUntil: acct.lockedUntil,
        tutorialOnly: acct.tutorialOnly,
        ...account,
      };
      await tx.sqlRun(
        `INSERT INTO coin_transactions(player_id, type, amount,
         balance_after, level, phone_tier, reason, client_result_id,
         created_at) VALUES(?,?,?, ?,NULL,NULL,?,?,?)`,
        [player.id, action === 'buy' ? 'shop_buy' : 'shop_sell',
          coinDelta, balanceAfter,
          (action === 'buy' ? 'shop_buy:' : 'shop_sell:') + item.name,
          clientResultId, atMs]);
      await tx.sqlRun(
        `INSERT INTO shop_transactions(player_id, item_id, action,
         quantity, unit_price, total, client_result_id, response_json,
         created_at) VALUES(?,?,?,?,?,?,?,?,?)`,
        [player.id, itemId, action, quantity, unitPrice, total,
          clientResultId, JSON.stringify(resp), atMs]);
      return resp;
    });
        res.json(response);
  });
}
app.post('/api/shop/buy', asyncHandler((req, res) => shopTrade(req, res, 'buy')));
app.post('/api/shop/sell', asyncHandler((req, res) => shopTrade(req, res, 'sell')));

// Repair an owned item's durability back to 100% for Gold Coins.
// Cost = 25% of buy price scaled by the missing durability (min 10).
// Locked (Tutorial-Only) accounts cannot maintain. Idempotent by
// clientResultId, recorded as a shop_maintain coin transaction.
app.post('/api/shop/maintain', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  let itemId;
  try {
    itemId = boundedInt(body.itemId, 1, 1000000000, 'itemId');
    if (itemId === undefined) throw new ValidationError('itemId is required');
  } catch (e) {
    if (e instanceof ValidationError) return res.status(400).json({ error: e.message });
    throw e;
  }
  let clientResultId = null;
  if (body.clientResultId != null) {
    clientResultId = String(body.clientResultId).trim();
    if (!clientResultId || clientResultId.length > 128) {
      return res.status(400).json({ error: 'clientResultId must be 1-128 characters' });
    }
  }
  await withPlayerLock(authed.id, async () => {
    const atMs = nowMs();
    const player = await store.playerById(authed.id);
    if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
    if (clientResultId) {
      const prior = await store.shopTxByClientId(player.id, clientResultId);
      if (prior) {
        const original = parseJsonObject(prior.response_json);
        return res.json({ ...original, duplicate: true, idempotentReplay: true });
      }
    }
    if (isLocked(player, atMs)) return lockedResponse(res, player, atMs);
    const item = await store.shopItemById(itemId);
    if (!item) return res.status(404).json({ ok: false, error: 'ပစ္စည်း မတွေ့ပါ။' });
    const invRow = await store.inventoryRow(player.id, itemId);
    if (!invRow || Number(invRow.quantity) < 1) {
      return res.status(400).json({ ok: false, code: 'NOT_OWNED', error: 'ဤပစ္စည်း မရှိပါ။' });
    }
    const durabilityBefore = Number(invRow.durability_percent ?? 100);
    if (durabilityBefore >= 100) {
      return res.status(400).json({
        ok: false, code: 'ALREADY_FULL_DURABILITY',
        error: 'ပစ္စည်း ကြာရှည်ခံမှု အပြည့်ရှိပြီးသားပါ။', durabilityPercent: 100,
      });
    }
    const cost = Math.max(10, Math.ceil(
      Number(item.buy_price) * (100 - durabilityBefore) / 100 * 0.25));
    const balanceBefore = goldCoinsOf(player);
    if (balanceBefore < cost) {
      return res.status(400).json({
        ok: false, code: 'INSUFFICIENT_COINS', error: 'Gold Coin မလုံလောက်ပါ။',
        goldCoins: balanceBefore, total: cost,
      });
    }
    const balanceAfter = balanceBefore - cost;
    const fresh = await store.updateProgress(player.id, playerStatePayload(player, {
      goldCoins: balanceAfter,
    }), atMs);
    await store.setInventoryQty(
      player.id, itemId, Number(invRow.quantity), 100, atMs);
    const acct = accountFields(fresh, atMs);
    const response = {
      ok: true, duplicate: false, action: 'maintain',
      item: publicShopItem(item), quantity: 1, unitPrice: cost, total: cost,
      coinDelta: -cost, goldCoins: balanceAfter, balance: balanceAfter,
      owned: Number(invRow.quantity), durabilityPercent: 100,
      lockedUntil: acct.lockedUntil, tutorialOnly: acct.tutorialOnly,
    };
    await store.insertCoinTransaction({
      playerId: player.id, type: 'shop_maintain', amount: -cost,
      balanceAfter, level: null, phoneTier: null,
      reason: 'shop_maintain:' + item.name, clientResultId, createdAt: atMs,
    });
    await store.insertShopTx({
      playerId: player.id, itemId, action: 'maintain', quantity: 1,
      unitPrice: cost, total: cost, clientResultId,
      responseJson: JSON.stringify(response), createdAt: atMs,
    });
    res.json(response);
  });
}));

// Use owned items outside a scored level (e.g. practice bench work).
// Tools/software wear durability; spare parts and consumables are
// consumed (quantity -1). Broken items (0%) cannot be used until
// maintained or replaced. Locked accounts cannot use items either —
// Tutorial practice must not change inventory, progress or coins.
// Level play should prefer usedItemIds on POST /api/level-result.
app.post('/api/me/inventory/use', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const rawIds = Array.isArray(body.itemIds) ? body.itemIds
    : (body.itemId != null ? [body.itemId] : []);
  let itemIds;
  try {
    itemIds = [...new Set(rawIds.map((v) => {
      const n = boundedInt(v, 1, 1000000000, 'itemId');
      if (n === undefined) throw new ValidationError('itemId is required');
      return n;
    }))];
  } catch (e) {
    if (e instanceof ValidationError) return res.status(400).json({ error: e.message });
    throw e;
  }
  if (!itemIds.length || itemIds.length > 20) {
    return res.status(400).json({ error: 'itemIds must list 1-20 items' });
  }
  await withPlayerLock(authed.id, async () => {
    const atMs = nowMs();
    const player = await store.playerById(authed.id);
    if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
    if (isLocked(player, atMs)) return lockedResponse(res, player, atMs);
    const checked = await checkUsableItems(player, itemIds, progressOf(player).unlocked);
    if (checked.error) return res.status(checked.status).json(checked.error);
    const worn = await applyItemWear(player, checked.items, atMs);
    const acct = accountFields(player, atMs);
    res.json({ ok: true, ...acct, usedItems: worn, itemEffects: checked.effects });
  });
}));

// Validate owned/usable items for a level; returns items + summed effects
// (damageRiskReduction capped at 50) or an error object.
async function checkUsableItems(player, itemIds, playerLevel) {
  const items = [];
  const effects = {
    precision: 0, successBonus: 0, damageRiskReduction: 0, timeReduction: 0,
  };
  for (const itemId of itemIds) {
    const item = await store.shopItemById(itemId);
    if (!item) {
      return { status: 404, error: { ok: false, code: 'ITEM_NOT_FOUND', error: 'ပစ္စည်း မတွေ့ပါ။', itemId } };
    }
    const invRow = await store.inventoryRow(player.id, itemId);
    if (!invRow || Number(invRow.quantity) < 1) {
      return { status: 400, error: { ok: false, code: 'NOT_OWNED', error: 'ဤပစ္စည်း မရှိပါ။', itemId } };
    }
    if (Number(invRow.quantity) - Number(invRow.reserved_quantity || 0) < 1) {
      return { status: 400, error: { ok: false, code: 'ITEM_RESERVED', error: 'ပစ္စည်းကို Trade/Listing အတွက် သိမ်းထားပါသည်။', itemId } };
    }
    const durability = Number(invRow.durability_percent ?? 100);
    if (durability <= 0) {
      return {
        status: 400,
        error: {
          ok: false, code: 'ITEM_BROKEN',
          error: 'ပစ္စည်း ပျက်နေပါသည်။ Maintain လုပ်ပါ သို့မဟုတ် အစားထိုးပါ။',
          itemId, durabilityPercent: 0,
        },
      };
    }
    if (playerLevel < Number(item.required_level ?? 1)) {
      return {
        status: 400,
        error: {
          ok: false, code: 'REQUIRED_LEVEL',
          error: 'ဤပစ္စည်းအတွက် အဆင့် ' + Number(item.required_level) + ' လိုအပ်ပါသည်။',
          itemId, requiredLevel: Number(item.required_level), playerLevel,
        },
      };
    }
    items.push({ item, invRow, durability });
    effects.precision = Math.max(effects.precision, Number(item.precision ?? 50));
    effects.successBonus += Number(item.success_bonus ?? 0);
    effects.damageRiskReduction += Number(item.damage_risk_reduction ?? 0);
    effects.timeReduction += Number(item.time_reduction ?? 0);
  }
  effects.damageRiskReduction = Math.min(50, effects.damageRiskReduction);
  effects.successBonus = Math.min(50, effects.successBonus);
  effects.timeReduction = Math.min(50, effects.timeReduction);
  return { items, effects };
}

// Apply one use of wear/consumption to checked items; returns summaries.
async function applyItemWear(player, checkedItems, atMs) {
  const worn = [];
  for (const { item, invRow, durability } of checkedItems) {
    let quantity = Number(invRow.quantity);
    let durabilityAfter = durability;
    if (CONSUMED_ON_USE_CATEGORIES.includes(item.category)) {
      quantity -= 1;
      if (quantity <= 0) durabilityAfter = 100;
    } else {
      durabilityAfter = Math.max(0, durability - wearPercentFor(item));
    }
    await store.setInventoryQty(player.id, item.id, quantity, durabilityAfter, atMs);
    worn.push({
      itemId: Number(item.id), name: item.name, quantity,
      durabilityPercent: durabilityAfter, broken: durabilityAfter <= 0,
    });
  }
  return worn;
}

// ---------------------------------------------------------------------------
// Gold Coin purchases with real money (manual WavePay/KBZPay transfer).
// Flow: player creates an order (gets order code + the owner's payment
// account details, shown only then) -> transfers MMK -> submits slip
// image + transaction id + sender phone -> owner reviews in Admin ->
// coins are credited ONLY on admin approval. Duplicate slip hashes and
// duplicate transaction ids are rejected and flagged as anomalies.
// ---------------------------------------------------------------------------
app.get('/api/coin-packages', asyncHandler(async (req, res) => {
  const packages = await store.listCoinPackages(true);
  res.json({
    ok: true,
    currency: 'MMK',
    packages: packages.map(publicCoinPackage),
    terms: COIN_TERMS,
    // Payment account details are deliberately NOT included here.
  });
}));

function newOrderCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) out += alphabet[bytes[i] % alphabet.length];
  return 'COIN-' + out;
}

app.post('/api/coin-orders', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  if (isLocked(authed, nowMs())) return lockedResponse(res, authed, nowMs());
  if (!actionRateOk('coin-order-create:' + authed.id, 10, 60 * 60 * 1000)) {
    return rateLimited(res);
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  let packageId;
  try {
    packageId = boundedInt(body.packageId, 1, 1000000000, 'packageId');
    if (packageId === undefined) throw new ValidationError('packageId is required');
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  const accounts = await paymentAccounts();
  if (!paymentConfigured(accounts)) {
    return res.status(503).json({
      ok: false, code: 'PAYMENT_NOT_CONFIGURED',
      error: 'ငွေလွှဲအကောင့် မသတ်မှတ်ရသေးပါ။ စီမံသူကို ဆက်သွယ်ပါ။',
    });
  }
  const pkg = await store.coinPackageById(packageId);
  if (!pkg || !Number(pkg.active)) {
    return res.status(404).json({ ok: false, error: 'Coin package မတွေ့ပါ။' });
  }
  const atMs = nowMs();
  let order = null;
  for (let attempt = 0; attempt < 5 && !order; attempt++) {
    try {
      order = await store.createCoinOrder({
        orderCode: newOrderCode(),
        playerId: authed.id,
        packageId: pkg.id,
        coins: Number(pkg.coins),
        bonusCoins: Number(pkg.bonus_coins || 0),
        totalCoins: Number(pkg.coins) + Number(pkg.bonus_coins || 0),
        priceMMK: Number(pkg.price_mmk),
        expiresAt: atMs + COIN_ORDER_EXPIRY_MS,
      }, atMs);
    } catch (e) {
      if (!/unique|duplicate/i.test(String(e && e.message))) throw e;
    }
  }
  if (!order) {
    return res.status(500).json({ ok: false, error: 'အော်ဒါ ဖန်တီး၍ မရပါ။' });
  }
  res.status(201).json({
    ok: true,
    order: publicCoinOrder(order, atMs, accounts),
    terms: COIN_TERMS,
    instructions: 'ဖော်ပြထားသော WavePay/KBZPay အကောင့်သို့ ပမာဏအတိအကျ ' +
      'လွှဲပြီး ပြေစာပုံ၊ Transaction ID နှင့် ပို့သူဖုန်းနံပါတ်ကို တင်ပါ။ ' +
      'Order code ကို မှတ်ချက်တွင် ရေးပါ။',
  });
}));

app.post('/api/coin-orders/:id/submit', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  if (isLocked(authed, nowMs())) return lockedResponse(res, authed, nowMs());
  if (!actionRateOk('coin-order-submit:' + authed.id, 20, 60 * 60 * 1000)) {
    return rateLimited(res);
  }
  const orderId = parseInt(req.params.id, 10);
  if (!Number.isInteger(orderId) || orderId < 1) {
    return res.status(400).json({ ok: false, error: 'order id မမှန်ပါ။' });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const paymentMethod = String(body.paymentMethod || '').trim().toLowerCase();
  if (!['wavepay', 'kbzpay'].includes(paymentMethod)) {
    return res.status(400).json({
      ok: false, error: 'paymentMethod must be wavepay or kbzpay',
    });
  }
  const transactionId = String(body.transactionId || '')
    .replace(/\s+/g, '').toUpperCase().slice(0, 64);
  if (!/^[A-Z0-9-]{4,64}$/.test(transactionId)) {
    return res.status(400).json({ ok: false, error: 'Transaction ID မမှန်ပါ။' });
  }
  const senderPhone = normalizePhone(body.senderPhone);
  if (!senderPhone) {
    return res.status(400).json({ ok: false, error: 'ပို့သူဖုန်းနံပါတ် မမှန်ပါ။' });
  }
  // Slip image: base64 JSON, decoded size + magic bytes checked. Stored
  // as a DB blob, never in a public folder or listable URL.
  const rawSlip = String(body.slipImageBase64 || '')
    .replace(/^data:image\/[a-z+]+;base64,/i, '');
  if (!rawSlip || rawSlip.length > Math.ceil(SLIP_MAX_BYTES * 4 / 3) + 1024) {
    return res.status(400).json({
      ok: false, code: 'SLIP_TOO_LARGE',
      error: 'ပြေစာပုံ အရွယ်အစား 2MB ထက် မကြီးရပါ။',
    });
  }
  let slip;
  try {
    slip = Buffer.from(rawSlip, 'base64');
  } catch {
    slip = null;
  }
  if (!slip || slip.length < 100 || slip.length > SLIP_MAX_BYTES) {
    return res.status(400).json({ ok: false, error: 'ပြေစာပုံ မမှန်ပါ။' });
  }
  const slipMime = sniffImageMime(slip);
  if (!slipMime) {
    return res.status(400).json({
      ok: false, code: 'SLIP_TYPE_INVALID',
      error: 'ပြေစာပုံသည် PNG/JPEG/WebP ပုံဖြစ်ရပါမည်။',
    });
  }
  if (body.slipMime && String(body.slipMime).toLowerCase() !== slipMime) {
    return res.status(400).json({
      ok: false, code: 'SLIP_TYPE_MISMATCH',
      error: 'ပြေစာပုံ အမျိုးအစား မကိုက်ညီပါ။',
    });
  }
  const slipHash = crypto.createHash('sha256').update(slip).digest('hex');

  await withPlayerLock(authed.id, async () => {
    const atMs = nowMs();
    const order = await store.coinOrderById(orderId);
    if (!order || Number(order.player_id) !== Number(authed.id)) {
      return res.status(404).json({ ok: false, error: 'အော်ဒါ မတွေ့ပါ။' });
    }
    if (order.status !== 'pending_payment') {
      return res.status(400).json({
        ok: false, code: 'ORDER_NOT_PENDING',
        error: 'ဤအော်ဒါကို တင်ပြီးသား/ပိတ်ပြီးသား ဖြစ်ပါသည်။',
        order: publicCoinOrder(order, atMs),
      });
    }
    if (Number(order.expires_at) <= atMs) {
      const expired = await store.updateCoinOrder(order.id,
        { status: 'expired' }, atMs);
      return res.status(410).json({
        ok: false, code: 'ORDER_EXPIRED',
        error: 'အော်ဒါ သက်တမ်းကုန်သွားပါပြီ။ အော်ဒါအသစ် ဖန်တီးပါ။',
        order: publicCoinOrder(expired, atMs),
      });
    }
    const duplicate = await store.coinOrderByTxnOrSlip(transactionId, slipHash);
    if (duplicate && Number(duplicate.id) !== Number(order.id)) {
      const sameTxn = duplicate.transaction_id === transactionId;
      await flagAnomaly(authed.id,
        sameTxn ? 'duplicate_transaction_id' : 'duplicate_slip', 'high',
        { orderId: order.id, duplicateOfOrderId: Number(duplicate.id) });
      return res.status(409).json({
        ok: false,
        code: sameTxn ? 'DUPLICATE_TRANSACTION' : 'DUPLICATE_SLIP',
        error: sameTxn
          ? 'ဤ Transaction ID ကို အသုံးပြုပြီးသား ဖြစ်ပါသည်။'
          : 'ဤပြေစာပုံကို အသုံးပြုပြီးသား ဖြစ်ပါသည်။',
      });
    }
    let updated;
    try {
      updated = await store.updateCoinOrder(order.id, {
        status: 'submitted',
        payment_method: paymentMethod,
        transaction_id: transactionId,
        sender_phone: senderPhone,
        slip_hash: slipHash,
        slip_mime: slipMime,
        slip_size: slip.length,
        slip_data: slip,
        submitted_at: atMs,
      }, atMs);
    } catch (e) {
      if (/unique|duplicate/i.test(String(e && e.message))) {
        await flagAnomaly(authed.id, 'duplicate_slip_or_txn', 'high',
          { orderId: order.id });
        return res.status(409).json({
          ok: false, code: 'DUPLICATE_SLIP',
          error: 'ဤပြေစာ/Transaction ID ကို အသုံးပြုပြီးသား ဖြစ်ပါသည်။',
        });
      }
      throw e;
    }
    res.json({
      ok: true,
      order: publicCoinOrder(updated, atMs),
      message: 'ပြေစာ တင်ပြီးပါပြီ။ ပိုင်ရှင် စစ်ဆေးအတည်ပြုပြီးမှ Coin ထည့်ပေးပါမည်။',
    });
  });
}));

// Player notifications: coin-order decisions by the owner (approved =
// coins credited, rejected, refunded/revoked). Coins only ever enter the
// account at admin approval; the game shows these to the player.
app.get('/api/me/notifications', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const atMs = nowMs();
  const orders = await store.coinOrdersOfPlayer(authed.id);
  const notifications = orders
    .filter((o) => ['approved', 'rejected', 'refunded'].includes(o.status))
    .map((o) => {
      const pub = publicCoinOrder(o, atMs);
      return {
        id: 'coin-order-' + o.id + '-' + o.status,
        type: 'coin_order_' + o.status,
        orderCode: o.order_code,
        creditedCoins: pub.creditedCoins,
        message: pub.notification,
        createdAt: pub.reviewedAt || pub.createdAt,
      };
    });
  res.json({ ok: true, notifications });
}));

app.get('/api/me/coin-orders', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const atMs = nowMs();
  const accounts = await paymentAccounts();
  const orders = await store.coinOrdersOfPlayer(authed.id);
  res.json({
    ok: true,
    orders: orders.map((o) => publicCoinOrder(o, atMs,
      (o.status === 'pending_payment' && Number(o.expires_at) > atMs)
        ? accounts : null)),
    terms: COIN_TERMS,
  });
}));

// ---------------------------------------------------------------------------
// Player-to-player Trade with server escrow.
// Listings reserve the listed item. Direct offers: either side may
// counter (any change releases escrow and resets both confirmations);
// each side locks its items (reserved, cannot sell/use/trade elsewhere)
// and coins (deducted into escrow); both final-confirm within expiry and
// the server executes the swap in ONE DB transaction with an optional
// admin-configurable fee (default 2% of each coin leg). Cancel/expire
// releases escrow fully. Tutorial-locked, suspended/banned, trade-frozen
// or too-new/low-level accounts cannot trade.
// ---------------------------------------------------------------------------
async function tradeSettings() {
  let stored = {};
  try {
    const raw = await store.getConfig('trade_settings');
    if (raw) stored = JSON.parse(raw) || {};
  } catch { stored = {}; }
  return {
    feePercent: Number.isFinite(Number(stored.feePercent))
      ? Math.min(20, Math.max(0, Number(stored.feePercent)))
      : DEFAULT_TRADE_SETTINGS.feePercent,
    minLevel: Number.isInteger(Number(stored.minLevel))
      ? Math.min(100, Math.max(1, Number(stored.minLevel)))
      : DEFAULT_TRADE_SETTINGS.minLevel,
    newAccountCooldownHours: Number.isFinite(Number(stored.newAccountCooldownHours))
      ? Math.min(720, Math.max(0, Number(stored.newAccountCooldownHours)))
      : DEFAULT_TRADE_SETTINGS.newAccountCooldownHours,
  };
}

function publicListing(l, atMs) {
  return {
    id: Number(l.id),
    sellerId: Number(l.seller_id),
    sellerName: l.seller_name || null,
    itemId: Number(l.item_id),
    itemName: l.item_name || null,
    category: l.category || null,
    quality: l.quality || null,
    quantity: Number(l.quantity),
    askingCoins: Number(l.asking_coins),
    wantedDescription: l.wanted_description || '',
    durabilityPercent: Number(l.durability_percent ?? 100),
    status: l.status === 'active' && Number(l.expires_at) <= atMs
      ? 'expired' : l.status,
    expiresAt: new Date(Number(l.expires_at)).toISOString(),
    createdAt: new Date(Number(l.created_at)).toISOString(),
  };
}

async function publicTrade(trade, atMs) {
  const items = await store.tradeItems(trade.id);
  const mapItems = (ownerId) => items
    .filter((i) => Number(i.owner_id) === Number(ownerId))
    .map((i) => ({
      itemId: Number(i.item_id), name: i.item_name || null,
      category: i.category || null, quality: i.quality || null,
      quantity: Number(i.quantity),
      durabilityPercent: Number(i.durability_percent ?? 100),
      escrowed: !!Number(i.escrowed),
    }));
  return {
    id: Number(trade.id),
    initiatorId: Number(trade.initiator_id),
    recipientId: Number(trade.recipient_id),
    status: trade.status,
    initiatorCoins: Number(trade.initiator_coins),
    recipientCoins: Number(trade.recipient_coins),
    initiatorItems: mapItems(trade.initiator_id),
    recipientItems: mapItems(trade.recipient_id),
    initiatorLocked: !!Number(trade.initiator_locked),
    recipientLocked: !!Number(trade.recipient_locked),
    initiatorConfirmed: !!Number(trade.initiator_confirmed),
    recipientConfirmed: !!Number(trade.recipient_confirmed),
    feePercent: Number(trade.fee_percent),
    feeCoins: Number(trade.fee_coins || 0),
    listingId: trade.listing_id == null ? null : Number(trade.listing_id),
    expiresAt: new Date(Number(trade.expires_at)).toISOString(),
    completedAt: trade.completed_at
      ? new Date(Number(trade.completed_at)).toISOString() : null,
    createdAt: new Date(Number(trade.created_at)).toISOString(),
    warnings: TRADE_TERMS,
  };
}

async function tradeEligibility(player, atMs) {
  if (isLocked(player, atMs)) return { status: 423, locked: true };
  if (Number(player.trade_frozen)) {
    return { status: 403, error: {
      ok: false, code: 'TRADE_FROZEN',
      error: 'သင့်အကောင့် Trade လုပ်ခွင့် ရပ်ဆိုင်းထားပါသည်။',
    } };
  }
  const settings = await tradeSettings();
  const level = progressOf(player).unlocked;
  if (level < settings.minLevel) {
    return { status: 403, error: {
      ok: false, code: 'TRADE_LEVEL_REQUIRED',
      error: 'Trade လုပ်ရန် အဆင့် ' + settings.minLevel + ' လိုအပ်ပါသည်။',
      requiredLevel: settings.minLevel, playerLevel: level,
    } };
  }
  const ageMs = atMs - Number(player.created_at);
  if (ageMs < settings.newAccountCooldownHours * 60 * 60 * 1000) {
    return { status: 403, error: {
      ok: false, code: 'TRADE_COOLDOWN',
      error: 'အကောင့်အသစ်များအတွက် Trade စောင့်ဆိုင်းချိန် ရှိပါသည်။',
      cooldownHours: settings.newAccountCooldownHours,
    } };
  }
  return { settings };
}

function withTwoPlayerLocks(a, b, fn) {
  const [first, second] = Number(a) < Number(b) ? [a, b] : [b, a];
  if (Number(first) === Number(second)) return withPlayerLock(first, fn);
  return withPlayerLock(first, () => withPlayerLock(second, fn));
}

async function expireListings(atMs) {
  const listings = await store.listListings('active');
  for (const l of listings) {
    if (Number(l.expires_at) > atMs) continue;
    await withPlayerLock(l.seller_id, async () => {
      const fresh = await store.listingById(l.id);
      if (!fresh || fresh.status !== 'active') return;
      const inv = await store.inventoryRow(l.seller_id, l.item_id);
      if (inv) {
        await store.setReservedQty(l.seller_id, l.item_id,
          Math.max(0, Number(inv.reserved_quantity || 0) - Number(l.quantity)),
          atMs);
      }
      await store.updateListingStatus(l.id, 'expired', atMs);
    });
  }
}

// Release escrowed coins/items for whichever sides locked. Caller must
// hold both players' locks (or the single relevant lock for expiry).
async function releaseTradeEscrow(trade, atMs, reason) {
  const items = await store.tradeItems(trade.id);
  for (const item of items) {
    if (!Number(item.escrowed)) continue;
    const inv = await store.inventoryRow(item.owner_id, item.item_id);
    if (inv) {
      await store.setReservedQty(item.owner_id, item.item_id,
        Math.max(0, Number(inv.reserved_quantity || 0) - Number(item.quantity)),
        atMs);
    }
  }
  await store.setTradeItemsEscrowed(trade.id, null, false);
  const refunds = [];
  if (Number(trade.initiator_locked) && Number(trade.initiator_coins) > 0) {
    refunds.push({ playerId: trade.initiator_id, amount: Number(trade.initiator_coins) });
  }
  if (Number(trade.recipient_locked) && Number(trade.recipient_coins) > 0) {
    refunds.push({ playerId: trade.recipient_id, amount: Number(trade.recipient_coins) });
  }
  for (const refund of refunds) {
    const player = await store.playerById(refund.playerId);
    if (!player) continue;
    const balanceAfter = goldCoinsOf(player) + refund.amount;
    await store.updatePlayerAdmin(player.id, {
      gold_coins: balanceAfter, coins: balanceAfter,
    }, atMs);
    await store.insertCoinTransaction({
      playerId: player.id, type: 'trade_escrow_release',
      amount: refund.amount, balanceAfter, level: null, phoneTier: null,
      reason: 'trade_escrow_release:' + trade.id + ':' + reason,
      clientResultId: null, createdAt: atMs,
    });
  }
}

async function expireTradeIfNeeded(trade, atMs) {
  if (!trade || ['completed', 'cancelled', 'expired', 'reversed']
      .includes(trade.status)) return trade;
  if (Number(trade.expires_at) > atMs) return trade;
  await releaseTradeEscrow(trade, atMs, 'expired');
  return store.updateTrade(trade.id, {
    status: 'expired', initiator_locked: 0, recipient_locked: 0,
    initiator_confirmed: 0, recipient_confirmed: 0,
  }, atMs);
}

function parseTradeItemsInput(raw, field) {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > 10) {
    throw new ValidationError(field + ' must be an array of up to 10 items');
  }
  const merged = new Map();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      throw new ValidationError(field + ' entries must be objects');
    }
    const itemId = boundedInt(entry.itemId, 1, 1000000000, field + '.itemId');
    const quantity = boundedInt(entry.quantity, 1, 99, field + '.quantity');
    if (itemId === undefined || quantity === undefined) {
      throw new ValidationError(field + ' entries need itemId and quantity');
    }
    merged.set(itemId, (merged.get(itemId) || 0) + quantity);
  }
  return [...merged.entries()].map(([itemId, quantity]) => ({ itemId, quantity }));
}

// Snapshot durability from the owner's inventory (or shop item if the
// requested side does not own it yet — lock-time validation will catch it).
async function snapshotTradeItems(ownerId, items) {
  const out = [];
  for (const item of items) {
    const inv = await store.inventoryRow(ownerId, item.itemId);
    out.push({
      ownerId, itemId: item.itemId, quantity: item.quantity,
      durabilityPercent: inv ? Number(inv.durability_percent ?? 100) : 100,
    });
  }
  return out;
}

app.get('/api/trade/listings', asyncHandler(async (req, res) => {
  const atMs = nowMs();
  await expireListings(atMs);
  let listings = await store.listListings('active');
  const category = String(req.query.category || '').trim();
  const quality = String(req.query.quality || '').trim().toLowerCase();
  const q = String(req.query.q || '').trim().toLowerCase();
  if (category) listings = listings.filter((l) => l.category === category);
  if (quality) listings = listings.filter((l) => l.quality === quality);
  if (q) listings = listings.filter((l) =>
    String(l.item_name || '').toLowerCase().includes(q) ||
    String(l.wanted_description || '').toLowerCase().includes(q));
  res.json({
    ok: true,
    listings: listings.map((l) => publicListing(l, atMs)),
    warnings: TRADE_TERMS,
  });
}));

app.post('/api/trade/listings', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  if (!actionRateOk('listing:' + authed.id, 30, 60 * 60 * 1000)) {
    return rateLimited(res);
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  let itemId, quantity, askingCoins;
  try {
    itemId = boundedInt(body.itemId, 1, 1000000000, 'itemId');
    quantity = boundedInt(body.quantity, 1, 99, 'quantity');
    askingCoins = boundedInt(body.askingCoins, 0, 100000000, 'askingCoins');
    if (itemId === undefined) throw new ValidationError('itemId is required');
    if (quantity === undefined) quantity = 1;
    if (askingCoins === undefined) askingCoins = 0;
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  const wanted = String(body.wantedDescription || '').trim().slice(0, 300);
  if (!askingCoins && !wanted) {
    return res.status(400).json({
      ok: false, error: 'askingCoins သို့မဟုတ် wantedDescription ထည့်ရပါမည်။',
    });
  }
  await withPlayerLock(authed.id, async () => {
    const atMs = nowMs();
    const player = await store.playerById(authed.id);
    const elig = await tradeEligibility(player, atMs);
    if (elig.locked) return lockedResponse(res, player, atMs);
    if (elig.error) return res.status(elig.status).json(elig.error);
    const item = await store.shopItemById(itemId);
    if (!item) return res.status(404).json({ ok: false, error: 'ပစ္စည်း မတွေ့ပါ။' });
    const inv = await store.inventoryRow(player.id, itemId);
    const available = inv
      ? Number(inv.quantity) - Number(inv.reserved_quantity || 0) : 0;
    if (available < quantity) {
      return res.status(400).json({
        ok: false, code: 'ITEM_NOT_AVAILABLE',
        error: 'ရောင်းရန် ပစ္စည်း မလုံလောက်ပါ (သိမ်းထားသော ပစ္စည်း ဖြစ်နိုင်ပါသည်)။',
        available,
      });
    }
    const durability = Number(inv.durability_percent ?? 100);
    if (durability <= 0) {
      return res.status(400).json({
        ok: false, code: 'ITEM_BROKEN',
        error: 'ပျက်နေသော ပစ္စည်းကို Trade မလုပ်နိုင်ပါ။ Maintain လုပ်ပါ။',
      });
    }
    await store.setReservedQty(player.id, itemId,
      Number(inv.reserved_quantity || 0) + quantity, atMs);
    const listing = await store.createListing({
      sellerId: player.id, itemId, quantity, askingCoins,
      wantedDescription: wanted, durabilityPercent: durability,
      expiresAt: atMs + 7 * 24 * 60 * 60 * 1000,
    }, atMs);
    res.status(201).json({
      ok: true, listing: publicListing(listing, atMs), warnings: TRADE_TERMS,
    });
  });
}));

app.post('/api/trade/listings/:id/cancel', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const listing0 = await store.listingById(parseInt(req.params.id, 10));
  if (!listing0) return res.status(404).json({ ok: false, error: 'Listing မတွေ့ပါ။' });
  if (Number(listing0.seller_id) !== Number(authed.id)) {
    return res.status(403).json({ ok: false, error: 'မိမိ Listing ကိုသာ ပယ်ဖျက်နိုင်ပါသည်။' });
  }
  await withPlayerLock(authed.id, async () => {
    const atMs = nowMs();
    const listing = await store.listingById(listing0.id);
    if (listing.status !== 'active') {
      return res.json({ ok: true, listing: publicListing(listing, atMs) });
    }
    const inv = await store.inventoryRow(listing.seller_id, listing.item_id);
    if (inv) {
      await store.setReservedQty(listing.seller_id, listing.item_id,
        Math.max(0, Number(inv.reserved_quantity || 0) - Number(listing.quantity)),
        atMs);
    }
    const updated = await store.updateListingStatus(listing.id, 'cancelled', atMs);
    res.json({ ok: true, listing: publicListing(updated, atMs) });
  });
}));

// Instant buy of a listing at its asking coin price (fee applies).
app.post('/api/trade/listings/:id/buy', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const listing0 = await store.listingById(parseInt(req.params.id, 10));
  if (!listing0) return res.status(404).json({ ok: false, error: 'Listing မတွေ့ပါ။' });
  if (Number(listing0.seller_id) === Number(authed.id)) {
    return res.status(400).json({ ok: false, error: 'မိမိပစ္စည်းကို မိမိ ဝယ်၍ မရပါ။' });
  }
  await withTwoPlayerLocks(authed.id, listing0.seller_id, async () => {
    const atMs = nowMs();
    await expireListings(atMs);
    const listing = await store.listingById(listing0.id);
    if (!listing || listing.status !== 'active') {
      return res.status(400).json({ ok: false, error: 'Listing မရှိတော့ပါ။' });
    }
    if (!Number(listing.asking_coins)) {
      return res.status(400).json({
        ok: false, code: 'BARTER_ONLY',
        error: 'ဤ Listing သည် ပစ္စည်းချင်း လဲလှယ်ရန်သာ ဖြစ်ပါသည်။ Trade offer ပို့ပါ။',
      });
    }
    const buyer = await store.playerById(authed.id);
    const seller = await store.playerById(listing.seller_id);
    for (const party of [buyer, seller]) {
      const elig = await tradeEligibility(party, atMs);
      if (elig.locked) return lockedResponse(res, party, atMs);
      if (elig.error) return res.status(elig.status).json(elig.error);
    }
    if (await store.isBlockedEither(buyer.id, seller.id)) {
      return res.status(403).json({ ok: false, code: 'BLOCKED', error: 'Trade လုပ်၍ မရပါ။' });
    }
    const price = Number(listing.asking_coins);
    if (goldCoinsOf(buyer) < price) {
      return res.status(400).json({
        ok: false, code: 'INSUFFICIENT_COINS', error: 'Gold Coin မလုံလောက်ပါ။',
        goldCoins: goldCoinsOf(buyer), total: price,
      });
    }
    const sellerInv = await store.inventoryRow(seller.id, listing.item_id);
    if (!sellerInv || Number(sellerInv.quantity) < Number(listing.quantity) ||
        Number(sellerInv.reserved_quantity || 0) < Number(listing.quantity)) {
      return res.status(409).json({
        ok: false, code: 'ITEM_NOT_AVAILABLE', error: 'ပစ္စည်း မရှိတော့ပါ။',
      });
    }
    const settings = await tradeSettings();
    const fee = Math.ceil(price * settings.feePercent / 100);
    const buyerBalance = goldCoinsOf(buyer) - price;
    const sellerBalance = goldCoinsOf(seller) + (price - fee);
    await store.updatePlayerAdmin(buyer.id, {
      gold_coins: buyerBalance, coins: buyerBalance,
    }, atMs);
    await store.updatePlayerAdmin(seller.id, {
      gold_coins: sellerBalance, coins: sellerBalance,
    }, atMs);
    await store.insertCoinTransaction({
      playerId: buyer.id, type: 'trade_buy', amount: -price,
      balanceAfter: buyerBalance, level: null, phoneTier: null,
      reason: 'listing_buy:' + listing.id, clientResultId: null, createdAt: atMs,
    });
    await store.insertCoinTransaction({
      playerId: seller.id, type: 'trade_sell', amount: price - fee,
      balanceAfter: sellerBalance, level: null, phoneTier: null,
      reason: 'listing_sell:' + listing.id + ':fee' + fee,
      clientResultId: null, createdAt: atMs,
    });
    await store.setInventoryQty(seller.id, listing.item_id,
      Number(sellerInv.quantity) - Number(listing.quantity),
      Number(sellerInv.durability_percent ?? 100), atMs);
    await store.setReservedQty(seller.id, listing.item_id,
      Number(sellerInv.reserved_quantity || 0) - Number(listing.quantity), atMs);
    const buyerInv = await store.inventoryRow(buyer.id, listing.item_id);
    if (buyerInv) {
      const newQty = Number(buyerInv.quantity) + Number(listing.quantity);
      const newDur = Math.round(
        (Number(buyerInv.durability_percent ?? 100) * Number(buyerInv.quantity) +
         Number(listing.durability_percent) * Number(listing.quantity)) / newQty);
      await store.setInventoryQty(buyer.id, listing.item_id, newQty, newDur, atMs);
    } else {
      await store.setInventoryQty(buyer.id, listing.item_id,
        Number(listing.quantity), Number(listing.durability_percent), atMs);
    }
    const updated = await store.updateListingStatus(listing.id, 'sold', atMs);
    res.json({
      ok: true, listing: publicListing(updated, atMs),
      goldCoins: buyerBalance, feeCoins: fee, warnings: TRADE_TERMS,
    });
  });
}));

async function parseTradeTerms(body, initiatorId, recipientId) {
  const initiatorItems = parseTradeItemsInput(body.initiatorItems, 'initiatorItems');
  const recipientItems = parseTradeItemsInput(body.recipientItems, 'recipientItems');
  const initiatorCoins = boundedInt(body.initiatorCoins, 0, 100000000, 'initiatorCoins') || 0;
  const recipientCoins = boundedInt(body.recipientCoins, 0, 100000000, 'recipientCoins') || 0;
  if (!initiatorItems.length && !recipientItems.length &&
      !initiatorCoins && !recipientCoins) {
    throw new ValidationError('trade must include items or coins');
  }
  for (const item of [...initiatorItems, ...recipientItems]) {
    if (!(await store.shopItemById(item.itemId))) {
      throw new ValidationError('unknown itemId ' + item.itemId);
    }
  }
  return {
    initiatorCoins, recipientCoins,
    items: [
      ...(await snapshotTradeItems(initiatorId, initiatorItems)),
      ...(await snapshotTradeItems(recipientId, recipientItems)),
    ],
  };
}

app.post('/api/trade/offers', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  if (!actionRateOk('trade-offer:' + authed.id, 30, 60 * 60 * 1000)) {
    return rateLimited(res);
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  let recipientId = boundedInt(body.recipientId, 1, 1000000000, 'recipientId');
  let listingId = boundedInt(body.listingId, 1, 1000000000, 'listingId') || null;
  if (listingId) {
    const listing = await store.listingById(listingId);
    if (!listing || listing.status !== 'active') {
      return res.status(404).json({ ok: false, error: 'Listing မတွေ့ပါ။' });
    }
    recipientId = Number(listing.seller_id);
  }
  if (!recipientId) {
    return res.status(400).json({ ok: false, error: 'recipientId လိုအပ်ပါသည်။' });
  }
  if (Number(recipientId) === Number(authed.id)) {
    return res.status(400).json({ ok: false, error: 'မိမိကိုယ်ကို Trade လုပ်၍ မရပါ။' });
  }
  const recipient = await store.playerById(recipientId);
  if (!recipient || Number(recipient.disabled) || Number(recipient.suspended)) {
    return res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
  }
  if (await store.isBlockedEither(authed.id, recipientId)) {
    return res.status(403).json({ ok: false, code: 'BLOCKED', error: 'Trade လုပ်၍ မရပါ။' });
  }
  await withTwoPlayerLocks(authed.id, recipientId, async () => {
    const atMs = nowMs();
    const initiator = await store.playerById(authed.id);
    const elig = await tradeEligibility(initiator, atMs);
    if (elig.locked) return lockedResponse(res, initiator, atMs);
    if (elig.error) return res.status(elig.status).json(elig.error);
    let terms;
    try {
      terms = await parseTradeTerms(body, authed.id, recipientId);
    } catch (e) {
      if (e instanceof ValidationError) {
        return res.status(400).json({ ok: false, error: e.message });
      }
      throw e;
    }
    const settings = await tradeSettings();
    const trade = await store.createTrade({
      initiatorId: authed.id, recipientId,
      initiatorCoins: terms.initiatorCoins,
      recipientCoins: terms.recipientCoins,
      feePercent: settings.feePercent, listingId,
      expiresAt: atMs + 48 * 60 * 60 * 1000,
    }, terms.items, atMs);
    res.status(201).json({
      ok: true, trade: await publicTrade(trade, atMs), warnings: TRADE_TERMS,
    });
  });
}));

app.get('/api/me/trades', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const atMs = nowMs();
  const trades = await store.tradesOfPlayer(authed.id);
  const out = [];
  for (const t of trades) {
    const fresh = await withTwoPlayerLocks(t.initiator_id, t.recipient_id,
      async () => expireTradeIfNeeded(await store.tradeById(t.id), atMs));
    out.push(await publicTrade(fresh, atMs));
  }
  res.json({ ok: true, trades: out, warnings: TRADE_TERMS });
}));

async function tradePartyContext(req, res) {
  const authed = await playerFromReq(req);
  if (!authed) {
    res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
    return null;
  }
  const trade = await store.tradeById(parseInt(req.params.id, 10));
  if (!trade) {
    res.status(404).json({ ok: false, error: 'Trade မတွေ့ပါ။' });
    return null;
  }
  if (Number(trade.initiator_id) !== Number(authed.id) &&
      Number(trade.recipient_id) !== Number(authed.id)) {
    res.status(403).json({ ok: false, error: 'ဤ Trade တွင် ပါဝင်သူ မဟုတ်ပါ။' });
    return null;
  }
  return { authed, trade };
}

app.get('/api/trade/offers/:id', asyncHandler(async (req, res) => {
  const ctx = await tradePartyContext(req, res);
  if (!ctx) return;
  const atMs = nowMs();
  const trade = await withTwoPlayerLocks(
    ctx.trade.initiator_id, ctx.trade.recipient_id,
    async () => expireTradeIfNeeded(await store.tradeById(ctx.trade.id), atMs));
  res.json({ ok: true, trade: await publicTrade(trade, atMs) });
}));

// Counter-offer: replace all terms. Any change releases escrow and
// resets both locks/confirmations.
app.post('/api/trade/offers/:id/counter', asyncHandler(async (req, res) => {
  const ctx = await tradePartyContext(req, res);
  if (!ctx) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  await withTwoPlayerLocks(ctx.trade.initiator_id, ctx.trade.recipient_id,
    async () => {
      const atMs = nowMs();
      let trade = await expireTradeIfNeeded(
        await store.tradeById(ctx.trade.id), atMs);
      if (['completed', 'cancelled', 'expired', 'reversed'].includes(trade.status)) {
        return res.status(400).json({
          ok: false, error: 'ဤ Trade ပိတ်ပြီးသား ဖြစ်ပါသည်။',
          trade: await publicTrade(trade, atMs),
        });
      }
      const me = await store.playerById(ctx.authed.id);
      const elig = await tradeEligibility(me, atMs);
      if (elig.locked) return lockedResponse(res, me, atMs);
      if (elig.error) return res.status(elig.status).json(elig.error);
      let terms;
      try {
        terms = await parseTradeTerms(
          body, trade.initiator_id, trade.recipient_id);
      } catch (e) {
        if (e instanceof ValidationError) {
          return res.status(400).json({ ok: false, error: e.message });
        }
        throw e;
      }
      await releaseTradeEscrow(trade, atMs, 'counter');
      await store.replaceTradeItems(trade.id, terms.items);
      trade = await store.updateTrade(trade.id, {
        status: 'countered',
        initiator_coins: terms.initiatorCoins,
        recipient_coins: terms.recipientCoins,
        initiator_locked: 0, recipient_locked: 0,
        initiator_confirmed: 0, recipient_confirmed: 0,
        expires_at: atMs + 48 * 60 * 60 * 1000,
      }, atMs);
      res.json({ ok: true, trade: await publicTrade(trade, atMs) });
    });
}));

// Lock my side into escrow: coins are deducted, items reserved.
app.post('/api/trade/offers/:id/lock', asyncHandler(async (req, res) => {
  const ctx = await tradePartyContext(req, res);
  if (!ctx) return;
  await withTwoPlayerLocks(ctx.trade.initiator_id, ctx.trade.recipient_id,
    async () => {
      const atMs = nowMs();
      let trade = await expireTradeIfNeeded(
        await store.tradeById(ctx.trade.id), atMs);
      if (['completed', 'cancelled', 'expired', 'reversed'].includes(trade.status)) {
        return res.status(400).json({
          ok: false, error: 'ဤ Trade ပိတ်ပြီးသား ဖြစ်ပါသည်။',
          trade: await publicTrade(trade, atMs),
        });
      }
      const isInitiator = Number(trade.initiator_id) === Number(ctx.authed.id);
      const alreadyLocked = isInitiator
        ? Number(trade.initiator_locked) : Number(trade.recipient_locked);
      if (alreadyLocked) {
        return res.json({ ok: true, trade: await publicTrade(trade, atMs) });
      }
      const me = await store.playerById(ctx.authed.id);
      const other = await store.playerById(
        isInitiator ? trade.recipient_id : trade.initiator_id);
      for (const party of [me, other]) {
        const elig = await tradeEligibility(party, atMs);
        if (elig.locked) return lockedResponse(res, party, atMs);
        if (elig.error) return res.status(elig.status).json(elig.error);
      }
      if (await store.isBlockedEither(me.id, other.id)) {
        return res.status(403).json({ ok: false, code: 'BLOCKED', error: 'Trade လုပ်၍ မရပါ။' });
      }
      const myCoins = isInitiator
        ? Number(trade.initiator_coins) : Number(trade.recipient_coins);
      if (goldCoinsOf(me) < myCoins) {
        return res.status(400).json({
          ok: false, code: 'INSUFFICIENT_COINS', error: 'Gold Coin မလုံလောက်ပါ။',
          goldCoins: goldCoinsOf(me), total: myCoins,
        });
      }
      const items = (await store.tradeItems(trade.id))
        .filter((i) => Number(i.owner_id) === Number(me.id));
      for (const item of items) {
        const inv = await store.inventoryRow(me.id, item.item_id);
        const available = inv
          ? Number(inv.quantity) - Number(inv.reserved_quantity || 0) : 0;
        if (available < Number(item.quantity)) {
          return res.status(400).json({
            ok: false, code: 'ITEM_NOT_AVAILABLE',
            error: 'Trade ပစ္စည်း မလုံလောက်ပါ (အခြားနေရာတွင် သိမ်းထားနိုင်ပါသည်)။',
            itemId: Number(item.item_id), available,
          });
        }
        if (Number(inv.durability_percent ?? 100) <= 0) {
          return res.status(400).json({
            ok: false, code: 'ITEM_BROKEN',
            error: 'ပျက်နေသော ပစ္စည်းကို Trade မလုပ်နိုင်ပါ။',
            itemId: Number(item.item_id),
          });
        }
        // Refresh durability snapshot at lock time.
        item.durability_percent = Number(inv.durability_percent ?? 100);
      }
      // Apply escrow.
      for (const item of items) {
        const inv = await store.inventoryRow(me.id, item.item_id);
        await store.setReservedQty(me.id, item.item_id,
          Number(inv.reserved_quantity || 0) + Number(item.quantity), atMs);
      }
      await store.setTradeItemsEscrowed(trade.id, me.id, true);
      if (myCoins > 0) {
        const balanceAfter = goldCoinsOf(me) - myCoins;
        await store.updatePlayerAdmin(me.id, {
          gold_coins: balanceAfter, coins: balanceAfter,
        }, atMs);
        await store.insertCoinTransaction({
          playerId: me.id, type: 'trade_escrow_lock', amount: -myCoins,
          balanceAfter, level: null, phoneTier: null,
          reason: 'trade_escrow_lock:' + trade.id,
          clientResultId: null, createdAt: atMs,
        });
      }
      const bothLocked = isInitiator
        ? Number(trade.recipient_locked) : Number(trade.initiator_locked);
      trade = await store.updateTrade(trade.id, {
        status: bothLocked ? 'locked' : trade.status,
        ...(isInitiator ? { initiator_locked: 1 } : { recipient_locked: 1 }),
      }, atMs);
      res.json({ ok: true, trade: await publicTrade(trade, atMs) });
    });
}));

// Final confirmation. When both sides confirm, the swap executes
// atomically. Confirming again after completion is idempotent.
app.post('/api/trade/offers/:id/confirm', asyncHandler(async (req, res) => {
  const ctx = await tradePartyContext(req, res);
  if (!ctx) return;
  await withTwoPlayerLocks(ctx.trade.initiator_id, ctx.trade.recipient_id,
    async () => {
      const atMs = nowMs();
      let trade = await expireTradeIfNeeded(
        await store.tradeById(ctx.trade.id), atMs);
      if (trade.status === 'completed') {
        return res.json({
          ok: true, alreadyCompleted: true,
          trade: await publicTrade(trade, atMs),
        });
      }
      if (['cancelled', 'expired', 'reversed'].includes(trade.status)) {
        return res.status(400).json({
          ok: false, error: 'ဤ Trade ပိတ်ပြီးသား ဖြစ်ပါသည်။',
          trade: await publicTrade(trade, atMs),
        });
      }
      if (!Number(trade.initiator_locked) || !Number(trade.recipient_locked)) {
        return res.status(400).json({
          ok: false, code: 'NOT_LOCKED',
          error: 'နှစ်ဖက်လုံး Lock လုပ်ပြီးမှ အတည်ပြုနိုင်ပါသည်။',
          trade: await publicTrade(trade, atMs),
        });
      }
      const isInitiator = Number(trade.initiator_id) === Number(ctx.authed.id);
      trade = await store.updateTrade(trade.id, {
        ...(isInitiator
          ? { initiator_confirmed: 1 } : { recipient_confirmed: 1 }),
      }, atMs);
      if (!Number(trade.initiator_confirmed) ||
          !Number(trade.recipient_confirmed)) {
        return res.json({ ok: true, trade: await publicTrade(trade, atMs) });
      }
      // Both confirmed: execute atomically, validating escrow at execution.
      const items = await store.tradeItems(trade.id);
      const feePercent = Number(trade.fee_percent);
      const feeFromInitiator = Math.ceil(
        Number(trade.initiator_coins) * feePercent / 100);
      const feeFromRecipient = Math.ceil(
        Number(trade.recipient_coins) * feePercent / 100);
      const plan = {
        tradeId: trade.id,
        now: atMs,
        feeCoins: feeFromInitiator + feeFromRecipient,
        itemTransfers: items.map((i) => ({
          fromId: Number(i.owner_id),
          toId: Number(i.owner_id) === Number(trade.initiator_id)
            ? Number(trade.recipient_id) : Number(trade.initiator_id),
          itemId: Number(i.item_id),
          quantity: Number(i.quantity),
          durabilityPercent: Number(i.durability_percent ?? 100),
        })),
        coinCredits: [
          { playerId: Number(trade.recipient_id),
            amount: Number(trade.initiator_coins) - feeFromInitiator,
            reason: 'trade_settlement:' + trade.id + ':fee' + feeFromInitiator,
            clientResultId: 'trade-' + trade.id + '-recipient' },
          { playerId: Number(trade.initiator_id),
            amount: Number(trade.recipient_coins) - feeFromRecipient,
            reason: 'trade_settlement:' + trade.id + ':fee' + feeFromRecipient,
            clientResultId: 'trade-' + trade.id + '-initiator' },
        ],
      };
      try {
        const result = await store.executeTradeSwap(plan);
        trade = await store.tradeById(trade.id);
        return res.json({
          ok: true, alreadyCompleted: !!result.alreadyCompleted,
          trade: await publicTrade(trade, atMs),
        });
      } catch (e) {
        // Escrow missing at execution: release everything safely.
        await flagAnomaly(ctx.authed.id, 'trade_escrow_missing', 'high',
          { tradeId: Number(trade.id) });
        const fresh = await store.tradeById(trade.id);
        await releaseTradeEscrow(fresh, atMs, 'execution_failed');
        trade = await store.updateTrade(trade.id, {
          status: 'cancelled', initiator_locked: 0, recipient_locked: 0,
          initiator_confirmed: 0, recipient_confirmed: 0,
        }, atMs);
        return res.status(409).json({
          ok: false, code: 'ESCROW_MISSING',
          error: 'Trade ပစ္စည်း/ငွေ မပြည့်စုံသဖြင့် ပယ်ဖျက်ပြီး Escrow ပြန်ပေးထားပါသည်။',
          trade: await publicTrade(trade, atMs),
        });
      }
    });
}));

app.post('/api/trade/offers/:id/cancel', asyncHandler(async (req, res) => {
  const ctx = await tradePartyContext(req, res);
  if (!ctx) return;
  await withTwoPlayerLocks(ctx.trade.initiator_id, ctx.trade.recipient_id,
    async () => {
      const atMs = nowMs();
      let trade = await expireTradeIfNeeded(
        await store.tradeById(ctx.trade.id), atMs);
      if (['completed', 'reversed'].includes(trade.status)) {
        return res.status(400).json({
          ok: false, error: 'ပြီးမြောက်သော Trade ကို ပယ်ဖျက်၍ မရပါ။',
          trade: await publicTrade(trade, atMs),
        });
      }
      if (trade.status !== 'cancelled' && trade.status !== 'expired') {
        await releaseTradeEscrow(trade, atMs, 'cancelled');
        trade = await store.updateTrade(trade.id, {
          status: 'cancelled', initiator_locked: 0, recipient_locked: 0,
          initiator_confirmed: 0, recipient_confirmed: 0,
        }, atMs);
      }
      res.json({ ok: true, trade: await publicTrade(trade, atMs) });
    });
}));

app.post('/api/trade/report', asyncHandler(async (req, res) => {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const reportedId = boundedInt(body.reportedId, 1, 1000000000, 'reportedId');
  const reason = String(body.reason || '').trim().slice(0, 300);
  if (!reportedId || !reason) {
    return res.status(400).json({ ok: false, error: 'reportedId နှင့် reason လိုအပ်ပါသည်။' });
  }
  const id = await store.createTradeReport({
    reporterId: authed.id, reportedId,
    tradeId: boundedInt(body.tradeId, 1, 1000000000, 'tradeId') || null,
    listingId: boundedInt(body.listingId, 1, 1000000000, 'listingId') || null,
    reason,
  }, nowMs());
  await flagAnomaly(reportedId, 'trade_report', 'medium',
    { reporterId: Number(authed.id), reportId: id, reason });
  res.status(201).json({ ok: true, reportId: id });
}));

async function blockAction(req, res, blocked) {
  const authed = await playerFromReq(req);
  if (!authed) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const playerId = boundedInt(body.playerId, 1, 1000000000, 'playerId');
  if (!playerId || Number(playerId) === Number(authed.id)) {
    return res.status(400).json({ ok: false, error: 'playerId မမှန်ပါ။' });
  }
  await store.setBlock(authed.id, playerId, blocked, nowMs());
  if (blocked) {
    const low = Math.min(Number(authed.id), Number(playerId));
    const high = Math.max(Number(authed.id), Number(playerId));
    await store.sqlRun(
      'DELETE FROM friendships WHERE player_low=? AND player_high=?', [low, high]);
    await store.sqlRun(
      `UPDATE friend_requests SET status='cancelled', updated_at=?
       WHERE status='pending' AND ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?))`,
      [nowMs(), authed.id, playerId, playerId, authed.id]);
  }
  res.json({ ok: true, blocked });
}
app.post('/api/trade/block', asyncHandler((req, res) => blockAction(req, res, true)));
app.post('/api/trade/unblock', asyncHandler((req, res) => blockAction(req, res, false)));

// Phone model catalog (public read; admin CRUD below).
app.get('/api/phone-models', asyncHandler(async (req, res) => {
  let models = await store.listPhoneModels(true);
  const brand = String(req.query.brand || '').trim().toLowerCase();
  const era = String(req.query.era || '').trim();
  const tier = String(req.query.tier || req.query.valueTier || '').trim();
  const q = String(req.query.q || '').trim().toLowerCase();
  if (brand) models = models.filter((m) => m.brand.toLowerCase() === brand);
  if (era) models = models.filter((m) => m.era === era);
  if (tier) models = models.filter((m) => m.value_tier === tier);
  if (q) models = models.filter((m) =>
    (m.brand + ' ' + m.model).toLowerCase().includes(q));
  res.json({
    ok: true,
    models: models.map(publicPhoneModel),
    brands: [...new Set(models.map((m) => m.brand))],
    eras: ['2010-2013', '2014-2017', '2018-2020', '2021-2023', '2024-current'],
    disclaimer: PHONE_CATALOG_DISCLAIMER,
  });
}));

app.get('/api/leaderboard', asyncHandler(async (req, res) => {
  const me = await playerFromReq(req);
  const rows = await store.allPlayersForLeaderboard();
  const rankMap = await multiplayer.ranksForPlayers(rows.map((p) => p.id));
  const players = rows.filter((p) => !Number(p.disabled)).map((p) => {
    const prog = progressOf({ ...p, best: '{}', gold_coins: 0, rep: 5, upgrades: '{}' });
    return {
      // Privacy-safe: display name, stars and level progress only.
      // Never phone numbers, Gold Coins, account ids, or other personal data.
      name: p.name,
      gameId: p.game_id || null,
      avatarFrame: p.avatar_frame || null,
      hasPhoto: !!p.profile_photo_mime,
      totalStars: prog.totalStars,
      completed: prog.completed,
      level: Math.min(TOTAL_LEVELS, prog.completed + 1),
      rank: rankMap.get(Number(p.id)) || null,
      isMe: !!(me && Number(me.id) === Number(p.id)),
      _score: p.score || 0,
      updatedAt: Number(p.updated_at) || 0,
    };
  }).sort((a, b) =>
    b.totalStars - a.totalStars || b.completed - a.completed ||
    b._score - a._score || a.updatedAt - b.updatedAt
  ).slice(0, 50).map(({ updatedAt, _score, ...rest }) => rest);
  res.json({ ok: true, players });
}));

// Certificate: eligible only when level 100 is completed (which, with
// sequential unlocking, means all 100 levels are complete). The name on the
// certificate is the registered account name. Each certificate gets a
// random verification code that anyone can check publicly (name/stars/date
// only — never phone or account data).
function newCertificateCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no look-alike chars
  const bytes = crypto.randomBytes(12);
  let out = '';
  for (let i = 0; i < 12; i++) {
    if (i > 0 && i % 4 === 0) out += '-';
    out += alphabet[bytes[i] % alphabet.length];
  }
  return 'PRG-' + out;
}

app.get('/api/certificate', asyncHandler(async (req, res) => {
  const player = await playerFromReq(req);
  if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const prog = progressOf(player);
  if (Number(player.cert_revoked)) {
    return res.status(403).json({
      ok: false, eligible: false, revoked: true,
      error: 'လက်မှတ်ကို စီမံသူက ပယ်ဖျက်ထားပါသည်။',
    });
  }
  const eligible = prog.completed >= TOTAL_LEVELS && !!prog.stars[TOTAL_LEVELS - 1];
  if (!eligible) {
    return res.status(403).json({
      ok: false,
      eligible: false,
      completed: prog.completed,
      totalLevels: TOTAL_LEVELS,
      error: 'အဆင့် ၁၀၀ အားလုံး ပြီးမြောက်မှ လက်မှတ် ရရှိပါမည်။',
    });
  }
  let fresh = player;
  if (!player.cert_issued_at || !player.cert_code) {
    fresh = await store.setCertificate(player.id, nowMs(), newCertificateCode());
  }
  const issuedAt = Number(fresh.cert_issued_at) || nowMs();
  res.json({
    ok: true,
    eligible: true,
    certificate: {
      gameName: 'FixMaster',
      gameSubtitle: 'ဖုန်းပြုပြင်ရေးဂိမ်း',
      title: 'FixMaster — ဖုန်းပြုပြင်ရေးဂိမ်း Certificate',
      name: player.name,
      totalStars: prog.totalStars,
      maxStars: MAX_TOTAL_STARS,
      completedLevels: prog.completed,
      totalLevels: TOTAL_LEVELS,
      score: prog.score,
      issuedAt: new Date(issuedAt).toISOString(),
      certificateId: fresh.cert_code,
      verificationCode: fresh.cert_code,
    },
  });
}));

// Public certificate verification by code. Returns only what is printed on
// the certificate itself; no phone, no account id, nothing else.
const verifyRateLimit = makeRateLimit(60, 'ခဏစောင့်ပြီး ထပ်ကြိုးစားပါ။');
app.get('/api/certificate/verify/:code', verifyRateLimit, asyncHandler(async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase().slice(0, 40);
  if (!/^PRG-[A-Z0-9-]{8,20}$/.test(code)) {
    return res.status(404).json({ ok: false, valid: false, error: 'လက်မှတ် ကုဒ် မမှန်ပါ။' });
  }
  const player = await store.playerByCertCode(code);
  if (!player || Number(player.disabled)) {
    return res.status(404).json({ ok: false, valid: false, error: 'ဤကုဒ်ဖြင့် လက်မှတ် မတွေ့ပါ။' });
  }
  if (Number(player.cert_revoked)) {
    return res.status(404).json({
      ok: false, valid: false, revoked: true,
      error: 'ဤလက်မှတ်ကို ပယ်ဖျက်ထားပါသည်။',
    });
  }
  const prog = progressOf(player);
  res.json({
    ok: true,
    valid: true,
    certificate: {
      gameName: 'FixMaster',
      gameSubtitle: 'ဖုန်းပြုပြင်ရေးဂိမ်း',
      title: 'FixMaster — ဖုန်းပြုပြင်ရေးဂိမ်း Certificate',
      name: player.name,
      totalStars: prog.totalStars,
      maxStars: MAX_TOTAL_STARS,
      completedLevels: prog.completed,
      totalLevels: TOTAL_LEVELS,
      issuedAt: player.cert_issued_at
        ? new Date(Number(player.cert_issued_at)).toISOString() : null,
      verificationCode: code,
    },
  });
}));

// Content version manifest for game/manual updates. The APK/game compares
// these versions with what it has and refreshes content when they differ.
// Also carries the live economy config (tiers/lock/tutorial rule) and the
// owner's active announcement, if any. Always allowed, even while locked.
// Public app-version check for the installed Android app. Values live
// in the config table (key 'app_version', JSON) so future updates need
// no code change; defaults below apply until the owner overrides them.
const APP_VERSION_DEFAULTS = {
  versionCode: 20,
  versionName: '3.2-native',
  apkUrl: 'https://drive.google.com/uc?id=1u3mReZVsBOIF5t1Aqoe6GL2mUxWv9OxG&export=download',
  notesMy: 'ပြစ်ဒဏ်စနစ် အမှန်တကယ် အလုပ်လုပ်ပြီ (အမှား ၃ ကြိမ် = ' +
    'ပွဲထဲမှထွက် + ၁ နာရီ ပိတ်)၊ Free Repair တွင် ကိုယ်တိုင် ' +
    'ဖုန်းဖျက်ဆီးပြီးမှ ပြင်ရမည် (မီးခြစ်/တူ/ရေ/အပူ/ကွေးညွှတ်)',
  mandatory: false,
  minSupportedVersionCode: 19,
};
// ---- In-app update management (app_updates) ----
// Admin creates a draft, publishes it, and GET /api/app-version then
// serves it instead of the config defaults above. Rollout: when the
// client sends ?gameId= or ?device=, a deterministic hash bucket
// (0-99) decides inclusion; bucket >= rolloutPercent (and not a force
// update) returns updateAvailable:false with versionCode:0 so the
// client's "server versionCode > current" check stays false. With no
// identifier param the update is reported as available (so Admin can
// test the published payload) and rolloutPercent is included.
function publicAppUpdate(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    versionCode: Number(row.version_code),
    versionName: row.version_name,
    changelogMy: row.changelog_my || '',
    notesMy: row.changelog_my || '',
    apkUrl: row.apk_url,
    forceUpdate: !!Number(row.force_update),
    mandatory: !!Number(row.force_update),
    rolloutPercent: Number(row.rollout_percent),
    rollout: Number(row.rollout_percent),
    changelog: row.changelog_my || '',
    status: row.status,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: row.updated_at
      ? new Date(Number(row.updated_at)).toISOString() : null,
    publishedAt: row.published_at
      ? new Date(Number(row.published_at)).toISOString() : null,
    createdBy: row.created_by || null,
  };
}
async function latestPublishedUpdate() {
  try {
    return await store.sqlGet(
      `SELECT * FROM app_updates WHERE status='published'
       ORDER BY published_at DESC, id DESC LIMIT 1`);
  } catch { return null; } // table not migrated yet
}
function rolloutBucket(identifier) {
  const h = crypto.createHash('sha256')
    .update('fixmaster-rollout:' + String(identifier)).digest();
  return h.readUInt32BE(0) % 100;
}
// Returns { value } normalized or { error } (Burmese). `existing` is
// the stored row for partial PUT edits.
function validateAppUpdate(body, existing) {
  const b = body && typeof body === 'object' ? body : {};
  const cur = existing ? publicAppUpdate(existing) : {};
  const pick = (...keys) => {
    for (const k of keys) if (b[k] !== undefined) return b[k];
    return undefined;
  };
  const versionCodeRaw = pick('versionCode', 'version_code');
  const versionCode = versionCodeRaw === undefined
    ? cur.versionCode : Number(versionCodeRaw);
  if (!Number.isInteger(versionCode) || versionCode < 1 ||
      versionCode > 1000000000) {
    return { error: 'versionCode သည် အပေါင်းကိန်းပြည့် ဖြစ်ရပါမည်။' };
  }
  const versionNameRaw = pick('versionName', 'version_name');
  const versionName = versionNameRaw === undefined
    ? cur.versionName : String(versionNameRaw).trim();
  if (!versionName || versionName.length > 40) {
    return { error: 'versionName လိုအပ်ပြီး ၄၀ လုံးထက် မကျော်ရပါ။' };
  }
  const changelogRaw = pick('changelogMy', 'changelog_my', 'notesMy',
    'changelog', 'messageMy', 'message');
  const changelogMy = changelogRaw === undefined
    ? (cur.changelogMy || '') : String(changelogRaw).trim();
  if (changelogMy.length > 2000) {
    return { error: 'changelogMy သည် ၂၀၀၀ လုံးထက် မကျော်ရပါ။' };
  }
  const apkRaw = pick('apkUrl', 'apk_url');
  const apkUrl = apkRaw === undefined ? cur.apkUrl : String(apkRaw).trim();
  if (!apkUrl || apkUrl.length > 500 || !/^https:\/\//.test(apkUrl)) {
    return { error: 'apkUrl သည် https:// ဖြင့် စသော လင့်ခ် ဖြစ်ရပါမည်။' };
  }
  const forceRaw = pick('forceUpdate', 'force_update', 'mandatory', 'force');
  const forceUpdate = forceRaw === undefined
    ? !!cur.forceUpdate : !!forceRaw;
  const rolloutRaw = pick('rolloutPercent', 'rollout_percent', 'rollout');
  const rolloutPercent = rolloutRaw === undefined
    ? (cur.rolloutPercent === undefined ? 100 : cur.rolloutPercent)
    : Number(rolloutRaw);
  if (!Number.isInteger(rolloutPercent) || rolloutPercent < 0 ||
      rolloutPercent > 100) {
    return { error: 'rolloutPercent သည် 0–100 အတွင်း ကိန်းပြည့် ' +
      'ဖြစ်ရပါမည်။' };
  }
  return { value: { versionCode, versionName, changelogMy, apkUrl,
    forceUpdate, rolloutPercent } };
}

app.get('/api/app-version', asyncHandler(async (req, res) => {
  let cfg = {};
  try {
    const raw = await store.getConfig('app_version');
    if (raw) cfg = JSON.parse(raw) || {};
  } catch { cfg = {}; }
  const pick = (key, valid) => (valid(cfg[key]) ? cfg[key]
    : APP_VERSION_DEFAULTS[key]);
  const defaults = {
    versionCode: pick('versionCode',
      (v) => Number.isInteger(v) && v > 0),
    versionName: pick('versionName',
      (v) => typeof v === 'string' && v.length > 0),
    apkUrl: pick('apkUrl',
      (v) => typeof v === 'string' && /^https:\/\//.test(v)),
    notesMy: pick('notesMy', (v) => typeof v === 'string'),
    mandatory: pick('mandatory', (v) => typeof v === 'boolean'),
    minSupportedVersionCode: pick('minSupportedVersionCode',
      (v) => Number.isInteger(v) && v > 0),
  };
  const published = await latestPublishedUpdate();
  if (!published) {
    return res.json({ ok: true, ...defaults, updateAvailable: true,
      rolloutPercent: 100, source: 'config' });
  }
  const update = publicAppUpdate(published);
  const identifier = req.query.gameId || req.query.device ||
    req.query.deviceId || null;
  if (identifier && !update.forceUpdate && update.rolloutPercent < 100 &&
      rolloutBucket(identifier) >= update.rolloutPercent) {
    // Not in this rollout wave yet: versionCode 0 keeps the client's
    // update check false; minSupported still applies.
    return res.json({ ok: true, updateAvailable: false,
      versionCode: 0, versionName: defaults.versionName, apkUrl: '',
      notesMy: '', mandatory: false,
      rolloutPercent: update.rolloutPercent,
      minSupportedVersionCode: defaults.minSupportedVersionCode,
      source: 'app_update_rollout' });
  }
  return res.json({ ok: true, updateAvailable: true,
    versionCode: update.versionCode, versionName: update.versionName,
    apkUrl: update.apkUrl, notesMy: update.changelogMy,
    changelogMy: update.changelogMy, mandatory: update.forceUpdate,
    forceUpdate: update.forceUpdate,
    rolloutPercent: update.rolloutPercent,
    minSupportedVersionCode: defaults.minSupportedVersionCode,
    updateId: update.id, publishedAt: update.publishedAt,
    source: 'app_update' });
}));

// Admin app-update CRUD. Every mutation is audit-logged.
app.get('/api/admin/app-updates', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const rows = await store.sqlAll(
    'SELECT * FROM app_updates ORDER BY id DESC');
  const latest = await latestPublishedUpdate();
  res.json({ ok: true, updates: rows.map(publicAppUpdate),
    appUpdates: rows.map(publicAppUpdate),
    currentPublishedId: latest ? Number(latest.id) : null });
}));

app.post('/api/admin/app-updates', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const v = validateAppUpdate(body, null);
  if (v.error) {
    return res.status(400).json({ ok: false, code: 'INVALID_APP_UPDATE',
      error: v.error });
  }
  const status = body.status === 'published' ? 'published' : 'draft';
  const atMs = nowMs();
  const out = await store.sqlRun(
    `INSERT INTO app_updates(version_code, version_name, changelog_my,
     apk_url, force_update, rollout_percent, status, created_at,
     updated_at, published_at, created_by)
     VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
    [v.value.versionCode, v.value.versionName, v.value.changelogMy,
     v.value.apkUrl, v.value.forceUpdate ? 1 : 0,
     v.value.rolloutPercent, status, atMs, atMs,
     status === 'published' ? atMs : null, admin.username || null]);
  const row = out.rows && out.rows[0] ? out.rows[0]
    : await store.sqlGet(
        'SELECT * FROM app_updates ORDER BY id DESC LIMIT 1');
  await audit(admin, 'app_update_create', 'app_update', row.id,
    { ...v.value, status });
  res.status(201).json({ ok: true, update: publicAppUpdate(row) });
}));

async function adminEditAppUpdate(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const id = Number(req.params.id);
  const existing = Number.isInteger(id)
    ? await store.sqlGet('SELECT * FROM app_updates WHERE id=?', [id])
    : null;
  if (!existing) {
    return res.status(404).json({ ok: false,
      error: 'App update မတွေ့ပါ။' });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const v = validateAppUpdate(body, existing);
  if (v.error) {
    return res.status(400).json({ ok: false, code: 'INVALID_APP_UPDATE',
      error: v.error });
  }
  await store.sqlRun(
    `UPDATE app_updates SET version_code=?, version_name=?,
     changelog_my=?, apk_url=?, force_update=?, rollout_percent=?,
     updated_at=? WHERE id=?`,
    [v.value.versionCode, v.value.versionName, v.value.changelogMy,
     v.value.apkUrl, v.value.forceUpdate ? 1 : 0,
     v.value.rolloutPercent, nowMs(), id]);
  await audit(admin, 'app_update_update', 'app_update', id, v.value);
  const row = await store.sqlGet(
    'SELECT * FROM app_updates WHERE id=?', [id]);
  res.json({ ok: true, update: publicAppUpdate(row) });
}
app.put('/api/admin/app-updates/:id', asyncHandler(adminEditAppUpdate));
app.post('/api/admin/app-updates/:id', asyncHandler(adminEditAppUpdate));

async function adminAppUpdateTransition(req, res, action) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const id = Number(req.params.id);
  const existing = Number.isInteger(id)
    ? await store.sqlGet('SELECT * FROM app_updates WHERE id=?', [id])
    : null;
  if (!existing) {
    return res.status(404).json({ ok: false,
      error: 'App update မတွေ့ပါ။' });
  }
  const atMs = nowMs();
  if (action === 'publish') {
    await store.sqlRun(
      `UPDATE app_updates SET status='published', published_at=?,
       updated_at=? WHERE id=?`, [atMs, atMs, id]);
    await audit(admin, 'app_update_publish', 'app_update', id,
      { versionCode: Number(existing.version_code) });
  } else if (action === 'unpublish') {
    await store.sqlRun(
      `UPDATE app_updates SET status='unpublished', updated_at=?
       WHERE id=?`, [atMs, id]);
    await audit(admin, 'app_update_unpublish', 'app_update', id,
      { versionCode: Number(existing.version_code) });
  } else { // rollback: unpublish this update, re-publish the previous one
    await store.sqlRun(
      `UPDATE app_updates SET status='unpublished', updated_at=?
       WHERE id=?`, [atMs, id]);
    const previous = await store.sqlGet(
      `SELECT * FROM app_updates WHERE status='published' AND id<>?
       ORDER BY published_at DESC, id DESC LIMIT 1`, [id]);
    if (previous) {
      await store.sqlRun(
        `UPDATE app_updates SET status='published', published_at=?,
         updated_at=? WHERE id=?`, [atMs, atMs, previous.id]);
    }
    await audit(admin, 'app_update_rollback', 'app_update', id,
      { versionCode: Number(existing.version_code),
        rolledBackToId: previous ? Number(previous.id) : null,
        rolledBackToVersionCode: previous
          ? Number(previous.version_code) : null });
    const current = await latestPublishedUpdate();
    return res.json({ ok: true, rolledBackFromId: id,
      current: current ? publicAppUpdate(current) : null,
      update: current ? publicAppUpdate(current) : null });
  }
  const row = await store.sqlGet(
    'SELECT * FROM app_updates WHERE id=?', [id]);
  const current = await latestPublishedUpdate();
  return res.json({ ok: true, update: publicAppUpdate(row),
    currentPublishedId: current ? Number(current.id) : null });
}
app.post('/api/admin/app-updates/:id/publish',
  asyncHandler((req, res) => adminAppUpdateTransition(req, res, 'publish')));
app.post('/api/admin/app-updates/:id/unpublish',
  asyncHandler((req, res) =>
    adminAppUpdateTransition(req, res, 'unpublish')));
app.post('/api/admin/app-updates/:id/rollback',
  asyncHandler((req, res) =>
    adminAppUpdateTransition(req, res, 'rollback')));

app.get('/api/content-version', asyncHandler(async (req, res) => {
  const announcement = await store.activeAnnouncement();
  const coinPackages = await store.listCoinPackages(true);
  res.json({
    ok: true,
    gameName: 'FixMaster',
    gameSubtitle: 'ဖုန်းပြုပြင်ရေးဂိမ်း',
    contentVersion: CONTENT_VERSION,
    gameVersion: GAME_VERSION,
    manualVersion: MANUAL_VERSION,
    updatedAt: CONTENT_UPDATED_AT,
    totalLevels: TOTAL_LEVELS,
    maxStars: MAX_TOTAL_STARS,
    languages: ['my', 'en', 'hi', 'zh', 'ja', 'ko'],
    contentPacks: [
      { id: 'levels', version: GAME_VERSION, title: 'Repair Levels 1-100' },
      { id: 'mobile-technology-knowledge', version: MANUAL_VERSION,
        title: 'Mobile Technology Knowledge' },
      { id: 'mobile-mechanic-service', version: MANUAL_VERSION,
        title: 'Mobile Mechanic Service' },
      { id: 'tutorial', version: MANUAL_VERSION,
        title: 'Tutorial / Learning Mode' },
    ],
    phoneRequirements: {
      minimum: { chipset: 'Snapdragon 665', ramGb: 6 },
      recommended: { chipset: 'Snapdragon 680', ramGb: 8 },
      maximum: { chipset: 'Snapdragon 8 Gen 1', ramGb: 12 },
      smoothOn: 'Oppo A77s (Snapdragon 680 / Adreno 610 / RAM 8GB)',
      smoothProfile: 'a77s',
    },
    economy: economyManifest(),
    coinPackages: coinPackages.map(publicCoinPackage),
    coinTerms: COIN_TERMS,
    orientation: 'landscape',
    phoneModels: (await store.listPhoneModels(true)).map(publicPhoneModel),
    phoneCatalogDisclaimer: PHONE_CATALOG_DISCLAIMER,
    trade: {
      ...(await tradeSettings()),
      warnings: TRADE_TERMS,
    },
    announcement: announcement ? publicAnnouncement(announcement) : null,
  });
}));

// Account data export (own data only, authenticated). Never includes the
// password hash or session tokens.
app.get('/api/me/export', asyncHandler(async (req, res) => {
  const player = await playerFromReq(req);
  if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const prog = progressOf(player);
  const acct = accountFields(player, nowMs());
  const txs = await store.coinTransactions(player.id, 200);
  const inventory = await store.inventoryOf(player.id);
  res.json({
    ok: true,
    exportedAt: new Date(nowMs()).toISOString(),
    account: {
      name: player.name,
      gameId: player.game_id || null,
      bio: player.bio || '',
      avatarFrame: player.avatar_frame || null,
      profileTheme: player.profile_theme || 'default',
      hasPhoto: !!player.profile_photo_mime,
      phone: player.phone,
      ...acct,
      createdAt: new Date(Number(player.created_at)).toISOString(),
      updatedAt: new Date(Number(player.updated_at)).toISOString(),
    },
    progress: prog,
    coinTransactions: txs.map(publicCoinTransaction),
    inventory: inventory.map(publicInventoryRow),
    certificate: prog.completed >= TOTAL_LEVELS && player.cert_code &&
      !Number(player.cert_revoked) ? {
      verificationCode: player.cert_code,
      issuedAt: player.cert_issued_at
        ? new Date(Number(player.cert_issued_at)).toISOString() : null,
      totalStars: prog.totalStars,
    } : null,
  });
}));

// Account deletion (authenticated + password confirmation). Deletes the
// account, its progress and all sessions permanently.
async function deleteAccount(req, res) {
  const player = await playerFromReq(req);
  if (!player) return res.status(401).json({ error: 'အကောင့် ဝင်ရောက်ထားခြင်း မရှိပါ။' });
  const password = String((req.body && req.body.password) || '');
  if (!verifyPassword(password, player.pass_hash)) {
    return res.status(401).json({ error: 'စကားဝှက် မှားနေပါတယ်။ အကောင့် မဖျက်ပါ။' });
  }
  await store.deletePlayer(player.id);
  res.json({ ok: true, deleted: true });
}
app.delete('/api/me', authRateLimit, asyncHandler(deleteAccount));
app.post('/api/me/delete', authRateLimit, asyncHandler(deleteAccount));

// ---------------------------------------------------------------------------
// Admin Dashboard (owner only). Page at GET /admin (separate file, never
// linked from the player game); APIs under /api/admin/*. Login uses the
// ADMIN_USERNAME / ADMIN_PASSWORD environment variables only — if they are
// not set on the host, admin login is disabled with a clear message.
// Every mutating admin action is written to the audit log. Player
// passwords/hashes are never returned; phone numbers are masked by
// default and only revealed through an audited POST.
// ---------------------------------------------------------------------------
app.get('/admin', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.post('/api/admin/login', asyncHandler(async (req, res) => {
  if (!adminConfigured()) {
    return res.status(503).json({
      ok: false, code: 'ADMIN_NOT_CONFIGURED',
      error: 'Admin login ပိတ်ထားပါသည်။ Host တွင် ADMIN_USERNAME နှင့် ' +
        'ADMIN_PASSWORD environment variable များ သတ်မှတ်ရန် လိုအပ်ပါသည်။',
    });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const username = String(body.username || '').trim().slice(0, 80);
  const password = String(body.password || '');
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  const key = ip + '|' + username.toLowerCase();
  const atMs = nowMs();
  const record = adminFailures.get(key);
  if (record && record.lockedUntil > atMs) {
    return res.status(429).json({
      ok: false, code: 'ADMIN_LOCKED_OUT',
      error: 'Admin ဝင်ရောက်ရန် ကြိုးစားမှု များနေပါသည်။ ခဏစောင့်ပါ။',
      retryAfterSec: Math.ceil((record.lockedUntil - atMs) / 1000),
    });
  }
  const okUser = safeEqual(username, process.env.ADMIN_USERNAME);
  const okPass = safeEqual(password, process.env.ADMIN_PASSWORD);
  if (!okUser || !okPass) {
    const count = (record ? record.count : 0) + 1;
    const lockedUntil = count >= ADMIN_MAX_FAILURES ? atMs + ADMIN_LOCKOUT_MS : 0;
    adminFailures.set(key, { count: lockedUntil ? 0 : count, lockedUntil });
    await audit(username || '(empty)', lockedUntil ? 'admin_login_lockout' : 'admin_login_failed',
      'admin', username || null, { ip }, );
    if (lockedUntil) {
      return res.status(429).json({
        ok: false, code: 'ADMIN_LOCKED_OUT',
        error: 'Admin ဝင်ရောက်ရန် ကြိုးစားမှု များနေပါသည်။ ၁၅ မိနစ် စောင့်ပါ။',
        retryAfterSec: Math.ceil(ADMIN_LOCKOUT_MS / 1000),
      });
    }
    return res.status(401).json({ ok: false, error: 'Admin အမည် သို့မဟုတ် စကားဝှက် မှားနေပါတယ်။' });
  }
  adminFailures.delete(key);
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = atMs + ADMIN_SESSION_TTL_MS;
  await store.createAdminSession(tokenHashOf(token), username, atMs, expiresAt);
  await audit(username, 'admin_login', 'admin', username, { ip });
  res.json({
    ok: true, token, username,
    expiresAt: new Date(expiresAt).toISOString(),
  });
}));

app.post('/api/admin/logout', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (token) await store.deleteAdminSession(tokenHashOf(token));
  await audit(admin, 'admin_logout', 'admin', admin.username, {});
  res.json({ ok: true });
}));

app.get('/api/admin/me', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  res.json({
    ok: true, username: admin.username,
    expiresAt: new Date(Number(admin.expires_at)).toISOString(),
  });
}));

function adminPlayerSummary(p, atMs) {
  const prog = progressOf({ ...p, best: '{}', upgrades: '{}' });
  const until = lockedUntilMsOf(p);
  return {
    id: Number(p.id),
    name: p.name,
    gameId: p.game_id || null,
    bio: p.bio || '',
    avatarFrame: p.avatar_frame || null,
    profileTheme: p.profile_theme || 'default',
    hasPhoto: !!p.profile_photo_mime,
    online: p.last_seen_at != null && atMs - Number(p.last_seen_at) <= 300000,
    lastSeenAt: p.last_seen_at
      ? new Date(Number(p.last_seen_at)).toISOString() : null,
    phoneMasked: maskPhone(p.phone),
    level: prog.unlocked,
    completed: prog.completed,
    totalStars: prog.totalStars,
    goldCoins: goldCoinsOf(p),
    lockedUntil: until && until > atMs ? new Date(until).toISOString() : null,
    tutorialOnly: !!(until && until > atMs),
    disabled: !!Number(p.disabled),
    suspended: !!Number(p.suspended),
    tradeFrozen: !!Number(p.trade_frozen),
    suspendedReason: p.suspended_reason || null,
    hasCertificate: !!(p.cert_code && !Number(p.cert_revoked)),
    createdAt: new Date(Number(p.created_at)).toISOString(),
    lastActiveAt: new Date(Number(p.updated_at)).toISOString(),
  };
}

app.get('/api/admin/overview', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const atMs = nowMs();
  const players = await store.allPlayersAdmin();
  const sales = await store.shopSalesStats();
  let lockedNow = 0, totalCoins = 0, levelsCompleted = 0, certificates = 0, disabled = 0;
  for (const p of players) {
    if (isLocked(p, atMs)) lockedNow++;
    if (Number(p.disabled)) disabled++;
    totalCoins += goldCoinsOf(p);
    levelsCompleted += progressOf({ ...p, best: '{}', upgrades: '{}' }).completed;
    if (p.cert_code && !Number(p.cert_revoked)) certificates++;
  }
  const items = await store.listShopItems(false);
  res.json({
    ok: true,
    overview: {
      players: players.length,
      lockedNow,
      disabled,
      totalCoins,
      shopSales: sales,
      levelsCompleted,
      certificates,
      coinOrdersPending: (await store.listCoinOrders('submitted')).length,
      anomaliesUnresolved: (await store.listAnomalies(200, true)).length,
      shopItems: items.length,
      lowStockItems: items.filter((i) => Number(i.active) && Number(i.stock) <= 10).length,
    },
    economy: economyManifest(),
  });
}));

app.get('/api/admin/players', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const atMs = nowMs();
  const q = String(req.query.q || '').trim().toLowerCase();
  const limitRaw = parseInt(req.query.limit, 10);
  const limit = Number.isInteger(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;
  const offsetRaw = parseInt(req.query.offset, 10);
  const offset = Number.isInteger(offsetRaw) ? Math.max(0, offsetRaw) : 0;
  let players = await store.allPlayersAdmin();
  if (q) {
    players = players.filter((p) =>
      p.name.toLowerCase().includes(q) || String(p.phone).includes(q) ||
      String(p.game_id || '').toLowerCase().includes(q) ||
      String(p.id) === q);
  }
  const total = players.length;
  res.json({
    ok: true, total, limit, offset,
    players: players.slice(offset, offset + limit)
      .map((p) => adminPlayerSummary(p, atMs)),
  });
}));

async function adminTargetPlayer(req, res) {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) {
    res.status(400).json({ ok: false, error: 'player id မမှန်ပါ။' });
    return null;
  }
  const player = await store.playerById(id);
  if (!player) {
    res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
    return null;
  }
  return player;
}

app.get('/api/admin/players/:id', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const player = await adminTargetPlayer(req, res);
  if (!player) return;
  const txs = await store.coinTransactions(player.id, 100);
  const inventory = await store.inventoryOf(player.id);
  res.json({
    ok: true,
    player: adminPlayerSummary(player, nowMs()),
    progress: progressOf(player),
    coinTransactions: txs.map(publicCoinTransaction),
    inventory: inventory.map(publicInventoryRow),
  });
}));

// Reveal a full phone number — audited, never shown by default.
app.post('/api/admin/players/:id/reveal-phone', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const player = await adminTargetPlayer(req, res);
  if (!player) return;
  await audit(admin, 'phone_reveal', 'player', player.id, { name: player.name });
  res.json({ ok: true, playerId: Number(player.id), phone: player.phone });
}));

app.post('/api/admin/players/:id/adjust-coins', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const player = await adminTargetPlayer(req, res);
  if (!player) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const amount = typeof body.amount === 'number' ? body.amount : Number(body.amount);
  const reason = String(body.reason || '').trim().slice(0, 200);
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 1000000) {
    return res.status(400).json({ ok: false, error: 'amount သည် 0 မဟုတ်သော ကိန်းပြည့် ဖြစ်ရပါမည်။' });
  }
  if (!reason) {
    return res.status(400).json({ ok: false, error: 'အကြောင်းရင်း (reason) မဖြစ်မနေ ထည့်ရပါမည်။' });
  }
  await withPlayerLock(player.id, async () => {
    const atMs = nowMs();
    const fresh0 = await store.playerById(player.id);
    const balanceBefore = goldCoinsOf(fresh0);
    const balanceAfter = balanceBefore + amount;
    if (balanceAfter < 0) {
      return res.status(400).json({
        ok: false, code: 'INSUFFICIENT_COINS',
        error: 'လက်ကျန်ထက် ပို၍ နှုတ်မရပါ။', goldCoins: balanceBefore,
      });
    }
    const fresh = await store.updatePlayerAdmin(player.id, {
      gold_coins: balanceAfter, coins: balanceAfter,
    }, atMs);
    await store.insertCoinTransaction({
      playerId: player.id, type: 'admin_adjust', amount, balanceAfter,
      level: null, phoneTier: null, reason: 'admin_adjust:' + reason,
      clientResultId: null, createdAt: atMs,
    });
    await audit(admin, 'adjust_coins', 'player', player.id,
      { amount, reason, balanceBefore, balanceAfter });
    res.json({
      ok: true, player: adminPlayerSummary(fresh, atMs),
      goldCoins: balanceAfter, coinDelta: amount,
    });
  });
}));

app.post('/api/admin/players/:id/lock', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const player = await adminTargetPlayer(req, res);
  if (!player) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  let minutes;
  try {
    minutes = boundedInt(body.minutes, 1, 10080, 'minutes');
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  if (minutes === undefined) minutes = econ().lockMinutes;
  const atMs = nowMs();
  const lockedUntil = atMs + minutes * 60 * 1000;
  // Admin locks do not earn a Second Chance; that is for coin lockouts.
  const fresh = await store.updatePlayerAdmin(player.id, {
    locked_until: lockedUntil, second_chance_pending: 0,
  }, atMs);
  await audit(admin, 'lock_player', 'player', player.id,
    { minutes, reason: String(body.reason || '').slice(0, 200) });
  res.json({ ok: true, player: adminPlayerSummary(fresh, atMs) });
}));

app.post('/api/admin/players/:id/unlock', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const player = await adminTargetPlayer(req, res);
  if (!player) return;
  const atMs = nowMs();
  const fresh = await store.updatePlayerAdmin(player.id, {
    locked_until: null, second_chance_pending: 0,
  }, atMs);
  await audit(admin, 'unlock_player', 'player', player.id, {});
  res.json({ ok: true, player: adminPlayerSummary(fresh, atMs) });
}));

app.post('/api/admin/players/:id/reset-progress', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const player = await adminTargetPlayer(req, res);
  if (!player) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (body.confirm !== true) {
    return res.status(400).json({
      ok: false, code: 'CONFIRM_REQUIRED',
      error: 'အတည်ပြုရန် confirm:true ပို့ရပါမည်။',
    });
  }
  const atMs = nowMs();
  // Coins, inventory and level-result history are kept (history prevents
  // re-farming first-success rewards after a reset). Certificate cleared.
  const fresh = await store.updatePlayerAdmin(player.id, {
    stars: '{}', best: '{}', unlocked: 1, score: 0,
    cert_issued_at: null, cert_code: null, cert_revoked: 0,
  }, atMs);
  await audit(admin, 'reset_progress', 'player', player.id, {});
  res.json({ ok: true, player: adminPlayerSummary(fresh, atMs) });
}));

async function adminSetDisabled(req, res, disabled) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const player = await adminTargetPlayer(req, res);
  if (!player) return;
  const atMs = nowMs();
  const fresh = await store.updatePlayerAdmin(player.id, {
    disabled: disabled ? 1 : 0,
  }, atMs);
  await audit(admin, disabled ? 'disable_player' : 'enable_player',
    'player', player.id, {});
  res.json({ ok: true, player: adminPlayerSummary(fresh, atMs) });
}
app.post('/api/admin/players/:id/disable',
  asyncHandler((req, res) => adminSetDisabled(req, res, true)));
app.post('/api/admin/players/:id/enable',
  asyncHandler((req, res) => adminSetDisabled(req, res, false)));

// --- Admin shop management ---
function validateShopItemBody(body, existing) {
  const base = existing ? publicShopItem(existing) : {
    name: '', category: 'hand_tools', quality: 'basic', buyPrice: 100,
    sellPrice: 40, stock: 0, active: true, description: '',
    durabilityMax: 100, precision: 50, successBonus: 0,
    damageRiskReduction: 0, timeReduction: 0, requiredLevel: 1,
  };
  const item = { ...base };
  if (body.name !== undefined) item.name = String(body.name).trim().slice(0, 120);
  if (body.category !== undefined) item.category = String(body.category).trim();
  if (body.quality !== undefined) item.quality = String(body.quality).trim().toLowerCase();
  if (body.description !== undefined) {
    item.description = String(body.description).slice(0, 500);
  }
  if (body.active !== undefined) item.active = !!body.active;
  const intFields = [
    ['buyPrice', 1, 10000000], ['sellPrice', 0, 10000000],
    ['stock', 0, 1000000], ['durabilityMax', 1, 10000],
    ['precision', 0, 100], ['successBonus', 0, 100],
    ['damageRiskReduction', 0, 100], ['timeReduction', 0, 100],
    ['requiredLevel', 1, TOTAL_LEVELS],
  ];
  for (const [field, lo, hi] of intFields) {
    if (body[field] !== undefined) {
      item[field] = boundedInt(body[field], lo, hi, field);
      if (item[field] === undefined) throw new ValidationError(field + ' is required');
    }
  }
  if (!item.name) throw new ValidationError('name is required');
  if (!SHOP_CATEGORIES.includes(item.category)) {
    throw new ValidationError('category must be one of: ' + SHOP_CATEGORIES.join(', '));
  }
  if (!SHOP_QUALITIES.includes(item.quality)) {
    throw new ValidationError('quality must be one of: ' + SHOP_QUALITIES.join(', '));
  }
  if (item.sellPrice > item.buyPrice) {
    throw new ValidationError('sellPrice cannot exceed buyPrice');
  }
  return item;
}

app.get('/api/admin/shop/items', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  let items = await store.listShopItems(false);
  const category = String(req.query.category || '').trim();
  const quality = String(req.query.quality || '').trim().toLowerCase();
  const q = String(req.query.q || '').trim().toLowerCase();
  if (category) items = items.filter((i) => i.category === category);
  if (quality) items = items.filter((i) => i.quality === quality);
  if (q) items = items.filter((i) => i.name.toLowerCase().includes(q));
  if (String(req.query.lowStock || '') === '1') {
    items = items.filter((i) => Number(i.active) && Number(i.stock) <= 10);
  }
  res.json({
    ok: true, categories: SHOP_CATEGORIES, qualities: SHOP_QUALITIES,
    items: items.map(publicShopItem),
  });
}));

app.post('/api/admin/shop/items', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  let item;
  try {
    item = validateShopItemBody(body, null);
  } catch (e) {
    if (e instanceof ValidationError) return res.status(400).json({ ok: false, error: e.message });
    throw e;
  }
  const created = await store.createShopItem(
    { ...item, sku: body.sku ? String(body.sku).slice(0, 80) : null }, nowMs());
  await audit(admin, 'shop_item_create', 'shop_item', created.id,
    { name: item.name, category: item.category, quality: item.quality });
  res.status(201).json({ ok: true, item: publicShopItem(created) });
}));

async function adminShopItemTarget(req, res) {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) {
    res.status(400).json({ ok: false, error: 'item id မမှန်ပါ။' });
    return null;
  }
  const item = await store.shopItemById(id);
  if (!item) {
    res.status(404).json({ ok: false, error: 'ပစ္စည်း မတွေ့ပါ။' });
    return null;
  }
  return item;
}

async function adminUpdateShopItem(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const existing = await adminShopItemTarget(req, res);
  if (!existing) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  let item;
  try {
    item = validateShopItemBody(body, existing);
  } catch (e) {
    if (e instanceof ValidationError) return res.status(400).json({ ok: false, error: e.message });
    throw e;
  }
  const updated = await store.updateShopItem(existing.id, item, nowMs());
  await audit(admin, 'shop_item_update', 'shop_item', existing.id,
    { name: item.name, buyPrice: item.buyPrice, sellPrice: item.sellPrice,
      stock: item.stock, active: item.active });
  res.json({ ok: true, item: publicShopItem(updated) });
}
app.put('/api/admin/shop/items/:id', asyncHandler(adminUpdateShopItem));
app.patch('/api/admin/shop/items/:id', asyncHandler(adminUpdateShopItem));
app.post('/api/admin/shop/items/:id', asyncHandler(adminUpdateShopItem));

app.delete('/api/admin/shop/items/:id', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const existing = await adminShopItemTarget(req, res);
  if (!existing) return;
  const result = await store.deleteShopItem(existing.id);
  await audit(admin, result.deleted ? 'shop_item_delete' : 'shop_item_deactivate',
    'shop_item', existing.id, { name: existing.name });
  res.json({ ok: true, ...result });
}));
app.post('/api/admin/shop/items/:id/delete', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const existing = await adminShopItemTarget(req, res);
  if (!existing) return;
  const result = await store.deleteShopItem(existing.id);
  await audit(admin, result.deleted ? 'shop_item_delete' : 'shop_item_deactivate',
    'shop_item', existing.id, { name: existing.name });
  res.json({ ok: true, ...result });
}));

app.post('/api/admin/shop/bulk-price', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const category = body.category ? String(body.category).trim() : null;
  const quality = body.quality ? String(body.quality).trim().toLowerCase() : null;
  if (category && !SHOP_CATEGORIES.includes(category)) {
    return res.status(400).json({ ok: false, error: 'category မမှန်ပါ။' });
  }
  if (quality && !SHOP_QUALITIES.includes(quality)) {
    return res.status(400).json({ ok: false, error: 'quality မမှန်ပါ။' });
  }
  let percent;
  try {
    percent = boundedInt(body.percent, -90, 500, 'percent');
    if (percent === undefined || percent === 0) {
      throw new ValidationError('percent must be a non-zero integer between -90 and 500');
    }
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  const changed = await store.bulkAdjustShopPrices(category, quality, percent, nowMs());
  await audit(admin, 'shop_bulk_price', 'shop', null, { category, quality, percent, changed });
  res.json({ ok: true, changed, category, quality, percent });
}));

app.get('/api/admin/shop/sales', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const limitRaw = parseInt(req.query.limit, 10);
  const limit = Number.isInteger(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;
  const rows = await store.listShopTransactions(limit);
  res.json({
    ok: true,
    sales: rows.map((r) => ({
      id: Number(r.id), playerId: Number(r.player_id),
      playerName: r.player_name || null, itemId: Number(r.item_id),
      itemName: r.item_name || null, action: r.action,
      quantity: Number(r.quantity), unitPrice: Number(r.unit_price),
      total: Number(r.total),
      createdAt: new Date(Number(r.created_at)).toISOString(),
    })),
  });
}));

// --- Admin economy config ---
app.get('/api/admin/economy', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  res.json({ ok: true, economy: econ(), manifest: economyManifest() });
}));

async function adminUpdateEconomy(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const src = body.economy && typeof body.economy === 'object' ? body.economy : body;
  let cfg;
  try {
    cfg = normalizeEconomyConfig(src, econ());
  } catch (e) {
    if (e instanceof ValidationError) return res.status(400).json({ ok: false, error: e.message });
    throw e;
  }
  const before = JSON.parse(JSON.stringify(econ()));
  await store.setConfig('economy', JSON.stringify(cfg), nowMs());
  economyConfig = cfg;
  await audit(admin, 'economy_update', 'config', 'economy', { before, after: cfg });
  res.json({ ok: true, economy: econ(), manifest: economyManifest() });
}
app.put('/api/admin/economy', asyncHandler(adminUpdateEconomy));
app.post('/api/admin/economy', asyncHandler(adminUpdateEconomy));

// --- Admin announcements ---
app.get('/api/admin/announcements', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const rows = await store.listAnnouncements();
  res.json({ ok: true, announcements: rows.map(publicAnnouncement) });
}));

app.post('/api/admin/announcements', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const message = String(body.message || '').trim().slice(0, 500);
  if (!message) return res.status(400).json({ ok: false, error: 'message ထည့်ရပါမည်။' });
  const created = await store.createAnnouncement(
    message, body.active !== false, nowMs());
  await audit(admin, 'announcement_create', 'announcement', created.id, { message });
  res.status(201).json({ ok: true, announcement: publicAnnouncement(created) });
}));

async function adminUpdateAnnouncement(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const id = parseInt(req.params.id, 10);
  const rows = await store.listAnnouncements();
  const existing = rows.find((r) => Number(r.id) === id);
  if (!existing) return res.status(404).json({ ok: false, error: 'ကြေညာချက် မတွေ့ပါ။' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const message = body.message !== undefined
    ? String(body.message).trim().slice(0, 500) : existing.message;
  if (!message) return res.status(400).json({ ok: false, error: 'message ထည့်ရပါမည်။' });
  const active = body.active !== undefined ? !!body.active : !!Number(existing.active);
  const updated = await store.updateAnnouncement(id, message, active, nowMs());
  await audit(admin, 'announcement_update', 'announcement', id, { message, active });
  res.json({ ok: true, announcement: publicAnnouncement(updated) });
}
app.put('/api/admin/announcements/:id', asyncHandler(adminUpdateAnnouncement));
app.post('/api/admin/announcements/:id', asyncHandler(adminUpdateAnnouncement));

async function adminDeleteAnnouncement(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const id = parseInt(req.params.id, 10);
  await store.deleteAnnouncement(id);
  await audit(admin, 'announcement_delete', 'announcement', id, {});
  res.json({ ok: true, deleted: true });
}
app.delete('/api/admin/announcements/:id', asyncHandler(adminDeleteAnnouncement));
app.post('/api/admin/announcements/:id/delete', asyncHandler(adminDeleteAnnouncement));

// --- Admin certificates ---
app.get('/api/admin/certificates', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const players = await store.allPlayersAdmin();
  const certificates = players.filter((p) => p.cert_code).map((p) => {
    const prog = progressOf({ ...p, best: '{}', upgrades: '{}' });
    return {
      playerId: Number(p.id), name: p.name, phoneMasked: maskPhone(p.phone),
      verificationCode: p.cert_code, totalStars: prog.totalStars,
      completedLevels: prog.completed, revoked: !!Number(p.cert_revoked),
      issuedAt: p.cert_issued_at
        ? new Date(Number(p.cert_issued_at)).toISOString() : null,
    };
  });
  res.json({ ok: true, certificates });
}));

async function adminSetCertRevoked(req, res, revoked) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const player = await adminTargetPlayer(req, res);
  if (!player) return;
  if (!player.cert_code) {
    return res.status(400).json({ ok: false, error: 'လက်မှတ် မရှိပါ။' });
  }
  await store.updatePlayerAdmin(player.id, {
    cert_revoked: revoked ? 1 : 0,
  }, nowMs());
  await audit(admin, revoked ? 'certificate_revoke' : 'certificate_restore',
    'player', player.id, { verificationCode: player.cert_code });
  res.json({ ok: true, playerId: Number(player.id), revoked });
}
app.post('/api/admin/certificates/:id/revoke',
  asyncHandler((req, res) => adminSetCertRevoked(req, res, true)));
app.post('/api/admin/certificates/:id/restore',
  asyncHandler((req, res) => adminSetCertRevoked(req, res, false)));

// --- Admin suspend/ban (anti-MOD/HACK) ---
async function adminSetSuspended(req, res, suspended, action) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const player = await adminTargetPlayer(req, res);
  if (!player) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const reason = String(body.reason || '').trim().slice(0, 200);
  if (suspended && !reason) {
    return res.status(400).json({ ok: false, error: 'အကြောင်းရင်း (reason) ထည့်ရပါမည်။' });
  }
  const atMs = nowMs();
  const fresh = await store.updatePlayerAdmin(player.id, {
    suspended: suspended ? 1 : 0,
    suspended_reason: suspended ? reason : null,
  }, atMs);
  await audit(admin, action, 'player', player.id, { reason });
  res.json({ ok: true, player: adminPlayerSummary(fresh, atMs) });
}
app.post('/api/admin/players/:id/suspend',
  asyncHandler((req, res) => adminSetSuspended(req, res, true, 'suspend_player')));
app.post('/api/admin/players/:id/ban',
  asyncHandler((req, res) => adminSetSuspended(req, res, true, 'ban_player')));
app.post('/api/admin/players/:id/unban',
  asyncHandler((req, res) => adminSetSuspended(req, res, false, 'unban_player')));
app.post('/api/admin/players/:id/unsuspend',
  asyncHandler((req, res) => adminSetSuspended(req, res, false, 'unban_player')));

app.get('/api/admin/anomalies', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const limitRaw = parseInt(req.query.limit, 10);
  const limit = Number.isInteger(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;
  const rows = await store.listAnomalies(
    limit, String(req.query.unresolved || '') === '1');
  res.json({
    ok: true,
    anomalies: rows.map((r) => ({
      id: Number(r.id),
      playerId: r.player_id == null ? null : Number(r.player_id),
      playerName: r.player_name || null,
      type: r.type, severity: r.severity,
      details: parseJsonObject(r.details),
      resolved: !!Number(r.resolved),
      createdAt: new Date(Number(r.created_at)).toISOString(),
    })),
  });
}));
app.post('/api/admin/anomalies/:id/resolve', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const id = parseInt(req.params.id, 10);
  await store.resolveAnomaly(id);
  await audit(admin, 'anomaly_resolve', 'anomaly', id, {});
  res.json({ ok: true, resolved: true });
}));

// --- Admin coin packages ---
function validateCoinPackageBody(body, existing) {
  const base = existing ? publicCoinPackage(existing)
    : { coins: 500, priceMMK: 2500, bonusCoins: 0, active: true, sortOrder: 0 };
  const pkg = { ...base };
  for (const [field, lo, hi] of [['coins', 1, 1000000],
      ['priceMMK', 1, 100000000], ['bonusCoins', 0, 1000000],
      ['sortOrder', 0, 10000]]) {
    if (body[field] !== undefined) {
      pkg[field] = boundedInt(body[field], lo, hi, field);
      if (pkg[field] === undefined) throw new ValidationError(field + ' is required');
    }
  }
  if (body.active !== undefined) pkg.active = !!body.active;
  return pkg;
}
app.get('/api/admin/coin-packages', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const packages = await store.listCoinPackages(false);
  res.json({ ok: true, packages: packages.map(publicCoinPackage) });
}));
app.post('/api/admin/coin-packages', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  let pkg;
  try { pkg = validateCoinPackageBody(body, null); } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  const created = await store.createCoinPackage(pkg, nowMs());
  await audit(admin, 'coin_package_create', 'coin_package', created.id, pkg);
  res.status(201).json({ ok: true, package: publicCoinPackage(created) });
}));
async function adminUpdateCoinPackage(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const id = parseInt(req.params.id, 10);
  const existing = await store.coinPackageById(id);
  if (!existing) return res.status(404).json({ ok: false, error: 'Package မတွေ့ပါ။' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  let pkg;
  try { pkg = validateCoinPackageBody(body, existing); } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  const updated = await store.updateCoinPackage(id, pkg, nowMs());
  await audit(admin, 'coin_package_update', 'coin_package', id, pkg);
  res.json({ ok: true, package: publicCoinPackage(updated) });
}
app.put('/api/admin/coin-packages/:id', asyncHandler(adminUpdateCoinPackage));
app.post('/api/admin/coin-packages/:id', asyncHandler(adminUpdateCoinPackage));
async function adminDeleteCoinPackage(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const id = parseInt(req.params.id, 10);
  const existing = await store.coinPackageById(id);
  if (!existing) return res.status(404).json({ ok: false, error: 'Package မတွေ့ပါ။' });
  const result = await store.deleteCoinPackage(id);
  await audit(admin, result.deleted ? 'coin_package_delete'
    : 'coin_package_deactivate', 'coin_package', id, {});
  res.json({ ok: true, ...result });
}
app.delete('/api/admin/coin-packages/:id', asyncHandler(adminDeleteCoinPackage));
app.post('/api/admin/coin-packages/:id/delete', asyncHandler(adminDeleteCoinPackage));

// --- Admin payment account settings (DB only, never in repo) ---
app.get('/api/admin/payment-accounts', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  res.json({ ok: true, paymentAccounts: await paymentAccounts() });
}));
async function adminUpdatePaymentAccounts(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const src = body.paymentAccounts && typeof body.paymentAccounts === 'object'
    ? body.paymentAccounts : body;
  const clean = {};
  for (const key of ['wavepay', 'kbzpay']) {
    const v = src[key] && typeof src[key] === 'object' ? src[key] : {};
    const number = String(v.number || '').replace(/[\s-]/g, '').slice(0, 20);
    const name = String(v.name || '').trim().slice(0, 80);
    if (number && !/^\+?\d{7,15}$/.test(number)) {
      return res.status(400).json({
        ok: false, error: key + ' ဖုန်းနံပါတ် မမှန်ပါ။',
      });
    }
    if (number && !name) {
      return res.status(400).json({
        ok: false, error: key + ' အကောင့်အမည် ထည့်ရပါမည်။',
      });
    }
    clean[key] = { number, name };
  }
  await store.setConfig('payment_accounts', JSON.stringify(clean), nowMs());
  // Audit with masked numbers only.
  await audit(admin, 'payment_accounts_update', 'config', 'payment_accounts', {
    wavepay: clean.wavepay.number ? maskPhone(clean.wavepay.number) : '',
    kbzpay: clean.kbzpay.number ? maskPhone(clean.kbzpay.number) : '',
  });
  res.json({ ok: true, paymentAccounts: clean });
}
app.put('/api/admin/payment-accounts', asyncHandler(adminUpdatePaymentAccounts));
app.post('/api/admin/payment-accounts', asyncHandler(adminUpdatePaymentAccounts));

// --- Admin coin orders: queue, slip, approve/reject/refund, report ---
app.get('/api/admin/coin-orders', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const status = String(req.query.status || '').trim() || null;
  const orders = await store.listCoinOrders(status);
  const atMs = nowMs();
  res.json({ ok: true, orders: orders.map((o) => publicCoinOrder(o, atMs)) });
}));

app.get('/api/admin/coin-orders/report', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const atMs = nowMs();
  const today = utcDayOf(atMs);
  const month = today.slice(0, 7);
  const orders = await store.listCoinOrders(null);
  let todayMMK = 0, monthMMK = 0, totalMMK = 0, refundedMMK = 0;
  const packagesSold = {};
  for (const o of orders) {
    if (o.status === 'approved' || o.status === 'refunded') {
      const reviewedDay = o.reviewed_at
        ? utcDayOf(Number(o.reviewed_at)) : utcDayOf(Number(o.created_at));
      totalMMK += Number(o.price_mmk);
      if (reviewedDay === today) todayMMK += Number(o.price_mmk);
      if (reviewedDay.startsWith(month)) monthMMK += Number(o.price_mmk);
      const key = String(o.package_id);
      packagesSold[key] = (packagesSold[key] || 0) + 1;
      if (o.status === 'refunded') refundedMMK += Number(o.price_mmk);
    }
  }
  res.json({
    ok: true,
    report: {
      todayMMK, monthMMK, totalMMK, refundedMMK,
      netMMK: totalMMK - refundedMMK,
      packagesSold: Object.entries(packagesSold).map(
        ([packageId, count]) => ({ packageId: Number(packageId), count })),
      pendingReview: orders.filter((o) => o.status === 'submitted').length,
      approvedOrders: orders.filter((o) => o.status === 'approved').length,
    },
  });
}));

async function adminCoinOrderTarget(req, res) {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) {
    res.status(400).json({ ok: false, error: 'order id မမှန်ပါ။' });
    return null;
  }
  const order = await store.coinOrderById(id);
  if (!order) {
    res.status(404).json({ ok: false, error: 'အော်ဒါ မတွေ့ပါ။' });
    return null;
  }
  return order;
}

app.get('/api/admin/coin-orders/:id/slip', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const order = await adminCoinOrderTarget(req, res);
  if (!order) return;
  if (!order.slip_data) {
    return res.status(404).json({ ok: false, error: 'ပြေစာပုံ မရှိပါ။' });
  }
  res.setHeader('Content-Type', order.slip_mime || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', 'inline; filename="slip-' +
    order.order_code + '"');
  res.send(Buffer.from(order.slip_data));
}));

app.post('/api/admin/coin-orders/:id/approve', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const order0 = await adminCoinOrderTarget(req, res);
  if (!order0) return;
  await withPlayerLock(order0.player_id, async () => {
    const atMs = nowMs();
    const order = await store.coinOrderById(order0.id);
    if (order.status === 'approved') {
      const player = await store.playerById(order.player_id);
      return res.json({
        ok: true, alreadyApproved: true,
        order: publicCoinOrder(order, atMs),
        goldCoins: player ? goldCoinsOf(player) : null,
      });
    }
    if (order.status !== 'submitted') {
      return res.status(400).json({
        ok: false, code: 'ORDER_NOT_SUBMITTED',
        error: 'ပြေစာ တင်ထားသော အော်ဒါများသာ အတည်ပြုနိုင်ပါသည်။',
        order: publicCoinOrder(order, atMs),
      });
    }
    const player = await store.playerById(order.player_id);
    if (!player) return res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
    // Owner credits the coins personally: package amount by default, or
    // a custom amount typed in the Admin Dashboard (reason required when
    // it differs from the package). Crediting is idempotent: an already
    // approved order returns without paying again, and the coin
    // transaction carries a unique client_result_id per order.
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const packageCoins = Number(order.total_coins);
    let creditedCoins = packageCoins;
    const customRaw = body.customCoins ?? body.coins ?? body.amount;
    if (customRaw !== undefined && customRaw !== null && customRaw !== '') {
      creditedCoins = Number(customRaw);
      if (!Number.isInteger(creditedCoins) || creditedCoins < 1 ||
          creditedCoins > 10000000) {
        return res.status(400).json({ ok: false, code: 'INVALID_CREDIT_AMOUNT',
          error: 'ထည့်ပေးမည့် Coin ပမာဏ မမှန်ပါ။' });
      }
    }
    const reason = String(body.reason || '').trim().slice(0, 300);
    if (creditedCoins !== packageCoins && !reason) {
      return res.status(400).json({ ok: false, code: 'REASON_REQUIRED',
        error: 'Package ပမာဏနှင့် မတူသော ပမာဏ ထည့်ပါက အကြောင်းရင်း ထည့်ရပါမည်။' });
    }
    const balanceAfter = goldCoinsOf(player) + creditedCoins;
    await store.updatePlayerAdmin(player.id, {
      gold_coins: balanceAfter, coins: balanceAfter,
    }, atMs);
    await store.insertCoinTransaction({
      playerId: player.id, type: 'coin_purchase',
      amount: creditedCoins, balanceAfter,
      level: null, phoneTier: null,
      reason: 'coin_purchase:' + order.order_code +
        (creditedCoins !== packageCoins
          ? ':custom:' + creditedCoins + ':' + reason : ''),
      clientResultId: 'coin-order-' + order.id, createdAt: atMs,
    });
    const updated = await store.updateCoinOrder(order.id, {
      status: 'approved', reviewed_by: admin.username, reviewed_at: atMs,
      review_reason: reason || null, credited_coins: creditedCoins,
    }, atMs);
    await audit(admin, 'coin_order_approve', 'coin_order', order.id, {
      orderCode: order.order_code, playerId: Number(order.player_id),
      packageCoins, creditedCoins,
      customAmount: creditedCoins !== packageCoins,
      reason: reason || null, priceMMK: Number(order.price_mmk),
      balanceAfter,
    });
    res.json({
      ok: true, alreadyApproved: false, creditedCoins,
      order: publicCoinOrder(updated, atMs), goldCoins: balanceAfter,
    });
  });
}));

app.post('/api/admin/coin-orders/:id/reject', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const order0 = await adminCoinOrderTarget(req, res);
  if (!order0) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const reason = String(body.reason || '').trim().slice(0, 300);
  if (!reason) {
    return res.status(400).json({ ok: false, error: 'အကြောင်းရင်း (reason) ထည့်ရပါမည်။' });
  }
  await withPlayerLock(order0.player_id, async () => {
    const atMs = nowMs();
    const order = await store.coinOrderById(order0.id);
    if (order.status === 'rejected') {
      return res.json({
        ok: true, alreadyRejected: true,
        order: publicCoinOrder(order, atMs),
      });
    }
    if (order.status === 'approved' || order.status === 'refunded') {
      return res.status(400).json({
        ok: false, error: 'အတည်ပြုပြီးသား အော်ဒါကို Refund သာ လုပ်နိုင်ပါသည်။',
      });
    }
    const updated = await store.updateCoinOrder(order.id, {
      status: 'rejected', reviewed_by: admin.username, reviewed_at: atMs,
      review_reason: reason,
    }, atMs);
    await audit(admin, 'coin_order_reject', 'coin_order', order.id, {
      orderCode: order.order_code, reason,
    });
    res.json({ ok: true, order: publicCoinOrder(updated, atMs) });
  });
}));

app.post('/api/admin/coin-orders/:id/refund', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const order0 = await adminCoinOrderTarget(req, res);
  if (!order0) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const reason = String(body.reason || '').trim().slice(0, 300);
  if (!reason) {
    return res.status(400).json({ ok: false, error: 'အကြောင်းရင်း (reason) ထည့်ရပါမည်။' });
  }
  await withPlayerLock(order0.player_id, async () => {
    const atMs = nowMs();
    const order = await store.coinOrderById(order0.id);
    if (order.status === 'refunded') {
      const player = await store.playerById(order.player_id);
      return res.json({
        ok: true, alreadyRefunded: true,
        order: publicCoinOrder(order, atMs),
        goldCoins: player ? goldCoinsOf(player) : null,
      });
    }
    if (order.status !== 'approved') {
      return res.status(400).json({
        ok: false, error: 'အတည်ပြုပြီးသား အော်ဒါများသာ Refund လုပ်နိုင်ပါသည်။',
      });
    }
    const player = await store.playerById(order.player_id);
    if (!player) return res.status(404).json({ ok: false, error: 'ကစားသမား မတွေ့ပါ။' });
    const balanceBefore = goldCoinsOf(player);
    const creditedCoins = Number(order.credited_coins ?? order.total_coins);
    const deducted = Math.min(balanceBefore, creditedCoins);
    const shortfall = creditedCoins - deducted;
    const balanceAfter = balanceBefore - deducted;
    await store.updatePlayerAdmin(player.id, {
      gold_coins: balanceAfter, coins: balanceAfter,
    }, atMs);
    await store.insertCoinTransaction({
      playerId: player.id, type: 'coin_purchase_refund', amount: -deducted,
      balanceAfter, level: null, phoneTier: null,
      reason: 'coin_purchase_refund:' + order.order_code + ':' + reason,
      clientResultId: 'coin-order-refund-' + order.id, createdAt: atMs,
    });
    const updated = await store.updateCoinOrder(order.id, {
      status: 'refunded', reviewed_by: admin.username, reviewed_at: atMs,
      review_reason: reason, refund_shortfall: shortfall,
    }, atMs);
    if (shortfall > 0) {
      await flagAnomaly(player.id, 'refund_shortfall', 'high', {
        orderId: Number(order.id), orderCode: order.order_code, shortfall,
      });
    }
    await audit(admin, 'coin_order_refund', 'coin_order', order.id, {
      orderCode: order.order_code, reason, creditedCoins,
      deducted, shortfall, balanceAfter,
    });
    res.json({
      ok: true, alreadyRefunded: false,
      order: publicCoinOrder(updated, atMs),
      goldCoins: balanceAfter, deducted, refundShortfall: shortfall,
    });
  });
}));

// --- Admin trade monitor ---
app.get('/api/admin/trade/listings', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const atMs = nowMs();
  await expireListings(atMs);
  const status = String(req.query.status || '').trim() || null;
  const listings = await store.listListings(status);
  res.json({ ok: true, listings: listings.map((l) => publicListing(l, atMs)) });
}));
app.get('/api/admin/trade/trades', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const status = String(req.query.status || '').trim() || null;
  const trades = await store.listTrades(status);
  const out = [];
  for (const t of trades) out.push(await publicTrade(t, nowMs()));
  res.json({ ok: true, trades: out });
}));
app.get('/api/admin/trade/reports', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const rows = await store.listTradeReports(100);
  res.json({
    ok: true,
    reports: rows.map((r) => ({
      id: Number(r.id), reporterId: Number(r.reporter_id),
      reporterName: r.reporter_name || null,
      reportedId: Number(r.reported_id),
      reportedName: r.reported_name || null,
      tradeId: r.trade_id == null ? null : Number(r.trade_id),
      listingId: r.listing_id == null ? null : Number(r.listing_id),
      reason: r.reason, status: r.status,
      createdAt: new Date(Number(r.created_at)).toISOString(),
    })),
  });
}));
app.get('/api/admin/trade/settings', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  res.json({ ok: true, settings: await tradeSettings() });
}));
async function adminUpdateTradeSettings(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const src = body.settings && typeof body.settings === 'object'
    ? body.settings : body;
  const current = await tradeSettings();
  const next = { ...current };
  try {
    if (src.feePercent !== undefined) {
      const v = Number(src.feePercent);
      if (!Number.isFinite(v) || v < 0 || v > 20) {
        throw new ValidationError('feePercent must be 0-20');
      }
      next.feePercent = v;
    }
    if (src.minLevel !== undefined) {
      next.minLevel = boundedInt(src.minLevel, 1, 100, 'minLevel');
    }
    if (src.newAccountCooldownHours !== undefined) {
      const v = Number(src.newAccountCooldownHours);
      if (!Number.isFinite(v) || v < 0 || v > 720) {
        throw new ValidationError('newAccountCooldownHours must be 0-720');
      }
      next.newAccountCooldownHours = v;
    }
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  await store.setConfig('trade_settings', JSON.stringify(next), nowMs());
  await audit(admin, 'trade_settings_update', 'config', 'trade_settings',
    { before: current, after: next });
  res.json({ ok: true, settings: next });
}
app.put('/api/admin/trade/settings', asyncHandler(adminUpdateTradeSettings));
app.post('/api/admin/trade/settings', asyncHandler(adminUpdateTradeSettings));

async function adminSetTradeFrozen(req, res, frozen) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const player = await adminTargetPlayer(req, res);
  if (!player) return;
  const atMs = nowMs();
  const fresh = await store.updatePlayerAdmin(player.id, {
    trade_frozen: frozen ? 1 : 0,
  }, atMs);
  await audit(admin, frozen ? 'trade_freeze' : 'trade_unfreeze',
    'player', player.id, {});
  res.json({ ok: true, player: adminPlayerSummary(fresh, atMs) });
}
app.post('/api/admin/players/:id/trade-freeze',
  asyncHandler((req, res) => adminSetTradeFrozen(req, res, true)));
app.post('/api/admin/players/:id/trade-unfreeze',
  asyncHandler((req, res) => adminSetTradeFrozen(req, res, false)));

// Reverse a completed trade (admin, audited). Items go back to their
// original owners; net coin credits are deducted back (to 0 floor with a
// shortfall flag) and gross escrow amounts returned. Fee is not refunded.
app.post('/api/admin/trade/trades/:id/reverse', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const trade0 = await store.tradeById(parseInt(req.params.id, 10));
  if (!trade0) return res.status(404).json({ ok: false, error: 'Trade မတွေ့ပါ။' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const reason = String(body.reason || '').trim().slice(0, 300);
  if (!reason) {
    return res.status(400).json({ ok: false, error: 'အကြောင်းရင်း (reason) ထည့်ရပါမည်။' });
  }
  await withTwoPlayerLocks(trade0.initiator_id, trade0.recipient_id, async () => {
    const atMs = nowMs();
    const trade = await store.tradeById(trade0.id);
    if (trade.status === 'reversed') {
      return res.json({
        ok: true, alreadyReversed: true,
        trade: await publicTrade(trade, atMs),
      });
    }
    if (trade.status !== 'completed') {
      return res.status(400).json({
        ok: false, error: 'ပြီးမြောက်သော Trade များသာ Reverse လုပ်နိုင်ပါသည်။',
      });
    }
    const items = await store.tradeItems(trade.id);
    // Validate current holders still have the items.
    for (const item of items) {
      const holderId = Number(item.owner_id) === Number(trade.initiator_id)
        ? trade.recipient_id : trade.initiator_id;
      const inv = await store.inventoryRow(holderId, item.item_id);
      const available = inv
        ? Number(inv.quantity) - Number(inv.reserved_quantity || 0) : 0;
      if (available < Number(item.quantity)) {
        return res.status(409).json({
          ok: false, code: 'REVERSE_ITEM_MISSING',
          error: 'ပစ္စည်း ပြန်ပေးရန် မလုံလောက်သဖြင့် Reverse မလုပ်ပါ။',
          itemId: Number(item.item_id),
        });
      }
    }
    for (const item of items) {
      const holderId = Number(item.owner_id) === Number(trade.initiator_id)
        ? trade.recipient_id : trade.initiator_id;
      const holderInv = await store.inventoryRow(holderId, item.item_id);
      await store.setInventoryQty(holderId, item.item_id,
        Number(holderInv.quantity) - Number(item.quantity),
        Number(holderInv.durability_percent ?? 100), atMs);
      const ownerInv = await store.inventoryRow(item.owner_id, item.item_id);
      if (ownerInv) {
        const newQty = Number(ownerInv.quantity) + Number(item.quantity);
        const newDur = Math.round(
          (Number(ownerInv.durability_percent ?? 100) * Number(ownerInv.quantity) +
           Number(item.durability_percent ?? 100) * Number(item.quantity)) / newQty);
        await store.setInventoryQty(item.owner_id, item.item_id, newQty, newDur, atMs);
      } else {
        await store.setInventoryQty(item.owner_id, item.item_id,
          Number(item.quantity), Number(item.durability_percent ?? 100), atMs);
      }
    }
    const feePercent = Number(trade.fee_percent);
    const legs = [
      { from: trade.recipient_id, to: trade.initiator_id,
        gross: Number(trade.initiator_coins),
        net: Number(trade.initiator_coins) -
          Math.ceil(Number(trade.initiator_coins) * feePercent / 100) },
      { from: trade.initiator_id, to: trade.recipient_id,
        gross: Number(trade.recipient_coins),
        net: Number(trade.recipient_coins) -
          Math.ceil(Number(trade.recipient_coins) * feePercent / 100) },
    ];
    let shortfall = 0;
    for (const leg of legs) {
      if (!leg.gross) continue;
      const fromPlayer = await store.playerById(leg.from);
      const deducted = Math.min(goldCoinsOf(fromPlayer), leg.net);
      shortfall += leg.net - deducted;
      const fromBalance = goldCoinsOf(fromPlayer) - deducted;
      await store.updatePlayerAdmin(leg.from, {
        gold_coins: fromBalance, coins: fromBalance,
      }, atMs);
      await store.insertCoinTransaction({
        playerId: leg.from, type: 'trade_reverse', amount: -deducted,
        balanceAfter: fromBalance, level: null, phoneTier: null,
        reason: 'trade_reverse:' + trade.id + ':' + reason,
        clientResultId: null, createdAt: atMs,
      });
      const toPlayer = await store.playerById(leg.to);
      const toBalance = goldCoinsOf(toPlayer) + leg.gross;
      await store.updatePlayerAdmin(leg.to, {
        gold_coins: toBalance, coins: toBalance,
      }, atMs);
      await store.insertCoinTransaction({
        playerId: leg.to, type: 'trade_reverse', amount: leg.gross,
        balanceAfter: toBalance, level: null, phoneTier: null,
        reason: 'trade_reverse:' + trade.id + ':' + reason,
        clientResultId: null, createdAt: atMs,
      });
    }
    const updated = await store.updateTrade(trade.id,
      { status: 'reversed' }, atMs);
    if (shortfall > 0) {
      await flagAnomaly(trade.initiator_id, 'trade_reverse_shortfall', 'high',
        { tradeId: Number(trade.id), shortfall });
    }
    await audit(admin, 'trade_reverse', 'trade', trade.id,
      { reason, shortfall });
    res.json({
      ok: true, trade: await publicTrade(updated, atMs), shortfall,
    });
  });
}));

// --- Admin phone model catalog CRUD ---
function parsePhoneModelBody(body, existing) {
  const src = body && typeof body === 'object' ? body : {};
  const brand = src.brand !== undefined
    ? String(src.brand).trim().slice(0, 60) : (existing && existing.brand);
  const model = src.model !== undefined
    ? String(src.model).trim().slice(0, 80) : (existing && existing.model);
  if (!brand || !model) throw new ValidationError('brand and model are required');
  let releaseYear = existing ? Number(existing.release_year) : undefined;
  if (src.releaseYear !== undefined) {
    releaseYear = boundedInt(src.releaseYear, 2010, 2100, 'releaseYear');
    if (releaseYear === undefined) {
      throw new ValidationError('releaseYear must be 2010 or later');
    }
  }
  if (!releaseYear) throw new ValidationError('releaseYear is required');
  let valueTier = existing ? existing.value_tier : 'budget';
  if (src.valueTier !== undefined || src.tier !== undefined) {
    valueTier = PHONE_TIER_ALIASES[
      String(src.valueTier || src.tier).trim().toLowerCase()];
    if (!valueTier) throw new ValidationError('valueTier is invalid');
  }
  const override = (value, field, current) => {
    if (value === undefined) return current == null ? null : Number(current);
    if (value === null || value === '') return null;
    const n = boundedInt(value, 0, 1000000, field);
    if (n === undefined) throw new ValidationError(field + ' is invalid');
    return n;
  };
  let repairTraits = existing
    ? publicPhoneModel(existing).repairTraits
    : defaultRepairTraits(brand, valueTier);
  if (src.repairTraits !== undefined) {
    if (!Array.isArray(src.repairTraits) || src.repairTraits.length > 20) {
      throw new ValidationError('repairTraits must be an array of up to 20 strings');
    }
    repairTraits = src.repairTraits.map((t) => String(t).trim().slice(0, 60))
      .filter(Boolean);
  }
  return {
    slug: phoneSlug(brand, model), brand, model, releaseYear,
    era: phoneEraOf(releaseYear), valueTier,
    rewardOverride: override(src.rewardOverride, 'rewardOverride',
      existing && existing.reward_override),
    compensationOverride: override(src.compensationOverride,
      'compensationOverride', existing && existing.compensation_override),
    repairTraits,
    availability: ['released', 'regional', 'announced', 'rumoured']
      .includes(String(src.availability || '').toLowerCase())
      ? String(src.availability).toLowerCase()
      : (existing && existing.availability) || 'released',
    active: src.active !== undefined ? !!src.active
      : (existing ? !!Number(existing.active) : true),
  };
}
app.get('/api/admin/phone-models', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const models = await store.listPhoneModels(false);
  res.json({
    ok: true, models: models.map(publicPhoneModel),
    disclaimer: PHONE_CATALOG_DISCLAIMER,
  });
}));
app.post('/api/admin/phone-models', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  let parsed;
  try {
    parsed = parsePhoneModelBody(req.body, null);
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  if (await store.phoneModelBySlug(parsed.slug)) {
    return res.status(409).json({ ok: false, error: 'ဤ Model ရှိပြီးသား ဖြစ်ပါသည်။' });
  }
  const created = await store.createPhoneModel(parsed, nowMs());
  await audit(admin, 'phone_model_create', 'phone_model', created.id,
    { brand: parsed.brand, model: parsed.model, valueTier: parsed.valueTier });
  res.status(201).json({ ok: true, model: publicPhoneModel(created) });
}));
async function adminUpdatePhoneModel(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const existing = await store.phoneModelById(parseInt(req.params.id, 10));
  if (!existing) return res.status(404).json({ ok: false, error: 'Model မတွေ့ပါ။' });
  let parsed;
  try {
    parsed = parsePhoneModelBody(req.body, existing);
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  const clash = await store.phoneModelBySlug(parsed.slug);
  if (clash && Number(clash.id) !== Number(existing.id)) {
    return res.status(409).json({ ok: false, error: 'ဤ Model ရှိပြီးသား ဖြစ်ပါသည်။' });
  }
  const updated = await store.updatePhoneModel(existing.id, {
    slug: parsed.slug, brand: parsed.brand, model: parsed.model,
    release_year: parsed.releaseYear, era: parsed.era,
    value_tier: parsed.valueTier,
    reward_override: parsed.rewardOverride,
    compensation_override: parsed.compensationOverride,
    repair_traits: JSON.stringify(parsed.repairTraits),
    availability: parsed.availability,
    active: parsed.active ? 1 : 0,
  }, nowMs());
  await audit(admin, 'phone_model_update', 'phone_model', existing.id,
    { brand: parsed.brand, model: parsed.model, valueTier: parsed.valueTier,
      active: parsed.active });
  res.json({ ok: true, model: publicPhoneModel(updated) });
}
app.put('/api/admin/phone-models/:id', asyncHandler(adminUpdatePhoneModel));
app.post('/api/admin/phone-models/:id', asyncHandler(adminUpdatePhoneModel));
async function adminDeletePhoneModel(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const existing = await store.phoneModelById(parseInt(req.params.id, 10));
  if (!existing) return res.status(404).json({ ok: false, error: 'Model မတွေ့ပါ။' });
  // Deactivate rather than hard-delete so level history stays meaningful.
  const updated = await store.updatePhoneModel(existing.id,
    { active: 0 }, nowMs());
  await audit(admin, 'phone_model_deactivate', 'phone_model', existing.id,
    { brand: existing.brand, model: existing.model });
  res.json({ ok: true, deactivated: true, model: publicPhoneModel(updated) });
}
app.delete('/api/admin/phone-models/:id', asyncHandler(adminDeletePhoneModel));
app.post('/api/admin/phone-models/:id/delete', asyncHandler(adminDeletePhoneModel));

// --- Admin audit log ---
// --- Admin server settings / status / export ---
app.get('/api/admin/settings', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  res.json({ ok: true, settings: serverSettings });
}));

async function adminUpdateServerSettings(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const before = { ...serverSettings };
  serverSettings = normalizeServerSettings({ ...serverSettings, ...body });
  await store.setConfig('server_settings', JSON.stringify(serverSettings), nowMs());
  await audit(admin, 'server_settings_update', 'config', 'server_settings',
    { before, after: serverSettings });
  res.json({ ok: true, settings: serverSettings });
}
app.put('/api/admin/settings', asyncHandler(adminUpdateServerSettings));
app.post('/api/admin/settings', asyncHandler(adminUpdateServerSettings));

app.get('/api/admin/status', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const atMs = nowMs();
  const players = await store.allPlayersAdmin();
  const online = players.filter((p) =>
    p.last_seen_at != null && atMs - Number(p.last_seen_at) <= 300000).length;
  res.json({
    ok: true,
    status: {
      service: 'fixmaster', gameName: 'FixMaster',
      storage: store.kind,
      uptimeSec: Math.floor(process.uptime()),
      nodeVersion: process.version,
      memoryRssMb: Math.round(process.memoryUsage().rss / 1048576),
      players: players.length,
      onlinePlayers: online,
      disabledPlayers: players.filter((p) => Number(p.disabled)).length,
      coinOrdersPending: (await store.listCoinOrders('submitted')).length,
      anomaliesUnresolved: (await store.listAnomalies(200, true)).length,
      settings: serverSettings,
      checkedAt: new Date(atMs).toISOString(),
    },
  });
}));

app.get('/api/admin/export/players.csv', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const atMs = nowMs();
  const players = await store.allPlayersAdmin();
  const escCsv = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const lines = [['id', 'name', 'game_id', 'phone_masked', 'level', 'completed',
    'total_stars', 'gold_coins', 'disabled', 'online', 'created_at',
    'last_active_at'].join(',')];
  for (const p of players) {
    const sum = adminPlayerSummary(p, atMs);
    lines.push([sum.id, escCsv(sum.name), escCsv(sum.gameId || ''),
      escCsv(sum.phoneMasked), sum.level, sum.completed, sum.totalStars,
      sum.goldCoins, sum.disabled ? 1 : 0, sum.online ? 1 : 0,
      sum.createdAt, sum.lastActiveAt].join(','));
  }
  await audit(admin, 'players_csv_export', 'export', 'players',
    { rows: players.length });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',
    'attachment; filename="fixmaster-players.csv"');
  res.send('\ufeff' + lines.join('\r\n'));
}));

app.get('/api/admin/audit', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const limitRaw = parseInt(req.query.limit, 10);
  const limit = Number.isInteger(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;
  const rows = await store.listAudit(limit);
  res.json({
    ok: true,
    audit: rows.map((r) => ({
      id: Number(r.id), admin: r.admin_username, action: r.action,
      targetType: r.target_type || null, targetId: r.target_id || null,
      details: parseJsonObject(r.details),
      createdAt: new Date(Number(r.created_at)).toISOString(),
    })),
  });
}));

// Player profile / friends / block / chat / milestone rewards (social.js).
socialModule.registerSocialRoutes(app, {
  store, playerFromReq, requireAdmin, audit, nowMs, asyncHandler,
  actionRateOk, rateLimited, progressOf, goldCoinsOf, withPlayerLock,
  sniffImageMime, boundedInt, publicInventoryRow, publicCoinTransaction,
  insertCoinTransaction: (tx) => store.insertCoinTransaction(tx),
  grantAccountXpTx: socialModule.grantAccountXpTx,
  TOTAL_LEVELS, rankOf: multiplayer.rankForPlayer,
});

// Multiplayer Mode (level-50 unlock) + Rank System (multiplayer.js).
multiplayer.registerMultiplayerRoutes(app, {
  store, playerFromReq, requireAdmin, audit, nowMs, asyncHandler,
  actionRateOk, rateLimited, progressOf,
});

// Static game files (final game export goes in public/).
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  setHeaders(res, filePath) {
    // index.html, the PWA manifest and the service worker must always be
    // revalidated so game/PWA updates reach players immediately. This is
    // static-file serving only; no API route or Android behaviour changes.
    if (filePath.endsWith('index.html') ||
        filePath.endsWith('manifest.json') ||
        filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
    if (filePath.endsWith('manifest.json')) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    }
  },
}));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'မတွေ့ပါ။' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'ပို့လိုက်သော အချက်အလက် ပုံစံ မှားနေပါတယ်။' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'ပို့လိုက်သော အချက်အလက် ကြီးလွန်းပါတယ်။' });
  }
  console.error('server error:', err && err.message);
  res.status(500).json({ error: 'ဆာဗာ အမှားအယွင်း ဖြစ်နေပါတယ်။ ခဏနေမှ ထပ်ကြိုးစားပါ။' });
});

async function start() {
  await store.init();
  await loadEconomyConfig();
  await loadServerSettings();
  const server = app.listen(PORT, () => {
    console.log('FixMaster server listening on port', PORT,
      '| storage:', store.kind);
  });
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    });
  }
  return server;
}

if (require.main === module) {
  start().catch((e) => {
    console.error('failed to start:', e && e.message);
    process.exit(1);
  });
}

module.exports = { app, start, normalizePhone };
// Test-only clock injection. Only present when NODE_ENV=test; there is no
// HTTP endpoint that can move the clock in production.
if (process.env.NODE_ENV === 'test') {
  module.exports._test = {
    setNow(ms) { nowOverrideMs = ms; },
    resetNow() { nowOverrideMs = null; },
    store,
  };
}
