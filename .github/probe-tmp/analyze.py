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


# 云端主机（durable）什么时候建：durableThreadHostConfig 的来历，有没有能关的开关
everything = {**main, **web}
windows_for(everything, 'durableThreadHostConfig=', 1200, 1500, limit=3, files_limit=3)
windows_for(everything, 'durableThreadHostConfig', 300, 600, limit=8, files_limit=3)
windows_for(everything, 'forcedLoginMethod', 300, 300, limit=4, files_limit=3)
windows_for(everything, 'daybreakPreferences=', 800, 1200, limit=2, files_limit=3)
