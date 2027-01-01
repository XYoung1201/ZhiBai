// 阅读器外壳：沉浸式页面、隐现的工具栏、目录/书签/笔记、排版、书内搜索、划线、脚注、进度与多端续读
import { h, $, $$, icon, clamp, debounce, toast, fmtDuration, pct, relTime, isTouch, uid, esc, sleep } from './util.js';
import { store, api } from './store.js';
import { Pager } from './pager.js';
import { FlowDoc, FlowScroll } from './flow.js';
import { PdfDoc, PdfScroll } from './pdfdoc.js';
import { openFlowBook, decodeText } from './formats.js';
import { HtmlDoc, HtmlView, isRichPage } from './htmldoc.js';
import { pdfToBook } from './reflow.js';
import { selectionQuads, mergeImported, exportPdf, tidy } from './annot.js';
import { applyTheme, effectiveTheme, THEMES } from './theme.js';
import { fragmentToMarkdown, texOf, copyText, makeZip, saveBlob } from './mdcopy.js';
import { autoMode, autoFontSize, colsOf } from './layout.js';
import { source as cacheSource, fetchBook, prefetch, cachedBlob, lazyFile } from './cache.js';
import { remoteTextBook } from './remotetext.js';
import { checkFonts } from './fonts.js';
import { openMenu, closeMenu, nativeWanted, fromTouch } from './ctxmenu.js';

// 按需读块即可打开的格式（解析器只读用到的部分）
const LAZY = new Set(['epub', 'mobi', 'cbz']);

const TURNS = [['curl', '仿真'], ['cover', '覆盖'], ['slide', '平移'], ['fade', '淡入']];
const AUTO_PAGE_SEC = [0, 45, 28, 16];   // 自动翻页：每页停留秒数（慢 / 中 / 快）
const AUTO_SCROLL_PX = [0, 18, 32, 56];  // 自动滚动：每秒像素
const COLORS = [['y', '缃'], ['g', '青'], ['b', '黛'], ['r', '绛']];

export class Reader {
  constructor(root) {
    this.root = root;
    root.innerHTML = TEMPLATE;
    this.stage = $('.r-stage', root);
    this.ui = Object.fromEntries($$('[data-ref]', root).map(e => [e.dataset.ref, e]));
    this.#wire();
  }

  // ================= 自动排版 =================
  // 「方式」与「字号」可设为自动：按设备类型、浏览器与窗口大小决定，窗口一变就重新判断
  #env() { return { width: innerWidth, height: innerHeight, touch: isTouch, ua: navigator.userAgent, kind: this.doc?.kind }; }
  #auto() { return autoMode(this.#env()); }
  #isScroll() { if (this.doc?.kind === 'html') return true; const m = store.settings.mode; return m === 'scroll' || (m !== 'paged' && this.#auto().mode === 'scroll'); }
  #fontSize() { const s = store.settings; return s.fontAuto ? autoFontSize(this.#env()) : s.fontSize; }
  #eff() {
    const s = store.settings;
    return { ...s, fontSize: this.#fontSize(), turn: this.#isScroll() ? 'scroll' : (s.turn === 'scroll' ? 'curl' : s.turn) };
  }
  #setSize(v) { store.set({ fontSize: clamp(v, 14, 30), fontAuto: false }); }

