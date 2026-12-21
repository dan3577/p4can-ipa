// 垫片测试：从 P4CAN/index.html 提取实际注入的垫片代码运行（不是测副本）。
// 运行: node tests/shim.test.mjs
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const html = readFileSync(path.join(root, 'P4CAN/index.html'), 'utf8');
const begin = html.indexOf('/*P4-BRIDGE-SHIM-BEGIN*/');
const end = html.indexOf('/*P4-BRIDGE-SHIM-END*/');
assert.ok(begin >= 0 && end > begin, 'index.html 里找不到垫片标记');
const shimCode = html.slice(begin, end);
// 垫片必须在 dashboard 第一个脚本之前
assert.ok(begin < html.indexOf('scrollRestoration'), '垫片不在 dashboard 脚本之前');
// 提取到的垫片应与 tools 源文件一致（防手改 index.html 后与源漂移）
const shimSrc = readFileSync(path.join(root, 'tools/p4-bridge-shim.js'), 'utf8');
assert.ok(shimCode.includes(shimSrc.trim()), 'index.html 垫片与 tools/p4-bridge-shim.js 不一致，请重新生成');
// dashboard 关键结构仍在
for (const marker of ['data-page="home"', 'id="otaUpload"', '/api/snapshot', 'globaltop', '</body></html>']) {
  assert.ok(html.includes(marker), `缺少 dashboard 标记 ${marker}`);
}
assert.ok(!html.includes("location.replace('/?resume='"), '重连跳转未改成 reload');
assert.ok(!html.includes('href="/apple-touch-icon.png"'), 'apple-touch-icon 未移除');

// ---- mock 原生桥 ----
const sent = [];
globalThis.window = globalThis;
let origFetchCalls = [];
globalThis.fetch = async (input) => { origFetchCalls.push(String(input)); return { ok: true, via: 'orig' }; };
globalThis.webkit = { messageHandlers: { p4: { postMessage: (msg) => sent.push(msg) } } };
// 无 document：垫片应跳过状态条/DOM 部分不崩
eval(shimCode);
assert.equal(typeof globalThis.__p4cb, 'function');
assert.equal(typeof globalThis.__p4state, 'function');

let passed = 0;
async function test(name, fn) {
  sent.length = 0; origFetchCalls = [];
  await fn();
  passed++; console.log('ok -', name);
}
const reply = (status, body) => {
  const msg = sent[sent.length - 1];
  assert.ok(msg, '没有发出桥请求');
  globalThis.__p4cb(msg.id, status, body);
  return msg;
};

await test('GET + query + json()', async () => {
  const p = fetch('/api/snapshot?groups=home', { cache: 'no-store' });
  const msg = reply(200, '{"apMode":"STANDBY"}');
  assert.deepEqual({ path: msg.path, method: msg.method, body: msg.body },
    { path: '/api/snapshot?groups=home', method: 'GET', body: '' });
  const r = await p;
  assert.equal(r.ok, true); assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { apMode: 'STANDBY' });
});

await test('POST JSON body + headers 选项不崩', async () => {
  const p = fetch('/api/feifan/config', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'x', value: 1 }),
  });
  const msg = reply(200, '{"ok":true}');
  assert.equal(msg.method, 'POST');
  assert.equal(msg.body, '{"id":"x","value":1}');
  assert.equal((await p).ok, true);
});

await test('POST 无 body（query 传参）', async () => {
  const p = fetch('/api/nag/mode?m=2', { method: 'POST' });
  const msg = reply(202, '{}');
  assert.equal(msg.body, '');
  const r = await p;
  assert.equal(r.status, 202); assert.equal(r.ok, true);
});

await test('非 200：ok=false，json 错误体可读', async () => {
  const p = fetch('/api/nope');
  reply(404, '{"error":"not found"}');
  const r = await p;
  assert.equal(r.ok, false); assert.equal(r.status, 404);
  assert.equal((await r.json()).error, 'not found');
});

await test('status 0 传输失败 -> TypeError 拒绝', async () => {
  const p = fetch('/api/snapshot');
  reply(0, 'timeout');
  await assert.rejects(p, (e) => e instanceof TypeError && /timeout/.test(e.message));
});

await test('AbortController 超时 abort', async () => {
  const c = new AbortController();
  const p = fetch('/api/snapshot', { signal: c.signal });
  assert.equal(sent.length, 1);
  setTimeout(() => c.abort(), 10);
  await assert.rejects(p, (e) => e.name === 'AbortError');
  // 迟到回调不崩、不影响后续请求
  globalThis.__p4cb(sent[0].id, 200, '{}');
  const p2 = fetch('/api/system/stats');
  reply(200, '{"fwVersion":"x"}');
  assert.equal((await p2).ok, true);
});

