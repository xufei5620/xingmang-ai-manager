// CI-only. 装上 electron/cli-verified-versions.ts 钉住的每一个 CLI 版本,然后
// 对 relay-sites.ts 里的每个中转站点各跑一次最小请求,回答「这些版本在我们
// 自己的中转上还能不能用」。
//
// 为什么非跑真的 CLI 不可:名单要挡的三次上游回归(Claude Code 2.1.265-2.1.267、
// 2.1.275-2.1.276,Codex 0.155.0)都是 CLI 自己发出的请求体被第三方端点拒掉,用
// curl 手搓一个请求验证不了 —— 出问题的正是 CLI 构造请求的那一段。连接自检
// (connection-check.ts)也验证不了:它只读模型清单,而 Codex 打的是 /responses,
// 请求体天差地别。Gemini CLI 已下线(2026-10-14),不再探测。
//
// The probe key is a real, billable credential. Claude Code takes it from the
// child process environment; Codex ignores OPENAI_API_KEY for a
// custom model provider (verified against 0.155.1: `auth.header_attached=false`
// with the variable set) and reads $CODEX_HOME/auth.json instead, so its key is
// written 0600 into a per-probe temporary home that is removed in a finally.
// It never reaches argv -- argv is world-readable on a shared host -- and every
// line this script prints or writes to the job summary goes through redact().
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')

const root = path.resolve(__dirname, '..')
const KEY_VARIABLE = 'XINGMANG_CLI_PATROL_KEY'
/**
 * new-api 的一把令牌只属于一个分组,而每个 CLI 的托管 Key 绑在各自的分组上
 * (catalog.ts 的 managedCliKeyProfiles)。所以一把共用的巡检 Key 只能覆盖其中
 * 一个工具:2026-11-09 配上的那把在 GPT 分组,Claude 被答成「分组 GPT 下模型
 * claude-opus-5-5 无可用渠道」。某个工具单独配了这里的 secret 就用它,没配就退回
 * 共用的那把。
 */
const PROVIDER_KEY_VARIABLES = { claude: 'XINGMANG_CLI_PATROL_KEY_CLAUDE' }
/**
 * 不探测的站点和原因。历史账号站 api.solov.cc 是 sub2api,它的 Key 和星芒账号
 * (xm.solov.cc,new-api)不通用,巡检 Key 打过去只会是 401(2026-11-09 实测);
 * yoyo 同日定「历史站不测」。summary 里照样列出它,写明没测,不算通过。
 */
const UNPROBED_SITES = { 'solov-api': '历史账号站，巡检密钥是星芒账号的、在那边不认，2026-11-09 定不测' }
const PROBE_PROMPT = '回答一个字:好'
const MAX_CAPTURED_BYTES = 16 * 1024
const PROBE_TIMEOUT_MS = 120_000
const INSTALL_TIMEOUT_MS = 300_000

/** 探测哪几个 CLI,按这个顺序。名单里 recommended 为 null 的会被跳过。 */
const PROBED_PROVIDERS = ['claude', 'codex']

/**
 * 把 TS 源码编译进内存再 require。名单与站点表都是零 Node 依赖模块(I6),
 * 但它们是 TypeScript,.cjs 脚本不能直接 require —— 用仓库已有的 esbuild
 * 打一次,比在这里用正则去抠版本号可靠得多(抠错了这个作业就在测空气)。
 */
