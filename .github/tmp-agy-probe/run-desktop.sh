#!/usr/bin/env bash
# 临时：核 Antigravity 桌面端接网关（本机假接口）时菜单里有没有编排器、选了会发出什么型号，核完就删。
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$RUNNER_TEMP/agy-desktop"
mkdir -p "$WORK/app"
FEED=https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest
section() { echo; echo "================ $* ($(date +%T)) ================"; }

section "latest version"
WIN_FEED="$(curl -fsS --max-time 30 "$FEED/latest-x64-win.yml")"
echo "$WIN_FEED" | grep -v sha512
HUB_DIR="$(echo "$WIN_FEED" | grep -o -E 'antigravity-hub/[0-9.]+-[0-9]+' | head -1)"
echo "hub dir: $HUB_DIR"
for name in latest-x64-linux.yml latest-linux.yml; do
  echo "-- $name"
  curl -fsS --max-time 30 "$FEED/$name" 2>&1 | grep -v sha512 | head -10
done

section "download"
curl -fsS --max-time 600 -o "$WORK/app.tar.gz" "https://storage.googleapis.com/antigravity-public/$HUB_DIR/linux-x64/Antigravity.tar.gz" || exit 1
ls -la "$WORK/app.tar.gz"
tar xzf "$WORK/app.tar.gz" -C "$WORK/app"
EXE="$(find "$WORK/app" -maxdepth 2 -type f -perm -u+x -iname antigravity | head -1)"
echo "app executable: $EXE"
command -v xvfb-run || (sudo apt-get update -qq && sudo apt-get install -y -qq xvfb >/dev/null)

section "playwright for the debug port"
PW_DIR="$WORK/pw"
export PW_DIR
mkdir -p "$PW_DIR"
(cd "$PW_DIR" && npm init -y >/dev/null && npm i --no-save --no-package-lock --registry=https://registry.npmjs.org/ playwright-core@1.62.0 >/dev/null 2>&1)
ls "$PW_DIR/node_modules" | head

python3 "$HERE/fake_gemini.py" 18080 "$WORK/fake.log" &
sleep 1

# launch <label> <port> <AGY_LLM_GATEWAY_MODELS> <row to pick and send with, or - for the default>
launch() {
  local label="$1" port="$2" models="$3" pick="$4"
  section "launch: $label MODELS=$models pick=$pick"
  echo "### $label" >> "$WORK/fake.log"
  export HOME="$WORK/home-$label"
  export XDG_CONFIG_HOME="$HOME/.config"
  mkdir -p "$HOME/ws"
  env AGY_LLM_GATEWAY_URL=http://127.0.0.1:18080 AGY_LLM_GATEWAY_API_KEY=probe-fake-key AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai "AGY_LLM_GATEWAY_MODELS=$models" \
    timeout -k 5 230 xvfb-run -a -s '-screen 0 1600x1000x24' "$EXE" --no-sandbox --disable-gpu --remote-debugging-port="$port" > "$WORK/app-$label.txt" 2>&1 &
  local app_pid=$!
  timeout 220 node "$HERE/cdp-menu.cjs" "$port" "$pick"
  pkill -f "remote-debugging-port=$port" || true
  wait "$app_pid" 2>/dev/null
  section "language server log for $label"
  local f="$HOME/.config/Antigravity/logs/language_server.log"
  if [ -f "$f" ]; then
    sed 's/^ERROR: logging before google.Init: //' "$f" | grep -a -i -E 'orchestrat|planner|executor|gateway|model' | head -40 | cut -c1-400
  fi
}

launch three 9301 'gemini-4-neon,gemini-4-carbon,gemini-4-hydrogen' '-'
launch orch-id 9302 'gemini-4-neon,gemini-4-carbon,gemini-4-hydrogen,gemini-pro-orchestrator' 'orchestrat'
launch xhigh 9303 'gemini-4-neon-xhigh,gemini-4-carbon,gemini-4-hydrogen' '-'

section "strings in the language server that mention the orchestrator"
LS="$(find "$WORK/app" -type f -iname 'language_server*' | head -1)"
echo "language server: $LS"
if [ -n "$LS" ]; then
  grep -a -o -E '[A-Za-z0-9_./ ()-]{0,40}[Oo]rchestrator[A-Za-z0-9_./ ()-]{0,40}' "$LS" | sort | uniq -c | sort -rn | head -40 | cut -c1-200
fi

section "what the fake endpoint received"
cut -c1-500 "$WORK/fake.log"
exit 0
