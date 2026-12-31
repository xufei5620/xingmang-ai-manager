const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const YAML = require('yaml')
const {
  POSTTEST_SCRIPTS_LIST,
  TEST_SCRIPTS_LIST,
  listAllScriptTestSuites,
  readScriptTestList,
} = require('./run-script-tests.cjs')

const root = path.resolve(__dirname, '..')
const packageJson = require(path.join(root, 'package.json'))
const workflow = YAML.parse(
  fs.readFileSync(path.join(root, '.github', 'workflows', 'quality.yml'), 'utf8'),
)
const viteConfigSource = fs.readFileSync(path.join(root, 'vite.config.ts'), 'utf8')
const platformEntrySource = fs.readFileSync(
  path.join(root, 'electron', 'platform', 'desktop-entry.ts'),
  'utf8',
)
const entryRouterSource = fs.readFileSync(path.join(root, 'electron', 'platform', 'entry.ts'), 'utf8')

const darwinOnlyTests = [
  'scripts/create-macos-free-signing-certificate.test.cjs',
  'scripts/macos-ephemeral-signing.test.cjs',
  'scripts/verify-macos-free-signing.test.cjs',
  'scripts/verify-macos-free-artifacts.test.cjs',
  'scripts/run-macos-free-build.test.cjs',
]

function runSteps(jobName) {
  return workflow.jobs[jobName].steps
    .map((step) => step.run)
    .filter((command) => typeof command === 'string')
}

// The Windows checks used to be one ~27 minute job, which was the pipeline's
// whole wall clock. They are now a matrix of test shards plus the packaging
// job, so every question of the form "does Windows still run X" has to be put
// to both, and to the matrix commands rather than to the one step that
// interpolates them.
function windowsShardCommands() {
  return workflow.jobs['windows-test'].strategy.matrix.include.map((entry) => entry.command)
}

// Linux and macOS run `npm test` in two jobs that start together: the vitest
// half in linux-vitest and the twelve macos-vitest shards, the scripts inside
// linux-test and macos-test. The browser half is dealt into the same numbered
// shares Windows runs: on Linux beside the renderer v2 shards, on macOS beside
// the vitest shards.
const nodeHalfOfNpmTest = 'npm run test:scripts && npm run test:browser'
const linuxScriptsStep = 'npm run test:scripts'
const macosNodeStep = 'npm run test:scripts'

/** Every command a job runs, matrix entries included, cut at `&&`. */
function jobCommands(jobName) {
  const job = workflow.jobs[jobName]
  return [
    ...runSteps(jobName).filter((command) => !command.includes('matrix.')),
    ...(job.strategy?.matrix?.include || []).flatMap(({ command, browser }) => [command, browser]),
  ]
    .filter((command) => typeof command === 'string')
    .flatMap((command) => command.split('&&').map((part) => part.trim()))
}

function macosVitestShardCommands() {
  return workflow.jobs['macos-vitest'].strategy.matrix.include.map((entry) => entry.command)
}

// The Linux fixture browser job is a matrix of its own, cut along the same
// deal as the Windows shards; its one test step runs the matrix command.
function linuxFixtureShardCommands() {
  return workflow.jobs['linux-renderer-v2-browser'].strategy.matrix.include
    .map((entry) => entry.command)
    .filter((command) => !command.startsWith('npm run test:browser:'))
}

function windowsCommands() {
  return [...windowsShardCommands(), ...runSteps('windows-package')]
}

function shardStepIndex() {
  return workflow.jobs['windows-test'].steps.findIndex((step) => String(step.run || '').includes('matrix.command'))
}

// Every command quality.yml runs, matrix entries included, cut at `&&` so a
// suite chained behind another still counts.
function qualityCommands() {
  return Object.values(workflow.jobs).flatMap((job) => [
    ...(job.steps || []).map((step) => step.run),
    ...(job.strategy?.matrix?.include || []).map((entry) => entry.command),
  ])
    .filter((command) => typeof command === 'string')
    .flatMap((command) => command.split('&&').map((part) => part.trim()))
}

function vitestRun(script) {
  const tokens = packageJson.scripts[script].trim().split(/\s+/)
  const run = tokens.findIndex((token, index) => token === 'vitest' && tokens[index + 1] === 'run')
  assert.notEqual(run, -1, `${script} must be a vitest run`)
  const rest = tokens.slice(run + 2)
  const firstOption = rest.findIndex((token) => token.startsWith('-'))
  return {
    filters: firstOption === -1 ? rest : rest.slice(0, firstOption),
    options: firstOption === -1 ? [] : rest.slice(firstOption),
  }
}

// vitest keeps a test file when its path, relative to the root and lowercased,
// contains one of the run's positional arguments (filterFiles in vitest's
// cli-api). So when every argument of `part` contains an argument of `whole`,
// every file `part` runs, `whole` runs too. That only holds while neither picks
// projects, another root or config, or leaves files out, and while the
// arguments are plain relative paths: vitest also matches an absolute one by
// prefix and a normalised form of each, which this reasoning does not follow.
function assertVitestRunCovers(whole, part) {
  const outer = vitestRun(whole)
  const inner = vitestRun(part)
  for (const [script, { options }] of [[whole, outer], [part, inner]]) {
    for (const option of options) {
      assert.doesNotMatch(option, /^(--(project|root|dir|config|exclude|changed|related)\b|-[rc]$)/,
        `${script} must not change which files it selects with ${option}`)
    }
  }
  assert.ok(outer.filters.length === 0 || inner.filters.length > 0, `${part} runs every file, which ${whole} does not`)
  for (const filter of [...outer.filters, ...inner.filters]) {
    assert.match(filter, /^[\w-]+(\/[\w-]+)*$/, `${filter} must be a plain relative path`)
  }
  for (const filter of inner.filters) {
    assert.ok(outer.filters.some((outerFilter) => filter.toLowerCase().includes(outerFilter.toLowerCase())),
      `every file ${part} selects with ${filter} must also be selected by ${whole}`)
  }
}

// The npm scripts the Windows release build runs before it packages. They are
// kept apart from windowsCommands(): several gates ask whether the release
// build runs something the required CI job does not, and folding these in would
// make every such question answer itself.
function windowsReleaseGateCommands() {
  const { buildReleaseSteps } = require('./run-release-build.cjs')
  return buildReleaseSteps({ npmCli: 'npm-cli.js', releaseOutputDirectory: path.join(root, 'release-test'), unsignedReleaseMode: true })
    .filter((step) => step.args[0] === 'npm-cli.js' && step.args[1] === 'run')
    .map((step) => `npm run ${step.args[2]}`)
}

// The .mjs suites Windows actually runs: every file named by the commands
// above, following `npm run` into package.json as far as it goes. The release
// build counts too - test:ui runs on Windows only there, and that is where the
// 0.2.17 build lost a single-navigation open to net::ERR_NO_BUFFER_SPACE.
function windowsSuites() {
  const suites = new Set()
  const followed = new Set()
  const visit = (command) => {
    for (const part of command.split('&&').map((piece) => piece.trim())) {
      const script = part.match(/^npm run ([\w:-]+)/)?.[1]
      if (script) {
        if (!followed.has(script)) { followed.add(script); visit(packageJson.scripts[script]) }
        continue
      }
      for (const token of part.split(/\s+/)) if (/^(?:e2e|src)\/\S+\.mjs$/.test(token)) suites.add(token)
    }
  }
  for (const command of [...windowsCommands(), ...windowsReleaseGateCommands()]) visit(command)
  return [...suites].sort()
}

test('renderer v2 is the default and legacy remains an explicit rollback mode', () => {
  const scripts = packageJson.scripts

  assert.match(scripts.dev, /XINGMANG_RENDERER=v2\s+npm run dev:runtime/)
  assert.match(scripts['dev:legacy'], /XINGMANG_RENDERER=legacy\s+npm run dev:runtime/)
  assert.match(scripts.compile, /XINGMANG_RENDERER=v2\s+npm run compile:runtime/)
  assert.match(scripts['compile:legacy'], /XINGMANG_RENDERER=legacy\s+npm run compile:runtime/)
  for (const name of ['build', 'build:win:ci', 'build:mac:dir', 'build:mac:ci']) {
    assert.match(scripts[name], /npm run compile/, `${name} must use the default v2 compile`)
    assert.doesNotMatch(scripts[name], /compile:legacy/, `${name} must not package the rollback renderer`)
  }
  // release:build:unsigned no longer compiles inline: it delegates to the shared
  // release gate, which runs `npm run compile` as one of its steps (M-01).
  assert.match(scripts['release:build:unsigned'], /node scripts\/run-release-build\.cjs/)
  assert.doesNotMatch(scripts['release:build:unsigned'], /compile:legacy/)

  assert.match(viteConfigSource, /requestedRenderer === 'legacy' \? 'legacy' : 'v2'/)
  assert.match(viteConfigSource, /Unsupported XINGMANG_RENDERER value/)
  assert.match(viteConfigSource, /fileName: 'renderer-v2\.flag'/)
  assert.match(entryRouterSource, /require\('\.\/desktop-entry'\)/)
  assert.match(platformEntrySource, /requestedRenderer !== 'legacy'/)
  assert.match(platformEntrySource, /Boolean\(process\.env\.VITE_DEV_SERVER_URL\)/)
  assert.match(platformEntrySource, /usesDevServer \? requestedRenderer !== 'legacy' : builtWithV2/)
})

test('the common test suite excludes Darwin filesystem and signing fixtures', () => {
  const commonTestCommand = packageJson.scripts.test
  const macSigningCommand = packageJson.scripts['test:mac:free-signing']

  for (const fixture of darwinOnlyTests) {
    assert.equal(commonTestCommand.includes(fixture), false, `${fixture} must not run on Windows`)
    assert.equal(macSigningCommand.includes(fixture), true, `${fixture} must run in the macOS job`)
  }
})

test('browser-backed tests install Chromium first on every job that runs them', () => {
  for (const [jobName, testCommand, installCommand] of [
    ['macos-test', macosNodeStep, 'npx --no-install playwright install chromium'],
    ['macos-vitest', '${{ matrix.command }}', 'npx --no-install playwright install chromium'],
    ['macos-vitest', '${{ matrix.browser }}', 'npx --no-install playwright install chromium'],
    // Linux also needs Chromium's apt libraries; that half is its own bounded
    // step, pinned by the test below.
    ['linux-test', 'npm run test:v2:browser:e2e', 'npx --no-install playwright install chromium'],
    ['linux-vitest', 'npm run test:vitest', 'npx --no-install playwright install chromium'],
    ['linux-renderer-v2-browser', '${{ matrix.command }}', 'npx --no-install playwright install chromium'],
  ]) {
    const commands = runSteps(jobName)
    const installIndex = commands.indexOf(installCommand)
    const testIndex = commands.indexOf(testCommand)

    assert.notEqual(testIndex, -1, `${jobName} must run ${testCommand}`)
    assert.notEqual(installIndex, -1, `${jobName} must install Chromium`)
    assert.ok(installIndex < testIndex, `${jobName} must install Chromium before ${testCommand}`)
  }

  // Every Windows shard installs it, rather than only the ones whose suites
  // need a browser today: --shard partitions by a hash of each file's path, so
  // which shard holds electron/codex-desktop-cdp.browser.test.ts moves with the
  // next added or renamed test file.
  const steps = workflow.jobs['windows-test'].steps
  const installIndex = steps.findIndex((step) => step.run === 'npx --no-install playwright install chromium')

  assert.notEqual(installIndex, -1, 'the Windows shards must install Chromium')
  assert.notEqual(shardStepIndex(), -1, 'the Windows shards must run their matrix command')
  assert.ok(installIndex < shardStepIndex(), 'Chromium must be installed before any shard runs')
})

// #653 lost two whole linux-test runs to `playwright install --with-deps`
// sitting in a wedged `apt-get update` until the 30-minute job cap cancelled
// it. The apt half now carries its own bound, and each attempt a shorter one,
// so a bad mirror ends in a retry and then a named failure.
test('the Linux jobs bound and retry the apt install of Chromium system libraries', () => {
  // The script's own worst case — every attempt, each one's kill grace, and the
  // lock wait between them — has to fit under the step cap, or the cap fires
  // mid-retry and the job reports a cancellation instead of a named failure.
  const installer = fs.readFileSync(path.join(root, 'scripts', 'ci-install-chromium-deps.sh'), 'utf8')
  const attempts = installer.match(/CI_APT_ATTEMPT_SECONDS:-([\d ]+)\}/)[1].trim().split(/\s+/).map(Number)
  const lockWait = Number(installer.match(/CI_APT_LOCK_WAIT_SECONDS:-(\d+)\}/)[1])
  const killGrace = Number(installer.match(/timeout --kill-after=(\d+)s/)[1])
  // A retry is not a re-run of the same failure: apt keeps the .deb files an
  // attempt finished and the next one carries on from them (the second attempt
  // of run 40407332094 needed 14.8 of its 25.9 MB). The third is there for a
  // cache miss on a mirror serving ~40 KB/s, as on 2026-10-26.
  assert.ok(attempts.length >= 2 && attempts.length <= 3, 'a wedged apt gets a retry, a slow one a little more time')
  // The lock wait only runs between attempts, never after the last one.
  const worstCaseSeconds = attempts.reduce((sum, limit) => sum + limit + killGrace, 0) + lockWait * (attempts.length - 1)

  // Every Linux job that starts Chromium installs the libraries, so each carries the bound.
  for (const [jobName, firstBrowserCommand] of [
    ['linux-test', 'npm run test:v2:browser:e2e'],
    ['linux-vitest', 'npm run test:vitest'],
    ['linux-renderer-v2-browser', '${{ matrix.command }}'],
  ]) {
    const job = workflow.jobs[jobName]
    const steps = job.steps
    const commands = runSteps(jobName)

    assert.equal(commands.some((command) => /--with-deps/.test(command)), false,
      `${jobName}: the apt install must not ride along with the unbounded browser download`)

    const depsIndex = steps.findIndex((step) => /scripts\/ci-install-chromium-deps\.sh/.test(String(step.run || '')))
    assert.notEqual(depsIndex, -1, `${jobName} must install Chromium system libraries`)
    assert.ok(depsIndex < steps.findIndex((step) => step.run === firstBrowserCommand),
      `${jobName}: system libraries must be installed before ${firstBrowserCommand}`)

    const depsStep = steps[depsIndex]
    assert.equal(typeof depsStep['timeout-minutes'], 'number', `${jobName}: the apt step must carry its own bound`)
    assert.ok(depsStep['timeout-minutes'] <= 18, `${jobName}: a wedged mirror must not eat the time the tests need`)
    assert.ok(depsStep['timeout-minutes'] < job['timeout-minutes'])
    assert.match(String(depsStep.run), /Acquire::https?::Timeout/)
    assert.ok(worstCaseSeconds + 60 < depsStep['timeout-minutes'] * 60,
      `${jobName}: the installer's ${worstCaseSeconds}s worst case must fit inside the step bound with a minute to spare`)
  }
})

// On 2026-10-26 the Azure Ubuntu mirror served some runners at ~40 KB/s and
// five pull requests went red before a test ran. The .deb files are cached:
// every Linux browser job reads the cache, and only linux-test writes it, on
// main, like the Electron download.
test('the Linux jobs cache the .deb files of Chromium system libraries', () => {
  const cachePath = '~/.cache/ci-apt-archives'
  function isAptCache(step, action) {
    return String(step.uses || '').startsWith(`actions/cache/${action}@`) && step.with?.path === cachePath
  }

  const keys = []
  for (const jobName of ['linux-test', 'linux-vitest', 'linux-renderer-v2-browser']) {
    const steps = workflow.jobs[jobName].steps
    const depsIndex = steps.findIndex((step) => /scripts\/ci-install-chromium-deps\.sh/.test(String(step.run || '')))
    const restoreIndex = steps.findIndex((step) => isAptCache(step, 'restore'))
    assert.notEqual(restoreIndex, -1, `${jobName} must restore the apt download cache`)
    assert.ok(restoreIndex < depsIndex, `${jobName}: the cache must be restored before apt runs`)

    // The runner image decides what is installed already and Playwright decides
    // the package list, so the key moves with both; a miss falls back to the
    // newest entry for the same Ubuntu release, and apt fetches only what changed.
    const restore = steps[restoreIndex]
    const imageStep = steps.find((step) => step.id === 'apt-image')
    assert.ok(imageStep && steps.indexOf(imageStep) < restoreIndex, `${jobName} must name the runner image first`)
    assert.match(String(imageStep.run), /os=\$\{ImageOS[:}]/)
    assert.match(String(imageStep.run), /version=\$\{ImageVersion[:}]/)
    assert.match(restore.with.key, /steps\.apt-image\.outputs\.os\b.*steps\.apt-image\.outputs\.version\b/)
    assert.match(restore.with.key, /hashFiles\('node_modules\/playwright-core\/package\.json'\)/)
    assert.match(restore.with['restore-keys'], /steps\.apt-image\.outputs\.os\b/)
    assert.ok(restore.with.key.startsWith(restore.with['restore-keys']), `${jobName}: the fallback must be a prefix of the key`)
    keys.push(restore.with.key)

    const depsRun = String(steps[depsIndex].run)
    assert.match(depsRun, /CI_APT_DEB_CACHE_DIR="\$HOME\/\.cache\/ci-apt-archives" bash scripts\/ci-install-chromium-deps\.sh/,
      `${jobName}: the installer must seed apt from, and keep its downloads in, the folder the cache restores`)
    assert.match(depsRun, /APT::Keep-Downloaded-Packages "true"/,
      `${jobName}: apt must leave the downloaded files behind for the cache`)
  }
  assert.equal(new Set(keys).size, 1, 'every job must read the entry linux-test writes')

  const savers = Object.entries(workflow.jobs).flatMap(([jobName, job]) => (
    (job.steps || []).filter((step) => isAptCache(step, 'save')).map((step) => ({ jobName, step }))
  ))
  assert.deepEqual(savers.map((entry) => entry.jobName), ['linux-test'], 'one job writes the apt cache')
  const steps = workflow.jobs['linux-test'].steps
  const save = savers[0].step
  const saveIndex = steps.indexOf(save)
  const depsStep = steps.find((step) => /scripts\/ci-install-chromium-deps\.sh/.test(String(step.run || '')))
  assert.ok(steps.indexOf(depsStep) < saveIndex && saveIndex < steps.findIndex((step) => step.run === 'npm run typecheck'),
    'saved right after apt, so a run cancelled during the tests still leaves it behind')
  assert.equal(save.with.key, '${{ steps.apt-cache.outputs.cache-primary-key }}')
  assert.equal(steps.find((step) => step.id === 'apt-cache').with.path, cachePath)
  // A pull request's entry would serve that pull request alone. An empty entry
  // would count as a hit from then on and never be replaced, so the installer
  // has to say it kept something.
  assert.match(save.if, /github\.event_name == 'push'/)
  assert.match(save.if, /steps\.apt-cache\.outputs\.cache-hit != 'true'/)
  assert.equal(depsStep.id, 'chromium-deps')
  assert.match(save.if, /steps\.chromium-deps\.outputs\.cache-ready == 'true'/)
})

test('the Windows job enables unprivileged symlink creation before security tests', () => {
  const steps = workflow.jobs['windows-test'].steps
  const enableStepIndex = steps.findIndex((step) => (
    step.name === 'Enable Windows Developer Mode for symlink security tests'
  ))

  assert.notEqual(enableStepIndex, -1, 'Windows CI must enable Developer Mode')
  assert.notEqual(shardStepIndex(), -1, 'Windows CI must run its test shards')
  // Enabled for every shard for the same reason Chromium is: the symlink
  // security tests land in whichever --shard their path hashes into.
  assert.ok(enableStepIndex < shardStepIndex(), 'Developer Mode must be enabled before tests')

  const enableStep = steps[enableStepIndex]
  assert.equal(enableStep.shell, 'pwsh')
  assert.match(String(enableStep.run), /AllowDevelopmentWithoutDevLicense/)
})

// windows-latest images already ship `C:\` and `D:\` in Defender's exclusion
// list — quality run 35548878416 printed `Get-MpPreference` and found both
// whole drives there before this workflow touched anything. Real-time scanning
// therefore explains nothing about these runners, whatever the comments around
// this repository say, and a step that adds the workspace to that list is
// ceremony. Do not add one: measure first, and if a stall source is ever found,
// pin the measurement here rather than the folklore.
test('the Windows jobs do not re-exclude paths the runner image already excludes', () => {
  for (const jobName of ['windows-test', 'windows-package']) {
    for (const step of workflow.jobs[jobName].steps) {
      assert.doesNotMatch(String(step.run || ''), /Add-MpPreference/,
        `${jobName} must not spend a step on Defender exclusions the image already has`)
    }
  }
})

test('the Windows required job tests and compiles the default renderer v2', () => {
  const shardCommands = windowsShardCommands()
  const shardSteps = workflow.jobs['windows-test'].steps
  const dirtyCheckIndex = shardSteps.findIndex((step) => step.name === 'Fail if the test run left files in the working tree')

  // Both halves of test:v2 still run on the shipping platform. The vitest half
  // runs inside test:vitest's three shards, which the split test below pins, so
  // it is not dispatched to a runner of its own as well (#1066).
  assertVitestRunCovers('test:vitest', 'test:v2:vitest')
  assert.ok(!shardCommands.includes('npm run test:v2:vitest'), 'test:vitest already runs the renderer v2 unit suite on Windows')
  assert.ok(shardCommands.some((command) => command.startsWith('npm run test:v2:browser')),
    'Windows CI must run the renderer v2 browser suites')
  assert.notEqual(dirtyCheckIndex, -1, 'every Windows shard must guard against a dirty working tree')
  assert.ok(shardStepIndex() < dirtyCheckIndex, 'a shard must run before its dirty-tree guard')

  const packageSteps = workflow.jobs['windows-package'].steps
  const compileIndex = packageSteps.findIndex((step) => step.run === 'npm run compile')
  const flagCheckIndex = packageSteps.findIndex((step) => step.name === 'Verify the default compile selected renderer v2')

  assert.notEqual(compileIndex, -1, 'the packaging job must run the default compile')
  assert.ok(compileIndex < flagCheckIndex, 'the default compile must be checked for its v2 marker')
  assert.match(String(packageSteps[flagCheckIndex].run), /dist\/renderer-v2\.flag/)
})

// The two canvas boundary gates skip their dist-canvas half wherever no build
// exists, and every `npm test` in CI runs before a build. The packaging job is
// the one place that builds the canvas the smokes load, so the gates run there,
// told that a missing build is a failure (#1393).
test('the Windows packaging job checks the built canvas against both boundary gates', () => {
  const packageSteps = workflow.jobs['windows-package'].steps
  const compileIndex = packageSteps.findIndex((step) => step.run === 'npm run compile')
  const gateIndex = packageSteps.findIndex((step) => step.name === 'Verify the built canvas carries no credentials or network calls of its own')

  assert.notEqual(gateIndex, -1, 'the built canvas must be checked somewhere in CI')
  assert.ok(compileIndex < gateIndex, 'the gates need the compiled dist-canvas')
  const step = packageSteps[gateIndex]
  assert.equal(step.env?.XINGMANG_REQUIRE_CANVAS_DIST, '1')
  assert.ok(step['timeout-minutes'] > 0)
  for (const gate of ['scripts/verify-canvas-renderer-boundary.test.cjs', 'scripts/verify-canvas-network-boundary.test.cjs']) {
    assert.ok(String(step.run).includes(gate), `${gate} must run against the build`)
  }
})

