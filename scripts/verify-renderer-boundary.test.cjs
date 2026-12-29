const assert = require('node:assert/strict')
const fs = require('node:fs')
const { builtinModules } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')

const projectRoot = path.resolve(__dirname, '..')

// R-B1: the renderer bundle must not grow a main-process code path. vite.config.ts
// already fails a v2 build that pulls in legacy UI, but that guard can only see
// what Rollup kept: `import type` is erased long before getModuleIds() runs, it
// never looks at electron/, it is skipped during `vite dev`, and it returns early
// for the legacy renderer. Reading the sources catches what the module graph drops.
//
// Every module listed below is bundled into the renderer, so it must stay as free
// of Node as catalog.ts is (I6). The two lists are deliberately separate: a module
// that is only ever `import type`d is erased and never reaches the bundle, so
// promoting one to a value import has to be a deliberate edit of this file.
const valueImportable = [
  'electron/acceleration-contract',
  // 「必须更新」那层提示的「打开下载页」，与主进程外链白名单共用一条网址。
  'electron/app-download-page',
  'electron/account-key-quota',
  // 公告时间线的拆分、充值活动的认法和提醒规则，经典界面与 1.0 主进程共用一份；只有字符串和日期运算。
  'electron/announcement-promos',
  'electron/announcement-timeline',
  // 视频剪辑读回存着的工程时按片段编号重拼缩略图地址，缩略图一升版旧工程照样显示（#1406 P3-4）；文件本身什么都不 import。
  'electron/asset-thumbnail',
  'electron/ai-chat-protocol',
  // 图片模型能力位（参考图编辑/蒙版局部重绘）、系列识别与 Nano Banana 显示别名单一真源，主进程与渲染层共用一份；文件本身什么都不 import。
  'electron/ai-image-model-catalog',
  // 作品文件在外面被删了时三个作品库说的那几句，主进程抛、聊天和视频剪辑照它认出「文件没了」（D37）；文件本身什么都不 import。
  'electron/ai-asset-missing',
  // 出图扣过费却没下下来时那几句话，主进程抛、创作页照它认出能不能「重新下载」共用一份；文件本身什么都不 import。
  'electron/ai-image-download-messages',
  // 视频交出去却没拿到任务号时那句话，主进程报错、视频剪辑页照它认出「结果不明」共用一份（#1489 N2）；文件本身什么都不 import。
  'electron/ai-video-submission',
  'electron/catalog',
  // 一句报错本身是不是中文（去掉引号段和路径再看），按钮操作的报错与主进程更新失败那句共用一份（第三十批 A）。
  'electron/chinese-sentence',
  // Windows 上 Claude Desktop 装不上那句话的开头和官网下载页，主进程与错误框共用一份。
  'electron/claude-desktop-install-failure',
  // 换型号提问里用的短名（Opus 5.5），与菜单共用一份（第十五批 6）。
  'electron/claude-model-picker',
  // Codex 桌面端装不上那句话的开头和微软商店链接，主进程与错误框共用一份（第十九批 5）。
  'electron/codex-desktop-install-failure',
  'electron/codex-desktop-known-issues',
  // Codex 桌面端检测没查成时主进程那句英文摘要的开头，主进程拼、首页「检测失败」那行照它认出来换成中文、原话不上屏；文件本身什么都不 import。
  'electron/codex-desktop-probe-failure',
  // 手机遥控的渠道表和状态快照类型，设置页那张卡按渠道摆；文件本身什么都不 import。
  'electron/codex-remote-channel',
  'electron/cli-model-defaults',
  // 「设置冲突」那一句，主进程拦保存时抛、首页和引导照它显示，一个字不差（#2375 C3、G1）；文件本身什么都不 import。
  'electron/configuration-conflict',
  // 工具配置文件是个链接时那句话的标志，主进程拼、错误框照它认出来配「配置文件是个链接」（#1100 第 2 条）。
  'electron/config-link-refusal',
  // 写工具配置没权限时主进程查出来的两种情况（设置文件夹归管理员、文件被设成只读），主进程拼、错误框照它认出来配整句（D15）；文件本身什么都不 import。
  'electron/config-write-blocker',
  // Codex「DeepSeek 开放平台」来源的地址、两个型号、创建密钥那一页、密钥格式和五句报错，主进程和配置框共用一份；
  // 只 import pasted-api-key。
  'electron/deepseek-platform',
  // 客服复制和主进程报告共用文本核对，仅依赖 redaction-patterns 和 wrapped-secrets。
  'electron/diagnostic-bundle/redactor',
  // 更新因磁盘空间不够没下时那句话，系统通知与首页气泡、更新页共用一份（第二十二批 2）。
  'electron/disk-space-copy',
  // 注册验证码去空白、换半角、6 位十六进制转小写，注册框提交前与主进程收注册请求共用一份（表单 F8）；文件本身什么都不 import。
  'electron/email-verification-code',
  // 装插件、加外接工具失败时命令行说的原因（缺 Git、连不上 GitHub、重名），主进程挑行、错误框配标题共用一份。
  'electron/extension-command-failure',
  'electron/external-url-blocked',
  // 「复制给客服」那一段的格式和留言类型：主进程拼好写剪贴板，留言框那一排选项用同一份说法（J1）；只 import 打码表。
  'electron/feedback-message',
  'electron/git-runtime',
  // isRecord 这类最基础的输入检查，主进程和渲染层共用一份（#1071 第 3 条）；文件本身什么都不 import。
  'electron/input-guards',
  // 没登录、余额为 $0 时不让装的那两句，主进程拦下时抛、首页和新手引导的小字和提示共用一份（yoyo 2026-12-13「装前登录字」）；文件本身什么都不 import。
  'electron/install-account-gate-copy',
  // 排在别的安装后面时卡片上那句，主进程发安装进度、Antigravity 卡按阶段配字共用一份；文件本身什么都不 import。
  'electron/installation-queue-copy',
  'electron/ipc-contract',
  // Mac 装新版前提醒钥匙串密码框那句，设置页确认框、必须更新那层和主进程的跳框、通知共用一份；文件本身什么都不 import。
  'electron/mac-keychain-update-copy',
  // Mac 上一键装桌面端没装成的那几句话，主进程拼、错误框照它认出来配「看安装指南」。
  'electron/macos-desktop-install-failure',
  // 外接工具网络服务的请求头怎么算合格，粘贴识别、填表和主进程拼命令共用一份；文件本身什么都不 import。
  'electron/mcp-http-headers',
  'electron/network-failure',
  // npm 没装成那句里「整句自己说清了下一步」的几类错误码，主进程拼、错误框照它认（#1100 第 1 条）。
  'electron/npm-failure-reasons',
  // 这一包是哪个站的（yoyo 2026-12-03「两包」）：登录框默认的账号来源按它定，主进程读包里那一项也用它；文件本身什么都不 import。
  'electron/package-site',
  // 粘贴的密钥去掉夹着的空格和零宽字符，页面查格式与主进程检测、保存共用一份（J7）；只 import ui-page-names（去哪里复制完整的那串）。
  'electron/pasted-api-key',
  // 改密码发出去却没等到准话时那句话，主进程报错、改密码框照它认出「可能已经改好了」（N6）；文件本身什么都不 import。
  'electron/password-change-unconfirmed',
  // 错误框「给客服看的原话」和「复制给客服」要和日志、反馈报告用同一张 Key 打码表（第二十批 2、3）。
  'electron/redaction-patterns',
  'electron/relay-quota-failure',
  'electron/relay-sites',
  // 状态文件关掉的功能（G04）：停用那几句主进程拼、界面照它认出来；功能名单界面也要。只 import 类型。
  'electron/remote-features',
  'electron/running-tools',
  'electron/subscription-summary',
  // 「换成新版 Node.js」要和主进程用同一把尺子判断 Node.js 认不认证书（第十八批 4）。
  'electron/system-certificate-trust',
  // 提示里的页名和按钮名，1.0 和经典界面各一套；渲染层里一直是经典那套。只 import 类型。
  'electron/ui-page-names',
  'electron/usage-date-range',
  'electron/versions',
  // 编码文本只用浏览器和 Node 共用的字节转换，直接依赖只有 redaction-patterns。
  'electron/wrapped-secrets',
  // 视频剪辑「一句话出片」的分镜上限和读回答，主进程和剪辑页共用一份；文件本身什么都不 import。
  'electron/video-studio-plan',
]
const typeImportableOnly = [
  'electron/platform/contract',
  'electron/relay-backend',
  // 微信扫码登录交给界面的快照，只有类型，零依赖。
  'electron/codex-remote-weixin-login-state',
]

