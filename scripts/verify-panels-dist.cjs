const fs = require('node:fs')
const path = require('node:path')
const asarModule = require('@electron/asar')

const PANELS_DIST_DIR = 'dist-panels'
const FORBIDDEN_PATH_PATTERN = /(?:^|\/)(?:preview|fixtures|testing|mockup|scenarios)(?:\/|$)|compare-with-mockup|\.map$/i
const SCANNED_TEXT_EXTENSIONS = new Set(['.html', '.js', '.mjs', '.css'])

const FORBIDDEN_TEXT_PATTERNS = [
  { label: '预览桥对象 xingmangPreview', re: /\bxingmangPreview\b/ },
  { label: '预览窗口 IPC preview:minimize', re: /preview:minimize/ },
  { label: '预览窗口 IPC preview:toggle-maximize', re: /preview:toggle-maximize/ },
  { label: '预览窗口 IPC preview:close', re: /preview:close/ },
  { label: '预览环境变量 XINGMANG_PREVIEW_QUERY', re: /XINGMANG_PREVIEW_QUERY/ },
  { label: '界面稿比对状态 mockup-states', re: /mockup-states/ },
  { label: '界面稿比对脚本 compare-with-mockup', re: /compare-with-mockup/ },
  // “制作一个陶艺课预约网页…”是首页快捷开始里真会给客户看的那句话，不算示例数据。
  { label: '预览示例数据标记（陶艺课预约）', re: /陶艺课预约(?!网页)/ },
  { label: '预览示例账号（alex@example.com）', re: /alex@example\.com/ },
  { label: '预览示例数据标记（小店官网）', re: /小店官网/ },
  { label: '预览示例数据标记（每日销售报表）', re: /每日销售报表/ },
  { label: '旧主窗口 IPC 桥 window.xingmang', re: /\bwindow\.xingmang\b(?!Ui)/ },
  { label: '旧平台 IPC 桥 window.xingmangPlatform', re: /\bwindow\.xingmangPlatform\b/ },
  { label: 'v2 标记 renderer-v2.flag', re: /renderer-v2\.flag/ },
  { label: '预览本地服务端口 5183', re: /https?:\/\/(?:127\.0\.0\.1|localhost):5183/ },
  { label: '外部字体/图片 CSS URL', re: /url\(\s*['"]?(?:https?:)?\/\//i },
]

function toPosix(value) {
  return value.replaceAll('\\', '/')
}

function collectDirectoryEntries(directory) {
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
    throw new Error(`找不到 1.0 界面构建目录：${directory}`)
  }
  const entries = []
  function walk(currentDirectory, prefix) {
    for (const entry of fs.readdirSync(currentDirectory, { withFileTypes: true })) {
      const fullPath = path.join(currentDirectory, entry.name)
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) {
        throw new Error(`1.0 界面构建目录不得包含符号链接：${relPath}`)
      }
      if (entry.isDirectory()) {
        walk(fullPath, relPath)
      } else if (entry.isFile()) {
        entries.push({ relativePath: relPath, buffer: fs.readFileSync(fullPath) })
      }
    }
  }
  walk(directory, '')
  return entries
}

function listEntryScripts(entries, page) {
  const html = entries.find((entry) => toPosix(entry.relativePath) === page)?.buffer.toString('utf8') ?? ''
  return [...html.matchAll(/(?:src|href)="\.\/([^"]+\.m?js)"/g)].map((match) => match[1])
}

function verifyPanelsDistEntries(entries, sourceLabel = PANELS_DIST_DIR) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`${sourceLabel} 为空，请先执行 npm run panels:build`)
  }
  const paths = new Set()
  let hasJs = false
  let hasCss = false
  let totalBytes = 0

  for (const entry of entries) {
    const rel = toPosix(entry.relativePath)
    if (FORBIDDEN_PATH_PATTERN.test(rel)) {
      throw new Error(`${sourceLabel} 包含禁止打包的开发/预览/调试文件：${rel}`)
    }
    if (!entry.buffer || entry.buffer.byteLength === 0) {
      throw new Error(`${sourceLabel} 包含空文件：${rel}`)
    }
    paths.add(rel)
    totalBytes += entry.buffer.byteLength
    const extension = path.extname(rel).toLowerCase()
    if (extension === '.js' || extension === '.mjs') hasJs = true
    if (extension === '.css') hasCss = true

    if (SCANNED_TEXT_EXTENSIONS.has(extension)) {
      const text = entry.buffer.toString('utf8')
      for (const rule of FORBIDDEN_TEXT_PATTERNS) {
        if (rule.re.test(text)) {
          throw new Error(`${sourceLabel}/${rel} 包含禁止内容（${rule.label}）`)
        }
      }
    }
  }

  // crash.html 是主界面坏了才换上的，少了平时看不出来。
  for (const entry of ['index.html', 'crash.html']) {
    if (!paths.has(entry)) throw new Error(`${sourceLabel} 缺少入口文件 ${entry}`)
  }
  const shared = listEntryScripts(entries, 'crash.html').filter((script) => listEntryScripts(entries, 'index.html').includes(script))
  if (shared.length > 0) throw new Error(`${sourceLabel} 的 crash.html 和 index.html 不能共用脚本：${shared.join('、')}`)
  if (!hasJs || !hasCss) {
    throw new Error(`${sourceLabel} 缺少构建后的脚本或样式资源`)
  }
  return { fileCount: entries.length, totalBytes }
}

