const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const http = require('node:http')
const { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, writeFile, rm, symlink } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const test = require('node:test')
const zlib = require('node:zlib')
// Independent decoders for the previews the server makes with its own encoders. These two come with
// Playwright (already a dev dependency) through an internal path; if a Playwright upgrade moves it,
// the require fails loudly here rather than the previews going unchecked.
const { PNG, jpegjs } = require('playwright-core/lib/utilsBundle')

const scriptsRoot = path.resolve(__dirname, '..', 'bundled-skills', 'xingmang-ai', 'scripts')
const serverPath = path.join(scriptsRoot, 'mcp-server.mjs')
const fixture = Buffer.from('fixture-image').toString('base64')
const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-png-body')])

function createLineReader(child) {
  let pending = ''
  const lines = []
  const waiters = []
  child.stdout.on('data', (chunk) => {
    pending += chunk.toString('utf8')
    let index
    while ((index = pending.indexOf('\n')) >= 0) {
      const line = JSON.parse(pending.slice(0, index))
      pending = pending.slice(index + 1)
      const waiter = waiters.shift()
      if (waiter) waiter(line)
      else lines.push(line)
    }
  })
  return function next() {
    if (lines.length) return Promise.resolve(lines.shift())
    return new Promise((resolve) => waiters.push(resolve))
  }
}

// A reference picture gets 60 seconds to upload. A test cannot wait that long, so the child process
// gets a setTimeout that turns exactly that delay into a short one; every other timer is untouched.
function fastUploadLimitSource(limitMs) {
  return shortTimerSource(60000, limitMs)
}

// The whole request gets 5 minutes. Same stand-in, for that delay.
function fastRequestLimitSource(limitMs) {
  return shortTimerSource(300000, limitMs)
}

// A link that is not ready yet is asked again after 2, 5, 10 and 20 seconds. Same stand-in, for those delays.
function fastDownloadRetrySource(delayMs) {
  return `const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = function (callback, delay, ...rest) {
  return realSetTimeout(callback, [2000, 5000, 10000, 20000].includes(delay) ? ${delayMs} : delay, ...rest)
}
`
}

function shortTimerSource(realMs, testMs) {
  return `const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = function (callback, delay, ...rest) {
  return realSetTimeout(callback, delay === ${realMs} ? ${testMs} : delay, ...rest)
}
`
}

/**
 * Starts a fake relay and the MCP server against it. `respond` receives the
 * request and decides the reply, so each test can script its own relay.
 */
async function withServer(config, respond, run, options = {}) {
  // The server reports the real path of where it saved the image, and macOS tmpdir sits behind a symlink.
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'xingmang-image-mcp-')))
  const configPath = path.join(root, 'config.json')
  // The server saves every finished image. It gets a working directory and a home of its own, so
  // nothing lands in this repository or in the real pictures folder of whoever runs the tests.
  const home = path.join(root, 'home')
  const work = path.join(root, 'work')
  await mkdir(home)
  await mkdir(work)
  const requests = []
  const held = []
  const httpServer = http.createServer((req, res) => {
    // A relay that never reads the upload: the sockets fill up and the body cannot be sent in full.
    if (options.stall) return void requests.push({ url: req.url })
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const request = {
        url: req.url,
        authorization: req.headers.authorization,
        googleKey: req.headers['x-goog-api-key'],
        userAgent: req.headers['user-agent'],
        originalUrl: req.headers['x-test-original-url'],
        contentType: req.headers['content-type'] || '',
        body: Buffer.concat(chunks),
      }
      requests.push(request)
      // The server gave up on this request before it was answered: what a cancelled call looks like from the relay.
      res.on('close', () => { if (!res.writableFinished) request.dropped = true })
      const reply = respond(request)
      // A test that returns nothing drops the connection without an answer.
      if (!reply) return void req.socket.destroy()
      // `never` keeps the connection open without ever answering: an image that is still being drawn.
      if (reply.never) return
      function send() {
        // `raw` is an answer that is not JSON: the image behind a link, or a redirect with its own headers.
        if (reply.raw) {
          res.writeHead(reply.status, reply.headers ?? {})
          return void res.end(reply.raw)
        }
        res.writeHead(reply.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(reply.body))
      }
      if (options.holdUntil) {
        // Nothing is answered until this many requests are waiting: only a server that draws them at the
        // same time ever gets there.
        held.push(send)
        if (held.length >= options.holdUntil) for (const release of held.splice(0)) release()
      } else if (options.replyDelayMs) setTimeout(send, options.replyDelayMs)
      else send()
    })
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const port = httpServer.address().port
  await writeFile(configPath, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, ...config }))
  let entry = options.serverPath ?? serverPath
  if (options.withoutHelpers) {
    // A skill folder that holds the server alone, as after a customer deleted or edited the other scripts.
    await mkdir(path.join(root, 'scripts'))
    entry = path.join(root, 'scripts', 'mcp-server.mjs')
    await copyFile(serverPath, entry)
  }
  const argv = [entry]
  if (options.uploadLimitMs) {
    const timerPath = path.join(root, 'fast-upload-limit.mjs')
    await writeFile(timerPath, fastUploadLimitSource(options.uploadLimitMs))
    argv.unshift('--import', pathToFileURL(timerPath).href)
  }
  if (options.requestLimitMs) {
    const timerPath = path.join(root, 'fast-request-limit.mjs')
    await writeFile(timerPath, fastRequestLimitSource(options.requestLimitMs))
    argv.unshift('--import', pathToFileURL(timerPath).href)
  }
  if (options.downloadRetryMs) {
    const timerPath = path.join(root, 'fast-download-retry.mjs')
    await writeFile(timerPath, fastDownloadRetrySource(options.downloadRetryMs))
    argv.unshift('--import', pathToFileURL(timerPath).href)
  }
  if (options.progressEveryMs) {
    // Progress goes out every 10 seconds. A test gets an interval that turns exactly that period into a short one.
    const timerPath = path.join(root, 'fast-progress.mjs')
    await writeFile(timerPath, `const realSetInterval = globalThis.setInterval
globalThis.setInterval = function (callback, delay, ...rest) {
  return realSetInterval(callback, delay === 10000 ? ${options.progressEveryMs} : delay, ...rest)
}
`)
    argv.unshift('--import', pathToFileURL(timerPath).href)
  }
  if (options.mockFetch) {
    // Intercept every fetch before loading the MCP module. Production-looking
    // test origins must never reach DNS, TLS or a real account backend.
    const preloadPath = path.join(root, 'mock-fetch.mjs')
    await writeFile(preloadPath, `const originalFetch = globalThis.fetch
globalThis.fetch = function (input, init) {
  const originalUrl = new URL(input)
  return originalFetch(${JSON.stringify(`http://127.0.0.1:${port}`)} + originalUrl.pathname, {
    ...init, headers: { ...init.headers, 'x-test-original-url': originalUrl.href },
  })
}
`)
    argv.unshift('--import', pathToFileURL(preloadPath).href)
  }
  if (options.clock) {
    // The file name carries the second the image was saved in. A test that is about two images
    // landing in the same second pins the server's clock instead of hoping the runner is fast.
    const clockPath = path.join(root, 'fixed-clock.mjs')
    await writeFile(clockPath, `const RealDate = Date