test('splitting the Windows job did not drop a suite it used to run', () => {
  // The split is a wall-clock change and nothing else, so the shards have to
  // add up to exactly what the one job ran. vitest --shard partitions the
  // files (by measured time, through vitest.config.ts's sequencer): the shards
  // reconstitute the unsharded file set, but only while every shard is
  // actually dispatched, which is what the exhaustiveness check below is for.
  const scripts = packageJson.scripts
  const shardCommands = windowsShardCommands()

  assert.equal(scripts['test:vitest'], 'vitest run electron src xingmang/panels --no-file-parallelism --testTimeout=30000')
  assert.equal(scripts.test, 'npm run test:vitest && npm run test:scripts && npm run test:browser')
  assert.equal(scripts['test:v2'], 'npm run test:v2:vitest && npm run test:v2:browser')

  // P-12: `test:windows` meant "the serialised suite" until test:vitest took
  // --no-file-parallelism and --testTimeout=30000 on itself, after which it
  // was `npm test` spelled a second time. Nothing dispatches it any more, and
  // a reintroduced copy would be a second definition of the same run, free to
  // drift from this one.
  assert.equal(scripts['test:windows'], undefined,
    'test:windows became a duplicate of npm test and must stay deleted')

  for (const [script, count] of [['test:vitest', 10]]) {
    for (let index = 1; index <= count; index += 1) {
      assert.ok(shardCommands.includes(`npm run ${script}:${index}`), `the matrix must dispatch ${script}:${index}`)
    }
    assert.equal(scripts[`${script}:${count + 1}`], undefined,
      `${script} declares a shard the matrix never dispatches`)
  }

  // The vitest tenths are the same command plus the flag that selects the
  // tenth, so the suite, its serialisation and its 30s timeout cannot drift
  // between them.
  assert.equal(scripts['test:vitest:1'], 'npm run test:vitest -- --shard=1/10')
  assert.equal(scripts['test:vitest:2'], 'npm run test:vitest -- --shard=2/10')
  assert.equal(scripts['test:vitest:3'], 'npm run test:vitest -- --shard=3/10')
  assert.equal(scripts['test:vitest:4'], 'npm run test:vitest -- --shard=4/10')
  assert.equal(scripts['test:vitest:5'], 'npm run test:vitest -- --shard=5/10')
  assert.equal(scripts['test:vitest:6'], 'npm run test:vitest -- --shard=6/10')
  assert.equal(scripts['test:vitest:7'], 'npm run test:vitest -- --shard=7/10')
  assert.equal(scripts['test:vitest:8'], 'npm run test:vitest -- --shard=8/10')
  assert.equal(scripts['test:vitest:9'], 'npm run test:vitest -- --shard=9/10')
  assert.equal(scripts['test:vitest:10'], 'npm run test:vitest -- --shard=10/10')

  // quality.yml runs test:v2:browser whole nowhere (the release gates run it
  // whole after npm test). The two suites that bring a Vite cacheDir of their own get
  // runners of their own; the configFile:false browser-checks are
  // test:v2:browser:fixture. Windows cuts both into numbered shares, and Linux
  // cuts the fixture half into shares of its own, below.
  const suites = (script) => scripts[script].split(/\s+/).filter((token) => /\.mjs$/.test(token))
  for (const script of ['test:v2:browser', 'test:v2:browser:fixture', 'test:v2:browser:e2e']) {
    assert.match(scripts[script], /^node --test --test-concurrency=1 /, `${script} must stay serialised`)
    assert.ok(suites(script).length > 0, `${script} must still name its suites`)
  }
  for (const whole of ['npm run test:v2:browser', 'npm run test:v2:browser:fixture', 'npm run test:v2:browser:e2e']) {
    assert.ok(!shardCommands.includes(whole), `${whole} must not also run whole on Windows`)
  }
  const whole = suites('test:v2:browser')
  const fixture = suites('test:v2:browser:fixture')
  const e2e = suites('test:v2:browser:e2e')
  assert.deepEqual([...fixture, ...e2e].sort(), [...whole].sort(), 'the fixture and e2e runners must add up to exactly test:v2:browser')
  for (const file of e2e) {
    assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /cacheDir: 'node_modules\/\.vite-[\w-]+'/,
      `${file} may only leave the fixture runners because it brings its own Vite cacheDir`)
  }

  // app-check.mjs alone is two thirds of the fixture time, and
  // v2-business.test.mjs nearly all of the e2e time, so each deals its tests
  // to every share of its runners through e2e/shard-tests.mjs and runs in all
  // of them; every other file runs in exactly one. Each runner names its own
  // share, and every share must be dispatched, or the tests dealt to a missing
  // one would run nowhere.
  const numberedShares = (pattern) => Object.keys(scripts)
    .filter((name) => pattern.test(name))
    .sort((left, right) => Number(left.split(':').at(-1)) - Number(right.split(':').at(-1)))
  const fixtureShards = numberedShares(/^test:v2:browser:fixture:\d+$/)
  assert.ok(fixtureShards.length >= 2, 'the fixture browser-checks must be cut into at least two Windows runners')
  const e2eShards = numberedShares(/^test:v2:browser:e2e:\d+$/)
  assert.ok(e2eShards.length >= 2, 'the e2e suites must be cut into at least two Windows runners')
  const dealtImport = /import \{ test \} from '(?:(?:\.\.\/)+e2e\/|\.\/)shard-tests\.mjs'/
  const dealtOf = (files) => files.filter((file) => dealtImport.test(fs.readFileSync(path.join(root, file), 'utf8')))
  const dealt = dealtOf(fixture)
  const e2eDealt = dealtOf(e2e)
  const nodeBrowserDealt = dealtOf(suites('test:browser'))
  assert.ok(dealt.includes('src/renderer-v2/testing/app-check.mjs'), 'app-check.mjs must deal its tests across the fixture runners')
  assert.ok(e2eDealt.includes('e2e/v2-business.test.mjs'), 'v2-business.test.mjs must deal its tests across the e2e runners')
  // Only hooks may come from node:test in a dealt file: test, it, describe or a
  // default import would register tests past the deal, in every half.
  const hooks = ['before', 'after', 'beforeEach', 'afterEach', 'mock']
  for (const file of [...dealt, ...e2eDealt, ...nodeBrowserDealt]) {
    const source = fs.readFileSync(path.join(root, file), 'utf8')
    for (const { index } of source.matchAll(/\bfrom\s+'node:test'/g)) {
      const clause = source.slice(source.lastIndexOf('import', index) + 'import'.length, index).trim()
      const names = /^\{([^}]*)\}$/.exec(clause)?.[1].split(',').map((name) => name.trim()).filter(Boolean)
      assert.ok(names && names.every((name) => hooks.includes(name)),
        `${file} must register every test through the deal, so it may only take hooks from node:test, not ${clause}`)
    }
  }
  // A file listed twice in one share still runs there once (node --test drops
  // the repeat), so each share counts once per file. The Linux job deals the
  // same fixture files into shares of its own, cut by Linux's timings, under
  // the same rules.
  function assertShares({ prefix, names, dispatched, platform, kind, whole: wholeScript, dealt: dealtFiles }) {
    const count = names.length
    const placed = new Map(suites(wholeScript).map((file) => [file, 0]))
    names.forEach((name, index) => {
      assert.equal(name, `${prefix}${index + 1}`, `${platform} ${kind} shares must be numbered from 1 without gaps`)
      assert.ok(dispatched.includes(`npm run ${name}`), `${platform} must dispatch ${name}`)
      assert.ok(scripts[name].startsWith(`cross-env XINGMANG_TEST_SHARD=${index + 1}/${count} node --test --test-concurrency=1 `),
        `${name} must stay serialised and select share ${index + 1} of ${count}`)
      for (const file of new Set(suites(name))) {
        assert.ok(placed.has(file), `${name} runs ${file}, which ${wholeScript} does not`)
        placed.set(file, placed.get(file) + 1)
      }
    })
    for (const [file, runs] of placed) {
      assert.equal(runs, dealtFiles.includes(file) ? count : 1,
        dealtFiles.includes(file) ? `${file} deals its tests, so every ${platform} ${kind} share must run it` : `${file} must run in exactly one ${platform} ${kind} share`)
    }
  }
  assertShares({ prefix: 'test:v2:browser:fixture:', names: fixtureShards, dispatched: shardCommands,
    platform: 'Windows', kind: 'fixture', whole: 'test:v2:browser:fixture', dealt })
  assertShares({ prefix: 'test:v2:browser:e2e:', names: e2eShards, dispatched: shardCommands,
    platform: 'Windows', kind: 'e2e', whole: 'test:v2:browser:e2e', dealt: e2eDealt })
  // test:browser is dealt the same way: panels-overlays.test.mjs carries every
  // 1.0 page and is nearly all of its time.
  const nodeBrowserShards = numberedShares(/^test:browser:\d+$/)
  assert.ok(nodeBrowserShards.length >= 2, 'the browser half of npm test must be cut into at least two Windows runners')
  assert.ok(nodeBrowserDealt.includes('e2e/panels-overlays.test.mjs'), 'panels-overlays.test.mjs must deal its tests across the browser runners')
  assertShares({ prefix: 'test:browser:', names: nodeBrowserShards, dispatched: shardCommands,
    platform: 'Windows', kind: 'node browser', whole: 'test:browser', dealt: nodeBrowserDealt })
  // The page files hand their cases to the check() they are given. One that
  // imported a test() of its own would register it in every share.
  for (const file of fs.readdirSync(path.join(root, 'e2e', 'panels')).filter((name) => name.endsWith('.mjs'))) {
    const source = fs.readFileSync(path.join(root, 'e2e', 'panels', file), 'utf8')
    assert.doesNotMatch(source, /['"]node:test['"]|shard-tests\.mjs/,
      `e2e/panels/${file} must register its cases through check(), not a test() of its own`)
    // They open no page through openFixturePage by name, so the scan further down
    // cannot see them: #2747 lost one to net::ERR_NO_BUFFER_SPACE on a plain goto.
    assert.doesNotMatch(source, /\.goto\(/, `e2e/panels/${file} must navigate through open() or visit(), which retry a lost navigation`)
  }
  const linuxShares = numberedShares(/^test:v2:browser:fixture:linux:\d+$/)
  assert.ok(linuxShares.length >= 2, 'the Linux fixture browser job must be cut into at least two runners')
  assertShares({ prefix: 'test:v2:browser:fixture:linux:', names: linuxShares, dispatched: linuxFixtureShardCommands(),
    platform: 'Linux', kind: 'fixture', whole: 'test:v2:browser:fixture', dealt })
  assert.equal(linuxFixtureShardCommands().length, linuxShares.length, 'the Linux matrix must dispatch each of its shares once')

  // T-B6: the matrix has to cover exactly the leaves `npm test` runs, so a
  // leaf added later that no shard dispatches fails here instead of silently
  // going untested on the shipping platform. test:vitest and test:browser are
  // the exceptions: they are dispatched as the numbered shares checked above,
  // and must not also run whole.
  const dispatched = shardCommands.flatMap((command) => command.split('&&').map((part) => part.trim()))
  const testLeaves = scripts.test.split('&&').map((part) => part.trim())
  assert.deepEqual(testLeaves, ['npm run test:vitest', 'npm run test:scripts', 'npm run test:browser'])
  const dealtLeaves = ['npm run test:vitest', 'npm run test:browser']
  for (const leaf of testLeaves) {
    assert.equal(dispatched.includes(leaf), !dealtLeaves.includes(leaf), `the matrix must dispatch ${leaf} whole or in shares, not both`)
  }

  // T-G10: each of these two suites launches its own Chromium against its own
  // Vite dev server. Running them together bought no wall clock (~31s either
  // way) and doubled the shard's peak memory, which on a Defender-throttled
  // Windows runner is how a timeout gets manufactured. test:v2:browser and
  // test:ui were already serialised for the same reason.
  assert.match(scripts['test:browser'], /^node --test --test-concurrency=1 /)

  // T-B6: the split only pays for itself while the names keep meaning what
  // they say — the build and release script suites in one, the browser suites
  // in the other.
  const named = (script, pattern) => scripts[script].split(/\s+/).filter((token) => pattern.test(token))
  assert.equal(scripts['test:scripts'], `node scripts/run-script-tests.cjs --concurrency 1 ${TEST_SCRIPTS_LIST}`)
  assert.equal(scripts['posttest:scripts'], `node scripts/run-script-tests.cjs ${POSTTEST_SCRIPTS_LIST}`)
  const manifestSuites = readScriptTestList(TEST_SCRIPTS_LIST, { repoRoot: root })
  const postManifestSuites = readScriptTestList(POSTTEST_SCRIPTS_LIST, { repoRoot: root })
  assert.deepEqual(manifestSuites.filter((token) => /\.mjs$/.test(token)), [])
  assert.ok(manifestSuites.length > 0, 'test-scripts.list must still name its suites')
  assert.ok(manifestSuites.every((token) => token.startsWith('scripts/') && token.endsWith('.test.cjs')))
  assert.ok(postManifestSuites.length > 0, 'posttest-scripts.list must still name its suites')
  assert.ok(postManifestSuites.every((token) => token.startsWith('scripts/') && token.endsWith('.test.cjs')))
  assert.deepEqual(named('test:browser', /\.cjs$/), [])
  assert.ok(named('test:browser', /\.mjs$/).length > 0, 'test:browser must still name its suites')
  assert.ok(named('test:browser', /\.mjs$/).every((token) => token.startsWith('e2e/')))
})

// test:scripts 与 posttest:scripts 由每行清单文件（test-scripts.list / posttest-scripts.list）
// 托管，不再把上百个文件名挤在 package.json 的一行里；所有 scripts/*.test.* 必须出现在清单或某条 npm 脚本里。
test('every script suite is run by some npm script', () => {
  const named = new Set([
    ...Object.values(packageJson.scripts).flatMap((command) => command.split(/\s+/)),
    ...listAllScriptTestSuites(root).all,
  ])
  const suites = fs.readdirSync(path.join(root, 'scripts'))
    .filter((name) => /\.test\.[cm]?js$/.test(name))
    .map((name) => `scripts/${name}`)
  assert.ok(suites.length > 0, 'scripts/ must still hold its suites')
  assert.deepEqual(suites.filter((suite) => !named.has(suite)), [])
})

// --shard used to slice vitest's hash-sorted file list into equal counts, and
// the hash had put four of the five slowest Windows suites in the first third
// (12.7 minutes against 6.0 and 4.1). vitest.config.ts now hands --shard to a
// sequencer that deals the files by measured time; these pin that the deal is
// still a partition every runner computes alike, and that the slow suites it
// exists for really are spread.
test('the vitest shards deal every file to one shard and the slow suites apart', async () => {
  const shards = await import(require('node:url').pathToFileURL(path.join(root, 'scripts', 'vitest-shards.mjs')).href)
  const vitestConfigSource = fs.readFileSync(path.join(root, 'vitest.config.ts'), 'utf8')
  assert.match(vitestConfigSource, /import \{ dealTestFiles \} from '\.\/scripts\/vitest-shards\.mjs'/)
  assert.match(vitestConfigSource, /sequence: \{ sequencer: MeasuredShardSequencer \}/)

  // The files test:vitest resolves: every *.test.ts(x) under electron/, src/,
  // canvas-v2/src/ and xingmang/panels/, which is what its projects include.
  function testFiles(directory) {
    return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
      const relative = `${directory}/${entry.name}`
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : testFiles(relative)
      return /\.test\.tsx?$/.test(entry.name) ? [relative] : []
    })
  }
  const files = ['electron', 'src', 'canvas-v2/src', 'xingmang/panels'].flatMap(testFiles).sort()
  assert.ok(files.length > 500, 'the walk must still find the vitest suites')

  // A renamed or deleted suite must not leave a weight behind that no longer
  // weighs anything.
  const measured = Object.keys(shards.measuredSeconds)
  assert.deepEqual(measured.filter((file) => !files.includes(file)), [],
    'every measured suite in scripts/vitest-shards.mjs must still exist')

  const count = windowsShardCommands().filter((command) => /^npm run test:vitest:\d+$/.test(command)).length
  assert.equal(packageJson.scripts['test:vitest:1'], `npm run test:vitest -- --shard=1/${count}`)
  const dealt = shards.dealTestFiles(files, count)
  assert.equal(dealt.length, files.length)
  assert.ok(dealt.every((shard) => Number.isInteger(shard) && shard >= 1 && shard <= count))
  for (let shard = 1; shard <= count; shard += 1) {
    assert.ok(dealt.includes(shard), `shard ${shard} must receive files`)
  }

  // Every runner resolves the same files but need not list them in the same
  // order, so the deal must not depend on it.
  const shardOf = new Map(files.map((file, position) => [file, dealt[position]]))
  const reversed = [...files].reverse()
  assert.deepEqual(shards.dealTestFiles(reversed, count), reversed.map((file) => shardOf.get(file)))

  const slowest = Object.entries(shards.measuredSeconds).sort(([, left], [, right]) => right - left).slice(0, count)
  assert.equal(new Set(slowest.map(([file]) => shardOf.get(file))).size, count,
    `the ${count} slowest suites must land in ${count} different shards`)

  // Planned in the table's own seconds, no shard may carry much more than an
  // even share. A suite that outgrows a shard on its own fails here; cut that
  // file rather than adding a runner.
  const loads = new Array(count).fill(0)
  files.forEach((file, position) => {
    loads[dealt[position] - 1] += shards.measuredSeconds[file] ?? shards.unmeasuredSeconds
  })
  const evenShare = loads.reduce((sum, load) => sum + load, 0) / count
  assert.ok(Math.max(...loads) <= evenShare * 1.1, `planned shards ${loads.join(', ')} must stay near ${evenShare}`)
  assert.throws(() => shards.dealTestFiles(files, 0), /shard count must be a positive integer/)
})

// The shares above only add up to the whole file while the deal gives every
// test to exactly one share, and a misspelt share has to stop the run rather
// than quietly register everything or nothing.
test('dealing a file across the fixture shares runs each of its tests exactly once', async () => {
  const shard = await import(require('node:url').pathToFileURL(path.join(root, 'e2e', 'shard-tests.mjs')).href)

  assert.equal(shard.parseTestShard(undefined), null)
  assert.equal(shard.parseTestShard(''), null)
  assert.deepEqual(shard.parseTestShard('2/3'), { index: 2, total: 3 })
  for (const malformed of ['0/2', '3/2', '1/0', '1', '1/2/3', ' 1/2', '-1/2', 'a/b']) {
    assert.throws(() => shard.parseTestShard(malformed), /XINGMANG_TEST_SHARD must name one shard as index\/total/, malformed)
  }

  const names = Array.from({ length: 11 }, (_, index) => `case ${index}`)
  function deal(value) {
    const registered = []
    const register = shard.createShardedTest(shard.parseTestShard(value), (name) => registered.push(name))
    for (const name of names) register(name, () => {})
    return registered
  }
  assert.deepEqual(deal(undefined), names, 'an unsharded run must register every test')
  // Unsharded, a file gets node:test's own test, so local runs and the release
  // gates' whole test:v2:browser still report each test at its own line rather than at
  // the wrapper.
  assert.equal(shard.test === test, !process.env.XINGMANG_TEST_SHARD, 'only a named shard may wrap test')
  for (const total of [1, 2, 3]) {
    const shares = Array.from({ length: total }, (_, index) => deal(`${index + 1}/${total}`))
    assert.deepEqual(shares.flat().sort(), [...names].sort(), `${total} shares must add up to the whole file exactly once`)
    const sizes = shares.map((share) => share.length)
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `${total} shares must split the file evenly`)
  }
  // Declaration order, not names: a test added in the middle moves the ones
  // after it to the next share, and that is fine as long as every share runs.
  assert.deepEqual(deal('1/2'), ['case 0', 'case 2', 'case 4', 'case 6', 'case 8', 'case 10'])
})

test('the release gate only runs smoke scripts the Windows required job also runs', () => {
  // M-01's lower half: the release gate used to run e2e/electron-smoke.mjs, a
  // script no CI job executed. It kept its legacy `.app-shell` selectors long
  // after renderer v2 became the default compile, so the gate's fourth step
  // could only ever time out. Pinning the gate's smoke scripts to the Windows
  // required job is what stops that from happening again.
  const { buildReleaseSteps } = require('./run-release-build.cjs')
  const ciCommands = windowsCommands()
  for (const unsignedReleaseMode of [false, true]) {
    const steps = buildReleaseSteps({
      npmCli: 'npm-cli.js',
      releaseOutputDirectory: path.join(root, 'release-test'),
      platform: 'win32',
      unsignedReleaseMode,
    })
    const smokeScripts = steps
      .flatMap((step) => step.args)
      .filter((argument) => typeof argument === 'string' && argument.includes(`${path.sep}e2e${path.sep}`))
      .map((argument) => path.relative(root, argument).split(path.sep).join('/'))
    assert.ok(smokeScripts.length > 0, 'the release gate must run at least one e2e smoke script')
    for (const script of smokeScripts) {
      assert.ok(
        ciCommands.some((command) => command.includes(script)),
        `${script} runs in the release gate and must also run in the Windows required job`,
      )
      assert.ok(fs.existsSync(path.join(root, script)), `${script} must exist`)
    }
  }
})

test('the Windows suite serializes filesystem-heavy files with a bounded test timeout', () => {
  // Sharding moved files onto other runners; it must not have turned file
  // parallelism back on inside a shard, which is what kept the
  // filesystem-heavy tests from racing each other under Defender.
  for (const name of ['test:vitest', 'test:v2:vitest']) {
    const command = packageJson.scripts[name]

    assert.match(command, /vitest run/, name)
    assert.match(command, /--no-file-parallelism/, name)
    assert.match(command, /--testTimeout=30000/, name)
  }

  assert.match(packageJson.scripts['test:vitest'], /vitest run electron src/)
  assert.match(packageJson.scripts['test:browser'], /--test-concurrency=1/)
})

test('the Linux suite type-checks and runs the common test command', () => {
  const job = workflow.jobs['linux-test']
  const commands = runSteps('linux-test')

  assert.equal(job['runs-on'], 'ubuntu-latest')
  assert.equal(workflow.jobs['linux-vitest']['runs-on'], 'ubuntu-latest')
  assert.ok(commands.includes('npm run typecheck'), 'linux-test must run npm run typecheck')
  assert.ok(commands.includes(linuxScriptsStep), 'linux-test must run the scripts of npm test')
  assert.ok(runSteps('linux-vitest').includes('npm run test:vitest'), 'linux-vitest must run the vitest half of npm test')
  const codexhostSteps = job.steps.filter((step) => step['working-directory'] === 'vendor/codexhost')
  assert.deepEqual(
    codexhostSteps.map((step) => step.run),
    ['npm ci --registry=https://registry.npmjs.org/', 'npm run typecheck', 'npm test'],
    'linux-test must install, typecheck, and run offline tests for vendor/codexhost',
  )
  const dirtyCheckIndex = job.steps.findIndex((step) => step.name === 'Fail if the test run left files in the working tree')
  assert.ok(dirtyCheckIndex !== -1)
  for (const step of codexhostSteps) {
    assert.ok(job.steps.indexOf(step) < dirtyCheckIndex, 'vendor/codexhost checks must precede dirty-tree guard')
  }
  assert.ok(commands.includes('node scripts/verify-codexhost-source.cjs --check'), 'linux-test must verify codexhost source manifest')
  // Regression coverage for #4: cross-platform breakage (e.g. #2's tmpfs inode
  // reuse) only surfaces on a real Linux filesystem, so this job must run the
  // unmodified common suite rather than a Windows- or macOS-flavored variant.
  // P-12 deleted the only variant that ever existed; this keeps the job honest
  // if another one grows back.
  assert.equal([...commands, ...runSteps('linux-vitest')].some((command) => /^npm run test:(windows|macos|linux)\b/.test(command)), false)
})

