# FixMaster (ဖုန်းပြုပြင်ရေးဂိမ်း) — Server

Online backend for **FixMaster** (ဖုန်းပြုပြင်ရေးဂိမ်း), the public
phone-repair game: accounts, saved progress, player profiles / friends /
block / chat / milestone rewards,
server-enforced Gold Coin economy with 1-hour lockout + Tutorial Mode,
player shop/inventory, real-money Gold Coin top-up (manual WavePay/KBZPay
slip review), player-to-player Trade with server escrow, real-world phone
model catalog (2010 → current), owner Admin Dashboard, leaderboard,
certificate, and the static game files. **Not deployed yet** — this folder
is ready for the main agent to deploy later. No paid services.
**The game screen is Landscape (horizontal) only** — the Android app must
lock landscape orientation (`android:screenOrientation="landscape"`).

## How the final game connects

- The finished game export (HTML/CSS/JS, including the 100 levels, the
  Mobile Technology Knowledge section and the Mobile Mechanic Service
  section) is dropped into `public/` — `public/index.html` is the entry
  page. Whatever is in `public/` now is replaceable; just overwrite it.
- The Android APK WebView loads this server's URL, so the game and the API
  are same-origin. The game calls the API with relative paths
  (`/api/register`, …) and sends the session token as
  `Authorization: Bearer <token>`.
- Star keys in progress payloads are 0-based level indexes:
  `"0"` = level 1 … `"99"` = level 100.

## API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | – | Health check (`storage`: `postgres` or `sqlite`) |
| GET | `/api/content-version` | – | Content versions/packs, languages, phone requirements, live `economy` config (tiers/lock/tutorial rule), active `announcement` |
| POST | `/api/register` | – | `{name, phone, password}` → token + player + progress |
| POST | `/api/login` | – | `{phone, password}` → token + player + progress |
| POST | `/api/logout` | token | End this session |
| GET | `/api/me` | token | Own account + progress + `goldCoins`/`lockedUntil`/`lockRemainingSec`/`tutorialOnly` (grants Second Chance after lock expiry) |
| PUT/POST | `/api/progress` | token | Save progress (validated; **423 while locked**; client coin values ignored) |
| POST | `/api/level-result` | token | Server computes Gold Coin reward/compensation (see economy below) |
| GET | `/api/me/coin-transactions` | token | Own Gold Coin history, newest first |
| GET | `/api/tutorial` | optional | Tutorial/Learning Mode manifest; always allowed, practice changes nothing |
| GET | `/api/shop` | optional | Active shop items; filter `?category=&quality=&q=` |
| GET | `/api/me/inventory` | token | Own inventory with `durabilityPercent`/`broken`/`currentSellPrice` |
| POST | `/api/shop/buy` · `/api/shop/sell` | token | Buy/sell items (balance/stock/ownership/required level validated; 423 while locked) |
| POST | `/api/shop/maintain` | token | Restore item durability to 100% for coins (423 while locked) |
| POST | `/api/me/inventory/use` | token | Use items: tools wear, parts/consumables are consumed (423 while locked) |
| GET | `/api/leaderboard` | optional | Top 50: display name, stars, level only — never phone or coins |
| GET | `/api/certificate` | token | Certificate data, only after level 100 |
| GET | `/api/certificate/verify/:code` | – | Public verification by code (name/stars/date only) |
| GET | `/api/me/export` | token | Download own account data as JSON |
| DELETE | `/api/me` | token + `{password}` | Permanently delete account + progress + sessions |
| POST | `/api/me/delete` | token + `{password}` | Same, for clients that cannot send DELETE |
| POST | `/api/session/rotate` | token | Rotate session token (old token dies immediately) |
| GET | `/api/coin-packages` | – | Active Gold Coin packages + terms (never payment details) |
| POST | `/api/coin-orders` | token | `{packageId}` → order code, amount, expiry, payment accounts |
| POST | `/api/coin-orders/:id/submit` | token | Slip upload (base64 PNG/JPEG/WebP ≤2MB) + transactionId + senderPhone |
| GET | `/api/me/coin-orders` | token | Own coin orders/status |
| GET | `/api/me/notifications` | token | Coin-order decision notifications |
| GET/PUT | `/api/profile` | token | Own player profile (name/bio/frame/theme/privacy) |
| POST/GET/DELETE | `/api/profile/photo` | token | Profile photo upload/fetch/remove (authenticated blob) |
| GET | `/api/players/search?q=` · `/api/players/:gameId` | token | Search / public profile by Game ID or name (never phone) |
| POST/GET | `/api/friends/requests` · GET `/api/friends` | token | Friend requests and friend list |
| GET/POST/DELETE | `/api/blocks` | token | Block / unblock (two-sided) |
| POST | `/api/reports` | token | Report player/profile/chat message |
| GET/POST | `/api/chat/conversations` · `/:id/messages` | token | Friends-only chat with read receipts |
| GET/POST | `/api/rewards/milestones` · `/api/rewards/claim` | token | Milestone rewards (claim once, idempotent) |
| GET | `/api/phone-models` | – | Phone catalog; filter `?brand=&era=&tier=&q=` |
| GET | `/api/trade/listings` | – | Marketplace listings; filter `?category=&quality=&q=` |
| POST | `/api/trade/listings` · `/:id/cancel` · `/:id/buy` | token | Create (reserves item) / cancel / instant-buy a listing |
| POST | `/api/trade/offers` | token | Direct trade offer (items + coins, both sides) |
| GET | `/api/me/trades` · `/api/trade/offers/:id` | token | Trade history / one trade |
| POST | `/api/trade/offers/:id/counter` · `/lock` · `/confirm` · `/cancel` | token | Counter (resets locks) / escrow lock / final confirm (atomic swap) / cancel |
| POST | `/api/trade/report` · `/block` · `/unblock` | token | Report / block / unblock a player |
| GET/POST | `/admin`, `/api/admin/*` | admin | Owner Admin Dashboard + APIs (never linked from game) |