// Reading a listed file on its own should already say that it ends up in the
// renderer bundle (#1073 item 11), so every module on valueImportable opens with
// exactly this line and nothing else under electron/ carries the tag. Editing the
// list or a file header without the other fails below, in either direction.
const rendererImportableTag = '@renderer-importable'
const rendererImportableMarker = `// ${rendererImportableTag}: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).`

const sourceExtensions = ['.ts', '.tsx']
// Brand assets and the version manifest are inlined as data, never executed.
const assetExtensions = new Set(['.css', '.gif', '.jpeg', '.jpg', '.json', '.png', '.svg', '.webp'])
const nodeBuiltins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)])

function nonTestSourceFiles(directory, collected = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name)
    if (entry.isDirectory()) nonTestSourceFiles(candidate, collected)
    // Tests run in Node rather than in the bundle, so they may reach for anything.
    else if (sourceExtensions.includes(path.extname(entry.name)) && !/\.test\.tsx?$/.test(entry.name)) collected.push(candidate)
  }
  return collected
}

function moduleId(absolutePath) {
  return path.relative(projectRoot, absolutePath).replaceAll('\\', '/').replace(/\.tsx?$/, '')
}

function resolveModule(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier)
  const candidates = [...sourceExtensions.map((extension) => `${base}${extension}`), ...sourceExtensions.map((extension) => path.join(base, `index${extension}`))]
  return moduleId(candidates.find((candidate) => fs.existsSync(candidate)) ?? base)
}

