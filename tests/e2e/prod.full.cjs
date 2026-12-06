// Full logged-in test against a deployed site that holds TEST data only.
// Needs PASSWORD_LOGIN_ENABLED=true there and the demo accounts (backend/seed_demo_users.py).
// It writes, then cleans up after itself:
//   • submits one report (staff01 · A1 · morning · today) → admin verifies → admin voids it
//   • suspends staff11 → checks login is refused → re-activates
//   • renames store X8 → renames it back
//   BASE_URL=https://klongthom-sales.vercel.app node --test --test-concurrency=1 tests/e2e/prod.full.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, before, after } = require('node:test');
const { chromium } = require('playwright');

const BASE = (process.env.BASE_URL || 'https://klongthom-sales.vercel.app').replace(/\/$/, '');
const APP = BASE + '/app.html';
const PASSWORD = process.env.DEMO_PASSWORD || 'demo1234';
const SHOTS = path.join(__dirname, 'screenshots', 'prod-full');
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 860 };
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
let browser;

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome' });
  const { passwordLogin } = await (await fetch(BASE + '/api/auth/options')).json();
  assert.ok(passwordLogin, 'PASSWORD_LOGIN_ENABLED must be true on the target site');
});
after(() => browser?.close());

async function openApp(viewport = PHONE, url = APP) {
  const ctx = await browser.newContext({ viewport, locale: 'th-TH', timezoneId: 'Asia/Bangkok' });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', e => page.errors.push(String(e)));
  page.on('response', async r => { if (r.status() >= 500) page.errors.push(`HTTP ${r.status()} ${r.url()}`); });
  // count in-flight API calls so settle() can wait for the app, not just the page
  page.pending = 0;
  const isApi = r => r.url().includes('/api/');
  page.on('request', r => { if (isApi(r)) page.pending++; });
  const done = r => { if (isApi(r)) page.pending = Math.max(0, page.pending - 1); };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  await page.goto(url, { waitUntil: 'networkidle', timeout: 90000 });
  return page;
}
const text = async p => (await p.locator('body').innerText()).replace(/\s+/g, ' ');
const tap = (p, label, which = 'first') => p.getByText(label, { exact: true })[which]().click();
// wait until the app's API calls have all answered and stayed quiet for 700 ms (production is slower than local)
async function settle(p, { quietMs = 700, maxMs = 60000 } = {}) {
  await p.waitForTimeout(250);  // let the click start its request
  const start = Date.now();
  let quietSince = Date.now();
  while (Date.now() - start < maxMs) {
    if (p.pending > 0) quietSince = Date.now();
    else if (Date.now() - quietSince >= quietMs) break;
    await p.waitForTimeout(100);
  }
  await p.waitForTimeout(200);  // render
}
const shot = (p, name) => p.screenshot({ path: path.join(SHOTS, `${name}.png`) });

async function expectVisible(p, label, why) {
  const el = p.getByText(label).first();
  await el.waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
  assert.ok(await el.isVisible(), `${why}: "${label}" not visible`);
}

async function login(p, user) {
  await tap(p, 'เข้าสู่ระบบ');
  await tap(p, 'เข้าด้วยบัญชีทดลอง / ฝึกใช้งาน');
  await p.getByPlaceholder('ชื่อผู้ใช้').fill(user);
  await p.getByPlaceholder('รหัสผ่าน').fill(PASSWORD);
  await tap(p, 'เข้าสู่ระบบ', 'last');
  await settle(p);
  // login may open the form at the person's last store; these steps start from the home screen
  if (await p.getByText('เปลี่ยนร้าน', { exact: true }).isVisible()) { await tap(p, 'เปลี่ยนร้าน'); await settle(p); }
}

// API helper running inside a logged-in page (uses its session cookie)
const api = (p, url, init) => p.evaluate(async ([u, i]) => {
  const r = await fetch(u, { credentials: 'include', ...i, headers: { 'Content-Type': 'application/json', ...(i && i.headers) } });
  return { status: r.status, body: await r.json().catch(() => null) };
}, [url, init || {}]);

async function jpeg(p) {
  const b64 = await p.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 1200; c.height = 900;
    const g = c.getContext('2d'); g.fillStyle = '#c8e6d8'; g.fillRect(0, 0, 1200, 900);
    g.fillStyle = '#0E7C66'; g.font = '80px sans-serif'; g.fillText('TEST SLIP', 360, 470);
    return c.toDataURL('image/jpeg', 0.9).split(',')[1];
  });
  return { name: 'test-slip.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(b64, 'base64') };
}

