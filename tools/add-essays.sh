#!/usr/bin/env bash
# 把站点根目录里原来单独陈列的四篇交互长文放进书库，之后和其他书一样上架、分类、记进度（部署新版后执行一次）
# 用法：bash tools/add-essays.sh
# 只复制、不改动原网页；已经放过的跳过，重复执行也没有副作用。网页目录可用 ESSAYS_DIR 改写（默认 /root/myHTML）。
set -euo pipefail
. "$(dirname "$0")/remote.sh"
"$SSH" -o BatchMode=yes "$ZHIBAI_HOST" "bash -s -- $(printf '%q ' "$ZHIBAI_DIR" "${ESSAYS_DIR:-/root/myHTML}")" <<'REMOTE'
set -euo pipefail
cd "$1"; SRC="$2"
NODE=$(command -v node || ls -1 /root/.nvm/versions/node/*/bin/node | sort -V | tail -n 1)
mkdir -p books/上传 # 与网页上传的书同一处；放进单独的子目录会被当成一套丛书叠在一起
put() { # $1 原文件名  $2 书名
  local to="books/上传/$2.html"
  if [ ! -f "$SRC/$1" ]; then echo "没有找到 $SRC/$1，跳过" >&2; return; fi
  if [ -e "$to" ]; then echo "已在书库：$2"; return; fi
  cp "$SRC/$1" "$to"
  # 页面用相对路径引用站点上的资源时，补一个 <base>，让它仍从站点根目录取
  if grep -qE "(src|href)=[\"'](\./|\.\./|[A-Za-z0-9_-]+[./])[^:\"']*[\"']" "$to" && ! grep -qi '<base' "$to"; then sed -i '0,/<head[^>]*>/s//&<base href="\/">/' "$to"; fi
  echo "已放入：$2"
}
put v032-guide.html 'V032 解读'
put qhseeker-radar-manual.html '导引头手册'
put energy-foundations.html '能量的五层地基'
put yixue-phasemeter.html '易学相位仪'
"$NODE" build-catalog.mjs | tail -1
"$NODE" - <<'JS'
const fs = require('fs');
const TITLES = ['V032 解读', '导引头手册', '能量的五层地基', '易学相位仪'];
const read = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; } };
const ov = read('data/overrides.json');
for (const b of read('data/catalog.json').books || []) {
  if (!TITLES.some(t => b.path === `上传/${t}.html`)) continue;
  ov[b.id] = { category: '专题长文', ...ov[b.id] }; // 之后在书架上改过的分类、书名优先
}
fs.writeFileSync('data/overrides.json.tmp', JSON.stringify(ov)); fs.renameSync('data/overrides.json.tmp', 'data/overrides.json');
JS
REMOTE
