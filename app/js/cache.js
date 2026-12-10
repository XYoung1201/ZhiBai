// 云端书籍的本机缓存：按 2 MB 分块用 Range 取回，每块落进 IndexedDB。
// · 取过的块不再联网，整本取齐后打开书完全离线；
// · 取书中断（断网、关页、点取消）后，下次只补缺的块，不从头再来；
// · 几块并行下载，单块失败带退避重试；
// · PDF 经 pdf.js 的 PDFDataRangeTransport 直接按需读块，翻到哪取到哪，空闲时在后台补齐整本。
// 缓存超出预算时，按最近使用时间淘汰别的书。
import { db } from './db.js';

export const BLOCK = 2 * 1024 * 1024;
const PARALLEL = 3;
const TRIES = 5;
const key = (id, i) => `${id}:${String(i).padStart(6, '0')}`;
const range = id => IDBKeyRange.bound(id + ':', id + ':￿');
const IDX = 'cacheIdx'; // kv：{ [id]: { size, t, done } }

async function store(mode) { return (await db.open()).transaction('blocks', mode).objectStore('blocks'); }
const req2p = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const abortErr = () => Object.assign(new Error('已取消'), { name: 'AbortError' });

let idx = null;
async function index() { return idx || (idx = (await db.get('kv', IDX)) || {}); }
const saveIdx = (() => { let t; return () => { clearTimeout(t); t = setTimeout(() => db.put('kv', IDX, idx), 400); }; })();

async function haveKeys(id) {
  try { return new Set((await req2p((await store('readonly')).getAllKeys(range(id)))).map(k => +k.slice(id.length + 1))); }
  catch { return new Set(); }
}
async function getBlock(id, i) { try { return await req2p((await store('readonly')).get(key(id, i))); } catch { return undefined; } }
async function putBlock(id, i, blob) { try { await req2p((await store('readwrite')).put(blob, key(id, i))); return true; } catch (e) { console.warn('cache put', e); return false; } }

async function fetchBlock(url, i, size, signal) {
  const start = i * BLOCK, end = Math.min(size, start + BLOCK) - 1;
  for (let n = 1; ; n++) {
    if (signal?.aborted) throw abortErr();
    try {
      const r = await fetch(url, { credentials: 'same-origin', headers: { Range: `bytes=${start}-${end}` }, signal });
      if (r.status === 401) throw Object.assign(new Error('需要书库钥匙'), { fatal: true });
      if (r.status === 404) throw Object.assign(new Error('书库里找不到这本书'), { fatal: true });
      if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429 && r.status !== 416) throw Object.assign(new Error('取书失败（' + r.status + '）'), { fatal: true });
      if (r.status !== 206 && !(r.status === 200 && start === 0)) throw new Error('取书失败（' + r.status + '）');
      const total = +(/\/(\d+)$/.exec(r.headers.get('content-range') || '')?.[1] || r.headers.get('content-length'));
      if (total && total !== size) throw Object.assign(new Error('文件已变动'), { size: total, fatal: true });
      let blob = await r.blob();
      if (r.status === 200) blob = blob.slice(start, end + 1);
      if (blob.size !== end - start + 1) throw new Error('数据不完整');
      return blob;
    } catch (e) {
      if (e.name === 'AbortError' || e.fatal || n >= TRIES) throw e;
      await new Promise((res, rej) => { const t = setTimeout(res, 600 * 2 ** (n - 1)); signal?.addEventListener('abort', () => { clearTimeout(t); rej(abortErr()); }, { once: true }); });
    }
  }
}

