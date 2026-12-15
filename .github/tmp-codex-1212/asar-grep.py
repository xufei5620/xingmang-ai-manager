# 临时：读 asar 目录头，列中文资源、数开关代码次数，核完就删
import json, re, struct, sys
path = sys.argv[1]
patterns = [p.encode() for p in sys.argv[2:]]
with open(path, 'rb') as f:
    head = f.read(16)
    pickle = struct.unpack('<I', head[4:8])[0]
    size = struct.unpack('<I', head[12:16])[0]
    header = json.loads(f.read(size).decode('utf8'))
    base = 8 + pickle
    files = []
    def visit(node, prefix):
        for name, child in node.get('files', {}).items():
            member = f'{prefix}/{name}' if prefix else name
            if isinstance(child, dict) and 'files' in child: visit(child, member)
            elif isinstance(child, dict) and 'offset' in child: files.append((member, int(child['offset']), child['size']))
    visit(header, '')
    print('ARCHIVE', path, 'members', len(files))
    for member, _, _ in files:
        if re.search(r'zh[-_]?(cn|hans)|native-menu-locales/zh', member, re.I): print('  ZH', member)
    counts = {p: 0 for p in patterns}
    for member, offset, length in files:
        if not re.search(r'\.(js|mjs|cjs)$', member): continue
        f.seek(base + offset)
        data = f.read(length)
        for p in patterns: counts[p] += data.count(p)
    for p in patterns: print('  COUNT', p.decode(), counts[p])
