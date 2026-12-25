const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const UPSTREAM_REPO = 'https://github.com/BytePioneer-AI/codex-host'
const UPSTREAM_COMMIT = '52fc58dc6618bbd53e3c15e3086efa5ac8466582'
const EXPECTED_LICENSE = 'LGPL-3.0-only'
const MANIFEST_NAME = 'SOURCE.json'
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i

const PORTED_PACKAGES = [
  'packages/shared-contracts',
  'packages/harness-discovery',
  'packages/harness-adapter',
  'packages/adapters/claude-code',
  'packages/adapters/deepseek-harness',
]

const ALLOWED_ORIGINS = new Set([
  'upstream-unmodified',
  'upstream-modified',
  'xingmang-added',
])

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', '.cache'])

function normalizeLineEndings(bytes) {
  if (bytes.includes(0) || !bytes.includes(13)) return bytes
  return Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(normalizeLineEndings(bytes)).digest('hex')
}

function isIgnoredEntry(name, isDir) {
  if (isDir) return IGNORED_DIRS.has(name)
  if (name.endsWith('.tsbuildinfo')) return true
  return false
}

/**
 * Recursively collects regular files under vendor/codexhost (excluding SOURCE.json and ignored build/deps outputs).
 * Rejects symlinks or non-regular files.
 */
function walkCodexhostTree(codexhostDir) {
  const files = new Map()
  function walk(dir, prefix) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const relPosix = prefix ? `${prefix}/${entry.name}` : entry.name
      if (relPosix === MANIFEST_NAME) continue
      const isDir = entry.isDirectory()
      if (isIgnoredEntry(entry.name, isDir)) continue
      const abs = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        throw new Error(`vendor/codexhost/${relPosix} 是符号链接；隔离区只允许普通文件`)
      }
      if (isDir) {
        walk(abs, relPosix)
      } else if (entry.isFile()) {
        files.set(relPosix, fs.readFileSync(abs))
      } else {
        throw new Error(`vendor/codexhost/${relPosix} 不是普通文件`)
      }
    }
  }
  walk(codexhostDir, '')
  return files
}

function classifyOrigin(relPosix, bytes, upstreamDir, existingEntry) {
  const digest = sha256(bytes)
  if (upstreamDir) {
    const upstreamPath = path.join(upstreamDir, ...relPosix.split('/'))
    if (fs.existsSync(upstreamPath) && fs.statSync(upstreamPath).isFile()) {
      const upstreamHash = sha256(fs.readFileSync(upstreamPath))
      return digest === upstreamHash ? 'upstream-unmodified' : 'upstream-modified'
    }
    return 'xingmang-added'
  }
  if (existingEntry && ALLOWED_ORIGINS.has(existingEntry.origin) && typeof existingEntry.sha256 === 'string') {
    if (existingEntry.sha256.toLowerCase() === digest.toLowerCase()) {
      return existingEntry.origin
    }
    if (existingEntry.origin === 'upstream-unmodified' || existingEntry.origin === 'upstream-modified' || relPosix.startsWith('packages/')) {
      return 'upstream-modified'
    }
    return 'xingmang-added'
  }
  if (relPosix === 'LICENSE') return 'upstream-unmodified'
  if (relPosix.startsWith('packages/')) return 'upstream-modified'
  return 'xingmang-added'
}

function readExistingManifest(codexhostDir) {
  const manifestPath = path.join(codexhostDir, MANIFEST_NAME)
  if (!fs.existsSync(manifestPath)) return null
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    return null
  }
}

