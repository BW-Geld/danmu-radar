'use strict';

/** P0-2 按日期清理 UI 回归：改区间清预览；绕过 change 事件时服务端/前端仍拒绝旧 token。 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Store } = require('../server/db');
const { WSClient } = require('../server/ws');

const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-audit-ui-'));
const dbPath = path.join(dir, 'ui.db');
const profile = path.join(dir, 'profile');
const port = 7833;
const cdpPort = 9335;
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p));

function ymd(d) {
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function waitPing() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(base + '/api/ping');
      if (r.ok) return;
    } catch {
      /* ignore */
    }
    await sleep(100);
  }
  throw new Error('server did not start');
}

async function pageTarget() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* ignore */
    }
    await sleep(250);
  }
  throw new Error('CDP not ready');
}

let server;
let chrome;
let ws;

(async () => {
  if (!CHROME) {
    console.log('test-audit-ui: 无 Chrome/Edge，跳过（P0-2 需在有浏览器的机器上跑）');
    return;
  }
  const store = new Store(dbPath);
  const now = Date.now();
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const elapsed = Math.max(1, now - dayStart.getTime());
  const seedA = dayStart.getTime() + Math.floor(elapsed * 0.3);
  const seedB = dayStart.getTime() + Math.floor(elapsed * 0.6);
  store.upsertRoom({ rid: 1, name: 'UI 测试房', owner: '主播' });
  store.insertBatch([
    { rid: 1, uid: 'u1', nn: '甲', txt: 'UI 清理一', cst: seedA, kind: 'chat' },
    { rid: 1, uid: 'u2', nn: '乙', txt: 'UI 清理二', cst: seedB, kind: 'chat' },
  ]);
  store.close();

  server = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      DANMU_PORT: String(port),
      DANMU_DB: dbPath,
      DANMU_DRY: '1',
      DANMU_NO_TRAY: '1',
      DANMU_OPEN: '0',
    },
    stdio: 'ignore',
  });
  await waitPing();

  chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-crash-reporter',
      '--no-sandbox',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      '--window-size=1400,900',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );
  const wsUrl = await pageTarget();
  const u = new URL(wsUrl);
  ws = new WSClient({
    host: u.hostname,
    port: Number(u.port),
    path: u.pathname + u.search,
    secure: false,
    origin: null,
  });
  await ws.connect(8000);
  let seq = 0;
  const pending = new Map();
  ws.on('message', (payload) => {
    let msg;
    try {
      msg = JSON.parse(payload.toString('utf8'));
    } catch {
      return;
    }
    const p = msg.id && pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
  });
  const send = (method, params = {}, timeout = 20000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timeout`));
      }, timeout);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      ws.send(JSON.stringify({ id, method, params }), 0x1);
    });
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 60000);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ': ' + JSON.stringify(r.exceptionDetails.exception));
    return r.result && r.result.value;
  };

  await send('Page.enable');
  await send('Page.navigate', { url: base + '/' });
  for (let i = 0; i < 100; i++) {
    const ready = await ev(`!!document.querySelector('[data-tab="settings"]')`);
    if (ready) break;
    await sleep(100);
  }
  const today = ymd(new Date());
  const out = await ev(`(async () => {
    const today = ${JSON.stringify(today)};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 100; i++) {
      if (document.readyState === 'complete' && typeof pruneUI !== 'undefined') break;
      await sleep(100);
    }
    document.querySelector('[data-tab="settings"]').click();
    for (let i = 0; i < 100; i++) {
      if (document.querySelector('#prune-from') && document.querySelector('#prune-from').dataset.pruneBound === '1') break;
      await sleep(100);
    }
    const set = (id, v) => {
      const el = document.getElementById(id);
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('prune-from', today);
    set('prune-to', today);
    set('prune-rid', '');
    document.getElementById('prune-preview').click();
    for (let i = 0; i < 100; i++) {
      if (document.querySelector('.prune-actions button')) break;
      await sleep(100);
    }
    const firstBtn = document.querySelector('.prune-actions button');
    if (!firstBtn) return { ok: false, step: 'firstPreview', panel: document.getElementById('prune-panel').textContent };
    const range = document.querySelector('.prune-range')?.textContent || '';
    // 改日期应立刻清掉预览
    set('prune-from', '2000-01-01');
    await sleep(50);
    const clearedOnChange = !document.querySelector('.prune-actions button') && !pruneUI.pv;
    const debugCleared = {
      hasBtn: !!document.querySelector('.prune-actions button'),
      pv: !!pruneUI.pv,
      key: pruneUI.previewKey,
      from: document.getElementById('prune-from').value,
      running: pruneUI.running,
      bound: document.getElementById('prune-from').dataset.pruneBound,
    };
    // 恢复日期重新预览，然后绕过事件改值点确认：runPrune 必须拒绝且不弹 confirm
    set('prune-from', today);
    document.getElementById('prune-preview').click();
    for (let i = 0; i < 100; i++) {
      if (document.querySelector('.prune-actions button')) break;
      await sleep(100);
    }
    window.__confirmMsg = null;
    window.confirm = (m) => { window.__confirmMsg = m; return false; };
    const btn = document.querySelector('.prune-actions button');
    if (!btn) return { ok: false, step: 'secondPreview', panel: document.getElementById('prune-panel').textContent };
    document.getElementById('prune-from').value = '2000-01-01';
    btn.click();
    await sleep(80);
    const staleMsg = window.__confirmMsg;
    const clearedAfterStale = !document.querySelector('.prune-actions button');
    // 再预览一次，点确认：文案必须带区间和房间
    set('prune-from', today);
    document.getElementById('prune-preview').click();
    for (let i = 0; i < 100; i++) {
      if (document.querySelector('.prune-actions button')) break;
      await sleep(100);
    }
    const btn2 = document.querySelector('.prune-actions button');
    if (!btn2) return { ok: false, step: 'thirdPreview', panel: document.getElementById('prune-panel').textContent };
    btn2.click();
    await sleep(80);
    return {
      ok: true,
      today,
      range,
      clearedOnChange,
      debugCleared,
      staleMsg,
      clearedAfterStale,
      confirmMsg: window.__confirmMsg,
    };
  })()`);
  assert.ok(out && out.ok, JSON.stringify(out));
  assert.ok(out.range.includes(out.today), '预览摘要应带日期区间: ' + out.range);
  assert.ok(out.range.includes('全部房间'), '预览摘要应带房间: ' + out.range);
  assert.strictEqual(out.clearedOnChange, true, '改日期后应清空预览: ' + JSON.stringify(out.debugCleared));
  assert.strictEqual(out.staleMsg, null, '绕过 change 事件改值后不能弹出旧确认框');
  assert.strictEqual(out.clearedAfterStale, true, '拒绝旧预览后应清空面板');
  assert.ok(out.confirmMsg && out.confirmMsg.includes(out.today), '确认文案应带区间: ' + out.confirmMsg);
  assert.ok(out.confirmMsg.includes('全部房间'), '确认文案应带房间: ' + out.confirmMsg);
  console.log('test-audit-ui: P0-2 清理预览失效/确认文案 通过');
})()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    try {
      chrome?.kill();
    } catch {
      /* ignore */
    }
    try {
      server?.kill();
    } catch {
      /* ignore */
    }
    await sleep(200);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