const fixed = new RealDate(${options.clock.join(', ')}).getTime()
globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length) super(...args)
    else super(fixed)
  }
}
`)
    argv.unshift('--import', pathToFileURL(clockPath).href)
  }
  const child = spawn(process.execPath, argv, {
    // 'home' stands for a desktop app that starts the server outside any project.
    cwd: options.cwd === 'home' ? home : work,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      OneDrive: '',
      OneDriveConsumer: '',
      OneDriveCommercial: '',
      XINGMANG_IMAGE_CONFIG_PATH: configPath,
      XINGMANG_IMAGE_MCP_ALLOW_INSECURE_LOCAL: options.mockFetch ? '' : '1',
      ...(options.env ? options.env({ root, home, work }) : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const next = createLineReader(child)
  const closed = new Promise((resolve) => child.once('close', resolve))
  let id = 0
  async function call(method, params = {}) {
    id += 1
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    let timer
    try {
      return await Promise.race([next(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('MCP test response timed out')), 5000)
      })])
    } finally { clearTimeout(timer) }
  }
  try {
    await run({ call, requests, root, child, next, home, work })
  } finally {
    child.kill()
    await closed
    // A stalled upload leaves a connection nobody is reading; close() alone would wait for it.
    httpServer.closeAllConnections()
    await new Promise((resolve) => httpServer.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
}

function ok() {
  return { status: 200, body: { data: [{ b64_json: fixture }] } }
}

// Run the actual packaging hook on a private copy. No binaries, signing or downloads.
async function packagedServer(t, site) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'image-skill-package-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const scripts = path.join(directory, 'bundled-skills', 'xingmang-ai', 'scripts')
  await mkdir(scripts, { recursive: true })
  for (const file of await readdir(scriptsRoot)) await copyFile(path.join(scriptsRoot, file), path.join(scripts, file))
  const result = spawnSync(process.execPath, ['-e', `
    require('./scripts/stage-speech-engine.cjs').stageSpeechEngine = async () => ({ packages: [], files: 0, bytes: 0 })
    const config = require('./electron-builder.config.cjs')
    const packager = { getResourcesDir: () => process.argv[1] }
    config.afterPack({ electronPlatformName: 'darwin', packager })
  `, directory], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8',
    env: { SystemRoot: process.env.SystemRoot, XINGMANG_UI: '1.0', XINGMANG_PACKAGE_SITE: site, XINGMANG_LOCAL_BUILD: '1' },
  })
  assert.equal(result.status, 0, result.stderr)
  return path.join(scripts, 'mcp-server.mjs')
}

const siteOrigins = {
  xm: ['https://xm.solov.cc', 'https://xm-direct.solov.cc'],
  api: ['https://api.solov.cc', 'https://api-direct.solov.cc'],
}

for (const [site, origins] of Object.entries(siteOrigins)) {
  test(`MCP server in the ${site} package accepts only its own registered HTTPS origins`, async (t) => {
    const entry = await packagedServer(t, site)
    assert.deepEqual((await readFile(entry, 'utf8')).match(/https:\/\/[a-z0-9.-]*solov\.cc/g), origins)
    for (const baseUrl of Object.values(siteOrigins).flat()) {
      await withServer({ apiKey: 'sk-fixture-not-real', baseUrl }, ok, async ({ call, requests }) => {
        const result = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'fixture' } })
        if (!origins.includes(baseUrl)) {
          assert.equal(result.result.isError, true, baseUrl)
          assert.match(result.result.content[0].text, /服务地址无效/)
          assert.equal(requests.length, 0)
          return
        }
        assert.equal(result.result.isError, undefined, baseUrl)
        assert.equal(result.result.content[0].data, fixture)
        assert.equal(requests[0].originalUrl, `${baseUrl}/v1/images/generations`)
        assert.equal(requests[0].authorization, 'Bearer sk-fixture-not-real')
      }, { mockFetch: true, serverPath: entry })
    }
  })
}

test('the default MCP server refuses the other site without sending a request', async () => {
  for (const baseUrl of siteOrigins.api) {
    await withServer({ apiKey: 'sk-fixture-not-real', baseUrl }, ok, async ({ call, requests }) => {
      const result = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'fixture' } })
      assert.equal(result.result.isError, true, baseUrl)
      assert.match(result.result.content[0].text, /服务地址无效/)
      assert.equal(requests.length, 0)
    }, { mockFetch: true })
  }
})

test('MCP server refuses unregistered scheme host port credentials and URL suffixes before sending a key', async () => {
  // 38.147.105.28:8443 是服务端关掉的临时测试入口，直连改走 xm-direct.solov.cc 以后也不再放行。
  for (const baseUrl of ['https://38.147.105.28:8443', 'http://xm.solov.cc', 'https://xm.solov.cc:8443',
    'https://api.solov.cc:8443', 'https://xm-direct.solov.cc:8443', 'https://api-direct.solov.cc:8443',
    'https://38.147.105.28', 'https://38.147.105.28:8444', 'http://38.147.105.28:8443',
    'https://38.147.105.29:8443', 'https://xm.solov.cc.evil.example', 'https://anything.solov.cc',
    'https://user:password@38.147.105.28:8443', 'https://38.147.105.28:8443?key=fixture',
    'https://38.147.105.28:8443#fragment']) {
    await withServer({ apiKey: 'sk-fixture-not-real', baseUrl }, ok, async ({ call, requests }) => {
      const result = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'fixture' } })
      assert.equal(result.result.isError, true, baseUrl)
      assert.match(result.result.content[0].text, /服务地址无效/)
      assert.equal(requests.length, 0)
    }, { mockFetch: true })
  }
})

test('MCP server exposes image tool and returns MCP image content', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests }) => {
    const initialized = await call('initialize')
    assert.equal(initialized.result.serverInfo.name, 'xingmang-image')
    const listed = await call('tools/list')
    assert.equal(listed.result.tools[0].name, 'generate_image')
    assert.ok(listed.result.tools[0].inputSchema.properties.images)
    const generated = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'a blue mug', model: 'gpt-image-2.5-flare' },
    })
    assert.equal(generated.result.content[0].type, 'image')
    assert.equal(generated.result.content[0].data, fixture)
    assert.equal(requests[0].url, '/v1/images/generations')
    const body = JSON.parse(requests[0].body.toString('utf8'))
    assert.equal(body.model, 'gpt-image-2.5-flare')
    assert.equal(body.n, 1)
  })
})

test('MCP server edits an existing image through the edits endpoint', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    const imagePath = path.join(root, 'photo.png')
    await writeFile(imagePath, pngBytes)
    const edited = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'make the sky purple', images: [imagePath] },
    })
    assert.equal(edited.result.isError, undefined)
    assert.equal(edited.result.content[0].data, fixture)
    assert.equal(requests[0].url, '/v1/images/edits')
    assert.match(requests[0].contentType, /^multipart\/form-data/)
    const text = requests[0].body.toString('latin1')
    assert.match(text, /name="image"; filename="photo.png"/)
    assert.match(text, /make the sky purple/)
    assert.ok(requests[0].body.includes(pngBytes))
  })
})

test('MCP server refuses to upload a file that is not an image', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    const secretPath = path.join(root, 'id_rsa')
    await writeFile(secretPath, '-----BEGIN OPENSSH PRIVATE KEY-----')
    const refused = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'edit it', images: [secretPath] },
    })
    assert.equal(refused.result.isError, true)
    assert.match(refused.result.content[0].text, /不是 PNG、JPEG、WebP/)
    assert.equal(requests.length, 0)
  })
})

test('MCP server refuses relative paths and symbolic links as edit sources', { skip: process.platform === 'win32' }, async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    const target = path.join(root, 'real.png')
    const link = path.join(root, 'link.png')
    await writeFile(target, pngBytes)
    await symlink(target, link)
    const linked = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: [link] } })
    assert.equal(linked.result.isError, true)
    const relative = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: ['real.png'] } })
    assert.equal(relative.result.isError, true)
    assert.match(relative.result.content[0].text, /完整路径/)
    assert.equal(requests.length, 0)
  })
})

test('MCP server tries the Codex key first and falls back to the image key when it is refused', async () => {
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }
  function respond(request) {
    if (request.authorization === 'Bearer sk-codex-not-real') {
      return { status: 403, body: { error: { message: 'group has no image model' } } }
    }
    return ok()
  }
  await withServer(config, respond, async ({ call, requests }) => {
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(generated.result.content[0].data, fixture)
    assert.deepEqual(requests.map((request) => request.authorization), [
      'Bearer sk-codex-not-real',
      'Bearer sk-image-not-real',
    ])
  })
})

test('MCP server draws with the model Xingmang picked for the account and lists it as the default', async () => {
  await withServer({ apiKey: 'sk-test-not-real', model: 'gpt-image-2.5-flare' }, ok, async ({ call, requests }) => {
    const listed = await call('tools/list')
    assert.equal(listed.result.tools[0].inputSchema.properties.model.default, 'gpt-image-2.5-flare')
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(generated.result.isError, undefined)
    assert.match(generated.result.content[1].text, /gpt-image-2\.5-flare/)
    assert.equal(JSON.parse(requests[0].body.toString('utf8')).model, 'gpt-image-2.5-flare')
  })
})

test('MCP server ignores a configured model outside the OpenAI allow-list', async () => {
  await withServer({ apiKey: 'sk-test-not-real', model: 'jimeng_high_aes_general_v21_L' }, ok, async ({ call, requests }) => {
    const listed = await call('tools/list')
    assert.equal(listed.result.tools[0].inputSchema.properties.model.default, 'gpt-image-2')
    await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(JSON.parse(requests[0].body.toString('utf8')).model, 'gpt-image-2')
  })
})

test('MCP server draws with a newer OpenAI image model instead of swapping it back to gpt-image-2', async () => {
  await withServer({ apiKey: 'sk-test-not-real', model: 'gpt-image-3' }, ok, async ({ call, requests }) => {
    const listed = await call('tools/list')
    const modelSchema = listed.result.tools[0].inputSchema.properties.model
    assert.equal(modelSchema.default, 'gpt-image-3')
    assert.equal(modelSchema.enum, undefined)
    const picked = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(picked.result.isError, undefined)
    assert.match(picked.result.content[1].text, /gpt-image-3/)
    const named = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'a cat', model: 'gpt-image-3-mini' },
    })
    assert.equal(named.result.isError, undefined)
    const refused = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'a cat', model: 'jimeng_high_aes_general_v21_L' },
    })
    assert.equal(refused.result.isError, true)
    assert.match(refused.result.content[0].text, /不认识图片模型「jimeng_high_aes_general_v21_L」/)
    assert.match(refused.result.content[0].text, /gpt-image-2\.6-flare/)
    assert.match(refused.result.content[0].text, /nano-banana-2/)
    assert.match(refused.result.content[0].text, /grok-imagine-image/)
    assert.deepEqual(requests.map((request) => JSON.parse(request.body.toString('utf8')).model), ['gpt-image-3', 'gpt-image-3-mini'])
  })
})

test('MCP server falls back to gpt-image-2 when the picked model is refused by the relay', async () => {
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', model: 'gpt-image-2.5-flare' }
  function respond(request) {
    const body = JSON.parse(request.body.toString('utf8'))
    if (body.model === 'gpt-image-2.5-flare') {
      return { status: 503, body: { error: { message: 'no available channel for gpt-image-2.5-flare' } } }
    }
    return ok()
  }
  await withServer(config, respond, async ({ call, requests }) => {
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(generated.result.isError, undefined, JSON.stringify({ result: generated.result, requests: requests.map((request) => [request.authorization, request.body.toString('utf8').slice(0, 80)]) }))
    assert.match(generated.result.content[1].text, /^已用 gpt-image-2 画好。/)
    assert.match(generated.result.content[1].text, /gpt-image-2\.5-flare 目前无法使用，已改用 gpt-image-2。$/)
    assert.deepEqual(requests.map((request) => [
      request.authorization,
      JSON.parse(request.body.toString('utf8')).model,
    ]), [
      ['Bearer sk-codex-not-real', 'gpt-image-2.5-flare'],
      ['Bearer sk-image-not-real', 'gpt-image-2.5-flare'],
      ['Bearer sk-codex-not-real', 'gpt-image-2'],
    ])
  })
})

test('MCP server keeps a model the AI named on purpose and does not swap it', async () => {
  function respond() {
    return { status: 500, body: { error: { message: 'model price not configured' } } }
  }
  await withServer({ apiKey: 'sk-test-not-real', model: 'gpt-image-2.5-flare' }, respond, async ({ call, requests }) => {
    const failed = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'a cat', model: 'gpt-image-2.5-sunburst' },
    })
    assert.equal(failed.result.isError, true)
    // An English reason is not handed to the AI to repeat; what matters here is that no other model is tried.
    assert.equal(failed.result.content[0].text, '本次未能生成图片，可以再试一次。')
    assert.deepEqual(requests.map((request) => JSON.parse(request.body.toString('utf8')).model), ['gpt-image-2.5-sunburst'])
  })
})

test('MCP server moves a named GPT image model to the account defaults only when that model cannot be used', async () => {
  const config = { apiKey: 'sk-test-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2.5-flare', 'gpt-image-2'] }
  // What the relay really answers when the AI names gpt-image-2.5 and this account does not have it.
  function onlyDefaults(request) {
    return request.url.includes('generateContent') || !config.fallbackModels.concat(config.model).includes(jsonBody(request).model)
      ? { status: 503, body: { error: { message: 'No available compatible accounts' } } }
      : ok()
  }
  await withServer(config, onlyDefaults, async ({ call, requests }) => {
    const moved = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat', model: 'gpt-image-2.5' } })
    assert.equal(moved.result.isError, undefined)
    assert.match(moved.result.content[1].text, /^已用 gpt-image-2\.6-flare 画好。/)
    assert.match(moved.result.content[1].text, /gpt-image-2\.5 目前无法使用，已改用 gpt-image-2\.6-flare。$/)
    assert.deepEqual(requests.map((request) => jsonBody(request).model), ['gpt-image-2.5', 'gpt-image-2.6-flare'])
    // Another vendor's model costs and looks different: a named one is never traded for a GPT image model.
    requests.length = 0
    const kept = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat', model: 'nano-banana-2' } })
    assert.equal(kept.result.isError, true)
    assert.equal(requests.length, 1)
    assert.match(requests[0].url, /nano-banana-2:generateContent/)
  })
  // A named model that is refused for what was asked, not for the model: nothing else is tried.
  function moderated() {
    return { status: 400, body: { error: { code: 'content_policy_violation', message: '图片内容审核未通过' } } }
  }
  await withServer(config, moderated, async ({ call, requests }) => {
    const refused = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat', model: 'gpt-image-2.5-sunburst' } })
    assert.equal(refused.result.isError, true)
    assert.match(refused.result.content[0].text, /图片内容审核未通过/)
    assert.deepEqual(requests.map((request) => jsonBody(request).model), ['gpt-image-2.5-sunburst'])
  })
  // A default the requested size does not fit is left out, instead of refusing the size for the model that was asked for.
  function nothingAvailable() {
    return { status: 503, body: { error: { message: 'No available compatible accounts' } } }
  }
  await withServer({ ...config, model: 'gpt-image-3', fallbackModels: ['gpt-image-2'] }, nothingAvailable, async ({ call, requests }) => {
    const odd = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat', model: 'gpt-image-4', size: '1000x1000' } })
    assert.equal(odd.result.isError, true)
    assert.equal(odd.result.content[0].text, 'gpt-image-4 目前无法使用，改用 gpt-image-3 后仍未成功。请稍后再试。')
    assert.deepEqual(requests.map((request) => jsonBody(request).model), ['gpt-image-4', 'gpt-image-3'])
  })
})

test('MCP server changes model only when the relay says this model cannot be used right now', async () => {
  const config = {
    codexApiKey: 'sk-codex-not-real',
    apiKey: 'sk-image-not-real',
    model: 'gpt-image-2.6-flare',
    fallbackModels: ['gpt-image-2.5-flare', 'gpt-image-2'],
  }
  function attempts(requests) {
    return requests.map((request) => `${request.authorization.slice('Bearer sk-'.length, -'-not-real'.length)} ${jsonBody(request).model}`)
  }
  // Content moderation, a bad argument, a missing reference image: another model answers the same.
  for (const refusal of [
    { status: 400, body: { error: { message: '图片内容审核未通过，请修改描述后重试', code: 'content_policy_violation' } } },
    { status: 400, body: { error: { message: '未找到目标图片' } } },
    { status: 500, body: { error: { message: 'upstream exploded' } } },
    { status: 502, body: '<html>Bad Gateway</html>' },
  ]) {
    await withServer(config, () => refusal, async ({ call, requests }) => {
      const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
      assert.equal(failed.result.isError, true)
      assert.deepEqual(attempts(requests), ['codex gpt-image-2.6-flare'], JSON.stringify(refusal))
    })
  }
  // A dead key or a rate limit is worth the other key, never another model.
  for (const [status, message] of [[401, 'try again later'], [429, 'try again later'], [503, '当前分组上游负载已饱和，请稍后再试']]) {
    await withServer(config, () => ({ status, body: { error: { message } } }), async ({ call, requests }) => {
      const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
      assert.equal(failed.result.isError, true)
      assert.deepEqual(attempts(requests), ['codex gpt-image-2.6-flare', 'image gpt-image-2.6-flare'], String(status))
    })
  }
  // The picture may already be on its way. Another key would order, and pay for, a second one.
  for (const unsure of [
    { status: 503, body: { error: { message: 'upstream request timed out' } } },
    { status: 503, body: '<html>Service Unavailable</html>' },
    { status: 504, body: '<html>Gateway Time-out</html>' },
  ]) {
    await withServer(config, () => unsure, async ({ call, requests }) => {
      const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
      assert.equal(failed.result.isError, true)
      assert.equal(failed.result.content[0].text, unconfirmedSentence)
      assert.deepEqual(attempts(requests), ['codex gpt-image-2.6-flare'], JSON.stringify(unsure))
    })
  }
  // The model is gone upstream (404, no key change) or has no channel in either group (503, both keys).
  function retired(request) {
    const model = jsonBody(request).model
    if (model === 'gpt-image-2.6-flare') return { status: 404, body: { error: { message: 'The model does not exist', code: 'model_not_found' } } }
    if (model === 'gpt-image-2.5-flare') return { status: 503, body: { error: { message: '当前分组 default 下对于模型 gpt-image-2.5-flare 无可用渠道', code: 'model_not_found' } } }
    return ok()
  }
  await withServer(config, retired, async ({ call, requests }) => {
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(generated.result.isError, undefined)
    assert.match(generated.result.content[1].text, /gpt-image-2\.6-flare 目前无法使用，已改用 gpt-image-2。/)
    assert.deepEqual(attempts(requests), [
      'codex gpt-image-2.6-flare',
      'codex gpt-image-2.5-flare',
      'image gpt-image-2.5-flare',
      'codex gpt-image-2',
    ])
  })
  // No answer at all: the other key and the other models would not connect either.
  await withServer(config, () => null, async ({ call, requests }) => {
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(failed.result.isError, true)
    assert.match(failed.result.content[0].text, /连不上图片服务/)
    assert.equal(requests.length, 1)
  })
})

test('MCP server redacts keys echoed back in upstream errors', async () => {
  function respond() {
    return { status: 400, body: { error: { message: 'bad key sk-leaked-value in request' } } }
  }
  await withServer({ apiKey: 'sk-test-not-real' }, respond, async ({ call, requests }) => {
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(failed.result.isError, true)
    assert.doesNotMatch(failed.result.content[0].text, /sk-leaked-value/)
    assert.equal(requests.length, 1)
  })
})

// new-api v1.0.0-rc.24 service/billing_session.go：钱包余额不够这一次预扣时的原话。
function insufficientBalance() {
  return {
    status: 403,
    body: { error: { message: '预扣费额度失败, 用户剩余额度: ＄0.137692, 需要预扣费额度: ＄0.200000', type: 'new_api_error', code: 'insufficient_user_quota' } },
  }
}

const insufficientBalanceSentence = '当前账号余额不足，无法生成这张图片（需要 $0.20，剩余 $0.14）。请在管理工具中充值后重试。'

test('MCP server stops at the first request when the account balance is too low', async () => {
  // Both keys belong to the same account and every model costs money: one refusal is the answer.
  const config = {
    codexApiKey: 'sk-codex-not-real',
    apiKey: 'sk-image-not-real',
    model: 'gpt-image-2.6-flare',
    fallbackModels: ['gpt-image-2.5-flare', 'gpt-image-2'],
  }
  await withServer(config, insufficientBalance, async ({ call, requests, child }) => {
    let log = ''
    child.stderr.on('data', (chunk) => { log += chunk })
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(failed.result.isError, true)
    assert.deepEqual(failed.result.content, [{ type: 'text', text: insufficientBalanceSentence }])
    assert.equal(requests.length, 1)
    assert.match(log, /余额不足（HTTP 403）/)
  })
})

const unsupportedAccountSentence = '当前账号暂不支持在 AI 工具中生成图片，如需开通请联系客服。'

// The desktop app writes this when the account has no group that can draw: a base URL, no key.
const unsupportedConfig = { unsupported: true, group: 'GPT-image2' }

// Sub2API handler/openai_images.go: the group exists but its image switch is off.
function imageGenerationNotEnabled() {
  return { status: 403, body: { error: { type: 'permission_error', message: 'Image generation is not enabled for this group' } } }
}

test('MCP server says the account cannot draw, without sending anything, when the app found no image group', async () => {
  await withServer(unsupportedConfig, ok, async ({ call, requests }) => {
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(failed.result.isError, true)
    assert.deepEqual(failed.result.content, [{ type: 'text', text: unsupportedAccountSentence }])
    assert.equal(requests.length, 0)
  })
})

test('MCP server ignores the unsupported mark when the config carries a key after all', async () => {
  await withServer({ ...unsupportedConfig, apiKey: 'sk-image-not-real' }, ok, async ({ call, requests }) => {
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(generated.result.isError, undefined)
    assert.equal(requests.length, 1)
  })
})

test('MCP server stops at the first request when the group does not allow images', async () => {
  // Another key or another model hits the same switch; asking the customer to sign in again would not help either.
  const config = {
    codexApiKey: 'sk-codex-not-real',
    apiKey: 'sk-image-not-real',
    model: 'gpt-image-2.6-flare',
    fallbackModels: ['gpt-image-2.5-flare', 'gpt-image-2'],
  }
  await withServer(config, imageGenerationNotEnabled, async ({ call, requests, child }) => {
    let log = ''
    child.stderr.on('data', (chunk) => { log += chunk })
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(failed.result.isError, true)
    assert.deepEqual(failed.result.content, [{ type: 'text', text: unsupportedAccountSentence }])
    assert.equal(requests.length, 1)
    assert.match(log, /分组不出图（HTTP 403）/)
  })
})

test('MCP server stops at the first request when the group platform has no image API', async () => {
  // Sub2API routes/gateway.go answers 404 for groups whose platform does not draw: not a missing model.
  function notSupported() {
    return { status: 404, body: { error: { type: 'not_found_error', message: 'Images API is not supported for this platform' } } }
  }
  await withServer({ apiKey: 'sk-image-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'] }, notSupported, async ({ call, requests }) => {
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.deepEqual(failed.result.content, [{ type: 'text', text: unsupportedAccountSentence }])
    assert.equal(requests.length, 1)
  })
})

test('MCP server still switches keys when only the first key hit its own spending limit', async () => {
  // A key's own cap is not the account balance: the other key may well have room.
  function respond(request) {
    if (request.authorization === 'Bearer sk-codex-not-real') {
      return { status: 403, body: { error: { message: 'token quota is not enough, token remain quota: ＄0.010000, need quota: ＄0.200000', code: 'pre_consume_token_quota_failed' } } }
    }
    return ok()
  }
  await withServer({ codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }, respond, async ({ call, requests }) => {
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(generated.result.isError, undefined)
    assert.deepEqual(requests.map((request) => request.authorization), ['Bearer sk-codex-not-real', 'Bearer sk-image-not-real'])
  })
})

function sizeRefusal(written, usable) {
  return `${written} 不可用：宽和高均须为 16 的倍数，且在 256 到 4096 之间。可改用 ${usable}。尚未开始生成，未产生扣费。`
}

// Sizes the AI wrote in real conversations. The oversized one used to be refused by the relay only after the
// reference image had been uploaded, and then uploaded again for the next model.
const refusedSizes = [
  ['1000x1000', '1008x1008'],
  ['3504x4960', '2896x4096'],
  ['4112x1024', '4096x1024'],
  ['128x128', '256x256'],
]

test('MCP server refuses a written size gpt-image-2 cannot draw before sending anything and names the nearest one', async () => {
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'] }
  await withServer(config, ok, async ({ call, requests, root }) => {
    const imagePath = path.join(root, 'source.png')
    await writeFile(imagePath, pngBytes)
    for (const [written, usable] of refusedSizes) {
      const refused = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', size: written } })
      assert.equal(refused.result.isError, true)
      assert.deepEqual(refused.result.content, [{ type: 'text', text: sizeRefusal(written, usable) }])
      const edit = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', size: written, images: [imagePath] } })
      assert.deepEqual(edit.result.content, [{ type: 'text', text: sizeRefusal(written, usable) }])
    }
    assert.equal(requests.length, 0)

    // The largest size the relay takes goes out as written.
    const largest = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', size: '4096x4096' } })
    assert.ok(!largest.result.isError, JSON.stringify(largest.result))
    const tall = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', size: '2048x2896' } })
    assert.ok(!tall.result.isError, JSON.stringify(tall.result))
    assert.deepEqual(requests.map((request) => jsonBody(request).size), ['4096x4096', '2048x2896'])
  })
})

const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake-jpeg-body')])

function geminiOk() {
  return { status: 200, body: { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: jpegBytes.toString('base64') } }] } }] } }
}

function grokOk() {
  return { status: 200, body: { data: [{ b64_json: jpegBytes.toString('base64'), mime_type: 'image/jpeg' }] } }
}

function jsonBody(request) {
  return JSON.parse(request.body.toString('utf8'))
}

test('MCP server falls through the account default chain in order and stops at the end of it', async () => {
  function refuseNewModels(request) {
    return jsonBody(request).model === 'gpt-image-2'
      ? ok()
      : { status: 503, body: { error: { message: 'no available channel' } } }
  }
  const chain = { apiKey: 'sk-test-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2.5-flare', 'gpt-image-2'] }
  await withServer(chain, refuseNewModels, async ({ call, requests }) => {
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(generated.result.isError, undefined)
    assert.match(generated.result.content[1].text, /^已用 gpt-image-2 画好。/)
    assert.deepEqual(requests.map((request) => jsonBody(request).model), ['gpt-image-2.6-flare', 'gpt-image-2.5-flare', 'gpt-image-2'])
  })
  // The account lists nothing else: do not spend a request on a model it does not have.
  await withServer({ ...chain, fallbackModels: [] }, refuseNewModels, async ({ call, requests }) => {
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(failed.result.isError, true)
    assert.deepEqual(requests.map((request) => jsonBody(request).model), ['gpt-image-2.6-flare'])
  })
})

test('MCP server converts 1K 2K 4K with an aspect ratio into gpt-image-2 sizes and defaults to high quality', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests }) => {
    const cases = [
      [{}, '1024x1024'],
      [{ size: '1K', aspect: '16:9' }, '1280x720'],
      [{ size: '2K', aspect: '16:9' }, '2048x1152'],
      [{ size: '4k', aspect: '16:9' }, '3840x2160'],
      [{ size: '4K', aspect: '1:1' }, '2880x2880'],
      [{ size: '2K', aspect: '2:3' }, '1344x2016'],
      [{ aspect: '9:16' }, '720x1280'],
      [{ size: '1536x864' }, '1536x864'],
      // Width and height already say the ratio: an aspect that agrees with them is simply not needed.
      [{ size: '1536x864', aspect: '16:9' }, '1536x864'],
      [{ size: '800x800', aspect: '1:1' }, '800x800'],
      // Rounding to multiples of 16 moves the ratio a little; that still counts as the same ratio.
      [{ size: '1920x1088', aspect: '16:9' }, '1920x1088'],
    ]
    for (const [options] of cases) {
      const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', ...options } })
      assert.equal(generated.result.isError, undefined, JSON.stringify(options))
    }
    assert.deepEqual(requests.map((request) => jsonBody(request).size), cases.map(([, size]) => size))
    assert.equal(jsonBody(requests[0]).quality, 'high')
    const both = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', size: '1024x768', aspect: '16:9' } })
    assert.equal(both.result.isError, true)
    assert.equal(both.result.content[0].text, 'size 写的 1024x768 比例是 4:3，aspect 写的是 16:9，两边不一致。请只保留其中一个，或把两边改成同一个比例。')
    const badAspect = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', aspect: '5:7' } })
    assert.equal(badAspect.result.isError, true)
    assert.equal(requests.length, cases.length)
  })
})

// Header-only pictures: the tool reads an input image's size from its header and never decodes it,
// so a 4032x3024 photo does not have to be 12 million real pixels here.
function pngHeader(width, height) {
  const header = Buffer.alloc(25)
  header.writeUInt32BE(13, 0)
  header.write('IHDR', 4, 'latin1')
  header.writeUInt32BE(width, 8)
  header.writeUInt32BE(height, 12)
  header[16] = 8
  header[17] = 2
  return Buffer.concat([pngBytes.subarray(0, 8), header, Buffer.from('fake-png-body')])
}

// The Exif APP1 segment a phone writes: one tag, the orientation.
function exifSegment(orientation, byteOrder = 'MM') {
  const tiff = Buffer.alloc(26)
  const little = byteOrder === 'II'
  function short(value, at) {
    if (little) tiff.writeUInt16LE(value, at)
    else tiff.writeUInt16BE(value, at)
  }
  function long(value, at) {
    if (little) tiff.writeUInt32LE(value, at)
    else tiff.writeUInt32BE(value, at)
  }
  tiff.write(byteOrder, 0, 'latin1')
  short(42, 2)
  long(8, 4)
  short(1, 8)
  short(0x0112, 10)
  short(3, 12)
  long(1, 14)
  short(orientation, 18)
  long(0, 22)
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
  const marker = Buffer.from([0xff, 0xe1, 0, 0])
  marker.writeUInt16BE(payload.length + 2, 2)
  return Buffer.concat([marker, payload])
}

// A JPEG as a phone writes it: an Exif APP1 segment with the orientation tag (when given) before the frame header.
function jpegHeader(width, height, orientation, byteOrder = 'MM') {
  const parts = [Buffer.from([0xff, 0xd8])]
  if (orientation) parts.push(exifSegment(orientation, byteOrder))
  const frame = Buffer.alloc(19)
  frame[0] = 0xff
  frame[1] = 0xc0
  frame.writeUInt16BE(17, 2)
  frame[4] = 8
  frame.writeUInt16BE(height, 5)
  frame.writeUInt16BE(width, 7)
  frame[9] = 3
  parts.push(frame, Buffer.from([0xff, 0xda, 0x00, 0x02]), Buffer.from('fake-scan'))
  return Buffer.concat(parts)
}

// What an edit asks the relay for when the AI leaves size or aspect out (yoyo 2026-11-27「改图保持原尺寸」):
// the blank part follows the first picture, which used to come back as a 1024x1024 square every time.
// The MCP server and the generate script run the same table, so the two cannot drift apart.
const editSizeCases = [
  { name: 'portrait photo keeps its shape and up to 2K', images: [pngHeader(3024, 4032)], size: '1536x2048' },
  { name: 'phone photo stored on its side, Exif says turn it', images: [jpegHeader(4032, 3024, 6)], size: '1536x2048' },
  { name: 'little-endian Exif, turned the other way', images: [jpegHeader(4032, 3024, 8, 'II')], size: '1536x2048' },
  { name: 'upside down is still landscape', images: [jpegHeader(4032, 3024, 3)], size: '2048x1536' },
  { name: 'landscape JPEG without Exif', images: [jpegHeader(4032, 3024)], size: '2048x1536' },
  { name: 'phone screenshot, a ratio outside the list', images: [pngHeader(1170, 2532)], size: '944x2048' },
  { name: 'a picture between 1K and 2K keeps its own size', images: [pngHeader(1080, 1920)], size: '1088x1920' },
  { name: 'a picture smaller than 1K still comes back at 1K', images: [pngHeader(512, 512)], size: '1024x1024' },
  { name: 'a tier alone keeps the picture ratio', images: [pngHeader(3024, 4032)], args: { size: '4K' }, size: '2480x3312' },
  { name: 'an aspect alone keeps the picture sharpness', images: [pngHeader(3024, 4032)], args: { aspect: '16:9' }, size: '2048x1152' },
  { name: 'tier and aspect both written are drawn as written', images: [pngHeader(3024, 4032)], args: { size: '1K', aspect: '1:1' }, size: '1024x1024' },
  { name: 'width and height written are drawn as written', images: [pngHeader(3024, 4032)], args: { size: '1536x1024' }, size: '1536x1024' },
  { name: 'only the first picture decides', images: [pngHeader(4032, 3024), pngHeader(1170, 2532)], size: '2048x1536' },
  { name: 'a header that cannot be read keeps the old default', images: [pngBytes], size: '1024x1024' },
]

function multipartField(request, name) {
  const match = new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(request.body.toString('latin1'))
  return match ? match[1] : null
}

test('MCP server edits follow the first picture for the size and aspect the AI left out', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    for (const [index, item] of editSizeCases.entries()) {
      const images = []
      for (const [order, bytes] of item.images.entries()) {
        const imagePath = path.join(root, `edit-${index}-${order}.img`)
        await writeFile(imagePath, bytes)
        images.push(imagePath)
      }
      const edited = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images, ...item.args } })
      assert.equal(edited.result.isError, undefined, item.name)
      assert.equal(requests.at(-1).url, '/v1/images/edits', item.name)
      assert.equal(multipartField(requests.at(-1), 'size'), item.size, item.name)
    }
    // A new picture has nothing to follow and stays 1K square.
    await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x' } })
    assert.equal(jsonBody(requests.at(-1)).size, '1024x1024')
  })
})

test('MCP server edits with Nano Banana pick the nearest listed ratio and the tier of the first picture', async () => {
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }
  await withServer(config, geminiOk, async ({ call, requests, root }) => {
    const cases = [
      [pngHeader(3024, 4032), {}, { aspectRatio: '3:4', imageSize: '2K' }],
      [pngHeader(1170, 2532), {}, { aspectRatio: '9:16', imageSize: '2K' }],
      [jpegHeader(4032, 3024, 6), {}, { aspectRatio: '3:4', imageSize: '2K' }],
      [pngHeader(800, 600), {}, { aspectRatio: '4:3', imageSize: '1K' }],
      [pngHeader(3024, 4032), { size: '4K' }, { aspectRatio: '3:4', imageSize: '4K' }],
      [pngHeader(3024, 4032), { aspect: '1:1' }, { aspectRatio: '1:1', imageSize: '2K' }],
    ]
    for (const [index, [bytes, args, expected]] of cases.entries()) {
      const imagePath = path.join(root, `banana-${index}.img`)
      await writeFile(imagePath, bytes)
      const edited = await call('tools/call', {
        name: 'generate_image',
        arguments: { prompt: 'x', model: 'nano-banana-2', images: [imagePath], ...args },
      })
      assert.equal(edited.result.isError, undefined, JSON.stringify(expected))
      assert.deepEqual(jsonBody(requests.at(-1)).generationConfig.imageConfig, expected)
    }
  })
})

test('MCP server draws Nano Banana through the Gemini native endpoint with only the image key', async () => {
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }
  await withServer(config, geminiOk, async ({ call, requests, root }) => {
    const generated = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'a lighthouse', model: 'nano-banana-2', size: '2K', aspect: '16:9' },
    })
    assert.equal(generated.result.isError, undefined)
    assert.equal(generated.result.content[0].mimeType, 'image/jpeg')
    assert.equal(generated.result.content[0].data, jpegBytes.toString('base64'))
    assert.match(generated.result.content[1].text, /^已用 nano-banana-2 画好。文件：.+\.jpg。/)
    assert.equal(requests[0].url, '/v1beta/models/nano-banana-2:generateContent')
    assert.equal(requests[0].googleKey, 'sk-image-not-real')
    assert.equal(requests[0].authorization, undefined)
    const body = jsonBody(requests[0])
    assert.deepEqual(body.generationConfig, { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '16:9', imageSize: '2K' } })
    assert.deepEqual(body.contents[0].parts, [{ text: 'a lighthouse' }])

    const imagePath = path.join(root, 'photo.png')
    await writeFile(imagePath, pngBytes)
    const edited = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'make it night', model: 'nano-banana-pro', size: '1536x1024', images: [imagePath, imagePath] },
    })
    assert.equal(edited.result.isError, undefined)
    const editBody = jsonBody(requests[1])
    assert.deepEqual(editBody.generationConfig.imageConfig, { aspectRatio: '3:2', imageSize: '1K' })
    // A rounded size has no usable ratio of its own; the aspect that agrees with it supplies one.
    const rounded = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'a lighthouse', model: 'nano-banana-2', size: '1920x1088', aspect: '16:9' },
    })
    assert.equal(rounded.result.isError, undefined)
    assert.deepEqual(jsonBody(requests[2]).generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '2K' })
    assert.deepEqual(editBody.contents[0].parts.slice(1), [
      { inlineData: { mimeType: 'image/png', data: pngBytes.toString('base64') } },
      { inlineData: { mimeType: 'image/png', data: pngBytes.toString('base64') } },
    ])
  })
})

// 2026-12-10 站上在图片模型分组上架 nano-banana-3、nano-banana-2.1：谷歌的正式名字在这个分组里没有，发请求前换成站上的名字，
// 只用图片模型分组那把 Key（yoyo 定：不用 Gemini 分组的）。
const googleNames = [
  ['gemini-nano-banana-3', 'nano-banana-3'],
  ['gemini-nano-banana-2.1', 'nano-banana-2.1'],
  ['gemini-3-pro-image', 'nano-banana-pro'],
]

test('MCP server sends the image group names for the Google names of Nano Banana 3, 2.1 and Pro', async () => {
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }
  await withServer(config, geminiOk, async ({ call, requests }) => {
    for (const [index, [google, imageGroup]] of googleNames.entries()) {
      const generated = await call('tools/call', {
        name: 'generate_image',
        arguments: { prompt: 'a lighthouse', model: google, size: '4K', aspect: '16:9' },
      })
      assert.equal(generated.result.isError, undefined, google)
      assert.equal(requests[index].url, `/v1beta/models/${imageGroup}:generateContent`)
      assert.equal(requests[index].googleKey, 'sk-image-not-real')
      assert.deepEqual(jsonBody(requests[index]).generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '4K' })
      assert.match(generated.result.content[1].text, new RegExp(`^已用 ${imageGroup.replace('.', '\\.')} 画好。`))
      assert.doesNotMatch(generated.result.content[1].text, /目前无法使用/)
    }
    // The image group names themselves go out unchanged, and the Codex key is never tried for them.
    for (const [, imageGroup] of googleNames) {
      const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', model: imageGroup } })
      assert.equal(generated.result.isError, undefined, imageGroup)
      assert.equal(requests.at(-1).url, `/v1beta/models/${imageGroup}:generateContent`)
    }
    assert.ok(requests.every((request) => request.googleKey === 'sk-image-not-real'))
    assert.equal(requests.length, googleNames.length * 2)
  })
  // Without an image key the Google names are refused like any Nano Banana, before anything is sent.
  await withServer({ codexApiKey: 'sk-codex-not-real' }, geminiOk, async ({ call, requests }) => {
    const refused = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', model: 'gemini-nano-banana-3' } })
    assert.equal(refused.result.isError, true)
    assert.match(refused.result.content[0].text, /^nano-banana-3 只能用图片模型分组画图/)
    assert.equal(requests.length, 0)
  })
})

test('MCP server refuses Nano Banana and Grok without an image key before sending anything', async () => {
  await withServer({ codexApiKey: 'sk-codex-not-real' }, geminiOk, async ({ call, requests }) => {
    for (const model of ['nano-banana-2', 'grok-imagine-image']) {
      const refused = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', model } })
      assert.equal(refused.result.isError, true)
      assert.match(refused.result.content[0].text, /只能用图片模型分组/)
    }
    assert.equal(requests.length, 0)
  })
})

test('MCP server says why Nano Banana returned no image', async () => {
  function refusal() {
    return { status: 200, body: { candidates: [{ content: { parts: [{ text: 'I cannot draw that.' }] }, finishReason: 'STOP' }] } }
  }
  await withServer({ apiKey: 'sk-image-not-real' }, refusal, async ({ call }) => {
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', model: 'gemini-3.1-flash-image' } })
    assert.equal(failed.result.isError, true)
    assert.match(failed.result.content[0].text, /没有返回图片：I cannot draw that\./)
  })
})

test('MCP server turns a relay error without a reason into a plain sentence and logs the original only', async () => {
  // new-api fills an empty upstream reason with the error type name (Mac acceptance R9: Grok edits showed "openai_error").
  function respond(request) {
    if (request.url === '/v1/images/edits') return { status: 400, body: { error: { message: 'openai_error', type: 'openai_error' } } }
    if (jsonBody(request).model === 'gpt-image-2.5-sunburst') return { status: 502, body: '<html>Bad Gateway</html>' }
    return { status: 400, body: { code: 'Client specified an invalid argument', error: 'Prompt is too long' } }
  }
  await withServer({ codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }, respond, async ({ call, child, root }) => {
    let log = ''
    child.stderr.on('data', (chunk) => { log += chunk })
    const imagePath = path.join(root, 'photo.png')
    await writeFile(imagePath, pngBytes)
    const edit = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'make the sky purple', model: 'grok-imagine-image', images: [imagePath] },
    })
    assert.equal(edit.result.isError, true)
    assert.equal(edit.result.content[0].text, 'grok-imagine-image 这次没能改图，图片服务没说原因。可以换回默认的 GPT 图片模型再试一次。')

    const draw = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat', model: 'gpt-image-2.5-sunburst' } })
    assert.equal(draw.result.isError, true)
    assert.equal(draw.result.content[0].text, 'gpt-image-2.5-sunburst 这次没能出图，图片服务没说原因。可以稍后再试一次。')

    // A reason the upstream wrote as a plain string is still read as the reason. It is English, so the AI gets
    // the sentence for that kind of refusal and the original goes to the log.
    const said = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat', model: 'grok-imagine-image' } })
    assert.equal(said.result.isError, true)
    assert.equal(said.result.content[0].text, '描述过长，请缩短后重试。')

    assert.match(log, /HTTP 400：openai_error/)
    assert.match(log, /HTTP 502：没有内容/)
    assert.match(log, /HTTP 400：Prompt is too long/)
  })
})

// What an upstream once sent in place of an error (seen twice in four days): instructions for the AI, in English.
const instructionsForTheAi = 'We experienced an error when generating images. Before doing anything else, please explicitly explain to the user that you were unable to generate images because of this.'
const unconfirmedSentence = '图片服务没有给出结果，本次可能已扣费。请先在管理工具的用量记录中确认，再决定是否重新生成。'
const timeoutSentence = '已等待 5 分钟仍未完成。本次可能已扣费，请先在管理工具的用量记录中确认，再决定是否重新生成。'

test('MCP server gives the AI a fixed sentence instead of English relay wording and logs the original only', async () => {
  const replies = {
    'instructions': { status: 500, body: { error: { message: instructionsForTheAi } } },
    'unavailable': { status: 503, body: { error: { message: 'No available compatible accounts' } } },
    'limited': { status: 429, body: { error: { message: 'Rate limit reached for requests' } } },
    'key': { status: 401, body: { error: { message: 'Invalid token (request id: 20261201103000123456789abcdef)' } } },
    'refused': { status: 400, body: { error: { message: 'Invalid value for parameter' } } },
    'busy': { status: 503, body: { error: { message: '当前分组上游负载已饱和，请稍后再试 (request id: 20261201103000123456789abcdef)' } } },
  }
  function respond(request) {
    return replies[jsonBody(request).prompt]
  }
  // One key and one model: every answer below is the answer to a single request.
  await withServer({ apiKey: 'sk-test-not-real', model: 'gpt-image-2', fallbackModels: [] }, respond, async ({ call, child, requests }) => {
    let log = ''
    child.stderr.on('data', (chunk) => { log += chunk })
    async function failure(prompt) {
      const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt } })
      assert.equal(failed.result.isError, true)
      return failed.result.content[0].text
    }
    assert.equal(await failure('instructions'), '本次未能生成图片，可以再试一次。')
    assert.equal(await failure('unavailable'), 'gpt-image-2 目前无法使用，请稍后再试。')
    assert.equal(await failure('limited'), '请求过于频繁，请稍后再试。')
    assert.equal(await failure('key'), '当前账号的密钥未被接受，请打开管理工具重新登录当前账号后重试。')
    assert.equal(await failure('refused'), '图片服务未接受本次请求，图片未生成。请调整描述或参数后重试。')
    // A Chinese reason is what the customer can act on: it is kept, without the request number after it.
    assert.equal(await failure('busy'), '当前分组上游负载已饱和，请稍后再试')
    assert.equal(requests.length, 6)
    // The words that were replaced are in the log the host keeps, request number included, and nowhere else.
    assert.ok(log.includes(`HTTP 500：${instructionsForTheAi}`), log)
    assert.match(log, /HTTP 503：No available compatible accounts/)
    assert.match(log, /HTTP 429：Rate limit reached for requests/)
    assert.match(log, /HTTP 401：Invalid token \(request id: 20261201103000123456789abcdef\)/)
    assert.match(log, /HTTP 503：当前分组上游负载已饱和，请稍后再试 \(request id: 20261201103000123456789abcdef\)/)
  })
  // A model of another vendor is only used when named, so the way out is the default model.
  await withServer({ apiKey: 'sk-test-not-real' }, () => replies.unavailable, async ({ call }) => {
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat', model: 'grok-imagine-image' } })
    assert.equal(failed.result.content[0].text, 'grok-imagine-image 目前无法使用，可以换回默认的 GPT 图片模型再试一次。')
  })
})

test('MCP server keeps what a moderation refusal said in Chinese, says what to do next and sends one request', async () => {
  const replies = {
    // 403 would normally move on to the next key; a refusal for what was asked is the same with any key.
    'bare': { status: 403, body: { error: { code: 'content_policy_violation', message: '图片内容审核未通过 (request id: 20261201103000123456789abcdef)' } } },
    'advises': { status: 400, body: { error: { message: '提示词包含敏感词，请修改后重试。' } } },
    'english': { status: 400, body: { error: { code: 'moderation_blocked', message: 'Your request was rejected by the safety system.' } } },
  }
  function respond(request) {
    return replies[jsonBody(request).prompt]
  }
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'] }
  await withServer(config, respond, async ({ call, requests }) => {
    async function failure(prompt) {
      requests.length = 0
      const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt } })
      assert.equal(failed.result.isError, true)
      // Neither another key nor another model: the answer would be the same, and each try is another request.
      assert.equal(requests.length, 1, prompt)
      return failed.result.content[0].text
    }
    assert.equal(await failure('bare'), '图片内容审核未通过。可修改描述后重试。')
    // The refusal already says what to do: nothing is added.
    assert.equal(await failure('advises'), '提示词包含敏感词，请修改后重试。')
    assert.equal(await failure('english'), '内容审核未通过，可修改描述后重试。')
  })
})

test('MCP server does not hand the reason codes of Nano Banana to the customer', async () => {
  const answers = {
    safety: { candidates: [{ content: { parts: [] }, finishReason: 'IMAGE_SAFETY' }] },
    blocked: { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } },
    other: { candidates: [{ finishReason: 'OTHER' }] },
  }
  function respond(request) {
    return { status: 200, body: answers[jsonBody(request).contents[0].parts[0].text] }
  }
  await withServer({ apiKey: 'sk-image-not-real' }, respond, async ({ call }) => {
    async function failure(prompt) {
      const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt, model: 'nano-banana-2' } })
      assert.equal(failed.result.isError, true)
      return failed.result.content[0].text
    }
    assert.equal(await failure('safety'), '内容审核未通过，可修改描述后重试。')
    assert.equal(await failure('blocked'), '内容审核未通过，可修改描述后重试。')
    assert.equal(await failure('other'), '图片服务没有返回图片，可以再试一次。')
  })
})

test('MCP server says the image may already be charged when five minutes pass, and does not try again', async () => {
  // Both keys and a second model are there to be tried; a timeout must use none of them.
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'] }
  await withServer(config, ok, async ({ call, requests }) => {
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(failed.result.isError, true)
    assert.equal(failed.result.content[0].text, timeoutSentence)
    // The old sentence told the AI to lower the quality and draw again, for an image that may be finished and paid for.
    assert.doesNotMatch(failed.result.content[0].text, /画质|调低|300/)
    assert.equal(requests.length, 1)
  }, { requestLimitMs: 200, replyDelayMs: 1500 })
})

test('MCP server draws Grok images through the Images API asking for base64 and no size', async () => {
  await withServer({ codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }, grokOk, async ({ call, requests }) => {
    const generated = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'a lighthouse', model: 'grok-imagine-image', aspect: '1:1' },
    })
    assert.equal(generated.result.isError, undefined)
    assert.equal(generated.result.content[0].mimeType, 'image/jpeg')
    assert.match(generated.result.content[1].text, /^已用 grok-imagine-image 画好。文件：.+不要重新生成。Grok 不能指定尺寸和比例，这张图按它的默认尺寸生成。$/)
    assert.equal(requests[0].url, '/v1/images/generations')
    assert.equal(requests[0].authorization, 'Bearer sk-image-not-real')
    assert.deepEqual(jsonBody(requests[0]), { model: 'grok-imagine-image', prompt: 'a lighthouse', n: 1, response_format: 'b64_json' })
  })
})

test('MCP server sends a retired GPT Image 1 name like any other and moves to the account default when it is refused', async () => {
  // GPT Image 1 and 1.5 left the service on 2026-12-10. The name is no longer refused here: the service answers for it.
  const config = { apiKey: 'sk-test-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'] }
  function retired(request) {
    return jsonBody(request).model.startsWith('gpt-image-1')
      ? { status: 503, body: { error: { message: 'No available compatible accounts' } } }
      : ok()
  }
  await withServer(config, retired, async ({ call, requests }) => {
    for (const model of ['gpt-image-1', 'gpt-image-1.5']) {
      requests.length = 0
      const moved = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', model } })
      assert.equal(moved.result.isError, undefined, model)
      assert.match(moved.result.content[1].text, /^已用 gpt-image-2\.6-flare 画好。/)
      assert.deepEqual(requests.map((request) => jsonBody(request).model), [model, 'gpt-image-2.6-flare'])
    }
  })
})

test('MCP server sends several reference images as image[]', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    const first = path.join(root, 'a.png')
    const second = path.join(root, 'b.png')
    await writeFile(first, pngBytes)
    await writeFile(second, pngBytes)
    const edited = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'merge', images: [first, second] } })
    assert.equal(edited.result.isError, undefined)
    const text = requests[0].body.toString('latin1')
    assert.match(text, /name="image\[\]"; filename="a.png"/)
    assert.match(text, /name="image\[\]"; filename="b.png"/)
  })
})

test('MCP server keeps answering after an oversized request line', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ child, next, call }) => {
    child.stdin.write('x'.repeat(300 * 1024))
    const rejected = await next()
    assert.match(rejected.error.message, /过大/)
    child.stdin.write('tail-of-the-oversized-line\n')
    const pong = await call('ping')
    assert.deepEqual(pong.result, {})
  })
})

const generatePath = path.resolve(__dirname, '..', 'bundled-skills', 'xingmang-ai', 'scripts', 'generate.mjs')

// 「C 盘搬家」把用户目录换成联接后，AI 照着说明敲的路径还是搬家前那条：Node 给脚本的 import.meta.url 是实际位置，
// argv[1] 是敲进来的那条。以前两边直接比，对不上就什么都不做、退出码 0，客户看到的是出图「成功」却没有图。
test('generate.mjs still runs when started through a junction to the skill folder', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'xingmang-image-junction-')))
  try {
    const link = path.join(root, 'moved-home-scripts')
    // A junction needs no privilege on Windows; other systems ignore the type and make a symbolic link.
    await symlink(scriptsRoot, link, 'junction')
    const child = spawn(process.execPath, [path.join(link, 'generate.mjs'), '--help'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    const code = await new Promise((resolve) => child.once('close', resolve))
    assert.equal(code, 0)
    assert.match(stdout, /用法：node generate\.mjs/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('generate.mjs recognizes its own entry across Windows path casing and relocated folders', async () => {
  const { isSameGenerateEntry } = await import(pathToFileURL(generatePath).href)
  const moduleUrl = 'file:///C:/Users/Alice/skills/images/scripts/generate.mjs'
  // Stands in for realpathSync.native on a machine whose C:\Users\Alice was moved to D:\Relocated\Alice.
  function relocated(candidate) {
    return candidate.replace(/^c:\\users\\alice/i, 'D:\\Relocated\\Alice')
  }
  assert.equal(isSameGenerateEntry(undefined, moduleUrl, 'win32', relocated), false)
  assert.equal(isSameGenerateEntry('', moduleUrl, 'win32', relocated), false)
  assert.equal(isSameGenerateEntry('c:\\users\\alice\\skills\\images\\scripts\\generate.mjs', moduleUrl, 'win32', relocated), true)
  assert.equal(isSameGenerateEntry('d:\\relocated\\alice\\skills\\images\\scripts\\generate.mjs', moduleUrl, 'win32', relocated), true)
  assert.equal(isSameGenerateEntry('C:\\Users\\Alice\\skills\\images\\scripts\\other.mjs', moduleUrl, 'win32', relocated), false)
  // POSIX paths stay case-sensitive.
  const posixUrl = 'file:///Users/Alice/skills/images/scripts/generate.mjs'
  assert.equal(isSameGenerateEntry('/Users/Alice/skills/images/scripts/generate.mjs', posixUrl, 'darwin', (p) => p), true)
  assert.equal(isSameGenerateEntry('/users/alice/skills/images/scripts/generate.mjs', posixUrl, 'linux', (p) => p), false)
})

/**
 * Runs the skill's fallback CLI from a copied skill directory against a fake
 * relay. Every fetch is redirected before the script loads, so the production
 * origin in config.json never reaches DNS or a real backend.
 */
async function runGenerate(config, respond, args, options = {}) {
  // generate.mjs only runs main() when argv[1] matches its own resolved URL, and
  // macOS tmpdir sits behind the /var -> /private/var symlink.
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'xingmang-image-generate-')))
  const requests = []
  const httpServer = http.createServer((req, res) => {
    // A relay that never reads the upload: the sockets fill up and the body cannot be sent in full.
    if (options.stall) return void requests.push({ url: req.url })
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const request = {
        url: req.url,
        authorization: req.headers.authorization,
        googleKey: req.headers['x-goog-api-key'],
        userAgent: req.headers['user-agent'],
        contentType: req.headers['content-type'] || '',
        body: Buffer.concat(chunks),
      }
      requests.push(request)
      const reply = respond(request)
      // A test that returns nothing drops the connection without an answer.
      if (!reply) return void req.socket.destroy()
      function send() {
        // `raw` is an answer that is not JSON: the image behind a link, or a redirect with its own headers.
        if (reply.raw) {
          res.writeHead(reply.status, reply.headers ?? {})
          return void res.end(reply.raw)
        }
        res.writeHead(reply.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(reply.body))
      }
      if (options.replyDelayMs) setTimeout(send, options.replyDelayMs)
      else send()
    })
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const port = httpServer.address().port
  try {
    await mkdir(path.join(root, 'scripts'))
    // The skill folder as it is installed: the script next to the helpers it loads when it needs them.
    // `onlyGenerate` stands for a folder a customer deleted or edited the other scripts in; `without`
    // names single files that are gone from it.
    for (const file of options.onlyGenerate ? ['generate.mjs'] : await readdir(scriptsRoot)) {
      if (options.without?.includes(file)) continue
      await copyFile(path.join(scriptsRoot, file), path.join(root, 'scripts', file))
    }
    await writeFile(path.join(root, 'config.json'), JSON.stringify({ baseUrl: 'https://xm.solov.cc', ...config }))
    const preloadPath = path.join(root, 'mock-fetch.mjs')
    await writeFile(preloadPath, `const originalFetch = globalThis.fetch