function buildCodexhostSourceManifest(codexhostDir, options = {}) {
  const filesMap = walkCodexhostTree(codexhostDir)
  const existingManifest = options.existingManifest !== undefined ? options.existingManifest : readExistingManifest(codexhostDir)
  const existingFiles =
    existingManifest && typeof existingManifest.files === 'object' && !Array.isArray(existingManifest.files)
      ? existingManifest.files
      : null
  const files = {}
  const sortedPaths = [...filesMap.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const relPosix of sortedPaths) {
    const bytes = filesMap.get(relPosix)
    files[relPosix] = {
      sha256: sha256(bytes),
      origin: classifyOrigin(relPosix, bytes, options.upstreamDir, existingFiles?.[relPosix]),
    }
  }

  return {
    schemaVersion: 1,
    upstream: {
      repository: UPSTREAM_REPO,
      commit: UPSTREAM_COMMIT,
      license: EXPECTED_LICENSE,
    },
    portedPackages: [...PORTED_PACKAGES],
    strippedCapabilities: [
      'CLI authentication, OAuth login, API key probing, and credential persistence',
      'CLI installer and self-updater orchestration',
      'Usage metering, quota synchronization, and upstream account polling',
      'OpenTelemetry, product analytics, and message/command feedback capture',
      'Non-target adapters (Codex app-server, OpenCode, Gemini) and desktop/workspace-changes UI rows',
      'Direct in-process Electron or renderer imports (worker communicates strictly over NDJSON)',
    ],
    isolationBoundary: {
      processModel: 'standalone-ndjson-subprocess',
      licenseScope: EXPECTED_LICENSE,
      proprietaryImportPolicy: 'zero-imports-from-electron-src-xingmang',
    },
    files,
  }
}

function scanCodexhostSourceHygiene(codexhostDir) {
  const violations = []
  for (const sub of ['packages', 'runtime']) {
    const baseDir = path.join(codexhostDir, sub)
    if (!fs.existsSync(baseDir)) continue
    const walk = (dir, prefix) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue
          walk(path.join(dir, entry.name), `${prefix}/${entry.name}`)
        } else if (entry.isFile() && /\.(?:[cm]?[jt]s)$/u.test(entry.name)) {
          const rel = `${prefix}/${entry.name}`
          const text = fs.readFileSync(path.join(dir, entry.name), 'utf8')
          if (/shell:\s*true/u.test(text)) {
            violations.push(`vendor/codexhost/${rel}: 禁止 shell:true`)
          }
          if (/\bComSpec\b/u.test(text)) {
            violations.push(`vendor/codexhost/${rel}: 禁止读取 ComSpec`)
          }
          if (/deepSeekNpx/u.test(text)) {
            violations.push(`vendor/codexhost/${rel}: 禁止 deepSeekNpx 路径`)
          }
          if (/CLAUDE_CODE_ENABLE_TODO_TOOLS/u.test(text)) {
            violations.push(`vendor/codexhost/${rel}: 禁止启用 Claude todo 工具环境变量`)
          }
        }
      }
    }
    walk(baseDir, sub)
  }
  return violations
}

function scanCodexhostNpmAndLock(codexhostDir) {
  const violations = []
  const npmrcPath = path.join(codexhostDir, '.npmrc')
  if (!fs.existsSync(npmrcPath)) {
    violations.push('vendor/codexhost 缺少 .npmrc（须锁定 omit=optional）')
  } else {
    const npmrc = fs.readFileSync(npmrcPath, 'utf8')
    if (!/(?:^|\r?\n)\s*omit\s*=\s*optional\s*(?:\r?\n|$)/u.test(npmrc)) {
      violations.push('vendor/codexhost/.npmrc 必须包含 omit=optional')
    }
  }

  const lockPath = path.join(codexhostDir, 'package-lock.json')
  if (!fs.existsSync(lockPath)) {
    violations.push('vendor/codexhost 缺少 package-lock.json')
  } else {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    const packages = lock.packages && typeof lock.packages === 'object' ? lock.packages : {}
    for (const [pkgKey, entry] of Object.entries(packages)) {
      const loweredKey = String(pkgKey).toLowerCase().replaceAll('\\', '/')
      const pkgName = entry && typeof entry.name === 'string' ? entry.name.toLowerCase() : ''
      if (
        (loweredKey.includes('claude-agent-sdk-') ||
          pkgName.startsWith('@anthropic-ai/claude-agent-sdk-')) &&
        entry?.optional !== true
      ) {
        violations.push(`vendor/codexhost/package-lock.json: 禁止将平台原生可选二进制 ${pkgKey} 设为必装依赖`)
      }
    }
  }

  const installedSdkScope = path.join(codexhostDir, 'node_modules', '@anthropic-ai')
  if (fs.existsSync(installedSdkScope)) {
    for (const entry of fs.readdirSync(installedSdkScope)) {
      if (entry.toLowerCase().startsWith('claude-agent-sdk-')) {
        violations.push(`vendor/codexhost/node_modules/@anthropic-ai/${entry}: 禁止安装平台原生可选包`)
      }
    }
  }

  return violations
}