Progress rules enforced on the server (the client cannot cheat past them):

- **Server-authoritative progress (anti-MOD/HACK):** online stars,
  completions, score and upgrades are earned **only** through
  `POST /api/level-result`. Client-submitted stars/coins/balances in
  `/api/progress` are ignored (`droppedLevels` reports dropped star
  claims), so a MOD APK cannot fabricate progress or coins. Trade-off:
  offline/local progress cannot be uploaded as authoritative online
  progress by syncing stars.
- Levels unlock strictly in sequence.
- Stars 0–3 per level, 300 total maximum. Score and per-level `timeSec`
  and `mistakes` (in optional `results: {"0": {stars, score, timeSec,
  mistakes}}`) are bounded; out-of-range values get HTTP 400.
- Gold Coins and reputation are server-enforced: `coins`/`goldCoins`/`rep`
  sent to `/api/progress` are shape-checked but never applied as a balance.
  `progress.coins` is a legacy mirror of the server `goldCoins` balance.
- The server keeps the best of everything (merge-max), so an old device
  cannot erase newer progress.
- Certificate is issued only when level 100 is complete, in the registered
  account name, with a random verification code (`PRG-XXXX-XXXX-XXXX`)
  that anyone can check at `/api/certificate/verify/<code>`.

## Gold Coin economy + 1-hour lockout (server-enforced)

Every new account starts with **1,000 Gold Coins**. The client never sets a
balance: only `POST /api/level-result`, shop buy/sell/maintain, the Second
Chance rule and audited Admin adjustments change it, each recorded in the
coin transaction history (`type`, signed `amount`, `balanceAfter`, `level`,
`phoneTier`, `reason`, `clientResultId`, `createdAt`).

Phone value tiers (example models; real catalog below; also in
`/api/content-version` → `economy.tiers`):

| Tier id | Models | Value | Success reward | Damage compensation |
|---|---|---|---|---|
| `budget` | Orbit A12 / Value Y20 / Nova Lite 5 | 250k–600k MMK | +120 | −400 |
| `midrange` | Nova X50 / Orbit Note 12 / Pixel-class M8 | 700k–1.5M MMK | +300 | −1,200 |
| `flagship` | Nova Ultra 15 / Orbit Pro Max / Titan X1 | 1.8M–4.5M MMK | +800 | −3,500 |
| `foldable_premium` | Orbit Fold Z / Nova Flip Ultra | 4.5M–8M MMK | +1,500 | −7,000 |
| `data_critical_rare` | Orbit Vault X / Nova Archive Pro | customer data at risk | +2,500 | −12,000 |

`POST /api/level-result` body (level is 1-based here):

```json
{ "level": 3, "phoneTier": "flagship", "outcome": "damaged",
  "severity": "severe", "stars": 0, "score": 0, "timeSec": 240,
  "mistakes": 2, "usedItemIds": [12], "clientResultId": "unique-retry-id" }
```

Rules:

- `outcome`: `success` (stars 1–3, completes the level in sequence),
  `partial` (compensation = 15% of tier compensation, level does not
  complete), `failure` (no coin change), `damaged` (compensation = tier
  compensation × severity: minor 0.25 / moderate 0.5 / severe 1.0,
  rounded). Compensation applies on replays too. Damaged also −1 reputation.
- Full reward only on the first completion of a level. Replaying a
  completed level pays a 10% practice bonus at most once per UTC day per
  level, otherwise 0 (anti-farming). Response includes `coinDelta`,
  `goldCoins`, `compensationDue/Paid`, `unpaidCompensation`, `rewardKind`,
  `lockedUntil`, `lockRemainingSec`, `tutorialOnly`, `progress`.
- **Lock rule:** if compensation is more than the balance, the balance goes
  to 0 and `lockedUntil = server now + 60 minutes`. Paying compensation in
  full down to exactly 0 does **not** lock; only a later compensation the
  player cannot fully pay locks the account. Server time is authoritative.
- While locked the account is **Tutorial-Only**: `/api/progress`,
  `/api/level-result`, shop buy/sell/maintain and inventory use return
  **HTTP 423** with `lockedUntil`/`lockRemainingSec`/`tutorialOnly:true`.
  `/api/me`, `/api/tutorial`, `/api/content-version`, certificate verify,
  export and account delete still work. Tutorial practice must not change
  progress, stars, coins or inventory.
- **Second Chance:** on the first authenticated `GET /api/me` or
  `POST /api/level-result` after a coin lock expires, +200 coins are
  granted at most once per UTC day (recorded as a transaction; refreshing
  cannot repeat it). Admin-imposed locks do not earn a Second Chance.
- `clientResultId` makes level results (and shop trades) idempotent: a
  retry returns the original response with `duplicate:true` and never
  charges/pays twice — even if the original result locked the account.
- `usedItemIds` (optional): server validates ownership, required level and
  broken state, wears/consumes the items, and applies their summed
  `damageRiskReduction` (cap 50%) to compensation due. Do not also call
  `/api/me/inventory/use` for the same repair, or items wear twice.

