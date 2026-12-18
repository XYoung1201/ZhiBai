// 专题长文：站点上几篇自带交互的长文（网页），在书房里成一排单独的书架；点开在书房里全屏阅读，返回即回书架
import { h, icon, reducedMotion } from './util.js';

export const ESSAYS = [
  { id: 'v032', href: '/v032-guide.html', title: 'V032 解读', sub: '为什么视场会决定攻击时间', tag: '制导', hue: 196 },
  { id: 'seeker', href: '/qhseeker-radar-manual.html', title: '导引头手册', sub: '雷达导引头模型机理与参数手册', tag: '制导', hue: 222 },
  { id: 'energy', href: '/energy-foundations.html', title: '能量的五层地基', sub: '共轭配对、可积性与时间平移对称性', tag: '物理', hue: 28 },
  { id: 'yixue', href: '/yixue-phasemeter.html', title: '易学相位仪', sub: '太极到六十四卦的环形坐标与作用代数', tag: '国学', hue: 352 },
];

const HASH = /^#\/a\/([\w-]+)/;
let view = null; // { el, essay, from }

// 书架上的一排：题签 + 四张横卡
export function essayShelf() {
  const cards = ESSAYS.map((e, i) => {
    const el = h('a', { class: 'essay', href: '#/a/' + e.id, style: `--h:${e.hue};--i:${i}`, 'aria-label': `${e.title}：${e.sub}` },
      h('span', { class: 'essay-spine', 'aria-hidden': 'true' }, h('b', null, e.title.slice(0, 1))),
      h('span', { class: 'essay-body' },
        h('span', { class: 'essay-tag' }, e.tag),
        h('strong', null, e.title),
        h('span', { class: 'essay-sub' }, e.sub)),
      h('span', { class: 'essay-go', html: icon('chevron') }));
    el.addEventListener('click', ev => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return; // 想在新标签页打开就随它
      ev.preventDefault();
      openEssay(e, el);
    });
    return el;
  });
  return [
    h('h2', { class: 'essays-head' }, h('span', null, '专题长文'), h('i', null, ESSAYS.length), h('em', null, '可交互的网页长文，在书房里直接读')),
    h('div', { class: 'essays-row' }, cards),
  ];
}

export function openEssay(e, from, { push = true } = {}) {
  if (view?.essay === e) return;
  if (view) closeEssay({ fromPop: true, instant: true });
  if (push) history.pushState({ essay: e.id }, '', '#/a/' + e.id);
  const frame = h('iframe', { src: e.href, title: e.title, loading: 'eager', referrerpolicy: 'same-origin' });
  const spin = h('div', { class: 'essay-wait' }, h('i'), h('span', null, '正在展开…'));
  frame.addEventListener('load', () => {
    spin.remove();
    // 同源页面：焦点在文章里时按 Esc 也能回书架
    try { frame.contentWindow.addEventListener('keydown', onKey); frame.contentWindow.focus(); } catch {}
  });
  const el = h('section', { class: 'essay-view', role: 'dialog', 'aria-label': e.title, style: `--h:${e.hue}` },
    h('header', null,
      h('button', { class: 'ib', 'aria-label': '回到书架', title: '回到书架 (Esc)', html: icon('back'), onclick: () => closeEssay() }),
      h('div', { class: 'essay-title' }, h('b', null, e.title), h('span', null, e.sub)),
      h('a', { class: 'ib', href: e.href, target: '_blank', rel: 'noopener', 'aria-label': '在新标签页打开', title: '在新标签页打开', html: icon('expand') })),
    h('div', { class: 'essay-stage' }, frame, spin));
  document.body.append(el);
  document.documentElement.classList.add('essay-open');
  view = { el, essay: e, from };
  if (!reducedMotion()) {
    const r = from?.getBoundingClientRect?.();
    const origin = r && r.width ? `${r.left + r.width / 2}px ${r.top + r.height / 2}px` : '50% 50%';
    el.style.transformOrigin = origin;
    el.animate([{ opacity: 0, transform: 'scale(.94)', borderRadius: '18px' }, { opacity: 1, transform: 'none', borderRadius: '0px' }], { duration: 360, easing: 'cubic-bezier(.22,.75,.18,1)' });
  }
}

export function closeEssay({ fromPop = false, instant = false } = {}) {
  if (!view) return;
  const { el, from } = view;
  view = null;
  document.documentElement.classList.remove('essay-open');
  if (instant || reducedMotion()) el.remove();
  else {
    el.style.pointerEvents = 'none';
    el.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.96)' }], { duration: 240, easing: 'ease-in', fill: 'forwards' }).onfinish = () => el.remove();
    setTimeout(() => el.remove(), 400); // 页面在后台时动画不走完，也要收掉
  }
  from?.focus?.({ preventScroll: true });
  if (!fromPop && HASH.test(location.hash)) history.back();
}

// 地址栏里的 #/a/<id>：刷新后回到那篇文章；浏览器后退即合上
export function routeEssay() {
  const m = HASH.exec(location.hash);
  const e = m && ESSAYS.find(x => x.id === m[1]);
  if (e) { openEssay(e, document.querySelector(`.essay[href="#/a/${e.id}"]`), { push: false }); return true; }
  if (view) closeEssay({ fromPop: true });
  return false;
}

function onKey(ev) { if (ev.key === 'Escape' && view && !ev.defaultPrevented) { ev.preventDefault(); closeEssay(); } }
addEventListener('keydown', onKey);
