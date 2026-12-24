// XINGMANG-HOOK: M0-12a isolated pure-UI canvas build target
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
export const icRoot = path.resolve(scriptDir, '..')
const cliDir = path.join(icRoot, 'apps', 'cli')
export const fixedOutDir = path.join(icRoot, 'dist-xm-ui')

const requireFromScript = createRequire(import.meta.url)

function loadTypeScript() {
  return requireFromScript('typescript')
}

export function parseBuildXmArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new Error('build:xm 参数列表非法')
  }
  if (argv.length > 0) {
    throw new Error(
      `build:xm 不接受任何命令行参数（输出目录固定为 dist-xm-ui），收到: ${argv.join(' ')}`,
    )
  }
  return { outDir: fixedOutDir }
}

function collectFiles(rootDir) {
  const files = []
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(abs)
      } else if (entry.isFile()) {
        files.push(abs)
      }
    }
  }
  walk(rootDir)
  files.sort()
  return files
}

const JS_ARTIFACT_RE = /\.(?:[cm]?jsx?|tsx?)$/i
const HTML_ARTIFACT_RE = /\.x?html?$/i
const SVG_ARTIFACT_RE = /\.svg$/i
const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.wasm',
  '.mp3',
  '.mp4',
  '.webm',
])

const GLOBAL_OBJECT_NAMES = new Set(['globalThis', 'window', 'self', 'global'])
const VM_METHOD_NAMES = new Set(['runInContext', 'runInNewContext', 'runInThisContext', 'runInScript'])
const SCRIPT_METHOD_NAMES = new Set(['runScript'])

