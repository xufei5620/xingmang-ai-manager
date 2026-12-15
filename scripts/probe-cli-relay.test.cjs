const assert = require('node:assert/strict')
const test = require('node:test')

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  codexWebSearchProbeRequest, classifyCodexWebSearchProbe, probeCodexWebSearch, codexWebSearchSummaryLines,
  codexEffortProbeModel, codexPersistentProbeModel, extraProbePasses, probeResultLabel,
  structuredOutputProbeSettings, structuredOutputProbeArgv, classifyStructuredOutputProbe, structuredOutputSummaryLines,
  probedSites, UNPROBED_SITES, resolveProbeKey, PROVIDER_KEY_VARIABLES, classifyProbe, claudeStreamEvidence, displayOutput, summarize, redact, probeRunners, codexProbeConfigText, pinnedProviders,
  PROBED_PROVIDERS, KEY_VARIABLE,
} = require('./probe-cli-relay.cjs')

test('a request the endpoint rejects is the one verdict that condemns the version', () => {
  // The three regressions this list exists to catch all surfaced exactly like
  // this: the CLI's own request body came back 400 from a third-party base URL.
  assert.equal(classifyProbe({ code: 1, output: 'API Error: 400 {"type":"invalid_request_error"}' }).verdict, 'rejected')
  assert.equal(classifyProbe({ code: 1, output: "Input tag 'advisor_20260301' found using 'type'" }).verdict, 'rejected')
  assert.equal(classifyProbe({ code: 1, output: 'text content blocks must be non-empty' }).verdict, 'rejected')
})

test('a broken probe is reported as a broken probe, not as a broken version', () => {
  assert.equal(classifyProbe({ code: 1, output: 'API Error: 401 authentication_error' }).verdict, 'credential')
  assert.match(classifyProbe({ code: 1, output: '403 permission_error' }).detail, new RegExp(KEY_VARIABLE))
  assert.equal(classifyProbe({ code: 1, output: 'API Error: 429 rate_limit_error' }).verdict, 'quota')
  assert.equal(classifyProbe({ code: 1, output: '余额不足' }).verdict, 'quota')
  assert.equal(classifyProbe({ code: 1, output: 'connect ETIMEDOUT' }).verdict, 'unreachable')
  assert.equal(classifyProbe({ code: 1, output: 'API Error: 503' }).verdict, 'unreachable')
  assert.equal(classifyProbe({ code: 7, output: 'something else entirely' }).verdict, 'unknown')
})

test('a key that does not cover this tool group reads as a key problem, not a version problem', () => {
  // Every CLI draws its managed key from its own new-api group
  // (catalog.ts's managedCliKeyProfiles). One patrol key scoped to a single
  // group would otherwise condemn the other two tools' pinned versions.
  const groupRefusal = { code: 1, output: '当前分组下对于模型 gpt-6-astra 无可用渠道 (request id: abc)' }
  assert.equal(classifyProbe(groupRefusal).verdict, 'group')
  assert.match(classifyProbe(groupRefusal).detail, new RegExp(KEY_VARIABLE))
  assert.equal(classifyProbe({ code: 1, output: 'no available channel for this group' }).verdict, 'group')
  // The group refusal is usually delivered with a 4xx status, so it has to be
  // classified before the generic 400 branch claims it.
  assert.equal(classifyProbe({ code: 1, output: 'HTTP 400: 当前分组下无可用渠道' }).verdict, 'group')
})

test('a clean exit is the only pass', () => {
  assert.equal(classifyProbe({ code: 0, output: '好' }).verdict, 'ok')
  assert.equal(summarize([{ verdict: 'ok' }, { verdict: 'ok' }]).ok, true)
  assert.equal(summarize([{ verdict: 'ok' }, { verdict: 'rejected' }]).ok, false)
  // An inconclusive probe must not read as a pass: the whole point is that the
  // pin was actually exercised against the relay.
  assert.equal(summarize([{ verdict: 'ok' }, { verdict: 'quota' }]).ok, false)
  assert.equal(summarize([{ verdict: 'ok' }, { verdict: 'group' }]).ok, false)
  assert.equal(summarize([{ verdict: 'unknown' }]).ok, false)
  assert.match(summarize([{ verdict: 'rejected' }]).headline, /不要合入/)
})