  // ================= 打开 / 关闭 =================
  async open(book, { onFirstPaint, pdf } = {}) {
    const token = this.token = uid();
    this.loadCtl?.abort();
    const ctl = this.loadCtl = new AbortController();
    this.book = book;
    this.root.hidden = false;
    this.root.classList.remove('chrome', 'ended');
    this.root.classList.add('loading');
    this.ui.title.textContent = book.title;
    this.ui.sub.textContent = book.author || '';
    this.#loadStatus('');
    this.ui.loadCancel.textContent = '取消';
    this.#closeSheets();
    document.documentElement.classList.add('reading');
    applyTheme(store.settings);
    this.#applyType();
    // 取书较慢时先把加载页（进度与「取消」）亮出来，不让开书动画一直挡着
    const slow = setTimeout(() => onFirstPaint?.(), 700);
    try {
      const doc = await this.#load(book, token, pdf, ctl.signal);
      if (token !== this.token) { doc.destroy?.(); return; }
      this.doc = doc;
      this.root.dataset.kind = doc.kind;
      this.notes = store.state(book.id).notes?.items || [];
      doc.setNotes(this.notes);
      this.toc = doc.kind === 'pdf' ? await doc.toc() : doc.book.toc;
      let saved = store.state(book.id).progress?.pos;
      if (doc.book?.reflow && saved && saved.s == null && saved.page != null) { this.#layoutDoc(); saved = await doc.book.anchorOfPage(doc, saved.page); }
      // 同一篇长文在「网页」与「重排」之间切换过：两种位置记法不同，按进度换算
      if (book.format === 'html' && saved && !!saved.web !== (doc.kind === 'html')) { this.#layoutDoc(); saved = await doc.anchorOfProgress(store.state(book.id).progress?.pct || 0); }
      await this.#mountView(saved);
      if (token !== this.token) return;
      this.root.classList.remove('loading');
      onFirstPaint?.();
      checkFonts();
      this.#startSession();
      this.#scanAnnots();
      if (doc.kind === 'pdf' && cropOn()) doc.computeCrop(this.anchor?.page).then(() => { if (this.doc === doc && doc.crop && !this.#isScroll()) this.#mountView(this.anchor); });
      if (doc.kind === 'flow') setTimeout(() => doc.ensureSizes().then(() => this.doc === doc && this.#updateUI()), 300);
      this.#hint();
      if (doc.kind === 'html') this.#chrome(true); // 网页铺满全屏，先让人看见工具栏在哪；一滚动就收起
    } catch (e) {
      if (token !== this.token || e.name === 'AbortError') return;
      console.error(e);
      this.#loadStatus(); this.ui.loadMsg.textContent = '这本书没能打开：' + (e.message || e);
      this.root.classList.add('failed');
      this.ui.loadCancel.textContent = '回到书架';
      onFirstPaint?.();
      throw e;
    } finally { clearTimeout(slow); }
  }

  async #load(book, token, reuse, signal) {
    const fmt = book.format;
    const progress = (f, what = '取书') => { if (token === this.token) this.#loadStatus(`正在${what}`, f); };
    // 取书进度：百分比、已取 / 总量、速度
    const meter = loadMeter();
    const bytes = (got, total) => { if (token !== this.token) return; const m = meter(got); this.#loadStatus('正在取书', total ? got / total : null, (total ? `${fmtMB(got)} / ${fmtMB(total)}` : fmtMB(got)) + speedOf(m.speed)); };
    if (fmt === 'pdf') {
      let pdf = reuse;
      if (!pdf && book.local) { const blob = await store.localFile(book.id); if (blob) pdf = await PdfDoc.open({ data: new Uint8Array(await blob.arrayBuffer()) }, { signal }); }
      // 云端 PDF：从本机分块缓存按需读，缺的块才联网；打开后空闲时在后台把整本补齐
      if (!pdf && book.size) {
        const src = await cacheSource(book, api.fileUrl(book.id));
        let off;
        if (!src.done) {
          src.warm(signal);
          // PDF 只取打开要用的部分：显示已取多少，以及整本缓存了几成
          off = src.onProgress(got => token === this.token && this.#loadStatus('正在取书', null, `已取 ${fmtMB(got)} · 全书 ${fmtMB(src.size)}` + speedOf(meter(got).speed)));
          this.#loadStatus('正在取书', null, `全书 ${fmtMB(src.size)}`);
        }
        try { pdf = await PdfDoc.open({ blocks: src }, { signal }); } finally { off?.(); }
        // 整本还在云端：遍历全书的活（扫自带批注）等后台补齐后再做，不和翻页抢带宽
        if (!src.done) { pdf.whenLocal = () => src.whenDone(); pdf.isLocal = () => src.done; }
        this.#loadStatus('正在排版');
        prefetch(src);
      }
      if (!pdf) pdf = await PdfDoc.open({ url: api.fileUrl(book.id) }, { onProgress: progress, signal });
      if (!book.cover && !book.localCover) pdf.coverBlob().then(c => c && store.saveCover(book.id, c).then(() => store.emit('books'))).catch(() => {});
      if (!store.pref(book.id).reflow) return pdf;
      const fb = await pdfToBook(pdf, book, f => progress(f, '重排'));
      if (fb.chars < pdf.n * 8) { // 几乎没有文字：其实是扫描版
        store.setPref(book.id, { reflow: false }); toast('这份 PDF 是扫描图像，已回到原版'); return pdf;
      }
      return new FlowDoc(fb, this.stage);
    }
    let blob = book.local ? await store.localFile(book.id) : null;
    // 云端书还没整本缓存时不等整本：EPUB / MOBI / CBZ 读到哪取到哪，TXT 由服务器按章下发；后台再把整本补齐
    if (!blob && book.size && !book.local) {
      const src = await cacheSource(book, api.fileUrl(book.id));
      if (!src.done && LAZY.has(fmt)) {
        src.warm(signal); // zip 的目录在文件尾，书的开头在文件头：两头同时取
        const meterOff = src.onProgress(got => token === this.token && this.#loadStatus('正在取书', null, `已取 ${fmtMB(got)} · 全书 ${fmtMB(src.size)}` + speedOf(meter(got).speed)));
        this.#loadStatus('正在取书', null, `全书 ${fmtMB(src.size)}`);
        try {
          const fb = await openFlowBook(lazyFile(src, book.name || book.path || ('book.' + fmt)), { name: book.name || book.path || ('book.' + fmt), format: fmt, title: book.title, author: book.author });
          fb.whenLocal = () => src.whenDone();
          if (!book.cover && !book.localCover) fb.getCover?.().then(c => c && store.saveCover(book.id, c).then(() => store.emit('books'))).catch(() => {});
          prefetch(src);
          return new FlowDoc(fb, this.stage);
        } finally { meterOff(); }
      }
      if (!src.done && fmt === 'txt') {
        this.#loadStatus('正在取书');
        try {
          const fb = await remoteTextBook(book, { at: store.state(book.id).progress?.pos?.s || 0, src, signal });
          fb.format = fmt;
          prefetch(src);
          return new FlowDoc(fb, this.stage);
        } catch (e) { if (e.name === 'AbortError') throw e; console.warn('按章取 TXT 失败，改为整本取', e); }
      }
    }
    if (!blob) blob = await fetchBook(book, api.fileUrl(book.id), { onProgress: bytes, signal });
    if (!blob) blob = await fetchWithProgress(api.fileUrl(book.id), (f, got, total) => bytes(got, total), signal);
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
    this.#loadStatus('正在排版');
    await sleep(0); // 让文字先画出来，再开始解析
    // HTML 长文：自带样式、脚本、图形的网页按原样展示；纯文字的片段，或读者选了「重排」时，走流式排版
    if (fmt === 'html') {
      const html = decodeText(await blob.arrayBuffer()), reflow = store.pref(book.id).reflow ?? !isRichPage(html);
      if (!reflow) return new HtmlDoc(html, { title: book.title, author: book.author });
    }
    const fb = await openFlowBook(blob, { name: book.name || book.path || ('book.' + fmt), format: fmt, title: book.title, author: book.author });
    if (!book.cover && !book.localCover) fb.getCover?.().then(c => c && store.saveCover(book.id, c).then(() => store.emit('books')));
    return new FlowDoc(fb, this.stage);
  }

  // 加载页文字：label；frac 为 0–1 时画进度条并显示百分比；sub 是下面一行小字（已取多少、速度）
  #loadStatus(label = '', frac = null, sub = '') {
    const pctOn = frac != null && frac >= 0 && frac < 1;
    this.ui.loadMsg.textContent = label + (pctOn ? ` ${Math.floor(frac * 100)}%` : label ? '…' : '');
    this.ui.loadBar.hidden = !pctOn;
    if (pctOn) this.ui.loadBar.firstChild.style.width = (frac * 100).toFixed(1) + '%';
    this.ui.loadSub.textContent = sub;
  }

  async #mountView(anchor) {
    const old = this.view;
    try { await this.#mountNew(anchor); } finally { if (old && old !== this.view) old.destroy(); }
  }
  async #mountNew(anchor) {
    const s = this.#eff(), doc = this.doc;
    const scroll = s.turn === 'scroll';
    this.mounted = { scroll, fs: s.fontSize };
    this.root.classList.toggle('scrolling', scroll);
    const onTap = (zone, e) => this.#onTap(zone, e);
    if (doc.kind === 'pdf') {
      const page = anchor?.page ?? 0;
      if (scroll) {
        this.view = new PdfScroll(doc, this.stage, { onChange: (p, frac) => this.#onPos({ page: p, frac }), onTap, onZoom: z => this.#onZoom(z) });
        await this.view.open(page, anchor?.frac || 0);
      } else {
        this.#layoutDoc();
        this.view = new Pager(this.stage, doc, { effect: s.turn, onChange: pos => this.#onPos({ page: doc.pageOf(pos) }, pos), onTap, onEdge: d => this.#onEdge(d) });
        await this.view.open(doc.posOf(page));
      }
    } else if (doc.kind === 'html') {
      this.lastSize = this.stage.clientWidth + 'x' + this.stage.clientHeight;
      this.view = new HtmlView(doc, this.stage, {
        onChange: a => { if (this.view?.doc === doc) this.#onPos(a); },
        onToc: toc => { this.toc = toc; if (this.sheet === 'toc') this.#renderTocPanel(); },
        onLive: moved => { this.lastActive = Date.now(); if (this.autoT) this.#stopAuto(); if (moved && !this.sheet) this.#chrome(false); },
        onTap: () => this.#onTap(0),
        onKey: (key, mod) => this.#key({ key, ctrlKey: mod, target: this.root, preventDefault() {} }),
        onJump: a => this.#offerReturn(a),
        onLink: (href, raw) => /^(https?:|mailto:)/i.test(raw) || raw.startsWith('//') ? this.#openExternal(raw.startsWith('//') ? 'https:' + raw : href) : toast('这个链接指向原网站里的其他文件，书里没有收录'),
        onNote: (id, rc) => { const n = this.notes.find(x => x.id === id); if (n) this.#showNoteFor(n, rc); },
        onSelect: (sel, rc) => { if (this.editing) return; if (!sel) { this.ui.selPop.classList.remove('show'); return; } this.sel = sel; this.#showSelPop(null, rc); },
      });
      await this.view.open(anchor);
    } else {
      const a = anchor && anchor.s != null ? anchor : { s: 0, o: 0 };
      if (scroll) {
        this.view = new FlowScroll(doc, this.stage, { onChange: a => this.#onPos(a), onTap, onLink: (l, e) => this.#onLink(l, e) });
        this.#layoutDoc();
        await this.view.open(a);
      } else {
        this.#layoutDoc();
        this.view = new Pager(this.stage, doc, { effect: s.turn, onChange: async pos => this.#onPos(await doc.anchorOf(pos), pos), onTap, onEdge: d => this.#onEdge(d), onLink: (l, e) => this.#onLink(l, e) });
        await this.view.open(await doc.posOf(a));
      }
    }
    this.root.classList.toggle('spread', !!this.doc?.L?.spread && !scroll);
    this.root.dataset.cols = scroll ? 1 : this.doc?.L?.cols || 1;
  }

  #onZoom(z) {
    this.ui.zoomVal.textContent = Math.round(z * 100) + '%';
    this.root.classList.add('zooming'); clearTimeout(this.zoomT);
    this.zoomT = setTimeout(() => this.root.classList.remove('zooming'), 1600);
  }
  #insets() {
    const cs = getComputedStyle(this.ui.probe);
    return { top: parseFloat(cs.paddingTop) || 0, bottom: parseFloat(cs.paddingBottom) || 0 };
  }
  #layoutDoc() {
    const W = this.stage.clientWidth, H = this.stage.clientHeight;
    this.lastSize = W + 'x' + H;
    this.doc.setLayout(W, H, this.#eff(), this.#insets());
  }

  async close() {
    this.token = null;
    this.loadCtl?.abort(); this.loadCtl = null;
    this.#stopAuto(true); this.#stopTts(true);
    this.#endSession();
    this.#saveNow();
    this.#closeSheets(); this.#hideSel(); this.ui.notePop.classList.remove('show'); this.ui.ret.classList.remove('show'); this.#closeEditor(null);
    this.annScan?.abort();
    this.view?.destroy(); this.view = null;
    this.doc?.destroy?.(); this.doc = null;
    this.root.hidden = true;
    this.root.classList.remove('chrome', 'loading', 'failed', 'ended', 'spread', 'scrolling');
    document.documentElement.classList.remove('reading');
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    applyTheme(store.settings);
  }

  // ================= 位置 =================
  #onPos(anchor, pos) {
    if (!this.doc) return;
    if (this.doc.book?.reflow && anchor?.s != null) anchor = { ...anchor, page: this.doc.book.pageAt(this.doc, anchor) };
    this.anchor = anchor; this.pos = pos;
    this.lastActive = Date.now();
    this.#updateUI();
    this.#save();
    if (this.doc.kind === 'pdf' && this.view instanceof Pager) for (const f of this.view.cur?.faces || []) this.doc.textLayer(f);
  }
  #progress() {
    const a = this.anchor; if (!a) return 0;
    if (this.doc.kind === 'pdf') return this.doc.n <= 1 ? 1 : clamp((a.page + (a.frac || 0)) / (this.doc.n - 1), 0, 1);
    return this.doc.progressOf(a);
  }
  #label() {
    const a = this.anchor; if (!a) return '';
    if (this.doc.kind === 'pdf') {
      const pages = this.view instanceof Pager ? this.doc.pagesOf(this.view.pos).filter(p => p >= 0 && p < this.doc.n) : [a.page];
      return `第 ${pages.map(p => p + 1).join('–')} 页`;
    }
    return this.doc.sectionTitle(a.s);
  }
  #save = debounce(() => this.#saveNow(), 700);
  #saveNow() {
    if (!this.book || !this.anchor || !this.doc) return;
    const p = this.#progress();
    store.setProgress(this.book.id, { pos: this.anchor, pct: p, label: this.#label(), total: this.doc.kind === 'pdf' ? this.doc.n : undefined });
  }
  #updateUI() {
    if (!this.anchor || !this.doc) return;
    const p = this.#progress();
    if (!this.scrubbing) { this.ui.range.value = Math.round(p * 1000); this.ui.range.style.setProperty('--v', +this.ui.range.value / 1000); }
    const label = this.#label();
    this.ui.sub.textContent = this.doc.kind === 'pdf' ? `${label} · 共 ${this.doc.n} 页` : this.doc.book.reflow && this.anchor.page != null ? `${label} · 原书第 ${this.anchor.page + 1} 页` : label;
    this.ui.hudL.textContent = this.doc.kind === 'pdf' ? '' : (this.view instanceof Pager ? '' : label);
    this.ui.hudR.textContent = this.doc.kind === 'pdf' ? `${(this.anchor.page ?? 0) + 1} / ${this.doc.n}` : pct(p);
    this.#updateMark();
    if (this.sheet === 'toc') this.#markCurrentToc();
  }

  async go(anchor, { remember = true } = {}) {
    if (!this.view || !anchor) return;
    if (remember && this.anchor) this.#offerReturn(this.anchor);
    if (this.doc.kind === 'flow' && anchor.web) anchor = await this.doc.anchorOfProgress(anchor.y || 0);
    if (this.doc.book?.reflow && anchor.s == null && anchor.page != null) anchor = await this.doc.book.anchorOfPage(this.doc, anchor.page);
    if (this.doc.kind === 'pdf') {
      if (anchor.page == null) return;
      if (this.view instanceof Pager) await this.view.go(this.doc.posOf(anchor.page));
      else await this.view.go(anchor.page);
    } else if (this.view instanceof Pager) await this.view.go(await this.doc.posOf(anchor));
    else await this.view.go(anchor);
  }
  turn(dir) { this.#hideSel(); return this.view?.turn(dir); }

  #offerReturn(from) {
    const pill = this.ui.ret;
    this.returnTo = from;
    const label = this.doc.kind === 'html' ? this.doc.titleAt(from.y || 0) : this.doc.kind === 'pdf' ? `第 ${from.page + 1} 页` : this.doc.sectionTitle(from.s);
    pill.innerHTML = `${icon('undo')}<span>回到 ${esc(label.slice(0, 18))}</span>`;
    pill.classList.add('show');
    clearTimeout(this.retT); this.retT = setTimeout(() => pill.classList.remove('show'), 7000);
  }

  // ================= 交互 =================
  #onTap(zone, e) {
    const mark = e?.target?.closest?.('mark.hl');
    if (mark && !this.root.classList.contains('chrome')) { const n = this.notes.find(x => x.id === mark.dataset.id); if (n) { this.#showNoteFor(n, mark.getBoundingClientRect()); return; } }
    const ann = e && this.doc?.kind === 'pdf' && !this.root.classList.contains('chrome') ? document.elementsFromPoint(e.clientX, e.clientY).find(el => el.matches?.('.ann-q, .ann-pin, .ann-box')) : null;
    if (ann) { const n = this.notes.find(x => x.id === ann.dataset.id); if (n) { this.#showNoteFor(n, ann.getBoundingClientRect()); return; } }
    const tex = e?.target?.closest?.('[data-tex]');
    if (tex && !this.sheet && !this.ui.notePop.classList.contains('show')) {
      copyText(texOf(tex)).then(ok => { toast(ok ? '公式已复制' : '复制失败，请长按选中后复制'); });
      tex.classList.add('copied'); setTimeout(() => tex.classList.remove('copied'), 700);
      return;
    }
    if (this.ui.notePop.classList.contains('show')) { this.ui.notePop.classList.remove('show'); return; }
    if (this.autoT || this.tts) { this.#stopAuto(); this.#stopTts(); return; }
    if (this.sheet) { this.#closeSheets(); return; }
    if (this.root.classList.contains('chrome')) { this.#chrome(false); return; }
    if (this.view instanceof Pager && zone) { this.turn(zone); return; }
    if (!(this.view instanceof Pager) && zone && this.doc?.kind === 'flow') { this.turn(zone); return; }
    this.#chrome(true);
  }
  #chrome(on) {
    this.root.classList.toggle('chrome', on);
    if (on) { this.#updateUI(); this.ui.range.focus({ preventScroll: true }); this.ui.range.blur(); }
  }
  #onEdge(dir) {
    if (dir < 0) { toast('已是第一页'); return; }
    this.#stopAuto(true); this.#stopTts(true);
    this.#saveNow();
    this.#showEnd();
  }
  #showEnd() {
    const id = this.book.id;
    const total = store.readingTime(id);
    const days = new Set(Object.values(store.state(id).stats || {}).flatMap(d => Object.keys(d))).size;
    this.ui.endStats.textContent = total > 60 ? `前后读了 ${fmtDuration(total)}${days > 1 ? `，跨越 ${days} 天` : ''}。` : '';
    this.root.classList.add('ended');
    store.setProgress(id, { ...store.state(id).progress, pct: 1, finished: true });
  }

  async #onLink(a, e) {
    const href = a.getAttribute('href') || '';
    if (/^(https?:|mailto:)/i.test(href)) { this.#openExternal(href); return; }
    if (this.doc.kind !== 'flow') return;
    const from = +(a.closest('.flow-content')?.dataset.s ?? this.anchor?.s ?? 0);
    const r = await this.doc.book.resolveLink(href, from);
    if (!r) return;
    let target = r;
    if (r.selector && r.offset == null) {
      const t = await this.doc.tpl(r.s); const el = t.el.querySelector(r.selector);
      target = { s: r.s, offset: el ? this.doc.offsetIn(t.el, el, 0) : 0, text: el?.closest('p,li,aside,div')?.textContent?.trim() };
    }
    const isNote = a.matches('[epub\\:type~="noteref"],[role="doc-noteref"]') || /^[\[\(（]?\s*[\d①-⑳*†‡]+\s*[\]\)）]?$/.test(a.textContent.trim());
    if (isNote && target.text && target.text.length < 900) { this.#notePop(a, target.text, () => this.go({ s: target.s, o: target.offset })); return; }
    this.go({ s: target.s, o: target.offset || 0 });
  }
  #openExternal(href) { if (confirm('在新标签页打开外部链接？\n' + href)) window.open(href, '_blank', 'noopener'); }
  #notePop(anchorEl, text, onJump) {
    const pop = this.ui.notePop;
    pop.replaceChildren(h('div', { class: 'np-text' }, text), onJump ? h('button', { class: 'np-jump', onclick: () => { pop.classList.remove('show'); onJump(); } }, '跳到原处') : null);
    this.#placePop(pop, anchorEl.getBoundingClientRect());
    pop.classList.add('show');
  }
  #placePop(pop, rc) {
    const W = innerWidth, H = innerHeight;
    pop.style.visibility = 'hidden'; pop.classList.add('show');
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    pop.classList.remove('show'); pop.style.visibility = '';
    let x = clamp(rc.left + rc.width / 2 - pw / 2, 12, W - pw - 12);
    let y = rc.top - ph - 12; let below = false;
    if (y < 12) { y = rc.bottom + 12; below = true; }
    if (y + ph > H - 12) y = H - ph - 12;
    pop.style.left = x + 'px'; pop.style.top = y + 'px';
    pop.classList.toggle('below', below);
    pop.style.setProperty('--ax', clamp(rc.left + rc.width / 2 - x, 16, pw - 16) + 'px');
  }

  // ================= 右键菜单 =================
  // 右键点在哪儿，菜单就先给那儿能做的事：选中的文字 → 划线/笔记/复制/搜索；划线 → 换色/笔记/删除；
  // 链接、插图、公式各有几项；下面再跟上本书常用的操作（书签、目录、排版、夜读、全屏……）。
  #ctxMenu(e) {
    if (this.root.hidden || !this.doc || nativeWanted(e) || fromTouch(e)) return;
    if (!this.stage.contains(e.target) && e.target !== this.root && !e.target.closest?.('.r-hud, .r-dim, .r-ribbon')) return;
    e.preventDefault();
    this.sel = null; this.#onSelection.flush(); this.#hideSel(); this.ui.notePop.classList.remove('show');
    const items = [], flow = this.doc.kind === 'flow', pdf = this.doc.kind === 'pdf';
    const sel = getSelection(), hasSel = sel && !sel.isCollapsed && sel.toString().trim() && this.sel && this.stage.contains(sel.anchorNode);
    const swatches = (label, on, run) => ({ label, swatches: COLORS.map(([c, name]) => ({ cls: 'c-' + c, title: name, on: on === c, run: () => run(c) })) });
    // 选中的文字
    if (hasSel) {
      const sl = this.sel, short = sl.text.replace(/\s+/g, ' ').slice(0, 16) + (sl.text.length > 16 ? '…' : '');
      items.push(
        { head: `「${short}」` },
        swatches('划线', null, c => { this.sel = sl; this.#addNote(c); }),
        { icon: 'note', label: '划线并写笔记…', run: () => { this.sel = sl; this.#addNote('y', true); } },
        { icon: 'copy', label: '复制', kbd: navigator.platform.startsWith('Mac') ? '⌘C' : 'Ctrl+C', run: async () => { toast((await copyText(sl.md || sl.text)) ? '已复制' : '复制失败'); getSelection()?.removeAllRanges(); } },
        { icon: 'search', label: '在书中搜索', run: () => { getSelection()?.removeAllRanges(); this.#openSearch(sl.text.slice(0, 30)); } });
    }
    // 已有的划线 / PDF 批注
    const mark = !hasSel && e.target.closest?.('mark.hl');
    const ann = !hasSel && !mark && pdf ? document.elementsFromPoint(e.clientX, e.clientY).find(el => el.matches?.('.ann-q, .ann-pin, .ann-box')) : null;
    const n = (mark || ann) && this.notes.find(x => x.id === (mark || ann).dataset.id);
    if (n) {
      const drawing = n.kind === 'pdf' && !n.quads && n.type !== 'Text' && n.type !== 'FreeText';
      const snip = (n.text || n.note || '').replace(/\s+/g, ' ');
      items.push(
        { head: snip ? `「${snip.slice(0, 16)}${snip.length > 16 ? '…' : ''}」` : '批注' },
        drawing ? null : swatches('换颜色', n.color, c => this.#updateNote(n, { color: c })),
        { icon: 'note', label: n.note ? '修改笔记…' : '写笔记…', run: async () => { const r = await this.#editNote(n); if (r) this.#updateNote(n, r); } },
        { icon: 'copy', label: n.note ? '复制原文和笔记' : '复制原文', run: async () => toast((await copyText([n.text, n.note].filter(Boolean).join('\n\n'))) ? '已复制' : '复制失败') },
        { icon: 'trash', label: n.aid ? '删除这条批注' : '删除划线', danger: true, run: () => { this.#removeNote(n); toast('已删除'); } },
        '-');
    }
    // 链接
    const a = !hasSel && e.target.closest?.('a[href]');
    if (a) {
      const href = a.getAttribute('href') || '', ext = /^(https?:|mailto:)/i.test(href);
      items.push(
        { icon: ext ? 'link' : 'jump', label: ext ? '在新标签页打开链接' : '跳到链接处', run: () => ext ? window.open(href, '_blank', 'noopener') : this.#onLink(a, e) },
        ext ? { icon: 'copy', label: '复制链接地址', run: async () => toast((await copyText(href)) ? '链接已复制' : '复制失败') } : null,
        '-');
    }
    // 插图
    const img = !hasSel && e.target.closest?.('img, svg image');
    const src = img && (img.currentSrc || img.src || img.getAttribute('href'));
    if (src) items.push(
      { icon: 'expand', label: '在新标签页查看图片', run: () => window.open(src, '_blank', 'noopener') },
      { icon: 'download', label: '保存图片', run: async () => { try { const bl = await (await fetch(src)).blob(); saveBlob(bl, `${this.book.title}-插图.${(bl.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/\+.*/, '')}`); } catch { toast('保存失败'); } } },
      '-');
    // 公式
    const tex = !hasSel && e.target.closest?.('[data-tex]');
    if (tex) items.push({ icon: 'copy', label: '复制公式（LaTeX）', run: async () => toast((await copyText(texOf(tex))) ? '公式已复制' : '复制失败') }, '-');

    // 选中文字、点在划线上：只给这几项，菜单短一些
    if (hasSel || n) { openMenu(items, { x: e.clientX, y: e.clientY }); return; }
    // 本书常用
    const marked = !!this.#isMarkedHere();
    const canTts = flow && 'speechSynthesis' in window;
    const canFull = !this.ui.fullBtn.hidden;
    const night = effectiveTheme(store.settings) === 'ink';
    const scroll = !(this.view instanceof Pager);
    items.push(
      !a && !src && !tex ? { head: this.book.title } : null,
      scroll ? null : { icon: 'back', label: '上一页', kbd: '←', run: () => this.turn(-1) },
      scroll ? null : { icon: 'chevron', label: '下一页', kbd: '→', run: () => this.turn(1) },
      { icon: marked ? 'bookmarkFill' : 'bookmark', label: marked ? '移除本页书签' : '为本页加书签', kbd: 'B', run: () => this.toggleMark() },
      '-',
      { icon: 'toc', label: '目录', kbd: 'T', run: () => { this.#tab = 'toc'; this.#openSheet('toc'); } },
      { icon: 'layers', label: '书签与笔记', run: () => { this.#tab = 'notes'; this.#openSheet('toc'); } },
      { icon: 'search', label: '书内搜索', kbd: '/', run: () => this.#openSearch() },
      { icon: 'jump', label: '跳转', sub: [
        { icon: 'back', label: pdf ? '上一章节' : '上一章', run: () => this.#jumpChapter(-1) },
        { icon: 'chevron', label: pdf ? '下一章节' : '下一章', run: () => this.#jumpChapter(1) },
        '-',
        { icon: 'undo', label: '回到开头', run: () => this.go(pdf ? { page: 0 } : { s: 0, o: 0 }) },
        { icon: 'jump', label: '跳到页码或百分比…', run: () => this.#openSheet('more') },
      ] },
      '-',
      { icon: 'type', label: '阅读设置', run: () => this.#openSheet('type') },
      flow ? { icon: 'plus', label: '字号放大', kbd: '+', run: () => this.#setSize(this.#fontSize() + 1) } : null,
      flow ? { icon: 'minus', label: '字号缩小', kbd: '-', run: () => this.#setSize(this.#fontSize() - 1) } : null,
      !flow && this.view?.setZoom ? { icon: 'zoomIn', label: '缩放', sub: [
        { icon: 'zoomIn', label: '放大', kbd: '+', run: () => this.view.setZoom(this.view.zoom * 1.2) },
        { icon: 'zoomOut', label: '缩小', kbd: '-', run: () => this.view.setZoom(this.view.zoom / 1.2) },
        { icon: 'expand', label: '适应宽度', kbd: '0', run: () => this.view.fitWidth?.() },
      ] } : null,
      { icon: night ? 'sun' : 'moon', label: night ? '换回日间' : '夜读', kbd: 'D', run: () => toggleNight() },
      canFull ? { icon: document.fullscreenElement ? 'shrink' : 'expand', label: document.fullscreenElement ? '退出全屏' : '全屏', kbd: 'F', run: () => this.#fullscreen() } : null,
      '-',
      { icon: 'auto', label: this.autoT ? '停止自动翻页' : '自动翻页', kbd: 'A', run: () => this.autoT ? this.#stopAuto() : this.#startAuto() },
      canTts ? { icon: 'volume', label: this.tts ? '停止听书' : '听书', run: () => this.tts ? this.#stopTts() : this.#startTts() } : null,
      { icon: 'page', label: this.root.classList.contains('chrome') ? '隐藏工具栏' : '显示工具栏', kbd: 'M', run: () => this.#chrome(!this.root.classList.contains('chrome')) },
      '-',
      { icon: 'more', label: '这本书', sub: [
        { icon: 'link', label: '复制这本书的链接', run: async () => toast((await copyText(bookLink(this.book))) ? '已复制这本书的链接' : '复制失败') },
        { icon: 'download', label: '下载原书', run: () => this.#downloadOriginal() },
        this.notes.some(x => !x.del) ? { icon: 'note', label: '导出笔记', run: () => this.#exportNotes() } : null,
        { icon: 'stats', label: '阅读统计…', run: () => this.#openSheet('more') },
      ].filter(Boolean) },
      { icon: 'back', label: '回到书架', kbd: 'Esc', run: () => this.onExit?.() },
    );
    openMenu(items, { x: e.clientX, y: e.clientY, note: '按住 Shift 再右键，可用浏览器自带的菜单' });
  }

  // ================= 划线与笔记 =================
  #onSelection = debounce(() => {
    if (!this.doc || this.root.hidden || this.editing) return;
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) { this.#hideSel(); return; }
    const range = sel.getRangeAt(0);
    if (this.doc.kind === 'pdf') { this.#onPdfSelection(sel, range); return; }
    const root = (range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer)?.closest?.('.flow-content');
    if (!root || !this.stage.contains(root)) return;
    const endRoot = (range.endContainer.nodeType === 3 ? range.endContainer.parentElement : range.endContainer)?.closest?.('.flow-content');
    const s = +root.dataset.s;
    const a = this.doc.offsetIn(root, range.startContainer, range.startOffset);
    let b = endRoot && +endRoot.dataset.s === s ? this.doc.offsetIn(endRoot, range.endContainer, range.endOffset) : a + sel.toString().length;
    if (b <= a) return;
    this.sel = { s, a, b, text: sel.toString().trim().slice(0, 2000), md: this.book.format === 'md' ? fragmentToMarkdown(range.cloneContents()) : null };
    this.#showSelPop(range);
  }, 260);
  // PDF：选区落在某页文字层上，换算成该页的高亮四边形
  #onPdfSelection(sel, range) {
    const node = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
    const layer = node?.closest?.('.textLayer'), wrap = layer?.closest('.pdf-page');
    if (!wrap || !this.stage.contains(wrap)) return;
    const page = +wrap.dataset.page, vp1 = this.doc.vp1(page);
    const quads = vp1 ? selectionQuads(range, layer, vp1) : [];
    if (!quads.length) return;
    this.sel = { pdf: true, page, quads, text: tidy(sel.toString()).slice(0, 2000) };
    this.#showSelPop(range);
  }
  #showSelPop(range, rect) {
    const pop = this.ui.selPop;
    pop.replaceChildren(
      ...COLORS.map(([c, name]) => h('button', { class: 'sw c-' + c, title: name, 'aria-label': '划线：' + name, onclick: () => this.#addNote(c) })),
      h('span', { class: 'sep' }),
      h('button', { class: 'pb', html: icon('note') + '<span>笔记</span>', onclick: () => this.#addNote('y', true) }),
      h('button', { class: 'pb', html: icon('copy') + '<span>复制</span>', onclick: () => { copyText(this.sel.md || this.sel.text); toast('已复制'); this.#hideSel(true); } }),
      h('button', { class: 'pb', html: icon('search') + '<span>搜索</span>', onclick: () => { const q = this.sel.text.slice(0, 30); this.#hideSel(true); this.#openSearch(q); } }),
    );
    const rc = rect || range.getClientRects()[0] || range.getBoundingClientRect();
    this.#placePop(pop, rc);
    pop.classList.add('show');
  }
  #hideSel(clear) { this.ui.selPop.classList.remove('show'); if (clear) { getSelection()?.removeAllRanges(); this.view?.clearSel?.(); } }
  async #addNote(color, withNote) {
    const sl = this.sel; if (!sl) return;
    let n;
    if (sl.pdf) n = { id: uid(), kind: 'pdf', type: 'Highlight', page: sl.page, quads: sl.quads, color, text: sl.text, note: '', label: `第 ${sl.page + 1} 页`, t: Date.now() };
    else {
      n = { id: uid(), s: sl.s, a: sl.a, b: sl.b, color, text: sl.text, note: '', label: this.doc.sectionTitle(sl.s), t: Date.now() };
      if (sl.web) Object.assign(n, { web: true, y: sl.y });
      if (this.doc.book?.reflow) n.page = this.doc.book.pageAt(this.doc, { s: sl.s, o: sl.a });
    }
    this.#hideSel(true);
    if (withNote) {
      const r = await this.#editNote(n, { fresh: true });
      if (!r) return;
      Object.assign(n, r);
    }
    const overlaps = x => !x.del && (sl.pdf ? x.kind === 'pdf' && !x.aid && x.page === n.page && overlapQuads(x.quads, n.quads) : !!x.web === !!n.web && x.s === n.s && x.a < n.b && x.b > n.a);
    this.notes = [...this.notes.filter(x => !overlaps(x)), n];
    this.#persistNotes();
  }
  #updateNote(n, patch) {
    if (patch.color && patch.color !== n.color) patch.recolored = true;
    Object.assign(n, patch, { t: Date.now() });
    if (n.aid) n.edited = true;
    this.#persistNotes();
  }
  #removeNote(n) {
    // 文件自带的批注留一条「已删」记录：下载 PDF 时才能把它从文件里拿掉，重新扫描也不会回来
    this.notes = n.aid ? this.notes.map(x => x === n ? { ...x, del: true, t: Date.now() } : x) : this.notes.filter(x => x !== n);
    this.#persistNotes();
  }
  #persistNotes() {
    store.setNotes(this.book.id, this.notes);
    if (this.doc.kind === 'pdf') this.doc.setNotes(this.notes, this.stage);
    else { this.doc.setNotes(this.notes); if (this.view instanceof Pager) this.view.relayout(); else this.view?.refreshNotes?.(); }
    if (this.sheet === 'toc') this.#renderTocPanel();
  }
  #showNoteFor(n, rc) {
    const pop = this.ui.selPop;
    const drawing = n.kind === 'pdf' && !n.quads && n.type !== 'Text' && n.type !== 'FreeText';
    pop.replaceChildren(
      ...(drawing ? [] : COLORS.map(([c, name]) => h('button', { class: 'sw c-' + c + (n.color === c ? ' on' : ''), title: name, onclick: () => { this.#updateNote(n, { color: c }); pop.classList.remove('show'); } }))),
      drawing ? null : h('span', { class: 'sep' }),
      h('button', { class: 'pb', html: icon('note') + `<span>${n.note ? '改笔记' : '写笔记'}</span>`, onclick: async () => { pop.classList.remove('show'); const r = await this.#editNote(n); if (r) this.#updateNote(n, r); } }),
      h('button', { class: 'pb', html: icon('copy') + '<span>复制</span>', onclick: () => { navigator.clipboard?.writeText([n.text, n.note].filter(Boolean).join('\n\n')); toast('已复制'); pop.classList.remove('show'); } }),
      h('button', { class: 'pb', html: icon('trash') + '<span>删除</span>', onclick: () => { this.#removeNote(n); pop.classList.remove('show'); } }),
    );
    if (n.note) pop.prepend(h('div', { class: 'pop-note' }, n.by ? h('b', null, n.by + '：') : null, n.note));
    this.#placePop(pop, rc);
    pop.classList.add('show');
  }

  // ---------- 笔记编辑器 ----------
  #editNote(n, { fresh = false } = {}) {
    this.#closeEditor(null);
    const ed = this.ui.editor;
    let color = n.color || 'y';
    const input = h('textarea', { class: 'ne-input', rows: 4, placeholder: '此刻的想法……', 'aria-label': '笔记内容', maxlength: 8000 });
    input.value = n.note || '';
    const count = h('span', { class: 'ne-count' });
    const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight + 2, innerHeight * .46) + 'px'; const k = input.value.trim().length; count.textContent = k ? `${k} 字` : ''; };
    input.addEventListener('input', grow);
    const quote = n.text ? h('blockquote', { class: 'ne-quote c-' + color, title: '展开 / 收起', onclick: () => quote.classList.toggle('open') }, n.text) : null;
    const chips = h('div', { class: 'ne-colors', role: 'radiogroup', 'aria-label': '颜色' }, COLORS.map(([c, name]) =>
      h('button', { class: 'ne-chip c-' + c + (c === color ? ' on' : ''), role: 'radio', 'aria-checked': c === color, onclick: () => {
        color = c;
        for (const b of chips.children) { const on = b.classList.contains('c-' + c); b.classList.toggle('on', on); b.setAttribute('aria-checked', on); }
        if (quote) { const open = quote.classList.contains('open'); quote.className = 'ne-quote c-' + c + (open ? ' open' : ''); }
        input.focus({ preventScroll: true });
      } }, h('i'), h('span', null, name))));
    const save = () => this.#closeEditor({ note: input.value.trim(), color });
    const del = fresh ? null : h('button', { class: 'btn ghost danger', html: icon('trash') + '<span>删除</span>', onclick: () => { this.#closeEditor(null); this.#removeNote(n); } });
    const where = [n.label, n.by ? '批注人 ' + n.by : '', !fresh && n.t ? relTime(n.t) : ''].filter(Boolean).join(' · ');
    const mac = /Mac|iP/.test(navigator.platform);
    ed.replaceChildren(
      h('div', { class: 'ne-head' }, h('div', null, h('b', null, n.note ? '修改笔记' : '写笔记'), where ? h('span', null, where) : null), h('button', { class: 'ib sm', 'aria-label': '关闭', html: icon('close'), onclick: () => this.#closeEditor(null) })),
      quote, chips,
      h('div', { class: 'ne-field' }, input),
      h('div', { class: 'ne-foot' }, del, h('span', { class: 'ne-meta' }, count, h('span', { class: 'ne-hint' }, `${mac ? '⌘' : 'Ctrl'} + Enter 保存`)),
        h('button', { class: 'btn ghost', onclick: () => this.#closeEditor(null) }, '取消'), h('button', { class: 'btn', onclick: save }, '保存')),
    );
    ed.onkeydown = e => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.#closeEditor(null); }
    };
    this.editing = true; this.onLayer?.();
    this.root.classList.add('editing');
    requestAnimationFrame(() => { ed.classList.add('show'); grow(); quote?.classList.toggle('long', quote.scrollHeight > quote.clientHeight + 4); input.focus({ preventScroll: true }); input.setSelectionRange(input.value.length, input.value.length); });
    return new Promise(r => { this.editDone = r; });
  }
  #closeEditor(result) {
    if (!this.editing) return;
    this.editing = false; this.onLayer?.();
    this.ui.editor.classList.remove('show'); this.root.classList.remove('editing');
    const r = this.editDone; this.editDone = null; r?.(result);
  }

  // ---------- 文件自带的批注 ----------
  async #scanAnnots() {
    const pdf = this.doc?.kind === 'pdf' ? this.doc : this.doc?.book?.pdf;
    if (!pdf?.scanAnnots || store.pref(this.book.id).annScan === 1) return;
    const id = this.book.id, ac = this.annScan = new AbortController();
    if (pdf.whenLocal) { await pdf.whenLocal(); if (ac.signal.aborted || this.book?.id !== id || this.annScan !== ac) return; }
    let found = 0;
    await pdf.scanAnnots(list => {
      if (ac.signal.aborted || this.book?.id !== id) return;
      const merged = mergeImported(this.notes, list); if (!merged) return;
      found += merged.length - this.notes.length;
      this.notes = merged; this.#persistNotes();
    }, ac.signal).catch(e => console.warn(e));
    if (ac.signal.aborted || this.book?.id !== id) return;
    store.setPref(id, { annScan: 1 });
    if (found) toast(`已载入这份 PDF 自带的 ${found} 条批注`);
  }
  async #downloadPdf() {
    const pdf = this.doc?.kind === 'pdf' ? this.doc : this.doc?.book?.pdf;
    if (!pdf || this.exporting) return;
    this.exporting = true;
    toast('正在把笔记写进 PDF…', { duration: 120000 });
    try {
      const bytes = await pdf.pdf.getData();
      const { blob, added, changed, removed } = await exportPdf(bytes, this.notes.filter(n => n.kind === 'pdf'));
      const a = h('a', { href: URL.createObjectURL(blob), download: `${this.book.title}（含笔记）.pdf` });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 8000);
      toast('已下载：' + ([added && `新增 ${added} 条`, changed && `修改 ${changed} 条`, removed && `删去 ${removed} 条`].filter(Boolean).join('，') || '笔记与原文件一致'));
    } catch (e) { console.error(e); toast('写入失败：' + (e.message || e)); }
    finally { this.exporting = false; }
  }

  // ================= 书签 =================
  #marks() { return store.state(this.book.id).marks?.items || []; }
  #isMarkedHere() {
    const a = this.anchor; if (!a) return null;
    if (this.doc.kind === 'pdf') {
      const pages = this.view instanceof Pager ? this.doc.pagesOf(this.view.pos) : [a.page];
      return this.#marks().find(m => pages.includes(m.pos.page));
    }
    if (this.view instanceof Pager && this.pos) {
      const t = this.doc.tpls.get(this.pos.s);
      if (!t?.pages) return null;
      const inc = this.doc.L.cols || 1;
      const lo = this.doc.offsetOfPage(t, this.pos.p), hi = this.pos.p + inc >= t.pages ? Infinity : this.doc.offsetOfPage(t, this.pos.p + inc);
      return this.#marks().find(m => !m.pos.web && m.pos.s === a.s && m.pos.o >= lo && m.pos.o < hi);
    }
    if (this.doc.kind === 'html') { // 一屏之内算同一处
      const { view = 0, max = 0 } = this.view?.pos || {}, near = max ? view / max / 2 : 1;
      return this.#marks().find(m => m.pos.web && Math.abs(m.pos.y - a.y) < near);
    }
    return this.#marks().find(m => !m.pos.web && m.pos.s === a.s && Math.abs(m.pos.o - a.o) < 200);
  }
  #updateMark() {
    const m = !!this.#isMarkedHere();
    this.root.classList.toggle('marked', m);
    this.ui.markBtn.innerHTML = icon(m ? 'bookmarkFill' : 'bookmark');
  }
  async toggleMark() {
    if (!this.anchor) return;
    const existing = this.#isMarkedHere();
    let items = this.#marks();
    if (existing) { items = items.filter(m => m !== existing); toast('书签已移除'); }
    else {
      let snippet = '';
      if (this.doc.kind === 'flow') { const t = await this.doc.tpl(this.anchor.s); snippet = textAt(t, this.anchor.o, 60); }
      if (this.doc.kind === 'html') snippet = await this.doc.snippet();
      items = [...items, { id: uid(), pos: this.anchor, pct: this.#progress(), label: this.#label(), text: snippet, t: Date.now() }];
      this.root.classList.add('mark-drop'); setTimeout(() => this.root.classList.remove('mark-drop'), 600);
    }
    store.setMarks(this.book.id, items);
    this.#updateMark();
    if (this.sheet === 'toc') this.#renderTocPanel();
  }

  // ================= 面板 =================
  #openSheet(name) {
    if (this.sheet === name) { this.#closeSheets(); return; }
    this.#closeSheets(true);
    this.sheet = name;
    this.root.classList.add('sheet-open');
    const el = this.ui[name + 'Sheet'];
    if (name === 'toc') this.#renderTocPanel();
    if (name === 'type') this.#renderTypePanel();
    if (name === 'more') this.#renderMorePanel();
    el.classList.add('open');
    if (name === 'search') setTimeout(() => this.ui.q.focus(), 60);
    this.onLayer?.();
  }
  // 浮在书页上的一层（面板、写笔记）：按返回时先收它，见 main.js
  get layered() { return !!(this.sheet || this.editing); }
  dismissLayer() { if (this.editing) this.#closeEditor(null); else this.#closeSheets(); }
  #closeSheets(keepChrome) {
    for (const k of ['toc', 'type', 'search', 'more']) this.ui[k + 'Sheet']?.classList.remove('open');
    this.sheet = null; this.root.classList.remove('sheet-open');
    this.onLayer?.();
    if (!keepChrome && this.root.classList.contains('chrome') && isTouch) {}
  }

  #tab = 'toc';
  #renderTocPanel() {
    const body = this.ui.tocBody;
    $$('.tabs button', this.ui.tocSheet).forEach(b => b.classList.toggle('on', b.dataset.tab === this.#tab));
    this.ui.tocHead.textContent = this.book.title;
    this.ui.tocMeta.textContent = [this.book.author, this.doc?.kind === 'pdf' ? `${this.doc.n} 页` : '', `已读 ${pct(this.#progress())}`].filter(Boolean).join(' · ');
    if (this.#tab === 'toc') {
      if (!this.toc?.length) {
        body.replaceChildren(h('div', { class: 'empty-note' }, this.doc?.kind === 'pdf' ? '这份 PDF 没有自带目录。拖动下方进度条，或用缩略图定位。' : '这本书没有目录。'));
        if (this.doc?.kind === 'pdf') body.append(this.#thumbGrid());
        return;
      }
      const list = h('ol', { class: 'toc-list' });
      this.toc.forEach((e, i) => list.append(h('li', { class: 'lv' + e.level, dataset: { i } },
        h('button', { onclick: () => this.#gotoToc(e) }, h('span', { class: 'tl' }, e.label), e.page != null ? h('span', { class: 'tp' }, e.page + 1) : null))));
      body.replaceChildren(list);
      this.#markCurrentToc(true);
    } else if (this.#tab === 'marks') {
      const marks = [...this.#marks()].sort((a, b) => a.pct - b.pct);
      body.replaceChildren(marks.length ? h('ul', { class: 'mark-list' }, marks.map(m => h('li', null,
        h('button', { class: 'mk', onclick: () => { this.#closeSheets(); this.go(m.pos.web || this.doc.kind !== 'html' ? m.pos : { web: true, s: 0, y: m.pct }); } },
          h('span', { class: 'mk-l' }, m.label || ''), m.text ? h('span', { class: 'mk-t' }, m.text) : null, h('span', { class: 'mk-m' }, `${pct(m.pct)} · ${relTime(m.t)}`)),
        h('button', { class: 'ib sm', 'aria-label': '删除书签', html: icon('close'), onclick: () => { store.setMarks(this.book.id, this.#marks().filter(x => x.id !== m.id)); this.#renderTocPanel(); this.#updateMark(); } })))) : h('div', { class: 'empty-note' }, '还没有书签。读到想回来的地方，点右上角的书签即可。'));
    } else {
      const notes = this.#sortedNotes();
      const pdfNotes = this.book.format === 'pdf' && this.notes.some(n => n.kind === 'pdf');
      const zipBook = !!this.doc?.book?.zipBlob;
      const acts = notes.length || pdfNotes || zipBook ? h('div', { class: 'note-acts' },
        notes.length ? h('button', { class: 'link-btn', html: icon('file') + `<span>${this.doc?.book?.assets?.size ? '导出笔记（zip）' : '导出 Markdown'}</span>`, onclick: () => this.#exportNotes() }) : null,
        zipBook ? h('button', { class: 'link-btn', html: icon('upload') + '<span>下载原书（zip）</span>', onclick: () => this.#downloadZipBook() }) : null,
        pdfNotes ? h('button', { class: 'link-btn', html: icon('upload') + '<span>下载含笔记的 PDF</span>', onclick: () => this.#downloadPdf() }) : null) : null;
      const target = n => this.doc.kind === 'html' ? { web: true, s: 0, text: n.text, hint: n.web ? n.a : null, y: n.y } : n.web ? { web: true, s: 0, y: n.y } : n.kind === 'pdf' || this.doc.kind === 'pdf' ? (n.page != null ? { page: n.page } : null) : n.s != null ? { s: n.s, o: n.a } : n.page != null ? { page: n.page } : null;
      body.replaceChildren(notes.length ? h('ul', { class: 'note-list' }, notes.map(n => h('li', { class: 'c-' + (n.color || 'y') + (n.src === 'pdf' ? ' from-pdf' : '') },
        h('button', { class: 'nl-go', disabled: !target(n), onclick: () => { this.#closeSheets(); this.go(target(n)); } },
          n.text ? h('blockquote', null, n.text) : null, n.note ? h('p', null, n.note) : null,
          h('span', { class: 'mk-m' }, [n.label, n.by, n.src === 'pdf' && !n.edited ? '来自文件' : '', n.t ? relTime(n.t) : ''].filter(Boolean).join(' · '))),
        h('button', { class: 'ib sm nl-edit', 'aria-label': '编辑笔记', title: '编辑', html: icon('edit'), onclick: async () => { const r = await this.#editNote(n); if (r) this.#updateNote(n, r); } })))) :
        h('div', { class: 'empty-note' }, this.doc?.kind === 'pdf' ? (this.doc.textualKnown === false ? '这是扫描版 PDF，没有可选中的文字，暂时无法划线。' : '在页面上选中文字即可划线、写笔记；可下载为带批注的 PDF。') : '选中文字即可划线、写笔记。'), acts);
    }
  }
  #markCurrentToc(scroll) {
    if (!this.toc?.length || this.#tab !== 'toc') return;
    let i = -1;
    if (this.doc.kind === 'pdf') { const p = this.anchor?.page ?? 0; this.toc.forEach((e, k) => { if (e.page <= p) i = k; }); }
    else i = this.doc.tocIndexOf(this.anchor || { s: 0, o: 0 });
    $$('.toc-list li.cur', this.ui.tocBody).forEach(l => l.classList.remove('cur'));
    const li = $(`.toc-list li[data-i="${i}"]`, this.ui.tocBody);
    if (li) { li.classList.add('cur'); if (scroll) { const b = this.ui.tocBody; b.scrollTop = li.offsetTop - b.clientHeight / 2 + li.offsetHeight / 2; } }
  }
  #thumbGrid() {
    const grid = h('div', { class: 'thumbs' });
    const n = this.doc.n, step = Math.max(1, Math.ceil(n / 60));
    const io = new IntersectionObserver(es => es.forEach(async e => {
      if (!e.isIntersecting || e.target.dataset.done) return; e.target.dataset.done = 1; io.unobserve(e.target);
      const c = await this.doc.thumb(+e.target.dataset.p); e.target.prepend(c);
    }), { root: this.ui.tocBody, rootMargin: '200px' });
    for (let p = 0; p < n; p += step) {
      const b = h('button', { class: 'thumb', dataset: { p }, onclick: () => { this.#closeSheets(); this.go({ page: p }); } }, h('span', null, p + 1));
      grid.append(b); io.observe(b);
    }
    return grid;
  }
  async #gotoToc(e) {
    this.#closeSheets();
    this.#chrome(false);
    if (this.doc.kind === 'pdf') return this.go({ page: e.page });
    this.go(await this.doc.anchorOfToc(e));
  }
  #sortedNotes() {
    const y = n => n.quads?.[0]?.[1] ?? n.rect?.[3] ?? 0;
    return this.notes.filter(n => !n.del).sort((a, b) => (a.page ?? -1) - (b.page ?? -1) || (a.s ?? 0) - (b.s ?? 0) || (a.a ?? 0) - (b.a ?? 0) || y(b) - y(a));
  }
  // 导出笔记：流式书按「原文段落 + 划线处标记 + 笔记」成段输出；带配图的 Markdown 压缩包连图片一并打成 zip
  async #exportNotes() {
    const book = this.book, flow = this.doc.kind === 'flow';
    const images = new Set();
    const lines = [`# ${book.title}`, book.author ? `\n${book.author}\n` : ''];
    if (flow) lines.push('\n*每条笔记先引出所在的原文段落，其中 ==这样== 标出的是划线部分。*\n');
    let last = '';
    for (const n of this.#sortedNotes()) {
      if (n.label !== last) { lines.push(`\n## ${n.label}\n`); last = n.label; }
      let quote = n.text || '';
      if (flow && n.s != null && !n.web) {
        try { const c = await this.doc.contextOf(n); const md = c && fragmentToMarkdown(c.el, { images }); if (md) quote = md + (c.more ? ' …' : ''); } catch (e) { console.warn(e); }
      }
      if (quote) lines.push(quote.split('\n').map(l => l ? `> ${l}` : '>').join('\n') + '\n');
      if (n.note) lines.push(`${n.by ? `**${n.by}**：` : ''}${n.note}\n`);
    }
    const md = lines.join('\n'), name = `${book.title} · 笔记`;
    const assets = this.doc.book?.assets;
    if (assets?.size) {
      const files = [['笔记.md', md], ...[...images].filter(p => assets.has(p)).map(p => [p, assets.get(p)])];
      saveBlob(makeZip(files), name + '.zip');
    } else saveBlob(new Blob([md], { type: 'text/markdown' }), name + '.md');
  }
  #downloadZipBook() { const z = this.doc?.book?.zipBlob; if (z) saveBlob(z, `${this.book.title}.zip`); }

  // ---------- 排版面板 ----------
  #renderTypePanel() {
    const s = store.settings, pdf = this.doc?.kind === 'pdf';
    const seg = (key, opts, extra = {}) => h('div', { class: 'seg', role: 'radiogroup' }, opts.map(([v, label, ic]) =>
      h('button', { class: s[key] === v ? 'on' : '', role: 'radio', 'aria-checked': s[key] === v, html: (ic ? icon(ic) : '') + `<span>${label}</span>`, onclick: () => { store.set({ [key]: v, ...extra }); this.#renderTypePanel(); } })));
    const toggle = (key, label) => h('label', { class: 'switch-row' }, h('span', null, label), h('input', { type: 'checkbox', class: 'switch', checked: key === 'pdfCrop' ? cropOn() : !!s[key], onchange: e => store.set({ [key]: e.target.checked }) }));
    const row = (label, ...kids) => h('div', { class: 'row' }, h('div', { class: 'row-l' }, label), h('div', { class: 'row-c' }, ...kids));
    const themes = h('div', { class: 'swatches' }, [['auto', '随时', null], ...THEMES.map(t => [t.id, t.name, t])].map(([id, name, t]) =>
      h('button', { class: 'theme-sw' + (s.theme === id ? ' on' : '') + (id === 'auto' ? ' auto' : ''), style: t ? { '--sw-bg': t.paper, '--sw-ink': t.ink } : null, onclick: () => { store.set({ theme: id }); this.#renderTypePanel(); } }, h('i', null, id === 'auto' ? '' : '文'), h('span', null, name))));
    const body = [row('主题', themes)];
    if (this.book?.format === 'pdf') {
      // 有文字层的 PDF 可以重排；扫描版只能按原页读
      const reflow = !!this.doc?.book?.reflow, textual = reflow || this.doc?.textualKnown;
      if (!reflow && textual == null && this.doc?.textual) this.doc.textual().then(() => this.sheet === 'type' && this.#renderTypePanel());
      const mode = h('div', { class: 'seg', role: 'radiogroup' }, [[false, '原版', 'page'], [true, '重排', 'text']].map(([v, label, ic]) =>
        h('button', { class: reflow === v ? 'on' : '', role: 'radio', 'aria-checked': reflow === v, disabled: v && textual === false, html: icon(ic) + `<span>${label}</span>`, onclick: () => this.#setReflow(v) })));
      body.push(row('版面', mode, h('p', { class: 'row-note' }, reflow ? '按文字重新排版，字号、行距、页边随你调；图表与公式请切回原版。' : textual === false ? '这是扫描版，没有文字可重排；可以裁去白边、加深字迹。' : textual ? '「重排」把页面文字重新排版，手机上读起来更舒服。' : '正在查看这份 PDF 是否带文字…')));
    }
    if (this.book?.format === 'html' && this.doc) {
      const raw = this.doc.kind === 'html';
      body.push(row('版面', h('div', { class: 'seg', role: 'radiogroup' }, [[false, '网页', 'page'], [true, '重排', 'text']].map(([v, label, ic]) =>
        h('button', { class: raw !== v ? 'on' : '', role: 'radio', 'aria-checked': raw !== v, html: icon(ic) + `<span>${label}</span>`, onclick: () => this.#setReflow(v) }))),
        h('p', { class: 'row-note' }, raw ? '按网页自己的版式、图形和交互展示。「重排」只取文字与图片（不含脚本生成的内容），字号、行距、翻页随你调。' : '按标题分章，重新排成书页。想看原来的版式和交互，请切回「网页」。')));
    }
    const web = this.doc?.kind === 'html';
    if (!pdf && !web) {
      const fs = this.#fontSize();
      const size = h('input', { type: 'range', min: 14, max: 30, step: 1, value: fs, class: 'slider', oninput: e => { sizeVal.textContent = e.target.value; autoBtn.classList.remove('on'); this.#pendingSize(+e.target.value); } });
      const sizeVal = h('b', { class: 'val' }, fs);
      const autoBtn = h('button', { class: 'chip' + (s.fontAuto ? ' on' : ''), title: '按设备与窗口大小自动选字号', onclick: () => { store.set({ fontAuto: !s.fontAuto }); this.#renderTypePanel(); } }, '自动');
      body.push(
        row('字号', h('div', { class: 'size-row' }, h('button', { class: 'ib sm a-', onclick: () => { this.#setSize(fs - 1); this.#renderTypePanel(); } }, 'A'), size, h('button', { class: 'ib sm a+', onclick: () => { this.#setSize(fs + 1); this.#renderTypePanel(); } }, 'A'), sizeVal, autoBtn)),
        row('字体', seg('font', [['serif', '宋'], ['kai', '楷'], ['sans', '黑']])),
        row('行距', seg('lineHeight', [[1.55, '紧'], [1.8, '适中'], [2.05, '舒展'], [2.3, '疏朗']])),
        row('页边', seg('margin', [[0, '窄'], [1, '适中'], [2, '宽']])),
        row('段落', h('div', { class: 'toggles' }, toggle('indent', '首行缩进'), toggle('justify', '两端对齐'))),
      );
    }
    // 阅读方式：自动 / 左右翻页 / 上下滑动（单页连续，适合放大看 PDF）
    const scrollOn = this.#isScroll(), a = this.#auto();
    if (!web) body.push(row('方式', seg('mode', [['auto', '自动', 'layers'], ['paged', '左右翻页', 'pages'], ['scroll', '上下滑动', 'scroll']]),
      s.mode === 'auto' ? h('p', { class: 'row-note' }, `现在是${a.mode === 'scroll' ? '上下滑动' : '左右翻页'}（${a.why}）。设备、浏览器或窗口大小变化时自动切换，字号设为自动时也一起调整。`) : null));
    if (!scrollOn) body.push(
      row('翻页', seg('turn', TURNS.filter(([v]) => v !== 'scroll').map(([v, l]) => [v, l]))),
      row('分栏', seg('spread', [['auto', '自动', null], ['single', '单栏', 'page'], ['double', '双栏', 'pages'], ['triple', '三栏', 'cols3']]), this.#colsNote(s)),
    );
    if (pdf) body.push(
      row('字迹', seg('pdfInk', [[0, '原样'], [1, '加深'], [2, '浓墨']])),
      row('页面', h('div', { class: 'toggles' }, toggle('pdfCrop', '裁去白边'), toggle('pdfTint', '纸色随主题'))));
    body.push(
      row('亮度', h('input', { type: 'range', min: 0, max: .7, step: .01, value: s.dim, class: 'slider dim', oninput: e => store.set({ dim: +e.target.value }) })),
      row('', h('div', { class: 'toggles' }, toggle('keepAwake', '阅读时屏幕常亮'), toggle('calm', '减弱动效'))),
    );
    this.ui.typeBody.replaceChildren(...body);
  }
  // 分栏的说明：自动时说明现在几栏；选的栏数放不下时说明退到了几栏
  #colsNote(s) {
    const want = { single: 1, double: 2, triple: 3 }[s.spread];
    const cur = want ? Math.min(colsOf(s.spread, this.stage.clientWidth, this.stage.clientHeight), this.doc?.kind === 'pdf' ? this.doc.n : 3) : this.doc?.L?.cols || 1;
    const name = ['', '单栏', '双栏', '三栏'][cur];
    if (s.spread === 'auto') return h('p', { class: 'row-note' }, `现在是${name}：窗口够宽且横放时排双栏，否则单栏。`);
    if (want > cur) return h('p', { class: 'row-note' }, `屏幕太窄，${['', '', '双栏', '三栏'][want]}放不下，先按${name}排；换到更宽的屏幕或窗口时自动排成${['', '', '双栏', '三栏'][want]}。`);
    if (want === 3 && s.turn === 'curl') return h('p', { class: 'row-note' }, '三栏时「仿真」翻页改用「覆盖」效果。');
    return null;
  }
  async #setReflow(on) {
    const book = this.book, doc = this.doc;
    if (!doc || (book.format === 'html' ? doc.kind !== 'html' : !!doc.book?.reflow) === on) return;
    store.setPref(book.id, { reflow: on });
    this.#closeSheets();
    this.#endSession(); this.#saveNow();
    const pdf = doc.kind === 'pdf' ? doc : doc.book.pdf;
    this.view?.destroy(); this.view = null;
    if (doc.kind !== 'pdf') { doc.book.pdf = null; doc.destroy(); }
    this.doc = null;
    await this.open(book, { pdf }).catch(() => {});
  }
  #pendingSize = debounce(v => this.#setSize(v), 220);

  // ---------- 更多：统计、自动翻页、听书、跳转… ----------
  #renderMorePanel() {
    const b = this.book, s = store.settings, flow = this.doc?.kind === 'flow';
    const p = this.#progress(), read = store.readingTime(b.id);
    const left = p > .02 && p < .999 && read > 120 ? read * (1 - p) / p : null;
    this.ui.moreSub.textContent = b.title;
    const stat = (v, l) => h('div', { class: 'stat' }, h('b', null, v), h('span', null, l));
    const stats = h('div', { class: 'more-stats' }, stat(pct(p), '已读'), stat(fmtDuration(read), '本书用时'), stat(left ? fmtDuration(left) : '—', '预计还需'), stat(fmtDuration(store.todayTime()), '今日阅读'));
    const tile = (ic, label, fn, { on = false, disabled = false, title } = {}) => h('button', { class: 'tile' + (on ? ' on' : ''), disabled, title, html: icon(ic) + `<span>${esc(label)}</span>`, onclick: fn });
    const marked = !!this.#isMarkedHere();
    const canTts = flow && 'speechSynthesis' in window;
    const tiles = h('div', { class: 'tiles' },
      tile('bookmark', marked ? '移除书签' : '加书签', async () => { await this.toggleMark(); this.#renderMorePanel(); }, { on: marked }),
      tile('search', '书内搜索', () => this.#openSearch()),
      tile('auto', this.autoT ? '停止自动翻页' : '自动翻页', () => { this.autoT ? this.#stopAuto() : this.#startAuto(); }, { on: !!this.autoT }),
      tile('volume', this.tts ? '停止听书' : '听书', () => { this.tts ? this.#stopTts() : this.#startTts(); }, { on: !!this.tts, disabled: !canTts, title: canTts ? '' : '原版页面不能朗读，可在排版里切到「重排」' }),
      tile('sun', s.keepAwake ? '常亮：开' : '常亮：关', () => { store.set({ keepAwake: !s.keepAwake }); this.#renderMorePanel(); }, { on: s.keepAwake }),
      tile('link', '复制链接', async () => { const ok = await copyText(bookLink(b)); toast(ok ? '已复制这本书的链接（需在同一书库打开）' : '复制失败'); }),
      tile('download', '下载原书', () => this.#downloadOriginal()),
    );
    const seg = (key, opts) => h('div', { class: 'seg', role: 'radiogroup' }, opts.map(([v, label]) => h('button', { class: s[key] === v ? 'on' : '', onclick: () => {
      store.set({ [key]: v });
      if (key === 'ttsRate' && this.tts) this.#restartTts();
      this.#renderMorePanel();
    } }, label)));
    const row = (label, ...kids) => h('div', { class: 'row' }, h('div', { class: 'row-l' }, label), h('div', { class: 'row-c' }, ...kids));
    // 跳转：PDF 原版按页码；其余按百分比
    const pdf = this.doc?.kind === 'pdf';
    const jump = h('input', { class: 'jump-input', type: 'text', inputmode: 'decimal', enterkeyhint: 'go', placeholder: pdf ? `页码 1–${this.doc.n}，或 50%` : '百分比，如 50%' });
    const go = async () => {
      const v = jump.value.trim(), n = parseFloat(v);
      if (!Number.isFinite(n)) { jump.focus(); return; }
      const asPct = /%$/.test(v) || !pdf;
      this.#closeSheets(); this.#chrome(false);
      if (pdf) this.go({ page: clamp(asPct ? Math.round(n / 100 * (this.doc.n - 1)) : Math.round(n) - 1, 0, this.doc.n - 1) });
      else this.go(await this.doc.anchorOfProgress(clamp(n / 100, 0, 1)));
    };
    jump.addEventListener('keydown', e => e.key === 'Enter' && go());
    this.ui.moreBody.replaceChildren(stats, tiles,
      row('跳转', h('div', { class: 'jump-row' }, jump, h('button', { class: 'btn sm', onclick: go }, '前往'))),
      row('自动翻页', seg('autoSpeed', [[1, '慢'], [2, '中'], [3, '快']])),
      canTts ? row('听书语速', seg('ttsRate', [[.8, '慢'], [1, '中'], [1.25, '快'], [1.6, '很快']])) : '',
      h('p', { class: 'row-note more-note' }, isTouch ? '自动翻页或听书时，轻点页面即可停止。' : '自动翻页或听书时，点一下页面即可停止 · A 开关自动翻页 · F 全屏'));
  }
  #downloadOriginal() { return downloadBook(this.book); }

  // 自动翻页：翻页模式每隔几十秒翻一页（速度在 interval 里实时读取）；滚动模式匀速向下滚
  #startAuto() {
    this.#stopAuto(true); this.#stopTts(true);
    if (this.view instanceof Pager) {
      let since = performance.now();
      this.autoT = setInterval(async () => {
        if (this.sheet || document.visibilityState !== 'visible' || this.editing) { since = performance.now(); return; }
        // 字越大、一页字越少，停留越短
        const sec = Math.max(6, AUTO_PAGE_SEC[store.settings.autoSpeed || 2] * (19 / this.#fontSize()) ** 2);
        if (performance.now() - since < sec * 1000) return;
        since = performance.now();
        if (await this.turn(1) === false) this.#stopAuto(true);
      }, 500);
    } else {
      const el = this.view?.scroller || this.view?.el; if (!el) return;
      let last = performance.now(), acc = 0;
      const step = now => {
        if (!this.autoT) return;
        const dt = Math.min(100, now - last); last = now;
        if (!this.sheet && document.visibilityState === 'visible') {
          acc += AUTO_SCROLL_PX[store.settings.autoSpeed || 2] * dt / 1000;
          if (acc >= 1) {
            const px = Math.floor(acc), before = el.scrollTop; acc -= px; el.scrollTop += px;
            if (el.scrollTop === before && before > 0) { this.#stopAuto(true); toast('已到末尾'); return; }
          }
        }
        this.autoT = requestAnimationFrame(step);
      };
      this.autoRaf = true;
      this.autoT = requestAnimationFrame(step);
    }
    this.root.classList.add('auto-on');
    this.#chrome(false); this.#closeSheets();
    toast('自动翻页已开启，轻点页面停止');
  }
  #stopAuto(quiet) {
    if (!this.autoT) return;
    if (this.autoRaf) cancelAnimationFrame(this.autoT); else clearInterval(this.autoT);
    this.autoT = null; this.autoRaf = false;
    this.root.classList.remove('auto-on');
    if (!quiet) toast('已停止自动翻页');
  }

  // 听书：朗读当前屏上的段落，读完自动翻页接着读
  #startTts() {
    if (!('speechSynthesis' in window) || this.doc?.kind !== 'flow') { toast('此浏览器不支持朗读'); return; }
    this.#stopAuto(true); this.#stopTts(true);
    this.tts = { token: uid(), lastText: '' };
    this.root.classList.add('tts-on');
    this.#chrome(false); this.#closeSheets();
    toast('开始听书，轻点页面停止');
    this.#ttsPage(this.tts.token);
  }
  #restartTts() { const t = this.tts; if (!t) return; t.token = uid(); speechSynthesis.cancel(); this.#ttsPage(t.token, true); }
  #stopTts(quiet) {
    if (!this.tts) return;
    this.tts = null;
    try { speechSynthesis.cancel(); } catch {}
    this.root.classList.remove('tts-on');
    for (const e of $$('.tts-cur', this.stage)) e.classList.remove('tts-cur');
    if (!quiet) toast('已停止听书');
  }
  #visibleBlocks() {
    const W = innerWidth, H = innerHeight;
    return $$('p, h1, h2, h3, h4, h5, h6, li, blockquote, dt, dd, figcaption, td, th, pre', this.stage).filter(el => {
      if (el.querySelector('p, li, blockquote, pre') || el.closest('[aria-hidden="true"]')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 4 && r.top < H - 4 && r.right > 4 && r.left < W - 4 && (el.textContent || '').trim();
    }).sort((a, b) => { const x = a.getBoundingClientRect(), y = b.getBoundingClientRect(); return Math.abs(x.left - y.left) > W / 4 ? x.left - y.left : x.top - y.top; });
  }
  async #ttsPage(token, again) {
    const t = this.tts; if (!t || t.token !== token) return;
    let blocks = this.#visibleBlocks();
    // 跨页的段落上一页已经读过：跳过
    if (!again && blocks.length && blocks[0].textContent.trim() === t.lastText) blocks = blocks.slice(1);
    const lang = this.doc?.lang || 'zh-CN';
    const voice = speechSynthesis.getVoices().find(v => v.lang?.toLowerCase().startsWith(lang.slice(0, 2).toLowerCase()));
    for (const el of blocks) {
      if (this.tts?.token !== token) return;
      el.classList.add('tts-cur');
      await new Promise(res => {
        const u = new SpeechSynthesisUtterance(el.textContent.replace(/\s+/g, ' ').trim());
        u.lang = lang; if (voice) u.voice = voice; u.rate = store.settings.ttsRate || 1;
        u.onend = u.onerror = () => res();
        speechSynthesis.speak(u);
      });
      el.classList.remove('tts-cur');
      if (this.tts?.token !== token) return;
      t.lastText = el.textContent.trim();
      this.lastActive = Date.now();
    }
    if (this.tts?.token !== token) return;
    const paged = this.view instanceof Pager, top = this.view?.el?.scrollTop;
    if (await this.turn(1) === false) { this.#stopTts(true); return; }
    await sleep(paged ? 500 : 700);
    if (!paged && this.view?.el?.scrollTop === top) { this.#stopTts(true); toast('读完了'); return; } // 滚到底了
    this.#ttsPage(token);
  }

  // ---------- 书内搜索 ----------
  #openSearch(q) {
    this.#openSheet('search');
    if (q != null) { this.ui.q.value = q; this.#runSearch(); }
  }
  #runSearch = debounce(() => {
    this.searchAbort?.abort();
    const q = this.ui.q.value.trim();
    const list = this.ui.results;
    list.replaceChildren();
    this.ui.searchInfo.textContent = '';
    if (!this.doc) return;
    if (q.length < 1) { this.doc.kind !== 'pdf' && this.doc.setHits(null); return; }
    const ac = this.searchAbort = new AbortController();
    let n = 0, lastTitle = null;
    const frag = [];
    const flush = () => { list.append(...frag.splice(0)); this.ui.searchInfo.textContent = n ? `找到 ${n >= 500 ? '500+' : n} 处` : '正在查找…'; };
    const flushT = setInterval(flush, 120);
    this.ui.searchInfo.textContent = '正在查找…';
    this.doc.search(q, r => {
      if (r.scanned) { this.ui.searchInfo.textContent = '这份 PDF 是扫描图像，没有可搜索的文字。'; ac.abort(); return; }
      n++;
      if (r.title !== lastTitle) { frag.push(h('li', { class: 'res-head' }, r.title)); lastTitle = r.title; }
      frag.push(h('li', null, h('button', { onclick: () => this.#gotoHit(r, q) }, h('span', { class: 'ctx', html: esc(r.before) + '<mark>' + esc(r.match) + '</mark>' + esc(r.after) }))));
    }, ac.signal).finally(() => { clearInterval(flushT); if (ac.signal.aborted && n === 0) return; flush(); this.ui.searchInfo.textContent = n ? `找到 ${n >= 500 ? '500+' : n} 处` : `没有找到「${q}」`; });
  }, 350);
  async #gotoHit(r, q) {
    if (isTouch) this.#closeSheets();
    if (this.doc.kind === 'pdf') { this.doc.setHit({ page: r.page, q }); await this.go({ page: r.page }); }
    else if (this.doc.kind === 'html') await this.go({ web: true, s: 0, at: r.o, len: r.len });
    else { this.doc.setHits({ s: r.s, ranges: [[r.o, r.o + r.len]] }); await this.go({ s: r.s, o: r.o }); }
  }

  // ================= 设置变化 =================
  async onSettings(s, remote, patch = {}) {
    if (this.root.hidden || !this.doc) return;
    applyTheme(s);
    this.#applyType();
    const keys = Object.keys(patch);
    const relayoutKeys = ['font', 'fontSize', 'fontAuto', 'lineHeight', 'paraSpace', 'indent', 'justify', 'margin', 'spread'];
    if (keys.includes('turn') || keys.includes('mode') || remote) {
      const wasScroll = !(this.view instanceof Pager), isScroll = this.#isScroll();
      if (wasScroll !== isScroll) { this.#stopAuto(true); await this.#mountView(this.anchor); return; }
      if (!isScroll) this.view.setEffect?.(this.#eff().turn);
    }
    if (keys.includes('pdfCrop') && this.doc.kind === 'pdf') {
      if (cropOn()) await this.doc.computeCrop(this.anchor?.page); else this.doc.crop = null;
      await this.#mountView(this.anchor); return;
    }
    if (keys.some(k => relayoutKeys.includes(k)) || remote) this.#relayout();
    if (keys.includes('keepAwake')) this.#wake();
  }
  #applyType() {
    const s = store.settings, r = this.root.style;
    r.setProperty('--r-fs', this.#fontSize() + 'px');
    r.setProperty('--r-lh', s.lineHeight);
    r.setProperty('--r-para', s.paraSpace + 'em');
    r.setProperty('--r-indent', s.indent ? '2em' : '0');
    r.setProperty('--r-align', s.justify ? 'justify' : 'start');
    r.setProperty('--r-dim', s.dim);
    this.root.dataset.font = s.font;
    this.root.classList.toggle('pdf-tint', !!s.pdfTint);
    r.setProperty('--pdf-boost', ['contrast(1)', 'contrast(1.35) brightness(.98)', 'contrast(1.8) brightness(.94)'][s.pdfInk || 0]);
  }
  #remount = debounce(() => { if (this.doc && this.view) this.#mountView(this.anchor); }, 160);
  #relayout = debounce(async () => {
    if (!this.doc || !this.view) return;
    if (this.view.t) { this.#relayout(); return; } // 正在翻页时稍后再排
    const a = this.anchor, cols = this.doc.L?.cols;
    if (this.view instanceof Pager) await this.#mountView(a);
    else { this.#layoutDoc(); await this.view.relayout(); }
    if (this.sheet === 'type' && this.doc?.L?.cols !== cols) this.#renderTypePanel(); // 分栏说明按排好后的实际栏数更新
  }, 140);

  // ================= 会话：计时 / 常亮 / 快捷键 =================
  #startSession() {
    this.lastActive = Date.now();
    clearInterval(this.tick);
    this.tick = setInterval(() => {
      if (document.visibilityState === 'visible' && Date.now() - this.lastActive < 180e3 && this.book) store.addReading(this.book.id, 15);
    }, 15e3);
    this.#wake();
  }
  #endSession() { clearInterval(this.tick); this.wakeLock?.release?.().catch(() => {}); this.wakeLock = null; }
  async #wake() {
    try {
      if (store.settings.keepAwake && !this.root.hidden && document.visibilityState === 'visible' && 'wakeLock' in navigator) { if (!this.wakeLock) { this.wakeLock = await navigator.wakeLock.request('screen'); this.wakeLock.addEventListener('release', () => { this.wakeLock = null; }); } }
      else { await this.wakeLock?.release(); this.wakeLock = null; }
    } catch {}
  }
  #hint() {
    if (this.doc.kind === 'html') return;
    if (localStorage.getItem('zb-hint')) return;
    localStorage.setItem('zb-hint', '1');
    setTimeout(() => toast(isTouch ? '轻点中间唤出菜单，左右轻点或滑动翻页' : '点按页面中部唤出菜单 · ← → 翻页 · T 目录 · / 搜索', { duration: 4200 }), 900);
  }

  #wire() {
    const ui = this.ui;
    ui.back.onclick = () => this.onExit?.();
    ui.loadCancel.onclick = () => this.onExit?.();
    // 全屏放在底部一级菜单；不支持全屏的设备（如 iPhone）不显示
    if (!document.documentElement.requestFullscreen || document.fullscreenEnabled === false) ui.fullBtn.hidden = true;
    addEventListener('fullscreenchange', () => {
      const on = !!document.fullscreenElement;
      ui.fullBtn.innerHTML = icon(on ? 'shrink' : 'expand') + `<span>${on ? '退出全屏' : '全屏'}</span>`;
      ui.fullBtn.classList.toggle('on', on);
    }); // 取书、解析途中随时退回书架；已取到的部分留在缓存里，下次接着取
    ui.searchBtn.onclick = () => this.#openSearch();
    ui.markBtn.onclick = () => this.toggleMark();
    ui.prevCh.onclick = () => this.#jumpChapter(-1);
    ui.nextCh.onclick = () => this.#jumpChapter(1);
    ui.ret.onclick = () => { ui.ret.classList.remove('show'); const r = this.returnTo; this.returnTo = null; r && this.go(r, { remember: false }); };
    ui.endBack.onclick = () => this.onExit?.();
    ui.endStay.onclick = () => this.root.classList.remove('ended');
    ui.scrim.onclick = () => this.#closeSheets();
    ui.neScrim.onclick = () => this.#closeEditor(null);
    ui.zoomPill.onclick = e => {
      const z = e.target.closest('[data-z]')?.dataset.z, v = this.view;
      if (!z || !v?.setZoom) return;
      if (z === 'fit') v.fitWidth(); else v.setZoom(v.zoom * (z === 'in' ? 1.2 : 1 / 1.2));
    };
    for (const b of $$('.r-tools .tool', this.root)) b.onclick = () => {
      const act = b.dataset.act;
      if (act === 'toc') { this.#tab = 'toc'; this.#openSheet('toc'); }
      else if (act === 'type') this.#openSheet('type');
      else if (act === 'night') toggleNight();
      else if (act === 'full') this.#fullscreen();
      else if (act === 'more') this.#openSheet('more');
    };
    ui.moreClose.onclick = () => this.#closeSheets();
    for (const b of $$('.tabs button', ui.tocSheet)) b.onclick = () => { this.#tab = b.dataset.tab; this.#renderTocPanel(); };
    ui.q.addEventListener('input', () => this.#runSearch());
    ui.q.addEventListener('keydown', e => { if (e.key === 'Enter') { this.#runSearch.flush(); } if (e.key === 'Escape') this.#closeSheets(); });
    ui.searchClose.onclick = () => { this.#closeSheets(); };
    ui.typeClose.onclick = () => this.#closeSheets();
    ui.tocClose.onclick = () => this.#closeSheets();
    for (const sh of $$('.sheet', this.root)) sheetDrag(sh, () => this.#closeSheets());

    // 进度条拖动预览
    const r = ui.range;
    r.addEventListener('input', () => { this.scrubbing = true; r.style.setProperty('--v', +r.value / 1000); this.#preview(+r.value / 1000); });
    r.addEventListener('change', async () => {
      const f = +r.value / 1000; this.scrubbing = false; ui.bubble.classList.remove('show');
      if (this.doc.kind === 'pdf') this.go({ page: Math.round(f * (this.doc.n - 1)) });
      else this.go(await this.doc.anchorOfProgress(f));
    });
    r.addEventListener('pointerup', () => setTimeout(() => ui.bubble.classList.remove('show'), 400));

    document.addEventListener('selectionchange', () => this.#onSelection());
    this.root.addEventListener('contextmenu', e => this.#ctxMenu(e));
    // Markdown 书：选中的文字和公式复制出去的是 Markdown 原文（公式还原为 $…$ / $$…$$）
    document.addEventListener('copy', e => {
      if (this.root.hidden || !this.doc || this.doc.kind !== 'flow' || this.book?.format !== 'md' || this.editing) return;
      const sel = getSelection(); if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const range = sel.getRangeAt(0), common = range.commonAncestorContainer;
      if (!this.stage.contains(common)) return;
      const md = fragmentToMarkdown(range.cloneContents());
      if (!md) return;
      e.clipboardData.setData('text/plain', md); e.preventDefault();
    });
    document.addEventListener('keydown', e => this.#key(e));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { this.#wake(); this.lastActive = Date.now(); } else this.#saveNow(); });
    for (const ev of ['pointerdown', 'keydown', 'wheel']) this.root.addEventListener(ev, () => { this.lastActive = Date.now(); }, { passive: true });
    new ResizeObserver(() => {
      const size = this.stage.clientWidth + 'x' + this.stage.clientHeight;
      if (size === this.lastSize || this.root.hidden) return;
      if (!this.view) return;
      // 自动排版：窗口变化后方式或字号该换了
      if (this.mounted && this.#isScroll() !== this.mounted.scroll) { this.#stopAuto(true); this.#applyType(); this.#remount(); return; }
      this.#applyType();
      this.#relayout();
    }).observe(this.stage);

    // 鼠标静止后隐藏光标
    let ct; this.root.addEventListener('mousemove', () => { this.root.classList.remove('nocursor'); clearTimeout(ct); ct = setTimeout(() => this.root.classList.add('nocursor'), 2200); });
  }
  async #preview(f) {
    const b = this.ui.bubble; b.classList.add('show');
    b.style.setProperty('--f', f);
    const t = $('.r-bubble-thumb', b);
    if (this.doc.kind === 'pdf') {
      const p = Math.round(f * (this.doc.n - 1));
      $('b', b).textContent = `第 ${p + 1} 页`; $('span', b).textContent = (this.toc || []).filter(e => e.page <= p).pop()?.label || '';
      clearTimeout(this.thumbT);
      this.thumbT = setTimeout(async () => { const c = await this.doc.thumb(p, 96); if (+this.ui.range.value / 1000 === f) t.replaceChildren(copy(c)); }, 90);
    } else {
      t.replaceChildren();
      if (this.doc.kind === 'html') { $('b', b).textContent = pct(f); $('span', b).textContent = this.doc.titleAt(f); return; }
      const total = this.doc.sizes.reduce((a, b) => a + (b || 1), 0); let acc = 0, s = 0;
      for (; s < this.doc.n - 1; s++) { if (acc + (this.doc.sizes[s] || 1) >= f * total) break; acc += this.doc.sizes[s] || 1; }
      $('b', b).textContent = pct(f); $('span', b).textContent = this.doc.sectionTitle(s);
    }
  }
  async #jumpChapter(dir) {
    if (!this.anchor || !this.doc) return;
    if (this.doc.kind === 'pdf') {
      const p = this.anchor.page, toc = this.toc || [];
      const target = dir > 0 ? toc.find(e => e.page > p) : [...toc].reverse().find(e => e.page < p - (this.view instanceof Pager && this.doc.L.cols === 2 ? 1 : 0));
      if (target) this.go({ page: target.page }); else this.go({ page: dir > 0 ? this.doc.n - 1 : 0 });
      return;
    }
    if (this.doc.kind === 'html') {
      const i = clamp((this.anchor.h ?? -1) + dir, -1, (this.toc?.length || 0) - 1);
      this.go(i < 0 ? { web: true, s: 0, y: 0 } : this.doc.anchorOfToc(this.toc[i])); return;
    }
    const s = clamp(this.anchor.s + dir, 0, this.doc.n - 1);
    if (dir < 0 && this.anchor.o > 200) return this.go({ s: this.anchor.s, o: 0 });
    this.go({ s, o: 0 });
  }
  #fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.().catch(() => toast('此设备不支持全屏'));
  }
  #key(e) {
    if (this.root.hidden || !this.doc) return;
    const tag = e.target.tagName;
    if (tag === 'INPUT' && e.target.type !== 'range' || tag === 'TEXTAREA') return;
    const k = e.key, mod = e.metaKey || e.ctrlKey;
    if (mod && (k === 'f' || k === 'F')) { e.preventDefault(); this.#openSearch(); return; }
    if (mod) return;
    const scroll = !(this.view instanceof Pager);
    switch (k) {
      case 'ArrowRight': case 'PageDown': if (scroll && k === 'ArrowRight') return; e.preventDefault(); this.turn(1); break;
      case 'ArrowLeft': case 'PageUp': if (scroll && k === 'ArrowLeft') return; e.preventDefault(); this.turn(-1); break;
      case ' ': e.preventDefault(); this.turn(e.shiftKey ? -1 : 1); break;
      case 'ArrowDown': if (!scroll) { e.preventDefault(); this.turn(1); } break;
      case 'ArrowUp': if (!scroll) { e.preventDefault(); this.turn(-1); } break;
      case 'Escape':
        if (this.ui.selPop.classList.contains('show') || this.ui.notePop.classList.contains('show')) { this.#hideSel(true); this.ui.notePop.classList.remove('show'); }
        else if (this.sheet) this.#closeSheets(); else if (this.root.classList.contains('chrome')) this.#chrome(false); else this.onExit?.();
        break;
      case 't': case 'T': this.#tab = 'toc'; this.#openSheet('toc'); break;
      case '/': e.preventDefault(); this.#openSearch(); break;
      case 'b': case 'B': this.toggleMark(); break;
      case 'f': case 'F': this.#fullscreen(); break;
      case 'd': case 'D': $('[data-act="night"]', this.root).click(); break;
      case 'm': case 'M': this.#chrome(!this.root.classList.contains('chrome')); break;
      case '+': case '=': if (this.doc.kind === 'flow') this.#setSize(this.#fontSize() + 1); else this.view?.setZoom?.(this.view.zoom * 1.2); break;
      case '-': if (this.doc.kind === 'flow') this.#setSize(this.#fontSize() - 1); else this.view?.setZoom?.(this.view.zoom / 1.2); break;
      case 'a': case 'A': this.autoT ? this.#stopAuto() : this.#startAuto(); break;
      case '0': this.view?.fitWidth?.(); break;
      case 'Home': if (!scroll) this.go(this.doc.kind === 'pdf' ? { page: 0 } : { s: 0, o: 0 }); break;
    }
  }
}

const cropOn = () => store.settings.pdfCrop === 'auto' ? innerWidth < 600 : !!store.settings.pdfCrop;

// 下载原书：本机有文件或已缓存就直接存，不再走网络（书架右键菜单也用它）
export async function downloadBook(b) {
  const name = b.name || `${b.title}.${b.format}`;
  try {
    const local = b.local ? await store.localFile(b.id) : null;
    if (local) return saveBlob(local, name);
    const cached = b.cloud ? await cachedBlob(b) : null; // 已缓存在本机：不必再下载一遍
    if (cached) return saveBlob(cached, name);
    if (b.cloud) { const a = h('a', { href: api.fileUrl(b.id), download: name }); document.body.append(a); a.click(); a.remove(); return; }
    toast('找不到这本书的文件');
  } catch (e) { toast('下载失败：' + e.message); }
}
export const bookLink = b => location.href.split('#')[0] + '#/b/' + b.id;

export function toggleNight() {
  const s = store.settings;
  if (effectiveTheme(s) === 'ink') {
    let day = localStorage.getItem('zb-day') || 'paper';
    if (effectiveTheme({ theme: day }) === 'ink') day = 'paper';
    store.set({ theme: day });
  } else { localStorage.setItem('zb-day', s.theme); store.set({ theme: 'ink' }); }
}

function copy(c) { const d = document.createElement('canvas'); d.width = c.width; d.height = c.height; d.getContext('2d').drawImage(c, 0, 0); return d; }
function textAt(t, off, n) { let s = ''; for (let i = 0; i < t.nodes.length && s.length < n + off - (t.starts[i] || 0); i++) { if (t.starts[i] + t.nodes[i].length < off) continue; s += t.nodes[i].data.slice(Math.max(0, off - t.starts[i])); } return s.replace(/\s+/g, ' ').trim().slice(0, n); }

async function fetchWithProgress(url, onProgress, signal) {
  const res = await fetch(url, { credentials: 'same-origin', signal });
  if (!res.ok) throw new Error(res.status === 401 ? '需要书库钥匙' : '取书失败（' + res.status + '）');
  const total = +res.headers.get('content-length') || 0;
  if (!res.body || !total) return res.blob();
  const reader = res.body.getReader(); const chunks = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; onProgress?.(got / total, got, total); }
  return new Blob(chunks);
}

const fmtMB = n => n >= 1 << 30 ? (n / (1 << 30)).toFixed(1) + ' GB' : n >= 1 << 20 ? (n / (1 << 20)).toFixed(1) + ' MB' : Math.max(0, Math.round(n / 1024)) + ' KB';
const speedOf = v => v ? ` · ${v}` : '';
// 下载速度（最近几秒的平均）
function loadMeter() {
  const pts = [];
  return got => {
    const now = performance.now();
    pts.push([now, got]); while (pts.length > 2 && now - pts[0][0] > 4000) pts.shift();
    const [t0, g0] = pts[0], bps = now - t0 > 600 ? (got - g0) / ((now - t0) / 1000) : 0;
    return { speed: bps > 0 ? fmtMB(bps) + '/s' : '' };
  };
}

// 底部抽屉：向下拖动关闭
function sheetDrag(sheet, close) {
  const handle = $('.grab', sheet); if (!handle) return;
  let y0 = null, dy = 0;
  handle.addEventListener('pointerdown', e => { if (innerWidth >= 760) return; y0 = e.clientY; dy = 0; handle.setPointerCapture(e.pointerId); sheet.style.transition = 'none'; });
  handle.addEventListener('pointermove', e => { if (y0 == null) return; dy = Math.max(0, e.clientY - y0); sheet.style.transform = `translateY(${dy}px)`; });
  const end = () => { if (y0 == null) return; y0 = null; sheet.style.transition = ''; sheet.style.transform = ''; if (dy > 80) close(); };
  handle.addEventListener('pointerup', end); handle.addEventListener('pointercancel', end);
}

const TEMPLATE = `
<div class="r-stage" data-ref="stage"></div>
<div class="safe-probe" data-ref="probe" aria-hidden="true"></div>
<div class="r-dim" aria-hidden="true"></div>
<div class="r-hud" aria-hidden="true"><span data-ref="hudL"></span><span data-ref="hudR"></span></div>
<div class="r-ribbon" aria-hidden="true"></div>
<header class="r-top bar">
  <button class="ib" data-ref="back" aria-label="回到书架">${icon('back')}</button>
  <div class="r-title"><b data-ref="title"></b><span data-ref="sub"></span></div>
  <button class="ib" data-ref="searchBtn" aria-label="书内搜索">${icon('search')}</button>
  <button class="ib" data-ref="markBtn" aria-label="书签">${icon('bookmark')}</button>
</header>
<footer class="r-bottom bar">
  <div class="r-prog">
    <button class="ib sm" data-ref="prevCh" aria-label="上一章">${icon('back')}</button>
    <div class="r-slider">
      <input type="range" min="0" max="1000" step="1" value="0" data-ref="range" aria-label="阅读进度">
      <div class="r-bubble" data-ref="bubble"><div class="r-bubble-thumb"></div><b></b><span></span></div>
    </div>
    <button class="ib sm" data-ref="nextCh" aria-label="下一章">${icon('chevron')}</button>
  </div>
  <nav class="r-tools">
    <button class="tool" data-act="toc">${icon('toc')}<span>目录</span></button>
    <button class="tool" data-act="type">${icon('type')}<span>排版</span></button>
    <button class="tool" data-act="night">${icon('moon')}<span>夜读</span></button>
    <button class="tool" data-act="full" data-ref="fullBtn">${icon('expand')}<span>全屏</span></button>
    <button class="tool" data-act="more">${icon('more')}<span>更多</span></button>
  </nav>
</footer>
<div class="scrim" data-ref="scrim"></div>
<section class="sheet left" data-ref="tocSheet" aria-label="目录">
  <div class="grab"></div>
  <div class="sheet-head"><div><b data-ref="tocHead"></b><span data-ref="tocMeta"></span></div><button class="ib sm" data-ref="tocClose" aria-label="关闭">${icon('close')}</button></div>
  <div class="tabs"><button data-tab="toc">目录</button><button data-tab="marks">书签</button><button data-tab="notes">笔记</button></div>
  <div class="sheet-body" data-ref="tocBody"></div>
</section>
<section class="sheet float" data-ref="typeSheet" aria-label="排版">
  <div class="grab"></div>
  <div class="sheet-head"><div><b>阅读设置</b></div><button class="ib sm" data-ref="typeClose" aria-label="关闭">${icon('close')}</button></div>
  <div class="sheet-body type-body" data-ref="typeBody"></div>
</section>
<section class="sheet float" data-ref="moreSheet" aria-label="更多">
  <div class="grab"></div>
  <div class="sheet-head"><div><b>更多</b><span data-ref="moreSub"></span></div><button class="ib sm" data-ref="moreClose" aria-label="关闭">${icon('close')}</button></div>
  <div class="sheet-body more-body" data-ref="moreBody"></div>
</section>
<section class="sheet right" data-ref="searchSheet" aria-label="书内搜索">
  <div class="grab"></div>
  <div class="sheet-head search-head"><div class="field">${icon('search')}<input data-ref="q" type="search" placeholder="在书中查找" enterkeyhint="search" autocomplete="off"></div><button class="ib sm" data-ref="searchClose" aria-label="关闭">${icon('close')}</button></div>
  <div class="search-info" data-ref="searchInfo"></div>
  <ul class="sheet-body results" data-ref="results"></ul>
</section>
<div class="pop sel-pop" data-ref="selPop"></div>
<div class="pop note-pop" data-ref="notePop"></div>
<div class="ne-scrim" data-ref="neScrim"></div>
<section class="note-editor" data-ref="editor" role="dialog" aria-modal="true" aria-label="笔记"></section>
<div class="zoom-pill" data-ref="zoomPill" role="group" aria-label="缩放">
  <button class="ib sm" data-z="out" aria-label="缩小">${icon('minus')}</button>
  <button class="zv" data-z="fit" title="适应宽度" data-ref="zoomVal">100%</button>
  <button class="ib sm" data-z="in" aria-label="放大">${icon('plus')}</button>
</div>
<button class="pill r-return" data-ref="ret"></button>
<div class="r-loading"><div class="ink-drop"><i></i><i></i><i></i></div><span data-ref="loadMsg"></span><div class="r-loadbar" data-ref="loadBar" hidden><i></i></div><small class="r-loadsub" data-ref="loadSub"></small><button class="btn ghost sm r-cancel" data-ref="loadCancel">取消</button></div>
<div class="r-end" role="dialog" aria-label="读完了">
  <div class="end-card">
    <div class="end-mark"></div>
    <h2>读完了</h2>
    <p data-ref="endStats"></p>
    <div class="end-acts"><button class="btn ghost" data-ref="endStay">再看看</button><button class="btn" data-ref="endBack">回到书架</button></div>
  </div>
</div>`;

// 两次划线是否压在同一段文字上（任一行框相交即算）
function overlapQuads(a = [], b = []) {
  const box = q => [Math.min(q[0], q[4]), Math.min(q[5], q[7]), Math.max(q[2], q[6]), Math.max(q[1], q[3])];
  return a.some(p => b.some(q => { const [a0, a1, a2, a3] = box(p), [b0, b1, b2, b3] = box(q); return a0 < b2 && b0 < a2 && a1 < b3 && b1 < a3 && Math.min(a3, b3) - Math.max(a1, b1) > (a3 - a1) * .5; }));
}
