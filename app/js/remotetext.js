// 云端 TXT 按章取：服务器把书切好章（与本机同一份 plain.js），打开时一次取回目录与当前位置附近的几章，
// 立即可读；往后翻、跳目录、拖进度时缺哪章取哪章（顺着往后读会越取越多，一次最多 64 章）。
// 同时后台把原文件取进本机缓存，取齐后改用本机解析，之后完全离线。
import { decodeText, plainSections } from './plain.js';

const TRIES = 4;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url, signal) {
  for (let n = 1; ; n++) {
    try {
      const r = await fetch(url, { credentials: 'same-origin', signal });
      if (r.ok) return await r.json();
      if (r.status < 500 && r.status !== 408 && r.status !== 429) throw Object.assign(new Error('取书失败（' + r.status + '）'), { fatal: true });
      throw new Error('取书失败（' + r.status + '）');
    } catch (e) {
      if (e.name === 'AbortError' || e.fatal || n >= TRIES) throw e;
      await sleep(500 * 2 ** (n - 1));
    }
  }
}

// at：要先读的章节序号；src：cache.js 的块源（后台补齐整本，取齐后改用本机解析）
export async function remoteTextBook(book, { at = 0, src, signal } = {}) {
  const base = 'api/text/' + encodeURIComponent(book.id);
  const head = await getJSON(`${base}?at=${at}`, signal);
  const html = new Map();
  const put = (from, list) => list.forEach((x, k) => html.set(from + k, x));
  put(head.from, head.html);
  const n = head.sections.length;

  // 本机整本：后台取齐后解析一次
  let local = null;
  const whenLocal = () => src ? src.whenDone() : new Promise(() => {});
  const localBook = () => local ||= (async () => {
    await whenLocal();
    const blob = await src.blob();
    return blob ? plainSections(decodeText(await blob.arrayBuffer())).sections : null;
  })().catch(() => null);
  if (src?.done) localBook();

  // 缺的章成批取：顺着往后读时批量翻倍
  const pending = new Map(); // 章节序号 -> Promise
  let lastEnd = -1, run = 4;
  const fetchFrom = i => {
    const seq = i === lastEnd;
    run = seq ? Math.min(64, run * 2) : 4;
    if (!seq && i > 0 && !html.has(i - 1) && !pending.has(i - 1)) i--; // 跳转时顺带上一章（往回翻页要用）
    let k = 0; while (k < run + (seq ? 0 : 1) && i + k < n && !html.has(i + k) && !pending.has(i + k)) k++;
    lastEnd = i + k;
    const p = getJSON(`${base}?from=${i}&n=${k}`).then(j => { if (j.v !== head.v) throw new Error('书已更新，请重新打开'); put(j.from, j.html); })
      .finally(() => { for (let x = i; x < i + k; x++) pending.delete(x); });
    for (let x = i; x < i + k; x++) pending.set(x, p);
    return p;
  };
  const load = async i => {
    for (;;) {
      if (html.has(i)) {
        if (i + 1 < n && !html.has(i + 1) && !pending.has(i + 1) && !local) fetchFrom(i + 1).catch(() => {}); // 预取下一章
        return html.get(i);
      }
      if (src?.done) { const all = await localBook(); if (all?.length === n) { html.set(i, all[i].html); continue; } }
      await (pending.get(i) || fetchFrom(i));
    }
  };

  return {
    kind: 'flow', title: book.title || '', author: book.author || '',
    sections: head.sections.map((s, i) => ({ title: s.title, size: s.size, load: () => load(i) })),
    toc: head.toc,
    whenLocal: async () => { await whenLocal(); await localBook(); },
    resolveLink: async () => null,
    getCover: async () => null,
    destroy() {},
  };
}
