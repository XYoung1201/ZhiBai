import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRichPage, injectHead, htmlMeta, agentSource } from '../app/js/htmldoc.js';
import { textToFile, htmlToFile, isHtmlSource } from '../app/js/clipboard.js';

test('isRichPage：自带样式、脚本、图形的网页按原样展示，纯文字片段不算', () => {
  assert.ok(isRichPage('<html><head><style>p{}</style></head><p>x'));
  assert.ok(isRichPage('<p>x</p><script>draw()</script>'));
  assert.ok(isRichPage('<link href="a.css" rel="stylesheet"><p>x'));
  assert.ok(isRichPage('<svg viewBox="0 0 1 1"></svg>'));
  assert.ok(!isRichPage('<h1>题</h1><p>正文</p><img src="data:,">'));
  assert.ok(!isRichPage('<script type="application/ld+json">{}</script><p>x</p>'));
});

test('injectHead 放在页面脚本之前，且保住 doctype', () => {
  assert.equal(injectHead('<!DOCTYPE html>\n<html lang="zh"><head><script>a</script></head>', '[I]'), '<!DOCTYPE html>\n<html lang="zh"><head>[I]<script>a</script></head>');
  assert.equal(injectHead('<p>x</p>', '[I]'), '<!doctype html>[I]<p>x</p>');
  assert.equal(injectHead('<!-- <head> --><!doctype html><html><body>x', '[I]'), '<!-- <head> --><!doctype html><html>[I]<body>x');
  assert.equal(injectHead('\uFEFF<?xml version="1.0"?>\n<!DOCTYPE html><html><head><title>t', '[I]'), '\n<!DOCTYPE html><html><head>[I]<title>t');
  assert.equal(injectHead('<header>x</header>', '[I]'), '<!doctype html>[I]<header>x</header>');
});

test('htmlMeta 取书名、作者、简介', () => {
  const m = htmlMeta(`<html><head><title> 能量的 &amp; 地基\n</title><meta name="author" content='某人'><meta content="一段 > 简介" name="description"></head>`);
  assert.deepEqual(m, { title: '能量的 & 地基', author: '某人', summary: '一段 > 简介' });
  assert.equal(htmlMeta('<svg><title>图</title></svg><h1>大<b>标题</b></h1>').title, '大标题');
});

test('贴进来的网页源码按 HTML 成书，普通文字仍按 Markdown', async () => {
  const src = '<!-- 说明 -->\n<!doctype html><html><head><title>A/B</title></head><body>x</body></html>';
  assert.ok(isHtmlSource(src));
  const f = textToFile(src);
  assert.equal(f.name, 'A_B.html');
  assert.equal(await f.text(), src);
  assert.equal(textToFile('# 标题\n<html> 是标签').name, '标题.md');
  assert.equal(htmlToFile('<style>x{}</style><p>首行</p><p>次行</p>').name, '首行.html');
});

test('注入脚本是合法的 JS，且不会提前闭合 <script>', () => {
  const s = agentSource(), code = s.slice(8, -9);
  assert.ok(!/<\/script/i.test(code));
  assert.doesNotThrow(() => new Function(code));
});
