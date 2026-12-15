'use strict';

/** P2-5：WebSocket 分片重组 + _onDrop 幂等/重连复位。 */

const assert = require('node:assert');
const { WSClient } = require('../server/ws');
const { DanmuClient } = require('../server/douyu');

let passed = 0;
const ok = (name, cond, extra = '') => {
  if (!cond) throw new Error(`${name} ${extra}`);
  passed++;
  console.log(`  ✓ ${name}`);
};

function frame(opcode, payload, fin = true, masked = false) {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const b0 = (fin ? 0x80 : 0) | opcode;
  let head;
  if (p.length < 126) {
    head = Buffer.from([b0, p.length]);
  } else {
    head = Buffer.alloc(4);
    head[0] = b0;
    head[1] = 126;
    head.writeUInt16BE(p.length, 2);
  }
  if (!masked) return Buffer.concat([head, p]);
  const mask = Buffer.from([1, 2, 3, 4]);
  const out = Buffer.from(p);
  for (let i = 0; i < out.length; i++) out[i] ^= mask[i % 4];
  return Buffer.concat([head, mask, out]);
}

// ---- WSClient：FIN=0 + ping + continuation ----
{
  const ws = new WSClient({ host: 'x', port: 1, secure: false });
  ws.handshook = true;
  ws.sock = { destroyed: false, write() {} };
  const got = [];
  ws.on('message', (payload, meta) => got.push({ text: payload.toString('utf8'), meta }));
  ws.buf = Buffer.concat([
    frame(0x1, 'hel', false),
    frame(0x9, 'p', true), // 控制帧在分片中间，不打断重组
    frame(0x0, 'lo', true),
  ]);
  ws._parseFrames();
  ok(
    'FIN=0 + ping + continuation 只 emit 一次且 payload 正确',
    got.length === 1 && got[0].text === 'hello' && got[0].meta.fin === true && got[0].meta.opcode === 0x1,
    JSON.stringify(got)
  );

  got.length = 0;
  ws.buf = frame(0x1, 'whole', true);
  ws._parseFrames();
  ok('未分片消息仍立即 emit 一次', got.length === 1 && got[0].text === 'whole' && got[0].meta.opcode === 0x1);

  got.length = 0;
  ws.buf = frame(0x0, 'orphan', true);
  ws._parseFrames();
  ok('无起始帧的 continuation 被忽略', got.length === 0);
  ws.sock = null;
}

// ---- DanmuClient：一次错误 + close 只结算一次 ----
(async () => {
  const c = new DanmuClient({ rid: 123, name: '测试房' });
  const fake = { closeCalls: 0, close() { this.closeCalls++; } };
  c.connected = true;
  c.ws = fake;
  c.reconnectDelay = 1000;
  c.stats.reconnects = 0;
  let offline = 0;
  c.on('status', (s) => { if (s.state === 'offline') offline++; });
  c._onDrop('ECONNRESET', fake);
  c._onDrop('连接关闭', fake);
  ok('一次 ECONNRESET + close：reconnects 只加一次、退避只进一档', c.stats.reconnects === 1 && c.reconnectDelay === 1700 && offline === 1, JSON.stringify({ r: c.stats.reconnects, d: c.reconnectDelay, offline }));
  ok('dropping 标记阻止二次结算', c.dropping === true);
  clearTimeout(c.timer);

  // 旧 socket 的迟到事件不能打掉新连接
  const c2 = new DanmuClient({ rid: 124, name: '测试房2' });
  const oldWs = { close() {} };
  const newWs = { close() {} };
  c2.connected = true;
  c2.ws = newWs;
  c2._onDrop('旧连接关闭', oldWs);
  ok('this.ws 不匹配的旧 WS 事件被忽略', c2.connected === true && c2.ws === newWs && !c2.dropping);
  c2.stop();

  // 重连前复位 dropping 并调用 _connect
  const c3 = new DanmuClient({ rid: 125, name: '测试房3' });
  let reconnected = 0;
  let droppingAtReconnect = null;
  c3._connect = () => {
    reconnected++;
    droppingAtReconnect = c3.dropping;
  };
  c3.connected = true;
  c3.ws = { close() {} };
  c3.reconnectDelay = 1;
  c3._onDrop('ECONNRESET', c3.ws);
  await new Promise((r) => setTimeout(r, 30));
  ok('定时重连前复位 dropping', reconnected === 1 && droppingAtReconnect === false && c3.dropping === false, JSON.stringify({ reconnected, droppingAtReconnect }));
  c3.stop();

  console.log(`test-audit-ws: ${passed} 项通过`);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
