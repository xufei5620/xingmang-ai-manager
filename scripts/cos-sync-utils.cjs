const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const https = require('node:https')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { Writable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { readMultipartOptions, uploadMultipart, THRESHOLD_BYTES, PART_BYTES, MAX_XML_BYTES } = require('./cos-multipart-upload.cjs')
const { RETRY_POLICIES, retryTransfer } = require('./cos-transfer-retry.cjs')

const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024
const MAX_JSON_BYTES = 1024 * 1024
const DEFAULT_BUCKET = 'xingmang-downloads-1342302199'
const DEFAULT_REGION = 'ap-shanghai'
const FAILURE_CODES = new Set(['network-request-failed', 'response-header-timeout', 'response-body-timeout', 'http-status', 'redirect-rejected', 'response-too-large', 'etag-changed', 'size-mismatch', 'digest-mismatch', 'cos-upload-unconfirmed', 'cos-readback-failed', 'cos-multipart-unconfirmed'])
const TRANSPORT_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_STREAM_PREMATURE_CLOSE', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN'])
// Failures of the path to COS, not answers about the object. ENOTFOUND is left
// out on purpose: a misspelt or unknown host must fail at once instead of
// waiting through every retry.
const TRANSIENT_TRANSPORT_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_STREAM_PREMATURE_CLOSE'])
// Refused, unresolvable or unroutable: in practice the request never reached
// COS. Linux can report EHOSTUNREACH/ENETUNREACH on an established connection
// too, but only after many minutes of failed retransmission: Complete's
// 30-second header timeout fires first, and a repeated latest pointer PUT
// resends identical bytes.
const UNDELIVERED_TRANSPORT_CODES = new Set(['ECONNREFUSED', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'])
const COS_ERROR_CODES = new Set(['RequestTimeout', 'BadDigest', 'InvalidDigest', 'AccessDenied', 'SignatureDoesNotMatch', 'NoSuchUpload', 'EntityTooSmall', 'InvalidPart', 'InvalidPartOrder', 'InvalidArgument', 'UserNetworkTooSlow', 'IncompleteBody', 'EntitySizeNotMatch', 'MissingRequestBodyError', 'BadRequest', 'InvalidRequest', 'UnexpectedContent', 'EntityTooLarge', 'MalformedXML'])
const COS_ERROR_BODY_STATUSES = new Set(['recognized-code', 'unrecognized-code', 'missing-code', 'empty-body', 'invalid-utf8', 'invalid-xml', 'unsupported-field', 'duplicate-field', 'invalid-entity', 'unsupported-encoding', 'invalid-content-length', 'declared-too-large', 'body-too-large', 'body-timeout', 'body-stream-failed', 'length-mismatch'])
const COS_ERROR_CONTENT_TYPES = new Set(['missing', 'xml', 'json', 'html', 'text', 'other'])
const MAX_COS_ERROR_BYTES = 4096
// Outcomes of the sync scripts' own checks. Their fixed Chinese messages stay in
// memory like every other message; the log carries only these codes (#1084).
const CHECK_FAILURE_CODES = new Set(['platform-invalid', 'version-invalid', 'metadata-invalid', 'version-regressed', 'source-url-rejected', 'head-invalid',
  'download-mismatch', 'source-changed', 'package-format-invalid', 'package-identity-mismatch', 'package-version-behind', 'package-signature-invalid',
  'package-signer-mismatch', 'license-identity-mismatch', 'license-unreadable', 'inspector-unavailable', 'inspector-failed', 'inspection-unparsable', 'cos-index-invalid',
  'cos-index-changed', 'cos-object-mismatch', 'temp-path-rejected'])
// What a package check actually read: names, versions, architectures and the
// signer of a vendor's public package, plus how a local inspector process
// ended. None of these come from the runner's environment, COS or a URL.
const OBSERVED_STRING_FIELDS = new Set(['expectedVersion', 'packageName', 'packageVersion', 'packageArchitecture', 'packagePublisher',
  'signatureStatus', 'signerName', 'signerSubject', 'signerIssuer', 'signerOrganization', 'teamIdentifier', 'bundleIdentifier',
  'installerTeamIdentifier', 'installerSignatureStatus', 'inspectorReason', 'inspectorErrorCode'])
const OBSERVED_BOOLEAN_FIELDS = new Set(['containsPackageSignature', 'timedOut'])
const OBSERVED_INTEGER_FIELDS = new Set(['exitCode'])
const MAX_OBSERVED_STRING_LENGTH = 256
const failureDetails = new WeakMap()

function transferFailure(code, message, details = {}) {
  const error = new Error(message)
  failureDetails.set(error, { code, ...details })
  return error
}

function checkFailure(code, message, observed) {
  if (!CHECK_FAILURE_CODES.has(code)) throw new Error('同步检查失败代码无效')
  const error = new Error(message)
  failureDetails.set(error, observed === undefined ? { code } : { code, observed })
  return error
}

// How a local inspector process ended, never what it printed: its exit status,
// Node's spawn error code, or the kill at its timeout.
function observedProcessFailure(error) {
  const code = error?.code
  return { exitCode: Number.isSafeInteger(code) ? code : undefined,
    inspectorErrorCode: typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined,
    timedOut: error?.killed === true }
}

// The architectures a package check read (lipo, a bundle's Mach-O slices) as one
// space-separated value; a list holding anything but plain names is dropped.
function observedArchitectures(value) {
  if (!Array.isArray(value) || !value.length || value.length > 8
    || !value.every(function (item) { return typeof item === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(item) })) return undefined
  return value.join(' ')
}

function readObservedValue(name, value) {
  if (OBSERVED_BOOLEAN_FIELDS.has(name)) return typeof value === 'boolean' ? value : undefined
  if (OBSERVED_INTEGER_FIELDS.has(name)) return Number.isSafeInteger(value) && Math.abs(value) <= 0xffffffff ? value : undefined
  // A control character could forge log lines, and nothing a check reads is a URL.
  if (!OBSERVED_STRING_FIELDS.has(name) || typeof value !== 'string' || !value || value.length > MAX_OBSERVED_STRING_LENGTH
    || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) || value.includes('://')) return undefined
  return value
}

function readSafeObserved(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const result = {}
  for (const name of Object.keys(value)) {
    // Data properties only: a getter must not run while a failure is reported.
    const descriptor = Object.getOwnPropertyDescriptor(value, name)
    const safe = descriptor && Object.hasOwn(descriptor, 'value') ? readObservedValue(name, descriptor.value) : undefined
    if (safe !== undefined) result[name] = safe
  }
  return Object.keys(result).length ? result : null
}

function readSafeSyncFailure(error, seen, depth) {
  const value = failureDetails.get(error)
  if (!value || !FAILURE_CODES.has(value.code) && !CHECK_FAILURE_CODES.has(value.code) || seen.has(error) || depth > 3) return { code: 'operation-failed' }
  seen.add(error)
  const result = { code: value.code }
  if (CHECK_FAILURE_CODES.has(value.code)) {
    const observed = readSafeObserved(value.observed)
    if (observed) result.observed = observed
    return result
  }
  if (['GET', 'HEAD', 'PUT', 'POST', 'DELETE'].includes(value.method)) result.method = value.method
  if (['init', 'part', 'complete', 'abort'].includes(value.multipartOperation)) result.multipartOperation = value.multipartOperation
  if (['not-completed', 'complete-unconfirmed'].includes(value.multipartState)) result.multipartState = value.multipartState
  if (['response-headers', 'upload-body', 'response-body'].includes(value.phase)) result.phase = value.phase
  if (TRANSPORT_CODES.has(value.transportCode)) result.transportCode = value.transportCode
  if (COS_ERROR_CODES.has(value.cosErrorCode)) result.cosErrorCode = value.cosErrorCode
  if (COS_ERROR_BODY_STATUSES.has(value.cosErrorBodyStatus)) result.cosErrorBodyStatus = value.cosErrorBodyStatus
  if (Number.isSafeInteger(value.cosErrorBodyBytes) && value.cosErrorBodyBytes >= 0 && value.cosErrorBodyBytes <= MAX_COS_ERROR_BYTES) result.cosErrorBodyBytes = value.cosErrorBodyBytes
  if (COS_ERROR_CONTENT_TYPES.has(value.cosErrorContentType)) result.cosErrorContentType = value.cosErrorContentType
  if (Number.isInteger(value.status) && value.status >= 100 && value.status <= 599) result.status = value.status
  for (const name of ['transferredBytes', 'expectedBytes']) {
    if (Number.isSafeInteger(value[name]) && value[name] >= 0 && value[name] <= MAX_FILE_BYTES) result[name] = value[name]
  }
  // Only publisher-created suberrors are inspected. Never serialize an
  // exception, message, URL, response body, headers, or credentials.
  if (value.put) result.put = readSafeSyncFailure(value.put, seen, depth + 1)
  if (value.readback) result.readback = readSafeSyncFailure(value.readback, seen, depth + 1)
  if (value.abort) result.abort = readSafeSyncFailure(value.abort, seen, depth + 1)
  return result
}

function safeSyncFailure(error) {
  return readSafeSyncFailure(error, new WeakSet(), 0)
}

function readCosLocation(env = process.env) {
  const bucket = env.COS_BUCKET || DEFAULT_BUCKET
  const region = env.COS_REGION || DEFAULT_REGION
  if (!/^[a-z0-9][a-z0-9-]{0,49}-[0-9]{5,20}$/.test(bucket) || !/^[a-z]{2}-[a-z]+(?:-[a-z]+)?$/.test(region)) {
    throw new Error('COS 存储桶或地域格式不合法')
  }
  return { bucket, region, publicBaseUrl: `https://${bucket}.cos.${region}.myqcloud.com` }
}

function readCosConfiguration(env = process.env) {
  const location = readCosLocation(env)
  const secretId = env.COS_SECRET_ID
  const secretKey = env.COS_SECRET_KEY
  if (typeof secretId !== 'string' || !/^[A-Za-z0-9]{8,128}$/.test(secretId) ||
      typeof secretKey !== 'string' || !/^[A-Za-z0-9+/=]{8,128}$/.test(secretKey)) {
    throw new Error('请配置有效的 COS_SECRET_ID 和 COS_SECRET_KEY')
  }
  return { ...location, secretId, secretKey, multipart: readMultipartOptions(env), accelerate: readAccelerateOption(env) }
}

function readAccelerateOption(env = process.env) {
  const value = env.XINGMANG_COS_ACCELERATE
  if (value !== undefined && !['true', 'false', ''].includes(value)) throw new Error('COS 全球加速开关必须为 true 或 false')
  return value === 'true'
}

// Files from this size up go through multipart when it is enabled. A caller can
// only lower it: a single PUT keeps the whole file on one connection, so on a
// slow route to COS even a file well under 16 MiB can outlast what COS accepts.
function readMultipartMinBytes(value) {
  if (value === undefined) return THRESHOLD_BYTES
  if (!Number.isSafeInteger(value) || value < 1 || value > THRESHOLD_BYTES) throw new Error('COS 分块上传起点配置不合法')
  return value
}

function validateObjectKey(key) {
  if (typeof key !== 'string' || Buffer.byteLength(key) > 1024 ||
      !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(key) || key.endsWith('/') ||
      key.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('COS 对象路径不合法')
  }
  return key
}

function encodeComponent(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
}

function canonicalize(entries) {
  const values = new Map()
  for (const [name, value] of entries) {
    const key = encodeComponent(String(name)).toLowerCase()
    if (values.has(key)) throw new Error('签名参数重复')
    values.set(key, encodeComponent(String(value)))
  }
  const keys = [...values.keys()].sort()
  return { list: keys.join(';'), text: keys.map(key => `${key}=${values.get(key)}`).join('&') }
}

function buildCosSigningMaterial({ method, pathname, headers = {}, query = {}, keyTime }) {
  const headerValues = canonicalize(Object.entries(headers))
  const queryValues = canonicalize(Object.entries(query))
  const httpString = `${method.toLowerCase()}\n${pathname}\n${queryValues.text}\n${headerValues.text}\n`
  const stringToSign = `sha1\n${keyTime}\n${crypto.createHash('sha1').update(httpString).digest('hex')}\n`
  return { httpString, stringToSign, headerList: headerValues.list, queryList: queryValues.list }
}

function buildCosAuthorization({ secretId, secretKey, method, pathname, headers, query, now = Math.floor(Date.now() / 1000), expiresSeconds = 1800 }) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expiresSeconds) || expiresSeconds < 1 || expiresSeconds > 3600) {
    throw new Error('COS 签名时间不合法')
  }
  const keyTime = `${now - 60};${now + expiresSeconds}`
  const material = buildCosSigningMaterial({ method, pathname, headers, query, keyTime })
  // COS v5 uses the hexadecimal SignKey as the second HMAC key, not its decoded bytes.
  const signKey = crypto.createHmac('sha1', secretKey).update(keyTime).digest('hex')
  const signature = crypto.createHmac('sha1', signKey).update(material.stringToSign).digest('hex')
  return `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${keyTime}&q-key-time=${keyTime}&q-header-list=${material.headerList}&q-url-param-list=${material.queryList}&q-signature=${signature}`
}

