const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { runOrcaWorkbenchBuild } = require('./build-orca-workbench.cjs')

const defaultRepoRoot = path.resolve(__dirname, '..')
const FORBIDDEN_UPSTREAM_SNIPPETS = Object.freeze(
  require('../vendor/orca/config/xm/forbidden-snippets.json'),
)
const EXPECTED_BUNDLE_FILES = Object.freeze(['xm-workbench.js', 'xm-backend-entry.js'])
const REQUIRED_MANIFEST_INPUTS = Object.freeze([
  'vendor/orca/src/main/xm-workbench.ts',
  'vendor/orca/src/main/xm-backend-entry.ts',
  'vendor/orca/config/xm/build-xm-workbench.mjs',
])

function toPosix(value) {
  return value.replaceAll('\\', '/')
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function sha256NormalizedFile(filePath) {
  const normalized = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

function assertNoForbiddenSnippetsInSource(sourceText, label) {
  for (const snippet of FORBIDDEN_UPSTREAM_SNIPPETS) {
    if (sourceText.includes(snippet)) {
      throw new Error(`${label} 包含禁止的上游桌面入口或未去云端点标记: ${snippet}`)
    }
  }
}

function assertSafeRelativeInputPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0') || relPath.includes('\\')) {
    throw new Error(`xm-workbench-manifest.json inputs 包含非法路径: ${JSON.stringify(relPath)}`)
  }
  if (path.posix.isAbsolute(relPath)) {
    throw new Error(`xm-workbench-manifest.json inputs 不允许绝对路径: ${relPath}`)
  }
  const normalized = path.posix.normalize(relPath)
  if (normalized !== relPath || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`xm-workbench-manifest.json inputs 路径越界或未规范化: ${relPath}`)
  }
}

function isWithinDirectory(candidateRealPath, dirRealPath) {
  const normCandidate = (process.platform === 'win32' ? candidateRealPath.toLowerCase() : candidateRealPath).replace(/[\\/]+$/, '')
  const normDir = (process.platform === 'win32' ? dirRealPath.toLowerCase() : dirRealPath).replace(/[\\/]+$/, '')
  if (normCandidate === normDir) return true
  const prefix = normDir.endsWith(path.sep) ? normDir : normDir + path.sep
  return normCandidate.startsWith(prefix)
}

