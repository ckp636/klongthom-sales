const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../app.html'), 'utf8');
const source = html.match(/<script type="text\/x-dc" data-dc-script>([\s\S]*?)<\/script>/)[1];
const person = { p7PID: 1, p7Role: 'staff', fullName: 'Test Staff' };
const txn = { t1TID: 42, t1Pid: 1, t1Date: '2026-11-10', t1Shift: 'afternoon',
  t1Cash: '100.25', t1Transfer: '0.10', t1Expense: '0.05', t1CreatedAt: '2026-11-10T10:00:00',
  storeCode: 'A1', storeName: 'Store', employeeName: 'Test Staff', t1Status: 'submitted', fileCount: 0 };
const response = (data, status = 200) => new Response(status === 204 ? null : JSON.stringify(data), { status });

function setup(fetcher = async () => { throw Error('offline'); }, hostname = 'localhost', extra = {}) {
  const calls = [];
  const location = { hostname, search: '', origin: `http://${hostname}:8080`, href: `http://${hostname}:8080/app.html` };
  const context = {
    DCLogic: class { setState(update) { Object.assign(this.state, typeof update === 'function' ? update(this.state) : update); } },
    location, window: { location }, URL, URLSearchParams, Intl, Date, FormData, Blob, setTimeout, clearTimeout,
    console: { error() {} },
    fetch: async (...args) => { calls.push(args); return fetcher(...args); },
    ...extra,
  };
  vm.createContext(context);
  vm.runInContext(source + '\nglobalThis.component = new Component();', context);
  return { c: context.component, context, calls };
}

function form(c) {
  Object.assign(c.state, { personnelId: 1, employeeName: person.fullName, storeCode: 'A1',
    cash: '100.25', transfer: '0.10', expense: '0.05', qrSig: 'signed' });
}

test('empty startup renders without fixtures or mock identities', () => {
  const { c } = setup();
  assert.equal(c.state.allHistory.length, 0);
  assert.equal(c.state.stores.length, 0);
  assert.equal(c.state.personnelId, null);
  assert.equal(c.renderVals().isLoggedIn, false);
});

test('failed dev login and submit never manufacture success', async () => {
  const { c, calls } = setup();
  await c.devLoginAdmin();
  assert.equal(c.state.personnelId, null);
  assert.equal(c.state.isAdminUser, false);
  form(c);
  await c.submitForm();
  assert.equal(c.state.justSubmitted, false);
  assert.equal(c.state.allHistory.length, 0);
  assert.equal(c.state.cash, '100.25');
  assert.ok(c.state.apiError);
  assert.equal(calls.length, 2);
});

test('missing backend identity prevents submission', async () => {
  const { c, calls } = setup();
  Object.assign(c.state, { employeeName: 'LINE name only', storeCode: 'A1', cash: '10' });
  await c.submitForm();
  assert.equal(calls.length, 0);
  assert.equal(c.state.justSubmitted, false);
});

test('existing LINE session uses verified-token backend login before form', async () => {
  const { c, context, calls } = setup(async (url, opts) => {
    if (url.endsWith('/auth/me')) return response({ detail: 'login required' }, 401);
    if (url.endsWith('/auth/login')) {
      assert.equal(JSON.parse(opts.body).id_token, 'verified-by-server');
      return response({ personnel: person });
    }
    return response([]);
  }, 'staging.example');
  context.liff = { init: async () => {}, isLoggedIn: () => true, getIDToken: () => 'verified-by-server' };
  c.state.storeCode = 'A1';
  await c.bootstrap();
  assert.equal(c.state.personnelId, 1);
  assert.equal(c.state.screen, 'form');
  assert.ok(calls.every(([, options]) => options.credentials === 'include'));
});

