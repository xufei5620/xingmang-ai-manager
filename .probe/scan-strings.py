# 临时：在官方包里找界面语言、网关设置字段、生图型号名的痕迹。只读文件、只打印计数和短片段。核完就删。
import os
import re
import sys

root = sys.argv[1]
label = sys.argv[2]
han = re.compile(r'[\u4e00-\u9fff]')
needles = [
    b'zh-CN', b'zh-Hans', b'zh_CN', b'displayLanguage', b'Display Language', b'languagePack', b'locale',
    b'admin_settings', b'config.json', b'.antigravity', b'GOOGLE_GEMINI_BASE_URL', b'modelProvider',
    b'"tiers"', b'flashLite', b'displayName', b'wireProtocol', b'customHeaders', b'caCertPath', b'defaultModelId',
    b'AGY_LLM_GATEWAY', b'gemini-3.1-flash-image', b'gemini-3-pro-image', b'gemini-2.5-flash-image', b'nano-banana',
    b'gemini-pro-orchestrator', b'orchestrator', b'gemini-4-neon',
]
han_files = []
needle_hits = {}
for dirpath, dirnames, filenames in os.walk(root):
    for name in filenames:
        full = os.path.join(dirpath, name)
        if os.path.islink(full):
            continue
        try:
            size = os.path.getsize(full)
        except OSError:
            continue
        if size > 400 * 1024 * 1024 or name.endswith('.pak') and '/locales/' in full:
            continue
        try:
            with open(full, 'rb') as handle:
                data = handle.read()
        except OSError:
            continue
        rel = os.path.relpath(full, root)
        text = data.decode('utf-8', 'ignore')
        count = len(han.findall(text))
        if count >= 200:
            han_files.append((count, rel, size))
        for needle in needles:
            hits = data.count(needle)
            if hits:
                needle_hits.setdefault(needle.decode(), []).append((hits, rel))

print(f'== {label}: files with 200+ Han characters (Chromium locale .pak skipped)')
for count, rel, size in sorted(han_files, reverse=True)[:30]:
    print(f'  {count:>8} han  {size:>11} bytes  {rel}')
print(f'== {label}: needle hits (count, file)')
for needle, hits in needle_hits.items():
    top = sorted(hits, reverse=True)[:4]
    print(f'  {needle}: ' + '; '.join(f'{count}x {rel}' for count, rel in top))
