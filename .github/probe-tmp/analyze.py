# 临时探测脚本：只读解开的 Codex 桌面端包，打印首次启动「准备工作区」（primary runtime）相关的代码片段。核完就删。
import glob, os, re, sys

root = sys.argv[1]
def load(pattern):
    out = {}
    for g in glob.glob(os.path.join(root, pattern), recursive=True):
        out[os.path.relpath(g, root)] = open(g, encoding='utf-8', errors='replace').read()
    return out
web = load('webview/assets/**/*.js')
main = load('.vite/build/**/*.js')
print('main files:', sorted((k, len(v)) for k, v in main.items())[:60])

def ctx(body, i, before=300, after=500):
    return body[max(0, i - before):i + after].replace('\n', ' ')

def dump(group, needles, limit=3, before=500, after=800, per_file=2):
    for n in needles:
        total = 0
        for name, body in group.items():
            hits = [m.start() for m in re.finditer(re.escape(n), body)]
            if not hits:
                continue
            print(f'--- {name} :: {n!r} x{len(hits)}')
            for i in hits[:per_file]:
                print('    @', i, ctx(body, i, before, after))
            total += 1
            if total >= limit:
                break

print('\n######## MAIN PROCESS ########')
dump(main, ['primaryRuntime', 'primary-runtime', 'primary_runtime', 'diagnoseDependencies', 'bundleVersion', 'dependencies-bundle', 'codex-primary-runtime', 'runtimeInstall', 'Setting up your workspace'], limit=3)
urls = {}
for name, body in main.items():
    for m in re.finditer(r'https://[A-Za-z0-9.\-]+(?:/[A-Za-z0-9._\-/{}$]*)?', body):
        urls.setdefault(m.group(0)[:120], set()).add(os.path.basename(name))
print('\n######## MAIN URLS ########')
for u in sorted(urls):
    print(u, sorted(urls[u])[:3])
print('\n######## WEBVIEW ########')
dump(web, ['primaryRuntime', 'primaryRuntimeInstallStatus', 'settings.panel.loading', 'diagnoseDependencies'], limit=4, before=600, after=900)
