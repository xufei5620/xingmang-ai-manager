# 临时探测脚本：只读解开的 Codex 桌面端包，打印「配置」「个性化」两页相关的代码片段。核完就删。
import glob, gzip, os, re, sys

root = sys.argv[1]
def load(pattern):
    out = {}
    for g in glob.glob(os.path.join(root, pattern), recursive=True):
        out[os.path.basename(g)] = open(g, encoding='utf-8', errors='replace').read()
    return out
files = load('webview/assets/**/*.js')

def find_file(prefix):
    for k in files:
        if k.startswith(prefix + '.'):
            return k
    return None

def ctx(body, i, before=300, after=500):
    return body[max(0, i - before):i + after].replace('\n', ' ')

def dump(fname, needles, limit=4, before=400, after=700):
    body = files[fname]
    for n in needles:
        hits = [m.start() for m in re.finditer(re.escape(n), body)]
        print(f'--- {fname} :: {n!r} x{len(hits)}')
        for i in hits[:limit]:
            print('    @', i, ctx(body, i, before, after))

print('zh files:', [p for p in glob.glob(os.path.join(root, '**/*zh*'), recursive=True)][:10])
for f in glob.glob(os.path.join(root, '**/*zh-CN*'), recursive=True)[:3]:
    raw = open(f, 'rb').read()
    try:
        txt = gzip.decompress(raw).decode('utf-8', 'replace')
    except Exception:
        txt = raw.decode('utf-8', 'replace')
    for word in ['"个性化"', '"配置"']:
        for m in list(re.finditer(re.escape(word), txt))[:6]:
            print('ZH', os.path.basename(f), word, txt[max(0, m.start() - 160):m.start() + 20].replace('\n', ' '))

config_page = find_file('181649')
personal_page = find_file('574313')
shell = find_file('905476')
print('files:', config_page, personal_page, shell)
for name in [config_page, personal_page]:
    if not name:
        continue
    body = files[name]
    print(f'===== {name} head =====')
    print(body[:2500].replace('\n', ' '))
    dump(name, ['isLoading', 'isPending', 'isFetching', 'Loading', 'loading', 'Spinner', 'Personalization', 'Custom instructions', 'Personality', 'Sandbox settings'], limit=3, before=300, after=500)
if shell:
    dump(shell, ['"Personalization"', 'defaultMessage:"Configuration"', 'personalization', '"config/read"', '"configRequirements/read"'], limit=4, before=600, after=900)
big = find_file('49792')
if big:
    dump(big, ['"config/read"', '"configRequirements/read"', '"skills/list"', '"hooks/list"', '"memory/status"', '"externalAgentConfig/detect"', '"marketplace/upgrade"', '"experimentalFeature/list"', '"windowsSandbox/readiness"', '"plugin/share/list"'], limit=3, before=500, after=600)
