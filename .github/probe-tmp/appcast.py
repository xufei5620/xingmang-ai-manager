# 临时探测：从 Sparkle appcast 里取版本最高的那一项的下载地址和版本号。核完就删。
import re, sys
text = open(sys.argv[1], encoding='utf-8', errors='replace').read()
best = None
for item in re.findall(r'<item>(.*?)</item>', text, re.S):
    url = re.search(r'<enclosure[^>]*\surl="([^"]+)"', item)
    ver = re.search(r'sparkle:version="([^"]+)"', item) or re.search(r'<sparkle:version>([^<]+)<', item)
    short = re.search(r'sparkle:shortVersionString="([^"]+)"', item) or re.search(r'<sparkle:shortVersionString>([^<]+)<', item)
    if not url or not ver:
        continue
    key = tuple(int(x) for x in re.findall(r'\d+', ver.group(1)))
    if best is None or key > best[0]:
        best = (key, url.group(1), ver.group(1), short.group(1) if short else '')
if not best:
    sys.exit('no item')
if not best[1].startswith('https://persistent.oaistatic.com/'):
    sys.exit('unexpected host ' + best[1])
print(best[1], best[2], best[3])
