# 临时探测脚本：只读解开的 Codex 桌面端包，打印日志落在哪、界面请求排队上限、服务进程起之前等什么。核完就删。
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
    if not fname:
        return
    body = group[fname]
    hits = [m.start() for m in re.finditer(re.escape(needle), body)]
    print(f'\n=== {fname} :: {needle!r} hit {nth + 1}/{len(hits)} ===')
    if len(hits) > nth:
        i = hits[nth]
        print(body[max(0, i - before):i + after].replace('\n', ' '))

big = pick(web, '49792.')
# 1. 界面这一侧排队：pumpQueue 同时放几个出去。
window(web, big, 'pumpQueue(){', 100, 3500)
window(web, big, 'enqueueRequest(e,t,n,r', 100, 3000)
# 2. 日志写到哪个文件夹。
for f in main:
    body = main[f]
    for n in ['getPath("logs")', "getPath('logs')", 'setAppLogsPath', '.log"', 'codex-desktop-', 'log-file', 'logsDir', 'logDirectory']:
        if n in body:
            window(main, f, n, 400, 600)
# 3. 本机服务进程连上之前，界面发出去的请求怎么处理；连接断了 / 重启时挂着的请求是不是一起失败。
host = pick(main, 'app-server-host.js')
for n in ['mcp-request-abandon', 'rejectAllPending', 'pendingRequests', 'app_server_restart', 'restartAppServer', 'onExit', 'exited']:
    window(main, host, n, 400, 900)
