// 宋、楷两套网页字体按常用程度切成一两百个小文件，页面上出现哪些字，浏览器才去取哪几个。
// 网络慢时后到的字先用系统黑体顶着；某个文件没取到，浏览器不会再试，那些字就一直是黑体。
// 这里补两件事：取失败的隔一会儿重试；某套字体真的用上了，就在后台把它的其余文件也取齐（离线外壳会存下来），
// 之后翻到哪页都不再夹着黑体。系统自带宋体的设备用不到网页字体，不会白下载。
const WARM = new Set(['LXGW WenKai Screen', 'ZB Serif']); // 补字的 Ext 两套只在遇到生僻字时取，不预取
const TRIES = 5;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const nameOf = f => f.family.replace(/^["']|["']$/g, '');
const groupOf = f => nameOf(f) + '|' + f.weight;

// 样式表里每个字体文件的地址：FontFace 对象不给，只能从规则里按「字体 + 字重 + 字符范围」对上
const rangeKey = s => String(s || '').toUpperCase().replace(/\s+/g, '');
function sources() {
  const out = new Map();
  for (const sheet of document.styleSheets) {
    let rules; try { rules = sheet.cssRules; } catch { continue; }
    if (!/\/fonts\//.test(sheet.href || '')) continue;
    for (const r of rules) {
      const url = /url\(\s*["']?([^"')]+)/.exec(r.style?.getPropertyValue('src') || '')?.[1]; if (!url) continue;
      const family = r.style.getPropertyValue('font-family').replace(/["']/g, '').trim(), weight = r.style.getPropertyValue('font-weight') || '400';
      out.set([family, weight, rangeKey(r.style.getPropertyValue('unicode-range'))].join('|'), new URL(url, sheet.href).href);
    }
  }
  return out;
}

let check = () => {};
export const checkFonts = () => check(); // 开书后叫一次：字体可能早在书架上就取好了，不会再有事件

export function watchFonts(fonts = document.fonts) {
  if (!fonts?.addEventListener) return;
  let urls = null;
  const tried = new Set(), warmed = new Set();
  const urlOf = f => { const k = [nameOf(f), f.weight === 'normal' ? '400' : f.weight, rangeKey(f.unicodeRange)].join('|'); return urls?.get(k) || (urls = sources()).get(k); };

  // 失败的 FontFace 不能重新加载：换一个同样的顶上
  async function retry(face) {
    const url = urlOf(face); if (!url || tried.has(url)) return;
    tried.add(url);
    for (let n = 0; n < TRIES; n++) {
      await sleep(1500 * 2 ** n);
      try {
        const r = await fetch(url, n ? { cache: 'reload' } : undefined); if (!r.ok) continue;
        const nf = new FontFace(nameOf(face), await r.arrayBuffer(), { weight: face.weight, style: face.style, unicodeRange: face.unicodeRange, display: 'swap' });
        await nf.load(); fonts.add(nf);
        return;
      } catch {}
    }
    tried.delete(url); // 网络一直不通：下次有动静时再来
  }
  async function warm(group) {
    if (warmed.has(group)) return;
    warmed.add(group);
    await sleep(3000); // 先让眼前这页要的字取完
    const todo = [...fonts].filter(f => groupOf(f) === group && f.status === 'unloaded');
    const work = async () => { for (let f; (f = todo.shift());) if (f.status === 'unloaded') await f.load().catch(() => {}); };
    await Promise.all([work(), work(), work()]);
  }
  // 每次都把整个集合看一遍，不靠事件里带的列表（Safari 内核给的不全）
  check = () => {
    const reading = document.documentElement.classList.contains('reading');
    for (const f of [...fonts]) {
      if (f.status === 'error') retry(f);
      else if (reading && f.status === 'loaded' && WARM.has(nameOf(f))) warm(groupOf(f));
    }
  };
  fonts.addEventListener('loadingerror', check);
  fonts.addEventListener('loadingdone', check);
}
