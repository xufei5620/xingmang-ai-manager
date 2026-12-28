'use strict'

// 只报不拦。话里的「重试」不能替自己作证，必须在控件或给控件用的名字里另找一遍。
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { customerTextIn, isScannedFile } = require('./check-customer-wording.cjs')

const root = path.resolve(__dirname, '..')
const areas = ['electron', 'xingmang', 'src/renderer-v2', 'canvas-v2/src']

function isSourceFile(file) {
  // 演示、测试和同步副本都不能给实际界面的提示作证。
  return isScannedFile(file) && !/\/(?:preview|mocks|test-fixtures|scripts|ui-bridge\/core)\//.test(file)
    && !/^electron\/(?:cli-verified-versions|ipc-channel-policy)\.ts$|^xingmang\/core\/capability-matrix\.ts$/.test(file)
}

function* sourceFiles(directory) {
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = directory + '/' + entry.name
    if (entry.isDirectory() && entry.name !== 'node_modules') yield* sourceFiles(file)
    if (entry.isFile() && isSourceFile(file)) yield { file, source: fs.readFileSync(path.join(root, file), 'utf8') }
  }
}

function* projectFiles() {
  for (const directory of areas) yield* sourceFiles(directory)
}

// 只沿着值原样传给控件的方向找。判断条件、字符串拼接中的一部分都不是完整按钮名。
function ownerOf(node) {
  for (let parent = node.parent; parent; node = parent, parent = parent.parent) {
    if (ts.isConditionalExpression(parent) && parent.condition !== node) continue
    if (ts.isBinaryExpression(parent) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind)) continue
    if (ts.isParenthesizedExpression(parent) || ts.isJsxExpression(parent) || ts.isAsExpression(parent) || ts.isArrayLiteralExpression(parent)) continue
    return parent
  }
  return node
}

function controlKind(node, native) {
  let parent = ownerOf(node)
  // 主进程自己的对话框也有按钮，普通消息、日志的 label 不能算。
  const named = ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent)
  if (named && parent.name === node) return
  if (named && parent.name.getText() === 'buttons') return 'visible'
  if (native) return
  if (ts.isJsxAttribute(parent) && parent.name !== node) {
    const prop = parent.name.getText()
    const tag = parent.parent.parent.tagName.getText()
    if (prop === 'aria-label' || (prop === 'title' && /^[a-z]/.test(tag)) || (/^(?:title|label)$/.test(prop) && tag === 'IconButton')) return 'icon'
    if (/label$|^(?:title|action|confirmText|cancelText)$/i.test(prop)) return 'visible'
  }
  if (named) {
    if (/label$|^(?:button|actions?|confirmText|cancelText|create|createElsewhere)$/i.test(parent.name.getText())) return 'visible'
    if (ts.isPropertyAssignment(parent) && ts.isObjectLiteralExpression(parent.parent)) {
      const table = ownerOf(parent.parent)
      if (ts.isVariableDeclaration(table) && /(?:Labels|Names|PageText|RequestText)$/.test(table.name.getText())) return 'visible'
    }
  }
  if (ts.isReturnStatement(parent)) {
    while (!ts.isSourceFile(parent) && !ts.isFunctionDeclaration(parent)) parent = parent.parent
    if (ts.isFunctionDeclaration(parent) && /Label$/.test(parent.name?.text ?? '')) return 'visible'
  }
  while (ts.isJsxElement(parent) || ts.isJsxFragment(parent)) {
    if (ts.isJsxElement(parent)) {
      const { tagName, attributes } = parent.openingElement
      if (/^(?:a|label|option|summary|h[1-6])$|(?:Button|Link|Tab|MenuItem|MenuRow|Switch|Entry|Toggle)$/i.test(tagName.getText())
        || attributes.properties.some((attr) => ts.isJsxAttribute(attr) && attr.name.getText() === 'onClick')) return 'visible'
    }
    parent = parent.parent
  }
}

