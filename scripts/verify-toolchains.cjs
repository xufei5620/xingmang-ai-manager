const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const YAML = require('yaml')

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function assertStringEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label} 不一致: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
  }
}

/**
 * 校验星芒根工作区：Node 22 基线、禁止根 workspaces 通配收编 vendor/*、package-lock 锁定 Electron 45.7.0。
 */
function verifyRootToolchain(rootDir) {
  const nvmrcPath = path.join(rootDir, '.nvmrc')
  const pkgPath = path.join(rootDir, 'package.json')
  const lockPath = path.join(rootDir, 'package-lock.json')

  if (!fs.existsSync(nvmrcPath)) throw new Error('根工作区缺少 .nvmrc')
  const nvmrc = fs.readFileSync(nvmrcPath, 'utf8').trim()
  if (nvmrc !== '22') {
    throw new Error(`根 .nvmrc 必须锁定 Node 22，当前为 ${JSON.stringify(nvmrc)}`)
  }

  const pkg = readJson(pkgPath)
  const workspaces = Array.isArray(pkg.workspaces) ? pkg.workspaces : []
  if (workspaces.some((item) => /vendor\b/i.test(String(item)) || String(item).includes('*'))) {
    throw new Error(`根 package.json workspaces 严禁收编或通配 vendor/*: ${JSON.stringify(workspaces)}`)
  }
  assertStringEqual(workspaces.join(','), 'tooling/legacy-renderer', '根 workspaces 列表')

  const lock = readJson(lockPath)
  const electronEntry = lock.packages?.['node_modules/electron']
  if (!electronEntry || electronEntry.version !== '45.7.0') {
    throw new Error(`根 package-lock.json 必须锁定 electron@45.7.0，实际: ${electronEntry?.version}`)
  }

  return {
    nvmrc,
    packageLockSha256: sha256File(lockPath),
    electronVersion: electronEntry.version,
    workspaces,
  }
}

/**
 * 解析全部 YAML 文档（禁止仅读取第一段），用于多文档 pnpm-lock.yaml 与单文档 workspace 严格校对。
 */
function parseAllYamlDocuments(filePath) {
  const text = fs.readFileSync(filePath, 'utf8')
  const docs = YAML.parseAllDocuments(text, { maxAliasCount: 0, uniqueKeys: true })
  if (docs.length === 0) {
    throw new Error(`${filePath} 不包含任何有效 YAML 文档`)
  }
  return docs.map((doc, index) => {
    if (doc.errors && doc.errors.length > 0) {
      throw new Error(`${filePath} 第 ${index + 1} 段 YAML 解析失败: ${doc.errors[0].message}`)
    }
    return doc.toJS()
  })
}

/**
 * 校验 vendor/infinite-canvas 独立工具链（M0-01 §2 / §5）：pnpm@12.6.0、独立锁文件、MIT LICENSE 与 build:xm。
 */
