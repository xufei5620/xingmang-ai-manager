import { describe, expect, it } from 'vitest'
import {
  classifyNetworkFailure,
  isHtmlContentType,
  isNetworkAuthenticationFailure,
  isNetworkAuthenticationResponse,
  isProxyAuthFailure,
  isTlsHandshakeFailure,
  isJsonContentType,
  isServiceUnavailableResponse,
  matchNetworkFailureMessage,
  networkAuthenticationMessage,
  networkFailureCode,
  networkFailureMessages,
  networkFailureReasonForMessage,
  parsesAsJsonObject,
  proxyAuthRequiredMessage,
  proxyAuthRequiredStatus,
  resolveNetworkFailureMessage,
  updateNetworkFailureMessages,
  type NetworkFailureReason,
} from './network-failure'

const chromiumFailures: [string, NetworkFailureReason][] = [
  ['net::ERR_NAME_NOT_RESOLVED', 'dns'],
  ['net::ERR_CERT_AUTHORITY_INVALID', 'tls'],
  ['net::ERR_CERT_DATE_INVALID', 'certDate'],
  ['net::ERR_SSL_PROTOCOL_ERROR', 'refused'],
  ['net::ERR_QUIC_HANDSHAKE_FAILED', 'refused'],
  ['net::ERR_CONNECTION_REFUSED', 'refused'],
  ['net::ERR_CONNECTION_RESET', 'refused'],
  ['net::ERR_EMPTY_RESPONSE', 'refused'],
  ['net::ERR_CONNECTION_TIMED_OUT', 'timeout'],
  ['net::ERR_INTERNET_DISCONNECTED', 'offline'],
  ['net::ERR_PROXY_CONNECTION_FAILED', 'proxy'],
  ['net::ERR_TUNNEL_CONNECTION_FAILED', 'proxy'],
  ['net::ERR_UNSAFE_REDIRECT', 'intercepted'],
  ['net::ERR_TOO_MANY_REDIRECTS', 'intercepted'],
]

const nodeFailures: [string, NetworkFailureReason][] = [
  ['ENOTFOUND', 'dns'],
  ['EAI_AGAIN', 'dns'],
  ['ECONNREFUSED', 'refused'],
  ['ECONNRESET', 'refused'],
  ['ETIMEDOUT', 'timeout'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'tls'],
  ['CERT_HAS_EXPIRED', 'certDate'],
  ['ENETUNREACH', 'offline'],
]

describe('network authentication notices', () => {
  it('keeps the trusted notice intact without treating it as proof the request was never sent', () => {
    const notice = '当前网络需要先登录认证，或请求被网络拦截。请先在浏览器中完成上网认证，或检查「网络设置」。'
    expect(matchNetworkFailureMessage(notice)).toBe(notice)
    expect(networkAuthenticationMessage).toBe(notice)
    expect(matchNetworkFailureMessage(notice + '提交结果不明确，请勿立即重复提交。')).toBeNull()
    expect(isProxyAuthFailure(notice)).toBe(false)
    expect(classifyNetworkFailure(notice)).toBeNull()
  })

  it('recognizes proxy challenges and login pages on endpoints expecting data', () => {
    expect(isNetworkAuthenticationResponse(407)).toBe(true)
    for (const status of [301, 302, 303, 307, 308]) expect(isNetworkAuthenticationResponse(status)).toBe(true)
    expect(isNetworkAuthenticationResponse(200, 'text/html; charset=UTF-8')).toBe(true)
    expect(isNetworkAuthenticationResponse(401, 'APPLICATION/XHTML+XML')).toBe(true)
    expect(isNetworkAuthenticationResponse(403, null, '\uFEFF  <!doctype html><html>')).toBe(true)
    expect(isNetworkAuthenticationResponse(200, 'text/plain', '\n<HTML lang="zh">')).toBe(true)
  })

  it('distinguishes a refused redirect or proxy challenge from a generic network failure', () => {
    expect(isNetworkAuthenticationFailure(new Error('net::ERR_PROXY_AUTH_UNSUPPORTED'))).toBe(true)
    expect(isNetworkAuthenticationFailure({ cause: new Error('Redirect was cancelled') })).toBe(true)
    expect(isNetworkAuthenticationFailure(new Error('net::ERR_TUNNEL_CONNECTION_FAILED'))).toBe(false)
    expect(isNetworkAuthenticationFailure(new Error('net::ERR_CONNECTION_RESET'))).toBe(false)
  })

  it('does not mistake application errors, maintenance or text mentioning HTML for a login page', () => {
    for (const status of [200, 401, 403]) {
      expect(isNetworkAuthenticationResponse(status, 'application/json', '{"message":"<html>"}')).toBe(false)
    }
    for (const status of [304, 404, 429, 502, 503]) {
      expect(isNetworkAuthenticationResponse(status, 'text/html', '<html>')).toBe(false)
    }
    expect(isNetworkAuthenticationResponse(200, 'text/event-stream', 'data: <html>')).toBe(false)
    expect(isNetworkAuthenticationResponse(200, null, '<htmlish>')).toBe(false)
  })
})