test('the key never survives into anything the job prints', () => {
  const secret = 'sk-probe-abcdef'
  assert.equal(redact(`Authorization: Bearer ${secret}`, secret).includes(secret), false)
  assert.match(redact(`x ${secret} y ${secret}`, secret), /^x \*\*\* y \*\*\*$/)
  assert.equal(redact('plain text', ''), 'plain text')
  // Output is bounded before it is redacted, so a runaway CLI cannot flood the
  // job summary with megabytes of (possibly credential-bearing) text.
  assert.ok(redact('a'.repeat(1024 * 1024), secret).length <= 16 * 1024)
})

test('every probed CLI has a runner, and each runs the CLI in a narrow environment of its own', () => {
  assert.deepEqual(PROBED_PROVIDERS, ['claude', 'codex'])
  for (const provider of PROBED_PROVIDERS) {
    const runner = probeRunners[provider]
    assert.ok(runner, `${provider} must have a probe runner`)
    const environment = runner.environment('https://example.invalid', 'sk-probe', '/tmp/home')
    // A per-site HOME keeps one site's session state from answering for the
    // next one, which would turn the second probe into a no-op.
    assert.equal(environment.HOME, '/tmp/home')
    assert.equal(environment.PATH, process.env.PATH)
    // Nothing inherited: no proxy, no npm settings, no second credential.
    assert.equal(environment.ANTHROPIC_API_KEY, undefined)
    assert.equal(environment.HTTPS_PROXY, undefined)
    assert.equal(environment.OPENAI_BASE_URL, undefined)
    // The prompt is the only thing the probe asks for, and the key is never
    // one of the arguments: argv is world-readable on a shared host.
    assert.equal(runner.argv('some-model').includes('sk-probe'), false)
  }
})

test('each CLI is pointed at its own relay base URL and told which model to use', () => {
  const site = { providerBaseUrls: { claude: 'https://relay.invalid', codex: 'https://relay.invalid/v1', gemini: 'https://relay.invalid', grok: 'https://relay.invalid/v1' } }
  assert.equal(probeRunners.claude.baseUrlFor(site), 'https://relay.invalid')
  // Codex carries the /v1 suffix in its base; Claude does not.
  assert.equal(probeRunners.codex.baseUrlFor(site), 'https://relay.invalid/v1')

  assert.deepEqual(probeRunners.claude.argv('claude-opus-5').slice(-2), ['--model', 'claude-opus-5'])
  // Plain -p prints nothing while it retries, so a probe killed at the
  // timeout left only exit code 143. stream-json reports every retry's status.
  assert.deepEqual(probeRunners.claude.argv('claude-opus-5').slice(2, 5), ['--output-format', 'stream-json', '--verbose'])
  // With the default ten retries the relay's own words never reach the
  // result line before the probe timeout (2026-11-09: nine bare 503s).
  assert.equal(probeRunners.claude.environment('https://relay.invalid', 'sk-probe', '/tmp/home').CLAUDE_CODE_MAX_RETRIES, '2')
  // Codex takes its model from config.toml, not argv -- that is the file a
  // customer actually gets, so the probe exercises the same request shape.
  assert.equal(probeRunners.codex.argv('gpt-6-astra').includes('gpt-6-astra'), false)
  assert.equal(probeRunners.codex.argv('gpt-6-astra')[0], 'exec')
  assert.equal(probeRunners.codex.argv('gpt-6-astra').includes('--skip-git-repo-check'), true)
})

