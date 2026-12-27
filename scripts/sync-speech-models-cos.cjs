const fs = require('node:fs/promises')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { checkFailure, safeSyncFailure } = require('./cos-sync-utils.cjs')
const { PART_BYTES } = require('./cos-multipart-upload.cjs')
const { publishLicense, readLicenseFiles } = require('./cos-license-files.cjs')

// 语音输入要用两个模型文件：把说的话认成字的 SenseVoiceSmall（约 253 MB）和听出有没有人在说话的
// Silero VAD（约 1.2 MB）。它们不随安装包，客户第一次用时才下，国内直接去 Hugging Face 下不动，
// 所以原样搬进星芒的腾讯云存储桶，客户端只从桶里下。
//
// 模型不会自己变，这条只手动跑：来源的修订号、大小、SHA-256 全写死在下面，要换模型就改这里、
// 换一个新的目录号（REVISION），旧目录不动，老版本的客户端还在用。
//
// Trust: every byte is held to the SHA-256 below, so where it was downloaded from decides nothing
// but availability. Hugging Face answers a file with one redirect to its storage, so exactly that
// one hop is followed, only from the two pinned URLs and only to a host of its own; everything after
// it goes through cos-sync-utils, which refuses redirects. Nothing downloaded is executed, and an
// object that already exists is compared and never overwritten.

const SOURCE_HOST = 'huggingface.co'
const REVISION = 1
const PREFIX = `xingmang/offline/speech/${REVISION}`
const CONTENT_TYPE = 'application/octet-stream'
const CACHE_CONTROL = 'public, max-age=31536000, immutable'
const USER_AGENT = 'offline-package-sync/1'
const LICENSE_PRODUCT = 'speech-models'
const WORK_PREFIX = 'xingmang-speech-models-cos-'
const MAX_MODEL_BYTES = 512 * 1024 * 1024
// 1 MiB 起就分块并行传：GitHub 的机器往上海一条连接只有几十 KB/s，见 docs/COS-SYNC.md「大包分块上传」。
const MULTIPART_MIN_BYTES = PART_BYTES
// The storage hosts behind the redirect change over time, but all of them are Hugging Face's own.
const STORAGE_HOST = /^(?:[a-z0-9-]{1,63}\.){1,4}(?:hf\.co|huggingface\.co)$/

// 位置、大小、SHA-256 和客户端 electron/speech/model-files.ts 是同一份，两边要一起改。
const MODELS = Object.freeze([
  Object.freeze({
    fileName: 'SenseVoiceSmall-Q8_0.gguf',
    repository: 'handy-computer/SenseVoiceSmall-gguf',
    revision: '4a08b8e900b38a977e32eb08d5d0697d6e72ba04',
    bytes: 252684608,
    sha256: '6c759ee4c9748c9b3f7a5a60ca74f0f7e685fb9d45d1378fce7cfd62f59adf29',
  }),
  Object.freeze({
    fileName: 'silero-vad-v6.2-F32.gguf',
    repository: 'handy-computer/silero-vad-v6.2-gguf',
    revision: '97bbd75179f535e4708bccdf61e9278b8b60dfc7',
    bytes: 1241056,
    sha256: '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6',
  }),
])
const stageFailures = new WeakMap()

function modelKey(model) {
  return `${PREFIX}/${model.fileName}`
}

function modelSourceUrl(model) {
  return `https://${SOURCE_HOST}/${model.repository}/resolve/${model.revision}/${model.fileName}`
}

/** The one place a pinned model URL may redirect to: an https address on Hugging Face's own storage. */
function validateStorageUrl(value) {
  let url
  try { url = new URL(value) } catch { throw checkFailure('source-url-rejected', '模型文件跳转的地址格式无效') }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || !STORAGE_HOST.test(url.hostname)) {
    throw checkFailure('source-url-rejected', '模型文件跳到了 Hugging Face 以外的地址')
  }
  return url
}

/**
 * 只读响应头里那一跳：拿到头就断开，不收正文。直接回 200 的（没有放进大文件存储）就用原地址下。
 * 跳转地址带着有时限的签名，只交给紧接着的那次下载，不进日志。
 */
