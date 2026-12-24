const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '..')
const orcaDir = path.join(repoRoot, 'vendor', 'orca')
const buildScript = path.join(orcaDir, 'config', 'xm', 'build-xm-workbench.mjs')
const EXPECTED_ORCA_NODE_MAJOR = 24
const EXPECTED_ORCA_PNPM_VERSION = '12.18.0'

function parseNodeMajor(versionString) {
  const match = String(versionString || '').trim().match(/^v?(\d+)\./)
  return match ? Number(match[1]) : NaN
}

function resolveOrcaNodeBinary(env = process.env, readVersion = null) {
  const explicitNode = (env.XINGMANG_ORCA_NODE || '').trim()
  const candidates = explicitNode
    ? [explicitNode]
    : [process.execPath]

  const checker = readVersion || ((bin, childEnv) => execFileSync(bin, ['-v'], {
    cwd: orcaDir,
    env: childEnv,
    encoding: 'utf8',
    windowsHide: true,
  }).trim())

  for (const bin of candidates) {
    const version = checker(bin, env)
    if (parseNodeMajor(version) === EXPECTED_ORCA_NODE_MAJOR) {
      return { binary: bin, version }
    }
    throw new Error(
      `构建 vendor/orca 需要 Node ${EXPECTED_ORCA_NODE_MAJOR}，检测到 ${bin} 版本为 ${version}（请切换到 Node 24 或设置 XINGMANG_ORCA_NODE）`,
    )
  }
  throw new Error(`未找到可用的 Node ${EXPECTED_ORCA_NODE_MAJOR} 可执行文件`)
}

function verifyOrcaPnpmVersion(env = process.env, readPnpmVersion = null) {
  const fromAgent = String(env.npm_config_user_agent || '').match(/\bpnpm\/([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/)?.[1]
  if (fromAgent) {
    if (fromAgent !== EXPECTED_ORCA_PNPM_VERSION) {
      throw new Error(`构建 vendor/orca 需要 pnpm@${EXPECTED_ORCA_PNPM_VERSION}，当前为 pnpm/${fromAgent}`)
    }
    return fromAgent
  }

  const pnpmBin = (env.XINGMANG_ORCA_PNPM || '').trim() || 'pnpm'
  const reader = readPnpmVersion || ((bin, childEnv) => execFileSync(bin, ['--version'], {
    cwd: orcaDir,
    env: childEnv,
    encoding: 'utf8',
    windowsHide: true,
  }).trim())
  const actual = reader(pnpmBin, env)
  if (actual !== EXPECTED_ORCA_PNPM_VERSION) {
    throw new Error(`构建 vendor/orca 需要 pnpm@${EXPECTED_ORCA_PNPM_VERSION}，检测到 ${JSON.stringify(actual)}`)
  }
  return actual
}

function isWithinDirectory(candidateRealPath, dirRealPath) {
  const normCandidate = (process.platform === 'win32' ? candidateRealPath.toLowerCase() : candidateRealPath).replace(/[\\/]+$/, '')
  const normDir = (process.platform === 'win32' ? dirRealPath.toLowerCase() : dirRealPath).replace(/[\\/]+$/, '')
  if (normCandidate === normDir) return true
  const prefix = normDir.endsWith(path.sep) ? normDir : normDir + path.sep
  return normCandidate.startsWith(prefix)
}

function sameNormalizedPath(left, right) {
  const normLeft = (process.platform === 'win32' ? left.toLowerCase() : left).replace(/[\\/]+$/, '')
  const normRight = (process.platform === 'win32' ? right.toLowerCase() : right).replace(/[\\/]+$/, '')
  return normLeft === normRight
}

function parsePnpmModulesMeta(content) {
  const raw = String(content || '').trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      return {
        storeDir: typeof parsed.storeDir === 'string' ? parsed.storeDir : undefined,
        virtualStoreDir: typeof parsed.virtualStoreDir === 'string' ? parsed.virtualStoreDir : undefined,
        packageManager: typeof parsed.packageManager === 'string' ? parsed.packageManager : undefined,
      }
    }
  } catch {
    // Fall back to line-based YAML parsing
  }
  const meta = {}
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\s*(storeDir|virtualStoreDir|packageManager)\s*:\s*(.+?)\s*$/)
    if (!match) continue
    meta[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  return meta
}