## Shop + Inventory

Seeded catalog: **59 item types × 4 quality variants = 236 shop items**
across 8 real repair categories — `hand_tools` (precision screwdriver set
Phillips/Torx/Pentalobe/tri-point, tweezers, pry/spudger, opening picks,
suction cup, SIM ejector, anti-static brush), `opening_heat` (heat gun,
hot plate, screen separator, OCA laminator, bubble remover),
`diagnostics` (multimeter, DC power supply, battery tester, USB current
meter, thermal camera, oscilloscope, board test fixture),
`soldering_rework` (soldering/hot-air stations, solder wire, flux, wick,
jumper wire, BGA stencil, reballing kit, microscope, fume extractor),
`cleaning_safety` (ultrasonic cleaner, IPA kit, ESD mat/strap, safety
glasses, battery fireproof bag, magnetic screw tray), `spare_parts`
(display, battery, charging port/flex, camera, speaker, mic, vibration
motor, fingerprint, face module, motherboard, back glass, waterproof
seal), `software_calibration` (firmware flash, data recovery, display
calibration, battery/True Tone programmers — lawful owner-authorized use
only) and `consumables` (thermal paste/pad, Kapton/adhesive tape, wipes,
solder mask, UV glue).

- Quality tiers per item: tools/software/consumables
  `basic → standard → professional → master`; spare parts
  `copy → oem → genuine → master` (Admin may also use `industrial`).
  Each variant is its own item with `buyPrice`, `sellPrice` (30–60% of
  buy), `stock`, `durabilityMax`, `precision`, `successBonus`,
  `damageRiskReduction`, `timeReduction`, `requiredLevel`, `active`.
  Examples: Screwdriver Set basic 150, Multimeter basic 300, Heat Gun
  basic 600, Microscope basic 1,800, Soldering Station basic 2,500,
  Thermal Camera basic 5,000.
- Buy validates balance, stock, active flag and required level; sell
  validates ownership and pays `sellPrice` scaled by remaining
  `durabilityPercent` (broken items fetch 10% scrap). Inventory tracks
  `durabilityPercent`; using tools wears them (higher `durabilityMax`
  wears slower), parts/consumables are consumed. Broken items (0%) cannot
  be used until maintained (`POST /api/shop/maintain`, cost = 25% of buy
  price × missing durability, min 10) or replaced. Locked accounts cannot
  buy/sell/maintain/use. All trades are coin transactions
  (`shop_buy`/`shop_sell`/`shop_maintain`) and idempotent by
  `clientResultId`.

## Admin Dashboard (owner only)

After deploy the owner opens **`/admin`** on the server URL (for example
`https://<server>/admin`). It is a separate Burmese, phone-friendly page
and is **never linked from the player game**. Login uses only the
`ADMIN_USERNAME` and `ADMIN_PASSWORD` environment variables set on the
host — there is no hardcoded password, and if either variable is missing
admin login is disabled with a clear message (HTTP 503). Admin sessions
are random tokens stored hashed (12-hour expiry); 5 failed logins lock
that IP+username out for 15 minutes. Player tokens cannot access
`/api/admin/*`.

Dashboard/API (`/api/admin/*`) features:

- Overview: players, locked now, disabled, total coins, shop sales
  count/coins, levels completed, certificates, low-stock count.
- Players: list/search with **masked phone by default**, level/stars/
  coins/locked-until/created/last-active; detail with coin transactions +
  inventory. Actions: adjust coins ± (reason mandatory), lock/unlock,
  reset progress (confirm required; coins/inventory/result history kept),
  disable/enable, reveal full phone (audited). Player passwords/hashes are
  never shown.
- Shop management: filter by category/quality/search, low-stock view,
  create/edit/deactivate/delete variants (price, stock, durability,
  precision, success bonus, risk reduction, time reduction, required
  level, active), bulk price adjustment % by category/quality, sales
  history. Referenced items are deactivated instead of deleted so
  inventory/history stay intact.
- Economy config: starting coins, lock minutes, per-tier
  reward/compensation — stored in the DB `config` table, applied
  immediately to new accounts and new level results.
- Announcements: create/activate/deactivate/delete; the active message is
  served to the game via `/api/content-version`.
- Certificates: list, revoke, restore (revoked codes fail public verify).
- Gold Coin sales: payment-account settings, package CRUD, order queue
  with slip view, approve (package amount or owner-typed custom amount
  with reason) / reject / refund-revoke, sales reports.
- Player profile/social: full per-player view (profile, friends, blocks,
  reports, milestone claims, coins, inventory, trades, coin orders,
  level/stars, lock/suspend/ban, certificate), profile moderation
  (photo/name remove/block), frame/theme grant/revoke, force
  unfriend/block, inventory adjust, report queue with reported-chat-only
  view, milestone reward config + claim history. See the social section
  below.
- Security: anomaly flags with resolve; suspend/ban/unban players.
- Trade monitor: listings/trades/reports, fee/level/cooldown settings,
  trade freeze/unfreeze, audited trade reverse.
- Phone models: catalog CRUD (brand/model/year/tier/overrides/traits/
  availability) with audit.
- **Audit log:** every admin action (login success/failure/lockout,
  phone reveal, coin adjust, lock/disable/reset, shop CRUD/bulk price,
  economy/announcement/certificate changes) is recorded with admin name,
  target and details.


