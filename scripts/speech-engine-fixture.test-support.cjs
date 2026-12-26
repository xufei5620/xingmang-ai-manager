// 语音识别库打包用例共用的假包：只有文件头是真的（平台和架构认得出来），里面没有能运行的代码。
const fs = require('node:fs')
const path = require('node:path')
const { NATIVE_PACKAGES, WINDOWS_RUNTIME_FILES, speechEnginePackages } = require('./stage-speech-engine.cjs')

const NATIVE_FILES = {
  win32: ['transcribe.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu-haswell.dll', 'ggml-vulkan.dll'],
  darwin: ['libtranscribe.dylib', 'libggml.0.dylib'],
  linux: ['libtranscribe.so', 'libggml.so.0', 'libggml-cpu-haswell.so', 'libggml-vulkan.so'],
}

/** The smallest header that names a platform and an architecture, padded so no two targets share bytes. */
function fakeNativeBinary(target) {
  const [platform, arch] = target.split('-')
  const bytes = Buffer.alloc(256)
  bytes.write(target, 200, 'latin1')
  if (platform === 'linux') {
    bytes.writeUInt32BE(0x7f454c46, 0)
    bytes[4] = 2
    bytes[5] = 1
    bytes.writeUInt16LE(arch === 'arm64' ? 183 : 62, 18)
  } else if (platform === 'darwin') {
    bytes.writeUInt32LE(0xfeedfacf, 0)
    bytes.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4)
  } else {
    bytes.write('MZ', 0, 'latin1')
    bytes.writeUInt32LE(0x80, 0x3c)
    bytes.write('PE\0\0', 0x80, 'latin1')
    bytes.writeUInt16LE(arch === 'arm64' ? 0xaa64 : arch === 'ia32' ? 0x14c : 0x8664, 0x84)
  }
  return bytes
}

/** What the published packages carry, by package name, including files a packaged app has no use for. */
function speechEnginePackageFiles(name, version) {
  const packageJson = JSON.stringify({ name, version })
  if (name === 'transcribe-cpp') {
    return { 'package.json': packageJson, 'dist/index.js': 'export {}\n', 'dist/index.d.ts': 'export {}\n', 'README.md': 'readme\n', LICENSE: 'MIT\n', 'scripts/build-from-source.mjs': 'export {}\n' }
  }
  if (name === 'koffi') {
    return { 'package.json': packageJson, 'index.js': 'export {}\n', 'index.cjs': 'module.exports = {}\n', 'lib/native/base.cc': 'int x;\n', 'CMakeLists.txt': 'project(koffi)\n', 'LICENSE.txt': 'MIT\n' }
  }
  const target = Object.keys(NATIVE_PACKAGES).find((candidate) => NATIVE_PACKAGES[candidate] === name || name === `@koromix/koffi-${candidate}`)
  if (name.startsWith('@koromix/')) {
    return { 'package.json': packageJson, 'index.js': 'module.exports = {}\n', [`${target.replace('-', '_')}/koffi.node`]: fakeNativeBinary(target), 'LICENSE.txt': 'MIT\n' }
  }
  return {
    'package.json': packageJson,
    'contract.json': JSON.stringify({ version }),
    'transcribe-link.json': '{}\n',
    'licenses/LICENSE.ggml': 'MIT\n',
    ...Object.fromEntries(NATIVE_FILES[target.split('-')[0]].map((file) => [file, fakeNativeBinary(target)])),
  }
}

function writeFiles(directory, files) {
  for (const [relativePath, contents] of Object.entries(files)) {
    const target = path.join(directory, ...relativePath.split('/'))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, contents)
  }
}

/** resources/node_modules the way a finished package has it. versionOf gives each package's version. */
function writePackagedSpeechEngine(resourcesDirectory, target, versionOf) {
  const [platform, arch] = target.split('-')
  for (const name of speechEnginePackages(platform, arch)) {
    const files = speechEnginePackageFiles(name, versionOf(name))
    const packaged = Object.fromEntries(Object.entries(files).filter(([file]) => !/vulkan|\.d\.ts$|\.md$|\.cc$|CMakeLists|build-from-source|transcribe-link/.test(file)))
    if (platform === 'win32' && name === NATIVE_PACKAGES[target]) {
      for (const file of WINDOWS_RUNTIME_FILES) packaged[file] = fakeNativeBinary(target)
    }
    writeFiles(path.join(resourcesDirectory, 'node_modules', ...name.split('/')), packaged)
  }
}

module.exports = { fakeNativeBinary, speechEnginePackageFiles, writeFiles, writePackagedSpeechEngine }
