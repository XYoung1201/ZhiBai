// 云端书籍的本机缓存：按块用 Range 取回，每块落进 IndexedDB。
// · 取过的块不再联网，整本取齐后打开书完全离线；
// · 取书中断（断网、关页、点取消）后，下次只补缺的块，不从头再来；
// · 多块并行下载，单块失败带退避重试；边下边报告字节进度；
// · PDF 经 pdf.js 的 PDFDataRangeTransport 按需读块，翻到哪取到哪；空闲时在后台补齐整本，
//   但只要有前台读取（打开、翻页）在等，后台补齐就先让路，不和它抢带宽。
// 块大小 512 KB：服务器上行慢、经 CDN 每个请求要等 2–3 秒时，小块能让 PDF 首屏少等，
// 整本下载则靠多块并行把等待叠起来。旧版用 2 MB 块缓存的书照旧可读（块大小记在索引里）。
// EPUB、MOBI/AZW3、CBZ 也按需读：lazyFile() 把块源包成一个「看起来像 Blob」的对象交给解析器，
// 解析器读到哪个位置才取哪一块；连续往后读时顺带预读后面几块，后台补齐也从当前读到的地方往后补。
// 缓存超出预算时，按最近使用时间淘汰别的书。
import { db } from './db.js';

export const BLOCK = 512 * 1024;
const LEGACY_BLOCK = 2 * 1024 * 1024;
const PARALLEL = 6;
const BG_PARALLEL = 2;
const TRIES = 5;
const READAHEAD = 2; // 连续往后读时，预读后面几块
const MEM = 24;      // 内存里留最近用过的块，免得小块读取反复进 IndexedDB
const key = (id, i) => `${id}:${String(i).padStart(6, '0')}`;
const range = id => IDBKeyRange.bound(id + ':', id + ':￿');
const IDX = 'cacheIdx'; // kv：{ [id]: { size, bs, t, done } }

async function store(mode) { return (await db.open()).transaction('blocks', mode).objectStore('blocks'); }
const req2p = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const abortErr = () => Object.assign(new Error('已取消'), { name: 'AbortError' });
const sleep = (ms, signal) => new Promise((res, rej) => { const t = setTimeout(res, ms); signal?.addEventListener('abort', () => { clearTimeout(t); rej(abortErr()); }, { once: true }); });

let idx = null;
async function index() { return idx || (idx = (await db.get('kv', IDX)) || {}); }
const saveIdx = (() => { let t; return () => { clearTimeout(t); t = setTimeout(() => db.put('kv', IDX, idx), 400); }; })();

async function haveKeys(id) {
  try { return new Set((await req2p((await store('readonly')).getAllKeys(range(id)))).map(k => +k.slice(id.length + 1))); }
  catch { return new Set(); }
}
async function getBlock(id, i) { try { return await req2p((await store('readonly')).get(key(id, i))); } catch { return undefined; } }
async function putBlock(id, i, blob) { try { await req2p((await store('readwrite')).put(blob, key(id, i))); return true; } catch (e) { console.warn('cache put', e); return false; } }

// 前台读取计数：大于 0 时后台补齐暂停
let fg = 0;

async function fetchRange(url, start, end, size, signal, onBytes) {
  for (let n = 1; ; n++) {
    if (signal?.aborted) throw abortErr();
    let got = 0;
    try {
      const r = await fetch(url, { credentials: 'same-origin', headers: { Range: `bytes=${start}-${end}` }, signal });
      if (r.status === 401) throw Object.assign(new Error('需要书库钥匙'), { fatal: true });
      if (r.status === 404) throw Object.assign(new Error('书库里找不到这本书'), { fatal: true });
      if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429 && r.status !== 416) throw Object.assign(new Error('取书失败（' + r.status + '）'), { fatal: true });
      if (r.status !== 206 && !(r.status === 200 && start === 0)) throw new Error('取书失败（' + r.status + '）');
      const total = +(/\/(\d+)$/.exec(r.headers.get('content-range') || '')?.[1] || r.headers.get('content-length'));
      if (total && total !== size) throw Object.assign(new Error('文件已变动'), { size: total, fatal: true });
      // 边收边报进度
      const parts = [];
      if (r.body?.getReader) {
        const rd = r.body.getReader();
        for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; onBytes?.(value.length); }
      } else { const b = await r.arrayBuffer(); parts.push(b); got = b.byteLength; onBytes?.(got); }
      let blob = new Blob(parts);
      if (r.status === 200) blob = blob.slice(start, end + 1);
      if (blob.size !== end - start + 1) throw new Error('数据不完整');
      return blob;
    } catch (e) {
      if (got) onBytes?.(-got); // 这一块作废，进度退回
      if (e.name === 'AbortError' || e.fatal || n >= TRIES) throw e;
      await sleep(600 * 2 ** (n - 1), signal);
    }
  }
}