globalThis.fetch = function (input, init) {
  return originalFetch(${JSON.stringify(`http://127.0.0.1:${port}`)} + new URL(input).pathname, init)
}
`)
    // A function lets a test drop reference images into the throwaway root first.
    const extra = typeof args === 'function' ? await args(root) : args
    // Nothing listens on the port any more: the same refusal a command sandbox without network gives.
    if (options.unreachable) await new Promise((resolve) => httpServer.close(resolve))
    const preloads = ['--import', pathToFileURL(preloadPath).href]
    if (options.uploadLimitMs) {
      const timerPath = path.join(root, 'fast-upload-limit.mjs')
      await writeFile(timerPath, fastUploadLimitSource(options.uploadLimitMs))
      preloads.push('--import', pathToFileURL(timerPath).href)
    }
    if (options.requestLimitMs) {
      const timerPath = path.join(root, 'fast-request-limit.mjs')
      await writeFile(timerPath, fastRequestLimitSource(options.requestLimitMs))
      preloads.push('--import', pathToFileURL(timerPath).href)
    }
    if (options.downloadRetryMs) {
      const timerPath = path.join(root, 'fast-download-retry.mjs')
      await writeFile(timerPath, fastDownloadRetrySource(options.downloadRetryMs))
      preloads.push('--import', pathToFileURL(timerPath).href)
    }
    const child = spawn(process.execPath, [
      ...preloads,
      path.join(root, 'scripts', 'generate.mjs'),
      '--prompt', 'a cat', '--out', path.join(root, 'out.png'), ...extra,
    ], {
      env: { ...process.env, CODEX_SANDBOX_NETWORK_DISABLED: '', ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const code = await new Promise((resolve) => child.once('close', resolve))
    // The throwaway root is gone once this returns: a test that needs to look inside does it here.
    const inspected = options.inspect ? await options.inspect(root) : undefined
    return { code, stdout, stderr, requests, inspected }
  } finally {
    httpServer.closeAllConnections()
    await new Promise((resolve) => httpServer.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
}

function requestedModels(requests) {
  return requests.map((request) => JSON.parse(request.body.toString('utf8')).model)
}

test('generate script uses the model Xingmang picked and falls back to gpt-image-2 when the relay refuses it', async () => {
  const picked = await runGenerate({ apiKey: 'sk-test-not-real', model: 'gpt-image-2.5-flare' }, ok, [])
  assert.equal(picked.code, 0, picked.stderr)
  assert.deepEqual(requestedModels(picked.requests), ['gpt-image-2.5-flare'])

  function refuseNewModel(request) {
    const model = JSON.parse(request.body.toString('utf8')).model
    return model === 'gpt-image-2' ? ok() : { status: 503, body: { error: { message: 'no available channel' } } }
  }
  const fallback = await runGenerate({ apiKey: 'sk-test-not-real', model: 'gpt-image-2.5-flare' }, refuseNewModel, [])
  assert.equal(fallback.code, 0, fallback.stderr)
  assert.deepEqual(requestedModels(fallback.requests), ['gpt-image-2.5-flare', 'gpt-image-2'])
  assert.match(fallback.stderr, /已改用 gpt-image-2/)
})

test('generate script refuses models it cannot draw with and lists the ones it can', async () => {
  const refused = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, ['--model', 'jimeng_high_aes_general_v21_L'])
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /不认识图片模型「jimeng_high_aes_general_v21_L」。能用的有：/)
  assert.match(refused.stderr, /gpt-image-2\.6-flare/)
  assert.match(refused.stderr, /nano-banana-pro/)
  assert.match(refused.stderr, /grok-imagine-image/)
  assert.equal(refused.requests.length, 0)

  const legacy = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, [])
  assert.equal(legacy.code, 0, legacy.stderr)
  assert.deepEqual(requestedModels(legacy.requests), ['gpt-image-2'])
  assert.equal(legacy.requests[0].url, '/v1/images/generations')
})

test('generate script prints only the path on stdout and names the model on stderr', async () => {
  const done = await runGenerate({ apiKey: 'sk-test-not-real', model: 'gpt-image-2.6-flare', fallbackModels: [] }, ok, [])
  assert.equal(done.code, 0, done.stderr)
  assert.equal(done.stdout.trim().split('\n').length, 1)
  assert.match(done.stdout.trim(), /out\.png$/)
  assert.match(done.stderr, /已用 gpt-image-2\.6-flare 出图/)
  assert.deepEqual(jsonBody(done.requests[0]), { model: 'gpt-image-2.6-flare', prompt: 'a cat', n: 1, size: '1024x1024', quality: 'high' })
})

test('generate script exits with code 1 and only the real error when the relay refuses', async () => {
  function refuse() {
    return { status: 400, body: { error: { message: 'prompt rejected sk-leaked-value' } } }
  }
  const failed = await runGenerate({ apiKey: 'sk-test-not-real' }, refuse, [])
  assert.equal(failed.code, 1)
  assert.equal(failed.stdout, '')
  // An English reason is not handed to the AI to repeat: a 4xx becomes the sentence for a request that was not taken.
  assert.equal(failed.stderr.trim(), '图片服务未接受本次请求，图片未生成。请调整描述或参数后重试。')
  assert.doesNotMatch(failed.stderr, /sk-leaked-value|Assertion/)

  // A Chinese reason is the real error and is kept, with any key in it still blacked out.
  function refuseInChinese() {
    return { status: 400, body: { error: { message: '描述里有不支持的内容 sk-leaked-value' } } }
  }
  const kept = await runGenerate({ apiKey: 'sk-test-not-real' }, refuseInChinese, [])
  assert.equal(kept.code, 1)
  assert.equal(kept.stdout, '')
  assert.equal(kept.stderr.trim(), '描述里有不支持的内容 sk-[redacted]')
})

test('generate script stops at the first request when the account balance is too low', async () => {
  const config = {
    codexApiKey: 'sk-codex-not-real',
    apiKey: 'sk-image-not-real',
    model: 'gpt-image-2.6-flare',
    fallbackModels: ['gpt-image-2.5-flare', 'gpt-image-2'],
  }
  const failed = await runGenerate(config, insufficientBalance, [])
  assert.equal(failed.code, 1)
  assert.equal(failed.stdout, '')
  assert.equal(failed.stderr.trim(), insufficientBalanceSentence)
  assert.equal(failed.requests.length, 1)
})

test('generate script says the account cannot draw, without sending anything, when the app found no image group', async () => {
  const failed = await runGenerate(unsupportedConfig, ok, [])
  assert.equal(failed.code, 1)
  assert.equal(failed.stdout, '')
  assert.equal(failed.stderr.trim(), unsupportedAccountSentence)
  assert.equal(failed.requests.length, 0)
})

test('generate script stops at the first request when the group does not allow images', async () => {
  const config = {
    codexApiKey: 'sk-codex-not-real',
    apiKey: 'sk-image-not-real',
    model: 'gpt-image-2.6-flare',
    fallbackModels: ['gpt-image-2.5-flare', 'gpt-image-2'],
  }
  const failed = await runGenerate(config, imageGenerationNotEnabled, [])
  assert.equal(failed.code, 1)
  assert.equal(failed.stderr.trim(), unsupportedAccountSentence)
  assert.equal(failed.requests.length, 1)
})

test('generate script and the MCP server say the same sentence when the account cannot draw', async () => {
  const { UNSUPPORTED_ACCOUNT_MESSAGE, isImageGenerationNotEnabled } = await import(pathToFileURL(generatePath).href)
  assert.equal(UNSUPPORTED_ACCOUNT_MESSAGE, unsupportedAccountSentence)
  const server = await readFile(serverPath, 'utf8')
  assert.ok(server.includes(`const UNSUPPORTED_ACCOUNT_MESSAGE = '${unsupportedAccountSentence}'`))
  assert.equal(isImageGenerationNotEnabled('Image generation is not enabled for this group'), true)
  assert.equal(isImageGenerationNotEnabled('Images API is not supported for this platform'), true)
  assert.equal(isImageGenerationNotEnabled('model_not_found'), false)
  assert.equal(isImageGenerationNotEnabled(undefined), false)
})

test('generate script and the MCP server agree on what counts as an empty balance and how to say it', async () => {
  const { isInsufficientBalance, insufficientBalanceMessage } = await import(pathToFileURL(generatePath).href)
  for (const [status, code, message] of [
    [403, 'insufficient_user_quota', ''],
    [403, '', '用户额度不足, 剩余额度: ＄0.000000'],
    [403, '', '预扣费额度失败, 用户剩余额度: ＄0.137692, 需要预扣费额度: ＄0.200000'],
    [403, '', '订阅额度不足或未配置订阅: no active subscription'],
    [403, 'INSUFFICIENT_BALANCE', 'Insufficient account balance'],
  ]) {
    assert.equal(isInsufficientBalance(status, code, message), true, `${status} ${code} ${message}`)
  }
  for (const [status, code, message] of [
    // The key's own cap, an upstream channel out of credit, and the same words on a status that is not a refusal.
    [403, 'pre_consume_token_quota_failed', 'token quota is not enough, token remain quota: ＄0.010000'],
    [403, '', '令牌额度不足'],
    [429, 'insufficient_quota', 'You exceeded your current quota'],
    [500, 'insufficient_user_quota', '用户额度不足'],
    [403, '', undefined],
  ]) {
    assert.equal(isInsufficientBalance(status, code, message), false, `${status} ${code} ${message}`)
  }
  assert.equal(insufficientBalanceMessage('预扣费额度失败, 用户剩余额度: ＄0.137692, 需要预扣费额度: ＄0.200000'), insufficientBalanceSentence)
  assert.equal(insufficientBalanceMessage('用户额度不足, 剩余额度: ＄0.05'), '当前账号余额不足，无法生成这张图片（剩余 $0.05）。请在管理工具中充值后重试。')
  // Rounding must never print a remaining amount that looks sufficient.
  assert.equal(
    insufficientBalanceMessage('预扣费额度失败, 用户剩余额度: ＄0.199000, 需要预扣费额度: ＄0.200000'),
    '当前账号余额不足，无法生成这张图片（需要 $0.20，剩余 $0.19）。请在管理工具中充值后重试。',
  )
  // Numbers without a currency sign may be quota units, and a missing reason has no numbers at all.
  for (const said of ['用户额度不足, 剩余额度: 68846', 'Insufficient account balance', '', undefined, 42]) {
    assert.equal(insufficientBalanceMessage(said), '当前账号余额不足，无法生成这张图片。请在管理工具中充值后重试。', String(said))
  }
  const generate = await readFile(generatePath, 'utf8')
  const server = await readFile(serverPath, 'utf8')
  for (const shared of [
    'const INSUFFICIENT_BALANCE_STATUSES = new Set([401, 402, 403, 429])',
    'const INSUFFICIENT_BALANCE_PATTERN = /insufficient_user_quota|用户额度不足|预扣费额度失败|订阅额度不足|user quota is not enough|INSUFFICIENT_BALANCE|insufficient account balance/i',
    'const needed = centsOf(/需要预扣费额度[:：]\\s*[＄$]\\s*(\\d+(?:\\.\\d+)?)/.exec(text))',
    'const remainingMatch = /剩余额度[:：]\\s*[＄$]\\s*(-?\\d+(?:\\.\\d+)?)/.exec(text)',
    'return `当前账号余额不足，无法生成这张图片${amounts}。请在管理工具中充值后重试。`',
  ]) {
    assert.ok(generate.includes(shared), shared)
    assert.ok(server.includes(shared), shared)
  }
})

test('generate script exits with code 3 and a fixed diagnosis when the command cannot reach the network', async () => {
  const config = {
    codexApiKey: 'sk-codex-not-real',
    apiKey: 'sk-image-not-real',
    model: 'gpt-image-2.6-flare',
    fallbackModels: ['gpt-image-2'],
  }
  const blocked = await runGenerate(config, ok, [], { unreachable: true })
  assert.equal(blocked.code, 3)
  assert.equal(blocked.stdout, '')
  assert.equal(blocked.stderr.trim(), '无法连接图片服务：这条命令可能被沙箱禁止联网，也可能是当前网络不通。请允许这条命令联网后重新运行一次；仍然失败请检查网络。')

  // Codex marks commands it runs without network; then the reason is not a guess.
  const sandboxed = await runGenerate(config, ok, [], { unreachable: true, env: { CODEX_SANDBOX_NETWORK_DISABLED: '1' } })
  assert.equal(sandboxed.code, 3)
  assert.equal(sandboxed.stderr.trim(), '无法连接图片服务：这条命令被沙箱禁止联网。请允许这条命令联网后重新运行一次。')

  // The request went out and no answer came back: it may have been drawn and charged, so this is
  // not the "run it again with network" exit code, and neither the other key nor the next model is tried.
  const dropped = await runGenerate(config, () => null, [])
  assert.equal(dropped.code, 1)
  assert.equal(dropped.stderr.trim(), '与图片服务的连接中途断开，这次请求可能已经送达并扣费。请先在管理工具的用量记录中确认，再决定是否重新生成。')
  assert.equal(dropped.requests.length, 1)

  // Every other failure keeps exit code 1.
  const refused = await runGenerate(config, () => ({ status: 400, body: { error: { message: 'bad prompt' } } }), [])
  assert.equal(refused.code, 1)
})

test('generate script creates the output folder before drawing', async () => {
  const done = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, (root) => {
    return ['--out', path.join(root, 'outputs', 'today', 'cat.png')]
  }, {
    async inspect(root) {
      return {
        image: await readFile(path.join(root, 'outputs', 'today', 'cat.png')),
        names: await readdir(path.join(root, 'outputs', 'today')),
      }
    },
  })
  assert.equal(done.code, 0, done.stderr)
  assert.match(done.stdout.trim(), /outputs[\\/]today[\\/]cat\.png$/)
  assert.deepEqual(done.inspected.image, Buffer.from(fixture, 'base64'))
  // The empty file that proved the folder takes writes is gone again.
  assert.deepEqual(done.inspected.names, ['cat.png'])
  assert.equal(done.requests.length, 1)
})

test('generate script refuses a location it cannot save to before any request is sent', async () => {
  // A plain file where the folder should be: making the folder fails on every platform, and for root too.
  const blocked = await runGenerate({ codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }, ok, async (root) => {
    await writeFile(path.join(root, 'taken'), 'not a folder')
    return ['--out', path.join(root, 'taken', 'cat.png')]
  })
  assert.equal(blocked.code, 1)
  assert.equal(blocked.stdout, '')
  assert.match(blocked.stderr.trim(), /^保存位置无法写入：.*taken。尚未开始生成，未产生扣费；请把 --out 换成可以写入的位置后重新运行。$/)
  assert.equal(blocked.requests.length, 0)

  const folder = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
    await mkdir(path.join(root, 'album'))
    return ['--out', path.join(root, 'album')]
  })
  assert.equal(folder.code, 1)
  assert.equal(folder.stdout, '')
  assert.match(folder.stderr.trim(), /^--out 需要写到文件名，.*album 是一个文件夹。尚未开始生成，未产生扣费；请改成文件路径后重新运行。$/)
  assert.equal(folder.requests.length, 0)
})

test('generate script refuses a folder the sandbox made read-only before any request is sent', {
  // Root writes through the mode bits, and Windows does not take write access away with chmod.
  skip: process.platform === 'win32' || process.getuid() === 0,
}, async () => {
  const blocked = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
    await mkdir(path.join(root, 'locked'), { mode: 0o555 })
    return ['--out', path.join(root, 'locked', 'cat.png')]
  })
  assert.equal(blocked.code, 1)
  assert.match(blocked.stderr, /^保存位置无法写入：/)
  assert.equal(blocked.requests.length, 0)
})

test('generate script keeps a drawn image in the temp folder when the chosen location stops taking it', async () => {
  // The folder passed the check before the request; the file name the image ends up with (--out plus
  // the extension of what came back) is taken by a folder, so the write after drawing fails.
  const tempHome = await realpath(await mkdtemp(path.join(os.tmpdir(), 'xingmang-image-fallback-')))
  try {
    const done = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
      await mkdir(path.join(root, 'cat.png'))
      return ['--out', path.join(root, 'cat')]
    }, { env: { TMPDIR: tempHome, TEMP: tempHome, TMP: tempHome } })
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.requests.length, 1)
    const saved = done.stdout.trim()
    assert.equal(path.basename(saved), 'cat.png')
    assert.equal(path.dirname(path.dirname(await realpath(saved))), tempHome)
    assert.deepEqual(await readFile(saved), Buffer.from(fixture, 'base64'))
    assert.ok(done.stderr.includes(`原保存位置写入失败，图片已保存到备用位置：${saved}`), done.stderr)
    assert.match(done.stderr, /已用 gpt-image-2 出图/)
  } finally {
    await rm(tempHome, { recursive: true, force: true })
  }
})

test('generate script says the image was charged when it can be saved nowhere', async () => {
  // The temp folder itself is a plain file, so the spare location fails as well.
  const tempHome = await realpath(await mkdtemp(path.join(os.tmpdir(), 'xingmang-image-fallback-')))
  try {
    const blockedTemp = path.join(tempHome, 'not-a-folder')
    await writeFile(blockedTemp, 'x')
    const failed = await runGenerate({ codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', fallbackModels: ['gpt-image-2.5-flare'] }, ok, async (root) => {
      await mkdir(path.join(root, 'cat.png'))
      return ['--out', path.join(root, 'cat')]
    }, { env: { TMPDIR: blockedTemp, TEMP: blockedTemp, TMP: blockedTemp } })
    assert.equal(failed.code, 1)
    assert.equal(failed.stdout, '')
    assert.equal(failed.stderr.trim(), '图片已生成，但原保存位置和备用位置均写入失败。本次已扣费，请勿立即重新生成；请先确认磁盘空间和保存位置。')
    // Drawn once: a failed save never asks the relay for the picture again.
    assert.equal(failed.requests.length, 1)
  } finally {
    await rm(tempHome, { recursive: true, force: true })
  }
})

test('generate script turns a relay error without a reason into a plain sentence', async () => {
  // new-api fills an empty upstream reason with the error type name (Mac acceptance R9: Grok edits showed "openai_error").
  function placeholder() {
    return { status: 400, body: { error: { message: 'openai_error', type: 'openai_error' } } }
  }
  const edit = await runGenerate({ codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }, placeholder, async (root) => {
    await writeFile(path.join(root, 'a.png'), pngBytes)
    return ['--model', 'grok-imagine-image', '--image', path.join(root, 'a.png')]
  })
  assert.equal(edit.code, 1)
  assert.equal(edit.stdout, '')
  assert.equal(edit.stderr.trim(), 'grok-imagine-image 这次没能改图，图片服务没说原因。可以换回默认的 GPT 图片模型再试一次。')
  assert.equal(edit.requests[0].url, '/v1/images/edits')

  function badGateway() {
    return { status: 502, body: '<html>Bad Gateway</html>' }
  }
  const config = { apiKey: 'sk-test-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'] }
  const draw = await runGenerate(config, badGateway, [])
  assert.equal(draw.code, 1)
  // A gateway error says nothing about the model, so the next one is not tried.
  assert.deepEqual(requestedModels(draw.requests), ['gpt-image-2.6-flare'])
  assert.equal(draw.stderr.trim(), 'gpt-image-2.6-flare 这次没能出图，图片服务没说原因。可以稍后再试一次。')

  // A reason the upstream wrote as a plain string is still read as the reason; it is English, so the AI gets
  // the sentence for that kind of refusal.
  function plainString() {
    return { status: 400, body: { code: 'Client specified an invalid argument', error: 'Prompt is too long' } }
  }
  const said = await runGenerate({ apiKey: 'sk-image-not-real' }, plainString, ['--model', 'grok-imagine-image'])
  assert.equal(said.code, 1)
  assert.equal(said.stderr.trim(), '描述过长，请缩短后重试。')
})

test('generate script and the MCP server agree on which relay errors say nothing', async () => {
  const { isUnexplainedUpstreamMessage, unexplainedFailureMessage } = await import(pathToFileURL(generatePath).href)
  for (const message of ['', '   ', 'openai_error', 'upstream_error', 'new_api_error', ' gemini_error ', 'claude_error', null, undefined, 42]) {
    assert.equal(isUnexplainedUpstreamMessage(message), true, String(message))
  }
  for (const message of ['model price not configured', '分组 图片模型 下模型 gpt-image-3 无可用渠道', 'insufficient_quota', 'error', 'HTTP 500']) {
    assert.equal(isUnexplainedUpstreamMessage(message), false, message)
  }
  assert.equal(unexplainedFailureMessage('nano-banana-2', 'gemini', false), 'nano-banana-2 这次没能出图，图片服务没说原因。可以换回默认的 GPT 图片模型再试一次。')
  const generate = await readFile(generatePath, 'utf8')
  const server = await readFile(serverPath, 'utf8')
  for (const shared of [
    'const PLACEHOLDER_ERROR_MESSAGE_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*_error$/i',
    "const next = family === 'openai' ? '可以稍后再试一次。' : '可以换回默认的 GPT 图片模型再试一次。'",
    'return `${model} 这次没能${action}，图片服务没说原因。${next}`',
  ]) {
    assert.ok(generate.includes(shared), shared)
    assert.ok(server.includes(shared), shared)
  }
})

test('generate script prints a fixed sentence instead of English relay wording', async () => {
  const single = { apiKey: 'sk-test-not-real', model: 'gpt-image-2', fallbackModels: [] }
  async function failure(config, reply, args = []) {
    const failed = await runGenerate(config, () => reply, args)
    assert.equal(failed.code, 1)
    assert.equal(failed.stdout, '')
    return failed
  }
  // The script has no log of its own: whatever it prints is read by the AI, so the original is not printed at all.
  const instructions = await failure(single, { status: 500, body: { error: { message: instructionsForTheAi } } })
  assert.equal(instructions.stderr.trim(), '本次未能生成图片，可以再试一次。')
  const unavailable = await failure(single, { status: 503, body: { error: { message: 'No available compatible accounts' } } })
  assert.equal(unavailable.stderr.trim(), 'gpt-image-2 目前无法使用，请稍后再试。')
  const limited = await failure(single, { status: 429, body: { error: { message: 'Rate limit reached for requests' } } })
  assert.equal(limited.stderr.trim(), '请求过于频繁，请稍后再试。')
  const key = await failure(single, { status: 401, body: { error: { message: 'Invalid token' } } })
  assert.equal(key.stderr.trim(), '当前账号的密钥未被接受，请打开管理工具重新登录当前账号后重试。')
  const busy = await failure(single, { status: 503, body: { error: { message: '当前分组上游负载已饱和，请稍后再试 (request id: 20261201103000123456789abcdef)' } } })
  assert.equal(busy.stderr.trim(), '当前分组上游负载已饱和，请稍后再试')
  // Two keys, no clear refusal: the second one is not tried.
  const both = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', model: 'gpt-image-2', fallbackModels: ['gpt-image-2.5-flare'] }
  for (const reply of [{ status: 503, body: { error: { message: 'upstream request timed out' } } }, { status: 503, body: '<html>Service Unavailable</html>' }, { status: 504, body: '<html>Gateway Time-out</html>' }]) {
    const unsure = await failure(both, reply)
    assert.equal(unsure.stderr.trim(), unconfirmedSentence)
    assert.equal(unsure.requests.length, 1)
  }
  // An answer of 200 that carries an error and no image is worded the same way.
  const empty = await failure(single, { status: 200, body: { error: { message: instructionsForTheAi } } })
  assert.equal(empty.stderr.trim(), '本次未能生成图片，可以再试一次。')
  const nothing = await failure(single, { status: 200, body: { data: [] } })
  assert.equal(nothing.stderr.trim(), '图片服务没有返回图片，可以再试一次。')

  // Every model on the list refused: the one that was asked for is named, with what was tried after it.
  const chain = { apiKey: 'sk-test-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2.5-flare', 'gpt-image-2'] }
  const all = await failure(chain, { status: 503, body: { error: { message: 'No available compatible accounts' } } })
  assert.equal(all.stderr.trim(), 'gpt-image-2.6-flare 目前无法使用，改用 gpt-image-2.5-flare、gpt-image-2 后仍未成功。请稍后再试。')
  assert.deepEqual(requestedModels(all.requests), ['gpt-image-2.6-flare', 'gpt-image-2.5-flare', 'gpt-image-2'])

  const other = await failure({ apiKey: 'sk-image-not-real' }, { status: 503, body: { error: { message: 'no available channel' } } }, ['--model', 'grok-imagine-image'])
  assert.equal(other.stderr.trim(), 'grok-imagine-image 目前无法使用，可以换回默认的 GPT 图片模型再试一次。')

  const safety = await failure({ apiKey: 'sk-image-not-real' }, { status: 200, body: { candidates: [{ finishReason: 'IMAGE_SAFETY' }] } }, ['--model', 'nano-banana-2'])
  assert.equal(safety.stderr.trim(), '内容审核未通过，可修改描述后重试。')
  const unknown = await failure({ apiKey: 'sk-image-not-real' }, { status: 200, body: { candidates: [{ finishReason: 'OTHER' }] } }, ['--model', 'nano-banana-2'])
  assert.equal(unknown.stderr.trim(), '图片服务没有返回图片，可以再试一次。')
})

test('generate script keeps what a moderation refusal said in Chinese, says what to do next and sends one request', async () => {
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'] }
  // 403 would normally move on to the next key; a refusal for what was asked is the same with any key.
  const bare = await runGenerate(config, () => ({
    status: 403, body: { error: { code: 'content_policy_violation', message: '图片内容审核未通过 (request id: 20261201103000123456789abcdef)' } },
  }), [])
  assert.equal(bare.code, 1)
  assert.equal(bare.stderr.trim(), '图片内容审核未通过。可修改描述后重试。')
  assert.equal(bare.requests.length, 1)

  const english = await runGenerate(config, () => ({
    status: 400, body: { error: { code: 'moderation_blocked', message: 'Your request was rejected by the safety system.' } },
  }), [])
  assert.equal(english.code, 1)
  assert.equal(english.stderr.trim(), '内容审核未通过，可修改描述后重试。')
  assert.equal(english.requests.length, 1)
})

test('generate script says the image may already be charged when five minutes pass, and does not try again', async () => {
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'] }
  const late = await runGenerate(config, ok, [], { requestLimitMs: 200, replyDelayMs: 1500 })
  assert.equal(late.code, 1)
  assert.equal(late.stdout, '')
  assert.equal(late.stderr.trim(), timeoutSentence)
  assert.equal(late.requests.length, 1)
})

function functionSource(text, name) {
  const start = text.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, name)
  return text.slice(start, text.indexOf('\n}\n', start) + 3)
}

test('generate script and the MCP server agree on how a relay failure is worded', async () => {
  const { describeUpstreamFailure, geminiNoImageMessage, allModelsUnavailableMessage } = await import(pathToFileURL(generatePath).href)
  for (const [status, code, message, model, family, expected] of [
    [500, '', instructionsForTheAi, 'gpt-image-2', 'openai', '本次未能生成图片，可以再试一次。'],
    [503, '', 'No available compatible accounts', 'gpt-image-2.5', 'openai', 'gpt-image-2.5 目前无法使用，请稍后再试。'],
    [503, 'model_not_found', '分组 图片模型 下模型 nano-banana-2 无可用渠道', 'nano-banana-2', 'gemini', 'nano-banana-2 目前无法使用，可以换回默认的 GPT 图片模型再试一次。'],
    [400, 'content_policy_violation', '图片内容审核未通过', 'gpt-image-2', 'openai', '图片内容审核未通过。可修改描述后重试。'],
    [400, '', '输入内容违规！', 'gpt-image-2', 'openai', '输入内容违规。可修改描述后重试。'],
    [400, '', '提示词包含敏感词，请更换描述', 'gpt-image-2', 'openai', '提示词包含敏感词，请更换描述'],
    [400, 'moderation_blocked', 'Your request was rejected by the safety system.', 'gpt-image-2', 'openai', '内容审核未通过，可修改描述后重试。'],
    [400, '', '未找到目标图片（request id：abc123）', 'gpt-image-2', 'openai', '未找到目标图片'],
    [400, '', 'Prompt is too long', 'grok-imagine-image', 'grok', '描述过长，请缩短后重试。'],
    [429, '', 'try again later', 'gpt-image-2', 'openai', '请求过于频繁，请稍后再试。'],
    [403, '', 'forbidden', 'gpt-image-2', 'openai', '当前账号的密钥未被接受，请打开管理工具重新登录当前账号后重试。'],
    [422, '', 'Unprocessable', 'gpt-image-2', 'openai', '图片服务未接受本次请求，图片未生成。请调整描述或参数后重试。'],
    [502, '', 'Bad Gateway', 'gpt-image-2', 'openai', '本次未能生成图片，可以再试一次。'],
    [200, '', 'Something went wrong', 'gpt-image-2', 'openai', '本次未能生成图片，可以再试一次。'],
  ]) {
    assert.equal(describeUpstreamFailure(status, code, message, model, family), expected, `${status} ${code} ${message}`)
  }
  assert.equal(geminiNoImageMessage('I cannot draw that.', 'STOP'), '图片服务没有返回图片：I cannot draw that.')
  assert.equal(geminiNoImageMessage('', 'SAFETY'), '内容审核未通过，可修改描述后重试。')
  assert.equal(geminiNoImageMessage('', undefined), '图片服务没有返回图片，可以再试一次。')
  assert.equal(allModelsUnavailableMessage('gpt-image-4', ['gpt-image-4', 'gpt-image-3']), 'gpt-image-4 目前无法使用，改用 gpt-image-3 后仍未成功。请稍后再试。')

  const generate = (await readFile(generatePath, 'utf8')).replace(/^export function /gm, 'function ')
  const server = await readFile(serverPath, 'utf8')
  for (const name of ['isModerationRefusal', 'describeUpstreamFailure', 'geminiNoImageMessage', 'allModelsUnavailableMessage']) {
    assert.equal(functionSource(generate, name), functionSource(server, name), name)
  }
  for (const shared of [
    'const MODERATION_PATTERN = /moderation|content[_ ]policy|content[_ ]filter|safety system|safety_violations|sensitive_words|审核|违规|敏感词|安全策略/i',
    'const HAS_CHINESE_PATTERN = /[\\u4e00-\\u9fff]/',
    'const REQUEST_ID_SUFFIX_PATTERN = /\\s*[（(]\\s*request id[:：][^)）]*[)）]\\s*$/i',
    'const ALREADY_ADVISES_PATTERN = /修改|调整|更换|换一/',
    'const PROMPT_TOO_LONG_PATTERN = /prompt.{0,40}too long|too long.{0,40}prompt|maximum.{0,20}(?:length|characters)/i',
    `const TIMEOUT_MESSAGE = '${timeoutSentence}'`,
    'const GEMINI_BLOCKED_REASON_PATTERN = /SAFETY|PROHIBITED|BLOCKLIST|RECITATION|SPII/i',
    'switchKey && !isModerationRefusal(code, message)',
  ]) {
    assert.ok(generate.includes(shared), shared)
    assert.ok(server.includes(shared), shared)
  }
})

test('generate script never passes relay wording without Chinese on to the AI with random inputs', async () => {
  const fc = require('fast-check')
  const { describeUpstreamFailure } = await import(pathToFileURL(generatePath).href)
  const model = 'gpt-image-2'
  const fixedSentences = new Set([
    `${model} 目前无法使用，请稍后再试。`,
    '内容审核未通过，可修改描述后重试。',
    '描述过长，请缩短后重试。',
    '请求过于频繁，请稍后再试。',
    '当前账号的密钥未被接受，请打开管理工具重新登录当前账号后重试。',
    '图片服务未接受本次请求，图片未生成。请调整描述或参数后重试。',
    '本次未能生成图片，可以再试一次。',
  ])
  const status = fc.integer({ min: 200, max: 599 })
  const code = fc.oneof(fc.constant(''), fc.constantFrom('model_not_found', 'content_policy_violation', 'invalid_request_error', 'rate_limit_exceeded'))
  // Whatever an upstream writes without a single Chinese character (English, codes, other scripts, emoji):
  // the AI gets one of the fixed sentences and nothing of the original.
  const withoutChinese = fc.string({ unit: 'grapheme', maxLength: 200 }).filter((message) => !/[一-鿿]/.test(message))
  fc.assert(fc.property(status, code, withoutChinese, (statusValue, codeValue, message) => {
    assert.ok(fixedSentences.has(describeUpstreamFailure(statusValue, codeValue, message, model, 'openai')), message)
  }))
  // A moderation refusal written in Chinese is never swapped for a fixed sentence: the words the upstream used stay.
  // (404 is left out: that status says the model is not there, whatever words come with it.)
  const chineseReason = fc.string({ unit: fc.constantFrom(...'图片内容描述含有不被允许的词语人物暴力'), minLength: 1, maxLength: 30 })
  fc.assert(fc.property(status.filter((value) => value !== 404), chineseReason, (statusValue, reason) => {
    const said = describeUpstreamFailure(statusValue, 'content_policy_violation', `${reason}审核未通过`, model, 'openai')
    assert.ok(said.startsWith(`${reason}审核未通过`), said)
  }))
})

test('generate script falls through the account default chain in order', async () => {
  function refuseNewModels(request) {
    return jsonBody(request).model === 'gpt-image-2' ? ok() : { status: 503, body: { error: { message: 'no available channel' } } }
  }
  const config = { apiKey: 'sk-test-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2.5-flare', 'gpt-image-2'] }
  const fallen = await runGenerate(config, refuseNewModels, [])
  assert.equal(fallen.code, 0, fallen.stderr)
  assert.deepEqual(requestedModels(fallen.requests), ['gpt-image-2.6-flare', 'gpt-image-2.5-flare', 'gpt-image-2'])
  assert.match(fallen.stderr, /gpt-image-2\.6-flare 目前无法使用，已改用 gpt-image-2。/)
  assert.match(fallen.stderr, /已用 gpt-image-2 出图/)

  // A named GPT image model that cannot be used right now moves to the account defaults as well, and says so.
  const named = await runGenerate(config, refuseNewModels, ['--model', 'gpt-image-2.5-flare'])
  assert.equal(named.code, 0, named.stderr)
  assert.deepEqual(requestedModels(named.requests), ['gpt-image-2.5-flare', 'gpt-image-2.6-flare', 'gpt-image-2'])
  assert.match(named.stderr, /gpt-image-2\.5-flare 目前无法使用，已改用 gpt-image-2。/)

  // Refused for what was asked, not for the model: the named model is the only one tried.
  function moderated() {
    return { status: 400, body: { error: { code: 'content_policy_violation', message: '图片内容审核未通过' } } }
  }
  const refused = await runGenerate(config, moderated, ['--model', 'gpt-image-2.5-sunburst'])
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /图片内容审核未通过/)
  assert.deepEqual(requestedModels(refused.requests), ['gpt-image-2.5-sunburst'])

  // Another vendor's model costs and looks different: a named one is never traded for a GPT image model.
  function noChannel() {
    return { status: 503, body: { error: { message: '分组 图片模型 下模型 nano-banana-2 无可用渠道' } } }
  }
  const kept = await runGenerate(config, noChannel, ['--model', 'nano-banana-2'])
  assert.equal(kept.code, 1)
  assert.equal(kept.requests.length, 1)
  assert.match(kept.requests[0].url, /nano-banana-2:generateContent/)
})

test('generate script changes model only when the relay says this model cannot be used right now', async () => {
  const config = {
    codexApiKey: 'sk-codex-not-real',
    apiKey: 'sk-image-not-real',
    model: 'gpt-image-2.6-flare',
    fallbackModels: ['gpt-image-2.5-flare', 'gpt-image-2'],
  }
  function moderation() {
    return { status: 400, body: { error: { message: '图片内容审核未通过，请修改描述后重试', code: 'content_policy_violation' } } }
  }
  const refused = await runGenerate(config, moderation, [])
  assert.equal(refused.code, 1)
  assert.equal(refused.stderr.trim(), '图片内容审核未通过，请修改描述后重试')
  assert.deepEqual(requestedModels(refused.requests), ['gpt-image-2.6-flare'])

  const limited = await runGenerate(config, () => ({ status: 429, body: { error: { message: 'try again later' } } }), [])
  assert.equal(limited.code, 1)
  assert.deepEqual(limited.requests.map((request) => [request.authorization, jsonBody(request).model]), [
    ['Bearer sk-codex-not-real', 'gpt-image-2.6-flare'],
    ['Bearer sk-image-not-real', 'gpt-image-2.6-flare'],
  ])

  function retired(request) {
    return jsonBody(request).model === 'gpt-image-2.6-flare'
      ? { status: 404, body: { error: { message: 'The model does not exist', code: 'model_not_found' } } }
      : ok()
  }
  const moved = await runGenerate(config, retired, [])
  assert.equal(moved.code, 0, moved.stderr)
  assert.deepEqual(requestedModels(moved.requests), ['gpt-image-2.6-flare', 'gpt-image-2.5-flare'])
  assert.match(moved.stderr, /gpt-image-2\.6-flare 目前无法使用，已改用 gpt-image-2\.5-flare。/)
})

test('generate script and the MCP server agree on when a model counts as unavailable', async () => {
  const { isModelUnavailable } = await import(pathToFileURL(generatePath).href)
  for (const [status, code, message] of [
    [404, '', 'not found'],
    [503, 'model_not_found', '当前分组 default 下对于模型 gpt-image-3 无可用渠道'],
    [503, '', '分组 图片模型 下模型 gpt-image-3 无可用渠道'],
    [503, '', 'no available channel for gpt-image-2.5-flare'],
    [503, '', 'No available compatible accounts'],
    [500, 'model_price_error', '模型 gpt-image-3 倍率或价格未配置，请联系管理员设置'],
  ]) {
    assert.equal(isModelUnavailable(status, code, message), true, `${status} ${code} ${message}`)
  }
  for (const [status, code, message] of [
    [400, 'content_policy_violation', '图片内容审核未通过'],
    [400, '', '未找到目标图片'],
    [503, '', 'Service Unavailable'],
    [429, '', 'rate limited'],
    [502, '', undefined],
  ]) {
    assert.equal(isModelUnavailable(status, code, message), false, `${status} ${code} ${message}`)
  }
  const generate = await readFile(generatePath, 'utf8')
  const server = await readFile(serverPath, 'utf8')
  for (const shared of [
    "const MODEL_UNAVAILABLE_CODES = new Set(['model_not_found', 'model_price_error'])",
    'const MODEL_UNAVAILABLE_PATTERN = /model_not_found|无可用渠道|no available channel|no available compatible accounts|倍率或价格未配置|ratio or price not set/i',
    "return status === 404 || MODEL_UNAVAILABLE_CODES.has(code) || MODEL_UNAVAILABLE_PATTERN.test(typeof message === 'string' ? message : '')",
    'const REFUSED_BUSY_PATTERN = /上游负载已饱和/',
    "const UNCONFIRMED_MESSAGE = '图片服务没有给出结果，本次可能已扣费。请先在管理工具的用量记录中确认，再决定是否重新生成。'",
    'if (status !== 503) return status === 401 || status === 403 || status === 429',
    "return isModelUnavailable(status, code, message) || REFUSED_BUSY_PATTERN.test(typeof message === 'string' ? message : '')",
    'return (status === 503 || status === 504) && !canTryAnotherKey(status, code, message) && !isModerationRefusal(code, message)',
    '目前无法使用，已改用',
    'function modelsToTry(requested, family, chain, fits) {',
    '  if (requested === chain[0]) return chain',
    "  if (family !== 'openai') return [requested]",
    '  return [requested, ...chain.filter((model) => model !== requested && fits(model))]',
  ]) {
    assert.ok(generate.includes(shared), shared)
    assert.ok(server.includes(shared), shared)
  }
})

test('generate script converts size tiers, aspect ratios and background', async () => {
  const wide = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, ['--size', '2K', '--aspect', '16:9', '--background', 'transparent', '--quality', 'low'])
  assert.equal(wide.code, 0, wide.stderr)
  assert.deepEqual(jsonBody(wide.requests[0]), {
    model: 'gpt-image-2', prompt: 'a cat', n: 1, size: '2048x1152', quality: 'low', background: 'transparent',
  })
  const uhd = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, ['--size', '4K', '--aspect', '16:9'])
  assert.equal(jsonBody(uhd.requests[0]).size, '3840x2160')
  // Width and height already say the ratio: an aspect that agrees with them is simply not needed.
  for (const [size, aspect] of [['1536x864', '16:9'], ['800x800', '1:1'], ['1920x1088', '16:9']]) {
    const agreed = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, ['--size', size, '--aspect', aspect])
    assert.equal(agreed.code, 0, agreed.stderr)
    assert.equal(jsonBody(agreed.requests[0]).size, size)
  }
  const both = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, ['--size', '1024x768', '--aspect', '16:9'])
  assert.equal(both.code, 1)
  assert.equal(both.stderr.trim(), '--size 写的 1024x768 比例是 4:3，--aspect 写的是 16:9，两边不一致。请只保留其中一个，或把两边改成同一个比例。')
  assert.equal(both.requests.length, 0)
  const odd = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, ['--size', '1000x1000'])
  assert.equal(odd.code, 1)
  assert.match(odd.stderr, /16 的倍数/)
})

test('generate script refuses a written size gpt-image-2 cannot draw before sending anything and names the nearest one', async () => {
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'] }
  for (const [written, usable] of refusedSizes) {
    const refused = await runGenerate(config, ok, async (root) => {
      await writeFile(path.join(root, 'a.png'), pngBytes)
      return ['--size', written, '--image', path.join(root, 'a.png')]
    })
    assert.equal(refused.code, 1)
    assert.equal(refused.stdout, '')
    assert.equal(refused.stderr.trim(), sizeRefusal(written, usable))
    assert.equal(refused.requests.length, 0)
  }
  const largest = await runGenerate(config, ok, ['--size', '4096x4096'])
  assert.equal(largest.code, 0, largest.stderr)
  assert.deepEqual(largest.requests.map((request) => jsonBody(request).size), ['4096x4096'])

  // A series this script has no rules for is left to the relay, and the gpt-image-2 defaults the size does not fit are skipped.
  function nothingAvailable() {
    return { status: 503, body: { error: { message: 'No available compatible accounts' } } }
  }
  const other = await runGenerate(config, nothingAvailable, ['--model', 'gpt-image-4', '--size', '5000x5000'])
  assert.equal(other.code, 1)
  // Once with each key, and never with the defaults.
  assert.deepEqual(requestedModels(other.requests), ['gpt-image-4', 'gpt-image-4'])
})

test('generate script names the size it actually drew next to the model', async () => {
  const drawn = await runGenerate({ apiKey: 'sk-test-not-real' }, respondWithImage(pngHeader(2048, 1152)), ['--size', '2K', '--aspect', '16:9'])
  assert.equal(drawn.code, 0, drawn.stderr)
  assert.equal(drawn.stderr.trim().split('\n').at(-1), '已用 gpt-image-2 出图，2048x1152')
  // Bytes whose size cannot be read still finish; the line just leaves the size out.
  const unreadable = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, [])
  assert.equal(unreadable.code, 0, unreadable.stderr)
  assert.equal(unreadable.stderr.trim().split('\n').at(-1), '已用 gpt-image-2 出图')
})

test('generate script and the MCP server agree on which written sizes gpt-image-2 takes', async () => {
  const { nearestUsableSize, customSizeProblem } = await import(pathToFileURL(generatePath).href)
  for (const [written, usable] of refusedSizes) {
    const [width, height] = written.split('x').map(Number)
    assert.equal(customSizeProblem(width, height), sizeRefusal(written, usable))
  }
  for (const [width, height] of [[256, 256], [1024, 1024], [2048, 2896], [4096, 4096], [3840, 2160], [4096, 256]]) {
    assert.equal(customSizeProblem(width, height), '', `${width}x${height}`)
    assert.deepEqual(nearestUsableSize(width, height), { width, height })
  }
  const generate = await readFile(generatePath, 'utf8')
  const server = await readFile(serverPath, 'utf8')
  for (const shared of [
    'const CUSTOM_SIZE_MIN_SIDE = 256',
    'const CUSTOM_SIZE_MAX_SIDE = 4096',
    'const scale = Math.min(1, CUSTOM_SIZE_MAX_SIDE / Math.max(width, height, 1))',
    'return Math.min(CUSTOM_SIZE_MAX_SIDE, Math.max(CUSTOM_SIZE_MIN_SIDE, Math.round(side * scale / 16) * 16))',
    'return side >= CUSTOM_SIZE_MIN_SIDE && side <= CUSTOM_SIZE_MAX_SIDE && side % 16 === 0',
    'return `${width}x${height} 不可用：宽和高均须为 16 的倍数，且在 ${CUSTOM_SIZE_MIN_SIDE} 到 ${CUSTOM_SIZE_MAX_SIDE} 之间。可改用 ${nearest.width}x${nearest.height}。尚未开始生成，未产生扣费。`',
  ]) {
    assert.ok(generate.includes(shared), shared)
    assert.ok(server.includes(shared), shared)
  }
  // The same rule the app itself draws by, so a size refused in one place is not accepted in the other.
  const protocol = await readFile(path.resolve(__dirname, '..', 'electron', 'ai-chat-protocol.ts'), 'utf8')
  assert.match(protocol, /const GPT_IMAGE_2_POLICY: ImageSizePolicy = \{\s+kind: 'divisible',\s+divisor: 16,\s+min: 256,\s+max: 4096,/)
})

test('generate script always suggests a size gpt-image-2 takes with random inputs', async () => {
  const fc = require('fast-check')
  const { nearestUsableSize, customSizeProblem } = await import(pathToFileURL(generatePath).href)
  fc.assert(fc.property(fc.integer({ min: 0, max: 99999 }), fc.integer({ min: 0, max: 99999 }), (width, height) => {
    const nearest = nearestUsableSize(width, height)
    // Whatever was written, the suggestion itself passes the check, so following it never loops.
    assert.equal(customSizeProblem(nearest.width, nearest.height), '')
    // A size that already passes is never moved.
    if (!customSizeProblem(width, height)) assert.deepEqual(nearest, { width, height })
    else assert.ok(customSizeProblem(width, height).includes(`可改用 ${nearest.width}x${nearest.height}。`))
  }))
})

test('generate script edits with several reference images as image[]', async () => {
  const edited = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
    await writeFile(path.join(root, 'a.png'), pngBytes)
    await writeFile(path.join(root, 'b.jpg'), jpegBytes)
    return ['--image', path.join(root, 'a.png'), '--image', path.join(root, 'b.jpg')]
  })
  assert.equal(edited.code, 0, edited.stderr)
  assert.equal(edited.requests[0].url, '/v1/images/edits')
  const text = edited.requests[0].body.toString('latin1')
  assert.match(text, /name="image\[\]"; filename="a.png"\r\nContent-Type: image\/png/)
  assert.match(text, /name="image\[\]"; filename="b.jpg"\r\nContent-Type: image\/jpeg/)
  assert.match(text, /name="quality"\r\n\r\nhigh/)

  const notImage = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
    await writeFile(path.join(root, 'notes.png'), 'not an image')
    return ['--image', path.join(root, 'notes.png')]
  })
  assert.equal(notImage.code, 1)
  assert.match(notImage.stderr, /不是 PNG、JPEG、WebP/)
  assert.equal(notImage.requests.length, 0)
})

test('generate script draws Nano Banana through the Gemini native endpoint with the image key', async () => {
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }
  const drawn = await runGenerate(config, geminiOk, ['--model', 'nano-banana-pro', '--size', '2K', '--aspect', '9:16'])
  assert.equal(drawn.code, 0, drawn.stderr)
  assert.equal(drawn.requests.length, 1)
  assert.equal(drawn.requests[0].url, '/v1beta/models/nano-banana-pro:generateContent')
  assert.equal(drawn.requests[0].googleKey, 'sk-image-not-real')
  assert.deepEqual(jsonBody(drawn.requests[0]).generationConfig, {
    responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '9:16', imageSize: '2K' },
  })
  // The answer is a JPEG, so the .png the AI asked for becomes .jpg.
  assert.match(drawn.stdout.trim(), /out\.jpg$/)
  assert.match(drawn.stderr, /已用 nano-banana-pro 出图/)

  const edited = await runGenerate(config, geminiOk, async (root) => {
    await writeFile(path.join(root, 'a.png'), pngBytes)
    return ['--model', 'gemini-3.1-flash-image', '--image', path.join(root, 'a.png')]
  })
  assert.equal(edited.code, 0, edited.stderr)
  assert.deepEqual(jsonBody(edited.requests[0]).contents[0].parts, [
    { text: 'a cat' },
    { inlineData: { mimeType: 'image/png', data: pngBytes.toString('base64') } },
  ])

  const noKey = await runGenerate({ codexApiKey: 'sk-codex-not-real' }, geminiOk, ['--model', 'nano-banana-2'])
  assert.equal(noKey.code, 1)
  assert.match(noKey.stderr, /只能用图片模型分组的 Key/)
  assert.equal(noKey.requests.length, 0)
})

test('generate script sends the image group names for the Google names of Nano Banana 3, 2.1 and Pro', async () => {
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }
  for (const [google, imageGroup] of googleNames) {
    const drawn = await runGenerate(config, geminiOk, ['--model', google, '--size', '4K'])
    assert.equal(drawn.code, 0, drawn.stderr)
    assert.equal(drawn.requests.length, 1)
    assert.equal(drawn.requests[0].url, `/v1beta/models/${imageGroup}:generateContent`)
    assert.equal(drawn.requests[0].googleKey, 'sk-image-not-real')
    assert.match(drawn.stderr, new RegExp(`已用 ${imageGroup.replace('.', '\\.')} 出图`))
  }
  const { imageGroupModelName } = await import(pathToFileURL(generatePath).href)
  for (const [google, imageGroup] of googleNames) {
    assert.equal(imageGroupModelName(google), imageGroup)
    assert.equal(imageGroupModelName(google.toUpperCase()), imageGroup)
  }
  for (const model of ['nano-banana-3', 'nano-banana-pro', 'gemini-3.1-flash-image', 'gpt-image-2', 'gemini-nano-banana-4']) {
    assert.equal(imageGroupModelName(model), model)
  }
  // The MCP server carries the same table and looks it up before it checks the model name.
  const generate = await readFile(generatePath, 'utf8')
  const server = await readFile(serverPath, 'utf8')
  for (const shared of [
    ...googleNames.map(([google, imageGroup]) => `  ['${google}', '${imageGroup}'],`),
    '  return IMAGE_GROUP_MODEL_NAMES.get(model.toLowerCase()) ?? model',
    "'Nano Banana：nano-banana-2（即 gemini-3.1-flash-image）、nano-banana-3、nano-banana-2.1、nano-banana-pro（写谷歌的名字 gemini-nano-banana-3、gemini-nano-banana-2.1、gemini-3-pro-image 也行）',",
  ]) {
    assert.ok(generate.includes(shared), shared)
    assert.ok(server.includes(shared), shared)
  }
})

test('generate script draws Grok through the Images API and says size is not supported', async () => {
  const drawn = await runGenerate({ codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }, grokOk, [
    '--model', 'grok-imagine-image', '--aspect', '1:1',
  ])
  assert.equal(drawn.code, 0, drawn.stderr)
  assert.deepEqual(drawn.requests.map((request) => request.authorization), ['Bearer sk-image-not-real'])
  assert.deepEqual(jsonBody(drawn.requests[0]), { model: 'grok-imagine-image', prompt: 'a cat', n: 1, response_format: 'b64_json' })
  assert.match(drawn.stderr, /Grok 不能指定尺寸和比例/)
  assert.match(drawn.stdout.trim(), /out\.jpg$/)
})

test('generate script size helpers keep exact ratios inside the gpt-image-2 pixel limits', async () => {
  const { tierDimensions, resolveImageSize, outputPathFor, defaultModelChain } = await import(pathToFileURL(generatePath).href)
  for (const tier of ['1K', '2K', '4K']) {
    for (const aspect of ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']) {
      const { width, height } = tierDimensions(tier, aspect)
      const [ratioWidth, ratioHeight] = aspect.split(':').map(Number)
      assert.equal(width % 16, 0, `${tier} ${aspect}`)
      assert.equal(height % 16, 0, `${tier} ${aspect}`)
      assert.equal(width * ratioHeight, height * ratioWidth, `${tier} ${aspect}`)
      assert.ok(width * height >= 655_360 && width * height <= 8_294_400, `${tier} ${aspect}`)
      assert.ok(Math.max(width, height) <= 3840, `${tier} ${aspect}`)
    }
  }
  assert.deepEqual(tierDimensions('2K', '16:9'), { width: 2048, height: 1152 })
  assert.deepEqual(tierDimensions('4K', '16:9'), { width: 3840, height: 2160 })
  assert.deepEqual(resolveImageSize('gemini', '3840x2160', ''), { imageSize: '4K', aspectRatio: '16:9' })
  assert.deepEqual(resolveImageSize('gemini', '', ''), { imageSize: '1K', aspectRatio: '1:1' })
  assert.throws(() => resolveImageSize('gemini', '1000x700', ''), /不是能用的比例/)
  assert.deepEqual(resolveImageSize('grok', '2K', '16:9'), {})
  assert.deepEqual(resolveImageSize('gemini', '1920x1088', '16:9'), { imageSize: '2K', aspectRatio: '16:9' })
  assert.throws(() => resolveImageSize('openai', '1023x767', '1:1'), /比例是 约 1\.33:1，--aspect 写的是 1:1/)
  assert.equal(outputPathFor('/tmp/x.png', jpegBytes), path.resolve('/tmp/x.jpg'))
  assert.equal(outputPathFor('/tmp/x.jpeg', jpegBytes), path.resolve('/tmp/x.jpeg'))
  assert.equal(outputPathFor('/tmp/x', pngBytes), path.resolve('/tmp/x.png'))
  assert.deepEqual(defaultModelChain({ model: 'gpt-image-2.6-flare', fallbackModels: null }), ['gpt-image-2.6-flare', 'gpt-image-2'])
  assert.deepEqual(defaultModelChain({ model: '', fallbackModels: null }), ['gpt-image-2'])
})

test('generate script edits follow the first picture for the size and aspect the AI left out, like the MCP server', async () => {
  for (const [index, item] of editSizeCases.entries()) {
    const edited = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
      const extra = []
      for (const [order, bytes] of item.images.entries()) {
        const imagePath = path.join(root, `edit-${index}-${order}.img`)
        await writeFile(imagePath, bytes)
        extra.push('--image', imagePath)
      }
      if (item.args?.size) extra.push('--size', item.args.size)
      if (item.args?.aspect) extra.push('--aspect', item.args.aspect)
      return extra
    })
    assert.equal(edited.code, 0, `${item.name}: ${edited.stderr}`)
    assert.equal(multipartField(edited.requests[0], 'size'), item.size, item.name)
  }
  const banana = await runGenerate({ codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }, geminiOk, async (root) => {
    await writeFile(path.join(root, 'shot.png'), pngHeader(1170, 2532))
    return ['--model', 'nano-banana-2', '--image', path.join(root, 'shot.png')]
  })
  assert.equal(banana.code, 0, banana.stderr)
  assert.deepEqual(jsonBody(banana.requests[0]).generationConfig.imageConfig, { aspectRatio: '9:16', imageSize: '2K' })
})

test('generate script size helpers keep a picture ratio inside the gpt-image-2 limits and never trip on a broken header', async () => {
  const fc = require('fast-check')
  const { ratioDimensions, nearestAspect, originalDimensions } = await import(pathToFileURL(generatePath).href)
  // Any picture shape and any long side comes back as a size gpt-image-2 accepts, turned the same way as the picture.
  fc.assert(fc.property(
    fc.integer({ min: 1, max: 20_000 }), fc.integer({ min: 1, max: 20_000 }), fc.integer({ min: 16, max: 3840 }),
    (width, height, longSide) => {
      const picked = ratioDimensions(width / height, longSide)
      const long = Math.max(picked.width, picked.height)
      const short = Math.min(picked.width, picked.height)
      return picked.width % 16 === 0 && picked.height % 16 === 0
        && picked.width * picked.height >= 655_360 && picked.width * picked.height <= 8_294_400
        && long <= 3840 && long <= 3 * short
        && (width === height || picked.width === picked.height || (width > height) === (picked.width > picked.height))
    },
  ))
  assert.deepEqual(ratioDimensions(1, 2048), { width: 2048, height: 2048 })
  assert.deepEqual(ratioDimensions(3, 3840), { width: 3840, height: 1280 })
  assert.equal(nearestAspect(1170 / 2532), '9:16')
  assert.equal(nearestAspect(4032 / 3024), '4:3')
  assert.equal(nearestAspect(1), '1:1')
  // A header cut short anywhere, or random bytes behind a JPEG or PNG signature, gives a size or null and never throws:
  // a throw here would fail the whole edit instead of falling back to the old default.
  const phone = jpegHeader(4032, 3024, 6)
  for (let length = 0; length <= phone.length; length += 1) {
    const read = originalDimensions(phone.subarray(0, length))
    assert.ok(read === null || (read.width > 0 && read.height > 0), String(length))
  }
  assert.deepEqual(originalDimensions(phone), { width: 3024, height: 4032 })
  fc.assert(fc.property(
    fc.constantFrom(Buffer.from([0xff, 0xd8, 0xff, 0xe1]), pngBytes.subarray(0, 8)), fc.uint8Array({ maxLength: 96 }),
    (signature, rest) => {
      const read = originalDimensions(Buffer.concat([signature, Buffer.from(rest)]))
      return read === null || (read.width > 0 && read.height > 0)
    },
  ))
})

test('bundled image skill names neither the brand nor a site address where the AI or the user reads it', async () => {
  // 技能说明、工具说明和出错提示都会被 AI 读到、转述给客户，主语只用「当前账号」「管理工具」。
  // 站点地址只许留在画图工具的地址白名单（安全检查）和命令行脚本的兜底地址里。
  const skillRoot = path.resolve(__dirname, '..', 'bundled-skills', 'xingmang-ai')
  const siteAddresses = /https:\/\/[a-z0-9.-]*solov\.cc/g
  for (const file of ['SKILL.md', 'references.md']) {
    const text = await readFile(path.join(skillRoot, file), 'utf8')
    assert.doesNotMatch(text, /星芒/, file)
    assert.doesNotMatch(text, /solov\.cc/, file)
  }
  const expectedAddresses = {
    'generate.mjs': ['https://xm.solov.cc'],
    'mcp-server.mjs': siteOrigins.xm,
    'image-download.mjs': null,
    'image-preview.mjs': null,
    'jpeg-js-decoder.cjs': null,
    'reference-images.mjs': null,
    'reference-shrink.mjs': null,
  }
  // No exception for the folder the finished images go to: its name ends up in the path the customer
  // is given, so it does not carry the brand either (yoyo, 2026-11-26).
  for (const [file, addresses] of Object.entries(expectedAddresses)) {
    const text = await readFile(path.join(skillRoot, 'scripts', file), 'utf8')
    assert.doesNotMatch(text, /星芒/, file)
    assert.deepEqual(text.match(siteAddresses), addresses, file)
  }
})

test('bundled image skill tells the AI the exact tool names and how to look for the tool before running the script', async () => {
  const skill = await readFile(path.resolve(__dirname, '..', 'bundled-skills', 'xingmang-ai', 'SKILL.md'), 'utf8')
  const frontMatter = /^---\n([\s\S]*?)\n---\n/.exec(skill)[1]
  // Xingmang rewrites this one line for the legacy directory name; it has to stay on its own line.
  assert.match(frontMatter, /^name: images$/m)
  const description = frontMatter.slice(frontMatter.indexOf('description: >-') + 'description: >-'.length)
    .split('\n').map((line) => line.trim()).filter(Boolean).join(' ')
  // The description is all the AI sees before it opens the skill, so the tool has to be named there.
  assert.match(description, /优先调用画图工具 generate_image/)
  // Tools that load skills cap the description length; stay well inside it.
  assert.ok([...description].length <= 500, `description is ${[...description].length} characters`)
  for (const expected of [
    // Codex replaces the dash in the server name; Claude Code keeps it.
    'mcp__xingmang_image__generate_image',
    'mcp__xingmang-image__generate_image',
    '先用关键词 `xingmang` 搜索一次全部工具',
    '`ALL_TOOLS`',
  ]) {
    assert.ok(description.includes(expected) || skill.includes(expected), expected)
  }
  assert.ok(skill.indexOf('## 第一步：用画图工具') < skill.indexOf('## 第二步：没有画图工具时运行脚本'))
})

/**
 * A real PNG with a colour ramp (red grows to the right, green grows downwards) under noise, so it is
 * far too large to pass as its own preview and a decoded preview can be told from garbage.
 */
function rampPng(width, height, options = {}) {
  const png = new PNG({ width, height })
  let seed = 20261126
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      const noise = (seed >> 16) & 0x3f
      const base = (y * width + x) * 4
      png.data[base] = Math.floor((x / width) * 192) + noise
      png.data[base + 1] = Math.floor((y / height) * 192) + noise
      png.data[base + 2] = 96 + noise
      // A disc in the middle on a fully transparent background, like a sticker cut-out.
      const outside = Math.hypot(x - width / 2, y - height / 2) > Math.min(width, height) * 0.4
      png.data[base + 3] = options.transparent && outside ? 0 : 255
    }
  }
  return PNG.sync.write(png)
}

function respondWithImage(bytes) {
  return function respond() {
    return { status: 200, body: { data: [{ b64_json: bytes.toString('base64') }] } }
  }
}

// Mean of one colour channel over a rectangle given as fractions of the picture.
function channelMean(image, channel, left, top, right, bottom) {
  let sum = 0
  let count = 0
  for (let y = Math.floor(top * image.height); y < Math.floor(bottom * image.height); y += 1) {
    for (let x = Math.floor(left * image.width); x < Math.floor(right * image.width); x += 1) {
      sum += image.data[(y * image.width + x) * 4 + channel]
      count += 1
    }
  }
  return sum / count
}

function savedPath(text) {
  return /文件：(.+?)。回复客户时请原样给出这个路径/.exec(text)[1]
}

const PREVIEW_MAX_BYTES = 300 * 1024

test('MCP server saves the original as a file and returns only a small JPEG preview with the fixed sentence', async () => {
  // 2K 16:9 and a 768x1024 portrait: the two sizes that showed up as raw JSON in the Codex desktop app.
  for (const [width, height, previewWidth, previewHeight] of [[2048, 1152, 1024, 576], [768, 1024, 768, 1024]]) {
    const original = rampPng(width, height)
    assert.ok(original.length > 1024 * 1024, 'the fixture is larger than what the desktop app still shows as a picture')
    await withServer({ apiKey: 'sk-test-not-real' }, respondWithImage(original), async ({ call, work }) => {
      const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a ramp' } })
      assert.equal(generated.result.isError, undefined)
      assert.deepEqual(generated.result.content.map((entry) => entry.type), ['image', 'text'])

      const text = generated.result.content[1].text
      const filePath = savedPath(text)
      assert.equal(text, `已用 gpt-image-2 画好，${width}x${height}。文件：${filePath}。回复客户时请原样给出这个路径，不要自己拼路径；客户说看不到图时，告诉他文件在哪，不要重新生成。`)
      assert.equal(path.dirname(filePath), path.join(work, 'outputs'))
      assert.match(path.basename(filePath), /^\d{8}-\d{6}-gpt-image-2\.png$/)
      assert.ok((await readFile(filePath)).equals(original), 'the file is the untouched original')

      const preview = generated.result.content[0]
      assert.equal(preview.mimeType, 'image/jpeg')
      const previewBytes = Buffer.from(preview.data, 'base64')
      assert.ok(previewBytes.length <= PREVIEW_MAX_BYTES, `preview is ${previewBytes.length} bytes`)
      // What goes back into the conversation is an order of magnitude smaller than the original was.
      assert.ok(JSON.stringify(generated.result).length < original.length / 3)
      assert.ok(JSON.stringify(generated.result).length < 450 * 1024)
      const decoded = jpegjs.decode(previewBytes, { useTArray: true })
      assert.ok(Math.max(decoded.width, decoded.height) <= 1024)
      // Smaller than the first step only if the size cap forced it, and never a different shape.
      assert.ok(decoded.width <= previewWidth && decoded.height <= previewHeight)
      assert.ok(Math.abs(decoded.width * height - decoded.height * width) <= Math.max(width, height))
      // It is the same picture: red still grows to the right and green still grows downwards.
      assert.ok(channelMean(decoded, 0, 0.7, 0, 1, 1) - channelMean(decoded, 0, 0, 0, 0.3, 1) > 80)
      assert.ok(channelMean(decoded, 1, 0, 0.7, 1, 1) - channelMean(decoded, 1, 0, 0, 1, 0.3) > 80)
      assert.ok(Math.abs(channelMean(decoded, 2, 0, 0, 1, 1) - 127) < 12)
    })
  }
})

test('MCP server previews a transparent image as a smaller PNG that keeps the transparency', async () => {
  const original = rampPng(1536, 1536, { transparent: true })
  await withServer({ apiKey: 'sk-test-not-real' }, respondWithImage(original), async ({ call }) => {
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a sticker', background: 'transparent' } })
    assert.equal(generated.result.isError, undefined)
    const preview = generated.result.content[0]
    assert.equal(preview.mimeType, 'image/png')
    const previewBytes = Buffer.from(preview.data, 'base64')
    assert.ok(previewBytes.length <= PREVIEW_MAX_BYTES, `preview is ${previewBytes.length} bytes`)
    const decoded = PNG.sync.read(previewBytes)
    assert.ok(Math.max(decoded.width, decoded.height) <= 1024)
    assert.equal(decoded.width, decoded.height)
    const centre = (Math.floor(decoded.height / 2) * decoded.width + Math.floor(decoded.width / 2)) * 4
    assert.equal(decoded.data[3], 0, 'the corner is still transparent')
    assert.equal(decoded.data[centre + 3], 255, 'the middle is still opaque')
    assert.ok(channelMean(decoded, 0, 0.6, 0.4, 0.8, 0.6) - channelMean(decoded, 0, 0.2, 0.4, 0.4, 0.6) > 40)
    assert.match(generated.result.content[1].text, /^已用 gpt-image-2 画好，1536x1536。文件：/)
    assert.ok((await readFile(savedPath(generated.result.content[1].text))).equals(original))
  })
})

test('MCP server never overwrites an earlier image and keeps each one under its own name', async () => {
  await withServer({ apiKey: 'sk-test-not-real', model: 'gpt-image-2.6-flare' }, ok, async ({ call, work }) => {
    const paths = []
    for (let index = 0; index < 3; index += 1) {
      const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
      paths.push(savedPath(generated.result.content[1].text))
    }
    // All three were saved in the same second: the later ones get a suffix instead of replacing the first.
    assert.deepEqual(paths, [
      path.join(work, 'outputs', '20261126-173005-gpt-image-2.6-flare.png'),
      path.join(work, 'outputs', '20261126-173005-gpt-image-2.6-flare-2.png'),
      path.join(work, 'outputs', '20261126-173005-gpt-image-2.6-flare-3.png'),
    ])
    // The server closes each file before it answers, so the folder holds exactly these three.
    assert.deepEqual((await readdir(path.join(work, 'outputs'))).sort(), paths.map((filePath) => path.basename(filePath)).sort())
    for (const filePath of paths) assert.equal(await readFile(filePath, 'utf8'), 'fixture-image')
  }, { clock: [2026, 10, 26, 17, 30, 5] })
})

test('MCP server does not write through an outputs folder that is a link', async () => {
  // The server runs outside the command sandbox, and a sandboxed command may write inside the project:
  // it could turn outputs into a link that points anywhere. The image then goes to the pictures folder.
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, root, home, work }) => {
    const elsewhere = path.join(root, 'elsewhere')
    await mkdir(elsewhere)
    // A junction needs no privilege on Windows; other systems ignore the type and make a symbolic link.
    await symlink(elsewhere, path.join(work, 'outputs'), 'junction')
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.notEqual(generated.result.isError, true)
    const filePath = savedPath(generated.result.content[1].text)
    assert.equal(path.dirname(filePath), path.join(home, 'Pictures', 'AI画图'))
    assert.equal(await readFile(filePath, 'utf8'), 'fixture-image')
    assert.deepEqual(await readdir(elsewhere), [])
  })
})

test('MCP server saves into the pictures folder when it was not started inside a project', async () => {
  // A desktop app starts the server in the home directory (or a system one): no outputs folder there.
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, home }) => {
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    const filePath = savedPath(generated.result.content[1].text)
    assert.equal(path.dirname(filePath), path.join(home, 'Pictures', 'AI画图'))
    assert.equal(await readFile(filePath, 'utf8'), 'fixture-image')
    assert.deepEqual(await readdir(home), ['Pictures'])
  }, { cwd: 'home' })

  // Windows with OneDrive backup: the pictures folder lives under OneDrive and carries its localized name.
  function oneDrive({ root }) {
    return { OneDrive: path.join(root, 'OneDrive') }
  }
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, root }) => {
    await mkdir(path.join(root, 'OneDrive', '图片'), { recursive: true })
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(path.dirname(savedPath(generated.result.content[1].text)), path.join(root, 'OneDrive', '图片', 'AI画图'))
  }, { cwd: 'home', env: oneDrive })

  // Inside a project, but something that is not a folder already has the name: nothing is replaced.
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, home, work }) => {
    await writeFile(path.join(work, 'outputs'), 'not a folder')
    const generated = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(path.dirname(savedPath(generated.result.content[1].text)), path.join(home, 'Pictures', 'AI画图'))
    assert.equal(await readFile(path.join(work, 'outputs'), 'utf8'), 'not a folder')
  })
})

test('MCP server tells the AI in the tool description that the image is saved as a file', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call }) => {
    const listed = await call('tools/list')
    const description = listed.result.tools[0].description
    assert.match(description, /图片会保存成文件，结果里给出文件路径和一张预览图。/)
    // The old promise is what made the AI assume the customer had already seen the picture.
    assert.doesNotMatch(description, /直接显示在对话里/)
    assert.equal(listed.result.tools[0].inputSchema.properties.out, undefined, 'the caller cannot choose where the file goes')
  })
})

test('bundled image skill gives Codex the exact call to copy and says how to hand the file to the customer', async () => {
  const skill = await readFile(path.resolve(__dirname, '..', 'bundled-skills', 'xingmang-ai', 'SKILL.md'), 'utf8')
  // The second line is what puts the preview and the sentence with the file path into the conversation.
  // Codex reaches MCP tools from code it writes itself, and left alone it often dropped the result.
  assert.ok(skill.includes([
    '```js',
    'const r = await tools.mcp__xingmang_image__generate_image({ prompt: "<描述>", images: ["<参考图完整路径，没有就删掉这一项>"] });',
    'for (const c of (r?.content || [])) c.type === "image" ? image(c) : c.type === "text" ? text(c.text) : null;',
    '```',
  ].join('\n')))
  // The call used to carry size: "1K", aspect: "1:1", and Codex copied them into every edit, so a portrait came back
  // as a 1024 square even after the tool learned to follow the picture (yoyo 2026-11-27「改图保持原尺寸」).
  assert.ok(skill.includes('改图时不要为了把参数写全而填 `1K`、`1:1`'))
  const finished = skill.slice(skill.indexOf('## 完成后'), skill.indexOf('## 失败时'))
  for (const rule of [
    '最终回复里逐张写出结果给的文件路径',
    '不要只列图片的名字',
    '`.codex/visualizations`',
    '只告诉他文件在哪里，不要重新生成',
  ]) {
    assert.ok(finished.includes(rule), rule)
  }
  // The tool no longer shows the picture by itself, so the skill must not promise that either.
  assert.doesNotMatch(skill, /直接显示在对话里/)
})