await test('已 abort 的 signal 立即拒绝且不发桥请求', async () => {
  const c = new AbortController(); c.abort();
  await assert.rejects(fetch('/api/snapshot', { signal: c.signal }),
    (e) => e.name === 'AbortError');
  assert.equal(sent.length, 0);
});

await test('headers.get：合成 content-length/type，未知头返回 null', async () => {
  const p = fetch('/api/capture/export.csv');
  reply(200, 'a,b\n1,2\n');
  const r = await p;
  assert.equal(r.headers.get('Content-Length'), '8');
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.equal(r.headers.get('X-P4-CAN-CSV-Rows'), null);
  assert.equal(Number(r.headers.get('X-P4-CAN-CSV-Rows')) || 0, 0);
  assert.equal(await r.text(), 'a,b\n1,2\n');
});

await test('body.getReader 流式读取（CSV 下载路径）', async () => {
  const p = fetch('/api/researchcapture/log.csv');
  reply(200, 'segment_id,x\n1,2\n');
  const r = await p;
  const reader = r.body.getReader();
  const dec = new TextDecoder(); let text = '';
  for (;;) { const { done, value } = await reader.read(); if (done) break; text += dec.decode(value); }
  assert.equal(text, 'segment_id,x\n1,2\n');
  await assert.rejects(r.text(), /already used/);
});

await test('blob() 可用', async () => {
  const p = fetch('/api/system/stats');
  reply(200, '{"a":1}');
  const blob = await (await p).blob();
  assert.equal(await blob.text(), '{"a":1}');
});

await test('并发相同 GET 合并为一次桥请求，各自独立 Response', async () => {
  const p1 = fetch('/api/snapshot');
  const p2 = fetch('/api/snapshot');
  assert.equal(sent.length, 1);
  reply(200, '{"n":1}');
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(await r1.json(), { n: 1 });
  assert.deepEqual(await r2.json(), { n: 1 });
});

await test('合并 GET 中一个 abort 不影响另一个', async () => {
  const c = new AbortController();
  const p1 = fetch('/api/snapshot', { signal: c.signal });
  const p2 = fetch('/api/snapshot');
  assert.equal(sent.length, 1);
  c.abort();
  await assert.rejects(p1, (e) => e.name === 'AbortError');
  reply(200, '{"n":2}');
  assert.deepEqual(await (await p2).json(), { n: 2 });
});

await test('已知未连接时快速失败不进队列，连上后恢复', async () => {
  globalThis.__p4state('扫描 P4-CAN 中…');
  await assert.rejects(fetch('/api/snapshot'), /蓝牙未连接/);
  assert.equal(sent.length, 0);
  globalThis.__p4state('已连接 P4-CAN-XXXX');
  const p = fetch('/api/snapshot');
  reply(200, '{}');
  assert.equal((await p).ok, true);
});

await test('FormData body -> 501 明示，不发桥请求', async () => {
  const fd = new FormData(); fd.append('update', new Blob(['x']), 'fw.bin');
  const r = await fetch('/api/ota/upload', { method: 'POST', body: fd });
  assert.equal(r.status, 501); assert.equal(r.ok, false);
  assert.match((await r.json()).error, /不支持/);
  assert.equal(sent.length, 0);
});

await test('URLSearchParams body 转字符串', async () => {
  const p = fetch('/api/lighting/update', { method: 'POST', body: new URLSearchParams({ a: '1' }) });
  const msg = reply(200, '{}');
  assert.equal(msg.body, 'a=1');
  await p;
});

await test('非 /api/ fetch 走原生 fetch', async () => {
  const r = await fetch('https://example.com/x');
  assert.equal(r.via, 'orig');
  assert.equal(sent.length, 0);
});

await test('绝对 URL 的 /api/ 路径也转桥', async () => {
  const p = fetch('http://192.168.4.1/api/snapshot?x=1');
  const msg = reply(200, '{}');
  assert.equal(msg.path, '/api/snapshot?x=1');
  await p;
});

await test('XHR OTA 上传 /update + FormData -> 501 明示', async () => {
  const x = new XMLHttpRequest();
  const fd = new FormData(); fd.append('update', new Blob(['x']), 'fw.bin');
  const done = new Promise((res) => { x.onload = res; x.onerror = () => res('error'); });
  x.open('POST', '/update', true);
  x.upload.onprogress = () => {};
  x.send(fd);
  await done;
  assert.equal(x.status, 501);
  assert.match(JSON.parse(x.responseText).error, /不支持 OTA 上传/);
  assert.equal(sent.length, 0);
});