describe('restricted network failure classification', () => {
  it.each(chromiumFailures)('reads the Chromium net error %s as %s', (message, reason) => {
    expect(classifyNetworkFailure(new Error(message))).toBe(reason)
  })

  it.each(nodeFailures)('reads the Node error code %s as %s', (code, reason) => {
    expect(classifyNetworkFailure(Object.assign(new Error('request failed'), { code }))).toBe(reason)
  })

  // npm 走 OpenSSL，说的是散句不是 errno：公司网关换掉证书时，装 CLI 这条路上
  // 拿到的原文长这样。只认 errno 会让同一个网关在账号那侧认得出、安装那侧认不出。
  it.each([
    'request to https://registry.npmjs.org/@anthropic-ai%2fclaude-code failed, reason: self signed certificate in certificate chain',
    'unable to get local issuer certificate',
    'unable to verify the first certificate',
  ])('reads the OpenSSL wording npm prints as a replaced certificate: %s', (message) => {
    expect(classifyNetworkFailure(new Error(message))).toBe('tls')
  })

  // 日期类是同一批错误码里唯一「跟网络无关」的一类：证书过没过期是拿本机时钟比出来
  // 的，所以它要在 tls 之前被截走，否则用户拿到的是一句「换一个网络再试」。
  it.each([
    'net::ERR_CERT_DATE_INVALID',
    'request to https://registry.npmjs.org/@anthropic-ai%2fclaude-code failed, reason: certificate has expired',
    'certificate is not yet valid',
    'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID',
  ])('reads a certificate whose dates do not line up as a clock problem: %s', (message) => {
    expect(classifyNetworkFailure(new Error(message))).toBe('certDate')
  })

  // 新增一类只许截走日期那几句，别的证书失败必须还在 tls。握手失败拆出去（#1060）也不许带走
  // 任何一种证书对不上：签发者不认、主机名不符、钉住的公钥不在链上、证书中途换了。
  it.each([
    'net::ERR_CERT_AUTHORITY_INVALID',
    'net::ERR_CERT_COMMON_NAME_INVALID',
    'net::ERR_CERTIFICATE_TRANSPARENCY_REQUIRED',
    'net::ERR_SSL_PINNED_KEY_NOT_IN_CERT_CHAIN',
    'net::ERR_SSL_SERVER_CERT_CHANGED',
    'net::ERR_SSL_SERVER_CERT_BAD_FORMAT',
    'net::ERR_SSL_BAD_PEER_PUBLIC_KEY',
    'net::ERR_SSL_KEY_USAGE_INCOMPATIBLE',
    'net::ERR_TLS13_DOWNGRADE_DETECTED',
    'net::ERR_BAD_SSL_CLIENT_AUTH_CERT',
    "Error [ERR_TLS_CERT_ALTNAME_INVALID]: Hostname/IP does not match certificate's altnames",
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'self signed certificate in certificate chain',
    'unable to get local issuer certificate',
  ])('leaves every other certificate failure on the replaced-certificate answer: %s', (message) => {
    expect(classifyNetworkFailure(new Error(message))).toBe('tls')
    expect(isTlsHandshakeFailure(new Error(message))).toBe(false)
  })

  it('reads a Node hostname mismatch carried on the error code as a replaced certificate', () => {
    expect(classifyNetworkFailure(Object.assign(new Error('request failed'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }))).toBe('tls')
  })

  // 网络把握手掐断不是证书被换了（#1060）：跟连接被重置说同一句，不叫人别输密码。
  it.each([
    'net::ERR_SSL_PROTOCOL_ERROR',
    'net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH',
    'net::ERR_SSL_VERSION_INTERFERENCE',
    'net::ERR_SSL_HANDSHAKE_NOT_COMPLETED',
    'net::ERR_QUIC_HANDSHAKE_FAILED',
  ])('reads a handshake the network cut as a cut connection, not a replaced certificate: %s', (message) => {
    const error = new TypeError('fetch failed', { cause: new Error(message) })
    expect(classifyNetworkFailure(error)).toBe('refused')
    expect(isTlsHandshakeFailure(error)).toBe(true)
    expect(networkFailureMessages.refused).not.toContain('密码')
  })

  it.each(['ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE', 'ERR_TLS_HANDSHAKE_TIMEOUT'])(
    'reads the Node handshake code %s as a cut connection',
    (code) => {
      const error = Object.assign(new Error('request failed'), { code })
      expect(classifyNetworkFailure(error)).toBe('refused')
      expect(isTlsHandshakeFailure(error)).toBe(true)
    },
  )

  it('tells a cut handshake apart from the other ways a connection gets cut', () => {
    expect(isTlsHandshakeFailure(new Error('net::ERR_CONNECTION_RESET'))).toBe(false)
    expect(isTlsHandshakeFailure(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(false)
    expect(isTlsHandshakeFailure(new Error('net::ERR_CERT_DATE_INVALID'))).toBe(false)
    // 主进程写好的那句中文看不出是哪一种。
    expect(isTlsHandshakeFailure(new Error(networkFailureMessages.refused))).toBe(false)
    expect(isTlsHandshakeFailure(null)).toBe(false)
    expect(isTlsHandshakeFailure('')).toBe(false)
  })

  // 拆出来以后它仍排在 tls 原来的位置：比代理、解析、门户、断网几行都先认。
  it('keeps a cut handshake ahead of the rows the certificate row used to beat', () => {
    expect(classifyNetworkFailure(new Error('net::ERR_SSL_PROTOCOL_ERROR net::ERR_PROXY_CONNECTION_FAILED'))).toBe('refused')
    expect(isTlsHandshakeFailure(new Error('net::ERR_SSL_PROTOCOL_ERROR net::ERR_NETWORK_CHANGED'))).toBe(true)
    expect(classifyNetworkFailure(new Error('net::ERR_SSL_PROTOCOL_ERROR net::ERR_CERT_AUTHORITY_INVALID'))).toBe('tls')
  })

  it('reaches the real reason through the cause chain fetch wraps it in', () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
    expect(classifyNetworkFailure(new TypeError('fetch failed', { cause }))).toBe('dns')
    expect(classifyNetworkFailure({ cause: { cause: new Error('net::ERR_CERT_DATE_INVALID') } })).toBe('certDate')
  })

  // 门户劫持是受限网络里唯一一类「请求成功地到了别的地方」的失败。要求
  // redirect:'error' 的调用方看不到那个 3xx：undici 把它变成 fetch failed，真正
  // 的原因只在 cause 的 'unexpected redirect' 这句里。
  it('reads the redirect undici refuses under redirect:error as a captive portal', () => {
    expect(classifyNetworkFailure(new TypeError('fetch failed', { cause: new Error('unexpected redirect') })))
      .toBe('intercepted')
  })

  // Electron 的 net.fetch 在 redirect:'manual' 下不交回 opaqueredirect，碰到跳转直接
  // 报这一句（#1064）。账号和中转请求都是这么发的，认不出来就既没有中文也不退回备用线路。
  it('reads the redirect Electron net.fetch gives up on under redirect:manual as a captive portal', () => {
    expect(classifyNetworkFailure(new Error('Redirect was cancelled'))).toBe('intercepted')
    expect(classifyNetworkFailure(new TypeError('fetch failed', { cause: new Error('Redirect was cancelled') }))).toBe('intercepted')
  })

  // 查模型、画图、读状态文件用的是 redirect:'error'，Electron 的 net.fetch 碰到跳转报的是这一句
  // （#1157 第 5 条）。认不出来就英文原样给客户，也不报给线路那边。
  it('reads the redirect Electron net.fetch refuses under redirect:error as a captive portal', () => {
    expect(classifyNetworkFailure(new Error('Attempted to redirect, but redirect policy was \'error\''))).toBe('intercepted')
    expect(classifyNetworkFailure(new TypeError('fetch failed', { cause: new Error('Attempted to redirect, but redirect policy was \'error\'') })))
      .toBe('intercepted')
  })

  it('stops walking causes instead of following a cycle', () => {
    const outer: { message: string; cause?: unknown } = { message: 'outer' }
    outer.cause = outer
    expect(classifyNetworkFailure(outer)).toBeNull()
  })

  it('answers null for a failure that is not about the network', () => {
    expect(classifyNetworkFailure(new Error('账号或密码错误，请检查后重试'))).toBeNull()
    expect(classifyNetworkFailure(new Error(''))).toBeNull()
    expect(classifyNetworkFailure(null)).toBeNull()
    expect(classifyNetworkFailure(undefined)).toBeNull()
    expect(classifyNetworkFailure(42)).toBeNull()
  })

  it('prefers the certificate answer when an interception also reports a reset', () => {
    expect(classifyNetworkFailure(new Error('net::ERR_CERT_AUTHORITY_INVALID ECONNRESET'))).toBe('tls')
    expect(classifyNetworkFailure(new Error('net::ERR_SSL_PROTOCOL_ERROR ECONNRESET'))).toBe('refused')
  })

  it('only reads the head of an oversized body so a captured page cannot drive the answer', () => {
    const padded = `${'x'.repeat(4_000)} net::ERR_NAME_NOT_RESOLVED`
    expect(classifyNetworkFailure(new Error(padded))).toBeNull()
  })
})

describe('network failure codes for the log', () => {
  it('takes the Chromium code out of the message net.fetch throws', () => {
    expect(networkFailureCode(new Error('net::ERR_TUNNEL_CONNECTION_FAILED'))).toBe('ERR_TUNNEL_CONNECTION_FAILED')
    expect(networkFailureCode(new Error('net::ERR_PROXY_CONNECTION_FAILED'))).toBe('ERR_PROXY_CONNECTION_FAILED')
  })

  it('takes the errno a fetch failure carries on its cause', () => {
    expect(networkFailureCode({ cause: { code: 'ECONNREFUSED' } })).toBe('ECONNREFUSED')
    const cause = Object.assign(new Error('getaddrinfo EAI_AGAIN relay.example'), { code: 'EAI_AGAIN' })
    expect(networkFailureCode(new TypeError('fetch failed', { cause }))).toBe('EAI_AGAIN')
  })

  // 页面加载失败时 Electron 把整个地址写进原错误，付款页的地址里带着订单号和签名。
  it('gives the code of a page that failed to load without any of its address', () => {
    const address = 'https://pay.example.com/submit?out_trade_no=XM-1&sign=private-signature'
    const error = Object.assign(new Error(`ERR_NAME_NOT_RESOLVED (-105) loading '${address}'`), {
      errno: -105,
      code: 'ERR_NAME_NOT_RESOLVED',
      url: address,
    })
    expect(networkFailureCode(error)).toBe('ERR_NAME_NOT_RESOLVED')
  })

  it('answers null rather than any of the text when there is no code', () => {
    expect(networkFailureCode(new Error('something unexpected'))).toBeNull()
    // 大写的英文词不是错误码：errno 只认挂在 code 上的那个。
    expect(networkFailureCode(new Error('ERROR proxy refused the request'))).toBeNull()
    expect(networkFailureCode(new Error(networkFailureMessages.proxy))).toBeNull()
    expect(networkFailureCode(null)).toBeNull()
    expect(networkFailureCode(undefined)).toBeNull()
    expect(networkFailureCode(42)).toBeNull()
  })

  it('stops walking causes instead of following a cycle', () => {
    const outer: { message: string; cause?: unknown } = { message: 'outer' }
    outer.cause = outer
    expect(networkFailureCode(outer)).toBeNull()
  })
})

describe('restricted network failure copy', () => {
  it('round-trips every reason through the message the main process throws', () => {
    for (const reason of Object.keys(networkFailureMessages) as NetworkFailureReason[]) {
      const wrapped = `Error invoking remote method 'account:login': Error: ${networkFailureMessages[reason]}（账号登录请求失败）`
      expect(networkFailureReasonForMessage(wrapped)).toBe(reason)
      expect(matchNetworkFailureMessage(wrapped)).toBe(networkFailureMessages[reason])
      expect(classifyNetworkFailure(new Error(wrapped))).toBe(reason)
    }
  })

  it('never names a site, a domain or an internal code in copy the user reads', () => {
    for (const message of Object.values(networkFailureMessages)) {
      expect(message).not.toMatch(/solov|sub2api|new-api|http|ERR_|E[A-Z]{5,}/i)
      expect(message.endsWith('。')).toBe(true)
    }
  })

  it('keeps the update wording off the account subject it does not apply to', () => {
    for (const reason of Object.keys(networkFailureMessages) as NetworkFailureReason[]) {
      const message = updateNetworkFailureMessages[reason]
      // 更新器连的是静态更新目录，既不是账号服务也不涉及输密码；照抄登录那张表
      // 会让一次更新失败读起来像账号出了问题。
      expect(message).not.toMatch(/账号|密码/)
      expect(message).not.toMatch(/solov|sub2api|new-api|http|ERR_|E[A-Z]{5,}/i)
      expect(message.endsWith('。')).toBe(true)
    }
  })

  it('sends the date failure to the system clock before it mentions the network', () => {
    for (const message of [networkFailureMessages.certDate, updateNetworkFailureMessages.certDate]) {
      expect(message).toContain('系统时间')
      // 「换个网络」只能排在对时后面：先换网络就是用户白折腾的那一轮。
      expect(message.indexOf('系统时间')).toBeLessThan(message.indexOf('网络'))
    }
  })

  it('returns null for text this module never wrote', () => {
    expect(matchNetworkFailureMessage('登录没有成功，输入已保留，请稍后重试')).toBeNull()
    expect(matchNetworkFailureMessage(undefined)).toBeNull()
    expect(matchNetworkFailureMessage(new Error(networkFailureMessages.dns))).toBe(networkFailureMessages.dns)
  })
})

describe('a proxy that asks for a user name and password', () => {
  // ERR_PROXY_AUTH_UNSUPPORTED is what Electron 45.1.0 rejects with when the
  // proxy's 407 names a scheme Chromium cannot answer or names none at all.
  const authCodes = ['net::ERR_PROXY_AUTH_UNSUPPORTED', 'net::ERR_PROXY_AUTH_REQUESTED', 'net::ERR_PROXY_AUTH_REQUESTED_WITH_NO_CONNECTION', 'net::ERR_UNEXPECTED_PROXY_AUTH']

  it('recognizes Chromium\'s proxy-auth codes and keeps them in the proxy class', () => {
    for (const code of authCodes) {
      const error = new Error(code)
      expect(classifyNetworkFailure(error)).toBe('proxy')
      expect(isProxyAuthFailure(error)).toBe(true)
      expect(resolveNetworkFailureMessage(error)).toBe(proxyAuthRequiredMessage)
    }
  })

  it('leaves a proxy that is down or refused the tunnel on the old wording', () => {
    // 407 走 https 时最后报的也是 ERR_TUNNEL_CONNECTION_FAILED，单看错误分不出来，要调用方看状态码。
    for (const code of ['net::ERR_PROXY_CONNECTION_FAILED', 'net::ERR_TUNNEL_CONNECTION_FAILED']) {
      expect(isProxyAuthFailure(new Error(code))).toBe(false)
      expect(resolveNetworkFailureMessage(new Error(code))).toBe(networkFailureMessages.proxy)
    }
    expect(proxyAuthRequiredStatus).toBe(407)
    expect(isProxyAuthFailure(new Error(networkFailureMessages.timeout))).toBe(false)
    expect(isProxyAuthFailure(null)).toBe(false)
    expect(isProxyAuthFailure('')).toBe(false)
    expect(resolveNetworkFailureMessage(new Error('本地安全存储不可用'))).toBeNull()
  })

  it('trusts a sentence the main process already wrote over a code trailing behind it', () => {
    expect(isProxyAuthFailure(new Error(`${networkFailureMessages.proxy}（net::ERR_PROXY_AUTH_UNSUPPORTED）`))).toBe(false)
  })

  it('round-trips the sentence across IPC as a proxy failure', () => {
    const wrapped = `Error invoking remote method 'account:get-balance': NewApiNetworkError: ${proxyAuthRequiredMessage}（余额请求失败）`
    expect(networkFailureReasonForMessage(wrapped)).toBe('proxy')
    expect(classifyNetworkFailure(new Error(wrapped))).toBe('proxy')
    expect(isProxyAuthFailure(new Error(wrapped))).toBe(true)
    expect(matchNetworkFailureMessage(wrapped)).toBe(proxyAuthRequiredMessage)
    expect(resolveNetworkFailureMessage(wrapped)).toBe(proxyAuthRequiredMessage)
  })

  it('does not send the user to a proxy app that is already running', () => {
    expect(proxyAuthRequiredMessage).toBe('电脑设置的代理需要账号密码，星芒暂时无法使用该代理，请联系管理员或更换网络。')
    expect(proxyAuthRequiredMessage).not.toMatch(/代理软件|加速|solov|sub2api|new-api|http|ERR_/i)
  })
})

describe('service unavailable responses', () => {
  const html = { get: (name: string) => (name === 'content-type' ? 'text/html' : null) }

  it('recognizes gateway statuses whatever the body says', () => {
    for (const status of [502, 503, 504, 520, 521, 522, 523, 524, 525, 526]) {
      expect([status, isServiceUnavailableResponse({ status, json: true })]).toEqual([status, true])
    }
  })

  it('recognizes any 5xx that answers with something other than JSON', () => {
    expect(isServiceUnavailableResponse({ status: 500, json: false, headers: html })).toBe(true)
    expect(isServiceUnavailableResponse({ status: 500, json: true })).toBe(false)
  })

  it('recognizes an edge challenge on a 403 and nothing else', () => {
    expect(isServiceUnavailableResponse({ status: 403, json: false, headers: new Headers({ 'cf-mitigated': 'challenge' }) })).toBe(true)
    expect(isServiceUnavailableResponse({ status: 403, json: false, headers: new Headers({ server: 'cloudflare' }) })).toBe(true)
    expect(isServiceUnavailableResponse({ status: 403, json: false, bodyText: '<title>Just a moment...</title>' })).toBe(true)
    // new-api 自己的 403（Key 被禁用、额度用完）是 JSON，必须保持原意。
    expect(isServiceUnavailableResponse({ status: 403, json: true, headers: new Headers({ server: 'cloudflare' }) })).toBe(false)
    expect(isServiceUnavailableResponse({ status: 403, json: false })).toBe(false)
  })

  it('never calls a 2xx, a 401 or a 429 an outage', () => {
    // 2xx 回一张网页是门户认证替服务器答了话，与检查页的判法一致。
    for (const status of [200, 204, 401, 404, 429]) {
      expect([status, isServiceUnavailableResponse({ status, json: false, headers: html, bodyText: '<title>Just a moment...</title>' })]).toEqual([status, false])
    }
  })

  it('stays clear of the words the renderer\'s fallback patterns treat as login or network trouble', () => {
    for (const message of [networkFailureMessages.serviceUnavailable, updateNetworkFailureMessages.serviceUnavailable]) {
      expect(message).not.toMatch(/登录|Key|密钥|网络|连接|超时|Cloudflare/i)
    }
  })

  it('reads JSON from content-type and from a body the caller already has', () => {
    expect(isJsonContentType('application/json; charset=utf-8')).toBe(true)
    expect(isJsonContentType('application/problem+json')).toBe(true)
    expect(isJsonContentType('text/html')).toBe(false)
    expect(isJsonContentType(null)).toBe(false)
    expect(parsesAsJsonObject('{"error":{}}')).toBe(true)
    expect(parsesAsJsonObject('<html></html>')).toBe(false)
    expect(parsesAsJsonObject('')).toBe(false)
  })

  it('tells a web page from the answers the service gives', () => {
    expect(isHtmlContentType('text/html; charset=utf-8')).toBe(true)
    expect(isHtmlContentType(' TEXT/HTML')).toBe(true)
    expect(isHtmlContentType('application/xhtml+xml')).toBe(true)
    expect(isHtmlContentType('application/json')).toBe(false)
    expect(isHtmlContentType('text/event-stream')).toBe(false)
    expect(isHtmlContentType('text/plain')).toBe(false)
    expect(isHtmlContentType(null)).toBe(false)
  })
})