// `import { type A }` erases exactly like `import type { A }`, and a default or
// namespace binding never does, so the clause decides -- not the keyword alone.
function namedBindingsAreTypeOnly(clause) {
  if (!clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) return false
  const elements = clause.namedBindings.elements
  return elements.length > 0 && elements.every((element) => element.isTypeOnly)
}

function collectImports(file) {
  const scriptKind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, scriptKind)
  const found = []
  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push({ specifier: node.moduleSpecifier.text, typeOnly: Boolean(node.importClause?.isTypeOnly) || namedBindingsAreTypeOnly(node.importClause) })
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : []
      found.push({ specifier: node.moduleSpecifier.text, typeOnly: node.isTypeOnly || (named.length > 0 && named.every((element) => element.isTypeOnly)) })
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
      const deferred = node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')
      if (deferred) found.push({ specifier: node.arguments[0].text, typeOnly: false })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function markerViolations(sources, allowList) {
  const violations = []
  for (const [id, text] of sources) {
    const listed = allowList.includes(id)
    if (listed && text.split(/\r?\n/, 1)[0] !== rendererImportableMarker) violations.push(`${id} is on valueImportable in scripts/verify-renderer-boundary.test.cjs but its first line is not the ${rendererImportableTag} marker`)
    else if (!listed && text.includes(rendererImportableTag)) violations.push(`${id} carries the ${rendererImportableTag} marker but is not on valueImportable in scripts/verify-renderer-boundary.test.cjs`)
  }
  for (const id of allowList) if (!sources.has(id)) violations.push(`${id} is on valueImportable but has no source file to carry the ${rendererImportableTag} marker`)
  return violations
}