test('the Codex config the probe writes is the one a customer gets', () => {
  const text = codexProbeConfigText('https://relay.invalid/v1', 'gpt-6-astra')
  // wire_api and the reasoning fields are what decide the request body, which
  // is the only thing this probe can tell us about. 0.155.0's regression lived
  // exactly there.
  assert.match(text, /wire_api = "responses"/)
  assert.match(text, /requires_openai_auth = true/)
  // The transport is part of what the customer gets: WebSocket and plain
  // streaming take different paths through the relay's front proxy.
  assert.match(text, /^supports_websockets = true$/m)
  // Codex switches to its first-party request shape on exactly this name.
  assert.match(text, /^name = "OpenAI"$/m)
  assert.match(text, /model_reasoning_effort = "xhigh"/)
  assert.match(text, /base_url = "https:\/\/relay\.invalid\/v1"/)
  assert.match(text, /^model = "gpt-6-astra"$/m)
  // The customer template turns live web search on; the probe config keeps the
  // same line so the two never drift apart.
  assert.match(text, /^web_search = "live"$/m)
})

test('only the tools the list actually pins are probed', () => {
  const list = {
    claude: { recommended: { version: '2.1.277' }, blocked: [] },
    codex: { recommended: { version: '0.155.1' }, blocked: [] },
    gemini: { recommended: { version: '0.60.0' }, blocked: [] },
    grok: { recommended: { version: '9.9.9' }, blocked: [] },
  }
  // grok has no runner, and Gemini CLI is retired (2026-10-14), so a pin on
  // either must not enter the probe list.
  assert.deepEqual(pinnedProviders(list), ['claude', 'codex'])
  assert.equal(probeRunners.gemini, undefined)
  assert.deepEqual(pinnedProviders({ claude: { recommended: null }, codex: { recommended: null }, gemini: { recommended: null }, grok: { recommended: null } }), [])
})

const initLine = JSON.stringify({ type: 'system', subtype: 'init', tools: ['Bash'], usage: { input_tokens: 401, output_tokens: 503 }, model: 'claude-opus-5-5' })
function retryLine(attempt, status, error) {
  return JSON.stringify({ type: 'system', subtype: 'api_retry', attempt, max_retries: 10, retry_delay_ms: 1000, error_status: status, error })
}

test('a Claude probe killed while retrying is classified by the status it kept getting back', () => {
  // 2026-11-09: the first real run ended with exit 143 and no output at all.
  const output = [initLine, retryLine(1, 401, 'authentication_failed'), retryLine(2, 401, 'authentication_failed')].join('\n')
  const verdict = classifyProbe({ code: 1, timedOut: true, output })
  assert.equal(verdict.verdict, 'credential')
  assert.match(verdict.detail, /HTTP 401 authentication_failed,已重试 2 次/)
  assert.equal(classifyProbe({ code: 1, timedOut: true, output: [initLine, retryLine(1, 503, 'server_error')].join('\n') }).verdict, 'unreachable')
  assert.equal(classifyProbe({ code: 1, timedOut: true, output: [initLine, retryLine(1, 429, 'rate_limit')].join('\n') }).verdict, 'quota')
})

test('the numbers in Claude stream-json bookkeeping are not mistaken for an HTTP status', () => {
  // The init line carries token counts like 401 and 503; only reported errors count.
  const verdict = classifyProbe({ code: 1, timedOut: true, output: initLine })
  assert.equal(verdict.verdict, 'timeout')
  assert.match(verdict.detail, /120 秒内没答完/)
  assert.equal(claudeStreamEvidence(initLine), '')
})

test('a Claude request the relay rejects outright still condemns the version', () => {
  const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 400, result: 'API Error: 400 Input tag found' })
  assert.equal(classifyProbe({ code: 1, output: [initLine, result].join('\n') }).verdict, 'rejected')
  assert.equal(claudeStreamEvidence([initLine, result].join('\n')), 'HTTP 400 API Error: 400 Input tag found')
})

test('plain-text output and timeouts without any evidence keep their old readings', () => {
  assert.equal(claudeStreamEvidence('Reading additional input from stdin...'), null)
  assert.equal(classifyProbe({ code: 1, timedOut: true, output: 'Reading additional input from stdin...' }).verdict, 'timeout')
  // A clean exit only counts when the process was not killed for running long.
  assert.equal(classifyProbe({ code: 0, timedOut: true, output: '' }).verdict, 'timeout')
  assert.equal(summarize([{ verdict: 'ok' }, { verdict: 'timeout' }]).ok, false)
})