function validateResourceUrl(value, allowedHosts) {
  let url
  try { url = new URL(value) } catch { throw new Error('下载地址不合法') }
  if (!Array.isArray(allowedHosts) || !allowedHosts.includes(url.hostname) || url.protocol !== 'https:' ||
      url.username || url.password || url.hash || (url.port && url.port !== '443')) {
    throw new Error('下载地址未通过 HTTPS 域名白名单校验')
  }
  return url
}

function validateByteLimit(value = MAX_FILE_BYTES) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_FILE_BYTES) throw new Error('文件大小上限不合法')
  return value
}

function parseContentLength(headers) {
  const value = headers['content-length']
  if (value === undefined) return null
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('服务器返回的文件大小不合法')
  }
  return Number(value)
}

function networkFailure(cause, details) {
  // Never attach a raw transport error: an injected proxy can include authorization or signed URLs.
  return transferFailure('network-request-failed', '网络请求失败，未记录服务器正文或认证信息', {
    ...details,
    ...(TRANSPORT_CODES.has(cause?.code) ? { transportCode: cause.code } : {}),
  })
}

function validateTimeout(value, fallback) {
  const timeout = value === undefined ? fallback : value
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 30 * 60 * 1000) throw new Error('网络超时配置不合法')
  return timeout
}

