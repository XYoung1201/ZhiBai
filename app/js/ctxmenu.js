// 右键菜单：书架与阅读页共用的一只浮动菜单
// 条目：{ icon, label, run, kbd, danger, disabled, checked, sub: [条目…] }；'-' 为分隔线；
// { head: '标题' } 为小标题；{ swatches: [{ cls, title, on, run }] } 为一排色块（划线颜色）。
// 键盘：↑↓ 移动、→/Enter 展开子菜单、←/Esc 收回；按住 Shift 再右键，仍是浏览器自己的菜单。
import { h, icon, clamp, esc } from './util.js';

let root = null, back = null, stack = [], onClose = null;

function ensure() {
  if (root) return;
  back = h('div', { class: 'ctx-back' });
  back.addEventListener('pointerdown', e => { if (e.button !== 2) closeMenu(); });
  back.addEventListener('wheel', () => closeMenu(), { passive: true });
  // 菜单开着时在别处再点右键：关掉这只，在新位置为下面的东西重新打开
  back.addEventListener('contextmenu', e => {
    e.preventDefault();
    closeMenu();
    const t = document.elementFromPoint(e.clientX, e.clientY);
    t?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY, button: 2, shiftKey: e.shiftKey }));
  });
  root = h('div', { class: 'ctx-layer' });
  document.body.append(back, root);
  addEventListener('keydown', key, true);
  addEventListener('resize', () => closeMenu());
  addEventListener('blur', () => closeMenu());
  addEventListener('scroll', e => { if (!root.contains(e.target)) closeMenu(); }, { passive: true, capture: true });
}

export const menuOpen = () => !!stack.length;

// 浏览器自己的菜单该留着的地方：输入框、可编辑区域；按住 Shift 也交给浏览器
export function nativeWanted(e) {
  if (e.shiftKey) return true;
  const t = e.target;
  return !!t?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
}
// 触屏长按也会发 contextmenu（安卓）：那里各处已有自己的长按手势，不抢
export const fromTouch = e => e.pointerType === 'touch' || e.pointerType === 'pen' || !!e.sourceCapabilities?.firesTouchEvents;

export function openMenu(items, { x, y, note, close } = {}) {
  ensure();
  closeMenu();
  onClose = close || null;
  back.classList.add('show');
  panel(items.filter(Boolean), { x, y }, note);
}

export function closeMenu() {
  if (!stack.length) return;
  for (const p of stack) { const el = p.el; el.classList.remove('show'); setTimeout(() => el.remove(), 160); }
  stack = [];
  back?.classList.remove('show');
  const cb = onClose; onClose = null; cb?.();
}

function tidy(items) {
  // 去掉开头、结尾和连着的分隔线
  const out = [];
  for (const it of items) { if (!it) continue; if (it === '-' && (!out.length || out.at(-1) === '-')) continue; out.push(it); }
  while (out.at(-1) === '-') out.pop();
  return out;
}

function panel(items, at, note, parent) {
  const el = h('div', { class: 'ctx-menu', role: 'menu' });
  const level = { el, items: [], sel: -1, parent };
  for (const it of tidy(items)) {
    if (it === '-') { el.append(h('div', { class: 'ctx-sep', role: 'separator' })); continue; }
    if (it.head) { el.append(h('div', { class: 'ctx-head' }, it.head)); continue; }
    if (it.swatches) {
      el.append(h('div', { class: 'ctx-swatches' }, it.label ? h('span', null, it.label) : null, it.swatches.map(s => h('button', {
        class: 'ctx-sw ' + s.cls + (s.on ? ' on' : ''), title: s.title, 'aria-label': (it.label || '') + s.title,
        onclick: () => { closeMenu(); s.run(); },
      }))));
      continue;
    }
    const btn = h('button', {
      class: 'ctx-item' + (it.danger ? ' danger' : '') + (it.sub ? ' has-sub' : ''), role: it.checked != null ? 'menuitemcheckbox' : 'menuitem',
      disabled: !!it.disabled, 'aria-checked': it.checked != null ? String(!!it.checked) : null, 'aria-haspopup': it.sub ? 'menu' : null,
      html: (it.checked != null ? `<span class="ctx-check">${it.checked ? icon('check') : ''}</span>` : icon(it.icon || '')) +
        `<span class="ctx-label">${esc(it.label)}</span>` +
        (it.kbd ? `<kbd>${esc(it.kbd)}</kbd>` : '') + (it.sub ? icon('chevron', 'ctx-more') : ''),
    });
    const i = level.items.length;
    level.items.push({ it, btn });
    btn.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') focusAt(level, i, { hover: true }); });
    btn.addEventListener('click', () => activate(level, i));
    el.append(btn);
  }
  if (note) el.append(h('p', { class: 'ctx-note' }, note));
  root.append(el);
  stack.push(level);
  place(el, at, parent);
  requestAnimationFrame(() => el.classList.add('show'));
  return level;
}

