// 打好的 1.0 包里，语音识别库真加载得起来吗。
//
// 出包核对只看得见文件齐不齐、签没签：少一个依赖库、koffi 和这一版 Electron 对不上、Mac 的签名或权限
// 不让映射，都要真加载一次才知道，客户那边的样子是「听写点了没反应」。
//
// 做法：把打好的包拷一份到临时目录，只换里面的 app.asar，换成 packaged-speech-engine/ 那几行探测代码。
// 它用包里那份 Electron、包里那份识别库，照正式的办法起识别进程，初始化完就退。不下模型、不开窗口、
// 不碰麦克风、不连网，也不开星芒自己的代码。拿来卖的那份包一个字节都不动。
//
// 换了 app.asar 就过不了完整性校验（asar-tamper-smoke.mjs 守着这条），所以只在副本上让它认新的：
//   - Windows 关掉副本里这一根保险丝，别的保险丝不动。
//   - Mac 把 Info.plist 里登记的哈希换成新的，只重签最外面一层。起识别进程的 Helper 和识别库的每个
//     文件都还是原来的签名和权限，要测的正是它们。
//
// 用法：node e2e/packaged-speech-engine-smoke.mjs <win-unpacked 目录 | 出包目录 | .app>
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { getRawHeader } = require('@electron/asar')
const { flipFuses, FuseV1Options, FuseVersion } = require('@electron/fuses')
const { createSettledPackage } = require('../scripts/asar-fixture.test-support.cjs')
const { readLockedPackage } = require('../scripts/stage-speech-engine.cjs')
const { assertSpeechEngineReport } = require('./packaged-speech-engine/check.cjs')

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const probeDirectory = path.join(repository, 'e2e', 'packaged-speech-engine')
const temporaryPrefix = 'xingmang-speech-engine-smoke-'
const launchTimeoutMs = 120_000

function runCommand(executable, args) {
  const result = spawnSync(executable, args, { encoding: 'utf8', shell: false, maxBuffer: 4 * 1024 * 1024, timeout: 180_000 })
  if (result.error) throw new Error(`无法运行 ${executable}：${result.error.message}`)
  if (result.status !== 0) throw new Error(`${executable} 失败（退出码 ${result.status}）：${(result.stderr || '').trim()}`)
  return result.stdout
}

async function onlyEntry(directory, matches, label) {
  const names = (await fs.readdir(directory, { withFileTypes: true })).filter(matches).map((entry) => entry.name)
  if (names.length !== 1) throw new Error(`${directory} 里必须恰好有一个${label}，实际找到 ${names.length} 个`)
  return path.join(directory, names[0])
}

async function copyWindowsPackage(source, temporaryRoot) {
  const directory = path.join(temporaryRoot, 'win-unpacked')
  await fs.cp(source, directory, { recursive: true })
  const executable = await onlyEntry(directory, (entry) => entry.isFile() && /\.exe$/i.test(entry.name), '主程序')
  return { executable, resources: path.join(directory, 'resources'), application: null }
}

async function copyMacPackage(source, temporaryRoot) {
  const bundle = path.join(temporaryRoot, 'bundle')
  await fs.mkdir(bundle)
  // ditto 保得住扩展属性和框架里的软链，签名才还是原来的。出包目录里取客户下载的那个 ZIP。
  if (source.endsWith('.app')) {
    runCommand('/usr/bin/ditto', [source, path.join(bundle, path.basename(source))])
  } else {
    const archive = await onlyEntry(source, (entry) => entry.name.endsWith(`-${process.arch}.zip`), ` ${process.arch} 的 ZIP`)
    runCommand('/usr/bin/ditto', ['-x', '-k', archive, bundle])
  }
  const application = await onlyEntry(bundle, (entry) => entry.name.endsWith('.app'), '应用')
  const executable = await onlyEntry(path.join(application, 'Contents', 'MacOS'), (entry) => entry.isFile(), '主程序')
  return { executable, resources: path.join(application, 'Contents', 'Resources'), application }
}