function parseCosErrorDiagnostic(body) {
  if (body.length === 0) return { cosErrorBodyStatus: 'empty-body' }
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(body).trim() }
  catch { return { cosErrorBodyStatus: 'invalid-utf8' } }
  text = text.replace(/^<\?xml\s+version=["']1\.0["'](?:\s+encoding=["']UTF-8["'])?\s*\?>\s*/i, '')
  const root = /^<Error>\s*([\s\S]*?)\s*<\/Error>$/.exec(text)
  if (!root) return { cosErrorBodyStatus: 'invalid-xml' }
  const seen = new Set()
  let remaining = root[1]
  let code
  while (remaining.trim()) {
    const field = /^\s*<([A-Za-z][A-Za-z0-9]*)>([^<]*)<\/\1>\s*/.exec(remaining)
    if (!field) return { cosErrorBodyStatus: 'invalid-xml' }
    if (!['Code', 'Message', 'Resource', 'RequestId', 'TraceId'].includes(field[1])) return { cosErrorBodyStatus: 'unsupported-field' }
    if (seen.has(field[1])) return { cosErrorBodyStatus: 'duplicate-field' }
    if (/&(?!amp;|lt;|gt;|quot;|apos;)/.test(field[2])) return { cosErrorBodyStatus: 'invalid-entity' }
    seen.add(field[1])
    if (field[1] === 'Code') code = field[2]
    remaining = remaining.slice(field[0].length)
  }
  if (!seen.has('Code')) return { cosErrorBodyStatus: 'missing-code' }
  return COS_ERROR_CODES.has(code) ? { cosErrorBodyStatus: 'recognized-code', cosErrorCode: code } : { cosErrorBodyStatus: 'unrecognized-code' }
}

function isCosMultipartRequest(input, url) {
  const methods = { init: 'POST', part: 'PUT', complete: 'POST', abort: 'DELETE' }
  return Object.hasOwn(methods, input.multipartOperation) && methods[input.multipartOperation] === input.method &&
    /^[a-z0-9][a-z0-9-]{0,49}-[0-9]{5,20}\.cos\.(?:[a-z]{2}-[a-z]+(?:-[a-z]+)?|accelerate)\.myqcloud\.com$/.test(url.hostname)
}

function classifyCosErrorContentType(value) {
  if (value === undefined) return 'missing'
  if (typeof value !== 'string') return 'other'
  const mime = value.split(';', 1)[0].trim().toLowerCase()
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html'
  if (mime === 'application/xml' || mime === 'text/xml' || /^application\/[a-z0-9.-]+\+xml$/.test(mime)) return 'xml'
  if (mime === 'application/json' || /^application\/[a-z0-9.-]+\+json$/.test(mime)) return 'json'
  if (mime.startsWith('text/')) return 'text'
  return 'other'
}

async function readCosErrorDiagnostic(response, timeoutMs) {
  let timer
  const headers = response.headers || {}
  const diagnostic = { cosErrorBodyStatus: 'body-stream-failed', cosErrorBodyBytes: 0, cosErrorContentType: classifyCosErrorContentType(headers['content-type']) }
  try {
    if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') return { ...diagnostic, cosErrorBodyStatus: 'unsupported-encoding' }
    let declaredBytes
    try { declaredBytes = parseContentLength(headers) }
    catch { return { ...diagnostic, cosErrorBodyStatus: 'invalid-content-length' } }
    if (declaredBytes !== null && declaredBytes > MAX_COS_ERROR_BYTES) return { ...diagnostic, cosErrorBodyStatus: 'declared-too-large' }
    const chunks = []
    let bytes = 0
    timer = setTimeout(() => {
      diagnostic.cosErrorBodyStatus = 'body-timeout'
      response.destroy()
    }, Math.min(timeoutMs, 5000))
    await pipeline(response, new Writable({ write(chunk, encoding, callback) {
      bytes += chunk.length
      diagnostic.cosErrorBodyBytes = Math.min(bytes, MAX_COS_ERROR_BYTES)
      if (bytes > MAX_COS_ERROR_BYTES) {
        diagnostic.cosErrorBodyStatus = 'body-too-large'
        return callback(new Error('COS 错误响应超出大小限制'))
      }
      chunks.push(Buffer.from(chunk))
      callback()
    } }))
    if (declaredBytes !== null && bytes !== declaredBytes) return { ...diagnostic, cosErrorBodyStatus: 'length-mismatch' }
    return { ...diagnostic, ...parseCosErrorDiagnostic(Buffer.concat(chunks)) }
  } catch {
    // Diagnostics never replace the original HTTP failure or retain server text.
    return diagnostic
  } finally { clearTimeout(timer) }
}

// Only owned failure records count: a timeout, a dropped or refused connection,
// COS being busy (429/5xx) or COS's own diagnosed slow-network 400s. Digest,
// size, type, ETag, certificate, 403/404 and unknown 4xx answers are final.
function isTransientTransferFailure(error) {
  const details = failureDetails.get(error)
  if (!details) return false
  if (details.code === 'response-header-timeout' || details.code === 'response-body-timeout') return true
  if (details.code === 'network-request-failed') return TRANSIENT_TRANSPORT_CODES.has(details.transportCode)
  if (details.code !== 'http-status') return false
  return details.status === 429 || (details.status >= 500 && details.status <= 599) ||
    (details.status === 400 && ['RequestTimeout', 'UserNetworkTooSlow'].includes(details.cosErrorCode))
}

function isUndeliveredRequestFailure(error) {
  const details = failureDetails.get(error)
  return details?.code === 'network-request-failed' && UNDELIVERED_TRANSPORT_CODES.has(details.transportCode)
}

// Complete can return 200 before merging finishes or lose its final reply, so a
// second Complete is sent only when the first one provably never left the
// runner. Init and parts are safe to repeat: a lost init reply leaves an empty
// session holding no data, and COS keeps the last copy of a partNumber.
function shouldRetryMultipart(operation, error) {
  return operation === 'complete' ? isUndeliveredRequestFailure(error) : isTransientTransferFailure(error)
}

async function performRequest(input, options = {}) {
  const url = validateResourceUrl(input.url, input.allowedHosts)
  const maxBytes = validateByteLimit(input.maxBytes)
  const headerTimeoutMs = validateTimeout(options.headerTimeoutMs, input.method === 'PUT' ? 20 * 60 * 1000 : 30000)
  const bodyTimeoutMs = validateTimeout(options.bodyTimeoutMs, 20 * 60 * 1000)
  const requestImpl = options.requestImpl || https.request
  const method = input.method || 'GET'
  const started = performance.now()
  let transferredBytes = 0
  let phase = 'response-headers'
  let responseDeclaredBytes
  let lastProgressBytes = 0
  let lastProgressAt = started
  function reportProgress(phase, bytes, expectedBytes, force = false) {
    if (typeof input.onProgress !== 'function') return
    const now = performance.now()
    if (!force && bytes - lastProgressBytes < 16 * 1024 * 1024 && now - lastProgressAt < 15000) return
    lastProgressBytes = bytes
    lastProgressAt = now
    try { input.onProgress({ phase, method, transferredBytes: bytes, expectedBytes, elapsedMs: Math.round(now - started) }) } catch {}
  }
  function details(extra = {}) {
    const expectedBytes = phase === 'response-body' ? input.expectedBytes ?? responseDeclaredBytes
      : method === 'PUT' ? input.uploadBytes : input.expectedBytes
    return { method, phase, transferredBytes, multipartOperation: input.multipartOperation, ...(expectedBytes === undefined ? {} : { expectedBytes }), ...extra }
  }
  let request
  let response
  let headerTimer
  let bodyTimer
  let timerError
  let uploadError
  try {
    response = await new Promise((resolve, reject) => {
      function fail(error) {
        reject(error)
        if (request) request.destroy()
        if (input.body && typeof input.body.destroy === 'function') input.body.destroy()
      }
      headerTimer = setTimeout(() => {
        timerError = transferFailure('response-header-timeout', '网络请求等待响应头超时', details())
        fail(timerError)
      }, headerTimeoutMs)
      try {
        request = requestImpl(url, { method: input.method || 'GET', headers: { 'accept-encoding': 'identity', ...input.headers }, agent: false, maxHeaderSize: 16 * 1024 }, resolve)
        request.on('error', (error) => fail(timerError || networkFailure(error, details())))
        if (input.body && typeof input.body.pipe === 'function') {
          input.body.on('data', (chunk) => {
            phase = 'upload-body'
            transferredBytes += chunk.length
            reportProgress('upload-body', transferredBytes, input.uploadBytes)
          })
          input.body.on('error', (error) => {
            uploadError = networkFailure(error, details())
            fail(uploadError)
          })
          input.body.pipe(request)
        } else {
          request.end(input.body)
        }
      } catch (error) {
        fail(networkFailure(error, details()))
      }
    })
    clearTimeout(headerTimer)
    reportProgress('response-headers', transferredBytes, method === 'PUT' ? input.uploadBytes : input.expectedBytes, true)
    const status = response.statusCode
    // Redirects are rejected even for public GETs so credentials can never cross a host boundary.
    if (!Number.isInteger(status) || status < 200 || status >= 300) {
      const error = transferFailure(status >= 300 && status < 400 ? 'redirect-rejected' : 'http-status', status >= 300 && status < 400 ? '服务器重定向已拒绝' : `服务器请求失败（HTTP ${Number.isInteger(status) ? status : 0}）`, details({ status }))
      error.status = status
      if (Number.isInteger(status) && status >= 400 && status <= 599 && isCosMultipartRequest(input, url)) {
        Object.assign(failureDetails.get(error), await readCosErrorDiagnostic(response, bodyTimeoutMs))
      }
      throw error
    }
    const headers = Object.fromEntries(Object.entries(response.headers || {}).map(([key, value]) => [key.toLowerCase(), value]))
    if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') throw new Error('服务器返回了不支持的压缩正文')
    const declaredBytes = parseContentLength(headers)
    responseDeclaredBytes = declaredBytes
    if (declaredBytes !== null && declaredBytes > maxBytes) throw transferFailure('response-too-large', '下载内容超过大小上限', details())
    if (input.expectedEtag !== undefined && headers.etag !== input.expectedEtag) throw transferFailure('etag-changed', '下载期间上游 ETag 发生变化', details())
    if (input.expectedBytes !== undefined && declaredBytes !== null && declaredBytes !== input.expectedBytes) throw transferFailure('size-mismatch', '下载文件大小与预期不一致', details())
    if (input.method === 'HEAD') {
      response.resume()
      return { bytes: declaredBytes, etag: headers.etag, lastModified: headers['last-modified'], contentType: headers['content-type'], headers, status }
    }
    phase = 'response-body'
    transferredBytes = 0
    bodyTimer = setTimeout(() => {
      timerError = transferFailure('response-body-timeout', '网络请求读取正文超时', details())
      response.destroy(timerError)
      request.destroy()
    }, bodyTimeoutMs)
    const hashes = { sha256: crypto.createHash('sha256'), sha512: crypto.createHash('sha512'), md5: crypto.createHash('md5') }
    const chunks = []
    let bytes = 0
    const sink = new Writable({
      write(chunk, encoding, callback) {
        bytes += chunk.length
        transferredBytes = bytes
        if (bytes > maxBytes) return callback(transferFailure('response-too-large', '下载内容超过大小上限', details()))
        reportProgress('response-body', bytes, input.expectedBytes ?? declaredBytes)
        for (const hash of Object.values(hashes)) hash.update(chunk)
        if (input.collectBody) chunks.push(chunk)
        if (input.output) input.output.write(chunk, callback)
        else callback()
      },
      final(callback) {
        if (input.output) input.output.end(callback)
        else callback()
      },
    })
    if (input.output) input.output.on('error', () => sink.destroy(new Error('写入下载文件失败')))
    try { await pipeline(response, sink) } catch (error) {
      if (timerError) throw timerError
      if (failureDetails.get(error)?.code === 'response-too-large') throw error
      throw networkFailure(error, details())
    }
    if (uploadError) throw uploadError
    if (declaredBytes !== null && bytes !== declaredBytes) throw transferFailure('size-mismatch', '下载正文大小与响应头不一致', details({ expectedBytes: declaredBytes }))
    if (input.expectedBytes !== undefined && bytes !== input.expectedBytes) throw transferFailure('size-mismatch', '下载文件大小与预期不一致', details())
    const result = { bytes, sha256: hashes.sha256.digest('hex'), sha512: hashes.sha512.digest('base64'), md5Base64: hashes.md5.digest('base64'), headers, etag: headers.etag, status }
    if (input.expectedSha256 !== undefined && result.sha256 !== input.expectedSha256) throw transferFailure('digest-mismatch', '下载文件 SHA256 与预期不一致', details())
    reportProgress('complete', bytes, input.expectedBytes ?? declaredBytes, true)
    if (input.collectBody) result.body = Buffer.concat(chunks)
    return result
  } finally {
    clearTimeout(headerTimer)
    clearTimeout(bodyTimer)
    if (response && !response.complete) response.destroy()
    if (request) request.destroy()
    if (input.body && typeof input.body.destroy === 'function') input.body.destroy()
  }
}

async function assertSafePath(filePath, requireFile) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new Error('文件路径必须是绝对路径')
  const resolved = path.resolve(filePath)
  const root = path.parse(resolved).root
  const components = resolved.slice(root.length).split(path.sep).filter(Boolean)
  let current = root
  for (let index = 0; index < components.length; index += 1) {
    current = path.join(current, components[index])
    const last = index === components.length - 1
    let stat
    try { stat = await fsp.lstat(current) } catch (error) {
      if (last && !requireFile && error.code === 'ENOENT') return resolved
      throw new Error('文件路径不存在或不可访问')
    }
    if (stat.isSymbolicLink() || (!last && !stat.isDirectory())) throw new Error('文件路径包含链接或不安全目录')
    if (last && (!stat.isFile() || stat.nlink !== 1)) throw new Error('文件必须是单链接普通文件')
  }
  return resolved
}

