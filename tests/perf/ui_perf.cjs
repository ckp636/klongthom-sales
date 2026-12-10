// UI performance: what a person waits for, step by step, in real Chrome.
// Target: the running local app (default http://localhost:8080, API :8000, real DB)
// or any deployed site via BASE_URL (password login must be enabled there).
//   node tests/perf/ui_perf.cjs                 (3 runs, median)
//   BASE_URL=https://... RUNS=5 node tests/perf/ui_perf.cjs
// Cleans up: the report it submits is voided by admin at the end.
const path = require('node:path');
const { chromium } = require(require.resolve('playwright', { paths: [path.join(__dirname, '..')] }));

const BASE = (process.env.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
const RUNS = Number(process.env.RUNS || 3);
const PASSWORD = process.env.DEMO_PASSWORD || 'demo1234';
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 860 };
const results = {};
const record = (step, ms) => (results[step] ||= []).push(ms);

async function timeUntil(step, action, page, done) {
  const t = performance.now();
  await action();
  await done();
  const ms = performance.now() - t;
  record(step, ms);
  return ms;
}
const visible = (page, label, timeout = 60000) => () => page.getByText(label).first().waitFor({ state: 'visible', timeout });

// Measured inside the page: from the real click event to the first frame that shows `text`.
// (Playwright's own click/wait add actionability retries and polling that a person never sees.)
async function clickUntilText(step, page, locator, text, timeout = 60000) {
  await page.evaluate(t => {
    const p = window.__perf = { clickAt: null, seenAt: null };
    const seen = () => { if (p.clickAt != null && p.seenAt == null && document.body.innerText.includes(t)) p.seenAt = performance.now(); };
    document.addEventListener('click', () => { if (p.clickAt == null) { p.clickAt = performance.now(); seen(); } }, { capture: true, once: true });
    p.observer = new MutationObserver(seen);
    p.observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  }, text);
  await locator.click();
  await page.waitForFunction(() => window.__perf.seenAt != null, null, { timeout });
  const ms = await page.evaluate(() => { window.__perf.observer.disconnect(); return window.__perf.seenAt - window.__perf.clickAt; });
  record(step, ms);
  return ms;
}

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport, locale: 'th-TH', timezoneId: 'Asia/Bangkok' });
  const page = await ctx.newPage();
  page.bytes = 0; page.requests = 0;
  page.on('response', async r => {
    page.requests++; page.bytes += Number(r.headers()['content-length'] || 0);
    if (r.request().method() === 'POST' && /\/api\/transactions\/$/.test(r.url()) && r.status() === 201)
      createdIds.push((await r.json()).t1TID);
  });
  return page;
}

async function login(page, user, stepName) {
  await page.getByText('เข้าสู่ระบบ', { exact: true }).first().click();
  await page.getByText('เข้าด้วยบัญชีทดลอง / ฝึกใช้งาน').click();
  await page.getByPlaceholder('ชื่อผู้ใช้').fill(user);
  await page.getByPlaceholder('รหัสผ่าน').fill(PASSWORD);
  await clickUntilText(stepName, page, page.getByText('เข้าสู่ระบบ', { exact: true }).last(), 'ออกจากระบบ');
  await page.waitForLoadState('networkidle');  // background data load
}

async function jpeg(page) {
  const b64 = await page.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 3000; c.height = 4000;  // phone-camera size
    const g = c.getContext('2d'); g.fillStyle = '#c8e6d8'; g.fillRect(0, 0, 3000, 4000);
    for (let i = 0; i < 400; i++) { g.fillStyle = `hsl(${i},40%,60%)`; g.fillRect((i * 37) % 3000, (i * 53) % 4000, 120, 90); }
    return c.toDataURL('image/jpeg', 0.92).split(',')[1];
  });
  return { name: 'slip.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(b64, 'base64') };
}

