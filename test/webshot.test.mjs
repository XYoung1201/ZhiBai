import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shotSource, shotSvg, SHOT_W, SHOT_H } from '../app/js/webshot.js';

test('截图脚本是合法的 JS，且不会提前闭合 <script>', () => {
  const code = shotSource('a1').slice(8, -9);
  assert.ok(!/<\/script/i.test(code));
  assert.doesNotThrow(() => new Function(code));
});

test('shotSvg：固定封面尺寸，只带上安全的根属性并转义', () => {
  const s = shotSvg({ html: '<html xmlns="http://www.w3.org/1999/xhtml"/>', attrs: { class: 'a"b', 'data-theme': 'dark', onload: 'x()' }, fontSize: '18px', bg: '#123' });
  assert.ok(s.includes(`width="${SHOT_W}" height="${SHOT_H}"`));
  assert.ok(s.includes('class="a&quot;b"') && s.includes('data-theme="dark"') && s.includes('font-size:18px'));
  assert.ok(!s.includes('onload'));
});