function collectControls(file, source, labels, native) {
  if (native && !source.includes('buttons')) return
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  // 同一文件内的静态值（包括条件的各分支），用于 buttons: [copyLabel] 和按钮模板。
  const values = new Map()
  function visit(node) {
    if (ts.isStringLiteralLike(node)) {
      const owner = ownerOf(node)
      if (ts.isVariableDeclaration(owner) && ts.isIdentifier(owner.name)) {
        const name = owner.name.text
        if (!values.has(name)) values.set(name, new Set())
        values.get(name).add(node.text)
      }
    }
    if (ts.isIdentifier(node) && values.has(node.text)) {
      const kind = controlKind(node, native)
      if (kind) for (const text of values.get(node.text)) labels[kind].add(text)
    }
    if (ts.isTemplateExpression(node) && node.templateSpans.length === 1 && controlKind(node, native) === 'visible') {
      const part = node.templateSpans[0]
      for (const text of values.get(part.expression.getText()) ?? []) labels.visible.add(node.head.text + text + part.literal.text)
    }
    if (ts.isJsxText(node) || ts.isStringLiteralLike(node)) {
      const text = node.text.trim().replace(/\s+/g, ' ')
      if (text && !text.includes('「')) {
        const kind = controlKind(node, native)
        if (kind) labels[kind].add(text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
}

// 系统弹窗、其他应用和文件名不由星芒绘制。按单个名字和上下文判断，不能跳过整句里别的按钮。
function elsewhere(file, text, before, name, after) {
  if (/^(?:和「[^」]+」)?(?:文件|节点|卡片|的工具|一章)/.test(after) || /(?:标记为|其他文件夹（如)$/.test(before)) return true
  if (name === '文档' && /作品|项目|文件夹/.test(text)) return true
  if (name === '文档保护' && /安全软件/.test(text)) return true
  if (name.startsWith('系统设置 › ') || /^(?:系统设置|设置) → /.test(name)) return true
  if (/^(?:是|否)$/.test(name) && /授权窗口|是否允许|设备进行更改|安装工具/.test(text)) return true
  if (/^(?:始终允许|拒绝)$/.test(name) && /钥匙串|开机密码/.test(text)) return true
  if (/(?:系统设置|在商店|前往商店)[^，。；]{0,16}$/.test(before)) return true
  if (/^(?:以管理员身份运行|受控文件夹访问|隔离区|恢复区|应用程序)$/.test(name)) return true
  if (/^(?:终端|文稿|星芒AI管理工具|App 管理|已安装的应用|新的应用将保存到)$/.test(name)
    && /Mac|访达|系统|Windows|Homebrew|文件夹|命令|Git|Xcode/.test(text)) return true
  if (/^(?:开发者后台|添加应用能力|权限管理|以应用的身份发消息|凭证与基础信息|事件与回调|使用长连接接收事件|接收消息|版本管理与发布)$/.test(name)
    && /phone|feishu|remote/i.test(file)) return true
  if (/diagnostics-dns-check\.ts$/.test(file) && /^(?:DNS 服务器分配|IP 设置|手动|编辑|详细信息|DNS|好)$/.test(name)) return true
  if (/diagnostics-network-checks\.ts$/.test(file) && /时间|日期/.test(name)) return true
  if (/update-disk-cleanup\.ts$/.test(file) && /^(?:临时文件|回收站|删除文件|桌面|文件)$/.test(name)) return true
  if (/tutorials\.ts$/.test(file) && /^(?:工作|Codex|Restore code( and conversation)?)$/.test(name)) return true
  return /历史账号官网|在 Codex 里点过|将模式切换为/.test(before)
    || (file === 'electron/invoice-portal-window.ts' && name === '下载发票')
    || (text.includes('Xcode') && name === '同意')
}

function references(file, text) {
  const result = []
  for (const match of text.matchAll(/「([^「」]+)」(?=(?:（([^（）「」]+)）)?)/g)) {
    const before = text.slice(0, match.index).trimEnd()
    const after = text.slice(match.index + match[0].length).trimStart()
    const icon = /^[…⋯]$/.test(match[1]) && match[2]
    const name = (icon || match[1]).trim()
    // customerTextIn 把运行时才知道的值写成 …，不能把文件名当作省略号按钮。
    if (/^[…⋯]$|….+|v…$/.test(name) || elsewhere(file, text, before, name, after)) continue
    if (/(?:点(?:击)?|按(?:下)?|选择|勾选|打开|关闭|关掉|开启|启用|停用|进入|前往|切换到|找到|改为|选为|通过|展开)[^，。！？；「」]{0,12}$/.test(before)
      || /^(?:按钮|开关|入口|菜单项|选项|标签页|中|里|改为|选为|开着|已开启|已关闭)/.test(after)
      || (result.length && /」(?:或|和|、|再|中的|的|→)?$/.test(before))) {
      result.push({ name, icon: Boolean(icon) })
    }
  }
  return result
}

// ui-page-names 按界面分开给出的话，只能在对应的那一套控件里找。
function interfaceLines(file, source) {
  const byLine = new Map()
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  function visit(node) {
    const variant = ts.isPropertyAssignment(node) ? node.name.text : undefined
    if (variant === 'classic' || variant === '1.0') {
      const first = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1
      const last = tree.getLineAndCharacterOfPosition(node.end).line + 1
      for (let i = first; i <= last; i++) byLine.set(i, variant)
    } else ts.forEachChild(node, visit)
  }
  visit(tree)
  return byLine
}

function checkButtonNames(files = projectFiles()) {
  const labels = {
    '1.0': { visible: new Set(), icon: new Set() },
    classic: { visible: new Set(), icon: new Set() },
    native: { visible: new Set(), icon: new Set() },
  }
  const mentions = []
  for (const { file, source } of files) {
    if (!isSourceFile(file)) continue
    const ui = file.startsWith('xingmang/') ? '1.0' : file.startsWith('electron/') ? null : 'classic'
    collectControls(file, source, labels[ui ?? 'native'], !ui)
    if (!source.includes('「')) continue
    const byLine = file === 'electron/ui-page-names.ts' ? interfaceLines(file, source) : null
    for (const { text, line } of customerTextIn(source, file)) {
      for (const ref of references(file, text)) mentions.push({ file, line, text, ui: byLine?.get(line) ?? ui, ...ref })
    }
  }
  const hits = []
  for (const mention of mentions) {
    const { name, icon, ui } = mention
    // 共用的主进程文案在两套界面里查。这里只核对名字，无法证明当时所在的页面和状态能点到。
    const targets = ui ? [labels[ui], labels.native] : Object.values(labels)
    const leaf = name.split(' › ').at(-1)
    if (targets.some((target) => target[icon ? 'icon' : 'visible'].has(leaf))) continue
    hits.push({ ...mention, iconOnly: !icon && targets.some((target) => target.icon.has(leaf)) })
  }
  return { checked: mentions.length, hits }
}

function formatText({ checked, hits }) {
  return [
    '提示中的按钮、开关和入口共核对 ' + checked + ' 处，待核对 ' + hits.length + ' 处（只报不拦）',
    ...hits.map(({ file, line, name, text, iconOnly, icon }) => {
      const reason = iconOnly ? '仅图标提示' : icon ? '未找到图标提示' : '未找到同名控件'
      return `${file}:${line}  ${reason}「${name}」  ${text}`
    }),
  ].join('\n')
}

if (require.main === module) console.log(formatText(checkButtonNames()))

module.exports = { checkButtonNames, formatText }