function verifyCodexhostSource(rootDir) {
  const codexhostDir = path.join(rootDir, 'vendor', 'codexhost')
  const violations = []

  if (!fs.existsSync(codexhostDir) || !fs.statSync(codexhostDir).isDirectory()) {
    throw new Error('CodexHost 来源与清单校验失败:\n缺少 vendor/codexhost 目录')
  }

  const licensePath = path.join(codexhostDir, 'LICENSE')
  if (!fs.existsSync(licensePath)) {
    violations.push('vendor/codexhost 缺少 LICENSE')
  } else {
    const licText = fs.readFileSync(licensePath, 'utf8')
    if (!/GNU LESSER GENERAL PUBLIC LICENSE/i.test(licText) || !/\bVersion 3\b/i.test(licText)) {
      violations.push('vendor/codexhost/LICENSE 必须保持 LGPL-3.0 协议')
    }
  }

  const gplLicensePath = path.join(codexhostDir, 'COPYING.GPL-3.0')
  if (!fs.existsSync(gplLicensePath)) {
    violations.push('vendor/codexhost 缺少 COPYING.GPL-3.0')
  } else {
    const gplText = fs.readFileSync(gplLicensePath, 'utf8')
    if (!/GNU GENERAL PUBLIC LICENSE/i.test(gplText) || !/\bVersion 3\b/i.test(gplText)) {
      violations.push('vendor/codexhost/COPYING.GPL-3.0 必须保持 GPL-3.0 全文')
    }
  }

  for (const pkgRel of PORTED_PACKAGES) {
    const pkgJson = path.join(codexhostDir, ...pkgRel.split('/'), 'package.json')
    if (!fs.existsSync(pkgJson)) {
      violations.push(`vendor/codexhost 缺少移植包清单: ${pkgRel}/package.json`)
    }
  }

  violations.push(...scanCodexhostNpmAndLock(codexhostDir))
  violations.push(...scanCodexhostSourceHygiene(codexhostDir))

  const manifestPath = path.join(codexhostDir, MANIFEST_NAME)
  let checkedFileCount = 0
  if (!fs.existsSync(manifestPath)) {
    violations.push(`vendor/codexhost 缺少 ${MANIFEST_NAME}`)
  } else {
    let manifest
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    } catch (error) {
      violations.push(`vendor/codexhost/${MANIFEST_NAME} JSON 解析失败: ${error.message}`)
      manifest = null
    }

    if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
      if (manifest.schemaVersion !== 1) {
        violations.push(`vendor/codexhost/${MANIFEST_NAME} schemaVersion 必须为 1`)
      }
      if (manifest.upstream?.repository !== UPSTREAM_REPO) {
        violations.push(`vendor/codexhost/${MANIFEST_NAME} upstream.repository 必须为 ${UPSTREAM_REPO}`)
      }
      if (manifest.upstream?.commit !== UPSTREAM_COMMIT) {
        violations.push(`vendor/codexhost/${MANIFEST_NAME} upstream.commit 必须为 ${UPSTREAM_COMMIT}`)
      }
      if (manifest.upstream?.license !== EXPECTED_LICENSE) {
        violations.push(`vendor/codexhost/${MANIFEST_NAME} upstream.license 必须为 ${EXPECTED_LICENSE}`)
      }
      if (
        !Array.isArray(manifest.portedPackages) ||
        manifest.portedPackages.join(',') !== PORTED_PACKAGES.join(',')
      ) {
        violations.push(`vendor/codexhost/${MANIFEST_NAME} portedPackages 与五包白名单不一致`)
      }
      if (!Array.isArray(manifest.strippedCapabilities) || manifest.strippedCapabilities.length === 0) {
        violations.push(`vendor/codexhost/${MANIFEST_NAME} 必须声明 strippedCapabilities`)
      }

      const filesMap = walkCodexhostTree(codexhostDir)
      const recorded = manifest.files
      if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) {
        violations.push(`vendor/codexhost/${MANIFEST_NAME} files 字段必须是对象`)
      } else {
        for (const [relPosix, bytes] of filesMap.entries()) {
          const entry = recorded[relPosix]
          if (!entry || typeof entry !== 'object') {
            violations.push(`vendor/codexhost/${MANIFEST_NAME} 缺少未登记文件: ${relPosix}`)
            continue
          }
          if (!ALLOWED_ORIGINS.has(entry.origin)) {
            violations.push(`vendor/codexhost/${MANIFEST_NAME} [${relPosix}] origin 非法: ${String(entry.origin)}`)
          }
          if (typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) {
            violations.push(`vendor/codexhost/${MANIFEST_NAME} [${relPosix}] sha256 非法`)
            continue
          }
          const actual = sha256(bytes)
          if (entry.sha256.toLowerCase() !== actual.toLowerCase()) {
            violations.push(`vendor/codexhost/${MANIFEST_NAME} [${relPosix}] SHA-256 哈希不一致`)
          }
          checkedFileCount += 1
        }
        for (const recordedPath of Object.keys(recorded)) {
          if (!filesMap.has(recordedPath)) {
            violations.push(`vendor/codexhost/${MANIFEST_NAME} 包含磁盘上不存在的幽灵条目: ${recordedPath}`)
          }
        }
      }
    } else if (manifest !== null) {
      violations.push(`vendor/codexhost/${MANIFEST_NAME} 顶层必须是 JSON 对象`)
    }
  }

  if (violations.length > 0) {
    throw new Error(`CodexHost 来源与清单校验失败:\n${violations.join('\n')}`)
  }

  return {
    ok: true,
    commit: UPSTREAM_COMMIT,
    license: EXPECTED_LICENSE,
    fileCount: checkedFileCount,
    portedPackages: [...PORTED_PACKAGES],
  }
}

if (require.main === module) {
  const args = process.argv.slice(2)
  const rootDir = path.resolve(__dirname, '..')
  if (args.includes('--write')) {
    const upstreamFlagIndex = args.indexOf('--upstream-dir')
    const upstreamDir = upstreamFlagIndex !== -1 ? args[upstreamFlagIndex + 1] : undefined
    const codexhostDir = path.join(rootDir, 'vendor', 'codexhost')
    const manifest = buildCodexhostSourceManifest(codexhostDir, { upstreamDir })
    fs.writeFileSync(
      path.join(codexhostDir, MANIFEST_NAME),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    )
    const verify = verifyCodexhostSource(rootDir)
    console.log(JSON.stringify(verify, null, 2))
  } else {
    const verify = verifyCodexhostSource(rootDir)
    console.log(JSON.stringify(verify, null, 2))
  }
}

module.exports = {
  ALLOWED_ORIGINS,
  EXPECTED_LICENSE,
  MANIFEST_NAME,
  PORTED_PACKAGES,
  UPSTREAM_COMMIT,
  UPSTREAM_REPO,
  buildCodexhostSourceManifest,
  sha256,
  verifyCodexhostSource,
}
