# 临时探测脚本：只读解开的 Codex 桌面端包，打印「云端对话」那条连接的开关和重连。核完就删。
import glob, os, re, sys

root = sys.argv[1]
def load(pattern):
    out = {}
    for g in glob.glob(os.path.join(root, pattern), recursive=True):
        out[os.path.relpath(g, root)] = open(g, encoding='utf-8', errors='replace').read()
    return out
web = load('webview/assets/**/*.js')
main = load('.vite/build/**/*.js')

def windows_for(group, needle, before, after, limit=2, files_limit=4):
    shown = 0
    for f, body in group.items():
        hits = [m.start() for m in re.finditer(re.escape(needle), body)]
        if not hits:
            continue
        for i in hits[:limit]:
            print(f'\n=== {f} :: {needle!r} @{i} ({len(hits)} hits) ===')
            print(body[max(0, i - before):i + after].replace('\n', ' '))
        shown += 1
        if shown >= files_limit:
            break


# 云端主机状态一变就重置「云端偏好」查询：确认 fI 就是 durable、S2 是什么、谁在设置里用它
windows_for(web, '85172(e,t,n){', 0, 1600, limit=1, files_limit=2)
windows_for(web, 'function nh(e,{error:t,hostId:n', 3000, 200, limit=1, files_limit=1)
windows_for(web, 'daybreakPreferences', 600, 600, limit=8, files_limit=6)
