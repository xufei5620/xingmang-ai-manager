'use strict'

// Electron main-process bootstrap for `npm run verify:app` (e2e/verify-app.mjs).
// Electron loads this file as its entry; it replaces every network transport the
// main process can reach before the real application entry is required, then
// hands over to dist-electron/platform/entry.js exactly as a customer start does.
//
// Two account sites are faked (星芒账号 on new-api, 历史账号 on sub2api), both
// lines of each. Everything else is refused: AGENTS.md section 1 forbids
// automated runs from sending real requests to production, and a screenshot that
// depends on whatever npm or an update feed answered today is not evidence
// anyone can reproduce. The answers below are only what the screens need to
// render; a route the fixture does not know is recorded as unrouted and listed in
// the report rather than silently answered.
//
// The half that decides answers (answerAccountRequest) is pure and exported so
// scripts/verify-app.test.cjs can pin it without starting Electron.

const accountOrigins = Object.freeze({
  xm: Object.freeze(['https://xm.solov.cc', 'https://xm-direct.solov.cc']),
  api: Object.freeze(['https://api.solov.cc', 'https://api-direct.solov.cc']),
})

const loginPassword = 'verify-app-password-123'
const loginAccount = 'verify@example.test'
// new-api counts money in quota units; 星芒 runs 500000 units to the dollar.
const quotaPerUnit = 500000

function siteOf(origin) {
  if (accountOrigins.xm.includes(origin)) return 'xm'
  if (accountOrigins.api.includes(origin)) return 'api'
  return null
}

function createFixtureState({ balance, groups }) {
  return { balance, groups, keys: { xm: [], api: [] } }
}

function xmUser(state) {
  // The display name is shown verbatim on the account page; keep it free of any
  // platform word so a screen scan never mistakes the fixture for a UI leak.
  return { id: 7, username: loginAccount, email: loginAccount, display_name: '体验用户', group: 'default', role: 1, status: 1,
    quota: Math.round(state.balance * quotaPerUnit), used_quota: 0, request_count: 0,
    aff_code: 'VERIFY', aff_count: 0, aff_quota: 0, aff_history_quota: 0 }
}

function apiUser(state) {
  return { id: 7, username: loginAccount, email: loginAccount, balance: state.balance, status: 'active', role: 'user' }
}

// One model of each kind, so every mode of the composer (text, image, video) has something to pick in a
// screenshot run. Listing a model does not make the fixture generate with it: see generationRoute below.
const models = Object.freeze(['claude-sonnet-5-5', 'claude-sonnet-5', 'claude-haiku-5', 'gpt-6-astra', 'grok-5', 'gpt-image-2', 'grok-imagine-video-1.5'])