function loadTypeScriptModule(entry) {
  const { buildSync } = require(path.join(root, 'node_modules', 'esbuild'))
  const built = buildSync({
    entryPoints: [path.join(root, entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  })
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-cli-probe-'))
  const file = path.join(directory, 'module.cjs')
  fs.writeFileSync(file, built.outputFiles[0].text, 'utf8')
  try {
    return require(file)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

/** 这个工具用哪一把探测 Key:单独配了就用单独的,否则用共用的。 */
function resolveProbeKey(provider, environment) {
  const dedicated = PROVIDER_KEY_VARIABLES[provider]
  if (dedicated && environment[dedicated]) return { variable: dedicated, secret: environment[dedicated] }
  return { variable: KEY_VARIABLE, secret: environment[KEY_VARIABLE] || '' }
}

/** 密钥永远不许进日志或 job summary。 */
function redact(text, secret) {
  const bounded = String(text).slice(0, MAX_CAPTURED_BYTES)
  if (!secret) return bounded
  return bounded.split(secret).join('***')
}

/**
 * 判定一次探测的结论。只有「请求体被端点拒掉」这一类才算名单要挡的回归;
 * 凭据、分组、额度、网络问题是探测本身坏了,要分开说,不能混成「这个版本不能用」。
 *
 * 分组这一层是三个工具一起探测之后才出现的:每个 CLI 的托管 Key 绑在各自的
 * new-api 分组上(catalog.ts 的 managedCliKeyProfiles),一把只覆盖 Claude 分组
 * 的巡检 Key 打到 Codex 上就会被判成「当前分组下无可用渠道」。那不是
 * 版本的问题,报告要说清需要的是一把什么样的 Key。关键词与
 * connection-check.ts 的 groupHints 同源。
 */
function classifyProbe({ code, output, timedOut }, keyVariable = KEY_VARIABLE) {
  if (code === 0 && !timedOut) return { verdict: 'ok', detail: '请求成功返回' }
  const evidence = claudeStreamEvidence(output)
  // Claude Code 的 stream-json 里除了出错的那一行,还有一大段带数字的初始化信息
  // (工具清单、token 计数),拿整段去匹配「401」「5xx」会认错;只看它报出的错误。
  const text = evidence === null ? String(output) : evidence
  const suffix = evidence ? `(最后一次:${evidence})` : ''
  if (/无可用渠道|无可用的渠道|当前分组|no available channel/i.test(text)) {
    return { verdict: 'group', detail: `探测 Key 的分组里没有这个工具的渠道,换一把覆盖该分组的 ${keyVariable}${suffix}` }
  }
  if (/\b400\b|invalid_request_error|Input tag|must be non-empty/i.test(text)) {
    return { verdict: 'rejected', detail: `端点拒绝了 CLI 发出的请求(400 类)${suffix}` }
  }
  if (/\b401\b|\b403\b|authentication_error|authentication_failed|permission_error|invalid api key|无效的令牌/i.test(text)) {
    return { verdict: 'credential', detail: `探测凭据被拒(401/403),请检查仓库 secret ${keyVariable}${suffix}` }
  }
  if (/\b429\b|rate_limit|quota|额度|余额/i.test(text)) {
    return { verdict: 'quota', detail: `探测账号额度或速率受限,这次判定不了版本${suffix}` }
  }
  if (/\b5\d\d\b|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up/i.test(text)) {
    return { verdict: 'unreachable', detail: `中转不可达或返回 5xx,这次判定不了版本${suffix}` }
  }
  if (timedOut) {
    return { verdict: 'timeout', detail: `${PROBE_TIMEOUT_MS / 1000} 秒内没答完,被强制结束,这次判定不了版本${suffix}` }
  }
  return { verdict: 'unknown', detail: `CLI 以退出码 ${code} 结束,原因未归类${suffix}` }
}

/**
 * Claude Code 跑在 `--output-format stream-json --verbose` 下时,每次重试都会打一行
 * `{"type":"system","subtype":"api_retry","error_status":401,...}`,结束时打一行带
 * `api_error_status` 的 result。纯 `-p` 在重试期间什么都不输出,被超时杀掉时作业
 * 只剩一个退出码 143,看不出中转回的是什么(2026-11-09 第一次真跑就是这样)。
 * 不是 stream-json 的输出返回 null,调用方照旧拿整段文本去判。
 */
function claudeStreamEvidence(output) {
  const events = []
  for (const line of String(output).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed.type === 'string') events.push(parsed)
    } catch {
      // A line cut off by the timeout or the capture bound is just skipped.
    }
  }
  if (events.length === 0) return null
  const result = events.filter((event) => event.type === 'result').pop()
  if (result && (result.is_error || result.api_error_status)) {
    return [result.api_error_status ? `HTTP ${result.api_error_status}` : '', typeof result.result === 'string' ? result.result.slice(0, 300) : '']
      .filter(Boolean).join(' ')
  }
  const retries = events.filter((event) => event.type === 'system' && event.subtype === 'api_retry')
  const last = retries.pop()
  if (last) return `HTTP ${last.error_status} ${last.error || ''}`.trim() + `,已重试 ${retries.length + 1} 次`
  return ''
}

/** 写进 job summary 的输出:stream-json 的初始化那一行只是工具清单,去掉免得挤掉真正的错误。 */
function displayOutput(output) {
  return String(output).split('\n').filter((line) => !/^\{"type":"system","subtype":"init"/.test(line.trim())).join('\n')
}

/**
 * Claude Code 起对话标题、找记忆、跑提示钩子时发的是「结构化输出」请求(带
 * `structured-outputs-2025-12-15` beta 和 `output_config.format`)。中转不收时这几样
 * 静默失败:CLI 被 400 拒掉后不报错,标题就不写了,星芒首页「最近对话」只能显示
 * 第一句话(2026-11-15 在本地假接口上对 2.1.319 实测;那次也实测了
 * CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS 能让标题回来)。
 *
 * 起标题只在交互模式里发,`-p` 不发;`-p --json-schema` 走的是一个工具,也不发这种
 * 请求。能让 `-p` 发出同一种请求的是提示钩子(type: "prompt"):同一个型号、同一个
 * beta、同一种 output_config.format。所以这一项在临时 HOME 里放一个
 * UserPromptSubmit 提示钩子,看 CLI 自己的调试日志:钩子拿到回答会记一行
 * 「Hooks: Model response:」(2.1.326 之后改记「Hooks: Prompt hook condition was met」这类判定),
 * 请求失败会记「Hooks: prompt-hook evaluator API error: …」。
 *
 * 它不让作业变红:收不收是中转的能力,不是这个版本的回归,不该挡住抬版本。
 */
const STRUCTURED_OUTPUT_DEBUG_FILE = 'claude-debug.log'

/** 临时 HOME 里 ~/.claude/settings.json 的全部内容:只有一个放行的提示钩子。 */
function structuredOutputProbeSettings() {
  return {
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'prompt', prompt: 'Allow this prompt. $ARGUMENTS' }] }],
    },
  }
}

