const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { spawnSync } = require('node:child_process')
const { collectUsageSince } = require('./update-feed-stats.cjs')

const now = new Date('2026-12-28T12:00:00Z')
const from = Date.parse('2026-12-27T00:00:00Z')
const usagePath = fs.readFileSync(path.join(__dirname, 'fixtures/usage-stats-path.txt'), 'utf8').trim().replace('20261027', '20261228')
const fields = ['dimensions_userAgent', 'dimensions_clientRequestPath', 'dimensions_clientRequestQuery']
const token = 'T'.repeat(40)
const download = '1~20261227~0.9.10~windows~P01-cx-dl-cut~1'
const login = '1~20261228~1.0.0~macos~P05-app-unk~1'

function group(query, count = 1, sampleInterval = 1, clientRequestPath = usagePath) {
  return { count, avg: { sampleInterval }, dimensions: { clientRequestPath, clientRequestQuery: query } }
}

function analytics(groups, availableFields = fields) {
  const queries = []
  async function fetchImpl(url, init) {
    const endpoint = new URL(url)
    assert.equal(endpoint.origin, 'https://api.cloudflare.com')
    assert.equal(init.redirect, 'error')
    if (endpoint.pathname === '/client/v4/zones') {
      return Response.json({ result: [{ name: 'shenfengwl.fun', id: 'a'.repeat(32) }] })
    }
    const { query, variables } = JSON.parse(init.body)
    const settings = { enabled: true, availableFields, notOlderThan: 8 * 86400, maxDuration: 2 * 86400 }
    if (query.includes('settings')) return Response.json({ data: { viewer: { zones: [{ settings: { httpRequestsAdaptiveGroups: settings } }] } } })
    queries.push({ query, filter: variables.filter })
    return Response.json({ data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: groups }] } } })
  }
  return { queries, fetchImpl }
}

test('only the private reader requests problem counts and keeps the day of a delayed report', async () => {
  const { fetchImpl, queries } = analytics([group(`?j=cx~dl~cut~4&p=${download}_${login}`, 3, 2)])
  const options = { token, from, now, fetchImpl }
  const regular = await collectUsageSince(options)
  assert.doesNotMatch(queries[0].query, /clientRequestQuery/)
  assert.equal(Object.hasOwn(regular.usage.records[0], 'problemCounts'), false)
  const { usage } = await collectUsageSince({ ...options, includeProblems: true })
  assert.match(queries[1].query, /dimensions \{ clientRequestPath clientRequestQuery \}/)
  assert.equal(queries[1].filter.clientRequestPath_like, '/xingmang-manager/stats/v1/%')
  assert.equal(usage.records[0].weight, 6)
  assert.deepEqual(usage.records[0].problemCounts, [
    { schema: 1, day: '20261227', version: '0.9.10', os: 'windows', code: 'P01-cx-dl-cut', count: 1 },
    { schema: 1, day: '20261228', version: '1.0.0', os: 'macos', code: 'P05-app-unk', count: 1 },
  ])
})

test('the private query needs explicit path and query access, but no user agent or IP', async () => {
  for (const available of [null, [], fields.slice(0, 2), fields.slice(2)]) {
    const { fetchImpl, queries } = analytics([], available)
    const response = await collectUsageSince({ token, from, now, fetchImpl, includeProblems: true })
    assert.equal(response.usage, null)
    assert.equal(queries.length, 0)
  }
  const { fetchImpl, queries } = analytics([group(null), group('j=oc~cf~net~2'), group('p=' + login)], fields.slice(1))
  const { usage } = await collectUsageSince({ token, from, now, fetchImpl, includeProblems: true })
  assert.equal(queries.length, 1)
  assert.deepEqual(usage.records.map((record) => record.problemCounts.length), [0, 0, 1])
})

test('the private reader ignores unrelated parameters and retains only validated counts', async () => {
  const { fetchImpl } = analytics([
    group('p=' + login + '&extra=private'), group('p=' + login + '&j=cx~dl~cut~0'),
    group('p=' + login + '_' + login.replace('P05', 'P18') + '&j=cx~dl~cut~2'),
  ])
  const { usage } = await collectUsageSince({ token, from, now, fetchImpl, includeProblems: true })
  assert.deepEqual(usage.records.map((r) => r.problemCounts.map((c) => c.code)), [
    ['P05-app-unk'], ['P05-app-unk'], ['P05-app-unk'],
  ])
  assert.doesNotMatch(JSON.stringify(usage), /private|clientRequestQuery|P18|cx~dl/)
})

