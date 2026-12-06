# 临时探测脚本：只读解开的 Codex 桌面端 26.1201 包（Windows、Mac 各一份），核星芒依赖的那几处还在不在，找 CODEX_APP_SERVER_FORCE_CLI 管什么。核完就删。
import collections, glob, json, os, re, sys


def load(root):
    main, web = {}, {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d != 'node_modules']
        for fn in filenames:
            if not fn.endswith(('.js', '.cjs', '.mjs')):
                continue
            g = os.path.join(dirpath, fn)
            rel = os.path.relpath(g, root)
            body = open(g, encoding='utf-8', errors='replace').read()
            (main if rel.startswith('.vite/build/') else web)[rel] = body
    return main, web


def windows_for(group, needle, before, after, limit=2, files_limit=4, regex=False, label=''):
    shown = 0
    pat = re.compile(needle if regex else re.escape(needle))
    total = 0
    for f, body in group.items():
        hits = [m.start() for m in pat.finditer(body)]
        if not hits:
            continue
        total += len(hits)
        if shown >= files_limit:
            continue
        for i in hits[:limit]:
            print(f'\n=== [{label}] {f} :: {needle!r} @{i} ({len(hits)} hits) ===')
            print(body[max(0, i - before):i + after].replace('\n', ' '))
        shown += 1
    print(f'\n--- [{label}] {needle!r}: {total} hits in total')
    return total


def summary(name, root):
    print(f'\n################ {name}: {root}')
    pkg = os.path.join(root, 'package.json')
    if os.path.exists(pkg):
        data = json.load(open(pkg, encoding='utf-8'))
        print('package.json', {k: data.get(k) for k in ('name', 'productName', 'version', 'main', 'codexBuildNumber', 'codexVersion')})
        print('package.json keys', sorted(data.keys())[:60])
    dirs = collections.Counter()
    for g in glob.glob(os.path.join(root, '**/*'), recursive=True):
        rel = os.path.relpath(g, root)
        if rel.startswith('node_modules'):
            continue
        dirs[os.path.dirname(rel).split('/')[0] if '/' in rel else '.'] += 1
    print('top dirs', dirs.most_common(20))
    zh = [os.path.relpath(g, root) for g in glob.glob(os.path.join(root, '**/*zh*'), recursive=True) if 'node_modules' not in g]
    print('zh files', zh[:20])
    menu = glob.glob(os.path.join(root, '**/native-menu-locales/*'), recursive=True)
    print('native-menu-locales', [os.path.basename(m) for m in menu][:40])
    assets = glob.glob(os.path.join(root, 'webview/assets/*'))
    print('webview/assets count', len(assets))


def analyze(name, root):
    summary(name, root)
    main, web = load(root)
    print(f'[{name}] main files {len(main)} web files {len(web)}')
    envs = collections.Counter()
    for body in main.values():
        for m in re.finditer(r'process\.env\.([A-Z0-9_]+)|env\[["\']([A-Z0-9_]+)["\']\]|["\'](CODEX_[A-Z0-9_]+)["\']', body):
            envs[next(x for x in m.groups() if x)] += 1
    print(f'[{name}] env names read by main', sorted(k for k in envs if 'CODEX' in k or 'OPENAI' in k or 'CHATGPT' in k))
    print(f'[{name}] other env names', sorted(k for k in envs if not ('CODEX' in k or 'OPENAI' in k or 'CHATGPT' in k))[:120])

    # 1. Codex++ 说能解设置页卡死的开关：在哪读、读了以后关掉什么
    windows_for(main, 'CODEX_APP_SERVER_FORCE_CLI', 2500, 2500, limit=4, files_limit=4, label=name)
    windows_for(web, 'CODEX_APP_SERVER_FORCE_CLI', 800, 800, limit=2, files_limit=2, label=name)
    # 2. 云端对话主机（#2268 那条狂重连）还在不在、要登录的判断改没改
    windows_for(main, 'start a durable thread', 1500, 600, limit=2, files_limit=3, label=name)
    windows_for(main, 'hostId=durable', 300, 300, limit=1, files_limit=2, label=name)
    windows_for(main, '"durable"', 400, 400, limit=4, files_limit=4, label=name)
    windows_for(main, 'reconnect_scheduled', 1200, 600, limit=1, files_limit=2, label=name)
    windows_for(main, 'requiresLogin|loginRequired|login_required|authRequired', 500, 500, limit=3, files_limit=3, regex=True, label=name)
    windows_for(web, '"durable"', 300, 300, limit=3, files_limit=4, label=name)
    # 3. 中文补丁依赖的 Statsig 那一块
    windows_for(web, '72216192', 400, 400, limit=3, files_limit=4, label=name)
    windows_for(web, 'enable_i18n', 400, 400, limit=3, files_limit=4, label=name)
    windows_for(web, 'locale_source', 300, 300, limit=2, files_limit=3, label=name)
    windows_for(web, '__STATSIG__', 200, 200, limit=2, files_limit=3, label=name)
    windows_for(web, 'getDynamicConfig', 200, 200, limit=1, files_limit=3, label=name)
    windows_for(main, 'localeOverride', 400, 400, limit=2, files_limit=3, label=name)
    windows_for(web, 'localeOverride', 300, 300, limit=2, files_limit=3, label=name)
    # 4. Work 栏改回 Codex 栏：配置键和两档的值
    windows_for(main, 'conversationDetailMode', 400, 400, limit=2, files_limit=3, label=name)
    windows_for(web, 'conversationDetailMode', 400, 400, limit=2, files_limit=3, label=name)
    windows_for(web, 'STEPS_PROSE', 300, 300, limit=2, files_limit=3, label=name)
    windows_for(web, 'STEPS_COMMANDS', 200, 200, limit=1, files_limit=3, label=name)
    windows_for(web, 'codexLocalAccess', 400, 400, limit=2, files_limit=3, label=name)
    windows_for(main, 'workModeAccess|conversationDetailModePolicy', 400, 400, limit=2, files_limit=3, regex=True, label=name)
    # 5. 权限选单那一项全局状态（codex-desktop-state.ts 修的就是它）
    windows_for(web, 'composer-permission-mode-visibility', 400, 400, limit=2, files_limit=3, label=name)
    windows_for(main, 'electron-persisted-atom-state', 200, 200, limit=1, files_limit=2, label=name)
    # 6. 附文件时的分隔行（#2211 按它切标题）
    windows_for(web, 'My request', 300, 200, limit=2, files_limit=3, label=name)
    windows_for(web, 'Files mentioned by the user', 300, 200, limit=1, files_limit=3, label=name)
    # 7. 启动参数：调试口、改主机解析、语言，有没有被新版拦
    windows_for(main, 'remote-debugging', 400, 400, limit=3, files_limit=3, label=name)
    windows_for(main, 'host-resolver', 300, 300, limit=2, files_limit=3, label=name)
    windows_for(main, 'appendSwitch', 200, 300, limit=6, files_limit=3, label=name)
    # 8. 画图技能按路径关掉的那个系统技能
    windows_for(main, '.system', 200, 200, limit=2, files_limit=2, label=name)


for name, root in (('WIN', sys.argv[1]), ('MAC', sys.argv[2])):
    if os.path.isdir(root):
        analyze(name, root)
    else:
        print('missing', root)
