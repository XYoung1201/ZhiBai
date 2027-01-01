// 给自带的 pdf.js worker 打补丁，让云端大 PDF 能「取到哪页显示哪页」。升级 app/vendor/pdfjs 后重跑一次：
//   node tools/patch-pdfjs.mjs
// 补丁内容有变时，把 app/js/pdfdoc.js 里 PDF_WORKER 的 v 加一，否则浏览器和 CDN 一直用旧缓存。
// 可重复执行；找不到要改的代码时报错退出（pdf.js 版本变了，需要重新对照源码）。
//
// 为什么要改：pdf.js 的 Catalog.getPageDict() 第一次走到顶层 Pages 节点时，会把它的所有 Kids 一次性
// fetchAsync 预取。很多 PDF（扫描版、ReportLab、不少转换器的输出）页面树是扁平的，几百页全挂在顶层，
// 页面对象又散落在整个文件里，于是打开文档时 pdf.js 就把每页所在的块全部请求一遍——等于整本下完才显示第一页。
// 本机文件无所谓，按 Range 分块取的云端书就成了「取书 100% 才能看」。
//
// 补丁三处：
// 1. 顶层 Count 等于 Kids 个数时（扁平树，每个 kid 就是一页），第 n 页直接取 Kids[n]，不用从头数；
// 2. 预取只取目标页及之前的 kid（走到目标页本来就要用到），不再预取整棵树；
// 3. 文件头加载 app/js/polyfill.js，给旧浏览器补上 worker 里用到的新接口。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../app/vendor/pdfjs/pdf.worker.min.mjs');
let s = fs.readFileSync(file, 'utf8');
const MARK = '/*zb:flatpages*/';
const POLY = 'import"../../js/polyfill.js";';
const hadPoly = s.startsWith(POLY);
if (!hadPoly) s = POLY + s;
if (s.includes(MARK)) {
  if (!hadPoly) fs.writeFileSync(file, s);
  console.log(hadPoly ? 'pdf.js 已打过补丁' : 'pdf.js 已补上 polyfill');
  process.exit(0);
}

const edits = [
  [
    'const r=this.xref,s=this.pageKidsCountCache,i=this.pageIndexCache,o=this.pageDictCache;let l=0;',
    'const r=this.xref,s=this.pageKidsCountCache,i=this.pageIndexCache,o=this.pageDictCache;let l=0;' + MARK +
      '{const T=this.toplevelPagesDict,K=T.getRaw("Kids"),C=T.getRaw("Count");' +
      'if(Array.isArray(K)&&Number.isInteger(C)&&C===K.length&&K[e]instanceof Ref){const R=K[e],D=await(o.get(R)||r.fetchAsync(R));' +
      'if(D instanceof Dict){let Y=D.getRaw("Type");Y instanceof Ref&&(Y=await r.fetchAsync(Y));' +
      'if(isName(Y,"Page")||!D.has("Kids")){s.has(R)||s.put(R,1);i.has(R)||i.put(R,e);return[D,R]}}}}',
  ],
  [
    'for(let e=u.length-1;e>=0;e--){const n=u[e];t.push(n);a===this.toplevelPagesDict&&n instanceof Ref&&!o.has(n)&&o.put(n,r.fetchAsync(n))}',
    'for(let k=u.length-1;k>=0;k--){const n=u[k];t.push(n);a===this.toplevelPagesDict&&k<=e&&n instanceof Ref&&!o.has(n)&&o.put(n,r.fetchAsync(n))}',
  ],
];
for (const [from, to] of edits) {
  const n = s.split(from).length - 1;
  if (n !== 1) { console.error(`pdf.js 补丁：找到 ${n} 处「${from.slice(0, 60)}…」，应为 1 处。pdf.js 版本变了？`); process.exit(1); }
  s = s.replace(from, () => to);
}
fs.writeFileSync(file, s);
console.log('pdf.js 已打补丁：', file);
