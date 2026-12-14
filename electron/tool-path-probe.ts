import dns from 'node:dns'
import https from 'node:https'
import type { IncomingMessage } from 'node:http'
import tls, { type PeerCertificate, type TLSSocket } from 'node:tls'
import { X509Certificate } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { raceAbort, readBoundedResponseText } from './bounded-response'
import { classifyNetworkFailure, isTlsHandshakeFailure } from './network-failure'
import { relayEndpointOrigin } from './relay-sites'
import type { StaleProxyVariableName } from './stale-proxy-environment'

/**
 * 「工具同路径」探测（xm 三线路 C4，需求 5.1.1）：照 AI 工具自己连星芒的样子查一条线路通不通。
 * Claude Code、Gemini、Grok 这些命令行工具跑在 Node 里，不走 Chromium，所以不能拿 main.ts 那个
 * Chromium 探测的结果去替它们定线路：两边的 DNS、证书、HTTP 版本都可能不一样。
 *
 * 无代理路径：系统解析出全部地址，按顺序每隔 250 毫秒起一个连接（Happy Eyeballs），任一地址握手
 * 成功、在同一条连接上 GET /api/status 回 200 且 JSON 里 success 为 true，就算通。证书同时信 Node
 * 自带的根证书和系统根证书：只靠系统根证书才过的照样算通，标成「安全软件接管」（intercepted）。
 * 不起子进程，不改任何设置。照 I10：总时限 10 秒、正文 16KB 上限、不跟重定向、只去本站线路的 origin。
 * 因为证书没过的，再对那几个地址各握一次手、只读证书（inspectPeerCertificate，另限 3 秒），给反馈报告用。
 *
 * 代理路径（系统代理、HTTPS_PROXY / ALL_PROXY）由调用方拿 Chromium 会话去测（probeToolPathThroughFetch），
 * 这里只负责判结果和挑出要测的代理。
 */

/**
 * 没走通的原因。slow = 已经收到响应头、正文还在来，只是没在时限里收完：不算线路坏了（需求 5.1.1
 * 「慢但有进展不算失败」）。其余都算一次连接级失败。http = 握手过了、证书是星芒的，回的却不是
 * 200 的 JSON（网关 502、跳转）：工具连过去也一样用不了，所以也算。
 */
export type ToolPathFailureKind = 'dns' | 'refused' | 'reset' | 'timeout' | 'certificate' | 'tls' | 'http' | 'slow'

export interface ToolPathAttempt {
  address: string
  family: 4 | 6
  ok: boolean
  kind?: ToolPathFailureKind
  intercepted?: boolean
  durationMs: number
}

/**
 * 证书没过时，对面实际给的是一张什么证书。服务端 10-13 查过：星芒的证书、证书链、各个入口都没问题，
 * 中转读不到 SNI 时直接拒绝、一张证书都不发。所以客服拿这里的颁发者和指纹跟正版一比，就分得清是不是
 * 路上有设备换了证书。正版指纹不写死在这里：证书大约三个月换一次。
 */
export interface ToolPathCertificate {
  /** 连的是哪个地址。只进反馈报告，日志里不记（需求 5.1.9）。 */
  address: string
  issuer: string
  subject: string
  fingerprint256: string
  /** Node 校验这张证书时报的错（UNABLE_TO_GET_ISSUER_CERT_LOCALLY 之类）；这次校验过了为 null。 */
  verifyError: string | null
}

export interface ToolPathResult {
  ok: boolean
  kind?: ToolPathFailureKind
  /** 只靠系统根证书才过：本机的安全软件在接管 HTTPS。 */
  intercepted?: boolean
  /** 系统解析出来的全部地址，给失败归类用（route-failure-classifier.ts）；日志里不记。 */
  addresses: string[]
  attempts: ToolPathAttempt[]
  /** 因为证书没过时，各个地址实际给的证书（读不到的不列）。 */
  certificates?: ToolPathCertificate[]
}

export const toolPathTimeoutMs = 10_000