test('invalid and duplicate problem fields do not contribute any partially decoded counts', async () => {
  const bad = [
    'p=' + download + '&p=' + login,
    'p=' + login + '_' + login.replace('1.0.0', '1.1.0'), 'p=' + download + '_anything',
    'p=' + login.replace('20261228', '20260229'), 'p=' + login.replace('1.0.0', 'unknown'),
    'p=' + login.replace('macos', 'private'), 'p=' + download.replace('cx', 'oc'),
    'p=' + download.replace('cut', 'cancel'), 'p=' + login.replace('unk', 'na'), 'p=' + login.slice(0, -1) + '2',
    'p=' + Array.from({ length: 50 }, (_, i) => login.replace('P05', 'P' + String(i).padStart(2, '0'))).join('_'),
  ]
  const { fetchImpl } = analytics([...bad.map((query) => group(query)), group('p=' + login, 1, 1, '/not-a-daily-record')])
  const { usage } = await collectUsageSince({ token, from, now, fetchImpl, includeProblems: true })
  assert.equal(usage.records.length, bad.length)
  assert.ok(usage.records.every((record) => record.problemCounts.length === 0))
  assert.doesNotMatch(JSON.stringify(usage), /private|clientRequestQuery/)
})

function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-problem-stats-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, output: path.join(dir, '本机报告.md'), details: path.join(dir, 'details.json') }
}

async function report(t, groups, events, available = fields) {
  const { main } = require('./problem-report-stats.cjs')
  const { output, details } = fixture(t)
  const args = ['--output', output, '--days', '2']
  if (events) {
    fs.writeFileSync(details, JSON.stringify(events))
    args.push('--details', details)
  }
  const { fetchImpl } = analytics(groups, available)
  await main(args, { env: { CLOUDFLARE_ANALYTICS_TOKEN: token }, now, fetchImpl })
  if (process.platform !== 'win32') assert.equal(fs.statSync(output).mode & 0o077, 0)
  return fs.readFileSync(output, 'utf8')
}

test('rankings count machine days, separate versions and days, and report the lowest observed numeric version', async (t) => {
  const older = download.replace('0.9.10', '0.9.9').replace('windows', 'linux')
  const next = download.replace('20261227', '20261228').replace('0.9.10', '1.0.0')
  const text = await report(t, [
    group('p=' + download + '_' + login + '&j=cx~dl~cut~99', 2, 3),
    group('p=' + older, 2), group('p=' + next, 2), group('p=' + next, 1),
    group('p=' + download.replace('20261227', '20261226'), 100),
    group('p=' + login.replace('20261228', '20261229'), 100),
    group('p=' + login, 500, 1, '/fake-path'),
  ])
  assert.match(text, /P01-cx-dl-cut \| 安装工具 · Codex · 下载 \| 下载中断 \| 11 \| 9 \| 0 \| 2 \| 0\.9\.9/)
  assert.match(text, /P05-app-unk \| 登录 · 星芒 \| 原因不明 \| 6 \| 0 \| 6 \| 0 \| 1\.0\.0/)
  assert.match(text, /unk[^\n]*6 \/ 17[^\n]*35\.3%/)
  assert.match(text, /na[^\n]*无法统计/)
  assert.match(text, /台日/)
  assert.match(text, /抽样/)
  assert.match(text, /2026-12-27[^\n]*估算台数[\s\S]*?下载中断 \| 8 \|/)
  for (const version of ['0.9.9', '0.9.10', '1.0.0']) assert.ok(text.includes('版本 ' + version))
  assert.doesNotMatch(text, /fake-path|clientRequest|2026-12-26|2026-12-29|j=cx|p=1~/)
})

test('each ranking has ten codes at most, with a stable tie break, while the unknown share uses all codes', async (t) => {
  const groups = Array.from({ length: 11 }, (_, i) => group('p=' + login.replace('P05-app-unk', 'P' + String(13 - i).padStart(2, '0') + '-app-' + (i === 0 ? 'unk' : 'auth')), i === 0 ? 1 : 2))
  const text = await report(t, groups)
  assert.equal(text, await report(t, groups.slice().reverse()))
  const top = text.split('## ')[1]
  assert.equal(top.match(/P\d\d-app-/g).length, 10)
  assert.ok(top.indexOf('P03-') < top.indexOf('P12-'))
  assert.doesNotMatch(top, /P13-app-unk/)
  assert.match(text, /unk[^\n]*1 \/ 21[^\n]*4\.8%/)
})

test('check results explain na separately and never add machines or carry event text into the report', async (t) => {
  const problem = { schema: 1, count: 1, code: 'P05-app-unk', os: 'macos', version: '1.0.0', day: '20261228', checks: { auth: 'na', route: 'ok' }, changes: [] }
  const events = [problem, { ...problem, day: '20261225' }, { ...problem, checks: { arbitrary: 'na' } }, { ...problem, code: 'P11-app-crash' }]
    .map((entry) => ({ message: 'private text', extra: { problem: entry } }))
  const text = await report(t, [group('p=' + login, 3)], events)
  assert.match(text, /unk[^\n]*3 \/ 3[^\n]*100\.0%/)
  assert.match(text, /na[^\n]*1 \/ 2[^\n]*50\.0%/)
  assert.doesNotMatch(text, /arbitrary|private text|P11-app-crash/)
})

test('a missing query field and an empty sample both stay distinct from zero failures', async (t) => {
  const blocked = await report(t, [], null, fields.slice(0, 2))
  assert.match(blocked, /无数据.*clientRequestQuery.*Alex/)
  const empty = await report(t, [group(null), group('j=cx~dl~cut~3')])
  assert.match(empty, /无数据/)
  assert.notEqual(blocked, empty)
  assert.doesNotMatch(empty, /0 台|0\.0%/)
})

