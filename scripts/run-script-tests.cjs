'use strict'

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const defaultRepoRoot = path.resolve(__dirname, '..')
const TEST_SCRIPTS_LIST = 'scripts/test-scripts.list'
const POSTTEST_SCRIPTS_LIST = 'scripts/posttest-scripts.list'
const ALLOWED_SUITE_LINE = /^scripts\/[A-Za-z0-9._-]+\.test\.cjs$/

function isWithinDirectory(candidateRealPath, dirRealPath) {
  const normCandidate = (process.platform === 'win32' ? candidateRealPath.toLowerCase() : candidateRealPath).replace(/[\\/]+$/, '')
  const normDir = (process.platform === 'win32' ? dirRealPath.toLowerCase() : dirRealPath).replace(/[\\/]+$/, '')
  if (normCandidate === normDir) return true
  const prefix = normDir.endsWith(path.sep) ? normDir : normDir + path.sep
  return normCandidate.startsWith(prefix)
}

function readScriptTestList(listPath, { repoRoot = defaultRepoRoot, requireExists = true } = {}) {
  const resolvedRoot = path.resolve(repoRoot)
  const resolvedListPath = path.isAbsolute(listPath) ? path.resolve(listPath) : path.resolve(resolvedRoot, listPath)
  if (!fs.existsSync(resolvedListPath)) {
    throw new Error(`脚本测试清单不存在: ${listPath}`)
  }
  const listStat = fs.lstatSync(resolvedListPath)
  if (listStat.isSymbolicLink() || !listStat.isFile()) {
    throw new Error(`脚本测试清单必须是普通文件: ${listPath}`)
  }

  const raw = fs.readFileSync(resolvedListPath, 'utf8')
  const lines = raw.split(/\r?\n/)
  const suites = []
  const seen = new Set()
  const realScriptsDir = requireExists ? fs.realpathSync(path.join(resolvedRoot, 'scripts')) : null

  lines.forEach((rawLine, index) => {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) return
    const lineNo = index + 1
    if (!ALLOWED_SUITE_LINE.test(trimmed)) {
      throw new Error(`脚本测试清单第 ${lineNo} 行格式非法（只允许 scripts/<name>.test.cjs）: ${trimmed}`)
    }
    if (seen.has(trimmed)) {
      throw new Error(`脚本测试清单第 ${lineNo} 行存在重复套件: ${trimmed}`)
    }
    if (requireExists) {
      const absSuite = path.join(resolvedRoot, ...trimmed.split('/'))
      if (!fs.existsSync(absSuite)) {
        throw new Error(`脚本测试清单第 ${lineNo} 行找不到测试文件: ${trimmed}`)
      }
      const stat = fs.lstatSync(absSuite)
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`脚本测试清单第 ${lineNo} 行必须是普通文件（禁止符号链接）: ${trimmed}`)
      }
      const realSuite = fs.realpathSync(absSuite)
      if (!isWithinDirectory(realSuite, realScriptsDir)) {
        throw new Error(`脚本测试清单第 ${lineNo} 行路径越界: ${trimmed}`)
      }
    }
    seen.add(trimmed)
    suites.push(trimmed)
  })

  if (suites.length === 0) {
    throw new Error(`脚本测试清单不能为空: ${listPath}`)
  }
  return suites
}

