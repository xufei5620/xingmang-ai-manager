// 语音输入的识别库（transcribe-cpp 和它要的 koffi）：打包时把这台平台要的四个包放进
// resources/node_modules，只有 1.0 的包带（跟 dist-panels/ 同一个开关，electron-builder.config.cjs 的 afterPack）。
//
// 为什么放在 app.asar 外面：里面是原生库，系统只会从真的文件加载。写成生产依赖会被 electron-builder
// 连同 koffi 另外十几个平台的包一起塞进 app.asar，所以写在开发依赖里，这里只挑用得到的拷。
//
// 四个包从哪来：版本、地址、SHA-512 全以 package-lock.json 为准。npm ci 只装本机这种架构的预编译包，
// Mac 和 Linux 一台机器要打两种架构，另一种架构的那两个包就按锁文件里的地址从 npm 官方源取，
// SHA-512 对上才用。
//
// 不带的：
// - ggml-vulkan（显卡加速，Windows 上解开 43 MB）：识别只用处理器，少了它照样初始化；
// - 源码、类型声明、文档这些运行时不读的文件。
//
// Windows 另带三个微软 VC++ 运行库。识别库要 14.40 以上的版本（更旧的会在 std::mutex 里崩），客户电脑上
// 可能没有或者太旧，所以放在 transcribe.dll 旁边，系统加载时先找同目录的。来源只认打包这台机器系统目录里
// 微软签过名的那一份（Visual C++ 2015-2022 x64 可再发行组件装的），签名、厂商、版本、架构有一项不对就让
// 打包失败，不从别处找。
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const BINDING_PACKAGE = 'transcribe-cpp'
const FFI_PACKAGE = 'koffi'
const NATIVE_PACKAGES = {
  'win32-x64': '@transcribe-cpp/win32-x64-cpu-vulkan',
  'darwin-arm64': '@transcribe-cpp/darwin-arm64-metal',
  'darwin-x64': '@transcribe-cpp/darwin-x64-cpu',
  'linux-x64': '@transcribe-cpp/linux-x64-cpu-vulkan',
  'linux-arm64': '@transcribe-cpp/linux-arm64-cpu-vulkan',
}
const NATIVE_LIBRARIES = {
  win32: 'transcribe.dll',
  darwin: 'libtranscribe.dylib',
  linux: 'libtranscribe.so',
}
const WINDOWS_RUNTIME_FILES = ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']
const MINIMUM_WINDOWS_RUNTIME = [14, 40]

const REGISTRY_ORIGIN = 'https://registry.npmjs.org'
const MAX_TARBALL_BYTES = 64 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 180_000
const DOWNLOAD_ATTEMPTS = 3

const UNUSED_FILE_PATTERN = /(?:\.d\.[cm]?ts|\.(?:map|md|cc|hh|c|h|cpp|hpp|inc|s|asm|def|cmake|lib|exp|pdb))$/i
const UNUSED_FILE_NAMES = new Set(['build-from-source.mjs', 'cmakelists.txt', 'transcribe-link.json'])
const VULKAN_LIBRARY_PATTERN = /^(?:lib)?ggml-vulkan\b/i
const NATIVE_FILE_PATTERN = /(?:\.(?:dll|dylib|node)|\.so(?:\.\d+)*)$/i

function koffiNativePackage(target) {
  return `@koromix/koffi-${target}`
}

/** 这台平台要的四个包，顺序就是加载的先后；没有识别库的平台返回 null。 */
function speechEnginePackages(platform, arch) {
  const target = `${platform}-${arch}`
  if (!Object.hasOwn(NATIVE_PACKAGES, target)) return null
  return [BINDING_PACKAGE, FFI_PACKAGE, koffiNativePackage(target), NATIVE_PACKAGES[target]]
}

function readJson(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    throw new Error(`读不到${label}：${filePath}`)
  }
}

/** 锁文件里记的版本、地址和 SHA-512。写死的版本、官方源、SHA-512 少一样都不往安装包里放。 */
function readLockedPackage(projectRoot, name) {
  const entry = readJson(path.join(projectRoot, 'package-lock.json'), '锁文件').packages?.[`node_modules/${name}`]
  if (!entry) throw new Error(`package-lock.json 里没有 ${name}`)
  const { version, resolved, integrity } = entry
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`package-lock.json 里 ${name} 的版本不对：${version}`)
  if (typeof resolved !== 'string' || !resolved.startsWith(`${REGISTRY_ORIGIN}/${name}/-/`)) throw new Error(`package-lock.json 里 ${name} 的地址不是 npm 官方源：${resolved}`)
  if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) throw new Error(`package-lock.json 里 ${name} 没有 SHA-512`)
  return { name, version, resolved, integrity }
}

