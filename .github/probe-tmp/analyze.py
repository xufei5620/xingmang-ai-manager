# 临时探测脚本：只读解开的 Codex 桌面端包，打印主进程那一侧请求排队、换账号丢回复这两段。核完就删。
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

# 主进程那一侧：换账号时丢掉的回复、排队类、没准备好就拒的请求
host = {k: v for k, v in main.items() if 'app-server-host' in k}
windows_for(host, 'requestAccountGenerations', 800, 800, limit=6, files_limit=1)
windows_for(host, 'accountGeneration+=', 1200, 600, limit=4, files_limit=1)
windows_for(host, 'accountGeneration++', 1200, 600, limit=4, files_limit=1)
windows_for(host, 'finishAccountChange(', 600, 900, limit=3, files_limit=1)
windows_for(host, 'beginAccountChange', 600, 900, limit=3, files_limit=1)
windows_for(host, 'hasCoalescedWaiters(', 1500, 1500, limit=2, files_limit=1)
windows_for(host, 'clientRequestQueue=new', 300, 600, limit=2, files_limit=1)
windows_for(host, 'Host manager is not ready', 2500, 300, limit=2, files_limit=1)
windows_for(host, '"config/read"', 800, 800, limit=8, files_limit=1)
windows_for(host, 'maxInFlight', 600, 600, limit=4, files_limit=1)
windows_for(web, 'useHostRequestScheduler', 800, 800, limit=4)
