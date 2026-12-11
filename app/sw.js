// 知白 · 离线外壳：页面、脚本、样式、字体、渲染库一律「缓存优先」，打开网页不再逐个文件回源等待
// （经 CDN 每个请求要两三秒，脚本又是一层层 import 的，网络优先时光启动就要等十几秒）。
// 版本靠 BUILD 区分：tools/deploy.sh 部署时把它改成当次的版本号，浏览器发现 sw.js 变了就装新外壳、
// 预取全部文件，接管后页面自行刷新（正在读书时等回到书架再刷新）。
const BUILD = 'dev';
const V = 'zb-' + BUILD;
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css', 'icons/icon.svg',
  'js/main.js', 'js/util.js', 'js/db.js', 'js/cache.js', 'js/store.js', 'js/library.js', 'js/reader.js', 'js/pager.js', 'js/flow.js',
  'js/pdfdoc.js', 'js/annot.js', 'js/reflow.js', 'js/formats.js', 'js/markdown.js', 'js/mdcopy.js', 'js/opener.js', 'js/theme.js',
  'js/md5.js', 'js/summary.js', 'js/clipboard.js', 'js/layout.js',
  'vendor/purify.es.mjs', 'vendor/temml/Temml-Local.css', 'vendor/pdfjs/pdf.min.mjs', 'vendor/pdfjs/pdf.worker.min.mjs',
];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => Promise.all(SHELL.map(u => fetch(new Request(u, { cache: 'reload' })).then(r => r.ok && c.put(u, r)).catch(() => {})))));
  self.skipWaiting();
});
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('zb-') && k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.includes('/api/') || /\/(sw\.js|REVISION)$/.test(url.pathname)) return;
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