/** Chromium 的代理配置和 PAC 查询不接受 signal，迟到的完成或拒绝均不能影响下一轮。 */
export async function withinToolPathBudget<T>(work: () => Promise<T>, timeoutMs = toolPathTimeoutMs): Promise<T> {
  const controller = new AbortController()
  const task = work()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await raceAbort(task, controller.signal)
  } finally { clearTimeout(timer) }
}

const toolPathStaggerMs = 250
const maximumStatusBytes = 16 * 1024
/** 证书没过以后另起一次握手读证书，最多等这么久。 */
export const toolPathCertificateInspectionTimeoutMs = 3_000
// 解析出再多地址也只读这么几个：报告里够客服对照了。
const maximumInspectedAddresses = 3
const maximumCertificateTextLength = 200

/** 这次失败要不要记进连败次数。 */
export function toolPathFailureCounted(result: Pick<ToolPathResult, 'ok' | 'kind'>): boolean {
  return !result.ok && result.kind !== 'slow'
}

/** 握手因为证书或 TLS 没过：失败归类判「劫持」的条件之一。 */
export function toolPathTlsRejected(result: Pick<ToolPathResult, 'ok' | 'kind'>): boolean {
  return !result.ok && (result.kind === 'certificate' || result.kind === 'tls' || result.kind === 'reset')
}

/** 这几个 origin 之外一律不探：地址只从 relay-sites.ts 里来。 */
export function toolPathOrigins(): string[] {
  return (['direct', 'primary'] as const).map((line) => relayEndpointOrigin('solov', line)).filter((origin): origin is string => origin !== null)
}

function assertToolPathOrigin(origin: string): URL {
  const url = new URL(origin)
  if (url.protocol !== 'https:' || url.origin !== origin || !toolPathOrigins().includes(origin)) {
    throw new Error('只探测星芒账号自己的线路')
  }
  return url
}

const certificateCodes = new Set([
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'CERT_REJECTED', 'CERT_SIGNATURE_FAILURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'HOSTNAME_MISMATCH',
])

/** 一个连接错误算哪一类。 */
export function toolPathFailureKind(error: unknown): ToolPathFailureKind {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : ''
  if (certificateCodes.has(code) || code.startsWith('CERT_')) return 'certificate'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_FAIL' || code === 'EAI_NODATA') return 'dns'
  if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EADDRNOTAVAIL') return 'refused'
  if (code === 'ETIMEDOUT' || code === 'ABORT_ERR' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'timeout'
  if (code === 'EPROTO' || code.startsWith('ERR_SSL_') || code.startsWith('ERR_TLS_')) return 'tls'
  return 'reset'
}

// Node 自带的根证书、加上这台电脑系统里的根证书（Windows 证书库、macOS 钥匙串）。读系统那份是同步
// 调用，Linux 上实测就要四五十毫秒，Windows 要枚举证书库只会更久，所以放进一个用完就退的 worker 线程
// 里读，不卡主进程；第一次探测时才读，整个运行只读一次。拿不到就只用自带的。
const systemCertificatesWorkerSource = `
const { parentPort } = require('node:worker_threads')
const tls = require('node:tls')
let certificates = []
try { certificates = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('system') : [] } catch {}
parentPort.postMessage(certificates)
`
let trustedCertificates: Promise<string[]> | null = null
let bundledRootFingerprints: Set<string> | null = null

// 证书库卡住（Windows 证书服务、macOS securityd 没响应）时最多等这么久，这次就只用自带的，下次探测再读。
const systemCertificatesTimeoutMs = 5_000

// 读不出来给 null：不记住，下次探测再试。
function readSystemCertificates(): Promise<string[] | null> {
  return new Promise((resolve) => {
    let worker: Worker
    try {
      worker = new Worker(systemCertificatesWorkerSource, { eval: true })
    } catch {
      resolve(null)
      return
    }
    const timer = setTimeout(() => {
      resolve(null)
      void worker.terminate()
    }, systemCertificatesTimeoutMs)
    timer.unref?.()
    worker.once('message', (value: unknown) => {
      clearTimeout(timer)
      resolve(Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [])
      void worker.terminate()
    })
    worker.once('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    worker.once('exit', () => {
      clearTimeout(timer)
      resolve(null)
    })
  })
}

