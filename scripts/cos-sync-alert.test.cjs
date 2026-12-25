const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const { FAILURE_THRESHOLD, RUN_PAGE_SIZE, alertMarker, summarizeNeeds, hasNewerFinishedRun, countPreviousFailures, findAlertIssue, failedJobNames,
  formatBeijingTime, buildAlertBody, planAlertAction, createGitHubClient, readAlertEnvironment, runCosSyncAlert } = require('./cos-sync-alert.cjs')

const REPOSITORY = 'xufei5620/xingmang-ai-manager'
const WORKFLOW = 'sync-claude-official-cos.yml'
const TOKEN = 'ghs_TESTTOKENVALUE'
const RUN_ID = 9001

function env(needs, overrides = {}) {
  return { GITHUB_TOKEN: TOKEN, GITHUB_REPOSITORY: REPOSITORY, GITHUB_REPOSITORY_OWNER: 'xufei5620', GITHUB_API_URL: 'https://api.github.com',
    GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: String(RUN_ID), GITHUB_RUN_NUMBER: '32', SYNC_WORKFLOW_FILE: WORKFLOW,
    SYNC_NEEDS: JSON.stringify(needs), ...overrides }
}

function run(id, conclusion, createdAt, status = 'completed') {
  return { id, run_number: id, created_at: createdAt, status, conclusion }
}