test('the Linux job carries the shipping renderer coverage the Windows job used to own alone', () => {
  // M-03: test:v2 and test:canvas ran only on windows-latest, the slowest and
  // least reliable job in the matrix, so one Defender timeout took the renderer
  // that actually ships out of a pull request's coverage entirely.
  //
  // test:v2 itself is spread over two Linux jobs, because run back to back it
  // made linux-test the pipeline's wall clock. The fixture browser suites run
  // in linux-renderer-v2-browser along the seam the Windows matrix already
  // uses, as shards of their own; the split test above pins that the shards
  // add up to test:v2:browser:fixture. Its vitest half and test:canvas need no
  // step of their own: linux-vitest already runs them (#1066).
  const placement = {
    'linux-test': [linuxScriptsStep, 'npm run test:v2:browser:e2e', 'npm run test:ui', 'npm run check:v2'],
    'linux-vitest': ['npm run test:vitest'],
    'linux-renderer-v2-browser': ['${{ matrix.command }}'],
  }
  for (const [jobName, expected] of Object.entries(placement)) {
    const steps = workflow.jobs[jobName].steps
    const commands = runSteps(jobName)
    const dirtyCheckIndex = steps.findIndex((step) => step.name === 'Fail if the test run left files in the working tree')

    assert.notEqual(dirtyCheckIndex, -1, `${jobName} must still guard against a dirty working tree`)
    for (const command of expected) {
      const index = commands.indexOf(command)
      assert.notEqual(index, -1, `${jobName} must run ${command}`)
      assert.ok(steps.findIndex((step) => step.run === command) < dirtyCheckIndex,
        `${command} must run before the dirty-tree guard`)
    }
  }
  const linuxCommands = [...runSteps('linux-test'), ...runSteps('linux-vitest'), ...runSteps('linux-renderer-v2-browser')]
  const v2Leaves = packageJson.scripts['test:v2'].split('&&').map((part) => part.trim())
  assert.deepEqual(v2Leaves, ['npm run test:v2:vitest', 'npm run test:v2:browser'])
  // Neither the whole nor its browser half may also run whole, or the split
  // would have doubled the minutes instead of halving the wall clock.
  for (const whole of ['npm run test:v2', 'npm run test:v2:browser']) {
    assert.equal(linuxCommands.includes(whole), false, `${whole} must not also run whole on Linux`)
  }
  assert.equal(linuxCommands.filter((command) => command === 'npm run test:v2:browser:e2e').length, 1,
    'Linux must run npm run test:v2:browser:e2e exactly once')
  assert.equal(linuxCommands.includes('npm run test:v2:browser:fixture'), false,
    'test:v2:browser:fixture must not also run whole on Linux beside its shards')
  for (const command of linuxFixtureShardCommands()) {
    assert.match(command, /^npm run test:v2:browser:fixture:linux:\d+$/, 'each Linux fixture shard runs one share and nothing else')
  }
  const commands = runSteps('linux-test')

  // T-S4: check:v2 only earns its place in front of that guard while it stays
  // report-free. Passing --report here would write three generatedAt-stamped
  // files into the tree and fail every run.
  assert.equal(packageJson.scripts['check:v2'].includes('--report'), false)
  assert.equal(commands.some((command) => command.includes('check:v2 -- --report')), false)
})

test('each platform runs every vitest file once, through npm test or its shards', () => {
  // #1066: the comments here, and the jobs they described, assumed `npm test`
  // left out the renderer v2 and canvas unit suites, so Windows gave
  // test:v2:vitest a runner of its own and Linux ran test:v2:vitest and
  // test:canvas after `npm test`. test:vitest's `src` argument takes in both
  // trees, so those were second runs of 152 files on Windows and 226 on Linux.
  assertVitestRunCovers('test:vitest', 'test:v2:vitest')
  assertVitestRunCovers('test:vitest', 'test:canvas')
  assert.equal(packageJson.scripts.test.split('&&')[0].trim(), 'npm run test:vitest')

  // Each platform runs the whole of test:vitest: Windows as the ten shards the
  // split test above pins, Linux in one piece, macOS as five shards.
  for (let index = 1; index <= 10; index += 1) {
    assert.ok(windowsShardCommands().includes(`npm run test:vitest:${index}`), `Windows must dispatch test:vitest:${index}`)
  }
  assert.equal(runSteps('linux-vitest').filter((command) => /\bvitest\b/.test(command)).join(), 'npm run test:vitest')
  assert.ok(runSteps('macos-vitest').includes('${{ matrix.command }}'), 'macos-vitest must run its matrix command')
  assert.equal(workflow.jobs['macos-vitest'].strategy['fail-fast'], false)

  // Every shard of one count, each exactly once: a shard dropped from the
  // matrix, or a count changed in one entry only, would leave files that no
  // macOS runner opens while every check stays green.
  const macosShards = macosVitestShardCommands()
  assert.ok(macosShards.length >= 2)
  assert.deepEqual(macosShards, macosShards.map((_, index) => `npm run test:vitest -- --shard=${index + 1}/${macosShards.length}`))

  // What is left of `npm test` stays in the job each half was taken from. The
  // two halves are cut from the script itself, so a leaf added to it later has
  // to be placed here too.
  assert.equal(packageJson.scripts.test, `npm run test:vitest && ${nodeHalfOfNpmTest}`)
  // The browser half is dealt on every platform. Each share exactly once and
  // the whole nowhere: a share no runner names would drop a sixth of the 1.0
  // pages with every check green.
  const browserShares = Object.keys(packageJson.scripts).filter((name) => /^test:browser:\d+$/.test(name)).map((name) => `npm run ${name}`).sort()
  assert.ok(browserShares.length >= 2)
  for (const [platform, jobNames] of [['Linux', ['linux-test', 'linux-vitest', 'linux-renderer-v2-browser']], ['macOS', ['macos-test', 'macos-vitest']]]) {
    const ran = jobNames.flatMap(jobCommands)
    assert.deepEqual(ran.filter((command) => /^npm run test:browser\b/.test(command)).sort(), browserShares,
      `${platform} must run every share of test:browser once`)
    assert.equal(ran.filter((command) => command === 'npm run test:scripts').length, 1, `${platform} must run test:scripts once`)
  }
  const besideVitest = workflow.jobs['macos-vitest'].steps.filter((step) => step.run === '${{ matrix.browser }}')
  assert.equal(besideVitest.length, 1, 'macos-vitest must run the browser share its matrix names')
  assert.equal(besideVitest[0].if, undefined)
  assert.equal(besideVitest[0]['continue-on-error'], undefined)
  assert.ok(workflow.jobs['macos-vitest'].strategy.matrix.include.every(({ browser }) => typeof browser === 'string'),
    'an entry without a share would run an empty step and stay green')
  for (const [jobName, step] of [['linux-test', linuxScriptsStep], ['macos-test', macosNodeStep]]) {
    assert.equal(runSteps(jobName).filter((command) => command === step).length, 1,
      `${jobName} must run its part of npm test once`)
    const rootSteps = workflow.jobs[jobName].steps.filter((step) => step['working-directory'] === undefined)
    assert.equal(rootSteps.some((step) => /^npm test\b|\btest:vitest\b/.test(String(step.run || ''))), false,
      `${jobName} must not run the vitest half a second time`)
  }
  for (const jobName of ['linux-vitest', 'macos-vitest']) {
    const job = workflow.jobs[jobName]
    assert.equal(job['continue-on-error'], undefined)
    const testIndex = job.steps.findIndex((step) => ['npm run test:vitest', '${{ matrix.command }}'].includes(step.run))
    const guardIndex = job.steps.findIndex((step) => step.name === 'Fail if the test run left files in the working tree')
    assert.ok(testIndex !== -1 && testIndex < guardIndex, `${jobName} must still guard against a dirty working tree`)
    assert.equal(job.steps[testIndex].if, undefined)
    assert.equal(job.steps[testIndex]['continue-on-error'], undefined)
  }

  // So nothing in quality.yml may run those suites again beside it.
  const commands = qualityCommands()
  for (const repeat of ['npm run test:v2', 'npm run test:v2:vitest', 'npm run test:canvas']) {
    assert.equal(commands.includes(repeat), false, `${repeat} repeats files test:vitest already runs on every platform`)
  }
  // Nor may the Windows release build, which runs `npm test` whole first. It
  // ran test:v2 and test:canvas after it until the same was found there.
  const gate = windowsReleaseGateCommands()
  for (const repeat of ['npm run test:v2', 'npm run test:v2:vitest', 'npm run test:canvas']) {
    assert.equal(gate.includes(repeat), false, `${repeat} repeats files the release build's npm test already runs`)
  }
  assert.ok(gate.includes('npm run test:v2:browser'), 'the release build must still run the half of test:v2 npm test does not')
})

test('the legacy rollback UI suites are verified on exactly one platform', () => {
  // They render markup through renderToStaticMarkup and assert on the HTML, so
  // the three platforms were answering the same question three times while the
  // shipping renderer was answered once.
  assert.equal(packageJson.scripts['test:browser'].includes('test:ui'), false,
    'test:ui must not ride along with test:browser onto every platform')
  assert.equal(packageJson.scripts.test.includes('test:ui'), false)

  const jobsRunningUi = Object.entries(workflow.jobs)
    .filter(([, job]) => (job.steps || []).some((step) => step.run === 'npm run test:ui'))
    .map(([name]) => name)

  assert.deepEqual(jobsRunningUi, ['linux-test'])
})

test('the rollback renderer is built somewhere before a rollback needs it', () => {
  // R-G12: `legacy` exists to be shipped on the day v2 has to be pulled, and
  // nothing in CI used to build it. Its React 18 alias table in vite.config.ts
  // is applied only under XINGMANG_RENDERER=legacy, so the pinned runtime in
  // tooling/legacy-renderer could rot — or the shared src/ tree could grow an
  // import the React 18 runtime cannot satisfy — with every check still green.
  assert.match(packageJson.scripts['check:legacy'], /XINGMANG_RENDERER=legacy\s+vite build/)
  // Packaging is deliberately not part of it: the question is whether the
  // bundle still builds, and --outDir keeps the answer out of the dist/ the
  // shipping compile owns.
  assert.match(packageJson.scripts['check:legacy'], /--outDir dist-legacy/)
  assert.doesNotMatch(packageJson.scripts['check:legacy'], /electron-builder/)
  assert.ok(
    fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/).includes('dist-legacy/'),
    'the throwaway bundle must not reach the dirty-tree guard',
  )

  const jobsBuildingLegacy = Object.entries(workflow.jobs)
    .filter(([, job]) => (job.steps || []).some((step) => step.run === 'npm run check:legacy'))
    .map(([name]) => name)

  assert.deepEqual(jobsBuildingLegacy, ['linux-test'])
})

test('the advisory job caches nothing because it installs nothing', () => {
  // P-32: `npm audit` reads package-lock.json, so this job deliberately has no
  // `npm ci`. A cache declaration without a restore target still costs a
  // lookup and a save on every run and reports coverage this job never had.
  const auditJob = workflow.jobs.audit
  const setupNode = auditJob.steps.find((step) => String(step.uses || '').startsWith('actions/setup-node@'))

  assert.ok(setupNode, 'the audit job still pins its Node version')
  assert.equal(setupNode.with.cache, undefined, 'a job that never runs npm ci must not declare a dependency cache')
  assert.equal(runSteps('audit').some((command) => /npm ci/.test(command)), false)
  assert.deepEqual(runSteps('audit'), ['npm run audit:production', 'npm run audit:ci', 'npm run audit:vendor'])
})

test('setup-node never turns a dependency cache on by itself', () => {
  // From v5 on, setup-node caches npm with no `cache:` input at all once
  // package.json names npm in `packageManager` or `devEngines.packageManager`.
  // No workflow asks for that cache, and the release and sync jobs hold the
  // signing and upload secrets, so a restored cache must never appear there
  // because of a package.json edit. A step opts out with
  // `package-manager-cache: false`; until every step does, the trigger stays
  // out of package.json.
  const workflowDirectory = path.join(root, '.github', 'workflows')
  const setupNodeSteps = fs.readdirSync(workflowDirectory)
    .filter((name) => name.endsWith('.yml'))
    .flatMap((name) => {
      const parsed = YAML.parse(fs.readFileSync(path.join(workflowDirectory, name), 'utf8'))
      return Object.values(parsed.jobs).flatMap((job) => job.steps || [])
    })
    .filter((step) => String(step.uses || '').startsWith('actions/setup-node@'))
  const unguarded = setupNodeSteps.filter((step) => step.with?.cache === undefined && step.with?.['package-manager-cache'] !== false)

  assert.ok(setupNodeSteps.length > 0)
  if (unguarded.length === 0) return
  assert.equal(packageJson.packageManager, undefined, 'packageManager would switch on setup-node\'s npm cache in every workflow')
  assert.equal(packageJson.devEngines?.packageManager, undefined, 'devEngines.packageManager would switch on setup-node\'s npm cache in every workflow')
})

test('no workflow is triggered by pull_request_target', () => {
  // Since 2026-12-02 GitHub blocks pull_request_target by default in public
  // repositories unless an Actions event policy allows it. The run is refused
  // before any job starts and only shows up as startup_failure: removed-guards
  // went that way on every pull request from 2026-12-03 without anyone
  // noticing, because nothing waits for it.
  const workflowDirectory = path.join(root, '.github', 'workflows')
  const workflows = fs.readdirSync(workflowDirectory).filter((name) => /\.ya?ml$/.test(name))
  assert.ok(workflows.length > 0)
  for (const name of workflows) {
    const triggers = YAML.parse(fs.readFileSync(path.join(workflowDirectory, name), 'utf8')).on
    const events = typeof triggers === 'string' ? [triggers] : Array.isArray(triggers) ? triggers : Object.keys(triggers || {})
    assert.equal(events.includes('pull_request_target'), false, `${name} is triggered by pull_request_target`)
  }
})

// G21: CodeQL code scanning, report-only for now (codeql.yml header).
const codeqlWorkflow = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'codeql.yml'), 'utf8'))
const codeqlJob = codeqlWorkflow.jobs.analyze

function evaluateEventExpression(expression, eventName) {
  const body = String(expression).trim().replace(/^\$\{\{/, '').replace(/\}\}$/, '')
  const javascript = body.replace(/github\.event_name/g, JSON.stringify(eventName)).replace(/'([^']*)'/g, (_, text) => JSON.stringify(text))
  assert.match(javascript.replace(/"[^"]*"/g, ''), /^[\s()&|=!]*$/, `unrecognised expression: ${body}`)
  return Function(`return (${javascript})`)()
}

test('code scanning runs nightly on main and on changes to its own setup, never on every pull request', () => {
  // Every pull request would hold two runners for ten-odd minutes next to the
  // quality matrix; merges land every five minutes or so.
  assert.deepEqual(codeqlWorkflow.on.schedule, [{ cron: '23 20 * * *' }])
  assert.ok(Object.hasOwn(codeqlWorkflow.on, 'workflow_dispatch'))
  const ownSetup = ['.github/workflows/codeql.yml', 'scripts/codeql-summary.cjs']
  assert.deepEqual(codeqlWorkflow.on.push, { branches: ['main'], paths: ownSetup })
  assert.deepEqual(codeqlWorkflow.on.pull_request, { paths: ownSetup })
  assert.equal(codeqlWorkflow.concurrency.group, '${{ github.workflow }}-${{ github.ref }}')
  assert.equal(evaluateEventExpression(codeqlWorkflow.concurrency['cancel-in-progress'], 'pull_request'), true)
  for (const event of ['push', 'schedule', 'workflow_dispatch']) {
    assert.equal(evaluateEventExpression(codeqlWorkflow.concurrency['cancel-in-progress'], event), false, event)
  }
})

test('code scanning only reports: nothing it finds can turn a pull request red or block a merge', () => {
  // Uploading from a pull request makes GitHub attach a check that fails on new
  // alerts, so pull request runs keep their results in the log only.
  const analyze = codeqlJob.steps.find((step) => step.id === 'analyze')
  assert.equal(evaluateEventExpression(analyze.with.upload, 'pull_request'), 'never')
  for (const event of ['push', 'schedule', 'workflow_dispatch']) assert.equal(evaluateEventExpression(analyze.with.upload, event), 'always', event)
  assert.equal(analyze['continue-on-error'], undefined)
  const protection = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'main-branch-protection.json'), 'utf8'))
  assert.deepEqual(protection.required_status_checks.checks.map((check) => check.context), ['quality-gate'])
  assert.doesNotMatch(JSON.stringify(workflow), /codeql/i)
})

test('code scanning holds only the permission to upload results and runs no repository package', () => {
  assert.deepEqual(codeqlWorkflow.permissions, { contents: 'read' })
  assert.deepEqual(codeqlJob.permissions, { contents: 'read', 'security-events': 'write' })
  assert.equal(codeqlJob.environment, undefined)
  assert.doesNotMatch(YAML.stringify(codeqlWorkflow), /secrets\./)
  assert.deepEqual(codeqlJob.strategy.matrix.language, ['actions', 'javascript-typescript'])
  assert.equal(codeqlJob.strategy['fail-fast'], false)
  const pins = new Set()
  for (const step of codeqlJob.steps) {
    if (step.uses) {
      assert.match(step.uses, /^[^@]+@[0-9a-f]{40}$/, step.uses)
      if (step.uses.startsWith('github/codeql-action/')) pins.add(step.uses.split('@')[1])
    }
    if (String(step.uses || '').startsWith('actions/checkout@')) assert.equal(step.with?.['persist-credentials'], false)
    if (String(step.uses || '').startsWith('actions/setup-node@')) assert.equal(step.with?.cache, undefined)
    for (const line of String(step.run || '').split('\n')) assert.doesNotMatch(line, /^\s*(?:npm|npx|yarn|pnpm|corepack)\b/, line)
    assert.doesNotMatch(String(step.run || ''), /\$\{\{/, `${step.name || step.uses}: bind values through env`)
  }
  // init and analyze must come from the same CodeQL release.
  assert.equal(pins.size, 1)
  const init = codeqlJob.steps.find((step) => String(step.uses || '').startsWith('github/codeql-action/init@'))
  assert.equal(init.with['build-mode'], 'none')
  assert.equal(init.with.languages, '${{ matrix.language }}')
  assert.deepEqual(YAML.parse(init.with.config), { 'paths-ignore': ['ui-spec'] })
  const summary = codeqlJob.steps.at(-1)
  assert.equal(summary.run, 'node scripts/codeql-summary.cjs "$SARIF_DIRECTORY"')
  assert.equal(summary.env.SARIF_DIRECTORY, '${{ steps.analyze.outputs.sarif-output }}')
  assert.equal(codeqlJob.if, "${{ github.event_name != 'schedule' || github.repository == 'xufei5620/xingmang-ai-manager' }}")
})

test('the code scanning summary lists every finding with its severity, rule and place', () => {
  const { formatLog, formatMarkdown, summarizeSarif } = require('./codeql-summary.cjs')
  const sarif = {
    runs: [{
      tool: {
        driver: { name: 'CodeQL', rules: [] },
        extensions: [{
          name: 'codeql/javascript-queries',
          rules: [
            { id: 'js/command-line-injection', properties: { 'security-severity': '9.8', 'problem.severity': 'error' } },
            { id: 'js/path-injection', properties: { 'security-severity': '7.5' } },
            { id: 'js/unused-local-variable', properties: { 'problem.severity': 'recommendation' }, shortDescription: { text: 'Unused variable' } },
          ],
        }],
      },
      results: [
        { ruleId: 'js/unused-local-variable', message: { text: '' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/b.ts' }, region: { startLine: 3 } } }] },
        { ruleId: 'js/path-injection', message: { text: 'This path depends on a [user-provided value](1) | here.' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'electron/a.ts' }, region: { startLine: 12 } } }] },
        { rule: { id: 'js/command-line-injection', toolComponent: { index: 0 } }, message: { text: 'Shell\ncommand' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'electron/z.ts' } } }] },
        { ruleId: 'js/path-injection', suppressions: [{ kind: 'inSource' }], message: { text: 'suppressed' }, locations: [] },
      ],
    }],
  }
  assert.deepEqual(summarizeSarif(sarif), [
    { level: '严重', ruleId: 'js/command-line-injection', location: 'electron/z.ts', message: 'Shell command' },
    { level: '高', ruleId: 'js/path-injection', location: 'electron/a.ts:12', message: 'This path depends on a user-provided value | here.' },
    { level: '提示', ruleId: 'js/unused-local-variable', location: 'src/b.ts:3', message: 'Unused variable' },
  ])
  const findings = summarizeSarif(sarif)
  assert.match(formatLog('javascript', findings), /^代码扫描（javascript）：发现 3 条（严重 1，高 1，提示 1）\n {2}\[严重\] js\/command-line-injection {2}electron\/z\.ts {2}Shell command\n/)
  const markdown = formatMarkdown('javascript', findings)
  assert.match(markdown, /现在只报不挡/)
  assert.ok(markdown.includes('| 高 | `js/path-injection` | `electron/a.ts:12` | This path depends on a user-provided value \\| here. |'))
  assert.equal(formatLog('actions', []), '代码扫描（actions）：没有发现问题\n')
  assert.throws(() => summarizeSarif({}), /不是 SARIF/)
})

test('the code scanning summary stops listing after its limit and refuses a scan that left nothing behind', (t) => {
  const { LISTED_RESULTS_LIMIT, formatLog, formatMarkdown, main } = require('./codeql-summary.cjs')
  const many = Array.from({ length: LISTED_RESULTS_LIMIT + 5 }, (_, index) => ({ level: '中', ruleId: 'js/x', location: `a.ts:${index + 1}`, message: 'm' }))
  assert.equal(formatLog('javascript', many).trim().split('\n').length, LISTED_RESULTS_LIMIT + 2)
  assert.match(formatLog('javascript', many), /另外 5 条没有列出/)
  assert.match(formatMarkdown('javascript', many), /另外 5 条没有列出/)

  const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'codeql-summary-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  assert.throws(() => main([directory], {}), /没有 \.sarif 文件/)
  assert.throws(() => main([], {}), /用法/)
  fs.writeFileSync(path.join(directory, 'actions.sarif'), JSON.stringify({ runs: [{ tool: { driver: { rules: [] } }, results: [] }] }))
  const summaryFile = path.join(directory, 'summary.md')
  const written = []
  main([directory], { GITHUB_STEP_SUMMARY: summaryFile }, (text) => written.push(text))
  assert.deepEqual(written, ['代码扫描（actions）：没有发现问题\n'])
  assert.equal(fs.readFileSync(summaryFile, 'utf8'), '### 代码扫描（actions）：没有发现问题\n\n')
  fs.writeFileSync(path.join(directory, 'broken.sarif'), '{')
  assert.throws(() => main([directory], {}, () => {}), /读不懂 broken\.sarif/)
})

