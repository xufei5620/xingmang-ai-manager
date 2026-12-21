const { spawn } = require('node:child_process')
const { realpathSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path').win32

const usage = '用法为 node integrations/orca/start-real.cjs "<Orca 源码目录的本机绝对路径>"'

function parseWorkspace(args) {
  const [dir] = args
  if (args.length !== 1 || !/^[a-z]:[\\/]/i.test(dir) || /[:*?"<>|\x00-\x1f]/.test(dir.slice(2))
      || dir.split(/[\\/]/).some((part) => /[. ]$/.test(part))) throw new Error(usage)
  const root = path.normalize(dir).replace(/\\$/, '')
  if (root.length <= 2) throw new Error(usage)
  return root
}

function buildLaunchPlan(cwd, userHome, inherited, machine) {
  // Keep this layout in sync with host/tools/local-inventory.ts. An inherited
  // HOME or ORCA_DEV_USER_DATA_PATH must never select the user's CLI profile.
  const local = path.join(parseWorkspace([userHome]), 'AppData', 'Local')
  if (path.relative(local, parseWorkspace([inherited.LOCALAPPDATA])) !== '') {
    throw new Error('无法确认当前 Windows 用户的数据目录。')
  }
  const data = path.join(local, 'Xingmang-Orca-Dev')
  const prefix = (dir) => dir.toLowerCase() + '\\'
  if (prefix(data).startsWith(prefix(cwd)) || prefix(cwd).startsWith(prefix(data))) {
    throw new Error('工作台源码与用户数据目录必须分开。')
  }
  const profile = path.join(data, 'profile')
  const home = path.join(profile, 'xingmang-services', 'xm', 'tool-home')
  const temp = path.join(data, 'temp')
  const { systemRoot, system32, programFiles, programFilesX86, programData } = machine
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'), TEMP: temp, TMP: temp,
    ORCA_DEV_USER_DATA_PATH: profile, ORCA_DEV_SHOW_FIRST_RUN_EDUCATION: '1',
    ORCA_TELEMETRY_DISABLED: '1', ORCA_DIAGNOSTICS_DISABLED: '1', DO_NOT_TRACK: '1',
    NODE_ENV: 'development', SystemRoot: systemRoot, WINDIR: systemRoot,
    SystemDrive: systemRoot.slice(0, 2), ComSpec: path.join(system32, 'cmd.exe'),
    PROGRAMFILES: programFiles, ProgramData: programData, ALLUSERSPROFILE: programData,
  }
  if (programFilesX86) env['PROGRAMFILES(X86)'] = programFilesX86
  for (const key of ['PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'PATHEXT',
    'PUBLIC', 'OS', 'USERNAME', 'USERDOMAIN', 'LANG', 'SESSIONNAME']) {
    if (inherited[key]) env[key] = inherited[key]
  }
  env.Path = [
    system32, systemRoot, path.join(system32, 'WindowsPowerShell', 'v1.0'),
    path.join(programFiles, 'Git', 'cmd'), path.join(programFiles, 'nodejs'),
    path.join(env.APPDATA, 'npm'), path.join(home, '.grok', 'bin'), path.join(env.LOCALAPPDATA, 'agy', 'bin'),
  ].join(';')
  return { cwd, data, env }
}

function prepareLaunch({ cwd, data, env }, safe, realpath = realpathSync.native) {
  const read = (file, limit) => JSON.parse(safe.readSafeUtf8FileSync(path.join(cwd, file), '开发版清单', limit))
  const pkg = read('package.json', 256 * 1024)
  const mode = read('out/xingmang/mode.json', 1024)
  if (pkg?.name !== 'orca' || pkg.version !== '1.4.316' || !/^(?:\.\/)?out\/main\/[\w.-]+\.[cm]?js$/.test(pkg.main)
      || mode?.flavor !== 'xm') throw new Error('请准备匹配版本的星芒账号工作台。')
  for (const name of [pkg.main, 'out/renderer/index.html', 'out/xingmang/host.cjs',
    'out/xingmang/panel-preload.cjs', 'out/xingmang/panel/index.html', 'out/xingmang/panel/panel.js']) {
    if (!safe.assertSafeDataFile(path.join(cwd, name), '工作台文件')) throw new Error('工作台构建不完整。')
  }

  // pnpm can link the electron package to its private store inside node_modules.
  // Validate the target, then use the checked absolute binary directly.
  const modules = path.join(cwd, 'node_modules')
  safe.assertNoReparseComponents(modules, '工作台依赖')
  const electron = realpath(path.join(modules, 'electron'))
  const relative = path.relative(modules, electron)
  if (!/^(?:\.pnpm\\electron@[^\\]+\\node_modules\\)?electron$/i.test(relative)) {
    throw new Error('请使用工作台项目内的 Electron。')
  }
  const exe = path.join(electron, 'dist', 'electron.exe')
  if (!safe.assertSafeDataFile(exe, '工作台启动程序')) throw new Error('未找到工作台启动程序。')
  for (const dir of [data, env.ORCA_DEV_USER_DATA_PATH, env.HOME, env.APPDATA, env.LOCALAPPDATA, env.TEMP]) {
    safe.ensureSafeDataDirectory(dir, '工作台开发目录')
  }
  const pid = path.join(data, 'workbench-launch.pid')
  const status = path.join(data, 'launch-status.txt')
  safe.assertSafeDataFile(pid, '进程记录')
  safe.assertSafeDataFile(status, '启动记录')
  return { exe, pid, status }
}

const events = [
  'single-instance', 'Another Orca', 'sharedBotHosts:list', 'uncaughtException', 'Uncaught Exception',
  'crashpad_client', 'render-process-gone', 'EXCEPTION_ACCESS_VIOLATION', 'ERR_MODULE_NOT_FOUND',
  'EADDRINUSE', 'EACCES', 'FATAL:', 'Error: Cannot find module', 'Failed to load URL',
  'app.quit', 'app.exit', 'ENOTFOUND', 'Application error',
]

function launch(cwd) {
  const safe = require('../../.cache/orca-xm/launcher-helpers.cjs')
  const plan = buildLaunchPlan(cwd, os.userInfo().homedir, process.env, safe.resolveWindowsMachinePaths())
  const { exe, pid, status } = prepareLaunch(plan, safe)
  function report(message) {
    try {
      safe.appendSafeUtf8FileSync(status, new Date().toISOString() + ' ' + message + '\n', '启动记录')
    } catch {
      console.error('无法写入工作台启动记录。')
    }
  }
  const child = spawn(exe, [cwd], {
    cwd, env: plan.env, windowsHide: false, stdio: ['ignore', 'ignore', 'pipe'], shell: false,
  })
  child.once('spawn', () => {
    safe.writeAtomicSafeUtf8File(pid, String(child.pid), '进程记录').catch(() => report('pid write failed'))
    report('started pid ' + child.pid)
  })
  // Only fixed event names are safe to persist. stderr may contain user data.
  const pending = new Set(events)
  child.stderr.setEncoding('utf8').on('data', (text) => {
    for (const event of pending) {
      if (text.includes(event)) {
        pending.delete(event)
        report('event ' + event)
      }
    }
  })
  child.once('error', () => {
    report('spawn error')
    console.error('无法启动工作台。')
    process.exitCode = 1
  })
  child.once('exit', (code, signal) => report('exit code=' + code + ' signal=' + signal))
}

if (require.main === module) {
  try {
    if (process.platform !== 'win32') throw new Error()
    launch(parseWorkspace(process.argv.slice(2)))
  } catch (error) {
    console.error(error.message === usage ? usage : '启动失败。请检查 Windows 开发目录、工作台版本和星芒服务构建。')
    process.exitCode = 1
  }
}

module.exports = { parseWorkspace, buildLaunchPlan, prepareLaunch }
