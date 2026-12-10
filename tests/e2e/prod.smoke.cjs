// Read-only smoke test against a deployed site (default: production). Writes NOTHING:
// no login, no submissions — safe to run any time.
//   node --test tests/e2e/prod.smoke.cjs
//   BASE_URL=https://<preview>.vercel.app node --test tests/e2e/prod.smoke.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, before, after } = require('node:test');
const { chromium } = require('playwright');

const BASE = (process.env.BASE_URL || 'https://klongthom-sales.vercel.app').replace(/\/$/, '');
const SHOTS = path.join(__dirname, 'screenshots', 'prod');
let browser;

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome' });
});
after(() => browser?.close());

const get = (p, init) => fetch(BASE + p, { redirect: 'manual', ...init });
const timed = async (p, init) => { const t = performance.now(); const r = await get(p, init); await r.arrayBuffer(); return [r, performance.now() - t]; };

// ── API / security (no session) ───────────────────────────────────────────
test('health responds quickly', async () => {
  await get('/api/health'); // wake a cold function
  const [r, ms] = await timed('/api/health');
  assert.equal(r.status, 200);
  assert.ok(ms < 3000, `health took ${Math.round(ms)} ms`);
});

test('every data endpoint refuses anonymous access', async () => {
  for (const p of ['/api/transactions/', '/api/stores/', '/api/personnel/', '/api/auth/me', '/api/transactions/summary?group_by=store']) {
    const r = await get(p);
    assert.equal(r.status, 401, `${p} → ${r.status}`);
  }
});

test('writes from another website are blocked (origin check)', async () => {
  const r = await get('/api/transactions/', { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
});

test('dev login is off in production; password login follows its switch', async () => {
  const dev = await get('/api/auth/login-dev', { method: 'POST', headers: { Origin: BASE, 'Content-Type': 'application/json' }, body: '{"role":"admin"}' });
  assert.equal(dev.status, 404, 'login-dev must not exist on Vercel');
  const { passwordLogin } = await (await get('/api/auth/options')).json();
  const pw = await get('/api/auth/login-password', { method: 'POST', headers: { Origin: BASE, 'Content-Type': 'application/json' }, body: '{"username":"x","password":"y"}' });
  assert.equal(pw.status, passwordLogin ? 401 : 404, `password login switch=${passwordLogin}`);
  console.log(`  password login on production: ${passwordLogin ? 'ON' : 'off'}`);
});

test('bogus LINE token is rejected', async () => {
  const r = await get('/api/auth/login', { method: 'POST', headers: { Origin: BASE, 'Content-Type': 'application/json' }, body: '{"id_token":"not-a-real-token"}' });
  assert.ok([400, 401, 403].includes(r.status), `got ${r.status}`);
});

test('daily cleanup needs its secret', async () => {
  const r = await get('/api/maintenance/photos/cleanup');
  assert.ok([401, 403].includes(r.status), `got ${r.status}`);
});

test('source and secrets are not served', async () => {
  for (const p of ['/backend/.env', '/.env', '/backend/app/core/config.py', '/tests/e2e/server.py', '/CLAUDE.md', '/vercel.json']) {
    const r = await get(p);
    assert.ok(r.status === 404 || r.status === 403, `${p} → ${r.status}`);
  }
});

test('API responses are not cached', async () => {
  const r = await get('/api/auth/options');
  assert.match(r.headers.get('cache-control') || '', /no-store/);
});

// ── pages in a real browser (no login) ──────────────────────────────────────
async function page(url, viewport = { width: 390, height: 844 }) {
  const p = await browser.newPage({ viewport, locale: 'th-TH', timezoneId: 'Asia/Bangkok' });
  p.errors = [];
  p.on('pageerror', e => p.errors.push(String(e)));
  p.on('response', r => r.status() >= 500 && p.errors.push(`HTTP ${r.status()} ${r.url()}`));
  const t = performance.now();
  await p.goto(url, { waitUntil: 'networkidle', timeout: 90000 });
  p.loadMs = performance.now() - t;
  return p;
}
const overflow = p => p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('guide page on a phone', async () => {
  const p = await page(BASE + '/');
  const t = await p.locator('body').innerText();
  assert.match(t, /ส่งยอดใน 4 ขั้นตอน/);
  assert.ok((await overflow(p)) <= 1, 'no sideways scroll');
  assert.deepEqual(p.errors, []);
  await p.screenshot({ path: path.join(SHOTS, 'guide.png') });
  console.log(`  guide loaded in ${Math.round(p.loadMs)} ms`);
  await p.close();
});

for (const [name, viewport] of [['phone-360', { width: 360, height: 740 }], ['phone-390', { width: 390, height: 844 }], ['desktop', { width: 1280, height: 800 }]]) {
  test(`app start + login screen (${name})`, async () => {
    const p = await page(BASE + '/app.html', viewport);
    const t = (await p.locator('body').innerText()).replace(/\s+/g, ' ');
    assert.match(t, /สแกน QR รหัสร้านค้า/);
    assert.doesNotMatch(t, /DEV/, 'no DEV tools in production');
    assert.doesNotMatch(t, /กำลังโหลดข้อมูล/, 'no loading flash for an anonymous visitor');
    assert.ok((await overflow(p)) <= 1, 'no sideways scroll');
    await p.screenshot({ path: path.join(SHOTS, `start-${name}.png`) });
    await p.getByText('เข้าสู่ระบบ', { exact: true }).first().click();
    await p.getByText('เข้าสู่ระบบด้วย LINE').waitFor({ timeout: 5000 });
    assert.equal(await p.getByPlaceholder('รหัสผ่าน').count(), 0, 'training form hidden until its link is tapped');
    await p.screenshot({ path: path.join(SHOTS, `login-${name}.png`) });
    assert.deepEqual(p.errors, []);
    if (name === 'phone-390') console.log(`  app loaded in ${Math.round(p.loadMs)} ms`);
    await p.close();
  });
}

test('a forged QR link does not get past login', async () => {
  const p = await page(`${BASE}/app.html?shop=A1&sig=${'0'.repeat(32)}`);
  const t = (await p.locator('body').innerText()).replace(/\s+/g, ' ');
  assert.match(t, /เข้าสู่ระบบ/, 'still asks to log in');
  assert.deepEqual(p.errors, []);
  await p.close();
});