/** npm ci 已经装好、版本又对得上的那一份；没装（另一种架构）返回 null。 */
function resolveInstalledPackage(projectRoot, locked) {
  const directory = path.join(projectRoot, 'node_modules', ...locked.name.split('/'))
  const packageJsonPath = path.join(directory, 'package.json')
  if (!fs.existsSync(packageJsonPath)) return null
  const { version } = readJson(packageJsonPath, `${locked.name} 的 package.json`)
  if (version !== locked.version) throw new Error(`装着的 ${locked.name} 是 ${version}，锁文件是 ${locked.version}，请先 npm ci`)
  return directory
}

function assertIntegrity(bytes, locked) {
  const actual = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (actual !== locked.integrity) throw new Error(`${locked.name} ${locked.version} 的 SHA-512 与锁文件不一致，不能用`)
}

async function readBoundedBody(response, name) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > MAX_TARBALL_BYTES) throw new Error(`${name} 的安装包比预期大得多，已停下`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function downloadLockedTarball(locked, options = {}) {
  const request = options.fetch || fetch
  const wait = options.wait || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)))
  let failure
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    let bytes
    try {
      const response = await request(locked.resolved, { redirect: 'error', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      bytes = await readBoundedBody(response, locked.name)
    } catch (error) {
      failure = error
      if (attempt < DOWNLOAD_ATTEMPTS) await wait(attempt * 5_000)
      continue
    }
    // Outside the retry on purpose: bytes that do not match the lock are never a network hiccup.
    assertIntegrity(bytes, locked)
    return bytes
  }
  throw new Error(`从 npm 官方源取 ${locked.name} ${locked.version} 没成功：${failure instanceof Error ? failure.message : String(failure)}`)
}

function systemTar() {
  return process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : '/usr/bin/tar'
}

function extractTarball(bytes, directory) {
  fs.mkdirSync(directory, { recursive: true })
  const archive = `${directory}.tgz`
  fs.writeFileSync(archive, bytes)
  const result = spawnSync(systemTar(), ['-xzf', archive, '-C', directory, '--strip-components=1'], { encoding: 'utf8', shell: false, windowsHide: true })
  if (result.error || result.status !== 0) {
    throw new Error(`解不开 ${path.basename(archive)}：${result.error?.message || String(result.stderr || '').trim()}`)
  }
  return directory
}

function isUnusedFile(name) {
  return UNUSED_FILE_PATTERN.test(name) || UNUSED_FILE_NAMES.has(name.toLowerCase()) || VULKAN_LIBRARY_PATTERN.test(name)
}

function copyPackage(source, destination) {
  let files = 0
  let bytes = 0
  function visit(from, to) {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const sourcePath = path.join(from, entry.name)
      if (entry.isDirectory()) {
        visit(sourcePath, path.join(to, entry.name))
        continue
      }
      if (!entry.isFile()) throw new Error(`识别库的包里不该有链接：${sourcePath}`)
      if (isUnusedFile(entry.name)) continue
      fs.mkdirSync(to, { recursive: true })
      const target = path.join(to, entry.name)
      fs.copyFileSync(sourcePath, target)
      // npm leaves whatever mode the archive carried; the packaged tree must be readable by everyone and writable by its owner only.
      fs.chmodSync(target, 0o644)
      files += 1
      bytes += fs.statSync(target).size
    }
  }
  visit(source, destination)
  return { files, bytes }
}

const WINDOWS_RUNTIME_INSPECTION = [
  "$ErrorActionPreference = 'Stop'",
  'foreach ($file in ($env:XINGMANG_SPEECH_RUNTIME_FILES -split [char]10)) {',
  '  $version = (Get-Item -LiteralPath $file).VersionInfo',
  '  $signature = Get-AuthenticodeSignature -LiteralPath $file',
  '  [pscustomobject]@{ major = $version.FileMajorPart; minor = $version.FileMinorPart; status = "$($signature.Status)"; subject = "$($signature.SignerCertificate.Subject)" } | ConvertTo-Json -Compress',
  '}',
].join('\n')

/** 每个文件的版本和数字签名，按传进来的顺序。 */
function inspectWindowsRuntimeFiles(files) {
  const env = { ...process.env, XINGMANG_SPEECH_RUNTIME_FILES: files.join('\n') }
  // A PowerShell 7 parent leaves its own module path behind, and Windows PowerShell then cannot load Get-AuthenticodeSignature.
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key]
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_RUNTIME_INSPECTION], {
    encoding: 'utf8', env, shell: false, timeout: 120_000, windowsHide: true,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`读不到 VC++ 运行库的版本和签名：${result.error?.message || String(result.stderr || '').trim()}`)
  }
  return result.stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line))
}

