// 入口：恢复状态、书架与阅读器之间的往返、深链接（刷新后回到正在读的书）
import './polyfill.js'; // 必须最先
import { $, toast, sleep } from './util.js';
import { store } from './store.js';
import { Library } from './library.js';
import { Reader } from './reader.js';
import { openBook, closeBook } from './opener.js';
import { PDF_WORKER } from './pdfdoc.js';
import { watchFonts } from './fonts.js';
import { applyTheme, watchTime, THEMES, effectiveTheme } from './theme.js';

const libRoot = $('#library'), readRoot = $('#reader');
let library, reader, current = null, coverEl = null, libY = 0, reloading = false;

const paperColor = () => THEMES.find(t => t.id === effectiveTheme(store.settings)).paper;

async function open(book, fromCover, { push = true, animate = true } = {}) {
  if (!book) return;
  if (current) await reader.close();
  current = book; coverEl = fromCover;
  if (push) history.pushState({ book: book.id }, '', '#/b/' + book.id);
  let firstPaint;
  const painted = new Promise(r => { firstPaint = r; });
  if (animate) readRoot.classList.add('pre-open');
  const opening = reader.open(book, { onFirstPaint: firstPaint }).catch(e => { console.error(e); });
  if (animate) await openBook(fromCover, paperColor(), painted, () => readRoot.classList.remove('pre-open'));
  else await painted;
  readRoot.classList.remove('pre-open');
  if (current !== book) return; // 取书途中已经点了取消
  libRoot.inert = true;
  // 阅读时把书架整个收起：手机浏览器里，身后那张长长的书架会被手指带着滚动、缩放
  libY = scrollY;
  libRoot.classList.add('behind');
  await opening;
}

async function close({ fromPop = false } = {}) {
  if (!current) return;
  const id = current.id;
  current = null;
  libRoot.inert = false;
  libRoot.classList.remove('behind');
  library.render();
  scrollTo(0, libY);
  await sleep(0);
  const target = document.querySelector(`.book[data-key="${id}"] .cover, .hero-main[data-id="${id}"] .cover`) || coverEl;
  const p = paperColor();
  readRoot.classList.add('leaving');
  const anim = closeBook(target, p);
  await reader.close();
  readRoot.classList.remove('leaving');
  await anim;
  // 面板开着时退出，历史里多一步，一并退掉
  if (!fromPop && location.hash.startsWith('#/b/')) { stepping = true; history.go(atLayer() ? -2 : -1); }
}

// ---------- 返回键 ----------
// 目录、设置、搜索等面板和写笔记的窗口打开时，在历史里压一步（地址不变，state.layer = true）：
// 手机按返回、侧滑返回退掉的是这一步，只收起面板，不离开书。面板从别处关掉（点空白、选了章节、按 ✕）时把这一步收回。
const atLayer = () => !!history.state?.layer;
let stepping = false; // 正在由程序后退，等它的 popstate
function syncLayer() {
  if (stepping) return;
  const want = !!current && reader.layered;
  if (want === atLayer()) return;
  if (want) history.pushState({ book: current.id, layer: true }, '', location.href);
  else if (current || !location.hash.startsWith('#/b/')) { stepping = true; history.back(); } // 正在合书时由 close() 一并退
}
function onPop() {
  const ours = stepping; stepping = false;
  if (!ours && !atLayer() && current && reader.layered && location.hash === '#/b/' + current.id) reader.dismissLayer();
  else route();
  syncLayer();
}

function route() {
  const m = /^#\/b\/([\w-]+)/.exec(location.hash);
  if (m && (!current || current.id !== m[1])) {
    const b = store.books.get(m[1]);
    if (b) open(b, null, { push: false, animate: false });
  } else if (!m && current) close({ fromPop: true });
}

async function boot() {
  await store.init();
  applyTheme(store.settings);
  watchTime(() => store.settings);
  watchFonts();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(store.settings));
  library = new Library(libRoot, { onOpen: (b, el) => open(b, el) });
  reader = new Reader(readRoot);
  reader.onExit = () => close();
  reader.onLayer = () => queueMicrotask(syncLayer); // 换面板是「先关后开」，合在一起看
  window.__zb = { store, reader, library };
  library.render();
  document.documentElement.classList.add('ready');
  store.on('books', () => { if (!current) library.render(); });
  store.on('states', () => { if (!current) library.render(); });
  store.on('order', () => { if (!current) library.render(); });
  store.on('auth', () => library.render());
  store.on('settings', (s, remote, patch = {}) => {
    applyTheme(s);
    if (current) reader.onSettings(s, remote, remote ? Object.keys(s).reduce((o, k) => (o[k] = s[k], o), {}) : patch);
  });
  if (atLayer()) { // 面板开着时刷新了网页：面板已不在，多出的那一步先退掉
    await Promise.race([new Promise(r => { addEventListener('popstate', r, { once: true }); history.back(); }), sleep(1000)]);
  }
  addEventListener('popstate', onPop);
  if (location.hash.startsWith('#/b/')) {
    // 等云端书目到位再打开
    for (let i = 0; i < 40 && !store.books.get(location.hash.slice(4)); i++) await sleep(100);
    route();
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    // 新版外壳在后台装好后先等着，不打断正在用的页面；下次打开网页时让它接管并立即刷新（都走本机缓存）
    const fresh = performance.now() < 4000;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (reloading) location.reload(); });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
      if (reg.waiting && navigator.serviceWorker.controller && fresh && !current) { reloading = true; reg.waiting.postMessage('activate'); }
    }).catch(() => {});
    // 空闲时把 PDF 渲染库取进缓存，第一次打开 PDF 不用再等它
    setTimeout(() => (window.requestIdleCallback || setTimeout)(() => { for (const u of ['vendor/pdfjs/pdf.min.mjs', PDF_WORKER]) fetch(u).catch(() => {}); }), 20000);
  }
  store.on('offline', () => toast('离线中：本机书籍和已缓存的书仍可阅读'));
}
boot();