function botIssue(number, body = `${alertMarker(WORKFLOW)}\n旧内容`) {
  return { number, state: 'open', body, user: { login: 'github-actions[bot]', type: 'Bot' } }
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

function server({ runs = [], issues = [], jobs = [], jobsByRun = {} } = {}) {
  const calls = []
  async function fetchImpl(url, init) {
    const parsed = new URL(url)
    calls.push({ method: init.method, path: `${parsed.pathname}${parsed.search}`, body: init.body === undefined ? undefined : JSON.parse(init.body), init })
    if (init.method === 'GET' && parsed.pathname === `/repos/${REPOSITORY}/issues`) return json(issues)
    if (init.method === 'GET' && parsed.pathname === `/repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/runs`) return json({ total_count: runs.length, workflow_runs: runs })
    const jobsMatch = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/([0-9]+)\/jobs$/.exec(parsed.pathname)
    if (init.method === 'GET' && jobsMatch) {
      const list = Number(jobsMatch[1]) === RUN_ID ? jobs : jobsByRun[jobsMatch[1]] || failedJobs
      return json({ total_count: list.length, jobs: list })
    }
    if (init.method === 'POST' && parsed.pathname === `/repos/${REPOSITORY}/issues`) return json({ number: 77 }, 201)
    if (init.method === 'POST' && /\/issues\/[0-9]+\/comments$/.test(parsed.pathname)) return json({ id: 1 }, 201)
    if (init.method === 'PATCH' && /\/issues\/[0-9]+$/.test(parsed.pathname)) return json({ number: 1 })
    return json({ message: 'unexpected' }, 404)
  }
  return { calls, fetchImpl }
}

const failedNeeds = { select: { result: 'success', outputs: { matrix: '{"include":[]}' } }, sync: { result: 'failure', outputs: {} } }
const passedNeeds = { select: { result: 'success', outputs: {} }, sync: { result: 'success', outputs: {} } }
const failedJobs = [
  { name: 'select', status: 'completed', conclusion: 'success' },
  { name: 'sync (windows, windows-latest)', status: 'completed', conclusion: 'success' },
  { name: 'sync (macos, macos-latest)', status: 'completed', conclusion: 'failure' },
  { name: 'alert', status: 'in_progress', conclusion: null },
]

test('a failed or cancelled job makes the run a failure and only a fully green run counts as success', () => {
  assert.equal(summarizeNeeds(JSON.stringify(failedNeeds)), 'failure')
  assert.equal(summarizeNeeds(JSON.stringify({ ...passedNeeds, sync: { result: 'cancelled' } })), 'failure')
  assert.equal(summarizeNeeds(JSON.stringify({ select: { result: 'success' }, sync: { result: 'failure' }, 'verify-index': { result: 'skipped' } })), 'failure')
  assert.equal(summarizeNeeds(JSON.stringify(passedNeeds)), 'success')
  assert.equal(summarizeNeeds(JSON.stringify({ select: { result: 'skipped' }, sync: { result: 'skipped' } })), 'skipped')
  assert.equal(summarizeNeeds(JSON.stringify({ select: { result: 'success' }, sync: { result: 'skipped' } })), 'skipped')
  for (const bad of [undefined, '', 'null', '[]', '{}', '{"sync":{"result":"neutral"}}', '{"sync":null}', ' '.repeat(64 * 1024 + 1)]) {
    assert.throws(() => summarizeNeeds(bad), /同步作业结果/)
  }
})

test('the streak counts only earlier finished runs and stops at the first one that did not fail', async () => {
  const always = async () => true
  const runs = [
    run(RUN_ID + 1, null, '2026-10-10T18:31:00Z', 'queued'),
    run(RUN_ID, null, '2026-10-10T12:52:00Z', 'in_progress'),
    run(31, 'failure', '2026-10-10T06:12:00Z'),
    run(30, 'cancelled', '2026-10-09T22:47:00Z'),
    run(29, 'success', '2026-10-09T13:38:00Z'),
    run(28, 'failure', '2026-10-09T06:28:00Z'),
  ]
  const checked = []
  const streak = await countPreviousFailures(runs, RUN_ID, async (entry) => { checked.push(entry.id); return true })
  assert.equal(streak.count, 2)
  assert.equal(streak.oldest.id, 30)
  assert.equal(streak.truncated, false)
  assert.deepEqual(checked, [31, 30])
  assert.equal((await countPreviousFailures([run(RUN_ID, null, 'x', 'in_progress'), run(5, 'skipped', 'x'), run(4, 'failure', 'x')], RUN_ID, always)).count, 0)
  assert.deepEqual(await countPreviousFailures([], RUN_ID, always), { count: 0, oldest: null, truncated: false })
  const page = Array.from({ length: RUN_PAGE_SIZE }, (_, index) => run(index + 1, 'failure', '2026-10-01T00:00:00Z'))
  assert.equal((await countPreviousFailures(page, RUN_ID, always)).truncated, true)
  // A run that went red only because its alert job failed does not continue the streak.
  assert.equal((await countPreviousFailures(runs, RUN_ID, async (entry) => entry.id !== 30)).count, 1)
})

test('a re-run of an older scheduled run defers to any newer run that has finished', () => {
  assert.equal(hasNewerFinishedRun([run(RUN_ID + 1, 'failure', 'x'), run(RUN_ID, null, 'x', 'in_progress')], RUN_ID), true)
  assert.equal(hasNewerFinishedRun([run(RUN_ID + 1, null, 'x', 'queued'), run(RUN_ID, null, 'x', 'in_progress'), run(RUN_ID - 1, 'failure', 'x')], RUN_ID), false)
})

test('only an open bot issue that starts with this workflow marker counts as the alert', () => {
  const human = { ...botIssue(3), user: { login: 'github-actions[bot]', type: 'User' } }
  const pullRequest = { ...botIssue(4), pull_request: {} }
  const quoted = botIssue(5, `看这个：${alertMarker(WORKFLOW)}`)
  const otherWorkflow = botIssue(6, alertMarker('sync-chatgpt-official-cos.yml'))
  const closed = { ...botIssue(7), state: 'closed' }
  assert.equal(findAlertIssue([human, pullRequest, quoted, otherWorkflow, closed], WORKFLOW), null)
  assert.equal(findAlertIssue([botIssue(12), otherWorkflow, botIssue(9)], WORKFLOW).number, 9)
  assert.throws(() => findAlertIssue(null, WORKFLOW), /issue 列表/)
})

test('failed job names are limited to finished failures and stripped before they reach Markdown', () => {
  assert.deepEqual(failedJobNames({ jobs: failedJobs }), ['sync (macos, macos-latest)'])
  assert.deepEqual(failedJobNames({ jobs: [{ name: 'alert', status: 'completed', conclusion: 'failure' }] }), [])
  assert.deepEqual(failedJobNames({ jobs: [{ name: 'sync [x](https://evil.test) `a`', status: 'completed', conclusion: 'cancelled' }] }), ['sync x(httpsevil.test) a'])
  assert.throws(() => failedJobNames({}), /作业列表/)
})

test('the alert body names the product, streak, Beijing time, run link and how to read the log', () => {
  const claude = readAlertEnvironment(env(failedNeeds))
  const body = buildAlertBody({ workflowFile: WORKFLOW, product: claude.product, impact: claude.impact, streak: 9, truncated: false, since: '2026-10-07T23:14:00Z',
    runNumber: 31, runUrl: `https://github.com/${REPOSITORY}/actions/runs/${RUN_ID}`, failedJobs: ['sync (macos, macos-latest)'] })
  assert.ok(body.startsWith(alertMarker(WORKFLOW)))
  assert.match(body, /\*\*Claude 桌面端离线包\*\*/)
  assert.match(body, /连续失败 \*\*9 次\*\*/)
  assert.match(body, /2026-10-08 07:14（北京时间）/)
  assert.match(body, /\[第 31 次运行\]\(https:\/\/github\.com\/xufei5620\/xingmang-ai-manager\/actions\/runs\/9001\)/)
  assert.match(body, /`sync \(macos, macos-latest\)`/)
  assert.match(body, /stage-failed/)
  assert.match(body, /`failure\.observed` 里是实际读到的值/)
  assert.match(body, /\*\*影响\*\*：星芒替客户装 Claude 桌面端时第一路就从桶里下/)
  assert.match(buildAlertBody({ workflowFile: WORKFLOW, product: 'Codex 桌面端', streak: 51, truncated: true, since: 'bad', runNumber: 1, runUrl: 'u', failedJobs: [] }), /至少 \*\*51 次\*\*.*时间未知/)
  const catalog = readAlertEnvironment(env(failedNeeds, { SYNC_WORKFLOW_FILE: 'sync-codex-plugins-cos.yml' }))
  const catalogBody = buildAlertBody({ workflowFile: catalog.workflowFile, product: catalog.product, impact: catalog.impact, streak: 2, truncated: false,
    since: '2026-10-07T23:14:00Z', runNumber: 3, runUrl: 'u', failedJobs: ['sync'] })
  assert.match(catalogBody, /\*\*影响\*\*：星芒替客户下 Codex 插件目录时，桶里还是上一次同步成功的那一版/)
  assert.doesNotMatch(catalogBody, /下载按钮/)
  assert.equal(formatBeijingTime('2026-10-10T16:30:00Z'), '2026-10-11 00:30')
})

test('every alerted product explains how a sync failure affects its downloads', () => {
  const workflowDirectory = path.join(__dirname, '..', '.github', 'workflows')
  const alerted = fs.readdirSync(workflowDirectory).filter((name) => name.endsWith('.yml'))
    .map((name) => /SYNC_WORKFLOW_FILE: (\S+)/.exec(fs.readFileSync(path.join(workflowDirectory, name), 'utf8'))?.[1])
    .filter(Boolean)
  assert.deepEqual([...alerted].sort(), ['sync-antigravity-cli-cos.yml', 'sync-antigravity-desktop-cos.yml', 'sync-chatgpt-official-cos.yml', 'sync-claude-components-cos.yml', 'sync-claude-official-cos.yml', 'sync-codex-plugins-cos.yml', 'sync-grok-cos.yml'])
  for (const file of alerted) {
    const { impact } = readAlertEnvironment(env(failedNeeds, { SYNC_WORKFLOW_FILE: file }))
    assert.equal(typeof impact, 'string')
    assert.ok(impact.length > 20, file)
    // The old default told maintainers one-click installs never touch COS, which is false for every product here.
    assert.doesNotMatch(impact, /不经过 COS|不受影响/, file)
  }
  assert.match(readAlertEnvironment(env(failedNeeds, { SYNC_WORKFLOW_FILE: 'sync-claude-official-cos.yml' })).impact, /第一路就从桶里下.*改走.*原来的路/)
})

test('Codex explains a stale Windows mirror and distinguishes a delayed official package from other failures', () => {
  const { impact } = readAlertEnvironment(env(failedNeeds, { SYNC_WORKFLOW_FILE: 'sync-chatgpt-official-cos.yml' }))
  assert.match(impact, /Windows.*优先使用桶里.*24 小时.*过期.*微软商店.*官网.*桶里/)
  assert.match(impact, /package-version-behind.*清单.*安装包.*OpenAI.*换包/)
  assert.match(impact, /已安装.*一键更新.*微软商店/)
  assert.doesNotMatch(impact, /新装的客户照样从桶里装到这一版/)
})

test('one failure stays quiet, the second opens the alert, later failures edit it and a success closes it', () => {
  assert.equal(FAILURE_THRESHOLD, 2)
  assert.deepEqual(planAlertAction({ outcome: 'failure', streak: 1, issue: null }), { type: 'none' })
  assert.deepEqual(planAlertAction({ outcome: 'failure', streak: 2, issue: null }), { type: 'create' })
  assert.deepEqual(planAlertAction({ outcome: 'failure', streak: 1, issue: { number: 4 } }), { type: 'update', number: 4 })
  assert.deepEqual(planAlertAction({ outcome: 'failure', streak: 5, issue: { number: 4 } }), { type: 'update', number: 4 })
  assert.deepEqual(planAlertAction({ outcome: 'success', streak: 0, issue: { number: 4 } }), { type: 'close', number: 4 })
  assert.deepEqual(planAlertAction({ outcome: 'success', streak: 0, issue: null }), { type: 'none' })
  assert.deepEqual(planAlertAction({ outcome: 'skipped', streak: 0, issue: { number: 4 } }), { type: 'none' })
})

test('the GitHub client stays on api.github.com under this repository, refuses redirects and bounds the response', async () => {
  const seen = []
  const client = createGitHubClient({ token: TOKEN, repository: REPOSITORY, fetchImpl: async (url, init) => { seen.push({ url, init }); return json([]) } })
  await client.request('GET', `/repos/${REPOSITORY}/issues?state=open`)
  assert.equal(seen[0].url, `https://api.github.com/repos/${REPOSITORY}/issues?state=open`)
  assert.equal(seen[0].init.redirect, 'error')
  assert.equal(seen[0].init.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(seen[0].init.headers['user-agent'], 'xingmang-cos-sync-alert')
  assert.ok(seen[0].init.signal instanceof AbortSignal)
  for (const path of ['/repos/other/repo/issues', `//evil.test/repos/${REPOSITORY}/issues`, `/repos/${REPOSITORY}/../../user`, 'https://evil.test/x', `/repos/${REPOSITORY}/issues\r\nx: y`]) {
    await assert.rejects(client.request('GET', path), /请求路径|请求地址/)
  }
  await assert.rejects(client.request('DELETE', `/repos/${REPOSITORY}/issues/1`), /请求路径/)
  assert.equal(seen.length, 1)

  const denied = createGitHubClient({ token: TOKEN, repository: REPOSITORY, fetchImpl: async () => json({ message: TOKEN }, 403) })
  await assert.rejects(denied.request('GET', `/repos/${REPOSITORY}/issues`), (error) => /HTTP 403/.test(error.message) && !error.message.includes(TOKEN))
  const huge = createGitHubClient({ token: TOKEN, repository: REPOSITORY,
    fetchImpl: async () => new Response('[]', { status: 200, headers: { 'content-length': String(64 * 1024 * 1024) } }) })
  await assert.rejects(huge.request('GET', `/repos/${REPOSITORY}/issues`), /上限/)
  const streamed = createGitHubClient({ token: TOKEN, repository: REPOSITORY, fetchImpl: async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)) },
  }), { status: 200 }) })
  await assert.rejects(streamed.request('GET', `/repos/${REPOSITORY}/issues`), /上限/)
  const offline = createGitHubClient({ token: TOKEN, repository: REPOSITORY, fetchImpl: async () => { throw new TypeError(`fetch failed ${TOKEN}`) } })
  await assert.rejects(offline.request('GET', `/repos/${REPOSITORY}/issues`), (error) => /连接失败/.test(error.message) && !error.message.includes(TOKEN))
  assert.throws(() => createGitHubClient({ token: '', repository: REPOSITORY }), /GITHUB_TOKEN/)
})

