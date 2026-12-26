const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createHash } = require('node:crypto')
const { EventEmitter } = require('node:events')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Readable, Writable } = require('node:stream')
const {
  SOURCE_HOST, PREFIX, CONTENT_TYPE, CACHE_CONTROL, LICENSE_PRODUCT, MODELS, MULTIPART_MIN_BYTES, modelKey, modelSourceUrl, validateStorageUrl, resolveModelUrl,
  synchronizeSpeechModels, safeSpeechModelsSyncFailure, createRuntimeDependencies, createSpeechModelsCosStore, main,
} = require('./sync-speech-models-cos.cjs')
const { PART_BYTES, THRESHOLD_BYTES } = require('./cos-multipart-upload.cjs')
const { checkFailure, createCosStore } = require('./cos-sync-utils.cjs')
const { LICENSE_SETS } = require('./cos-license-files.cjs')

const STORAGE_URL = 'https://cas-bridge.xethub.hf.co/xet-bridge-us/abc/def?X-Amz-Signature=SECRET'

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function content(model) {
  return Buffer.from(`model bytes of ${model.fileName}`)
}

// The real files are 253 MB and 1.2 MB, so the flow runs on small stand-ins with their own digests.
const SMALL_MODELS = MODELS.map((model) => ({ ...model, bytes: content(model).length, sha256: sha256(content(model)) }))

function createFixture({ existing = new Map(), corrupt = new Set() } = {}) {
  const fixture = {
    objects: new Map(existing), files: new Map(), downloads: [], resolved: [], publications: [], readbacks: [], removedFiles: [], removed: [], events: [],
    workDirectory: path.join(os.tmpdir(), 'xingmang-speech-models-cos-test'),
  }
  fixture.dependencies = {
    async createWorkDirectory() { return fixture.workDirectory },
    async removeWorkDirectory(directory) { fixture.removed.push(directory) },
    async removeFile(filePath) { fixture.removedFiles.push(filePath) },
    async resolveModelUrl(model) { fixture.resolved.push(model.fileName); return `${STORAGE_URL}&file=${model.fileName}` },
    async downloadResource(input) {
      fixture.downloads.push(input)
      const model = SMALL_MODELS.find((candidate) => input.url.endsWith(`&file=${candidate.fileName}`))
      const served = corrupt.has(model.fileName) ? Buffer.from('something else') : content(model)
      if (served.length !== input.expectedBytes || sha256(served) !== input.expectedSha256) throw checkFailure('download-mismatch', 'mismatch')
      fixture.files.set(input.filePath, served)
      return { bytes: served.length, sha256: sha256(served) }
    },
  }
  fixture.store = {
    publicUrl(key) { return `https://mock-bucket.cos.ap-shanghai.myqcloud.com/${key}` },
    async inspect(key) {
      const object = fixture.objects.get(key)
      return object ? { bytes: object.bytes.length, sha256: object.sha256, etag: object.etag, contentType: CONTENT_TYPE } : null
    },
    async verifyFile(key, input) {
      fixture.readbacks.push({ key, ...input })
      const object = fixture.objects.get(key)
      if (sha256(object.bytes) !== input.expectedSha256) throw checkFailure('cos-object-mismatch', '桶里的内容对不上')
      return { key }
    },
    async publishFile(key, filePath, input) {
      const bytes = fixture.files.get(filePath) || await fs.readFile(filePath)
      assert.equal(bytes.length, input.expectedBytes)
      assert.equal(sha256(bytes), input.expectedSha256)
      const etag = `"${sha256(bytes).slice(0, 8)}"`
      fixture.objects.set(key, { bytes, sha256: sha256(bytes), etag })
      fixture.publications.push({ key, input })
      return { key, bytes: bytes.length, sha256: sha256(bytes), etag, contentType: input.contentType }
    },
  }
  fixture.run = () => synchronizeSpeechModels({ store: fixture.store, dependencies: fixture.dependencies, models: SMALL_MODELS, progress: (event) => fixture.events.push(event) })
  return fixture
}

function fakeRequest(handler) {
  const calls = []
  return {
    calls,
    requestImpl(url, options, callback) {
      const request = new EventEmitter()
      request.destroyed = false
      request.destroy = () => { request.destroyed = true }
      request.end = () => handler({ request, respond: (statusCode, headers = {}) => callback({ statusCode, headers, destroy() {} }) })
      calls.push({ url: url.href, method: options.method, headers: options.headers, request })
      return request
    },
  }
}

