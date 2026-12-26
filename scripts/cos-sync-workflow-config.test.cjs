const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const YAML = require('yaml')
const vm = require('node:vm')

const workflowPath = path.join(__dirname, '..', '.github', 'workflows', 'sync-chatgpt-official-cos.yml')
const source = fs.readFileSync(workflowPath, 'utf8')
const workflow = YAML.parse(source)
const job = workflow.jobs.sync
const claudeWorkflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'sync-claude-official-cos.yml'), 'utf8'))
const pluginsWorkflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'sync-codex-plugins-cos.yml'), 'utf8'))
const grokWorkflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'sync-grok-cos.yml'), 'utf8'))
const componentsWorkflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'sync-claude-components-cos.yml'), 'utf8'))
const antigravityCliWorkflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'sync-antigravity-cli-cos.yml'), 'utf8'))
const antigravityDesktopWorkflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'sync-antigravity-desktop-cos.yml'), 'utf8'))

test('Claude backup packages support official native runners and independent manual platform selection', () => {
  assert.deepEqual(Object.keys(claudeWorkflow.on).sort(), ['schedule', 'workflow_dispatch'])
  assert.equal(claudeWorkflow.on.schedule[0].cron, '31 */6 * * *')
  assert.deepEqual(claudeWorkflow.on.workflow_dispatch.inputs.platforms.options, ['all', 'windows', 'macos', 'windows-x64', 'windows-arm64', 'macos-dmg-universal', 'macos-pkg-universal'])
  assert.equal(claudeWorkflow.on.workflow_dispatch.inputs.platforms.default, 'all')
  const select = claudeWorkflow.jobs.select
  const matrixStep = select.steps[0]
  assert.equal(select['runs-on'], 'ubuntu-latest')
  assert.equal(select.env, undefined)
  assert.deepEqual(Object.keys(matrixStep.env), ['PLATFORM_REQUEST'])
  assert.equal(matrixStep.env.PLATFORM_REQUEST, "${{ inputs.platforms || 'all' }}")
  assert.match(matrixStep.run, /platform: 'windows', runner: 'windows-latest'/)
  assert.match(matrixStep.run, /platform: 'macos', runner: 'macos-latest'/)
  assert.doesNotMatch(matrixStep.run, /platform: 'linux'/)
  assert.doesNotMatch(matrixStep.run, /\$\{\{|COS_SECRET|shell:\s*true/)
})

test('Claude scheduled all covers only both native systems and exact package recovery cannot select Linux', () => {
  const script = claudeWorkflow.jobs.select.steps[0].run.replace(/^node <<'NODE'\n/, '').replace(/\nNODE\s*$/, '')
  function select(value) {
    let output
    vm.runInNewContext(script, {
      process: { env: { PLATFORM_REQUEST: value, GITHUB_OUTPUT: 'mock-output' } },
      require: name => {
        assert.equal(name, 'node:fs')
        return { appendFileSync: (file, text) => { assert.equal(file, 'mock-output'); output = text } }
      },
    })
    return JSON.parse(output.trim().slice('matrix='.length)).include
  }
  assert.deepEqual(select('all'), [
    { platform: 'windows', runner: 'windows-latest' },
    { platform: 'macos', runner: 'macos-latest' },
  ])
  for (const id of ['windows-x64', 'windows-arm64', 'macos-dmg-universal', 'macos-pkg-universal']) {
    assert.deepEqual(select(id), [{ platform: id, runner: id.startsWith('windows-') ? 'windows-latest' : 'macos-latest' }])
  }
  for (const id of ['linux', 'linux-deb-x64', 'linux-deb-arm64', 'constructor', 'https://evil.invalid', 'macos-dmg-universal,windows-x64']) assert.throws(() => select(id))
})

test('Claude native jobs serialize the shared index and preserve repository branch and opt-in gates', () => {
  const expectedGate = "${{ github.repository == 'xufei5620/xingmang-ai-manager' && github.ref == 'refs/heads/main' && vars.XINGMANG_COS_SYNC_ENABLED == 'true' }}"
  assert.equal(claudeWorkflow.jobs.select.if, expectedGate)
  const sync = claudeWorkflow.jobs.sync
  assert.equal(sync.if, expectedGate)
  assert.equal(sync.needs, 'select')
  assert.equal(sync.environment, 'cos-sync')
  assert.equal(sync['runs-on'], '${{ matrix.runner }}')
  assert.equal(sync.strategy['max-parallel'], 1)
  assert.equal(sync.strategy['fail-fast'], false)
  assert.equal(sync.strategy.matrix, '${{ fromJSON(needs.select.outputs.matrix) }}')
  assert.deepEqual(claudeWorkflow.permissions, { contents: 'read' })
  assert.deepEqual(claudeWorkflow.concurrency, { group: 'cos-claude-official-publish', 'cancel-in-progress': false })
})

test('Claude upload credentials are scoped to the native verification and publication step', () => {
  const sync = claudeWorkflow.jobs.sync
  assert.equal(sync.env, undefined)
  const steps = sync.steps.filter(step => Object.keys(step.env || {}).some(key => key.startsWith('COS_SECRET_')))
  assert.equal(steps.length, 1)
  assert.equal(steps[0].run, 'node scripts/sync-claude-official-cos.cjs')
  assert.equal(steps[0].env.COS_SECRET_ID, '${{ secrets.COS_SECRET_ID }}')
  assert.equal(steps[0].env.COS_SECRET_KEY, '${{ secrets.COS_SECRET_KEY }}')
  assert.equal(steps[0].env.CLAUDE_SYNC_PLATFORMS, '${{ matrix.platform }}')
  assert.doesNotMatch(steps[0].run, /inputs\.|secrets\./)
  for (const step of sync.steps.filter(entry => entry.uses)) {
    assert.match(step.uses, /^[^@]+@[a-f0-9]{40}$/)
    assert.equal(step.env, undefined)
  }
})

test('official package synchronization supports a timer and manual retry without relying on manager releases', () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ['schedule', 'workflow_dispatch'])
  assert.equal(workflow.on.schedule.length, 1)
  assert.equal(workflow.on.schedule[0].cron, '17 */6 * * *')
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.platforms.options, ['all', 'windows', 'macos',
    'windows-x64', 'windows-arm64', 'macos-arm64', 'macos-x64'])
  assert.equal(workflow.on.workflow_dispatch.inputs.platforms.default, 'all')
})