function describeViolation(origin, specifier, typeOnly, target) {
  if (nodeBuiltins.has(specifier) || specifier === 'electron') return `${origin} imports the main-process module ${specifier}`
  if (!specifier.startsWith('.') || assetExtensions.has(path.extname(specifier))) return null
  if (target.startsWith('electron/')) {
    if (typeImportableOnly.includes(target)) return typeOnly ? null : `${origin} value-imports ${target}; audit it for Node dependencies and move it to valueImportable in scripts/verify-renderer-boundary.test.cjs first`
    if (!valueImportable.includes(target)) return `${origin} imports ${target}, which is not on the renderer import allow list in scripts/verify-renderer-boundary.test.cjs`
    return null
  }
  if (!target.startsWith('src/')) return `${origin} imports ${target} from outside the renderer tree`
  // The legacy UI is frozen and resolves React through tooling/legacy-renderer,
  // so a v2 module reaching into it would bundle a second React copy.
  if (origin.startsWith('src/renderer-v2/') && !target.startsWith('src/renderer-v2/')) return `${origin} imports the legacy renderer module ${target}`
  return null
}

test('keeps the renderer sources inside the modules the bundle may carry', () => {
  for (const file of nonTestSourceFiles(path.join(projectRoot, 'src'))) {
    const origin = moduleId(file)
    for (const { specifier, typeOnly } of collectImports(file)) {
      const target = specifier.startsWith('.') ? resolveModule(file, specifier) : specifier
      assert.equal(describeViolation(origin, specifier, typeOnly, target), null)
    }
  }
})

test('keeps every renderer-importable main-process module free of Node dependencies', () => {
  const pending = [...valueImportable]
  const visited = new Set()
  while (pending.length > 0) {
    const current = pending.pop()
    if (visited.has(current)) continue
    visited.add(current)
    const file = sourceExtensions.map((extension) => path.join(projectRoot, `${current}${extension}`)).find((candidate) => fs.existsSync(candidate))
    assert.ok(file, `${current} is on the renderer import allow list but does not exist`)
    for (const { specifier, typeOnly } of collectImports(file)) {
      // Type-only edges are erased, so they carry no Node dependency into the bundle.
      if (typeOnly) continue
      if (specifier.startsWith('.')) {
        const target = resolveModule(file, specifier)
        // What a listed module value-imports is bundled as well, so it must be listed and marked too.
        assert.ok(valueImportable.includes(target), `${current} carries ${target} into the renderer bundle; audit it for Node dependencies and add it to valueImportable in scripts/verify-renderer-boundary.test.cjs`)
        pending.push(target)
      } else assert.ok(!nodeBuiltins.has(specifier) && specifier !== 'electron', `${current} reaches the renderer bundle but depends on ${specifier}`)
    }
  }
})

test('keeps the renderer-importable marker on exactly the modules the allow list names', () => {
  const sources = new Map(nonTestSourceFiles(path.join(projectRoot, 'electron')).map((file) => [moduleId(file), fs.readFileSync(file, 'utf8')]))
  assert.deepEqual(markerViolations(sources, valueImportable), [])
})

