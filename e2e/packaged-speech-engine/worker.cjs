// 识别进程那一头：照正式的办法加载包里的识别库，只初始化，不加载模型。
const { createRequire } = require('node:module')
const path = require('node:path')

function loadedLibraries() {
  // 不去反查网络地址，只要已经加载进来的库的完整路径。
  process.report.excludeNetwork = true
  const { sharedObjects = [] } = process.report.getReport()
  return sharedObjects.filter((file) => /transcribe|ggml|koffi|msvcp140|vcruntime140/i.test(path.basename(file)))
}

async function inspect() {
  const entry = path.join(process.resourcesPath, 'node_modules', 'transcribe-cpp', 'dist', 'index.js')
  const library = createRequire(entry)(entry)
  await library.initialize()
  return {
    version: library.version(),
    backends: await library.getAvailableBackendsAsync(),
    libraries: loadedLibraries(),
  }
}

process.parentPort.on('message', () => process.exit(0))
inspect()
  .catch((error) => ({ error: String(error?.stack || error) }))
  .then((report) => process.parentPort.postMessage(report))