await test('XHR /api/ 字符串 body 走桥', async () => {
  const x = new XMLHttpRequest();
  const done = new Promise((res) => { x.onload = res; });
  x.open('GET', '/api/system/stats', true);
  x.send();
  reply(200, '{"fwVersion":"y"}');
  await done;
  assert.equal(x.status, 200);
  assert.equal(JSON.parse(x.responseText).fwVersion, 'y');
});


await test('App 内无设置车型入口：Change 按钮被隐藏', async () => {
  assert.ok(html.includes('#changeProfileBtn{display:none!important}'));
});

await test('未设置车型 -> 默认老款 Model Y，不进选车型流程', async () => {
  const p = fetch('/api/profile/status');
  reply(200, JSON.stringify({ ok: true, setupMode: true, nvsError: false,
    profile: 0, profileName: '', topology: 0, turn: 0, nagSupported: false }));
  const j = await (await p).json();
  assert.equal(j.setupMode, false);
  assert.equal(j.profile, 3);
  assert.equal(j.profileName, 'Model Y Legacy');
  assert.equal(j.topology, 2);
  assert.equal(j.turn, 1);
  assert.equal(j.nagSupported, true);
});

await test('已设置车型原样透传（web 改的车型如实呈现）', async () => {
  const p = fetch('/api/profile/status');
  reply(200, JSON.stringify({ ok: true, setupMode: false, nvsError: false, profile: 2, topology: 2 }));
  assert.equal((await (await p).json()).profile, 2);
});

await test('nvsError 也合成老款 Model Y，App 内永不进选车型', async () => {
  const p = fetch('/api/profile/status');
  reply(200, JSON.stringify({ ok: true, setupMode: true, nvsError: true, profile: 0 }));
  const j = await (await p).json();
  assert.equal(j.setupMode, false);
  assert.equal(j.nvsError, false);
  assert.equal(j.profile, 3);
  assert.equal(j.topology, 2);
});

await test('蓝牙未连接时打开 App：profile/status 合成老款 Model Y 不进 setup', async () => {
  globalThis.__p4state('扫描中…');
  const r = await fetch('/api/profile/status');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.setupMode, false);
  assert.equal(j.profile, 3);
  assert.equal(sent.length, 0);
  globalThis.__p4state('已连接 P4-CAN');
});

await test('profile/status 非 200 / 无效响应 -> 合成老款 Model Y', async () => {
  const p = fetch('/api/profile/status');
  reply(404, '{"ok":false,"error":"not found"}');
  const j = await (await p).json();
  assert.equal(j.setupMode, false);
  assert.equal(j.profile, 3);
  const p2 = fetch('/api/profile/status');
  reply(200, 'not json');
  assert.equal((await (await p2).json()).profile, 3);
});

await test('profile/status 请求被 abort（boot 4 秒超时）-> 合成老款 Model Y', async () => {
  const ctl = new AbortController();
  const p = fetch('/api/profile/status', { signal: ctl.signal });
  ctl.abort();
  const j = await (await p).json();
  assert.equal(j.setupMode, false);
  assert.equal(j.profile, 3);
});

await test('probe 探测走桥如实反映连通性，不合成', async () => {
  const p = fetch('/api/profile/status?probe=123');
  assert.equal(sent.length, 1);
  reply(200, JSON.stringify({ ok: true, setupMode: false, profile: 2, topology: 2 }));
  assert.equal((await (await p).json()).profile, 2);
});

await test('setup 页硬隐藏 CSS 在垫片里', async () => {
  assert.ok(html.includes('.setupShell{display:none!important}'));
  assert.ok(html.includes('body.setup-active>.app'));
});

await test('App 内改车型被拦截，不发桥请求', async () => {
  const r = await fetch('/api/profile/select?profile=1&topology=1&turn=1', { method: 'POST' });
  assert.equal(r.status, 501);
  assert.match((await r.json()).error, /不设置车型/);
  assert.equal(sent.length, 0);
});

await test('深蓝玻璃风格主题已注入（v4.0.03 风格适配）', async () => {
  assert.ok(html.includes('--bg:#0d121b'));
  assert.ok(html.includes('border-radius:22px!important'));
  assert.ok(html.includes('.bottomnav{background:rgba(21,27,38,.94)!important'));
});

console.log(`\n全部 ${passed} 项通过`);
