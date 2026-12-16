// 起一个真实的服务进程（临时书库与数据目录），走 HTTP 测上传、MD5 去重与分片上传
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zhibai-test-'));
const BOOKS = path.join(tmp, 'books'), DATA = path.join(tmp, 'data');
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}/read/api/`;
let proc, cookie;

const md5 = buf => crypto.createHash('md5').update(buf).digest('hex');
const api = (p, opts = {}) => fetch(BASE + p, { ...opts, headers: { cookie, ...(opts.headers || {}) } });
const txt = s => Buffer.from(s + '\n' + crypto.randomUUID()); // 每本内容唯一

before(async () => {
  fs.mkdirSync(BOOKS, { recursive: true }); fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'key.txt'), 'testkey\n');
  proc = spawn(process.execPath, [path.join(here, '../server/server.js')], {
    env: { ...process.env, PORT: String(PORT), BOOKS_DIR: BOOKS, DATA_DIR: DATA, BASE: '/read' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    proc.stdout.on('data', d => { if (String(d).includes('listening')) resolve(); });
    proc.on('exit', code => reject(new Error('server exited ' + code)));
  });
  const r = await fetch(BASE + 'login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'testkey' }) });
  assert.equal(r.status, 200);
  cookie = r.headers.get('set-cookie').split(';')[0];
});
after(() => { proc?.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('未登录不能访问书目', async () => {
  assert.equal((await fetch(BASE + 'catalog')).status, 401);
});

test('钥匙不对返回 401', async () => {
  const r = await fetch(BASE + 'login', { method: 'POST', body: JSON.stringify({ key: 'nope' }) });
  assert.equal(r.status, 401);
});

test('上传入库，并按 MD5 去重', async () => {
  const body = txt('第一本书');
  const r1 = await (await api(`upload?name=${encodeURIComponent('甲.txt')}&md5=${md5(body)}`, { method: 'PUT', body })).json();
  assert.equal(r1.ok, true);
  assert.equal(r1.existed, undefined);
  assert.equal(r1.book.md5, md5(body));
  assert.ok(fs.existsSync(path.join(BOOKS, '上传', '甲.txt')));

  // 换个文件名再传：返回已有那本，不多存一份
  const r2 = await (await api(`upload?name=${encodeURIComponent('乙.txt')}`, { method: 'PUT', body })).json();
  assert.equal(r2.existed, true);
  assert.equal(r2.book.id, r1.book.id);
  assert.ok(!fs.existsSync(path.join(BOOKS, '上传', '乙.txt')));

  const ex = await (await api('exists?md5=' + md5(body))).json();
  assert.equal(ex.book.id, r1.book.id);
  assert.equal((await (await api('exists?md5=' + 'f'.repeat(32))).json()).book, null);
  assert.equal((await api('exists?md5=xyz')).status, 400);
});

test('同名不同内容的书另存一份', async () => {
  const a = txt('丙 v1'), b = txt('丙 v2');
  await api(`upload?name=${encodeURIComponent('丙.txt')}`, { method: 'PUT', body: a });
  const r = await (await api(`upload?name=${encodeURIComponent('丙.txt')}`, { method: 'PUT', body: b })).json();
  assert.equal(r.ok, true);
  assert.equal(r.book.path, '上传/丙（2）.txt');
});

test('MD5 对不上时拒收', async () => {
  const r = await api(`upload?name=x.txt&md5=${'0'.repeat(32)}`, { method: 'PUT', body: txt('坏') });
  assert.equal(r.status, 409);
  assert.deepEqual(fs.readdirSync(path.join(BOOKS, '上传')).filter(n => n.endsWith('.part')), []);
});

test('拒绝不支持的扩展名与路径穿越', async () => {
  assert.equal((await api('upload?name=evil.sh', { method: 'PUT', body: 'x' })).status, 400);
  const r = await (await api(`upload?name=${encodeURIComponent('../../escape.md')}`, { method: 'PUT', body: txt('esc') })).json();
  assert.equal(r.book.path, '上传/escape.md');
});

test('分片上传：续传、合并、去重', async () => {
  const body = Buffer.concat([txt('分片书'), crypto.randomBytes(300_000)]);
  const id = crypto.randomUUID();
  const parts = [body.subarray(0, 100_000), body.subarray(100_000, 200_000), body.subarray(200_000)];
  let r = await (await api(`chunk/${id}?offset=0`, { method: 'PUT', body: parts[0] })).json();
  assert.equal(r.size, 100_000);
  // 重发同一块（比如响应丢了）：409 并告知已收字节数
  let res = await api(`chunk/${id}?offset=0`, { method: 'PUT', body: parts[0] });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).size, 100_000);
  await api(`chunk/${id}?offset=100000`, { method: 'PUT', body: parts[1] });
  // 声明的总大小不符：不合并
  res = await api(`chunk/${id}?name=big.md&size=${body.length}`, { method: 'POST' });
  assert.equal(res.status, 409);
  await api(`chunk/${id}?offset=200000`, { method: 'PUT', body: parts[2] });
  r = await (await api(`chunk/${id}?name=big.md&size=${body.length}&md5=${md5(body)}`, { method: 'POST' })).json();
  assert.equal(r.ok, true);
  assert.equal(r.book.md5, md5(body));
  assert.deepEqual(fs.readFileSync(path.join(BOOKS, '上传', 'big.md')), body);

  // 同一本再分片传一次：合并后发现已有，直接返回
  const id2 = crypto.randomUUID();
  await api(`chunk/${id2}?offset=0`, { method: 'PUT', body });
  const r2 = await (await api(`chunk/${id2}?name=other.md`, { method: 'POST' })).json();
  assert.equal(r2.existed, true);
  assert.equal(r2.book.id, r.book.id);
  assert.deepEqual(fs.readdirSync(path.join(BOOKS, '上传')).filter(n => n.endsWith('.part')), []);
});

test('分片上传：坏 id、MD5 不符与放弃', async () => {
  assert.equal((await api('chunk/../x?offset=0', { method: 'PUT', body: 'x' })).status, 404);
  assert.equal((await api('chunk/not-a-uuid?offset=0', { method: 'PUT', body: 'x' })).status, 400);
  const id = crypto.randomUUID();
  await api(`chunk/${id}?offset=0`, { method: 'PUT', body: txt('md5 坏') });
  assert.equal((await api(`chunk/${id}?name=a.md&md5=${'0'.repeat(32)}`, { method: 'POST' })).status, 409);
  const id2 = crypto.randomUUID();
  await api(`chunk/${id2}?offset=0`, { method: 'PUT', body: 'abc' });
  assert.equal((await api(`chunk/${id2}`, { method: 'DELETE' })).status, 200);
  assert.equal((await api(`chunk/${id2}?name=a.md`, { method: 'POST' })).status, 404);
});

test('分片上传可按 MD5 编号续传：offset=-1 询问已收字节数', async () => {
  const body = txt('续传测试'.repeat(20000));
  const sum = md5(body);
  const id = sum.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  let j = await (await api(`chunk/${id}?offset=-1`, { method: 'PUT', body: '' })).json();
  assert.equal(j.size, 0);
  await api(`chunk/${id}?offset=0`, { method: 'PUT', body: body.subarray(0, 50000) });
  // 「刷新页面」后重新询问：从 50000 接着传
  j = await (await api(`chunk/${id}?offset=-1`, { method: 'PUT', body: '' })).json();
  assert.equal(j.size, 50000);
  await api(`chunk/${id}?offset=50000`, { method: 'PUT', body: body.subarray(50000) });
  const r = await (await api(`chunk/${id}?name=resume.md&size=${body.length}&md5=${sum}`, { method: 'POST' })).json();
  assert.ok(r.ok);
  assert.equal(r.book.md5, sum);
});

test('TXT 按章下发：目录与当前章附近一次取回，其余按需取，与本机分章一致', async () => {
  const { plainSections } = await import('../app/js/plain.js');
  const chapters = Array.from({ length: 12 }, (_, i) => `第${i + 1}章 标题${i + 1}\n` + `这是第${i + 1}章的正文，<不是标签>&。\n`.repeat(30));
  const text = '某书\n作者\n\n' + chapters.join('\n') + crypto.randomUUID();
  const gbk = Buffer.from(text); // UTF-8
  const up = await (await api(`upload?name=${encodeURIComponent('分章.txt')}`, { method: 'PUT', body: gbk })).json();
  const id = up.book.id;
  const want = plainSections(text).sections;

  const r = await api(`text/${id}?at=5`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(r.status, 200);
  const head = await r.json();
  assert.equal(head.sections.length, want.length);
  assert.deepEqual(head.toc, plainSections(text).toc);
  assert.equal(head.from, 4);
  assert.equal(head.html.length, 4);
  head.html.forEach((h, k) => assert.equal(h, want[4 + k].html));
  // 字数与浏览器里 textContent 的长度一致（实体算一个字）
  assert.equal(head.sections[1].size, want[1].html.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt);/g, 'x').length);

  const more = await (await api(`text/${id}?from=9&n=10`)).json();
  assert.equal(more.v, head.v);
  assert.equal(more.from, 9);
  assert.equal(more.html.length, want.length - 9);
  assert.equal(more.html.at(-1), want.at(-1).html);

  // 第二次走缓存，结果相同
  assert.deepEqual(await (await api(`text/${id}?at=5`)).json(), head);
  // 非 TXT 拒绝
  const md = await (await api(`upload?name=${encodeURIComponent('x.md')}`, { method: 'PUT', body: txt('# hi') })).json();
  assert.equal((await api(`text/${md.book.id}`)).status, 400);
});

test('书架自定义顺序随状态同步，按时间取新', async () => {
  const post = body => api('state', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  await post({ order: { keys: ['a', 'b', 'c', 'a', 5], t: 100 } });
  assert.deepEqual((await (await api('state')).json()).order, { keys: ['a', 'b', 'c'], t: 100 });
  await post({ order: { keys: ['c', 'b'], t: 50 } }); // 旧的不覆盖新的
  assert.deepEqual((await (await api('state')).json()).order.keys, ['a', 'b', 'c']);
  await post({ order: { keys: ['c', 'a', 'b'], t: 200 } });
  assert.deepEqual((await (await api('state')).json()).order.keys, ['c', 'a', 'b']);
});

test('改分类写入书目（空字符串即未分类）', async () => {
  const r = await (await api(`upload?name=${encodeURIComponent('分类.txt')}`, { method: 'PUT', body: txt('分类测试') })).json();
  const id = r.book.id;
  const set = category => api('meta/' + id, { method: 'POST', body: JSON.stringify({ category }) });
  await set('文学');
  assert.equal((await (await api('catalog')).json()).books.find(b => b.id === id).category, '文学');
  await set('');
  assert.equal((await (await api('catalog')).json()).books.find(b => b.id === id).category, '');
});