Security: passwords hashed with scrypt; session tokens are random and only
their SHA-256 hash is stored (90-day expiry); passwords/raw tokens are
never logged or returned except the token in register/login responses.
Per-IP rate limiting, security headers (CSP, nosniff, frame denial), and
CORS that is same-origin by default — only origins listed in
`ALLOWED_ORIGINS` are reflected, never a wildcard.

Phone numbers: flexible international format. Myanmar numbers in
`09…` / `959…` / `+959…` form are the same account; other countries keep
`+<country><number>` form.

## Gold Coin top-up with real money (WavePay / KBZPay, manual review)

Players with enough Gold Coins buy spare parts in the in-game shop. Players
without enough coins can buy Gold Coins by transferring real money to the
owner's WavePay/KBZPay account. **Gold Coins are in-game only: no cash-out,
withdrawal, transfer or exchange** (terms are served in
`/api/content-version` → `coinTerms` and with every package/order response).

Seeded packages (Admin-editable, with optional bonus coins):
500 = 2,500 MMK · 1,000 = 5,000 · 2,500 = 11,000 · 5,000 = 20,000 ·
12,000 = 45,000 MMK.

Flow:

1. `GET /api/coin-packages` — packages + terms. Payment details are
   **never** in this response or in content-version.
2. `POST /api/coin-orders {packageId}` (auth) — creates an order
   (`COIN-XXXXXXXX`, amount, 24-hour expiry) and returns the owner's
   WavePay/KBZPay number + account name **only to that authenticated
   player**. If the owner has not set payment accounts yet, this returns
   HTTP 503 `PAYMENT_NOT_CONFIGURED`.
3. Player transfers the exact amount, then
   `POST /api/coin-orders/:id/submit` with `paymentMethod`
   (`wavepay`/`kbzpay`), `transactionId`, `senderPhone` and
   `slipImageBase64` (PNG/JPEG/WebP, decoded ≤ 2 MB, magic bytes checked,
   stored as a DB blob — never in a public folder or listable URL).
   Duplicate slip hash or duplicate transaction ID → HTTP 409 + anomaly
   flag. **Coins are not credited on submit.**
4. Owner reviews in Admin Dashboard → "Gold Coin ရောင်းချမှု": slip view
   (admin-auth only), approve — the owner personally credits the coins,
   package amount by default or a custom amount typed in the Dashboard
   (reason mandatory when it differs; amount/reason/order code/time go
   to the coin transaction + audit log; double-approve is idempotent and
   never double-credits), reject (reason mandatory), refund/revoke
   (reason mandatory; deducts the actually-credited amount up to the
   balance, shortfall flagged), sales report (today/month/total/
   refunded/net MMK, packages sold), package CRUD and payment-account
   settings. Every action is audit-logged; audit entries store only masked
   payment numbers.

**Owner setup after deploy:** the owner (NayZin) enters his own
KBZPay/WavePay account number + account name in Admin Dashboard → Gold
Coin sales payment settings after deploy (stored in DB; shown to a player
only after that authenticated player creates a coin order), or via the optional
`PAYMENT_WAVEPAY_NUMBER` / `PAYMENT_WAVEPAY_NAME` / `PAYMENT_KBZPAY_NUMBER`
/ `PAYMENT_KBZPAY_NAME` env vars (names only in `.env.example`). No real
payment numbers are hardcoded in this repo.

Refund policy: approved purchases are final, except coins credited in
error or where the payment is reversed may be revoked by the owner
(refund/revoke above). Coins have no cash value and cannot be withdrawn.

## Player Profile / Friends / Block / Chat / Milestone Rewards

Implemented in `social.js` on top of the same store (SQLite + Postgres
schema/migration in `server.js`). All endpoints need
`Authorization: Bearer <token>` (plus `X-Device-Id` when the session is
device-bound, same as the rest of the API). `GET /api/social/manifest`
returns frame/theme catalogs, report categories, limits and the privacy
field list for the game UI.

| Method | Path | Purpose |
|---|---|---|
| GET/PUT | `/api/profile` | Own profile; PUT `{displayName?, bio?, avatarFrame? (null removes), profileTheme?, showOnline?, showLastSeen?}` |
| POST/GET/DELETE | `/api/profile/photo` | Upload `{photoBase64}` (PNG/JPEG/WebP, ≤1MB, magic bytes) / fetch own photo / remove |
| GET | `/api/players/search?q=` | Search by Game ID or display name (rate-limited; phone search refused) |
| GET | `/api/players/:gameId` · `/:gameId/photo` | Public profile / photo (authenticated only, no public URL) |
| POST | `/api/friends/requests` `{gameId}` | Send friend request |
| GET | `/api/friends/requests` | `{incoming, outgoing}` pending requests |
| POST | `/api/friends/requests/:id/accept\|decline\|cancel` | Respond to / withdraw a request |
| GET | `/api/friends` | Friend list with online status |
| DELETE/POST | `/api/friends/:gameId` · `/:gameId/unfriend` | Unfriend |
| GET/POST | `/api/blocks` `{gameId}` | Block list / block |
| DELETE/POST | `/api/blocks/:gameId` · `/:gameId/unblock` | Unblock |
| POST | `/api/reports` `{gameId, category, details?, contextType?, contextId?}` | Report a player (`contextType:"chat_message"` + message id for chat reports) |
| GET | `/api/reports/mine` | Own reports and review status |
| GET/POST | `/api/chat/conversations` | List / get-or-create conversation `{gameId}` (friends only) |
| GET/POST | `/api/chat/conversations/:id/messages` | Paginated messages (`?limit=&before=`, marks read) / send `{body}` ≤500 chars, emoji OK |
| POST | `/api/chat/conversations/:id/read` · GET `/api/chat/unread-count` | Read receipts / unread total |
| GET | `/api/rewards/milestones` | Milestones with eligible/claimed/granted state |
| POST | `/api/rewards/claim` `{level}` | Claim once (idempotent; repeat returns original grant) |
| POST | `/api/presence/heartbeat` | Refresh online/last-seen |
| GET | `/api/me/notifications` | Coin-order decision notifications (approved/rejected/refunded) |