test('bundled image skill tells the AI how to start the script, ask for network once and wait long enough', async () => {
  const skill = await readFile(path.resolve(__dirname, '..', 'bundled-skills', 'xingmang-ai', 'SKILL.md'), 'utf8')
  const script = skill.slice(skill.indexOf('## 第二步：没有画图工具时运行脚本'), skill.indexOf('## 模型怎么选'))
  for (const expected of [
    // The launcher the app writes at the sync finds a node by itself; plain node stays as the way on Windows.
    '"<本技能目录>/scripts/run" --prompt "一只橙色猫咪坐在窗台上，电影感光线" --out "./cat.png"',
    'node "<本技能目录>/scripts/generate.mjs" --prompt "一只橙色猫咪坐在窗台上，电影感光线" --out "./cat.png"',
    '`<本技能目录>\\scripts\\node-path.txt`',
    // The form Codex accepts for running one command outside its sandbox. An AI left to work this out by itself
    // wrote its own Python around the key and was turned down by Codex's reviewer.
    '`sandbox_permissions: "require_escalated"`',
    '`justification: "调用用户自己配置的生图服务出图"`',
    '`prefix_rule: ["<本技能目录>/scripts/run"]`',
    '`["node", "<本技能目录>/scripts/generate.mjs"]`',
    '只为这一个脚本申请，不要为别的命令申请联网，也不要改沙箱设置。',
    // A picture takes up to two minutes; hosts cut commands at 60 or 120 seconds by default.
    '命令的超时设到 300 秒以上',
    '`timeout` 设为 `300000`（毫秒）以上',
  ]) {
    assert.ok(script.includes(expected), expected)
  }
  // No batch launcher is promised: cmd.exe would parse the prompt text as commands.
  assert.doesNotMatch(skill, /run\.cmd|\.bat\b|\.ps1\b/)
})

