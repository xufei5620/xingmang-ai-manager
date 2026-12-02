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


# 云端主机状态一变就重置「云端偏好」查询：确认常量就是 durable、查询键是什么、谁在设置里用它
everything = {**main, **web}
print('files', len(main), len(web))
try:
    print(open(os.path.join(root, 'package.json'), encoding='utf-8').read()[:300])
except Exception as e:
    print('no package.json', e)
windows_for(everything, 'queryClient.getQueryCache().findAll({queryKey:t})', 1800, 1200, limit=2, files_limit=2)
windows_for(everything, 'daybreakPreferences', 500, 500, limit=6, files_limit=6)
windows_for(web, '="durable"', 300, 1500, limit=2, files_limit=4)
