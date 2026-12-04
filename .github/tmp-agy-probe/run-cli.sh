#!/usr/bin/env bash
# 临时：核 agy 接网关（本机假接口）时菜单里有没有编排器、选编排器会发出什么型号，核完就删。
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$RUNNER_TEMP/agy-probe"
mkdir -p "$WORK/bin" "$WORK/ws"
UPDATER=https://antigravity-cli-auto-updater-974169037036.us-central1.run.app

section() { echo; echo "================ $* ($(date +%T)) ================"; }

MANIFEST="$(curl -fsS --max-time 30 "$UPDATER/manifests/linux_amd64.json")"
echo "$MANIFEST" | head -c 400; echo
URL="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["url"])' "$MANIFEST")"
SHA="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["sha512"])' "$MANIFEST")"
curl -fsS --max-time 300 -o "$WORK/agy.tar.gz" "$URL"
echo "$SHA  $WORK/agy.tar.gz" | sha512sum -c - || exit 1
tar xzf "$WORK/agy.tar.gz" -C "$WORK/bin"
AGY="$WORK/bin/antigravity"
"$AGY" --version

cd "$WORK/ws"
python3 "$HERE/fake_gemini.py" 18080 "$WORK/fake.log" &
sleep 1

SENT_PY='
import json, sys
marker = "### " + sys.argv[2] + "\n"
text = open(sys.argv[1], encoding="utf-8").read()
rows = text.split(marker, 1)[-1].split("\n### ", 1)[0].splitlines() if marker in text else []
seen = []
for row in rows:
    try:
        r = json.loads(row)
    except Exception:
        continue
    body = r.get("body") or {}
    level = ((body.get("generationConfig") or {}).get("thinkingConfig") or {})
    level = level.get("thinkingLevel") or level.get("thinkingBudget")
    method = r.get("method")
    path = r.get("path", "")
    seen.append(f"{method} {path} [{level}]")
print(" ; ".join(dict.fromkeys(seen)) or "(nothing sent)")
'

# probe <label> <AGY_LLM_GATEWAY_MODELS> <picks separated by |, empty pick = no --model>
probe() {
  local label="$1" models="$2" picks_csv="$3"
  section "$label: MODELS=$models"
  export HOME="$WORK/home-$label"
  mkdir -p "$HOME"
  local -a envs=(AGY_LLM_GATEWAY_URL=http://127.0.0.1:18080 AGY_LLM_GATEWAY_API_KEY=probe-fake-key AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai "AGY_LLM_GATEWAY_MODELS=$models")
  echo "-- agy models"
  echo "### $label/menu" >> "$WORK/fake.log"
  env "${envs[@]}" timeout -k 5 40 "$AGY" models </dev/null 2>&1 | head -40 | cut -c1-300
  local IFS_SAVE="$IFS"
  IFS='|' read -r -a picks <<< "$picks_csv"
  IFS="$IFS_SAVE"
  for m in "${picks[@]}"; do
    local tag="$label/pick-${m:-default}"
    echo "### $tag" >> "$WORK/fake.log"
    local out
    if [ -n "$m" ]; then
      out="$(env "${envs[@]}" timeout -k 5 90 "$AGY" -p "Reply with the single word pong" --model "$m" </dev/null 2>&1 | tr '\n' ' ' | cut -c1-400)"
    else
      out="$(env "${envs[@]}" timeout -k 5 90 "$AGY" -p "Reply with the single word pong" </dev/null 2>&1 | tr '\n' ' ' | cut -c1-400)"
    fi
    printf '%-28s -> %s | %s\n' "${m:-(no --model)}" "$(python3 -c "$SENT_PY" "$WORK/fake.log" "$tag")" "$out"
  done
  echo "-- cli log lines about models / orchestrator"
  cat "$HOME"/.gemini/antigravity-cli/log/*.log 2>/dev/null | grep -a -i -E 'orchestrat|planner|executor|model' | head -20 | cut -c1-300
}

probe three 'gemini-4-neon,gemini-4-carbon,gemini-4-hydrogen' '|gemini-4-neon|Orchestrator (Neon)|gemini-pro-orchestrator'
probe orch-id 'gemini-4-neon,gemini-4-carbon,gemini-4-hydrogen,gemini-pro-orchestrator' 'gemini-pro-orchestrator|Orchestrator (Neon)|Orchestrator (Carbon)'
probe orch-word 'gemini-4-neon,gemini-4-carbon,gemini-4-hydrogen,orchestrator' 'orchestrator'
probe xhigh 'gemini-4-neon-xhigh,gemini-4-carbon,gemini-4-hydrogen' '|gemini-4-neon-xhigh'

section "strings in the binary that mention the orchestrator"
grep -a -o -E '[A-Za-z0-9_./ ()-]{0,40}[Oo]rchestrator[A-Za-z0-9_./ ()-]{0,40}' "$AGY" 2>/dev/null | sort | uniq -c | sort -rn | head -40 | cut -c1-200

section "what the fake endpoint received"
cut -c1-500 "$WORK/fake.log"
exit 0