function caCertificates(): Promise<string[]> {
  if (!trustedCertificates) {
    const loading = readSystemCertificates().then((system) => {
      if (system === null && trustedCertificates === loading) trustedCertificates = null
      return [...new Set([...tls.rootCertificates, ...(system ?? [])])]
    })
    trustedCertificates = loading
  }
  return trustedCertificates
}

function bundledFingerprints(): Set<string> {
  if (bundledRootFingerprints) return bundledRootFingerprints
  const fingerprints = new Set<string>()
  for (const pem of tls.rootCertificates) {
    try { fingerprints.add(new X509Certificate(pem).fingerprint256) } catch { /* 认不出的跳过 */ }
  }
  bundledRootFingerprints = fingerprints
  return fingerprints
}

/** 验过的证书链最顶上那张不是 Node 自带的根证书：是系统里另装的（多半是安全软件的）。 */
export function chainEndsOutsideBundledRoots(certificate: PeerCertificate | null | undefined, bundled: ReadonlySet<string> = bundledFingerprints()): boolean {
  let current = certificate && 'fingerprint256' in certificate ? certificate as tls.DetailedPeerCertificate : null
  const seen = new Set<string>()
  while (current?.issuerCertificate && current.issuerCertificate !== current && !seen.has(current.fingerprint256)) {
    seen.add(current.fingerprint256)
    current = current.issuerCertificate
  }
  return current !== null && Boolean(current.fingerprint256) && !bundled.has(current.fingerprint256)
}

// 证书里的字段是对面随便填的：去掉控制字符、限长，才进日志和报告。
function certificateText(value: unknown): string {
  const text = Array.isArray(value) ? value.map(String).join(' / ') : typeof value === 'string' ? value : ''
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, maximumCertificateTextLength)
}