test('the job summary drops the Claude init line but keeps the errors', () => {
  const shown = displayOutput([initLine, retryLine(1, 401, 'authentication_failed')].join('\n'))
  assert.equal(shown.includes('"subtype":"init"'), false)
  assert.match(shown, /api_retry/)
})

test('the relay message in a Claude result line decides the verdict over the bare status', () => {
  // new-api answers a key whose group has no Claude channel with a 503.
  const result = JSON.stringify({ type: 'result', is_error: true, api_error_status: 503, result: 'API Error: 503 当前分组 default 下对于模型 x 无可用渠道' })
  const output = [initLine, retryLine(1, 503, 'server_error'), result].join('\n')
  assert.equal(classifyProbe({ code: 1, output }).verdict, 'group')
})

test('a tool with a key of its own uses it, and every other tool falls back to the shared key', () => {
  // 2026-11-09: the shared key sat in the GPT group, and Claude was answered
  // with "分组 GPT 下模型 claude-opus-5-5 无可用渠道".
  const environment = { XINGMANG_CLI_PATROL_KEY: 'sk-shared', XINGMANG_CLI_PATROL_KEY_CLAUDE: 'sk-claude' }
  assert.deepEqual(resolveProbeKey('claude', environment), { variable: 'XINGMANG_CLI_PATROL_KEY_CLAUDE', secret: 'sk-claude' })
  assert.deepEqual(resolveProbeKey('codex', environment), { variable: KEY_VARIABLE, secret: 'sk-shared' })
  // An unset (or empty, as GitHub passes a missing secret) dedicated key falls back.
  assert.deepEqual(resolveProbeKey('claude', { XINGMANG_CLI_PATROL_KEY: 'sk-shared', XINGMANG_CLI_PATROL_KEY_CLAUDE: '' }), { variable: KEY_VARIABLE, secret: 'sk-shared' })
  assert.equal(PROVIDER_KEY_VARIABLES.codex, undefined)
})

test('the report names the secret that was actually used', () => {
  const refusal = { code: 1, output: '分组 GPT 下模型 claude-opus-5-5 无可用渠道' }
  assert.match(classifyProbe(refusal, 'XINGMANG_CLI_PATROL_KEY_CLAUDE').detail, /XINGMANG_CLI_PATROL_KEY_CLAUDE/)
  assert.match(classifyProbe({ code: 1, output: '401 Invalid API key' }, 'XINGMANG_CLI_PATROL_KEY_CLAUDE').detail, /XINGMANG_CLI_PATROL_KEY_CLAUDE/)
})

test('the history-account site is listed as untested instead of being probed with a key it cannot accept', () => {
  // 2026-11-09: every probe against api.solov.cc came back 401 -- the patrol
  // keys belong to the Xingmang (new-api) account, which that site does not share.
  const sites = [{ id: 'solov' }, { id: 'solov-api' }]
  assert.deepEqual(probedSites(sites).map((site) => site.id), ['solov'])
  assert.match(UNPROBED_SITES['solov-api'], /不测/)
  // Only that one site is exempt; a new relay site is probed by default.
  assert.deepEqual(probedSites([{ id: 'solov' }, { id: 'new-site' }]).map((site) => site.id), ['solov', 'new-site'])
})

// Lines copied from Claude Code 2.1.319's --debug-file against a local fake
// gateway (2026-11-17), one that answered and one that refused output_format.
const ANSWERED_HOOK_LOG = [
  '2026-11-17T01:22:47.294Z [DEBUG] Hooks: Querying model with 1 messages',
  '2026-11-17T01:22:47.308Z [DEBUG] [API REQUEST] /v1/messages source=hook_prompt',
  '2026-11-17T01:22:47.316Z [DEBUG] Hooks: Model response: {"ok":true}',
].join('\n')
// Claude Code 2.1.330 against the same kind of fake gateway (2026-11-23): the
// debug log no longer quotes the hook's answer, only what the hook decided.
const ANSWERED_HOOK_LOG_2_1_330 = [
  '2026-11-23T02:32:48.597Z [DEBUG] Hooks: Querying model with 1 messages',
  '2026-11-23T02:32:48.610Z [DEBUG] [API REQUEST] /v1/messages source=hook_prompt',
  '2026-11-23T02:32:48.623Z [DEBUG] Hooks: Prompt hook condition was met',
].join('\n')
const UNPARSED_HOOK_LOG_2_1_330 = [
  '2026-11-23T02:32:04.759Z [DEBUG] Hooks: Querying model with 1 messages',
  '2026-11-23T02:32:04.792Z [DEBUG] Hooks: error parsing response as JSON (1 chars)',
].join('\n')
const REFUSED_HOOK_LOG = [
  '2026-11-17T01:22:39.638Z [DEBUG] [API REQUEST] /v1/messages source=hook_prompt',
  '2026-11-17T01:22:39.642Z [ERROR] API error (attempt 1/3): 400 400 {"type":"error","error":{"type":"invalid_request_error","message":"output_format: Extra inputs are not permitted"}}',
  '2026-11-17T01:22:39.651Z [ERROR] Hooks: prompt-hook evaluator API error: API Error: 400 output_format: Extra inputs are not permitted',
].join('\n')