function assertSubtreeEsbuildReady(targetOrcaDir = orcaDir, targetRepoRoot = path.resolve(targetOrcaDir, '..', '..')) {
  const lockPath = path.join(targetOrcaDir, 'pnpm-lock.yaml')
  const subtreeModulesDir = path.join(targetOrcaDir, 'node_modules')
  const esbuildPkgPath = path.join(subtreeModulesDir, 'esbuild', 'package.json')
  const modulesStamp = path.join(subtreeModulesDir, '.modules.yaml')
  if (!fs.existsSync(subtreeModulesDir) || !fs.existsSync(esbuildPkgPath) || !fs.existsSync(modulesStamp)) {
    throw new Error(
      '缺少 vendor/orca 独立依赖（请在 vendor/orca 下用 Node 24 与 pnpm 12.18.0 安装），拒绝回退到根目录 node_modules',
    )
  }

  const realOrcaDir = fs.realpathSync(targetOrcaDir)
  const realRepoRoot = fs.realpathSync(targetRepoRoot)
  const realSubtreeModulesDir = fs.realpathSync(subtreeModulesDir)
  if (!sameNormalizedPath(realSubtreeModulesDir, path.join(realOrcaDir, 'node_modules'))) {
    throw new Error('vendor/orca/node_modules 必须位于独立安装根内，禁止指向外部目录')
  }
  const realModulesStamp = fs.realpathSync(modulesStamp)
  if (!isWithinDirectory(realModulesStamp, realSubtreeModulesDir)) {
    throw new Error('vendor/orca/node_modules/.modules.yaml 必须位于独立安装根内')
  }

  const modulesMeta = parsePnpmModulesMeta(fs.readFileSync(modulesStamp, 'utf8'))
  if (modulesMeta.packageManager && !modulesMeta.packageManager.startsWith(`pnpm@${EXPECTED_ORCA_PNPM_VERSION}`)) {
    throw new Error(
      `vendor/orca 独立安装根 .modules.yaml packageManager 必须锁定为 pnpm@${EXPECTED_ORCA_PNPM_VERSION}，实际 ${JSON.stringify(modulesMeta.packageManager)}`,
    )
  }

  const allowedInstallRoots = [realSubtreeModulesDir]
  if (modulesMeta.virtualStoreDir) {
    const candidateVirtualStore = path.resolve(realSubtreeModulesDir, modulesMeta.virtualStoreDir)
    if (fs.existsSync(candidateVirtualStore)) {
      const realVirtualStore = fs.realpathSync(candidateVirtualStore)
      if (isWithinDirectory(realVirtualStore, realSubtreeModulesDir)) {
        allowedInstallRoots.push(realVirtualStore)
      } else if (modulesMeta.storeDir) {
        const candidateStoreDir = path.resolve(realSubtreeModulesDir, modulesMeta.storeDir)
        if (fs.existsSync(candidateStoreDir)) {
          const realStoreDir = fs.realpathSync(candidateStoreDir)
          if (
            isWithinDirectory(realVirtualStore, realStoreDir) &&
            path.basename(realVirtualStore).toLowerCase() !== 'node_modules' &&
            !isWithinDirectory(realVirtualStore, realRepoRoot)
          ) {
            allowedInstallRoots.push(realVirtualStore)
          }
        }
      }
    }
  }

  const lockText = fs.readFileSync(lockPath, 'utf8')
  const m = lockText.match(/(?:^|\r?\n)\s*esbuild:\s*\r?\n\s*specifier:[^\r\n]+\r?\n\s*version:\s*([^\s(#]+)/)
  const expectedVer = m?.[1]?.trim()
  const installedVer = JSON.parse(fs.readFileSync(esbuildPkgPath, 'utf8')).version
  if (!expectedVer || installedVer !== expectedVer) {
    throw new Error(`vendor/orca/node_modules/esbuild 版本与锁文件不一致：期望 ${expectedVer}，实际 ${installedVer}`)
  }

  const requireSubtreeEsbuild = createRequire(esbuildPkgPath)
  const resolvedEsbuildMain = requireSubtreeEsbuild.resolve('.')
  const realEsbuildMain = fs.realpathSync(resolvedEsbuildMain)
  const realSubtreeEsbuildPkg = fs.realpathSync(esbuildPkgPath)
  if (!isWithinDirectory(realEsbuildMain, path.dirname(realSubtreeEsbuildPkg))) {
    throw new Error('vendor/orca esbuild 解析脱离子树包边界（独立安装根校验失败）')
  }
  if (
    !allowedInstallRoots.some((root) => isWithinDirectory(realSubtreeEsbuildPkg, root)) ||
    !allowedInstallRoots.some((root) => isWithinDirectory(realEsbuildMain, root))
  ) {
    throw new Error('vendor/orca esbuild 解析落在受信任独立安装根之外，禁止使用外部工作区依赖')
  }
  const rootNodeModules = path.join(targetRepoRoot, 'node_modules')
  if (fs.existsSync(rootNodeModules)) {
    const realRootNodeModules = fs.realpathSync(rootNodeModules)
    if (
      isWithinDirectory(realSubtreeEsbuildPkg, realRootNodeModules) ||
      isWithinDirectory(realEsbuildMain, realRootNodeModules)
    ) {
      throw new Error('禁止从根目录 node_modules 解析 esbuild；必须使用 vendor/orca 独立依赖')
    }
  }
}

function runOrcaWorkbenchBuild(options = {}) {
  const env = options.env || process.env
  const nodeInfo = resolveOrcaNodeBinary(env, options.readNodeVersion || null)
  const pnpmVersion = verifyOrcaPnpmVersion(env, options.readPnpmVersion || null)
  assertSubtreeEsbuildReady(options.orcaDir || orcaDir)

  const runner = options.execRunner || ((cmd, args, opts) => execFileSync(cmd, args, opts))
  const childEnv = {
    ...env,
    npm_config_user_agent: env.npm_config_user_agent || `pnpm/${pnpmVersion} npm/? node/${nodeInfo.version}`,
  }
  runner(nodeInfo.binary, [buildScript], {
    cwd: options.orcaDir || orcaDir,
    env: childEnv,
    stdio: 'inherit',
  })
  return { nodeVersion: nodeInfo.version, pnpmVersion }
}

if (require.main === module) {
  runOrcaWorkbenchBuild()
}

module.exports = {
  EXPECTED_ORCA_NODE_MAJOR,
  EXPECTED_ORCA_PNPM_VERSION,
  assertSubtreeEsbuildReady,
  buildScript,
  orcaDir,
  parseNodeMajor,
  resolveOrcaNodeBinary,
  runOrcaWorkbenchBuild,
  verifyOrcaPnpmVersion,
}