function certificateName(name: unknown): string {
  if (typeof name !== 'object' || name === null) return ''
  const fields = name as Record<string, unknown>
  return (['CN', 'O', 'OU', 'C'] as const)
    .map((key) => [key, certificateText(fields[key])] as const)
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}=${value}`)
    .join(', ')
    .slice(0, maximumCertificateTextLength)
}

/** 把一次握手读到的证书整理成报告里那几项；读不到指纹的当没读到。 */
export function describePeerCertificate(address: string, certificate: PeerCertificate | null | undefined, verifyError: unknown): ToolPathCertificate | null {
  const fingerprint = certificate && typeof certificate.fingerprint256 === 'string' ? certificate.fingerprint256.toUpperCase() : ''
  if (!/^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/.test(fingerprint)) return null
  const code = typeof verifyError === 'string' ? verifyError
    : typeof verifyError === 'object' && verifyError !== null && 'code' in verifyError ? String((verifyError as { code: unknown }).code)
      : verifyError ? 'UNKNOWN' : ''
  return {
    address,
    issuer: certificateName(certificate?.issuer),
    subject: certificateName(certificate?.subject),
    fingerprint256: fingerprint,
    verifyError: code ? /^[A-Z0-9_]{1,64}$/.test(code) ? code : certificateText(code) || 'UNKNOWN' : null,
  }
}

/** 另起一次握手要连的地方：和探测那次同一个地址、同一个名字、同一份根证书。 */
export interface ToolPathCertificateTarget {
  /** 解析出来的 IP 本身，tls.connect 照它的写法认 IPv4 / IPv6。 */
  address: string
  port: number
  servername: string
  ca: string[]
}

/**
 * Reads the certificate a server presents without trusting it, purely for the
 * feedback report. The probe's own request keeps rejectUnauthorized on, and Node
 * tears that socket down before the chain can be read, so this is a second,
 * separate handshake. It turns verification off only so the handshake can
 * complete: not one byte of application data is written, and the socket is
 * destroyed the moment the handshake finishes, so nothing ever travels over a
 * connection this check did not verify. The verdict is recorded from
 * socket.authorized against the same CA list the probe used.
 */
function inspectPeerCertificate(target: ToolPathCertificateTarget, timeoutMs: number, signal: AbortSignal): Promise<ToolPathCertificate | null> {
  return new Promise((resolve) => {
    let settled = false
    let socket: TLSSocket | null = null
    const timer = setTimeout(() => finish(null), timeoutMs)
    timer.unref?.()
    const abort = () => finish(null)
    signal.addEventListener('abort', abort, { once: true })
    function finish(value: ToolPathCertificate | null): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      socket?.destroy()
      resolve(value)
    }
    try {
      socket = tls.connect({
        host: target.address, port: target.port, servername: target.servername,
        ca: target.ca, rejectUnauthorized: false,
      })
    } catch {
      finish(null)
      return
    }
    socket.once('secureConnect', () => {
      const current = socket
      finish(current ? describePeerCertificate(target.address, current.getPeerCertificate(false), current.authorized ? null : current.authorizationError) : null)
    })
    socket.on('error', () => finish(null))
  })
}

export interface ToolPathProbeDependencies {
  /** 缺省 dns.promises.lookup(all)。 */
  lookup?(hostname: string): Promise<{ address: string; family: number }[]>
  /** 缺省 https.request；测试注入用。 */
  request?: typeof https.request
  /** 证书没过以后读对面给的证书；缺省另起一次 TLS 握手。测试注入用。 */
  inspectCertificate?(target: ToolPathCertificateTarget): Promise<ToolPathCertificate | null>
  timeoutMs?: number
  staggerMs?: number
  signal?: AbortSignal
}

function statusBodySucceeded(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && (parsed as { success?: unknown }).success === true
  } catch {
    return false
  }
}

// 直接读 Node 的响应流，不转成 Web 流：中途被总时限掐断时，转换层会在流关掉之后还往里塞数据、
// 抛出没人接的异常。超过上限立刻断开。
interface AttemptContext {
  url: URL
  request: typeof https.request
  signal: AbortSignal
  ca: string[]
  pending: Set<() => void>
}

// destroy 后底层仍可能异步报错。只留不捕获探测状态的错误处理，关闭时移除。
function discardLateError() {}
function retire(stream: IncomingMessage | ReturnType<typeof https.request>) {
  if (stream.closed) return
  stream.on('error', discardLateError)
  stream.once?.('close', () => stream.off?.('error', discardLateError))
  stream.destroy?.()
}

function attempt(context: AttemptContext, address: string, family: 4 | 6): Promise<ToolPathAttempt> {
  const started = Date.now()
  return new Promise(resolve => {
    let request: ReturnType<typeof https.request> | undefined
    let response: IncomingMessage | undefined
    let intercepted = false
    let received = 0
    const chunks: Buffer[] = []
    const transport = new AbortController()
    function abort() {
      finish({ ok: false, kind: response ? 'slow' : 'timeout' })
      transport.abort()
    }
    function finish(result: Omit<ToolPathAttempt, 'address' | 'family' | 'durationMs'>) {
      if (!context.pending.delete(abort)) return
      resolve({ address, family, durationMs: Date.now() - started, ...result })
      if (request) {
        request.off?.('error', fail)
        request.off?.('response', onResponse)
        retire(request)
      }
      if (response) {
        response.off('data', onData)
        response.off('end', onEnd)
        response.off('error', bodyFailed)
        response.off('close', bodyFailed)
        retire(response)
      }
    }
    function fail(error: unknown) {
      if (context.signal.aborted) abort()
      else finish({ ok: false, kind: toolPathFailureKind(error) })
    }
    function bodyFailed() {
      finish({ ok: false, kind: context.signal.aborted ? 'slow' : 'http' })
    }
    function onData(chunk: Buffer) {
      received += chunk.byteLength
      if (received > maximumStatusBytes) bodyFailed()
      else chunks.push(chunk)
    }
    function onEnd() {
      finish(statusBodySucceeded(Buffer.concat(chunks).toString('utf8'))
        ? { ok: true, ...(intercepted ? { intercepted: true } : {}) } : { ok: false, kind: 'http' })
    }
    function onResponse(incoming: IncomingMessage) {
      if (!context.pending.has(abort)) return retire(incoming)
      response = incoming
      if (incoming.statusCode !== 200) return bodyFailed()
      try {
        intercepted = chainEndsOutsideBundledRoots((incoming.socket as TLSSocket)?.getPeerCertificate?.(true))
        incoming.once('error', bodyFailed)
        incoming.once('close', bodyFailed)
        incoming.once('end', onEnd)
        incoming.on('data', onData)
      } catch (error) { fail(error) }
    }
    context.pending.add(abort)
    try {
      request = context.request({
        host: address, family, port: Number(context.url.port || 443),
        path: '/api/status', method: 'GET', servername: context.url.hostname,
        headers: { Host: context.url.host, Accept: 'application/json', Connection: 'close' },
        agent: false, ca: context.ca, signal: transport.signal,
      }, onResponse)
      if (!context.pending.has(abort)) return retire(request)
      request.on('error', fail)
      request.end()
    } catch (error) { fail(error) }
  })
}

// 都没通时挑一个最能说明问题的原因：有进展的先说（不算失败），再按证书、TLS、重置……的顺序。
const kindPriority: readonly ToolPathFailureKind[] = ['slow', 'certificate', 'tls', 'reset', 'http', 'timeout', 'refused', 'dns']

/** 无代理路径探一条线路。不抛错：通不通、为什么都在结果里。 */
export async function probeToolPathDirect(origin: string, dependencies: ToolPathProbeDependencies = {}): Promise<ToolPathResult> {
  const url = assertToolPathOrigin(origin)
  const timeoutMs = dependencies.timeoutMs ?? toolPathTimeoutMs
  const staggerMs = dependencies.staggerMs ?? toolPathStaggerMs
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (dependencies.signal?.aborted) return { ok: false, kind: 'timeout', addresses: [], attempts: [] }
  dependencies.signal?.addEventListener('abort', abort, { once: true })
  const deadline = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let resolved: { address: string; family: number }[]
    try {
      const lookup = dependencies.lookup ?? ((hostname: string) => dns.promises.lookup(hostname, { all: true, verbatim: true }))
      resolved = await raceAbort(lookup(url.hostname), controller.signal)
    } catch (error) {
      return { ok: false, kind: controller.signal.aborted || toolPathFailureKind(error) === 'timeout' ? 'timeout' : 'dns', addresses: [], attempts: [] }
    }
    if (controller.signal.aborted) return { ok: false, kind: 'timeout', addresses: [], attempts: [] }
    const candidates = resolved.filter((entry) => entry.family === 4 || entry.family === 6)
    const addresses = candidates.map((entry) => entry.address)
    if (!candidates.length) return { ok: false, kind: 'dns', addresses, attempts: [] }
    const signal = controller.signal
    const ca = await raceAbort(caCertificates(), signal).catch(() => [...tls.rootCertificates])
    if (signal.aborted) return { ok: false, kind: 'timeout', addresses, attempts: [] }
    const context: AttemptContext = { url, request: dependencies.request ?? https.request, signal, ca, pending: new Set() }
    const attempts: ToolPathAttempt[] = []
    const winner = await new Promise<ToolPathAttempt | null>(resolve => {
      let started = 0
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      function complete(result: ToolPathAttempt | null) {
        if (done) return
        done = true
        clearTimeout(timer)
        signal.removeEventListener('abort', stop)
        resolve(result)
      }
      function stop() {
        clearTimeout(timer)
        // 请求可以完全不理会 abort。主动结算每个已启动的候选，不等待尚未发出的地址。
        for (const cancel of context.pending) cancel()
        if (attempts.length === started) complete(null)
      }
      function record(result: ToolPathAttempt) {
        if (done) return
        attempts.push(result)
        if (result.ok) return complete(result)
        if (attempts.length === started) {
          if (signal.aborted || started === candidates.length) complete(null)
          else startNext()
        }
      }
      function startNext() {
        clearTimeout(timer)
        if (done || signal.aborted) return
        const { address, family } = candidates[started++]
        const ipFamily = family === 6 ? 6 : 4
        void attempt(context, address, ipFamily).then(record, error => record({
          address, family: ipFamily, ok: false, kind: toolPathFailureKind(error), durationMs: 0,
        }))
        if (!signal.aborted && started < candidates.length) timer = setTimeout(startNext, staggerMs)
      }
      signal.addEventListener('abort', stop, { once: true })
      startNext()
    })
    if (winner) {
      controller.abort()
      for (const cancel of context.pending) cancel()
      return { ok: true, ...(winner.intercepted ? { intercepted: true } : {}), addresses, attempts }
    }
    const kind = kindPriority.find((entry) => attempts.some((item) => item.kind === entry)) ?? 'timeout'
    if (kind !== 'certificate' || signal.aborted) return { ok: false, kind, addresses, attempts }
    const certificates = await inspectRejectedCertificates(attempts, { ...context, inspect: dependencies.inspectCertificate })
    return { ok: false, kind, addresses, attempts, ...(certificates.length ? { certificates } : {}) }
  } finally {
    clearTimeout(deadline)
    dependencies.signal?.removeEventListener('abort', abort)
  }
}

// 证书没过的那几个地址各读一次对面给的证书。读不到、超时都不影响探测结论。
async function inspectRejectedCertificates(attempts: readonly ToolPathAttempt[], context: Pick<AttemptContext, 'url' | 'ca' | 'signal'> & {
  inspect?: ToolPathProbeDependencies['inspectCertificate']
}): Promise<ToolPathCertificate[]> {
  const rejected = attempts.filter((attempt) => attempt.kind === 'certificate')
    .filter((attempt, index, all) => all.findIndex((other) => other.address === attempt.address) === index)
    .slice(0, maximumInspectedAddresses)
  const inspect = context.inspect ?? ((target: ToolPathCertificateTarget) => inspectPeerCertificate(target, toolPathCertificateInspectionTimeoutMs, context.signal))
  const results = await Promise.all(rejected.map(async (attempt) => {
    try {
      return await raceAbort(inspect({
        address: attempt.address, port: Number(context.url.port || 443),
        servername: context.url.hostname, ca: context.ca,
      }), context.signal)
    } catch {
      return null
    }
  }))
  return results.filter((entry): entry is ToolPathCertificate => entry !== null)
}

/**
 * 经代理（系统代理或 HTTPS_PROXY）探一条线路：fetchImpl 由调用方给，是一个设好了代理的 Chromium
 * 会话的 fetch。判法和无代理路径一样：200、JSON、success 为 true，不跟重定向。
 */
export async function probeToolPathThroughFetch(fetchImpl: typeof fetch, origin: string, timeoutMs = toolPathTimeoutMs): Promise<ToolPathResult> {
  const url = assertToolPathOrigin(origin)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchStatus(fetchImpl, url, controller.signal)
  } finally { clearTimeout(timer) }
}

async function fetchStatus(fetchImpl: typeof fetch, url: URL, signal: AbortSignal): Promise<ToolPathResult> {
  let response: Response
  try {
    response = await raceAbort(fetchImpl(new URL('/api/status', url).href, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'manual',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal,
    }), signal)
  } catch (error) {
    if (signal.aborted) return { ok: false, kind: 'timeout', addresses: [], attempts: [] }
    const reason = classifyNetworkFailure(error)
    // 握手被掐断和不经代理那条一样算 tls（toolPathFailureKind），不算证书错误：不然经代理时会把它
    // 说成「安全软件接管」（#1060）。
    const kind: ToolPathFailureKind = isTlsHandshakeFailure(error) ? 'tls'
      : reason === 'dns' ? 'dns' : reason === 'timeout' ? 'timeout' : reason === 'refused' ? 'refused'
      : reason === 'tls' || reason === 'certDate' || reason === 'intercepted' ? 'certificate' : 'reset'
    return { ok: false, kind, addresses: [], attempts: [] }
  }
  if (response.status !== 200 || response.type === 'opaqueredirect') {
    void response.body?.cancel().catch(() => undefined)
    return { ok: false, kind: 'http', addresses: [], attempts: [] }
  }
  try {
    const text = await raceAbort(readBoundedResponseText(response, maximumStatusBytes, '线路探测', { guard: { signal } }), signal)
    return statusBodySucceeded(text) ? { ok: true, addresses: [], attempts: [] } : { ok: false, kind: 'http', addresses: [], attempts: [] }
  } catch {
    // 时限到了正文还在来才算「慢」；超过上限（门户、拦截页回的大网页）、读到一半断了都算回的不对。
    return { ok: false, kind: signal.aborted ? 'slow' : 'http', addresses: [], attempts: [] }
  }
}

export interface ToolPathResults {
  direct: ToolPathResult
  systemProxy?: ToolPathResult
  environmentProxy?: ToolPathResult
}

/** 一条线路在所有在用的路径上都通才算通（需求 5.1.1「判定」）。 */
export function toolPathPassesEverywhere(results: ToolPathResults): boolean {
  return [results.direct, results.systemProxy, results.environmentProxy].every((result) => result === undefined || result.ok)
}

/**
 * 几条线路各自的结果里挑通的：先要所有路径都通；一条都没有，就只看无代理路径（需求 5.1.1：没有一条
 * 线路能在所有路径上都通时，以无代理路径为准）。
 */
export function toolPathPassingLines<T extends string>(results: Partial<Record<T, ToolPathResults>>): T[] {
  const entries = Object.entries(results) as [T, ToolPathResults | undefined][]
  const everywhere = entries.filter(([, result]) => result && toolPathPassesEverywhere(result)).map(([line]) => line)
  return everywhere.length ? everywhere : entries.filter(([, result]) => result?.direct.ok).map(([line]) => line)
}

const proxyVariableOrder: readonly StaleProxyVariableName[] = ['HTTPS_PROXY', 'ALL_PROXY']

function proxyValue(env: Readonly<Record<string, string | undefined>>, name: StaleProxyVariableName): string | undefined {
  const key = Object.keys(env).find((entry) => entry.toUpperCase() === name)
  const value = key === undefined ? undefined : env[key]?.trim()
  return value ? value : undefined
}

/**
 * 要测哪几个环境变量代理：本进程继承来的、当前账号的、整台电脑的（Windows 的 HKCU\Environment 和系统
 * 环境，用 stale-proxy-environment.ts 的 readWindowsProxyScopes 读）。客户新开的终端读的是后两份，
 * 星芒进程继承来的可能是旧值，所以三份都要。只读，去重，认不出的写法、带用户名密码的不测。
 */
export function environmentProxyCandidates(scopes: {
  process: Readonly<Record<string, string | undefined>>
  user?: Partial<Record<StaleProxyVariableName, string>>
  machine?: Partial<Record<StaleProxyVariableName, string>>
}): string[] {
  const found: string[] = []
  for (const scope of [scopes.process, scopes.user ?? {}, scopes.machine ?? {}]) {
    for (const name of proxyVariableOrder) {
      const value = proxyValue(scope, name)
      if (!value) continue
      try {
        const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`)
        if (!['http:', 'https:', 'socks:', 'socks4:', 'socks5:'].includes(url.protocol)) continue
        // 带用户名密码的代理 Chromium 要弹登录框，测不了；只看别的路径（计划第 5 节第 8 条）。
        if (url.username || url.password) continue
        const normalized = `${url.protocol}//${url.host}`
        if (!found.includes(normalized)) found.push(normalized)
      } catch {
        // 写错了的不测，诊断页另有一项专门看它。
      }
    }
  }
  return found
}