async function openRegularFile(filePath, maxBytes) {
  const resolved = await assertSafePath(filePath, true)
  let handle
  try {
    handle = await fsp.open(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    const stat = await handle.stat()
    const current = await fsp.lstat(resolved)
    if (!stat.isFile() || stat.nlink !== 1 || current.isSymbolicLink() || stat.dev !== current.dev || stat.ino !== current.ino || stat.size > maxBytes) {
      throw new Error('文件安全性或大小校验失败')
    }
    return { handle, stat }
  } catch {
    if (handle) await handle.close().catch(() => {})
    throw new Error('文件安全性或大小校验失败')
  }
}

async function readFileChunks(filePath, maxBytes, consume) {
  const opened = await openRegularFile(filePath, maxBytes)
  let bytes = 0
  try {
    const buffer = Buffer.alloc(1024 * 1024)
    while (true) {
      const read = await opened.handle.read(buffer, 0, buffer.length, bytes)
      if (!read.bytesRead) break
      bytes += read.bytesRead
      if (bytes > maxBytes) throw new Error('文件超过大小上限')
      consume(buffer.subarray(0, read.bytesRead))
    }
    const after = await opened.handle.stat()
    if (bytes !== opened.stat.size || after.size !== opened.stat.size || after.mtimeMs !== opened.stat.mtimeMs || after.ctimeMs !== opened.stat.ctimeMs || after.nlink !== 1) {
      throw new Error('读取期间文件发生变化')
    }
    return bytes
  } finally {
    await opened.handle.close()
  }
}

async function hashFile(filePath, { maxBytes = MAX_FILE_BYTES } = {}) {
  validateByteLimit(maxBytes)
  const sha256 = crypto.createHash('sha256')
  const sha512 = crypto.createHash('sha512')
  const md5 = crypto.createHash('md5')
  const bytes = await readFileChunks(filePath, maxBytes, chunk => {
    sha256.update(chunk)
    sha512.update(chunk)
    md5.update(chunk)
  })
  return { bytes, sha256: sha256.digest('hex'), sha512: sha512.digest('base64'), md5Base64: md5.digest('base64') }
}

async function readBoundedRegularFile(filePath, { maxBytes = MAX_JSON_BYTES } = {}) {
  validateByteLimit(maxBytes)
  const chunks = []
  await readFileChunks(filePath, maxBytes, chunk => chunks.push(Buffer.from(chunk)))
  return Buffer.concat(chunks)
}

// Downloads write through the FileHandle so it stays the descriptor's only owner. A WriteStream
// given the raw fd still closes it on destroy() (autoClose only skips the automatic close) and
// raced handle.close(): the loser threw EBADF from a stream nobody listened to yet, or closed a
// descriptor number the process had already handed to another file. FileHandle.close() waits
// for in-flight writes and closes once.
function createFileHandleWriter(handle) {
  return new Writable({
    write(chunk, encoding, callback) {
      writeFully(handle, chunk).then(() => callback(), callback)
    },
  })
}

async function writeFully(handle, chunk) {
  for (let offset = 0; offset < chunk.length;) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
    if (!bytesWritten) throw new Error('写入下载文件失败')
    offset += bytesWritten
  }
}

