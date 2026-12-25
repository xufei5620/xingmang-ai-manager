const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { verifyCodexhostSource } = require('./verify-codexhost-source.cjs')
const {
  assertCodexhostDependenciesReady,
  buildCodexhost,
} = require('./build-codexhost.cjs')

const PROJECT_ROOT = path.resolve(__dirname, '..')
const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org/'

function isRegularFile(filePath) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false })
  return Boolean(stat && !stat.isSymbolicLink() && stat.isFile())
}

function resolveNpmCliPath(nodeBinary = process.execPath, env = process.env) {
  const envExec = typeof env.npm_execpath === 'string' ? env.npm_execpath.trim() : ''
  if (
    envExec &&
    path.isAbsolute(envExec) &&
    /\.(?:c?js|mjs)$/i.test(envExec) &&
    isRegularFile(envExec)
  ) {
    return envExec
  }

  const nodeDir = path.dirname(nodeBinary)
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate
  }
  throw new Error('找不到 npm-cli.js，无法安全安装 vendor/codexhost 依赖')
}

function buildIsolatedNpmEnvironment(env = process.env) {
  const cleaned = {}
  const blocked = new Set([
    'node_options',
    'npm_config_node_options',
    'npm_execpath',
    'ld_preload',
    'ld_library_path',
    'dyld_insert_libraries',
    'dyld_library_path',
  ])
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue
    if (blocked.has(key.toLowerCase())) continue
    cleaned[key] = value
  }
  cleaned.npm_config_omit = 'optional'
  cleaned.npm_config_ignore_scripts = 'true'
  return cleaned
}

async function ensureCodexhostReady(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || PROJECT_ROOT)
  const codexhostDir = path.join(projectRoot, 'vendor', 'codexhost')
  const env = options.env || process.env

  verifyCodexhostSource(projectRoot)

  let ready = true
  try {
    assertCodexhostDependenciesReady(codexhostDir)
  } catch {
    ready = false
  }

  let installed = false
  if (!ready) {
    const npmCli = resolveNpmCliPath(options.nodeBinary || process.execPath, env)
    const runner = options.execRunner || ((cmd, args, opts) => execFileSync(cmd, args, opts))
    runner(
      options.nodeBinary || process.execPath,
      [
        npmCli,
        'ci',
        '--prefix',
        codexhostDir,
        '--omit=optional',
        '--ignore-scripts',
        '--registry',
        DEFAULT_REGISTRY_URL,
      ],
      {
        cwd: projectRoot,
        env: buildIsolatedNpmEnvironment(env),
        windowsHide: true,
        stdio: 'inherit',
      },
    )
    installed = true
    verifyCodexhostSource(projectRoot)
    assertCodexhostDependenciesReady(codexhostDir)
  }

  const buildResult = await (options.buildRunner || buildCodexhost)({ projectRoot })
  return {
    installed,
    ...buildResult,
  }
}

if (require.main === module) {
  ensureCodexhostReady()
    .then((result) => {
      console.log(
        `[ensure-codexhost] 就绪 (${result.installed ? '已自动安装隔离依赖并构建' : '已复用锁定依赖并构建'}): ${result.workerPath}`,
      )
    })
    .catch((error) => {
      console.error(`[ensure-codexhost] ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    })
}

module.exports = {
  DEFAULT_REGISTRY_URL,
  buildIsolatedNpmEnvironment,
  ensureCodexhostReady,
  resolveNpmCliPath,
}
