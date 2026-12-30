// 会扣费的请求只发一次（#2562 的 A4-1，electron/fresh-connection-fetch.ts）。
//
// Chromium 重用旧连接时，服务器收完整个 POST、还没回应就断开，它会自己再发一次。这件事发生在网络进程里，
// 主进程看不见，假 fetch 也测不出来，所以这里起真的 Electron，对着本机的假服务器数它到底收到几次。
// 只连本机。第一项先不用新做法发一次，要求真的收到两次：哪天 Chromium 改了，这里会红，提醒来重看。
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const electron = require(path.join(repo, 'node_modules/electron'))
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-fresh-connection-')))
const totalBudgetMs = 90_000

// 它引用的同目录模块跟着一起转。手写一张名单的话，那边多引用一个，这里要到 CI 真开 Electron 才报找不到。
function transpile(name) {
  const target = path.join(root, `${name}.js`)
  if (fs.existsSync(target)) return
  const source = fs.readFileSync(path.join(repo, 'electron', `${name}.ts`), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  fs.writeFileSync(target, outputText)
  for (const [, dependency] of outputText.matchAll(/require\("\.\/([\w-]+)"\)/g)) transpile(dependency)
}

function createCertificate() {
  fs.writeFileSync(path.join(root, 'cert.cnf'), ['[req]', 'distinguished_name = dn', 'prompt = no', '[dn]', 'CN = localhost', ''].join('\n'))
  execFileSync('openssl', ['req', '-x509', '-new', '-nodes', '-newkey', 'rsa:2048', '-sha256', '-days', '2',
    '-keyout', 'key.pem', '-out', 'cert.pem', '-config', 'cert.cnf'], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000 })
}