test('submission uses Decimal strings, server ID and reloads persisted data', async () => {
  const { c, calls } = setup(async (url, options) => {
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      assert.equal(body.t1Cash, '100.25');
      assert.equal(body.t1Pid, undefined);
      return response(txn, 201);
    }
    if (url.endsWith('/transactions/')) return response([txn]);
    return response([]);
  });
  form(c);
  await c.submitForm();
  assert.equal(c.state.lastSubmission.id, 42);
  assert.equal(c.state.allHistory[0].id, 42);
  assert.equal(c.state.justSubmitted, true);
  assert.equal(c.renderVals().lastTotalDisplay, '100.30');
  assert.equal(calls.filter(([, o]) => o.method === 'POST').length, 1);
});

test('in-flight submit lock prevents double POST', async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const { c, calls } = setup(async (url, options) => options.method === 'POST' ? waiting : response([]));
  form(c);
  const first = c.submitForm();
  await c.submitForm();
  assert.equal(calls.length, 1);
  release(response(txn, 201));
  await first;
});

test('failed photo preserves saved transaction and retry does not resubmit it', async () => {
  let uploads = 0;
  const { c, calls } = setup(async (url, options) => {
    if (url.endsWith('/files')) {
      uploads++;
      if (uploads === 1) throw Error('photo offline');
      return response({ f1FID: 1 }, 201);
    }
    if (options.method === 'POST') return response(txn, 201);
    return response(url.endsWith('/transactions/') ? [txn] : []);
  });
  form(c);
  c._photoBlob = new Blob(['photo'], { type: 'image/jpeg' });
  await c.submitForm();
  assert.equal(c.state.pendingPhotoTid, 42);
  assert.equal(c.state.justSubmitted, false);
  assert.ok(c._photoBlob);
  await c.retryPhoto();
  assert.equal(c.state.pendingPhotoTid, null);
  assert.equal(c.state.justSubmitted, true);
  assert.equal(calls.filter(([url, o]) => url.endsWith('/transactions/') && o.method === 'POST').length, 1);
});

test('late data response cannot restore data after logout', async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const { c } = setup(async url => url.endsWith('/transactions/') ? waiting : response([]));
  form(c);
  const loading = c.loadData();
  c.resetSession();
  release(response([txn]));
  await loading;
  assert.equal(c.state.allHistory.length, 0);
  assert.equal(c.state.personnelId, null);
});

test('an earlier load still fills the screen while a newer one is pending, never over it', async () => {
  const releases = [];
  const { c } = setup(async url => url.endsWith('/transactions/') ? new Promise(r => releases.push(r)) : response([]));
  form(c);
  const first = c.loadData();
  const second = c.loadData();  // e.g. the user tapped another screen before the first load returned
  releases[0](response([txn]));
  await first;
  assert.equal(c.state.allHistory.length, 1);
  assert.equal(c.state.loading, true);  // the newer load is still running
  releases[1](response([]));
  await second;
  assert.equal(c.state.allHistory.length, 0);
  assert.equal(c.state.loading, false);

  const third = c.loadData();
  const fourth = c.loadData();
  releases[3](response([]));
  await fourth;
  releases[2](response([txn]));  // older answer arriving last is ignored
  await third;
  assert.equal(c.state.allHistory.length, 0);
});