Profile rules:

- **Game ID** `PR-XXXX-XXXX` is unique, human-readable and immutable; it
  is assigned at registration and backfilled for older accounts. It is
  the public identifier — phone numbers and emails never appear in
  public profiles, search results or the leaderboard.
- Display name 2–30 chars, banned/reserved words and phone-like numbers
  refused, **7-day change cooldown**. Bio ≤160 chars. Avatar frame and
  profile theme can only be equipped when owned.
- Profile photo is stored as a DB blob and served only to authenticated
  players; blocked players cannot see each other's photo or profile.
- Presence: `online` = seen within 5 minutes; `showOnline` /
  `showLastSeen` privacy toggles hide each field from other players.

Friends / block / chat rules:

- Friend requests: send/accept/decline/cancel, 200-friend cap, request
  rate limit. Chat is **friends-only** (mutual acceptance), with message
  length limit, per-minute rate limit, repeated-message spam guard,
  basic banned-word masking, read receipts and cursor pagination.
- **Blocking is two-sided**: while a block exists in either direction,
  friend requests, chat messages and trade offers are refused both
  ways; blocking also removes the friendship and cancels pending
  requests. The legacy `/api/trade/block` applies the same side effects.
- Reports use fixed categories (`harassment`, `spam`, `scam`,
  `inappropriate_profile`, `inappropriate_chat`, `cheating`, `other`).
  **Admin can read chat only through a report that references a chat
  message** (`GET /api/admin/reports/:id/chat`, ±25 messages around the
  reported one), and every such view is audit-logged. There is no
  general admin chat-reading endpoint.

Milestone rewards (server-authoritative, claim once, idempotent —
`UNIQUE(player_id, level)` + coin-transaction `client_result_id`):

| Level | Reward |
|---|---|
| 10 | Avatar frame `frame_level10` |
| 20 | Avatar frame `frame_level20` |
| 50 | Premium avatar frame `frame_level50_premium` |
| 60 | Free repair tool (default Precision Screwdriver Set – Professional) into inventory |
| 70 | 3,000 Gold Coins |
| 90 | Random spare part chosen by the server into inventory |
| 100 | Expert frame `frame_level100_expert` + Live Animation profile theme + 10,000 Gold Coins |

Eligibility is completed levels on the server; claiming early is refused
and repeat claims return the original grant without paying again. Coin
grants appear in `/api/me/coin-transactions`. The owner edits coin
amounts / level-60 tool SKU in Admin (`GET/PUT /api/admin/rewards/config`;
frame/theme ids are fixed) and sees claim history at
`GET /api/admin/rewards/claims`. Config changes are audit-logged and do
not alter already-claimed rewards.

Admin full player control (Development Admin Dashboard):

- `GET /api/admin/players/:id/full` — one payload with profile
  (photo/name/bio/Game ID/frame/theme/owned cosmetics/privacy),
  friends, blocks both ways, friend requests, reports made/received,
  milestone claims, Gold Coin balance + transactions, inventory,
  trades, coin orders (with slip links), recent level results,
  level/stars, lock/suspend/ban/trade-freeze state and certificate.
  The view itself is audit-logged. **Passwords/hashes are never
  returned to anyone, including Admin**; the full phone number is only
  available through the audited reveal-phone action.
- `PUT /api/admin/players/:id/profile` (edit name/bio/frame/theme/
  privacy), `POST /api/admin/players/:id/cosmetics` (grant/revoke
  frames/themes), `POST /api/admin/players/:id/social-control`
  (force unfriend/block/unblock), `POST /api/admin/players/:id/inventory`
  (set/delta quantity, escrow-reserved items protected),
  `GET /api/admin/players/:id/photo`,
  `POST /api/admin/players/:id/profile-moderation`
  (`remove_photo`/`block_photo`/`unblock_photo`/`reset_name`/
  `block_name`/`unblock_name`), report queue + review
  (`GET /api/admin/reports`, `POST /api/admin/reports/:id/review`).
  Every admin action writes an audit-log entry.
- The `/admin` Dashboard exposes all of this: player detail shows the
  full profile/social/claims/orders/trades view with moderation
  buttons, and the "Profile / Report / Reward" tab holds the report
  queue, reported-chat view, milestone reward config and claim history.
  Shop, economy, announcements, certificates, coin sales, trade
  monitor, phone models, security flags and the audit log keep their
  existing tabs.

Owner-credited Gold Coins: when approving a coin order the owner
personally credits the coins — package amount by default, or a custom
amount typed in the Dashboard (`POST /api/admin/coin-orders/:id/approve
{customCoins, reason}`; reason mandatory when the amount differs from
the package). The credited amount, reason, order code and time are
recorded in the coin transaction and the audit log; double-approve is
idempotent and never double-credits. Mistakes are reversed with
refund/revoke (`POST .../refund {reason}` — reason mandatory), which
deducts the actually-credited amount. Coins enter the player's account
only at owner approval, and the player sees the result via
`GET /api/me/notifications` and the order's `notification` field.

