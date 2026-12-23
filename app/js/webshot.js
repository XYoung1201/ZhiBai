// HTML 长文的封面：把网页开头那一屏缩成一张图，存成普通封面（本机 + 云端），以后各端直接用。
// 做法：在沙箱 iframe 里把页面跑起来（不给 allow-same-origin，和阅读时一样碰不到书库），等它画完，
// 由注入的 shotAgent 把当前画面写成一段自足的 XHTML（画布、图片换成 data: 地址），
// 外面再包进 SVG 的 foreignObject 当图片画出来。SVG 图片里不运行脚本、也不联网。
import { injectHead, isRichPage, storageStub } from './htmldoc.js';

export const SHOT_W = 720, SHOT_H = 1008; // 与封面同为 5:7；宽度取平板大小，缩小后标题还认得出

// 注入页面的脚本（以源码形式放进 iframe，不能引用本模块里的东西）
function shotAgent(W, H, id) {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const within = (p, ms) => Promise.race([Promise.resolve(p).catch(() => null), wait(ms).then(() => null)]);
  const NAME = /^(?:xlink:|xml:)?[A-Za-z_][\w.-]*$/;
  const toData = blob => new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result); f.onerror = () => r(''); f.readAsDataURL(blob); });
  const rules = s => { try { return [...s.cssRules].map(r => r.cssText).join('\n'); } catch { return null; } };
  async function sheet(s) {
    let css = rules(s);
    if (css == null && s.href) css = await within(fetch(s.href, { credentials: 'omit' }).then(r => r.ok ? r.text() : ''), 3000);
    return css && s.media?.mediaText ? `@media ${s.media.mediaText}{${css}}` : css || '';
  }
  async function picture(img) {
    const src = img.currentSrc || img.src;
    if (/^data:/i.test(src)) return src;
    if (!img.naturalWidth) return '';
    try {
      const c = document.createElement('canvas'), k = Math.min(1, W / img.naturalWidth);
      c.width = Math.max(1, img.naturalWidth * k); c.height = Math.max(1, img.naturalHeight * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL();
    } catch {}
    const b = await within(fetch(src, { credentials: 'omit' }).then(r => r.ok ? r.blob() : null), 3000);
    return b ? toData(b) : '';
  }
  async function shoot() {
    scrollTo(0, 0);
    const jobs = [];
    const copy = el => {
      if (el.nodeType === 3) return document.createTextNode(el.data.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, ''));
      if (el.nodeType !== 1 || /^(script|noscript|template|iframe|object|embed|link|meta|base|title|audio)$/i.test(el.localName)) return null;
      let to = el.cloneNode(false);
      if (el.localName === 'canvas' || el.localName === 'video') {
        const r = getComputedStyle(el); to = document.createElement('img');
        for (const a of el.attributes) if (!/^(src|width|height)$/i.test(a.name)) to.setAttribute(a.name, a.value);
        to.style.width = r.width; to.style.height = r.height;
        try { if (el.localName === 'canvas') to.src = el.toDataURL(); else if (/^data:/i.test(el.poster)) to.src = el.poster; } catch {}
      } else if (el.localName === 'img') {
        for (const a of ['srcset', 'sizes', 'loading']) to.removeAttribute(a);
        const box = el.getBoundingClientRect();
        // 图片取不到时也占住原来的位置
        if (!el.getAttribute('style')?.includes('height')) { to.style.width = getComputedStyle(el).width; to.style.height = getComputedStyle(el).height; }
        to.removeAttribute('src');
        if (box.top < H) jobs.push(picture(el).then(s => { if (s) to.setAttribute('src', s); }));
      } else if (el.localName === 'style') {
        to.textContent = el.textContent.trim() || (el.sheet && rules(el.sheet)) || '';
        return to;
      } else if (el.localName === 'input' && !/^(password|file)$/i.test(el.type)) to.setAttribute('value', el.value);
      for (const a of [...to.attributes]) if (!NAME.test(a.name) || /^on/i.test(a.name)) to.removeAttribute(a.name);
      for (const c of el.childNodes) {
        // 画面以下很远的内容不必带上（留两屏，免得居中、撑高之类的布局变样）
        if (c.nodeType === 1 && c.getBoundingClientRect().top > H * 3) continue;
        const n = copy(c); if (n) to.append(n);
      }
      return to;
    };
    const html = document.documentElement, hs = getComputedStyle(html), bs = getComputedStyle(document.body);
    const out = copy(html);
    for (const l of document.querySelectorAll('link[rel~="stylesheet" i]')) if (l.sheet) {
      const st = document.createElement('style'); jobs.push(sheet(l.sheet).then(t => { st.textContent = t; }));
      out.querySelector('head')?.prepend(st);
    }
    for (const s of document.adoptedStyleSheets || []) { const st = document.createElement('style'); st.textContent = rules(s) || ''; out.append(st); }
    // 入场动画直接到终点，不然截到的是还没浮现的空白
    const end = document.createElement('style');
    end.textContent = '*,*::before,*::after{animation-duration:.001s!important;animation-delay:-1s!important;animation-iteration-count:1!important;animation-fill-mode:both!important;transition:none!important}';
    out.append(end);
    await Promise.all(jobs);
    const clear = c => /^(transparent|rgba\(.*, 0\))$/.test(c);
    out.style.fontSize = hs.fontSize; out.style.minHeight = H + 'px'; out.style.display = 'block';
    const attrs = {}; for (const a of out.attributes) if (/^(class|lang|dir|data-[\w-]+)$/.test(a.name)) attrs[a.name] = a.value;
    parent.postMessage({ zbShot: id, html: new XMLSerializer().serializeToString(out), attrs, fontSize: hs.fontSize, bg: !clear(hs.backgroundColor) ? hs.backgroundColor : !clear(bs.backgroundColor) ? bs.backgroundColor : '#fff' }, '*');
  }
  const loaded = new Promise(r => { if (document.readyState === 'complete') r(); else addEventListener('load', r); });
  (async () => {
    await within(loaded, 6000);
    await within(document.fonts?.ready, 2000);
    await wait(1200); // 图表、入场动画画完
    try { await shoot(); } catch (e) { parent.postMessage({ zbShot: id, error: String(e) }, '*'); }
  })();
}
export const shotSource = id => `<script>(${storageStub})();(${shotAgent})(${SHOT_W},${SHOT_H},${JSON.stringify(id)});document.currentScript.remove()</script>`;