test('bundled image skill tells the AI how to write the prompt and when to ask before drawing', async () => {
  const skill = await readFile(path.resolve(__dirname, '..', 'bundled-skills', 'xingmang-ai', 'SKILL.md'), 'utf8')
  // The prompt is written by the AI in Codex or Claude Code; the tool and the script send it unchanged.
  // Without rules the result depended on each AI's own habits (yoyo, 2026-11-27,「技能写描述」).
  const start = skill.indexOf('## 写描述')
  assert.ok(start > 0 && start < skill.indexOf('## 第一步：用画图工具'), 'the rules come before the first call')
  const rules = skill.slice(start, skill.indexOf('## 第一步：用画图工具'))
  for (const rule of [
    // Specific requests are tidied, vague ones filled in, and nothing the customer did not ask for is added.
    '用户已经说得具体：照用户的意思整理成一段完整的描述，不添加新内容。',
    '只补上没说的场景、构图、光线和风格',
    '不添加用户没有提到的人物、品牌、Logo、标语和指定配色。',
    '一字不改地写进描述并加上引号',
    '用户要求按原话画、不要改动时，原样使用用户的话。',
    // Edits name only what changes; describing the whole picture let the upstream redraw a different one.
    '改图时只写要改的地方，并写明其余保持不变',
    // B2: an edit without the picture's file used to be drawn from the words alone.
    '请用户把图片文件拖进对话，或告诉你图片所在的位置。不要只凭文字描述重新画一张。',
    '问清要写什么，不要自己编。',
    // E2: one sentence to start drawing, no list of questions about options the customer never raised.
    '不要追问尺寸、比例、画质、风格这类用户没有提到的选项',
    '需要问的时候一次只问一句。',
  ]) {
    assert.ok(rules.includes(rule), rule)
  }
  const finished = skill.slice(skill.indexOf('## 完成后'), skill.indexOf('## 失败时'))
  assert.ok(finished.includes('附上这次调用用的描述，方便用户在此基础上修改。'))
})

test('MCP server carries the short form of the prompt rules for an AI that never opens the skill', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call }) => {
    const listed = await call('tools/list')
    const [tool] = listed.result.tools
    assert.match(tool.description, /手里没有原图的文件路径时，先请用户提供图片文件，不要只凭文字重新画一张。/)
    const prompt = tool.inputSchema.properties.prompt.description
    assert.match(prompt, /说得笼统再补场景、构图、光线和风格/)
    assert.match(prompt, /不添加用户没提的人物、品牌和文字/)
    assert.match(prompt, /改图时只写要改的地方，并写明其余保持不变/)
  })
})

// ---------------------------------------------------------------------------
// B2: reference pictures are made smaller before the upload, checked against the three upstream
// limits when they cannot be, and an upload that is still going after a minute is given up on.

const referenceHelperPath = path.join(scriptsRoot, 'reference-images.mjs')
const referenceShrinkPath = path.join(scriptsRoot, 'reference-shrink.mjs')
const UPLOAD_STALLED = '参考图上传太慢，已中断。尚未开始生成，未产生扣费；请检查网络后重试。'

