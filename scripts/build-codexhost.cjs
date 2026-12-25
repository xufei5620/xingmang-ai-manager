const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const PROJECT_ROOT = path.resolve(__dirname, '..')
const CODEXHOST_RELATIVE_DIR = path.join('vendor', 'codexhost')
const OUTPUT_DIRECTORY_NAME = 'dist-codexhost'
const WORKER_OUTPUT_NAME = 'worker.cjs'
const MANIFEST_FILENAME = 'codexhost-manifest.json'
const WORKER_ENTRY_RELATIVE = path.join('runtime', 'worker.ts')

const BANNED_NATIVE_BINARY_RE = /(?:^|\/)@anthropic-ai\/claude-agent-sdk-(?:win32|darwin|linux)(?:[-/]|$)|\.(?:node|exe|dll|so|dylib)$/i

function toPosix(value) {
  return value.replaceAll('\\', '/')
}

function isWithinDirectory(candidatePath, directoryPath) {
  const realCandidate = fs.realpathSync(candidatePath)
  const realDirectory = fs.realpathSync(directoryPath)
  const normCandidate = (process.platform === 'win32' ? realCandidate.toLowerCase() : realCandidate).replace(/[\\/]+$/, '')
  const normDirectory = (process.platform === 'win32' ? realDirectory.toLowerCase() : realDirectory).replace(/[\\/]+$/, '')
  if (normCandidate === normDirectory) return true
  const prefix = normDirectory.endsWith(path.sep) ? normDirectory : `${normDirectory}${path.sep}`
  return normCandidate.startsWith(prefix)
}