test('the environment must name a known sync workflow on github.com', () => {
  assert.equal(readAlertEnvironment(env(failedNeeds)).product, 'Claude 桌面端')
  assert.equal(readAlertEnvironment(env(failedNeeds, { SYNC_WORKFLOW_FILE: 'sync-chatgpt-official-cos.yml' })).product, 'Codex 桌面端')
  assert.equal(readAlertEnvironment(env(failedNeeds, { SYNC_WORKFLOW_FILE: 'sync-codex-plugins-cos.yml' })).product, 'Codex 插件目录')
  assert.equal(readAlertEnvironment(env(failedNeeds, { SYNC_WORKFLOW_FILE: 'sync-grok-cos.yml' })).product, 'Grok CLI（Windows）')
  assert.equal(readAlertEnvironment(env(failedNeeds, { SYNC_WORKFLOW_FILE: 'sync-antigravity-cli-cos.yml' })).product, 'Antigravity 命令行')
  assert.equal(readAlertEnvironment(env(failedNeeds, { SYNC_WORKFLOW_FILE: 'sync-antigravity-desktop-cos.yml' })).product, 'Antigravity 桌面端')
  for (const file of ['sync-grok-cos.yml', 'sync-antigravity-cli-cos.yml', 'sync-antigravity-desktop-cos.yml']) assert.match(readAlertEnvironment(env(failedNeeds, { SYNC_WORKFLOW_FILE: file })).impact, /照旧去/)
  // OpenCode 2026-12-06 下架，它的同步工作流跟着删了：再有人拿那个名字来报警，当成不认识的工作流。
  for (const overrides of [{ SYNC_WORKFLOW_FILE: 'quality.yml' }, { SYNC_WORKFLOW_FILE: 'sync-opencode-cos.yml' }, { SYNC_WORKFLOW_FILE: undefined }, { GITHUB_API_URL: 'https://ghe.example.test/api/v3' },
    { GITHUB_SERVER_URL: 'https://ghe.example.test' }, { GITHUB_REPOSITORY: 'xufei5620/../x' }, { GITHUB_REPOSITORY_OWNER: 'someone-else' },
    { GITHUB_RUN_ID: '0' }, { GITHUB_RUN_ID: '1e3' }, { GITHUB_RUN_NUMBER: '' }]) {
    assert.throws(() => readAlertEnvironment(env(failedNeeds, overrides)))
  }
})