test('official package writes require the enabled owner repository and default branch', () => {
  assert.equal(job.if, "${{ github.repository == 'xufei5620/xingmang-ai-manager' && github.ref == 'refs/heads/main' && vars.XINGMANG_COS_SYNC_ENABLED == 'true' }}")
  assert.equal(job.environment, 'cos-sync')
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.deepEqual(workflow.concurrency, { group: 'cos-chatgpt-official-publish', 'cancel-in-progress': false })
})

test('Windows signature checks run on Windows and credentials are scoped to the upload step', () => {
  assert.equal(job['runs-on'], 'windows-latest')
  assert.equal(job['timeout-minutes'], 150)
  assert.equal(job.env, undefined)
  const credentialSteps = job.steps.filter((step) => Object.keys(step.env || {}).some((key) => key.startsWith('COS_SECRET_')))
  assert.equal(credentialSteps.length, 1)
  assert.equal(credentialSteps[0].run, 'node scripts/sync-chatgpt-official-cos.cjs')
  assert.equal(credentialSteps[0].env.COS_SECRET_ID, '${{ secrets.COS_SECRET_ID }}')
  assert.equal(credentialSteps[0].env.COS_SECRET_KEY, '${{ secrets.COS_SECRET_KEY }}')
  assert.equal(credentialSteps[0].env.CHATGPT_SYNC_PLATFORMS, '${{ matrix.platform }}')
  assert.doesNotMatch(credentialSteps[0].run, /inputs\.|secrets\./)
  for (const step of job.steps.filter((entry) => entry.uses)) {
    assert.match(step.uses, /^[^@]+@[a-f0-9]{40}$/)
    assert.equal(step.env, undefined)
  }
})

