#!/usr/bin/env bash
# 把站点根目录里原来单独陈列的四篇交互长文放进书库，之后和其他书一样上架、分类、记进度（部署新版后执行一次）
# 用法：bash tools/add-essays.sh
# 只复制、不改动原网页；已经放过的跳过，重复执行也没有副作用。网页目录可用 ESSAYS_DIR 改写（默认 /root/myHTML）。
# 网页引用的本站样式、脚本、字体、原稿会并进同一个 HTML：书在沙箱里打开，取不到站点上的这些文件，并进去还能离线读。
set -euo pipefail
. "$(dirname "$0")/remote.sh"
"$SSH" -o BatchMode=yes "$ZHIBAI_HOST" "bash -s -- $(printf '%q ' "$ZHIBAI_DIR" "${ESSAYS_DIR:-/root/myHTML}")" <<'REMOTE'
set -euo pipefail
cd "$1"; SRC="$2"
NODE=$(command -v node || ls -1 /root/.nvm/versions/node/*/bin/node | sort -V | tail -n 1)
mkdir -p books/上传 # 与网页上传的书同一处；放进单独的子目录会被当成一套丛书叠在一起
JS=$(mktemp); trap 'rm -f "$JS"' EXIT
cat > "$JS" <<'JS'
const fs = require('fs'), path = require('path');
const [step, src] = process.argv.slice(2);
const ESSAYS = { 'v032-guide.html': 'V032 解读', 'qhseeker-radar-manual.html': '导引头手册', 'energy-foundations.html': '能量的五层地基', 'yixue-phasemeter.html': '易学相位仪' };
const MIME = { woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', png: 'image/png', jpg: 'image/jpeg', svg: 'image/svg+xml', md: 'text/markdown', json: 'application/json' };
// 本站文件的内容；外站地址、锚点、站点首页等返回 null，原样保留
function local(dir, url) {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url)) return null;
  const rel = decodeURIComponent(url.split(/[?#]/)[0]), f = path.resolve(rel.startsWith('/') ? src : dir, rel.replace(/^\/+/, ''));
  return f.startsWith(path.resolve(src) + path.sep) && fs.existsSync(f) && fs.statSync(f).isFile() ? { f, buf: fs.readFileSync(f) } : null;
}
const data = x => `data:${MIME[path.extname(x.f).slice(1).toLowerCase()] || 'application/octet-stream'};base64,${x.buf.toString('base64')}`;
const swap = (dir, m, a, u, z) => { const x = local(dir, u); return x ? a + data(x) + z : m; };
function css(x) {
  const dir = path.dirname(x.f);
  return x.buf.toString('utf8')
    .replace(/src:(url\([^)]*\.woff2\)\s*format\(["']woff2["']\))[^;}]*/g, 'src:$1') // 只留 woff2，旧格式不并
    .replace(/(url\(["']?)([^"')]+)(["']?\))/g, (m, a, u, z) => swap(dir, m, a, u, z));
}
function pack(html) {
  return html
    .replace(/<link\b[^>]*>/gi, m => { const x = /stylesheet/i.test(m) && local(src, /href=["']([^"']+)/i.exec(m)?.[1] || '#'); return x ? `<style>${css(x)}</style>` : m; })
    .replace(/<script\b([^>]*?)\ssrc=["']([^"']+)["']([^>]*)>\s*<\/script>/gi, (m, a, u, b) => { const x = local(src, u); return x ? `<script${(a + b).replace(/\s(?:defer|async)\b/g, '')}>${x.buf.toString('utf8').replace(/<\/script/gi, '<\\/script')}</script>` : m; })
    .replace(/(<img\b[^>]*?\ssrc=["'])([^"']+)(["'])/gi, (m, a, u, z) => swap(src, m, a, u, z))
    .replace(/(<a\b(?=[^>]*\sdownload)[^>]*?\shref=["'])([^"']+)(["'])/gi, (m, a, u, z) => swap(src, m, a, u, z).replace(/\sdownload(?=[\s>]|$)/, ` download="${path.basename(u)}"`))
    .replace(/(\bfetch\(["'])([^"']+)(["'])/g, (m, a, u, z) => swap(src, m, a, u, z));
}
if (step === 'copy') for (const [file, title] of Object.entries(ESSAYS)) {
  const to = `books/上传/${title}.html`, from = path.join(src, file);
  if (fs.existsSync(to)) console.log('已在书库：' + title);
  else if (!fs.existsSync(from)) console.error(`没有找到 ${from}，跳过`);
  else { fs.writeFileSync(to, pack(fs.readFileSync(from, 'utf8'))); console.log('已放入：' + title); }
}
if (step === 'shelve') {
  const read = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; } };
  const ov = read('data/overrides.json');
  for (const b of read('data/catalog.json').books || []) {
    if (!Object.values(ESSAYS).some(t => b.path === `上传/${t}.html`)) continue;
    ov[b.id] = { category: '专题长文', ...ov[b.id] }; // 之后在书架上改过的分类、书名优先
  }
  fs.writeFileSync('data/overrides.json.tmp', JSON.stringify(ov)); fs.renameSync('data/overrides.json.tmp', 'data/overrides.json');
}
JS
mv "$JS" "$JS.cjs"; JS="$JS.cjs"
"$NODE" "$JS" copy "$SRC"
"$NODE" build-catalog.mjs | tail -1
"$NODE" "$JS" shelve
REMOTE
