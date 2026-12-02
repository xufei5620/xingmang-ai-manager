# 临时探测脚本：只读解开的 Codex 桌面端包，找界面那一侧谁在反复要「云端对话」主机、界面和主进程之间走哪条桥。核完就删。
import collections, glob, os, re, sys

root = sys.argv[1]
counts = collections.Counter()
for g in glob.glob(os.path.join(root, '**/*.js'), recursive=True):
    rel = os.path.relpath(g, root)
    if rel.startswith('node_modules'):
        continue
    counts[os.path.dirname(rel)] += 1
print('js dirs:', counts.most_common(25))

def load(pattern):
    out = {}
    for g in glob.glob(os.path.join(root, pattern), recursive=True):
        rel = os.path.relpath(g, root)
        if rel.startswith('node_modules') or rel.startswith('.vite/build/'):
            continue
        out[rel] = open(g, encoding='utf-8', errors='replace').read()
    return out
web = load('**/*.js')
main = {os.path.relpath(g, root): open(g, encoding='utf-8', errors='replace').read() for g in glob.glob(os.path.join(root, '.vite/build/**/*.js'), recursive=True)}
print('web files', len(web), 'main files', len(main))

def windows_for(group, needle, before, after, limit=2, files_limit=4, regex=False):
    shown = 0
    pat = re.compile(needle if regex else re.escape(needle))
    for f, body in group.items():
        hits = [m.start() for m in pat.finditer(body)]
        if not hits:
            continue
        for i in hits[:limit]:
            print(f'\n=== {f} :: {needle!r} @{i} ({len(hits)} hits) ===')
            print(body[max(0, i - before):i + after].replace('\n', ' '))
        shown += 1
        if shown >= files_limit:
            break
    if shown == 0:
        print(f'\n=== no hits for {needle!r} ===')

# 1. 预加载脚本交给界面的桥
windows_for(main, 'exposeInMainWorld', 600, 1500, limit=4, files_limit=3)
# 2. 界面：主机状态变了就重置查询的那段，以及它用的两个常量
windows_for(web, 'remote_connections.manager_state_set', 2500, 300, limit=1, files_limit=2)
windows_for(web, 'supportsCloudDaybreak', 300, 300, limit=6, files_limit=6)
windows_for(web, '"durable"', 250, 250, limit=6, files_limit=8)
# 3. 界面：发给主进程的请求是怎么带主机的
windows_for(web, 'sendAppServerRequest', 300, 600, limit=3, files_limit=3)
windows_for(web, 'daybreakPreferences', 500, 700, limit=4, files_limit=6)
# 4. 主进程：云端偏好那块对界面开了哪些请求
windows_for(main, 'daybreak-preferences', 400, 800, limit=4, files_limit=3)
windows_for(main, 'getApiKeySession', 300, 600, limit=3, files_limit=2)