// The bucket behind the real store from cos-sync-utils: it keeps objects in memory and refuses to replace one.
function memoryBucket() {
  const objects = new Map()
  const puts = []
  function answer(callback, status, body, headers) {
    const response = Readable.from(body.length ? [body] : [])
    Object.assign(response, { statusCode: status, headers, complete: false })
    response.on('end', () => { response.complete = true })
    callback(response)
  }
  function requestImpl(url, options, callback) {
    const chunks = []
    const request = new Writable({ write(chunk, encoding, done) { chunks.push(Buffer.from(chunk)); done() } })
    request.on('finish', () => {
      const key = decodeURIComponent(url.pathname.slice(1))
      const object = objects.get(key)
      if (options.method === 'PUT') {
        assert.equal(options.headers['x-cos-forbid-overwrite'], 'true')
        if (object) return answer(callback, 409, Buffer.alloc(0), {})
        puts.push(key)
        objects.set(key, { body: Buffer.concat(chunks), contentType: options.headers['content-type'], sha256: options.headers['x-cos-meta-sha256'] })
        return answer(callback, 200, Buffer.alloc(0), { 'content-length': '0' })
      }
      if (!object) return answer(callback, 404, Buffer.alloc(0), {})
      return answer(callback, 200, options.method === 'HEAD' ? Buffer.alloc(0) : object.body, { 'content-type': object.contentType,
        'content-length': String(object.body.length), etag: '"0123456789abcdef"', 'x-cos-meta-sha256': object.sha256 })
    })
    return request
  }
  return { objects, puts, requestImpl }
}

test('both models are pinned to one commit, one size and one checksum, and keep the names the client asks for', () => {
  // electron/speech/model-files.ts holds the same names, sizes and digests; the revision and the digest
  // are what upstream's own catalog pins (vendor/orca speech-model-gguf-downloads.ts, model-download-catalog.ts).
  assert.deepEqual(MODELS.map(({ fileName, bytes, sha256: digest }) => [fileName, bytes, digest]), [
    ['SenseVoiceSmall-Q8_0.gguf', 252_684_608, '6c759ee4c9748c9b3f7a5a60ca74f0f7e685fb9d45d1378fce7cfd62f59adf29'],
    ['silero-vad-v6.2-F32.gguf', 1_241_056, '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6'],
  ])
  assert.deepEqual(MODELS.map(modelSourceUrl), [
    'https://huggingface.co/handy-computer/SenseVoiceSmall-gguf/resolve/4a08b8e900b38a977e32eb08d5d0697d6e72ba04/SenseVoiceSmall-Q8_0.gguf',
    'https://huggingface.co/handy-computer/silero-vad-v6.2-gguf/resolve/97bbd75179f535e4708bccdf61e9278b8b60dfc7/silero-vad-v6.2-F32.gguf',
  ])
  assert.deepEqual(MODELS.map(modelKey), ['xingmang/offline/speech/1/SenseVoiceSmall-Q8_0.gguf', 'xingmang/offline/speech/1/silero-vad-v6.2-F32.gguf'])
  // A branch name would let the source change under a pinned digest; only a full commit is accepted here.
  for (const model of MODELS) assert.match(model.revision, /^[0-9a-f]{40}$/)
})

test('an empty bucket gets the license texts first and then each model, checked before and after the upload', async () => {
  const fixture = createFixture()
  const result = await fixture.run()
  assert.deepEqual(result, { prefix: PREFIX, files: SMALL_MODELS.map((model) => ({ file: model.fileName, bytes: model.bytes, state: 'uploaded' })) })
  const licenses = LICENSE_SETS[LICENSE_PRODUCT].files
  assert.deepEqual(fixture.publications.map(({ key }) => key.replace(/sha256-[0-9a-f]{64}/, 'sha256')), [
    ...licenses.map((name) => `${PREFIX}/licenses/sha256/${name}`), ...SMALL_MODELS.map(modelKey),
  ])
  for (const [index, download] of fixture.downloads.entries()) {
    assert.deepEqual(download.allowedHosts, ['cas-bridge.xethub.hf.co'])
    assert.equal(download.maxBytes, SMALL_MODELS[index].bytes)
    assert.equal(download.expectedSha256, SMALL_MODELS[index].sha256)
  }
  for (const { input } of fixture.publications.slice(licenses.length)) {
    assert.equal(input.contentType, CONTENT_TYPE)
    assert.equal(input.cacheControl, CACHE_CONTROL)
  }
  assert.ok(fixture.publications.every(({ input }) => input.overwrite === undefined))
  assert.deepEqual(fixture.removed, [fixture.workDirectory])
  assert.equal(fixture.removedFiles.length, 2)
  // The redirect target carries a signature that must not reach a public log.
  assert.doesNotMatch(JSON.stringify(fixture.events), /SECRET|hf\.co|X-Amz/)
})