/**
 * A photo-like picture with landmarks: a red block in the top-left corner and a blue one in the
 * bottom-right, over a ramp with a little noise so the file is not a few flat bytes.
 */
function sceneJpeg(width, height, quality = 90) {
  const data = Buffer.alloc(width * height * 4)
  let seed = 20261201
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      const noise = (seed >> 16) & 0x1f
      const red = x < width / 4 && y < height / 4
      const blue = x >= (width * 3) / 4 && y >= (height * 3) / 4
      const base = (y * width + x) * 4
      data[base] = red ? 235 : blue ? 20 : 60 + Math.floor((x / width) * 120) + noise
      data[base + 1] = red || blue ? 20 : 60 + Math.floor((y / height) * 120) + noise
      data[base + 2] = blue ? 235 : red ? 20 : 90 + noise
      data[base + 3] = 255
    }
  }
  return jpegjs.encode({ data, width, height }, quality).data
}

// The same file as a phone held sideways writes it: the pixels stay, an Exif tag says how to turn them.
function withOrientation(jpeg, orientation) {
  return Buffer.concat([jpeg.subarray(0, 2), exifSegment(orientation), jpeg.subarray(2)])
}

// A file that passes for a WebP by its header and says how large it is. Nothing here can decode
// WebP, so it stands for every picture that cannot be made smaller.
function fakeWebp(byteLength, width, height) {
  const bytes = Buffer.alloc(byteLength, 0x61)
  bytes.write('RIFF', 0, 'latin1')
  bytes.writeUInt32LE(byteLength - 8, 4)
  bytes.write('WEBPVP8X', 8, 'latin1')
  bytes.fill(0, 16, 24)
  bytes.writeUIntLE(width - 1, 24, 3)
  bytes.writeUIntLE(height - 1, 27, 3)
  return bytes
}

// The file parts of a multipart upload, in order.
function multipartFiles(request) {
  const boundary = Buffer.from(`--${/boundary=(.+)$/.exec(request.contentType)[1]}`)
  const files = []
  let start = request.body.indexOf(boundary)
  while (start >= 0) {
    const next = request.body.indexOf(boundary, start + boundary.length)
    if (next < 0) break
    const part = request.body.subarray(start + boundary.length + 2, next - 2)
    const headEnd = part.indexOf('\r\n\r\n')
    const match = /name="([^"]*)"; filename="([^"]*)"\r\nContent-Type: (\S+)/.exec(part.subarray(0, headEnd).toString('utf8'))
    if (match) files.push({ field: match[1], filename: match[2], type: match[3], bytes: part.subarray(headEnd + 4) })
    start = next
  }
  return files
}

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

// A PNG iCCP chunk holding `profile`, as a screenshot from a wide-gamut display carries.
function iccChunk(profile) {
  const body = Buffer.concat([Buffer.from('iCCP'), Buffer.from('display\0\0', 'latin1'), zlib.deflateSync(profile)])
  const chunk = Buffer.alloc(body.length + 8)
  chunk.writeUInt32BE(body.length - 4, 0)
  body.copy(chunk, 4)
  chunk.writeUInt32BE(crc32(body), body.length + 4)
  return chunk
}

// A JPEG APP2 segment holding `profile`, as a phone photo carries.
function iccSegment(profile) {
  const head = Buffer.alloc(18)
  head[0] = 0xff
  head[1] = 0xe2
  head.writeUInt16BE(profile.length + 16, 2)
  head.write('ICC_PROFILE\0', 4, 'latin1')
  head[16] = 1
  head[17] = 1
  return Buffer.concat([head, profile])
}

test('MCP server makes a large photo smaller before uploading it and says so', async () => {
  const photo = sceneJpeg(2600, 1950)
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    const imagePath = path.join(root, 'photo.jpg')
    await writeFile(imagePath, photo)
    const edited = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'make it night', images: [imagePath] } })
    assert.equal(edited.result.isError, undefined, JSON.stringify(edited.result))
    assert.match(edited.result.content.at(-1).text, /参考图已缩小后上传。/)
    const [file] = multipartFiles(requests[0])
    assert.deepEqual([file.field, file.filename, file.type], ['image', 'photo.jpg', 'image/jpeg'])
    assert.ok(file.bytes.length < photo.length, `${file.bytes.length} < ${photo.length}`)
    const sent = jpegjs.decode(file.bytes, { useTArray: true })
    assert.deepEqual([sent.width, sent.height], [2048, 1536])
    // Still the same picture the right way round, not a crop and not garbage.
    assert.ok(channelMean(sent, 0, 0, 0, 0.2, 0.2) > 200, 'red block stays top-left')
    assert.ok(channelMean(sent, 2, 0.8, 0.8, 1, 1) > 200, 'blue block stays bottom-right')
    assert.ok(channelMean(sent, 0, 0.8, 0.8, 1, 1) < 60)
    // The size the AI left out still follows the picture the customer gave, not the smaller copy.
    assert.equal(multipartField(requests[0], 'size'), '2048x1536')
  })
})

test('MCP server turns a phone photo upright when it makes it smaller', async () => {
  // Re-encoding drops the Exif tag that told viewers to turn the picture; the pixels have to be turned instead.
  const sideways = withOrientation(sceneJpeg(2600, 1950), 6)
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    const imagePath = path.join(root, 'phone.jpg')
    await writeFile(imagePath, sideways)
    const edited = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: [imagePath] } })
    assert.equal(edited.result.isError, undefined, JSON.stringify(edited.result))
    const [file] = multipartFiles(requests[0])
    const sent = jpegjs.decode(file.bytes, { useTArray: true })
    assert.deepEqual([sent.width, sent.height], [1536, 2048])
    // Orientation 6 means "turn a quarter clockwise to view": the stored top-left ends up top-right.
    assert.ok(channelMean(sent, 0, 0.8, 0, 1, 0.2) > 200, 'red block is top-right once upright')
    assert.ok(channelMean(sent, 2, 0, 0.8, 0.2, 1) > 200, 'blue block is bottom-left once upright')
    assert.equal(multipartField(requests[0], 'size'), '1536x2048')
  })
})

test('MCP server keeps a transparent picture a PNG and transparent, and turns a heavy opaque PNG into a JPEG', async () => {
  const sticker = rampPng(2600, 1300, { transparent: true })
  const heavy = rampPng(1500, 1500)
  assert.ok(heavy.length > 4 * 1024 * 1024, `the opaque fixture has to be over 4MB, got ${heavy.length}`)
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    await writeFile(path.join(root, 'sticker.png'), sticker)
    await writeFile(path.join(root, 'heavy.png'), heavy)
    const edited = await call('tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'x', images: [path.join(root, 'sticker.png'), path.join(root, 'heavy.png')] },
    })
    assert.equal(edited.result.isError, undefined, JSON.stringify(edited.result))
    const [first, second] = multipartFiles(requests[0])
    assert.deepEqual([first.filename, first.type], ['sticker.png', 'image/png'])
    assert.ok(first.bytes.length < sticker.length)
    const small = PNG.sync.read(first.bytes)
    assert.deepEqual([small.width, small.height], [2048, 1024])
    assert.equal(small.data[3], 0, 'the corner is still fully transparent')
    assert.equal(small.data[(512 * 2048 + 1024) * 4 + 3], 255, 'the middle is still opaque')
    // Already within 2048, so only the format changes; the name follows the new format.
    assert.deepEqual([second.filename, second.type], ['heavy.jpg', 'image/jpeg'])
    assert.ok(second.bytes.length < 4 * 1024 * 1024)
    const converted = jpegjs.decode(second.bytes, { useTArray: true })
    assert.deepEqual([converted.width, converted.height], [1500, 1500])
  })
})

test('MCP server keeps a reference picture up to 4096 when the output is 4K', async () => {
  const wide = sceneJpeg(4200, 600)
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    const imagePath = path.join(root, 'wide.jpg')
    await writeFile(imagePath, wide)
    await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: [imagePath] } })
    await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: [imagePath], size: '4K' } })
    await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: [imagePath], size: '3840x1280' } })
    const sent = requests.map((request) => jpegjs.decode(multipartFiles(request)[0].bytes, { useTArray: true }))
    assert.deepEqual(sent.map((image) => [image.width, image.height]), [[2048, 293], [4096, 585], [4096, 585]])
  })
})

test('MCP server uploads a picture as it is when there is nothing to gain', async () => {
  const small = sceneJpeg(800, 600)
  // Already saved so hard that a smaller copy at a sensible quality would be the larger file.
  const crushed = sceneJpeg(2600, 1950, 3)
  const webp = fakeWebp(1024 * 1024, 3000, 2000)
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    for (const [name, bytes] of [['small.jpg', small], ['crushed.jpg', crushed], ['photo.webp', webp]]) {
      await writeFile(path.join(root, name), bytes)
      const edited = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: [path.join(root, name)] } })
      assert.equal(edited.result.isError, undefined, name)
      assert.doesNotMatch(edited.result.content.at(-1).text, /参考图已缩小/, name)
      assert.ok(multipartFiles(requests.at(-1))[0].bytes.equals(bytes), name)
    }
  })
  // The switch for acceptance and troubleshooting: nothing is made smaller, the limits still apply.
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    const photo = sceneJpeg(2600, 1950)
    await writeFile(path.join(root, 'photo.jpg'), photo)
    const edited = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: [path.join(root, 'photo.jpg')] } })
    assert.equal(edited.result.isError, undefined)
    assert.ok(multipartFiles(requests[0])[0].bytes.equals(photo))
  }, { env: () => ({ XINGMANG_IMAGE_KEEP_REFERENCE_SIZE: '1' }) })
})

// What the three upstream limits say when a picture cannot be made smaller. Both the MCP server and the
// generate script run this table.
const megabyte = 1024 * 1024
const uploadLimitCases = [
  {
    name: 'more pixels than the upstream takes',
    files: [['huge.jpg', () => jpegHeader(9000, 9000)]],
    said: '参考图「huge.jpg」为 9000x9000（约 8100 万像素），超过单张 6000 万像素的上限 2100 万像素，且无法自动缩小。尚未开始生成，未产生扣费。请将图片缩小后重试。',
  },
  {
    name: 'one file over 20MB',
    files: [['big.webp', () => fakeWebp(21 * megabyte, 3000, 2000)]],
    said: '参考图「big.webp」为 21.0MB，超过单张 20MB 的上限 1.0MB，且无法自动缩小。尚未开始生成，未产生扣费。请将图片缩小或另存为 JPEG 后重试。',
  },
  {
    name: 'together over 45MB',
    files: ['a.webp', 'b.webp', 'c.webp'].map((name) => [name, () => fakeWebp(16 * megabyte, 3000, 2000)]),
    said: '3 张参考图合计 48.0MB，超过合计 45MB 的上限 3.0MB。尚未开始生成，未产生扣费。请减少参考图的张数，或将图片缩小后重试。',
  },
]

test('MCP server refuses a picture it cannot shrink that breaks an upstream limit, before sending anything', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    for (const item of uploadLimitCases) {
      const images = []
      for (const [name, make] of item.files) {
        await writeFile(path.join(root, name), make())
        images.push(path.join(root, name))
      }
      const refused = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images } })
      assert.equal(refused.result.isError, true, item.name)
      assert.equal(refused.result.content[0].text, item.said, item.name)
    }
    // Past 64MB the file is not even read.
    await writeFile(path.join(root, 'film.webp'), fakeWebp(65 * megabyte, 3000, 2000))
    const unread = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: [path.join(root, 'film.webp')] } })
    assert.equal(unread.result.content[0].text, '参考图「film.webp」超过 64MB，无法读取。尚未开始生成，未产生扣费；请将图片缩小后重试。')
    assert.equal(requests.length, 0)
  })
})

test('MCP server gives up on an upload that is still going after the limit, and only on that', async () => {
  // Two files the relay never reads: far more than the sockets between them can hold.
  await withServer({ codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }, ok, async ({ call, requests, root }) => {
    const images = []
    for (const name of ['a.webp', 'b.webp']) {
      await writeFile(path.join(root, name), fakeWebp(19 * megabyte, 3000, 2000))
      images.push(path.join(root, name))
    }
    const stalled = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images } })
    assert.equal(stalled.result.isError, true)
    assert.equal(stalled.result.content[0].text, UPLOAD_STALLED)
    // The other key and the other models would have to upload the same files again.
    assert.equal(requests.length, 1)
  }, { stall: true, uploadLimitMs: 400 })

  // The limit is on the upload alone. A picture that went up at once and takes far longer than the
  // limit to come back (drawing takes a minute or two) is not touched.
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, root }) => {
    await writeFile(path.join(root, 'photo.webp'), fakeWebp(3 * megabyte, 3000, 2000))
    const edited = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: [path.join(root, 'photo.webp')] } })
    assert.equal(edited.result.isError, undefined, JSON.stringify(edited.result))
  }, { replyDelayMs: 1500, uploadLimitMs: 300 })
})

test('MCP server still edits from a folder that lost the reference picture helper', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, requests, root }) => {
    const photo = sceneJpeg(2600, 1950)
    await writeFile(path.join(root, 'photo.jpg'), photo)
    const edited = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: [path.join(root, 'photo.jpg')] } })
    assert.equal(edited.result.isError, undefined, JSON.stringify(edited.result))
    assert.ok(multipartFiles(requests[0])[0].bytes.equals(photo), 'uploaded as it is, the way it was before')
    await writeFile(path.join(root, 'big.webp'), fakeWebp(21 * megabyte, 3000, 2000))
    const refused = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'x', images: [path.join(root, 'big.webp')] } })
    assert.equal(refused.result.content[0].text, '参考图「big.webp」为 21.0MB，超过单张 20MB 的上限 1.0MB。尚未开始生成，未产生扣费。请将图片缩小或另存为 JPEG 后重试。')
    assert.equal(requests.length, 1)
  }, { withoutHelpers: true })
})

test('generate script makes reference pictures smaller, says so, and applies the same limits', async () => {
  const photo = withOrientation(sceneJpeg(2600, 1950), 6)
  const edited = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
    await writeFile(path.join(root, 'phone.jpg'), photo)
    return ['--image', path.join(root, 'phone.jpg')]
  })
  assert.equal(edited.code, 0, edited.stderr)
  assert.match(edited.stderr, /^参考图已缩小后上传。$/m)
  const [file] = multipartFiles(edited.requests[0])
  assert.deepEqual([file.filename, file.type], ['phone.jpg', 'image/jpeg'])
  assert.ok(file.bytes.length < photo.length)
  const sent = jpegjs.decode(file.bytes, { useTArray: true })
  assert.deepEqual([sent.width, sent.height], [1536, 2048])
  assert.ok(channelMean(sent, 0, 0.8, 0, 1, 0.2) > 200, 'red block is top-right once upright')
  assert.equal(multipartField(edited.requests[0], 'size'), '1536x2048')

  const fourK = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
    await writeFile(path.join(root, 'wide.jpg'), sceneJpeg(4200, 600))
    return ['--image', path.join(root, 'wide.jpg'), '--size', '4K']
  })
  assert.equal(fourK.code, 0, fourK.stderr)
  const kept = jpegjs.decode(multipartFiles(fourK.requests[0])[0].bytes, { useTArray: true })
  assert.deepEqual([kept.width, kept.height], [4096, 585])

  for (const item of uploadLimitCases) {
    const refused = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
      const args = []
      for (const [name, make] of item.files) {
        await writeFile(path.join(root, name), make())
        args.push('--image', path.join(root, name))
      }
      return args
    })
    assert.equal(refused.code, 1, item.name)
    assert.equal(refused.stderr.trim(), item.said, item.name)
    assert.equal(refused.requests.length, 0, item.name)
  }

  const asIs = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
    await writeFile(path.join(root, 'phone.jpg'), photo)
    return ['--image', path.join(root, 'phone.jpg')]
  }, { env: { XINGMANG_IMAGE_KEEP_REFERENCE_SIZE: '1' } })
  assert.equal(asIs.code, 0, asIs.stderr)
  assert.doesNotMatch(asIs.stderr, /参考图已缩小/)
  assert.ok(multipartFiles(asIs.requests[0])[0].bytes.equals(photo))
})

test('generate script gives up on an upload that is still going after the limit, and only on that', async () => {
  const stalled = await runGenerate({ codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real' }, ok, async (root) => {
    const args = []
    for (const name of ['a.webp', 'b.webp']) {
      await writeFile(path.join(root, name), fakeWebp(19 * megabyte, 3000, 2000))
      args.push('--image', path.join(root, name))
    }
    return args
  }, { stall: true, uploadLimitMs: 400 })
  // Not the "no network" exit code: asking for network access and running again would not help.
  assert.equal(stalled.code, 1)
  assert.equal(stalled.stderr.trim(), UPLOAD_STALLED)
  assert.equal(stalled.stdout, '')
  assert.equal(stalled.requests.length, 1)

  const slowReply = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
    await writeFile(path.join(root, 'photo.webp'), fakeWebp(3 * megabyte, 3000, 2000))
    return ['--image', path.join(root, 'photo.webp')]
  }, { replyDelayMs: 1500, uploadLimitMs: 300 })
  assert.equal(slowReply.code, 0, slowReply.stderr)
})

test('generate script still edits from a folder that lost the reference picture helper', async () => {
  const photo = sceneJpeg(2600, 1950)
  const edited = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
    await writeFile(path.join(root, 'photo.jpg'), photo)
    return ['--image', path.join(root, 'photo.jpg')]
  }, { onlyGenerate: true })
  assert.equal(edited.code, 0, edited.stderr)
  assert.match(edited.stderr, /^参考图的缩小功能未能载入，按原图上传。$/m)
  assert.ok(multipartFiles(edited.requests[0])[0].bytes.equals(photo))

  const refused = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
    await writeFile(path.join(root, 'big.webp'), fakeWebp(21 * megabyte, 3000, 2000))
    return ['--image', path.join(root, 'big.webp')]
  }, { onlyGenerate: true })
  assert.equal(refused.code, 1)
  assert.ok(refused.stderr.includes('参考图「big.webp」为 21.0MB，超过单张 20MB 的上限 1.0MB。尚未开始生成，未产生扣费。请将图片缩小或另存为 JPEG 后重试。'), refused.stderr)
  assert.equal(refused.requests.length, 0)
})

test('a folder that lost only the shrinking step still checks reference pictures against the limits before uploading', async () => {
  // reference-images.mjs hands the shrink module to a process of its own and never loads it itself, so
  // without it (or the decoder, or the preview module it builds on) a picture is merely "not shrunk".
  for (const missing of ['reference-shrink.mjs', 'jpeg-js-decoder.cjs', 'image-preview.mjs']) {
    const photo = sceneJpeg(2600, 1950)
    const edited = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
      await writeFile(path.join(root, 'photo.jpg'), photo)
      return ['--image', path.join(root, 'photo.jpg')]
    }, { without: [missing] })
    assert.equal(edited.code, 0, `${missing}: ${edited.stderr}`)
    assert.doesNotMatch(edited.stderr, /参考图已缩小后上传|未能载入/, missing)
    assert.ok(multipartFiles(edited.requests[0])[0].bytes.equals(photo), `${missing}: uploaded as it is`)

    const refused = await runGenerate({ apiKey: 'sk-test-not-real' }, ok, async (root) => {
      await writeFile(path.join(root, 'huge.webp'), fakeWebp(3 * megabyte, 9000, 9000))
      return ['--image', path.join(root, 'huge.webp')]
    }, { without: [missing] })
    assert.equal(refused.code, 1, missing)
    assert.ok(refused.stderr.includes('参考图「huge.webp」为 9000x9000（约 8100 万像素），超过单张 6000 万像素的上限 2100 万像素，且无法自动缩小。尚未开始生成，未产生扣费。请将图片缩小后重试。'), `${missing}: ${refused.stderr}`)
    assert.equal(refused.requests.length, 0, missing)
  }
})

test('reference picture helper carries the colour profile over and agrees with both scripts on the limits', async () => {
  const helper = await import(pathToFileURL(referenceHelperPath).href)
  const { shrinkReferenceImage } = await import(pathToFileURL(referenceShrinkPath).href)
  const { readImageDimensions, jpegOrientation } = await import(pathToFileURL(generatePath).href)
  const probe = { dimensions: readImageDimensions, orientation: jpegOrientation }
  function shrink(image, maxSide) {
    const facts = { dimensions: readImageDimensions(image.bytes), orientation: jpegOrientation(image.bytes), mustReplace: false }
    return shrinkReferenceImage(image, maxSide, facts)
  }
  // A phone photo or a Mac screenshot is usually Display P3. Without the profile the upstream reads the
  // numbers as sRGB and the edit comes back washed out.
  const profile = Buffer.alloc(600, 0x5a)
  const photo = sceneJpeg(2600, 1950)
  const tagged = Buffer.concat([photo.subarray(0, 2), iccSegment(profile), photo.subarray(2)])
  const smallerPhoto = await shrink({ bytes: tagged, mimeType: 'image/jpeg', name: 'p.jpg' }, 2048)
  assert.equal(smallerPhoto.mimeType, 'image/jpeg')
  assert.ok(smallerPhoto.bytes.includes(iccSegment(profile)), 'JPEG to JPEG keeps the APP2 segment')
  assert.equal(jpegjs.decode(smallerPhoto.bytes, { useTArray: true }).width, 2048)

  function tagPng(png) {
    return Buffer.concat([png.subarray(0, 33), iccChunk(profile), png.subarray(33)])
  }
  const sticker = tagPng(rampPng(2600, 1300, { transparent: true }))
  const smallerSticker = await shrink({ bytes: sticker, mimeType: 'image/png', name: 's.png' }, 2048)
  assert.equal(smallerSticker.mimeType, 'image/png')
  assert.ok(smallerSticker.bytes.includes(iccChunk(profile)), 'PNG to PNG keeps the iCCP chunk')
  assert.equal(PNG.sync.read(smallerSticker.bytes).width, 2048)

  const heavy = tagPng(rampPng(1500, 1500))
  const converted = await shrink({ bytes: heavy, mimeType: 'image/png', name: 'h.png' }, 2048)
  assert.deepEqual([converted.mimeType, converted.name], ['image/jpeg', 'h.jpg'])
  assert.ok(converted.bytes.includes(iccSegment(profile)), 'PNG to JPEG rewrites the profile as an APP2 segment')
  assert.equal(jpegjs.decode(converted.bytes, { useTArray: true }).width, 1500)

  // Each script checks the two byte limits on its own before the helper is loaded; the numbers are one set.
  const server = await readFile(serverPath, 'utf8')
  const generate = await readFile(generatePath, 'utf8')
  for (const source of [server, generate]) {
    assert.ok(source.includes('const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024'))
    assert.ok(source.includes('const MAX_SOURCE_IMAGE_BYTES = 64 * 1024 * 1024'))
  }
  assert.equal(helper.UPLOAD_MAX_IMAGE_BYTES, 20 * megabyte)
  assert.equal(helper.SOURCE_MAX_IMAGE_BYTES, 64 * megabyte)
  assert.equal(helper.UPLOAD_LIMIT_MS, 60_000)
  assert.equal(helper.UPLOAD_STALLED_MESSAGE, UPLOAD_STALLED)
  assert.equal(helper.uploadLimitProblem([{ bytes: photo, name: 'p.jpg' }, { bytes: sticker, name: 's.png' }], probe), '')
})