test('login starts at the last store; a scanned QR wins; no QR memory, no recent report, no manual pick: scan', async () => {
  const lastStore = { s7Code: 'B2', s7Name: 'ร้านสอง' };
  const memory = new Map();
  const storage = { getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v) };

  let { c, context } = setup(async () => response([]));
  context.localStorage = storage;
  await c.applyLogin({ personnel: person, lastStore });
  assert.equal(c.state.screen, 'scan', 'cannot submit there without its QR: ask for a scan');

  ({ c, context } = setup(async () => response([])));
  context.localStorage = storage;
  await c.applyLogin({ personnel: person, lastStore, lastStoreNoQr: true });
  assert.equal(c.state.screen, 'form', 'reported there within 7 days: opens there on any device');
  assert.equal(c.state.storeCode, 'B2');
  assert.equal(c.state.qrSig, '', 'no QR on this device: the server accepts that store without one');

  ({ c, context } = setup(async () => response([])));
  context.localStorage = storage;
  c.handleQrResult('https://x/app?shop=B2&sig=sig-b2');  // scanned once on this device
  c.resetSession();
  await c.applyLogin({ personnel: person, lastStore });
  assert.equal(c.state.storeCode, 'B2');
  assert.equal(c.state.qrSig, 'sig-b2');
  assert.equal(c.state.screen, 'form');
  assert.equal(c.renderVals().formStoreCaption, 'ร้านล่าสุดของคุณ');

  c.resetSession();
  c.handleQrResult('https://x/app?shop=A1&sig=sig-a1');  // today they scanned another store
  await c.applyLogin({ personnel: person, lastStore });
  assert.equal(c.state.storeCode, 'A1');
  assert.equal(c.renderVals().formStoreCaption, 'ร้านค้า');

  ({ c } = setup(async () => response([])));  // no storage at all, but manual pick is on
  await c.applyLogin({ personnel: person, lastStore, manualStorePick: true });
  assert.equal(c.state.storeCode, 'B2');
  assert.equal(c.state.screen, 'form');
});

test('LINE login sends the scanned store QR, so a first-time user can join', async () => {
  const { c, context, calls } = setup(async (url) => url.endsWith('/auth/login')
    ? response({ personnel: person, registered: true, lastStore: { s7Code: 'A3', s7Name: 'สาม' } })
    : response([]), 'klongthom.example');
  context.liff = { init: async () => {}, isLoggedIn: () => true, getIDToken: () => 'id-token', logout() {} };
  c.handleQrResult('https://klongthom.example/app?shop=A3&sig=sig-a3');
  await c.doLogin();
  const login = calls.find(([url]) => url.endsWith('/auth/login'));
  assert.deepEqual(JSON.parse(login[1].body), { id_token: 'id-token', storeCode: 'A3', qrSig: 'sig-a3' });
  assert.equal(c.state.personnelId, 1);
  assert.equal(c.state.storeCode, 'A3');
  assert.equal(c.state.screen, 'form');
});

test('a stale LINE token triggers one fresh LINE login, then a clear message', async () => {
  const rejected = () => response({ detail: 'LINE token ไม่ถูกต้องหรือหมดอายุ' }, 401);
  const store = new Map();
  const sessionStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
  const lineCalls = [];
  const fakeLiff = { init: async () => {}, isLoggedIn: () => true, getIDToken: () => 'old-token',
    logout: () => lineCalls.push('logout'), login: () => lineCalls.push('login') };

  let { c, context } = setup(async url => url.endsWith('/auth/login') ? rejected() : response([]), 'klongthom.example');
  Object.assign(context, { liff: fakeLiff, sessionStorage });
  await c.doLogin();
  assert.deepEqual(lineCalls, ['logout', 'login'], 'signs out of LINE and back in for a new token');
  assert.equal(c.state.apiError, '', 'no error while LINE redirects');

  ({ c, context } = setup(async url => url.endsWith('/auth/login') ? rejected() : response([]), 'klongthom.example'));
  Object.assign(context, { liff: fakeLiff, sessionStorage });  // back from LINE, still rejected
  await c.doLogin();
  assert.deepEqual(lineCalls, ['logout', 'login'], 'no second round trip (no loop)');
  assert.match(c.state.apiError, /ปิดแอปแล้วเปิดใหม่/);

  ({ c, context } = setup(async url => url.endsWith('/auth/login')
    ? response({ personnel: person }) : response([]), 'klongthom.example'));
  Object.assign(context, { liff: fakeLiff, sessionStorage });
  await c.doLogin();
  assert.equal(c.state.personnelId, 1);
  assert.equal(store.has('kt.lineRetry'), false, 'success clears the retry mark');
});