test('a second run reads the whole objects back and neither downloads nor uploads a model', async () => {
  const first = createFixture()
  await first.run()
  const second = createFixture({ existing: first.objects })
  const result = await second.run()
  assert.deepEqual(result.files.map(({ state }) => state), ['present', 'present'])
  assert.deepEqual(second.readbacks.map(({ key }) => key), SMALL_MODELS.map(modelKey))
  assert.deepEqual(second.resolved, [])
  assert.deepEqual(second.downloads, [])
  assert.equal(second.publications.some(({ key }) => key.endsWith('.gguf')), false)
})

test('an object of the same name with other contents is left alone and stops the run', async () => {
  const [model] = SMALL_MODELS
  const sameSize = Buffer.alloc(model.bytes, 0x61)
  for (const bytes of [Buffer.from('short'), sameSize]) {
    // Its own stored checksum claims to be right: only the bytes read back decide.
    const planted = { bytes, sha256: model.sha256, etag: '"planted"' }
    const fixture = createFixture({ existing: new Map([[modelKey(model), planted]]) })
    await assert.rejects(fixture.run(), (error) => {
      const failure = safeSpeechModelsSyncFailure(error)
      return failure.stage === 'cos-check-existing' && failure.file === model.fileName && failure.failure.code === 'cos-object-mismatch'
    })
    assert.equal(fixture.objects.get(modelKey(model)), planted)
    assert.deepEqual(fixture.downloads, [])
    assert.deepEqual(fixture.removed, [fixture.workDirectory])
  }
})

test('with the real bucket store a first run uploads, a second changes nothing and a planted object stops the run', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'xingmang-speech-models-cos-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const bucket = memoryBucket()
  // Not real credentials: the memory bucket never checks them and nothing leaves the process.
  const store = createCosStore({ bucket: 'xingmang-downloads-1342302199', region: 'ap-shanghai', secretId: 'EXAMPLEONLYID', secretKey: 'EXAMPLEONLYKEY' }, { requestImpl: bucket.requestImpl, sleep: async () => {} })
  const dependencies = {
    ...createFixture().dependencies,
    async createWorkDirectory() { return directory },
    async downloadResource(input) {
      const model = SMALL_MODELS.find((candidate) => input.url.endsWith(`&file=${candidate.fileName}`))
      await fs.writeFile(input.filePath, content(model))
      return { bytes: model.bytes, sha256: model.sha256 }
    },
  }
  const run = () => synchronizeSpeechModels({ store, dependencies, models: SMALL_MODELS })
  assert.deepEqual((await run()).files.map(({ state }) => state), ['uploaded', 'uploaded'])
  const uploaded = [...bucket.puts]
  assert.equal(uploaded.length, LICENSE_SETS[LICENSE_PRODUCT].files.length + SMALL_MODELS.length)
  assert.deepEqual((await run()).files.map(({ state }) => state), ['present', 'present'])
  assert.deepEqual(bucket.puts, uploaded)
  const planted = { ...bucket.objects.get(modelKey(SMALL_MODELS[0])), body: Buffer.alloc(SMALL_MODELS[0].bytes, 0x61) }
  bucket.objects.set(modelKey(SMALL_MODELS[0]), planted)
  await assert.rejects(run(), (error) => safeSpeechModelsSyncFailure(error).stage === 'cos-check-existing')
  assert.equal(bucket.objects.get(modelKey(SMALL_MODELS[0])), planted)
  assert.deepEqual(bucket.puts, uploaded)
})

test('a download that does not match the pinned size or checksum is never uploaded', async () => {
  const fixture = createFixture({ corrupt: new Set([SMALL_MODELS[0].fileName]) })
  await assert.rejects(fixture.run(), (error) => safeSpeechModelsSyncFailure(error).failure.code === 'download-mismatch')
  assert.equal(fixture.publications.some(({ key }) => key.endsWith('.gguf')), false)
  const lying = createFixture()
  lying.dependencies.downloadResource = async () => ({ bytes: SMALL_MODELS[0].bytes, sha256: '0'.repeat(64) })
  await assert.rejects(lying.run(), /写死的对不上/)
  assert.equal(lying.publications.some(({ key }) => key.endsWith('.gguf')), false)
})