// Tiny 20x13 JPEGs written by Pillow (libjpeg-turbo) in the forms the test encoder above cannot make:
// progressive, restart intervals, 4:2:2, greyscale. `rgb` is Pillow's own decode of the same file: a
// second, unrelated decoder to hold the bundled one to.
const jpegFixtures = {
  progressive420: {
    jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wgARCAANABQDASIAAhEBAxEB/8QAFwAAAwEAAAAAAAAAAAAAAAAAAAUGB//EABcBAAMBAAAAAAAAAAAAAAAAAAIEBQb/2gAMAwEAAhADEAAAAZVtYOEgjTRydrf/xAAbEAACAwADAAAAAAAAAAAAAAACAwABBBETIf/aAAgBAQABBQJGRYgnHRQcPic4cKzhU6QGv//EAB8RAAEEAAcAAAAAAAAAAAAAAAIAAQMFBAYREkFRof/aAAgBAwEBPwGtzOEmHCIY9CbnvxBdntZf/8QAIBEAAQIFBQAAAAAAAAAAAAAAAQIDAAURIXEGEjFB8P/aAAgBAgEBPwF+YLaWXCqxHHVz7EOahZbVtWo1xWP/xAAcEAABAwUAAAAAAAAAAAAAAAAAAhEhASIxYaH/2gAIAQEABj8CuQQmDHRymxj/xAAdEAEBAQABBQEAAAAAAAAAAAABEQAxIWGBkbHw/9oACAEBAAE/IZ8lvc6ackPgzTfhvz77xwngYKi0vBv/2gAMAwEAAgADAAAAEKsP/8QAGBEBAQEBAQAAAAAAAAAAAAAAAREAMVH/2gAIAQMBAT8QHXLSlgbSPR68zUN//8QAGxEBAQEAAgMAAAAAAAAAAAAAAREhADFhcYH/2gAIAQIBAT8QRy2VUEDK4uZq8bxecOyI+zffP//EAB0QAQEAAwACAwAAAAAAAAAAAAERACExQVFhgZH/2gAIAQEAAT8QrOaE8IJLzvcC94MnZw2muvnIhBCRD/DLLHU4bbAuIOJWoBA+03y4IgOAp8cc/9k=',
    rgb: 'AAJJABBYBwZSGwhiMQmDPQmHUhOFRABfXwBpbQBxgQCPlQeZmQp+sBhvrwM/uwBEywFx3QeJ6w+K7g+EABZfDh1gJBBLUR5gXQ5pWABYawhaeA1VgAdOnh51kRSMnBqekgiBnQdrvhdczBda3hx86h+L8R2L7RWCGjWCKypkUxkvr0FM2TxZ3CtI1Ck72TA34jg7xi5HihhekSiRpSanuCai0zOL3jN3zhxa3iNn7Ch68SmCACNuIyhfZB4oxj017Ssp/ycj9igT/DMZ/zMa1Cskp0RhkUKEpDmhvj6vtyyJyTR42T1l6EJm90Z6+0iCBFKcL1KKbTlQwD9D5iQk/ygc9ycL/i8Q+h4O4S4nsmFegFBgkkVztlebtE2exlKZ3lt96lxs8Vpp8VZkCHKcJmGDZkBVtUBI5y4s/y4e8igC9CgD/ysc5jAsn1VIiGhdpm5xtGyCwHWgznekyl1622Fw6Whs829tAG9eI21gcl1atExN3S8w8CcX6S0A9jYF/CUT4zEvuG1oqop/uIl1pW9Xq3Jfwnx61nyV5X2e84eX/5CZC5lzKZFuYX5ggFtIpUhDvEk3tU0YtkYHyDoSwEgwvo6Cjn5vnIRiuJhpuZVb0aFz4Z6W5ZWe5o+V54yRDLSdH7WSI5ZbPJFaW5J/b5yIbaRriK9gjIozophQkpx6jp2KpKuKtbOCw7dtvqdXyKNc2ahw56uJ762XALGFC8ONHcN3NMyDO8ObP8GdN7uBTMBtbb9TfrtUhr15otCfq9Ckn7iBrLdoxMFg289j5Mxq8cyI/NGeANRwDdp9INWENNiPOM2JRdCPTc6OX9WLeuSAftxqeM1YhM9qjc+HndGRvNyR0uGG1dlo2dJg4s9w7dV9D/l0Dut5Gd2LLN2ZMtqPUuuZYeqScO6NWNNoded1h+lymu94oO5+tvmPwvGLuNdv1OR34ORz7ed19u14CfptC/F3IPGgNvm9PPm/V/+yXfhuZvNZb/Z2g/qSlfKir/2Yo+5LrfM7w/1d1P965Pya+f+j//+J9vlu',
    subsampled: true,
  },
  progressiveRestart444: {
    jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wgARCAANABQDAREAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAABQYC/8QAGQEAAwADAAAAAAAAAAAAAAAAAgQGBQcI/90ABAAC/9oADAMBAAIQAxAAAAGVGgWJz//Q0GwWlee//9G0msSqhSf/xAAbEAACAwADAAAAAAAAAAAAAAACAwABBBETIf/aAAgBAQABBQJGRYgnHRT/0Bw+Jzhx/9FWcKnSA1//xAAgEQABBQAABwAAAAAAAAAAAAADAAECBBEFBiIxQWHR/9oACAEDAQE/AeVgAu1XKRtfc7+mR7Ea9qQ4+Pi//9AXEOlU7M9xf//RpWZugnlKK//EACgRAAECBQMBCQAAAAAAAAAAAAIBEQADBCExBUHRE0JRUmFicaGx4f/aAAgBAgEBPwHUtRnyi6comFu5vu7e8Sa9SkiM3fnwjdUtld4//9AqwsErN6kH4SDqC6BT1/VunavjyaP/0Z9QskRHYnxZOVS+His1WZQkgM7o+3Cx/8QAHBAAAQMFAAAAAAAAAAAAAAAAAAIRIQEiMWGh/9oACAEBAAY/ArkEJg//0MdHP//RpsY//8QAHRABAQEAAQUBAAAAAAAAAAAAAREAMSFhgZGx8P/aAAgBAQABPyGfJb3OmnJD4N//0Gm/Dfn33v/ROE8DBUWl4N//2gAMAwEAAgADAAAAEKv/0N//0U//xAAfEQACAQQCAwAAAAAAAAAAAAABEQAhMUFRYZGh0fD/2gAIAQMBAT8QSdTZrAmCBmUEQmdgbk8z/9CiR8OJPnU//9Eo9R/9z//EAB4RAQEAAgICAwAAAAAAAAAAAAERITEAUUFhcYGR/9oACAECAQE/EDtAGBDRHS15FFuJONAPtpy2HQIBX3//0ANqARbq5KDndVJ8C6WE0oSBVVHkUUSYP//Rf4I4YEAzKjJUP5AeBoBCqQrQm1Xvvn//xAAdEAEBAAMAAgMAAAAAAAAAAAABEQAhMUFRYYGR/9oACAEBAAE/EKzmhPCCS873AveDJ2cNprr5z//QiEEJEP8ADLLHU4bbAuP/0YOJWoBA+03y4IgOAp8cc//Z',
    rgb: 'BgATJwIjCwNZFwZ2Kg2ESwCqZADoSggAcwBOcwE/fQKBkQ5+nwC5tQDnxQAdyAQO0QZI5QSE+QOm/wDCABRTFhGJARKeOQ/sPQblPhElWBk2XxJ4bAxjjR2jgBS3mA7olRgolxM6wBdYvRaI2xah7Q3f/AXp/yQBAD6nFR/ZMzQA3jYF/zIN/ycA9x0e+iUV+jAi5ScXlR4ioiZsqC55rS6X0SjJzyTuyi8D3SxA8Sxa+i5RADYQDjo5LjBW9SsT/x0u+y0W8yYh/zUC/zQK6SULmkKQkjyhlzPhrT7aukAXxkE62EBX5z5/+Dm9/jbUAGBxBmCsGVOl8S8U+Bsi+C4Y+yIb/ygW7SQQ9SUlo1HZlFcEmVIcuWNSv09zxVOZ3VC26Ubh9mgS/VsqBGjYBmDbE3Ug/SUa/yUX+DUV8CgH6i4A/y0n/yoIeHAoiGtLmnN4pmynvWnlw2/oy3IK2m017mRz/GptCnYGFno8JINj/y4d9SYe9iUP/xgX/yYj/yEe/yURg3yooXzcsXjjrXwAxnUK4HNc1oRs5Xyl9oSd/4DdAKF9Co/HHo6+9yoL8yoO/isg/yMa6CwH6CwJ/iwdjpPki5UBmI45sptlsZGEvqGl3o7v5ofh8KEi+JNFBKfyFajuD6sjIaNDNqdvSbGATqS7X6nmXqwAeLYjhKlbi6Vona6Kr6fOxKHZxLYA0ago4KxG7qxw+aiVALk0FMpTHMGJLcyUNMK2Q637S8YTYMMrbbxjebd2irSeqMTQr738pM0Htb4xzbxi3seE5by48r3N/77vANRuDtKiHcbZMr//M+UfQd5TTNVtXNiCfte7f8rGe9caidU9ltdFqNB3xtC32Naw4b3X49kf7tgj/dRUBOT9B/8SFfQdKeleL95/Sem5U+fFXt//WekAc/Q3guxwlvB+oeqRve29xtzquOcb0PUs2etl6uKa+OWZDP1WCPRsFPyEJf+6L/vYTv/wVf8VYPw3bPpme/+NhPixnPzOl/8Np/sfwP9Jzv9p2/937f/C+fja9/8F',
  },
  baselineRestart422: {
    jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAANABQDASEAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/90ABAAB/9oADAMBAAIRAxEAPwDyzQfCGmWtjsu7JWctkEbk+XAGMZ6detdXovg2C4CPDbqsL/cXkjrjoOSOOp71L4gxLzGtRqyXskmkrcqSuraJc/Lr8KfNJaSerP0zKvq2D4ewWYU1adRq7u3e6k+rt0P/0JbXwM3kqGjIIGMGQIfyFFYyziV2pVLNafx1B6aawStF90tmf0NR4h9xa/gf/9HudG8O2PkGcg8Y6D5jyAMtXX6T4dsYkiXaCJM8KuAMAfiRz0zXx2eZjUhBVnr7ql/4HPltd3d2/enL4pOyvFKx+TcGZnWvFH//0vpJdEs7WNIwoYMu7hFGPboaK/Dcdx1ictxEsKoX5NL+4vw9m/zfqfRUMbVnTjK/5/5n/9k=',
    rgb: 'EgAAHwchEwQ/HgVqNQOWQwOYVxJ9SgBPZQBScgBaggF1mQWXpgCwvgWotgBPwQA50wNR5Qd28gif9ASvABZ2AB2KARObKiOtPheOQARmWBFfZhNlawl4iR2ufxLDkB2skxU6pRIcyBVP2Qxz7A+d+BCx/hGr+AmiKRzeNRqfUxskskgg6Tws+iMh+xsb/yEe/TAf2C0clh8bljFToyyQrye3xC3U0jCnyigm3TMc6i1j7yqGADQOHjgbUSkfskRF4y41/yYm/yMR/y8T/DQazSwxpECAiz2tlzjKrUW0qUBEvEgx0UNd4EJ/7UeT8UedBVSNKlaHWj9gqElN0jMJ+DMA+SgB/ywN9yIC4DEevltgkEpSnEs2w15UxU1w10qY6Em98E2o9Vtb818xEmPOLFmaYEk3rU0d4DQc/ywq/Bsp/xsl/ysV5jUTolg1iWhZnm+BqGunuW3Zy3DNymBu3mVU6Wpj825vAHQpK3E1eF9At0093TIh8SYX7yUb+i4n9iYc2DU6qW6OnYipsoeRqWxatnJBzYBM1oVq34SL7IWy94rLAJuTJI2Qcm+EpkVY3TEn/ywW/ygU+iIL+iME2z4ftpR7eolqjo1VsJ1jtZNt05ia6JDM8Iuz75dY8JwqDaD/F63QCKZPFqs1MKlzSaqjUqG/abCoWKUxdLglf7BHi6Zfpa53uLGDw7OCwqJn0aFM5adU8qpv+ax+AL4vD8xUHMN7MsWrPrjQSbe2SrpUW8I/ab5jdraEhrSpqcbBuMmnq7N4s7Rkxr1u28aN48Gm7MHI+MbfAMuQDtCrGcvNLNS7M9hiRN5MTdVmYNSNedm9fNSaeNQ1itsdm9ZArNJlxNiR2duS4dVf6dBC8NFD+9hKDvGiCuyAEO9GIPNEKeZmSe+bVei7Ze6mUt85cvQ8guxul+uVpuOnvu+txe+Jt9tdy+5g0+1m3+yD6O6UBP9dBPhlFvqLL/62OvXaVf/UTv54VfxXZf1qe/+Nh/evn/+ll/ZEpfsqvv9I0v9y5vqj+/+u//+C9/te',
    subsampled: true,
  },
  greyProgressive: {
    jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/wgALCAANABQBAREA/8QAFQABAQAAAAAAAAAAAAAAAAAABQb/2gAIAQEAAAABlVlmmFf/xAAbEAACAwADAAAAAAAAAAAAAAACAwABBBETIf/aAAgBAQABBQJGRYgnHRQcPic4cKzhU6QGv//EABwQAAEDBQAAAAAAAAAAAAAAAAACESEBIjFhof/aAAgBAQAGPwK5BCYMdHKbGP/EAB0QAQEBAAEFAQAAAAAAAAAAAAERADEhYYGRsfD/2gAIAQEAAT8hnyW9zppyQ+DNN+G/PvvHCeBgqLS8G//aAAgBAQAAABCz/8QAHRABAQADAAIDAAAAAAAAAAAAAREAITFBUWGBkf/aAAgBAQABPxCs5oTwgkvO9wL3gydnDaa6+ciEEJEP8MssdThtsC4g4lagED7TfLgiA4Cnxxz/2Q==',
    rgb: 'AAAAERERDw8PGBgYIyMjJycnMzMzGhoaJycnKioqNTU1QkJCQkJCT09PPT09QEBASkpKVlZWX19fX19fFRUVICAgHR0dNTU1MDAwISEhLy8vNTU1MzMzTk5OR0dHUFBQPz8/Pz8/UVFRVVVVYWFhaGhoaWlpYmJiNjY2MTExLS0tY2Njbm5uY2NjXl5eY2Nja2trXl5eQkJCU1NTW1tbYGBgbW1tbm5uWFhYY2NjbGxsb29vHh4eLS0tNDQ0ZWVlZWVlaGhoY2NjbGxsbW1tXV1dZWVlYWFhZWVlcXFxYGBgaGhocHBweHh4gYGBhISEQ0NDTk5OS0tLZmZmXl5eaGhoYmJiaWlpXl5eY2NjeXl5YGBgYWFhe3t7dXV1fX19hoaGiIiIiYmJhoaGV1dXU1NTTk5OZGRkZWVlbGxsYGBgYWFhbGxsZmZmampqcHBwf39/hISEkJCQlpaWgYGBh4eHj4+PlpaWSUlJVVVVY2Nja2trY2NjYWFhYGBgampqY2NjZmZmg4ODkpKSlZWVfHx8gYGBkZGRmpqaoKCgqampsrKyampqbm5ucnJyZGRkY2NjaWlpZmZmYGBgYGBgaWlpm5ubgYGBh4eHnJycmZmZqqqqsbGxrq6uqqqqqKiof39/hISEbW1tcXFxf39/jIyMjY2NmpqagYGBk5OTlZWVlpaWpaWlrq6usrKypaWlpqamsLCwubm5vr6+cnJyhoaGiYmJlpaWlpaWlpaWjY2NlJSUmpqanZ2dpaWlvb29wMDAqqqqq6urt7e3xsbGyMjIz8/P2NjYh4eHkpKSlpaWn5+fmZmZn5+foKCgqampubm5s7Ozpqamra2ts7Ozurq6ysrK0tLSy8vLx8fHysrK0tLSpKSknJycmZmZoKCgn5+ftLS0t7e3vb29oqKiuLi4vr6+yMjIysrK2dnZ19fXwsLC09PT1tbW3Nzc4uLioqKinp6eqampuLi4urq6ycnJurq6t7e3v7+/y8vLzc3N2traxcXFycnJ2dnZ4+Pj6urq9fX19fX16Ojo',
  },
  baseline444: {
    jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAANABQDAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDyzQfCGmWtjsu7JWctkEbk+XAGMZ6detZ8S8R4/C1Vh8LU5abinZQUU7pp/EudxfVSdm76WsfoPhbgMDnWVTxeIhzTU3G/M9lGL6NLqdXovg2C4CPDbqsL/cXkjrjoOSOOp71rgs+nUwdOnimnzd9n7z3p01zSj7ukpNJSv8/Xx2YU8uzSph6Wijbr3inu35nW2vgZvJUNGQQMYMgQ/kKxqZxUT5Kk3FxSVnVjSe19YRVk9d7ttW9F9VheIf3as/wudpo3h2x8gzkHjHQfMeQBlq8utmNV4Gpj5X0a2bU5Jyileo+Z3iusVG6umraL/PjJ8zrcyj/X3HX6T4dsYkiXaCJM8KuAMAfiRz0zXx+PzGeCpUqTScaqlpH3YqyS1teUovmu4uVn91v1nJczrSd+x1S6JZ2saRhQwZd3CKMe3Q14OccVYjIqsKCipKUebRQSV21ZXhJ2Vt22+/c/ScFj6tWlf/M//9k=',
    rgb: 'BgATJwIjCwNZFwZ2Kg2ESwCqZADoSggAcwBOcwE/fQKBkQ5+nwC5tQDnxQAdyAQO0QZI5QSE+QOm/wDCABRTFhGJARKeOQ/sPQblPhElWBk2XxJ4bAxjjR2jgBS3mA7olRgolxM6wBdYvRaI2xah7Q3f/AXp/yQBAD6nFR/ZMzQA3jYF/zIN/ycA9x0e+iUV+jAi5ScXlR4ioiZsqC55rS6X0SjJzyTuyi8D3SxA8Sxa+i5RADYQDjo5LjBW9SsT/x0u+y0W8yYh/zUC/zQK6SULmkKQkjyhlzPhrT7aukAXxkE62EBX5z5/+Dm9/jbUAGBxBmCsGVOl8S8U+Bsi+C4Y+yIb/ygW7SQQ9SUlo1HZlFcEmVIcuWNSv09zxVOZ3VC26Ubh9mgS/VsqBGjYBmDbE3Ug/SUa/yUX+DUV8CgH6i4A/y0n/yoIeHAoiGtLmnN4pmynvWnlw2/oy3IK2m017mRz/GptCnYGFno8JINj/y4d9SYe9iUP/xgX/yYj/yEe/yURg3yooXzcsXjjrXwAxnUK4HNc1oRs5Xyl9oSd/4DdAKF9Co/HHo6+9yoL8yoO/isg/yMa6CwH6CwJ/iwdjpPki5UBmI45sptlsZGEvqGl3o7v5ofh8KEi+JNFBKfyFajuD6sjIaNDNqdvSbGATqS7X6nmXqwAeLYjhKlbi6Vona6Kr6fOxKHZxLYA0ago4KxG7qxw+aiVALk0FMpTHMGJLcyUNMK2Q637S8YTYMMrbbxjebd2irSeqMTQr738pM0Htb4xzbxi3seE5by48r3N/77vANRuDtKiHcbZMr//M+UfQd5TTNVtXNiCfte7f8rGe9caidU9ltdFqNB3xtC32Naw4b3X49kf7tgj/dRUBOT9B/8SFfQdKeleL95/Sem5U+fFXt//WekAc/Q3guxwlvB+oeqRve29xtzquOcb0PUs2etl6uKa+OWZDP1WCPRsFPyEJf+6L/vYTv/wVf8VYPw3bPpme/+NhPixnPzOl/8Np/sfwP9Jzv9p2/937f/C+fja9/8F',
  },
}

function largestDifference(left, right) {
  let largest = 0
  for (let index = 0; index < left.length; index += 1) largest = Math.max(largest, Math.abs(left[index] - right[index]))
  return largest
}

// How bright each pixel is. Chroma that was stored at half size is put back differently by different
// decoders (the bundled one repeats it, Pillow smooths it), brightness is not.
function largestBrightnessDifference(left, right) {
  let largest = 0
  for (let index = 0; index < left.length; index += 3) {
    const a = 0.299 * left[index] + 0.587 * left[index + 1] + 0.114 * left[index + 2]
    const b = 0.299 * right[index] + 0.587 * right[index + 1] + 0.114 * right[index + 2]
    largest = Math.max(largest, Math.abs(a - b))
  }
  return largest
}

