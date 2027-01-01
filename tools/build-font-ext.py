#!/usr/bin/env python3
"""给宋、楷两套网页字体补字：繁体、异体、生僻字，以及原来那套切片漏掉的字。

原来的 app/fonts/{serif,wenkai} 只覆盖简体常用字，缺的字在手机上会退回系统黑体，一行里夹着几个黑体字。
这里从完整字体里只取「原来没有的」，切成小片放进 app/fonts/ext/，页面上用到才下载。

  pip install fonttools brotli
  python3 tools/build-font-ext.py NotoSerifSC_400Regular.ttf LXGWWenKaiTC_400Regular.ttf

两个 TTF 取自 npm 包 @expo-google-fonts/noto-serif-sc 与 @expo-google-fonts/lxgw-wenkai-tc（均为 SIL OFL 1.1）。
fonts/ 下的文件按「永不改变」缓存：重新生成后要改 CSS 里的文件名前缀（VER），并给 index.html / sw.js 里的 ext.css 换名。
"""
import re, sys
from pathlib import Path
from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parent.parent / 'app/fonts'
OUT, VER, SIZE = ROOT / 'ext', 'a', 150
# 汉字基本区、假名与中文标点、注音、兼容汉字、常用符号与全角
WANT = [(0x2000, 0x206f), (0x20a0, 0x2bff), (0x2e80, 0x33ff), (0x4e00, 0x9fff), (0xf900, 0xfaff), (0xfe30, 0xfe4f), (0xff00, 0xffef)]


def ranges(text):
    out = set()
    for part in re.sub(r'\s|U\+', '', text, flags=re.I).split(','):
        if part:
            a, _, b = part.partition('-')
            out |= set(range(int(a, 16), int(b or a, 16) + 1))
    return out


def covered(css):
    """样式表真正画得出的字：声明的范围与文件里实有的字取交集"""
    out = set()
    for block in re.findall(r'@font-face\s*{(.*?)}', css.read_text(), re.S):
        url = re.search(r'url\([\'"]?\./([^\'")]+)', block)[1]
        out |= ranges(re.search(r'unicode-range:([^;}]+)', block)[1]) & set(TTFont(css.parent / url).getBestCmap())
    return out


def rank(cp):
    """常一起出现的放在一片：先繁体常用字，再次常用，其余按码位"""
    for i, enc in enumerate(('gb2312', 'big5')):
        try:
            return (i, chr(cp).encode(enc))
        except UnicodeEncodeError:
            pass
    return (2, cp.to_bytes(4, 'big'))


def compact(cps):
    out, cps = [], sorted(cps)
    for c in cps:
        if out and out[-1][1] == c - 1:
            out[-1][1] = c
        else:
            out.append([c, c])
    return ','.join(f'U+{a:x}' if a == b else f'U+{a:x}-{b:x}' for a, b in out)


def build(src, base, family, slug):
    have = covered(base)
    cps = sorted((c for c in TTFont(src).getBestCmap() if c not in have and any(a <= c <= b for a, b in WANT)), key=rank)
    css = []
    for i in range(0, len(cps), SIZE):
        part, name = cps[i:i + SIZE], f'{slug}-{VER}{i // SIZE}.woff2'
        font = TTFont(src)
        opt = Options(flavor='woff2', hinting=False, notdef_outline=True, layout_features=['vert', 'locl', 'ccmp'])
        sub = Subsetter(opt)
        sub.populate(unicodes=part)
        sub.subset(font)
        font.flavor = 'woff2'
        font.save(OUT / name)
        css.append(f"@font-face{{font-family:'{family}';font-style:normal;font-weight:400;font-display:swap;src:url(./{name}) format('woff2');unicode-range:{compact(part)}}}")
    print(family, len(cps), '字', len(css), '片')
    return css


if __name__ == '__main__':
    serif, kai = sys.argv[1:3]
    OUT.mkdir(parents=True, exist_ok=True)
    for f in OUT.glob('*.woff2'):
        f.unlink()
    rules = build(serif, ROOT / 'serif/serif.css', 'ZB Serif Ext', 'serif') + build(kai, ROOT / 'wenkai/wenkai.css', 'ZB Kai Ext', 'kai')
    (OUT / 'ext.css').write_text('/* 补字：由 tools/build-font-ext.py 生成。Noto Serif SC、LXGW WenKai TC，SIL OFL 1.1 */\n' + '\n'.join(rules) + '\n')
