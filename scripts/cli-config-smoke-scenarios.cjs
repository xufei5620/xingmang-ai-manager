// 真实程序只在 smoke:cli-config 运行。所有目录、服务和登录材料都是本次生成的临时样本，
// 不把用户的设置或环境带进来。每次接入都换服务、假凭据和主回复标记，旧监听器保留到该组结束。
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const TOML = require('@iarna/toml')
const { startFakeRelay } = require('./cli-config-smoke-relay.cjs')

function nonce() {
  return crypto.randomBytes(16).toString('hex')
}

function read(file) {
  return fs.readFileSync(file, 'utf8')
}

function snapshot(files) {
  return files.map((file) => fs.existsSync(file) ? read(file) : null)
}

function grokConfig(old, policy) {
  return [
    '# keep preferences', '[models]', 'default = "personal" # selected', policy,
    '[model.personal]', 'model = "grok-4.5" # project', 'api_backend = "responses"',
    'base_url = "' + old.origin + '/v1"', 'api_key = "' + old.key + '"',
    '[cli]', 'auto_update = false', '',
  ].join('\n')
}

function claudeConfig(old, extra = {}) {
  return JSON.stringify({
    env: { ANTHROPIC_BASE_URL: old.origin, ANTHROPIC_API_KEY: old.key, ANTHROPIC_MODEL: 'claude-sonnet-5', ...extra },
    enabledPlugins: { 'inactive@fixture': false }, theme: 'dark',
    permissions: { defaultMode: 'default', deny: ['Read(./private/**)'] },
  })
}

function codexConfig(old, inline) {
  const provider = ['name = "Private"', 'base_url = "' + old.origin + '/v1"', 'wire_api = "responses"']
  return [
    '# keep preferences', 'model_provider = "lab"', 'model = "lab-only"',
    'approval_policy = "on-request" # ask', 'sandbox_mode = "read-only"',
    inline ? 'model_providers = {\n  lab = { ' + provider.join(', ') + ' }, # service\n}' : '[model_providers.lab] # service\n' + provider.join('\n'),
    '[profiles.daily]', 'model = "project" # project', '[plugins."inactive@fixture"]', 'enabled = false', '',
  ].join('\n')
}

