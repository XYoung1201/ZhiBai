// 应用状态：设置、书目（云端 + 本机）、阅读状态与多端同步
import { db } from './db.js';
import { Emitter, debounce, dayKey, contentId, uid } from './util.js';

export const DEFAULTS = {
  theme: 'auto',        // auto | paper | rice | jade | ink | system
  font: 'serif',        // serif | kai | sans
  fontSize: 19,
  lineHeight: 1.8,
  paraSpace: .5,
  indent: true,
  justify: true,
  margin: 1,            // 0 窄 1 适中 2 宽
  mode: 'auto',         // auto | paged | scroll：auto 按设备、浏览器与窗口大小自动选
  turn: 'curl',         // 左右翻页的动画：curl | cover | slide | fade | none
  fontAuto: true,       // 字号随设备与窗口自动
  autoSpeed: 2,         // 自动翻页速度 1 慢 2 中 3 快
  ttsRate: 1,           // 听书语速
  spread: 'auto',       // auto | single | double
  pdfTint: true,
  pdfCrop: 'auto',     // auto：手机上自动裁白边
  pdfInk: 0,           // 扫描页字迹加深 0 / 1 / 2
  dim: 0,
  keepAwake: true,
  calm: false,
  sort: 'recent',
  view: 'grid',
};

const CHUNK = 8 * 1024 * 1024;
const CHUNKED_OVER = 16 * 1024 * 1024; // 超过 16 MB 分片上传：断线、刷新页面后都能从断点续传
const uid32 = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + b.toString(16).padStart(2, '0')).join('');