test('flags a marker that disagrees with the allow list', () => {
  const sources = new Map([
    ['electron/listed', `${rendererImportableMarker}\n\nexport const a = 1\n`],
    ['electron/listed-crlf', `${rendererImportableMarker}\r\n\r\nexport const b = 2\r\n`],
    ['electron/unmarked', 'export const c = 3\n'],
    ['electron/second-line', `// header\n${rendererImportableMarker}\n`],
    ['electron/reworded', `// ${rendererImportableTag}\nexport const d = 4\n`],
    ['electron/unlisted', `${rendererImportableMarker}\n\nimport fs from 'node:fs'\n`],
    ['electron/mentions', `// copied from a file tagged ${rendererImportableTag}\n`],
    ['electron/plain', 'export const e = 5\n'],
  ])
  const listed = ['electron/listed', 'electron/listed-crlf', 'electron/unmarked', 'electron/second-line', 'electron/reworded', 'electron/missing']
  assert.deepEqual(markerViolations(sources, listed).map((violation) => violation.split(' ')[0]), [
    'electron/unmarked',
    'electron/second-line',
    'electron/reworded',
    'electron/unlisted',
    'electron/mentions',
    'electron/missing',
  ])
})

test('keeps the type-only allow list pointing at real modules', () => {
  for (const current of typeImportableOnly) {
    const file = sourceExtensions.map((extension) => path.join(projectRoot, `${current}${extension}`)).find((candidate) => fs.existsSync(candidate))
    assert.ok(file, `${current} is on the renderer type-only allow list but does not exist`)
  }
})

test('rejects the imports the vite guard cannot see', () => {
  const rejected = [
    ['src/renderer-v2/App', '../../electron/system-service', false, 'electron/system-service'],
    ['src/renderer-v2/App', '../../electron/system-service', true, 'electron/system-service'],
    ['src/renderer-v2/App', '../../electron/relay-backend', false, 'electron/relay-backend'],
    ['src/renderer-v2/App', 'node:fs', false, 'node:fs'],
    ['src/renderer-v2/App', 'electron', false, 'electron'],
    ['src/renderer-v2/App', '../types', false, 'src/types'],
    ['src/renderer-v2/App', '../../canvas-v2/src/state', false, 'canvas-v2/src/state'],
  ]
  for (const [origin, specifier, typeOnly, target] of rejected) {
    assert.match(describeViolation(origin, specifier, typeOnly, target) ?? '', /imports/, `${origin} -> ${specifier} should be rejected`)
  }
  const accepted = [
    ['src/renderer-v2/App', '../../electron/relay-sites', false, 'electron/relay-sites'],
    ['src/renderer-v2/App', '../../electron/relay-backend', true, 'electron/relay-backend'],
    ['src/renderer-v2/App', './features/app/api', false, 'src/renderer-v2/features/app/api'],
    ['src/App', '../package.json', false, 'package.json'],
    ['src/components/AppFrame', '../../assets/brand/v3/symbol-micro32-standard.svg', false, 'assets/brand/v3/symbol-micro32-standard.svg'],
    ['src/App', 'react', false, 'react'],
    ['src/components/Dashboard', '../types', false, 'src/types'],
  ]
  for (const [origin, specifier, typeOnly, target] of accepted) {
    assert.equal(describeViolation(origin, specifier, typeOnly, target), null, `${origin} -> ${specifier} should be accepted`)
  }
})

test('reads a type-only import the same way the bundler does', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-renderer-boundary-'))
  const fixture = path.join(directory, 'fixture.ts')
  try {
    fs.writeFileSync(fixture, [
      "import type { A } from './a'",
      "import { type B } from './b'",
      "import { type C, D } from './c'",
      "import DefaultOnly, { type E } from './d'",
      "import * as namespace from './e'",
      "import './f'",
      "export type { G } from './g'",
      "export { type H } from './h'",
      "export { I } from './i'",
      "const later = await import('./j')",
      'export { namespace, DefaultOnly, D, I, later }',
    ].join('\n'))
    const byModule = new Map(collectImports(fixture).map((entry) => [entry.specifier, entry.typeOnly]))
    assert.deepEqual([...byModule.entries()], [
      ['./a', true],
      ['./b', true],
      ['./c', false],
      ['./d', false],
      ['./e', false],
      ['./f', false],
      ['./g', true],
      ['./h', true],
      ['./i', false],
      ['./j', false],
    ])
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