const escAttr = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// 页面写在 :root 上的变量、字号落在 SVG 根上，再由里面的 <html> 继承；根的尺寸不许被页面样式改掉
export function shotSvg({ html, attrs = {}, fontSize = '16px', bg = '#fff' }) {
  const own = Object.entries(attrs).filter(([k]) => /^(class|lang|dir|data-[\w-]+)$/.test(k)).map(([k, v]) => ` ${k}="${escAttr(v)}"`).join('');
  const fix = `width:${SHOT_W}px!important;height:${SHOT_H}px!important;min-width:0!important;max-width:none!important;max-height:none!important;margin:0!important;padding:0!important;position:static!important;display:block!important;transform:none!important;opacity:1!important;filter:none!important;overflow:hidden!important;font-size:${fontSize}!important`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SHOT_W}" height="${SHOT_H}" viewBox="0 0 ${SHOT_W} ${SHOT_H}"${own} style="${escAttr(fix)}"><rect width="100%" height="100%" style="${escAttr(`fill:${bg}!important;stroke:none!important`)}"/><foreignObject x="0" y="0" width="${SHOT_W}" height="${SHOT_H}">${html}</foreignObject></svg>`;
}

// 没有自带样式的网页，给一份朴素的排版，免得缩成一片小字
const PLAIN = '<style>body{margin:0;padding:72px 64px;font:26px/1.8 "Songti SC","Noto Serif SC",serif;color:#2b2a27;background:#fbfaf7}h1{font-size:46px;line-height:1.35}img{max-width:100%}</style>';

function capture(html, timeout) {
  return new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2);
    const frame = document.createElement('iframe');
    frame.className = 'web-shot'; frame.setAttribute('sandbox', 'allow-scripts'); frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('aria-hidden', 'true'); frame.tabIndex = -1; frame.inert = true;
    // 缩得很小、压在页面底下，但留在视口里：移出视口的跨源 iframe 会被浏览器停掉绘制，滚动浮现的内容就出不来
    frame.style.width = SHOT_W + 'px'; frame.style.height = SHOT_H + 'px';
    const done = (fn, v) => { clearTimeout(t); removeEventListener('message', on); frame.remove(); fn(v); };
    const on = e => {
      if (e.source !== frame.contentWindow || e.data?.zbShot !== id) return;
      const d = e.data;
      if (typeof d.html !== 'string') return done(reject, new Error(String(d.error || '截取失败')));
      const css = (v, re, or) => re.test(v) ? v : or;
      done(resolve, { html: d.html, attrs: d.attrs && typeof d.attrs === 'object' ? d.attrs : {}, fontSize: css(d.fontSize, /^[\d.]+px$/, '16px'), bg: css(d.bg, /^[\w#(),.%/ -]{1,80}$/, '#fff') });
    };
    const t = setTimeout(() => done(reject, new Error('截取超时')), timeout);
    addEventListener('message', on);
    frame.srcdoc = injectHead(html, shotSource(id) + (isRichPage(html) ? '' : PLAIN));
    document.body.append(frame);
  });
}

// 返回 JPEG Blob；页面太特殊、浏览器不支持时抛错，书架继续用生成的封面
export async function htmlCover(html, { timeout = 25000 } = {}) {
  const svg = shotSvg(await capture(html, timeout));
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  await img.decode();
  const c = document.createElement('canvas'); c.width = SHOT_W; c.height = SHOT_H;
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  await new Promise(r => setTimeout(r, 150)); // 内嵌的字体、图片可能晚一拍才画上
  g.drawImage(img, 0, 0);
  return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('无法导出')), 'image/jpeg', .86));
}