async function downloadResource(input, options = {}) {
  validateResourceUrl(input.url, input.allowedHosts)
  await assertSafePath(input.filePath, false)
  const temporaryPath = `${input.filePath}.partial-${crypto.randomUUID()}`
  let handle
  let output
  try {
    handle = await fsp.open(temporaryPath, 'wx', 0o600)
    output = createFileHandleWriter(handle)
    const result = await performRequest({ ...input, output }, options)
    await handle.sync()
    await handle.close()
    handle = null
    // link() atomically refuses an existing destination, including a symlink raced into place.
    await fsp.link(temporaryPath, input.filePath)
    return result
  } finally {
    if (output) output.destroy()
    if (handle) await handle.close().catch(() => {})
    await fsp.unlink(temporaryPath).catch(() => {})
  }
}

async function inspectResource(input, options = {}) {
  return performRequest({ ...input, method: 'HEAD' }, options)
}

async function fetchJson(input, options = {}) {
  let result
  try { result = await performRequest({ ...input, collectBody: true, maxBytes: input.maxBytes === undefined ? MAX_JSON_BYTES : input.maxBytes }, options) } catch (error) {
    if (input.missingOk && error.status === 404) return null
    throw error
  }
  try { return JSON.parse(result.body.toString('utf8')) } catch { throw new Error('服务器返回的 JSON 不合法') }
}

