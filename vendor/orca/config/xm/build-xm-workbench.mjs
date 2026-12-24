import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const defaultOrcaDir = path.resolve(__dirname, '..', '..')
const defaultRepoRoot = path.resolve(defaultOrcaDir, '..', '..')
const EXPECTED_NODE_MAJOR = 24
const EXPECTED_PNPM_VERSION = '12.18.0'

export function parseLockedEsbuildVersion(lockText) {
  const match = lockText.match(/(?:^|\r?\n)\s*esbuild:\s*\r?\n\s*specifier:[^\r\n]+\r?\n\s*version:\s*([^\s(#]+)/)
  if (!match) {
    throw new Error('vendor/orca/pnpm-lock.yaml 中未找到 importers["."].devDependencies.esbuild 锁定版本')
  }
  return match[1].trim()
}

export function parsePnpmUserAgentVersion(userAgent) {
  if (typeof userAgent !== 'string' || !userAgent) return null
  const match = userAgent.match(/\bpnpm\/([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/)
  return match ? match[1] : null
}

function defaultReadPnpmVersion(orcaDir, env) {
  const fromAgent = parsePnpmUserAgentVersion(env.npm_config_user_agent)
  if (fromAgent) return fromAgent
  const pnpmBin = (env.XINGMANG_ORCA_PNPM || '').trim() || 'pnpm'
  const raw = execFileSync(pnpmBin, ['--version'], {
    cwd: orcaDir,
    env,
    encoding: 'utf8',
    windowsHide: true
  })
  return raw.trim()
}

function isWithinDirectory(candidateRealPath, dirRealPath) {
  const normCandidate = process.platform === 'win32' ? candidateRealPath.toLowerCase() : candidateRealPath
  const normDir = process.platform === 'win32' ? dirRealPath.toLowerCase() : dirRealPath
  return normCandidate === normDir || normCandidate.startsWith(normDir + path.sep)
}

export function verifyOrcaBuildToolchain({
  orcaDir = defaultOrcaDir,
  repoRoot = defaultRepoRoot,
  nodeVersion = process.version,
  env = process.env,
  pnpmVersionReader
} = {}) {
  const pkgPath = path.join(orcaDir, 'package.json')
  const lockPath = path.join(orcaDir, 'pnpm-lock.yaml')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))

  const declaredNode = String(pkg.engines?.node ?? '')
  if (declaredNode !== String(EXPECTED_NODE_MAJOR)) {
    throw new Error(`vendor/orca/package.json engines.node 必须锁定为 "${EXPECTED_NODE_MAJOR}"，实际: ${JSON.stringify(declaredNode)}`)
  }
  const declaredPm = String(pkg.packageManager ?? '')
  if (!declaredPm.startsWith(`pnpm@${EXPECTED_PNPM_VERSION}+sha512.`)) {
    throw new Error(`vendor/orca/package.json packageManager 必须保留 pnpm@${EXPECTED_PNPM_VERSION}+sha512...，实际: ${JSON.stringify(declaredPm)}`)
  }

  const nodeMatch = String(nodeVersion).match(/^v?(\d+)\./)
  const actualNodeMajor = nodeMatch ? Number(nodeMatch[1]) : NaN
  if (actualNodeMajor !== EXPECTED_NODE_MAJOR) {
    throw new Error(
      `构建 vendor/orca 需要 Node ${EXPECTED_NODE_MAJOR}（见 vendor/orca/package.json engines.node），当前为 ${nodeVersion}。禁止在错误 Node 主版本下继续构建。`
    )
  }

  const actualPnpmVersion = (pnpmVersionReader ? pnpmVersionReader(orcaDir, env) : defaultReadPnpmVersion(orcaDir, env)).trim()
  if (actualPnpmVersion !== EXPECTED_PNPM_VERSION) {
    throw new Error(
      `构建 vendor/orca 需要独立 pnpm@${EXPECTED_PNPM_VERSION}，实际检测到 ${JSON.stringify(actualPnpmVersion)}`
    )
  }

  const subtreeModulesDir = path.join(orcaDir, 'node_modules')
  const subtreeModulesStamp = path.join(subtreeModulesDir, '.modules.yaml')
  const subtreeEsbuildPkgPath = path.join(subtreeModulesDir, 'esbuild', 'package.json')
  if (!fs.existsSync(subtreeModulesDir) || !fs.existsSync(subtreeModulesStamp) || !fs.existsSync(subtreeEsbuildPkgPath)) {
    throw new Error(
      '缺少 vendor/orca 独立依赖（请先在 vendor/orca 目录使用 Node 24 与 pnpm 12.18.0 执行 pnpm install --frozen-lockfile）；严禁回退使用根目录 node_modules'
    )
  }

  const lockText = fs.readFileSync(lockPath, 'utf8')
  const expectedEsbuildVersion = parseLockedEsbuildVersion(lockText)
  const subtreeEsbuildPkg = JSON.parse(fs.readFileSync(subtreeEsbuildPkgPath, 'utf8'))
  if (subtreeEsbuildPkg.version !== expectedEsbuildVersion) {
    throw new Error(
      `vendor/orca/node_modules/esbuild 版本与 pnpm-lock.yaml 不一致：锁定 ${expectedEsbuildVersion}，实际 ${subtreeEsbuildPkg.version}`
    )
  }

  const requireSubtreeEsbuild = createRequire(subtreeEsbuildPkgPath)
  const resolvedEsbuildMain = requireSubtreeEsbuild.resolve('.')
  const realEsbuildMain = fs.realpathSync(resolvedEsbuildMain)
  const realSubtreeEsbuildPkg = fs.realpathSync(subtreeEsbuildPkgPath)
  if (!isWithinDirectory(realEsbuildMain, path.dirname(realSubtreeEsbuildPkg))) {
    throw new Error('vendor/orca esbuild 解析脱离子树包边界')
  }
  const rootNodeModules = path.join(repoRoot, 'node_modules')
  if (fs.existsSync(rootNodeModules)) {
    const realRootNodeModules = fs.realpathSync(rootNodeModules)
    if (isWithinDirectory(realEsbuildMain, realRootNodeModules)) {
      throw new Error('禁止从根目录 node_modules 解析 esbuild；必须使用 vendor/orca 独立依赖')
    }
  }

  const esbuildMod = requireSubtreeEsbuild('.')
  return {
    nodeVersion: String(nodeVersion),
    expectedNodeMajor: EXPECTED_NODE_MAJOR,
    pnpmVersion: actualPnpmVersion,
    expectedPackageManager: `pnpm@${EXPECTED_PNPM_VERSION}`,
    esbuildVersion: subtreeEsbuildPkg.version,
    resolvedEsbuildMain: realEsbuildMain,
    esbuild: esbuildMod
  }
}

function assertNoUpstreamDesktopLeak(bundlePath, label) {
  const source = fs.readFileSync(bundlePath, 'utf8')
  const forbiddenSnippets = [
    'handleOpenWorkspaceFile',
    'initAutoUpdater',
    'setupSecondInstanceLock',
    'ORCA_CLOUD_DEV_AUTH',
    'https://connector.orca.dev',
    'https://push.onorca.dev',
    'https://share.onorca.dev',
    'https://stably.ai',
    'https://api.stably.ai'
  ]
  for (const snippet of forbiddenSnippets) {
    if (source.includes(snippet)) {
      throw new Error(`${label} 包含禁止的上游桌面入口或未去云端点标记: ${snippet}`)
    }
  }
}

export async function buildXmWorkbench({
  orcaDir = defaultOrcaDir,
  repoRoot = defaultRepoRoot,
  nodeVersion = process.version,
  env = process.env,
  pnpmVersionReader
} = {}) {
  if (process.argv.slice(2).length > 0 && orcaDir === defaultOrcaDir) {
    throw new Error('vendor/orca/config/xm/build-xm-workbench.mjs 不接受命令行参数')
  }

  const verified = verifyOrcaBuildToolchain({
    orcaDir,
    repoRoot,
    nodeVersion,
    env,
    pnpmVersionReader
  })
  const esbuild = verified.esbuild
  const outDir = path.join(repoRoot, 'dist-orca', 'main')

  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })

  const entryPoints = {
    'xm-workbench': path.join(orcaDir, 'src', 'main', 'xm-workbench.ts'),
    'xm-backend-entry': path.join(orcaDir, 'src', 'main', 'xm-backend-entry.ts')
  }

  await esbuild.build({
    entryPoints,
    outdir: outDir,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    minify: false,
    sourcemap: false,
    legalComments: 'none',
    external: ['electron', 'node:*'],
    define: {
      __XINGMANG_ORCA_DECLOUD__: 'true'
    },
    outExtension: { '.js': '.js' },
    logLevel: 'silent'
  })

  const forbiddenIndex = path.join(outDir, 'index.js')
  if (fs.existsSync(forbiddenIndex)) {
    throw new Error('禁止在 dist-orca/main 中输出上游桌面入口 index.js')
  }

  const expectedFiles = ['xm-workbench.js', 'xm-backend-entry.js']
  const files = {}
  for (const file of expectedFiles) {
    const abs = path.join(outDir, file)
    if (!fs.existsSync(abs)) {
      throw new Error(`缺少期望的构建产物: ${abs}`)
    }
    assertNoUpstreamDesktopLeak(abs, file)
    const bytes = fs.readFileSync(abs)
    files[file] = {
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex')
    }
  }

  const manifest = {
    schemaVersion: 1,
    target: 'xingmang-orca-workbench',
    decloudEnforced: true,
    toolchain: {
      nodeVersion: verified.nodeVersion,
      expectedNodeMajor: verified.expectedNodeMajor,
      pnpmVersion: verified.pnpmVersion,
      expectedPackageManager: verified.expectedPackageManager,
      esbuildVersion: verified.esbuildVersion
    },
    files
  }
  fs.writeFileSync(
    path.join(outDir, 'xm-workbench-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  )

  return { outDir, manifest }
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)

if (isEntry) {
  buildXmWorkbench()
    .then((result) => {
      console.log(
        `[orca:prepare] Built dist-orca/main (${Object.keys(result.manifest.files).join(', ')})`
      )
    })
    .catch((err) => {
      console.error('[orca:prepare] Failed:', err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