const api = {
  async req(path, opts = {}) {
    const r = await fetch('api/' + path, { credentials: 'same-origin', ...opts });
    if (!r.ok) throw Object.assign(new Error((await r.json().catch(() => ({}))).error || r.statusText), { status: r.status });
    return r.json();
  },
  session: () => api.req('session').catch(() => ({ authed: false, offline: true })),
  login: key => api.req('login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) }),
  logout: () => api.req('logout', { method: 'POST' }),
  catalog: () => api.req('catalog'),
  state: () => api.req('state'),
  push: body => api.req('state', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: JSON.stringify(body).length < 60000 }),
  setMeta: (id, patch) => api.req('meta/' + id, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }),
  remove: id => api.req('book/' + id, { method: 'DELETE' }),
  postCover: (id, blob) => fetch('api/cover/' + id, { method: 'POST', body: blob }).catch(() => {}),
  fileUrl: id => {
    const url = new URL('api/file/' + id, location.href);
    const book = store.books.get(id);
    // 仅为保留书目编号并启用版本标记的长文区分正文缓存。
    if (book?.versionedFile === true && book.format === 'html' && book.md5) url.searchParams.set('v', book.md5);
    return url.href;
  },
  coverUrl: (id, v) => 'api/cover/' + id + (v ? '?v=' + v : ''), // v 随封面文件变化，换封面后不吃浏览器旧缓存
  exists: md5 => api.req('exists?md5=' + md5), // 书库里是否已有这份文件（按整个文件的 MD5）
  // 断线、服务器出错或传输中损坏（MD5 对不上，409）时自动重传一次；服务器按 MD5 去重，重传不会多出一份
  async upload(file, onProgress, md5, tries = 2) {
    // 大文件走分片：Cloudflare 单个请求不能超过 100 MB
    if (file.size > CHUNKED_OVER) return api.uploadChunked(file, onProgress, md5);
    for (let i = 1; ; i++) {
      try { return await api.uploadOnce(file, onProgress, md5); }
      catch (e) { if (i >= tries || (e.status && e.status < 500 && e.status !== 409)) throw e; await new Promise(r => setTimeout(r, 1500)); }
    }
  },
  // 分片上传：每片 8 MB 依次追加，单片失败最多重试 6 次；服务器回报的已收字节数就是续传位置。
  // 上传编号由文件 MD5 决定：同一份文件中断后再传（哪怕刷新了页面），服务器上已收的部分直接接着用。
  async uploadChunked(file, onProgress, md5, again = true) {
    const id = md5 ? md5.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') : (crypto.randomUUID?.() || uid32());
    let offset = 0, fails = 0;
    // 先问一下服务器已经收到多少（offset 不符时服务器回 409 和已收字节数）
    try { const r = await fetch(`api/chunk/${id}?offset=-1`, { method: 'PUT', credentials: 'same-origin', body: '' }); const j = await r.json().catch(() => ({})); if (Number.isFinite(j.size) && j.size <= file.size) offset = j.size; } catch {}
    if (offset) onProgress?.(offset / file.size);
    while (offset < file.size) {
      const end = Math.min(file.size, offset + CHUNK);
      try {
        const r = await fetch(`api/chunk/${id}?offset=${offset}`, { method: 'PUT', credentials: 'same-origin', body: file.slice(offset, end) });
        const j = await r.json().catch(() => ({}));
        if (r.status === 409 && Number.isFinite(j.size)) { offset = j.size; continue; }
        if (!r.ok) throw Object.assign(new Error(j.error || `服务器返回 ${r.status}`), { status: r.status });
        offset = j.size ?? end; fails = 0;
        onProgress?.(offset / file.size);
      } catch (e) {
        // 网络问题不删服务器上的半成品，下次可以接着传
        if (e.status && e.status < 500) { fetch(`api/chunk/${id}`, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {}); throw e; }
        if (++fails > 6) throw e;
        await new Promise(r => setTimeout(r, Math.min(15000, 1000 * 2 ** (fails - 1))));
      }
    }
    try {
      return await api.req(`chunk/${id}?name=${encodeURIComponent(file.name)}&size=${file.size}` + (md5 ? '&md5=' + md5 : ''), { method: 'POST' });
    } catch (e) {
      // 合并后 MD5 对不上（服务器已删掉半成品）：从头重传一次
      if (e.status === 409 && again) return api.uploadChunked(file, onProgress, md5, false);
      throw e;
    }
  },
  uploadOnce(file, onProgress, md5) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('PUT', 'api/upload?name=' + encodeURIComponent(file.name) + (md5 ? '&md5=' + md5 : ''));
      x.upload.onprogress = e => e.lengthComputable && onProgress?.(e.loaded / e.total);
      x.onload = () => {
        let j = {}; try { j = JSON.parse(x.responseText); } catch {}
        if (x.status >= 200 && x.status < 300 && j.ok) resolve(j);
        else reject(Object.assign(new Error(j.error || `服务器返回 ${x.status}`), { status: x.status }));
      };
      x.onerror = () => reject(new Error('网络中断'));
      x.send(file);
    });
  },
};
export { api };

// 旧版把「上下滑动」存成 turn: 'scroll'，也没有自动排版：迁移为 mode
function migrate(s) {
  if (s.turn === 'scroll') { s.turn = 'curl'; if (!s.mode || s.mode === 'auto') s.mode = 'auto'; }
  if (!['auto', 'paged', 'scroll'].includes(s.mode)) s.mode = 'auto';
  return s;
}

class Store extends Emitter {
  settings = { ...DEFAULTS };
  books = new Map();      // id -> book
  states = new Map();     // id -> { progress, marks, notes, stats }
  categories = [];
  order = { keys: [], t: 0 }; // 书架的自定义顺序（书 id 或 's:丛书名'），随云端同步
  authed = false;
  offline = false;
  device = localStorage.getItem('zb-device') || (() => { const d = uid(); localStorage.setItem('zb-device', d); return d; })();
  #covers = new Set();    // 本机存有封面的书 id
  #dirty = new Set();
  #settingsDirty = false;
  #orderDirty = false;