test('the first scheduled failure after a success only reads and opens nothing', async () => {
  const github = server({ runs: [run(RUN_ID, null, '2026-10-10T12:52:00Z', 'in_progress'), run(31, 'success', '2026-10-10T06:12:00Z')], jobs: failedJobs })
  const action = await runCosSyncAlert({ env: env(failedNeeds), fetchImpl: github.fetchImpl, log() {} })
  assert.deepEqual(action, { type: 'none' })
  assert.deepEqual(github.calls.map((call) => call.method), ['GET', 'GET'])
})

test('the second scheduled failure in a row opens one assigned issue that explains the outage', async () => {
  const github = server({ jobs: failedJobs, runs: [run(RUN_ID, null, '2026-10-10T12:52:00Z', 'in_progress'), run(31, 'failure', '2026-10-10T06:12:00Z'), run(30, 'success', '2026-10-09T22:47:00Z')] })
  const action = await runCosSyncAlert({ env: env(failedNeeds), fetchImpl: github.fetchImpl, log() {} })
  assert.deepEqual(action, { type: 'create' })
  const writes = github.calls.filter((call) => call.method !== 'GET')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].path, `/repos/${REPOSITORY}/issues`)
  assert.equal(writes[0].body.title, '离线包同步连续失败：Claude 桌面端')
  assert.deepEqual(writes[0].body.assignees, ['xufei5620'])
  assert.match(writes[0].body.body, /连续失败 \*\*2 次\*\*，最早一次是 2026-10-10 14:12/)
  assert.match(writes[0].body.body, /`sync \(macos, macos-latest\)`/)
  assert.ok(github.calls[0].path.includes('creator=github-actions%5Bbot%5D'))
  assert.ok(github.calls[1].path.includes('branch=main&event=schedule'))
  assert.ok(github.calls.every((call) => !JSON.stringify(call.body || {}).includes(TOKEN)))
})