test('opening from LINE goes straight from a splash to the form, with LIFF started alongside the session check', async () => {
  const order = [];
  const fakeLiff = { init: async () => { order.push('liff.init'); }, isLoggedIn: () => true, getIDToken: () => 'token' };
  const { c, context } = setup(async url => {
    order.push(url.replace(/^.*\/api/, ''));
    if (url.endsWith('/auth/me')) return response({ detail: 'no session' }, 401);
    if (url.endsWith('/auth/login')) return response({ personnel: person });
    return response([]);
  }, 'klongthom.example');
  context.liff = fakeLiff;
  context.window.location.search = '?shop=A1&sig=s';
  c.readUrlParams();
  const seen = [];
  const set = c.setState.bind(c);
  c.setState = u => { set(u); const v = c.renderVals(); seen.push(v.booting ? 'splash' : v.screenIsScan ? 'scan' : v.screenIsLogin ? 'login' : c.state.screen); };
  seen.push(c.renderVals().booting ? 'splash' : 'other');
  await c.bootstrap();
  assert.equal(order[0], 'liff.init', 'LIFF starts before waiting on the session check');
  assert.equal(c.state.screen, 'form');
  assert.equal(seen.includes('scan') || seen.includes('login'), false, 'no scan or login screen flashes: ' + seen.join(' → '));
});

test('manual store picker shows only when the server allows it', async () => {
  const { c } = setup(async () => response([]));
  assert.equal(c.renderVals().manualPickAllowed, false);
  await c.applyLogin({ personnel: person, manualStorePick: true });
  assert.equal(c.renderVals().manualPickAllowed, true);
  c.toggleManualPick();
  assert.equal(c.renderVals().manualPickOpen, true);
  await c.applyLogin({ personnel: person });
  assert.equal(c.renderVals().manualPickOpen, false);
});

test('logout removes identity, reports, privileged mode and QR secrets', async () => {
  const { c } = setup(async () => response(null, 204));
  form(c);
  Object.assign(c.state, { isAdminUser: true, mode: 'admin', allHistory: [txn], pendingPhotoTid: 42 });
  await c.doLogout();
  assert.equal(c.state.personnelId, null);
  assert.equal(c.state.qrSig, '');
  assert.equal(c.state.allHistory.length, 0);
  assert.equal(c.state.pendingPhotoTid, null);
  assert.equal(c.state.mode, 'staff');
});

test('generated QR comes from signed backend query', async () => {
  let payload;
  const { c, context } = setup(async () => response({ qrQuery: '?shop=A1&sig=server-signature' }));
  c.state.stores = [{ id: 1, code: 'A1', name: 'Store' }];
  context.QRCode = { toDataURL: async text => { payload = text; throw Error('stop before canvas'); } };
  await c.openStoreQR('A1');
  assert.equal(new URL(payload).searchParams.get('sig'), 'server-signature');
});

test('Bangkok midnight and decimal amounts retain their meaning', async () => {
  const { c, calls } = setup();
  assert.equal(c.bangkokDate(new Date('2026-11-10T18:00:00Z')), '2026-11-11');
  assert.equal(c.onlyDigits('123.45'), '123.45');
  assert.equal(c.fmt(0.1 + 0.2), '0.30');
  form(c);
  c.state.cash = '1.234';
  await c.submitForm();
  assert.equal(calls.length, 0);
});

test('admin tables count report days, and the date filter shows how many days it spans', () => {
  const { c } = setup();
  form(c);
  const at = (id, date, shift) => c.adaptTransaction({ ...txn, t1TID: id, t1Date: date, t1Shift: shift });
  Object.assign(c.state, {
    isAdminUser: true, adminDateFrom: '2026-11-01', adminDateTo: '2026-11-07',
    allHistory: [at(1, '2026-11-02', 'morning'), at(2, '2026-11-02', 'evening'), at(3, '2026-11-05', 'morning')],
  });
  let v = c.renderVals();
  assert.equal(v.empPagedRows[0].days, 2, 'two shifts on one day count once');
  assert.equal(v.storePagedRows[0].days, 2);
  assert.equal(v.adminRangeDaysLabel, '7 วัน');
  assert.equal(v.hasAdminRangeDays, true);
  Object.assign(c.state, { adminDateFrom: '', adminDateTo: '2026-11-05' });  // open start: first report on file
  assert.equal(c.renderVals().adminRangeDaysLabel, '4 วัน');
  Object.assign(c.state, { adminDateFrom: '2026-11-08', adminDateTo: '2026-11-07' });
  assert.equal(c.renderVals().hasAdminRangeDays, false);
});

