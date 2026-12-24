const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { pathToFileURL } = require('node:url')

const {
  EXPECTED_ORCA_NODE_MAJOR,
  EXPECTED_ORCA_PNPM_VERSION,
  assertSubtreeEsbuildReady,
  resolveOrcaNodeBinary,
  runOrcaWorkbenchBuild,
  verifyOrcaPnpmVersion,
} = require('./build-orca-workbench.cjs')

const tempDirs = []
function makeTempTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-orca-build-test-'))
  tempDirs.push(dir)
  return dir
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function seedMinimalTree(rootDir, options = {}) {
  const orcaDir = path.join(rootDir, 'vendor', 'orca')
  fs.mkdirSync(orcaDir, { recursive: true })
  fs.writeFileSync(
    path.join(orcaDir, 'package.json'),
    JSON.stringify({
      name: 'orca-test-subtree',
      engines: { node: options.enginesNode ?? '24' },
      packageManager:
        options.packageManager ??
        'pnpm@12.18.0+sha512.9d7882d5dc82147ecfc4e062aa34834e0ad0296710a1837a1115ae012127d36b7109e321ac1598a1dd0a65597681b1e99917e12ed0d749eae91187943363beb3',
    }),
    'utf8',
  )
  fs.writeFileSync(
    path.join(orcaDir, 'pnpm-lock.yaml'),
    `lockfileVersion: '9.0'\nimporters:\n  '.':\n    devDependencies:\n      esbuild:\n        specifier: ^0.28.2\n        version: ${options.lockedEsbuild ?? '0.28.2'}\n`,
    'utf8',
  )

  // 根 node_modules 放一个故意冲突的版本（0.28.1），证明绝不会向上回退命中根目录依赖
  const rootEsbuildDir = path.join(rootDir, 'node_modules', 'esbuild')
  fs.mkdirSync(rootEsbuildDir, { recursive: true })
  fs.writeFileSync(path.join(rootEsbuildDir, 'package.json'), JSON.stringify({ name: 'esbuild', version: '0.28.1', main: 'index.js' }), 'utf8')
  fs.writeFileSync(path.join(rootEsbuildDir, 'index.js'), 'export async function build() { throw new Error("ROOT_ESBUILD_MUST_NOT_RUN") }\n', 'utf8')

  if (options.withSubtreeEsbuild !== false) {
    const subModulesDir = path.join(orcaDir, 'node_modules')
    const subEsbuildDir = path.join(subModulesDir, 'esbuild')
    fs.mkdirSync(subEsbuildDir, { recursive: true })
    if (options.withModulesStamp !== false) {
      fs.writeFileSync(path.join(subModulesDir, '.modules.yaml'), 'storeDir: local\n', 'utf8')
    }
    fs.writeFileSync(
      path.join(subEsbuildDir, 'package.json'),
      JSON.stringify({ name: 'esbuild', version: options.subtreeEsbuildVersion ?? '0.28.2', main: 'index.js' }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(subEsbuildDir, 'index.js'),
      options.subtreeEsbuildSymlinkTarget
        ? ''
        : 'module.exports = { version: "0.28.2", async build() { return {} } };\n',
      'utf8',
    )
  }

  return { rootDir, orcaDir }
}

test('2632-9: rejects non-Node-24 or non-pnpm-12.18.0 toolchains explicitly', () => {
  assert.throws(
    () => resolveOrcaNodeBinary({}, () => 'v22.20.0'),
    new RegExp(`Node ${EXPECTED_ORCA_NODE_MAJOR}`),
  )
  assert.throws(
    () => resolveOrcaNodeBinary({}, () => 'v26.15.1'),
    new RegExp(`Node ${EXPECTED_ORCA_NODE_MAJOR}`),
  )
  assert.deepEqual(
    resolveOrcaNodeBinary({ XINGMANG_ORCA_NODE: 'node24-bin' }, (bin) => {
      assert.equal(bin, 'node24-bin')
      return 'v24.23.0'
    }),
    { binary: 'node24-bin', version: 'v24.23.0' },
  )

  assert.throws(
    () => verifyOrcaPnpmVersion({ npm_config_user_agent: 'npm/10.9.0 node/v22.0.0' }, () => '11.24.0'),
    new RegExp(`pnpm@${EXPECTED_ORCA_PNPM_VERSION}`),
  )
  assert.throws(
    () => verifyOrcaPnpmVersion({ npm_config_user_agent: 'pnpm/12.6.0 node/v24.0.0' }),
    new RegExp(`pnpm@${EXPECTED_ORCA_PNPM_VERSION}`),
  )
  assert.equal(
    verifyOrcaPnpmVersion({ npm_config_user_agent: 'pnpm/12.18.0 npm/? node/v24.23.0' }),
    '12.18.0',
  )
})

test('2632-9: refuses falling back to root esbuild@0.28.1 when vendor/orca/node_modules is missing or mismatched', async () => {
  const realBuildModPath = path.resolve(__dirname, '..', 'vendor', 'orca', 'config', 'xm', 'build-xm-workbench.mjs')
  const { verifyOrcaBuildToolchain } = await import(pathToFileURL(realBuildModPath).href)

  // 1. 仅根 node_modules 就绪、子树未安装依赖：必须明确失败，绝不静默拿到根 0.28.1
  const rootOnly = seedMinimalTree(makeTempTree(), { withSubtreeEsbuild: false })
  assert.throws(() => assertSubtreeEsbuildReady(rootOnly.orcaDir), /拒绝回退到根目录/)
  assert.throws(
    () =>
      verifyOrcaBuildToolchain({
        orcaDir: rootOnly.orcaDir,
        repoRoot: rootOnly.rootDir,
        nodeVersion: 'v24.23.0',
        env: { npm_config_user_agent: 'pnpm/12.18.0' },
      }),
    /严禁回退使用根目录 node_modules/,
  )

  // 2. 子树 esbuild 版本不匹配锁文件（例如被篡改/污染成 0.28.1）：明确失败
  const wrongVersion = seedMinimalTree(makeTempTree(), { subtreeEsbuildVersion: '0.28.1' })
  assert.throws(() => assertSubtreeEsbuildReady(wrongVersion.orcaDir), /0\.28\.2.*0\.28\.1/)
  assert.throws(
    () =>
      verifyOrcaBuildToolchain({
        orcaDir: wrongVersion.orcaDir,
        repoRoot: wrongVersion.rootDir,
        nodeVersion: 'v24.23.0',
        env: { npm_config_user_agent: 'pnpm/12.18.0' },
      }),
    /0\.28\.2.*0\.28\.1/,
  )

  // 3. 齐备 Node 24 + pnpm@12.18.0 + vendor/orca/node_modules/esbuild@0.28.2：只解析子树版本，绝不落入根 node_modules
  const fullTree = seedMinimalTree(makeTempTree())
  const verified = verifyOrcaBuildToolchain({
    orcaDir: fullTree.orcaDir,
    repoRoot: fullTree.rootDir,
    nodeVersion: 'v24.23.0',
    env: { npm_config_user_agent: 'pnpm/12.18.0' },
  })
  assert.equal(verified.esbuildVersion, '0.28.2')
  assert.equal(verified.expectedNodeMajor, 24)
  assert.equal(verified.pnpmVersion, '12.18.0')
  assert.ok(verified.resolvedEsbuildMain.startsWith(fs.realpathSync(fullTree.orcaDir)))

  let executed = false
  const runnerResult = runOrcaWorkbenchBuild({
    orcaDir: fullTree.orcaDir,
    env: { XINGMANG_ORCA_NODE: 'node24-bin' },
    readNodeVersion: () => 'v24.23.0',
    readPnpmVersion: () => '12.18.0',
    execRunner: (cmd, args) => {
      executed = true
      assert.equal(cmd, 'node24-bin')
      assert.equal(args.length, 1)
    },
  })
  assert.equal(executed, true)
  assert.deepEqual(runnerResult, { nodeVersion: 'v24.23.0', pnpmVersion: '12.18.0' })
})