function verifyInfiniteCanvasToolchain(icDir) {
  const pkgPath = path.join(icDir, 'package.json')
  const wsPath = path.join(icDir, 'pnpm-workspace.yaml')
  const lockPath = path.join(icDir, 'pnpm-lock.yaml')
  const licensePath = path.join(icDir, 'LICENSE')

  for (const required of [pkgPath, wsPath, lockPath, licensePath]) {
    if (!fs.existsSync(required)) {
      throw new Error(`vendor/infinite-canvas 缺少必要文件: ${path.basename(required)}`)
    }
  }

  const pkg = readJson(pkgPath)
  if (!pkg.packageManager || pkg.packageManager !== 'pnpm@12.6.0') {
    throw new Error(`vendor/infinite-canvas packageManager 必须锁定为 "pnpm@12.6.0"，实际: ${JSON.stringify(pkg.packageManager)}`)
  }
  if (!pkg.scripts || typeof pkg.scripts['build:xm'] !== 'string' || !pkg.scripts['build:xm'].trim()) {
    throw new Error('vendor/infinite-canvas 缺少独立的 build:xm 构建脚本')
  }

  const licenseText = fs.readFileSync(licensePath, 'utf8')
  if (!/MIT License/i.test(licenseText)) {
    throw new Error('vendor/infinite-canvas/LICENSE 必须保留上游 MIT License')
  }

  const wsDocs = parseAllYamlDocuments(wsPath)
  const lockDocs = parseAllYamlDocuments(lockPath)
  if (!wsDocs[0]?.packages || !Array.isArray(wsDocs[0].packages)) {
    throw new Error('vendor/infinite-canvas/pnpm-workspace.yaml 缺少 packages 列表')
  }
  const hasImporters = lockDocs.some((doc) => doc && typeof doc === 'object' && doc.importers && doc.importers['.'])
  if (!hasImporters) {
    throw new Error('vendor/infinite-canvas/pnpm-lock.yaml 缺少根 importer 锁定段')
  }

  return {
    packageManager: pkg.packageManager,
    lockfileSha256: sha256File(lockPath),
    workspaceYamlSha256: sha256File(wsPath),
    lockDocumentCount: lockDocs.length,
    buildScript: pkg.scripts['build:xm'],
  }
}

/**
 * 校验 vendor/orca 的 workspace 补丁表与全部 YAML 文档中的 pnpm-lock 补丁表（M0-01 §2 铁律）：
 * - 读取 pnpm-lock.yaml 全部 YAML 文档（禁止只读第一段），定位唯一含 patchedDependencies 的文档；
 * - workspace patchedDependencies 与 lockfile patchedDependencies 与受审基线（如提供）逐键精确相等；
 * - 校验每一个 patch 文件真实存在且内容 SHA-256 与锁文件记录匹配。
 */