  async init() {
    const saved = await db.get('kv', 'settings');
    if (saved) this.settings = migrate({ ...DEFAULTS, ...saved });
    for (const [id, st] of await db.entries('state')) this.states.set(id, st);
    const order = await db.get('kv', 'order');
    if (order?.keys) this.order = order;
    this.#covers = new Set(await db.keys('covers'));
    for (const [id, b] of await db.entries('books')) this.books.set(id, { ...b, id, local: true, localCover: this.#covers.has(id) });
    const cached = await db.get('kv', 'catalog');
    if (cached) this.#applyCatalog(cached, false);
    // 先按上次的登录状态出书架，再在后台确认：经 CDN 一次往返要两三秒，不让它挡住启动
    this.authed = localStorage.getItem('zb-authed') === '1';
    if (this.authed) this.refresh();
    api.session().then(s => {
      const was = this.authed;
      this.authed = !!s.authed; this.offline = !!s.offline;
      if (!s.offline) localStorage.setItem('zb-authed', s.authed ? '1' : '0');
      if (s.offline) { this.authed = was; this.emit('offline'); return; }
      if (this.authed !== was) { if (this.authed) this.refresh(); this.emit('auth'); }
    });
    addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') this.sync.flush(); else if (this.authed) this.pull(); });
    addEventListener('online', () => this.authed && this.sync());
  }

  async refresh() {
    try {
      const pulling = this.pull(); // 书目和阅读状态同时取，不排队
      const cat = await api.catalog();
      await db.put('kv', 'catalog', cat);
      this.#applyCatalog(cat, true);
      await pulling;
    } catch (e) { if (e.status === 401) { this.authed = false; localStorage.setItem('zb-authed', '0'); this.emit('auth'); } }
  }

  #applyCatalog(cat, emit) {
    for (const [id, b] of this.books) if (!b.local) this.books.delete(id);
    for (const b of cat.books || []) {
      const local = this.books.get(b.id);
      this.books.set(b.id, { ...b, cloud: true, local: !!local?.local, localCover: this.#covers.has(b.id) });
    }
    this.categories = cat.categories || [];
    if (emit) this.emit('books');
  }

  async pull() {
    try {
      const remote = await api.state();
      let changed = false;
      for (const [id, r] of Object.entries(remote.books || {})) {
        const l = this.states.get(id) || {};
        const merged = { ...l };
        for (const k of ['progress', 'marks', 'notes', 'meta']) if (r[k] && (!l[k] || (r[k].t || 0) > (l[k].t || 0))) { merged[k] = r[k]; changed = true; }
        if (r.stats) { merged.stats = { ...(l.stats || {}) }; for (const [dev, days] of Object.entries(r.stats)) { if (dev === this.device) continue; merged.stats[dev] = days; } }
        this.states.set(id, merged); db.put('state', id, merged);
      }
      if (remote.settings && (remote.settings.t || 0) > (this.settings.t || 0)) {
        this.settings = migrate({ ...DEFAULTS, ...remote.settings }); db.put('kv', 'settings', this.settings); this.emit('settings', this.settings, true);
      }
      if (remote.order?.keys && (remote.order.t || 0) > (this.order.t || 0)) {
        this.order = remote.order; db.put('kv', 'order', this.order); this.emit('order');
      } else if ((this.order.t || 0) > (remote.order?.t || 0)) { this.#orderDirty = true; this.sync(); } // 本机排过而云端还没有（如离线时排的）
      if (changed) this.emit('states');
    } catch {}
  }

  sync = debounce(async () => {
    if (!this.authed || (!this.#dirty.size && !this.#settingsDirty && !this.#orderDirty)) return;
    const body = { books: {} };
    for (const id of this.#dirty) {
      const st = this.states.get(id); if (!st) continue;
      body.books[id] = { ...st, stats: st.stats?.[this.device] ? { [this.device]: st.stats[this.device] } : undefined };
    }
    if (this.#settingsDirty) body.settings = this.settings;
    const sendOrder = this.#orderDirty;
    if (sendOrder) body.order = this.order;
    const ids = [...this.#dirty]; this.#dirty.clear(); this.#settingsDirty = false; this.#orderDirty = false;
    try { await api.push(body); } catch { ids.forEach(i => this.#dirty.add(i)); if (sendOrder) this.#orderDirty = true; }
  }, 2500);

  // ---- 设置 ----
  set(patch) {
    Object.assign(this.settings, patch, { t: Date.now() });
    db.put('kv', 'settings', this.settings);
    this.#settingsDirty = true; this.sync();
    this.emit('settings', this.settings, false, patch);
  }

  // ---- 书架顺序 ----
  setOrder(keys) {
    this.order = { keys, t: Date.now() };
    db.put('kv', 'order', this.order);
    this.#orderDirty = true; this.sync();
  }

  // ---- 阅读状态 ----
  state(id) { return this.states.get(id) || {}; }
  #save(id, st) { this.states.set(id, st); db.put('state', id, st); this.#dirty.add(id); this.sync(); }
  setProgress(id, progress) {
    const st = { ...this.state(id), progress: { ...progress, t: Date.now() } };
    this.#save(id, st); this.emit('progress', id);
  }
  setMarks(id, items) { this.#save(id, { ...this.state(id), marks: { items, t: Date.now() } }); this.emit('marks', id); }
  // 每本书自己的偏好（如 PDF 是否重排），随书同步
  pref(id) { return this.state(id).meta || {}; }
  setPref(id, patch) { this.#save(id, { ...this.state(id), meta: { ...this.pref(id), ...patch, t: Date.now() } }); }
  setNotes(id, items) { this.#save(id, { ...this.state(id), notes: { items, t: Date.now() } }); this.emit('notes', id); }
  addReading(id, sec) {
    if (sec <= 0) return;
    const st = { ...this.state(id) };
    st.stats = { ...(st.stats || {}) };
    const mine = st.stats[this.device] = { ...(st.stats[this.device] || {}) };
    const k = dayKey(); mine[k] = (mine[k] || 0) + sec;
    this.#save(id, st);
  }
  readingTime(id) {
    let s = 0; for (const days of Object.values(this.state(id).stats || {})) for (const v of Object.values(days)) s += v; return s;
  }
  todayTime() {
    const k = dayKey(); let s = 0;
    for (const st of this.states.values()) for (const days of Object.values(st.stats || {})) s += days[k] || 0;
    return s;
  }

  // ---- 本机书籍 ----
  async addLocal(file, meta) {
    const id = await contentId(file);
    if (this.books.has(id)) return { id, existed: true };
    const book = { id, title: meta.title, author: meta.author || '', format: meta.format, size: file.size, added: Date.now(), category: meta.category || '', summary: meta.summary || undefined, local: true, name: file.name };
    await db.put('files', id, file);
    await db.put('books', id, book);
    this.books.set(id, book);
    this.emit('books');
    return { id, existed: false };
  }
  async removeLocal(id) {
    await db.del('files', id); await db.del('books', id); await db.del('covers', id); this.#covers.delete(id);
    const b = this.books.get(id);
    if (b?.cloud) this.books.set(id, { ...b, local: false, localCover: false }); else this.books.delete(id);
    this.emit('books');
  }
  async updateMeta(id, patch) {
    const b = this.books.get(id); if (!b) return;
    Object.assign(b, patch);
    if (b.local && !b.cloud) await db.put('books', id, { ...b });
    if (b.cloud && this.authed) await api.setMeta(id, patch).catch(() => {});
    this.emit('books');
  }
  async localFile(id) { return db.get('files', id); }
  async coverBlob(id) { return db.get('covers', id); }
  async saveCover(id, blob) {
    await db.put('covers', id, blob); this.#covers.add(id);
    const b = this.books.get(id); if (b) b.localCover = true;
    if (b?.cloud && !b.cover && this.authed) api.postCover(id, blob);
  }
}

export const store = new Store();