test('staff history total row counts report days: shifts and stores on one day count once', () => {
  const { c } = setup();
  form(c);
  const at = (id, date, shift, storeCode = 'A1') => c.adaptTransaction({ ...txn, t1TID: id, t1Date: date, t1Shift: shift, storeCode });
  Object.assign(c.state, {
    selectedHistoryEmployee: '1', historyDateFrom: '', historyDateTo: '',
    allHistory: [at(1, '2026-11-02', 'morning'), at(2, '2026-11-02', 'evening'), at(3, '2026-11-05', 'morning'), at(4, '2026-11-05', 'evening', 'B2'), at(5, '2026-11-09', 'morning')],
  });
  const cards = c.renderVals().filteredHistory;
  assert.equal(cards.length, 5, 'one card per shift report');
  assert.equal(JSON.stringify(cards.slice(0, 3).map(h => [h.date, h.period])), JSON.stringify([['2026-11-09', 'เช้า'], ['2026-11-05', 'ค่ำ'], ['2026-11-05', 'เช้า']]), 'newest day first, later shift first');
  assert.equal(c.renderVals().filteredHistoryDays, 3);
  Object.assign(c.state, { historyDateFrom: '2026-11-01', historyDateTo: '2026-11-05' });
  assert.equal(c.renderVals().filteredHistoryDays, 2);
  Object.assign(c.state, { historyDateFrom: '2026-12-01', historyDateTo: '2026-12-05' });
  assert.equal(c.renderVals().filteredHistoryDays, 0);
});

test('staff history switches between report cards and a daily summary; report cards stay the default', () => {
  const { c } = setup();
  form(c);
  const at = (id, date, shift, storeCode, cash, status = 'submitted') =>
    c.adaptTransaction({ ...txn, t1TID: id, t1Date: date, t1Shift: shift, storeCode, t1Cash: cash, t1Transfer: '0', t1Expense: '0', t1Status: status });
  Object.assign(c.state, {
    selectedHistoryEmployee: '1', historyDateFrom: '', historyDateTo: '',
    allHistory: [at(1, '2026-11-02', 'morning', 'A1', '100', 'verified'), at(2, '2026-11-02', 'evening', 'B2', '50', 'verified'), at(3, '2026-11-05', 'morning', 'A1', '30')],
  });
  let v = c.renderVals();
  assert.equal(v.historyViewIsList, true);
  assert.equal(v.historyViewIsDaily, false);
  assert.equal(v.filteredHistory.length, 3);
  v.setHistoryViewDaily();
  v = c.renderVals();
  assert.equal(v.historyViewIsDaily, true);
  assert.equal(v.dailyHistory.length, 2);
  assert.equal(v.dailyHistory[0].date, '2026-11-05', 'newest day first');
  assert.equal(v.dailyHistory[1].totalDisplay, c.fmt(150));
  assert.equal(v.dailyHistory[1].countLabel, '2 รอบ · A1, B2');
  assert.equal(v.dailyHistory[1].statusLabel, 'ยืนยันแล้ว');
  assert.equal(v.dailyHistory[0].statusLabel, 'รอยืนยัน');
  assert.equal(v.filteredHistoryTotal, c.fmt(180), 'the total row is the same in both views');
  v.setHistoryViewList();
  assert.equal(c.renderVals().historyViewIsList, true);
});