async function fetchText(input, options = {}) {
  const result = await performRequest({ ...input, collectBody: true, maxBytes: input.maxBytes === undefined ? MAX_JSON_BYTES : input.maxBytes }, options)
  return result.body.toString('utf8')
}

function contentTypesMatch(actual, expected, accepted = []) {
  const normalize = value => typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() : ''
  const actualType = normalize(actual)
  const expectedType = normalize(expected)
  if (actualType === expectedType || accepted.some(type => normalize(type) === actualType)) return true
  return ['text/xml', 'application/xml'].includes(actualType) && ['text/xml', 'application/xml'].includes(expectedType)
}

// 只有各同步作业自己的那份清单能覆盖写；安装包一律按内容命名、带 x-cos-forbid-overwrite，传上去就换不掉。
// 新加同步作业要把它的清单加进来：各作业自己的测试用假桶碰不到这里，漏了只会在第一次真跑时失败（#2149），
// 所以 cos-sync-utils.test.cjs 的两条 pointer contract 用例逐个脚本核对。
// 这几份也是存储桶上锁（私有读）以后仍然公开的清单，同步读它们不带凭证，见 createCosStore 的 readHeaders。
const OVERWRITABLE_POINTER_KEYS = Object.freeze([
  'xingmang/latest.json',
  // 历史站那套星芒（0.2.27 起）另一份下载清单，教程站 docs-sub 读它。
  'xingmang/api/latest.json',
  'chatgpt/latest.json',
  'xingmang/offline/claude/latest.json',
  'xingmang/offline/codex-plugins/latest.json',
  'xingmang/offline/grok/latest.json',
  // Antigravity 命令行在 Windows、Mac 两台机器上各写各的，所以是两份。
  'xingmang/offline/antigravity-cli/windows.json',
  'xingmang/offline/antigravity-cli/macos.json',
  // Antigravity 桌面端同样两台机器各写一份。
  'xingmang/offline/antigravity-desktop/windows.json',
  'xingmang/offline/antigravity-desktop/macos.json',
])

function validatePublicationOptions(key, input) {
  if (typeof input.contentType !== 'string' || !/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+(?:; charset=utf-8)?$/.test(input.contentType)) throw new Error('上传 Content-Type 不合法')
  if (input.cacheControl !== undefined && (typeof input.cacheControl !== 'string' || input.cacheControl.length > 128 || /[\r\n]/.test(input.cacheControl))) throw new Error('上传缓存配置不合法')
  if (input.overwrite && !OVERWRITABLE_POINTER_KEYS.includes(key)) throw new Error('仅允许覆盖固定的 latest 指针')
  if (input.ifMatch !== undefined || input.ifNoneMatch !== undefined) throw new Error('COS 目标条件写入尚未验证，不能使用条件头')
}