async function runScenarios({ app, workRoot, executables, smokeOnce, writeCustomerConfig, runCommand, nativeEnvironment, prompt, check, SmokeFailure }) {
  const rows = []
  const first = app.relaySites.find((site) => site.id === 'solov')
  const second = app.relaySites.find((site) => site.id === 'solov-api')
  check(first && second, '找不到待核对的两个站点')
  const temp = () => fs.mkdtempSync(path.join(workRoot, 'case-'))
  const optionsFor = (home) => ({ env: nativeEnvironment(home), cwd: temp(), timeoutMs: 30_000 })

  async function scenario(provider, name, action) {
    const listeners = []
    async function listen() {
      const key = 'sk-smoke-' + nonce()
      const reply = 'answer-' + nonce()
      const relay = await startFakeRelay({ key, replyText: reply, prompt })
      listeners.push(relay)
      return { ...relay, key, reply }
    }
    const home = temp()
    const roots = { userHome: home, codexHome: path.join(home, '.codex') }
    const files = app.providerConfigPaths(provider, roots)
    const [file, auth] = files
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const executable = executables[provider]
    const row = { provider, name, steps: [], passed: false }
    rows.push(row)
    try {
      const old = await listen()
      await action({ provider, home, roots, files, file, auth, executable, old, listen, listeners, row })
      check(!old.requests.length, '旧服务收到请求')
      row.passed = true
    } catch (error) {
      // 解析器的异常可能带配置原文，不能传给日志和报告。
      row.problem = error instanceof SmokeFailure ? error.message : '未完成配置或引擎检查'
    } finally {
      row.oldRequests = listeners[0]?.requests.length ?? 0
      await Promise.all(listeners.map((relay) => relay.close()))
    }
  }

  async function blocked(provider, name, seed, reason) {
    await scenario(provider, name, async ({ old, file, home, roots, executable, row }) => {
      fs.writeFileSync(file, seed(old))
      if (name === 'empty-catalog') fs.writeFileSync(path.join(roots.codexHome, 'custom.json'), '{"models":[]}')
      const folder = path.dirname(file)
      const tree = () => fs.readdirSync(folder).sort().map((entry) => [entry, read(path.join(folder, entry))])
      const original = tree()
      const current = app.inspectProviderConfig(provider, roots, first.providerBaseUrls)
      check(!app.canLaunchManagedProvider(current) && reason.test(current.configurationConflict || ''), '未识别已有冲突')
      let refused = false
      try { writeCustomerConfig(app, provider, first, home) } catch (error) { refused = reason.test(error.message) }
      check(refused && isDeepStrictEqual(original, tree()), '冲突未被阻止或原文件有变化')
      // 离线读取副本，不调用对话。Claude 没有等价的离线有效配置入口。
      const step = { action: 'blocked', unchanged: true, code: null }
      if (provider !== 'claude') {
        const copy = temp()
        fs.cpSync(folder, path.join(copy, path.basename(folder)), { recursive: true })
        const result = await runCommand(executable, provider === 'codex' ? ['features', 'list'] : ['models'], optionsFor(copy))
        step.code = result.code
        check(!result.timedOut && (provider === 'codex' ? result.code === 1 : result.code === 0 && result.output.includes('personal')),
          '原生离线读取结果不符')
      }
      row.steps.push(step)
    })
  }

  // 模拟已经打开的 Linux 终端仍有自己的一套变量。使用产品生成的一次性脚本，不依赖 GUI。
  // 脚本最后会读一次回车，不能把 sh 的退出码当成 CLI 成功，另验脚本的成功分支。
  function linuxLauncher(provider, home, executable, options, terminalEnv) {
    const excluded = app.launchExcludedEnvironmentVariables(provider, 'relay')
    const base = app.providerCommandEnvironment(provider, terminalEnv, { ...options.env, CODEX_HOME: path.join(home, '.codex') })
    const env = app.interactiveTerminalEnvironment(app.withoutEnvironmentVariables(base, excluded), app.sameUserTerminalEnvironment)
    return async (argv) => {
      const launcherPath = path.join(temp(), 'launch.sh')
      const script = app.buildLinuxTerminalScript({
        launcherPath, executable, argv, workspace: options.cwd, env, title: 'CLI smoke',
        clearedEnvironmentKeys: excluded, messages: { success: ['child-ok'], failure: ['child-failed'] },
      })
      fs.writeFileSync(launcherPath, script, { mode: 0o600 })
      const result = await runCommand('/bin/sh', [launcherPath], { ...options, env: terminalEnv })
      check(result.code === 0 && result.output.includes('child-ok') && !result.output.includes('child-failed'), '终端脚本启动失败')
      return result
    }
  }

  async function probe(provider, step, old, { home, options, executable }, viaLauncher) {
    const direct = (args, env = options.env) => runCommand(executable, args, { ...options, env })
    if (provider === 'codex') {
      const result = await direct(['debug', 'models'])
      check(result.code === 0 && app.codexModelCatalogListsModel(JSON.parse(result.output), step.model), 'Codex 未读到已写型号目录')
      step.list = 'debug-models'
    } else if (provider === 'grok') {
      const result = await direct(['models'])
      check(result.code === 0 && /\bgrok\b/.test(result.output), 'Grok 未读到型号别名')
      step.list = 'models'
    } else {
      const config = JSON.parse(read(path.join(home, '.claude', 'settings.json')))
      check(config.modelPicker?.options.some(({ model }) => model === step.model), 'Claude 未写入型号菜单')
      step.list = 'settings-only'
    }
    if (!viaLauncher || process.platform !== 'linux') return
    const other = temp()
    const variable = { grok: 'GROK_HOME', codex: 'CODEX_HOME', claude: 'CLAUDE_CONFIG_DIR' }[provider]
    const terminalEnv = { ...options.env, [variable]: other }
    const launch = linuxLauncher(provider, home, executable, options, terminalEnv)
    if (provider === 'grok') {
      fs.writeFileSync(path.join(other, 'config.toml'), grokConfig(old, 'allowed_models = ["personal"]'))
      const args = ['inspect', '--json']
      const raw = await direct(args, terminalEnv)
      const managed = await launch(args)
      check(raw.code === 0 && raw.output.includes(other) && !managed.output.includes(other)
        && managed.output.includes(path.join(home, '.grok')), 'Grok 读到了旧终端目录')
      step.terminal = 'alternate-vs-managed'
    } else if (provider === 'codex') {
      fs.writeFileSync(path.join(other, 'config.toml'), 'profile = "stale"\n')
      const raw = await direct(['features', 'list'], terminalEnv)
      check(raw.code === 1 && !raw.timedOut, 'Codex 终端目录对照无效')
      await launch(['features', 'list'])
      step.terminal = 'alternate-vs-managed'
    } else {
      fs.writeFileSync(path.join(other, 'settings.json'), claudeConfig(old))
      step.terminal = 'managed-with-override'
    }
    return launch
  }

  function preferences(provider, file, history, old) {
    const text = read(file)
    check(read(history) === '{}\n', '历史文件被修改')
    if (provider === 'claude') {
      const parsed = JSON.parse(text)
      check(parsed.enabledPlugins?.['inactive@fixture'] === false && parsed.theme === 'dark'
        && parsed.permissions.defaultMode === 'default' && parsed.permissions.deny.includes('Read(./private/**)'),
      'Claude 的插件、偏好或权限变了')
      check(!text.includes(old.origin) && !text.includes(old.key) && !parsed.env?.ANTHROPIC_API_KEY
        && parsed.env?.ANTHROPIC_MODEL !== 'claude-sonnet-5', 'Claude 仍含旧服务设置')
    } else if (provider === 'codex') {
      const parsed = app.parseCodexToml(text)
      check(parsed.model_providers.lab.base_url === old.origin + '/v1' && parsed.model_provider !== 'lab'
        && parsed.profiles.daily.model === 'project' && parsed.plugins['inactive@fixture'].enabled === false
        && parsed.approval_policy === 'on-request' && parsed.sandbox_mode === 'read-only'
        && ['# keep preferences', '# ask', '# service', '# project'].every((note) => text.includes(note)),
      'Codex 的原服务表、注释、项目型号、插件或权限变了')
    } else {
      const parsed = TOML.parse(text)
      check(parsed.model.personal.model === 'grok-4.5' && parsed.model.personal.api_key === old.key
        && parsed.model.personal.base_url === old.origin + '/v1' && parsed.models.default === 'grok'
        && parsed.features.video_gen === false && parsed.cli.auto_update === false
        && ['# keep preferences', '# selected', '# project'].every((note) => text.includes(note)),
      'Grok 的私人服务、注释或偏好变了')
    }
  }

  async function series(provider, name, seed, official = false) {
    await scenario(provider, name, async ({ old, home, roots, file, files, auth, executable, row, listen, listeners }) => {
      const history = path.join(path.dirname(file), 'history.jsonl')
      fs.writeFileSync(history, '{}\n')
      fs.writeFileSync(file, seed(old))
      const login = { auth_mode: 'chatgpt', tokens: { id_token: 'header.payload.signature', access_token: nonce(), refresh_token: nonce(), account_id: nonce() } }
      if (provider === 'codex' && official) fs.writeFileSync(auth, JSON.stringify(login))
      const tracker = app.createAccountIdentityTracker()
      let revision = 0
      const gate = app.createAccountWorkGate({ assertReady() {}, revision: () => revision })
      let previous
      for (const [index, site] of (official ? [first, first] : [first, second, second]).entries()) {
        const stale = gate.queue()
        revision += 1
        const identity = app.buildAccountIdentity(site.id, 7, revision)
        check(tracker.advance(identity) && !tracker.advance(identity), '未区分账号会话')
        let invoked = false
        const refused = await stale.run(async () => { invoked = true }).then(() => false, (error) => error.message === app.staleAccountMessage)
        check(refused && !invoked && !stale.isCurrent(), '旧会话任务未被身份检查拦截')
        const previousCounts = listeners.map(({ requests }) => requests.length)
        const relay = await listen()
        const save = (hooks) => gate.run(() => writeCustomerConfig(app, provider, site, home, { key: relay.key, hooks }))
        if (index === 2) {
          const before = snapshot(files)
          let interrupted = false
          let failed = false
          try {
            save({ beforeReplace() { interrupted = true; throw new Error('simulated interruption') } })
          } catch { failed = true }
          check(interrupted && failed && isDeepStrictEqual(before, snapshot(files)) && !relay.requests.length, '写入中断后配置发生变化')
        }
        const written = save()
        if (previous) {
          let rejected = false
          try { app.assertLaunchConfigCurrent(previous, written.current) } catch { rejected = true }
          check(rejected, '仍允许使用切换前的启动快照')
        }
        previous = written.current
        preferences(provider, file, history, old)
        const action = official ? 'reconnect' : ['initial', 'switch-site', 'same-id-retry'][index]
        const step = { action, siteId: site.id, model: written.model }
        row.steps.push(step)
        const run = await smokeOnce({
          app, relay, provider, site, executable, workRoot, written, reply: relay.reply,
          beforeTurn: (engine) => probe(provider, step, old, engine, !official && index === 2),
        })
        Object.assign(step, {
          code: run.code, stdout: run.stdout, turns: run.requests.flatMap((item) => item.turns),
          tools: run.requests.find((item) => item.turns.includes('primary'))?.toolCount,
        })
        check(!run.problems.length, run.problems.join('，'))
        if (official) {
          app.switchProviderToOfficialAccount(provider, roots, {}, site.providerBaseUrls)
          const restored = app.inspectProviderConfig(provider, roots, site.providerBaseUrls)
          check(app.canLaunchManagedProvider(restored) && app.providerAccountMode(restored) === 'official'
            && !restored.actualBaseUrl && !restored.hasApiKey, '切回官方后仍有中转设置')
          preferences(provider, file, history, old)
          const offline = { action: 'official-offline', code: null }
          if (provider === 'codex') {
            check(restored.codexAuthMode === 'chatgpt' && isDeepStrictEqual(JSON.parse(read(auth)), login), 'ChatGPT 模拟登录未还原')
            const result = await runCommand(executable, ['features', 'list'], optionsFor(home))
            check(result.code === 0, 'Codex 离线配置检查失败')
            offline.code = result.code
          }
          row.steps.push(offline)
        }
        check(previousCounts.every((count, i) => listeners[i].requests.length === count)
          && relay.requests.length === run.requests.length, '请求发给了旧服务或离线检查产生了请求')
      }
    })
  }

  await blocked('grok', 'personal-only', (old) => grokConfig(old, 'allowed_models = ["personal"]'), /allowed_models/)
  for (const backend of ['BEDROCK', 'VERTEX', 'FOUNDRY', 'ANTHROPIC_AWS', 'ANTHROPIC_GOOGLE_CLOUD']) {
    const toggle = 'CLAUDE_CODE_USE_' + backend
    await blocked('claude', backend.toLowerCase(), (old) => claudeConfig(old, { [toggle]: '1' }), new RegExp(toggle))
  }
  await blocked('codex', 'active-profile', () => 'profile = "daily"\n[profiles.daily]\nmodel = "project"\n', /profile/)
  for (const name of ['missing-catalog', 'empty-catalog']) {
    await blocked('codex', name, () => 'model_catalog_json = "custom.json"\n', /model_catalog_json/)
  }

  await series('grok', 'no-list', (old) => grokConfig(old, ''))
  await series('grok', 'both-allowed', (old) => grokConfig(old, 'allowed_models = ["personal", "grok"]'))
  await series('claude', 'foreign-settings', claudeConfig)
  await series('claude', 'official-round-trip', claudeConfig, true)
  await series('codex', 'inline-providers', (old) => codexConfig(old, true))
  await series('codex', 'legacy-and-chatgpt', (old) => codexConfig(old, false), true)
  return rows
}

module.exports = { runScenarios }