// 一本云端书的块源：同一块的并发请求合并为一次
class Source {
  constructor(id, url, size) { this.id = id; this.url = url; this.size = size; this.n = Math.ceil(size / BLOCK) || 1; this.inflight = new Map(); this.have = null; }
  async init() { this.have ||= await haveKeys(this.id); await touch(this.id, this.size, this.have.size >= this.n); return this; }
  get done() { return this.have.size >= this.n; }
  block(i, signal) {
    if (this.inflight.has(i)) return this.inflight.get(i);
    const p = (async () => {
      if (this.have.has(i)) { const b = await getBlock(this.id, i); if (b) return b; this.have.delete(i); }
      const b = await fetchBlock(this.url, i, this.size, signal);
      if (await putBlock(this.id, i, b)) { this.have.add(i); if (this.done) touch(this.id, this.size, true); }
      return b;
    })().finally(() => this.inflight.delete(i));
    this.inflight.set(i, p);
    return p;
  }
  // 取 [begin, end) 字节
  async read(begin, end, signal) {
    const a = Math.floor(begin / BLOCK), z = Math.floor((end - 1) / BLOCK);
    const parts = await Promise.all(Array.from({ length: z - a + 1 }, (_, k) => this.block(a + k, signal)));
    return new Uint8Array(await new Blob(parts).slice(begin - a * BLOCK, end - a * BLOCK).arrayBuffer());
  }
  // 把缺的块都取回；onProgress(已有字节占比)
  async fill(signal, onProgress, parallel = PARALLEL) {
    const missing = []; for (let i = 0; i < this.n; i++) if (!this.have.has(i)) missing.push(i);
    const report = () => onProgress?.(Math.min(1, this.have.size * BLOCK / this.size));
    report();
    let next = 0;
    const worker = async () => { while (next < missing.length) { if (signal?.aborted) throw abortErr(); await this.block(missing[next++], signal); report(); } };
    await Promise.all(Array.from({ length: Math.min(parallel, missing.length) }, worker));
  }
  async blob() {
    const parts = await req2p((await store('readonly')).getAll(range(this.id)));
    if (parts.length < this.n) return null;
    return new Blob(parts);
  }
}

async function touch(id, size, done) {
  const x = await index();
  const was = x[id];
  x[id] = { size, t: Date.now(), done: done || !!was?.done && was.size === size };
  saveIdx();
  if (done && !was?.done) evict(id);
}

const sources = new Map();
export async function source(book, url) {
  let s = sources.get(book.id);
  if (!s || s.size !== book.size) {
    const x = await index();
    if (x[book.id] && x[book.id].size !== book.size) await drop(book.id); // 服务器上的文件换了
    s = await new Source(book.id, url, book.size).init();
    sources.set(book.id, s);
  }
  if (url) s.url = url;
  return s;
}

// 整本取回（需要整本解析的格式：EPUB、MOBI、DOCX……）
export async function fetchBook(book, url, { onProgress, signal } = {}) {
  if (!book.size) return null; // 老书目没有大小：交给调用方直接下载
  try {
    const s = await source(book, url);
    if (!s.done) await s.fill(signal, onProgress);
    return await s.blob();
  } catch (e) {
    if (e.size && e.size !== book.size) { await drop(book.id); return fetchBook({ ...book, size: e.size }, url, { onProgress, signal }); }
    throw e;
  }
}

export async function cachedBlob(book) {
  const x = await index();
  if (!x[book.id]?.done || x[book.id].size !== book.size) return null;
  const s = await source(book, '');
  return s.done ? s.blob() : null;
}
export async function isCached(id) { return !!(await index())[id]?.done; }

// 后台补齐：同一时间只补一本，换书时让位给新书
let bg = null;
export function prefetch(s) {
  if (s.done || bg?.s === s) return;
  bg?.ctl.abort();
  const ctl = new AbortController();
  bg = { s, ctl };
  const go = () => s.fill(ctl.signal, null, 2).catch(() => {}).finally(() => { if (bg?.s === s) bg = null; });
  (window.requestIdleCallback || setTimeout)(go, { timeout: 3000 });
}

export async function drop(id) {
  try { await req2p((await store('readwrite')).delete(range(id))); } catch {}
  const x = await index(); delete x[id]; saveIdx();
  sources.delete(id);
}

// 缓存预算：可用空间的一半，最多 4 GB；超出时从最久没读的书开始删
async function evict(keep) {
  try {
    navigator.storage?.persist?.().catch(() => {});
    const est = await navigator.storage?.estimate?.();
    const budget = Math.min(4 * 1024 ** 3, (est?.quota || 2 * 1024 ** 3) * .5);
    const x = await index();
    let used = Object.values(x).reduce((a, e) => a + (e.size || 0), 0);
    for (const [id, e] of Object.entries(x).sort((a, b) => a[1].t - b[1].t)) {
      if (used <= budget) break;
      if (id === keep) continue;
      await drop(id); used -= e.size || 0;
    }
  } catch {}
}
