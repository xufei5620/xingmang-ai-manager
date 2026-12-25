'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const {
  POSTTEST_SCRIPTS_LIST,
  TEST_SCRIPTS_LIST,
  assertScriptTestListSorted,
  buildNodeTestArgs,
  compareSuiteNames,
  listAllScriptTestSuites,
  parseCliArgs,
  readScriptTestList,
  runScriptTests,
} = require('./run-script-tests.cjs')

const repoRoot = path.resolve(__dirname, '..')
const tempDirs = []

function makeTempRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-script-list-')))
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
  tempDirs.push(dir)
  return dir
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('readScriptTestList ignores blank and comment lines, preserves order, and rejects invalid/duplicate/missing entries', () => {
  const root = makeTempRepo()
  fs.writeFileSync(path.join(root, 'scripts', 'alpha.test.cjs'), '// ok\n', 'utf8')
  fs.writeFileSync(path.join(root, 'scripts', 'beta.test.cjs'), '// ok\n', 'utf8')

  const validList = path.join(root, 'scripts', 'valid.list')
  fs.writeFileSync(
    validList,
    '# leading comment\n\n  scripts/beta.test.cjs  \r\n# mid comment\nscripts/alpha.test.cjs\n\n',
    'utf8',
  )
  assert.deepEqual(readScriptTestList('scripts/valid.list', { repoRoot: root }), [
    'scripts/beta.test.cjs',
    'scripts/alpha.test.cjs',
  ])

  const emptyList = path.join(root, 'scripts', 'empty.list')
  fs.writeFileSync(emptyList, '# only comments\n\n   \n', 'utf8')
  assert.throws(() => readScriptTestList('scripts/empty.list', { repoRoot: root }), /不能为空/)

  const dupList = path.join(root, 'scripts', 'dup.list')
  fs.writeFileSync(dupList, 'scripts/alpha.test.cjs\nscripts/alpha.test.cjs\n', 'utf8')
  assert.throws(() => readScriptTestList('scripts/dup.list', { repoRoot: root }), /重复套件/)

  for (const badLine of [
    '../outside.test.cjs',
    'scripts/sub/nested.test.cjs',
    'scripts/bad.test.mjs',
    'scripts/has space.test.cjs',
    'e2e/smoke.test.cjs',
  ]) {
    const badList = path.join(root, 'scripts', 'bad.list')
    fs.writeFileSync(badList, `${badLine}\n`, 'utf8')
    assert.throws(() => readScriptTestList('scripts/bad.list', { repoRoot: root }), /格式非法/)
  }

  const missingTargetList = path.join(root, 'scripts', 'missing.list')
  fs.writeFileSync(missingTargetList, 'scripts/does-not-exist.test.cjs\n', 'utf8')
  assert.throws(() => readScriptTestList('scripts/missing.list', { repoRoot: root }), /找不到测试文件/)
})