test('only a fresh local file outside the project is accepted, before any request', async (t) => {
  const { main } = require('./problem-report-stats.cjs')
  const { dir, output } = fixture(t)
  let requests = 0
  const fetchImpl = async () => { requests += 1 }
  const env = { CLOUDFLARE_ANALYTICS_TOKEN: token }
  for (const marker of ['CI', 'GITHUB_ACTIONS', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY']) {
    await assert.rejects(main(['--output', output], { env: { ...env, [marker]: '1' }, fetchImpl }))
  }
  assert.equal(fs.existsSync(output), false)
  fs.writeFileSync(output, 'kept')
  for (const file of [output, '-', path.join(dir, 'example.log'), '//example.invalid/share/report.md', path.resolve(__dirname, 'report.md')]) {
    await assert.rejects(main(['--output', file], { env, fetchImpl }))
  }
  assert.equal(fs.readFileSync(output, 'utf8'), 'kept')
  assert.equal(requests, 0)
})

test('the CLI writes only to its private file and never echoes provider replies, reports or file names', (t) => {
  const { dir, output, details } = fixture(t)
  const day = new Date(new Date().getTime() - 86400000).toISOString().slice(0, 10).replaceAll('-', '')
  const mock = path.join(dir, 'fake-reader.cjs')
  const row = group('p=' + login.replace('20261228', day), 3, 1, usagePath.replace('20261228', day))
  fs.writeFileSync(mock, `
    const assert = require('node:assert/strict')
    const { fetchImpl } = (${analytics})([${JSON.stringify(row)}], ${JSON.stringify(fields)})
    global.fetch = (url, init) => {
      if (process.env.DENIED && init.body?.includes('clientRequestQuery')) {
        return Response.json({ errors: [{ message: 'example-private-reply' }] })
      }
      return fetchImpl(url, init)
    }
  `)
  function run(file, options = [], extra = {}) {
    return spawnSync(process.execPath, ['--require', mock, path.join(__dirname, 'problem-report-stats.cjs'), '--output', file, '--days', '2', ...options], {
      encoding: 'utf8', env: { PATH: process.env.PATH, CLOUDFLARE_ANALYTICS_TOKEN: token, ...extra },
    })
  }
  const success = run(output)
  assert.equal(success.status, 0)
  assert.equal(success.stdout + success.stderr, '')
  const report = fs.readFileSync(output, 'utf8')
  assert.ok(report.includes('P05-app-unk'))
  assert.ok(!report.includes(token))
  const blocked = path.join(dir, 'blocked.md')
  const denied = run(blocked, [], { DENIED: '1' })
  assert.equal(denied.stdout + denied.stderr, '')
  const unavailable = fs.readFileSync(blocked, 'utf8')
  assert.match(unavailable, /无数据/)
  assert.doesNotMatch(unavailable, /example-private-reply|P05-app-unk/)
  fs.writeFileSync(details, 'invalid-private-document')
  const invalid = run(path.join(dir, 'private-result.md'), ['--details', details])
  assert.equal(invalid.status, 1)
  assert.equal(invalid.stdout, '')
  assert.doesNotMatch(invalid.stderr, /private|details\.json|P05-app-unk/)
})

test('unexpected user strings never escape the query parser', () => {
  const fc = require('fast-check')
  const { parseProblemCounts } = require('./update-feed-stats.cjs')
  fc.assert(fc.property(fc.string({ maxLength: 500 }), (value) => {
    assert.deepEqual(parseProblemCounts(`p=${login}&private=${value.replaceAll('&', '%26')}`), [
      { schema: 1, day: '20261228', version: '1.0.0', os: 'macos', code: 'P05-app-unk', count: 1 },
    ])
    assert.deepEqual(parseProblemCounts(`p=${download}_1~20261228~1.0.0~windows~P05-app-unk~1~${value}`), [])
  }))
})

test('network failures outside an install are named for that operation, not for a download', async (t) => {
  const text = await report(t, [group('p=' + login.replace('unk', 'net'))])
  assert.match(text, /P05-app-net \| 登录 · 星芒 \| 无法连接服务/)
  assert.doesNotMatch(text, /下载/)
})

test('problem rows expose only day and counts, and the path and query together must fit the sender limit', async () => {
  const records = Array.from({ length: 35 }, (_, i) => {
    const tool = ['cx', 'cc', 'ds', 'gk'][i % 4]
    return `1~20261227~123456.123456.123456~windows~P${String(3 + Math.floor(i / 4)).padStart(2, '0')}-${tool}-net~1`
  })
  const query = 'p=' + records.slice(0, 26).join('_')
  assert.ok(query.length < 1500 && query.length + usagePath.length > 1500)
  const { fetchImpl } = analytics([group('p=' + login), group(query)])
  const { usage } = await collectUsageSince({ token, from, now, fetchImpl, includeProblems: true })
  assert.deepEqual(Object.keys(usage.records[0]).sort(), ['day', 'dayStart', 'problemCounts', 'weight'])
  assert.equal(usage.records.flatMap((r) => r.problemCounts).length, 1)
})