test('the structured-output check runs a prompt hook, the one -p request that uses structured outputs', () => {
  // Session titles are only requested interactively, and --json-schema goes
  // through a tool, so a prompt hook is what makes -p send output_config.format.
  const hooks = structuredOutputProbeSettings().hooks
  assert.deepEqual(Object.keys(hooks), ['UserPromptSubmit'])
  assert.equal(hooks.UserPromptSubmit[0].hooks[0].type, 'prompt')
  // Same prompt and model as the version probe; the debug file only adds a
  // local log, and the key is never an argument.
  const argv = structuredOutputProbeArgv('claude-opus-5', '/tmp/home/claude-debug.log')
  assert.deepEqual(argv.slice(0, 2), probeRunners.claude.argv('claude-opus-5').slice(0, 2))
  assert.deepEqual(argv.slice(-4), ['--model', 'claude-opus-5', '--debug-file', '/tmp/home/claude-debug.log'])
  // The check must see the request a customer's Claude Code sends, so the
  // runner environment may not switch structured outputs off.
  assert.equal(probeRunners.claude.environment('https://relay.invalid', 'sk-probe', '/tmp/home').CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS, undefined)
})

test('an answered hook means the relay takes structured outputs, and a 400 means it refuses them', () => {
  assert.equal(classifyStructuredOutputProbe(ANSWERED_HOOK_LOG).verdict, 'accepted')
  // 2.1.330 only logs the verdict; an answer it could not parse still came back.
  assert.equal(classifyStructuredOutputProbe(ANSWERED_HOOK_LOG_2_1_330).verdict, 'accepted')
  assert.equal(classifyStructuredOutputProbe(UNPARSED_HOOK_LOG_2_1_330).verdict, 'accepted')
  const refused = classifyStructuredOutputProbe(REFUSED_HOOK_LOG)
  assert.equal(refused.verdict, 'rejected')
  // The relay's own words go into the summary, so a person can tell a refusal
  // of output_format from some other 400.
  assert.match(refused.detail, /output_format: Extra inputs are not permitted/)
})

test('a hook request that failed for any other reason says nothing about structured outputs', () => {
  // A key outside the Claude group is often refused with a 4xx; it must not
  // read as a relay that drops structured outputs.
  const group = '[ERROR] Hooks: prompt-hook evaluator API error: API Error: 400 当前分组下对于模型 claude-opus-5-5 无可用渠道'
  assert.equal(classifyStructuredOutputProbe(group).verdict, 'unknown')
  assert.equal(classifyStructuredOutputProbe('[ERROR] Hooks: prompt-hook evaluator API error: API Error: 503 upstream').verdict, 'unknown')
  assert.equal(classifyStructuredOutputProbe('[ERROR] Hooks: prompt-hook evaluator API error: API Error: 401 Invalid API key').verdict, 'unknown')
  // A later CLI that words its debug log differently leaves the check
  // undecided instead of guessing.
  assert.equal(classifyStructuredOutputProbe('').verdict, 'unknown')
})