async function installProbe(copy) {
  const asar = path.join(copy.resources, 'app.asar')
  await fs.access(asar)
  await fs.rm(asar)
  // 正式的包把读不进压缩档的本机文件放在旁边，探测代码没有这种文件，留着也不会被读。
  await createSettledPackage(probeDirectory, asar)
  if (process.platform === 'win32') {
    await flipFuses(copy.executable, { version: FuseVersion.V1, [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: false })
    return
  }
  const hash = createHash('sha256').update(getRawHeader(asar).headerString).digest('hex')
  const infoPlist = path.join(copy.application, 'Contents', 'Info.plist')
  runCommand('/usr/bin/plutil', ['-replace', 'ElectronAsarIntegrity', '-json',
    JSON.stringify({ 'Resources/app.asar': { algorithm: 'SHA256', hash } }), infoPlist])
  runCommand('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', '--timestamp=none',
    '--entitlements', path.join(repository, 'build', 'entitlements.mac.adhoc.plist'), copy.application])
}

async function runProbe(copy, temporaryRoot) {
  const resultPath = path.join(temporaryRoot, 'result.json')
  const home = path.join(temporaryRoot, 'home')
  await fs.mkdir(home)
  const environment = { ...process.env, HOME: home, USERPROFILE: home }
  // 这几个会让它换一份库、换一种跑法，测的就不是打好的包了。
  for (const name of ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'TRANSCRIBE_LIBRARY']) delete environment[name]
  const child = spawn(copy.executable, [
    `--speech-engine-result=${resultPath}`,
    `--user-data-dir=${path.join(temporaryRoot, 'user-data')}`,
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
  ], { cwd: temporaryRoot, env: environment, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => { output = `${output}${chunk}`.slice(-16 * 1024) })
  }
  let timer
  const ended = await Promise.race([
    new Promise((resolve) => {
      child.once('error', (error) => resolve(`启动不了：${error.message}`))
      child.once('close', (code, signal) => resolve(code === 0 ? null : `退出码 ${code ?? signal}`))
    }),
    new Promise((resolve) => { timer = setTimeout(() => resolve(`${launchTimeoutMs / 1000} 秒还没退出`), launchTimeoutMs) }),
  ])
  clearTimeout(timer)
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    child.kill('SIGKILL')
    await Promise.race([new Promise((resolve) => child.once('close', resolve)), new Promise((resolve) => setTimeout(resolve, 5_000).unref())])
  }
  try {
    return JSON.parse(await fs.readFile(resultPath, 'utf8'))
  } catch {
    throw new Error(`探测程序没有交回结果（${ended ?? '正常退出'}）。它的输出：\n${output.trim() || '（没有）'}`)
  }
}

async function main() {
  const [target, ...rest] = process.argv.slice(2)
  if (!target || rest.length > 0) throw new Error('用法：node e2e/packaged-speech-engine-smoke.mjs <win-unpacked 目录 | 出包目录 | .app>')
  if (process.platform !== 'win32' && process.platform !== 'darwin') throw new Error('这项检查只在 Windows 和 Mac 上做')
  const temporaryRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), temporaryPrefix)))
  try {
    const source = path.resolve(target)
    const copy = process.platform === 'win32' ? await copyWindowsPackage(source, temporaryRoot) : await copyMacPackage(source, temporaryRoot)
    await installProbe(copy)
    const report = await runProbe(copy, temporaryRoot)
    const { engine, runtime } = assertSpeechEngineReport(report, {
      version: readLockedPackage(repository, 'transcribe-cpp').version,
      modulesDirectory: path.join(copy.resources, 'node_modules'),
      platform: process.platform,
    })
    console.log(`打好的包里语音识别库加载成功：${report.version.version}（${report.version.commit}），${process.platform}-${process.arch}`)
    console.log(`  后端：${report.backends.map((backend) => `${backend.deviceType} ${backend.name}`).join('、')}`)
    console.log(`  加载了 ${engine.length} 个识别库文件，都在安装包里：${engine.map((file) => path.basename(file)).join('、')}`)
    if (process.platform === 'win32') console.log(`  微软运行库：${runtime.join('、') || '没有列出来'}`)
    console.log(`  识别进程退出码：${report.exitCode}`)
  } finally {
    // 杀毒软件会在进程退出后再占住几秒刚跑过的程序。
    await fs.rm(temporaryRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
      .catch((error) => console.error(`临时目录没清掉：${error.message}`))
  }
}

await main()