function createCosStore(configuration, options = {}) {
  const config = readCosConfiguration({ COS_BUCKET: configuration.bucket, COS_REGION: configuration.region, COS_SECRET_ID: configuration.secretId, COS_SECRET_KEY: configuration.secretKey })
  const multipart = readMultipartOptions({ XINGMANG_COS_MULTIPART_ENABLED: configuration.multipart?.enabled === true ? 'true' : 'false', XINGMANG_COS_MULTIPART_CONCURRENCY: configuration.multipart?.concurrency })
  const multipartMinBytes = readMultipartMinBytes(options.multipartMinBytes)
  const host = new URL(config.publicBaseUrl).hostname
  // Global acceleration only changes where bytes are written. Every readback
  // keeps using the regional address that customers download from.
  const uploadHost = configuration.accelerate === true ? `${config.bucket}.cos.accelerate.myqcloud.com` : host
  const pacing = { sleep: options.sleep, random: options.random }

  function objectPath(key) {
    validateObjectKey(key)
    return key.split('/').map(encodeComponent).join('/')
  }

  function publicUrl(key) {
    return `${config.publicBaseUrl}/${objectPath(key)}`
  }

  function uploadUrl(key) {
    return new URL(`https://${uploadHost}/${objectPath(key)}`)
  }

  // 存储桶要改成私有读（只留各份清单公开，见 OVERWRITABLE_POINTER_KEYS）：上锁以后安装包只有带凭证才读得到，
  // 回读不带凭证，上锁当天所有同步都会红。所以每次读都照它将来的读者那样读：那几份清单客户端和教程站都不带
  // 凭证读，照旧匿名，顺带核住「上锁以后客户还读得到」；其余一律带同步密钥签名。签名在每次尝试里现算，重试
  // 不会拿一份过期签名；只签 host，跟客户下载用的是同一个上海地址。
  function readHeaders(key, method) {
    if (OVERWRITABLE_POINTER_KEYS.includes(key)) return undefined
    const headers = { host }
    headers.authorization = buildCosAuthorization({ secretId: config.secretId, secretKey: config.secretKey, method, pathname: decodeURIComponent(new URL(publicUrl(key)).pathname), headers, now: options.now ? options.now() : Math.floor(Date.now() / 1000) })
    return headers
  }

  function reportRetry(input) {
    return function ({ attempt, delayMs, error }) {
      if (typeof input.onRetry === 'function') input.onRetry({ attempt, delayMs, error })
    }
  }

  function read(operation, input) {
    return retryTransfer(operation, { policy: RETRY_POLICIES.read, shouldRetry: isTransientTransferFailure, onRetry: reportRetry(input), ...pacing })
  }

  async function inspect(key, input = {}) {
    try {
      const result = await read(function () { return inspectResource({ url: publicUrl(key), allowedHosts: [host], maxBytes: MAX_FILE_BYTES, headers: readHeaders(key, 'HEAD') }, options) }, input)
      return { bytes: result.bytes, etag: result.etag, contentType: result.contentType, sha256: result.headers['x-cos-meta-sha256'] }
    } catch (error) {
      if (error.status === 404) return null
      throw error
    }
  }

  async function readJson(key, input = {}) {
    return read(function () { return fetchJson({ url: publicUrl(key), allowedHosts: [host], missingOk: true, headers: readHeaders(key, 'GET') }, options) }, input)
  }

  async function verify(key, hash, input) {
    const result = await read(function () {
      return performRequest({ url: publicUrl(key), allowedHosts: [host], headers: readHeaders(key, 'GET'), maxBytes: hash.bytes, expectedBytes: hash.bytes, expectedSha256: hash.sha256, onProgress: input.onProgress }, options)
    }, input)
    if (!contentTypesMatch(result.headers['content-type'], input.contentType, input.acceptedContentTypes)) throw new Error('COS 文件的 Content-Type 与预期不一致')
    return { key, url: publicUrl(key), bytes: hash.bytes, sha256: hash.sha256, contentType: result.headers['content-type'], etag: result.etag }
  }

  // A write is repeated only once it is proven not to have happened. After a
  // transient PUT failure, an immutable object that the full signed readback
  // reports missing (404) is still absent, and x-cos-forbid-overwrite turns a
  // late landing of the first PUT into a refusal rather than a replacement.
  // The mutable latest pointer is repeated only when the request never left
  // the runner, because its previous content always reads back as a mismatch.
  function canRepeatPut(input, error) {
    const details = failureDetails.get(error)
    if (details?.code !== 'cos-upload-unconfirmed') return false
    if (input.overwrite) return isUndeliveredRequestFailure(details.put)
    return isTransientTransferFailure(details.put) && failureDetails.get(details.readback)?.status === 404
  }

  async function publish(key, hash, createBody, input) {
    validateObjectKey(key)
    validatePublicationOptions(key, input)
    const existing = await inspect(key, input)
    if (existing && !input.overwrite) return verify(key, hash, input)
    const url = uploadUrl(key)
    return retryTransfer(async function () {
      const headers = {
        host: uploadHost,
        'content-length': String(hash.bytes),
        'content-md5': hash.md5Base64,
        'content-type': input.contentType,
        'x-cos-meta-sha256': hash.sha256,
        'cache-control': input.cacheControl || (input.overwrite ? 'no-cache' : 'public, max-age=31536000, immutable'),
      }
      if (!input.overwrite) headers['x-cos-forbid-overwrite'] = 'true'
      headers.authorization = buildCosAuthorization({ secretId: config.secretId, secretKey: config.secretKey, method: 'PUT', pathname: decodeURIComponent(url.pathname), headers, now: options.now ? options.now() : Math.floor(Date.now() / 1000) })
      let putError
      try {
        await performRequest({ url: url.href, allowedHosts: [uploadHost], method: 'PUT', headers, body: await createBody(), uploadBytes: hash.bytes, onProgress: input.onProgress, maxBytes: MAX_JSON_BYTES }, options)
      } catch (error) { putError = error }
      // A lost PUT response does not justify another write: first read the complete object back.
      try { return await verify(key, hash, input) } catch (readbackError) {
        if (putError) throw transferFailure('cos-upload-unconfirmed', 'COS 上传未确认成功；已尝试读取核验，请检查远程状态后再重试', { put: putError, readback: readbackError })
        throw transferFailure('cos-readback-failed', 'COS 上传后的完整回读核验失败，请检查远程状态', { readback: readbackError })
      }
    }, { policy: RETRY_POLICIES.write, shouldRetry: function (error) { return canRepeatPut(input, error) }, onRetry: reportRetry(input), ...pacing })
  }

  async function publishFile(key, filePath, input) {
    const hash = await hashFile(filePath)
    if (input.expectedBytes !== undefined && hash.bytes !== input.expectedBytes) throw new Error('上传文件大小与预校验结果不一致')
    if (input.expectedSha256 !== undefined && hash.sha256 !== input.expectedSha256) throw new Error('上传文件 SHA256 与预校验结果不一致')
    if (multipart.enabled && !input.overwrite && hash.bytes >= multipartMinBytes) return publishMultipartFile(key, filePath, hash, input)
    return publish(key, hash, async () => {
      const opened = await openRegularFile(filePath, MAX_FILE_BYTES)
      if (opened.stat.size !== hash.bytes) {
        await opened.handle.close()
        throw new Error('上传前文件发生变化')
      }
      if (!hash.bytes) {
        await opened.handle.close()
        return Buffer.alloc(0)
      }
      // Bound upload reads to the hashed length even if another process grows the source file.
      return opened.handle.createReadStream({ start: 0, end: hash.bytes - 1, autoClose: true })
    }, input)
  }

  async function publishMultipartFile(key, filePath, hash, input) {
    validateObjectKey(key)
    validatePublicationOptions(key, input)
    if (await inspect(key, input)) return verify(key, hash, input)
    const opened = await openRegularFile(filePath, MAX_FILE_BYTES)
    let uploadError
    try {
      await uploadMultipart({ handle: opened.handle, stat: opened.stat, hash, bucket: config.bucket, key, concurrency: multipart.concurrency,
        shouldRetry: shouldRetryMultipart, deadlineMs: options.multipartDeadlineMs, onRetry: reportRetry(input), ...pacing,
        failure: function (error, multipartState, abort) { return transferFailure('cos-multipart-unconfirmed', 'COS 分块上传未确认；请核对远程状态', { put: error, multipartState, abort }) },
        onPartCommitted: function (transferredBytes) { input.onProgress?.({ method: 'PUT', phase: 'upload-body', transferredBytes, expectedBytes: hash.bytes }) },
        request: async function (operation, method, query, body) {
          const url = uploadUrl(key)
          url.search = Object.entries(query).map(([name, value]) => `${encodeComponent(name)}=${encodeComponent(value)}`).join('&')
          const headers = { host: uploadHost, 'content-length': String(body.length) }
          if (operation !== 'abort') {
            headers['content-type'] = operation === 'init' ? input.contentType : operation === 'complete' ? 'application/xml' : 'application/octet-stream'
            headers['content-md5'] = crypto.createHash('md5').update(body).digest('base64')
          }
          if (operation === 'init') {
            headers['x-cos-meta-sha256'] = hash.sha256
            headers['cache-control'] = input.cacheControl || 'public, max-age=31536000, immutable'
          }
          if (operation === 'init' || operation === 'complete') headers['x-cos-forbid-overwrite'] = 'true'
          if (operation === 'part') headers['x-cos-psize-max'] = String(PART_BYTES)
          headers.authorization = buildCosAuthorization({ secretId: config.secretId, secretKey: config.secretKey, method, pathname: decodeURIComponent(url.pathname), query, headers, now: options.now ? options.now() : Math.floor(Date.now() / 1000) })
          try {
            const result = await performRequest({ url: url.href, allowedHosts: [uploadHost], method, headers, body, uploadBytes: body.length, maxBytes: MAX_XML_BYTES, collectBody: true, multipartOperation: operation }, { ...options, headerTimeoutMs: operation === 'part' ? Math.min(options.headerTimeoutMs ?? 6 * 60 * 1000, 6 * 60 * 1000) : options.headerTimeoutMs, bodyTimeoutMs: Math.min(options.bodyTimeoutMs ?? (operation === 'complete' ? 10 * 60 * 1000 : 30000), operation === 'complete' ? 10 * 60 * 1000 : 30000) })
            if (operation === 'abort' && (result.status !== 204 || result.bytes !== 0)) throw new Error('COS 分块中止响应无效')
            return result
          } catch (error) {
            // An already-finished owned upload session may respond 404 to abort.
            if (operation === 'abort' && error.status === 404) return null
            throw error
          }
        },
      })
    } catch (error) { uploadError = error } finally { await opened.handle.close().catch(() => {}) }
    // Complete can return 200 before merging finishes, or lose its final reply.
    // A second complete is only sent when the first provably never reached
    // COS; there is never a rollback, and never an abort after complete.
    try { return await verify(key, hash, input) } catch (readbackError) {
      if (uploadError) throw transferFailure('cos-upload-unconfirmed', 'COS 分块上传未确认成功；已尝试完整回读，请核对远程状态', { put: uploadError, readback: readbackError })
      throw transferFailure('cos-readback-failed', 'COS 分块上传后的完整回读核验失败', { readback: readbackError })
    }
  }

  async function publishJson(key, value, input = {}) {
    const body = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    if (body.length > MAX_JSON_BYTES) throw new Error('JSON 清单超过大小上限')
    const hash = { bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex'), md5Base64: crypto.createHash('md5').update(body).digest('base64') }
    return publish(key, hash, async () => body, { ...input, contentType: 'application/json' })
  }

  // A read-only counterpart of publishFile for objects that must already be
  // published: a missing object is a failure here, never a reason to upload.
  async function verifyFile(key, input) {
    validateObjectKey(key)
    if (!Number.isSafeInteger(input.expectedBytes) || input.expectedBytes < 0
      || typeof input.expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedSha256)) {
      throw new Error('核对 COS 文件必须给出预期大小和 SHA256')
    }
    if (!await inspect(key, input)) throw new Error('COS 上没有这个文件；只核对、不上传')
    return verify(key, { bytes: input.expectedBytes, sha256: input.expectedSha256 }, input)
  }

  return { publicUrl, inspect, readJson, publishFile, publishJson, verifyFile }
}

module.exports = {
  MAX_FILE_BYTES,
  buildCosAuthorization,
  buildCosSigningMaterial,
  checkFailure,
  createCosStore,
  downloadResource,
  fetchJson,
  fetchText,
  hashFile,
  inspectResource,
  isTransientTransferFailure,
  observedArchitectures,
  observedProcessFailure,
  readBoundedRegularFile,
  readCosConfiguration,
  readCosLocation,
  safeSyncFailure,
  validateObjectKey,
}
