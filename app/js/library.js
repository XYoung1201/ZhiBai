// 书架：继续阅读、分类、即时搜索（含拼音首字母）、丛书叠放、导入、书籍详情
import { h, $, $$, icon, clamp, debounce, toast, fmtSize, fmtDuration, pct, relTime, fuzzy, markRanges, strHash, pickFiles, onLongPress, isTouch, esc, sleep } from './util.js';
import { store, api } from './store.js';
import { ACCEPT, formatOf, peekMeta, metaFromName } from './formats.js';
import { md5Blob } from './md5.js';
import { fromClipboard, fromDataTransfer, textToFile, htmlToFile } from './clipboard.js';
import { toggleNight, downloadBook, bookLink } from './reader.js';
import { openMenu, nativeWanted, fromTouch } from './ctxmenu.js';
import { THEMES, effectiveTheme } from './theme.js';
import { fetchBook } from './cache.js';

const coll = new Intl.Collator('zh-Hans-CN', { numeric: true });
const PALETTE = [['#3F5566', '#E9E4D8'], ['#8A5136', '#F2E6D6'], ['#3D6A63', '#E6EFEA'], ['#6E5A73', '#EEE6EE'], ['#A48B4F', '#FAF3E2'], ['#56664E', '#ECF0E4'], ['#2F2E2C', '#E8E4DA'], ['#7F3540', '#F4E5E4'], ['#4E6A86', '#E6EDF3'], ['#8C7A5B', '#F5EFE3']];
const FORMAT_NAME = { pdf: 'PDF', epub: 'EPUB', mobi: 'Kindle', fb2: 'FB2', txt: 'TXT', md: 'Markdown', html: 'HTML', docx: 'Word', doc: 'Word', cbz: '漫画' };
const LOCAL_CAT = '本机';

export class Library {
  constructor(root, { onOpen }) {
    this.root = root; this.onOpen = onOpen;
    this.cat = localStorage.getItem('zb-cat') || '全部';
    this.q = '';
    this.urls = new Map();
    root.innerHTML = TEMPLATE;
    this.ui = Object.fromEntries($$('[data-ref]', root).map(e => [e.dataset.ref, e]));
    this.cards = new Map();
    this.#wire();
  }

