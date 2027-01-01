// Admin settings tests: server status, maintenance mode, multiplayer
// toggle, players CSV export. Temporary SQLite DB.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3221;
const BASE = 'http://127.0.0.1:' + PORT;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prg-admin-test-'));
const child = spawn('node', ['server.js'], {
  cwd: path.join(__dirname, '..'),
  env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir,
    DATABASE_URL: '', ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'test-admin-pass' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { out += d; });

async function req(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, data, text };
}
let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg + '\n' + out.slice(-2000));
  passed++; console.log('ok -', msg);
}

(async () => {
  try {
    for (let i = 0; i < 50; i++) {
      try { const h = await req('GET', '/api/health'); if (h.data.ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    const login = await req('POST', '/api/admin/login',
      { username: 'admin', password: 'test-admin-pass' });
    assert(login.status === 200 && login.data.token, 'admin login');
    const admin = login.data.token;

    const noAuth = await req('GET', '/api/admin/settings');
    assert(noAuth.status === 401, 'settings requires admin');

    const settings = await req('GET', '/api/admin/settings', null, admin);
    assert(settings.data.settings.maintenanceMode === false &&
      settings.data.settings.multiplayerEnabled === true, 'default settings');

    const status = await req('GET', '/api/admin/status', null, admin);
    assert(status.data.status.storage === 'sqlite' &&
      typeof status.data.status.players === 'number' &&
      typeof status.data.status.onlinePlayers === 'number', 'server status');

    const reg = await req('POST', '/api/register',
      { name: 'Settings Tester', phone: '09123456789', password: 'secret123',
        deviceId: 'test-device-1' });
    assert(reg.status === 201 || reg.status === 200, 'register player');

    const csv = await req('GET', '/api/admin/export/players.csv', null, admin);
    assert(csv.status === 200 && csv.text.includes('phone_masked') &&
      csv.text.includes('Settings Tester'), 'players CSV export');
    assert(!csv.text.includes('09123456789'), 'CSV phone masked');

    // Maintenance on: player APIs blocked, admin + health still work.
    const on = await req('PUT', '/api/admin/settings',
      { maintenanceMode: true, maintenanceMessage: 'ပြင်ဆင်နေပါတယ်' }, admin);
    assert(on.data.settings.maintenanceMode === true, 'maintenance on');
    const blocked = await req('GET', '/api/leaderboard');
    assert(blocked.status === 503 && blocked.data.code === 'MAINTENANCE_MODE',
      'player API blocked in maintenance');
    const health = await req('GET', '/api/health');
    assert(health.status === 200 && health.data.maintenanceMode === true,
      'health reachable in maintenance');
    const adminOk = await req('GET', '/api/admin/settings', null, admin);
    assert(adminOk.status === 200, 'admin reachable in maintenance');
    const off = await req('PUT', '/api/admin/settings',
      { maintenanceMode: false }, admin);
    assert(off.data.settings.maintenanceMode === false, 'maintenance off');
    const open = await req('GET', '/api/leaderboard');
    assert(open.status === 200, 'player API open after maintenance off');

    // Multiplayer toggle.
    await req('PUT', '/api/admin/settings', { multiplayerEnabled: false }, admin);
    const mpBlocked = await req('POST', '/api/multiplayer/queue', {});
    assert(mpBlocked.status === 503 &&
      mpBlocked.data.code === 'MULTIPLAYER_DISABLED', 'multiplayer disabled blocks queue');
    const ranks = await req('GET', '/api/multiplayer/ranks');
    assert(ranks.status === 200, 'ranks still readable when multiplayer off');
    await req('PUT', '/api/admin/settings', { multiplayerEnabled: true }, admin);
    const mpOpen = await req('POST', '/api/multiplayer/queue', {});
    assert(mpOpen.status !== 503, 'multiplayer re-enabled');

    console.log('admin-settings: ' + passed + ' passed');
  } finally {
    child.kill();
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
