const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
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

function assertSubtreeEsbuildReady(targetOrcaDir = orcaDir) {
  const lockPath = path.join(targetOrcaDir, 'pnpm-lock.yaml')
  const esbuildPkgPath = path.join(targetOrcaDir, 'node_modules', 'esbuild', 'package.json')
  const modulesStamp = path.join(targetOrcaDir, 'node_modules', '.modules.yaml')
  if (!fs.existsSync(esbuildPkgPath) || !fs.existsSync(modulesStamp)) {
    throw new Error(
      '缺少 vendor/orca 独立依赖（请在 vendor/orca 下用 Node 24 与 pnpm 12.18.0 安装），拒绝回退到根目录 node_modules',
    )
  }
  const lockText = fs.readFileSync(lockPath, 'utf8')
  const m = lockText.match(/(?:^|\r?\n)\s*esbuild:\s*\r?\n\s*specifier:[^\r\n]+\r?\n\s*version:\s*([^\s(#]+)/)
  const expectedVer = m?.[1]?.trim()
  const installedVer = JSON.parse(fs.readFileSync(esbuildPkgPath, 'utf8')).version
  if (!expectedVer || installedVer !== expectedVer) {
    throw new Error(`vendor/orca/node_modules/esbuild 版本与锁文件不一致：期望 ${expectedVer}，实际 ${installedVer}`)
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
