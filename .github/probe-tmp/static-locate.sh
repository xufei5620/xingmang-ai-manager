# 临时探测第二轮：26.1201 的网页界面（app://-/assets/...）放在包里哪个文件，中文那份叫什么。核完就删。
set -u
cd /tmp/probe
echo "== unpack whole packages"
mkdir -p win/full mac/full
unzip -o -q win/pkg.msix -d win/full 2>/dev/null || true
unzip -o -q mac/pkg.zip -d mac/full 2>/dev/null || true
for side in win mac; do
  echo "################ $side: biggest files"
  find "$side/full" -type f -size +3M -printf '%s\t%P\n' | sort -nr | head -45
  echo "################ $side: names with asar/pak/webview/ui/bundle/zh (outside node_modules, locales)"
  find "$side/full" -type f -printf '%P\n' | grep -v node_modules | grep -iE '\.asar|webview|/ui[/.]|bundle|zh[-_]?cn|zh_CN|\.pak$' | grep -viE '/locales/[a-z]{2}(-[A-Z]{2})?(_[A-Z]+)?\.pak$|\.lproj/' | head -60
  echo "################ $side: files that mention assets/async/ (web UI container)"
  find "$side/full" -type f -size +100k -not -name '*.msix' -print0 | while IFS= read -r -d '' f; do
    n=$(grep -a -c -F 'assets/async/' "$f" 2>/dev/null || true)
    if [ "${n:-0}" != "0" ]; then echo "$n	${f#$side/full/}"; fi
  done | sort -nr | head -20
  echo "################ $side: files that mention a zh-CN UI chunk name"
  find "$side/full" -type f -size +100k -print0 | while IFS= read -r -d '' f; do
    hits=$(grep -a -o -E 'assets/[A-Za-z0-9_/.-]*zh[-_][Cc][Nn][A-Za-z0-9_.-]*\.js' "$f" 2>/dev/null | sort -u | head -5 | tr '\n' ' ')
    if [ -n "$hits" ]; then echo "${f#$side/full/} :: $hits"; fi
  done | head -20
done
echo "################ main bundle: how app:// is served"
python3 -I - <<'PY'
import os, re
for side in ('win', 'mac'):
    root = f'/tmp/probe/{side}/out/.vite/build'
    for dp, _, fs in os.walk(root):
        for fn in fs:
            if not fn.endswith('.js'): continue
            p = os.path.join(dp, fn)
            s = open(p, encoding='utf-8', errors='replace').read()
            for needle in ('registerSchemesAsPrivileged', 'protocol.handle(', '"app://-', 'webviewRoot', 'webview', 'remoteUi', 'ui-bundle', 'uiBundle', '.pak"'):
                idx = [m.start() for m in re.finditer(re.escape(needle), s)][:3]
                for i in idx:
                    print(f'[{side}] {os.path.relpath(p, root)} :: {needle!r} @{i}: {s[max(0,i-260):i+360]!r}'[:900])
PY