const mainScript = String.raw`
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const http2 = require('node:http2')
const path = require('node:path')
const tcp = require('node:net')
const { app, net, session } = require('electron')
const { createChromiumSessionFetch } = require('./chromium-session-fetch.js')
const { createDirectFirstFetch } = require('./direct-first-fetch.js')

app.commandLine.appendSwitch('disable-quic')
if (process.env.XM_SMOKE_HTTP2 === 'off') app.commandLine.appendSwitch('disable-http2')
// 只对着本机那张一次性证书用，星芒自己从来不关证书检查。
app.commandLine.appendSwitch('ignore-certificate-errors')
app.disableHardwareAcceleration()

const received = []
let streamGate = null
function handle(request, response) {
  let size = 0
  request.on('data', (chunk) => { size += chunk.length })
  request.on('end', () => {
    received.push(request.method + ' ' + request.url + ' ' + size)
    if (request.url === '/drop') return void (request.stream ? request.stream.session.destroy() : request.socket.destroy())
    if (request.url === '/moved') { response.writeHead(302, { location: '/models' }); return void response.end() }
    if (request.url === '/stream') {
      // 不写类型的话，Chromium 会攒够字节猜类型才交出来。
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('first ')
      streamGate = () => response.end('last')
      return
    }
    response.end('ok')
  })
  request.on('error', () => undefined)
}
function count(url) { return received.filter((entry) => entry.split(' ')[1] === url).length }
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

let partitions = 0
let lanes = 0
const chromiumSessionFetch = createChromiumSessionFetch({
  request: (options) => net.request(options),
  fromPartition: (partition) => { lanes += 1; return session.fromPartition(partition) },
})
function freshSession() { return session.fromPartition('caller-' + partitions++) }
async function check(name, run) {
  received.length = 0
  await run()
  console.log('ok - ' + name)
}

async function main() {
  const plain = 'http://127.0.0.1:' + await listen(http.createServer(handle))
  const secure = 'https://127.0.0.1:' + await listen(http2.createSecureServer({ key: fs.readFileSync(path.join(__dirname, 'key.pem')), cert: fs.readFileSync(path.join(__dirname, 'cert.pem')) }, handle))
  const post = (body) => ({ method: 'POST', body, redirect: 'manual' })
  const warmUp = async (call, origin) => { await (await call(origin + '/models')).text() }

  await check('Chromium by itself does send such a POST twice', async () => {
    const target = freshSession()
    await warmUp((url) => target.fetch(url), plain)
    await assert.rejects(target.fetch(plain + '/drop', { method: 'POST', body: 'paid' }))
    assert.equal(count('/drop'), 2)
  })

  for (const [name, origin] of [['HTTP/1.1', plain], ['HTTP/2', secure]]) {
    await check(name + ': a POST the server read and then dropped arrives once', async () => {
      const call = chromiumSessionFetch(freshSession())
      for (const redirect of ['manual', 'error', 'follow']) {
        received.length = 0
        await warmUp(call, origin)
        await (await call(origin + '/chat', { ...post('paid'), redirect })).text()
        let refusal
        await assert.rejects(call(origin + '/drop', { ...post('paid'), redirect }), (error) => { refusal = error; return true })
        // 一次都没送到时要知道是谁断的，所以把当时的报错一起写出来。
        assert.deepEqual([count('/chat'), count('/drop')], [1, 1], redirect + '; the caller saw: ' + String(refusal) + ' ' + String(refusal?.cause ?? ''))
      }
    })

    await check(name + ': two at once arrive once each, and an answer still streaming is not cut', async () => {
      const call = chromiumSessionFetch(freshSession())
      await warmUp(call, origin)
      const streaming = await call(origin + '/stream', post('long answer'))
      const reader = streaming.body.getReader()
      assert.equal(Buffer.from((await reader.read()).value).toString(), 'first ')
      const settled = await Promise.allSettled([call(origin + '/drop', post('one')), call(origin + '/drop', post('two2'))])
      assert.deepEqual(settled.map(({ status }) => status), ['rejected', 'rejected'])
      assert.deepEqual(received.filter((entry) => entry.includes('/drop')).sort(), ['POST /drop 3', 'POST /drop 4'])
      streamGate()
      assert.equal(Buffer.from((await reader.read()).value).toString(), 'last')
      assert.equal((await reader.read()).done, true)
      assert.equal(count('/stream'), 1)
    })
  }

  await check('a redirect is handed back and never followed with the body', async () => {
    const call = chromiumSessionFetch(freshSession())
    const response = await call(plain + '/moved', post('paid'))
    assert.deepEqual([response.status, response.headers.get('location')], [302, plain + '/models'])
    assert.equal(count('/models'), 0)
  })

  await check('sessions are reused after success, failure, a redirect and a stop', async () => {
    const call = chromiumSessionFetch(freshSession())
    const before = lanes
    for (let round = 0; round < 5; round += 1) {
      await (await call(plain + '/chat', post('paid'))).text()
      await assert.rejects(call(plain + '/drop', post('paid')))
      await call(plain + '/moved', post('paid'))
      const controller = new AbortController()
      const response = await call(plain + '/stream', { ...post('paid'), signal: controller.signal })
      controller.abort()
      await assert.rejects(response.text())
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(lanes - before <= 2, 'opened ' + (lanes - before) + ' sessions for requests made one after another')
  })

  await check('a POST leaves through the same proxy as the caller, and follows when that changes', async () => {
    let proxied = 0
    const proxy = http.createServer((request, response) => {
      proxied += 1
      const forwarded = http.request(request.url, { method: request.method, headers: request.headers }, (answer) => {
        response.writeHead(answer.statusCode, answer.headers)
        answer.pipe(response)
      })
      forwarded.on('error', () => request.socket.destroy())
      request.pipe(forwarded)
    })
    const proxyPort = await listen(proxy)
    const target = freshSession()
    const call = chromiumSessionFetch(target)
    // setProxy 答应得比真正生效早：机器忙的时候，紧跟着的第一件事还照旧设置办，发请求、问代理都一样（本机约一成）。
    // 关一次这个会话的连接，后面的才都照新设置办。扣费请求自己那条连接换了代理以后本来就关一次再发。
    async function useProxy(config) {
      await target.setProxy(config)
      await target.closeAllConnections()
    }
    await useProxy({ proxyRules: '127.0.0.1:' + proxyPort + ',direct://', proxyBypassRules: '<-loopback>' })
    assert.equal(await target.resolveProxy(plain), 'PROXY 127.0.0.1:' + proxyPort + ';DIRECT')
    await warmUp(call, plain)
    assert.equal(proxied, 1)
    await (await call(plain + '/chat', post('paid'))).text()
    assert.equal(proxied, 2)
    await assert.rejects(call(plain + '/drop', post('paid')))
    assert.deepEqual([proxied, count('/drop')], [3, 1])
    await useProxy({ mode: 'direct' })
    await (await call(plain + '/chat', post('paid'))).text()
    assert.equal(proxied, 3)
    await useProxy({ proxyRules: '127.0.0.1:' + proxyPort, proxyBypassRules: '<-loopback>' })
    await (await call(plain + '/chat', post('paid'))).text()
    assert.equal(proxied, 4)
  })

  // 只许经代理上网的公司网络：.invalid 这个名字哪儿都解析不出来，只有代理知道它在哪。首页对话先直接连
  // （direct-first-fetch.ts），这时改走跟随系统代理的那条路；代理没了再改回来。
  await check('a chat message on a network that only lets the proxy out arrives once, and keeps working when the proxy goes', async () => {
    const seen = []
    const proxy = http.createServer((request, response) => {
      seen.push(request.method + ' ' + request.url + ' ' + request.headers.authorization)
      const target = new URL(request.url)
      const forwarded = http.request(plain + target.pathname, { method: request.method, headers: request.headers }, (answer) => {
        response.writeHead(answer.statusCode, answer.headers)
        answer.pipe(response)
      })
      forwarded.on('error', () => request.socket.destroy())
      request.pipe(forwarded)
    })
    const proxyPort = await listen(proxy)
    const target = freshSession()
    await target.setProxy({ proxyRules: '127.0.0.1:' + proxyPort, proxyBypassRules: '<-loopback>' })
    await target.closeAllConnections()
    const message = (extra) => ({ method: 'POST', body: Buffer.from('paid'), redirect: 'error', headers: new Headers({ authorization: 'Bearer test', 'content-type': 'application/json' }), ...extra })
    const outside = 'http://relay.invalid'
    await assert.rejects(fetch(outside + '/chat', message()), 'the fetch of Node must not get out here, or this checks nothing')
    const call = createDirectFirstFetch({ direct: fetch, session: chromiumSessionFetch(target) })
    assert.equal(await (await call(outside + '/chat', message())).text(), 'ok')
    assert.deepEqual([seen, received], [['POST http://relay.invalid/chat Bearer test'], ['POST /chat 4']])
    const streaming = await call(outside + '/stream', message())
    const reader = streaming.body.getReader()
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'first ')
    streamGate()
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'last')
    await assert.rejects(call(outside + '/drop', message()))
    assert.equal(count('/drop'), 1)
    await assert.rejects(call(outside + '/moved', message()))
    assert.equal(count('/moved'), 1)
    assert.equal(count('/models'), 0)
    // 停在一半：回答断开，不会再发一次。
    const following = createDirectFirstFetch({ direct: fetch, session: chromiumSessionFetch(target) })
    const controller = new AbortController()
    const stopped = await following(outside + '/stream', message({ signal: controller.signal }))
    controller.abort()
    await assert.rejects(stopped.text())
    assert.equal(count('/stream'), 2)
    proxy.closeAllConnections()
    await new Promise((resolve) => proxy.close(resolve))
    received.length = 0
    assert.equal(await (await following(plain + '/chat', message())).text(), 'ok')
    assert.deepEqual(received, ['POST /chat 4'])
  })
}

// 上传很慢、这段时间服务器一个字没回：HTTP/2 上 Chromium 会先问一声对方还在不在（PING），没等到回应就换一条
// 连接把整个 POST 再发一次，新建的连接也一样（A41-1）。中间这一层让第一条连接只进不出，上传照样送到服务器。
const slowBodyBytes = 20 * 1024 * 1024
// 整份要在 PING 失败（约第 20 秒）之前送到，又要让第 10 秒以后还有没写完的，所以按时间算着放行，不按定时器的次数：
// Windows 的定时器粗，一次放一块会慢一倍。
const slowBytesPerMs = 1.2 * 1024 * 1024 / 1000
const oneWayAfterBytes = 256 * 1024
const cutAfterMs = 26_000
function createOneWayRelay(port) {
  let connections = 0
  return tcp.createServer((client) => {
    const oneWay = connections++ === 0
    const upstream = tcp.connect(port, '127.0.0.1')
    const drop = () => { client.destroy(); upstream.destroy() }
    for (const socket of [client, upstream]) { socket.on('error', drop); socket.on('close', drop) }
    if (!oneWay) { client.pipe(upstream); upstream.pipe(client); return }
    let sent = 0
    upstream.on('data', (chunk) => { if (sent < oneWayAfterBytes) client.write(chunk) })
    const startedAt = Date.now()
    client.on('data', (chunk) => {
      sent += chunk.length
      upstream.write(chunk)
      client.pause()
      setTimeout(() => client.resume(), Math.max(0, sent / slowBytesPerMs - (Date.now() - startedAt)))
    })
    // 真断网时 HTTP/1.1 也是等到连接断才算失败，这里替它断：等过了 HTTP/2 会重发的时候，并且这一份已经收完。
    const timer = setInterval(() => {
      if (Date.now() - startedAt >= cutAfterMs && received.length > 0) drop()
    }, 250)
    client.on('close', () => clearInterval(timer))
  })
}
async function slowUpload() {
  const expected = Number(process.env.XM_SMOKE_EXPECTED)
  const windowBytes = slowBodyBytes * 2
  const server = http2.createSecureServer({ allowHTTP1: true, settings: { initialWindowSize: windowBytes }, key: fs.readFileSync(path.join(__dirname, 'key.pem')), cert: fs.readFileSync(path.join(__dirname, 'cert.pem')) }, handle)
  server.on('session', (opened) => { opened.setLocalWindowSize(windowBytes); opened.on('error', () => undefined) })
  const origin = 'https://127.0.0.1:' + await listen(createOneWayRelay(await listen(server)))
  const call = chromiumSessionFetch(freshSession())
  const outcome = await call(origin + '/slow', { method: 'POST', body: Buffer.alloc(slowBodyBytes, 1), redirect: 'manual' }).then(({ status }) => status, (error) => error.message)
  assert.deepEqual(received, Array(expected).fill('POST /slow ' + slowBodyBytes), 'the caller saw: ' + outcome)
  console.log('ok - HTTP/2 ' + process.env.XM_SMOKE_HTTP2 + ': a slow upload nobody answers arrives ' + expected + ' time(s); the caller saw: ' + outcome)
}

app.whenReady().then(process.env.XM_SMOKE_HTTP2 ? slowUpload : main).then(() => app.exit(0), (error) => { console.error(error); app.exit(1) })
`