function assertWindowsRuntimeFile(file, details) {
  const [major, minor] = MINIMUM_WINDOWS_RUNTIME
  if (details?.status !== 'Valid' || !/(?:^|,\s*)O=Microsoft Corporation(?:,|$)/.test(details.subject || '')) {
    throw new Error(`${file} 没有有效的微软数字签名，不能放进安装包`)
  }
  if (!Number.isInteger(details.major) || !Number.isInteger(details.minor)
    || details.major < major || (details.major === major && details.minor < minor)) {
    throw new Error(`${file} 是 ${details.major}.${details.minor}，识别库要 ${major}.${minor} 以上：打包这台机器要先装新的 Visual C++ 2015-2022 x64 可再发行组件`)
  }
  if (!readBinaryTargets(file).includes('win32-x64')) throw new Error(`${file} 不是 64 位的`)
}

function copyWindowsRuntime(nativeDirectory, options = {}) {
  const systemDirectory = options.systemDirectory || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  const inspect = options.inspectRuntimeFiles || inspectWindowsRuntimeFiles
  const sources = WINDOWS_RUNTIME_FILES.map((name) => path.join(systemDirectory, name))
  for (const source of sources) {
    if (!fs.statSync(source, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`打包这台机器缺 ${source}：要先装 Visual C++ 2015-2022 x64 可再发行组件`)
    }
  }
  const details = inspect(sources)
  let bytes = 0
  sources.forEach((source, index) => {
    assertWindowsRuntimeFile(source, details[index])
    const target = path.join(nativeDirectory, WINDOWS_RUNTIME_FILES[index])
    fs.copyFileSync(source, target)
    bytes += fs.statSync(target).size
  })
  return { files: sources.length, bytes, version: `${details[0].major}.${details[0].minor}` }
}

const PE_MACHINES = { 0x8664: 'x64', 0xaa64: 'arm64' }
const ELF_MACHINES = { 62: 'x64', 183: 'arm64' }
const MACHO_CPU_TYPES = { 0x01000007: 'x64', 0x0100000c: 'arm64' }

/** 一个原生文件给哪种平台和架构用，写成 win32-x64 这样；认不出返回空。Mac 的通用文件会有两种。 */
function readBinaryTargets(filePath) {
  const handle = fs.openSync(filePath, 'r')
  try {
    const head = Buffer.alloc(4096)
    const size = fs.readSync(handle, head, 0, head.length, 0)
    if (size < 64) return []
    if (head.readUInt32BE(0) === 0x7f454c46) return head[4] === 2 && ELF_MACHINES[head.readUInt16LE(18)] ? [`linux-${ELF_MACHINES[head.readUInt16LE(18)]}`] : []
    if (head.readUInt32LE(0) === 0xfeedfacf) return MACHO_CPU_TYPES[head.readUInt32LE(4)] ? [`darwin-${MACHO_CPU_TYPES[head.readUInt32LE(4)]}`] : []
    if (head.readUInt32BE(0) === 0xcafebabe) {
      const count = Math.min(head.readUInt32BE(4), 8)
      return Array.from({ length: count }, (_, index) => MACHO_CPU_TYPES[head.readUInt32BE(8 + index * 20)]).filter(Boolean).map((arch) => `darwin-${arch}`)
    }
    if (head.toString('latin1', 0, 2) === 'MZ') {
      const offset = head.readUInt32LE(0x3c)
      if (offset + 6 > size || head.toString('latin1', offset, offset + 4) !== 'PE\0\0') return []
      const arch = PE_MACHINES[head.readUInt16LE(offset + 4)]
      return arch ? [`win32-${arch}`] : []
    }
    return []
  } finally {
    fs.closeSync(handle)
  }
}

function listFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name)
    return entry.isDirectory() ? listFiles(entryPath) : [entryPath]
  })
}

/** 识别库里每一个原生文件，给 Mac 逐个核签名用。 */
function listSpeechEngineBinaries(resourcesDirectory) {
  return listFiles(path.join(resourcesDirectory, 'node_modules')).filter((file) => NATIVE_FILE_PATTERN.test(file)).sort()
}

/**
 * 把这台平台要的四个包放进 resourcesDirectory/node_modules。没有识别库的平台直接报错：
 * 安装包只出上面五种，走到别的说明打包配置错了。
 */
