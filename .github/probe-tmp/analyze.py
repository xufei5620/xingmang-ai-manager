# 临时探测脚本：只读解开的 Codex 桌面端包，打印「配置」「个性化」两页相关的代码片段。核完就删。
import glob, gzip, json, os, re, sys

root = sys.argv[1]
files = {}
for g in glob.glob(os.path.join(root, 'webview/assets/**/*.js'), recursive=True):
    files[g] = open(g, encoding='utf-8', errors='replace').read()
main_files = {}
for g in glob.glob(os.path.join(root, '.vite/build/**/*.js'), recursive=True):
    main_files[g] = open(g, encoding='utf-8', errors='replace').read()
print('webview js files', len(files), 'main js files', len(main_files))

ids = {}
for name, body in files.items():
    for m in re.finditer(r'id:"([A-Za-z0-9_.\-]+)",defaultMessage:"([^"]{1,80})"', body):
        ids.setdefault(m.group(1), (m.group(2), os.path.basename(name)))

zh = {}
for f in glob.glob(os.path.join(root, 'webview/assets/locales/zh-CN*')):
    raw = open(f, 'rb').read()
    try:
        txt = gzip.decompress(raw).decode('utf-8', 'replace')
    except Exception:
        txt = raw.decode('utf-8', 'replace')
    try:
        data = json.loads(txt)
        if isinstance(data, dict):
            zh.update({k: v for k, v in data.items() if isinstance(v, str)})
    except Exception as e:
        print('zh parse failed', f, e, txt[:120])
print('zh entries', len(zh))

targets = {}
for k, v in zh.items():
    if v.strip() in ('个性化', '配置', '常规', '设置'):
        en = ids.get(k)
        print('ZH', repr(v), k, '<=', en)
        if en:
            targets.setdefault(v.strip(), []).append((k, en[0], en[1]))

def ctx(body, i, before=300, after=500):
    return body[max(0, i - before):i + after].replace('\n', ' ')

print('\n==== where the settings nav ids are used ====')
for zhname, entries in targets.items():
    for key, en, fname in entries:
        for name, body in files.items():
            for m in list(re.finditer(re.escape('"' + key + '"'), body))[:3]:
                print(f'--- {zhname} {key} {en} in {os.path.basename(name)} @{m.start()}')
                print(ctx(body, m.start(), 400, 600))

method_re = re.compile(r'"((?:config|configRequirements|skills|hooks|plugin|plugins|marketplace|account|model|experimentalFeature|permissionProfile|windowsSandbox|memory|personality|thread|fs|externalAgentConfig|modelProvider|mcpServer|mcpServerStatus|collaborationMode|app|apps)/[A-Za-z/]+)"')
print('\n==== RPC method names per chunk mentioning personalization or config pages ====')
seeds = ['Custom instructions', 'Personality', 'Sandbox settings', 'Approval policy', 'Personalization', 'config.toml']
for name, body in sorted(files.items(), key=lambda kv: -len(kv[1])):
    hits = [s for s in seeds if s in body]
    if not hits:
        continue
    methods = sorted(set(method_re.findall(body)))
    print(f'### {os.path.basename(name)} size={len(body)} seeds={hits}')
    print('    methods:', ', '.join(methods)[:3000])

print('\n==== all RPC method names in webview with file counts ====')
counts = {}
for name, body in files.items():
    for mth in set(method_re.findall(body)):
        counts.setdefault(mth, []).append(os.path.basename(name))
for mth in sorted(counts):
    print(f'{mth}: {len(counts[mth])} {counts[mth][:4]}')

print('\n==== main process: config queue related methods ====')
for name, body in main_files.items():
    for mth in ['"config/read"', '"skills/list"', '"marketplace/upgrade"', '"plugin/share/list"', '"experimentalFeature/list"', '"windowsSandbox/readiness"', '"externalAgentConfig/import"', '"skills/extraRoots/set"', '"hooks/list"', '"config/batchWrite"', '"config/value/write"', '"marketplace/add"']:
        for m in list(re.finditer(re.escape(mth), body))[:2]:
            print(f'--- {mth} in main {os.path.basename(name)} @{m.start()}')
            print(ctx(body, m.start(), 500, 500))