test('a hook that got no answer in time is undecided and says so instead of blaming the log format', () => {
  // 2.1.333 and 2.1.337 both log this when the relay answers the hook request
  // with 5xx until the 30-second limit (local fake endpoint, 2026-12-07).
  const timedOut = classifyStructuredOutputProbe([
    '2026-12-07T02:58:11.201Z [DEBUG] Hooks: Querying model with 1 messages',
    '2026-12-07T02:58:41.202Z [WARN] Hooks: prompt hook (UserPromptSubmit) got no verdict in time, after 30001ms (limit 30000ms)',
  ].join('\n'))
  assert.equal(timedOut.verdict, 'unknown')
  assert.match(timedOut.detail, /got no verdict in time/)
  assert.doesNotMatch(timedOut.detail, /改了日志写法/)
  // Anything else still leaves the check undecided, but the last hook line it
  // did log goes into the summary so the next person can tell what happened.
  const queried = classifyStructuredOutputProbe([
    '2026-12-07T02:58:11.180Z [DEBUG] Hooks: checkForNewResponses returning 0 responses, 0 hooks still pending',
    '2026-12-07T02:58:11.201Z [DEBUG] Hooks: Querying model with 1 messages',
  ].join('\n'))
  assert.equal(queried.verdict, 'unknown')
  assert.match(queried.detail, /「\[DEBUG\] Hooks: Querying model with 1 messages」/)
})

test('the structured-output section names the fix and is left out when Claude was not probed', () => {
  assert.deepEqual(structuredOutputSummaryLines([]), [])
  const lines = structuredOutputSummaryLines([
    { siteId: 'solov', verdict: 'rejected', detail: '中转拒绝了结构化输出请求:API Error: 400' },
    { siteId: 'other', verdict: 'accepted', detail: '结构化输出请求正常返回' },
  ])
  assert.ok(lines.some((line) => line.includes('`solov`') && line.includes('**不收**')))
  assert.ok(lines.some((line) => line.includes('`other`') && line.includes('| 收 |')))
  // The section tells the reader the fix and that the job verdict ignores it:
  // whether the relay takes structured outputs is a property of the relay,
  // not a regression of the pinned version.
  assert.ok(lines.some((line) => line.includes('CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS') && line.includes('不让作业变红')))
})

test('the Codex persistent pass runs on the first menu model of the bundled catalog that offers the level', () => {
  // persistent goes out as reasoning.effort "disabled" plus a developer
  // message of its own, so the default-model pass says nothing about whether
  // the relay and its upstream take it.
  const bundled = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'bundled-catalog', 'codex-models', 'models.json'), 'utf8'))
  assert.equal(codexPersistentProbeModel(bundled), 'gpt-6.3-astra')
  const level = (effort) => ({ effort, description: effort })
  assert.equal(codexPersistentProbeModel({ models: [
    { slug: 'gpt-hidden', visibility: 'hide', supported_reasoning_levels: [level('persistent')] },
    { slug: 'gpt-plain', visibility: 'list', supported_reasoning_levels: [level('xhigh'), level('ultra')] },
    { slug: 'gpt-long', visibility: 'list', supported_reasoning_levels: [level('xhigh'), level('persistent')] },
  ] }), 'gpt-long')
  assert.equal(codexPersistentProbeModel({ models: [{ slug: 'gpt-plain', visibility: 'list', supported_reasoning_levels: [level('xhigh')] }] }), null)
  assert.equal(codexPersistentProbeModel(null), null)
  assert.equal(codexPersistentProbeModel({}), null)
})

test('only Codex gets the extra persistent pass, and only while its catalog offers one', () => {
  const catalog = { models: [{ slug: 'gpt-long', visibility: 'list', supported_reasoning_levels: [{ effort: 'persistent', description: '' }] }] }
  assert.deepEqual(extraProbePasses('codex', catalog), [{ model: 'gpt-long', effort: 'persistent', label: '「持续」档 gpt-long' }])
  assert.deepEqual(extraProbePasses('claude', catalog), [])
  assert.deepEqual(extraProbePasses('codex', { models: [] }), [])
})

