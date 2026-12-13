// 纯文本解码与分章：不依赖 DOM，浏览器与服务器共用同一份代码，
// 两边切出的章节完全一致（服务器按章节分段下发 TXT 时，阅读位置、笔记照样对得上）。
// ---------- 文本解码 ----------
export function decodeText(buf) {
  const u8 = new Uint8Array(buf);
  const dec = (enc, b = u8, fatal = false) => new TextDecoder(enc, { fatal }).decode(b);
  if (u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) return dec('utf-8', u8.subarray(3));
  if (u8[0] === 0xFF && u8[1] === 0xFE) return dec('utf-16le', u8.subarray(2));
  if (u8[0] === 0xFE && u8[1] === 0xFF) return dec('utf-16be', u8.subarray(2));
  let zo = 0, ze = 0; const n = Math.min(u8.length, 4096);
  for (let i = 0; i < n; i++) if (!u8[i]) (i % 2 ? zo++ : ze++);
  if (zo > n / 8) return dec('utf-16le');
  if (ze > n / 8) return dec('utf-16be');
  try { return dec('utf-8', u8, true); } catch {}
  const gb = dec('gb18030');
  // 粗判繁体 Big5：GB 解码后出现大量私用区/罕见字时改用 Big5
  const odd = (gb.slice(0, 20000).match(new RegExp('[\ue000-\uf8ff\u3400-\u4dbf\u9fa6-\u9fff]', 'g')) || []).length;
  if (odd > 50) { try { return dec('big5'); } catch {} }
  return gb;
}

// ---------- 纯文本 → 章节 ----------
const NUM = '0-9零〇一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟';
const HEAD_RE = new RegExp(`^(?:第[${NUM}]+[章节回卷部篇集幕讲话](?:[\\s:：、.．·—-].{0,40}|$)|卷[${NUM}]+(?:\\s.{0,30})?$|(?:序章?|楔子|引子|前言|引言|后记|尾声|番外.{0,20}|自序|代序|跋|附录.{0,20}|序言|导言|结语)(?:[\\s:：·].{0,30})?$|(?:chapter|part|book)\\s+[0-9ivxlc]+\\b.{0,50}$)`, 'i');
const isVolume = s => /^(?:第[^章节回]+[卷部篇集]|卷[^\s]+|part\s|book\s)/i.test(s);
const CNN = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnNum(s) { let t = 0, c = 0; for (const ch of s) { if (ch in CNN) c = CNN[ch]; else if (ch === '十') { t += (c || 1) * 10; c = 0; } else if (ch === '百') { t += (c || 1) * 100; c = 0; } } return t + c; }
const esc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

export function plainSections(text) {
  text = text.replace(/\r\n?/g, '\n').replace(/ /g, ' ');
  let lines = text.split('\n');
  // 硬换行合并：段落以空行分隔、且块内行不缩进时
  const blank = lines.filter(l => !l.trim()).length;
  if (blank > lines.length * .25) {
    const blocks = text.split(/\n\s*\n/);
    // 只有当块内各行（除末行）普遍接近满行、且不以句读收尾时，才视为硬换行
    const lens = lines.map(l => l.trim().length).filter(n => n > 0).sort((a, b) => a - b);
    const full = lens[Math.floor(lens.length * .9)] || 0;
    let inner = 0, wrapped = 0;
    for (const b of blocks) {
      const ls = b.split('\n').map(l => l.trim()).filter(Boolean);
      for (const l of ls.slice(0, -1)) { inner++; if (l.length >= full * .7 && !/[。！？!?”」』…：:；;]$/.test(l)) wrapped++; }
    }
    if (inner > 20 && wrapped > inner * .6) {
      lines = blocks.flatMap(b => {
        const out = [];
        for (const l of b.split('\n').map(x => x.trim()).filter(Boolean)) {
          const prev = out[out.length - 1];
          if (prev == null || HEAD_RE.test(prev) || HEAD_RE.test(l) || /[。！？!?”」』…]$/.test(prev) || prev.length < full * .7) out.push(l);
          else out[out.length - 1] = /[　-鿿＀-￯]$/.test(prev) || /^[　-鿿＀-￯]/.test(l) ? prev + l : prev + ' ' + l;
        }
        return out;
      });
    }
  }
  const paras = lines.map(l => l.replace(/^[\s　]+|[\s　]+$/g, '')).filter(Boolean);
  const heads = [];
  paras.forEach((p, i) => { if (p.length <= 46 && HEAD_RE.test(p) && !/[。！？；，]$/.test(p)) heads.push(i); });
  // 「一、」「1.」式弱标题：须按序递增且彼此相隔足够远，避免把正文列表当成章节
  if (heads.length < 3) {
    const WEAK = /^([一二三四五六七八九十百]+|\d{1,3})\s*[、.．]\s*(\S.{0,30})$/;
    let expect = 1, last = -99;
    paras.forEach((p, i) => {
      const m = WEAK.exec(p);
      if (!m || /[。！？；，]$/.test(p)) return;
      const n = /\d/.test(m[1]) ? +m[1] : cnNum(m[1]);
      if (n === 1 && i - last > 12 && expect !== 1) expect = 1;
      if (n === expect && (i - last > 12 || expect === 1)) { heads.push(i); last = i; expect++; }
    });
    heads.sort((a, b) => a - b);
  }
  const useHeads = heads.length >= 3 && heads.length <= paras.length / 1.5;
  const sections = [], toc = [];
  const push = (title, body, level = 1) => {
    const s = sections.length;
    const html = !body.length && title ? `<div class="titlepage part"><h1>${esc(title)}</h1></div>` : (title ? `<h2 class="chap">${esc(title)}</h2>` : '') + body.map(p => `<p>${esc(p)}</p>`).join('');
    sections.push({ title, html });
    if (title) toc.push({ label: title, level, s });
  };
  const chunk = (title, body, level) => {
    // 超长章节切片，单片约 1.6 万字
    let part = [], n = 0, k = 0;
    for (const p of body) {
      part.push(p); n += p.length;
      if (n > 16000) { push(k++ ? `${title || '正文'}（续 ${k}）` : title, part, level); part = []; n = 0; }
    }
    if (part.length || !k) push(k ? `${title || '正文'}（续 ${k}）` : title, part, level);
  };
  if (useHeads) {
    const pre = paras.slice(0, heads[0]);
    if (pre.length && pre.join('').length < 400) {
      // 短小的卷首（书名、作者、译者）排成扉页
      sections.push({ title: '', html: `<div class="titlepage"><h1>${esc(pre[0])}</h1>${pre.slice(1).map(p => `<p>${esc(p)}</p>`).join('')}</div>` });
    } else if (pre.length) chunk('', pre, 1);
    heads.forEach((h, j) => {
      const t = paras[h], body = paras.slice(h + 1, heads[j + 1] ?? paras.length);
      if (isVolume(t) && body.length < 3) { push(t, body, 1); return; }
      chunk(t, body, heads.some(x => isVolume(paras[x])) && !isVolume(t) ? 2 : 1);
    });
  } else {
    let part = [], n = 0, k = 1;
    for (const p of paras) { part.push(p); n += p.length; if (n > 9000) { push(`第 ${k++} 节`, part); part = []; n = 0; } }
    if (part.length || !sections.length) push(sections.length ? `第 ${k} 节` : '', part);
  }
  return { sections, toc };
}

