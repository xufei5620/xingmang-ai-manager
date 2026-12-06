# 临时探测：在 macOS runner 上装官方 Codex 桌面端（appcast 最新一版），按星芒的样子写好配置、照星芒那样用 open 打开
# （开关请求出得去 = 星芒通道走通时的样子），打开设置数云端对话重连、计时两页、发一句话。
# 变体 forcecli 另经 open --env 带 CODEX_APP_SERVER_FORCE_CLI=1。核完就删。
set -u
variant="${1:-statsig}"
probe="$(cd "$(dirname "$0")" && pwd)"
root=https://persistent.oaistatic.com/codex-app-prod
work=/tmp/probe
mkdir -p "$work/dl" "$work/ws"
cd "$work"
echo "== variant $variant"
sw_vers; uname -m; node --version
curl -fsSL --max-time 60 "$root/appcast.xml" -o dl/appcast.xml
read -r MURL MVER MSHORT < <(python3 -I "$probe/appcast.py" dl/appcast.xml)
echo "== latest $MSHORT ($MVER) $MURL"
curl -fsSL --max-time 900 "$MURL" -o dl/pkg.zip
ls -l dl/pkg.zip
ditto -x -k dl/pkg.zip dl/unz
APP_SRC=$(find dl/unz -maxdepth 2 -name '*.app' -type d | head -1)
APP="/Applications/$(basename "$APP_SRC")"
ditto "$APP_SRC" "$APP"
echo "app $APP"
/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' -c 'Print :CFBundleVersion' -c 'Print :CFBundleIdentifier' -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist"
codesign -dv "$APP" 2>&1 | grep -E 'Identifier|TeamIdentifier|Authority' | head -5
spctl -a -vv "$APP" 2>&1 | head -3
ls "$APP/Contents/Frameworks" | head -20
find "$APP/Contents/Resources" -maxdepth 4 -iname 'codex' -type f -perm -u+x | while read -r f; do echo "bundled $f: $("$f" --version 2>&1 | head -1)"; done

echo "== fake relay + config"
node "$probe/fake-relay.mjs" > "$work/relay.out" 2>&1 &
RELAY=$!
CODEX_HOME_DIR="$HOME/.codex"
mkdir -p "$CODEX_HOME_DIR/skills/images/scripts"
cp -R "$GITHUB_WORKSPACE/bundled-skills/xingmang-ai/scripts/." "$CODEX_HOME_DIR/skills/images/scripts/"
NODE_EXE="$(command -v node)"
cat > "$CODEX_HOME_DIR/config.toml" <<TOML
model_provider = "xingmang"
model = "gpt-5.5"
review_model = "gpt-5.5"
model_reasoning_effort = "xhigh"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
check_for_update_on_startup = false
suppress_unstable_features_warning = true

[model_providers.xingmang]
name = "XingmangAI"
base_url = "http://127.0.0.1:18080/v1"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false

[features]
goals = true
prevent_idle_sleep = true
daemon_auto_start = false
instant_interrupt = false
defer_mailbox_preemption = true

[analytics]
enabled = false

[desktop]
localeOverride = "zh-CN"
conversationDetailMode = "STEPS_COMMANDS"

[[skills.config]]
path = "$CODEX_HOME_DIR/skills/.system/imagegen/SKILL.md"
enabled = false

[mcp_servers.xingmang-image]
command = "$NODE_EXE"
args = ["$CODEX_HOME_DIR/skills/images/scripts/mcp-server.mjs"]
enabled = true
tool_timeout_sec = 300

[mcp_servers.xingmang-image.env]
XINGMANG_IMAGE_CONFIG_PATH = "$CODEX_HOME_DIR/skills/images/config.json"
TOML
printf '{"OPENAI_API_KEY":"sk-probe-not-a-real-key"}' > "$CODEX_HOME_DIR/auth.json"

echo "== xingmang locale probe (main a2ce2dd inspectCodexDesktopLocale)"
node "$probe/locale-check.cjs" "$CODEX_HOME_DIR" "$APP" "$MSHORT" darwin
if [ "$variant" = "locale-only" ]; then kill "$RELAY" 2>/dev/null || true; exit 0; fi

PORT=9230
URL="codex://threads/new?path=$(python3 -I -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$work/ws")"
ENV_ARGS=(--env "CODEX_HOME=$CODEX_HOME_DIR")
if [ "$variant" = "forcecli" ]; then ENV_ARGS+=(--env "CODEX_APP_SERVER_FORCE_CLI=1"); fi
echo "== open -a $APP ${ENV_ARGS[*]} $URL --args --remote-debugging-port=$PORT ..."
open -a "$APP" "${ENV_ARGS[@]}" "$URL" --args "--remote-debugging-port=$PORT" --remote-debugging-address=127.0.0.1 "--remote-allow-origins=http://127.0.0.1:$PORT"
sleep 5
ps -Ao pid,command | grep -i "$(basename "$APP" .app)" | grep -v grep | cut -c1-300 | head -8

export PROBE_LOG_ROOTS="$HOME/Library/Logs|$HOME/Library/Application Support"
node --max-old-space-size=6144 "$probe/driver.mjs" "mac-$variant" "$PORT" full 2>&1
echo "== processes"; ps -Ao pid,command | grep -i -E "codex|chatgpt" | grep -v -E "grep|--type=(renderer|gpu|utility)" | cut -c1-260 | head -15
echo "== sessions"; find "$CODEX_HOME_DIR/sessions" -name "rollout-*.jsonl" 2>/dev/null | while read -r r; do echo "$(basename "$r") $(head -1 "$r" | grep -o '"model_provider":"[^"]*"')"; done

echo "== global state"
node "$probe/state-check.cjs" "$CODEX_HOME_DIR/.codex-global-state.json"
echo "== imagegen system skill at the path Xingmang disables: $(test -f "$CODEX_HOME_DIR/skills/.system/imagegen/SKILL.md" && echo yes || echo no)"
ls "$CODEX_HOME_DIR/skills/.system" 2>/dev/null
echo "== config.toml after run"
grep -n -E 'desktop|localeOverride|conversationDetailMode' "$CODEX_HOME_DIR/config.toml"
echo "== codex logs"
find "$HOME/Library/Logs" "$HOME/Library/Application Support" -name '*.log' -mmin -60 2>/dev/null | while read -r f; do
  if grep -q -i -E 'app-server|durable|codex' "$f" 2>/dev/null; then
    echo "--- $f ($(wc -l < "$f") lines)"
    echo "hostId=durable lines: $(grep -c 'hostId=durable' "$f"); reconnect_scheduled: $(grep -c 'reconnect_scheduled' "$f"); reconnect skipped: $(grep -c 'Reconnect scheduling skipped' "$f"); need-ChatGPT: $(grep -c 'start a durable thread' "$f"); login-required: $(grep -c 'login-required' "$f")"
    echo "  first durable lines:"; grep 'hostId=durable' "$f" | head -6 | cut -c1-420
    echo "  last durable lines:"; grep 'hostId=durable' "$f" | tail -6 | cut -c1-420
    grep -i -E 'force|FORCE_CLI|transport|statsig|i18n|locale|surface|workMode|conversationDetail|warn|error' "$f" | grep -v -E 'hostId=durable|manager_state_set|Workspace routing' | tail -50 | cut -c1-450
  fi
done
echo "== relay log"; head -60 "$work/relay.out"
pkill -f "$APP/Contents/MacOS" 2>/dev/null || true
kill "$RELAY" 2>/dev/null || true
