# 临时探测脚本：只读解开的 Codex 桌面端包，打印日志根目录和主进程那一侧的请求调度。核完就删。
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

# 日志根目录
windows_for(main, '[file-logger]', 1500, 600, limit=1)
windows_for(main, 'function SI(', 200, 1500, limit=1)
windows_for(main, 'getPath("logs")', 300, 300)
windows_for(main, 'LOCALAPPDATA', 300, 300)
# 主进程那一侧是否接管排队，以及并发上限
windows_for(web, 'useHostRequestScheduler:', 600, 600)
windows_for(main, '"mcp-request"', 600, 1500)
windows_for(main, 'host_request_scheduler', 600, 900)
windows_for(main, 'useHostRequestScheduler', 600, 900)