## Player-to-player Trade (server escrow)

Trade is a main attraction: players trade needed tools/spare parts with
each other, only inside the game through server escrow. **Off-platform
real-money trades are prohibited and Gold Coins have no cash-out** —
warnings are returned with every trade response and in content-version
(`trade.warnings`). The game screen is **Landscape only**.

- **Marketplace listings:** create a listing for an owned item with asking
  coins and/or a wanted-item description; browse/search/filter by
  category/quality. The listed quantity is **reserved** (cannot sell, use
  or trade elsewhere) until cancel/expiry (7 days) or sale. Instant-buy at
  the asking price applies the trade fee.
- **Direct offers:** offer items + coins to another player; either side
  may counter-offer. **Any change releases escrow and resets both locks
  and confirmations.** Each side locks its side into escrow (coins are
  deducted, items reserved — escrowed items cannot be sold/used/traded
  elsewhere), then both final-confirm within expiry (48 hours). The server
  validates ownership/durability/balance at lock and at execution and
  performs the swap in **one DB transaction** (items, coins, fee,
  histories). Double-confirm is idempotent. Cancel/expire releases escrow
  fully. If escrow is missing at execution, the trade is cancelled, escrow
  released and an anomaly flagged.
- **Fee:** admin-configurable percent, default **2% of each coin leg**,
  deducted from what the receiver gets. Admin also configures minimum
  level (default 2) and new-account cooldown hours (default 0).
- **Safety:** tutorial-locked, suspended/banned, trade-frozen or
  too-new/low-level accounts cannot trade; duplicate/concurrent trades on
  the same item are rejected by reservation; rate limits apply; trade
  history is kept for both players; players can report/block each other.
  Admin Dashboard → "Trade စောင့်ကြည့်မှု" shows listings, trades and
  reports, fee/level/cooldown settings, per-account freeze/unfreeze, and
  audited reverse of a completed trade (items/coins returned, fee not
  refunded, shortfall flagged).

## Phone model catalog (2010 → current)