test('parseCliArgs and runScriptTests invoke process.execPath without shell:true and forward extra args & exit status', () => {
  assert.deepEqual(parseCliArgs(['--concurrency', '1', 'scripts/test-scripts.list']), {
    concurrency: 1,
    manifestPath: 'scripts/test-scripts.list',
    extraArgs: [],
  })
  assert.deepEqual(parseCliArgs(['scripts/posttest-scripts.list', '--', '--test-name-pattern=foo']), {
    concurrency: null,
    manifestPath: 'scripts/posttest-scripts.list',
    extraArgs: ['--test-name-pattern=foo'],
  })
  assert.throws(() => parseCliArgs(['--concurrency', '0', 'scripts/test-scripts.list']), /正整数/)
  assert.throws(() => parseCliArgs(['--concurrency']), /缺少整数值/)
  assert.throws(() => parseCliArgs([]), /用法/)

  assert.deepEqual(
    buildNodeTestArgs({ suites: ['scripts/a.test.cjs'], concurrency: 1, extraArgs: ['--test-name-pattern=bar'] }),
    ['--test', '--test-concurrency=1', '--test-name-pattern=bar', 'scripts/a.test.cjs'],
  )

  const root = makeTempRepo()
  fs.writeFileSync(path.join(root, 'scripts', 'one.test.cjs'), '// 1\n', 'utf8')
  fs.writeFileSync(path.join(root, 'scripts', 'two.test.cjs'), '// 2\n', 'utf8')
  fs.writeFileSync(path.join(root, 'scripts', 'suite.list'), 'scripts/one.test.cjs\nscripts/two.test.cjs\n', 'utf8')

  const calls = []
  const exitOk = runScriptTests(['--concurrency', '1', 'scripts/suite.list', '--test-name-pattern=hello'], {
    repoRoot: root,
    spawn: (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      return { status: 0, signal: null, error: null }
    },
  })
  assert.equal(exitOk, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, process.execPath)
  assert.deepEqual(calls[0].args, [
    '--test',
    '--test-concurrency=1',
    '--test-name-pattern=hello',
    'scripts/one.test.cjs',
    'scripts/two.test.cjs',
  ])
  assert.equal(calls[0].opts.cwd, root)
  assert.equal(calls[0].opts.stdio, 'inherit')
  assert.equal(calls[0].opts.shell, undefined)

  const exitFail = runScriptTests(['scripts/suite.list'], {
    repoRoot: root,
    spawn: () => ({ status: 3, signal: null, error: null }),
  })
  assert.equal(exitFail, 3)

  const exitSignal = runScriptTests(['scripts/suite.list'], {
    repoRoot: root,
    spawn: () => ({ status: null, signal: 'SIGTERM', error: null }),
  })
  assert.equal(exitSignal, 1)
})

test('assertScriptTestListSorted enforces ASCII alphabetical order and points to exact insert position', () => {
  assert.equal(compareSuiteNames('scripts/a.test.cjs', 'scripts/b.test.cjs'), -1)
  assert.equal(compareSuiteNames('scripts/b.test.cjs', 'scripts/a.test.cjs'), 1)
  assert.equal(compareSuiteNames('scripts/a.test.cjs', 'scripts/a.test.cjs'), 0)

  assert.doesNotThrow(() => assertScriptTestListSorted([], TEST_SCRIPTS_LIST))
  assert.doesNotThrow(() => assertScriptTestListSorted(['scripts/a.test.cjs'], TEST_SCRIPTS_LIST))
  assert.doesNotThrow(() =>
    assertScriptTestListSorted(
      ['scripts/a.test.cjs', 'scripts/b.test.cjs', 'scripts/c.test.cjs'],
      TEST_SCRIPTS_LIST,
    ),
  )

  assert.throws(
    () =>
      assertScriptTestListSorted(
        ['scripts/a.test.cjs', 'scripts/c.test.cjs', 'scripts/b.test.cjs'],
        TEST_SCRIPTS_LIST,
      ),
    /scripts\/b\.test\.cjs.*应插在 scripts\/a\.test\.cjs 后面/,
  )

  assert.throws(
    () =>
      assertScriptTestListSorted(
        ['scripts/b.test.cjs', 'scripts/a.test.cjs'],
        POSTTEST_SCRIPTS_LIST,
      ),
    /scripts\/a\.test\.cjs.*应插在清单第一行（scripts\/b\.test\.cjs 之前）/,
  )
})

test('real repository manifests hold disjoint sorted existing suites and package.json wires test:scripts cleanly', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  assert.equal(packageJson.scripts['test:scripts'], `node scripts/run-script-tests.cjs --concurrency 1 ${TEST_SCRIPTS_LIST}`)
  assert.equal(packageJson.scripts['posttest:scripts'], `node scripts/run-script-tests.cjs ${POSTTEST_SCRIPTS_LIST}`)

  const { testScripts, posttestScripts, all } = listAllScriptTestSuites(repoRoot)
  assert.ok(testScripts.includes('scripts/run-script-tests.test.cjs'))
  assert.ok(posttestScripts.includes('scripts/self-check.test.cjs'))
  assert.equal(new Set(all).size, testScripts.length + posttestScripts.length, 'test-scripts.list 与 posttest-scripts.list 不能重复包含同一套件')
  assertScriptTestListSorted(testScripts, TEST_SCRIPTS_LIST)
  assertScriptTestListSorted(posttestScripts, POSTTEST_SCRIPTS_LIST)
})