function compareSuiteNames(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function assertScriptTestListSorted(suites, listLabel = 'scripts/*.list') {
  if (!Array.isArray(suites) || suites.length <= 1) {
    return
  }
  for (let i = 1; i < suites.length; i += 1) {
    if (compareSuiteNames(suites[i - 1], suites[i]) > 0) {
      const entry = suites[i]
      const sorted = [...suites].sort(compareSuiteNames)
      const targetIndex = sorted.indexOf(entry)
      if (targetIndex === 0) {
        throw new Error(`脚本测试清单 ${listLabel} 未按字母顺序排列：${entry} 应插在清单第一行（${sorted[1]} 之前）`)
      }
      const prevEntry = sorted[targetIndex - 1]
      throw new Error(`脚本测试清单 ${listLabel} 未按字母顺序排列：${entry} 应插在 ${prevEntry} 后面`)
    }
  }
}

function listAllScriptTestSuites(repoRoot = defaultRepoRoot, options = {}) {
  const testScripts = readScriptTestList(TEST_SCRIPTS_LIST, { repoRoot, ...options })
  const posttestScripts = readScriptTestList(POSTTEST_SCRIPTS_LIST, { repoRoot, ...options })
  return {
    testScripts,
    posttestScripts,
    all: [...testScripts, ...posttestScripts],
  }
}

function parsePositiveConcurrency(rawValue) {
  if (!/^[1-9]\d*$/.test(String(rawValue ?? ''))) {
    throw new Error(`--concurrency 参数必须是正整数: ${JSON.stringify(rawValue)}`)
  }
  return Number(rawValue)
}

function parseCliArgs(argv) {
  let concurrency = null
  let manifestPath = null
  const extraArgs = []
  let afterSeparator = false

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (manifestPath !== null || afterSeparator) {
      if (!afterSeparator && extraArgs.length === 0 && token === '--') {
        afterSeparator = true
        continue
      }
      extraArgs.push(token)
      continue
    }
    if (token === '--') {
      afterSeparator = true
      continue
    }
    if (token === '--concurrency') {
      if (i + 1 >= argv.length) {
        throw new Error('--concurrency 缺少整数值')
      }
      concurrency = parsePositiveConcurrency(argv[i + 1])
      i += 1
      continue
    }
    if (token.startsWith('--concurrency=')) {
      concurrency = parsePositiveConcurrency(token.slice('--concurrency='.length))
      continue
    }
    if (token.startsWith('-')) {
      throw new Error(`manifest 路径之前不支持透传选项（请把选项放在清单路径之后）: ${token}`)
    }
    manifestPath = token
  }

  if (!manifestPath) {
    throw new Error('用法: node scripts/run-script-tests.cjs [--concurrency <N>] <manifestPath> [node --test extra args...]')
  }
  return { concurrency, manifestPath, extraArgs }
}

function buildNodeTestArgs({ suites, concurrency = null, extraArgs = [] }) {
  if (!Array.isArray(suites) || suites.length === 0) {
    throw new Error('suites 列表不能为空')
  }
  const args = ['--test']
  if (concurrency !== null && concurrency !== undefined) {
    args.push(`--test-concurrency=${parsePositiveConcurrency(concurrency)}`)
  }
  args.push(...extraArgs, ...suites)
  return args
}

function runScriptTests(argv, { repoRoot = defaultRepoRoot, spawn = spawnSync } = {}) {
  const { concurrency, manifestPath, extraArgs } = parseCliArgs(argv)
  const suites = readScriptTestList(manifestPath, { repoRoot, requireExists: true })
  const nodeArgs = buildNodeTestArgs({ suites, concurrency, extraArgs })
  const result = spawn(process.execPath, nodeArgs, {
    cwd: path.resolve(repoRoot),
    stdio: 'inherit',
  })
  if (result?.error) {
    console.error(`[run-script-tests] 启动测试失败: ${result.error.message}`)
    return 1
  }
  if (typeof result?.status === 'number') {
    return result.status
  }
  return 1
}

if (require.main === module) {
  try {
    process.exit(runScriptTests(process.argv.slice(2)))
  } catch (error) {
    console.error(`[run-script-tests] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

module.exports = {
  ALLOWED_SUITE_LINE,
  POSTTEST_SCRIPTS_LIST,
  TEST_SCRIPTS_LIST,
  assertScriptTestListSorted,
  buildNodeTestArgs,
  compareSuiteNames,
  listAllScriptTestSuites,
  parseCliArgs,
  readScriptTestList,
  runScriptTests,
}
