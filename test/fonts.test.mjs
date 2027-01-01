// 补字字体：样式表与文件对得上，繁体与生僻字有着落
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const dir = new URL('../app/fonts/ext/', import.meta.url), css = fs.readFileSync(new URL('ext.css', dir), 'utf8');
const faces = [...css.matchAll(/font-family:'([^']+)'.*?url\(\.\/([^)]+)\).*?unicode-range:([^}]+)\}/g)].map(([, family, file, r]) => ({ family, file, ranges: r.split(',').map(x => x.slice(2).split('-').map(h => parseInt(h, 16))) }));
const has = (family, ch) => faces.some(f => f.family === family && f.ranges.some(([a, b = a]) => ch.codePointAt(0) >= a && ch.codePointAt(0) <= b));

test('样式表引用的文件都在，也没有多余的文件', () => {
  assert.deepEqual(faces.map(f => f.file).sort(), fs.readdirSync(dir).filter(f => f.endsWith('.woff2')).sort());
});
test('原来两套字体缺的繁体与生僻字都补上了', () => {
  for (const family of ['ZB Serif Ext', 'ZB Kai Ext']) for (const ch of '儈劊囈奩媧廄愴攙劐塥憝戤') assert.ok(has(family, ch), family + ' 缺 ' + ch);
  for (const ch of '乪仾伣') assert.ok(has('ZB Serif Ext', ch), ch);
});
test('宋、楷的字体栈里都接上了补字', () => {
  const app = fs.readFileSync(new URL('../app/css/app.css', import.meta.url), 'utf8');
  assert.match(app, /--font-serif:[^;]*"ZB Serif Ext"/); assert.match(app, /--font-kai:[^;]*"ZB Kai Ext"[^;]*"ZB Serif Ext"/);
});
