// 自带 pdf.js 的补丁（tools/patch-pdfjs.mjs）：扁平页面树的大 PDF 打开时不再把整本的块都请求一遍
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const WORKER = new URL('../app/vendor/pdfjs/pdf.worker.min.mjs', import.meta.url);

// 造一份 PDF：tree 为页面树（数字 = 一页，数组 = 一个 Pages 节点）；每页后面垫一段填充流，让各页落在不同的块里
function makePdf(tree, pad = 70000) {
  const objs = new Map(); let next = 1, pageNo = 0;
  const alloc = () => next++;
  const font = alloc(); objs.set(font, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const node = (kids, parent) => {
    const id = alloc(); const refs = []; let count = 0;
    for (const k of kids) {
      if (Array.isArray(k)) { const r = node(k, id); refs.push(r.id); count += r.count; continue; }
      const n = ++pageNo, pid = alloc(), cid = alloc(), fid = alloc();
      const s = `BT /F1 24 Tf 50 300 Td (P${n}) Tj ET`;
      objs.set(cid, `<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
      objs.set(fid, `<< /Length ${pad} >>\nstream\n${'%'.repeat(pad)}\nendstream`);
      objs.set(pid, `<< /Type /Page /Parent ${id} 0 R /MediaBox [0 0 ${300 + n} 400] /Contents ${cid} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`);
      refs.push(pid); count++;
    }
    objs.set(id, `<< /Type /Pages${parent ? ` /Parent ${parent} 0 R` : ''} /Kids [${refs.map(r => r + ' 0 R').join(' ')}] /Count ${count} >>`);
    return { id, count };
  };
  const root = node(tree, 0);
  const cat = alloc(); objs.set(cat, `<< /Type /Catalog /Pages ${root.id} 0 R >>`);
  let out = '%PDF-1.4\n'; const off = [];
  for (let i = 1; i < next; i++) { off[i] = out.length; out += `${i} 0 obj\n${objs.get(i)}\nendobj\n`; }
  const x = out.length;
  out += `xref\n0 ${next}\n0000000000 65535 f \n` + off.slice(1).map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${next} /Root ${cat} 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

async function openRanged(buf) {
  const pdfjs = await import('../app/vendor/pdfjs/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = WORKER.href;
  const range = new pdfjs.PDFDataRangeTransport(buf.length, null);
  const asked = [];
  range.requestDataRange = (b, e) => { asked.push([b, e]); setTimeout(() => range.onDataRange(b, buf.slice(b, e)), 1); };
  const pdf = await pdfjs.getDocument({ range, rangeChunkSize: 65536, disableAutoFetch: true, disableStream: true, isEvalSupported: false, verbosity: 0 }).promise;
  return { pdf, asked };
}
const label = async (pdf, n) => { const p = await pdf.getPage(n); const t = await p.getTextContent(); return [p.view[2], t.items.map(x => x.str).join('')]; };

test('pdf.js 已打补丁', () => {
  assert.ok(fs.readFileSync(WORKER, 'utf8').includes('/*zb:flatpages*/'), '升级 pdf.js 后要重跑 node tools/patch-pdfjs.mjs');
});

test('扁平页面树：打开、看第一页、跳到后面某页都只取少量块', async () => {
  const N = 120, buf = makePdf(Array.from({ length: N }, (_, i) => i));
  const chunks = Math.ceil(buf.length / 65536);
  const { pdf, asked } = await openRanged(buf);
  assert.equal(pdf.numPages, N);
  assert.deepEqual(await label(pdf, 1), [301, 'P1']);
  const afterFirst = asked.length;
  assert.ok(afterFirst <= 6, `打开并读第一页请求了 ${afterFirst} 块（全书 ${chunks} 块）`);
  assert.deepEqual(await label(pdf, 90), [390, 'P90']);
  assert.ok(asked.length - afterFirst <= 3, `跳到第 90 页又请求了 ${asked.length - afterFirst} 块`);
  await pdf.loadingTask.destroy();
});

test('嵌套页面树：页序不变', async () => {
  // 顶层 Count 等于 Kids 个数但并非全是页，确保不会走错捷径
  const buf = makePdf([[1, 2], 3, [[4], 5, 6], 7], 10);
  const { pdf } = await openRanged(buf);
  assert.equal(pdf.numPages, 7);
  for (const n of [7, 3, 1, 5, 2, 6, 4]) assert.deepEqual(await label(pdf, n), [300 + n, 'P' + n]);
  await pdf.loadingTask.destroy();
});