try {
  transpile('chromium-session-fetch')
  transpile('direct-first-fetch')
  createCertificate()
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fresh-connection-smoke', main: 'main.js' }))
  fs.writeFileSync(path.join(root, 'main.js'), mainScript)
  const environment = { ...process.env }
  delete environment.ELECTRON_RUN_AS_NODE
  // 跑道上设了代理也不能带进来：要数的是连接，不是代理。
  for (const name of Object.keys(environment)) if (/^(https?|all|no)_proxy$/i.test(name)) delete environment[name]
  const linuxFlags = process.platform === 'linux' ? ['--no-sandbox', '--ozone-platform=headless', '--headless'] : []
  const run = async (name, extra) => {
    const child = spawn(electron, [root, `--user-data-dir=${path.join(root, `profile-${name}`)}`, ...linuxFlags], { stdio: 'inherit', env: { ...environment, ...extra } })
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`Electron (${name}) did not finish within ${totalBudgetMs / 1000} s`)) }, totalBudgetMs)
      child.once('error', reject)
      child.once('exit', (exitCode) => { clearTimeout(timer); resolve(exitCode) })
    })
    assert.equal(code, 0, `the Electron half of this smoke failed (${name})`)
  }
  await run('main', {})
  // 开关是整个进程的，所以分两个进程；各要二十几秒，一起跑。开着的那个要求真的收到两次，道理同第一项。
  const slow = await Promise.allSettled([
    run('http2-on', { XM_SMOKE_HTTP2: 'on', XM_SMOKE_EXPECTED: '2' }),
    run('http2-off', { XM_SMOKE_HTTP2: 'off', XM_SMOKE_EXPECTED: '1' }),
  ])
  for (const result of slow) if (result.status === 'rejected') throw result.reason
  console.log('PASS: requests that change something on the server arrive once')
} finally {
  // 子进程可能还占着文件；临时目录删不掉不该盖住上面真正的结果。
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch (error) { console.warn(`could not remove ${root}: ${error.message}`) }
}
