'use strict';

/** P2-1 复审：DANMU_HOST=0.0.0.0 时仍允许本机网卡地址的页面访问，同时拒绝外站 Host/Origin。 */

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Store } = require('../server/db');

const ROOT = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-audit-lan-'));
const dbPath = path.join(dir, 'lan.db');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lanIPv4() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni && ni.family === 'IPv4' && !ni.internal && ni.address) return ni.address;
    }
  }
  return null;
}

function request(port, p, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (body != null) {
      h['content-type'] = 'application/json';
      h['content-length'] = Buffer.byteLength(body);
    }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: h }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    r.on('error', reject);
    if (body != null) r.write(body);
    r.end();
  });
}

(async () => {
  const lane = lanIPv4();
  if (!lane) {
    console.log('test-audit-lan: 无局域网 IPv4，跳过');
    return;
  }
  {
    const s = new Store(dbPath);
    s.close();
  }
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  probe.close();
  await sleep(50);

  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', 'server/index.js'],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        DANMU_HOST: '0.0.0.0',
        DANMU_PORT: String(port),
        DANMU_DB: dbPath,
        DANMU_NO_TRAY: '1',
        DANMU_OPEN: '0',
        DANMU_DRY: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      await sleep(250);
      try {
        const r = await request(port, '/api/ping', { headers: { Host: `127.0.0.1:${port}` } });
        if (r.status === 200) {
          ready = true;
          break;
        }
      } catch {}
    }
    assert.ok(ready, 'LAN 实例没有启动: ' + stderr.slice(-500));

    const host = `${lane}:${port}`;
    const origin = `http://${host}`;
    let r = await request(port, '/api/ping', { headers: { Host: host } });
    assert.strictEqual(r.status, 200, '本机网卡 Host 应可访问: ' + r.body);
    r = await request(port, '/api/ping', { headers: { Host: host, Origin: origin } });
    assert.strictEqual(r.status, 200, '本机网卡同源 Origin 应可访问: ' + r.body);
    r = await request(port, '/api/prefs', {
      method: 'POST',
      headers: { Host: host, Origin: origin },
      body: JSON.stringify({ prefs: { theme: 'dark' } }),
    });
    assert.strictEqual(r.status, 200, '局域网同源 POST 应可访问: ' + r.body);
    r = await request(port, '/api/ping', { headers: { Host: `evil.example:${port}` } });
    assert.strictEqual(r.status, 403, '外站 Host 应拒绝: ' + r.body);
    r = await request(port, '/api/ping', { headers: { Host: host, Origin: `http://evil.example:${port}` } });
    assert.strictEqual(r.status, 403, '外站 Origin 应拒绝: ' + r.body);
    r = await request(port, '/api/ping', { headers: { Host: host, 'Sec-Fetch-Site': 'cross-site' } });
    assert.strictEqual(r.status, 403, 'cross-site 应拒绝: ' + r.body);
    console.log(`test-audit-lan: P2-1 局域网访问（${lane}）与外站拒绝 通过`);
  } finally {
    child.kill();
    await sleep(300);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