test('bundled JPEG decoder is jpeg-js 0.4.4 exactly as published, with its licence beside it', async () => {
  // Third-party code in the folder that goes to every customer (yoyo, 2026-12-02: 「这些都按照建议」, the
  // suggestion on the table being a ready-made open-source decoder). These are
  // lib/decoder.js and LICENSE of the npm package jpeg-js 0.4.4 (tarball integrity
  // sha512-WZzeDOEtTOBK4Mdsar0IqEU5sMr3vSV2RqkAIzUEV2BHnUfKGyswWFPFwK5EeDo93K3FohSHbLAjj0s1Wzd+dg==),
  // byte for byte. Fixes belong upstream: a newer version is taken by replacing the file whole and
  // changing these digests in the same change, never by editing it here.
  const digests = {
    'jpeg-js-decoder.cjs': 'a3f175fd6f62d142aad94d3bd90f3a30be4e076baf9b6a6fa31c8e84d9d4aa9f',
    'jpeg-js-LICENSE.txt': 'c0a8512eabe960492fefd4f287523eb3b5ca1518ca37ef0ec83344cd7f089cb8',
  }
  for (const [file, digest] of Object.entries(digests)) {
    assert.equal(createHash('sha256').update(await readFile(path.join(scriptsRoot, file))).digest('hex'), digest, file)
  }
  // What that file can reach: it asks for no module and touches neither the process nor the disk.
  const decoder = await readFile(path.join(scriptsRoot, 'jpeg-js-decoder.cjs'), 'utf8')
  assert.doesNotMatch(decoder, /\brequire\s*\(|\bimport\s*[({]|\bprocess\.|\beval\s*\(|new Function|child_process|node:/)
  // Nothing but the shrink module loads it, and that module is only ever run as its own process.
  for (const file of await readdir(scriptsRoot)) {
    if (!file.endsWith('.mjs')) continue
    const source = await readFile(path.join(scriptsRoot, file), 'utf8')
    assert.equal(source.includes("('./jpeg-js-decoder.cjs')"), file === 'reference-shrink.mjs', file)
  }
})

test('bundled JPEG decoder reads baseline, progressive, restart-interval, subsampled and greyscale files', async () => {
  const { decodeJpegRgb } = await import(pathToFileURL(referenceShrinkPath).href)
  for (const [name, fixture] of Object.entries(jpegFixtures)) {
    const decoded = decodeJpegRgb(Buffer.from(fixture.jpeg, 'base64'))
    assert.deepEqual([decoded.width, decoded.height, decoded.data.length], [20, 13, 20 * 13 * 3], name)
    const pillow = Buffer.from(fixture.rgb, 'base64')
    if (fixture.subsampled) {
      assert.ok(largestBrightnessDifference(decoded.data, pillow) <= 8, `${name} against Pillow, brightness`)
    } else {
      assert.ok(largestDifference(decoded.data, pillow) <= 2, `${name} against Pillow`)
    }
  }
  // A full-size picture from the other encoder, every colour block where it was put.
  const photo = decodeJpegRgb(sceneJpeg(403, 301))
  assert.deepEqual([photo.width, photo.height], [403, 301])
  function pixel(x, y) {
    return [...photo.data.subarray((y * 403 + x) * 3, (y * 403 + x) * 3 + 3)]
  }
  const [red, green, blue] = pixel(20, 20)
  assert.ok(red > 200 && green < 60 && blue < 60, `top-left is red: ${[red, green, blue]}`)
  const corner = pixel(390, 290)
  assert.ok(corner[2] > 200 && corner[0] < 60 && corner[1] < 60, `bottom-right is blue: ${corner}`)
})

test('bundled JPEG decoder keeps the raw channels of Adobe APP14 transformCode=0 (RGB) JPEGs', async () => {
  const { decodeJpegRgb } = await import(pathToFileURL(referenceShrinkPath).href)
  const base = sceneJpeg(32, 32)
  function withAdobeApp14(jpegBytes, transformCode) {
    // APP14 marker (0xFF 0xEE), length 14 (2 + 12 bytes payload: 'Adobe\0' + version + flags0 + flags1 + transformCode).
    const app14 = Buffer.from([
      0xff, 0xee, 0x00, 0x0e,
      0x41, 0x64, 0x6f, 0x62, 0x65, 0x00,
      0x64, 0x00, 0x00, 0x00, 0x00, transformCode,
    ])
    return Buffer.concat([jpegBytes.subarray(0, 2), app14, jpegBytes.subarray(2)])
  }

  // In sceneJpeg(32, 32), top-left is pure red encoded as YCbCr ≈ (76, 85, 255).
  // Marked as Adobe transformCode=0 (RGB), those raw channel values must NOT be YCbCr-transformed into (255, 0, 0).
  const adobeRgb = decodeJpegRgb(withAdobeApp14(base, 0))
  const rgbPixel = [...adobeRgb.data.subarray(0, 3)]
  assert.ok(rgbPixel[0] < 100 && rgbPixel[1] < 110 && rgbPixel[2] > 230, `Adobe RGB raw channels kept: ${rgbPixel}`)

  // Marked as Adobe transformCode=1 (YCbCr), standard YCbCr->RGB conversion still applies.
  const adobeYcc = decodeJpegRgb(withAdobeApp14(base, 1))
  const yccPixel = [...adobeYcc.data.subarray(0, 3)]
  assert.ok(yccPixel[0] > 200 && yccPixel[1] < 60 && yccPixel[2] < 60, `Adobe YCbCr converted to red: ${yccPixel}`)
})

test('bundled JPEG decoder refuses what it cannot read well instead of guessing', async () => {
  const { decodeJpegRgb } = await import(pathToFileURL(referenceShrinkPath).href)
  assert.throws(() => decodeJpegRgb(pngBytes), /unsupported JPEG/)
  assert.throws(() => decodeJpegRgb(Buffer.alloc(0)), /unsupported JPEG/)
  const whole = Buffer.from(jpegFixtures.baseline444.jpeg, 'base64')
  const frame = whole.indexOf(Buffer.from([0xff, 0xc0]))
  function withFrame(change) {
    const bytes = Buffer.from(whole)
    change(bytes)
    return bytes
  }
  // Four-channel (CMYK) frames are left alone: the library would turn the inks into colours without
  // the colour profile and a different picture would be uploaded.
  assert.throws(() => decodeJpegRgb(withFrame((bytes) => { bytes[frame + 9] = 4 })), /unsupported JPEG/)
  // 12-bit samples and the lossless and arithmetic-coded forms are not what the library decodes.
  assert.throws(() => decodeJpegRgb(withFrame((bytes) => { bytes[frame + 4] = 12 })), /unsupported JPEG/)
  assert.throws(() => decodeJpegRgb(withFrame((bytes) => { bytes[frame + 1] = 0xc3 })), /unsupported JPEG/)
  assert.throws(() => decodeJpegRgb(withFrame((bytes) => { bytes[frame + 1] = 0xc9 })), /unsupported JPEG/)
  // A photo the library would need more than its memory budget for is refused from the header alone:
  // 48 megapixels with half-size chroma, 27 megapixels with full-size chroma.
  function frameOnly(width, height, sampling) {
    const bytes = jpegHeader(width, height)
    const at = bytes.indexOf(Buffer.from([0xff, 0xc0]))
    sampling.forEach((factors, index) => { bytes[at + 11 + index * 3] = factors })
    return bytes
  }
  const started = Date.now()
  assert.throws(() => decodeJpegRgb(frameOnly(8000, 6000, [0x22, 0x11, 0x11])), /too large to decode/)
  assert.throws(() => decodeJpegRgb(frameOnly(6400, 4200, [0x11, 0x11, 0x11])), /too large to decode/)
  assert.ok(Date.now() - started < 1000, 'refused before any decoding')
  // The same header within the budget goes to the library, which finds no picture behind it.
  assert.throws(() => decodeJpegRgb(frameOnly(800, 600, [0x22, 0x11, 0x11])), (error) => !/too large|unsupported/.test(error.message))
  // A file cut short is not patched up into a picture.
  assert.throws(() => decodeJpegRgb(whole.subarray(0, whole.length - 40)))
})

test('bundled JPEG decoder ends in a picture or a refusal for random damage', async () => {
  // The files come from the customer's disk and are read before anything is uploaded. Whatever is in
  // them, decoding may only finish with a picture of the announced size or throw: the caller treats
  // every throw as "cannot shrink" and uploads the original. A loop would show here as a timeout.
  const { decodeJpegRgb } = await import(pathToFileURL(referenceShrinkPath).href)
  const fc = require('fast-check')
  const originals = Object.values(jpegFixtures).map((fixture) => Buffer.from(fixture.jpeg, 'base64'))
  fc.assert(fc.property(
    fc.constantFrom(...originals),
    fc.array(fc.tuple(fc.nat(), fc.integer({ min: 0, max: 255 })), { maxLength: 8 }),
    fc.nat(),
    fc.boolean(),
    (original, edits, cut, truncate) => {
      let bytes = Buffer.from(original)
      for (const [at, value] of edits) bytes[at % bytes.length] = value
      if (truncate) bytes = bytes.subarray(0, cut % bytes.length)
      let decoded
      try {
        decoded = decodeJpegRgb(bytes)
      } catch (error) {
        return error instanceof Error
      }
      return decoded.data.length === decoded.width * decoded.height * 3
    },
  ), { numRuns: 2000 })
})

test('reference pictures are shrunk in a process of their own that is told nothing about the key and is stopped when it takes too long', async () => {
  const helper = await import(pathToFileURL(referenceHelperPath).href)
  const { readImageDimensions, jpegOrientation } = await import(pathToFileURL(generatePath).href)
  const probe = { dimensions: readImageDimensions, orientation: jpegOrientation }
  const photo = sceneJpeg(2600, 1950)
  const source = { bytes: photo, mimeType: 'image/jpeg', name: 'photo.jpg' }

  const prepared = await helper.prepareReferenceImages([source], { maxSide: 2048, probe })
  assert.deepEqual([prepared.shrunk, prepared.problem, prepared.images[0].mimeType, prepared.images[0].name], [1, '', 'image/jpeg', 'photo.jpg'])
  const smaller = jpegjs.decode(prepared.images[0].bytes, { useTArray: true })
  assert.deepEqual([smaller.width, smaller.height], [2048, 1536])
  assert.ok(source.bytes.equals(photo), 'the original is left as it was read')

  // Too slow (here: no time at all) counts as "cannot shrink": the original goes up, checked against the limits.
  const late = await helper.prepareReferenceImages([source], { maxSide: 2048, probe, shrinkLimitMs: 1 })
  assert.deepEqual([late.shrunk, late.problem], [0, ''])
  assert.ok(late.images[0].bytes.equals(photo))
  assert.equal(helper.SHRINK_LIMIT_MS, 30_000)

  // One shrinking process at a time: several pictures drawn at once, each from large references, must not
  // add up to gigabytes. A task that fails does not hold up the ones behind it.
  const order = []
  function step(name, fails) {
    return async function run() {
      order.push(`${name} starts`)
      await new Promise((resolve) => setTimeout(resolve, 20))
      order.push(`${name} ends`)
      if (fails) throw new Error(name)
      return name
    }
  }
  const turns = await Promise.allSettled([helper.inTurn(step('a')), helper.inTurn(step('b', true)), helper.inTurn(step('c'))])
  assert.deepEqual(order, ['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends'])
  assert.deepEqual(turns.map((turn) => turn.status), ['fulfilled', 'rejected', 'fulfilled'])
  assert.match(await readFile(referenceHelperPath, 'utf8'), /await inTurn\(\(\) => shrinkInChild\(/)
  const [first, second] = await Promise.all([
    helper.prepareReferenceImages([source], { maxSide: 2048, probe }),
    helper.prepareReferenceImages([source, source], { maxSide: 1024, probe }),
  ])
  assert.deepEqual([first.shrunk, second.shrunk], [1, 2])

  // The process that runs the third-party decoder does not learn where the keys are kept, and options
  // set for Node from outside do not reach it.
  const before = { ...process.env }
  process.env.XINGMANG_IMAGE_CONFIG_PATH = '/somewhere/config.json'
  process.env.XINGMANG_IMAGE_KEEP_REFERENCE_SIZE = '1'
  process.env.NODE_OPTIONS = '--max-old-space-size=64'
  try {
    const env = helper.shrinkChildEnvironment()
    const dropped = (key) => /^XINGMANG_IMAGE_|^NODE_OPTIONS$/i.test(key)
    assert.deepEqual(Object.keys(env).filter(dropped), [])
    // Everything else goes through as it is. Compared whole instead of by one name: on Windows the search
    // path is spelled `Path`, and a copy of process.env does not find it under `PATH` the way process.env does.
    const kept = Object.fromEntries(Object.entries(process.env).filter(([key]) => !dropped(key)))
    assert.ok(Object.keys(kept).length > 0)
    assert.deepEqual(env, kept)
  } finally {
    for (const key of ['XINGMANG_IMAGE_CONFIG_PATH', 'XINGMANG_IMAGE_KEEP_REFERENCE_SIZE', 'NODE_OPTIONS']) {
      if (key in before) process.env[key] = before[key]
      else delete process.env[key]
    }
  }

  // Loaded by another script the shrink module does nothing on its own, whatever that script was started with.
  const shrinkModule = await readFile(referenceShrinkPath, 'utf8')
  assert.match(shrinkModule, /if \(startedAsShrinkChild\(\)\) await runShrinkChild\(\)/)
  const root = await mkdtemp(path.join(os.tmpdir(), 'xingmang-shrink-import-'))
  try {
    const importer = path.join(root, 'importer.mjs')
    await writeFile(importer, `await import(${JSON.stringify(pathToFileURL(referenceShrinkPath).href)})\nconsole.log('imported')\n`)
    // stdin stays open: a module that mistook itself for the shrink process would wait on it and never print.
    const child = spawn(process.execPath, [importer, '--shrink-reference'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    const code = await new Promise((resolve) => child.once('close', resolve))
    assert.deepEqual([code, output.trim()], [0, 'imported'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const imageDownloadPath = path.join(scriptsRoot, 'image-download.mjs')
const downloadFailedSentence = '图片已生成，但下载失败。本次可能已扣费，请先在管理工具的用量记录中确认，请勿立即重新生成。'
const linkedImage = 'https://images.example.com/out/a.png'

function linkAnswer(url = linkedImage) {
  return { status: 200, body: { data: [{ url }] } }
}

// The fake relay sees only the path of a request, so the image behind a link is told apart by its path.
function relayWithLink(image, link = linkedImage) {
  return function respond(request) {
    if (request.url.startsWith('/v1/')) return linkAnswer(link)
    return typeof image === 'function' ? image(request) : image
  }
}

test('MCP server fetches the image when the relay answers with a link instead of image data', async () => {
  const picture = rampPng(64, 48)
  const config = { apiKey: 'sk-test-not-real', baseUrl: 'https://xm.solov.cc' }
  await withServer(config, relayWithLink({ status: 200, raw: picture, headers: { 'content-type': 'image/png' } }), async ({ call, requests }) => {
    const drawn = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(drawn.result.isError, undefined, JSON.stringify(drawn.result))
    assert.ok((await readFile(savedPath(drawn.result.content[1].text))).equals(picture))
    assert.deepEqual(requests.map((request) => request.originalUrl), ['https://xm.solov.cc/v1/images/generations', linkedImage])
    // The key goes to the image service and nowhere else.
    assert.equal(requests[0].authorization, 'Bearer sk-test-not-real')
    assert.equal(requests[1].authorization, undefined)
    assert.equal(requests[1].googleKey, undefined)
  }, { mockFetch: true })

  // A redirect is followed by hand, to another public https host name and no further than that.
  function redirected(request) {
    if (request.url === '/out/a.png') return { status: 302, raw: Buffer.alloc(0), headers: { location: 'https://cdn.example.net/real.jpg' } }
    return { status: 200, raw: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')]) }
  }
  await withServer(config, relayWithLink(redirected), async ({ call, requests }) => {
    const drawn = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(drawn.result.isError, undefined, JSON.stringify(drawn.result))
    assert.match(savedPath(drawn.result.content[1].text), /\.jpg$/)
    assert.deepEqual(requests.slice(1).map((request) => request.originalUrl), [linkedImage, 'https://cdn.example.net/real.jpg'])
  }, { mockFetch: true })
})

test('MCP server asks again for a link that is not ready yet and never draws a second time', async () => {
  const picture = rampPng(32, 32)
  // Two keys and a second model are there to be tried; a download that fails must use none of them.
  const config = {
    codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', baseUrl: 'https://xm.solov.cc',
    model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'],
  }
  let asked = 0
  function readyOnTheThirdTry() {
    asked += 1
    return asked < 3 ? { status: 404, raw: Buffer.from('not yet') } : { status: 200, raw: picture }
  }
  await withServer(config, relayWithLink(readyOnTheThirdTry), async ({ call, requests }) => {
    const drawn = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(drawn.result.isError, undefined, JSON.stringify(drawn.result))
    assert.ok((await readFile(savedPath(drawn.result.content[1].text))).equals(picture))
    assert.deepEqual(requests.map((request) => request.url), ['/v1/images/generations', '/out/a.png', '/out/a.png', '/out/a.png'])
  }, { mockFetch: true, downloadRetryMs: 5 })

  await withServer(config, relayWithLink({ status: 404, raw: Buffer.from('gone') }), async ({ call, requests, child }) => {
    let log = ''
    child.stderr.on('data', (chunk) => { log += chunk })
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(failed.result.isError, true)
    assert.equal(failed.result.content[0].text, downloadFailedSentence)
    // Drawn once and paid for once: the link is asked five times, the image service only the first time.
    assert.deepEqual(requests.map((request) => request.url), ['/v1/images/generations', ...Array(5).fill('/out/a.png')])
    // Why it failed is for the log; the link itself carries a signature, so only its host is written down.
    assert.match(log, /图片链接下载失败（images\.example\.com，共 5 次）：HTTP 404/)
    assert.doesNotMatch(log, /out\/a\.png/)
  }, { mockFetch: true, downloadRetryMs: 5 })
})

test('MCP server takes nothing from a link it should not follow or that holds no image', async () => {
  const config = { apiKey: 'sk-test-not-real', baseUrl: 'https://xm.solov.cc' }
  // Not fetched at all: the address in the answer is not a public https host name.
  for (const link of [
    'http://images.example.com/out/a.png',
    'https://user:secret@images.example.com/out/a.png',
    'https://127.0.0.1/out/a.png',
    'https://192.168.1.10/out/a.png',
    'https://2130706433/out/a.png',
    'https://[::1]/out/a.png',
    'https://localhost/out/a.png',
    'https://intranet/out/a.png',
    'file:///etc/passwd',
    'not a link',
  ]) {
    await withServer(config, relayWithLink({ status: 200, raw: rampPng(8, 8) }, link), async ({ call, requests }) => {
      const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
      assert.equal(failed.result.isError, true, link)
      assert.equal(failed.result.content[0].text, downloadFailedSentence, link)
      assert.equal(requests.length, 1, link)
    }, { mockFetch: true })
  }
  // Fetched once and not kept: a page instead of an image, more than 32MB, a redirect away from https.
  for (const answer of [
    { status: 200, raw: Buffer.from('<html>sign in</html>'), headers: { 'content-type': 'text/html' } },
    { status: 200, raw: rampPng(8, 8), headers: { 'content-length': String(33 * 1024 * 1024) } },
    { status: 302, raw: Buffer.alloc(0), headers: { location: 'http://images.example.com/out/a.png' } },
    { status: 302, raw: Buffer.alloc(0), headers: { location: 'https://10.0.0.8/a.png' } },
    { status: 401, raw: Buffer.from('no') },
  ]) {
    await withServer(config, relayWithLink(answer), async ({ call, requests }) => {
      const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
      assert.equal(failed.result.isError, true, JSON.stringify(answer.headers))
      assert.equal(failed.result.content[0].text, downloadFailedSentence)
      assert.deepEqual(requests.map((request) => request.url), ['/v1/images/generations', '/out/a.png'])
    }, { mockFetch: true, downloadRetryMs: 5 })
  }
  // A folder that lost the helper: the image exists and is paid for, so it says so instead of drawing again.
  await withServer(config, relayWithLink({ status: 200, raw: rampPng(8, 8) }), async ({ call, requests }) => {
    const failed = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(failed.result.content[0].text, downloadFailedSentence)
    assert.equal(requests.length, 1)
  }, { mockFetch: true, withoutHelpers: true })
})

test('generate script fetches the image behind a link, asks again when it is not ready, and never draws twice', async () => {
  const picture = rampPng(64, 48)
  function saved(root) {
    return readFile(path.join(root, 'out.png')).catch(() => null)
  }
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'] }
  let asked = 0
  function readyOnTheSecondTry() {
    asked += 1
    return asked < 2 ? { status: 404, raw: Buffer.from('not yet') } : { status: 200, raw: picture }
  }
  const drawn = await runGenerate(config, relayWithLink(readyOnTheSecondTry), [], { downloadRetryMs: 5, inspect: saved })
  assert.equal(drawn.code, 0, drawn.stderr)
  assert.ok(drawn.inspected.equals(picture))
  assert.deepEqual(drawn.requests.map((request) => request.url), ['/v1/images/generations', '/out/a.png', '/out/a.png'])
  // The key goes to the image service and nowhere else.
  assert.deepEqual(drawn.requests.map((request) => request.authorization), ['Bearer sk-codex-not-real', undefined, undefined])
  assert.match(drawn.stderr, /已用 gpt-image-2\.6-flare 出图，64x48/)

  const gone = await runGenerate(config, relayWithLink({ status: 404, raw: Buffer.from('gone') }), [], { downloadRetryMs: 5, inspect: saved })
  // An ordinary failure, not the "no network" exit code that makes the AI ask for network and draw again.
  assert.equal(gone.code, 1)
  assert.equal(gone.stdout, '')
  assert.equal(gone.stderr.trim(), downloadFailedSentence)
  assert.equal(gone.inspected, null)
  assert.deepEqual(gone.requests.map((request) => request.url), ['/v1/images/generations', ...Array(5).fill('/out/a.png')])

  const plain = await runGenerate(config, relayWithLink({ status: 200, raw: picture }, 'http://images.example.com/out/a.png'), [])
  assert.equal(plain.code, 1)
  assert.equal(plain.stderr.trim(), downloadFailedSentence)
  assert.equal(plain.requests.length, 1)

  const lost = await runGenerate(config, relayWithLink({ status: 200, raw: picture }), [], { onlyGenerate: true })
  assert.equal(lost.code, 1)
  assert.equal(lost.stderr.trim(), downloadFailedSentence)
  assert.equal(lost.requests.length, 1)
})

test('image link helper takes only public https host names, and both scripts say the same sentence when it fails', async () => {
  const { parseImageLink, MAX_DOWNLOAD_BYTES } = await import(pathToFileURL(imageDownloadPath).href)
  assert.equal(MAX_DOWNLOAD_BYTES, 32 * 1024 * 1024)
  for (const link of ['https://images.example.com/out/a.png', 'https://cdn.example.net:8443/a?sig=abc&exp=1', 'https://例子.测试/图.png']) {
    assert.ok(parseImageLink(link) instanceof URL, link)
  }
  for (const link of [
    '', null, undefined, 42, 'not a link', 'http://images.example.com/a.png', 'ftp://images.example.com/a.png',
    'https://user@images.example.com/a.png', 'https://user:secret@images.example.com/a.png',
    'https://127.0.0.1/a.png', 'https://0x7f.1/a.png', 'https://2130706433/a.png', 'https://169.254.169.254/latest',
    'https://[::1]/a.png', 'https://[fd00::1]/a.png', 'https://localhost/a.png', 'https://printer.localhost/a.png',
    'https://intranet/a.png', `https://images.example.com/${'a'.repeat(4096)}`,
  ]) {
    assert.equal(parseImageLink(link), null, String(link))
  }
  const generate = await readFile(generatePath, 'utf8')
  const server = await readFile(serverPath, 'utf8')
  const sentence = `const IMAGE_DOWNLOAD_FAILED_MESSAGE = '${downloadFailedSentence}'`
  assert.ok(generate.includes(sentence))
  assert.ok(server.includes(sentence))
})

test('image link helper never accepts an address, credentials or anything but https with random inputs', async () => {
  const fc = require('fast-check')
  const { parseImageLink } = await import(pathToFileURL(imageDownloadPath).href)
  const hosts = fc.oneof(
    fc.domain(),
    fc.ipV4(),
    fc.ipV4Extended(),
    fc.ipV6().map((address) => `[${address}]`),
    fc.constantFrom('localhost', 'intranet', 'a.localhost', '0', '0x7f000001', '017700000001'),
  )
  const links = fc.record({
    scheme: fc.constantFrom('https', 'http', 'HTTPS', 'file', 'ftp', 'javascript', 'data'),
    credentials: fc.constantFrom('', 'user@', 'user:secret@', ':secret@'),
    host: hosts,
    port: fc.constantFrom('', ':443', ':8443'),
    path: fc.webPath(),
  }).map(({ scheme, credentials, host, port, path: linkPath }) => `${scheme}://${credentials}${host}${port}${linkPath}`)
  fc.assert(fc.property(fc.oneof(links, fc.webUrl(), fc.string()), (link) => {
    const parsed = parseImageLink(link)
    if (parsed === null) return
    assert.equal(parsed.protocol, 'https:', link)
    assert.equal(parsed.username + parsed.password, '', link)
    // What is left is a host name with a dot in it: not an IPv4 or IPv6 address in any spelling, not a bare name.
    assert.doesNotMatch(parsed.hostname, /^\[|^\d+(?:\.\d+){3}$|^localhost$|\.localhost$/, link)
    assert.ok(parsed.hostname.includes('.'), link)
  }), { numRuns: 500 })
})

function sendLine(child, message) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

// Waits for something another process does. Checked every few milliseconds, given up on after five seconds.
async function until(check, what) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${what}`)
}

function drawCall(id, prompt, meta) {
  return { id, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt }, ...(meta ? { _meta: meta } : {}) } }
}

test('MCP server drops the request when the host cancels the call, tries nothing else and sends no answer for it', async () => {
  // Two keys and a second model are there to be tried; a cancelled call must use none of them.
  const config = { codexApiKey: 'sk-codex-not-real', apiKey: 'sk-image-not-real', model: 'gpt-image-2.6-flare', fallbackModels: ['gpt-image-2'] }
  function respond(request) {
    return jsonBody(request).prompt === 'slow' ? { never: true } : ok()
  }
  await withServer(config, respond, async ({ call, child, next, requests }) => {
    sendLine(child, drawCall('slow-1', 'slow'))
    await until(() => requests.length === 1, 'the slow request to reach the relay')
    // Another call made meanwhile is drawn and answered while the first is still waiting.
    sendLine(child, drawCall('fast-1', 'fast'))
    const finished = await next()
    assert.equal(finished.id, 'fast-1')
    assert.equal(finished.result.isError, undefined)
    assert.equal(requests[0].dropped, undefined)

    // A cancellation for a call that is not there, or without a number, changes nothing.
    sendLine(child, { method: 'notifications/cancelled', params: { requestId: 'no-such-call' } })
    sendLine(child, { method: 'notifications/cancelled' })
    assert.deepEqual((await call('ping')).result, {})
    assert.equal(requests[0].dropped, undefined)

    sendLine(child, { method: 'notifications/cancelled', params: { requestId: 'slow-1', reason: 'the user pressed stop' } })
    await until(() => requests[0].dropped, 'the relay to see the connection closed')
    // The cancelled call is not answered: the next line the server writes is the answer to this ping.
    const pong = await call('ping')
    assert.deepEqual(pong.result, {})
    assert.deepEqual(requests.map((request) => jsonBody(request).prompt), ['slow', 'fast'])
  })
})

test('MCP server draws several images at the same time', async () => {
  // The relay answers nobody until all four requests are waiting. A server that drew one at a time would
  // never get past the first.
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ child, next, requests }) => {
    for (const id of ['a', 'b', 'c', 'd']) sendLine(child, drawCall(id, `picture ${id}`))
    const answered = []
    for (let index = 0; index < 4; index += 1) {
      const line = await next()
      assert.equal(line.result.isError, undefined, JSON.stringify(line))
      answered.push(line.id)
    }
    assert.deepEqual(answered.sort(), ['a', 'b', 'c', 'd'])
    assert.equal(requests.length, 4)
  }, { holdUntil: 4 })
})

test('MCP server reports how long it has waited every ten seconds, only to a host that asked for progress', async () => {
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call, child, next }) => {
    sendLine(child, drawCall('with-token', 'a cat', { progressToken: 'tok-1' }))
    for (const seconds of [10, 20]) {
      assert.deepEqual(await next(), {
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: 'tok-1', progress: seconds, message: `已等待 ${seconds} 秒` },
      })
    }
    // A second call that did not ask: once it arrives the relay answers both. Every progress line until then
    // belongs to the first call and keeps counting up.
    sendLine(child, drawCall('without-token', 'a dog'))
    const answered = []
    let last = 20
    while (answered.length < 2) {
      const line = await next()
      if (line.method === 'notifications/progress') {
        assert.equal(line.params.progressToken, 'tok-1')
        assert.equal(line.params.progress, last + 10)
        last = line.params.progress
      } else {
        assert.equal(line.result.isError, undefined, JSON.stringify(line))
        answered.push(line.id)
      }
    }
    assert.deepEqual(answered.sort(), ['with-token', 'without-token'])
    // Nothing more once the calls are answered: after several more periods the next line is the answer to a ping.
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.deepEqual((await call('ping')).result, {})
  }, { holdUntil: 2, progressEveryMs: 20 })
})

test('bundled image skill tells the AI to say how long drawing takes and to draw several images at once', async () => {
  const skill = await readFile(path.resolve(scriptsRoot, '..', 'SKILL.md'), 'utf8')
  assert.match(skill, /调用前先告诉用户「正在生成，大约需要 1 分钟」/)
  assert.match(skill, /同时发起多次调用/)
  assert.match(skill, /同时运行多条命令，每条用不同的 `--out`/)
  await withServer({ apiKey: 'sk-test-not-real' }, ok, async ({ call }) => {
    const listed = await call('tools/list')
    assert.match(listed.result.tools[0].description, /一张图大约需要 1 分钟，调用前先告诉用户；需要多张时同时发起多次调用，不要逐张等待。/)
  })
})

const versionPatternLine = 'const CLIENT_VERSION_PATTERN = /^\\d{1,4}\\.\\d{1,4}\\.\\d{1,5}(?:-[0-9A-Za-z.]{1,32})?$/'
// What a config written by hand, by an older version or by something hostile could hold in place of a version.
const notVersions = [undefined, '', 'latest', 25, ' 0.2.25', '0.2.25 ', '0.2', '0.2.25\r\nx-injected: yes', '0.2.25/extra', '1.2.3-' + 'a'.repeat(33)]

test('MCP server tells the image service which script and which app version sent the request', async () => {
  await withServer({ apiKey: 'sk-test-not-real', clientVersion: '0.2.25' }, ok, async ({ call, requests, root }) => {
    const initialized = await call('initialize')
    assert.equal(initialized.result.serverInfo.version, '0.2.25')
    const imagePath = path.join(root, 'photo.png')
    await writeFile(imagePath, pngBytes)
    const drawn = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(drawn.result.isError, undefined, JSON.stringify(drawn.result))
    const edited = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat', images: [imagePath] } })
    assert.equal(edited.result.isError, undefined, JSON.stringify(edited.result))
    assert.deepEqual(requests.map((request) => request.url), ['/v1/images/generations', '/v1/images/edits'])
    assert.deepEqual(requests.map((request) => request.userAgent), ['xingmang-image-mcp/0.2.25', 'xingmang-image-mcp/0.2.25'])
  })
  await withServer({ apiKey: 'sk-test-not-real', clientVersion: '0.2.26-beta.1' }, geminiOk, async ({ call, requests }) => {
    const drawn = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat', model: 'nano-banana-2' } })
    assert.equal(drawn.result.isError, undefined, JSON.stringify(drawn.result))
    assert.match(requests[0].url, /^\/v1beta\/models\/nano-banana-2:generateContent/)
    assert.equal(requests[0].userAgent, 'xingmang-image-mcp/0.2.26-beta.1')
  })
})

test('MCP server says the version is unknown when the config has none or one that is not a version', async () => {
  for (const clientVersion of notVersions) {
    await withServer({ apiKey: 'sk-test-not-real', clientVersion }, ok, async ({ call, requests }) => {
      const initialized = await call('initialize')
      assert.equal(initialized.result.serverInfo.version, 'unknown', String(clientVersion))
      const drawn = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
      // A value that is not a version never stops the image from being drawn and never reaches the header.
      assert.equal(drawn.result.isError, undefined, JSON.stringify(drawn.result))
      assert.equal(requests[0].userAgent, 'xingmang-image-mcp/unknown', String(clientVersion))
    })
  }
  // Before the account is synced there is no config to read a version from; the server still starts.
  await withServer({}, ok, async ({ call }) => {
    const initialized = await call('initialize')
    assert.equal(initialized.result.serverInfo.name, 'xingmang-image')
    assert.equal(initialized.result.serverInfo.version, 'unknown')
  })
})

test('generate script tells the image service which script and which app version sent the request', async () => {
  const drawn = await runGenerate({ apiKey: 'sk-test-not-real', clientVersion: '0.2.25' }, ok, [])
  assert.equal(drawn.code, 0, drawn.stderr)
  assert.equal(drawn.requests[0].url, '/v1/images/generations')
  assert.equal(drawn.requests[0].userAgent, 'xingmang-image-skill/0.2.25')

  const edited = await runGenerate({ apiKey: 'sk-test-not-real', clientVersion: '0.2.25' }, ok, async (root) => {
    await writeFile(path.join(root, 'a.png'), pngBytes)
    return ['--image', path.join(root, 'a.png')]
  })
  assert.equal(edited.code, 0, edited.stderr)
  assert.equal(edited.requests[0].url, '/v1/images/edits')
  assert.equal(edited.requests[0].userAgent, 'xingmang-image-skill/0.2.25')

  const banana = await runGenerate({ apiKey: 'sk-test-not-real', clientVersion: '0.2.25' }, geminiOk, ['--model', 'nano-banana-2'])
  assert.equal(banana.code, 0, banana.stderr)
  assert.match(banana.requests[0].url, /^\/v1beta\/models\/nano-banana-2:generateContent/)
  assert.equal(banana.requests[0].userAgent, 'xingmang-image-skill/0.2.25')

  for (const clientVersion of [undefined, 'latest', '0.2.25\r\nx-injected: yes']) {
    const unknown = await runGenerate({ apiKey: 'sk-test-not-real', clientVersion }, ok, [])
    assert.equal(unknown.code, 0, unknown.stderr)
    assert.equal(unknown.requests[0].userAgent, 'xingmang-image-skill/unknown', String(clientVersion))
  }
})

test('the app version goes to the image service only, never to the host behind an image link', async () => {
  const picture = rampPng(16, 16)
  const config = { apiKey: 'sk-test-not-real', baseUrl: 'https://xm.solov.cc', clientVersion: '0.2.25' }
  await withServer(config, relayWithLink({ status: 200, raw: picture }), async ({ call, requests }) => {
    const drawn = await call('tools/call', { name: 'generate_image', arguments: { prompt: 'a cat' } })
    assert.equal(drawn.result.isError, undefined, JSON.stringify(drawn.result))
    assert.equal(requests[0].userAgent, 'xingmang-image-mcp/0.2.25')
    assert.equal(requests[1].originalUrl, linkedImage)
    assert.doesNotMatch(String(requests[1].userAgent), /xingmang|0\.2\.25/)
  }, { mockFetch: true })
  const fetched = await runGenerate(config, relayWithLink({ status: 200, raw: picture }), [])
  assert.equal(fetched.code, 0, fetched.stderr)
  assert.equal(fetched.requests[0].userAgent, 'xingmang-image-skill/0.2.25')
  assert.equal(fetched.requests[1].url, '/out/a.png')
  assert.doesNotMatch(String(fetched.requests[1].userAgent), /xingmang|0\.2\.25/)
})

test('both scripts and the app agree on what a version looks like, and each script names itself', async () => {
  const { clientVersionOf } = await import(pathToFileURL(generatePath).href)
  assert.equal(clientVersionOf({ clientVersion: '0.2.25' }), '0.2.25')
  assert.equal(clientVersionOf({ clientVersion: '12.0.3-rc.1' }), '12.0.3-rc.1')
  for (const clientVersion of notVersions) assert.equal(clientVersionOf({ clientVersion }), 'unknown', String(clientVersion))
  assert.equal(clientVersionOf(null), 'unknown')

  const generate = (await readFile(generatePath, 'utf8')).replace(/^export function /gm, 'function ')
  const server = await readFile(serverPath, 'utf8')
  assert.equal(functionSource(generate, 'clientVersionOf'), functionSource(server, 'clientVersionOf'))
  // The app writes the value and both scripts read it: one rule in three places, or a version the app wrote is
  // dropped by a script.
  const app = await readFile(path.resolve(__dirname, '..', 'electron', 'xingmang-ai-skill.ts'), 'utf8')
  for (const source of [generate, server, app]) assert.ok(source.includes(versionPatternLine))
  assert.ok(server.includes("const USER_AGENT_PRODUCT = 'xingmang-image-mcp'"))
  assert.ok(generate.includes("const USER_AGENT_PRODUCT = 'xingmang-image-skill'"))
})

test('nothing but a plain version ever reaches the request header with random inputs', async () => {
  const fc = require('fast-check')
  const { clientVersionOf } = await import(pathToFileURL(generatePath).href)
  // Whatever config.json holds, the header value is the word unknown or digits, dots, letters and one hyphen:
  // no space, no line break, no slash, nothing that could add a header or name an account.
  const anything = fc.oneof(
    fc.anything(),
    fc.string(),
    fc.stringMatching(/^[0-9.\-a-z\r\n :/]{0,24}$/),
    fc.tuple(fc.nat(99999), fc.nat(99999), fc.nat(999999), fc.string({ maxLength: 40 })).map(([major, minor, patch, tail]) => `${major}.${minor}.${patch}${tail}`),
  )
  fc.assert(fc.property(anything, (clientVersion) => {
    const version = clientVersionOf({ clientVersion })
    return version === 'unknown' || (version === clientVersion && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?$/.test(version) && version.length <= 48)
  }), { numRuns: 2000 })
})

test('bundled image skill tells the AI to leave its own files alone, prices in dollars and how to describe an edit', async () => {
  const skillRoot = path.resolve(scriptsRoot, '..')
  const skill = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8')
  const references = await readFile(path.join(skillRoot, 'references.md'), 'utf8')
  // The AI is the reader. Told it may edit the skill, it edits a script to get past an error, and a folder that
  // was changed is never refreshed again.
  assert.doesNotMatch(skill, /你可以改这个技能/)
  assert.match(skill, /不要修改本技能目录里的文件。/)
  assert.match(skill.slice(skill.indexOf('无论哪种失败，都不要')), /修改本技能目录里的脚本或说明/)
  // The app shows the balance and the usage records in dollars; the same number under another sign reads as
  // another price.
  for (const [file, text] of [['SKILL.md', skill], ['references.md', references]]) {
    assert.doesNotMatch(text, /[¥￥]|人民币|\d\s*元/, file)
    assert.match(text, /1K、2K \$0\.2，4K \$0\.3/, file)
    assert.match(text, /价格单位是美元（\$）/, file)
  }
  const edit = skill.slice(skill.indexOf('### 改图怎么写描述'), skill.indexOf('## 第一步：用画图工具'))
  for (const rule of ['只写要改的地方，并写明其余保持不变', '不要把原图从头描述一遍', '「第一张」「第二张」', '不填 `size`、`aspect`']) {
    assert.ok(edit.includes(rule), rule)
  }
  // Defaults, not questions about what the customer never mentioned.
  assert.match(skill, /不要追问尺寸、比例、画质、风格这类用户没有提到的选项/)
  // The names without a suffix are refused for the Codex key: the reference no longer lists them as an ordinary choice.
  assert.match(references, /`gpt-image-2\.6`、`gpt-image-2\.5`（不带后缀）.*一般不要点名/)
})
