# 临时探测：下官方 Windows、Mac 两个包，解开 app.asar 给 analyze.py 读。核完就删。
set -eu
probe="$(cd "$(dirname "$0")" && pwd)"
root=https://persistent.oaistatic.com/codex-app-prod
mkdir -p /tmp/probe/win /tmp/probe/mac
cd /tmp/probe
echo "== windows-store-update.json"
curl -fsSL --max-time 60 "$root/windows-store-update.json" | head -c 2000; echo
echo "== windows msix"
curl -fsSL --max-time 900 "$root/ChatGPT-x64.msix" -o win/pkg.msix
ls -l win/pkg.msix
unzip -p win/pkg.msix AppxManifest.xml | grep -o '<Identity[^>]*>' | head -1
unzip -p win/pkg.msix AppxManifest.xml | grep -o '<Application [^>]*>' | head -2
WASAR=$(unzip -Z1 win/pkg.msix | grep -E '(^|/)resources/app\.asar$' | head -1)
echo "asar member: $WASAR"
unzip -Z1 win/pkg.msix | grep -E '\.exe$|locales/zh|native-menu' | head -20
unzip -o -q win/pkg.msix "$WASAR" -d win/x
unzip -o -q win/pkg.msix "$(dirname "$WASAR")/app.asar.unpacked/*" -d win/x 2>/dev/null || true
npx --yes @electron/asar@3.2.17 extract "win/x/$WASAR" win/out 2>&1 | grep -v "^ *at " | tail -3 || true
echo "== mac appcast (arm64)"
curl -fsSL --max-time 60 "$root/appcast.xml" -o mac/appcast.xml
read -r MURL MVER MSHORT < <(python3 -I "$probe/appcast.py" mac/appcast.xml)
echo "mac latest $MSHORT ($MVER) $MURL"
curl -fsSL --max-time 900 "$MURL" -o mac/pkg.zip
ls -l mac/pkg.zip
MASAR=$(unzip -Z1 mac/pkg.zip | grep -E '\.app/Contents/Resources/app\.asar$' | head -1)
echo "mac asar member: $MASAR"
unzip -Z1 mac/pkg.zip | grep -E '\.app/Contents/(Info\.plist|MacOS/)' | head -8
unzip -p mac/pkg.zip "$(echo "$MASAR" | sed 's#Resources/app.asar#Info.plist#')" | grep -A1 -E 'CFBundleShortVersionString|CFBundleVersion|CFBundleIdentifier|CFBundleExecutable' | head -12 || true
unzip -o -q mac/pkg.zip "$MASAR" -d mac/x
npx --yes @electron/asar@3.2.17 extract "mac/x/$MASAR" mac/out 2>&1 | grep -v "^ *at " | tail -3 || true
du -sh win/out mac/out