function resolveModelUrl(model, options = {}) {
  const sourceUrl = modelSourceUrl(model)
  const timeoutMs = options.headerTimeoutMs ?? 30_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) return Promise.reject(new Error('模型来源响应头超时配置无效'))
  return new Promise(function (resolve, reject) {
    let request
    let settled = false
    const timer = setTimeout(function () { fail(checkFailure('source-url-rejected', '模型来源响应头超时')) }, timeoutMs)
    function finish(action, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      action(value)
      if (request) request.destroy()
    }
    function fail(error) { finish(reject, error) }
    try {
      request = (options.requestImpl || https.request)(new URL(sourceUrl), { method: 'GET', headers: { 'accept-encoding': 'identity', 'user-agent': USER_AGENT }, agent: false, maxHeaderSize: 16 * 1024 }, function (response) {
        const status = response.statusCode
        const location = response.headers?.location
        response.destroy()
        if (status === 200) { finish(resolve, sourceUrl); return }
        if (![301, 302, 303, 307, 308].includes(status) || typeof location !== 'string') {
          fail(checkFailure('source-url-rejected', '模型来源没有给出文件，也没有跳到存储地址'))
          return
        }
        try { finish(resolve, validateStorageUrl(location).href) } catch (error) { fail(error) }
      })
      request.on('error', function () { fail(checkFailure('source-url-rejected', '模型来源连不上')) })
      request.end()
    } catch { fail(checkFailure('source-url-rejected', '模型来源连不上')) }
  })
}

function safeSpeechModelsSyncFailure(error) {
  const failure = stageFailures.get(error)
  if (!failure) return { stage: 'setup', failure: { code: 'operation-failed' } }
  return { ...failure.context, failure: safeSyncFailure(failure.error) }
}

function createStageRunner(progress) {
  function emit(value) {
    if (typeof progress === 'function') {
      try { progress(value) } catch {}
    }
  }
  return async function (stage, input, operation) {
    const started = performance.now()
    const context = { stage, ...input }
    function report(event, extra = {}) {
      emit({ event, ...context, elapsedMs: Math.round(performance.now() - started), ...extra })
    }
    function transfer(value) {
      const safe = {}
      if (['GET', 'HEAD', 'PUT'].includes(value?.method)) safe.method = value.method
      if (['upload-body', 'response-headers', 'response-body', 'complete'].includes(value?.phase)) safe.transferPhase = value.phase
      for (const name of ['transferredBytes', 'expectedBytes']) {
        if (Number.isSafeInteger(value?.[name]) && value[name] >= 0 && value[name] <= MAX_MODEL_BYTES) safe[name === 'expectedBytes' ? 'transferExpectedBytes' : name] = value[name]
      }
      report('transfer', safe)
    }
    report('stage-start')
    try {
      const result = await operation(transfer)
      report('stage-complete')
      return result
    } catch (error) {
      // Raw exceptions stay in memory; the log gets only what safeSyncFailure rebuilds.
      const wrapped = new Error(error instanceof Error ? error.message : '语音模型同步阶段失败')
      stageFailures.set(wrapped, { error, context })
      report('stage-failed', { diagnostic: safeSpeechModelsSyncFailure(wrapped) })
      throw wrapped
    }
  }
}

