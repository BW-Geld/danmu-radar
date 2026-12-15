'use strict';

/** P2-11：build-dist live 预检 + launcher 按大小/SHA256 比对 runtime。 */

const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { portListening } = require('./build-dist');

let passed = 0;
const ok = (name, cond, extra = '') => {
  if (!cond) throw new Error(`${name} ${extra}`);
  passed++;
  console.log(`  ✓ ${name}`);
};

(async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const listening = portListening(port);
  await new Promise((resolve) => server.close(resolve));
  const after = portListening(port);
  ok('build-dist portListening 能识别监听中的端口', listening === true && after === false, JSON.stringify({ listening, after }));

  const vbs = fs.readFileSync(path.join(__dirname, 'launcher-portable.vbs'), 'utf16le');
  ok(
    'launcher 比较大小 + SHA256（certutil）后再决定是否覆盖 runtime',
    vbs.includes('Function FileSha256') &&
      vbs.includes('certutil -hashfile') &&
      vbs.includes('If Len(hs1) = 64 And hs1 = hs2 Then needCopy = False')
  );
  const bd = fs.readFileSync(path.join(__dirname, 'build-dist.js'), 'utf8');
  ok('build-dist 同步前检查 7788 live 预检', bd.includes('portListening(7788)') && bd.includes('拒绝同步 dist'));

  console.log(`test-audit-build: ${passed} 项通过`);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