test('the CAM policy retains only the two previously authorized distribution prefixes', () => {
  const policy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'cos-sync-policy.json'), 'utf8'))
  assert.equal(policy.version, '2.0')
  assert.equal(policy.statement.length, 1)
  assert.equal(policy.statement[0].effect, 'allow')
  assert.deepEqual(policy.statement[0].action, ['name/cos:GetObject', 'name/cos:HeadObject', 'name/cos:PutObject'])
  assert.deepEqual(policy.statement[0].resource, [
    'qcs::cos:ap-shanghai:uid/1342302199:xingmang-downloads-1342302199/xingmang/*',
    'qcs::cos:ap-shanghai:uid/1342302199:xingmang-downloads-1342302199/chatgpt/*',
  ])
})

test('only a scheduled sync on main reports failures, from a job that can write issues but never sees COS credentials', () => {
  const gate = "${{ always() && github.event_name == 'schedule' && github.repository == 'xufei5620/xingmang-ai-manager' && github.ref == 'refs/heads/main' && vars.XINGMANG_COS_SYNC_ENABLED == 'true' }}"
  for (const [file, parsed, needs] of [
    ['sync-claude-official-cos.yml', claudeWorkflow, ['select', 'sync']],
    ['sync-chatgpt-official-cos.yml', workflow, ['select', 'sync', 'verify-index']],
    ['sync-codex-plugins-cos.yml', pluginsWorkflow, ['sync']],
    ['sync-grok-cos.yml', grokWorkflow, ['sync']],
    ['sync-claude-components-cos.yml', componentsWorkflow, ['sync']],
    ['sync-antigravity-cli-cos.yml', antigravityCliWorkflow, ['sync']],
    ['sync-antigravity-desktop-cos.yml', antigravityDesktopWorkflow, ['sync']],
  ]) {
    const alert = parsed.jobs.alert
    assert.deepEqual(alert.needs, needs, file)
    // cos-sync-alert.cjs recognizes its own job by this name and leaves it out of the failed jobs.
    assert.equal(alert.name, undefined)
    assert.deepEqual(Object.keys(parsed.jobs).filter((id) => id !== 'alert').sort(), [...needs].sort(), `${file} must wait for every other job`)
    assert.equal(alert.if, gate, file)
    assert.equal(alert['runs-on'], 'ubuntu-latest')
    assert.equal(alert.environment, undefined)
    assert.deepEqual(alert.permissions, { actions: 'read', contents: 'read', issues: 'write' })
    for (const [id, job] of Object.entries(parsed.jobs)) if (id !== 'alert') assert.equal(job.permissions, undefined, `${file}#${id} keeps the read-only workflow token`)
    const checkout = alert.steps.find((step) => /actions\/checkout@/.test(step.uses || ''))
    assert.equal(checkout.with['persist-credentials'], false)
    for (const step of alert.steps.filter((entry) => entry.uses)) assert.match(step.uses, /^[^@]+@[a-f0-9]{40}$/)
    const report = alert.steps.find((step) => step.run)
    assert.equal(report.run, 'node scripts/cos-sync-alert.cjs')
    assert.deepEqual(report.env, { GITHUB_TOKEN: '${{ github.token }}', SYNC_WORKFLOW_FILE: file, SYNC_NEEDS: '${{ toJSON(needs) }}' })
    assert.doesNotMatch(JSON.stringify(alert), /secrets\.|COS_SECRET|COS_BUCKET/)
  }
})

