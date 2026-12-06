# 临时探测第三轮：26.1201 的 webview.asar 目录头多大、中文那几份叫什么；网页界面里还有没有 72216192 / enable_i18n 那道开关。核完就删。
set -u
cd /tmp/probe
for side in win mac; do
  if [ "$side" = win ]; then member=$(unzip -Z1 win/pkg.msix | grep -E '(^|/)resources/webview\.asar$' | head -1); unzip -o -q win/pkg.msix "$member" -d win/w; f="win/w/$member"
  else member=$(unzip -Z1 mac/pkg.zip | grep -E '\.app/Contents/Resources/webview\.asar$' | head -1); unzip -o -q mac/pkg.zip "$member" -d mac/w; f="mac/w/$member"; fi
  echo "################ $side $member ($(stat -c %s "$f") bytes)"
  node - "$f" <<'JS'
const fs = require('node:fs')
const file = process.argv[2]
const fd = fs.openSync(file, 'r')
const prefix = Buffer.alloc(16)
fs.readSync(fd, prefix, 0, 16, 0)
const jsonBytes = prefix.readUInt32LE(12)
const json = Buffer.alloc(jsonBytes)
fs.readSync(fd, json, 0, jsonBytes, 16)
console.log('header bytes', jsonBytes, '(xingmang limit 8388608)')
const names = []
const visit = (node, p) => { for (const [n, c] of Object.entries(node.files || {})) { const m = p ? `${p}/${n}` : n; if (c && c.files) visit(c, m); else names.push(m) } }
visit(JSON.parse(json.toString('utf8')), '')
console.log('members', names.length, 'top', [...new Set(names.map((n) => n.split('/')[0]))].join(','))
console.log('zh members', names.filter((n) => /zh/i.test(n)).slice(0, 30).join('\n  '))
console.log('locales dir sample', names.filter((n) => /assets\/locales\//.test(n)).slice(0, 12).join('\n  '))
JS
  for needle in 72216192 enable_i18n locale_source localeOverride getDynamicConfig chatgpt_work codexLocalAccess; do
    echo "--- $side '$needle': $(grep -a -o -F "$needle" "$f" | wc -l) hits"
    grep -a -o -E ".{0,220}$needle.{0,260}" "$f" | head -2 | cut -c1-500
  done
done