function resolvePackageDirFromNodeModulesPath(resolvedPath) {
  const normalized = toPosix(resolvedPath)
  const marker = '/node_modules/'
  const idx = normalized.lastIndexOf(marker)
  if (idx < 0) return null
  const tail = normalized.slice(idx + marker.length)
  const segments = tail.split('/')
  const depth = segments[0]?.startsWith('@') ? 2 : 1
  if (segments.length <= depth || segments.slice(0, depth).some((part) => !part || part.startsWith('.'))) {
    return null
  }
  const packageName = segments.slice(0, depth).join('/')
  const packageDir = normalized.slice(0, idx + marker.length) + packageName
  return { packageName, packageDir }
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function assertNoNativeClaudeSdkPackages(codexhostDir) {
  const sdkScope = path.join(codexhostDir, 'node_modules', '@anthropic-ai')
  if (!fs.existsSync(sdkScope)) return
  for (const entry of fs.readdirSync(sdkScope)) {
    if (entry.toLowerCase().startsWith('claude-agent-sdk-')) {
      throw new Error(`禁止安装或打包平台原生二进制包: vendor/codexhost/node_modules/@anthropic-ai/${entry}`)
    }
  }
}

function assertCodexhostDependenciesReady(codexhostDir) {
  const modulesDir = path.join(codexhostDir, 'node_modules')
  if (!fs.existsSync(modulesDir)) {
    throw new Error('缺少 vendor/codexhost/node_modules，请先运行 npm ci --prefix vendor/codexhost --omit=optional --ignore-scripts')
  }
  assertNoNativeClaudeSdkPackages(codexhostDir)

  const lockPath = path.join(codexhostDir, 'package-lock.json')
  if (!fs.existsSync(lockPath)) {
    throw new Error('缺少 vendor/codexhost/package-lock.json')
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
  const lockPackages = lock.packages || {}

  for (const required of ['@anthropic-ai/claude-agent-sdk', 'diff', 'ws', 'zod', 'typescript']) {
    const pkgJsonPath = path.join(modulesDir, ...required.split('/'), 'package.json')
    if (!fs.existsSync(pkgJsonPath)) {
      throw new Error(`vendor/codexhost 缺少锁定依赖: ${required}`)
    }
    const installed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
    const locked = lockPackages[`node_modules/${required}`]
    if (locked?.version && installed.version !== locked.version) {
      throw new Error(`vendor/codexhost/${required} 版本不一致: 期望 ${locked.version}，实际 ${installed.version}`)
    }
  }
}

function compileCodexhostRuntime(codexhostDir, execRunner = null) {
  const tscBin = path.join(codexhostDir, 'node_modules', 'typescript', 'bin', 'tsc')
  if (!fs.existsSync(tscBin)) {
    throw new Error(`找不到 vendor/codexhost TypeScript 编译器: ${tscBin}`)
  }
  const runner = execRunner || ((cmd, args, opts) => execFileSync(cmd, args, opts))
  runner(process.execPath, [tscBin, '-b', 'tsconfig.runtime.json', '--pretty', 'false'], {
    cwd: codexhostDir,
    encoding: 'utf8',
    windowsHide: true,
    stdio: 'pipe',
  })
}

function collectBundledPackagesFromMetafile(metafileInputs, projectRoot, codexhostDir) {
  const codexhostModulesDir = path.join(codexhostDir, 'node_modules')
  const rootModulesDir = path.join(projectRoot, 'node_modules')
  const packages = new Map()

  for (const inputKey of Object.keys(metafileInputs || {})) {
    if (inputKey.includes(':')) continue
    const absInput = path.resolve(projectRoot, inputKey)
    const posixInput = toPosix(absInput)
    if (BANNED_NATIVE_BINARY_RE.test(posixInput)) {
      throw new Error(`codexhost worker 构建产物包含禁止的原生二进制文件: ${inputKey}`)
    }

    const pkg = resolvePackageDirFromNodeModulesPath(absInput)
    if (!pkg) {
      if (!isWithinDirectory(absInput, codexhostDir)) {
        throw new Error(`codexhost worker 不允许引用 vendor/codexhost 之外的模块: ${inputKey}`)
      }
      continue
    }

    if (BANNED_NATIVE_BINARY_RE.test(pkg.packageName)) {
      throw new Error(`codexhost worker 禁止打入平台原生包: ${pkg.packageName}`)
    }

    const absPkgDir = path.resolve(pkg.packageDir)
    if (fs.existsSync(rootModulesDir) && isWithinDirectory(absPkgDir, rootModulesDir)) {
      throw new Error(`codexhost worker 禁止回退解析根目录 node_modules: ${inputKey}`)
    }
    if (!isWithinDirectory(absPkgDir, codexhostModulesDir)) {
      throw new Error(`codexhost worker 依赖落在隔离目录之外: ${inputKey}`)
    }

    const pkgJsonPath = path.join(absPkgDir, 'package.json')
    if (!fs.existsSync(pkgJsonPath)) continue
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
    const key = `${pkgJson.name}@${pkgJson.version}`
    if (!packages.has(key)) {
      packages.set(key, {
        name: pkgJson.name,
        version: pkgJson.version,
        license: typeof pkgJson.license === 'string' ? pkgJson.license : 'UNKNOWN',
        directory: toPosix(path.relative(projectRoot, absPkgDir)),
      })
    }
  }

  return [...packages.values()].sort((left, right) => left.name.localeCompare(right.name, 'en'))
}

async function buildCodexhost(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || PROJECT_ROOT)
  const codexhostDir = path.join(projectRoot, CODEXHOST_RELATIVE_DIR)
  const outputDir = path.join(projectRoot, OUTPUT_DIRECTORY_NAME)
  const entryPath = path.join(codexhostDir, WORKER_ENTRY_RELATIVE)
  const outfile = path.join(outputDir, WORKER_OUTPUT_NAME)

  if (!fs.existsSync(entryPath)) {
    throw new Error(`找不到 CodexHost worker 入口: ${entryPath}`)
  }

  assertCodexhostDependenciesReady(codexhostDir)
  if (!options.skipCompile) {
    compileCodexhostRuntime(codexhostDir, options.execRunner || null)
  }

  const esbuild = options.esbuildModule || require('esbuild')
  const stagingDir = fs.mkdtempSync(path.join(projectRoot, '.dist-codexhost.staging-'))
  try {
    const stagedWorker = path.join(stagingDir, WORKER_OUTPUT_NAME)
    const buildResult = await esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      outfile: stagedWorker,
      metafile: true,
      tsconfig: path.join(codexhostDir, 'tsconfig.runtime.json'),
      absWorkingDir: projectRoot,
      banner: {
        js: 'const __xingmang_import_meta_url = require("node:url").pathToFileURL(__filename).href;',
      },
      define: {
        'import.meta.url': '__xingmang_import_meta_url',
      },
      logLevel: 'silent',
    })

    const bundledPackages = collectBundledPackagesFromMetafile(
      buildResult.metafile?.inputs || {},
      projectRoot,
      codexhostDir,
    )

    const workerBytesBuffer = fs.readFileSync(stagedWorker)
    const sourceManifestPath = path.join(codexhostDir, 'SOURCE.json')
    const sourceManifest = fs.existsSync(sourceManifestPath)
      ? JSON.parse(fs.readFileSync(sourceManifestPath, 'utf8'))
      : null

    const manifest = {
      schemaVersion: 1,
      workerFile: WORKER_OUTPUT_NAME,
      workerBytes: workerBytesBuffer.byteLength,
      workerSha256: sha256Buffer(workerBytesBuffer),
      upstream: sourceManifest?.upstream || null,
      bundledPackages,
    }
    fs.writeFileSync(
      path.join(stagingDir, MANIFEST_FILENAME),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    )

    fs.rmSync(outputDir, { recursive: true, force: true })
    fs.renameSync(stagingDir, outputDir)
    return {
      outputDir,
      workerPath: outfile,
      manifestPath: path.join(outputDir, MANIFEST_FILENAME),
      ...manifest,
    }
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true })
  }
}

if (require.main === module) {
  buildCodexhost()
    .then((result) => {
      console.log(
        `[build-codexhost] 已生成 ${toPosix(path.relative(PROJECT_ROOT, result.workerPath))} (${(result.workerBytes / 1024).toFixed(1)} KiB, bundledPackages=${result.bundledPackages.length})`,
      )
    })
    .catch((error) => {
      console.error(`[build-codexhost] ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    })
}

module.exports = {
  BANNED_NATIVE_BINARY_RE,
  CODEXHOST_RELATIVE_DIR,
  MANIFEST_FILENAME,
  OUTPUT_DIRECTORY_NAME,
  WORKER_OUTPUT_NAME,
  assertCodexhostDependenciesReady,
  assertNoNativeClaudeSdkPackages,
  buildCodexhost,
  collectBundledPackagesFromMetafile,
  compileCodexhostRuntime,
  resolvePackageDirFromNodeModulesPath,
  sha256Buffer,
}
