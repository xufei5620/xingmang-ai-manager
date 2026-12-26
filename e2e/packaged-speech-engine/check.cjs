// 识别进程交回来的结果怎么算过。单独一份，好让用例在没有识别库的机器上也能测。
const path = require('node:path')

function comparable(file, platform) {
  const resolved = platform === 'win32' ? path.win32.normalize(file) : path.posix.normalize(file)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

// 只看文件名：平台包的文件夹自己就叫 cpu-vulkan，看整条路径会把好的也认成显卡后端。
function fileName(file) {
  return file.split(/[\\/]/).at(-1)
}

/** Throws unless the packaged recognizer itself, and nothing else on the machine, was loaded and answered. */
function assertSpeechEngineReport(report, { version, modulesDirectory, platform }) {
  if (report?.error) throw new Error(`打好的包加载不了语音识别库：${report.error}`)
  if (report?.version?.version !== version) {
    throw new Error(`识别库报出来的版本是 ${report?.version?.version ?? '空的'}，应为 ${version}`)
  }
  if (!Array.isArray(report.backends) || !report.backends.some((backend) => backend.deviceType === 'cpu')) {
    throw new Error('识别库没有找到能用的处理器后端')
  }
  const libraries = Array.isArray(report.libraries) ? report.libraries : []
  const engine = libraries.filter((file) => /transcribe|ggml|koffi/i.test(fileName(file)))
  for (const [label, pattern] of [['语音识别库', /^(?:lib)?transcribe\./i], ['koffi', /^koffi\.node$/i]]) {
    if (!engine.some((file) => pattern.test(fileName(file)))) throw new Error(`识别进程里没有加载${label}`)
  }
  const root = `${comparable(modulesDirectory, platform)}${platform === 'win32' ? '\\' : '/'}`
  const outside = engine.filter((file) => !comparable(file, platform).startsWith(root))
  if (outside.length > 0) throw new Error(`识别进程加载了安装包以外的库：${outside.join('、')}`)
  if (engine.some((file) => /vulkan/i.test(fileName(file)))) throw new Error('识别进程加载了显卡后端，安装包里不该有它')
  // 装了运行库的打包机上看不出缺不缺，所以只打出来是从哪里加载的，不拿它判红。
  return { engine, runtime: libraries.filter((file) => /msvcp140|vcruntime140/i.test(fileName(file))) }
}

module.exports = { assertSpeechEngineReport }