function verifyBuiltOrcaWorkbench(repoRoot = defaultRepoRoot) {
  const realRepoRoot = fs.realpathSync(path.resolve(repoRoot))
  const outDir = path.join(realRepoRoot, 'dist-orca', 'main')
  const manifestPath = path.join(outDir, 'xm-workbench-manifest.json')
  const forbiddenIndex = path.join(outDir, 'index.js')

  if (fs.existsSync(forbiddenIndex)) {
    throw new Error('dist-orca/main 中禁止出现上游桌面入口 index.js')
  }
  if (!fs.existsSync(manifestPath) || fs.lstatSync(manifestPath).isSymbolicLink() || !fs.lstatSync(manifestPath).isFile()) {
    throw new Error('缺少 dist-orca/main/xm-workbench-manifest.json，请先在 Node 24 下构建 vendor/orca')
  }

  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    throw new Error('dist-orca/main/xm-workbench-manifest.json 不是有效的 JSON')
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('xm-workbench-manifest.json 根对象无效')
  }
  if (manifest.schemaVersion !== 1 || manifest.target !== 'xingmang-orca-workbench' || manifest.decloudEnforced !== true) {
    throw new Error('xm-workbench-manifest.json 元数据字段或去云标记无效')
  }
  if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    throw new Error('xm-workbench-manifest.json 缺少 files 记录')
  }

  const outputKeys = Object.keys(manifest.files).sort()
  const expectedSorted = [...EXPECTED_BUNDLE_FILES].sort()
  if (JSON.stringify(outputKeys) !== JSON.stringify(expectedSorted)) {
    throw new Error(`xm-workbench-manifest.json files 名单不匹配：期望 ${expectedSorted.join(', ')}，实际 ${outputKeys.join(', ')}`)
  }

  for (const fileName of EXPECTED_BUNDLE_FILES) {
    const absFile = path.join(outDir, fileName)
    if (!fs.existsSync(absFile)) {
      throw new Error(`缺少 dist-orca/main/${fileName}`)
    }
    const stat = fs.lstatSync(absFile)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) {
      throw new Error(`dist-orca/main/${fileName} 必须是非空普通文件`)
    }
    const bytes = fs.readFileSync(absFile)
    const declared = manifest.files[fileName]
    if (!declared || typeof declared !== 'object' || declared.bytes !== bytes.length || declared.sha256 !== sha256Buffer(bytes)) {
      throw new Error(`dist-orca/main/${fileName} 与 xm-workbench-manifest.json 大小或 SHA-256 不一致`)
    }
    assertNoForbiddenSnippetsInSource(bytes.toString('utf8'), `dist-orca/main/${fileName}`)
  }

  if (!manifest.inputs || typeof manifest.inputs !== 'object' || Array.isArray(manifest.inputs)) {
    throw new Error('xm-workbench-manifest.json 缺少 inputs 源码指纹表，请重新构建 dist-orca/main')
  }
  const inputEntries = Object.entries(manifest.inputs)
  if (inputEntries.length === 0) {
    throw new Error('xm-workbench-manifest.json inputs 不能为空')
  }
  for (const requiredRel of REQUIRED_MANIFEST_INPUTS) {
    if (!Object.hasOwn(manifest.inputs, requiredRel)) {
      throw new Error(`xm-workbench-manifest.json inputs 缺少必需入口文件: ${requiredRel}`)
    }
  }

  for (const [relPath, expectedSha] of inputEntries) {
    assertSafeRelativeInputPath(relPath)
    if (typeof expectedSha !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new Error(`xm-workbench-manifest.json inputs[${relPath}] SHA-256 格式无效`)
    }
    const absInput = path.join(realRepoRoot, ...relPath.split('/'))
    if (!fs.existsSync(absInput) || !fs.lstatSync(absInput).isFile()) {
      throw new Error(`Orca 工作台已过期：输入文件不存在 (${relPath})`)
    }
    const realInput = fs.realpathSync(absInput)
    if (!isWithinDirectory(realInput, realRepoRoot)) {
      throw new Error(`Orca 工作台输入文件越界: ${relPath}`)
    }
    const actualSha = sha256NormalizedFile(realInput)
    if (actualSha !== expectedSha) {
      throw new Error(`Orca 工作台产物已过期，源码已变更 (${relPath})`)
    }
  }

  return { valid: true, outDir, manifest }
}

function ensureOrcaWorkbench(options = {}) {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : defaultRepoRoot
  const verifier = options.verifyBuilt || verifyBuiltOrcaWorkbench
  const builder = options.runBuild || runOrcaWorkbenchBuild

  try {
    const reused = verifier(repoRoot)
    return { status: 'reused', outDir: reused.outDir, manifest: reused.manifest }
  } catch (staleError) {
    const staleReason = staleError instanceof Error ? staleError.message : String(staleError)
    const buildResult = builder({
      orcaDir: path.join(repoRoot, 'vendor', 'orca'),
      env: options.env || process.env,
      readNodeVersion: options.readNodeVersion || null,
      readPnpmVersion: options.readPnpmVersion || null,
      execRunner: options.execRunner || null,
    })
    const verified = verifier(repoRoot)
    return {
      status: 'built',
      staleReason,
      buildResult,
      outDir: verified.outDir,
      manifest: verified.manifest,
    }
  }
}

if (require.main === module) {
  try {
    const outcome = ensureOrcaWorkbench()
    const msg = outcome.status === 'reused'
      ? `[ensure-orca-workbench] 复用最新的 dist-orca/main（${Object.keys(outcome.manifest.inputs).length} 个输入文件指纹一致）`
      : `[ensure-orca-workbench] 已重新构建 dist-orca/main（触发原因：${outcome.staleReason}）`
    console.log(msg)
  } catch (error) {
    console.error(`[ensure-orca-workbench] 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

module.exports = {
  EXPECTED_BUNDLE_FILES,
  FORBIDDEN_UPSTREAM_SNIPPETS,
  REQUIRED_MANIFEST_INPUTS,
  assertNoForbiddenSnippetsInSource,
  ensureOrcaWorkbench,
  sha256NormalizedFile,
  verifyBuiltOrcaWorkbench,
}