function place(el, { x, y, rect }, parent) {
  const W = innerWidth, H = innerHeight, w = el.offsetWidth, hh = el.offsetHeight, m = 8;
  let left, top;
  if (rect) { // 子菜单：贴在父条目右边，放不下就放左边
    left = rect.right + w + 4 <= W - m ? rect.right - 2 : rect.left - w + 2;
    top = rect.top - 6;
  } else {
    left = x + w <= W - m ? x : x - w; // 靠右放不下就往鼠标左边翻
    top = y + hh <= H - m ? y : Math.max(m, y - hh);
  }
  el.style.left = clamp(left, m, Math.max(m, W - w - m)) + 'px';
  el.style.top = clamp(top, m, Math.max(m, H - hh - m)) + 'px';
  el.style.maxHeight = H - 2 * m + 'px';
  el.style.transformOrigin = (left < (rect ? rect.left : x) ? 'right' : 'left') + ' ' + (top < (rect ? rect.top : y) - 1 ? 'bottom' : 'top');
}

function dropAfter(level) {
  const i = stack.indexOf(level);
  for (const p of stack.splice(i + 1)) { p.el.remove(); p.parent?.btn.classList.remove('open'); }
}

function focusAt(level, i, { hover } = {}) {
  dropAfter(level);
  level.items[level.sel]?.btn.classList.remove('cur');
  level.sel = i;
  const x = level.items[i]; if (!x) return;
  x.btn.classList.add('cur');
  x.btn.focus({ preventScroll: true });
  // 鼠标停在带子菜单的条目上，稍等一下就展开
  clearTimeout(level.hoverT);
  if (hover && x.it.sub && !x.it.disabled) level.hoverT = setTimeout(() => { if (level.sel === i && stack.includes(level)) openSub(level, i); }, 160);
}

function openSub(level, i, focusFirst) {
  const x = level.items[i];
  dropAfter(level);
  x.btn.classList.add('open');
  const sub = panel(x.it.sub, { rect: x.btn.getBoundingClientRect() }, null, x);
  if (focusFirst) focusAt(sub, 0);
}

function activate(level, i) {
  const { it } = level.items[i];
  if (it.disabled) return;
  if (it.sub) { openSub(level, i, true); return; }
  closeMenu();
  it.run?.();
}

function key(e) {
  if (!stack.length) return;
  const level = stack.at(-1), n = level.items.length;
  const move = d => { if (!n) return; let i = level.sel; for (let k = 0; k < n; k++) { i = (i + d + n) % n; if (!level.items[i].it.disabled) break; } focusAt(level, i); };
  switch (e.key) {
    case 'ArrowDown': move(1); break;
    case 'ArrowUp': move(-1); break;
    case 'Home': level.sel = -1; move(1); break;
    case 'End': level.sel = 0; move(-1); break;
    case 'ArrowRight': if (level.items[level.sel]?.it.sub) openSub(level, level.sel, true); break;
    case 'ArrowLeft': if (stack.length > 1) { const p = stack.at(-2); dropAfter(p); p.items[p.sel]?.btn.focus(); } break;
    case 'Escape': if (stack.length > 1) { const p = stack.at(-2); dropAfter(p); p.items[p.sel]?.btn.focus(); } else closeMenu(); break;
    case 'Enter': case ' ': if (level.sel >= 0) activate(level, level.sel); break;
    case 'Tab': closeMenu(); return;
    default: if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) closeMenu(); return; // 其他键（如快捷键）照常生效，菜单收起
  }
  e.preventDefault(); e.stopPropagation();
}