test('a continuing failure edits the open alert instead of opening another', async () => {
  const github = server({ issues: [botIssue(41)], jobs: failedJobs, runs: [run(31, 'failure', '2026-10-10T06:12:00Z'), run(30, 'failure', '2026-10-09T22:47:00Z')] })
  const action = await runCosSyncAlert({ env: env(failedNeeds), fetchImpl: github.fetchImpl, log() {} })
  assert.deepEqual(action, { type: 'update', number: 41 })
  const writes = github.calls.filter((call) => call.method !== 'GET')
  assert.deepEqual(writes.map((call) => `${call.method} ${call.path}`), [`PATCH /repos/${REPOSITORY}/issues/41`])
  assert.deepEqual(Object.keys(writes[0].body), ['body'])
  assert.match(writes[0].body.body, /连续失败 \*\*3 次\*\*/)
})

test('a scheduled success comments on and closes the open alert', async () => {
  const github = server({ issues: [botIssue(41)], runs: [run(RUN_ID, null, '2026-10-10T12:52:00Z', 'in_progress'), run(31, 'failure', '2026-10-10T06:12:00Z')] })
  const action = await runCosSyncAlert({ env: env(passedNeeds), fetchImpl: github.fetchImpl, log() {} })
  assert.deepEqual(action, { type: 'close', number: 41 })
  assert.deepEqual(github.calls.map((call) => `${call.method} ${call.path.split('?')[0]}`), [
    `GET /repos/${REPOSITORY}/issues`,
    `GET /repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/runs`,
    `POST /repos/${REPOSITORY}/issues/41/comments`,
    `PATCH /repos/${REPOSITORY}/issues/41`,
  ])
  assert.match(github.calls[2].body.body, /恢复正常更新/)
  assert.deepEqual(github.calls[3].body, { state: 'closed', state_reason: 'completed' })
})