/** 和主探测同一个提示、同一个型号;`--debug-file` 只多写一份本地日志,不改请求。 */
function structuredOutputProbeArgv(model, debugFile) {
  return ['-p', PROBE_PROMPT, '--model', model, '--debug-file', debugFile]
}

/** 读调试日志下结论。分组、凭据、5xx 这类失败说明不了收不收,一律算没测出。 */
function classifyStructuredOutputProbe(debugLog) {
  const text = String(debugLog)
  // 2.1.326 之后的版本(2.1.330 上核过)调试日志不再写钩子回答的原文,只写判定结果或「解析失败(N chars)」;这几行出现同样说明请求拿到了回答。
  if (/Hooks: Model response:|Hooks: Prompt hook condition (?:was met|was not met|judged impossible)|Hooks: error parsing response as JSON/.test(text)) {
    return { verdict: 'accepted', detail: '结构化输出请求正常返回' }
  }
  const failure = /prompt-hook evaluator API error:\s*(.*)/.exec(text)
  if (failure) {
    const message = failure[1].trim().slice(0, 300)
    if (!/无可用渠道|无可用的渠道|当前分组|no available channel/i.test(message) && /\b400\b|invalid_request_error/i.test(message)) {
      return { verdict: 'rejected', detail: `中转拒绝了结构化输出请求:${message}` }
    }
    return { verdict: 'unknown', detail: `钩子的请求没成功,但不是被拒(${message}),这次判定不了` }
  }
  // 钩子 30 秒内没拿到回答时 CLI 只记这一行(2.1.333、2.1.337 在本地假接口上一样):中转慢或上游 5xx 在重试,不是改了日志写法。
  const timedOut = /Hooks: prompt hook \([^)]*\) got no verdict in time[^\n]*/.exec(text)
  if (timedOut) {
    return { verdict: 'unknown', detail: `钩子在时限内没等到回答(${timedOut[0].trim().slice(0, 200)}),这次判定不了` }
  }
  // 把最后一行钩子日志带进 summary,下回不用猜是没发出去、没等到还是 CLI 换了写法。
  const lastHookLine = text.split('\n').filter((line) => /Hooks: /.test(line) && !/checkForNewResponses/.test(line)).pop()
  if (lastHookLine) {
    return { verdict: 'unknown', detail: `调试日志里没有钩子请求的结果,最后一行钩子日志是「${lastHookLine.replace(/^\S+\s+/, '').trim().slice(0, 200)}」,这次判定不了` }
  }
  return { verdict: 'unknown', detail: '调试日志里没有钩子请求的结果,可能是 CLI 改了日志写法,这次判定不了' }
}

async function probeStructuredOutputs(executable, site, key, model) {
  const { secret } = key
  const runner = probeRunners.claude
  const baseUrl = runner.baseUrlFor(site)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-cli-home-'))
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), `${JSON.stringify(structuredOutputProbeSettings())}\n`, 'utf8')
    const debugFile = path.join(home, STRUCTURED_OUTPUT_DEBUG_FILE)
    await runCommand(executable, structuredOutputProbeArgv(model, debugFile), {
      cwd: home,
      env: runner.environment(baseUrl, secret, home),
      timeoutMs: PROBE_TIMEOUT_MS,
    })
    const debugLog = fs.existsSync(debugFile) ? fs.readFileSync(debugFile, 'utf8') : ''
    const { verdict, detail } = classifyStructuredOutputProbe(debugLog)
    return { siteId: site.id, verdict, detail: redact(detail, secret) }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

/** summary 里「收不收结构化输出」那一节。没探测 Claude 时没有这一节。 */
function structuredOutputSummaryLines(results) {
  if (results.length === 0) return []
  const labels = { accepted: '收', rejected: '**不收**', unknown: '没测出' }
  return [
    '',
    '### Claude Code：中转收不收结构化输出',
    '',
    '不影响上面的结论，也不让作业变红。不收时客户的对话标题、记忆查找、提示钩子会静默失败，修法是在星芒写的 Claude Code 配置里加 `CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS`（见 `docs/CLI-VERIFIED-VERSIONS.md`）。',
    '',
    '| 站点 | 结论 | 说明 |',
    '| --- | --- | --- |',
    ...results.map((result) => `| \`${result.siteId}\` | ${labels[result.verdict] || '没测出'} | ${result.detail} |`),
  ]
}

