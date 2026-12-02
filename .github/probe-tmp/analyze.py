# 临时探测脚本：只读解开的 Codex 桌面端包，打印首次启动时界面请求排队、准备工作区与服务进程启动的代码片段。核完就删。
import glob, os, re, sys

root = sys.argv[1]
def load(pattern):
    out = {}
    for g in glob.glob(os.path.join(root, pattern), recursive=True):
        out[os.path.relpath(g, root)] = open(g, encoding='utf-8', errors='replace').read()
    return out
web = load('webview/assets/**/*.js')
main = load('.vite/build/**/*.js')

def pick(group, prefix):
    for k in group:
        if os.path.basename(k).startswith(prefix):
            return k
    return None

def window(group, fname, needle, before, after, nth=0):
    body = group[fname]
    hits = [m.start() for m in re.finditer(re.escape(needle), body)]
    print(f'\n=== {fname} :: {needle!r} hit {nth + 1}/{len(hits)} ===')
    if len(hits) > nth:
        i = hits[nth]
        print(body[max(0, i - before):i + after].replace('\n', ' '))

big = pick(web, '49792.')
# 1. 界面这一侧的请求调度：同时能发几个、谁排在谁后面、超时多久。
window(web, big, 'class F{hostId;dispatchMessage;useHostRequestScheduler', 200, 9000)
window(web, big, 'enqueueRequest(', 300, 2500, 1)
window(web, big, 'noncriticalRequestCount', 200, 1500, 3)
window(web, big, 'backgroundYieldsInProgress', 200, 1500, 2)

boot = pick(main, 'early-bootstrap-824-')
host = pick(main, 'app-server-host.js')
# 2. 准备工作区（primary runtime）的清单从哪里取、取不到等多久。
for n in ['function z(', 'latestManifestUrl', 'fetchManifest', 'AbortSignal.timeout', 'timeoutMs']:
    window(main, boot, n, 400, 1200)
# 3. 服务进程什么时候起、起之前等不等准备工作区。
for g, f in [(main, host), (main, pick(main, 'early-bootstrap-7-')), (main, pick(main, 'early-bootstrap-916-'))]:
    if not f:
        continue
    for n in ['primaryRuntime', 'ensurePrimaryRuntime', 'waitForPrimaryRuntime', '"app-server"', 'app-server"', 'spawnAppServer', 'runtimeInstall']:
        body = g[f]
        if n in body:
            window(g, f, n, 700, 1300)