let browser;
const createdIds = [];
(async () => {
  browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome' });
  const created = [];
  for (let run = 1; run <= RUNS; run++) {
    // ── first visit ──
    let page = await newPage(PHONE);
    await timeUntil('open guide page (index.html)', () => page.goto(BASE + '/', { waitUntil: 'load' }), page, async () => {});
    await timeUntil('open app (app.html → start screen)', () => page.goto(BASE + '/app.html', { waitUntil: 'domcontentloaded' }), page,
      visible(page, 'สแกน QR รหัสร้านค้า'));
    await page.waitForLoadState('networkidle');
    if (run === 1) console.log(`app.html first load: ${page.requests} requests, ${(page.bytes / 1024).toFixed(0)} KB (headers' content-length)`);

    // ── staff ──
    await login(page, 'staff01', 'staff login → home');
    await clickUntilText('open store list', page, page.getByText('หรือเลือกร้านค้าด้วยตนเอง'), 'กอล์ฟ');
    await clickUntilText('pick store → form', page, page.getByText('กอล์ฟ', { exact: true }).first(), 'นำส่งยอด เงินสด');
    // yesterday's evening slot: real users mostly file today's, and each run's report is voided at the end
    await page.locator('select').first().selectOption({ index: 1 });
    await page.getByText('ค่ำ', { exact: true }).click();
    await page.getByPlaceholder('0', { exact: true }).nth(0).fill(String(1000 + run));
    const photo = await jpeg(page);
    // while resizing, the submit button reads "กำลังย่อรูป..."; done when it says "ส่งยอดขาย" again
    await timeUntil('choose 12 MP photo → resized', () => page.locator('input[type=file]').setInputFiles(photo), page,
      () => page.getByText('ส่งยอดขาย', { exact: true }).waitFor({ state: 'visible', timeout: 30000 }));
    const reloaded = page.waitForResponse(r => r.request().method() === 'GET' && r.url().includes('/api/transactions/'), { timeout: 60000 }).catch(() => null);
    try {
      await clickUntilText('submit report + photo → history', page, page.getByText('ส่งยอดขาย', { exact: true }), 'ส่งยอดสำเร็จ');
    } catch (e) {
      await page.screenshot({ path: 'tests/e2e/screenshots/perf-submit-fail.png' });
      console.log('SCREEN:', (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 500));
      throw e;
    }
    await reloaded;  // the history list is refreshed after the banner
    await page.waitForTimeout(300);
    await clickUntilText('open report detail', page, page.getByText(/\d{4} · A1/).first(), 'รายละเอียดการส่งยอด');
    const card = page.getByText('รอบค่ำ', { exact: true }).locator('xpath=ancestor::div[.//*[text()[contains(., "ดู / แนบหลักฐาน")]]][1]');
    await timeUntil('open evidence photo', () => card.getByText('ดู / แนบหลักฐาน').click(), page,
      () => page.locator('img[src^="blob:"]').first().waitFor({ timeout: 60000 }));
    await page.context().close();

    // ── admin ──
    page = await newPage(DESKTOP);
    await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
    await login(page, 'admin01', 'admin login → home');
    await clickUntilText('open sales report (dashboard)', page, page.getByText('รายงานยอดขาย →'), 'ยอดสุทธิ');
    await clickUntilText('switch view: by employee', page, page.getByText('รายพนักงาน', { exact: true }), 'เปรียบเทียบยอดขายรายพนักงาน');
    await clickUntilText('switch view: by store', page, page.getByText('รายร้านค้า', { exact: true }), 'รายละเอียดยอดขายรายร้านค้า');
    await page.waitForLoadState('networkidle');  // dashboard's background refresh finishes first
    await page.getByText('แ', { exact: true }).first().click();
    await clickUntilText('open data management (users)', page, page.getByText('จัดการข้อมูล →'), 'login ล่าสุด');
    await page.waitForLoadState('networkidle');
    await timeUntil('stores tab', () => page.getByText('ร้านค้า', { exact: true }).first().click(), page,
      () => page.locator('[title="QR Code ร้าน"]').first().waitFor());
    await timeUntil('open store QR code', () => page.locator('[title="QR Code ร้าน"]').first().click(), page,
      () => page.locator('img[src^="data:image"]').first().waitFor({ timeout: 60000 }));

    // cleanup: void what this run submitted
    const voided = await page.evaluate(async ids => {
      const api = (location.hostname === 'localhost' || location.hostname === '127.0.0.1') ? `http://${location.hostname}:8000` : '';
      let n = 0;
      for (const id of ids) {
        const r = await fetch(`${api}/api/transactions/${id}/void`, { method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'perf test cleanup' }) });
        if (r.ok) n++;
      }
      return n;
    }, createdIds.splice(0));
    created.push(voided);
    await page.context().close();
    process.stdout.write(`run ${run}/${RUNS} done\n`);
  }
  await browser.close();

  const med = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const w = Math.max(...Object.keys(results).map(k => k.length));
  console.log(`\n${'step'.padEnd(w)}  median    max`);
  for (const [step, ms] of Object.entries(results)) {
    const m = med(ms), flag = m > 3000 ? '  ← slow' : m > 1500 ? '  ← noticeable' : '';
    console.log(`${step.padEnd(w)}  ${String(Math.round(m)).padStart(6)}  ${String(Math.round(Math.max(...ms))).padStart(5)}${flag}`);
  }
  console.log(`\n${BASE} · ${RUNS} runs · ms from click to result on screen · test reports created and voided: ${created.reduce((a, b) => a + b, 0)}`);
})().catch(e => { console.error(e); process.exit(1); });