function verifyPanelsDistDirectory(directory) {
  const resolved = path.resolve(directory)
  return verifyPanelsDistEntries(collectDirectoryEntries(resolved), resolved)
}

function archiveEntry(relativePath) {
  return relativePath.split('/').join(path.sep)
}

function collectPackagedPanelsEntries(asarPath, asar = asarModule) {
  let rootStat = null
  try {
    rootStat = asar.statFile(asarPath, archiveEntry(PANELS_DIST_DIR))
  } catch {
    return null
  }
  if (!rootStat || !rootStat.files || typeof rootStat.files !== 'object') {
    throw new Error('打包产物里的 dist-panels 必须是目录')
  }
  const entries = []
  function walk(node, relPrefix) {
    for (const [name, child] of Object.entries(node.files)) {
      const rel = relPrefix ? `${relPrefix}/${name}` : name
      if (child && typeof child === 'object' && child.files && typeof child.files === 'object') {
        walk(child, rel)
      } else {
        entries.push({
          relativePath: rel,
          buffer: asar.extractFile(asarPath, archiveEntry(`${PANELS_DIST_DIR}/${rel}`)),
        })
      }
    }
  }
  walk(rootStat, '')
  return entries
}

function inspectPackagedPanelsDist(asarPath, asar = asarModule) {
  const packageJsonRaw = asar.extractFile(asarPath, 'package.json').toString('utf8')
  const packageMetadata = JSON.parse(packageJsonRaw)
  const isNextUi = packageMetadata?.xingmangUi === '1.0'
  const packagedEntries = collectPackagedPanelsEntries(asarPath, asar)

  if (!isNextUi) {
    if (packagedEntries !== null) {
      throw new Error('默认经典安装包禁止打入 dist-panels/（仅设 XINGMANG_UI=1.0 时才包含）')
    }
    return { enabled: false, fileCount: 0, totalBytes: 0 }
  }

  if (!packagedEntries) {
    throw new Error('XINGMANG_UI=1.0 安装包缺少 dist-panels/ 目录')
  }
  const summary = verifyPanelsDistEntries(packagedEntries, `app.asar/${PANELS_DIST_DIR}`)
  return { enabled: true, ...summary }
}

if (require.main === module) {
  try {
    const target = process.argv[2] || PANELS_DIST_DIR
    const summary = verifyPanelsDistDirectory(target)
    console.log(`1.0 界面产物校验通过：${summary.fileCount} 个文件（${summary.totalBytes} 字节），不含预览、示例或调试脚本`)
  } catch (error) {
    console.error(`1.0 界面产物校验失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

module.exports = {
  FORBIDDEN_TEXT_PATTERNS,
  PANELS_DIST_DIR,
  inspectPackagedPanelsDist,
  verifyPanelsDistDirectory,
  verifyPanelsDistEntries,
}