async function stageSpeechEngine({ projectRoot, resourcesDirectory, platform, arch, ...options }) {
  const names = speechEnginePackages(platform, arch)
  if (!names) throw new Error(`语音识别库没有 ${platform}-${arch} 的版本`)
  const output = path.join(resourcesDirectory, 'node_modules')
  if (fs.existsSync(output)) throw new Error(`安装包里已经有 ${output}，语音识别库不能盖上去`)
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-speech-engine-'))
  const packages = []
  const totals = { files: 0, bytes: 0 }
  try {
    for (const [index, name] of names.entries()) {
      const locked = readLockedPackage(projectRoot, name)
      const installed = resolveInstalledPackage(projectRoot, locked)
      const directory = installed || extractTarball(await downloadLockedTarball(locked, options), path.join(temporaryRoot, `package-${index}`))
      const copied = copyPackage(directory, path.join(output, ...name.split('/')))
      totals.files += copied.files
      totals.bytes += copied.bytes
      packages.push({ name, version: locked.version, downloaded: !installed })
    }
  } finally {
    await fs.promises.rm(temporaryRoot, { recursive: true, force: true })
  }
  let windowsRuntime = null
  if (platform === 'win32') {
    windowsRuntime = copyWindowsRuntime(path.join(output, ...names[3].split('/')), options)
    totals.files += windowsRuntime.files
    totals.bytes += windowsRuntime.bytes
  }
  return { output, packages, windowsRuntime: windowsRuntime?.version ?? null, ...totals }
}

function requiredFiles(platform, arch) {
  const [binding, ffi, ffiNative, native] = speechEnginePackages(platform, arch)
  return [
    `${binding}/package.json`, `${binding}/dist/index.js`,
    `${ffi}/package.json`, `${ffi}/index.js`,
    `${ffiNative}/package.json`,
    `${native}/package.json`, `${native}/contract.json`, `${native}/${NATIVE_LIBRARIES[platform]}`,
    ...(platform === 'win32' ? WINDOWS_RUNTIME_FILES.map((name) => `${native}/${name}`) : []),
  ]
}

/**
 * 出包后核对。1.0 的包：四个包一个不少、版本跟锁文件一样、没有显卡那份，每个原生文件都是给主程序这种
 * 架构用的（一台 Mac 打两种架构，最容易错的就是装混）。经典界面的包一个都不许带。
 */
function assertPackagedSpeechEngine({ resourcesDirectory, executablePath, enabled, projectRoot }) {
  const output = path.join(resourcesDirectory, 'node_modules')
  if (!enabled) {
    if (fs.existsSync(output)) throw new Error('经典界面的安装包不该带语音识别库（resources/node_modules）')
    return { enabled: false, files: 0, bytes: 0 }
  }
  const [target] = readBinaryTargets(executablePath)
  const [platform, arch] = String(target).split('-')
  const names = speechEnginePackages(platform, arch)
  if (!names) throw new Error(`认不出主程序是哪种平台和架构：${executablePath}`)
  for (const relativePath of requiredFiles(platform, arch)) {
    const stat = fs.lstatSync(path.join(output, ...relativePath.split('/')), { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size === 0) throw new Error(`安装包里的语音识别库缺 ${relativePath}`)
  }
  for (const name of names) {
    const { version } = readJson(path.join(output, ...name.split('/'), 'package.json'), `${name} 的 package.json`)
    const locked = readLockedPackage(projectRoot, name)
    if (version !== locked.version) throw new Error(`安装包里的 ${name} 是 ${version}，锁文件是 ${locked.version}`)
  }
  const files = listFiles(output)
  const allowed = names.map((name) => path.join(output, ...name.split('/')) + path.sep)
  let bytes = 0
  for (const file of files) {
    const relativePath = path.relative(output, file)
    if (!allowed.some((prefix) => file.startsWith(prefix))) throw new Error(`安装包里的语音识别库多了 ${relativePath}`)
    if (VULKAN_LIBRARY_PATTERN.test(path.basename(file))) throw new Error(`安装包不该带显卡那份识别库 ${relativePath}`)
    if (NATIVE_FILE_PATTERN.test(file) && !readBinaryTargets(file).includes(target)) throw new Error(`${relativePath} 不是给 ${target} 用的`)
    bytes += fs.statSync(file).size
  }
  if (!files.some((file) => file.startsWith(allowed[2]) && file.endsWith('.node'))) throw new Error(`安装包里的语音识别库缺 ${names[2]} 的原生文件`)
  return { enabled: true, target, files: files.length, bytes }
}

module.exports = {
  NATIVE_PACKAGES,
  WINDOWS_RUNTIME_FILES,
  assertPackagedSpeechEngine,
  downloadLockedTarball,
  inspectWindowsRuntimeFiles,
  listSpeechEngineBinaries,
  readBinaryTargets,
  readLockedPackage,
  speechEnginePackages,
  stageSpeechEngine,
}