const LITERAL_FORBIDDEN_RULES = [
  {
    name: 'dynamic-model-script-path',
    re: /packages\/model-runtime\/src\/script|@infinite-canvas\/model-runtime\/(?:src\/)?script/,
  },
  { name: 'express-server-package', re: /@infinite-canvas\/server/ },
  { name: 'web-shell-app', re: /@infinite-canvas\/web/ },
  { name: 'forbidden-heic-to', re: /(?:^|[^a-zA-Z0-9_])heic-to(?:$|[^a-zA-Z0-9_])/i },
  { name: 'local-api-channels', re: /\/api\/channels(?:[/"'?#]|$)/ },
  { name: 'local-api-network', re: /\/api\/network(?:[/"'?#]|$)/ },
  { name: 'local-api-plugins', re: /\/api\/plugins(?:[/"'?#]|$)/ },
  { name: 'local-http-adapter-path', re: /services\/(?:channels\/http|network\/local|plugins\/http)/ },
]

export const CHECKED_SECURITY_RULES = [
  'js-parse-diagnostics-missing',
  'js-parse-error',
  'dynamic-model-script-path',
  'model-runtime-runScript',
  'dynamic-new-Function',
  'dynamic-Function-call',
  'dynamic-eval',
  'node-vm',
  'static-import',
  'dynamic-import',
  'express-server-package',
  'web-shell-app',
  'forbidden-heic-to',
  'local-api-channels',
  'local-api-network',
  'local-api-plugins',
  'local-http-adapter-path',
  'svg-inline-script',
  'svg-event-handler',
  'svg-javascript-uri',
  'html-unsafe-script-src',
  'html-unsafe-importmap',
]

const NON_JS_TEXT_RULES = [
  ...LITERAL_FORBIDDEN_RULES,
  { name: 'dynamic-new-Function', re: /\bnew\s+Function\s*\(/ },
  { name: 'dynamic-Function-call', re: /(?:^|[^\w$.])(?:globalThis|window|self|global)?\.?Function\s*\(/ },
  { name: 'dynamic-eval', re: /(?:^|[^\w$.])eval\s*\(/ },
  {
    name: 'node-vm',
    re: /\bnode:vm\b|\bvm\.runIn(?:New|This)?Context\s*\(|\brunIn(?:New|This)?Context\s*\(|\brunInScript\s*\(/,
  },
  { name: 'model-runtime-runScript', re: /\brunScript\s*\(/ },
  { name: 'dynamic-import', re: /\bimport\s*\(/ },
]

function isNodeVmSpecifier(specifier) {
  return (
    specifier === 'vm' ||
    specifier === 'node:vm' ||
    specifier.startsWith('vm/') ||
    specifier.startsWith('node:vm/')
  )
}

function unwrapExpression(ts, expr) {
  let current = expr
  while (current) {
    if (ts.isParenthesizedExpression(current)) {
      current = current.expression
      continue
    }
    if (
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression
      continue
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      current = current.right
      continue
    }
    break
  }
  return current
}

function getStaticPropertyName(ts, expr) {
  if (!expr) return null
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text
  }
  return null
}

function isGlobalIdentifierOrMember(ts, expr, targetName) {
  const unwrapped = unwrapExpression(ts, expr)
  if (!unwrapped) return false
  if (ts.isIdentifier(unwrapped) && unwrapped.text === targetName) {
    return true
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const obj = unwrapExpression(ts, unwrapped.expression)
    return (
      unwrapped.name.text === targetName &&
      ts.isIdentifier(obj) &&
      GLOBAL_OBJECT_NAMES.has(obj.text)
    )
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    const obj = unwrapExpression(ts, unwrapped.expression)
    const propName = getStaticPropertyName(ts, unwrapExpression(ts, unwrapped.argumentExpression))
    return propName === targetName && ts.isIdentifier(obj) && GLOBAL_OBJECT_NAMES.has(obj.text)
  }
  return false
}

function isCalleeTargeting(ts, callee, targetName) {
  if (isGlobalIdentifierOrMember(ts, callee, targetName)) {
    return true
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    (callee.name.text === 'call' || callee.name.text === 'apply' || callee.name.text === 'bind')
  ) {
    return isGlobalIdentifierOrMember(ts, callee.expression, targetName)
  }
  if (ts.isElementAccessExpression(callee)) {
    const method = getStaticPropertyName(ts, unwrapExpression(ts, callee.argumentExpression))
    if (method === 'call' || method === 'apply' || method === 'bind') {
      return isGlobalIdentifierOrMember(ts, callee.expression, targetName)
    }
  }
  return false
}

function getMemberName(ts, expr) {
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text
  }
  if (ts.isElementAccessExpression(expr)) {
    return getStaticPropertyName(ts, unwrapExpression(ts, expr.argumentExpression))
  }
  return null
}

function validateLocalModuleSpecifier(specifier, normalizedRelPath, knownOutputRelFiles, kind = '动态 import') {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    return `仅允许相对路径静态字面量，禁止 ${kind}("${specifier}")`
  }
  if (/[\\:?#\0\r\n]/.test(specifier)) {
    return `${kind}("${specifier}") 含非法协议、反斜杠或查询/锚点字符`
  }
  const baseDir = path.posix.dirname(normalizedRelPath)
  const resolved = path.posix.normalize(path.posix.join(baseDir === '.' ? '' : baseDir, specifier))
  if (!resolved || resolved === '.' || resolved.startsWith('..') || resolved.startsWith('/')) {
    return `${kind}("${specifier}") 越界逃逸构建目录 (${resolved})`
  }
  if (knownOutputRelFiles && !knownOutputRelFiles.has(resolved)) {
    return `${kind}("${specifier}") 目标不存在于构建产物中 (${resolved})`
  }
  return null
}

export function scanJsAst(sourceText, relPath, knownOutputRelFiles = null, options = {}) {
  const ts = loadTypeScript()
  const createSourceFile = typeof options?.createSourceFile === 'function' ? options.createSourceFile : ts.createSourceFile
  const normalizedRel = relPath.replaceAll('\\', '/')
  const ext = path.posix.extname(normalizedRel).toLowerCase()
  let scriptKind = ts.ScriptKind.JS
  if (ext === '.jsx') scriptKind = ts.ScriptKind.JSX
  else if (ext === '.tsx') scriptKind = ts.ScriptKind.TSX
  else if (ext === '.ts' || ext === '.mts' || ext === '.cts') scriptKind = ts.ScriptKind.TS

  const sf = createSourceFile(normalizedRel, sourceText, ts.ScriptTarget.Latest, true, scriptKind)
  const violations = []

  if (!sf || !Array.isArray(sf.parseDiagnostics)) {
    violations.push(`${normalizedRel}:1:1: 命中禁止模式 js-parse-diagnostics-missing (缺少 TS 语法解析诊断结果)`)
    return violations
  }

  const report = (rule, node, detail = '') => {
    const pos = node ? sf.getLineAndCharacterOfPosition(node.getStart(sf)) : { line: 0, character: 0 }
    const suffix = detail ? ` (${detail})` : ''
    violations.push(`${normalizedRel}:${pos.line + 1}:${pos.character + 1}: 命中禁止模式 ${rule}${suffix}`)
  }

  if (sf.parseDiagnostics.length > 0) {
    const diag = sf.parseDiagnostics[0]
    const pos = sf.getLineAndCharacterOfPosition(diag.start ?? 0)
    const msg = ts.flattenDiagnosticMessageText(diag.messageText, ' ')
    violations.push(`${normalizedRel}:${pos.line + 1}:${pos.character + 1}: 命中禁止模式 js-parse-error (${msg})`)
    return violations
  }

  function visit(node) {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      for (const rule of LITERAL_FORBIDDEN_RULES) {
        if (rule.re.test(node.text)) {
          report(rule.name, node)
        }
      }
    }

    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const modText = getStaticPropertyName(ts, node.moduleSpecifier)
      if (!modText) {
        report('static-import', node, '模块路径必须是静态字符串字面量')
      } else if (isNodeVmSpecifier(modText)) {
        report('node-vm', node, modText)
      } else {
        const invalidReason = validateLocalModuleSpecifier(modText, normalizedRel, knownOutputRelFiles, '静态导入/导出')
        if (invalidReason) {
          report('static-import', node, invalidReason)
        }
      }
    }

    if (ts.isNewExpression(node)) {
      const callee = unwrapExpression(ts, node.expression)
      if (isGlobalIdentifierOrMember(ts, callee, 'Function')) {
        report('dynamic-new-Function', node)
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'Script' &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'vm'
      ) {
        report('node-vm', node, 'vm.Script')
      }
    }

    if (ts.isTaggedTemplateExpression(node)) {
      const tag = unwrapExpression(ts, node.tag)
      if (isCalleeTargeting(ts, tag, 'eval')) {
        report('dynamic-eval', node)
      } else if (isCalleeTargeting(ts, tag, 'Function')) {
        report('dynamic-Function-call', node)
      } else {
        const tagMember = getMemberName(ts, tag)
        if ((ts.isIdentifier(tag) && SCRIPT_METHOD_NAMES.has(tag.text)) || (tagMember && SCRIPT_METHOD_NAMES.has(tagMember))) {
          report('model-runtime-runScript', node)
        }
        if ((ts.isIdentifier(tag) && VM_METHOD_NAMES.has(tag.text)) || (tagMember && VM_METHOD_NAMES.has(tagMember))) {
          report('node-vm', node, tagMember || tag.text)
        }
      }
    }

    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (node.arguments.length < 1 || node.arguments.length > 2) {
          report('dynamic-import', node, '参数数量非法')
        } else {
          const arg0 = unwrapExpression(ts, node.arguments[0])
          if (!ts.isStringLiteral(arg0) && !ts.isNoSubstitutionTemplateLiteral(arg0)) {
            report('dynamic-import', node, '参数必须是静态字符串字面量')
          } else {
            const invalidReason = validateLocalModuleSpecifier(arg0.text, normalizedRel, knownOutputRelFiles, '动态 import')
            if (invalidReason) {
              report('dynamic-import', node, invalidReason)
            }
          }
        }
      } else {
        const callee = unwrapExpression(ts, node.expression)
        if (isCalleeTargeting(ts, callee, 'eval')) {
          report('dynamic-eval', node)
        } else if (isCalleeTargeting(ts, callee, 'Function')) {
          report('dynamic-Function-call', node)
        } else if (
          ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          callee.expression.text === 'Reflect' &&
          callee.name.text === 'construct' &&
          node.arguments.length >= 1 &&
          isGlobalIdentifierOrMember(ts, node.arguments[0], 'Function')
        ) {
          report('dynamic-new-Function', node, 'Reflect.construct(Function)')
        }

        const calleeMember = getMemberName(ts, callee)
        if ((ts.isIdentifier(callee) && SCRIPT_METHOD_NAMES.has(callee.text)) || (calleeMember && SCRIPT_METHOD_NAMES.has(calleeMember))) {
          report('model-runtime-runScript', node)
        }
        if ((ts.isIdentifier(callee) && VM_METHOD_NAMES.has(callee.text)) || (calleeMember && VM_METHOD_NAMES.has(calleeMember))) {
          report('node-vm', node, calleeMember || callee.text)
        }
        if (
          ((ts.isIdentifier(callee) && callee.text === 'require') ||
            (ts.isPropertyAccessExpression(callee) && callee.name.text === 'getBuiltinModule')) &&
          node.arguments.length >= 1
        ) {
          const argText = getStaticPropertyName(ts, unwrapExpression(ts, node.arguments[0]))
          if (argText && isNodeVmSpecifier(argText)) {
            report('node-vm', node, argText)
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

function resolveLocalAssetRef(ref, htmlRelPath, knownOutputRelFiles) {
  const trimmed = ref.trim()
  if (!trimmed || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//')) {
    return `外部或协议引用: ${trimmed}`
  }
  const withoutHash = trimmed.split('#')[0].split('?')[0]
  if (withoutHash.includes('\\') || withoutHash.includes('\0')) {
    return `非法反斜杠或空字节路径: ${trimmed}`
  }
  let resolved
  if (withoutHash.startsWith('/')) {
    resolved = path.posix.normalize(withoutHash.replace(/^\/+/, ''))
  } else {
    const baseDir = path.posix.dirname(htmlRelPath)
    resolved = path.posix.normalize(path.posix.join(baseDir === '.' ? '' : baseDir, withoutHash))
  }
  if (!resolved || resolved === '.' || resolved.startsWith('..') || resolved.startsWith('/')) {
    return `越界引用: ${trimmed}`
  }
  if (knownOutputRelFiles && !knownOutputRelFiles.has(resolved)) {
    return `引用目标不存在: ${resolved}`
  }
  return null
}

function scanNonJsTextRules(relPath, text, violations) {
  for (const rule of NON_JS_TEXT_RULES) {
    if (rule.re.test(text)) {
      violations.push(`${relPath}: 命中禁止模式 ${rule.name}`)
    }
  }
}

export function scanNonJsArtifact(relPath, contentBuffer, knownOutputRelFiles = null, options = {}) {
  const normalizedRel = relPath.replaceAll('\\', '/')
  const ext = path.posix.extname(normalizedRel).toLowerCase()
  const violations = []

  if (BINARY_EXTENSIONS.has(ext) && contentBuffer.includes(0)) {
    return violations
  }

  const text = contentBuffer.toString('utf8')

  if (SVG_ARTIFACT_RE.test(normalizedRel)) {
    if (/<script\b/i.test(text)) {
      violations.push(`${normalizedRel}: 命中禁止模式 svg-inline-script`)
    }
    if (/\bon[a-z]+\s*=/i.test(text)) {
      violations.push(`${normalizedRel}: 命中禁止模式 svg-event-handler`)
    }
    if (/javascript\s*:/i.test(text)) {
      violations.push(`${normalizedRel}: 命中禁止模式 svg-javascript-uri`)
    }
    scanNonJsTextRules(normalizedRel, text, violations)
    return violations
  }

  if (HTML_ARTIFACT_RE.test(normalizedRel)) {
    let inlineIndex = 0
    const scriptBlockRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi
    const strippedHtml = text.replace(scriptBlockRe, (_full, attrs = '', body = '') => {
      const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)
      if (srcMatch) {
        const srcVal = srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? ''
        const invalidSrc = resolveLocalAssetRef(srcVal, normalizedRel, knownOutputRelFiles)
        if (invalidSrc) {
          violations.push(`${normalizedRel}: 命中禁止模式 html-unsafe-script-src (${invalidSrc})`)
        }
      }
      const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)
      const scriptType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? '').trim().toLowerCase()
      const mimeType = scriptType.split(';')[0].trim()
      const trimmedBody = body.trim()
      if (mimeType === 'importmap' && trimmedBody) {
        try {
          const parsed = JSON.parse(trimmedBody)
          const mapTargets = Object.values(parsed?.imports ?? {})
          for (const target of mapTargets) {
            if (typeof target !== 'string' || resolveLocalAssetRef(target, normalizedRel, knownOutputRelFiles)) {
              violations.push(`${normalizedRel}: 命中禁止模式 html-unsafe-importmap`)
            }
          }
        } catch {
          violations.push(`${normalizedRel}: 命中禁止模式 html-unsafe-importmap (invalid JSON)`)
        }
        scanNonJsTextRules(normalizedRel, trimmedBody, violations)
      } else if (
        trimmedBody &&
        (!mimeType ||
          mimeType === 'module' ||
          mimeType === 'text/javascript' ||
          mimeType === 'application/javascript' ||
          mimeType === 'text/ecmascript' ||
          mimeType === 'application/ecmascript' ||
          mimeType === 'text/babel')
      ) {
        inlineIndex += 1
        const jsViolations = scanJsAst(
          trimmedBody,
          `${normalizedRel}.inline-script-${inlineIndex}.js`,
          knownOutputRelFiles,
          options,
        )
        violations.push(...jsViolations)
      } else if (trimmedBody) {
        scanNonJsTextRules(normalizedRel, trimmedBody, violations)
      }
      return '<script></script>'
    })

    scanNonJsTextRules(normalizedRel, strippedHtml, violations)
    return violations
  }

  scanNonJsTextRules(normalizedRel, text, violations)
  return violations
}

export function scanBuildOutputDir(rootDir, scanOptions = {}) {
  const indexHtml = path.join(rootDir, 'index.html')
  if (!fs.existsSync(indexHtml)) {
    throw new Error('build:xm 未能生成预期的 index.html')
  }

  const allFiles = collectFiles(rootDir)
  const jsFiles = allFiles.filter((file) => JS_ARTIFACT_RE.test(file))
  if (jsFiles.length === 0) {
    throw new Error('build:xm 未生成任何 JS 渲染资产')
  }

  const entries = []
  const fileRecords = []
  const knownOutputRelFiles = new Set()

  for (const abs of allFiles) {
    const rel = path.relative(rootDir, abs).replaceAll('\\', '/')
    knownOutputRelFiles.add(rel)
    const bytes = fs.readFileSync(abs)
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
    entries.push({ path: rel, bytes: bytes.byteLength, sha256 })
    fileRecords.push({ abs, rel, bytes })
  }

  const violations = []
  for (const record of fileRecords) {
    if (JS_ARTIFACT_RE.test(record.abs)) {
      violations.push(...scanJsAst(record.bytes.toString('utf8'), record.rel, knownOutputRelFiles, scanOptions))
    } else {
      violations.push(...scanNonJsArtifact(record.rel, record.bytes, knownOutputRelFiles, scanOptions))
    }
  }

  if (violations.length > 0) {
    throw new Error(`build:xm 产物安全门禁拦截:\n${violations.join('\n')}`)
  }

  return entries
}

export function publishValidatedOutput({ outDir = fixedOutDir, parentDir = icRoot, buildToDir, scanOptions = {} }) {
  const stagingDir = fs.mkdtempSync(path.join(parentDir, '.dist-xm-ui.staging-'))
  try {
    buildToDir(stagingDir)
    const entries = scanBuildOutputDir(stagingDir, scanOptions)
    const manifest = {
      schemaVersion: 1,
      target: 'xingmang-canvas-pure-ui',
      sourceEntry: 'scripts/xm-ui.vite.config.ts (wrapping apps/cli/ui/vite.config.ts)',
      forbiddenPatternsChecked: CHECKED_SECURITY_RULES,
      files: entries,
    }
    fs.writeFileSync(
      path.join(stagingDir, 'xm-ui-manifest.json'),
      JSON.stringify(manifest, null, 2) + '\n',
      'utf8',
    )
    fs.rmSync(outDir, { recursive: true, force: true })
    fs.renameSync(stagingDir, outDir)
    return entries
  } catch (error) {
    fs.rmSync(outDir, { recursive: true, force: true })
    throw error
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true })
  }
}

export function runBuildXmUi(argv = process.argv.slice(2)) {
  const { outDir } = parseBuildXmArgs(argv)
  const viteBin = path.join(cliDir, 'node_modules', 'vite', 'bin', 'vite.js')
  const uiConfig = path.join(scriptDir, 'xm-ui.vite.config.ts')

  if (!fs.existsSync(viteBin)) {
    throw new Error(`未找到 Vite 构建入口，请先在该工作区内执行冻结安装: ${viteBin}`)
  }

  const entries = publishValidatedOutput({
    outDir,
    parentDir: icRoot,
    buildToDir: (stagingDir) => {
      execFileSync(
        process.execPath,
        [viteBin, 'build', '--config', uiConfig, '--outDir', stagingDir, '--emptyOutDir'],
        { cwd: cliDir, stdio: 'inherit' },
      )
    },
  })

  console.log(`[build:xm] ok: ${entries.length} files written to ${path.relative(icRoot, outDir) || '.'}`)
  return entries
}

function isDirectCliRun() {
  const entryArg = process.argv[1]
  if (!entryArg) return false
  try {
    return pathToFileURL(fs.realpathSync(entryArg)).href === pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href
  } catch {
    return pathToFileURL(path.resolve(entryArg)).href === import.meta.url
  }
}

if (isDirectCliRun()) {
  runBuildXmUi()
}