test('re-running an older scheduled run neither closes nor edits the alert the newest run left', async () => {
  const runs = [run(RUN_ID + 5, 'failure', '2026-10-11T06:12:00Z'), run(RUN_ID, null, '2026-10-10T12:52:00Z', 'in_progress')]
  for (const needs of [passedNeeds, failedNeeds]) {
    const github = server({ issues: [botIssue(41)], runs, jobs: failedJobs })
    assert.deepEqual(await runCosSyncAlert({ env: env(needs), fetchImpl: github.fetchImpl, log() {} }), { type: 'none' })
    assert.ok(github.calls.every((call) => call.method === 'GET'))
  }
})

test('a previous run that went red only in its alert job does not count toward opening an issue', async () => {
  const alertOnly = [{ name: 'select', status: 'completed', conclusion: 'success' }, { name: 'sync (macos, macos-latest)', status: 'completed', conclusion: 'success' },
    { name: 'alert', status: 'completed', conclusion: 'failure' }]
  const github = server({ jobs: failedJobs, jobsByRun: { 31: alertOnly }, runs: [run(31, 'failure', '2026-10-10T06:12:00Z'), run(30, 'failure', '2026-10-09T22:47:00Z')] })
  assert.deepEqual(await runCosSyncAlert({ env: env(failedNeeds), fetchImpl: github.fetchImpl, log() {} }), { type: 'none' })
  assert.ok(github.calls.every((call) => call.method === 'GET'))
})

test('a success with no alert open and a run whose jobs never ran both leave GitHub untouched', async () => {
  const quiet = server()
  assert.deepEqual(await runCosSyncAlert({ env: env(passedNeeds), fetchImpl: quiet.fetchImpl, log() {} }), { type: 'none' })
  assert.deepEqual(quiet.calls.map((call) => call.method), ['GET'])
  const skipped = server()
  assert.deepEqual(await runCosSyncAlert({ env: env({ select: { result: 'skipped' }, sync: { result: 'skipped' } }), fetchImpl: skipped.fetchImpl, log() {} }), { type: 'none' })
  assert.equal(skipped.calls.length, 0)
})
