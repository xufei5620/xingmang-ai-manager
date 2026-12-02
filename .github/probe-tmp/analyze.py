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


# 设置里「配置」「个性化」两页按哪台主机读：列主机的那段、云端主机什么时候算进来
windows_for(web, 'Configuration scope', 2500, 1500, limit=2, files_limit=3)
windows_for(web, 'Configure how Codex manages memory for', 2500, 1500, limit=1, files_limit=3)
windows_for(web, 'settings.panel.loading', 2500, 800, limit=3, files_limit=3)
windows_for(web, 'Sign in to ChatGPT to start a durable thread', 800, 800, limit=2, files_limit=3)
windows_for(main, 'Starting app-server connection', 1200, 600, limit=2, files_limit=2)
windows_for(main, 'cause:"stop_process"', 1500, 300, limit=3, files_limit=2)
windows_for(main, '"stop_process"', 1500, 300, limit=3, files_limit=2)