function answerXm(state, { method, route, body }) {
  const ok = (data, cookie) => ({ status: 200, payload: { success: true, message: '', data }, cookie })
  const page = (items) => ok({ items, total: items.length, page: 1, page_size: 20 })
  const auth = () => ({ access_token: 'verify-app-xm-access', access_expires_at: null, user: xmUser(state) })
  if (route === '/api/status') {
    return ok({ system_name: 'Verify', version: 'verify-app', setup: true, quota_per_unit: quotaPerUnit, quota_display_type: 'USD',
      usd_exchange_rate: 1, register_enabled: true, password_register_enabled: true, email_verification: false, turnstile_check: false })
  }
  // An empty notice keeps the announcement dialog from covering every screenshot.
  if (route === '/api/notice') return ok('')
  if (route === '/api/user-agreement' || route === '/api/privacy-policy') return ok('沙箱验证用的协议正文。')
  // The server has not published its line-status file yet (route-status-file.ts),
  // so production answers 404 here today; answer the same.
  if (route === '/xm-route-status.json') return { status: 404, payload: { success: false, message: 'Not Found', data: null } }
  if (route === '/api/user/login' && method === 'POST') {
    return body.password === loginPassword
      ? ok(auth(), 'refresh_token=verify-app; HttpOnly; Path=/')
      : { status: 401, payload: { success: false, message: '用户名或密码错误', data: null } }
  }
  if (route === '/api/user/auth/refresh') return ok(auth(), 'refresh_token=verify-app-renewed; HttpOnly; Path=/')
  if (route === '/api/user/auth/logout') return ok(null)
  if (route === '/api/user/self') return ok(xmUser(state))
  if (route === '/api/user/self/groups') return ok(Object.fromEntries(state.groups.map((group) => [group, { desc: group, ratio: 1 }])))
  if (route === '/api/user/models') return ok(models)
  if (route === '/api/user/sessions') return ok([])
  if (route === '/api/log/self') return page([])
  if (route === '/api/log/self/stat') return ok({ quota: 0, rpm: 0, tpm: 0 })
  if (route === '/api/data/self') return ok([])
  if (route === '/api/task/self') return page([])
  if (route === '/api/user/topup/self') return page([])
  if (route === '/api/user/topup/info') {
    return ok({ enable_online_topup: true, pay_methods: [{ name: '支付宝', type: 'alipay', min_topup: 1 }, { name: '微信', type: 'wxpay', min_topup: 1 }],
      amount_options: [10, 50, 100, 200], discount: {}, min_topup: 1, payment_compliance_confirmed: true })
  }
  if (route === '/api/subscription/plans') return ok([])
  if (route === '/api/subscription/self') return ok({ subscriptions: [], billing_preference: 'wallet_first' })
  if (route === '/api/token/' && method === 'GET') return page(state.keys.xm)
  if (route === '/api/token/' && method === 'POST') {
    state.keys.xm.push({ ...body, id: state.keys.xm.length + 1, user_id: 7, status: 1, used_quota: 0, created_time: 1_763_000_000,
      accessed_time: 0, key: 'sk-****' })
    return ok(null)
  }
  const reveal = /^\/api\/token\/(\d+)\/key$/.exec(route)
  if (reveal && method === 'POST') return ok({ key: `sk-verify-app-xm-${reveal[1]}-00000000000000000000` })
  if (route === '/v1/models') return { status: 200, payload: { object: 'list', data: models.map((id) => ({ id, object: 'model' })) } }
  return null
}

function answerApi(state, { method, route, body }) {
  const ok = (data) => ({ status: 200, payload: { code: 0, message: 'success', data } })
  const auth = () => ({ access_token: 'verify-app-api-access', refresh_token: 'verify-app-api-refresh', expires_in: 3600,
    token_type: 'Bearer', user: apiUser(state) })
  if (route === '/api/v1/settings/public') return ok({ site_name: 'Verify', turnstile_enabled: false })
  if (route === '/api/v1/auth/login' && method === 'POST') {
    return body.password === loginPassword ? ok(auth()) : { status: 401, payload: { code: 401, message: 'Invalid email or password', data: null } }
  }
  if (route === '/api/v1/auth/refresh') return ok(auth())
  if (route === '/api/v1/auth/me' || route === '/api/v1/user/profile') return ok(apiUser(state))
  if (route === '/api/v1/groups/available') {
    return ok(state.groups.map((name, index) => ({ id: index + 1, name, platform: 'openai', status: 'active', rate_multiplier: 1 })))
  }
  if (route === '/api/v1/announcements') return ok([])
  if (route === '/api/v1/subscriptions' || route === '/api/v1/subscriptions/active') return ok([])
  if (route === '/api/v1/payment/orders') return ok({ items: [], total: 0 })
  if (route === '/api/v1/keys' && method === 'GET') return ok({ items: state.keys.api, total: state.keys.api.length })
  if (route === '/api/v1/keys' && method === 'POST') {
    const key = { ...body, id: state.keys.api.length + 1, user_id: 7, status: 'active', quota: 0, quota_used: 0,
      key: `sk-verify-app-api-${state.keys.api.length + 1}`, created_at: '2026-11-01T00:00:00Z', expires_at: null, last_used_at: null }
    state.keys.api.push(key)
    return ok(key)
  }
  const reveal = /^\/api\/v1\/keys\/(\d+)$/.exec(route)
  if (reveal && method === 'GET') {
    const key = state.keys.api.find((entry) => entry.id === Number(reveal[1]))
    return key ? ok(key) : { status: 404, payload: { code: 404, message: 'not found', data: null } }
  }
  if (route === '/v1/models') return { status: 200, payload: { object: 'list', data: models.map((id) => ({ id, object: 'model' })) } }
  return null
}

