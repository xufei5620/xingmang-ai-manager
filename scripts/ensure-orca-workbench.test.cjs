const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  FORBIDDEN_UPSTREAM_SNIPPETS,
  ensureOrcaWorkbench,
  sha256NormalizedFile,
  verifyBuiltOrcaWorkbench,
} = require('./ensure-orca-workbench.cjs')

const tempDirs = []
function makeTempRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-ensure-orca-')))
  tempDirs.push(dir)
  return dir
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function seedValidBuiltRepo(options = {}) {
  const root = makeTempRepo()
  const inputsMap = {}
  const inputFiles = {
    'vendor/orca/src/main/xm-workbench.ts': options.workbenchTs ?? 'export const v = 1;\n',
    'vendor/orca/src/main/xm-backend-entry.ts': options.backendTs ?? 'export const b = 1;\n',
    'vendor/orca/config/xm/build-xm-workbench.mjs': 'export const build = true;\n',
    'vendor/orca/package.json': '{"name":"orca","engines":{"node":"24"}}\n',
    'vendor/orca/pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
  }
  for (const [rel, text] of Object.entries(inputFiles)) {
    const abs = path.join(root, ...rel.split('/'))
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text, 'utf8')
    // 哈希记录为 LF 规范化后的摘要，哪怕本地写盘是 CRLF 也能一致校验
    inputsMap[rel] = createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex')
  }

  const outDir = path.join(root, 'dist-orca', 'main')
  fs.mkdirSync(outDir, { recursive: true })
  const wbContent = options.wbBundle ?? '"use strict"; exports.XM_WORKBENCH_CONTRACT_VERSION = 1;\n'
  const beContent = options.beBundle ?? '"use strict"; console.log("ok");\n'
  fs.writeFileSync(path.join(outDir, 'xm-workbench.js'), wbContent, 'utf8')
  fs.writeFileSync(path.join(outDir, 'xm-backend-entry.js'), beContent, 'utf8')

  const filesMeta = {
    'xm-workbench.js': {
      bytes: Buffer.byteLength(wbContent),
      sha256: createHash('sha256').update(wbContent, 'utf8').digest('hex'),
    },
    'xm-backend-entry.js': {
      bytes: Buffer.byteLength(beContent),
      sha256: createHash('sha256').update(beContent, 'utf8').digest('hex'),
    },
  }
  const manifest = {
    schemaVersion: 1,
    target: 'xingmang-orca-workbench',
    decloudEnforced: true,
    files: filesMeta,
    inputs: inputsMap,
  }
  fs.writeFileSync(path.join(outDir, 'xm-workbench-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { root, outDir, manifest, filesMeta, inputsMap }
}

test('reuses up-to-date dist-orca/main on Node 22 without invoking build, including CRLF vs LF parity', () => {
  const { root } = seedValidBuiltRepo({ workbenchTs: 'export const v = 1;\r\n' })
  // sha256NormalizedFile 必须抹平 CRLF 与 LF 差异，保障 Linux artifact 在 Windows 下可直接复用
  assert.equal(
    sha256NormalizedFile(path.join(root, 'vendor', 'orca', 'src', 'main', 'xm-workbench.ts')),
    createHash('sha256').update('export const v = 1;\n', 'utf8').digest('hex'),
  )

  let buildCalls = 0
  const outcome = ensureOrcaWorkbench({
    repoRoot: root,
    runBuild: () => {
      buildCalls += 1
      throw new Error('SHOULD_NOT_BUILD_WHEN_FRESH')
    },
  })
  assert.equal(outcome.status, 'reused')
  assert.equal(buildCalls, 0)
})

test('detects modified source input and triggers rebuild; rejects Node 22 when stale and no Node 24 is provided', () => {
  const { root, outDir, filesMeta, inputsMap } = seedValidBuiltRepo()
  // 修改其中一个源码文件，使其与清单 inputs 指纹失配
  const newSource = 'export const v = 2;\n'
  fs.writeFileSync(path.join(root, 'vendor', 'orca', 'src', 'main', 'xm-workbench.ts'), newSource, 'utf8')

  assert.throws(() => verifyBuiltOrcaWorkbench(root), /源码已变更/)

  let rebuilt = false
  const outcome = ensureOrcaWorkbench({
    repoRoot: root,
    runBuild: () => {
      rebuilt = true
      const nextInputs = {
        ...inputsMap,
        'vendor/orca/src/main/xm-workbench.ts': createHash('sha256').update(newSource, 'utf8').digest('hex'),
      }
      fs.writeFileSync(
        path.join(outDir, 'xm-workbench-manifest.json'),
        JSON.stringify({
          schemaVersion: 1,
          target: 'xingmang-orca-workbench',
          decloudEnforced: true,
          files: filesMeta,
          inputs: nextInputs,
        }),
        'utf8',
      )
      return { nodeVersion: 'v24.23.0', pnpmVersion: '12.18.0' }
    },
  })
  assert.equal(rebuilt, true)
  assert.equal(outcome.status, 'built')

  // 缺失 dist-orca 且不传有效 Node 24 时必须明确拒绝，并给出可照抄命令与文档入口，绝不静默跳过
  const staleMissing = makeTempRepo()
  assert.throws(
    () =>
      ensureOrcaWorkbench({
        repoRoot: staleMissing,
        env: {},
        readNodeVersion: () => 'v22.20.0',
      }),
    (err) => {
      const msg = err instanceof Error ? err.message : String(err)
      assert.match(msg, /Node 24/)
      assert.match(msg, /npx --yes pnpm@12\.18\.0 install --frozen-lockfile --ignore-scripts/)
      assert.match(msg, /node scripts\/build-orca-workbench\.cjs/)
      assert.match(msg, /PowerShell/)
      assert.match(msg, /AGENTS\.md/)
      assert.match(msg, /docs\/CLOUD-SANDBOX\.md/)
      return true
    },
  )
})

test('rejects tampered bundle bytes, upstream leak snippets, unexpected index.js, or extra files/dirs under dist-orca', () => {
  const tampered = seedValidBuiltRepo()
  fs.writeFileSync(path.join(tampered.outDir, 'xm-workbench.js'), '"use strict"; // swapped\n', 'utf8')
  assert.throws(() => verifyBuiltOrcaWorkbench(tampered.root), /SHA-256 不一致/)

  const leaked = seedValidBuiltRepo({
    wbBundle: `"use strict"; const leak = "${FORBIDDEN_UPSTREAM_SNIPPETS[0]}";\n`,
  })
  assert.throws(() => verifyBuiltOrcaWorkbench(leaked.root), /禁止的上游桌面入口/)

  const extraIndex = seedValidBuiltRepo()
  fs.writeFileSync(path.join(extraIndex.outDir, 'index.js'), 'bad\n', 'utf8')
  assert.throws(() => verifyBuiltOrcaWorkbench(extraIndex.root), /index\.js/)

  const extraInMain = seedValidBuiltRepo()
  fs.writeFileSync(path.join(extraInMain.outDir, 'extra.js'), 'bad\n', 'utf8')
  assert.throws(() => verifyBuiltOrcaWorkbench(extraInMain.root), /多余文件.*dist-orca\/main\/extra\.js/)

  const extraTopLevel = seedValidBuiltRepo()
  fs.writeFileSync(path.join(extraTopLevel.root, 'dist-orca', 'extra.js'), 'bad\n', 'utf8')
  assert.throws(() => verifyBuiltOrcaWorkbench(extraTopLevel.root), /多余文件.*dist-orca\/extra\.js/)

  const extraSubdir = seedValidBuiltRepo()
  const extraPreloadDir = path.join(extraSubdir.root, 'dist-orca', 'preload')
  fs.mkdirSync(extraPreloadDir, { recursive: true })
  fs.writeFileSync(path.join(extraPreloadDir, 'bridge.js'), 'bad\n', 'utf8')
  assert.throws(() => verifyBuiltOrcaWorkbench(extraSubdir.root), /多余目录.*dist-orca\/preload/)

  // 测试 build-xm-workbench.mjs 与 ensure-orca-workbench.cjs 使用同一个禁词数组真相源
  assert.ok(FORBIDDEN_UPSTREAM_SNIPPETS.includes('https://stably.ai'))
  assert.ok(FORBIDDEN_UPSTREAM_SNIPPETS.includes('handleOpenWorkspaceFile'))
})