test('the supported macOS runner runs the real isolated free-distribution build and verifier', () => {
  const macJob = workflow.jobs['macos-test']
  const commands = runSteps('macos-test')

  assert.equal(macJob['runs-on'], 'macos-15')
  assert.ok(commands.includes('npm run test:mac:free-signing'))
  assert.ok(commands.includes('npm run test:mac:dev-origin'))
  assert.ok(commands.includes('node scripts/run-macos-free-build.cjs --ci-temporary-signing --ci-keep-package'))
  // Every check around it reads the artifact, and the artifact was perfect on
  // 2026-09-19 while the app it described could not start. This one runs it.
  assert.ok(commands.includes('node e2e/macos-launch-smoke.mjs'))
  // publish-release.yml 的 macos-build 挂 environment: release，PR 上从来不跑，
  // 所以发布签名 keychain 那条链路只能在这里排练。2026-09-20 正式发布连红四次，
  // 其中两次都该在这一步就红。
  assert.ok(commands.includes('npm run test:mac:release-keychain'))
  assert.equal(commands.some((command) => /build:mac:ci|--dir/.test(command)), false)
  assert.equal(macJob.steps.some((step) => String(step.uses || '').includes('upload-artifact')), false)
})

test('the release path itself is rehearsed before a merge, not only when a release is cut', () => {
  const job = workflow.jobs['macos-release-rehearsal']
  const commands = runSteps('macos-release-rehearsal')

  assert.equal(job['runs-on'], 'macos-15')
  // 排练跳过 typecheck 与 npm test（别的作业已经跑过），但 electron-builder 打的
  // 是编译产物，所以 compile 不能省。
  assert.ok(commands.includes('npm run compile'))
  assert.ok(commands.some((command) => command.includes('prepare-acceleration-bundle.cjs --target darwin-arm64')))
  assert.ok(commands.some((command) => command.includes('prepare-acceleration-bundle.cjs --target darwin-x64')))
  // 暂存工具读的是主进程产物，所以它必须排在一次 tsc 之后、且在 compile 之前——
  // compile 会先清空 dist-electron，顺序反了就等于没编译过。这与
  // publish-release.yml 的 macos-build 是同一条先后。
  const tscIndex = commands.findIndex((command) => command.includes('tsc -p tsconfig.electron.json'))
  const prepareIndex = commands.findIndex((command) => command.includes('prepare-acceleration-bundle.cjs'))
  assert.ok(tscIndex >= 0 && tscIndex < prepareIndex)
  assert.ok(prepareIndex < commands.indexOf('npm run compile'))
  assert.ok(commands.includes('npm run test:mac:release-path'))
  assert.match(packageJson.scripts['test:mac:release-path'], /macos-release-keychain-rehearsal\.sh --with-release-build/)
  // 排练在 Apple 芯片上还要经 Rosetta 启动 Intel 版（与发布的 macos-build 一样），
  // 所以 Rosetta 得在排练之前装好。
  const rosettaIndex = commands.findIndex((command) => command.includes('--install-rosetta'))
  assert.ok(rosettaIndex >= 0 && rosettaIndex < commands.indexOf('npm run test:mac:release-path'))
  const rehearsalScript = fs.readFileSync(path.join(root, 'scripts', 'macos-release-keychain-rehearsal.sh'), 'utf8')
  assert.match(rehearsalScript, /node e2e\/macos-launch-smoke\.mjs "\$output" --arch x64/)
  // 一次性签名那条路是另一回事（自定义 sign 钩子），它由 macos-test 覆盖。这里
  // 要验的恰恰是发布路径独有的那一段，两者不能互相顶替。
  assert.equal(commands.some((command) => command.includes('--ci-temporary-signing')), false)
  // 十几分钟的打包如果没有步骤级上界，一处 codesign 卡住只会在作业上限才失败，
  // 而且说不出卡在哪一步。
  const rehearsal = job.steps.find((step) => String(step.run || '').includes('test:mac:release-path'))
  assert.ok(Number.isInteger(rehearsal['timeout-minutes']))
  assert.ok(rehearsal['timeout-minutes'] < job['timeout-minutes'])
  // 不读任何 secret 是这个作业能挂在 PR 上的前提。
  assert.equal(/secrets\./.test(JSON.stringify(job)), false)
})

// Every other macOS job runs on Apple silicon, and the launch smoke picks the
// host's own ZIP, so up to 0.2.19 the Intel package shipped without ever having
// been started. Rosetta now starts it there too, but only an Intel Mac runs it
// natively.
test('the Intel package is built and launched natively on an Intel runner', () => {
  const job = workflow.jobs['macos-intel']
  const commands = runSteps('macos-intel')

  assert.equal(job['runs-on'], 'macos-15-intel')
  // A label that resolved to an Apple silicon machine would quietly turn the
  // native launch below into a Rosetta one; the job refuses before building.
  assert.equal(commands[0], 'test "$(uname -m)" = x86_64')
  // --ci-temporary-signing leaves compiling to its caller.
  const compileIndex = commands.indexOf('npm run compile')
  const buildIndex = commands.indexOf('node scripts/run-macos-free-build.cjs --ci-temporary-signing --ci-keep-package')
  const launchIndex = commands.indexOf('node e2e/macos-launch-smoke.mjs --arch x64')
  assert.ok(compileIndex >= 0 && compileIndex < buildIndex)
  assert.ok(buildIndex < launchIndex)
  for (const index of [buildIndex, launchIndex]) {
    const step = job.steps.find((entry) => entry.run === commands[index])
    assert.ok(step['timeout-minutes'] > 0 && step['timeout-minutes'] < job['timeout-minutes'])
  }
  // Native means native: no Rosetta anywhere in this job.
  assert.equal(commands.some((command) => /rosetta|arch -x86_64/.test(command)), false)
  assert.equal(/secrets\./.test(JSON.stringify(job)), false)
})

// T-G5: each of these was committed, documented and then reachable only by
// hand. A smoke nothing runs asserts nothing, and both are the only coverage
// their Windows-only guarantee has.
test('the Windows packaging job runs every smoke that has no other home', () => {
  const packageSteps = workflow.jobs['windows-package'].steps
  const commands = runSteps('windows-package')
  const compileIndex = commands.indexOf('npm run compile')

  assert.notEqual(compileIndex, -1)
  for (const smoke of [
    'node e2e/acceleration-profile-isolation-smoke.mjs',
    'node e2e/realm-vault-recovery-smoke.mjs',
  ]) {
    const index = commands.indexOf(smoke)
    assert.notEqual(index, -1, `${smoke} must run somewhere in CI`)
    assert.ok(index > compileIndex, `${smoke} needs the compiled application`)
    const step = packageSteps.find((entry) => entry.run === smoke)
    // Both drive Electron child processes; a hang in either would otherwise
    // consume the whole job cap and report nothing about which step hung.
    assert.ok(step['timeout-minutes'] > 0, `${smoke} must carry its own step bound`)
  }
})

// With the walk of the real client right in front of it, the probes' first
// Appx checks stalled for a minute or two after that client exited and twice
// ran out their 90 s budget (#2041); quality.yml says what the runs showed.
test('the PowerShell probes run before the walk of the real client in the packaging job', () => {
  const commands = runSteps('windows-package')
  const probes = commands.indexOf('node e2e/windows-powershell-probes-smoke.mjs')
  const walk = commands.indexOf('node e2e/verify-app.mjs --out output/verify-app')
  assert.notEqual(probes, -1)
  assert.notEqual(walk, -1)
  assert.ok(probes < walk, 'the PowerShell probe smoke must not start right after the real client has exited')
})

// S01: the update handoff script runs elevated on customers' machines, so the
// one place it is exercised for real is the Windows packaging job, after the
// compile that builds the command it is started with.
test('the update install handoff script runs for real in the Windows packaging job', () => {
  const commands = runSteps('windows-package')
  const smoke = 'node e2e/windows-update-handoff-smoke.mjs'
  const index = commands.indexOf(smoke)
  assert.notEqual(index, -1, `${smoke} must run somewhere in CI`)
  assert.ok(index > commands.indexOf('npm run compile'), `${smoke} drives the compiled handoff module`)
  const step = workflow.jobs['windows-package'].steps.find((entry) => entry.run === smoke)
  assert.ok(step['timeout-minutes'] > 0, `${smoke} must carry its own step bound`)
  assert.equal(step['continue-on-error'], undefined, `${smoke} must be able to fail the job`)
})