  // ---------- 数据 ----------
  #books() { return [...store.books.values()]; }
  #lastRead(b) { return store.state(b.id).progress?.t || 0; }
  #prog(b) { return store.state(b.id).progress?.pct || 0; }
  #finished(b) { const p = store.state(b.id).progress; return !!(p?.finished || p?.pct >= .995); }
  #items() {
    const series = new Map(), out = [];
    for (const b of this.#books()) {
      if (b.series) {
        let s = series.get(b.series);
        if (!s) { s = { type: 'series', key: 's:' + b.series, title: b.series, author: b.author, category: b.category, books: [] }; series.set(b.series, s); out.push(s); }
        s.books.push(b);
      } else out.push({ type: 'book', key: b.id, book: b, title: b.title, author: b.author, category: b.category });
    }
    for (const s of series.values()) {
      s.books.sort((a, b) => (a.volume ?? 999) - (b.volume ?? 999) || coll.compare(a.title, b.title));
      if (s.books.length === 1) { const b = s.books[0]; Object.assign(s, { type: 'book', key: b.id, book: b, title: b.title }); delete s.books; }
    }
    return out;
  }
  #lastOf(it) { return it.type === 'book' ? this.#lastRead(it.book) : Math.max(0, ...it.books.map(b => this.#lastRead(b))); }
  #addedOf(it) { return it.type === 'book' ? it.book.added || 0 : Math.max(0, ...it.books.map(b => b.added || 0)); }
  #progOf(it) { return it.type === 'book' ? this.#prog(it.book) : it.books.reduce((a, b) => a + this.#prog(b), 0) / it.books.length; }
  #catOf(it) { return it.category || ''; }
  #isLocalOnly(it) { return it.type === 'book' ? it.book.local && !it.book.cloud : it.books.every(b => b.local && !b.cloud); }
  #categories(items) {
    const counts = new Map([['全部', items.length]]);
    const order = [...store.categories];
    for (const it of items) { const c = this.#catOf(it) || '未分类'; if (!order.includes(c)) order.push(c); counts.set(c, (counts.get(c) || 0) + 1); }
    const local = items.filter(it => this.#isLocalOnly(it)).length;
    const cats = ['全部', ...order.filter(c => counts.get(c))];
    if (local) { cats.push(LOCAL_CAT); counts.set(LOCAL_CAT, local); }
    return { cats, counts };
  }

  // ---------- 渲染 ----------
  render() {
    const items = this.#items();
    const total = this.#books().length;
    this.root.classList.toggle('empty', total === 0);
    this.ui.welcome.hidden = total > 0;
    if (!total) this.#renderWelcome();
    this.#renderGreeting();
    this.#renderHero();
    const { cats, counts } = this.#categories(items);
    if (!cats.includes(this.cat)) this.cat = '全部';
    this.ui.cats.replaceChildren(...cats.map(c => h('button', { class: 'cat' + (c === this.cat ? ' on' : ''), dataset: { cat: c }, role: 'tab', 'aria-selected': c === this.cat, onclick: () => this.setCat(c), oncontextmenu: e => this.#catMenu(c, e) }, h('span', null, c), h('i', null, counts.get(c)))), h('span', { class: 'cat-ink', 'aria-hidden': 'true' }));
    this.#syncCards(items);
    this.#apply(false);
    requestAnimationFrame(() => this.#moveInk(false));
    this.ui.foot.textContent = total ? `${total} 本书` + (store.authed ? ' · 云端书库已连接' : store.books.size ? ' · 仅本机' : '') : '';
    this.#renderAccount();
    this.#shootSoon();
  }

  #renderGreeting() {
    const d = new Date(), hr = d.getHours();
    const part = hr < 5 ? '夜深了' : hr < 9 ? '清晨' : hr < 12 ? '上午' : hr < 14 ? '正午' : hr < 18 ? '午后' : hr < 20 ? '傍晚' : hr < 23 ? '入夜' : '夜深了';
    const wk = '日一二三四五六'[d.getDay()];
    const today = store.todayTime();
    const late = hr >= 23 || hr < 5;
    this.ui.greet.innerHTML = esc(`${d.getMonth() + 1} 月 ${d.getDate()} 日`) + `<span class="wk"> · 星期${wk}</span> · ` + esc(part) + (today >= 60 ? esc(` · 今日已读 ${fmtDuration(today)}`) : '') + (late && today > 1200 ? '，早些休息' : '');
  }

  #renderHero() {
    const reading = this.#books().filter(b => this.#lastRead(b) && !this.#finished(b)).sort((a, b) => this.#lastRead(b) - this.#lastRead(a));
    const hero = this.ui.hero;
    if (!reading.length) { hero.replaceChildren(); hero.hidden = true; return; }
    hero.hidden = false;
    const [b, ...rest] = reading;
    const st = store.state(b.id).progress;
    const main = h('article', { class: 'hero-main', tabindex: 0, dataset: { id: b.id } },
      h('div', { class: 'hero-book' }, this.cover(b, 'lg')),
      h('div', { class: 'hero-info' },
        h('span', { class: 'eyebrow' }, '继续阅读'),
        h('h2', null, b.title),
        b.author ? h('p', { class: 'by' }, b.author) : null,
        h('div', { class: 'hero-prog' }, h('div', { class: 'hbar' }, h('i', { style: { width: (st.pct * 100).toFixed(1) + '%' } })), h('span', null, pct(st.pct))),
        h('p', { class: 'where' }, [FORMAT_NAME[b.format], st.label, relTime(st.t)].filter(Boolean).join(' · ')),
        h('button', { class: 'btn', html: icon('play') + '<span>继续</span>', onclick: e => { e.stopPropagation(); this.onOpen(b, $('.cover', main)); } })));
    main.addEventListener('click', () => this.onOpen(b, $('.cover', main)));
    main.addEventListener('keydown', e => e.key === 'Enter' && this.onOpen(b, $('.cover', main)));
    main.addEventListener('contextmenu', e => this.#heroMenu(b, e, main));
    const mini = rest.slice(0, 6).map(x => {
      const el = h('button', { class: 'hero-mini', title: x.title }, this.cover(x, 'sm'), h('span', { class: 't' }, x.title), h('span', { class: 'p' }, [FORMAT_NAME[x.format], pct(this.#prog(x))].filter(Boolean).join(' · ')));
      el.onclick = () => this.onOpen(x, $('.cover', el));
      el.addEventListener('contextmenu', e => this.#heroMenu(x, e, el));
      return el;
    });
    hero.replaceChildren(main, mini.length ? h('div', { class: 'hero-rest' }, h('span', { class: 'eyebrow' }, '也在读'), h('div', { class: 'hero-rest-list' }, mini)) : '');
  }

  #syncCards(items) {
    const keep = new Set();
    for (const it of items) {
      keep.add(it.key);
      const sig = JSON.stringify([it.title, it.author, it.type === 'book' ? [it.book.cover, it.book.coverV, it.book.localCover, this.#prog(it.book), this.#finished(it.book)] : it.books.map(b => [b.id, b.title, b.cover, b.coverV, this.#prog(b)])]);
      let c = this.cards.get(it.key);
      if (!c || c.sig !== sig) {
        const el = this.#card(it);
        if (c) c.el.replaceWith(el); else this.ui.shelf.append(el);
        c = { el, sig, it }; this.cards.set(it.key, c);
      }
      c.it = it;
    }
    for (const [k, c] of this.cards) if (!keep.has(k)) { c.el.remove(); this.cards.delete(k); }
  }

  #card(it) {
    const isSeries = it.type === 'series';
    const b = isSeries ? it.books[0] : it.book;
    const done = !isSeries && this.#finished(b);
    const coverWrap = h('div', { class: 'cover-wrap' + (isSeries ? ' stack' : '') });
    if (isSeries) {
      it.books.slice(0, 3).reverse().forEach((x, i, arr) => { const c = this.cover(x); c.style.setProperty('--k', arr.length - 1 - i); coverWrap.append(c); });
      coverWrap.append(h('span', { class: 'vols' }, `${it.books.length} 卷`));
    } else coverWrap.append(this.cover(b));
    if (done) coverWrap.append(h('span', { class: 'done', html: icon('check') }));
    if (!isSeries && b.local && !b.cloud) coverWrap.append(h('span', { class: 'badge-local', title: '仅在本机', html: icon('device') }));
    const el = h('article', { class: 'book' + (isSeries ? ' series' : ''), tabindex: 0, dataset: { key: it.key }, role: 'button', 'aria-label': it.title },
      coverWrap,
      h('div', { class: 'meta' }, h('h3', { class: 't' }, it.title), h('p', { class: 'a' }, isSeries ? [it.author, `${it.books.length} 卷`].filter(Boolean).join(' · ') : it.author || ''),
        this.#status(isSeries ? it.books : [b])));
    const open = () => isSeries ? this.#openSeries(it, el) : this.onOpen(b, $('.cover', el));
    el.addEventListener('click', open);
    el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
    this.#dragWire(el, () => isSeries ? this.#openSeries(it, el) : this.showInfo(b), e => this.#itemMenu(this.cards.get(it.key)?.it || it, e, el));
    if (!isTouch) tilt(el);
    return el;
  }

  // 封面下的一行标注：文件类型、进度条、读到百分之几（没翻开过的写「未读」）
  #status(books) {
    const fmt = [...new Set(books.map(b => FORMAT_NAME[b.format] || String(b.format || '').toUpperCase()))].filter(Boolean).join(' / ');
    const done = books.every(b => this.#finished(b));
    const p = done ? 1 : books.reduce((a, b) => a + (this.#finished(b) ? 1 : this.#prog(b)), 0) / books.length;
    const text = done ? '已读完' : p > 0 ? pct(p) : '未读';
    return h('div', { class: 'b-state' + (done ? ' is-done' : p > 0 ? '' : ' is-new') },
      fmt ? h('span', { class: 'b-fmt' }, fmt) : null,
      h('span', { class: 'b-bar', 'aria-hidden': 'true' }, h('i', { style: { width: (p * 100).toFixed(1) + '%' } })),
      h('span', { class: 'b-pc' }, text));
  }

  // 还没有封面的 HTML 长文：书架闲下来时逐本截取开头一屏当封面。云端书截一次就传上去，其他设备直接用
  #shot = { tried: new Set(), busy: false, timer: 0 };
  #shootSoon() { clearTimeout(this.#shot.timer); this.#shot.timer = setTimeout(() => this.#shoot(), 900); }
  async #shoot() {
    const s = this.#shot;
    const idle = () => !document.hidden && !this.drag && !document.documentElement.classList.contains('reading');
    if (s.busy || !idle()) return; // 合上书回到书架会重新渲染，那时再接着截
    const b = this.#books().find(x => x.format === 'html' && !x.localCover && !(x.cover && x.cloud) && !s.tried.has(x.id) && (x.local || store.authed));
    if (!b) return;
    s.busy = true; s.tried.add(b.id);
    try {
      const blob = (b.local && await store.localFile(b.id)) || await fetchBook(b, api.fileUrl(b.id), {});
      const [{ htmlCover }, { decodeText }] = await Promise.all([import('./webshot.js'), import('./plain.js')]);
      if (blob && idle()) { await store.saveCover(b.id, await htmlCover(decodeText(await blob.arrayBuffer()))); store.emit('books'); }
      else s.tried.delete(b.id);
    } catch (e) { console.warn('网页封面', b.title, e); }
    s.busy = false; this.#shootSoon();
  }

  cover(b, size = '') {
    const box = h('div', { class: 'cover ' + size });
    const gen = () => { box.classList.add('gen'); box.replaceChildren(...genCover(b)); const [c1, c2] = PALETTE[strHash(b.title) % PALETTE.length]; box.style.setProperty('--c1', c1); box.style.setProperty('--c2', c2); };
    const useImg = src => {
      const img = h('img', { alt: '', loading: 'lazy', decoding: 'async', draggable: false });
      img.onload = () => box.classList.add('loaded');
      img.onerror = () => { img.remove(); gen(); };
      img.src = src; box.append(img);
    };
    if (b.cover && b.cloud) useImg(api.coverUrl(b.id, b.coverV));
    else if (b.localCover) {
      if (this.urls.has(b.id)) useImg(this.urls.get(b.id));
      else { gen(); store.coverBlob(b.id).then(bl => { if (!bl) return; const u = URL.createObjectURL(bl); this.urls.set(b.id, u); box.classList.remove('gen'); box.replaceChildren(); box.removeAttribute('style'); useImg(u); }); }
    } else gen();
    return box;
  }

  // ---------- 筛选 + 流动动画 ----------
  setCat(c) {
    if (c === this.cat) return;
    this.cat = c; localStorage.setItem('zb-cat', c);
    $$('.cat', this.ui.cats).forEach(b => { const on = b.dataset.cat === c; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
    this.#moveInk(true);
    this.#apply(true);
    $('.cat.on', this.ui.cats)?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }
  #moveInk(animate) {
    const ink = $('.cat-ink', this.ui.cats), on = $('.cat.on', this.ui.cats);
    if (!ink || !on) return;
    ink.style.transition = animate ? '' : 'none';
    ink.style.width = on.offsetWidth + 'px'; ink.style.transform = `translateX(${on.offsetLeft}px)`;
  }
  #match(it) {
    const q = this.q;
    if (this.cat === LOCAL_CAT ? !this.#isLocalOnly(it) : this.cat !== '全部' && (this.#catOf(it) || '未分类') !== this.cat) return null;
    if (!q) return { score: 0 };
    const fields = [[it.title, 1], [it.author, .7], [it.category, .4], ...(it.books || []).map(b => [b.title, .8])];
    let best = null;
    for (const [text, w] of fields) { const m = fuzzy(q, text); if (m && (!best || m.score * w > best.score)) best = { score: m.score * w, ranges: text === it.title ? m.ranges : best?.ranges, field: text }; }
    if (best && !best.ranges) { const m = fuzzy(q, it.title); best.ranges = m?.ranges || []; }
    return best;
  }
  #groups(shown) {
    const order = [...store.categories], map = new Map();
    for (const c of shown) { const k = this.#catOf(c.it) || '未分类'; if (!map.has(k)) map.set(k, []); map.get(k).push(c); }
    if (map.size < 2) return null;
    const rank = k => k === '未分类' ? 1e4 : order.includes(k) ? order.indexOf(k) : 1e3;
    return [...map].sort((a, b) => rank(a[0]) - rank(b[0]) || coll.compare(a[0], b[0]));
  }
  #sortKey(a, b) {
    const s = store.settings.sort;
    if (s === 'custom') { // 拖动排出的顺序；还没排过的（新加的书）放最前，新的在先
      const r = this.#rank, pa = r.get(a.it.key) ?? -1, pb = r.get(b.it.key) ?? -1;
      return pa - pb || this.#addedOf(b.it) - this.#addedOf(a.it) || coll.compare(a.it.title, b.it.title);
    }
    if (s === 'title') return coll.compare(a.it.title, b.it.title);
    if (s === 'added') return this.#addedOf(b.it) - this.#addedOf(a.it);
    if (s === 'progress') return this.#progOf(b.it) - this.#progOf(a.it) || this.#lastOf(b.it) - this.#lastOf(a.it);
    return this.#lastOf(b.it) - this.#lastOf(a.it) || this.#addedOf(b.it) - this.#addedOf(a.it) || coll.compare(a.it.title, b.it.title);
  }
  #rank = new Map();
  #apply(animate) {
    if (this.drag) return; // 拖动中由拖动自己摆位置，放下后再统一整理
    const shelf = this.ui.shelf;
    this.#rank = new Map(store.order.keys.map((k, i) => [k, i]));
    const cards = [...this.cards.values()];
    const first = new Map();
    if (animate) for (const c of cards) if (!c.el.hidden) first.set(c, c.el.getBoundingClientRect());
    const shown = [];
    for (const c of cards) { const m = this.#match(c.it); c.m = m; if (m) shown.push(c); }
    shown.sort((a, b) => this.q ? b.m.score - a.m.score : this.#sortKey(a, b));
    const hidden = cards.filter(c => !c.m);
    // 「全部」之下按类分组：每一类有自己的题签，书架的秩序一眼可见
    $$('.shelf-group', shelf).forEach(g => g.remove());
    const groups = this.cat === '全部' && !this.q ? this.#groups(shown) : null;
    if (groups) for (const [name, list] of groups) {
      shelf.append(h('h2', { class: 'shelf-group', dataset: { cat: name } }, h('button', { onclick: () => { this.setCat(name); this.ui.cats.scrollIntoView({ block: 'start', behavior: 'smooth' }); } }, h('span', null, name), h('i', null, list.length), h('em', { html: icon('chevron') }))));
      for (const c of list) shelf.append(c.el);
    } else for (const c of shown) shelf.append(c.el);
    for (const c of hidden) shelf.append(c.el);
    for (const c of cards) {
      const t = $('.meta .t', c.el);
      t.innerHTML = this.q && c.m?.ranges?.length ? markRanges(c.it.title, c.m.ranges) : esc(c.it.title);
    }
    const leaving = hidden.filter(c => !c.el.hidden);
    for (const c of hidden) c.el.hidden = true;
    for (const c of shown) c.el.hidden = false;
    this.root.classList.toggle('searching', !!this.q);
    this.ui.none.hidden = shown.length > 0 || !cards.length;
    if (!shown.length && cards.length) this.ui.none.innerHTML = this.q ? `没有找到「${esc(this.q)}」<small>可试试拼音首字母，比如 xlx → 心理学</small>` : '这一类还没有书';
    this.ui.count.textContent = this.q ? `${shown.length} 本` : '';
    if (!animate || document.documentElement.classList.contains('calm')) return;
    // FLIP：留下的平移到新位置，新出现的从水中浮起，离开的淡出
    const shelfRect = shelf.getBoundingClientRect();
    shown.forEach((c, i) => {
      const a = first.get(c), b = c.el.getBoundingClientRect();
      if (a) {
        const dx = a.left - b.left, dy = a.top - b.top;
        if (dx || dy) c.el.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], { duration: 420, easing: 'cubic-bezier(.2,.7,.2,1)' });
      } else c.el.animate([{ opacity: 0, transform: 'translateY(14px) scale(.96)' }, { opacity: 1, transform: 'none' }], { duration: 380, delay: Math.min(i, 14) * 18, easing: 'cubic-bezier(.2,.7,.2,1)', fill: 'backwards' });
    });
    for (const c of leaving) {
      const a = first.get(c); if (!a) continue;
      const ghost = c.el.cloneNode(true); ghost.hidden = false; ghost.classList.add('ghost');
      Object.assign(ghost.style, { position: 'absolute', left: a.left - shelfRect.left + 'px', top: a.top - shelfRect.top + 'px', width: a.width + 'px', pointerEvents: 'none', margin: 0 });
      shelf.append(ghost);
      ghost.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.94)' }], { duration: 220, easing: 'ease-out' }).onfinish = () => ghost.remove();
    }
  }

  // ---------- 拖动：换分类、自定义顺序 ----------
  // 鼠标：按住拖动即可。触屏：长按约半秒书会浮起，接着拖动；浮起后不动就松手，仍是原来的「书籍详情」。
  // 拖到别的书旁边 → 换位置（「全部」里拖进另一类的书堆也会换分类）；拖到上方的分类标签或分类题签上 → 换分类。
  #dragWire(el, onLong, onMenu) {
    let p = null; // 按下但还没开始拖：{ id, x, y, mouse, armed, timer }
    const flag = () => { el.dataset.longpressed = '1'; setTimeout(() => delete el.dataset.longpressed, 400); };
    el.addEventListener('pointerdown', e => {
      if (this.drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
      clearTimeout(p?.timer);
      const mouse = e.pointerType === 'mouse';
      p = { id: e.pointerId, x: e.clientX, y: e.clientY, mouse, armed: mouse };
      if (!mouse) p.timer = setTimeout(() => { if (!p) return; p.armed = true; flag(); navigator.vibrate?.(8); el.classList.add('lift'); }, 460);
    });
    el.addEventListener('pointermove', e => {
      if (!p || e.pointerId !== p.id) return;
      const d = Math.hypot(e.clientX - p.x, e.clientY - p.y);
      if (!p.armed) { if (d > 8) { clearTimeout(p.timer); p = null; } return; } // 手指在滑动页面
      if (d < 6) return;
      const q = p; p = null;
      if (this.q) { el.classList.remove('lift'); if (!q.mouse) toast('搜索时不能拖动排序'); return; }
      flag(); this.#dragStart(el, e, q);
    });
    const up = e => {
      if (!p || e.pointerId !== p.id) return;
      clearTimeout(p.timer);
      if (p.armed && !p.mouse) { el.classList.remove('lift'); onLong(); }
      p = null;
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', e => { if (p && e.pointerId === p.id) { clearTimeout(p.timer); el.classList.remove('lift'); p = null; } });
    // 浮起之后不让页面跟着手指滚动
    el.addEventListener('touchmove', e => { if (p?.armed || this.drag) e.preventDefault(); }, { passive: false });
    // 长按或拖动之后的抬手不再合成一次点击（否则会点到刚弹出的详情页遮罩上把它关掉）
    el.addEventListener('touchend', e => { if (el.dataset.longpressed && e.cancelable) e.preventDefault(); }, { passive: false });
    // 鼠标右键：这本书的菜单；触屏长按仍走上面的浮起与详情
    el.addEventListener('contextmenu', e => {
      if (e.shiftKey) return;
      e.preventDefault();
      if (el.dataset.longpressed || this.drag) return;
      if (fromTouch(e)) onLong(); else onMenu(e);
    });
    el.addEventListener('click', e => { if (el.dataset.longpressed || this.drag) { e.stopPropagation(); e.preventDefault(); } }, true);
  }

  #dragStart(el, e, start) {
    const c = this.cards.get(el.dataset.key); if (!c) return;
    const r = el.getBoundingClientRect();
    const ghost = el.cloneNode(true);
    ghost.classList.remove('lift'); ghost.classList.add('drag-ghost'); ghost.removeAttribute('tabindex');
    Object.assign(ghost.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px', transformOrigin: `${start.x - r.left}px ${start.y - r.top}px` });
    this.root.append(ghost);
    el.classList.remove('lift'); el.classList.add('dragging');
    const head = this.root.querySelector('.lib-head').getBoundingClientRect();
    this.ui.cats.style.top = Math.max(0, head.bottom) + 'px';
    this.root.classList.add('dragging');
    const d = this.drag = { el, it: c.it, ghost, ox: start.x - r.left, oy: start.y - r.top, x: e.clientX, y: e.clientY, from: el.nextElementSibling, target: null, lock: 0, raf: 0 };
    const move = ev => { if (ev.pointerId !== e.pointerId) return; d.x = ev.clientX; d.y = ev.clientY; this.#dragMove(); };
    const end = ev => { if (ev.pointerId !== e.pointerId) return; this.#dragEnd(ev.type !== 'pointercancel'); };
    const key = ev => { if (ev.key === 'Escape') { ev.preventDefault(); this.#dragEnd(false); } };
    addEventListener('pointermove', move); addEventListener('pointerup', end); addEventListener('pointercancel', end); addEventListener('keydown', key, true);
    d.off = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', end); removeEventListener('pointercancel', end); removeEventListener('keydown', key, true); };
    const tick = () => { this.#autoScroll(); d.raf = requestAnimationFrame(tick); };
    d.raf = requestAnimationFrame(tick);
    this.#dragMove();
  }

  // 拖到窗口上下边缘时自动滚动；在分类栏两端时横向滚动分类栏
  #autoScroll() {
    const d = this.drag, edge = 70;
    const head = this.ui.cats.getBoundingClientRect();
    const top = Math.max(0, head.bottom - 10);
    const v = d.y < top + edge && d.y > head.bottom ? -(1 - (d.y - top) / edge) : d.y > innerHeight - edge ? 1 - (innerHeight - d.y) / edge : 0;
    if (v) { scrollBy(0, Math.round(v * 16)); this.#dragMove(); }
    if (d.y >= head.top && d.y <= head.bottom) {
      const n = this.ui.cats, nr = n.getBoundingClientRect();
      const hv = d.x < nr.left + 40 ? -1 : d.x > nr.right - 40 ? 1 : 0;
      if (hv) n.scrollLeft += hv * 8;
    }
  }

  #dragMove() {
    const d = this.drag; if (!d) return;
    d.ghost.style.translate = `${d.x - d.ox - parseFloat(d.ghost.style.left)}px ${d.y - d.oy - parseFloat(d.ghost.style.top)}px`;
    const t = document.elementFromPoint(d.x, d.y);
    // 分类标签或分类题签：放下即换到那一类
    const tab = t?.closest('.cat, .shelf-group');
    const cat = tab && tab.dataset.cat;
    const ok = cat && cat !== '全部' && cat !== LOCAL_CAT && cat !== (this.#catOf(d.it) || '未分类');
    const target = ok ? tab : null;
    if (target !== d.target) { d.target?.classList.remove('drop-on'); target?.classList.add('drop-on'); d.ghost.classList.toggle('shrink', !!target); d.target = target; if (target) navigator.vibrate?.(4); }
    if (target || tab || performance.now() < d.lock) return;
    // 书与书之间：边拖边让位
    const card = t?.closest('.book');
    if (!card || card === d.el || card.parentNode !== this.ui.shelf || card.hidden) return;
    const r = card.getBoundingClientRect(), shelfW = this.ui.shelf.getBoundingClientRect().width;
    const after = r.width > shelfW * .6 ? d.y > r.top + r.height / 2 : d.x > r.left + r.width / 2;
    const ref = after ? card.nextSibling : card;
    if (ref === d.el || ref === d.el.nextSibling) return;
    const sibs = $$('.book:not([hidden]), .shelf-group', this.ui.shelf).filter(x => x !== d.el);
    const first = new Map(sibs.map(x => [x, x.getBoundingClientRect()]));
    this.ui.shelf.insertBefore(d.el, ref);
    if (!document.documentElement.classList.contains('calm')) for (const x of sibs) {
      const a = first.get(x), b = x.getBoundingClientRect(), dx = a.left - b.left, dy = a.top - b.top;
      if (dx || dy) x.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.2,.7,.2,1)' });
    }
    d.lock = performance.now() + 200;
  }

  async #dragEnd(commit) {
    const d = this.drag; if (!d) return;
    d.off(); cancelAnimationFrame(d.raf);
    d.target?.classList.remove('drop-on');
    const { el, it, ghost } = d;
    const fly = (to, fade) => {
      const r = to.getBoundingClientRect(), cs = getComputedStyle(ghost), L = parseFloat(ghost.style.left), T = parseFloat(ghost.style.top);
      const end = fade ? { translate: `${r.left + r.width / 2 - L - d.ox}px ${r.top + r.height / 2 - T - d.oy}px`, scale: '.15', rotate: '0deg', opacity: 0 }
        : { translate: `${r.left - L}px ${r.top - T}px`, scale: '1', rotate: '0deg', opacity: 1 };
      const anim = ghost.animate([{ translate: cs.translate, scale: cs.scale, rotate: cs.rotate, opacity: cs.opacity }, end], { duration: document.documentElement.classList.contains('calm') ? 0 : 240, easing: 'cubic-bezier(.2,.7,.2,1)', fill: 'forwards' });
      return anim.finished.catch(() => {});
    };
    const finish = () => { ghost.remove(); el.classList.remove('dragging'); this.root.classList.remove('dragging'); this.ui.cats.style.top = ''; this.drag = null; };
    if (!commit) { // 取消：回到原位
      this.ui.shelf.insertBefore(el, d.from && d.from.parentNode === this.ui.shelf ? d.from : null);
      await fly(el); finish(); this.#apply(false); return;
    }
    if (d.target) { // 放到分类上
      const cat = d.target.dataset.cat;
      this.ui.shelf.insertBefore(el, d.from && d.from.parentNode === this.ui.shelf ? d.from : null);
      await fly(d.target, true); finish();
      await this.#setCategory(it, cat === '未分类' ? '' : cat);
      toast(`已移到「${cat}」`);
      return;
    }
    await fly(el); finish();
    if (el.nextElementSibling === d.from) { this.#apply(false); return; } // 没挪动
    // 「全部」里按类分堆：落在哪一堆就归哪一类
    let hd = el.previousElementSibling;
    while (hd && !hd.classList.contains('shelf-group')) hd = hd.previousElementSibling;
    const newCat = hd ? hd.dataset.cat : null;
    this.#saveOrder($$('.book:not([hidden])', this.ui.shelf).map(x => x.dataset.key));
    if (store.settings.sort !== 'custom') { store.set({ sort: 'custom' }); toast('已改为自定义顺序，可在右上角「更多」里换回'); }
    if (newCat && newCat !== (this.#catOf(it) || '未分类')) { await this.#setCategory(it, newCat === '未分类' ? '' : newCat); toast(`已移到「${newCat}」`); }
    else this.#apply(false);
  }

  // 把当前看到的这些书按新顺序放回它们在整份顺序里占的位置；其他书不动
  #saveOrder(shown) {
    const all = [...this.cards.values()].sort((a, b) => this.#sortKey(a, b)).map(c => c.it.key);
    const set = new Set(shown); let i = 0;
    const keys = all.map(k => set.has(k) ? shown[i++] : k);
    const have = new Set(keys);
    for (const k of store.order.keys) if (!have.has(k)) keys.push(k); // 别的设备上才有的书，顺序也留着
    store.setOrder(keys);
  }

  async #setCategory(it, cat) {
    const books = it.type === 'series' ? it.books : [it.book];
    for (const b of books) if ((b.category || '') !== cat) await store.updateMeta(b.id, { category: cat });
  }

  // ---------- 右键菜单 ----------
  // 书：读、详情、换分类、标记读完、链接、下载、存云端、移除；丛书：打开、续读、换分类；
  // 分类标签：只看此类、改名、解散；书架空白处：导入、排序、视图、日夜、云端。
  async #toCloud(b) {
    const f = await store.localFile(b.id); if (!f) { toast('本机找不到这本书的文件'); return; }
    this.#upload([{ file: new File([f], b.name || `${b.title}.${b.format}`), title: b.title, author: b.author || '', category: b.category && b.category !== LOCAL_CAT ? b.category : '', summary: b.summary || '' }]);
  }
  async #removeLocal(b) {
    if (!b.cloud && !confirm(`从本机移除《${b.title}》？阅读记录会保留。`)) return false;
    await store.removeLocal(b.id); toast(b.cloud ? '本机副本已删除' : '已移除'); return true;
  }
  async #removeCloud(b) {
    if (!confirm(`将《${b.title}》移出云端书库？\n文件会移到服务器的回收目录，可找回。`)) return false;
    try { await api.remove(b.id); await store.refresh(); toast('已移出'); return true; } catch (e) { toast('操作失败：' + e.message); return false; }
  }
  #allCats() { return [...new Set([...store.categories, ...this.#books().map(x => x.category).filter(Boolean)])].filter(c => c !== LOCAL_CAT && c !== '未分类'); }
  #catSub(it) {
    const cur = this.#catOf(it);
    const move = async c => { if (c === cur) return; await this.#setCategory(it, c); toast(`已移到「${c || '未分类'}」`); };
    return [
      ...this.#allCats().map(c => ({ label: c, checked: c === cur, run: () => move(c) })),
      { label: '未分类', checked: !cur, run: () => move('') },
      '-',
      { icon: 'plus', label: '新分类…', run: () => { const c = (prompt('新分类名称') || '').trim(); if (c) move(c); } },
    ];
  }
  #itemMenu(it, e, el) {
    if (it.type === 'series') return this.#seriesMenu(it, e, el);
    this.#bookMenu(store.books.get(it.book.id) || it.book, e, $('.cover', el));
  }
  #heroMenu(b, e, el) {
    if (nativeWanted(e) || fromTouch(e)) return;
    e.preventDefault(); e.stopPropagation();
    this.#bookMenu(store.books.get(b.id) || b, e, $('.cover', el));
  }
  #bookMenu(b, e, coverEl) {
    const st = store.state(b.id), p = st.progress?.pct || 0, done = this.#finished(b);
    const it = { type: 'book', key: b.id, book: b, category: b.category };
    openMenu([
      { head: b.title + (b.author ? ' · ' + b.author : '') },
      { icon: 'play', label: p && !done ? `继续阅读（${pct(p)}）` : '开始阅读', run: () => this.onOpen(b, coverEl) },
      p ? { icon: 'undo', label: '从头读', run: () => { store.setProgress(b.id, { pos: null, pct: 0, label: '' }); this.onOpen(b, coverEl); } } : null,
      { icon: 'info', label: '书籍详情', run: () => this.showInfo(b) },
      { icon: 'edit', label: '改书名、作者…', run: () => { this.showInfo(b); setTimeout(() => { const t = $('.info .inline-edit', this.ui.sheet); t?.focus(); t?.select(); }, 140); } },
      '-',
      { icon: 'folder', label: '移到分类', sub: this.#catSub(it) },
      done ? { icon: 'undo', label: '标为未读', run: () => { store.setProgress(b.id, { pos: null, pct: 0, label: '' }); this.render(); toast('已标为未读'); } }
        : { icon: 'check', label: '标为读完', run: () => { store.setProgress(b.id, { ...st.progress, pct: 1, finished: true }); this.render(); toast('已标为读完'); } },
      '-',
      { icon: 'link', label: '复制书籍链接', run: async () => { try { await navigator.clipboard.writeText(bookLink(b)); toast('链接已复制（需在同一书库打开）'); } catch { toast('复制失败'); } } },
      { icon: 'download', label: '下载原书', run: () => downloadBook(b) },
      b.local && !b.cloud && store.authed ? { icon: 'cloud', label: '存入云端', run: () => this.#toCloud(b) } : null,
      '-',
      b.local ? { icon: 'trash', label: b.cloud ? '删除本机副本' : '从本机移除…', danger: true, run: () => this.#removeLocal(b) } : null,
      b.cloud && store.authed ? { icon: 'trash', label: '移出云端书库…', danger: true, run: () => this.#removeCloud(b) } : null,
    ], { x: e.clientX, y: e.clientY });
  }
  #seriesMenu(it, e, el) {
    const reading = it.books.filter(b => this.#lastRead(b) && !this.#finished(b)).sort((a, b) => this.#lastRead(b) - this.#lastRead(a))[0];
    const next = reading || it.books.find(b => !this.#finished(b));
    openMenu([
      { head: `${it.title} · ${it.books.length} 卷` },
      { icon: 'layers', label: '打开丛书', run: () => this.#openSeries(it, el) },
      next ? { icon: 'play', label: `${reading ? '继续读' : '开始读'}《${next.title.replace(it.title, '').replace(/^\s*[·:：-]\s*/, '') || next.title}》`, run: () => this.onOpen(next, $('.cover', el)) } : null,
      '-',
      { icon: 'folder', label: '整套移到分类', sub: this.#catSub(it) },
    ], { x: e.clientX, y: e.clientY });
  }
  #catMenu(c, e) {
    if (nativeWanted(e) || fromTouch(e)) return;
    e.preventDefault(); e.stopPropagation();
    const real = c !== '全部' && c !== LOCAL_CAT && c !== '未分类';
    const books = () => this.#books().filter(b => b.category === c);
    openMenu([
      { head: c === '全部' ? '全部书籍' : `分类「${c}」` },
      { icon: 'grid', label: c === '全部' ? '显示全部' : `只看「${c}」`, disabled: this.cat === c, run: () => this.setCat(c) },
      real ? '-' : null,
      real ? { icon: 'edit', label: '重命名分类…', run: async () => {
        const name = (prompt(`把分类「${c}」改名为`, c) || '').trim();
        if (!name || name === c) return;
        if ([LOCAL_CAT, '全部', '未分类'].includes(name)) { toast('这个名字留作他用了，换一个吧'); return; }
        const was = this.cat === c;
        for (const b of books()) await store.updateMeta(b.id, { category: name });
        if (was) this.setCat(name);
        toast(`已改名为「${name}」`);
      } } : null,
      real ? { icon: 'trash', label: '解散分类…', danger: true, run: async () => {
        const list = books();
        if (!confirm(`解散分类「${c}」？\n其中 ${list.length} 本书会回到「未分类」，书本身不受影响。`)) return;
        for (const b of list) await store.updateMeta(b.id, { category: '' });
        toast(`分类「${c}」已解散`);
      } } : null,
    ], { x: e.clientX, y: e.clientY });
  }
  #shelfMenu(e) {
    const s = store.settings, night = effectiveTheme(s) === 'ink';
    const sorts = [['recent', '最近阅读'], ['title', '书名'], ['added', '加入时间'], ['progress', '阅读进度'], ['custom', '自定义（拖动排序）']];
    const mac = /Mac|iP/.test(navigator.platform);
    openMenu([
      { icon: 'file', label: '导入书籍文件…', run: () => pickFiles({ accept: ACCEPT }).then(f => this.import(f)) },
      { icon: 'page', label: '上传 HTML 长文…', run: () => this.#htmlSheet() },
      { icon: 'folder', label: '导入整个文件夹…', run: () => pickFiles({ directory: true }).then(f => this.import(f)) },
      { icon: 'paste', label: '从粘贴板导入', kbd: mac ? '⌘V' : 'Ctrl+V', run: () => this.pasteImport() },
      '-',
      { icon: 'search', label: '搜索书架', kbd: '/', run: () => { this.root.classList.add('search-focus'); this.ui.q.focus(); this.ui.q.select(); } },
      { icon: 'sort', label: '排序方式', sub: sorts.map(([k, l]) => ({ label: l, checked: s.sort === k, run: () => { store.set({ sort: k }); this.#apply(true); } })) },
      { icon: s.view === 'list' ? 'grid' : 'list', label: s.view === 'list' ? '书架视图' : '列表视图', run: () => { store.set({ view: s.view === 'list' ? 'grid' : 'list' }); this.#applyView(); } },
      { icon: night ? 'sun' : 'moon', label: night ? '换回日间' : '换到夜间', run: () => toggleNight() },
      '-',
      store.authed ? { icon: 'cloud', label: '刷新云端书目', run: async () => { await store.refresh(); this.render(); toast('书目已是最新'); } }
        : { icon: 'key', label: '打开云端书库…', run: () => this.#login() },
    ], { x: e.clientX, y: e.clientY, note: '按住 Shift 再右键，可用浏览器自带的菜单' });
  }

  // ---------- 丛书 ----------
  #openSeries(it, from) {
    const grid = h('div', { class: 'shelf series-grid' });
    for (const b of it.books) {
      const done = this.#finished(b);
      const wrap = h('div', { class: 'cover-wrap' }, this.cover(b));
      if (done) wrap.append(h('span', { class: 'done', html: icon('check') }));
      const card = h('article', { class: 'book', tabindex: 0 }, wrap, h('div', { class: 'meta' }, h('h3', { class: 't' }, b.title.replace(it.title, '').replace(/^\s*[·:：-]\s*/, '') || b.title), h('p', { class: 'a' }, b.pages ? b.pages + ' 页' : ''), this.#status([b])));
      card.onclick = () => { this.closeSheet(); this.onOpen(b, $('.cover', card)); };
      card.addEventListener('contextmenu', e => { // 鼠标右键：这一卷的菜单（先于下面长按的处理）
        if (e.shiftKey || fromTouch(e)) return;
        e.preventDefault(); e.stopImmediatePropagation();
        this.closeSheet(); this.#bookMenu(store.books.get(b.id) || b, e, null);
      });
      onLongPress(card, () => { this.closeSheet(); this.showInfo(b); });
      grid.append(card);
    }
    this.openSheet(h('div', { class: 'series-sheet' }, h('div', { class: 'sheet-head' }, h('div', null, h('b', null, it.title), h('span', null, [it.author, `${it.books.length} 卷`].filter(Boolean).join(' · '))), closeBtn(() => this.closeSheet())), grid), 'wide');
  }

  // ---------- 详情 ----------
  showInfo(b) {
    b = store.books.get(b.id) || b; // 书卡闭包里的可能是刷新书目前的旧对象，改名要改在当前这份上
    const st = store.state(b.id), p = st.progress?.pct || 0, time = store.readingTime(b.id);
    const cats = [...new Set([...store.categories, ...this.#books().map(x => x.category).filter(Boolean)])];
    const title = h('input', { class: 'inline-edit', value: b.title, placeholder: '书名', enterkeyhint: 'done', 'aria-label': '书名' });
    const coverBox = h('div', { class: 'info-cover' }, this.cover(b, 'lg'));
    // 没有封面图的书，封面上印的是书名：边改边重画
    const redraw = t => { if (coverBox.querySelector('.cover.gen')) coverBox.replaceChildren(this.cover({ ...b, title: t || b.title }, 'lg')); };
    title.addEventListener('input', () => redraw(title.value.trim()));
    title.addEventListener('keydown', e => {
      if (e.key === 'Enter') title.blur();
      if (e.key === 'Escape') { e.stopPropagation(); title.value = b.title; redraw(b.title); title.blur(); }
    });
    const titleRow = h('div', { class: 'title-row' }, title, h('button', { class: 'ib sm', title: '修改书名', 'aria-label': '修改书名', html: icon('edit'), onclick: () => { title.focus(); title.select(); } }));
    const author = h('input', { class: 'inline-edit sm', value: b.author || '', placeholder: '作者', 'aria-label': '作者' });
    const cat = h('select', { class: 'select', 'aria-label': '分类' }, h('option', { value: '' }, '未分类'), cats.map(c => h('option', { value: c, selected: c === b.category }, c)), h('option', { value: '__new' }, '新分类…'));
    const save = async () => {
      let category = cat.value;
      if (category === '__new') { category = (prompt('新分类名称') || '').trim(); if (!category) { cat.value = b.category || ''; return; } }
      const patch = {};
      if (title.value.trim() && title.value.trim() !== b.title) patch.title = title.value.trim();
      if (author.value.trim() !== (b.author || '')) patch.author = author.value.trim();
      if (category !== (b.category || '')) patch.category = category;
      if (Object.keys(patch).length) { await store.updateMeta(b.id, patch); redraw(b.title); toast(patch.title ? '书名已改' : '已更新'); }
    };
    const summary = this.#summary(b);
    title.onchange = save; author.onchange = save; cat.onchange = save;
    const facts = [
      ['格式', FORMAT_NAME[b.format] || b.format], ['大小', fmtSize(b.size || 0)], b.pages ? ['页数', b.pages + ' 页'] : null,
      ['来源', b.cloud && b.local ? '云端 · 本机已存' : b.cloud ? '云端书库' : '仅本机'],
      ['进度', p ? pct(p) + (st.progress?.label ? ' · ' + st.progress.label : '') : '未读'],
      time ? ['用时', fmtDuration(time)] : null,
      st.progress?.t ? ['上次', relTime(st.progress.t)] : null,
      b.added ? ['加入', new Date(b.added).toLocaleDateString('zh-CN')] : null,
      (st.marks?.items?.length || st.notes?.items?.length) ? ['札记', `${st.marks?.items?.length || 0} 书签 · ${st.notes?.items?.length || 0} 划线`] : null,
    ].filter(Boolean);
    const acts = h('div', { class: 'info-acts' },
      h('button', { class: 'btn', html: icon('play') + `<span>${p ? '继续阅读' : '开始阅读'}</span>`, onclick: () => { this.closeSheet(); this.onOpen(b, null); } }),
      p ? h('button', { class: 'btn ghost', onclick: () => { store.setProgress(b.id, { pos: null, pct: 0, label: '' }); this.closeSheet(); this.onOpen(b, null); } }, '从头读') : null,
      b.local && !b.cloud && store.authed ? h('button', { class: 'btn ghost', html: icon('cloud') + '<span>存入云端</span>', onclick: () => { this.closeSheet(); this.#toCloud(b); } }) : null,
      b.local ? h('button', { class: 'btn ghost danger', html: icon('trash') + `<span>${b.cloud ? '删除本机副本' : '从本机移除'}</span>`, onclick: async () => { if (await this.#removeLocal(b)) this.closeSheet(); } }) : null,
      b.cloud && store.authed ? h('button', { class: 'btn ghost danger', html: icon('trash') + '<span>移出云端书库</span>', onclick: async () => { if (await this.#removeCloud(b)) this.closeSheet(); } }) : null,
    );
    this.openSheet(h('div', { class: 'info' },
      h('div', { class: 'info-top' }, coverBox, h('div', { class: 'info-main' }, titleRow, author, h('label', { class: 'cat-pick' }, h('span', null, '分类'), cat))),
      summary,
      h('dl', { class: 'facts' }, facts.map(([k, v]) => [h('dt', null, k), h('dd', null, v)])),
      acts), 'info-sheet');
  }

  // 摘要：书中第一段正文。书目里没有时（仅在本机的书、服务器读不了的格式）在浏览器里提取，并记下来
  #summary(b) {
    const text = h('p', { class: 'summary-text' });
    const box = h('section', { class: 'summary', hidden: true }, h('h4', null, '摘要'), text);
    const show = (t, muted) => { box.hidden = false; text.textContent = t; text.classList.toggle('muted', !!muted); };
    const NONE = '书里没有找到可作摘要的正文段落（扫描版通常如此）。';
    if (b.summary) show(b.summary);
    else if (b.summary === '') show(NONE, true);
    else if (b.local || b.format === 'pdf' || (b.size || 0) < 60 * 1024 * 1024) {
      show('正在从书中提取第一段正文…', true);
      import('./summary.js').then(m => m.extractSummary(b))
        .then(t => { show(t || NONE, !t); return store.updateMeta(b.id, { summary: t || '' }); })
        .catch(() => { box.hidden = true; });
    }
    return box;
  }

  // ---------- 通用抽屉 ----------
  openSheet(content, cls = '') {
    const sh = this.ui.sheet;
    const cb = this.onSheetClose; this.onSheetClose = null; cb?.(); // 换内容也算关掉了上一个
    sh.className = 'lib-sheet ' + cls;
    sh.replaceChildren(h('div', { class: 'grab' }), content);
    sh.scrollTop = 0;
    this.#lockPage(true);
    this.root.classList.add('sheet-open');
    requestAnimationFrame(() => sh.classList.add('open'));
    sh.focus({ preventScroll: true });
  }
  closeSheet() {
    const sh = this.ui.sheet;
    const cb = this.onSheetClose; this.onSheetClose = null; cb?.();
    sh.classList.remove('open'); sh.style.transform = ''; this.root.classList.remove('sheet-open');
    this.#lockPage(false);
  }
  // 弹层打开时把身后的书架钉住：手机上指尖在弹层里滑动，不会再带着书架一起走
  #lockPage(on) {
    const b = document.body;
    if (on && this.lockY == null) { this.lockY = scrollY; Object.assign(b.style, { position: 'fixed', top: -this.lockY + 'px', left: '0', right: '0' }); }
    else if (!on && this.lockY != null) { const y = this.lockY; this.lockY = null; Object.assign(b.style, { position: '', top: '', left: '', right: '' }); scrollTo(0, y); }
  }
  // 手机上按住把手或标题往下拉，即可收起
  #sheetDrag() {
    const sh = this.ui.sheet; let g = null;
    sh.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' || innerWidth >= 760 || !e.target.closest('.grab, .sheet-head') || e.target.closest('button, input, select')) return;
      g = { y0: e.clientY, id: e.pointerId, t0: performance.now(), dy: 0 };
      try { sh.setPointerCapture(e.pointerId); } catch {}
      sh.style.transition = 'none';
    });
    sh.addEventListener('pointermove', e => {
      if (!g || e.pointerId !== g.id) return;
      g.dy = Math.max(0, e.clientY - g.y0);
      sh.style.transform = `translateY(${g.dy}px)`;
    });
    const end = e => {
      if (!g || e.pointerId !== g.id) return;
      const { dy, t0 } = g; g = null;
      sh.style.transition = '';
      if (dy > 110 || (dy > 40 && dy / (performance.now() - t0) > .5)) this.closeSheet(); else sh.style.transform = '';
    };
    sh.addEventListener('pointerup', end); sh.addEventListener('pointercancel', end);
  }

  // ---------- 导入 ----------
  async import(files) {
    files = files.filter(f => formatOf(f.name));
    if (!files.length) { toast('没有可识别的书籍文件'); return; }
    const toCloud = store.authed && localStorage.getItem('zb-upload') !== '0';
    // 先逐本确认书名、作者、分类和简介
    const items = await this.#prepare(files, toCloud);
    if (!items?.length) return;
    if (toCloud) return this.#upload(items);
    let added = 0, dup = 0;
    const tray = this.#tray(`正在放上书架 0 / ${items.length}`);
    for (const [i, it] of items.entries()) {
      try {
        const meta = it.meta || await peekMeta(it.file);
        const { id, existed } = await store.addLocal(it.file, { ...meta, title: it.title || meta.title, author: it.author, category: it.category, summary: it.summary || undefined });
        if (existed) dup++; else { added++; if (meta.cover) await store.saveCover(id, meta.cover); }
      } catch (e) { console.warn(e); }
      tray.set(`正在放上书架 ${i + 1} / ${items.length}`, (i + 1) / items.length);
    }
    tray.done(added ? `放好了 ${added} 本` + (dup ? `，${dup} 本已在架上` : '') : dup ? '这些书已在架上' : '没能导入');
    this.render();
  }

  // 导入 / 上传前的整理单：每本书一张卡片，可改书名、作者，选择或新建分类，写简介。点「开始」返回整理好的条目，关掉返回 null
  #prepare(files, toCloud) {
    const cats = [...new Set([...store.categories, ...this.#books().map(x => x.category).filter(Boolean)])].filter(c => c !== LOCAL_CAT);
    const selects = [];
    const catSelect = (value, onPick) => {
      const sel = h('select', { class: 'select', 'aria-label': '分类' });
      const fill = v => sel.replaceChildren(h('option', { value: '' }, '未分类'), ...cats.map(c => h('option', { value: c, selected: c === v }, c)), h('option', { value: '__new' }, '＋ 新分类…'));
      fill(value); sel.dataset.v = value || '';
      sel.refill = () => fill(sel.dataset.v);
      sel.onchange = () => {
        let v = sel.value;
        if (v === '__new') {
          v = (prompt('新分类名称') || '').trim().slice(0, 20);
          if (!v) { sel.value = sel.dataset.v; return; }
          if (!cats.includes(v)) { cats.push(v); selects.forEach(x => x !== sel && x.refill()); }
          fill(v);
        }
        sel.dataset.v = v; sel.value = v;
        onPick?.(v);
      };
      selects.push(sel);
      return sel;
    };
    const items = files.map(file => {
      const base = metaFromName(file.name);
      const it = { file, title: base.title, author: base.author, category: this.cat !== '全部' && this.cat !== LOCAL_CAT && cats.includes(this.cat) ? this.cat : '', summary: '', touched: {} };
      const field = (k, el) => { el.addEventListener('input', () => { it[k] = el.value.trim(); it.touched[k] = true; }); return el; };
      it.titleEl = field('title', h('input', { class: 'prep-input title', value: it.title, placeholder: '书名', 'aria-label': '书名', maxlength: 200 }));
      it.authorEl = field('author', h('input', { class: 'prep-input', value: it.author, placeholder: '作者（可留空）', 'aria-label': '作者', maxlength: 200 }));
      it.catEl = catSelect(it.category, v => { it.category = v; });
      it.sumEl = field('summary', h('textarea', { class: 'prep-input sum', rows: 2, placeholder: '简介（可留空，留空时取书中第一段正文）', 'aria-label': '简介', maxlength: 600 }));
      it.el = h('li', { class: 'prep-item' },
        h('div', { class: 'prep-file' }, h('span', { class: 'prep-fmt' }, FORMAT_NAME[formatOf(file.name)] || formatOf(file.name)), h('span', { class: 'prep-name', title: file.name }, file.name), h('span', { class: 'prep-size' }, fmtSize(file.size)),
          files.length > 1 ? h('button', { class: 'ib sm', 'aria-label': '不导入这本', title: '不导入这本', html: icon('close'), onclick: () => { it.skip = true; it.el.remove(); count(); } }) : null),
        it.titleEl, h('div', { class: 'prep-row' }, it.authorEl, h('label', { class: 'cat-pick' }, h('span', null, '分类'), it.catEl)), it.sumEl);
      return it;
    });
    const live = () => items.filter(x => !x.skip);
    const go = h('button', { class: 'btn' });
    const count = () => { const n = live().length; go.textContent = n ? (toCloud ? `存入云端 ${n} 本` : `放上书架 ${n} 本`) : '没有要导入的书'; go.disabled = !n; head.querySelector('b').textContent = `整理 ${n} 本书`; };
    const all = catSelect('', v => live().forEach(x => { x.category = v; x.catEl.dataset.v = v; x.catEl.refill(); x.catEl.value = v; }));
    const head = h('div', { class: 'sheet-head' }, h('div', null, h('b'), h('span', null, toCloud ? '上传到云端书库，多端可读' : '只放在这台设备的书架上')), h('button', { class: 'ib sm', 'aria-label': '关闭', html: icon('close'), onclick: () => this.closeSheet() }));
    const body = h('div', { class: 'prep' }, head,
      files.length > 1 ? h('div', { class: 'prep-all' }, h('span', null, '全部归入'), all) : null,
      h('ul', { class: 'prep-list' }, items.map(x => x.el)),
      h('div', { class: 'prep-acts' }, h('button', { class: 'btn ghost', onclick: () => this.closeSheet() }, '取消'), go));
    count();
    // 从书里读出书名、作者（EPUB、MOBI 等），用户还没改过的栏位才填
    (async () => {
      for (const it of items) {
        if (it.skip || it.file.size > 300 * 1024 * 1024) continue;
        try {
          const m = it.meta = await peekMeta(it.file);
          if (m.title && !it.touched.title) { it.title = m.title; it.titleEl.value = m.title; }
          if (m.author && !it.touched.author) { it.author = m.author; it.authorEl.value = m.author; }
          if (m.summary && !it.touched.summary) { it.summary = m.summary; it.sumEl.value = m.summary; }
        } catch {}
      }
    })();
    return new Promise(resolve => {
      go.onclick = () => {
        const out = live().map(({ file, title, author, category, summary, meta }) => ({ file, title: title || metaFromName(file.name).title, author, category, summary, meta }));
        this.onSheetClose = null; this.closeSheet(); resolve(out);
      };
      this.openSheet(body, 'prep-sheet' + (files.length > 1 ? ' wide' : ''));
      this.onSheetClose = () => resolve(null);
      setTimeout(() => files.length === 1 && it0()?.focus(), 200);
      const it0 = () => items[0]?.titleEl;
    });
  }

  // 多本同时上传（最多 3 本并行），每本：算 MD5 → 问服务器是否已有 → 上传（大文件分片续传）→ 写入书名、分类、简介
  async #upload(items) {
    const n = items.length;
    const tray = this.#tray(`上传到云端 0 / ${n}`);
    const prog = new Array(n).fill(0);
    let done = 0, dup = 0, fail = 0, finished = 0, active = '';
    const show = () => tray.set(`上传到云端 ${finished} / ${n}` + (active ? ` · ${active}` : ''), prog.reduce((a, b) => a + b, 0) / n);
    const one = async (it, i) => {
      const f = it.file, short = (it.title || f.name).slice(0, 14);
      try {
        // 先算整个文件的 MD5 问服务器：已有同一份就不再上传
        const md5 = await md5Blob(f, p => { prog[i] = p * .1; active = `核对《${short}》`; show(); });
        const have = await api.exists(md5).catch(() => ({}));
        let book = have.book, existed = !!book;
        if (!book) {
          const r = await api.upload(f, p => { prog[i] = .1 + p * .9; active = `《${short}》 ${Math.round(p * 100)}%`; show(); }, md5);
          book = r.book; existed = !!r.existed;
        }
        if (existed) dup++; else done++;
        // 写入整理单里的信息（书库里已有的书，只补它没有的分类和简介）
        if (book) {
          const patch = {};
          if (!existed) {
            if (it.title && it.title !== book.title) patch.title = it.title;
            if ((it.author || '') !== (book.author || '')) patch.author = it.author || '';
            if (it.category) patch.category = it.category;
            if (it.summary) patch.summary = it.summary;
          } else {
            if (it.category && !book.category) patch.category = it.category;
            if (it.summary && !book.summary) patch.summary = it.summary;
          }
          if (Object.keys(patch).length) await api.setMeta(book.id, patch).catch(() => {});
          // 服务器没能取到封面（缺少工具、格式特殊）时，用浏览器解析出的封面补上
          if (!existed && !book.cover) Promise.resolve(it.meta || peekMeta(f)).then(m => m.cover && api.postCover(book.id, m.cover)).catch(() => {});
        }
      } catch (e) { fail++; toast(`${f.name} 上传失败：${e.message}`); }
      prog[i] = 1; finished++; show();
    };
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(3, n) }, async () => { while (next < n) { const i = next++; await one(items[i], i); } }));
    await store.refresh();
    tray.done([done || (!dup && !fail) ? `已存入云端 ${done} 本` : '', dup ? `${dup} 本书库里已有（文件 MD5 相同），没有重复上传` : '', fail ? `${fail} 本失败，再传一次会从断点接着传` : ''].filter(Boolean).join('；'));
    this.render();
  }
  // ---------- 从粘贴板导入 ----------
  // 先试异步剪贴板 API（需授权；Chrome 读不到从文件管理器复制的文件）；读不到可用内容时弹出粘贴框，手动粘贴总能拿到文件与文字
  async pasteImport() {
    try {
      const r = await fromClipboard();
      if (r.files.length) return this.#importPasted(r);
    } catch (e) { console.info('clipboard.read', e?.message); }
    this.#pasteSheet();
  }
  #importPasted({ files, images, other }) {
    if (files.length) {
      if (files.length === 1 && files[0].type === 'text/markdown') toast(`粘贴板里是文字，按 Markdown 导入为《${files[0].name.replace(/\.md$/, '')}》`);
      return this.import(files);
    }
    toast(images ? '粘贴板里是图片，不是书籍文件' : other ? '粘贴板里的内容不是可识别的书籍格式' : '粘贴板是空的');
  }
  // HTML 长文的统一入口：选一个或多个网页文件，或直接贴网页源码；之后和其他书走同一套整理、上传、去重
  #htmlSheet() {
    const ta = h('textarea', { class: 'paste-input', placeholder: '或者把网页源码贴在这里（<!doctype html> …）', rows: 6, spellcheck: 'false', 'aria-label': '网页源码' });
    const go = h('button', { class: 'btn ghost wide', disabled: true, onclick: () => { const t = ta.value; this.closeSheet(); this.import([htmlToFile(t)]); } }, '用这段源码成书');
    ta.addEventListener('input', () => { go.disabled = !ta.value.trim(); });
    const pick = () => pickFiles({ accept: '.html,.htm,.xhtml,text/html' }).then(f => { if (f.length) { this.closeSheet(); this.import(f); } });
    this.openSheet(h('div', { class: 'login paste' },
      h('div', { class: 'login-mark', html: icon('page') }), h('h3', null, '上传 HTML 长文'),
      h('p', { class: 'sub' }, '和其他书一样上架、分类、记进度。自带样式、图表和交互的网页，打开时按原样展示。'),
      h('button', { class: 'btn wide', html: icon('file') + '<span>选择 HTML 文件（可多选）</span>', onclick: pick }),
      ta, go), 'narrow');
  }
  #pasteSheet() {
    const ta = h('textarea', { class: 'paste-input', placeholder: '在这里粘贴（Ctrl+V / ⌘V，手机上长按选「粘贴」）\n\n· 复制的 PDF、EPUB、MOBI 等文件会按原格式导入\n· 文字会按 Markdown 导入，可带 $公式$；网页源码按 HTML 导入', rows: 8 });
    const go = () => { const t = ta.value; if (!t.trim()) { ta.focus(); return; } this.closeSheet(); this.import([textToFile(t)]); };
    ta.addEventListener('paste', e => {
      const dt = e.clipboardData;
      if (!dt?.files?.length) return; // 文字照常粘进框里，确认后再导入
      e.preventDefault();
      fromDataTransfer(dt).then(r => { this.closeSheet(); this.#importPasted(r); });
    });
    ta.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) go(); });
    this.openSheet(h('div', { class: 'login paste' },
      h('div', { class: 'login-mark', html: icon('paste') }), h('h3', null, '从粘贴板导入'),
      h('p', { class: 'sub' }, '浏览器没有允许直接读取粘贴板，请把内容粘贴到下面。'),
      ta, h('button', { class: 'btn wide', onclick: go }, '导入')), 'narrow');
    setTimeout(() => ta.focus(), 120);
  }
  #tray(text) {
    const el = this.ui.tray, bar = $('i', el), label = $('span', el);
    label.textContent = text; bar.style.width = '0%'; el.classList.add('show');
    return { set: (t, f) => { label.textContent = t; bar.style.width = (f * 100).toFixed(1) + '%'; }, done: t => { label.textContent = t; bar.style.width = '100%'; setTimeout(() => el.classList.remove('show'), 2200); } };
  }
  #importMenu(anchor) {
    const up = store.authed;
    const menu = this.#menu(anchor, [
      ['file', '选择书籍文件', () => pickFiles({ accept: ACCEPT }).then(f => this.import(f))],
      ['page', '上传 HTML 长文', () => this.#htmlSheet()],
      ['folder', '导入整个文件夹', () => pickFiles({ directory: true }).then(f => this.import(f))],
      ['paste', '从粘贴板导入', () => this.pasteImport()],
      up ? ['cloud', localStorage.getItem('zb-upload') !== '0' ? '导入时存入云端 ✓' : '导入时存入云端', () => { localStorage.setItem('zb-upload', localStorage.getItem('zb-upload') === '0' ? '1' : '0'); toast(localStorage.getItem('zb-upload') === '0' ? '之后导入的书只存在本机' : '之后导入的书会存入云端，多端可读'); }] : null,
    ].filter(Boolean), '支持 PDF · EPUB · MOBI/AZW3 · TXT · Markdown · Word · FB2 · HTML · CBZ');
    return menu;
  }
  #menu(anchor, items, note) {
    this.ui.menu.replaceChildren(...items.map(([ic, label, fn]) => h('button', { html: icon(ic) + `<span>${esc(label)}</span>`, onclick: () => { this.#closeMenu(); fn(); } })), note ? h('p', { class: 'menu-note' }, note) : '');
    const r = anchor.getBoundingClientRect(), m = this.ui.menu;
    m.classList.add('show');
    const w = m.offsetWidth;
    m.style.left = clamp(r.right - w, 12, innerWidth - w - 12) + 'px'; m.style.top = r.bottom + 8 + 'px';
    setTimeout(() => document.addEventListener('pointerdown', this.#outside, { once: true }), 0);
  }
  #outside = e => { if (!this.ui.menu.contains(e.target)) this.#closeMenu(); else document.addEventListener('pointerdown', this.#outside, { once: true }); };
  #closeMenu() { this.ui.menu.classList.remove('show'); }

  #moreMenu(anchor) {
    const s = store.settings;
    const sorts = [['recent', '按最近阅读'], ['title', '按书名'], ['added', '按加入时间'], ['progress', '按阅读进度'], ['custom', '自定义（拖动书籍排序）']];
    this.#menu(anchor, [
      ...sorts.map(([k, l]) => ['sort', (s.sort === k ? '✓ ' : '　 ') + l, () => { store.set({ sort: k }); this.#apply(true); }]),
      ['list', s.view === 'list' ? '切换为书架视图' : '切换为列表视图', () => { store.set({ view: s.view === 'list' ? 'grid' : 'list' }); this.#applyView(); }],
      store.authed ? ['logout', '断开云端书库', async () => { await api.logout(); store.authed = false; localStorage.setItem('zb-authed', '0'); await store.refresh().catch(() => {}); location.reload(); }] : ['key', '打开云端书库…', () => this.#login()],
    ]);
  }
  #applyView() { this.root.classList.toggle('list-view', store.settings.view === 'list'); this.#apply(false); }

  #renderAccount() {
    this.ui.keyBtn.hidden = store.authed;
    this.#applyView();
  }
  #login() {
    const input = h('input', { class: 'key-input', type: 'password', placeholder: '书库钥匙', autocomplete: 'current-password', enterkeyhint: 'go', 'aria-label': '书库钥匙' });
    const msg = h('p', { class: 'key-msg' });
    const go = async () => {
      if (!input.value.trim()) return;
      try { await api.login(input.value.trim()); store.authed = true; localStorage.setItem('zb-authed', '1'); this.closeSheet(); toast('书库已打开'); await store.refresh(); this.render(); }
      catch (e) { msg.textContent = e.message || '没能打开'; input.select(); input.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-6px)' }, { transform: 'translateX(6px)' }, { transform: 'translateX(0)' }], { duration: 260 }); }
    };
    input.addEventListener('keydown', e => e.key === 'Enter' && go());
    this.openSheet(h('div', { class: 'login' }, h('div', { class: 'login-mark', html: icon('key') }), h('h3', null, '打开云端书库'), h('p', { class: 'sub' }, '输入一次，这台设备就会记住。阅读进度、书签与划线会在各端之间同步。'), input, msg, h('button', { class: 'btn wide', onclick: go }, '打开')), 'narrow');
    setTimeout(() => input.focus(), 120);
  }
  #renderWelcome() {
    this.ui.welcome.replaceChildren(
      h('div', { class: 'welcome-mark', 'aria-hidden': 'true' }),
      h('h2', null, '书架还空着'),
      h('p', null, '空着，正好可以放下一本书。'),
      h('div', { class: 'welcome-acts' },
        h('button', { class: 'btn', html: icon('key') + '<span>打开云端书库</span>', onclick: () => this.#login() }),
        h('button', { class: 'btn ghost', html: icon('file') + '<span>导入本地书籍</span>', onclick: e => this.#importMenu(e.currentTarget) })),
      h('p', { class: 'hint' }, isTouch ? '支持 PDF、EPUB、MOBI、TXT、Word 等格式' : '也可以直接把书籍文件或整个文件夹拖进来'));
  }

  // ---------- 事件 ----------
  #wire() {
    const ui = this.ui;
    const runSearch = debounce(() => this.#apply(true), 90);
    ui.q.addEventListener('input', () => { this.q = ui.q.value.trim(); ui.search.classList.toggle('has', !!this.q); runSearch(); });
    ui.q.addEventListener('keydown', e => {
      if (e.key === 'Escape') { ui.q.value = ''; this.q = ''; ui.search.classList.remove('has'); this.#apply(true); ui.q.blur(); }
      if (e.key === 'Enter') { const first = [...this.cards.values()].find(c => c.m && !c.el.hidden && c.el.parentNode); if (first) first.el.click(); }
      if (e.key === 'ArrowDown') { e.preventDefault(); $('.book:not([hidden])', ui.shelf)?.focus(); }
    });
    ui.search.addEventListener('focusin', () => this.root.classList.add('search-focus'));
    ui.search.addEventListener('focusout', () => setTimeout(() => { if (!ui.search.contains(document.activeElement)) this.root.classList.remove('search-focus'); }, 0));
    ui.qClear.onclick = () => { ui.q.value = ''; this.q = ''; ui.search.classList.remove('has'); this.#apply(true); ui.q.focus(); };
    ui.searchToggle.onclick = () => { this.root.classList.add('search-focus'); ui.q.focus(); };
    ui.addBtn.onclick = e => this.#importMenu(e.currentTarget);
    ui.pasteBtn.onclick = () => this.pasteImport();
    // 书架上直接粘贴（Ctrl+V / ⌘V）：文件管理器里复制的书、网页或编辑器里复制的文字都能放上书架
    document.addEventListener('paste', e => {
      if (this.root.hidden || document.documentElement.classList.contains('reading') || this.root.classList.contains('sheet-open')) return;
      if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable) return;
      e.preventDefault();
      fromDataTransfer(e.clipboardData).then(r => this.#importPasted(r));
    });
    ui.themeBtn.onclick = () => toggleNight();
    // 书架空白处、页头的右键：书架菜单（书、分类标签各有自己的菜单，已先处理）
    this.root.addEventListener('contextmenu', e => {
      if (e.defaultPrevented || this.root.hidden || document.documentElement.classList.contains('reading') || nativeWanted(e) || fromTouch(e)) return;
      if (e.target.closest('.lib-sheet, .menu, a[href]') || this.root.classList.contains('sheet-open')) return;
      e.preventDefault();
      this.#shelfMenu(e);
    });
    ui.moreBtn.onclick = e => this.#moreMenu(e.currentTarget);
    ui.keyBtn.onclick = () => this.#login();
    ui.scrim.onclick = () => this.closeSheet();
    this.#sheetDrag();
    document.addEventListener('keydown', e => {
      if (this.root.hidden || document.documentElement.classList.contains('reading')) return;
      if (e.key === 'Escape' && this.root.classList.contains('sheet-open')) { this.closeSheet(); return; }
      const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName);
      if ((e.key === '/' && !typing) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) { e.preventDefault(); ui.q.focus(); ui.q.select(); }
      if (!typing && !e.metaKey && !e.ctrlKey && /^[1-9]$/.test(e.key)) { const c = $$('.cat', ui.cats)[+e.key - 1]; c && this.setCat(c.dataset.cat); }
      if (!typing && ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key) && document.activeElement?.classList.contains('book')) { e.preventDefault(); gridNav(document.activeElement, e.key); }
    });
    // 拖入导入
    let depth = 0;
    const dz = ui.drop;
    addEventListener('dragenter', e => { if (![...e.dataTransfer.types].includes('Files') || document.documentElement.classList.contains('reading')) return; depth++; dz.classList.add('show'); });
    addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) dz.classList.remove('show'); });
    addEventListener('dragover', e => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
    addEventListener('drop', async e => {
      if (![...e.dataTransfer.types].includes('Files')) return;
      e.preventDefault(); depth = 0; dz.classList.remove('show');
      if (document.documentElement.classList.contains('reading')) return;
      this.import(await filesFromDrop(e.dataTransfer));
    });
    addEventListener('resize', debounce(() => this.#moveInk(false), 120));
    // 列表 sheet 下拉关闭
    let y0 = null;
    ui.sheet.addEventListener('pointerdown', e => { if (e.target.classList.contains('grab')) { y0 = e.clientY; ui.sheet.setPointerCapture(e.pointerId); ui.sheet.style.transition = 'none'; } });
    ui.sheet.addEventListener('pointermove', e => { if (y0 != null) ui.sheet.style.transform = `translateY(${Math.max(0, e.clientY - y0)}px)`; });
    ui.sheet.addEventListener('pointerup', e => { if (y0 == null) return; const dy = e.clientY - y0; y0 = null; ui.sheet.style.transition = ''; ui.sheet.style.transform = ''; if (dy > 80) this.closeSheet(); });
    // 头部随滚动收拢
    let lastY = 0;
    addEventListener('scroll', () => { const y = scrollY; this.root.classList.toggle('scrolled', y > 8); lastY = y; }, { passive: true });
  }
}

function closeBtn(fn) { return h('button', { class: 'ib sm', 'aria-label': '关闭', html: icon('close'), onclick: fn }); }

function genCover(b) {
  const t = b.title || '无题';
  const cjk = /[一-鿿]/.test(t);
  const short = t.replace(/[（(].*?[)）]/g, '').split(/[：:·—]/)[0].trim() || t;
  const vertical = cjk && short.length <= 9;
  return [h('div', { class: 'gen-frame' },
    h('div', { class: 'gen-title' + (vertical ? ' v' : '') + (short.length > 14 ? ' long' : '') }, vertical ? short : t),
    b.author ? h('div', { class: 'gen-author' }, b.author.split(/[·、,，]/)[0].trim()) : null,
    h('i', { class: 'gen-seal' }))];
}

function tilt(el) {
  let raf;
  el.addEventListener('pointermove', e => {
    const c = el.querySelector('.cover-wrap'); if (!c) return;
    const r = c.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width - .5, y = (e.clientY - r.top) / r.height - .5;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => { c.style.setProperty('--rx', (-y * 7).toFixed(2) + 'deg'); c.style.setProperty('--ry', (x * 9).toFixed(2) + 'deg'); c.style.setProperty('--gx', (x * 100 + 50).toFixed(1) + '%'); c.style.setProperty('--gy', (y * 100 + 50).toFixed(1) + '%'); });
  });
  el.addEventListener('pointerleave', () => { const c = el.querySelector('.cover-wrap'); c?.style.removeProperty('--rx'); c?.style.removeProperty('--ry'); });
}

function gridNav(el, key) {
  const all = [...el.parentNode.querySelectorAll('.book:not([hidden])')];
  const i = all.indexOf(el), r = el.getBoundingClientRect();
  let target;
  if (key === 'ArrowRight') target = all[i + 1];
  else if (key === 'ArrowLeft') target = all[i - 1];
  else {
    const dir = key === 'ArrowDown' ? 1 : -1;
    const cands = all.filter(x => { const q = x.getBoundingClientRect(); return dir > 0 ? q.top > r.bottom - 4 : q.bottom < r.top + 4; });
    target = cands.sort((a, b) => { const qa = a.getBoundingClientRect(), qb = b.getBoundingClientRect(); return Math.abs(qa.top - r.top) - Math.abs(qb.top - r.top) || Math.abs(qa.left - r.left) - Math.abs(qb.left - r.left); })[0];
    if (!target && dir < 0) { document.querySelector('.lib-search input')?.focus(); return; }
  }
  target?.focus();
  target?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

async function filesFromDrop(dt) {
  const out = [];
  const walk = async entry => {
    if (!entry) return;
    if (entry.isFile) out.push(await new Promise(r => entry.file(r, () => r(null))));
    else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) { const batch = await new Promise(r => reader.readEntries(r, () => r([]))); if (!batch.length) break; for (const e of batch) await walk(e); }
    }
  };
  const items = [...dt.items].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
  if (items.length) for (const e of items) await walk(e); else out.push(...dt.files);
  return out.filter(Boolean);
}

const TEMPLATE = `
<header class="lib-head">
  <div class="brand"><span class="seal" aria-label="知白">知<br>白</span><div class="brand-txt"><b>知白</b><span data-ref="greet"></span></div></div>
  <div class="lib-search" data-ref="search">
    ${icon('search')}
    <input data-ref="q" type="search" placeholder="书名、作者，或拼音首字母" autocomplete="off" enterkeyhint="search" aria-label="搜索书籍">
    <span class="count" data-ref="count"></span>
    <button class="ib sm q-clear" data-ref="qClear" aria-label="清除">${icon('close')}</button>
    <kbd>/</kbd>
  </div>
  <div class="lib-actions">
    <button class="ib mobile-only" data-ref="searchToggle" aria-label="搜索">${icon('search')}</button>
    <button class="ib" data-ref="keyBtn" aria-label="打开云端书库" title="打开云端书库">${icon('key')}</button>
    <button class="ib" data-ref="pasteBtn" aria-label="从粘贴板导入" title="从粘贴板导入（也可在书架上直接 Ctrl+V）">${icon('paste')}</button>
    <button class="ib" data-ref="addBtn" aria-label="导入书籍" title="导入书籍">${icon('plus')}</button>
    <button class="ib" data-ref="themeBtn" aria-label="日夜切换" title="日夜切换 (D)"><span class="sun">${icon('sun')}</span><span class="moon">${icon('moon')}</span></button>
    <button class="ib" data-ref="moreBtn" aria-label="更多" title="排序与视图">${icon('more')}</button>
  </div>
</header>
<main class="lib-main">
  <section class="hero" data-ref="hero" hidden></section>
  <nav class="cats" data-ref="cats" role="tablist" aria-label="分类"></nav>
  <section class="shelf" data-ref="shelf" aria-live="polite"></section>
  <div class="none" data-ref="none" hidden></div>
  <section class="welcome" data-ref="welcome" hidden></section>
  <footer class="lib-foot" data-ref="foot"></footer>
</main>
<div class="lib-scrim" data-ref="scrim"></div>
<section class="lib-sheet" data-ref="sheet" tabindex="-1"></section>
<div class="menu" data-ref="menu" role="menu"></div>
<div class="tray" data-ref="tray"><span></span><b><i></i></b></div>
<div class="drop" data-ref="drop"><div><div class="drop-ring"></div><p>松手，放上书架</p></div></div>`;
