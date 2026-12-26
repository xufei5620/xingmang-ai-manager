// 只在 packaged-speech-engine-smoke.mjs 里用：装进打好的包的副本，起一个识别进程，把它看到的写进结果文件。
// 起法跟正式的一样：utilityProcess、环境只留几样、工作目录在程序自己的文件夹。不开窗口、不连网、不碰麦克风。
const fs = require('node:fs')
const path = require('node:path')
const { app, utilityProcess } = require('electron')

const resultPath = app.commandLine.getSwitchValue('speech-engine-result')
const allowedVariables = new Set(['systemroot', 'windir', 'systemdrive', 'path', 'temp', 'tmp', 'tmpdir', 'lang', 'lc_all'])

function finish(result) {
  fs.writeFileSync(resultPath, JSON.stringify(result))
  app.exit(0)
}

app.whenReady().then(() => {
  let report = null
  const child = utilityProcess.fork(path.join(__dirname, 'worker.cjs'), [], {
    serviceName: 'Speech recognizer',
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => allowedVariables.has(name.toLowerCase()))),
    execArgv: [],
    cwd: path.dirname(app.getPath('exe')),
    stdio: 'ignore',
  })
  child.on('message', (message) => {
    report = message
    child.postMessage('stop')
  })
  child.on('exit', (code) => {
    finish(report ? { ...report, exitCode: code } : { error: `识别进程没说话就退了，退出码 ${code}` })
  })
}).catch((error) => finish({ error: String(error?.stack || error) }))