/**
 * GPT-6.x 用密钥时,Codex 的网页搜索不在对话请求里:模型要搜时,Codex 自己的 web.run 另发
 * POST {base_url}/alpha/search(rust-v0.177.0 的 ext/web-search 与 codex-api endpoint/search.rs;
 * 0.177.3 连本机假中转看过)。中转那头 new-api rc.22 起有这条路由,但只有 Codex、Sub2API、NewAPI、
 * 高级自定义这几类渠道接得住,每次按一次 web_search_preview 计费。yoyo 12-14「加搜索探测」:看 xm 接不接得住。
 *
 * 这一轮不起 CLI,照 0.177.3 发的样子直接发一次:要不要搜是模型自己定的,起 CLI 说一句话多半测不到它,
 * 还要多花一轮对话的钱。只报不拦,跟结构化输出那一节一样。
 */
const CODEX_WEB_SEARCH_QUERY = 'OpenAI Codex changelog'
const CODEX_WEB_SEARCH_TIMEOUT_MS = 60_000
// 12-14 头一次真跑,回话里光加密的那份就把原先的 64KB 撑满了,截断以后读不出 Codex 要的明文 output。
const CODEX_WEB_SEARCH_MAX_BYTES = 8 * 1024 * 1024

/** 请求体与 0.177.3 发的同形:id、model、input(对话)、commands.search_query、settings、max_output_tokens。 */
function codexWebSearchProbeRequest(baseUrl, model, id) {
  return {
    url: `${String(baseUrl).replace(/\/+$/, '')}/alpha/search`,
    body: {
      id,
      model,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: `搜一下 ${CODEX_WEB_SEARCH_QUERY}` }] }],
      commands: { search_query: [{ q: CODEX_WEB_SEARCH_QUERY }] },
      settings: { allowed_callers: ['direct'], external_web_access: true },
      max_output_tokens: 10000,
    },
  }
}

/**
 * 下结论。Codex 0.177.3 的 SearchResponse 只有明文 output 是必填的(encrypted_output、results 可选,
 * codex-api/src/search.rs):回了 200 却没有 output,Codex 整份读不了,模型拿到的是报错,跟没搜一样。
 * 分组、凭据、余额、5xx 这类说明不了中转接不接得住,一律算没测出。
 */
function classifyCodexWebSearchProbe({ status, text, error, truncated = false }) {
  if (error) return { verdict: 'unknown', detail: `请求没发成(${String(error).slice(0, 200)}),这次判定不了` }
  const body = String(text || '')
  const excerpt = body.replace(/\s+/g, ' ').trim().slice(0, 300)
  if (status >= 200 && status < 300) {
    if (truncated) return { verdict: 'unknown', detail: `回了 ${status},但回话超过 ${CODEX_WEB_SEARCH_MAX_BYTES / 1024 / 1024}MB 没读完,这次判定不了` }
    let parsed = null
    try { parsed = JSON.parse(body) } catch { parsed = null }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { verdict: 'unknown', detail: `回了 ${status},但不是 JSON:${excerpt}` }
    }
    const keys = Object.keys(parsed).sort().join('、') || '(空)'
    const results = Array.isArray(parsed.results) ? parsed.results.length : null
    const encrypted = typeof parsed.encrypted_output === 'string' ? parsed.encrypted_output.length : null
    const extras = [
      results === null ? '没有 results' : `results ${results} 条`,
      encrypted === null ? null : `另带加密结果 ${encrypted} 字`,
    ].filter(Boolean).join(',')
    if (typeof parsed.output === 'string') {
      return { verdict: 'accepted', detail: `Codex 读得了:明文结果 ${parsed.output.length} 字,${extras}` }
    }
    if (encrypted !== null) {
      return { verdict: 'rejected', detail: `回了结果,但只有加密的那份、没有 Codex 要的明文 output,Codex 读不了(回话里的键:${keys})` }
    }
    return { verdict: 'unknown', detail: `回了 ${status},但不是 Codex 认得的搜索结果(回话里的键:${keys})` }
  }
  if (/does not support \/v1\/alpha\/search/i.test(body)) return { verdict: 'rejected', detail: `当前分组的渠道接不住这种请求:${excerpt}` }
  if (/无可用渠道|无可用的渠道|no available channel/i.test(body)) return { verdict: 'rejected', detail: `分组里没有能接这种请求的渠道:${excerpt}` }
  if (status === 404 || status === 405) return { verdict: 'rejected', detail: `中转没有这条路(${status}):${excerpt}` }
  if (status === 401 || status === 403) return { verdict: 'unknown', detail: `密钥不认(${status}),这次判定不了` }
  if (status === 402 || status === 429 || /余额不足|quota/i.test(body)) return { verdict: 'unknown', detail: `额度不够或限流(${status}),这次判定不了` }
  return { verdict: 'unknown', detail: `回了 ${status}:${excerpt}` }
}