// 一本云端书的块源：同一块的并发请求合并为一次；记录已到手的字节数供进度显示
class Source {
  constructor(id, url, size, bs) {
    Object.assign(this, { id, url, size, bs, n: Math.ceil(size / bs) || 1, inflight: new Map(), have: null, partial: 0, listeners: new Set(), mem: new Map(), focus: 0, last: -2, waiters: [] });
  }
  async init() {
    this.have ||= await haveKeys(this.id);
    await touch(this.id, this.size, this.bs, this.have.size >= this.n);
    return this;
  }
  get done() { return this.have.size >= this.n; }
  #len(i) { return Math.min(this.size, (i + 1) * this.bs) - i * this.bs; }
  // 本机已有的字节（含正在下载中的部分）
  get bytes() { let s = this.partial; for (const i of this.have) s += this.#len(i); return Math.min(this.size, s); }
  onProgress(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  #emit(delta) { for (const fn of this.listeners) fn(this.bytes, this.size, delta); }
  // 整本取齐时兑现
  whenDone() { return this.done ? Promise.resolve() : new Promise(r => this.waiters.push(r)); }
  #remember(i, b) { this.mem.delete(i); this.mem.set(i, b); if (this.mem.size > MEM) this.mem.delete(this.mem.keys().next().value); return b; }
  block(i, signal) {
    if (this.mem.has(i)) return Promise.resolve(this.#remember(i, this.mem.get(i)));
    if (this.inflight.has(i)) return this.inflight.get(i);
    const p = (async () => {
      if (this.have.has(i)) { const b = await getBlock(this.id, i); if (b) return this.#remember(i, b); this.have.delete(i); }
      const start = i * this.bs, end = start + this.#len(i) - 1;
      let mine = 0;
      try {
        const b = await fetchRange(this.url, start, end, this.size, signal, d => { mine += d; this.partial += d; this.#emit(d); });
        this.partial -= mine; mine = 0;
        if (await putBlock(this.id, i, b)) {
          this.have.add(i);
          if (this.done) { touch(this.id, this.size, this.bs, true); for (const w of this.waiters.splice(0)) w(); }
        }
        this.#emit(0);
        return this.#remember(i, b);
      } finally { if (mine) { this.partial -= mine; this.#emit(-mine); } }
    })().finally(() => this.inflight.delete(i));
    this.inflight.set(i, p);
    return p;
  }
  // 取 [begin, end) 字节（前台）
  async read(begin, end, signal) {
    const a = Math.floor(begin / this.bs), z = Math.floor((end - 1) / this.bs);
    // 后台补齐从读到的地方往后补；读进下一块（MOBI 逐条读正文记录、zip 解压跨块）时预读后面几块
    this.focus = z + 1;
    const ahead = a === this.last + 1 || (a === this.last && z > a);
    this.last = z;
    fg++;
    try {
      const parts = await Promise.all(Array.from({ length: z - a + 1 }, (_, k) => this.block(a + k, signal)));
      // 要用的块先独占带宽，取到后再预读
      if (ahead) for (let i = z + 1; i <= z + READAHEAD && i < this.n; i++) if (!this.have.has(i)) this.block(i).catch(() => {});
      return new Uint8Array(await new Blob(parts).slice(begin - a * this.bs, end - a * this.bs).arrayBuffer());
    } finally { fg--; }
  }
  // 预热：PDF 打开时 pdf.js 先读文件尾（交叉引用表），再读开头的页面；两头同时开取，省一轮等待
  warm(signal) {
    if (this.done) return;
    for (const i of new Set([this.n - 1, 0, 1])) if (i < this.n) this.block(i, signal).catch(() => {});
  }
  // 把缺的块都取回。background：后台补齐，遇到前台读取就暂停
  // 后台补齐时从 focus（最近读到的位置）往后挑，补到书末再回头补前面
  async fill(signal, { parallel = PARALLEL, background = false } = {}) {
    const taken = new Set();
    const pick = () => {
      const from = background ? Math.min(this.focus, this.n - 1) : 0;
      for (let k = 0; k < this.n; k++) {
        const i = (from + k) % this.n;
        if (!this.have.has(i) && !taken.has(i) && (!background || !this.inflight.has(i))) { taken.add(i); return i; }
      }
      return -1;
    };
    if (!background) fg++;
    const worker = async () => {
      for (;;) {
        if (signal?.aborted) throw abortErr();
        while (background && fg > 0) await sleep(250, signal);
        const i = pick(); if (i < 0) return;
        await this.block(i, signal);
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(parallel, this.n) }, worker));
      if (!this.done) await Promise.all([...this.inflight.values()]).catch(() => {}); // 别处正在取的块
    }
    finally { if (!background) fg--; }
  }
  async blob() {
    const parts = await req2p((await store('readonly')).getAll(range(this.id)));
    if (parts.length < this.n) return null;
    return new Blob(parts);
  }
}

async function touch(id, size, bs, done) {
  const x = await index();
  const was = x[id];
  x[id] = { size, bs, t: Date.now(), done: done || (!!was?.done && was.size === size) };
  saveIdx();
  if (done && !was?.done) evict(id);
}

const sources = new Map();
export async function source(book, url) {
  let s = sources.get(book.id);
  if (!s || s.size !== book.size) {
    const x = await index();
    const e = x[book.id];
    if (e && e.size !== book.size) await drop(book.id); // 服务器上的文件换了
    // 旧版缓存（没记块大小）用的是 2 MB 块
    const bs = e && e.size === book.size ? (e.bs || LEGACY_BLOCK) : BLOCK;
    s = await new Source(book.id, url, book.size, bs).init();
    sources.set(book.id, s);
  }
  if (url) s.url = url;
  return s;
}

// 整本取回（需要整本解析的格式：EPUB、MOBI、DOCX……）。onProgress(已有字节, 总字节)
export async function fetchBook(book, url, { onProgress, signal } = {}) {
  if (!book.size) return null; // 老书目没有大小：交给调用方直接下载
  let off;
  try {
    const s = await source(book, url);
    if (!s.done) {
      if (bg?.s !== s) bg?.ctl.abort(); // 别的书的后台补齐先停下，带宽全给这本
      off = onProgress && s.onProgress(b => onProgress(b, s.size));
      onProgress?.(s.bytes, s.size);
      await s.fill(signal);
    }
    return await s.blob();
  } catch (e) {
    if (e.size && e.size !== book.size) { await drop(book.id); return fetchBook({ ...book, size: e.size }, url, { onProgress, signal }); }
    throw e;
  } finally { off?.(); }
}

// 「像 Blob 的」按需文件：解析器（zip.js、foliate 的 MOBI）只用 size / slice() / arrayBuffer()，
// 读到哪一段才去取那几块。整段读取（FB2 等）走并行补齐。
export function lazyFile(src, name = '', start = 0, end = src.size) {
  const size = Math.max(0, end - start);
  const norm = (x, d) => x == null ? d : x < 0 ? Math.max(0, size + x) : Math.min(size, x);
  return {
    lazy: true, name, type: '', size,
    slice(a, b) { a = norm(a, 0); b = norm(b, size); return lazyFile(src, name, start + a, start + Math.max(a, b)); },
    async arrayBuffer() {
      if (!size) return new ArrayBuffer(0);
      if (size > src.bs * 4 && !src.done) await src.fill();
      return (await src.read(start, end)).buffer;
    },
    async text() { return new TextDecoder().decode(await this.arrayBuffer()); },
  };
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
  const go = () => s.fill(ctl.signal, { parallel: BG_PARALLEL, background: true }).catch(() => {}).finally(() => { if (bg?.s === s) bg = null; });
  setTimeout(go, 1500); // 先让首屏要用的块取完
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