test('history date pills drop this year so the view switch fits on the same row', () => {
  const { c } = setup();
  form(c);
  const year = c.bangkokDate().slice(0, 4);
  const last = String(Number(year) - 1);
  Object.assign(c.state, { historyDateFrom: `${last}-12-01`, historyDateTo: `${year}-01-15` });
  const v = c.renderVals();
  assert.equal(v.hfDateLabel, `1 ธ.ค. ${String(Number(last) + 543).slice(-2)}`);
  assert.equal(v.htDateLabel, '15 ม.ค.');
  Object.assign(c.state, { historyDateFrom: '', historyDateTo: '' });
  assert.equal(c.renderVals().hfDateLabel, 'ทุกวัน');
});

test('user management: latest login first, role shown, only a real LINE ID counts as connected', () => {
  const { c } = setup();
  form(c);
  const realUid = 'U' + 'a1'.repeat(16);
  Object.assign(c.state, {
    isAdminUser: true, allHistory: [],
    personnel: [
      { ...person, p7PID: 1, fullName: 'ข ไม่เคยเข้า', p7Status: true, p7LastLogin: null, p7LineUID: realUid, p7LineName: '✨ฟ้า✨' },
      { ...person, p7PID: 4, fullName: 'ง LINE ยังไม่เคยเข้า', p7Status: true, p7LastLogin: null, p7LineUID: 'U' + 'b2'.repeat(16) },
      { ...person, p7PID: 2, fullName: 'ก เข้าเมื่อวาน', p7Status: true, p7LastLogin: '2026-12-04T10:00:00', p7User: 'staff02', p7LineUID: 'LINE_TEST_002' },
      { ...person, p7PID: 3, fullName: 'ค แอดมิน', p7Role: 'admin', p7Status: true, p7LastLogin: '2026-12-05T08:00:00', p7User: 'admin01' },
    ],
  });
  const rows = c.renderVals().userManageRows;
  const plain = v => JSON.parse(JSON.stringify(v));  // arrays from the vm sandbox
  assert.deepEqual(plain(rows.map(r => r.name)), ['ค แอดมิน', 'ก เข้าเมื่อวาน', 'ข ไม่เคยเข้า', 'ง LINE ยังไม่เคยเข้า']);
  assert.deepEqual(plain(rows.map(r => r.roleLabel)), ['แอดมิน', 'พนักงาน', 'พนักงาน', 'พนักงาน']);
  assert.deepEqual(plain(rows.map(r => r.lineDisplayName)), ['ไม่ได้เชื่อมต่อ', 'ไม่ได้เชื่อมต่อ', '✨ฟ้า✨', 'เชื่อมต่อแล้ว']);
  assert.deepEqual(plain(rows.map(r => r.userName)), ['admin01', 'staff02', '', '']);
});

test('user management search matches system name, LINE name or username', () => {
  const { c } = setup();
  Object.assign(c.state, {
    isAdminUser: true, allHistory: [],
    personnel: [
      { ...person, p7PID: 1, fullName: 'สมชาย ใจดี', p7Status: true, p7LineUID: 'U' + 'a1'.repeat(16), p7LineName: 'Moo Daeng' },
      { ...person, p7PID: 2, fullName: 'สตาฟ สอง', p7Status: true, p7User: 'staff02' },
      { ...person, p7PID: 3, fullName: 'มานี มีนา', p7Status: true, p7LineName: '✨ฟ้า✨' },
    ],
  });
  const names = (q) => { c.state.userSearch = q; return JSON.parse(JSON.stringify(c.renderVals().userManageRows.map(r => r.name))); };
  assert.deepEqual(names('ใจดี'), ['สมชาย ใจดี']);
  assert.deepEqual(names('moo daeng'), ['สมชาย ใจดี'], 'LINE name, case and spaces ignored');
  assert.deepEqual(names('ฟ้า'), ['มานี มีนา']);
  assert.deepEqual(names('STAFF02'), ['สตาฟ สอง']);
  assert.equal(names('').length, 3);
  assert.equal(c.renderVals().hasUserSearch, false);
  names('ไม่มีใคร');
  const v = c.renderVals();
  assert.equal(v.userManageRows.length, 0);
  assert.equal(v.userSearchSummary, 'ไม่พบผู้ใช้งานที่ตรงกับ "ไม่มีใคร"');
  names('สตาฟ');
  assert.equal(c.renderVals().userSearchSummary, 'พบ 1 จาก 3 คน');
});

