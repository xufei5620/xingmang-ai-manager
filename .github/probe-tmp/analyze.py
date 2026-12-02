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


# 「云端对话」(durable) 那条连接：谁开它、靠什么开关、失败后多久重连
everything = {**main, **web}
windows_for(everything, 'Sign in to ChatGPT to start a durable thread', 1500, 600, limit=2, files_limit=3)
windows_for(everything, 'hostId:"durable"', 800, 800, limit=3, files_limit=3)
windows_for(everything, '"durable"', 500, 500, limit=6, files_limit=4)
windows_for(main, 'reconnect_scheduled', 1500, 400, limit=2, files_limit=2)
windows_for(web, 'host_connection_snapshot', 1200, 800, limit=3, files_limit=2)
windows_for(web, 'manager_state_set', 800, 800, limit=2, files_limit=2)
windows_for(everything, 'remoteControlConnectionsEnabled', 600, 600, limit=3, files_limit=3)