test('the bucket must read back and HEAD exactly what was checked before a model counts as done', async () => {
  const readback = createFixture()
  const publish = readback.store.publishFile
  readback.store.publishFile = async (key, ...rest) => ({ ...await publish(key, ...rest), ...(key.endsWith('.gguf') ? { sha256: '0'.repeat(64) } : {}) })
  await assert.rejects(readback.run(), /桶里回读的模型和写死的对不上/)
  const head = createFixture()
  const inspect = head.store.inspect
  head.store.inspect = async (key) => { const value = await inspect(key); return value && key.endsWith('.gguf') ? { ...value, etag: '"other"' } : value }
  await assert.rejects(head.run(), /传完以后桶里查到的模型和回读核过的不一致/)
})

test('the source is found through one redirect to Hugging Face storage, reading headers only', async () => {
  const [model] = MODELS
  const redirected = fakeRequest(({ respond }) => respond(302, { location: STORAGE_URL }))
  assert.equal(await resolveModelUrl(model, redirected), STORAGE_URL)
  assert.deepEqual(redirected.calls.map(({ url, method }) => [url, method]), [[modelSourceUrl(model), 'GET']])
  assert.equal(redirected.calls[0].request.destroyed, true, 'the body is never read')
  assert.deepEqual(Object.keys(redirected.calls[0].headers).sort(), ['accept-encoding', 'user-agent'])
  const direct = fakeRequest(({ respond }) => respond(200))
  assert.equal(await resolveModelUrl(model, direct), modelSourceUrl(model))
  for (const [status, location] of [
    [404, undefined],
    [302, undefined],
    [206, STORAGE_URL],
    [302, '/api/resolve-cache/models/x'],
    [302, STORAGE_URL.replace('https:', 'http:')],
    [302, STORAGE_URL.replace('hf.co', 'hf.co.evil.example')],
    [302, STORAGE_URL.replace('hf.co', 'evilhf.co')],
    [302, 'https://hf.co/x'],
    [302, 'https://user:password@cdn-lfs.hf.co/x'],
    [302, 'https://cdn-lfs.hf.co:8443/x'],
  ]) {
    await assert.rejects(resolveModelUrl(model, fakeRequest(({ respond }) => respond(status, { location }))), /模型/, `${status} ${location}`)
  }
  const failing = fakeRequest(({ request }) => request.emit('error', new Error('ECONNRESET at C:\\secret')))
  await assert.rejects(resolveModelUrl(model, failing), (error) => error.message === '模型来源连不上')
  const silent = fakeRequest(() => {})
  await assert.rejects(resolveModelUrl(model, { ...silent, headerTimeoutMs: 5 }), /响应头超时/)
  await assert.rejects(resolveModelUrl(model, { headerTimeoutMs: 60_000 }), /超时配置无效/)
})

test('storage hosts are Hugging Face\'s own, whichever one it answers with', () => {
  for (const host of ['cas-bridge.xethub.hf.co', 'cdn-lfs-us-1.hf.co', 'us.aws.cdn.hf.co', 'cdn-lfs.huggingface.co']) assert.equal(validateStorageUrl(`https://${host}/a?b=c`).hostname, host)
  assert.throws(() => validateStorageUrl('not a url'), /格式无效/)
  assert.equal(SOURCE_HOST, 'huggingface.co')
})

test('the bucket store splits both files from one part up, so neither goes up on a single slow connection', () => {
  assert.equal(MULTIPART_MIN_BYTES, PART_BYTES)
  assert.ok(MODELS.every(({ bytes }) => bytes >= MULTIPART_MIN_BYTES))
  assert.ok(MODELS[1].bytes < THRESHOLD_BYTES)
  const created = []
  const store = {}
  const config = { bucket: 'bucket-1250000000' }
  assert.equal(createSpeechModelsCosStore({ createCosStore(value, options) { created.push([value, options]); return store } }, config), store)
  assert.deepEqual(created, [[config, { multipartMinBytes: PART_BYTES }]])
})

test('the runtime only ever deletes its own temporary directory, and takes no argument', async () => {
  const dependencies = createRuntimeDependencies({ downloadResource: async () => ({}) })
  const directory = await dependencies.createWorkDirectory()
  assert.match(path.basename(directory), /^xingmang-speech-models-cos-/)
  await fs.writeFile(path.join(directory, 'leftover'), 'x')
  await dependencies.removeWorkDirectory(directory)
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' })
  await assert.rejects(dependencies.removeWorkDirectory(os.tmpdir()), /拒绝删除/)
  await assert.rejects(dependencies.removeWorkDirectory(path.join(os.tmpdir(), 'xingmang-claude-cos-other')), /拒绝删除/)
  await assert.rejects(main(['--revision=main']), /不接受参数/)
})
