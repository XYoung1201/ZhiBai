// HTML 长文：按网页自己的元素、样式和脚本原样展示，同时接上阅读器的进度、目录、搜索、书签与划线。
// 页面放在沙箱 iframe 里（不给 allow-same-origin）：里面的脚本能画图、能交互，但碰不到书库的登录状态和本机数据。
// 两边只用 postMessage 说话：页面里注入一小段 pageAgent，负责量位置、列标题、找文字、画划线。
// 位置：{ web: true, s: 0, y, h, hf, hn }。y 是整页滚动比例；h / hf 是「第几个标题之后、到下一个标题之间的比例」，
// 换了屏幕宽度后按标题恢复，比单看比例准。
// 不依赖 util.js（它一加载就要用到 window），好让纯函数能在 Node 里测试。
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------- 纯函数（可在 Node 里测试） ----------
// 完整的网页（自带样式、脚本、图形）原样展示；只有文字标签的片段走流式排版
export function isRichPage(html) {
  return /<style[\s>]|<link\b[^>]*\bstylesheet\b|<(?:canvas|svg|video|audio|iframe)[\s>]/i.test(html)
    || /<script\b(?![^>]*\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|text\/template))[^>]*>/i.test(html);
}
// 注入的脚本要先于页面自己的脚本，又不能挡在 doctype 前面（否则进怪异模式）
export function injectHead(html, inject) {
  const rest = html.replace(/^\uFEFF/, '');
  const lead = /^(?:\s|<!--[\s\S]*?-->|<\?xml[\s\S]*?\?>|<!doctype[^>]*>)*/i.exec(rest)[0];
  const tail = rest.slice(lead.length);
  const open = /^(?:<html\b[^>]*>)?(?:\s|<!--[\s\S]*?-->)*(?:<head\b[^>]*>)?/i.exec(tail)[0];
  const doctype = /<!doctype/i.test(lead) ? '' : '<!doctype html>';
  return doctype + lead.replace(/<\?xml[\s\S]*?\?>/i, '') + open + inject + tail.slice(open.length);
}
const unent = s => s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos|nbsp));/gi, (m, d, x, n) => {
  if (n) return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[n.toLowerCase()];
  try { return String.fromCodePoint(d ? +d : parseInt(x, 16)); } catch { return ''; }
});
const clean = s => unent(String(s || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
// 书名、作者、简介：<title>（没有则第一个 h1）、<meta name="author">、<meta name="description">
export function htmlMeta(html) {
  const src = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|svg)\b[\s\S]*?<\/\1\s*>/gi, '');
  const meta = name => {
    for (const [tag] of src.matchAll(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
      if (!new RegExp(`\\b(?:name|property)\\s*=\\s*["']?${name}["'\\s/>]`, 'i').test(tag)) continue;
      const m = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag); if (m) return clean(m[1] ?? m[2]);
    }
    return '';
  };
  const title = clean(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(src)?.[1]) || clean(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(src)?.[1]);
  return { title: title.slice(0, 200), author: meta('author').slice(0, 200), summary: meta('description').slice(0, 600) };
}

