const assert = require('node:assert/strict')
const { test } = require('node:test')
const path = require('node:path').win32
const { parseWorkspace, buildLaunchPlan, prepareLaunch } = require('./start-real.cjs')

const workspace = 'D:\\work area\\星芒 & Orca'
const userHome = 'C:\\Users\\demo'
const local = path.join(userHome, 'AppData', 'Local')
const machine = {
  systemRoot: 'C:\\Windows', system32: 'C:\\Windows\\System32',
  programFiles: 'C:\\Program Files', programData: 'C:\\ProgramData',
}

test('requires one explicit Windows directory without an option or ambiguous path', () => {
  for (const args of [
    [], [workspace, '--debug'], ['--help'], ['.'], ['D:relative'], ['\\current-drive'],
    ['D:\\'], ['\\\\host\\share'], ['\\\\?\\D:\\work'], ['D:\\work\\..\\elsewhere'],
    ['D:\\work:alternate'], ['D:\\work.'], ['D:\\work\0'],
  ]) assert.throws(() => parseWorkspace(args))
  assert.equal(parseWorkspace([workspace]), workspace)
  assert.equal(parseWorkspace(['D:/work area/星芒 & Orca/']), workspace)
})

test('keeps the development profile and CLI home isolated even with inherited overrides', () => {
  const inherited = {
    LOCALAPPDATA: local, USERPROFILE: userHome, HOME: userHome, APPDATA: userHome,
    ORCA_DEV_USER_DATA_PATH: userHome, PATH: 'Z:\\untrusted', NODE_OPTIONS: '--inspect',
    XINGMANG_CODEX_HOME_OVERRIDE: userHome, CODEX_HOME: userHome, CLAUDE_CONFIG_DIR: userHome,
    GROK_HOME: userHome, XDG_CONFIG_HOME: userHome, ELECTRON_RUN_AS_NODE: '1',
    ANTHROPIC_API_KEY: 'fixture', OPENAI_API_KEY: 'fixture', ComSpec: 'Z:\\other.exe',
  }
  const { env, data } = buildLaunchPlan(workspace, userHome, inherited, machine)
  const profile = path.join(local, 'Xingmang-Orca-Dev', 'profile')
  const home = path.join(profile, 'xingmang-services', 'xm', 'tool-home')
  assert.equal(data, path.dirname(profile))
  assert.equal(env.ORCA_DEV_USER_DATA_PATH, profile)
  assert.equal(env.HOME, home)
  assert.equal(env.USERPROFILE, home)
  assert.equal(env.APPDATA, path.join(home, 'AppData', 'Roaming'))
  assert.equal(env.LOCALAPPDATA, path.join(home, 'AppData', 'Local'))
  assert.equal(env.TMP, path.join(data, 'temp'))
  assert.equal(env.TEMP, env.TMP)
  assert.equal(env.ORCA_DEV_SHOW_FIRST_RUN_EDUCATION, '1')
  assert.equal(env.ORCA_TELEMETRY_DISABLED, '1')
  assert.equal(env.ORCA_DIAGNOSTICS_DISABLED, '1')
  assert.equal(env.ComSpec, path.join(machine.system32, 'cmd.exe'))
  assert.ok(env.Path.split(';').includes(path.join(home, '.grok', 'bin')))
  assert.ok(env.Path.split(';').includes(path.join(env.LOCALAPPDATA, 'agy', 'bin')))
  assert.doesNotMatch(JSON.stringify(env), /untrusted|fixture|--inspect|other\.exe/)
  for (const key of ['CODEX_HOME', 'XINGMANG_CODEX_HOME_OVERRIDE', 'CLAUDE_CONFIG_DIR',
    'GROK_HOME', 'XDG_CONFIG_HOME', 'ELECTRON_RUN_AS_NODE']) assert.equal(env[key], undefined)
})

test('rejects another local profile and overlapping source and data trees', () => {
  const plan = (root, localRoot) => buildLaunchPlan(root, userHome, { LOCALAPPDATA: localRoot }, machine)
  for (const other of [undefined, '.', 'C:\\Users\\other\\AppData\\Local']) {
    assert.throws(() => plan(workspace, other))
  }
  assert.throws(() => plan(userHome, local))
  assert.throws(() => plan(path.join(local, 'Xingmang-Orca-Dev', 'checkout'), local))
})

// No real files, user profile, system lookup or child process are used here.
function fixture({ flavor = 'xm', missing = '', electron, blocked = '' } = {}) {
  const plan = buildLaunchPlan(workspace, userHome, { LOCALAPPDATA: local }, machine)
  const directories = []
  const files = []
  const safe = {
    readSafeUtf8FileSync(file, _label, limit) {
      if (file === path.join(workspace, 'package.json')) {
        assert.equal(limit, 256 * 1024)
        return JSON.stringify({ name: 'orca', version: '1.4.316', main: './out/main/index.js' })
      }
      assert.equal(file, path.join(workspace, 'out/xingmang/mode.json'))
      assert.equal(limit, 1024)
      return JSON.stringify({ flavor })
    },
    assertNoReparseComponents(dir) {
      assert.equal(dir, path.join(workspace, 'node_modules'))
    },
    assertSafeDataFile(file) {
      files.push(file)
      if (file === blocked) throw new Error('unsafe file')
      return file !== missing
    },
    ensureSafeDataDirectory(dir) {
      if (dir === blocked) throw new Error('unsafe directory')
      directories.push(dir)
    },
  }
  return { plan, files, directories, prepare: () => prepareLaunch(plan, safe, (dir) => electron ?? dir) }
}

test('refuses a preview, another site, incomplete services or external Electron before creating data', () => {
  for (const options of [
    { flavor: 'preview' }, { flavor: 'api' },
    { missing: path.join(workspace, 'out/xingmang/panel-preload.cjs') },
    { missing: path.join(workspace, 'node_modules/electron/dist/electron.exe') },
    { electron: 'D:\\external\\electron' },
    { electron: path.join(workspace, 'node_modules/another-package/electron') },
  ]) {
    const { prepare, directories } = fixture(options)
    assert.throws(prepare)
    assert.deepEqual(directories, [])
  }
})

test('validates the private Electron target, development directories and both diagnostic files', () => {
  const electron = path.join(workspace, 'node_modules/.pnpm/electron@45.6.1_supports-color@7.2.0/node_modules/electron')
  const { prepare, plan, files, directories } = fixture({ electron })
  const { exe, pid, status } = prepare()
  assert.equal(exe, path.join(electron, 'dist/electron.exe'))
  assert.ok(files.includes(exe))
  assert.deepEqual(directories, [plan.data, plan.env.ORCA_DEV_USER_DATA_PATH, plan.env.HOME,
    plan.env.APPDATA, plan.env.LOCALAPPDATA, plan.env.TEMP])
  assert.deepEqual(files.slice(-2), [pid, status])
  for (const blocked of [...directories, pid, status]) {
    assert.throws(fixture({ blocked }).prepare, /unsafe/)
  }
})
