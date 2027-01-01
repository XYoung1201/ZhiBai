// app/js/polyfill.js：把新接口删掉再补上，行为与原生一致；pdf.js worker 里也要加载它
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const Iter = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
const gone = [
  [Object, 'groupBy'], [Map, 'groupBy'], [Promise, 'withResolvers'], [Promise, 'try'], [URL, 'parse'], [URL, 'canParse'], [AbortSignal, 'any'],
  [Response.prototype, 'bytes'], [Blob.prototype, 'bytes'], [Array.prototype, 'findLast'], [ReadableStream.prototype, 'values'], [ReadableStream.prototype, Symbol.asyncIterator],
  ...['map', 'filter', 'flatMap', 'take', 'drop', 'toArray', 'forEach', 'some', 'every', 'find', 'reduce'].map(k => [Iter, k]),
];
for (const [o, k] of gone) delete o[k];
for (const [o, k] of gone) assert.equal(o[k], undefined, String(k));
await import('../app/js/polyfill.js');

test('缺的接口都补上了，且不可枚举', () => {
  for (const [o, k] of gone) { assert.equal(typeof o[k], 'function', String(k)); assert.ok(!Object.getOwnPropertyDescriptor(o, k).enumerable, String(k)); }
});
test('groupBy、withResolvers、Promise.try、URL.parse', async () => {
  assert.deepEqual({ ...Object.groupBy([1, 2, 3], x => x % 2 ? 'a' : 'b') }, { a: [1, 3], b: [2] });
  assert.deepEqual([...Map.groupBy([1, 2, 3], x => x % 2)], [[1, [1, 3]], [0, [2]]]);
  const { promise, resolve } = Promise.withResolvers(); resolve(7); assert.equal(await promise, 7);
  assert.equal(await Promise.try((a, b) => a + b, 1, 2), 3);
  await assert.rejects(Promise.try(() => { throw new Error('x'); }), /x/);
  assert.equal(URL.parse('不是地址'), null);
  assert.equal(URL.parse('a', 'https://x.cn/').href, 'https://x.cn/a');
});
test('迭代器方法', () => {
  const m = new Map([['a', 1], ['b', 2], ['c', 3]]);
  assert.ok(m.values().some(x => x === 2)); assert.ok(!m.values().every(x => x < 3));
  assert.equal(m.keys().find(k => k > 'a'), 'b');
  assert.deepEqual(m.values().filter(x => x > 1).map(x => x * 2).toArray(), [4, 6]);
  assert.deepEqual([...m.values().take(2)], [1, 2]); assert.deepEqual([...m.values().drop(2)], [3]);
  assert.equal(m.values().reduce((a, b) => a + b), 6);
});
test('for await 读 ReadableStream：读完、中途退出、出错', async () => {
  const make = (n, fail) => { let i = 0; const s = { cancelled: false }; s.stream = new ReadableStream({ pull(c) { if (i < n) c.enqueue(i++); else if (fail) c.error(new Error('断了')); else c.close(); }, cancel() { s.cancelled = true; } }); return s; };
  const got = []; for await (const x of make(3).stream) got.push(x);
  assert.deepEqual(got, [0, 1, 2]);
  const s = make(9); for await (const x of s.stream) if (x === 1) break;
  assert.ok(s.cancelled); assert.ok(!s.stream.locked);
  await assert.rejects((async () => { for await (const x of make(1, true).stream); })(), /断了/);
});
test('AbortSignal.any', () => {
  const a = new AbortController(), b = new AbortController(), s = AbortSignal.any([a.signal, b.signal]);
  assert.ok(!s.aborted); b.abort('停'); assert.ok(s.aborted); assert.equal(s.reason, '停');
});
test('主页面最先加载 polyfill，pdf.js 的 worker 也加载', () => {
  const read = p => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.match(/^import .*$/m.exec(read('../app/js/main.js'))[0], /polyfill\.js/);
  assert.ok(read('../app/vendor/pdfjs/pdf.worker.min.mjs').startsWith('import"../../js/polyfill.js";'), '升级 pdf.js 后要重跑 node tools/patch-pdfjs.mjs');
});