test('the Codex plugin catalog sync runs on a timer or by hand, only on main with the opt-in, one run at a time', () => {
  assert.deepEqual(Object.keys(pluginsWorkflow.on).sort(), ['schedule', 'workflow_dispatch'])
  assert.equal(pluginsWorkflow.on.schedule.length, 1)
  assert.equal(pluginsWorkflow.on.schedule[0].cron, '47 */6 * * *')
  assert.equal(pluginsWorkflow.on.workflow_dispatch, null)
  assert.deepEqual(pluginsWorkflow.permissions, { contents: 'read' })
  assert.deepEqual(pluginsWorkflow.concurrency, { group: 'cos-codex-plugins-publish', 'cancel-in-progress': false })
  const sync = pluginsWorkflow.jobs.sync
  assert.equal(sync.if, "${{ github.repository == 'xufei5620/xingmang-ai-manager' && github.ref == 'refs/heads/main' && vars.XINGMANG_COS_SYNC_ENABLED == 'true' }}")
  assert.equal(sync.environment, 'cos-sync')
  assert.equal(sync['runs-on'], 'ubuntu-latest')
  assert.equal(sync.permissions, undefined)
  assert.equal(sync.env, undefined)
})

test('the Codex plugin catalog upload credentials and read-only token stay in the one sync step', () => {
  const sync = pluginsWorkflow.jobs.sync
  const steps = sync.steps.filter((step) => Object.keys(step.env || {}).some((key) => key.startsWith('COS_SECRET_') || key === 'GITHUB_TOKEN'))
  assert.equal(steps.length, 1)
  assert.equal(steps[0].run, 'node scripts/sync-codex-plugins-cos.cjs')
  assert.equal(steps[0].env.COS_SECRET_ID, '${{ secrets.COS_SECRET_ID }}')
  assert.equal(steps[0].env.COS_SECRET_KEY, '${{ secrets.COS_SECRET_KEY }}')
  assert.equal(steps[0].env.GITHUB_TOKEN, '${{ github.token }}')
  assert.doesNotMatch(steps[0].run, /inputs\.|secrets\.|\$\{\{/)
  for (const step of sync.steps.filter((entry) => entry.uses)) {
    assert.match(step.uses, /^[^@]+@[a-f0-9]{40}$/)
    assert.equal(step.env, undefined)
  }
})

// Grok's signature is checked with Windows' own Authenticode, so its sync has to run on that
// system's runner. (OpenCode's Mac sync went with OpenCode itself, 2026-12-06.)
test('the Grok sync runs on its own system, on a timer or by hand, only on main with the opt-in, one run at a time', () => {
  const gate = "${{ github.repository == 'xufei5620/xingmang-ai-manager' && github.ref == 'refs/heads/main' && vars.XINGMANG_COS_SYNC_ENABLED == 'true' }}"
  for (const [parsed, cron, group, runner, script] of [
    [grokWorkflow, '7 */6 * * *', 'cos-grok-publish', 'windows-latest', 'node scripts/sync-grok-cos.cjs'],
  ]) {
    assert.deepEqual(Object.keys(parsed.on).sort(), ['schedule', 'workflow_dispatch'])
    assert.deepEqual(parsed.on.schedule, [{ cron }])
    assert.equal(parsed.on.workflow_dispatch, null)
    assert.deepEqual(parsed.permissions, { contents: 'read' })
    assert.deepEqual(parsed.concurrency, { group, 'cancel-in-progress': false })
    const sync = parsed.jobs.sync
    assert.equal(sync.if, gate)
    assert.equal(sync.environment, 'cos-sync')
    assert.equal(sync['runs-on'], runner)
    assert.equal(sync.permissions, undefined)
    assert.equal(sync.env, undefined)
    const steps = sync.steps.filter((step) => Object.keys(step.env || {}).some((key) => key.startsWith('COS_SECRET_') || key === 'GITHUB_TOKEN'))
    assert.equal(steps.length, 1)
    assert.equal(steps[0].run, script)
    assert.equal(steps[0].env.COS_SECRET_ID, '${{ secrets.COS_SECRET_ID }}')
    assert.equal(steps[0].env.COS_SECRET_KEY, '${{ secrets.COS_SECRET_KEY }}')
    assert.equal(steps[0].env.GITHUB_TOKEN, undefined)
    assert.doesNotMatch(steps[0].run, /inputs\.|secrets\.|\$\{\{/)
    for (const step of sync.steps.filter((entry) => entry.uses)) {
      assert.match(step.uses, /^[^@]+@[a-f0-9]{40}$/)
      assert.equal(step.env, undefined)
    }
  }
})

// The Cowork workspace and Mac program copy reads Claude's manifest with the client's own compiled
// code, so its job installs the locked dependencies (install scripts off) and compiles before the one
// step that holds the upload key; the five parts write disjoint checksum-named keys and run side by side.
test('the Claude component sync compiles the client parser first and keeps the upload key in its last step', () => {
  const gate = "${{ github.repository == 'xufei5620/xingmang-ai-manager' && github.ref == 'refs/heads/main' && vars.XINGMANG_COS_SYNC_ENABLED == 'true' }}"
  assert.deepEqual(Object.keys(componentsWorkflow.on).sort(), ['schedule', 'workflow_dispatch'])
  assert.deepEqual(componentsWorkflow.on.schedule, [{ cron: '41 */6 * * *' }])
  assert.equal(componentsWorkflow.on.workflow_dispatch, null)
  assert.deepEqual(componentsWorkflow.permissions, { contents: 'read' })
  assert.deepEqual(componentsWorkflow.concurrency, { group: 'cos-claude-components-publish', 'cancel-in-progress': false })
  const sync = componentsWorkflow.jobs.sync
  assert.equal(sync.if, gate)
  assert.equal(sync.environment, 'cos-sync')
  assert.equal(sync['runs-on'], 'ubuntu-latest')
  assert.equal(sync['timeout-minutes'], 330)
  assert.equal(sync.permissions, undefined)
  assert.equal(sync.env, undefined)
  assert.equal(sync.strategy['fail-fast'], false)
  assert.deepEqual(sync.strategy.matrix, { part: require('./sync-claude-components-cos.cjs').PART_IDS })
  const runs = sync.steps.filter((step) => step.run).map((step) => step.run)
  assert.deepEqual(runs, ['npm ci --ignore-scripts --no-audit --no-fund', 'node node_modules/typescript/bin/tsc -p tsconfig.electron.json', 'node scripts/sync-claude-components-cos.cjs'])
  const steps = sync.steps.filter((step) => Object.keys(step.env || {}).some((key) => key.startsWith('COS_SECRET_') || key === 'GITHUB_TOKEN'))
  assert.equal(steps.length, 1)
  assert.equal(steps[0], sync.steps[sync.steps.length - 1])
  assert.equal(steps[0].env.COS_SECRET_ID, '${{ secrets.COS_SECRET_ID }}')
  assert.equal(steps[0].env.COS_SECRET_KEY, '${{ secrets.COS_SECRET_KEY }}')
  assert.equal(steps[0].env.CLAUDE_COMPONENTS_PART, '${{ matrix.part }}')
  assert.equal(steps[0].env.GITHUB_TOKEN, undefined)
  assert.doesNotMatch(steps[0].run, /inputs\.|secrets\.|\$\{\{/)
  const checkout = sync.steps.find((step) => /actions\/checkout@/.test(step.uses || ''))
  assert.equal(checkout.with['persist-credentials'], false)
  for (const step of sync.steps.filter((entry) => entry.uses)) {
    assert.match(step.uses, /^[^@]+@[a-f0-9]{40}$/)
    assert.equal(step.env, undefined)
  }
})

// The two speech models are pinned in the script, so there is nothing to poll for: a person runs it
// once, and nothing about the run can be chosen from outside.
test('the speech model sync only runs by hand, on main with the opt-in, with the upload key in its one step', () => {
  const parsed = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'sync-speech-models-cos.yml'), 'utf8'))
  assert.deepEqual(parsed.on, { workflow_dispatch: null })
  assert.deepEqual(parsed.permissions, { contents: 'read' })
  assert.deepEqual(parsed.concurrency, { group: 'cos-speech-models-publish', 'cancel-in-progress': false })
  assert.deepEqual(Object.keys(parsed.jobs), ['sync'])
  const { sync } = parsed.jobs
  assert.equal(sync.if, "${{ github.repository == 'xufei5620/xingmang-ai-manager' && github.ref == 'refs/heads/main' && vars.XINGMANG_COS_SYNC_ENABLED == 'true' }}")
  assert.equal(sync.environment, 'cos-sync')
  assert.equal(sync['runs-on'], 'ubuntu-latest')
  assert.equal(sync.permissions, undefined)
  assert.equal(sync.env, undefined)
  // The same names every other sync reads: no new secret, no new variable.
  const upload = sync.steps.at(-1)
  assert.deepEqual(upload.env, Object.fromEntries(Object.entries(componentsWorkflow.jobs.sync.steps.at(-1).env).filter(([name]) => name !== 'CLAUDE_COMPONENTS_PART')))
  assert.deepEqual(sync.steps.filter((step) => step.run).map((step) => step.run), ['node scripts/sync-speech-models-cos.cjs'])
  assert.equal(sync.steps.find((step) => /actions\/checkout@/.test(step.uses || '')).with['persist-credentials'], false)
  for (const step of sync.steps.filter((entry) => entry.uses)) {
    assert.match(step.uses, /^[^@]+@[a-f0-9]{40}$/)
    assert.equal(step.env, undefined)
  }
})

// agy's Windows binary is checked with Windows' own Authenticode and its Mac archive with codesign
// and lipo, so the one job runs once on each system. The two runs write different index files
// (windows.json, macos.json) and checksum-named binaries, so they run side by side; the family
// comes from the runner's own platform, not from anything a caller can pass.
test('the Antigravity CLI sync runs once on each system, on a timer or by hand, only on main with the opt-in', () => {
  const gate = "${{ github.repository == 'xufei5620/xingmang-ai-manager' && github.ref == 'refs/heads/main' && vars.XINGMANG_COS_SYNC_ENABLED == 'true' }}"
  const parsed = antigravityCliWorkflow
  assert.deepEqual(Object.keys(parsed.on).sort(), ['schedule', 'workflow_dispatch'])
  assert.deepEqual(parsed.on.schedule, [{ cron: '23 */6 * * *' }])
  assert.equal(parsed.on.workflow_dispatch, null)
  assert.deepEqual(parsed.permissions, { contents: 'read' })
  assert.deepEqual(parsed.concurrency, { group: 'cos-antigravity-cli-publish', 'cancel-in-progress': false })
  const sync = parsed.jobs.sync
  assert.equal(sync.if, gate)
  assert.equal(sync.environment, 'cos-sync')
  assert.equal(sync['runs-on'], '${{ matrix.runner }}')
  assert.deepEqual(sync.strategy, { 'fail-fast': false, matrix: { runner: ['windows-latest', 'macos-latest'] } })
  assert.equal(sync.permissions, undefined)
  assert.equal(sync.env, undefined)
  const runs = sync.steps.filter((step) => step.run).map((step) => step.run)
  assert.deepEqual(runs, ['node scripts/sync-antigravity-cli-cos.cjs'])
  const steps = sync.steps.filter((step) => Object.keys(step.env || {}).some((key) => key.startsWith('COS_SECRET_') || key === 'GITHUB_TOKEN'))
  assert.equal(steps.length, 1)
  assert.equal(steps[0].env.COS_SECRET_ID, '${{ secrets.COS_SECRET_ID }}')
  assert.equal(steps[0].env.COS_SECRET_KEY, '${{ secrets.COS_SECRET_KEY }}')
  assert.equal(steps[0].env.GITHUB_TOKEN, undefined)
  assert.deepEqual(Object.keys(steps[0].env).filter((key) => !key.startsWith('COS_') && !key.startsWith('XINGMANG_COS_')), [])
  const checkout = sync.steps.find((step) => /actions\/checkout@/.test(step.uses || ''))
  assert.equal(checkout.with['persist-credentials'], false)
  for (const step of sync.steps.filter((entry) => entry.uses)) {
    assert.match(step.uses, /^[^@]+@[a-f0-9]{40}$/)
    assert.equal(step.env, undefined)
  }
  const { FAMILIES, familyForRunner } = require('./sync-antigravity-cli-cos.cjs')
  assert.deepEqual(['win32', 'darwin'].map(familyForRunner), Object.keys(FAMILIES))
  assert.throws(() => familyForRunner('linux'))
})

// Same split for the Antigravity desktop packages: the Windows installer is checked with Windows' own
// Authenticode and the Mac zip with codesign, spctl and lipo, so the one job runs once on each system. The two runs write different index files
// (windows.json, macos.json) and checksum-named binaries, so they run side by side; the family
// comes from the runner's own platform, not from anything a caller can pass.
test('the Antigravity desktop sync runs once on each system, on a timer or by hand, only on main with the opt-in', () => {
  const gate = "${{ github.repository == 'xufei5620/xingmang-ai-manager' && github.ref == 'refs/heads/main' && vars.XINGMANG_COS_SYNC_ENABLED == 'true' }}"
  const parsed = antigravityDesktopWorkflow
  assert.deepEqual(Object.keys(parsed.on).sort(), ['schedule', 'workflow_dispatch'])
  assert.deepEqual(parsed.on.schedule, [{ cron: '11 */6 * * *' }])
  assert.equal(parsed.on.workflow_dispatch, null)
  assert.deepEqual(parsed.permissions, { contents: 'read' })
  assert.deepEqual(parsed.concurrency, { group: 'cos-antigravity-desktop-publish', 'cancel-in-progress': false })
  const sync = parsed.jobs.sync
  assert.equal(sync.if, gate)
  assert.equal(sync.environment, 'cos-sync')
  assert.equal(sync['runs-on'], '${{ matrix.runner }}')
  assert.deepEqual(sync.strategy, { 'fail-fast': false, matrix: { runner: ['windows-latest', 'macos-latest'] } })
  assert.equal(sync.permissions, undefined)
  assert.equal(sync.env, undefined)
  const runs = sync.steps.filter((step) => step.run).map((step) => step.run)
  assert.deepEqual(runs, ['node scripts/sync-antigravity-desktop-cos.cjs'])
  const steps = sync.steps.filter((step) => Object.keys(step.env || {}).some((key) => key.startsWith('COS_SECRET_') || key === 'GITHUB_TOKEN'))
  assert.equal(steps.length, 1)
  assert.equal(steps[0].env.COS_SECRET_ID, '${{ secrets.COS_SECRET_ID }}')
  assert.equal(steps[0].env.COS_SECRET_KEY, '${{ secrets.COS_SECRET_KEY }}')
  assert.equal(steps[0].env.GITHUB_TOKEN, undefined)
  assert.deepEqual(Object.keys(steps[0].env).filter((key) => !key.startsWith('COS_') && !key.startsWith('XINGMANG_COS_')), [])
  const checkout = sync.steps.find((step) => /actions\/checkout@/.test(step.uses || ''))
  assert.equal(checkout.with['persist-credentials'], false)
  for (const step of sync.steps.filter((entry) => entry.uses)) {
    assert.match(step.uses, /^[^@]+@[a-f0-9]{40}$/)
    assert.equal(step.env, undefined)
  }
  const { FAMILIES, familyForRunner } = require('./sync-antigravity-desktop-cos.cjs')
  assert.deepEqual(['win32', 'darwin'].map(familyForRunner), Object.keys(FAMILIES))
  assert.throws(() => familyForRunner('linux'))
})
