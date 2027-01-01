// 知白 · 离线外壳：页面、脚本、样式、字体、渲染库一律「缓存优先」，打开网页不再逐个文件回源等待
// （经 CDN 每个请求要一两秒，脚本又是一层层 import 的，网络优先时光启动就要等好几秒）。
// 版本靠 BUILD 区分：tools/deploy.sh 部署时把它改成当次的版本号。浏览器发现 sw.js 变了就在后台装新外壳，
// 装好后先等着，不打断正在用的页面；下次打开网页时页面让它接管并立即刷新一次（都走本机缓存，很快）。
// 带版本号的封面（api/cover/<id>?v=…）也缓存优先：换封面时地址会变。
const BUILD = 'dev';
const V = 'zb-' + BUILD;
const COVERS = 'zb-covers';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css', 'icons/icon.svg',
  'js/main.js', 'js/polyfill.js', 'js/fonts.js', 'js/util.js', 'js/db.js', 'js/cache.js', 'js/plain.js', 'js/remotetext.js', 'js/store.js', 'js/library.js', 'js/reader.js', 'js/pager.js', 'js/flow.js',
  'js/pdfdoc.js', 'js/annot.js', 'js/reflow.js', 'js/formats.js', 'js/markdown.js', 'js/mdcopy.js', 'js/opener.js', 'js/theme.js',
  'js/md5.js', 'js/summary.js', 'js/clipboard.js', 'js/layout.js', 'js/ctxmenu.js', 'js/htmldoc.js', 'js/webshot.js',
  'vendor/purify.es.mjs', 'vendor/temml/Temml-Local.css', 'fonts/serif/serif.css', 'fonts/wenkai/wenkai.css', 'fonts/ext/ext.css',
];
// 大文件（PDF 渲染库约 1.7 MB）不在安装时抢带宽：首次用到或页面空闲时再取，取过即缓存
self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => Promise.all(SHELL.map(u => fetch(new Request(u, { cache: 'reload' })).then(r => r.ok && c.put(u, r)).catch(() => {})))));
});
self.addEventListener('message', e => { if (e.data === 'activate') self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    // 换版本时，旧版缓存里没变的大文件（字体、渲染库）搬过来，不必重新下载
    const keep = await caches.open(V);
    for (const k of await caches.keys()) {
      if (!k.startsWith('zb-') || k === V || k === COVERS) continue;
      const old = await caches.open(k);
      for (const req of await old.keys()) if (/\/(vendor|fonts|icons)\//.test(req.url) && !(await keep.match(req))) await keep.put(req, await old.match(req));
      await caches.delete(k);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (/\/api\/cover\//.test(url.pathname) && url.searchParams.get('v')) {
    e.respondWith(caches.open(COVERS).then(async c => (await c.match(req)) || fetch(req).then(res => { if (res.ok && res.status === 200) c.put(req, res.clone()); return res; })));
    return;
  }
  if (url.pathname.includes('/api/') || /\/(sw\.js|REVISION)$/.test(url.pathname)) return;
  const nav = req.mode === 'navigate';
  e.respondWith((async () => {
    const c = await caches.open(V);
    const hit = await c.match(nav ? 'index.html' : req);
    if (hit) return hit;
    try {
      const res = await fetch(req, nav ? { cache: 'no-cache' } : undefined);
      if (res.ok && res.status === 200 && !nav) c.put(req, res.clone());
      return res;
    } catch (err) {
      const any = await caches.match(nav ? 'index.html' : req);
      if (any) return any;
      throw err;
    }
  })());
});
