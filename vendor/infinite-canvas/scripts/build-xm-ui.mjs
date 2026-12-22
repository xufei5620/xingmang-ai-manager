// XINGMANG-HOOK: M0-12a isolated pure-UI canvas build target
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const icRoot = path.resolve(scriptDir, '..')
const cliDir = path.join(icRoot, 'apps', 'cli')

function resolveOutDir(argv) {
  const idx = argv.indexOf('--outDir')
  if (idx !== -1 && argv[idx + 1]) {
    return path.resolve(icRoot, argv[idx + 1])
  }
  return path.join(icRoot, 'dist-xm-ui')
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

// 严格禁止任何动态脚本执行器、CLI Express 服务或云端 web 壳残留在星芒纯渲染 UI 产物中（M0-01 / M0-02 / M0-05 I15）
const FORBIDDEN_PATTERNS = [
  { name: 'dynamic-model-script-path', re: /packages\/model-runtime\/src\/script/ },
  { name: 'dynamic-new-Function', re: /\bnew\s+Function\s*\(/ },
  { name: 'model-runtime-runScript', re: /\brunScript\s*\(/ },
  { name: 'express-server-package', re: /@infinite-canvas\/server/ },
  { name: 'web-shell-app', re: /@infinite-canvas\/web/ },
  { name: 'forbidden-heic-to', re: /\bheic-to\b/i },
]

function main() {
  const outDir = resolveOutDir(process.argv.slice(2))
  const viteBin = path.join(cliDir, 'node_modules', 'vite', 'bin', 'vite.js')
  const uiConfig = path.join(scriptDir, 'xm-ui.vite.config.ts')

  if (!fs.existsSync(viteBin)) {
    throw new Error(`未找到 Vite 构建入口，请先在该工作区内执行冻结安装: ${viteBin}`)
  }

  fs.rmSync(outDir, { recursive: true, force: true })
  execFileSync(
    process.execPath,
    [viteBin, 'build', '--config', uiConfig, '--outDir', outDir, '--emptyOutDir'],
    { cwd: cliDir, stdio: 'inherit' },
  )

  const indexHtml = path.join(outDir, 'index.html')
  if (!fs.existsSync(indexHtml)) {
    throw new Error('build:xm 未能生成预期的 index.html')
  }

  const allFiles = collectFiles(outDir)
  const jsFiles = allFiles.filter((file) => /\.(?:js|mjs)$/.test(file))
  if (jsFiles.length === 0) {
    throw new Error('build:xm 未生成任何 JS 渲染资产')
  }

  const entries = []
  const violations = []

  for (const abs of allFiles) {
    const rel = path.relative(outDir, abs).replaceAll('\\', '/')
    const bytes = fs.readFileSync(abs)
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
    entries.push({ path: rel, bytes: bytes.byteLength, sha256 })

    if (/\.(?:js|mjs|html|css)$/.test(abs)) {
      const text = bytes.toString('utf8')
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.re.test(text)) {
          violations.push(`${rel}: 命中禁止模式 ${rule.name}`)
        }
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(`build:xm 产物安全门禁拦截:\n${violations.join('\n')}`)
  }

  const manifest = {
    schemaVersion: 1,
    target: 'xingmang-canvas-pure-ui',
    sourceEntry: 'scripts/xm-ui.vite.config.ts (wrapping apps/cli/ui/vite.config.ts)',
    forbiddenPatternsChecked: FORBIDDEN_PATTERNS.map((rule) => rule.name),
    files: entries,
  }
  fs.writeFileSync(path.join(outDir, 'xm-ui-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  console.log(`[build:xm] ok: ${entries.length} files written to ${path.relative(icRoot, outDir) || '.'}`)
}

main()