async function probeCodexWebSearch(site, key, model, fetchImpl = fetch) {
  const { secret } = key
  const { url, body } = codexWebSearchProbeRequest(probeRunners.codex.baseUrlFor(site), model, `xingmang-probe-${Date.now()}`)
  let outcome
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', originator: 'codex_exec' },
      body: JSON.stringify(body),
      // 带着密钥,不跟跳转。
      redirect: 'error',
      signal: AbortSignal.timeout(CODEX_WEB_SEARCH_TIMEOUT_MS),
    })
    const full = await response.text()
    const truncated = Buffer.byteLength(full, 'utf8') > CODEX_WEB_SEARCH_MAX_BYTES
    outcome = classifyCodexWebSearchProbe({ status: response.status, text: truncated ? '' : full, truncated })
  } catch (error) {
    outcome = classifyCodexWebSearchProbe({ error: error && error.message ? error.message : error })
  }
  return { siteId: site.id, model, verdict: outcome.verdict, detail: redact(outcome.detail, secret) }
}

/** summary 里「GPT-6.x 网页搜索」那一节。没探测 Codex 时没有这一节。 */
function codexWebSearchSummaryLines(results) {
  if (results.length === 0) return []
  const labels = { accepted: '接得住', rejected: '**接不住**', unknown: '没测出' }
  return [
    '',
    '### Codex：中转接不接得住 GPT-6.x 的网页搜索',
    '',
    '不影响上面的结论，也不让作业变红。GPT-6.x 用密钥时 Codex 要搜就另发 `POST {base_url}/alpha/search`；接不住时模型拿到报错、不搜照常回答。接不住要服务端给这个分组配 Codex、Sub2API 或 NewAPI 类的渠道（见 `docs/CLI-VERIFIED-VERSIONS.md`「Codex 记忆与网页搜索」）。',
    '',
    '| 站点 | 型号 | 结论 | 说明 |',
    '| --- | --- | --- | --- |',
    ...results.map((result) => `| \`${result.siteId}\` | \`${result.model}\` | ${labels[result.verdict] || '没测出'} | ${result.detail} |`),
  ]
}

/** 只有 rejected 才让作业变红 —— 那是名单要挡的那一类。其余是探测自身的问题,也要红,但文案不同。 */
function summarize(results) {
  if (results.some((result) => result.verdict === 'rejected')) return { ok: false, headline: '推荐版本在中转上被拒绝,不要合入' }
  if (results.some((result) => result.verdict !== 'ok')) return { ok: false, headline: '探测没能得出结论,见下表' }
  return { ok: true, headline: '每个推荐版本在每个中转站点上都跑通了' }
}

function runCommand(file, argv, options) {
  return new Promise((resolve) => {
    const child = execFile(file, argv, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs,
      maxBuffer: MAX_CAPTURED_BYTES * 4,
      // Never `shell: true` (I1): the base URLs and version come from repository
      // data, but a shell here would make any future caller's input executable.
      shell: false,
    }, (error, stdout, stderr) => {
      resolve({
        code: error && typeof error.code === 'number' ? error.code : error ? 1 : 0,
        // execFile's own timeout kills with SIGTERM and reports `killed`; the
        // child's exit code is then null, which used to read as a bare 1 / 143.
        timedOut: Boolean(error && (error.killed || error.signal)),
        output: `${stdout || ''}${stderr || ''}`,
      })
    })
    // Nobody will ever type into these children. Left open, Codex 0.167.0
    // `exec` sits on "Reading additional input from stdin..." until the probe
    // timeout, and Claude Code waits 3s before giving up on stdin.
    if (child.stdin) child.stdin.end()
  })
}

/**
 * Codex 的 config.toml。字段与 config-files.ts 的 buildCodexRelayConfigTemplate
 * 一致 —— 探测的价值全在「请求体和客户装到的那一份配置长得一样」,尤其是
 * wire_api 与 model_reasoning_effort:0.155.0 那次回归改的正是请求里的推理摘要。
 * effort 缺省是模板写的 xhigh;「持续」「Max」那两轮只换这一项,别的一字不改。
 *
 * web_search = "live" 跟模板一样(2026-12-13 起)。0.177.3 连本机假中转看过:GPT-5.5 这类在对话请求里
 * 带一件 external_web_access = true 的 web_search;GPT-6.x 这一代(Responses Lite)请求里没有它,
 * 改由 Codex 自己的 web.run 在模型要搜时另发 POST {base_url}/alpha/search。探测只说一句话,
 * 两种搜索都不会真发,这一项只为让配置和客户那份一样。
 * 权限两项不照模板的「从不请求审批 + 完整访问权限」写:探测在 CI 的机器上真跑 codex exec,
 * 只读沙箱让它碰不了这台机器;沙箱档位不进请求体,只读不影响探测的结论。
 */