test('personnel management includes staff with no reports; names are not IDs', () => {
  const { c } = setup();
  form(c);
  Object.assign(c.state, {
    isAdminUser: true, adminDateFrom: '', adminDateTo: '', historyDateFrom: '', historyDateTo: '',
    selectedHistoryEmployee: '1',
    personnel: [{ ...person, p7Status: true }, { ...person, p7PID: 2, p7Status: true }],
    allHistory: [c.adaptTransaction(txn), c.adaptTransaction({ ...txn, t1TID: 43, t1Pid: 2 })],
  });
  const values = c.renderVals();
  assert.equal(values.userManageRows.length, 2);
  assert.equal(values.filteredHistory.length, 1);
  assert.equal(values.employeeChartBars.length, 2);
});

function memoryStorage() {
  const items = new Map();
  return {
    getItem: key => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => items.set(key, String(value)),
    removeItem: key => items.delete(key),
  };
}
class TestFileReader {
  readAsDataURL(blob) {
    blob.arrayBuffer().then(buffer => {
      this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`;
      this.onload();
    });
  }
}
const browserBits = () => ({ sessionStorage: memoryStorage(), localStorage: memoryStorage(),
  FileReader: TestFileReader, atob, Uint8Array, AbortController });
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const login = (pid = 1) => ({ personnel: { ...person, p7PID: pid }, manualStorePick: false, lastStore: null, lastStoreNoQr: false });

test('a submit whose reply was lost can be sent again: the server hands back the saved report and the photo follows', async () => {
  let posts = 0, uploads = 0;
  const { c } = setup(async (url, options) => {
    if (url.endsWith('/files')) { uploads++; return response({ f1FID: 1 }, 201); }
    if (options.method === 'POST') { posts++; if (posts === 1) throw Error('network lost'); return response(txn, 200); }
    return response(url.endsWith('/transactions/') ? [txn] : []);
  }, 'localhost', browserBits());
  form(c);
  c._photoBlob = new Blob(['photo'], { type: 'image/jpeg' });
  await c.submitForm();
  assert.match(c.state.apiError, /ยังไม่แน่ใจว่าบันทึกแล้วหรือไม่/);
  assert.equal(c.state.cash, '100.25');  // nothing typed is lost
  assert.ok(c._photoBlob);
  assert.equal(c.state.submitting, false);
  await c.submitForm();
  assert.equal(posts, 2);
  assert.equal(uploads, 1);
  assert.equal(c.state.justSubmitted, true);
});

test('a request with no reply is stopped after the time limit, and a write says it may have saved', async () => {
  const hang = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' })));
  });
  const { c } = setup(hang, 'localhost', browserBits());
  c.API_TIMEOUT_MS = 20;
  await assert.rejects(c.api('/transactions/'), error => /ตอบช้าเกินไป/.test(error.message) && !error.uncertain);
  form(c);
  await c.submitForm();
  assert.match(c.state.apiError, /ตอบช้าเกินไป ยังไม่แน่ใจว่าบันทึกแล้วหรือไม่/);
  assert.equal(c.state.submitting, false);
  assert.equal(c.state.cash, '100.25');
});

test('an expired session keeps what was typed and gives it back to the same person only', async () => {
  const bits = browserBits();
  const fetcher = async (url, options) => options.method === 'POST'
    ? response({ detail: 'หมดเวลาเข้าสู่ระบบ กรุณาเข้าสู่ระบบใหม่' }, 401) : response([]);
  const { c } = setup(fetcher, 'localhost', bits);
  form(c);
  Object.assign(c.state, { note: 'ปิดร้านช้า', period: 'ค่ำ', storeName: 'Store' });
  await c.submitForm();
  assert.equal(c.state.personnelId, null);
  assert.equal(c.state.cash, '');
  const other = setup(fetcher, 'localhost', bits).c;  // same tab, someone else signs in
  await other.applyLogin(login(2));
  assert.equal(other.state.cash, '');
  assert.equal(other.state.draftNotice, '');
  const again = setup(fetcher, 'localhost', bits).c;
  again.state.personnelId = null;
  form(c);  // put the draft back, then expire again
  Object.assign(c.state, { note: 'ปิดร้านช้า', period: 'ค่ำ' });
  await c.submitForm();
  await again.applyLogin(login(1));
  assert.equal(again.state.cash, '100.25');
  assert.equal(again.state.note, 'ปิดร้านช้า');
  assert.equal(again.state.period, 'ค่ำ');
  assert.equal(again.state.storeCode, 'A1');
  assert.equal(again.state.screen, 'form');
  assert.match(again.state.draftNotice, /ดึงข้อมูลที่กรอกไว้/);
  assert.equal(bits.sessionStorage.getItem('kt.draft'), null);  // handed back once
});

test('a photo still owed to a saved report survives an expired session and sends without resubmitting', async () => {
  const bits = browserBits();
  let expired = true, uploads = 0;
  const fetcher = async (url, options) => {
    if (url.endsWith('/files')) {
      if (expired) return response({ detail: 'หมดเวลาเข้าสู่ระบบ' }, 401);
      uploads++; return response({ f1FID: 1 }, 201);
    }
    if (options.method === 'POST') return response(txn, 201);
    return response(url.endsWith('/transactions/') ? [txn] : []);
  };
  const { c, calls } = setup(fetcher, 'localhost', bits);
  form(c);
  c._photoBlob = new Blob(['photo-bytes'], { type: 'image/jpeg' });
  await c.submitForm();
  assert.equal(c.state.personnelId, null);
  await settle();  // the photo is copied into the tab's storage in the background
  expired = false;
  const back = setup(fetcher, 'localhost', bits).c;
  await back.applyLogin(login(1));
  assert.equal(back.state.pendingPhotoTid, 42);
  assert.equal(await back._photoBlob.text(), 'photo-bytes');
  await back.submitForm();  // "ส่งรูปอีกครั้ง"
  assert.equal(uploads, 1);
  assert.equal(back.state.pendingPhotoTid, null);
  assert.equal(back.state.justSubmitted, true);
  assert.equal(calls.filter(([url, o]) => url.endsWith('/transactions/') && o.method === 'POST').length, 1);
  assert.equal(bits.localStorage.getItem('kt.pendingPhoto'), null);
});

test('a photo still owed after the app was closed is named at the next login on this device', async () => {
  const bits = browserBits();
  bits.localStorage.setItem('kt.pendingPhoto', JSON.stringify({ pid: 1, tid: 42, at: Date.now() }));
  const { c } = setup(async () => response([]), 'localhost', bits);
  await c.applyLogin(login(1));
  assert.match(c.state.draftNotice, /รายการ #42 บันทึกยอดแล้วแต่ยังไม่ได้แนบรูป/);
  assert.equal(c.state.pendingPhotoTid, null);  // no photo to send: never block new reports
});

test('choosing to log out drops any kept draft', async () => {
  const bits = browserBits();
  const { c } = setup(async () => response(null, 204), 'localhost', bits);
  form(c);
  c.resetSession('expired', { keepDraft: true });
  assert.ok(bits.sessionStorage.getItem('kt.draft'));
  form(c);
  await c.doLogout();
  assert.equal(bits.sessionStorage.getItem('kt.draft'), null);
});
