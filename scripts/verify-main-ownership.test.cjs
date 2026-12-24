const assert = require('node:assert/strict')
const fs = require('node:fs')
const { builtinModules } = require('node:module')
const path = require('node:path')
const test = require('node:test')

const repoRoot = path.resolve(__dirname, '..')

function walkCodeFiles(dir) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist-orca' || entry.name === 'dist-electron') continue
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkCodeFiles(abs))
    } else if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)) {
      out.push(abs)
    }
  }
  return out
}

const nodeBuiltins = new Set(builtinModules.flatMap((m) => [m, m.startsWith('node:') ? m.slice(5) : `node:${m}`]))

test('root entry ownership remains solely in electron/platform/entry.ts -> desktop-entry.ts -> electron/main.ts', () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  assert.equal(rootPkg.main, 'dist-electron/platform/entry.js')

  const entrySource = fs.readFileSync(path.join(repoRoot, 'electron', 'platform', 'entry.ts'), 'utf8')
  assert.match(entrySource, /require\(['"]\.\/desktop-entry['"]\)/)

  const desktopEntrySource = fs.readFileSync(path.join(repoRoot, 'electron', 'platform', 'desktop-entry.ts'), 'utf8')
  assert.match(desktopEntrySource, /require\(['"]\.\.\/main['"]\)/)
})

test('electron/ and xingmang/ are free of direct vendor/ source imports and dynamic script execution (new Function / eval / vm)', () => {
  const forbiddenDynamic = [
    { label: 'new Function', re: /\bnew\s+Function\s*\(/ },
    { label: 'eval()', re: /\beval\s*\(/ },
    { label: 'node:vm', re: /['"]node:vm['"]|from\s+['"]vm['"]|require\(['"]vm['"]\)/ },
    { label: 'model-runtime script', re: /model-runtime\/src\/script/ },
  ]
  const vendorImportRe = /(?:from|import|require)\s*\(?['"`](?:\.\.?\/)*vendor\//

  for (const area of ['electron', 'xingmang']) {
    for (const file of walkCodeFiles(path.join(repoRoot, area))) {
      const rel = path.relative(repoRoot, file).replaceAll('\\', '/')
      const source = fs.readFileSync(file, 'utf8')
      for (const rule of forbiddenDynamic) {
        assert.equal(rule.re.test(source), false, `${rel} 不允许出现 ${rule.label}`)
      }
      assert.equal(vendorImportRe.test(source), false, `${rel} 严禁直接导入 vendor/ 源码树`)
    }
  }
})

test('xingmang/core stays pure (0 Node or Electron imports) and in sync with electron/adapters/orca.ts', () => {
  const coreFiles = walkCodeFiles(path.join(repoRoot, 'xingmang', 'core'))
  assert.ok(coreFiles.length > 0, 'xingmang/core 必须存在核心契约文件')

  const importRe = /(?:import|export)\s+[^'"]*?\sfrom\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const file of coreFiles) {
    const rel = path.relative(repoRoot, file).replaceAll('\\', '/')
    const source = fs.readFileSync(file, 'utf8')
    importRe.lastIndex = 0
    let match
    while ((match = importRe.exec(source)) !== null) {
      const spec = match[1] || match[2]
      assert.equal(spec === 'electron' || nodeBuiltins.has(spec), false, `${rel} 禁止引入 Node/Electron 模块: ${spec}`)
    }
  }

  const coreContract = fs.readFileSync(path.join(repoRoot, 'xingmang', 'core', 'workbench-contract.ts'), 'utf8')
  const adapterSource = fs.readFileSync(path.join(repoRoot, 'electron', 'adapters', 'orca.ts'), 'utf8')

  const coreVer = coreContract.match(/WORKBENCH_CONTRACT_VERSION\s*=\s*(\d+)/)
  const adapterVer = adapterSource.match(/ORCA_WORKBENCH_CONTRACT_VERSION\s*=\s*(\d+)/)
  assert.ok(coreVer && adapterVer, '必须定义契约版本号')
  assert.equal(coreVer[1], adapterVer[1], 'xingmang/core 与 electron/adapters/orca.ts 契约版本号必须一致')

  const parseList = (text, name) => {
    const m = text.match(new RegExp(`${name}\\s*=\\s*\\[([\\s\\S]*?)\\]`))
    assert.ok(m, `缺少 ${name}`)
    return [...m[1].matchAll(/'([^']+)'/g)].map((item) => item[1])
  }
  assert.deepEqual(
    parseList(adapterSource, 'orcaRemoteFeatureIds'),
    parseList(coreContract, 'V1_REMOTE_FEATURE_IDS'),
    '五项远端开关常量必须与主控定稿完全一致',
  )

  const remoteFeaturesSource = fs.readFileSync(path.join(repoRoot, 'electron', 'remote-features.ts'), 'utf8')
  for (const id of parseList(coreContract, 'V1_REMOTE_FEATURE_IDS')) {
    assert.ok(remoteFeaturesSource.includes(`'${id}'`), `electron/remote-features.ts 必须收录开关 ${id}`)
  }
})

test('orca workbench entrypoints isolate upstream index.ts and built dist-orca omits desktop index.js', () => {
  for (const rel of ['vendor/orca/src/main/xm-workbench.ts', 'vendor/orca/src/main/xm-backend-entry.ts']) {
    const source = fs.readFileSync(path.join(repoRoot, rel), 'utf8')
    assert.equal(/(?:from|import|require)\s*\(?['"`]\.\/index['"`]/.test(source), false, `${rel} 严禁导入上游桌面主入口 ./index`)
  }

  const distOrcaMain = path.join(repoRoot, 'dist-orca', 'main')
  if (fs.existsSync(distOrcaMain)) {
    assert.equal(fs.existsSync(path.join(distOrcaMain, 'index.js')), false, 'dist-orca/main 严禁存在上游 index.js')
    assert.equal(fs.existsSync(path.join(distOrcaMain, 'xm-workbench.js')), true, 'dist-orca/main 缺少 xm-workbench.js')
    assert.equal(fs.existsSync(path.join(distOrcaMain, 'xm-backend-entry.js')), true, 'dist-orca/main 缺少 xm-backend-entry.js')
    const bundle = require(path.join(distOrcaMain, 'xm-workbench.js'))
    assert.equal(bundle.XM_WORKBENCH_CONTRACT_VERSION, 1)
    assert.equal(typeof bundle.mount, 'function')
    assert.ok(Array.isArray(bundle.XM_WORKBENCH_HELPER_REGISTRY) && bundle.XM_WORKBENCH_HELPER_REGISTRY.length >= 1)
    assert.equal(bundle.XM_WORKBENCH_HELPER_REGISTRY.every((entry) => entry.startedBeforeLogin === false), true)
  }
})

test('xingmang/core stays free of credentials, spend caps/estimates, and color layout fields', () => {
  const coreFiles = walkCodeFiles(path.join(repoRoot, 'xingmang', 'core'))
  const forbiddenGuards = [
    { label: 'credential identifier', re: /\b(?:apiKey|accessToken|refreshToken|cookie|password|secret|authorization)\b/i },
    { label: 'spend-cap or cost-estimate field', re: /\b(?:maxSpend|spendCap|estimatedCost|estimatedFee|costEstimate)\b/i },
    { label: 'layout color field', re: /(?:^|[\s{,])color\s*[?:]/m },
  ]
  for (const file of coreFiles) {
    const rel = path.relative(repoRoot, file).replaceAll('\\', '/')
    const source = fs.readFileSync(file, 'utf8')
    for (const guard of forbiddenGuards) {
      assert.equal(guard.re.test(source), false, `${rel} 不允许包含 ${guard.label}`)
    }
  }
})