test('the Codex Max pass runs on the first menu model that offers max, next to the persistent pass', () => {
  // The desktop reasoning menu written for customers includes Max, which
  // goes out as reasoning.effort "max": the default xhigh pass says nothing
  // about whether the relay takes it.
  const bundled = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'bundled-catalog', 'codex-models', 'models.json'), 'utf8'))
  assert.equal(codexEffortProbeModel(bundled, 'max'), 'gpt-6.3-astra')
  assert.deepEqual(extraProbePasses('codex', bundled).map((pass) => pass.effort), ['persistent', 'max'])
  const level = (effort) => ({ effort, description: effort })
  const catalog = { models: [
    { slug: 'gpt-hidden', visibility: 'hide', supported_reasoning_levels: [level('max')] },
    { slug: 'gpt-deep', visibility: 'list', supported_reasoning_levels: [level('xhigh'), level('max')] },
  ] }
  assert.deepEqual(extraProbePasses('codex', catalog), [{ model: 'gpt-deep', effort: 'max', label: 'Max 档 gpt-deep' }])
  assert.deepEqual(extraProbePasses('claude', catalog), [])
  assert.equal(codexEffortProbeModel({ models: [{ slug: 'gpt-plain', visibility: 'list', supported_reasoning_levels: [level('xhigh')] }] }, 'max'), null)

  const regular = codexProbeConfigText('https://relay.invalid/v1', 'gpt-6.3-astra')
  const max = codexProbeConfigText('https://relay.invalid/v1', 'gpt-6.3-astra', 'max')
  assert.match(max, /^model_reasoning_effort = "max"$/m)
  assert.equal(max.replace('"max"', '"xhigh"'), regular)
})