// Never answers a generation route: a fixture that pretended to generate would
// hide the real failure path, and nothing in a screenshot run should ask for one.
const generationRoute = /images\/generations|chat\/completions|\/responses|\/messages|\/videos/

function answerAccountRequest(state, { origin, method = 'GET', route, body = {} }) {
  const site = siteOf(origin)
  if (!site || generationRoute.test(route)) return null
  return site === 'xm' ? answerXm(state, { method, route, body }) : answerApi(state, { method, route, body })
}

// Only verify-app-1.0.mjs --tools asks for this: the released command line tools
// run for real there, and what they get back has to be a model's stream. The run
// says so itself (config.chatAnswer); without it a generation request stays withheld.
function buildChatAnswer(route, text) {
  const sse = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const pieces = text.match(/.{1,6}/gsu) ?? ['']
  if (route === '/v1/messages') {
    return [
      sse('message_start', { message: { id: 'msg_verify', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [], stop_reason: null,
        stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
      sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      ...pieces.map((piece) => sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: piece } })),
      sse('content_block_stop', { index: 0 }),
      sse('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }),
      sse('message_stop', {}),
    ]
  }
  if (route !== '/v1/responses') return null
  const message = { id: 'msg_verify', type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
  return [
    sse('response.created', { response: { id: 'resp_verify' } }),
    sse('response.output_item.added', { output_index: 0, item: { ...message, content: [] } }),
    ...pieces.map((delta) => sse('response.output_text.delta', { item_id: message.id, output_index: 0, content_index: 0, delta })),
    sse('response.output_item.done', { output_index: 0, item: message }),
    sse('response.completed', { response: { id: 'resp_verify', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } }),
  ]
}

// What the released tools are downloaded from. Only a run that installs them for
// real asks for this (config.toolDownloads); the account sites stay faked.
const toolDownloadHosts = Object.freeze(['registry.npmjs.org', 'registry.npmmirror.com', 'cdn.npmmirror.com', 'nodejs.org', 'downloads.claude.ai'])

function isToolDownload(raw) {
  const url = new URL(raw)
  return url.protocol === 'https:' && toolDownloadHosts.includes(url.hostname)
}

// A plain 256x256 PNG. config.imageAnswer asks for it; without that an image request stays withheld.
const generatedImage = 'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAACAElEQVR42u3TQQ0AAAjEsJOIMCQihjcaaFIFS5bqgbciAQYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABMIAKGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAbAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAGUAEDgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwAFwLIe4ZydfdN8kAAAAASUVORK5CYII='

function buildImageAnswer(route) {
  if (route !== '/v1/images/generations' && route !== '/v1/images/edits') return null
  return { status: 200, payload: { created: 1_763_000_000, data: [{ b64_json: generatedImage }] } }
}

function boot(config) {
  const electron = require('electron')
  const { app, net, safeStorage, session, shell } = electron
  const crypto = require('node:crypto')
  const os = require('node:os')
  const path = require('node:path')
  const { managedCliKeyProfiles, sub2ApiManagedCliKeyProfiles } = require(config.catalog)
  const groups = [...new Set([...Object.values(managedCliKeyProfiles), ...Object.values(sub2ApiManagedCliKeyProfiles)].map((entry) => entry.group))]
  const state = createFixtureState({ balance: config.balance, groups })
  const calls = []
  const dialogs = []
  const openedExternally = []
  const refused = 'Network unavailable in the verify:app fixture'

  if (path.resolve(os.homedir()) !== path.resolve(config.userHome)) throw new Error('verify:app fixture home isolation failed')
  if (typeof app.setAppPath === 'function') app.setAppPath(config.projectRoot)
  else app.getAppPath = () => config.projectRoot
  // Started from a script, Electron reports its own version (45.x). A customer
  // sees the client's version in the status bar and the version card, and a
  // screenshot meant to stand in for their screen should say the same.
  const clientVersion = require(path.join(config.projectRoot, 'package.json')).version
  app.getVersion = () => clientVersion
  app.setPath('userData', config.userData)
  app.setPath('home', config.userHome)

  // A container has no keyring, and a CI macOS runner would answer with a
  // keychain prompt. The account vault only needs a stable cipher for one run.
  const cipherKey = Buffer.alloc(32, 41)
  safeStorage.isEncryptionAvailable = () => true
  safeStorage.getSelectedStorageBackend = () => 'verify-app-aes'
  safeStorage.encryptString = (plaintext) => {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', cipherKey, iv)
    const bytes = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), bytes])
  }
  safeStorage.decryptString = (encrypted) => {
    const decipher = crypto.createDecipheriv('aes-256-gcm', cipherKey, encrypted.subarray(0, 12))
    decipher.setAuthTag(encrypted.subarray(12, 28))
    return Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString('utf8')
  }

  function parseBody(body) {
    if (typeof body !== 'string' || body === '') return {}
    try { return JSON.parse(body) } catch { return {} }
  }

  async function fixtureFetch(input, init = {}) {
    const raw = typeof input === 'string' ? input : input.url ?? String(input)
    const url = new URL(raw)
    const method = String(init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase()
    const record = { origin: url.origin, route: url.pathname, method, outcome: 'refused' }
    calls.push(record)
    if (config.offline) throw new Error('net::ERR_INTERNET_DISCONNECTED')
    if (config.toolDownloads && isToolDownload(raw)) {
      record.outcome = 'downloaded'
      return downloadFetch(input, init)
    }
    if (!siteOf(url.origin)) throw new Error(refused)
    const image = config.imageAnswer && method === 'POST' ? buildImageAnswer(url.pathname) : null
    if (image) {
      record.outcome = 'served'
      await new Promise((resolve) => setTimeout(resolve, config.imageDelayMs ?? 500))
      const response = Response.json(image.payload, { status: image.status })
      Object.defineProperty(response, 'url', { value: raw })
      return response
    }
    if (config.chatError && method === 'POST' && generationRoute.test(url.pathname)) {
      record.outcome = 'served'
      const { status, message } = config.chatError
      const response = Response.json({ error: { message, type: 'new_api_error' } }, { status })
      Object.defineProperty(response, 'url', { value: raw })
      return response
    }
    const chat = config.chatAnswer && method === 'POST' ? buildChatAnswer(url.pathname, config.chatAnswer) : null
    if (chat) {
      record.outcome = 'served'
      const encoder = new TextEncoder()
      const body = new ReadableStream({
        // Slow enough that a screenshot can catch the answer half written.
        async start(controller) {
          try {
            for (const frame of chat) {
              await new Promise((resolve) => setTimeout(resolve, config.chatFrameDelayMs ?? 20))
              if (init.signal?.aborted) throw init.signal.reason
              controller.enqueue(encoder.encode(frame))
            }
            controller.close()
          } catch (error) { controller.error(error) }
        },
      })
      const response = new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      Object.defineProperty(response, 'url', { value: raw })
      return response
    }
    const answer = answerAccountRequest(state, { origin: url.origin, method, route: url.pathname, body: parseBody(init.body) })
    // A generation request (a connection test after a restore, a chat) is
    // withheld on purpose; only an account route the fixture lacks is a gap.
    record.outcome = answer ? 'served' : generationRoute.test(url.pathname) ? 'withheld' : 'unrouted'
    const reply = answer ?? { status: 404, payload: { success: false, message: `verify:app fixture has no route for ${url.pathname}`, data: null } }
    const response = Response.json(reply.payload, { status: reply.status, ...(reply.cookie ? { headers: { 'set-cookie': reply.cookie } } : {}) })
    Object.defineProperty(response, 'url', { value: raw })
    return response
  }

  // net.fetch goes through the default session, whose fetch is replaced below,
  // so the real one is kept here for the downloads that are let through.
  let sessionFetch = null
  const cutOff = new Set()
  async function downloadFetch(input, init) {
    const response = await sessionFetch(input, init)
    if (!response.body) return response
    const reader = response.body.getReader()
    let cut
    const body = new ReadableStream({
      start(controller) {
        cut = () => {
          controller.error(new Error('net::ERR_INTERNET_DISCONNECTED'))
          reader.cancel().catch(() => undefined)
        }
        cutOff.add(cut)
      },
      async pull(controller) {
        const { done, value } = await reader.read()
        if (!cutOff.has(cut)) return
        if (!done) return controller.enqueue(value)
        cutOff.delete(cut)
        controller.close()
      },
      cancel(reason) {
        cutOff.delete(cut)
        return reader.cancel(reason)
      },
    })
    const answer = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
    Object.defineProperty(answer, 'url', { value: response.url })
    return answer
  }
  net.fetch = fixtureFetch
  globalThis.fetch = fixtureFetch

  // Requests that need the redirect itself go through net.request (#1064).
  // Account-site ones get the same answers; Set-Cookie arrives as an array, the
  // way Electron hands it over.
  const { EventEmitter } = require('node:events')
  const { PassThrough } = require('node:stream')
  const realRequest = net.request.bind(net)
  net.request = (options) => {
    const target = typeof options === 'string' ? options : options.url
    if (config.toolDownloads && !config.offline && isToolDownload(target)) {
      calls.push({ origin: new URL(target).origin, route: new URL(target).pathname, method: 'GET', outcome: 'downloaded' })
      return realRequest(options)
    }
    if (!siteOf(new URL(target).origin)) {
      calls.push({ origin: new URL(target).origin, route: new URL(target).pathname, method: 'GET', outcome: 'refused' })
      throw new Error(refused)
    }
    const request = new EventEmitter()
    const headers = new Headers()
    const chunks = []
    let aborted = false
    request.setHeader = (name, value) => { headers.set(name, value) }
    request.write = (chunk) => { chunks.push(Buffer.from(chunk)) }
    request.abort = () => { aborted = true }
    request.end = () => {
      const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined
      fixtureFetch(target, { method: (typeof options === 'object' && options.method) || 'GET', headers, body }).then(async (response) => {
        const bytes = Buffer.from(await response.arrayBuffer())
        if (aborted) return
        const head = {}
        for (const [name, value] of response.headers) head[name] = name === 'set-cookie' ? response.headers.getSetCookie() : value
        const message = Object.assign(new PassThrough(), { statusCode: response.status, statusMessage: response.statusText, headers: head })
        request.emit('response', message)
        message.end(bytes)
      }, (error) => { if (!aborted) request.emit('error', error) })
    }
    return request
  }
  for (const protocol of ['node:http', 'node:https']) {
    const transport = require(protocol)
    transport.request = () => { throw new Error(refused) }
    transport.get = () => { throw new Error(refused) }
  }
  // A link the customer would open in their browser is recorded instead, so the
  // report can say where a button leads without a browser popping up.
  shell.openExternal = async (url) => { openedExternally.push(String(url)); return true }

  // Linux refuses to start as root (linux-launch-guard.ts), and a cloud
  // container runs everything as root. Only this fixture may pretend otherwise.
  // Put back once the app is up: files this run writes really are root's, and
  // the checks on who owns them compare against the same call.
  if (process.platform === 'linux' && typeof process.geteuid === 'function' && process.geteuid() === 0) {
    const geteuid = process.geteuid
    process.geteuid = () => 1000
    app.once('browser-window-created', () => { process.geteuid = geteuid })
  }

  // A native folder dialog cannot be answered from outside the app.
  if (config.chooseFolder) {
    electron.dialog.showOpenDialog = async (...args) => {
      const picksFile = config.chooseFile && args.at(-1)?.properties?.includes('openFile')
      return { canceled: false, filePaths: [picksFile ? config.chooseFile : config.chooseFolder] }
    }
  }
  // 系统的提问框也没法从外面点。config.press 写着要按哪几个字的按钮，没写到的按「取消」那个。
  if (config.press) {
    electron.dialog.showMessageBox = async (...args) => {
      const box = args.at(-1)
      const pressed = box.buttons.findIndex((label) => config.press.includes(label))
      dialogs.push([box.message, box.detail, `[${box.buttons.join('][')}]`].filter(Boolean).join(' '))
      return { response: pressed === -1 ? box.cancelId ?? 0 : pressed, checkboxChecked: false }
    }
  }
  if (config.saveFile) electron.dialog.showSaveDialog = async () => ({ canceled: false, filePath: config.saveFile })

  function guardSession(target) {
    if (target === session.defaultSession) sessionFetch ??= target.fetch.bind(target)
    // npm runs outside this process, so it is cut off through the proxy the
    // application hands it: the system proxy, as the application reads it.
    if (config.downloadProxy) target.resolveProxy = async (url) => isToolDownload(url) ? `PROXY ${config.downloadProxy}` : 'DIRECT'
    // Some writes (managed key sync) use Session.fetch, which does not go through
    // net.request. Account sites get the fixture, everything else is refused.
    target.fetch = (input, init) => fixtureFetch(input, init)
    target.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
      if (config.toolDownloads && !config.offline && isToolDownload(details.url)) return callback({})
      calls.push({ origin: new URL(details.url).origin, route: new URL(details.url).pathname, method: details.method, outcome: 'refused' })
      callback({ cancel: true })
    })
  }
  app.on('session-created', guardSession)
  app.whenReady().then(() => guardSession(session.defaultSession))

  globalThis.__verifyApp = {
    // Switches a run flips while the app is open: offline, chooseFile, imageDelayMs.
    set: (changes) => {
      Object.assign(config, changes)
      if (!config.offline) return
      const downloads = [...cutOff]
      cutOff.clear()
      for (const cut of downloads) cut()
    },
    dialogs: () => [...dialogs],
    calls: () => calls.map((call) => ({ ...call })),
    openedExternally: () => [...openedExternally],
    keyGroups: () => ({ xm: state.keys.xm.map((key) => key.group), api: state.keys.api.length }),
  }
  // 两套包各认一种账号（yoyo 2026-12-04）：历史站那套是包里的 package.json 多一项 xingmangPackageSite: 'api'，
  // 主进程开机 require('../package.json') 读它。这里先替那次 require 放好一份带标记的，其余照原样。
  if (config.packageSite === 'api') {
    const Module = require('node:module')
    const manifestPath = path.join(config.projectRoot, 'package.json')
    const manifest = new Module(manifestPath, null)
    manifest.filename = manifestPath
    manifest.loaded = true
    manifest.exports = { ...require(manifestPath), xingmangPackageSite: 'api' }
    require.cache[manifestPath] = manifest
  }
  // 开发版 Electron 会把作品存进程序目录的 output，程序在 app.asar 里就存不了；照装好的那样存「文档」。
  if (config.packagedOutput) {
    const location = require(path.join(config.projectRoot, 'dist-electron', 'ai-output-location.js'))
    const resolveAiOutputRoot = location.resolveAiOutputRoot
    location.resolveAiOutputRoot = (options) => resolveAiOutputRoot({ ...options, isPackaged: true })
  }
  require(config.entry)
}

// Playwright starts Electron through its own loader, so `require.main` is not
// this module even when Electron was pointed at it. What tells the two uses
// apart is the runtime: Node (the unit tests) only reads the exports below.
if (process.versions.electron && process.type === 'browser') {
  const raw = process.env.XINGMANG_VERIFY_APP_CONFIG
  if (!raw) throw new Error('verify:app fixture started without XINGMANG_VERIFY_APP_CONFIG; run it through npm run verify:app')
  boot(JSON.parse(raw))
}

module.exports = { accountOrigins, answerAccountRequest, buildChatAnswer, buildImageAnswer, isToolDownload, createFixtureState, loginAccount, loginPassword, quotaPerUnit, siteOf }