// ---------- 注入页面的脚本（以源码形式放进 iframe，不能引用本模块里的东西） ----------
export function storageStub() {
  // 沙箱里读 localStorage / cookie 会抛错，很多页面脚本因此整段停掉：给一份只在本次打开期间有效的替身
  const mem = () => { const m = new Map(); return { getItem: k => m.has(String(k)) ? m.get(String(k)) : null, setItem: (k, v) => { m.set(String(k), String(v)); }, removeItem: k => { m.delete(String(k)); }, clear: () => m.clear(), key: i => [...m.keys()][i] ?? null, get length() { return m.size; } }; };
  for (const k of ['localStorage', 'sessionStorage']) try { Object.defineProperty(window, k, { value: mem(), configurable: true }); } catch {}
  try { Object.defineProperty(document, 'cookie', { get: () => '', set() {}, configurable: true }); } catch {}
}
function pageAgent() {
  const post = (type, data) => parent.postMessage({ zb: type, ...data }, '*');
  // 页面改地址不该在阅读器的「后退」里留下一步
  for (const k of ['pushState', 'replaceState']) try { history[k] = () => {}; } catch {}

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  let box = null, heads = [], restore = null, touched = false, notes = [], ranges = new Map(), ix = null;

  // 滚动的可能是整页，也可能是页面里占大半屏的一个容器
  const root = () => document.scrollingElement || document.documentElement;
  function findBox() {
    if (root().scrollHeight > innerHeight + 40) { box = null; return; }
    let best = null, area = innerWidth * innerHeight * .4;
    for (const el of document.body?.querySelectorAll('*') || []) {
      if (el.scrollHeight < el.clientHeight + 40 || el.clientWidth * el.clientHeight < area) continue;
      if (/auto|scroll/.test(getComputedStyle(el).overflowY)) { best = el; area = el.clientWidth * el.clientHeight; }
    }
    box = best;
  }
  const sc = () => box?.isConnected ? box : root();
  const max = () => Math.max(0, sc().scrollHeight - sc().clientHeight);
  const topOf = el => el.getBoundingClientRect().top - (box ? box.getBoundingClientRect().top : 0) + sc().scrollTop;
  const scrollTo = (top, smooth) => sc().scrollTo({ top: clamp(top, 0, max()), behavior: smooth ? 'smooth' : 'instant' });
  const shown = el => el.getClientRects().length > 0;

  function listHeads() {
    const all = [...document.querySelectorAll('h1,h2,h3')].filter(e => shown(e) && e.textContent.trim());
    const same = all.length === heads.length && all.every((e, i) => e === heads[i]);
    heads = all;
    if (same) return;
    const m = max() || 1;
    post('toc', { toc: heads.map(e => ({ label: e.textContent.replace(/\s+/g, ' ').trim().slice(0, 80), level: +e.tagName[1], y: clamp((topOf(e) - 16) / m, 0, 1) })) });
  }
  function where() {
    const top = sc().scrollTop, m = max();
    const tops = heads.map(topOf);
    let i = -1; while (i + 1 < tops.length && tops[i + 1] <= top + 72) i++;
    const a = i < 0 ? 0 : tops[i], b = i + 1 < tops.length ? tops[i + 1] : sc().scrollHeight;
    return { y: m > 1 ? clamp(top / m, 0, 1) : 1, h: i, hf: b > a ? clamp((top - a) / (b - a), -1, 1) : 0, hn: heads.length, top, max: m, view: sc().clientHeight };
  }
  let posT = 0;
  const report = () => { if (!posT) posT = setTimeout(() => { posT = 0; post('pos', where()); }, 80); };
  function applyRestore() {
    if (!restore || touched) return;
    const r = restore, m = max();
    if (r.hn && r.hn === heads.length && r.h != null && r.y > 0 && r.y < 1) {
      const a = r.h < 0 ? 0 : topOf(heads[r.h]), b = r.h + 1 < heads.length ? topOf(heads[r.h + 1]) : sc().scrollHeight;
      scrollTo(a + (b - a) * (r.hf || 0));
    } else scrollTo((r.y || 0) * m);
  }

  // ---- 文字索引：去掉空白后的全文 + 每个字所在的节点；划线、搜索都按它定位 ----
  function index() {
    if (ix) return ix;
    const nodes = [], starts = []; let raw = '';
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: n => /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TEXTAREA|TITLE)$/i.test(n.parentElement?.tagName || '') ? 2 : 1 });
    for (let n; (n = w.nextNode());) { nodes.push(n); starts.push(raw.length); raw += n.data; }
    return ix = { nodes, starts, raw };
  }
  function squeeze(t) { // 去空白，并记下每个字原来的位置
    if (t.sq) return t;
    const at = []; let sq = '';
    for (let i = 0; i < t.raw.length; i++) if (!/\s/.test(t.raw[i])) { sq += t.raw[i]; at.push(i); }
    t.sq = sq; t.at = at; return t;
  }
  const nodeAt = o => { const { starts } = index(); let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= o) lo = m; else hi = m - 1; } return lo; };
  function rangeOf(a, b) {
    const { nodes, starts } = index(); if (!nodes.length || b <= a) return null;
    const i = nodeAt(a), j = nodeAt(b - 1), r = document.createRange();
    try { r.setStart(nodes[i], Math.min(nodes[i].length, a - starts[i])); r.setEnd(nodes[j], Math.min(nodes[j].length, b - starts[j])); } catch { return null; }
    return r;
  }
  function offsetOf(node, local) {
    const { nodes, starts, raw } = index();
    if (node.nodeType === 3) { const i = nodes.indexOf(node); return i < 0 ? -1 : starts[i] + local; }
    const ref = node.childNodes[local];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (ref ? ref === n || ref.contains(n) || ref.compareDocumentPosition(n) & 4 : !node.contains(n) && node.compareDocumentPosition(n) & 4) return starts[i];
    }
    return raw.length;
  }
  // 划线按「原文 + 大致位置」找回：页面内容变过、或是在重排视图里划的，也能对上
  function locate(text, hint) {
    const t = squeeze(index()), q = String(text || '').replace(/\s+/g, ''); if (!q) return null;
    let best = -1, dist = Infinity;
    for (let i = t.sq.indexOf(q); i >= 0; i = t.sq.indexOf(q, i + 1)) { const d = hint == null ? 0 : Math.abs(t.at[i] - hint); if (d < dist) { best = i; dist = d; } if (hint == null) break; }
    return best < 0 ? null : [t.at[best], t.at[best + q.length - 1] + 1];
  }
  const canPaint = typeof Highlight === 'function' && !!window.CSS?.highlights;
  function paint() {
    ranges = new Map();
    for (const n of notes) { const at = locate(n.text, n.a); const r = at && rangeOf(at[0], at[1]); if (r) ranges.set(n.id, r); }
    if (!canPaint) return;
    for (const c of ['y', 'g', 'b', 'r']) CSS.highlights.set('zb-' + c, new Highlight(...notes.filter(n => n.color === c && ranges.has(n.id)).map(n => ranges.get(n.id))));
  }
  const rectOf = r => { const c = r.getClientRects()[0] || r.getBoundingClientRect(); return { left: c.left, top: c.top, width: c.width, height: c.height, bottom: c.bottom }; };
  function reveal(r) {
    for (let d = r.startContainer.parentElement?.closest('details:not([open])'); d; d = d.parentElement?.closest('details:not([open])')) d.open = true;
    const top = r.getBoundingClientRect().top - (box ? box.getBoundingClientRect().top : 0) + sc().scrollTop;
    scrollTo(top - sc().clientHeight * .3);
  }

  function search(q) {
    const t = index(), low = t.raw.toLowerCase(), ql = q.toLowerCase(), out = [];
    let hi = -1;
    for (let i = low.indexOf(ql); i >= 0 && out.length < 500; i = low.indexOf(ql, i + ql.length)) {
      const n = t.nodes[nodeAt(i)], el = n.parentElement;
      if (!el || (!shown(el) && !el.closest('details:not([open])'))) continue;
      while (hi + 1 < heads.length && (heads[hi + 1].contains(n) || heads[hi + 1].compareDocumentPosition(n) & 4)) hi++;
      out.push({ o: i, len: q.length, title: hi < 0 ? '' : heads[hi].textContent.replace(/\s+/g, ' ').trim().slice(0, 80), before: t.raw.slice(Math.max(0, i - 24), i), match: t.raw.slice(i, i + q.length), after: t.raw.slice(i + q.length, i + q.length + 40) });
    }
    return out;
  }
  function snippet() { // 屏幕上方第一段看得见的文字，做书签的摘句
    for (const n of index().nodes) {
      if (!n.data.trim() || n.parentElement.closest('nav,header,button,[role="navigation"]')) continue;
      const r = document.createRange(); r.selectNodeContents(n); const c = r.getBoundingClientRect();
      if (c.height && c.bottom > 24 && c.top < innerHeight) return n.parentElement.textContent.replace(/\s+/g, ' ').trim().slice(0, 60);
    }
    return '';
  }

  const on = {
    open(d) { restore = d.pos || { y: 0 }; touched = false; applyRestore(); report(); },
    go(d) {
      touched = true; restore = null;
      const a = d.to;
      if (a.head != null && heads[a.head]) { scrollTo(topOf(heads[a.head]) - 16); }
      else if (a.at != null) { const r = rangeOf(a.at, a.at + (a.len || 1)); if (r) { reveal(r); if (canPaint) CSS.highlights.set('zb-hit', new Highlight(r)); } }
      else if (a.text) { const at = locate(a.text, a.hint), r = at && rangeOf(at[0], at[1]); if (r) reveal(r); else scrollTo((a.y || 0) * max()); }
      else if (a.hn) { restore = a; touched = false; applyRestore(); touched = true; restore = null; }
      else scrollTo((a.y || 0) * max());
      report();
    },
    turn(d) { touched = true; sc().scrollBy({ top: d.dir * (sc().clientHeight - 72), behavior: 'smooth' }); },
    by(d) { touched = true; sc().scrollBy({ top: d.px, behavior: 'instant' }); },
    notes(d) { notes = d.notes; paint(); },
    nohit() { if (canPaint) CSS.highlights.delete('zb-hit'); },
    unselect() { getSelection()?.removeAllRanges(); },
    ask(d) { post('answer', { id: d.id, value: d.what === 'search' ? search(d.q) : snippet() }); },
  };
  addEventListener('message', e => { if (e.source === parent && e.data && Object.hasOwn(on, e.data.zb)) on[e.data.zb](e.data); });

  // ---- 读者的动作 ----
  let moved = false;
  const live = move => { touched = true; if (move && moved) return; moved = move; post('live', { move }); };
  for (const t of ['touchstart', 'pointerdown', 'keydown']) addEventListener(t, () => live(false), { passive: true, capture: true });
  for (const t of ['wheel', 'touchmove']) addEventListener(t, () => { live(true); if (t === 'wheel') { clearTimeout(live.t); live.t = setTimeout(() => { moved = false; }, 400); } }, { passive: true, capture: true });
  addEventListener('scroll', e => { if (e.target !== document && e.target !== box && !box) findBox(); report(); }, { passive: true, capture: true });
  addEventListener('resize', () => { findBox(); listHeads(); report(); });

  const BUSY = 'a,button,input,select,textarea,label,summary,option,canvas,video,audio,iframe,[onclick],[role="button"],[role="tab"],[role="slider"],[contenteditable],[tabindex]:not([tabindex="-1"]),[draggable="true"]';
  let down = null;
  addEventListener('pointerdown', e => { down = e.button ? null : { x: e.clientX, y: e.clientY, t: performance.now(), sel: !!getSelection()?.toString().trim() }; }, true);
  addEventListener('click', e => {
    const a = e.target.closest?.('a[href], area[href]');
    if (a && !e.defaultPrevented) {
      const href = (a.getAttribute('href') || '').trim();
      if (a.hasAttribute('download') && /^(data|blob):/i.test(href)) return; // 页面自带的下载
      e.preventDefault();
      if (href.startsWith('#')) {
        let id = href.slice(1); try { id = decodeURIComponent(id); } catch {}
        const to = id && (document.getElementById(id) || document.getElementsByName(id)[0]);
        if (to) { post('jump', where()); to.scrollIntoView({ behavior: 'smooth' }); } else if (!id || id === 'top') scrollTo(0, true);
      } else if (!/^javascript:/i.test(href)) post('link', { href: a.href, raw: href });
      return;
    }
    if (e.defaultPrevented || !down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 8 || performance.now() - down.t > 600) return;
    if (getSelection()?.toString().trim() || down.sel) return;
    for (const [id, r] of ranges) for (const c of r.getClientRects()) if (e.clientX >= c.left && e.clientX <= c.right && e.clientY >= c.top && e.clientY <= c.bottom) { post('note', { id, rect: rectOf(r) }); return; }
    // 页面自己的控件、图形留给页面；点在正文空白处才唤出阅读器菜单
    if (e.target.closest?.(BUSY) || getComputedStyle(e.target).cursor === 'pointer') return;
    post('tap');
  });
  addEventListener('keydown', e => {
    if (e.defaultPrevented || e.isComposing) return;
    if (e.target.closest?.('input,textarea,select,[contenteditable]')) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod ? !/^f$/i.test(e.key) : !/^(Escape|\/|[tbfdma])$/i.test(e.key)) return;
    e.preventDefault(); post('key', { key: e.key, mod });
  });
  let selT;
  document.addEventListener('selectionchange', () => {
    clearTimeout(selT);
    selT = setTimeout(() => {
      const s = getSelection(), text = s && !s.isCollapsed ? s.toString().trim() : '';
      if (!text || document.activeElement?.closest?.('input,textarea')) { post('sel', { text: '' }); return; }
      const r = s.getRangeAt(0); ix = null;
      const a = offsetOf(r.startContainer, r.startOffset), b = offsetOf(r.endContainer, r.endOffset);
      // 记原文用节点里的字：toString() 会套用大小写样式，回头就对不上了
      if (a >= 0 && b > a) post('sel', { a, b, text: index().raw.slice(a, b).trim().slice(0, 2000), rect: rectOf(r) });
    }, 260);
  });

  // ---- 就绪：先报目录和位置；图片、图表随后撑开页面时继续把读者放回原处 ----
  function settle() { findBox(); listHeads(); applyRestore(); report(); }
  function start() {
    const st = document.createElement('style');
    st.textContent = '::highlight(zb-y){background-color:rgba(242,201,76,.5)}::highlight(zb-g){background-color:rgba(124,196,164,.5)}::highlight(zb-b){background-color:rgba(141,178,242,.5)}::highlight(zb-r){background-color:rgba(242,144,136,.5)}::highlight(zb-hit){background-color:rgba(255,170,60,.75)}';
    document.head.append(st);
    findBox(); listHeads(); post('ready');
    let t; const later = () => { clearTimeout(t); t = setTimeout(settle, 120); };
    new ResizeObserver(later).observe(document.body);
    let mt; new MutationObserver(() => {
      ix = null; clearTimeout(mt);
      mt = setTimeout(() => { listHeads(); if (notes.some(n => !ranges.get(n.id) || ranges.get(n.id).collapsed)) paint(); }, 400);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    addEventListener('load', settle);
    document.fonts?.ready.then(settle);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
}
export const agentSource = () => `<script>(${storageStub})();(${pageAgent})();document.currentScript.remove()</script>`;

// ---------- 文档 ----------
const num = (v, a, b) => Number.isFinite(v) ? clamp(v, a, b) : a;
export class HtmlDoc {
  kind = 'html';
  n = 1;
  sizes = [1];
  constructor(html, { title = '', author = '' } = {}) {
    this.html = html;
    this.book = { title, author, toc: [], format: 'html' };
    this.notes = [];
  }
  setLayout() {}
  setNotes(notes) { this.notes = notes || []; this.view?.sendNotes(); }
  setHits(hits) { if (!hits) this.view?.send('nohit'); }
  progressOf(a) { return num(a?.y, 0, 1); }
  sectionTitle() { return this.book.toc[this.view?.pos?.h]?.label || this.book.title; }
  titleAt(f) { let t = this.book.title; for (const e of this.book.toc) if (e.y <= f + .001) t = e.label; return t; }
  tocIndexOf(a) { return a?.h ?? -1; }
  anchorOfToc(e) { return { web: true, s: 0, head: e.i }; }
  anchorOfProgress(f) { return { web: true, s: 0, y: f }; }
  async snippet() { return String(await this.view?.ask('snippet') || '').slice(0, 60); }
  async search(q, onResult, signal) {
    const list = await this.view?.ask('search', { q });
    if (signal?.aborted || !Array.isArray(list)) return;
    for (const r of list) onResult({ s: 0, o: +r.o, len: +r.len, title: String(r.title || this.book.title), before: String(r.before), match: String(r.match), after: String(r.after) });
  }
  destroy() { this.view?.destroy(); }
}

// ---------- 视图 ----------
export class HtmlView {
  constructor(doc, stage, cb = {}) {
    this.doc = doc; this.cb = cb; this.asks = new Map(); this.seq = 0;
    this.pos = { y: 0, h: -1 };
    this.frame = document.createElement('iframe');
    for (const [k, v] of Object.entries({ class: 'web-frame', title: doc.book.title, sandbox: 'allow-scripts allow-forms allow-downloads', referrerpolicy: 'no-referrer', allow: 'fullscreen' })) this.frame.setAttribute(k, v);
    this.el = document.createElement('div'); this.el.className = 'web-view'; this.el.append(this.frame);
    stage.append(this.el);
    addEventListener('message', this.#onMessage);
    doc.view = this;
    // 自动滚动用：看起来像一个可滚动的元素
    const view = this;
    this.scroller = { get scrollTop() { return view.pos.top || 0; }, set scrollTop(v) { const t = clamp(v, 0, view.pos.max || 0), px = t - (view.pos.top || 0); if (px) { view.pos.top = t; view.send('by', { px }); } } };
  }
  send(type, data) { this.frame.contentWindow?.postMessage({ zb: type, ...data }, '*'); }
  ask(what, data) {
    return new Promise(res => {
      const id = ++this.seq, t = setTimeout(() => { this.asks.delete(id); res(null); }, 4000);
      this.asks.set(id, v => { clearTimeout(t); this.asks.delete(id); res(v); });
      this.send('ask', { ...data, id, what });
    });
  }
  open(anchor) {
    this.start = anchor;
    return new Promise(res => {
      this.ready = res;
      this.frame.srcdoc = injectHead(this.doc.html, agentSource());
      setTimeout(res, 6000); // 页面里有取不到的外部脚本时，别一直停在加载页
    });
  }
  #onMessage = e => {
    if (e.source !== this.frame.contentWindow || !e.data || typeof e.data.zb !== 'string') return;
    const d = e.data; // 页面脚本也能发消息：一律当数据，逐项校验
    switch (d.zb) {
      case 'ready':
        this.send('open', { pos: this.start && this.start.y != null ? this.start : null });
        this.sendNotes(); this.ready?.(); break;
      case 'toc': {
        if (!Array.isArray(d.toc)) break;
        const list = d.toc.slice(0, 2000).map((t, i) => ({ i, label: String(t.label).slice(0, 80), level: num(t.level, 1, 3), y: num(t.y, 0, 1), s: 0 }));
        const min = Math.min(...list.map(t => t.level));
        // 全文只有一个 h1（文章标题）时，其余标题不必都缩进一级
        const lone = list.filter(t => t.level === min).length === 1 && list.length > 1;
        for (const t of list) t.level = Math.max(1, t.level - min + (lone && t.level > min ? 0 : 1));
        this.doc.book.toc = list; this.cb.onToc?.(list); break;
      }
      case 'pos':
        this.pos = { y: num(d.y, 0, 1), h: num(d.h, -1, 1e5), hf: num(d.hf, -1, 1), hn: num(d.hn, 0, 1e5), top: num(d.top, 0, 1e9), max: num(d.max, 0, 1e9), view: num(d.view, 0, 1e5) };
        this.cb.onChange?.(this.anchor()); break;
      case 'answer': this.asks.get(d.id)?.(d.value); break;
      case 'live': this.cb.onLive?.(!!d.move); break;
      case 'tap': this.cb.onTap?.(); break;
      case 'jump': this.cb.onJump?.({ web: true, s: 0, y: num(d.y, 0, 1) }); break;
      case 'link': this.cb.onLink?.(String(d.href || ''), String(d.raw || '')); break;
      case 'key': this.cb.onKey?.(String(d.key), !!d.mod); break;
      case 'note': this.cb.onNote?.(String(d.id), this.#rect(d.rect)); break;
      case 'sel': this.cb.onSelect?.(d.text ? { web: true, s: 0, a: num(d.a, 0, 1e9), b: num(d.b, 0, 1e9), y: this.pos.y, text: String(d.text).slice(0, 2000), md: null } : null, d.text ? this.#rect(d.rect) : null); break;
    }
  };
  #rect(r = {}) { // iframe 内坐标 → 窗口坐标
    const f = this.frame.getBoundingClientRect(), v = k => num(r[k], -1e5, 1e5);
    return { left: f.left + v('left'), top: f.top + v('top'), bottom: f.top + v('bottom'), width: v('width'), height: v('height') };
  }
  anchor() { const { y, h, hf, hn } = this.pos; return { web: true, s: 0, y, h, hf, hn }; }
  sendNotes() { this.send('notes', { notes: this.doc.notes.filter(n => !n.del && n.text).map(n => ({ id: n.id, a: n.web ? n.a : null, text: n.text, color: n.color || 'y' })) }); }
  go(to) { this.send('go', { to }); }
  turn(dir) { this.send('turn', { dir }); return Promise.resolve(true); }
  relayout() {}
  refreshNotes() {}
  clearSel() { this.send('unselect'); }
  destroy() { removeEventListener('message', this.#onMessage); if (this.doc.view === this) this.doc.view = null; this.el.remove(); }
}