async function synchronizeSpeechModels({ store, dependencies, progress, models = MODELS }) {
  const stage = createStageRunner(progress)
  // 许可先上：两份许可都要求文字和署名跟着模型走，模型不能先一个人放在桶里。
  const licenseFiles = await stage('license-read', {}, function () { return readLicenseFiles(LICENSE_PRODUCT) })
  await publishLicense({ stage, store, prefix: PREFIX, product: LICENSE_PRODUCT, files: licenseFiles })
  const workDirectory = await stage('prepare-temp', {}, function () { return dependencies.createWorkDirectory() })
  let primaryError
  try {
    const files = []
    for (const [index, model] of models.entries()) {
      const key = modelKey(model)
      const context = { file: model.fileName, expectedBytes: model.bytes }
      const present = await stage('cos-check-existing', context, async function (onProgress) {
        const existing = await store.inspect(key)
        if (!existing) return false
        // The name carries no checksum, so the whole object is read back before it counts as the same
        // file. Anything else under the name is left alone for a person to look at.
        if (existing.bytes !== model.bytes) throw checkFailure('cos-object-mismatch', '桶里已有同名文件，大小对不上；没有覆盖它，请人工核对')
        await store.verifyFile(key, { expectedBytes: model.bytes, expectedSha256: model.sha256, contentType: CONTENT_TYPE, onProgress })
        return true
      })
      if (present) {
        files.push({ file: model.fileName, bytes: model.bytes, state: 'present' })
        continue
      }
      const filePath = path.join(workDirectory, `model-${index}.gguf`)
      const downloadUrl = await stage('source-resolve', context, function () { return dependencies.resolveModelUrl(model) })
      await stage('source-download', context, async function (onProgress) {
        const result = await dependencies.downloadResource({ url: downloadUrl, filePath, allowedHosts: [new URL(downloadUrl).hostname], maxBytes: model.bytes,
          expectedBytes: model.bytes, expectedSha256: model.sha256, headers: { accept: 'application/octet-stream', 'user-agent': USER_AGENT }, onProgress })
        if (!result || result.bytes !== model.bytes || result.sha256 !== model.sha256) throw checkFailure('download-mismatch', '下载的模型大小或校验值和写死的对不上')
      })
      const published = await stage('cos-publish', context, async function (onProgress) {
        const result = await store.publishFile(key, filePath, { expectedBytes: model.bytes, expectedSha256: model.sha256, contentType: CONTENT_TYPE, cacheControl: CACHE_CONTROL, onProgress })
        if (!result || result.bytes !== model.bytes || result.sha256 !== model.sha256) throw checkFailure('cos-object-mismatch', '桶里回读的模型和写死的对不上')
        return result
      })
      await stage('cos-head', context, async function () {
        const head = await store.inspect(key)
        if (!head || head.bytes !== model.bytes || typeof head.etag !== 'string' || head.etag !== published.etag) throw checkFailure('cos-object-mismatch', '传完以后桶里查到的模型和回读核过的不一致')
      })
      await dependencies.removeFile(filePath)
      files.push({ file: model.fileName, bytes: model.bytes, state: 'uploaded' })
    }
    return { prefix: PREFIX, files }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    try { await stage('cleanup-temp', {}, function () { return dependencies.removeWorkDirectory(workDirectory) }) } catch (error) {
      if (!primaryError) throw error
    }
  }
}

function createRuntimeDependencies(common) {
  return {
    downloadResource: common.downloadResource,
    resolveModelUrl: function (model) { return resolveModelUrl(model) },
    removeFile: function (filePath) { return fs.rm(filePath, { force: true }) },
    createWorkDirectory: async function () { return fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), WORK_PREFIX)) },
    removeWorkDirectory: async function (directory) {
      const resolved = path.resolve(directory)
      if (path.dirname(resolved) !== await fs.realpath(os.tmpdir()) || !path.basename(resolved).startsWith(WORK_PREFIX)) throw checkFailure('temp-path-rejected', '拒绝删除语音模型同步临时目录以外的路径')
      await fs.rm(resolved, { recursive: true, force: true })
    },
  }
}

function createSpeechModelsCosStore(common, config) {
  return common.createCosStore(config, { multipartMinBytes: MULTIPART_MIN_BYTES })
}

async function main(argv = process.argv.slice(2)) {
  if (argv.length > 0) throw checkFailure('platform-invalid', 'sync-speech-models-cos.cjs 不接受参数：要搬哪两个文件写死在脚本里')
  const common = require('./cos-sync-utils.cjs')
  const config = common.readCosConfiguration(process.env)
  const result = await synchronizeSpeechModels({ store: createSpeechModelsCosStore(common, config), dependencies: createRuntimeDependencies(common),
    progress: function (event) { console.log(`[speech-models-sync] ${JSON.stringify(event)}`) } })
  console.log(JSON.stringify(result))
}

if (require.main === module) {
  main().catch(function (error) {
    console.error(`语音模型同步失败；安全诊断：${JSON.stringify(safeSpeechModelsSyncFailure(error))}`)
    process.exitCode = 1
  })
}

module.exports = { SOURCE_HOST, PREFIX, CONTENT_TYPE, CACHE_CONTROL, LICENSE_PRODUCT, MODELS, MULTIPART_MIN_BYTES, modelKey, modelSourceUrl, validateStorageUrl, resolveModelUrl,
  synchronizeSpeechModels, safeSpeechModelsSyncFailure, createRuntimeDependencies, createSpeechModelsCosStore, main }