function codexProbeConfigText(baseUrl, model, effort = 'xhigh') {
  return [
    'model_provider = "xingmang"',
    `model = ${JSON.stringify(model)}`,
    `review_model = ${JSON.stringify(model)}`,
    `model_reasoning_effort = ${JSON.stringify(effort)}`,
    'approval_policy = "on-request"',
    'sandbox_mode = "read-only"',
    'web_search = "live"',
    '',
    '[model_providers.xingmang]',
    // Codex 认官方线路只看 name == "OpenAI"，对上了请求体会变（不再去掉官方专用字段），
    // 客户装到的显示名就是它（config-files.ts 的 codexRelayDisplayName）。
    'name = "OpenAI"',
    `base_url = ${JSON.stringify(baseUrl)}`,
    'wire_api = "responses"',
    'requires_openai_auth = true',
    'supports_websockets = true',
    '',
  ].join('\n')
}

/**
 * 每个 CLI 一条:它的 base URL 从哪来、探测前要在这个临时 HOME 里放什么、
 * 拿什么环境和什么 argv 去跑。每条都刻意窄:CLI 不许继承 runner 的代理、npm、
 * 遥测设置,也不许捡到第二份凭据。
 */
const probeRunners = {
  claude: {
    baseUrlFor: (site) => site.providerBaseUrls.claude,
    prepare: () => {},
    environment: (baseUrl, secret, home) => ({
      PATH: process.env.PATH,
      HOME: home,
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: secret,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      // 默认要重试 10 次、退避到 40 秒一次,超过探测的 120 秒;而且重试那几行只有
      // 状态码,中转回的原话(比如「当前分组下无可用渠道」)只在最后那行 result
      // 里。只重试两次,作业才拿得到原话、归得了类。不碰请求体。
      CLAUDE_CODE_MAX_RETRIES: '2',
      CI: '1',
    }),
    // stream-json + --verbose 让每次重试的 HTTP 状态都打出来(见 claudeStreamEvidence);
    // 请求体与纯 -p 一样,改的只是本地输出格式。
    argv: (model) => ['-p', PROBE_PROMPT, '--output-format', 'stream-json', '--verbose', '--model', model],
  },
  codex: {
    baseUrlFor: (site) => site.providerBaseUrls.codex,
    prepare: (home, baseUrl, secret, model, effort) => {
      const codexHome = path.join(home, '.codex')
      fs.mkdirSync(codexHome, { recursive: true })
      fs.writeFileSync(path.join(codexHome, 'config.toml'), codexProbeConfigText(baseUrl, model, effort), 'utf8')
      // 与 config-files.ts 的 buildCodexApiKeyAuth 同形:只有 OPENAI_API_KEY,
      // 不掺 ChatGPT tokens。0600 —— 这是整条链路上密钥唯一一次落盘。
      fs.writeFileSync(path.join(codexHome, 'auth.json'), `${JSON.stringify({ OPENAI_API_KEY: secret })}\n`, { encoding: 'utf8', mode: 0o600 })
    },
    environment: (baseUrl, secret, home) => ({
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: path.join(home, '.codex'),
      CI: '1',
    }),
    // --skip-git-repo-check:临时 HOME 不是 git 仓库,不给这个标志 codex 直接拒跑。
    argv: () => ['exec', '--skip-git-repo-check', '--color', 'never', PROBE_PROMPT],
  },
}

/**
 * 全局安装后 CLI 的绝对路径。不靠 PATH 里正好有一个同名命令:runner 镜像本来
 * 就可能带一个别的版本,那样这个作业就在测另一个版本。
 */
async function resolveGlobalCli(command) {
  const prefix = await runCommand('npm', ['prefix', '--global'], { cwd: root, env: process.env, timeoutMs: 60_000 })
  const directory = prefix.code === 0 ? prefix.output.trim().split('\n').pop().trim() : ''
  const candidate = directory ? path.join(directory, 'bin', command) : ''
  if (candidate && fs.existsSync(candidate)) return candidate
  throw new Error(`装完之后找不到 ${command} 可执行文件`)
}

/**
 * 随包型号名单里带某一档推理强度的第一个菜单型号;没有是 null。
 *
 * 「持续」(persistent)在请求里写成 reasoning.effort = "disabled"(openai/codex 的 reasoning_effort.rs),
 * 另加一段持续模式的开发者消息,跟别的档位走的不是一回事:中转和它背后的上游认不认这个值,
 * 默认型号那一轮测不出来。2026-12-12 名单换成 rust-v0.177.3、菜单里有了 GPT-6.3 Astra 的
 * 「持续」起,每次抬 Codex 都另跑这一轮。名单读的是星芒随包的那份,它与推荐版本同一个 tag。
 *
 * Max(max)原样发 reasoning.effort = "max"。2026-12-13 起星芒替客户把它放进桌面端的推理档位
 * (config-files.ts 的 codexRelayDesktopReasoningEfforts),中转认不认同样只有另跑一轮才知道。
 */