test('real PowerShell runs once in the packaging job, never in the unit test shards', () => {
  const commands = runSteps('windows-package')
  const packageSteps = workflow.jobs['windows-package'].steps
  const smoke = 'node e2e/windows-powershell-probes-smoke.mjs'
  const index = commands.indexOf(smoke)
  assert.notEqual(index, -1, `${smoke} must run somewhere in CI`)
  assert.ok(index > commands.indexOf('npm run compile'), `${smoke} drives the compiled probe scripts`)
  assert.ok(packageSteps.find((entry) => entry.run === smoke)['timeout-minutes'] > 0, `${smoke} must carry its own step bound`)

  // A cold Windows PowerShell start on a busy runner kept outlasting the unit
  // test budgets (#458, #514, #517, #523 and the probes this smoke took over).
  // Unit tests check the generated script text instead; a test that starts
  // powershell.exe itself belongs in the smoke above.
  const startsPowerShell = /(?:execFileSync|execFile|spawnSync|spawn|runCommand)\(\s*(?:\{\s*executable:\s*)?(?:windowsPowerShellExecutable|resolveWindowsPowerShellExecutable)\(\)/
  const offenders = []
  for (const directory of ['electron', 'src']) {
    for (const entry of fs.readdirSync(path.join(root, directory), { recursive: true })) {
      const relative = path.join(directory, String(entry))
      if (!/\.test\.tsx?$/.test(relative)) continue
      const source = fs.readFileSync(path.join(root, relative), 'utf8')
      // The cold-start budget only ever existed for tests that ran a probe for
      // real through the shipped function, which the pattern above cannot see.
      if (startsPowerShell.test(source) || source.includes('XINGMANG_POWERSHELL_TEST_TIMEOUT_MS')) offenders.push(relative)
    }
  }
  // The script suites run in the same kind of shard, many files at once. The
  // recovery script's logic test ran out its 30 seconds there on #782 and now
  // lives in the smoke above. A script suite that builds the system
  // PowerShell's path and can start a process is the shape it had.
  const buildsPowerShellPath = /'WindowsPowerShell',\s*'v1\.0',\s*'powershell\.exe'|(?:windowsPowerShellExecutable|resolveWindowsPowerShellExecutable)\(\)/
  for (const entry of fs.readdirSync(path.join(root, 'scripts'))) {
    if (!/\.test\.c?js$/.test(entry)) continue
    const source = fs.readFileSync(path.join(root, 'scripts', entry), 'utf8')
    if (source.includes("require('node:child_process')") && buildsPowerShellPath.test(source)) offenders.push(path.join('scripts', entry))
  }
  assert.deepEqual(offenders, [])
})

// T-G5: these two were the last never-wired smokes. The first used to pin CI to
// an expectation the product contradicted at the time — it read the zoom floor
// off window-preferences.ts (then 0.8) while the window that actually receives
// the zoom is driven by platform/renderer-v2.ts (0.7) — and both used to assume
// a desktop big enough that resolveWindowPlacement would not maximize the
// window. The two floors no longer disagree: platform/zoom.ts now delegates to
// calculateUiZoom, which is the product's single formula (floors 0.9 / 0.85 since UI v4.0).
// Both are reconciled, so the gate flips: they must run, after the compile they
// need, each under its own step bound.
test('both native renderer smokes run in CI once the application is compiled', () => {
  const commands = runSteps('windows-package')
  const packageSteps = workflow.jobs['windows-package'].steps
  const compileIndex = commands.indexOf('npm run compile')

  assert.notEqual(compileIndex, -1)
  for (const smoke of [
    'node e2e/renderer-v2-native.mjs',
    'node e2e/renderer-v2-native-close-race.mjs',
  ]) {
    const index = commands.indexOf(smoke)
    assert.notEqual(index, -1, `${smoke} must run somewhere in CI`)
    assert.ok(index > compileIndex, `${smoke} needs the compiled application`)
    const step = packageSteps.find((entry) => entry.run === smoke)

    assert.ok(step['timeout-minutes'] > 0, `${smoke} must carry its own step bound`)
  }
})

test('the Windows job packages and exercises a hardened non-publishing build', () => {
  const commands = runSteps('windows-package')
  const buildCommand = packageJson.scripts['build:win:ci']

  assert.ok(commands.includes('npm run build:win:ci'))
  assert.ok(commands.includes('node scripts/verify-packaged-hardening.cjs release/win-unpacked'))
  assert.ok(commands.includes('node e2e/packaged-hardening-smoke.mjs "release/win-unpacked/星芒AI管理工具.exe"'))
  assert.ok(commands.includes('node e2e/asar-tamper-smoke.mjs release/win-unpacked'))
  // Only the 1.0 package carries the speech recognizer, and only loading it shows it can be loaded.
  assert.ok(commands.includes('node e2e/packaged-speech-engine-smoke.mjs release-1.0/win-unpacked'))
  assert.match(buildCommand, /XINGMANG_LOCAL_BUILD=1/)
  assert.match(buildCommand, /--win/)
  assert.match(buildCommand, /--x64/)
  assert.match(buildCommand, /--dir/)
  assert.match(buildCommand, /--publish never/)
})

test('every Linux architecture is built, installed, launched sandboxed and removed on its own hardware', () => {
  const job = workflow.jobs['linux-package']
  const commands = runSteps('linux-package')
  const indexOf = (pattern) => commands.findIndex((command) => pattern.test(command))

  // A deb cannot be installed on another architecture, and Electron under an
  // emulator says nothing about a real machine, so each one gets a native
  // runner. electron-builder names the arm64 unpacked directory differently.
  assert.equal(job.strategy['fail-fast'], false)
  assert.deepEqual(job.strategy.matrix.include, [
    { arch: 'x64', runner: 'ubuntu-24.04', unpacked: 'linux-unpacked' },
    { arch: 'arm64', runner: 'ubuntu-24.04-arm', unpacked: 'linux-arm64-unpacked' },
  ])
  assert.equal(job['runs-on'], '${{ matrix.runner }}')
  // build:linux:ci packages the runner's own architecture only; anything
  // else would make the matrix verify one deb twice.
  assert.doesNotMatch(packageJson.scripts['build:linux:ci'], /--(x64|arm64)\b/)
  assert.equal(job.env.PACKAGE_ARCH, '${{ matrix.arch }}')
  assert.equal(job.env.UNPACKED_DIRECTORY, 'release/${{ matrix.unpacked }}')

  const order = [
    /^npm ci\b/,
    /^npm run build:linux:ci$/,
    /^node scripts\/verify-packaged-hardening\.cjs "\$UNPACKED_DIRECTORY"$/,
    /^node scripts\/verify-linux-deb\.cjs release --arch "\$PACKAGE_ARCH"$/,
    /apt-get install -y --no-install-recommends xvfb "\$deb"/,
    /apparmor_restrict_unprivileged_userns=1/,
    /^xvfb-run -a node e2e\/linux-deb-smoke\.mjs \/usr\/bin\/xingmang-ai-manager$/,
    /^xvfb-run -a node e2e\/packaged-hardening-smoke\.mjs \/usr\/bin\/xingmang-ai-manager$/,
    /apt-get remove -y xingmang-ai-manager/,
  ].map(indexOf)
  assert.ok(order.every((index) => index !== -1), `linux-package is missing a step: ${JSON.stringify(order)}`)
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'linux-package runs its steps out of order')

  // The launches are what prove an ordinary user gets a sandboxed app. Under
  // sudo Electron only starts with the sandbox off, which proves nothing.
  for (const command of commands.filter((entry) => /node e2e\//.test(entry))) {
    assert.doesNotMatch(command, /\bsudo\b/, command)
  }
  assert.doesNotMatch(JSON.stringify(job), /no-sandbox|disable-setuid-sandbox|ELECTRON_DISABLE_SANDBOX/)

  // Each step that installs, launches or removes names itself if it hangs.
  const bounded = job.steps.filter((step) => /apt-get|xvfb-run|build:linux/.test(String(step.run || '')))
  assert.equal(bounded.length, 5)
  for (const step of bounded) {
    assert.ok(step['timeout-minutes'] > 0, `${step.name || step.run} needs its own bound`)
  }
  assert.ok(job['timeout-minutes'] > Math.max(...bounded.map((step) => step['timeout-minutes'])),
    'linux-package must outlive its longest bounded step')

  const removal = commands[order.at(-1)]
  for (const leftover of ['/opt/xingmang-ai-manager', '/usr/bin/xingmang-ai-manager', '/etc/alternatives/xingmang-ai-manager', '/usr/share/applications/xingmang-ai-manager.desktop', '/etc/apparmor.d/xingmang-ai-manager']) {
    assert.ok(removal.includes(leftover), `removal must check ${leftover}`)
  }
})

test('a branch push with an open pull request triggers exactly one run', () => {
  // `on:` parses to the `true` key because YAML reads a bare `on` as a boolean.
  const triggers = workflow.on ?? workflow[true]

  assert.deepEqual(triggers.push.branches, ['main'])
  assert.ok('pull_request' in triggers, 'pull_request must stay enabled')
  // pull_request already covers every push to a branch under review, so an
  // unfiltered push trigger would double every run's billed minutes.
  assert.deepEqual(Object.keys(triggers).sort(), ['pull_request', 'push'])
})

test('a pull request cancels its superseded run, and main finishes every run it starts', () => {
  // Keyed by ref, so main and each pull request queue apart and a merge never
  // cancels a pull request's run or the other way round.
  assert.equal(workflow.concurrency.group, '${{ github.workflow }}-${{ github.ref }}')
  // main used to cancel too (kept by yoyo on 2026-10-03). Once merges came
  // steadily every run on main was cancelled before it finished: 89 in a row
  // on 2026-10-18 with no verdict. GitHub still cancels an older run that is
  // only waiting when a newer one queues, so main runs once per stretch of
  // merges, on the newest commit, instead of once per merge.
  assert.equal(workflow.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}")
})

test('main paces its matrix with one wait, and pull requests never wait', () => {
  const job = workflow.jobs.changes
  const [wait] = job.steps

  // First in the only job everything else needs. main no longer cancels a
  // started run, so the wait no longer saves a cancelled matrix; it spaces
  // main's matrix out instead, and merges landing during it collapse into the
  // one run waiting behind this one.
  assert.equal(wait.run, 'sleep 600')
  assert.equal(wait.if, "github.event_name == 'push'", 'pull requests must not wait')
  for (const [name, entry] of Object.entries(workflow.jobs)) {
    if (name === 'changes') continue
    assert.ok([].concat(entry.needs).includes('changes'), `${name} must not start before the wait is over`)
  }
  // The wait is spent inside the job's own bound; the rest took seconds.
  assert.ok(job['timeout-minutes'] >= 13, 'the job bound must leave room after the ten-minute wait')
  // It is for merges to main, not a way to pace anything else. A job that
  // calls another workflow has no steps of its own here.
  const sleepers = Object.entries(workflow.jobs)
    .filter(([, entry]) => (entry.steps || []).some((step) => /\bsleep\b/i.test(String(step.run || ''))))
    .map(([name]) => name)
  assert.deepEqual(sleepers, ['changes'])

  // The run that survives a burst stands in for every merge in it, but its
  // push event only names the last one. A documentation-only merge landing
  // last must not mark main green over the code merges it cancelled.
  const { requiresCodeChecksForEvent } = require('./ci-change-scope.cjs')
  assert.equal(requiresCodeChecksForEvent('push', ['docs/guide.md']), true)
  assert.equal(requiresCodeChecksForEvent('pull_request', ['docs/guide.md']), false)
  assert.equal(requiresCodeChecksForEvent('pull_request', ['electron/ipc.ts']), true)
  assert.equal(requiresCodeChecksForEvent('pull_request', null), true)
  const scopeSource = fs.readFileSync(path.join(root, 'scripts', 'ci-change-scope.cjs'), 'utf8')
  assert.match(scopeSource, /const code = requiresCodeChecksForEvent\(process\.env\.GITHUB_EVENT_NAME, files\)/)
})

test('documentation-only changes do not build and package the app', () => {
  const triggers = workflow.on ?? workflow[true]
  for (const event of ['push', 'pull_request']) {
    assert.equal(triggers[event]?.['paths-ignore'], undefined, 'required checks must trigger on documentation PRs')
  }
  for (const job of ['windows-test', 'macos-vitest', 'linux-test', 'linux-vitest', 'linux-renderer-v2-browser', 'audit', 'vendor-canvas-build', 'vendor-orca-build', 'vendor-orca-test']) {
    assert.equal(workflow.jobs[job].needs, 'changes')
    assert.equal(workflow.jobs[job].if, "needs.changes.outputs.code == 'true'")
  }
  for (const job of ['windows-package', 'macos-test', 'linux-package']) {
    assert.deepEqual(workflow.jobs[job].needs, ['changes', 'vendor-orca-build'])
    assert.equal(workflow.jobs[job].if, "needs.changes.outputs.code == 'true'")
  }
  // Their output is never true where code is false, so they skip on every
  // documentation-only change too.
  for (const job of ['macos-release-rehearsal', 'macos-intel']) {
    assert.deepEqual(workflow.jobs[job].needs, ['changes', 'vendor-orca-build'])
    assert.equal(workflow.jobs[job].if, "needs.changes.outputs.macPackaging == 'true'")
  }
})

// secret-scan twice sat in a full-history checkout until the job's own time limit:
// git waits forever on a connection that has gone silent. With a floor on the
// speed it gives up after a minute, and actions/checkout fetches again by itself.
test('every checkout of the whole history gives up on a connection that has gone silent', () => {
  const directory = path.join(root, '.github', 'workflows')
  const checkouts = fs.readdirSync(directory).filter((name) => name.endsWith('.yml')).flatMap((name) => {
    const { jobs } = YAML.parse(fs.readFileSync(path.join(directory, name), 'utf8'))
    return Object.entries(jobs).flatMap(([job, { steps = [], 'timeout-minutes': limit }]) => steps
      .filter((step) => String(step.uses || '').startsWith('actions/checkout@') && step.with?.['fetch-depth'] === 0)
      .map((step) => ({ where: `${name} ${job}`, step, limit })))
  })
  assert.ok(checkouts.some(({ where }) => where === 'quality.yml secret-scan'))
  for (const { where, step, limit } of checkouts) {
    assert.equal(step.env?.GIT_HTTP_LOW_SPEED_LIMIT, '1000', where)
    assert.equal(step.env?.GIT_HTTP_LOW_SPEED_TIME, '60', where)
    // Three silent attempts and the pauses between them have to fit in the job.
    assert.ok(limit >= 5, where)
  }
})

test('the change-scope job also gates the unreleased changelog fragments', () => {
  const job = workflow.jobs.changes
  const checkout = job.steps.find((step) => String(step.uses || '').includes('actions/checkout'))
  const commands = runSteps('changes')

  // Parallel pull requests used to append to the same two "unreleased" sections,
  // and a conflicted pull request has no merge ref, so GitHub never triggered
  // this workflow for it at all. Fragments removed the shared text; this step is
  // what stops the habit from coming back.
  assert.ok(commands.includes('npm run changelog:check'))
  assert.match(packageJson.scripts['changelog:check'], /scripts\/changelog-collect\.cjs --check/)
  assert.match(packageJson.scripts['changelog:collect'], /scripts\/changelog-collect\.cjs/)
  assert.ok(readScriptTestList(TEST_SCRIPTS_LIST, { repoRoot: root }).includes('scripts/changelog-collect.test.cjs'))

  // The guard diffs both unreleased sections against the pull request base, so
  // the base commit has to be reachable...
  assert.equal(checkout.with['fetch-depth'], 0)
  // ...and the job has no documentation-only skip, because that is exactly
  // the shape a bare CHANGELOG.md edit has.
  assert.equal(job.if, undefined, 'the fragment gate must run for every change')
  // No npm ci here: the gate has to keep running on node builtins alone.
  assert.equal(commands.some((command) => command.startsWith('npm ci')), false)
})

test('the fragment directory keeps its instructions after a release collects it', () => {
  // Collecting deletes every *.md fragment; these two are what keep the
  // directory — and the format it documents — in git afterwards.
  for (const file of ['changes/unreleased/README.md', 'changes/unreleased/TEMPLATE.md.example']) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} must exist`)
  }
})

test('the required aggregate fails for incomplete checks and accepts documentation-only changes', () => {
  const vm = require('node:vm')
  const gate = workflow.jobs['quality-gate']
  assert.equal(gate.if, 'always()')
  assert.deepEqual(gate.needs, ['changes', 'test', 'macos-test', 'macos-vitest', 'macos-release-rehearsal', 'macos-intel', 'linux-test', 'linux-vitest', 'linux-renderer-v2-browser', 'linux-package', 'audit', 'cli-config-smoke', 'cli-relay-probe', 'upgrade-smoke', 'uninstall-smoke', 'secret-scan', 'vendor-canvas-build', 'vendor-orca-build', 'vendor-orca-test'])
  const source = gate.steps[0].run.split("node <<'NODE'\n")[1].split('\nNODE')[0]
  const run = (source, jobs) => {
    assert.doesNotThrow(() => JSON.stringify(jobs))
    let failed = false
    try { vm.runInNewContext(source, { process: { env: { JOB_RESULTS: JSON.stringify(jobs) }, exit: () => { throw new Error('failed') } } }) } catch { failed = true }
    return !failed
  }
  const verify = (code, changeResult, results, macPackaging = code === 'true' ? 'true' : 'false', smokes = {}) => {
    const upgradeSmoke = 'upgradeSmoke' in smokes ? smokes.upgradeSmoke : 'false'
    const uninstallSmoke = 'uninstallSmoke' in smokes ? smokes.uninstallSmoke : 'false'
    const jobs = { changes: { outputs: { code, macPackaging, upgradeSmoke, uninstallSmoke }, result: changeResult } }
    for (const name of ['macos-test', 'macos-vitest', 'macos-release-rehearsal', 'macos-intel', 'linux-test', 'linux-vitest', 'linux-renderer-v2-browser', 'linux-package', 'audit', 'cli-config-smoke', 'vendor-canvas-build', 'vendor-orca-build', 'vendor-orca-test']) {
      jobs[name] = { result: results[name] || 'success' }
    }
    jobs.test = { result: results.test || 'success' }
    // The probe has its own trigger, so "skipped" is its normal state on a
    // pull request that leaves the verified-version list alone.
    jobs['cli-relay-probe'] = { result: results['cli-relay-probe'] || 'skipped' }
    // The installer smokes run where they are due and skip everywhere else.
    jobs['upgrade-smoke'] = { result: results['upgrade-smoke'] || (upgradeSmoke === 'true' ? 'success' : 'skipped') }
    jobs['uninstall-smoke'] = { result: results['uninstall-smoke'] || (uninstallSmoke === 'true' ? 'success' : 'skipped') }
    jobs['secret-scan'] = { result: results['secret-scan'] || 'success' }
    return run(source, jobs)
  }
  assert.equal(verify('true', 'success', {}), true)
  assert.equal(verify('true', 'success', { test: 'failure' }), false)
  // A failing shard leaves the fold-in job failed rather than skipped, and a
  // skipped `test` must not read as a pass either — that is the shape a
  // cancelled matrix would otherwise take.
  assert.equal(verify('true', 'success', { test: 'skipped' }), false)
  assert.equal(verify('true', 'success', { audit: 'skipped' }), false)
  assert.equal(verify('false', 'failure', {}), false)
  assert.equal(verify('', 'success', {}), false)
  assert.equal(verify('true', 'success', { 'macos-release-rehearsal': 'failure' }), false)
  // The only job that starts the Intel package on an Intel Mac; a skip would
  // read as "Intel never checked" all over again.
  assert.equal(verify('true', 'success', { 'macos-intel': 'failure' }), false)
  assert.equal(verify('true', 'success', { 'macos-intel': 'skipped' }), false)
  // One red architecture fails the whole matrix job, which is what this sees.
  assert.equal(verify('true', 'success', { 'linux-package': 'failure' }), false)
  assert.equal(verify('true', 'success', { 'linux-package': 'skipped' }), false)
  // The Linux fixture browser suites left linux-test for a job of their own;
  // they still block exactly as they did when linux-test ran them.
  assert.equal(verify('true', 'success', { 'linux-renderer-v2-browser': 'failure' }), false)
  assert.equal(verify('true', 'success', { 'linux-renderer-v2-browser': 'skipped' }), false)
  // So do the vitest halves of linux-test and macos-test. One red or cancelled
  // shard fails the whole matrix job, which is what this sees.
  for (const name of ['linux-vitest', 'macos-vitest']) {
    for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(verify('true', 'success', { [name]: result }), false, `${name} ${result}`)
  }
  // The main-chain smoke runs on every code change: a red one means a pinned CLI
  // no longer reads the config the app writes, and a skip where it was due is
  // the "nobody ran it" shape this job exists to end.
  assert.equal(verify('true', 'success', { 'cli-config-smoke': 'failure' }), false)
  assert.equal(verify('true', 'success', { 'cli-config-smoke': 'skipped' }), false)
  assert.equal(verify('true', 'success', { 'cli-config-smoke': 'cancelled' }), false)
  assert.equal(verify('true', 'success', { 'vendor-canvas-build': 'failure' }), false)
  assert.equal(verify('true', 'success', { 'vendor-canvas-build': 'skipped' }), false)
  assert.equal(verify('true', 'success', { 'vendor-orca-build': 'failure' }), false)
  assert.equal(verify('true', 'success', { 'vendor-orca-build': 'skipped' }), false)
  assert.equal(verify('true', 'success', { 'vendor-orca-test': 'failure' }), false)
  assert.equal(verify('true', 'success', { 'vendor-orca-test': 'skipped' }), false)
  const documentationOnly = Object.fromEntries(
    ['macos-test', 'macos-vitest', 'macos-release-rehearsal', 'macos-intel', 'linux-test', 'linux-vitest', 'linux-renderer-v2-browser', 'linux-package', 'audit', 'cli-config-smoke', 'vendor-canvas-build', 'vendor-orca-build', 'vendor-orca-test'].map(name => [name, 'skipped']),
  )
  assert.equal(verify('false', 'success', documentationOnly), true)
  // G1: a pull request that leaves the packaging inputs alone skips the two
  // packaging-only macOS jobs, and everything else still has to pass.
  const packagingSkipped = { 'macos-release-rehearsal': 'skipped', 'macos-intel': 'skipped' }
  assert.equal(verify('true', 'success', packagingSkipped, 'false'), true)
  assert.equal(verify('true', 'success', { ...packagingSkipped, 'macos-test': 'skipped' }, 'false'), false)
  assert.equal(verify('true', 'success', { ...packagingSkipped, 'linux-package': 'failure' }, 'false'), false)
  assert.equal(verify('true', 'success', { ...packagingSkipped, test: 'failure' }, 'false'), false)
  // Due and skipped is a failure, like every other job here.
  assert.equal(verify('true', 'success', { 'macos-intel': 'skipped' }, 'true'), false)
  assert.equal(verify('true', 'success', { 'macos-release-rehearsal': 'skipped' }, 'true'), false)
  assert.equal(verify('true', 'success', { 'macos-intel': 'cancelled' }, 'true'), false)
  // Not due means they cannot have run; anything else is a mismatch.
  assert.equal(verify('true', 'success', { 'macos-intel': 'skipped' }, 'false'), false)
  assert.equal(verify('true', 'success', { 'macos-release-rehearsal': 'failure', 'macos-intel': 'skipped' }, 'false'), false)
  // A missing output reaches the gate as '', and one that contradicts code is
  // just as unusable.
  assert.equal(verify('true', 'success', {}, ''), false)
  assert.equal(verify('true', 'success', {}, null), false)
  assert.equal(verify('false', 'success', documentationOnly, 'true'), false)
  // The relay probe runs only when the verified-version list moves, so its
  // skip is a pass; a red one is the whole reason it exists and must block.
  assert.equal(verify('true', 'success', { 'cli-relay-probe': 'success' }), true)
  assert.equal(verify('true', 'success', { 'cli-relay-probe': 'failure' }), false)
  assert.equal(verify('true', 'success', { 'cli-relay-probe': 'cancelled' }), false)
  // A key pasted into Markdown leaks as surely as one in code: the secret scan
  // has no documentation-only skip, so only its success passes, whatever the
  // change touched.
  assert.equal(verify('true', 'success', { 'secret-scan': 'failure' }), false)
  assert.equal(verify('true', 'success', { 'secret-scan': 'skipped' }), false)
  assert.equal(verify('true', 'success', { 'secret-scan': 'cancelled' }), false)
  assert.equal(verify('false', 'success', { ...documentationOnly, 'secret-scan': 'failure' }), false)
  assert.equal(verify('false', 'success', { ...documentationOnly, 'secret-scan': 'skipped' }), false)
  // CI-6: the installer smokes used to be workflows the gate could not see,
  // and #1524 merged with the upgrade smoke red. Due, they block like any
  // other job; not due, they report skipped and that passes.
  for (const [output, name] of [['upgradeSmoke', 'upgrade-smoke'], ['uninstallSmoke', 'uninstall-smoke']]) {
    const due = { [output]: 'true' }
    assert.equal(verify('true', 'success', {}, 'true', due), true, name)
    assert.equal(verify('true', 'success', { [name]: 'failure' }, 'true', due), false, name)
    assert.equal(verify('true', 'success', { [name]: 'cancelled' }, 'true', due), false, name)
    // Due and skipped is how a broken call or a cancelled matrix would look.
    assert.equal(verify('true', 'success', { [name]: 'skipped' }, 'true', due), false, name)
    // Not due means it cannot have run.
    assert.equal(verify('true', 'success', { [name]: 'success' }, 'true'), false, name)
    assert.equal(verify('true', 'success', { [name]: 'failure' }, 'true'), false, name)
    // Only a change that runs the code checks can make them due, and a missing
    // output reaches the gate as '', which is as unusable as a wrong one.
    assert.equal(verify('false', 'success', documentationOnly, 'false', due), false, name)
    assert.equal(verify('true', 'success', {}, 'true', { [output]: '' }), false, name)
    assert.equal(verify('true', 'success', {}, 'true', { [output]: null }), false, name)
  }
  assert.equal(verify('true', 'success', {}, 'true', { upgradeSmoke: 'true', uninstallSmoke: 'true' }), true)
  assert.equal(verify('true', 'success', { 'uninstall-smoke': 'failure' }, 'true', { upgradeSmoke: 'true', uninstallSmoke: 'true' }), false)

  // The fold-in job itself: it is what keeps a single `test` check meaning
  // "Windows is green" after the matrix replaced the job that used to be it.
  const fold = workflow.jobs.test
  // Not always(): that also runs on a cancelled run and posts a red `test`
  // against a superseded commit. The aggregate above refuses a skipped `test`,
  // so a cancelled run still cannot read as a pass.
  assert.equal(fold.if, '${{ !cancelled() }}')
  assert.equal(verify('true', 'success', { test: 'skipped' }), false)
  assert.deepEqual(fold.needs, ['changes', 'windows-test', 'windows-package'])
  assert.equal(fold['runs-on'], 'ubuntu-latest')
  const foldSource = fold.steps[0].run.split("node <<'NODE'\n")[1].split('\nNODE')[0]
  const fold_ = (code, results) => run(foldSource, {
    changes: { outputs: { code }, result: 'success' },
    'windows-test': { result: results['windows-test'] || 'success' },
    'windows-package': { result: results['windows-package'] || 'success' },
  })
  assert.equal(fold_('true', {}), true)
  assert.equal(fold_('true', { 'windows-test': 'failure' }), false)
  assert.equal(fold_('true', { 'windows-test': 'cancelled' }), false)
  assert.equal(fold_('true', { 'windows-package': 'skipped' }), false)
  // A documentation-only change skips both Windows jobs, and the fold-in job
  // still has to report success rather than inherit their skip.
  assert.equal(fold_('false', { 'windows-test': 'skipped', 'windows-package': 'skipped' }), true)
  assert.equal(fold_('false', {}), false)
})

test('a red run on main opens an alert issue from the only job that can write issues', () => {
  const alert = workflow.jobs['main-alert']
  assert.deepEqual(alert.needs, ['changes', 'quality-gate'])
  // `!cancelled()` rather than `always()`: a run that never started because a
  // newer merge took its place in the queue, or that someone cancelled by
  // hand, is not main going red and must stay silent. A gate that fails or
  // runs out of its own time still reaches the job, because only the gate
  // job, not the run, was cancelled.
  assert.equal(alert.if, "${{ !cancelled() && github.event_name == 'push' && github.repository == 'xufei5620/xingmang-ai-manager' && github.ref == 'refs/heads/main' }}")
  // A merge never cancels a run main has started, so every one of them gets
  // this far with a verdict. Under the old policy this job never ran once.
  assert.equal(workflow.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}")
  assert.equal(alert['runs-on'], 'ubuntu-latest')
  assert.ok(alert['timeout-minutes'] > 0 && alert['timeout-minutes'] <= 5)
  assert.equal(alert.environment, undefined)
  assert.deepEqual(alert.permissions, { actions: 'read', contents: 'read', issues: 'write' })
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name !== 'main-alert') assert.equal(job.permissions, undefined, `${name} keeps the read-only workflow token`)
  }
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  // The verdict it reports is the required aggregate's, so nothing waits on it.
  for (const job of Object.values(workflow.jobs)) assert.equal([].concat(job.needs || []).includes('main-alert'), false)
  const checkout = alert.steps.find((step) => /actions\/checkout@/.test(step.uses || ''))
  assert.equal(checkout.with['persist-credentials'], false)
  for (const step of alert.steps.filter((entry) => entry.uses)) assert.match(step.uses, /^[^@]+@[a-f0-9]{40}$/)
  assert.deepEqual(runSteps('main-alert'), ['node scripts/quality-main-alert.cjs'])
  const report = alert.steps.find((step) => step.run)
  assert.deepEqual(report.env, { GITHUB_TOKEN: '${{ github.token }}', QUALITY_GATE_RESULT: '${{ needs.quality-gate.result }}' })
  assert.doesNotMatch(JSON.stringify(alert), /secrets\./)
  const { ALERT_JOB } = require('./quality-main-alert.cjs')
  assert.equal(ALERT_JOB, 'main-alert')
  assert.ok(listAllScriptTestSuites(root).all.includes('scripts/quality-main-alert.test.cjs'))
})

test('change classification does not skip code, workflow, or unknown revisions', () => {
  const { requiresCodeChecks, changedFiles } = require('./ci-change-scope.cjs')
  assert.equal(requiresCodeChecks(['README.md', 'docs/guide.md']), false)
  assert.equal(requiresCodeChecks(['README.md', '.github/workflows/quality.yml']), true)
  assert.equal(requiresCodeChecks(['electron/ipc.ts']), true)
  assert.equal(changedFiles({ before: '0'.repeat(40), after: 'a'.repeat(40) }, 'push'), null)
  assert.equal(changedFiles({ before: 'unsafe;command', after: 'a'.repeat(40) }, 'push'), null)
  const values = changedFiles({ pull_request: { base: { sha: 'a'.repeat(40) }, head: { sha: 'b'.repeat(40) } } }, 'pull_request', (_cmd, argv, options) => {
    if (argv[0] === 'merge-base') return `${'c'.repeat(40)}\n`
    assert.equal(argv.at(-1), '--')
    assert.ok((options?.maxBuffer ?? 0) >= 64 * 1024 * 1024)
    return 'docs/guide.md\0src/app.ts\0'
  })
  assert.deepEqual(values, ['docs/guide.md', 'src/app.ts'])
})

test('a pull request counts only its own commits, from where it left the base branch', () => {
  const { changedFiles } = require('./ci-change-scope.cjs')
  const base = 'a'.repeat(40)
  const head = 'b'.repeat(40)
  const fork = 'c'.repeat(40)
  const pullRequest = { pull_request: { base: { sha: base }, head: { sha: head } } }
  const calls = []
  const git = (_cmd, argv) => {
    calls.push(argv)
    return argv[0] === 'merge-base' ? `${fork}\n` : 'docs/RELEASING.md\0'
  }
  // base.sha is main's tip when the event fired. Diffing it against the head
  // directly also counted what main gained after the branch was cut, so a
  // documentation-only pull request behind main ran every job (#926).
  assert.deepEqual(changedFiles(pullRequest, 'pull_request', git), ['docs/RELEASING.md'])
  assert.deepEqual(calls, [['merge-base', base, head], ['diff', '--name-only', '-z', fork, head, '--']])

  calls.length = 0
  changedFiles({ before: base, after: head }, 'push', git)
  assert.deepEqual(calls, [['diff', '--name-only', '-z', base, head, '--']])

  // No merge base (or nothing usable from git) leaves the range unknown, and
  // an unknown range runs everything.
  assert.equal(changedFiles(pullRequest, 'pull_request', () => { throw new Error('fatal: no merge base') }), null)
  assert.equal(changedFiles(pullRequest, 'pull_request', (_cmd, argv) => (argv[0] === 'merge-base' ? '\n' : 'src/app.ts\0')), null)
})

test('the relay probe runs exactly when the verified-version list moves', () => {
  const { touchesCliVersionList } = require('./ci-change-scope.cjs')
  assert.equal(touchesCliVersionList(['electron/cli-verified-versions.ts']), true)
  assert.equal(touchesCliVersionList(['docs/CLI-VERIFIED-VERSIONS.md']), true)
  assert.equal(touchesCliVersionList(['electron/system-service.ts', 'README.md']), false)
  // A near-miss filename must not arm a real request against the production
  // relay, and must not disarm one either.
  assert.equal(touchesCliVersionList(['electron/cli-verified-versions.test.ts']), false)

  const scopeSource = fs.readFileSync(path.join(root, 'scripts', 'ci-change-scope.cjs'), 'utf8')
  assert.match(scopeSource, /cliVersions=\$\{cliVersions\}/, 'the scope script must publish the probe output')
  assert.equal(workflow.jobs.changes.outputs.cliVersions, '${{ steps.scope.outputs.cliVersions }}')

  const probe = workflow.jobs['cli-relay-probe']
  assert.equal(probe.if, "needs.changes.outputs.cliVersions == 'true'")
  assert.deepEqual(probe.needs, 'changes')
  assert.equal(probe['runs-on'], 'ubuntu-latest')
  assert.ok(probe['timeout-minutes'] > 0, 'a job that makes network requests needs a bound')

  const probeStep = probe.steps.find((step) => String(step.run || '').includes('probe-cli-relay.cjs'))
  assert.ok(probeStep, 'the probe job must still run the probe script')
  // The key reaches the CLI through the environment only. An argv-borne
  // credential is world-readable on the runner and lands in the process list.
  // A new-api token belongs to exactly one group, so Claude gets a key of its own.
  assert.deepEqual(Object.keys(probeStep.env), ['XINGMANG_CLI_PATROL_KEY', 'XINGMANG_CLI_PATROL_KEY_CLAUDE'])
  assert.equal(probeStep.env.XINGMANG_CLI_PATROL_KEY, '${{ secrets.XINGMANG_CLI_PATROL_KEY }}')
  assert.equal(probeStep.env.XINGMANG_CLI_PATROL_KEY_CLAUDE, '${{ secrets.XINGMANG_CLI_PATROL_KEY_CLAUDE }}')
  assert.equal(probeStep.run.includes('secrets.'), false, 'the key must never be interpolated into a command line')
  assert.equal(runSteps('cli-relay-probe').some((command) => command.startsWith('npm ci')), true)
})

test('the installer smokes run inside quality on the pull requests that touch their paths, never on their own', () => {
  const { touchesUpgradeSmoke, touchesUninstallSmoke, requiresInstallerSmokeForEvent } = require('./ci-change-scope.cjs')
  for (const file of [
    'electron/updater.ts',
    'electron/auto-update-install.ts',
    'electron/installed-release.ts',
    'electron/update-signature.ts',
    'electron/update-install-prompt.ts',
    'electron/bootstrap/updates.ts',
    'electron/windows-update-handoff.ts',
    'build/update-handoff/verified-install.ps1',
    'electron/app-settings.ts',
    'electron-builder.config.cjs',
    'build/installer.nsh',
    'build/installer-relocation.nsh',
    'scripts/windows-installer-package-entries.cjs',
    'package.json',
    'package-lock.json',
    'scripts/upgrade-smoke.cjs',
    'scripts/upgrade-smoke-support.cjs',
    'scripts/update-manifest-signature.cjs',
    '.github/workflows/upgrade-smoke.yml',
  ]) {
    assert.equal(touchesUpgradeSmoke(['README.md', file]), true, file)
  }
  for (const file of ['electron/ipc.ts', 'electron/bootstrap/update.ts', 'electron/sub/update-x.ts', 'scripts/upgrade-smoke.test.cjs']) {
    assert.equal(touchesUpgradeSmoke(['README.md', file]), false, file)
  }
  for (const file of [
    'build/installer.nsh',
    'build/installer-relocation.nsh',
    'electron-builder.config.cjs',
    'electron/platform/entry.ts',
    'electron/uninstall-cleanup-entry.ts',
    'electron/platform/windows-system-proxy.ts',
    'electron/platform/system-service.ts',
    'electron/login-launch.ts',
    'scripts/windows-acceleration-recovery.ps1',
    'scripts/windows-uninstall-cleanup-smoke.ps1',
    'scripts/windows-uninstall-shortcuts-smoke.ps1',
    'scripts/windows-install-directory-acl-smoke.ps1',
    'scripts/windows-file-association-smoke.ps1',
    'scripts/windows-upgrade-blocked-smoke.ps1',
    'scripts/windows-upgrade-user-files-smoke.ps1',
    'scripts/windows-install-move-smoke.ps1',
    'scripts/windows-installer-package-entries.cjs',
    '.github/workflows/windows-uninstall-smoke.yml',
  ]) {
    assert.equal(touchesUninstallSmoke(['README.md', file]), true, file)
  }
  for (const file of ['electron/ipc.ts', 'electron/platform/entry.test.ts', 'scripts/windows-acceleration-recovery.test.cjs', 'scripts/windows-installer-package-entries.test.cjs']) {
    assert.equal(touchesUninstallSmoke(['README.md', file]), false, file)
  }

  // Pull requests only, as the paths filters were; an unknown range runs them,
  // and a change that skips the code checks cannot.
  assert.equal(requiresInstallerSmokeForEvent('pull_request', ['electron/updater.ts'], touchesUpgradeSmoke), true)
  assert.equal(requiresInstallerSmokeForEvent('pull_request', ['electron/ipc.ts'], touchesUpgradeSmoke), false)
  assert.equal(requiresInstallerSmokeForEvent('pull_request', null, touchesUpgradeSmoke), true)
  assert.equal(requiresInstallerSmokeForEvent('pull_request', ['docs/guide.md'], touchesUpgradeSmoke), false)
  assert.equal(requiresInstallerSmokeForEvent('push', ['electron/updater.ts'], touchesUpgradeSmoke), false)
  assert.equal(requiresInstallerSmokeForEvent('push', null, touchesUninstallSmoke), false)

  const scopeSource = fs.readFileSync(path.join(root, 'scripts', 'ci-change-scope.cjs'), 'utf8')
  assert.match(scopeSource, /upgradeSmoke=\$\{upgradeSmoke\}/)
  assert.match(scopeSource, /uninstallSmoke=\$\{uninstallSmoke\}/)
  assert.equal(workflow.jobs.changes.outputs.upgradeSmoke, '${{ steps.scope.outputs.upgradeSmoke }}')
  assert.equal(workflow.jobs.changes.outputs.uninstallSmoke, '${{ steps.scope.outputs.uninstallSmoke }}')

  const calls = { 'upgrade-smoke': ['upgradeSmoke', 'upgrade-smoke.yml'], 'uninstall-smoke': ['uninstallSmoke', 'windows-uninstall-smoke.yml'] }
  for (const [name, [output, file]] of Object.entries(calls)) {
    const job = workflow.jobs[name]
    assert.equal(job.uses, `./.github/workflows/${file}`, name)
    assert.deepEqual(job.needs, ['changes', 'vendor-orca-build'], name)
    assert.equal(job.if, `needs.changes.outputs.${output} == 'true'`, name)
    assert.deepEqual(job.with, { orca_artifact: 'dist-orca-main' }, name)
    // No secrets: neither smoke reads one, and a call must not hand them over.
    assert.equal(job.secrets, undefined, name)

    const called = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', file), 'utf8'))
    // A pull_request trigger of its own would run it a second time, outside
    // the gate, which is exactly how a red one used to slip through.
    assert.ok(Object.hasOwn(called.on, 'workflow_call'), `${file} must be callable`)
    assert.equal(Object.hasOwn(called.on, 'pull_request'), false, `${file} must not trigger itself on pull requests`)
    assert.equal(Object.hasOwn(called.on, 'push'), false, `${file} must not trigger itself on push`)
    assert.deepEqual(called.permissions, { contents: 'read' }, file)
    // github.workflow is the caller's name inside a called workflow. A group of
    // workflow + ref alone would equal quality's own and cancel the very run
    // that called it.
    const group = String(called.concurrency.group)
    assert.notEqual(group, workflow.concurrency.group, file)
    assert.match(group, /smoke/, file)
    for (const calledJob of Object.values(called.jobs)) assert.equal(calledJob.environment, undefined, file)
  }
})

// S01: since the Windows install goes through the app's own handoff, an old
// release installing this build proves nothing about that handoff; the old
// release still installs the old way. The package under test has to install a
// version above itself, built from the same commit, through its own updater.
test('the upgrade smoke lets the Windows package under test install the next version itself', () => {
  const upgrade = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'upgrade-smoke.yml'), 'utf8'))
  const self = upgrade.jobs['windows-self-upgrade']
  assert.ok(self, 'windows-self-upgrade must exist')
  assert.deepEqual(self.needs, [...upgrade.jobs['windows-upgrade'].needs, 'vendor-orca-build'])
  const baseUpgradeIf = upgrade.jobs['windows-upgrade'].if.replace(/\s*\}\}$/, '')
  assert.equal(
    self.if,
    `${baseUpgradeIf} && (needs.vendor-orca-build.result == 'success' || (needs.vendor-orca-build.result == 'skipped' && (inputs.orca_artifact || '') != '')) }}`,
    'it must run whenever the old-to-new Windows upgrade runs and dist-orca/main is available',
  )
  assert.equal(self['runs-on'], 'windows-latest')
  assert.equal(self.environment, undefined)
  const steps = self.steps
  const download = steps.find((step) => String(step.uses || '').startsWith('actions/download-artifact@'))
  const expected = upgrade.jobs['windows-upgrade'].steps.find((step) => String(step.uses || '').startsWith('actions/download-artifact@'))
  assert.equal(download.with.name, expected.with.name, 'it must test the very package the other legs test')
  assert.equal(download.with.path, 'under-test')
  const downloads = steps.filter((step) => String(step.uses || '').startsWith('actions/download-artifact@'))
  assert.equal(downloads.length, 2)
  assert.equal(downloads[1].with.name, "${{ inputs.orca_artifact || 'dist-orca-main' }}")
  assert.equal(downloads[1].with.path, 'dist-orca/main')
  const commands = steps.map((step) => step.run).filter((command) => typeof command === 'string')
  const stamp = commands.findIndex((command) => command.includes('npm pkg set "version=$version"'))
  const compile = commands.indexOf('npm run compile')
  const build = commands.findIndex((command) => command.includes('electron-builder/cli.js') && command.includes('--publish never'))
  const run = commands.findIndex((command) => command.includes('scripts/upgrade-smoke.cjs --old-installer'))
  assert.ok(stamp >= 0 && stamp < compile && compile < build && build < run, 'stamp, compile, build, then upgrade')
  // The handoff with the build's own copy of the script runs by itself first, so a
  // red upgrade shows whether it stopped at the handoff.
  const handoff = commands.indexOf('node e2e/windows-update-handoff-smoke.mjs --packaged release/win-unpacked/resources')
  assert.ok(handoff > build && handoff < run, 'the packaged handoff runs once the package exists, before the upgrade')
  const handoffStep = steps.find((step) => step.run === commands[handoff])
  assert.ok(handoffStep['timeout-minutes'] > 0, 'the packaged handoff check must carry its own step bound')
  assert.equal(handoffStep['continue-on-error'], undefined, 'the packaged handoff check must be able to fail the job')
  assert.match(commands[stamp], /under-test\/latest\.yml/)
  assert.match(commands[stamp], /test-version --package "\$current" --released "\$from"/)
  assert.match(commands[run], /--old-version \$env:FROM_VERSION --new-release release\b/)
  const buildStep = steps.find((step) => step.run === commands[build])
  assert.equal(buildStep.env.XINGMANG_UNSIGNED_RELEASE, '1')
  assert.equal(buildStep.env.CSC_IDENTITY_AUTO_DISCOVERY, 'false')
})

test('the main-chain smoke runs the pinned CLIs on every code change, without secrets', () => {
  const smoke = workflow.jobs['cli-config-smoke']
  assert.equal(smoke.if, "needs.changes.outputs.code == 'true'")
  assert.deepEqual(smoke.needs, 'changes')
  assert.equal(smoke['runs-on'], 'ubuntu-latest')
  assert.ok(smoke['timeout-minutes'] > 0, 'a job that installs from npm needs a bound')
  const step = smoke.steps.find((candidate) => String(candidate.run || '').includes('scripts/cli-config-smoke.cjs'))
  assert.ok(step, 'the job must run the smoke script')
  // The whole point is that it needs no key: a secret here would make it skip
  // on forks and tempt someone into pointing it at production.
  assert.equal(JSON.stringify(smoke).includes('secrets.'), false)
  assert.deepEqual(Object.keys(step.env), ['COMPARE_WITH'])
  assert.match(step.run, /--compare-with "\$COMPARE_WITH"/)
  // The comparison reads the base commit's pinned versions with git show.
  assert.equal(smoke.steps[0].with['fetch-depth'], 0)
  assert.equal(runSteps('cli-config-smoke').some((command) => command.startsWith('npm ci')), true)
})

test('the packaging-only macOS jobs run when a pull request moves a packaging input, and on every push to main', () => {
  const { touchesMacPackaging, requiresMacPackagingChecksForEvent } = require('./ci-change-scope.cjs')
  for (const file of [
    'package.json',
    'package-lock.json',
    'electron-builder.config.cjs',
    'build/entitlements.mac.plist',
    'build/entitlements.mac.adhoc.inherit.plist',
    'native/macos-system-proxy.swift',
    'bundled-acceleration/profile.yaml',
    'scripts/run-macos-free-build.cjs',
    'scripts/macos-release-keychain-rehearsal.sh',
    'scripts/stage-acceleration-bundle.cjs',
    'e2e/macos-launch-smoke.mjs',
    'electron/safe-local-data.ts',
    '.github/workflows/quality.yml',
    '.github/workflows/publish-release.yml',
    'scripts/ci-change-scope.cjs',
  ]) {
    assert.equal(touchesMacPackaging(['README.md', file]), true, file)
  }
  for (const file of [
    'electron/ipc.ts',
    'src/renderer-v2/ui/brand.tsx',
    'build/installer.nsh',
    'build/linux/after-install.tpl',
    // Claude Desktop's Mac download source, not this app's packaging.
    'scripts/claude-mac-update-source.cjs',
    '.github/workflows/package-for-testing.yml',
    // Near misses.
    'electron/safe-local-data.test.ts',
    'e2e/macos-launch-smoke.test.mjs',
  ]) {
    assert.equal(touchesMacPackaging(['README.md', file]), false, file)
  }

  assert.equal(requiresMacPackagingChecksForEvent('pull_request', ['electron/ipc.ts']), false)
  assert.equal(requiresMacPackagingChecksForEvent('pull_request', ['electron/ipc.ts', 'package.json']), true)
  // Never where the code checks themselves are skipped.
  assert.equal(requiresMacPackagingChecksForEvent('pull_request', ['docs/guide.md']), false)
  // main stands in for every merge since its last finished run, so it runs
  // them whatever the last merge touched; an unknown range runs everything.
  assert.equal(requiresMacPackagingChecksForEvent('push', ['docs/guide.md']), true)
  assert.equal(requiresMacPackagingChecksForEvent('push', ['electron/ipc.ts']), true)
  assert.equal(requiresMacPackagingChecksForEvent('pull_request', null), true)

  const scopeSource = fs.readFileSync(path.join(root, 'scripts', 'ci-change-scope.cjs'), 'utf8')
  assert.match(scopeSource, /macPackaging=\$\{macPackaging\}/, 'the scope script must publish the packaging output')
  assert.match(scopeSource, /const macPackaging = requiresMacPackagingChecksForEvent\(process\.env\.GITHUB_EVENT_NAME, files\)/)
  assert.equal(workflow.jobs.changes.outputs.macPackaging, '${{ steps.scope.outputs.macPackaging }}')
})

// The packaging input list is only as good as its coverage of what those two
// jobs actually run. This follows their commands to the scripts they start and
// every local file those load, and requires each one to be on the list, so a
// new import cannot quietly fall outside it.
test('the packaging input list covers every local file the packaging-only macOS jobs load', () => {
  const { touchesMacPackaging } = require('./ci-change-scope.cjs')
  const entries = new Set()
  function addCommand(command) {
    for (const match of command.matchAll(/\bnpm run ([\w:-]+)/g)) {
      // macos-test runs the same compile on every pull request that touches
      // code (test:mac:dev-origin), so it is not something these two add.
      if (match[1] === 'compile') continue
      addCommand(packageJson.scripts[match[1]])
    }
    for (const match of command.matchAll(/\b(?:node|bash) ((?:scripts|e2e)\/[\w.-]+)/g)) entries.add(match[1])
  }
  for (const job of ['macos-intel', 'macos-release-rehearsal']) {
    for (const command of runSteps(job)) addCommand(command)
  }
  // electron-builder reads its configuration, and the configuration names two
  // scripts by path rather than by require.
  entries.add('electron-builder.config.cjs')
  const builderConfig = fs.readFileSync(path.join(root, 'electron-builder.config.cjs'), 'utf8')
  for (const script of ['scripts/build-macos-system-proxy.cjs', 'scripts/macos-ephemeral-signing.cjs']) {
    assert.ok(builderConfig.includes(script), script)
    entries.add(script)
  }
  for (const entry of ['scripts/run-macos-free-build.cjs', 'e2e/macos-launch-smoke.mjs', 'scripts/prepare-acceleration-bundle.cjs', 'scripts/macos-release-keychain-rehearsal.sh']) {
    assert.ok(entries.has(entry), `${entry} must still be reached from the job commands`)
  }

  function resolveLocal(from, specifier) {
    let target = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier))
    // The staging tool loads compiled main-process modules.
    const compiled = /^dist-electron\/(.+)\.js$/.exec(target)
    if (compiled) target = `electron/${compiled[1]}.ts`
    const candidate = [target, `${target}.ts`, `${target}.cjs`, `${target}.js`, `${target}.mjs`, `${target}/index.ts`]
      .find((file) => fs.existsSync(path.join(root, file)) && fs.statSync(path.join(root, file)).isFile())
    assert.ok(candidate, `${from} loads ${specifier}, which does not resolve`)
    return candidate
  }
  const reached = new Set()
  const queue = [...entries]
  while (queue.length > 0) {
    const file = queue.shift()
    if (reached.has(file)) continue
    reached.add(file)
    const source = fs.readFileSync(path.join(root, file), 'utf8')
    if (file.endsWith('.sh')) {
      // A shell script runs from the repository root, so its paths already are.
      for (const match of source.matchAll(/\bnode ((?:scripts|e2e)\/[\w.-]+)/g)) queue.push(match[1])
      continue
    }
    const specifiers = [
      ...source.matchAll(/\brequire\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g),
      ...source.matchAll(/\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g),
      // Type-only imports vanish at compile time and load nothing.
      ...source.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^'";]*?\sfrom\s+['"](\.{1,2}\/[^'"]+)['"]/gm),
      ...source.matchAll(/^\s*import\s+['"](\.{1,2}\/[^'"]+)['"]/gm),
    ].map((match) => match[1])
    for (const specifier of specifiers) queue.push(resolveLocal(file, specifier))
  }
  // Sanity: the walk reached the main-process modules behind the staging tool.
  assert.ok(reached.has('electron/safe-local-data.ts'))
  assert.ok(reached.has('electron/relocated-folders.ts'))
  const uncovered = [...reached].filter((file) => !touchesMacPackaging([file])).sort()
  assert.deepEqual(uncovered, [], 'add these to macPackagingFiles in scripts/ci-change-scope.cjs')
})

test('every change, documentation included, is scanned for leaked keys before it can merge', () => {
  const job = workflow.jobs['secret-scan']
  assert.equal(job.needs, 'changes')
  // Unlike the build jobs it has no documentation-only skip: a key pasted into
  // Markdown is as public as one in code once the branch is pushed.
  assert.equal(job.if, undefined)
  assert.equal(job['runs-on'], 'ubuntu-latest')
  assert.ok(job['timeout-minutes'] > 0, 'a job that pulls an image and calls out to verify keys needs a bound')
  const checkout = job.steps.find((step) => String(step.uses || '').includes('actions/checkout'))
  // TruffleHog walks the change's own commits, so they and the base have to be
  // in the checkout, not only the merge result.
  assert.equal(checkout.with['fetch-depth'], 0)
  assert.equal(checkout.with['persist-credentials'], false)
  assert.deepEqual(runSteps('secret-scan'), ['node scripts/scan-new-commits-for-secrets.cjs'])
  // No secret goes in, so the job runs the same on a fork's pull request. (The
  // pattern wants the expression syntax: the script's own name ends in
  // "secrets.cjs".)
  assert.equal(/\$\{\{[^}]*secrets\./.test(JSON.stringify(job)), false)
  assert.ok(readScriptTestList(TEST_SCRIPTS_LIST, { repoRoot: root }).includes('scripts/scan-new-commits-for-secrets.test.cjs'))
})

test('packaged Markdown and validation data always require code checks', () => {
  const { requiresCodeChecks } = require('./ci-change-scope.cjs')
  for (const file of [
    'docs/canvas-third-party.json',
    'docs/CANVAS-THIRD-PARTY.md',
    'docs/RELIABILITY-CHECKLIST.md',
    'docs/CI-RERUN-LEDGER.md',
    'bundled-skills/xingmang-ai/SKILL.md',
    'bundled-skills/xingmang-ai/references.md',
    'assets/brand/v3/README.md',
    'release-notes.md',
    '.gitattributes',
    '.editorconfig',
  ]) {
    assert.equal(requiresCodeChecks(['README.md', file]), true, file)
  }
})

test('documentation skips are limited to known documentation locations', () => {
  const { requiresCodeChecks } = require('./ci-change-scope.cjs')
  assert.equal(requiresCodeChecks(['README.md', 'CHANGELOG.md', 'docs/guide.md', 'docs/plans/reliability.md']), false)
  assert.equal(requiresCodeChecks(['new-runtime/resources.md']), true)
  assert.equal(requiresCodeChecks(['docs/new-script.cjs']), true)
})

test('the macOS packaging gate runs on every pull request, not only after a merge', () => {
  const macBuild = workflow.jobs['macos-test'].steps
    .find((step) => String(step.run || '').includes('run-macos-free-build.cjs'))

  assert.ok(macBuild, 'the macOS free-distribution build must still exist')
  // P-20: it used to be `github.event_name == 'push'` to save macOS minutes.
  // Actions bills nothing on a public repository, and the saving bought a gate
  // that could only report a broken macOS package after it was already on main.
  assert.equal(macBuild.if, undefined, 'the macOS packaging gate must not be conditional')
  assert.ok(macBuild['timeout-minutes'] > 0, 'the macOS packaging gate needs its own step bound')

  const commands = runSteps('macos-test')
  for (const guarded of ['npm run typecheck', macosNodeStep, 'npm run test:mac:dev-origin']) {
    const step = workflow.jobs['macos-test'].steps.find((entry) => entry.run === guarded)
    assert.ok(step, `${guarded} must still run`)
    assert.equal(step.if, undefined, `${guarded} must stay unconditional`)
  }
  assert.ok(commands.includes('npm run test:mac:free-signing'))
  assert.equal(workflow.jobs['macos-vitest'].if, "needs.changes.outputs.code == 'true'")
})

test('quality checks cannot publish a release', () => {
  assert.equal(workflow.permissions.contents, 'read')

  const serialized = JSON.stringify(workflow.jobs)
  assert.doesNotMatch(serialized, /gh release|create-release|dist:mac:free|release:build/i)
})

// T-G5: the last two entries were written, documented and never wired; they
// join this list the moment they run in CI, because an unbounded wait inside a
// Playwright Electron smoke is what #131 and #133 cost a whole job.
const playwrightElectronSmokes = [
  'e2e/electron-ci-smoke.mjs',
  'e2e/window-close-smoke.mjs',
  'e2e/ui-tray-switch-smoke.mjs',
  'e2e/realm-account-smoke.mjs',
  'e2e/renderer-v2-native.mjs',
  'e2e/renderer-v2-native-close-race.mjs',
  // D-PR3 (#1393): the canvas kernel driven inside the real desktop host.
  'e2e/canvas-kernel-smoke.mjs',
]

test('a Playwright Electron smoke can never consume a whole job again', () => {
  // #131 and #133: a wedged Electron made the close smoke run for ten minutes
  // and print nothing, cancelling the Windows job at its cap; #139 died in the
  // startup smoke. Three bounds now stack — the script's own budget, the step
  // timeout, then the job timeout — and each must stay strictly inside the next
  // so the innermost one, the only one that prints a diagnosis, is what fires.
  for (const smoke of playwrightElectronSmokes) {
    const budget = fs.readFileSync(path.join(root, smoke), 'utf8')
      .match(/XINGMANG_SMOKE_TOTAL_TIMEOUT_MS \?\? (\d[\d_]*)\)/)

    assert.ok(budget, `${smoke} must budget its whole run`)
    const budgetMs = Number(budget[1].replaceAll('_', ''))
    const jobs = Object.entries(workflow.jobs)
      .filter(([, job]) => (job.steps || []).some((entry) => String(entry.run || '').includes(smoke)))

    assert.ok(jobs.length > 0, `${smoke} must still run in CI`)
    for (const [jobName, job] of jobs) {
      const step = job.steps.find((entry) => String(entry.run || '').includes(smoke))

      assert.equal(typeof step['timeout-minutes'], 'number', `${jobName} must bound ${smoke}`)
      assert.ok(step['timeout-minutes'] * 60_000 > budgetMs,
        `${jobName} must let ${smoke} report its own timeout before the runner cancels the step`)
      assert.ok(job['timeout-minutes'] > step['timeout-minutes'], `${jobName} must outlive its ${smoke} step`)
    }
  }

  // The Windows work is spread over the shards and the packaging job now, and
  // the longest of them is well under ten minutes. The caps below are a
  // backstop for a wedged runner rather than a bound the work approaches, but
  // each still has to outlive the longest step timeout inside it.
  for (const name of ['windows-test', 'windows-package']) {
    const job = workflow.jobs[name]
    // A shard's step timeout is written as ${{ matrix.timeout }}, so resolve it
    // against the matrix rather than reading it as the literal zero it parses
    // to — otherwise this check would quietly stop checking anything.
    const stepTimeouts = job.steps.flatMap((step) => {
      const declared = step['timeout-minutes']
      if (typeof declared === 'number') return [declared]
      if (String(declared || '').includes('matrix.timeout')) {
        return (job.strategy?.matrix?.include || []).map((entry) => entry.timeout)
      }
      return []
    })

    assert.equal(job['runs-on'], 'windows-latest')
    assert.ok(stepTimeouts.every((value) => typeof value === 'number' && value > 0),
      `${name} must resolve every step timeout to a number`)
    assert.ok(job['timeout-minutes'] > Math.max(0, ...stepTimeouts),
      `${name} must outlive its longest bounded step`)
  }

  // Every shard bounds its own command. test:v2 stalled for 42 minutes on #172
  // and was cancelled by the job cap, which reports nothing about which suite
  // hung; a step timeout names the shard and leaves the siblings alone.
  const shardStep = workflow.jobs['windows-test'].steps[shardStepIndex()]
  assert.match(String(shardStep['timeout-minutes']), /matrix\.timeout/, 'each shard must bound its own command')
  for (const entry of workflow.jobs['windows-test'].strategy.matrix.include) {
    assert.equal(typeof entry.timeout, 'number', `${entry.shard} must declare a step timeout`)
    assert.ok(entry.timeout >= 10, `${entry.shard} must leave a slow Windows runner room to finish`)
  }

  // fail-fast would cancel the sibling shards on the first failure, turning a
  // run that could report every problem at once back into one push per bug.
  assert.equal(workflow.jobs['windows-test'].strategy['fail-fast'], false)
})

test('no wait in a Playwright Electron smoke is left unbounded', () => {
  for (const smoke of playwrightElectronSmokes) {
    const source = fs.readFileSync(path.join(root, smoke), 'utf8')

    // page.evaluate, ElectronApplication.evaluate and ElectronApplication
    // .close() have no default timeout of their own. Awaiting one of them
    // directly is how a failing assertion ended up hidden behind a ten minute
    // hang instead of being printed.
    // The two assertions below name the handle, so a smoke that calls its
    // ElectronApplication something else would slip past them unbounded — which
    // is exactly what e2e/renderer-v2-native.mjs did until quality run
    // 35542609628 lost an iteration to a collected inspector promise.
    assert.match(source, /\bapplication = await\b/, `${smoke} must call its ElectronApplication handle "application"`)
    assert.doesNotMatch(source, /await page\.evaluate\(/, smoke)
    assert.doesNotMatch(source, /await application\.evaluate\(/, smoke)
    assert.doesNotMatch(source, /await application\.close\(\)/, smoke)
    assert.match(source, /createSmokeRuntime\(/, `${smoke} must use the shared smoke runtime`)
  }

  assert.match(fs.readFileSync(path.join(root, 'e2e', 'smoke-runtime.mjs'), 'utf8'), /export function killProcessTree\(/)
})

const fixtureReadinessModule = 'e2e/fixture-readiness.mjs'
// Every suite whose fixture mount used to borrow Playwright's 30s action
// default, and whose first open therefore reported a cold start as an
// assertion failure.
const fixtureReadinessConsumers = [
  'e2e/primary-views-interactions.test.mjs',
  'e2e/start-guide-interactions.test.mjs',
  'e2e/account-switcher-interactions.test.mjs',
  'e2e/maintenance-pages-interactions.test.mjs',
  'e2e/shell-navigation-interactions.test.mjs',
  'e2e/ui-interactions.test.mjs',
  'src/renderer-v2/testing/app-check.mjs',
  'src/renderer-v2/features/auth/browser-check.mjs',
  'src/renderer-v2/features/tools/account-bound-launch.browser-check.mjs',
  'e2e/v2-business.test.mjs',
  'e2e/app-v3-interactions.test.mjs',
  'scripts/audit/renderer-v2-gap-audit.mjs',
  'e2e/account-commerce-interactions.test.mjs',
  'e2e/maintenance-layout.test.mjs',
  'e2e/panels-overlays.test.mjs',
  // D-12: the dual-site account smoke waits on the same cold Electron start
  // the Windows runner takes ~16s over, three times per run.
  'e2e/realm-account-smoke.mjs',
  // The same cold start, then a canvas window that is itself opened cold three
  // times over.
  'e2e/canvas-kernel-smoke.mjs',
  // The chat fixture was left off this list when #164 built it, because nothing
  // checked the list against the suites that exist. Its open() waited on the
  // element under test with the 30s default, so a cold Windows start was
  // reported as "chat-composer-input" never becoming visible, 30.1s in, while
  // the same case finished in 12.6s on Linux.
  'src/renderer-v2/features/chat/browser-check.mjs',
  // Found by the scan below rather than by anyone reading the list, and
  // budgeted once the scan made them visible. All four waited on an element of
  // the page under test - the acceleration nav, the announcement button, the
  // parser import, the gallery heading - so a cold open was reported as that
  // element being missing.
  'src/renderer-v2/features/acceleration/browser-check.mjs',
  'src/renderer-v2/features/shell/announcement-persistence.browser-check.mjs',
  'src/renderer-v2/features/shell/newapi-announcements.browser-check.mjs',
  'src/renderer-v2/ui/browser-check.mjs',
  'src/renderer-v2/styles/contrast.browser-check.mjs',
  'src/renderer-v2/features/shell/keyboard.browser-check.mjs',
  'src/renderer-v2/features/video-studio/browser-check.mjs',
  // Opens its pages through the harness rather than browser.newPage(), so the
  // scan below never saw it; it clicked straight after page.goto on a 7s action
  // default. Found by the Windows-shard check further down.
  'e2e/v2-local-avatar.test.mjs',
  // Opens a data: page through the shared retry so the stall it stages is the
  // only thing that can fail it.
  'e2e/click-stall.test.mjs',
]

// A hand-kept list only covers what someone remembered to add. These are the
// suites that open a page of their own and still borrow Playwright's default
// for the mount: naming them here is what lets the scan below insist that every
// other suite is budgeted, so the next one added lands in neither list and
// fails rather than waiting for a Windows runner to report it as a broken
// feature.
const fixtureReadinessUnbudgeted = [
  // Empty since the last entry, e2e/canvas-group-refresh.mjs, was retired with
  // the canvas it drove (#1393). An entry here is a debt, not a place to park a
  // new suite.
]

// The roots whose .mjs suites run under `npm test` / `npm run test:v2`, which is
// where a cold mount can take a job down.
const fixtureReadinessScanRoots = ['e2e', 'src/renderer-v2']

function browserSuitesUnder(directory) {
  const found = []
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const relative = `${directory}/${entry.name}`
    if (entry.isDirectory()) {
      found.push(...browserSuitesUnder(relative))
      continue
    }
    if (!entry.name.endsWith('.mjs')) continue
    // The budget module itself only mentions newPage() in the comment that
    // explains why the budget exists.
    if (relative === fixtureReadinessModule) continue
    const source = fs.readFileSync(path.join(root, relative), 'utf8')
    // openFixturePage counts as navigating: a suite that hands its navigation
    // to the shared retry has no page.goto of its own left to match on, and
    // dropping out of this scan is exactly how a budgeted suite would slip
    // back out of the gate that guards it.
    if (/browser\.newPage\(/.test(source) && /\.goto\(|openFixturePage\(/.test(source)) found.push(relative)
  }
  return found
}

// Playwright's action default. A mount wait exists because it has to outlast
// this; anything shorter is an assertion that something happens quickly, which
// is the opposite thing and stays as written.
const playwrightActionDefaultMs = 30_000

// Expressed once so the gate and its own test measure the same thing.
function fixtureMountBudgetProblems(consumer, source) {
  const problems = []
  // Either the budget itself, the shared wait that spends it, or the shared
  // open that spends it as several navigations.
  if (!/fixtureReadyTimeoutMs|waitForFixtureMount|fixtureMountSliceMs|openFixturePage/.test(source)) {
    problems.push(`${consumer} must bound its fixture mount with the shared budget`)
  }
  if (!/from '[./]*(?:e2e\/)?fixture-readiness\.mjs'/.test(source)) {
    problems.push(`${consumer} must import the shared budget rather than restate it`)
  }
  for (const restated of source.matchAll(/timeout:\s*(\d[\d_]*)/g)) {
    if (Number(restated[1].replaceAll('_', '')) < playwrightActionDefaultMs) continue
    problems.push(`${consumer} must not restate a mount wait of its own (${restated[0]})`)
  }
  return problems
}

test('a cold fixture open cannot be reported as a failed assertion again', () => {
  const budget = fs.readFileSync(path.join(root, fixtureReadinessModule), 'utf8')
    .match(/XINGMANG_FIXTURE_READY_TIMEOUT_MS \?\? (\d[\d_]*)\)/)

  assert.ok(budget, `${fixtureReadinessModule} must declare the shared mount budget`)
  const budgetMs = Number(budget[1].replaceAll('_', ''))
  // Wider than the 30s default the cold opens in quality runs #264 and #284
  // blew through, and still small enough that a fixture which never mounts
  // fails long before the Windows job runs out of time.
  assert.ok(budgetMs > 30_000, 'the mount budget must exceed the Playwright default it replaces')
  assert.ok(budgetMs <= 300_000, 'the mount budget must stay well inside the Windows job timeout')

  for (const consumer of fixtureReadinessConsumers) {
    const source = fs.readFileSync(path.join(root, consumer), 'utf8')

    assert.deepEqual(fixtureMountBudgetProblems(consumer, source), [])
  }

  // page.goto resolves on `load`, which happens before the fixture module has
  // installed its globals and can be followed by a Vite dependency reload.
  const appCheck = fs.readFileSync(path.join(root, 'src/renderer-v2/testing/app-check.mjs'), 'utf8')
  assert.match(appCheck, /openFixturePage\(page, `\$\{origin\}\/src\/renderer-v2\/testing\/app\.html/,
    'every app-check page must open through the shared fixture navigation')
  assert.match(appCheck, /waitForFixtureReady\(page, timeout\)/, 'every app-check page must wait for the fixture to install')
  assert.doesNotMatch(appCheck, /await page\.goto\(`\$\{origin\}\/src\/renderer-v2\/testing\/app\.html\?\$\{query\}/,
    'app-check must not navigate its fixture without the retry that owns the budget')
})

// The Windows browser shard failed 14 of its 141 completed quality runs between
// 2026-09-19 and 2026-09-21, and every one of those was a single page that died
// on its own: a mount wait that spent the whole 90s, a locator that spent 30s on
// an empty document, or net::ERR_NO_BUFFER_SPACE thrown 69ms into page.goto.
// Ten green runs of the same shard hold no test slower than 22.4s, so the budget
// was never the problem — a lost navigation was. The budget therefore has to
// stay where it is and be spent as more than one navigation.
test('a lost fixture navigation is retried inside the budget rather than waited out', async () => {
  const readiness = await import(require('node:url').pathToFileURL(path.join(root, fixtureReadinessModule)).href)

  assert.ok(readiness.fixtureMountAttempts >= 2, 'one navigation that dies must not end the run')
  const slice = readiness.fixtureMountSliceMs()
  assert.ok(slice * readiness.fixtureMountAttempts <= readiness.fixtureReadyTimeoutMs,
    'the navigations together must not widen the budget they spend from')
  // Comfortably above the 22.4s ceiling the ten green runs measured, so a
  // fixture that is merely slow still mounts on its first navigation.
  assert.ok(slice > 22_400, 'a single navigation must still outlast the slowest observed green mount')

  // This used to be a hand-kept list of five suites, and the auth fixture was not
  // on it: #806's Windows shard (quality run 37146053083) lost its one navigation
  // to net::ERR_NO_BUFFER_SPACE, the second time that open had died there, and
  // five more suites Windows runs were still on a single navigation. Every suite
  // a Windows job runs that opens a browser page is now held to it.
  const pageSuites = windowsSuites().filter((suite) => /\.newPage\(/.test(fs.readFileSync(path.join(root, suite), 'utf8')))
  for (const expected of ['src/renderer-v2/testing/app-check.mjs', 'src/renderer-v2/features/auth/browser-check.mjs',
    'e2e/v2-business.test.mjs', 'e2e/account-commerce-interactions.test.mjs',
    'e2e/maintenance-pages-interactions.test.mjs']) {
    assert.ok(pageSuites.includes(expected), `the Windows suite scan must still reach ${expected}`)
  }
  for (const suite of pageSuites) {
    const source = fs.readFileSync(path.join(root, suite), 'utf8')
    assert.match(source, /openFixturePage\(/, `${suite} runs on Windows and must open its fixture through the shared retry`)
  }

  // Structure is not enough: retrying is only free while every attempt shares
  // one deadline. An attempt budget multiplied by an attempt count is how a
  // 90s wait quietly becomes a 180s one.
  let navigations = 0
  const started = Date.now()
  const fixtureIsDead = () => { throw new Error('lost') }
  await assert.rejects(
    readiness.openFixturePage({ goto: async () => { navigations += 1 } }, 'about:blank', fixtureIsDead,
      { label: 'probe', timeout: 600 }),
    /probe did not finish installing within 600ms after 3 navigations/)

  assert.equal(navigations, readiness.fixtureMountAttempts, 'every attempt must be a fresh navigation')
  assert.ok(Date.now() - started < 600, 'the attempts must share one deadline rather than each taking the whole budget')
})

// Quality run 36034905213 lost all three navigations within 204ms of a 90s
// budget: page.goto threw net::ERR_NO_BUFFER_SPACE after 13ms, the retry was
// cut off by the chrome-error page, and the third went the same way. Retrying
// only helps once the machine has had a moment, so a navigation that loses fast
// must sit out the rest of its own slice before the next one starts.
test('a navigation that loses in milliseconds waits out its slice before the next one', async () => {
  const readiness = await import(require('node:url').pathToFileURL(path.join(root, fixtureReadinessModule)).href)

  const timeout = 600
  const slice = readiness.fixtureMountSliceMs(timeout, 3)
  const starts = []
  const started = Date.now()
  const mounted = await readiness.openFixturePage({
    goto: async () => {
      starts.push(Date.now() - started)
      if (starts.length < 3) throw new Error('page.goto: net::ERR_NO_BUFFER_SPACE')
    },
  }, 'about:blank', async () => {}, { label: 'probe', timeout, attempts: 3 })

  assert.ok(mounted, 'the third navigation reaches a mounted page')
  assert.equal(starts.length, 3)
  // Scheduling may fire a timer a millisecond early, never a slice early.
  assert.ok(starts[1] >= slice - 5, `the second navigation started ${starts[1]}ms in, before the first slice (${slice}ms) was over`)
  assert.ok(starts[2] >= 2 * slice - 5, `the third navigation started ${starts[2]}ms in, before the second slice was over`)
  assert.ok(Date.now() - started < timeout, 'sitting out a slice spends the same budget, never a wider one')
})

// The list above was right about every suite on it and blind to every suite
// that was not: nothing tied it to the suites that actually exist, so the chat
// fixture under src/renderer-v2/ was never noticed. Discovering the suites
// instead of trusting the list is what makes the next omission fail here.
test('every browser suite is accounted for by the fixture mount gate', () => {
  const discovered = fixtureReadinessScanRoots.flatMap((directory) => browserSuitesUnder(directory)).sort()
  const accounted = new Set([...fixtureReadinessConsumers, ...fixtureReadinessUnbudgeted])

  assert.ok(discovered.includes('src/renderer-v2/features/chat/browser-check.mjs'),
    'the scan must reach the renderer tree the chat fixture lives in, not only e2e/')

  for (const suite of discovered) {
    assert.ok(accounted.has(suite),
      `${suite} opens pages of its own: budget its mount and list it, or record it as unbudgeted`)
  }
  // A suite that has since been budgeted or deleted must leave the debt list
  // rather than sit there granting an exemption nobody needs.
  for (const suite of fixtureReadinessUnbudgeted) {
    assert.ok(discovered.includes(suite), `${suite} no longer opens pages: drop it from the unbudgeted list`)
    const source = fs.readFileSync(path.join(root, suite), 'utf8')
    assert.doesNotMatch(source, /fixtureReadyTimeoutMs|waitForFixtureMount/, `${suite} now takes the shared budget: move it to the consumers`)
  }
})

// The gate is only worth the scan if it rejects the two ways a covered suite
// can end up back on a wait of its own.
test('the fixture mount gate rejects a suite that waits on a number of its own', () => {
  const budgeted = [
    "import { fixtureReadyTimeoutMs } from '../../../../e2e/fixture-readiness.mjs'",
    "await page.locator('#root > *').first().waitFor({ timeout: fixtureReadyTimeoutMs })",
  ].join('\n')

  assert.deepEqual(fixtureMountBudgetProblems('fake/browser-check.mjs', budgeted), [])

  // Spending the budget through the shared wait counts as taking it.
  const shared = [
    "import { waitForFixtureMount } from '../../../../e2e/fixture-readiness.mjs'",
    "await waitForFixtureMount(page, { what: 'the fake fixture' })",
  ].join('\n')
  assert.deepEqual(fixtureMountBudgetProblems('fake/browser-check.mjs', shared), [])

  const restated = budgeted.replace('fixtureReadyTimeoutMs })', '60_000 })')
  assert.deepEqual(fixtureMountBudgetProblems('fake/browser-check.mjs', restated),
    ['fake/browser-check.mjs must not restate a mount wait of its own (timeout: 60_000)'])

  // An assertion that something happens faster than the default is the opposite
  // of a mount wait - src/renderer-v2/ui/browser-check.mjs asserts a toast is
  // gone within 4s - and must survive the suite being budgeted.
  const shorterThanDefault = `${shared}\nawait toast.waitFor({ state: 'detached', timeout: 4000 })`
  assert.deepEqual(fixtureMountBudgetProblems('fake/browser-check.mjs', shorterThanDefault), [])

  // What the chat fixture looked like: no import, no budget, the element under
  // test doubling as the mount wait on Playwright's default.
  const unbudgeted = "await page.getByTestId('chat-composer-input').waitFor()"
  assert.deepEqual(fixtureMountBudgetProblems('fake/browser-check.mjs', unbudgeted), [
    'fake/browser-check.mjs must bound its fixture mount with the shared budget',
    'fake/browser-check.mjs must import the shared budget rather than restate it',
  ])
})

// The inspector replay used to wait a flat 500ms three times, so on a Windows
// runner all three landed inside one Defender stall (run #236 spent the whole
// allowance between 131.0s and 132.0s) and took the packaging job with them.
// Backing off only helps while the waits actually grow and while the smoke
// keeps reading them from the shared module instead of restating a number.
test('the inspector replay backs off instead of repeating on a fixed interval', async () => {
  const readiness = await import(require('node:url').pathToFileURL(path.join(root, fixtureReadinessModule)).href)

  assert.ok(readiness.collectedPromiseAttempts >= 3, 'a single collected promise must not end the run')
  assert.ok(readiness.collectedPromiseBackoffMs > 0, 'the replay must wait before it retries')
  assert.ok(readiness.collectedPromiseBackoffCapMs >= readiness.collectedPromiseBackoffMs,
    'the ceiling must not sit below the first wait')

  const waits = Array.from({ length: readiness.collectedPromiseAttempts - 1 },
    (_, index) => readiness.collectedPromiseBackoffFor(index + 1))

  assert.equal(waits[0], readiness.collectedPromiseBackoffMs)
  for (const [index, wait] of waits.entries()) {
    assert.ok(wait <= readiness.collectedPromiseBackoffCapMs, 'no single wait may exceed the ceiling')
    if (index > 0) assert.ok(wait > waits[index - 1] || waits[index - 1] === readiness.collectedPromiseBackoffCapMs,
      'each wait must grow until it reaches the ceiling')
  }
  // Wide enough to outlast the stall that collected the wrapper three times in
  // a second, and still a small fraction of the step budget it spends from.
  const total = waits.reduce((sum, wait) => sum + wait, 0)
  assert.ok(total >= 3_000, `the replays must spread over at least 3s of backoff, got ${total}ms`)

  const smoke = fs.readFileSync(path.join(root, 'e2e/realm-account-smoke.mjs'), 'utf8')
  assert.match(smoke, /collectedPromiseBackoffFor/, 'the smoke must take its backoff from the shared module')
  assert.doesNotMatch(smoke, /setTimeout\(resolve, \d/, 'the smoke must not restate a retry interval of its own')
})

// Four more smokes carried their own copy of the flat 500ms x3 replay after the
// shared backoff existed, and run 36042396731 lost renderer-v2-native's first
// evaluation to exactly that shape. Finding the loops instead of listing the
// smokes is what keeps a fifth copy from growing back.
test('every smoke that replays a collected inspector answer backs off through the shared module', async () => {
  const readiness = await import(require('node:url').pathToFileURL(path.join(root, fixtureReadinessModule)).href)
  const e2e = path.join(root, 'e2e')
  const smokes = fs.readdirSync(e2e).filter((name) => name.endsWith('.mjs') && name !== 'fixture-readiness.mjs')
  let replaying = 0
  for (const name of smokes) {
    const source = fs.readFileSync(path.join(e2e, name), 'utf8')
    if (/replayCollectedPromise\(/.test(source)) {
      replaying += 1
      assert.match(source, /import \{[^}]*\breplayCollectedPromise\b[^}]*\} from '\.\/fixture-readiness\.mjs'/, `${name} must take the replay from the shared module`)
    }
    if (/for \(let attempt/.test(source) && /Resulting promise was garbage collected/.test(source)) {
      assert.match(source, /collectedPromiseBackoffFor|replayCollectedPromise/, `${name} replays a collected answer on an interval of its own`)
      assert.doesNotMatch(source, /setTimeout\(resolve, \d/, `${name} must not restate a retry interval of its own`)
    }
  }
  assert.ok(replaying >= 4, `the Electron smokes must replay through the shared module, found ${replaying}`)

  // The loop itself: only a collected answer is replayed, the waits come from
  // the backoff it is given, and running out says how much patience was spent.
  const progress = []
  const waits = []
  let calls = 0
  const value = await readiness.replayCollectedPromise('probe', async (attempt) => {
    calls += 1
    if (attempt < 3) throw new Error('electronApplication.evaluate: Resulting promise was garbage collected.')
    return 'answer'
  }, { progress: (line) => progress.push(line), attempts: 4, backoffFor: (attempt) => { waits.push(attempt); return 1 } })
  assert.equal(value, 'answer')
  assert.equal(calls, 3)
  assert.deepEqual(waits, [1, 2])
  assert.equal(progress.length, 2)
  assert.match(progress[0], /probe: the inspector promise was collected on attempt 1\/4, retrying in 1ms/)

  calls = 0
  await assert.rejects(readiness.replayCollectedPromise('probe', async () => {
    calls += 1
    throw new Error('Target page, context or browser has been closed')
  }, { attempts: 4, backoffFor: () => 1 }), /has been closed/)
  assert.equal(calls, 1, 'anything but a collected answer must surface on the first attempt')

  await assert.rejects(readiness.replayCollectedPromise('probe', async () => {
    throw new Error('Resulting promise was garbage collected')
  }, { attempts: 3, backoffFor: () => 1 }), (error) => {
    assert.match(error.message, /probe: the inspector promise was collected on all 3 attempts, spread over 2ms of backoff/)
    assert.match(String(error.cause?.message), /garbage collected/)
    return true
  })
})

// What took the third start of #934 and #939, reproduced without Electron: V8
// before 15.2 holds the promise behind an awaitPromise call only weakly until
// its then-callback runs, and a main thread on Node's explicit microtask policy
// runs that callback only once the task the call landed in is over. A second
// thread sends the call through the inspector, as Playwright does from outside
// Electron's main process; the main thread stays busy until it lands and then
// collects garbage before its task ends, which is what a busy start-up does.
test('a main-process call settles in tasks of its own, so a collection mid-task cannot take its answer', async () => {
  const { execFile } = require('node:child_process')
  const { promisify } = require('node:util')
  const readinessUrl = require('node:url').pathToFileURL(path.join(root, fixtureReadinessModule)).href
  const probe = `
    import { Worker } from 'node:worker_threads'
    const { mainProcessCallInOwnTask } = await import(process.argv[1])
    const worker = new Worker(\`
      const { parentPort } = require('node:worker_threads')
      const session = new (require('node:inspector').Session)()
      session.connectToMainThread()
      const post = (method, params) => new Promise((resolve) => session.post(method, params, (error, result) => resolve({ error, result })))
      let target
      parentPort.on('message', async (functionDeclaration) => {
        target ??= (await post('Runtime.evaluate', { expression: 'globalThis' })).result.result.objectId
        if (!functionDeclaration) return parentPort.postMessage('ready')
        const { error, result } = await post('Runtime.callFunctionOn', { functionDeclaration, objectId: target, returnByValue: true, awaitPromise: true })
        parentPort.postMessage({ error: error?.message, value: result?.result?.value, thrown: result?.exceptionDetails?.exception?.description })
      })
    \`, { eval: true, execArgv: [] })
    await new Promise((resolve) => { worker.once('message', resolve); worker.postMessage(null) })
    const fixture = '{ answer: 42 }'
    // Set by the call itself as it lands. An atomic load, because an optimised
    // empty loop may read a plain property once and spin on the stale value.
    globalThis.landed = new Int32Array(new SharedArrayBuffer(4))
    const land = 'Atomics.store(globalThis.landed, 0, 1)'
    const direct = (body) => \`function () { \${land}; return (\${body})(\${fixture}, 1) }\`
    const anchored = (body) => \`function () { \${land}; return (\${mainProcessCallInOwnTask})(\${fixture}, { source: \${JSON.stringify(body)}, argument: 1 }) }\`
    function whileBusy(functionDeclaration) {
      return new Promise((resolve) => {
        worker.once('message', resolve)
        Atomics.store(globalThis.landed, 0, 0)
        worker.postMessage(functionDeclaration)
        const deadline = Date.now() + 10_000
        while (Atomics.load(globalThis.landed, 0) === 0 && Date.now() < deadline) {}
        gc()
      })
    }
    const read = '({ answer }, add) => answer + add'
    const results = { direct: [], anchored: [], asynchronous: [] }
    for (let round = 0; round < 3; round += 1) {
      results.direct.push(await whileBusy(direct(read)))
      results.anchored.push(await whileBusy(anchored(read)))
      results.asynchronous.push(await whileBusy(anchored('async ({ answer }, add) => answer + add')))
    }
    results.thrown = await whileBusy(anchored("() => { throw new Error('fixture refused') }"))
    console.log(JSON.stringify(results))
    await worker.terminate()
  `
  const { stdout } = await promisify(execFile)(process.execPath, ['--expose-gc', '--input-type=module', '-e', probe, readinessUrl],
    { encoding: 'utf8', timeout: 60_000 })
  const results = JSON.parse(stdout)

  const realmSmoke = fs.readFileSync(path.join(root, 'e2e/realm-account-smoke.mjs'), 'utf8')
  assert.match(realmSmoke, /application\.evaluate\(mainProcessCallInOwnTask, \{ source: String\(body\), argument \}\)/,
    'the realm smoke must send its main-process reads through the anchor')

  for (const answer of [...results.anchored, ...results.asynchronous]) assert.deepEqual(answer, { value: 43 })
  assert.match(results.thrown.thrown, /fixture refused/, 'a body that throws must still answer, with its error')

  // The control: without the anchor the same call loses its answer on every
  // round, or this test is not exercising what took the smoke down.
  const [major, minor] = process.versions.v8.split('.').map(Number)
  if (major < 15 || (major === 15 && minor < 2)) {
    for (const answer of results.direct) assert.match(String(answer.error), /Promise was collected/)
  }
})

// What took #530 twice and #942 once: the fixture leaves the legacy direct
// line unanswered, so about thirty seconds in the route settles on the primary
// line, the renderer re-reads its settings and checks the account's keys once
// more, and 稍后继续 greys out for a few hundred milliseconds. Playwright checks
// a button can be clicked and then sends the mouse events; when the button
// greys out in between, the browser drops the click and click() still
// resolves, leaving the guide over the shell for the rest of the wait.
test('the realm smoke clicks 稍后继续 until the start guide has really closed', () => {
  const realmSmoke = fs.readFileSync(path.join(root, 'e2e/realm-account-smoke.mjs'), 'utf8')
  assert.doesNotMatch(realmSmoke, /getByTestId\('guide-pause'\)\.click\(/,
    'a single click on 稍后继续 is lost whenever the button greys out under it')

  const start = realmSmoke.indexOf('async function pauseStartGuide(')
  const end = realmSmoke.indexOf('async function loginWithUi(')
  assert.ok(start >= 0 && end > start, 'the realm smoke must close the start guide through pauseStartGuide')
  const pauseStartGuide = realmSmoke.slice(start, end)
  assert.match(pauseStartGuide, /while \(await pause\.count\(\)\)/, 'it must click again while the guide is still there')
  assert.match(pauseStartGuide, /state: 'detached'/, 'it must wait for the guide to go before deciding the click landed')
  assert.match(realmSmoke.slice(end), /await pauseStartGuide\(page\)/, 'every UI login must close the guide through it')
})

// The renderer-v2-e2e shard twice failed a click whose call log ended at
// "performing click action" (#1756 on 2026-11-11, #2003 on 2026-11-20), and
// neither log could say whether the mouse events never reached the page or
// the page stopped answering after them. The evidence that separates the two
// is only there while the stall lasts, so every page the harness hands out
// takes it on such a click, and the Windows job keeps the screenshot.
test('a stalled browser click reports what the page and the browser were doing', async () => {
  const harness = fs.readFileSync(path.join(root, 'e2e', 'harness.mjs'), 'utf8')
  assert.match(harness, /from '\.\/click-stall\.mjs'/, 'the harness must take click stall evidence')
  assert.match(harness, /const page = watchClickStalls\(pageErrors\.watch\(await browser\.newPage\(/,
    'every page the harness hands out must take the evidence on a stalled click')

  const clickStall = await import(require('node:url').pathToFileURL(path.join(root, 'e2e', 'click-stall.mjs')).href)
  assert.equal(path.relative(root, clickStall.clickStallArtifactsDir).split(path.sep).join('/'), 'artifacts/click-stall')
  // Inside the roughly ten seconds the stalls on record lasted, so the probes
  // describe the stall rather than whatever came after it.
  assert.ok(clickStall.clickStallProbeTimeoutMs <= 5_000)

  const steps = workflow.jobs['windows-test'].steps
  const uploadIndex = steps.findIndex((step) => step.name === 'Upload screenshots of stalled clicks')
  assert.ok(uploadIndex > shardStepIndex(), 'the screenshots are uploaded after the shard that took them')
  const upload = steps[uploadIndex]
  assert.equal(upload.if, 'failure()', 'only a failed shard has a stalled click to show')
  assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/, 'pinned to a full commit like every other action here')
  assert.equal(upload.with.path, 'artifacts/click-stall/')
  assert.match(upload.with.name, /matrix\.shard/, 'each shard keeps its own screenshots')
  assert.equal(upload.with['if-no-files-found'], 'ignore')

  // The live check that a stall really produces the evidence runs wherever npm test does.
  assert.match(packageJson.scripts['test:browser'], /\be2e\/click-stall\.test\.mjs\b/)
})

// A React render crash or an unhandled rejection inside a fixture leaves the
// page standing with whatever it had already committed, so a suite that only
// asserts on the elements it touches stays green through it. Every browser
// suite therefore records pageerror and empties the record before it finishes;
// this keeps a new suite from quietly opting out of that (T-G3).
test('no browser suite can go green while its fixture threw', () => {
  // A suite with no browser has no page to listen to. Selecting on the import
  // rather than the file name keeps a real browser suite from opting out by
  // dropping its listener, which a name based allowlist would not notice.
  // T-B1 moved most launches behind e2e/harness.mjs, so a suite now reaches a
  // browser through either import.
  const suites = fs.readdirSync(path.join(root, 'e2e'))
    .filter((name) => name.endsWith('.test.mjs'))
    .map((name) => `e2e/${name}`)
    .filter((suite) => /@playwright\/test|from '\.\/harness\.mjs'/.test(fs.readFileSync(path.join(root, suite), 'utf8')))

  assert.ok(suites.length >= 15, 'the e2e browser suite list must not silently shrink')
  for (const suite of suites) {
    const source = fs.readFileSync(path.join(root, suite), 'utf8')
    // The harness owns the listener and the assertion for everything it opens;
    // a suite that uses it must still be the one that empties the record, so
    // that dropping the call is what fails rather than nothing at all.
    const harnessed = /from '\.\/harness\.mjs'/.test(source)
      && (/\.assertNoPageErrors\(\)/.test(source) || /withBrowserFixture\(/.test(source))
    const shared = /from '\.\/page-errors\.mjs'/.test(source) && /pageErrors\.assertNone\(\)/.test(source)
    const inline = /page\.on\('pageerror'/.test(source) && /assert\.deepEqual\(errors, \[\]\)/.test(source)

    assert.ok(harnessed || shared || inline, `${suite} must record pageerror and assert it stayed empty`)
  }

  // Everything above now leans on the harness actually doing it.
  const harness = fs.readFileSync(path.join(root, 'e2e', 'harness.mjs'), 'utf8')
  assert.match(harness, /from '\.\/page-errors\.mjs'/, 'the harness must collect pageerror for every page it opens')
  assert.match(harness, /pageErrors\.watch\(/, 'every page the harness hands out must be watched')
  assert.match(harness, /pageErrors\.assertNone\(\)/, 'the harness must expose the assertion its suites call')
  // T-S5: the container fallback lives in exactly one place now.
  assert.match(harness, /XINGMANG_E2E_CHROMIUM/, 'the harness must honour the container browser override')
})

// Scans for the call that starts a Vite dev server, so a suite cannot drop out
// of the gate below by being renamed.
function viteServerSuitesUnder(directory, found = []) {
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const relative = `${directory}/${entry.name}`
    if (entry.isDirectory()) {
      viteServerSuitesUnder(relative, found)
      continue
    }
    if (!entry.name.endsWith('.mjs')) continue
    const source = fs.readFileSync(path.join(root, relative), 'utf8')
    if (/from 'vite'/.test(source) && /createServer\(/.test(source)) found.push(relative)
  }
  return found
}

// Every fixture dev server the test scripts start, and the one file that is
// still allowed to start its own.
const fixtureServerSuites = [
  'e2e/harness.mjs',
  'e2e/macos-dev-origin.test.mjs',
  'src/renderer-v2/testing/app-check.mjs',
  'src/renderer-v2/ui/browser-check.mjs',
  'src/renderer-v2/features/auth/browser-check.mjs',
  'src/renderer-v2/features/chat/browser-check.mjs',
  'src/renderer-v2/features/acceleration/browser-check.mjs',
  'src/renderer-v2/features/shell/newapi-announcements.browser-check.mjs',
  'src/renderer-v2/features/shell/announcement-persistence.browser-check.mjs',
]

// Empty since e2e/canvas-group-refresh.mjs was retired with the canvas it
// drove (#1393); it was the one suite left on its own createServer call.
const fixtureServerExempt = []

// macos-dev-origin also asserts that the *public* dev server refuses an
// occupied port, which only the repository's own vite.config can answer, so it
// keeps a bare createServer for that case alongside the shared fixture server.
const fixtureServerOwnVite = new Set(['e2e/harness.mjs', 'e2e/macos-dev-origin.test.mjs'])

// T-B2 started as two suites with a hardcoded preferred port (5191 / 5196) and
// was "fixed" by passing `port: 0`, on the belief that Vite would then let the
// kernel choose. It does not: `startServer` reads
// `(!configPort || …) ? server._currentServerPort : configPort) ?? 5173`, so a
// configured 0 is indistinguishable from no port at all and falls through to
// 5173, which strictPort:false then walks upward from. Measured on vite 8.1.5,
// three servers started in one process took 5173, 5174 and 5175 - the same
// well-known port every other fixture server, and every `npm run dev` on the
// machine, starts from. A free port has to be reserved before Vite is asked to
// bind it, and pinned with strictPort so Vite cannot walk away from it.
test('every fixture dev server binds a port that was free when it asked for it', () => {
  const harness = fs.readFileSync(path.join(root, 'e2e', 'harness.mjs'), 'utf8')

  assert.match(harness, /export function reserveFreePort\(/, 'the harness must reserve the port itself')
  assert.match(harness, /probe\.listen\(0, '127\.0\.0\.1'/, 'the reservation is what asks the kernel for a port')
  assert.match(harness, /strictPort: true/, 'the reserved port must be pinned rather than used as a starting guess')
  assert.doesNotMatch(harness, /port: 0/, 'vite reads a configured 0 as "no port" and falls back to 5173')
  assert.doesNotMatch(harness, /port: [1-9]/, 'the shared fixture server must not prefer a fixed port')

  for (const suite of fixtureServerSuites) {
    const source = fs.readFileSync(path.join(root, suite), 'utf8')
    if (suite !== 'e2e/harness.mjs') {
      assert.match(source, /createFixtureServer\(/, `${suite} must take its dev server from e2e/harness.mjs`)
    }
    if (!fixtureServerOwnVite.has(suite)) {
      assert.doesNotMatch(source, /createServer\(/, `${suite} must not start a Vite server of its own`)
    }
    assert.doesNotMatch(source, /port: \d/, `${suite} must not name a port for its fixture server`)
  }

  // A new suite that starts its own server lands in neither list and fails
  // here rather than quietly reintroducing the 5173 race.
  const accounted = new Set([...fixtureServerSuites, ...fixtureServerExempt])
  for (const directory of fixtureReadinessScanRoots) {
    for (const suite of viteServerSuitesUnder(directory)) {
      assert.ok(accounted.has(suite),
        `${suite} starts a Vite dev server: take it from e2e/harness.mjs, or record it as exempt`)
    }
  }
  for (const suite of fixtureServerExempt) {
    assert.ok(fs.existsSync(path.join(root, suite)), `${suite} is gone: drop it from the exempt list`)
  }
})

// Two fixture servers started back to back must not be handed the same port,
// which is exactly what the 5173 walk could do across processes: both probe
// 5173 as free, both try to bind, and only one of them keeps it.
test('two fixture servers started together land on different ports', async () => {
  const harness = await import(require('node:url').pathToFileURL(path.join(root, 'e2e', 'harness.mjs')).href)

  const ports = await Promise.all(Array.from({ length: 8 }, () => harness.reserveFreePort()))

  assert.equal(new Set(ports).size, ports.length, `reserved ports collided: ${ports.join(', ')}`)
  // 5173 is not forbidden - the kernel may hand it out - but a run that took
  // the default eight times over would mean nothing was reserved at all.
  assert.ok(ports.some((port) => port !== 5173), 'the reservation must ask the kernel rather than restate the default')
  assert.ok(harness.fixtureServerPortAttempts >= 2, 'losing a reserved port to another process must not end the run')
})

// T-B1: the boilerplate the harness replaced must not grow back one suite at a
// time. A suite that launches its own Chromium is also a suite that silently
// opts out of the container override and the pageerror collection above.
test('e2e browser suites launch through the shared harness', () => {
  const exempt = new Set([
    // Drives Electron rather than Chromium, and asserts on the dev-server
    // origin the main process is given, so it needs its own server options.
    'e2e/macos-dev-origin.test.mjs',
  ])
  for (const name of fs.readdirSync(path.join(root, 'e2e')).filter((entry) => entry.endsWith('.test.mjs'))) {
    const suite = `e2e/${name}`
    if (exempt.has(suite)) continue
    const source = fs.readFileSync(path.join(root, suite), 'utf8')
    if (!/chromium\.launch\(/.test(source)) continue

    assert.fail(`${suite} must open its browser through e2e/harness.mjs rather than launching its own`)
  }
})

test('the window close smoke survives a transient Windows filesystem error', () => {
  const source = fs.readFileSync(path.join(root, 'e2e', 'window-close-smoke.mjs'), 'utf8')

  // The main process registers uncaughtExceptionMonitor rather than
  // uncaughtException, so anything thrown out of the control interval ends the
  // run: the next command is never acknowledged and the smoke can only report a
  // timeout. Defender holding the command file for a moment is enough to do it.
  assert.match(source, /recordCommandFailure\('read', error\)/, 'a failed command read must be retried, not thrown')
  assert.match(source, /commandFailures/, 'the evidence file must carry what the control channel refused')
  // Polling for an acknowledgement asserts nothing about behaviour, so it may
  // have more headroom than the native visibility waits, but it must give up at
  // once when the application it is polling has already exited.
  assert.match(source, /XINGMANG_SMOKE_COMMAND_TIMEOUT_MS/, 'the acknowledgement wait must stay bounded and overridable')
  assert.match(source, /abandonedByExit/, 'the acknowledgement wait must stop as soon as the application exits')
  assert.match(source, /main \$\{label\}/, "the main process's own output must reach the log")
})

// 验收证据里写死的 `true` 会在部分失败时照样打印出来，看起来像"这条也过了"。
const evidenceProducers = [
  'e2e/onboarding-smoke.mjs',
  'e2e/canvas-kernel-smoke.mjs',
  'e2e/acceleration-profile-isolation-smoke.mjs',
  'e2e/renderer-v2-native.mjs',
  // T-G8 的最后一处：这条冒烟的证据文件里还躺着 `actualNetworkRequests: 0` 和
  // `generatedContent: false` 两个没有计数器支撑的常量。
  'e2e/realm-account-smoke.mjs',
]

test('acceptance evidence reports what the run observed, not literals', () => {
  for (const producer of evidenceProducers) {
    const source = fs.readFileSync(path.join(root, producer), 'utf8')

    assert.match(source, /passedAssertions/, `${producer} must report the assertions this run actually passed`)
    // Only names pushed after an assertion ran may reach the evidence, so the
    // payload carrying them must not restate any behaviour as a constant.
    for (const payload of source.matchAll(/JSON\.stringify\(\{[^}]*passedAssertions[^}]*\}/g)) {
      assert.doesNotMatch(payload[0], /:\s*(?:true|false)\b/,
        `${producer} must not state a behaviour as a literal beside the assertions it measured`)
    }
  }

  // The realm smoke builds its payload as a named object rather than inline, so
  // the scan above cannot see it. Its every field is either the recorded list or
  // a number read back out of the fixture; the two constants T-G8 named must not
  // come back, and the recorded list must be checked against the names the run
  // was supposed to reach rather than simply written out however short it is.
  const realmSmoke = fs.readFileSync(path.join(root, 'e2e/realm-account-smoke.mjs'), 'utf8')
  const payload = realmSmoke.match(/const result = \{[\s\S]*?\n {4}\}\n/)

  assert.ok(payload, 'the realm smoke must build its evidence payload in one place')
  assert.doesNotMatch(payload[0], /:\s*(?:true|false)\b/, 'no field in the realm evidence may be a literal verdict')
  assert.doesNotMatch(payload[0], /actualNetworkRequests|generatedContent/,
    'both constants T-G8 named had no counter behind them')
  assert.match(realmSmoke, /assert\.deepEqual\(\[\.\.\.passedAssertions\]\.sort\(\), \[\.\.\.expectedAssertions\]\.sort\(\)\)/,
    'a run that stopped reaching a step must fail rather than ship a shorter list')

  // The canvas kernel smoke builds its payload the same way: the recorded list
  // beside lists and counts read back out of the fixture.
  const canvasSmoke = fs.readFileSync(path.join(root, 'e2e/canvas-kernel-smoke.mjs'), 'utf8')
  const canvasPayload = canvasSmoke.match(/const result = \{[\s\S]*?\n {4}\}\n/)

  assert.ok(canvasPayload, 'the canvas kernel smoke must build its evidence payload in one place')
  assert.doesNotMatch(canvasPayload[0], /:\s*(?:true|false)\b/, 'no field in the canvas kernel evidence may be a literal verdict')
  assert.match(canvasSmoke, /assert\.deepEqual\(\[\.\.\.passedAssertions\]\.sort\(\), \[\.\.\.expectedAssertions\]\.sort\(\)\)/,
    'a canvas run that stopped reaching a step must fail rather than ship a shorter list')
})

test('vendor-canvas-build and 8-shard vendor-orca-test are wired cleanly with pinned pnpm and cache guards', () => {
  const canvasJob = workflow.jobs['vendor-canvas-build']
  assert.ok(canvasJob)
  assert.equal(canvasJob.needs, 'changes')
  assert.equal(canvasJob.if, "needs.changes.outputs.code == 'true'")
  assert.equal(canvasJob['runs-on'], 'ubuntu-24.04')
  const canvasSetupNode = canvasJob.steps.find((step) => String(step.uses || '').startsWith('actions/setup-node@'))
  assert.equal(canvasSetupNode.with['node-version'], 22)
  assert.equal(canvasSetupNode.with['package-manager-cache'], false)
  const canvasRuns = canvasJob.steps.map((step) => String(step.run || ''))
  assert.ok(canvasRuns.some((cmd) => cmd.includes('npx --yes pnpm@12.18.0 install --frozen-lockfile')))
  assert.ok(canvasRuns.some((cmd) => cmd.includes('npx --yes pnpm@12.18.0 run build:xm')))
  assert.ok(canvasRuns.some((cmd) => cmd.includes('xm-ui-manifest.json') && cmd.includes('manifest.files')))

  const orcaJob = workflow.jobs['vendor-orca-test']
  assert.ok(orcaJob)
  assert.equal(orcaJob.needs, 'changes')
  assert.equal(orcaJob.if, "needs.changes.outputs.code == 'true'")
  assert.equal(orcaJob['runs-on'], 'ubuntu-24.04')
  assert.equal(orcaJob.strategy['fail-fast'], false)
  assert.deepEqual(orcaJob.strategy.matrix.shard, [1, 2, 3, 4, 5, 6, 7, 8])
  const orcaSetupNode = orcaJob.steps.find((step) => String(step.uses || '').startsWith('actions/setup-node@'))
  assert.equal(orcaSetupNode.with['node-version'], 24)
  assert.equal(orcaSetupNode.with['package-manager-cache'], false)
  const orcaRuns = orcaJob.steps.map((step) => String(step.run || ''))
  assert.ok(orcaRuns.some((cmd) => cmd.includes('npx --yes pnpm@12.18.0 install --frozen-lockfile')))
  // Two packages compile at once; without this both download the Node headers into one directory.
  const orcaInstall = orcaRuns.find((cmd) => cmd.includes('install --frozen-lockfile'))
  assert.match(orcaInstall, /test -f "\$npm_config_nodedir\/include\/node\/uv\.h"\nexport npm_config_nodedir\nnpx /)
  const orcaTestStep = orcaJob.steps.find((step) => String(step.run || '').includes('run test --shard='))
  assert.ok(orcaTestStep)
  assert.equal(orcaTestStep.env.ORCA_SHARD, '${{ matrix.shard }}/8')
  assert.ok(orcaJob['timeout-minutes'] > orcaTestStep['timeout-minutes'])

  const orcaBuildJob = workflow.jobs['vendor-orca-build']
  assert.ok(orcaBuildJob)
  assert.equal(orcaBuildJob.needs, 'changes')
  assert.equal(orcaBuildJob.if, "needs.changes.outputs.code == 'true'")
  assert.equal(orcaBuildJob['runs-on'], 'ubuntu-24.04')
  const buildSetupNode = orcaBuildJob.steps.find((step) => String(step.uses || '').startsWith('actions/setup-node@'))
  assert.equal(buildSetupNode.with['node-version'], 24)
  assert.equal(buildSetupNode.with['package-manager-cache'], false)
  const buildRuns = orcaBuildJob.steps.map((step) => String(step.run || ''))
  assert.ok(buildRuns.some((cmd) => cmd.includes('npx --yes pnpm@12.18.0 install --frozen-lockfile --ignore-scripts')))
  assert.ok(buildRuns.some((cmd) => cmd.includes('node scripts/build-orca-workbench.cjs') && cmd.includes('node scripts/ensure-orca-workbench.cjs')))
  const orcaUpload = orcaBuildJob.steps.find((step) => String(step.uses || '').startsWith('actions/upload-artifact@'))
  assert.equal(orcaUpload.with.name, 'dist-orca-main')
  assert.equal(orcaUpload.with.path, 'dist-orca/main')
  assert.equal(orcaUpload.with['if-no-files-found'], 'error')

  for (const jobName of ['windows-package', 'macos-test', 'macos-release-rehearsal', 'macos-intel', 'linux-package']) {
    const downloads = (workflow.jobs[jobName].steps || []).filter((step) => String(step.uses || '').startsWith('actions/download-artifact@'))
    assert.ok(downloads.some((step) => step.with?.name === 'dist-orca-main' && step.with?.path === 'dist-orca/main'), `${jobName} must download dist-orca-main`)
  }

  const allowedOrcaArtifactDownloadJobs = new Set(['windows-package', 'macos-test', 'macos-release-rehearsal', 'macos-intel', 'linux-package'])
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    if (allowedOrcaArtifactDownloadJobs.has(jobName)) continue
    const downloads = (job.steps || []).filter((step) => String(step.uses || '').startsWith('actions/download-artifact@'))
    assert.equal(
      downloads.some((step) => step.with?.name === 'dist-orca-main'),
      false,
      `${jobName} must NOT download dist-orca-main`,
    )
  }
})