function verifyOrcaPatchesAndLock(orcaDir, expectedPatchKeys = null) {
  const pkgPath = path.join(orcaDir, 'package.json')
  const wsPath = path.join(orcaDir, 'pnpm-workspace.yaml')
  const lockPath = path.join(orcaDir, 'pnpm-lock.yaml')
  const licensePath = path.join(orcaDir, 'LICENSE')

  for (const required of [pkgPath, wsPath, lockPath, licensePath]) {
    if (!fs.existsSync(required)) {
      throw new Error(`vendor/orca 缺少必要文件: ${path.basename(required)}`)
    }
  }

  const pkg = readJson(pkgPath)
  if (typeof pkg.packageManager !== 'string' || !pkg.packageManager.startsWith('pnpm@12.18.0+')) {
    throw new Error(`vendor/orca packageManager 必须保留完整 pnpm@12.18.0+<hash> 校验串，实际: ${JSON.stringify(pkg.packageManager)}`)
  }

  const wsDocs = parseAllYamlDocuments(wsPath)
  const wsPatches = wsDocs[0]?.patchedDependencies
  if (!wsPatches || typeof wsPatches !== 'object' || Array.isArray(wsPatches)) {
    throw new Error('vendor/orca/pnpm-workspace.yaml 缺少 patchedDependencies')
  }

  const lockDocs = parseAllYamlDocuments(lockPath)
  const docsWithPatches = lockDocs.filter(
    (doc) => doc && typeof doc === 'object' && doc.patchedDependencies && Object.keys(doc.patchedDependencies).length > 0,
  )
  if (docsWithPatches.length !== 1) {
    throw new Error(`vendor/orca/pnpm-lock.yaml 全部 YAML 文档中必须有且仅有 1 段包含非空 patchedDependencies，实际找到 ${docsWithPatches.length} 段`)
  }

  const lockPatches = docsWithPatches[0].patchedDependencies
  const wsKeys = Object.keys(wsPatches).sort()
  const lockKeys = Object.keys(lockPatches).sort()

  if (wsKeys.length !== lockKeys.length || wsKeys.some((key, index) => key !== lockKeys[index])) {
    const missingInLock = wsKeys.filter((k) => !lockKeys.includes(k))
    const extraInLock = lockKeys.filter((k) => !wsKeys.includes(k))
    throw new Error(
      `vendor/orca workspace 与 pnpm-lock patchedDependencies 键集不一致！缺: [${missingInLock.join(', ')}]，多: [${extraInLock.join(', ')}]`,
    )
  }

  if (expectedPatchKeys) {
    const expectedSorted = [...expectedPatchKeys].sort()
    if (expectedSorted.length !== wsKeys.length || expectedSorted.some((k, i) => k !== wsKeys[i])) {
      const missingExpected = expectedSorted.filter((k) => !wsKeys.includes(k))
      const extraExpected = wsKeys.filter((k) => !expectedSorted.includes(k))
      throw new Error(
        `vendor/orca patchedDependencies 偏离受审基线！缺: [${missingExpected.join(', ')}]，多: [${extraExpected.join(', ')}]`,
      )
    }
  }

  const resolvedPatches = []
  for (const key of wsKeys) {
    const wsRelPath = wsPatches[key]
    const lockEntry = lockPatches[key]
    if (typeof wsRelPath !== 'string' || !wsRelPath) {
      throw new Error(`workspace 补丁路径无效: ${key}`)
    }
    const lockPathVal = typeof lockEntry === 'string' ? lockEntry : lockEntry?.path
    if (lockPathVal && lockPathVal !== wsRelPath) {
      throw new Error(`补丁路径在 workspace (${wsRelPath}) 与 lockfile (${lockPathVal}) 不一致: ${key}`)
    }
    const absPatch = path.resolve(orcaDir, wsRelPath)
    if (!absPatch.startsWith(path.resolve(orcaDir) + path.sep) || !fs.existsSync(absPatch)) {
      throw new Error(`补丁文件越界或不存在: ${key} -> ${wsRelPath}`)
    }
    const digest = sha256File(absPatch)
    if (lockEntry && typeof lockEntry === 'object' && typeof lockEntry.hash === 'string' && lockEntry.hash !== digest) {
      throw new Error(`补丁文件内容 SHA-256 与 pnpm-lock.yaml 不匹配: ${key} (期望 ${lockEntry.hash}, 实际 ${digest})`)
    }
    resolvedPatches.push({ key, path: wsRelPath, sha256: digest })
  }

  return {
    packageManager: pkg.packageManager,
    lockfileSha256: sha256File(lockPath),
    workspaceYamlSha256: sha256File(wsPath),
    lockDocumentCount: lockDocs.length,
    patchCount: resolvedPatches.length,
    patches: resolvedPatches,
  }
}

function runVerifyToolchains(rootDir, options = {}) {
  const requireOrca = Boolean(options.requireOrca)
  const rootReport = verifyRootToolchain(rootDir)
  const icDir = path.join(rootDir, 'vendor', 'infinite-canvas')
  const icReport = verifyInfiniteCanvasToolchain(icDir)

  const orcaDir = path.join(rootDir, 'vendor', 'orca')
  let orcaReport
  if (fs.existsSync(orcaDir)) {
    orcaReport = { status: 'verified', ...verifyOrcaPatchesAndLock(orcaDir, options.expectedOrcaPatchKeys ?? null) }
  } else if (requireOrca) {
    throw new Error('缺少必需的 vendor/orca 工作区')
  } else {
    orcaReport = { status: 'pending-m0-12b' }
  }

  return {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    root: rootReport,
    infiniteCanvas: icReport,
    orca: orcaReport,
  }
}

if (require.main === module) {
  const rootDir = path.resolve(__dirname, '..')
  const requireOrca = process.argv.includes('--require-orca')
  const report = runVerifyToolchains(rootDir, { requireOrca })
  console.log(JSON.stringify(report, null, 2))
}

module.exports = {
  parseAllYamlDocuments,
  runVerifyToolchains,
  sha256File,
  verifyInfiniteCanvasToolchain,
  verifyOrcaPatchesAndLock,
  verifyRootToolchain,
}