async function staff01A1Today(admin) {
  const { body } = await api(admin, `/api/transactions/?date_from=${TODAY}&date_to=${TODAY}`);
  return body.filter(t => t.storeCode === 'A1' && t.t1Shift === 'morning' && t.employeeName === 'สตาฟ หนึ่ง');
}

test('0. admin clears leftovers from an earlier run', async () => {
  const admin = await openApp(DESKTOP);
  await login(admin, 'admin01');
  for (const t of await staff01A1Today(admin)) {
    const r = await api(admin, `/api/transactions/${t.t1TID}/void`, { method: 'POST', body: JSON.stringify({ reason: 'ล้างข้อมูลเทส' }) });
    assert.equal(r.status, 200, 'void leftover');
  }
  assert.equal((await staff01A1Today(admin)).length, 0);
  await admin.context().close();
});

test('1. staff: wrong password, then login, pick store, validation, submit with photo', async () => {
  const p = await openApp();
  await tap(p, 'เข้าสู่ระบบ');
  await tap(p, 'เข้าด้วยบัญชีทดลอง / ฝึกใช้งาน');
  await p.getByPlaceholder('ชื่อผู้ใช้').fill('staff01');
  await p.getByPlaceholder('รหัสผ่าน').fill('wrong-password');
  await tap(p, 'เข้าสู่ระบบ', 'last'); await settle(p);
  await expectVisible(p, 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง', 'wrong password');
  await p.getByPlaceholder('รหัสผ่าน').fill(PASSWORD);
  await tap(p, 'เข้าสู่ระบบ', 'last'); await settle(p);
  assert.match(await text(p), /สตาฟ หนึ่ง/);
  assert.match(await text(p), /ร้านล่าสุดของคุณ/, 'opens at the last store (manual pick is on in production)');
  await shot(p, '01-staff-default-store');
  await tap(p, 'เปลี่ยนร้าน'); await settle(p);

  await tap(p, 'หรือเลือกร้านค้าด้วยตนเอง');
  await p.getByText('กอล์ฟ', { exact: true }).first().click(); await settle(p);
  assert.match(await text(p), /A1 กอล์ฟ/);

  await tap(p, 'ส่งยอดขาย');
  await expectVisible(p, 'กรุณากรอกยอดเงินสดที่นำส่ง', 'missing cash');

  const money = p.getByPlaceholder('0', { exact: true });
  await money.nth(0).fill('1234.50');
  await money.nth(1).fill('300');
  await money.nth(2).fill('34.50');
  await tap(p, 'เช้า');
  assert.match(await text(p), /฿1,500\.00/, 'total = cash + transfer − expense');
  await p.locator('input[type=file]').setInputFiles(await jpeg(p));
  await p.waitForTimeout(1500);
  await p.getByPlaceholder('เช่น ยอดขาดเพราะทอนเงิน').fill('รายการทดสอบอัตโนมัติ');
  await shot(p, '02-form-filled');

  await tap(p, 'ส่งยอดขาย'); await settle(p);
  await expectVisible(p, 'ส่งยอดสำเร็จ', 'submit');
  assert.match(await text(p), /1,500\.00/);
  await shot(p, '03-history');

  await p.getByText(/\d{4} · A1/).first().click(); await settle(p);
  assert.match(await text(p), /รอยืนยัน/);
  await p.getByText('ดู / แนบหลักฐาน').first().click(); await settle(p);
  await p.locator('img[src^="blob:"]').first().waitFor({ timeout: 20000 });
  await shot(p, '04-photo');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

test('2. staff: the same shift twice is refused', async () => {
  const p = await openApp();
  await login(p, 'staff01');
  await tap(p, 'หรือเลือกร้านค้าด้วยตนเอง');
  await p.getByText('กอล์ฟ', { exact: true }).first().click(); await settle(p);
  await tap(p, 'เช้า');
  await p.getByPlaceholder('0', { exact: true }).nth(0).fill('100');
  await tap(p, 'ส่งยอดขาย'); await settle(p);
  await expectVisible(p, 'ส่งยอดรอบนี้ของร้านนี้ไปแล้ว', 'duplicate');
  await shot(p, '05-duplicate');
  await tap(p, 'ออกจากระบบ').catch(() => {});
  await p.context().close();
});

test('3. admin: dashboard matches the API', async () => {
  const p = await openApp(DESKTOP);
  await login(p, 'admin01');
  await tap(p, 'รายงานยอดขาย →'); await settle(p);
  const t = await text(p);
  const { body } = await api(p, `/api/transactions/?date_from=${TODAY}&date_to=${TODAY}`);
  const live = body.filter(r => r.t1Status !== 'void');
  const net = live.reduce((s, r) => s + Number(r.t1Total), 0);
  const shown = Number(t.match(/ยอดสุทธิ\s*฿([\d,.]+)/)[1].replace(/,/g, ''));
  assert.equal(shown, net, 'net card');
  const { body: stores } = await api(p, '/api/stores/');
  const open = stores.filter(s => s.s7Status).length;
  assert.match(t, new RegExp(`ร้านที่ส่งยอดแล้ว ${new Set(live.map(r => r.storeCode)).size}/${open}`));
  await shot(p, '06-dashboard');
  for (const view of ['รายพนักงาน', 'รายร้านค้า']) { await tap(p, view); await settle(p); }
  await shot(p, '07-dashboard-by-store');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

test('4. admin: verify, then void the test report (cleanup)', async () => {
  const p = await openApp();
  await login(p, 'admin01');
  await p.getByText('แ', { exact: true }).first().click();
  await tap(p, 'ประวัติส่งยอด →'); await settle(p);
  await p.locator('select').first().selectOption({ label: 'สตาฟ หนึ่ง' }); await settle(p);
  await p.getByText(/\d{4} · A1/).first().click(); await settle(p);
  await tap(p, 'ยืนยันรายการ'); await settle(p);
  await expectVisible(p, 'ยืนยันรายการแล้ว', 'verify feedback');
  await shot(p, '08-verified');
  p.once('dialog', d => d.accept('รายการทดสอบอัตโนมัติ'));
  await tap(p, 'ยกเลิกรายการ'); await settle(p);
  await expectVisible(p, 'ยกเลิกรายการแล้ว', 'void feedback');
  assert.equal((await staff01A1Today(p)).length, 0, 'test report is gone from live data');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

test('5. admin: suspend staff11 blocks login, then re-activate', async () => {
  const p = await openApp(DESKTOP);
  await login(p, 'admin01');
  await p.getByText('แ', { exact: true }).first().click();
  await tap(p, 'จัดการข้อมูล →'); await settle(p);
  const row = p.getByText('สตาฟ สิบเอ็ด', { exact: true }).locator('xpath=ancestor::div[.//text()[contains(., "login ล่าสุด")]][1]');
  try {
    await row.getByText('ระงับ', { exact: true }).last().click(); await settle(p);
    assert.match(await row.innerText(), /เปิดใช้งาน/);
    const other = await openApp();
    await login(other, 'staff11');
    await expectVisible(other, 'บัญชีนี้ถูกระงับ', 'suspended login');
    await other.context().close();
  } finally {
    if (await row.getByText('เปิดใช้งาน', { exact: true }).count()) {
      await row.getByText('เปิดใช้งาน', { exact: true }).click(); await settle(p);
    }
  }
  assert.doesNotMatch(await row.innerText(), /เปิดใช้งาน/, 'staff11 re-activated');
  await p.context().close();
});

test('6. admin: rename store X8 and back; QR code draws', async () => {
  const p = await openApp(DESKTOP);
  await login(p, 'admin01');
  await p.getByText('แ', { exact: true }).first().click();
  await tap(p, 'จัดการข้อมูล →'); await settle(p);
  await tap(p, 'ร้านค้า'); await settle(p);
  const row = () => p.getByText('X8', { exact: true }).first().locator('xpath=ancestor::div[.//*[@title="แก้ไขร้านค้า"]][1]');
  const rename = async name => {
    await row().locator('[title="แก้ไขร้านค้า"]').click(); await settle(p);
    await p.locator('input[type=text]').nth(1).fill(name);
    await tap(p, 'บันทึก'); await settle(p);
  };
  const original = (await row().innerText()).split('\n').map(s => s.trim()).find(s => s && s !== 'X8' && !s.startsWith('ผู้ขาย'));
  try {
    await rename(`${original} (ทดสอบ)`);
    assert.match(await text(p), /\(ทดสอบ\)/);
  } finally {
    await rename(original);
  }
  assert.doesNotMatch(await text(p), /\(ทดสอบ\)/, 'name restored');
  await row().locator('[title="QR Code ร้าน"]').click(); await settle(p);
  await p.locator('img[src^="data:image"]').first().waitFor({ timeout: 15000 });
  await shot(p, '09-store-qr');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});
