const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const YAML = require('yaml')

const root = path.resolve(__dirname, '..')
const script = path.join(__dirname, 'ci-apt-set-aside-microsoft-sources.sh')
const setAsideCommand = 'bash scripts/ci-apt-set-aside-microsoft-sources.sh'
// The script only runs on the Linux CI runners, before apt does.
const linuxOnly = { skip: process.platform !== 'linux' && 'apt sources are only set aside on the Linux CI runner' }

// What the ubuntu-26.04 runner image ships, as far as these files go: Ubuntu's
// own deb822 source behind the runner's mirror list, and Microsoft's one-line
// source that answered 403 on #2354 and #2472.
const ubuntuSources = `Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: resolute resolute-updates resolute-backports resolute-security
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
`
const microsoftList = 'deb [arch=amd64,armhf,arm64 signed-by=/usr/share/keyrings/microsoft-prod.gpg] https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n'

function sourcesFixture(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ci-apt-sources-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const sources = path.join(dir, 'sources.list.d')
  fs.mkdirSync(sources)
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(sources, name), body)
  }
  return { sources, setAside: path.join(dir, 'set-aside') }
}

function runSetAside(fixture, overrides = {}) {
  return spawnSync('bash', [script], {
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      CI_APT_SOURCES_DIR: fixture.sources,
      CI_APT_SET_ASIDE_DIR: fixture.setAside,
      CI_APT_SUDO: '',
      ...overrides,
    },
  })
}

test('sources that point only at packages.microsoft.com are moved where apt does not read them', linuxOnly, (t) => {
  const fixture = sourcesFixture(t, {
    'ubuntu.sources': ubuntuSources,
    'microsoft-prod.list': microsoftList,
    'azure-cli.sources': 'Types: deb\nURIs: https://packages.microsoft.com/repos/azure-cli/\nSuites: resolute\nComponents: main\nSigned-By: /usr/share/keyrings/microsoft.gpg\n',
    // apt skips the commented line, so this file only reads Ubuntu.
    'commented.list': `# ${microsoftList}deb http://archive.ubuntu.com/ubuntu resolute main\n`,
    // Moving this one would take Ubuntu's archive with it.
    'mixed.list': `deb http://archive.ubuntu.com/ubuntu resolute main\n${microsoftList}`,
    // apt reads only .list and .sources files here.
    'microsoft-prod.list.save': microsoftList,
  })

  const result = runSetAside(fixture)

  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(fs.readdirSync(fixture.sources).sort(), [
    'commented.list',
    'microsoft-prod.list.save',
    'mixed.list',
    'ubuntu.sources',
  ])
  assert.deepEqual(fs.readdirSync(fixture.setAside).sort(), ['azure-cli.sources', 'microsoft-prod.list'])
  assert.equal(fs.readFileSync(path.join(fixture.setAside, 'microsoft-prod.list'), 'utf8'), microsoftList,
    'set aside as it was, not deleted')
  assert.match(result.stdout, /Set aside 2 apt source file\(s\)/)
  assert.match(result.stdout, /::warning::.*mixed\.list lists packages\.microsoft\.com next to other apt sources, left in place/)
  assert.doesNotMatch(result.stdout, /commented\.list|ubuntu\.sources/)
})

test('a runner without the Microsoft source is left as it was', linuxOnly, (t) => {
  const fixture = sourcesFixture(t, { 'ubuntu.sources': ubuntuSources })

  const result = runSetAside(fixture)

  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /No apt source file points only at packages\.microsoft\.com/)
  assert.deepEqual(fs.readdirSync(fixture.sources), ['ubuntu.sources'])
  assert.equal(fs.existsSync(fixture.setAside), false)
})

test('a source that cannot be moved fails the script instead of passing silently', linuxOnly, (t) => {
  const fixture = sourcesFixture(t, { 'microsoft-prod.list': microsoftList })

  // Stands in for a sudo that refuses.
  const result = runSetAside(fixture, { CI_APT_SUDO: 'false' })

  assert.equal(result.status, 1)
  assert.deepEqual(fs.readdirSync(fixture.sources), ['microsoft-prod.list'])
})

function readWorkflows() {
  const directory = path.join(root, '.github', 'workflows')
  return fs.readdirSync(directory)
    .filter((name) => name.endsWith('.yml'))
    .map((name) => ({ name, workflow: YAML.parse(fs.readFileSync(path.join(directory, name), 'utf8')) }))
}

// A refresh that still reads Microsoft's source fails whenever its index
// answers 403, whatever the job needed from apt. Each workflow step that runs
// `apt-get update` itself sets the source aside first; Playwright's install-deps
// runs its own update inside ci-install-chromium-deps.sh, which does the same.
test('every apt refresh in the workflows runs after the Microsoft source is set aside', () => {
  const refreshes = []
  for (const { name, workflow } of readWorkflows()) {
    for (const [jobName, job] of Object.entries(workflow.jobs || {})) {
      for (const step of job.steps || []) {
        // Shell comments may name the command they explain.
        const run = (typeof step.run === 'string' ? step.run : '')
          .split('\n').filter((line) => !line.trim().startsWith('#')).join('\n')
        const update = run.search(/\bapt-get update\b/)
        if (update === -1) continue
        refreshes.push(`${name}#${jobName}`)
        const setAside = run.indexOf(setAsideCommand)
        assert.ok(setAside !== -1 && setAside < update,
          `${name} ${jobName} "${step.name || run}" must run ${setAsideCommand} before apt-get update`)
      }
    }
  }
  // The deb install of quality's linux-package, package-for-testing and publish-release.
  assert.ok(refreshes.length >= 3, `expected the deb installs to refresh apt, found ${JSON.stringify(refreshes)}`)

  const installer = fs.readFileSync(path.join(__dirname, 'ci-install-chromium-deps.sh'), 'utf8')
  const setAside = installer.search(/^bash "\$\(dirname -- "\$\{BASH_SOURCE\[0\]\}"\)\/ci-apt-set-aside-microsoft-sources\.sh"/m)
  assert.notEqual(setAside, -1, 'ci-install-chromium-deps.sh must set the Microsoft source aside')
  assert.ok(setAside < installer.indexOf('for limit in "${attempt_limits[@]}"'),
    'the Microsoft source must be set aside before the first install attempt')
})
