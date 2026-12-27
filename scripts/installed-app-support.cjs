// 「装上测」（e2e/installed-app-smoke.mjs、e2e/installed-app-walk.mjs）里不碰系统的那一半：
// 参数、哪些步骤必须过、旧版本留下的数据怎么预置和核对。规矩见那两份脚本开头。
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { extractFile, uncache } = require('@electron/asar')
const { parseRuntimeLog } = require('./upgrade-smoke-support.cjs')

// The walk's steps in order. `home` is always required; the workflow names the
// others it requires, so a step nobody has wired up yet is reported as missing
// instead of being mistaken for a pass.
const WALK_STEPS = Object.freeze(['home', 'login', 'storage', 'chat', 'reopen', 'classic'])
const PACKAGE_UIS = Object.freeze(['classic', '1.0'])
const SEED_USER_ID = 7
const SEED_TIME = '2026-12-21T00:00:00.000Z'
// A 1x1 PNG: the store recognises an unsaved image by its own SHA-256 file name.
const SEED_IMAGE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex')
}

function parseOptions(argv, known) {
  const values = {}
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]
    const value = argv[index + 1]
    if (!known.includes(name)) throw new Error(`无法识别的参数：${name}`)
    if (value === undefined || value.startsWith('--')) throw new Error(`${name} 后面缺了值`)
    if (values[name] !== undefined) throw new Error(`${name} 只能出现一次`)
    values[name] = value
  }
  return values
}

function parseExpectedUi(value) {
  if (!PACKAGE_UIS.includes(value)) throw new Error('--expected-ui 只接受 classic 或 1.0')
  return value
}

function parseRequiredSteps(value) {
  const names = String(value ?? '').split(',').map((name) => name.trim()).filter(Boolean)
  const unknown = names.filter((name) => !WALK_STEPS.includes(name))
  if (unknown.length > 0) throw new Error(`不认识的步骤：${unknown.join('、')}`)
  return WALK_STEPS.filter((name) => name === 'home' || names.includes(name))
}

/** Which required steps did not pass. A step left out of the results counts as not passed. */
function findUnmetSteps(required, results) {
  return required.filter((name) => results.find((result) => result.name === name)?.status !== 'passed')
}

/** Unfinished work a customer of the released version can have on disk, in that version's own formats. */
function buildOldVersionWork() {
  function task(taskId, extra) {
    return { version: 2, userId: SEED_USER_ID, taskId, group: '视频', model: 'smoke-video', requestId: `request-${taskId}`, createdAt: SEED_TIME, prompt: '海浪', ...extra }
  }
  const user = `user-${SEED_USER_ID}`
  return [
    {
      file: path.join('chat-video-tasks', user, 'video-tasks.json'),
      content: Buffer.from(JSON.stringify({
        version: 2,
        userId: SEED_USER_ID,
        tasks: [task('smoke-waiting')],
        finished: [],
        unconfirmed: [{ requestId: 'request-smoke-unknown', submittedAt: SEED_TIME }],
      })),
    },
    {
      file: path.join('canvas-video-tasks', user, 'video-tasks.json'),
      content: Buffer.from(JSON.stringify({
        version: 2,
        userId: SEED_USER_ID,
        tasks: [task('smoke-canvas', { projectId: '0d6f2f53-3f0c-4f0e-9a55-1c7f4b7f3a11' })],
      })),
    },
    { file: path.join('ai-unsaved-images', user, `${sha256(SEED_IMAGE)}.png`), content: SEED_IMAGE },
  ]
}

function writeOldVersionWork(userData, work = buildOldVersionWork()) {
  for (const { file, content } of work) {
    const target = path.join(userData, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
}

/** What happened to the seeded files: gone, changed, or a copy beside them. Empty when they are untouched. */
function findChangedWork(userData, work = buildOldVersionWork()) {
  const problems = []
  for (const { file, content } of work) {
    const target = path.join(userData, file)
    if (!fs.existsSync(target)) {
      problems.push(`${file} 不见了`)
      continue
    }
    if (!fs.readFileSync(target).equals(content)) problems.push(`${file} 的内容变了`)
    const extra = fs.readdirSync(path.dirname(target)).filter((name) => name !== path.basename(target))
    if (extra.length > 0) problems.push(`${path.dirname(file)} 里多出了 ${extra.join('、')}`)
  }
  return problems
}

/** The shell the main process says it opened, from the log lines of this start only. */
function readSelectedUi(text) {
  return parseRuntimeLog(text).filter((entry) => entry.source === 'main' && entry.event === 'ui.shell.selected').at(-1)?.detail?.activeUi ?? null
}

function hasLoadedPage(text) {
  return parseRuntimeLog(text).some((entry) => entry.source === 'renderer' && entry.event === 'page.loaded')
}

function buildWalkReport({ version, platform, results, required }) {
  const labels = { passed: '通过', failed: '没过', missing: '还没接上' }
  return [
    `# 装好的 ${version}（${platform}）走了一遍`,
    '',
    '| 步骤 | 结果 | 必须过 | 说明 |',
    '|---|---|---|---|',
    ...results.map((result) => `| ${result.name} | ${labels[result.status]} | ${required.includes(result.name) ? '是' : '否'} | ${String(result.note ?? '').replaceAll('|', '/').replace(/\s+/g, ' ')} |`),
    '',
  ].join('\n')
}

function readPackagedVersion(archive) {
  // The library keeps each archive's index by path, and every install lands on the same path.
  uncache(archive)
  return JSON.parse(extractFile(archive, 'package.json').toString('utf8')).version
}

module.exports = {
  WALK_STEPS,
  buildOldVersionWork,
  buildWalkReport,
  readPackagedVersion,
  findChangedWork,
  findUnmetSteps,
  hasLoadedPage,
  parseExpectedUi,
  parseOptions,
  parseRequiredSteps,
  readSelectedUi,
  writeOldVersionWork,
}