test('the persistent pass changes nothing in the Codex config but the reasoning level', () => {
  const regular = codexProbeConfigText('https://relay.invalid/v1', 'gpt-6.3-astra')
  const persistent = codexProbeConfigText('https://relay.invalid/v1', 'gpt-6.3-astra', 'persistent')
  assert.match(persistent, /^model_reasoning_effort = "persistent"$/m)
  assert.equal(persistent.replace('"persistent"', '"xhigh"'), regular)

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-probe-test-'))
  try {
    probeRunners.codex.prepare(home, 'https://relay.invalid/v1', 'sk-probe', 'gpt-6.3-astra', 'persistent')
    assert.equal(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), persistent)
    probeRunners.codex.prepare(home, 'https://relay.invalid/v1', 'sk-probe', 'gpt-6-astra')
    assert.match(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), /^model_reasoning_effort = "xhigh"$/m)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('the job summary names the extra pass a row belongs to', () => {
  const cliCatalog = { codex: { name: 'Codex' } }
  assert.equal(probeResultLabel({ provider: 'codex' }, cliCatalog), 'Codex')
  assert.equal(probeResultLabel({ provider: 'codex', pass: '「持续」档 gpt-6.3-astra' }, cliCatalog), 'Codex（「持续」档 gpt-6.3-astra）')
})

test('the Codex web search probe sends what Codex 0.177.3 sends to the relay search route', () => {
  const { url, body } = codexWebSearchProbeRequest('https://relay.example/v1/', 'gpt-6.3-astra', 'probe-1')
  assert.equal(url, 'https://relay.example/v1/alpha/search')
  assert.deepEqual(Object.keys(body).sort(), ['commands', 'id', 'input', 'max_output_tokens', 'model', 'settings'])
  assert.equal(body.model, 'gpt-6.3-astra')
  assert.equal(body.commands.search_query.length, 1)
  assert.deepEqual(body.settings, { allowed_callers: ['direct'], external_web_access: true })
})

test('the web search probe only says the relay cannot take it when the relay says so', () => {
  assert.equal(classifyCodexWebSearchProbe({ status: 200, text: '{"output":"…","results":[{"url":"https://a"}]}' }).verdict, 'accepted')
  assert.equal(classifyCodexWebSearchProbe({ status: 200, text: '{"output":"…"}' }).verdict, 'accepted')
  assert.equal(classifyCodexWebSearchProbe({ status: 200, text: '<html>' }).verdict, 'unknown')
  assert.equal(classifyCodexWebSearchProbe({ status: 400, text: '{"error":{"message":"channel does not support /v1/alpha/search"}}' }).verdict, 'rejected')
  assert.equal(classifyCodexWebSearchProbe({ status: 503, text: '当前分组 GPT 下对于模型 gpt-6.3-astra 无可用渠道' }).verdict, 'rejected')
  assert.equal(classifyCodexWebSearchProbe({ status: 404, text: 'Not Found' }).verdict, 'rejected')
  // A key, balance or network problem says nothing about the route.
  assert.equal(classifyCodexWebSearchProbe({ status: 401, text: '无效的令牌' }).verdict, 'unknown')
  assert.equal(classifyCodexWebSearchProbe({ status: 429, text: 'rate limit' }).verdict, 'unknown')
  assert.equal(classifyCodexWebSearchProbe({ status: 500, text: 'upstream error' }).verdict, 'unknown')
  assert.equal(classifyCodexWebSearchProbe({ error: 'fetch failed' }).verdict, 'unknown')
})

test('the web search probe keeps the key out of what it reports and does not follow redirects', async () => {
  const secret = 'sk-probe-secret-value-123456'
  const calls = []
  async function fakeFetch(url, init) {
    calls.push({ url, init })
    return { status: 400, text: async () => `{"error":{"message":"channel does not support /v1/alpha/search for ${secret}"}}` }
  }
  const site = { id: 'solov', providerBaseUrls: { codex: 'https://relay.example/v1' } }
  const result = await probeCodexWebSearch(site, { variable: KEY_VARIABLE, secret }, 'gpt-6.3-astra', fakeFetch)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://relay.example/v1/alpha/search')
  assert.equal(calls[0].init.headers.authorization, `Bearer ${secret}`)
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(result.verdict, 'rejected')
  assert.equal(result.detail.includes(secret), false)

  const thrown = await probeCodexWebSearch(site, { variable: KEY_VARIABLE, secret }, 'gpt-6.3-astra', async () => { throw new Error('connect ECONNREFUSED') })
  assert.equal(thrown.verdict, 'unknown')
})

test('the web search probe judges by the plain output Codex 0.177.3 requires, not by the encrypted copy', () => {
  const both = classifyCodexWebSearchProbe({ status: 200, text: JSON.stringify({ encrypted_output: 'gAAAA', output: 'result text', results: [{}, {}] }) })
  assert.equal(both.verdict, 'accepted')
  assert.match(both.detail, /明文结果 11 字/)
  assert.match(both.detail, /results 2 条/)
  // Codex cannot read a reply without output at all: the model gets an error, as if it never searched.
  const encryptedOnly = classifyCodexWebSearchProbe({ status: 200, text: JSON.stringify({ encrypted_output: 'gAAAA', results: [] }) })
  assert.equal(encryptedOnly.verdict, 'rejected')
  assert.match(encryptedOnly.detail, /encrypted_output/)
  assert.equal(encryptedOnly.detail.includes('gAAAA'), false)
  assert.equal(classifyCodexWebSearchProbe({ status: 200, text: '{"something":"else"}' }).verdict, 'unknown')
  assert.equal(classifyCodexWebSearchProbe({ status: 200, text: '', truncated: true }).verdict, 'unknown')
})

test('the web search probe reads a reply far larger than 64KB to the end', async () => {
  const reply = JSON.stringify({ encrypted_output: 'x'.repeat(200 * 1024), output: 'result text', results: [{}] })
  async function fakeFetch() {
    return { status: 200, text: async () => reply }
  }
  const site = { id: 'solov', providerBaseUrls: { codex: 'https://relay.example/v1' } }
  const result = await probeCodexWebSearch(site, { variable: KEY_VARIABLE, secret: 'sk-probe-secret-value-123456' }, 'gpt-6.3-astra', fakeFetch)
  assert.equal(result.verdict, 'accepted')
})

test('the web search section only appears when Codex was probed', () => {
  assert.deepEqual(codexWebSearchSummaryLines([]), [])
  const lines = codexWebSearchSummaryLines([{ siteId: 'solov', model: 'gpt-6.3-astra', verdict: 'rejected', detail: '中转没有这条路(404)' }])
  assert.ok(lines.some((line) => line.includes('**接不住**') && line.includes('`solov`')))
})
