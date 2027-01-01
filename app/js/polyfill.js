// 旧一点的浏览器（尤其手机系统自带的）缺的接口，在这里补上；已有的一概不动。
// 用到它们的是自带的解析库：EPUB 要 Object.groupBy / Map.groupBy，pdf.js 要 Promise.withResolvers、
// 迭代器方法、ReadableStream 的 for await……缺了就报「undefined is not a function」，书打不开；
// PDF 的文字层、搜索和「重排」则是悄悄取不到字。
// 主页面（main.js 第一行）与 pdf.js 的 worker（tools/patch-pdfjs.mjs 加在文件头）各加载一次，所以不能碰 window / document。
const def = (o, k, value) => { if (o && typeof o[k] !== 'function') Object.defineProperty(o, k, { value, writable: true, configurable: true }); };

def(Object, 'groupBy', function groupBy(items, fn) {
  const out = Object.create(null); let i = 0;
  for (const x of items) { const k = fn(x, i++); (out[k] ||= []).push(x); }
  return out;
});
def(Map, 'groupBy', function groupBy(items, fn) {
  const out = new Map(); let i = 0;
  for (const x of items) { const k = fn(x, i++), a = out.get(k); if (a) a.push(x); else out.set(k, [x]); }
  return out;
});
def(Promise, 'withResolvers', function withResolvers() {
  let resolve, reject;
  const promise = new this((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
});
def(Promise, 'try', function (fn, ...args) { return new this(resolve => resolve(fn(...args))); });
def(URL, 'parse', function parse(url, base) { try { return new URL(url, base); } catch { return null; } });
def(URL, 'canParse', function canParse(url, base) { return URL.parse(url, base) !== null; });
if (typeof AbortSignal !== 'undefined') def(AbortSignal, 'any', function any(signals) {
  const ctl = new AbortController(), list = [...signals];
  const stop = e => { for (const s of list) s.removeEventListener('abort', stop); ctl.abort(e.target.reason); };
  const done = list.find(s => s.aborted);
  if (done) ctl.abort(done.reason); else for (const s of list) s.addEventListener('abort', stop);
  return ctl.signal;
});
for (const C of [globalThis.Response, globalThis.Blob]) if (C) def(C.prototype, 'bytes', async function bytes() { return new Uint8Array(await this.arrayBuffer()); });
for (const C of [Array, Object.getPrototypeOf(Uint8Array)]) {
  def(C.prototype, 'findLast', function findLast(fn, self) { for (let i = this.length - 1; i >= 0; i--) if (fn.call(self, this[i], i, this)) return this[i]; });
  def(C.prototype, 'findLastIndex', function findLastIndex(fn, self) { for (let i = this.length - 1; i >= 0; i--) if (fn.call(self, this[i], i, this)) return i; return -1; });
}

// for await (const chunk of stream)
if (typeof ReadableStream !== 'undefined') {
  const P = ReadableStream.prototype;
  def(P, 'values', function values({ preventCancel = false } = {}) {
    const reader = this.getReader();
    return {
      async next() {
        try { const r = await reader.read(); if (r.done) reader.releaseLock(); return r; }
        catch (e) { reader.releaseLock(); throw e; }
      },
      async return(value) { const p = preventCancel ? null : reader.cancel(value); reader.releaseLock(); await p; return { done: true, value }; },
      [Symbol.asyncIterator]() { return this; },
    };
  });
  def(P, Symbol.asyncIterator, P.values);
}

// 迭代器方法：map.values().some(…) 这类
const Iter = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
const lazy = { // 返回新迭代器的
  * map(it, fn) { let i = 0; for (const x of it) yield fn(x, i++); },
  * filter(it, fn) { let i = 0; for (const x of it) if (fn(x, i++)) yield x; },
  * flatMap(it, fn) { let i = 0; for (const x of it) yield* fn(x, i++); },
  * take(it, n) { if (n > 0) for (const x of it) { yield x; if (--n <= 0) return; } },
  * drop(it, n) { for (const x of it) if (n > 0) n--; else yield x; },
};
for (const [k, gen] of Object.entries(lazy)) def(Iter, k, function (arg) { return gen(this, arg); });
def(Iter, 'toArray', function toArray() { return [...this]; });
def(Iter, 'forEach', function forEach(fn) { let i = 0; for (const x of this) fn(x, i++); });
def(Iter, 'some', function some(fn) { let i = 0; for (const x of this) if (fn(x, i++)) return true; return false; });
def(Iter, 'every', function every(fn) { let i = 0; for (const x of this) if (!fn(x, i++)) return false; return true; });
def(Iter, 'find', function find(fn) { let i = 0; for (const x of this) if (fn(x, i++)) return x; });
def(Iter, 'reduce', function reduce(fn, ...init) {
  let acc = init[0], has = init.length > 0, i = 0;
  for (const x of this) { acc = has ? fn(acc, x, i) : x; has = true; i++; }
  if (!has) throw new TypeError('Reduce of empty iterator with no initial value');
  return acc;
});
