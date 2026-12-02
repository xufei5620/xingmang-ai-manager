# 临时探测脚本：只读解开的 Codex 桌面端包，找能让「云端对话」那条连接不再狂重连的开关。核完就删。
import glob, os, re, sys

root = sys.argv[1]
def load(pattern):
    out = {}
    for g in glob.glob(os.path.join(root, pattern), recursive=True):
        out[os.path.relpath(g, root)] = open(g, encoding='utf-8', errors='replace').read()
    return out
web = load('webview/**/*.js')
main = load('.vite/build/**/*.js')
print('web files', len(web), 'main files', len(main))
everything = {**main, **web}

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

# 1. 握手失败时怎样才算「要登录」（算了就不重连）
windows_for(main, '"login-required"', 500, 500, limit=10, files_limit=3)
windows_for(main, 'Skipping reconnect after login-required close', 2500, 200, limit=1, files_limit=2)
# 2. 谁在反复 stop_process
windows_for(main, 'stop_process', 1500, 400, limit=4, files_limit=3)
# 3. 云端主机配置怎么来的（wL）、有没有条件让它是空的
windows_for(main, r'function wL\(|wL=function|wL=\(', 200, 1800, limit=2, files_limit=3, regex=True)
windows_for(main, 'devApiBaseUrl:', 400, 400, limit=4, files_limit=3)
# 4. 云端偏好（daybreak）类：可用性怎么判、选择存在哪
windows_for(main, r'class XK\b|XK=class', 100, 7000, limit=1, files_limit=2, regex=True)
windows_for(main, 'refreshAvailability', 600, 900, limit=4, files_limit=2)
windows_for(main, 'supportsCloudDaybreak', 500, 500, limit=6, files_limit=3)
# 5. 界面这边：云端偏好、设置页的范围选择、哪些查询带云端主机
windows_for(web, 'daybreakPreferences', 600, 600, limit=6, files_limit=8)
windows_for(web, 'Configuration scope', 3500, 2500, limit=1, files_limit=3)
windows_for(web, r'="durable"', 300, 300, limit=4, files_limit=6, regex=True)
# 6. 有没有本地能改的开关：功能门本地覆盖、实验功能、环境变量
windows_for(everything, 'LocalOverride', 500, 800, limit=3, files_limit=3)
windows_for(everything, 'overrideGate', 500, 800, limit=3, files_limit=3)
windows_for(main, 'experimentalFeatureGates', 300, 1500, limit=3, files_limit=2)
windows_for(main, r'process\.env\.CODEX_[A-Z_]+', 150, 150, limit=40, files_limit=3, regex=True)