`GET /api/phone-models` and `/api/content-version` → `phoneModels` carry
**200+ real-world models** across Huawei, Xiaomi, Oppo, Vivo, OnePlus,
Infinix, Tecno, Redmi, Samsung, iPhone and Poco, by era: 2010–2013
(iPhone 4/4S/5, Galaxy S/S2/S3, Ascend P1/G300, Mi 1/2, Find 5, Vivo X1,
Redmi 1), 2014–2017, 2018–2020, 2021–2023 and 2024–current, including the
latest 2025–2026 models for the final levels (81–100): Redmi Note 17/18
series incl. **Redmi Note 18 Pro Max** (10,080 mAh silicon-carbon,
6.83" 1.5K AMOLED 120 Hz, IP69K, 67 W traits), Infinix Smart/Hot/Note/GT/
Zero, Tecno Spark/Camon/Pova/Phantom, Galaxy S25/S26/Z Flip/Fold/A56/A36,
iPhone 16/17/18/Air/Duo, Xiaomi 15/17/18 + Poco F/X/M, Oppo Find X8/X9/X10
+ Reno, Vivo X200/X300/V/S/Y, OnePlus 13/15/16/Nord, Huawei Pura/Mate/
Nova. Each model has brand, model, releaseYear, era, valueTier, optional
reward/compensation override, repairTraits and **availability**
(`released` / `regional` / `announced` / `rumoured`) — rumoured or
unreleased models are never claimed as released, and regional availability
is marked. Final levels should use the newest released/regional models.

`POST /api/level-result` accepts `modelId` (or `modelSlug`): the catalog
value tier and any override are authoritative over any client-sent
`phoneTier`, and the model is echoed in the response. Admin Dashboard →
"ဖုန်း Model များ" can add/edit/deactivate models (brand, model, year,
tier, overrides, traits, availability) with audit, so future models need
no code changes. **No brand logos are used; brand/model names are for
repair education and identification only, with no affiliation or
endorsement by any manufacturer** (disclaimer served with the catalog).

## Multiplayer Mode + Rank System (level-50 unlock)

Implemented in `multiplayer.js` (tables `mp_ratings`, `mp_queue`,
`mp_matches`, `mp_participants`, created lazily; works on SQLite and
Postgres). Real players only — there is no bot fallback.

- **Unlock gate:** contiguous completed levels >= 50, enforced server-side
  (`403 MULTIPLAYER_LOCKED` with `completed`/`required`); the client shows
  a lock + progress bar.
- **Matchmaking:** `POST /api/multiplayer/queue` pairs the nearest
  rank-points opponent; the allowed gap starts at ±200 and widens by
  100 every 30s waited (cap 3000). Queue timeout 5 minutes, cancel via
  `POST /api/multiplayer/queue/cancel`. One queue entry per player, never
  self-paired, blocked pairs never match.
- **Match:** server picks the same challenge for both (level 51-100,
  phone model, fault seed). Ready phase (60s) -> 5s countdown -> 10-minute
  repair window. Live opponent progress via
  `POST /api/multiplayer/matches/:id/progress` + polling
  `GET /api/multiplayer/matches/:id`. Rematch needs both players to agree.
- **Scoring (server-authoritative):**
  `score = stars*1000 + (QC pass ? 500 : 0) - mistakes*75 + timeBonus`,
  `timeBonus = clamp(round((600 - elapsedSec) * 2), 0, 1200)` with
  `elapsedSec` from server timestamps. Stars are capped by mistakes/QC.
  Submits under 30s are rejected (`422 IMPLAUSIBLE_TOO_FAST`), duplicate
  submits are idempotent, non-participants get 404, and at the deadline a
  submitted player beats an unfinished opponent (neither submitted = draw).
- **Rank:** 9 original tiers x 3 divisions (III/II/I) — Apprentice (0),
  Trainee Technician (100), Skilled Technician (250), Seasoned Technician
  (450), Expert Technician (700), Master Technician (1000), Guru
  Technician (1400), Legendary Technician (1900), Grand FixMaster (2500).
  Elo-style points (K=32, minimum gain 8, floor 0); beating a stronger
  opponent pays more. Rank is shown in profile, both leaderboards and the
  Multiplayer card. Season is stored in config; Admin can reset it
  (points halved by default), adjust a player's points, cancel a match
  and view match history — all audit-logged.
- **Endpoints:** `GET /api/multiplayer/ranks|me|status|leaderboard|matches`,
  `POST /api/multiplayer/queue`, `POST /api/multiplayer/queue/cancel`,
  `GET /api/multiplayer/matches/:id`,
  `POST /api/multiplayer/matches/:id/ready|progress|submit|forfeit|rematch`,
  `GET /api/admin/multiplayer/matches|players`,
  `POST /api/admin/players/:id/rank-points`,
  `POST /api/admin/multiplayer/season-reset`,
  `POST /api/admin/multiplayer/matches/:id/cancel`.
- **Client:** Multiplayer card + VS/countdown/result overlay reusing the
  normal level gameplay; `api()` shows a server wake-up banner after 4s
  and auto-retries network/gateway failures twice with backoff (GETs
  always; POSTs only when marked idempotent).

## Anti-MOD/HACK security (server-authoritative)

Honest limit first: **no client can be made 100% unmoddable.** What server
authority guarantees is that a MOD APK cannot create coins, progress,
inventory, shop stock or payment approvals, and tampered/abusive clients
can be detected and blocked from online play.

- All balances, progress, inventory, shop, trade escrow and payment state
  are computed and stored server-side only; client-submitted coin/balance/
  star totals are ignored.
- Level-result plausibility: sequential unlock, stars 0–3, score/duration/
  mistake bounds, minimum duration per level band (impossible speed
  rejected + flagged), reward only on first success, replay farming
  limits, per-account/IP/device rate limits, idempotency keys for level
  results, shop trades and coin-order credit/refund.
- Sessions: random tokens stored hashed, device binding (`deviceId` on
  register/login, `X-Device-Id` header afterwards; only the hash is
  stored), max 3 active sessions, `POST /api/session/rotate`.
- Anomaly flags shown in Admin (impossible speed, implausible score/
  duration/mistakes, repeated failures then huge success, many accounts on
  same device/IP, duplicate slips/transactions, refund/trade shortfalls,
  device risk signals, trade reports) with suspend/ban/unban and trade
  freeze. Root/debug/emulator/integrity signals sent by the client
  (`riskSignals`) are for risk scoring only, never the sole ban reason.
- Player and admin login lockouts (5 failures → 15 minutes), audit log,
  security headers/CSP, strict input validation, slip upload hardening
  (size/type/magic bytes, DB storage, admin-only viewing).

Android side (APK project): release signing with a private keystore, R8
obfuscation/minification, certificate pinning to the server, Play
Integrity API when distributed on Play Store, root/debug/emulator signals
sent to the server for risk scoring, stable `deviceId` + `X-Device-Id` on
authenticated requests, periodic session rotation, and **Landscape
orientation locked**.


## Persistence

- `DATABASE_URL` set → Postgres. This is the production mode: data
  survives redeploys and restarts.
- `DATABASE_URL` not set → local SQLite file in `DATA_DIR` (default
  `./data/app.db`). Development and tests only — on Render's free tier the
  disk is ephemeral, so **never run production without `DATABASE_URL`**,
  or accounts/progress will be lost on redeploy.

## Environment variables (names only — values live on the host)

See `.env.example`: `PORT`, `DATABASE_URL`, `DATABASE_SSL`,
`ALLOWED_ORIGINS`, `DATA_DIR`, `CONTENT_VERSION`, `GAME_VERSION`,
`MANUAL_VERSION`, `CONTENT_UPDATED_AT`, `ADMIN_USERNAME`,
`ADMIN_PASSWORD` (owner Admin Dashboard login; set both on the host,
never commit values), and optional `PAYMENT_WAVEPAY_NUMBER`,
`PAYMENT_WAVEPAY_NAME`, `PAYMENT_KBZPAY_NUMBER`, `PAYMENT_KBZPAY_NAME`
(owner coin-top-up accounts; or set them in the Admin Dashboard). Bump the content/game/manual
versions when new levels or knowledge/service content ships so the APK can
detect updates via `/api/content-version`. No real credentials belong in
this folder or in git.

## Run and test locally

```bash
npm install
npm test     # 754 API tests (53 smoke + 389 economy + 246 social + 66 multiplayer) on temp SQLite DBs
npm start    # http://localhost:3000
```

## Deploy steps for the main agent (later, not done here)

1. Put the final game export into `public/` (overwrite `index.html`).
2. Push this folder to its GitHub repo.
3. On Render, create a Blueprint from `render.yaml` (free web service +
   free Postgres, Singapore). It wires `DATABASE_URL` from the database
   automatically; set content version env vars if they changed, and set
   `ADMIN_USERNAME` / `ADMIN_PASSWORD` (marked `sync: false`, so Render
   prompts for them) for the owner's `/admin` dashboard.
4. Wait for `/api/health` to return `{"ok":true,...,"storage":"postgres"}`.
5. Put the final `https://…onrender.com` URL into the Android project's
   `GAME_URL` constant and rebuild the APK (see the Android README).

Free-hosting limits to tell players about honestly: the free web service
sleeps after inactivity, so the first open can take ~30–60 seconds; the
free Postgres has storage limits and an expiry policy on Render's side, so
check its current terms before launch and plan a backup/export routine
(`/api/me/export` is per-player; a full DB backup is a host-side task).

## Privacy, data deletion, and customer-data ethics (for the final APK)

The final APK must ship a plain-language privacy policy (in the game's
languages) covering at least:

- **What is collected and why:** display name + phone number + password
  (hashed) for the account; progress/stars for saving and the leaderboard;
  Gold Coin balance/transactions, shop inventory, trade listings/offers
  and lock state for the game economy; certificate name/code for
  verification; for coin top-up orders only, the payment slip image,
  transaction ID and sender phone the player submits (visible only to the
  owner in the Admin Dashboard, for payment verification); device ID hash,
  IP and optional root/debug/emulator risk signals for anti-cheat. Nothing
  else — no contacts, no location, no advertising identifiers. The owner Admin
  Dashboard can view accounts (phone masked by default, reveal audited)
  and every admin action is audit-logged.
- **What is public:** leaderboard shows display name, stars and level
  only. Certificate verification shows the certificate name, stars and
  issue date only. Phone numbers are never shown to other players.
- **Player rights in the app:** view/export own data
  (`GET /api/me/export`) and delete the account permanently
  (`DELETE /api/me`, password-confirmed) from Settings, without needing to
  contact anyone. Deletion also removes progress, sessions, coin/shop
  history, inventory, listings and the certificate. Payment slips belong
  to coin orders; the owner should delete/retain them only as long as
  needed for payment verification and dispute handling.
- **Customer-data ethics taught in the game:** the Mobile Mechanic Service
  content must model correct handling of real customers' phones — get
  consent before accessing data, never browse or copy customer photos/
  messages, back up only with permission, wipe/return data as agreed,
  explain estimates and warranty terms before repair, and keep intake
  records (device condition, faults, accessories) honest and private.
  The game's own data practices above should match what it teaches.
- **Safety content:** battery/board-level work in the knowledge and
  service sections must include real safety warnings (swollen batteries,
  ESD, heat, chemicals, data-loss risk) and "know your limit / refer to a
  professional" guidance, so the content is beyond criticism.

## Game client notes (final)

- `public/index.html` is the complete game: 100 levels in 5 chapters,
  board-level faults, fault combinations with a hidden second fault,
  trap/decoy steps, Before/After result presentation with function
  animation, mistake replay and customer reaction, Mobile Technology
  Knowledge + Mobile Mechanic Service manual (intake, estimate, QC,
  warranty, data privacy, board-level, software, safety), Settings with
  6 languages (Myanmar, English, Hindi, Chinese, Japanese, Korean),
  graphics quality Auto/Oppo A77s-Snapdragon 680 Smoothest/Low/Medium/
  High/Ultra (A77s profile auto-default on Snapdragon 680 / Adreno 610 /
  8GB: DPR<=1.25, render scale 0.85, dynamic floor 0.45, 512px shadow +
  fake blob shadow, particle cap 80, FX DPR 1.0, no dust/confetti,
  chunked frame-budget renders, 60fps target; Ultra selectable),
  phone requirements (minimum Snapdragon 665 / RAM 6GB, recommended
  Snapdragon 680 / RAM 8GB, plays smoothly on Oppo A77s, maximum Snapdragon 8 Gen 1 / RAM 12GB), Gold Coin penalty system (damage
  compensation by phone-value tier; insufficient coins lock play for
  1 hour with Tutorial/Learning Mode only), privacy policy and
  data export/delete in Settings, certificate with the registered
  account name after level 100 (server verification code shown when
  online).
- The APK bundles this game and calls the API at
  `https://phone-repair-game.onrender.com` from a `file://` origin, so
  deploy must set `ALLOWED_ORIGINS=null` (already in `render.yaml`).
- Gold Coins are server-authoritative: starting balance 1,000, phone
  tiers budget/midrange/flagship/foldable-premium/data-critical-rare,
  `POST /api/level-result` computes rewards and damage compensation,
  and compensation beyond the balance locks the account for 1 hour
  (Tutorial/Learning Mode only, server-enforced with HTTP 423).
- Shop + Inventory: 8 real repair categories (hand tools, opening/heat,
  diagnostics, soldering/rework, cleaning/safety, spare parts,
  software/calibration, consumables), 4 quality tiers per item with
  different price/precision/durability/success bonus/damage-risk
  reduction/time bonus. Players buy, equip up to 5 items for a level
  (wear/consumption applied server-side), maintain and resell items.
- Admin Dashboard at `/admin` (separate page, never linked from the
  player game): set `ADMIN_USERNAME` / `ADMIN_PASSWORD` env vars on
  the host. Controls player accounts, Gold Coins, locks, shop items,
  quality, price, stock and effects, with an audit log.