function codexEffortProbeModel(catalog, effort) {
  const models = catalog && Array.isArray(catalog.models) ? catalog.models : []
  const entry = models.find((model) => model && typeof model.slug === 'string' && model.visibility === 'list'
    && Array.isArray(model.supported_reasoning_levels)
    && model.supported_reasoning_levels.some((level) => level && level.effort === effort))
  return entry ? entry.slug : null
}

function codexPersistentProbeModel(catalog) {
  return codexEffortProbeModel(catalog, 'persistent')
}

const codexExtraProbeEfforts = [
  { effort: 'persistent', name: '「持续」档' },
  { effort: 'max', name: 'Max 档' },
]

/** 默认型号之外另跑的几轮:Codex 的「持续」档和 Max 档,名单里哪档没有就不跑哪档。 */
function extraProbePasses(provider, catalog) {
  if (provider !== 'codex') return []
  return codexExtraProbeEfforts.flatMap(({ effort, name }) => {
    const model = codexEffortProbeModel(catalog, effort)
    return model ? [{ model, effort, label: `${name} ${model}` }] : []
  })
}

async function probeSite(provider, executable, site, version, key, model, pass = null) {
  const { secret, variable } = key
  const runner = probeRunners[provider]
  const baseUrl = runner.baseUrlFor(site)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-cli-home-'))
  try {
    runner.prepare(home, baseUrl, secret, model, pass ? pass.effort : undefined)
    const result = await runCommand(executable, runner.argv(model), {
      cwd: home,
      env: runner.environment(baseUrl, secret, home),
      timeoutMs: PROBE_TIMEOUT_MS,
    })
    const classified = classifyProbe(result, variable)
    return {
      provider, siteId: site.id, baseUrl, version, ...(pass ? { pass: pass.label } : {}),
      output: redact(displayOutput(result.output), secret), ...classified,
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

/** summary 表格「工具」那一格:另跑的那几轮在名字后面写明是哪一轮。 */
function probeResultLabel(result, cliCatalog) {
  const name = cliCatalog[result.provider].name
  return result.pass ? `${name}（${result.pass}）` : name
}

function renderSummary(lines) {
  const text = `${lines.join('\n')}\n`
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text, 'utf8')
  console.log(text)
}

/** 要探测的站点:去掉 UNPROBED_SITES 里的。 */
function probedSites(sites) {
  return sites.filter((site) => !Object.prototype.hasOwnProperty.call(UNPROBED_SITES, site.id))
}

/** 名单里填了推荐版本的那几个工具,按 PROBED_PROVIDERS 的顺序。 */
function pinnedProviders(list) {
  return PROBED_PROVIDERS.filter((provider) => list[provider] && list[provider].recommended)
}

async function main() {
  const { cliVerifiedVersions } = loadTypeScriptModule('electron/cli-verified-versions.ts')
  const { relaySites } = loadTypeScriptModule('electron/relay-sites.ts')
  const sites = probedSites(relaySites)
  const unprobedLines = relaySites
    .filter((site) => !sites.includes(site))
    .map((site) => `- \`${site.id}\`：**未在中转实测**（${UNPROBED_SITES[site.id]}）`)
  const { defaultCliModels } = loadTypeScriptModule('electron/cli-model-defaults.ts')
  const { cliCatalog } = loadTypeScriptModule('electron/catalog.ts')
  const bundledCodexModels = JSON.parse(fs.readFileSync(path.join(root, 'bundled-catalog', 'codex-models', 'models.json'), 'utf8'))
  const providers = pinnedProviders(cliVerifiedVersions)

  if (providers.length === 0) {
    renderSummary(['## 中转实测', '', '名单里目前没有任何钉住的推荐版本,没有可探测的对象。'])
    return
  }

  const skipped = PROBED_PROVIDERS.filter((provider) => !providers.includes(provider))
  const pinnedList = providers
    .map((provider) => `${cliCatalog[provider].name} \`${cliVerifiedVersions[provider].recommended.version}\``)
    .join('、')

  const secret = process.env[KEY_VARIABLE]
  if (!secret) {
    renderSummary([
      '## 中转实测',
      '',
      `**未在中转实测** —— 仓库 secret \`${KEY_VARIABLE}\` 不存在。`,
      '',
      `本次只验证了「上游 changelog 里没有与网关/第三方 base URL 相关的回归」，${pinnedList} **没有**在任何中转站点上跑过真实请求。`,
      `补上这个 secret（一把额度很小的测试 Key）之后，这个作业会对 ${sites.map((site) => `\`${site.id}\``).join('、')} 各跑一次真实请求。`,
      ...(unprobedLines.length ? ['', '不探测的站点：', ...unprobedLines] : []),
      '',
      `new-api 一把令牌只属于一个分组（\`catalog.ts\` 的 \`managedCliKeyProfiles\`）：这把放 GPT 分组的，Claude 另配 \`${PROVIDER_KEY_VARIABLES.claude}\`（Claude 分组）。分组不对时会报「分组里没有可用渠道」，那不是版本问题。`,
      ...(skipped.length ? ['', `名单里还没填推荐版本、因此没有探测的：${skipped.map((provider) => cliCatalog[provider].name).join('、')}。`] : []),
    ])
    return
  }

  const results = []
  const structuredOutputResults = []
  const webSearchResults = []
  for (const provider of providers) {
    const recommended = cliVerifiedVersions[provider].recommended
    const install = await runCommand('npm', [
      'install', '--global', '--registry=https://registry.npmjs.org/',
      `${cliCatalog[provider].packageName}@${recommended.version}`,
    ], { cwd: root, env: process.env, timeoutMs: INSTALL_TIMEOUT_MS })
    if (install.code !== 0) {
      renderSummary(['## 中转实测', '', `**装不上 ${cliCatalog[provider].name} \`${recommended.version}\`**，探测中止。`, '', '```', redact(install.output, secret), '```'])
      process.exitCode = 1
      return
    }
    const executable = await resolveGlobalCli(cliCatalog[provider].command)
    for (const site of sites) {
      results.push(await probeSite(provider, executable, site, recommended.version, resolveProbeKey(provider, process.env), defaultCliModels[provider]))
    }
    for (const pass of extraProbePasses(provider, bundledCodexModels)) {
      for (const site of sites) {
        results.push(await probeSite(provider, executable, site, recommended.version, resolveProbeKey(provider, process.env), pass.model, pass))
      }
    }
    if (provider === 'codex') {
      for (const site of sites) {
        webSearchResults.push(await probeCodexWebSearch(site, resolveProbeKey(provider, process.env), defaultCliModels[provider]))
      }
    }
    if (provider === 'claude') {
      for (const site of sites) {
        structuredOutputResults.push(await probeStructuredOutputs(executable, site, resolveProbeKey(provider, process.env), defaultCliModels[provider]))
      }
    }
  }

  const { ok, headline } = summarize(results)
  const lines = [
    '## 中转实测',
    '',
    `**${ok && unprobedLines.length ? `${headline}（下面列出的站点没测）` : headline}**`,
    '',
    `探测对象：${pinnedList}。`,
    ...(skipped.length ? [`名单里还没填推荐版本、因此没有探测的：${skipped.map((provider) => cliCatalog[provider].name).join('、')}。`] : []),
    '',
    '| 工具 | 版本 | 站点 | 结论 | 说明 |',
    '| --- | --- | --- | --- | --- |',
    ...results.map((result) => `| ${probeResultLabel(result, cliCatalog)} | \`${result.version}\` | \`${result.siteId}\` | ${result.verdict === 'ok' ? '通过' : '未通过'} | ${result.detail} |`),
    ...(unprobedLines.length ? ['', '不探测的站点：', ...unprobedLines] : []),
    '',
    '跑通的站点 id 请写进名单里对应那条 `recommended` 的 `verifiedSites`，当前分别是：',
    ...providers.map((provider) => `- ${cliCatalog[provider].name}：\`[${cliVerifiedVersions[provider].recommended.verifiedSites.join(', ')}]\``),
    ...structuredOutputSummaryLines(structuredOutputResults),
    ...codexWebSearchSummaryLines(webSearchResults),
  ]
  for (const result of results.filter((entry) => entry.verdict !== 'ok')) {
    lines.push('', `<details><summary><code>${result.provider}</code>${result.pass ? `（${result.pass}）` : ''} @ <code>${result.siteId}</code> 的输出</summary>`, '', '```', result.output || '(没有输出)', '```', '', '</details>')
  }
  renderSummary(lines)
  if (!ok) process.exitCode = 1
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`中转实测脚本异常：${error && error.message ? error.message : error}`)
    process.exitCode = 1
  })
}

module.exports = { codexWebSearchProbeRequest, classifyCodexWebSearchProbe, probeCodexWebSearch, codexWebSearchSummaryLines, codexEffortProbeModel, codexPersistentProbeModel, extraProbePasses, probeResultLabel, structuredOutputProbeSettings, structuredOutputProbeArgv, classifyStructuredOutputProbe, structuredOutputSummaryLines, probedSites, UNPROBED_SITES, resolveProbeKey, PROVIDER_KEY_VARIABLES, classifyProbe, claudeStreamEvidence, displayOutput, probeSite, summarize, redact, probeRunners, codexProbeConfigText, pinnedProviders, PROBED_PROVIDERS, KEY_VARIABLE }
