// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

/**
 * 受限网络（校园网、公司网、公共 Wi-Fi）下的失败长得各不相同：域名被劫持解析
 * 不出来、只放行 80/443、透明代理换掉证书、必须先在浏览器过一次门户认证。可是
 * 到了代码里它们都只是「请求没成功」，于是界面只能给一句兜底的「请稍后重试」，
 * 用户既不知道该换网络还是改密码，客服也拿不到任何线索。
 *
 * 这个模块只做一件事：把底层错误归到一个原因上，并给出一句用户看得懂的中文。
 * 主进程用它抛错和写日志，渲染层用 matchNetworkFailureMessage 认出这句话后原样
 * 上屏——文案因此只有一份，不会两棵树各写一句然后慢慢跑偏。
 *
 * 与 catalog.ts 同理：这个模块进渲染包，所以永远不许依赖 node 或 electron
 * （I6，门禁见 scripts/verify-renderer-boundary.test.cjs 的 valueImportable）。
 */
export type NetworkFailureReason = 'offline' | 'dns' | 'tls' | 'certDate' | 'proxy' | 'refused' | 'timeout' | 'intercepted' | 'serviceUnavailable'

/**
 * 「证书过期 / 还没生效」和「证书被换掉」在错误码上是邻居，在现实里却是两件事：
 * 一张证书有没有过期，是拿本机的时钟去比出来的，所以主板电池没电、装完系统没对
 * 时、时区手动改错，都会让每一张正常的证书当场变成「已过期」。把它归进 tls 那句
 * 「换一个网络再试」，用户换到手机热点还是同样的错，最后只能进客服群。
 *
 * 两张表共用这一句：这句话说的是这台电脑，跟连的是账号服务还是更新目录无关。
 */
const certificateDateMessage = '本次连接的安全证书日期不符，通常是本机系统时间不准确。请先将系统时间设为自动同步并确认时区，再重试；如确认时间无误，请更换网络后重试。'

/**
 * 服务在维护、网关挂了、前面的防护层弹了人机验证：这些都是服务那一侧的事，用户
 * 换网络、重新登录、重写 Key 都没用，反而会把一次维护变成一批客服工单。
 *
 * 这句话刻意不带「登录」「Key」「网络」「连接」这些字：渲染层好几处兜底正则
 * （聊天、账号读取、操作失败）按这些字把错误归成「登录失效」「检查网络」，
 * 一旦撞上，安抚就会被翻译回它要否认的那件事。
 */
const serviceUnavailableText = '服务暂时不可用（维护或线路繁忙），您无需做任何改动，请稍后重试。'

/**
 * 文案约定：主语是「当前网络」或「账号服务」，不出现站点名、域名和内部代号
 * （双站点对用户无感）；每条都要说清楚「这是网络的问题」和「下一步做什么」，
 * 否则用户只会反复重输密码。
 */
export const networkFailureMessages: Readonly<Record<NetworkFailureReason, string>> = {
  offline: '设备当前未连接网络，请先连接网络后重试。',
  dns: '当前网络无法解析账号服务的地址，常见于校园网、公司网。更换网络（例如手机热点）通常即可解决。',
  tls: '当前网络替换了本次连接的安全证书，且本机不信任该证书，为保护账号信息已中止本次请求。公司电脑请联系网络管理员处理；个人电脑请更换网络后重试，请勿在该网络上继续输入密码。',
  certDate: certificateDateMessage,
  proxy: '系统中设置的代理无法连接，请检查代理或加速设置后重试。',
  refused: '与账号服务的连接被当前网络中断，常见于校园网、公司网。请更换网络（例如手机热点）后重试。',
  timeout: '连接账号服务超时，请检查网络后重试。',
  intercepted: '当前网络将本次请求拦截到了其他页面，通常是校园网或公共 Wi-Fi 要求先在浏览器中完成上网认证。请完成认证后重试，或改用手机热点。',
  serviceUnavailable: serviceUnavailableText,
}

/**
 * 同一批原因，换成「更新」这件事的说法。更新器连的是静态更新目录，不是账号服务，
 * 也不涉及输密码，照搬上面那张表会让用户以为是账号出了问题；反过来把两件事合成
 * 一句「网络不通」，又说不清该换网络还是该等发布者。所以按主语分两张表，分类逻辑
 * 仍然只有一份。
 */
export const updateNetworkFailureMessages: Readonly<Record<NetworkFailureReason, string>> = {
  offline: '设备当前未连接网络，请先连接网络后重试。',
  dns: '当前网络无法解析更新服务器的地址，常见于校园网、公司网。更换网络（例如手机热点）通常即可解决。',
  tls: '当前网络替换了本次连接的安全证书，且本机不信任该证书，为确保安装包来源可信已中止本次更新。公司电脑请联系网络管理员处理；个人电脑请更换网络后重试。',
  certDate: certificateDateMessage,
  proxy: '系统中设置的代理无法连接，请检查代理或加速设置后重试。',
  refused: '与更新服务器的连接被当前网络中断，常见于校园网、公司网。请更换网络（例如手机热点）后重试。',
  timeout: '连接更新服务器超时，请检查网络后重试。',
  intercepted: '当前网络将本次请求拦截到了其他页面，通常是校园网或公共 Wi-Fi 要求先在浏览器中完成上网认证。请完成认证后重试，或改用手机热点。',
  serviceUnavailable: '更新服务器暂时不可用（维护或线路繁忙），您无需做任何改动，请稍后重试。',
}

/**
 * 电脑设的代理要账号密码（公司网的认证代理、Mac 上勾了「代理服务器要求密码」）。星芒不接代理的认证、
 * 也不存代理密码（D32 定了不做输入框），Chromium 就把认证取消掉，请求照样失败，归类仍是 proxy：改不改
 * 直连、重不重发都跟代理连不上一样走。只是说法要换：代理开着，是它要密码，叫客户去开代理软件、关系统
 * 代理都说错了（深查 PX-11）。
 *
 * 不进上面两张表：那两张按归类一一对应，这句是 proxy 里的一种。主进程认出来就用它，渲染层按
 * isProxyAuthFailure 认回来。
 */
export const proxyAuthRequiredMessage = '电脑设置的代理需要账号密码，星芒暂时无法使用该代理，请联系管理员或更换网络。'

/**
 * HTTP 407：代理要账号密码。星芒的服务自己从不回它。Electron 45 实测（沙箱里起一个回 407 的代理）：
 * 走 https 时 net.fetch 先交出一个 407 的回应，读正文才报 net::ERR_TUNNEL_CONNECTION_FAILED，那个错误码
 * 跟「代理开着、回绝了这个地址」是同一个，只有调用方手里的状态码分得清。
 */
export const proxyAuthRequiredStatus = 407

export const networkAuthenticationMessage = '当前网络需要先登录认证，或请求被网络拦截。请先在浏览器中完成上网认证，或检查「网络设置」。'

/**
 * 只给本应返回数据、且不接受跳转的接口选提示。网页和跳转可能发生在提交之后，
 * 不能据此判定尚未送达，更不能让换线逻辑替客户再发一次。
 */
export function isNetworkAuthenticationResponse(status: number, contentType?: string | null, body?: string): boolean {
  if (status === proxyAuthRequiredStatus || [301, 302, 303, 307, 308].includes(status)) return true
  if (!(status >= 200 && status < 300) && status !== 401 && status !== 403) return false
  return isHtmlContentType(contentType) || (typeof body === 'string' && /^\s*<(?:!doctype\s+html|html|head|body|form)(?=[\s>])/i.test(body.slice(0, maxTextLength)))
}

/** 没给网页类型时，开头的标签可能分几次到达。只等可能是标签的短前缀，JSON 和版本清单的首字节直接放行。 */
export function inspectNetworkPagePrefix(status: number, prefix: string): boolean | undefined {
  if (isNetworkAuthenticationResponse(status, null, prefix)) return true
  if (prefix.length < 128 && /^\s*(?:<(?:!doctype\s+[a-z]*|!?[a-z]*))?$/i.test(prefix)) return undefined
  return false
}

// Chromium's own spellings of "the proxy wanted credentials": a challenge with
// a scheme it cannot answer, or no Proxy-Authenticate header at all, rejects
// with ERR_PROXY_AUTH_UNSUPPORTED (seen in Electron 45.1.0);
// ERR_PROXY_AUTH_REQUESTED(_WITH_NO_CONNECTION) is the tunnel-auth code; and
// ERR_UNEXPECTED_PROXY_AUTH is a 407 that came back on a connection that was
// not going through a proxy, i.e. a transparent proxy on the network.
const proxyAuthCodePattern = /ERR_PROXY_AUTH_(?:UNSUPPORTED|REQUESTED)|ERR_UNEXPECTED_PROXY_AUTH/i

/**
 * 装工具前到 npm 官方源核对安装清单那一步没连上时，主进程那句里的固定一段（#1057 第5b条）。这一步
 * 只能走官方源，换国内镜像绕不过去；渲染层认这一段出「连不上 npm 官方源」，两边用这一个常量。
 */
export const officialRegistryUnreachableMarker = '此步骤连接失败'

/**
 * 工具那一侧（npm、Claude Code、Gemini CLI 这些 Node 程序）报「证书被换掉」，而星芒
 * 自己已经让它们也信任这台电脑装的证书之后，仍然失败的两种可以说清的情况。判断在
 * 主进程（system-certificate-trust.ts），这里只放那一句话：主进程把它接在安装失败
 * 的原文后面，渲染层按它认出是哪一种，文案因此只有一份。
 *
 * 两句都刻意不叫人换网络：这时网络没问题，换到手机热点也还是同一张证书——公司
 * 电脑上它本来就该在，安全软件则在哪个网络上都会替换。
 */
export type ToolCertificateFailureKind = 'outdatedNode' | 'elevated'

export const toolCertificateMessages: Readonly<Record<ToolCertificateFailureKind, string>> = {
  outdatedNode: '工具下载时本次连接的安全证书被替换，常见于公司电脑和安全软件。本机的 Node.js 版本较旧，无法识别本机安装的证书，更换为新版本后即可安装。',
  elevated: '工具下载时本次连接的安全证书被替换，常见于公司电脑和安全软件。星芒当前以管理员身份运行，为安全起见，此时不允许工具信任本机另行安装的证书。请关闭星芒后直接双击正常打开，再重试。',
}

const toolCertificateKinds = Object.keys(toolCertificateMessages) as ToolCertificateFailureKind[]

/** 认出上面那两句里的一句；认不出返回 null。 */
export function toolCertificateFailureForMessage(text: unknown): ToolCertificateFailureKind | null {
  if (typeof text !== 'string' || !text) return null
  return toolCertificateKinds.find((kind) => text.includes(toolCertificateMessages[kind])) ?? null
}

/**
 * Chromium (net.fetch) reports `net::ERR_*`; Node and undici report errno
 * strings. Both spellings appear here because the account layer is fed
 * net.fetch in production and a plain fetch in tests.
 *
 * Order matters: a certificate failure can also spell out a connection reset on
 * some paths, and the certificate answer is the one the user must act on.
 */
interface FailurePattern {
  reason: NetworkFailureReason
  test: RegExp
}

/**
 * 握手做到一半被掐断（ERR_SSL_PROTOCOL_ERROR、QUIC 握手失败这类）不是证书被换了：证书对不上
 * Chromium 报 ERR_CERT_*，Node 报 ERR_TLS_CERT_ALTNAME_INVALID 和 OpenSSL 那几句散句，都在上面
 * tls 那一行。国内网络掐断握手很常见，说成「证书被替换、别输密码」，客户会以为账号被劫持、直接
 * 停用（#1060）。所以它和连接被重置说同一句（refused），与工具线路的口径一致
 * （tool-route-controller.ts 的 outageReason）。
 *
 * 排在 tls 后面、其余各行前面，就是它原来在 tls 那一行里的位置：一句话里同时带着证书错误码时
 * 照旧算证书，跟别的原因撞上时谁先谁后也不变。
 */
const handshakeFailurePattern: FailurePattern = { reason: 'refused', test: /ERR_SSL|ERR_TLS|ERR_QUIC_HANDSHAKE_FAILED/i }

const failurePatterns: readonly FailurePattern[] = [
  { reason: 'timeout', test: /ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|ETIMEDOUT|ESOCKETTIMEDOUT/i },
  // 必须排在 tls 之前：下面那条的 ERR_CERT 前缀会把 ERR_CERT_DATE_INVALID 一起吞掉。
  // 日期类的原文同样有两套写法——Chromium 的 ERR_CERT_DATE_INVALID，以及 Node /
  // OpenSSL（npm 走的那条路）的 CERT_HAS_EXPIRED 与散句 certificate has expired。
  { reason: 'certDate', test: /ERR_CERT_DATE_INVALID|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|certificate has expired|certificate is not yet valid/i },
  // npm / OpenSSL 说的是同一件事，但用的是另一套词：走 npm 的那条路（装 CLI、查
  // 最新版）只会吐出 `self signed certificate in certificate chain` 这类英文散句，
  // 只认 errno 风格的写法会让同一个公司网关在账号那侧认得出、在安装那侧认不出。
  // ERR_SSL_ / ERR_TLS_ 开头的里面，说的是证书或证书里那把公钥的也留在这里：钉住的公钥不在证书链上
  // （ERR_SSL_PINNED_KEY_NOT_IN_CERT_CHAIN）、主机名对不上（Node 的 ERR_TLS_CERT_ALTNAME_INVALID）、
  // 证书换了（ERR_SSL_SERVER_CERT_CHANGED）、TLS 1.3 被降级（ERR_TLS13_DOWNGRADE_DETECTED，路上有
  // 设备在解密）。其余的是握手被掐断，归下一行。
  { reason: 'tls', test: /ERR_CERT|ERR_BAD_SSL|ERR_(?:SSL|TLS)\w*?(?:CERT|PEER_PUBLIC_KEY|KEY_USAGE|DOWNGRADE)|SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERT_UNTRUSTED|HOSTNAME_MISMATCH|self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate/i },
  handshakeFailurePattern,
  { reason: 'proxy', test: /ERR_PROXY|ERR_TUNNEL_CONNECTION_FAILED|ERR_MANDATORY_PROXY_CONFIGURATION_FAILED|ERR_UNEXPECTED_PROXY_AUTH/i },
  { reason: 'dns', test: /ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ERR_DNS|ENOTFOUND|EAI_AGAIN/i },
  // A captive portal answers with a redirect to its own login page. Callers
  // that ask for `redirect: 'error'` never see the 3xx itself -- undici turns
  // it into `TypeError: fetch failed` whose cause reads `unexpected redirect`,
  // Chromium spells the same refusal `ERR_UNSAFE_REDIRECT`, and Electron's
  // net.fetch dies with `Attempted to redirect, but redirect policy was
  // 'error'` (net-client-request.ts; the sentence is in the Electron 43.8.0
  // binary), which is what the model checks, image generation and the service
  // status read get in production (#1157 item 5). Electron's net.fetch never
  // hands back the opaqueredirect that `redirect: 'manual'` promises either:
  // it dies with `Redirect was cancelled` (manual-redirect-fetch.ts), so the
  // account and relay requests that ask for 'manual' see only that sentence.
  // Without this row that is the one restricted-network failure with no answer
  // at all.
  { reason: 'intercepted', test: /unexpected redirect|ERR_UNSAFE_REDIRECT|ERR_TOO_MANY_REDIRECTS|redirect count exceeded|Redirect was cancelled|Attempted to redirect, but redirect policy was 'error'/i },
  { reason: 'offline', test: /ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ENETDOWN|ENETUNREACH|EHOSTUNREACH/i },
  { reason: 'refused', test: /ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_ABORTED|ERR_CONNECTION_CLOSED|ERR_CONNECTION_FAILED|ERR_EMPTY_RESPONSE|ERR_ADDRESS_UNREACHABLE|ERR_SOCKET_NOT_CONNECTED|ECONNREFUSED|ECONNRESET|ECONNABORTED|EPIPE|socket hang up/i },
]

const reasons = Object.keys(networkFailureMessages) as NetworkFailureReason[]
// 一层壳最多取这么多字符，避免把一个超长的上游响应体当成错误文本来跑正则。
const maxTextLength = 2_000
const maxCauseDepth = 5

function appendText(parts: string[], value: unknown): void {
  if (typeof value !== 'string' || !value) return
  parts.push(value.length > maxTextLength ? value.slice(0, maxTextLength) : value)
}

/** `fetch` 把真实原因放在 cause 里，所以只看最外层的 message 什么都读不到。 */
function collectFailureText(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < maxCauseDepth && current !== null && current !== undefined; depth += 1) {
    if (typeof current === 'string') { appendText(parts, current); break }
    if (typeof current !== 'object') break
    const record = current as { name?: unknown; message?: unknown; code?: unknown; errno?: unknown; cause?: unknown }
    appendText(parts, record.name)
    appendText(parts, record.message)
    appendText(parts, record.code)
    appendText(parts, typeof record.errno === 'number' ? String(record.errno) : record.errno)
    current = record.cause
  }
  return parts.join(' ')
}

// Chromium 的错误码：net.fetch 只把它写在 message 里（net::ERR_TUNNEL_CONNECTION_FAILED），
// 页面加载失败时另挂在 code 上。前面要有词边界：undici 的 UND_ERR_SOCKET 不是它。
const chromiumErrorCode = /\bERR_[A-Z0-9_]{2,64}\b/
// errno 只认挂在 code 上的那个词：message 里的大写英文（ERROR 之类）不是代码。
const errnoCode = /^E[A-Z0-9_]{2,31}$/

function causeChainErrno(error: unknown): string | null {
  let current: unknown = error
  for (let depth = 0; depth < maxCauseDepth && current !== null && typeof current === 'object'; depth += 1) {
    const record = current as { code?: unknown; cause?: unknown }
    if (typeof record.code === 'string' && errnoCode.test(record.code)) return record.code
    current = record.cause
  }
  return null
}

/**
 * 日志要分清同一类失败里是哪一种（代理软件没开是 ERR_PROXY_CONNECTION_FAILED，代理开着、
 * 回绝了连星芒的请求是 ERR_TUNNEL_CONNECTION_FAILED，归类都是 proxy），又不能把原文记进去：
 * 原文带地址，付款页那种还带着订单号和签名。所以只取一个代码词：Chromium 的 `ERR_…`，或者
 * Node / undici 挂在 code 上的 errno（ECONNREFUSED、EAI_AGAIN）。取不到就是 null，不拿原文顶。
 */
export function networkFailureCode(error: unknown): string | null {
  return chromiumErrorCode.exec(collectFailureText(error))?.[0] ?? causeChainErrno(error)
}

/**
 * 认出这个模块自己写过的那句中文。主进程抛出的错误跨过 IPC 之后只剩一句
 * message，日志侧要从这句话倒推回原因，靠的就是它。
 */
export function networkFailureReasonForMessage(text: unknown): NetworkFailureReason | null {
  if (typeof text !== 'string' || !text) return null
  if (text.includes(proxyAuthRequiredMessage)) return 'proxy'
  return reasons.find((reason) => text.includes(networkFailureMessages[reason])) ?? null
}

/**
 * 认不出来就返回 null——把一个说不清的失败硬说成「网络问题」，会让用户在一个
 * 其实和网络无关的故障上反复换 Wi-Fi。
 */
export function classifyNetworkFailure(error: unknown): NetworkFailureReason | null {
  const text = collectFailureText(error)
  if (!text) return null
  return networkFailureReasonForMessage(text) ?? matchingPattern(text)?.reason ?? null
}

function matchingPattern(text: string): FailurePattern | undefined {
  return failurePatterns.find((pattern) => pattern.test.test(text))
}

/**
 * 归到 refused 的里面，哪些是握手被掐断（上面 handshakeFailurePattern 那一行认出来的）。它和连接被
 * 重置说同一句话，但有的地方要分开看：工具线路探测把它和证书错误分开（tool-path-probe.ts），渲染层
 * 按它把原文落到连不上那几张卡。换线重发不再把它当「请求还没发出去」（relay-line-fetch.ts 的
 * provablyUnsent，#1157 第 6 条）。主进程已经写好的那句中文看不出是哪一种，按不是算。
 */
export function isTlsHandshakeFailure(error: unknown): boolean {
  const text = collectFailureText(error)
  if (!text || networkFailureReasonForMessage(text)) return false
  return matchingPattern(text) === handshakeFailurePattern
}

/**
 * proxy 那一类里，是不是「代理要账号密码」：Chromium 的那几个错误码，或者主进程已经写好的那句（跨过 IPC
 * 以后只剩它）。407 的那种错误里看不出来（见 proxyAuthRequiredStatus），手里有回应的调用方自己看状态码。
 * 主进程写好的别的中文按不是算，跟 isTlsHandshakeFailure 一样不拿后面挂的现场去猜。
 */
export function isProxyAuthFailure(error: unknown): boolean {
  const text = collectFailureText(error)
  if (!text) return false
  if (text.includes(proxyAuthRequiredMessage)) return true
  return !networkFailureReasonForMessage(text) && proxyAuthCodePattern.test(text)
}

/** 与上面的 HTTP 提示对应，有些请求在收到状态码前就因代理认证或拒绝跳转而抛错。 */
export function isNetworkAuthenticationFailure(error: unknown): boolean {
  return isProxyAuthFailure(error) || classifyNetworkFailure(error) === 'intercepted'
}

/**
 * 这次失败该给客户看的那句：代理要账号密码时是 proxyAuthRequiredMessage，别的照 networkFailureMessages。
 * 认不出是网络问题返回 null。
 */
export function resolveNetworkFailureMessage(error: unknown): string | null {
  const reason = classifyNetworkFailure(error)
  if (!reason) return null
  return reason === 'proxy' && isProxyAuthFailure(error) ? proxyAuthRequiredMessage : networkFailureMessages[reason]
}

// The only reaction to an unreachable proxy is taking the updater session off
// the user's proxy, so the match must never be made against free text: a
// release note, a mirror's HTML error page or a manifest field that merely
// mentions the code would otherwise be enough to bypass a proxy the user
// deliberately configured.
//
// Electron's net module (lib/common/api/net-client-request.ts, which
// electron-updater's executor uses for both the check and the download, and
// which session.fetch rejects with as well) does not attach a code: it rejects
// with `new Error('net::ERR_PROXY_CONNECTION_FAILED')` and builder-util-runtime
// passes that error through untouched. Running Electron 45.1.0 +
// electron-updater 6.8.9 against a closed proxy port gives a plain Error whose
// only own keys are `stack` and `message`, for checkForUpdates, downloadUpdate
// and session.fetch alike. So the message is accepted, but only when it is the
// whole message of an Error -- exactly what Electron constructs -- never when
// the code appears inside a longer text. The structured `code` is still
// accepted for errors that do carry one.
const PROXY_CONNECTION_FAILED_CODE = 'ERR_PROXY_CONNECTION_FAILED'
const PROXY_CONNECTION_FAILED_NET_MESSAGE = `net::${PROXY_CONNECTION_FAILED_CODE}`

/**
 * 更新会话（检查更新、下载更新、服务状态文件）撞上「系统代理指着的代理软件没在听」时，只认这一种才改直连再试一次。
 * 和上面 classifyNetworkFailure 的 proxy 那类不是一回事：那边按文本归类、给客户看一句话，这里决定绕不绕开客户的代理，
 * 所以只认 Electron 原样抛出的那种。
 */
export function isProxyConnectionFailure(error: unknown): boolean {
  // electron-updater wraps executor failures, so follow a bounded cause chain
  // rather than only inspecting the outermost error.
  let candidate: unknown = error
  for (let depth = 0; depth < 4 && candidate !== null && candidate !== undefined; depth += 1) {
    const code = (candidate as { code?: unknown }).code
    if (typeof code === 'string' && code.toUpperCase() === PROXY_CONNECTION_FAILED_CODE) return true
    if (candidate instanceof Error && candidate.message === PROXY_CONNECTION_FAILED_NET_MESSAGE) return true
    candidate = (candidate as { cause?: unknown }).cause
  }
  return false
}

/** 渲染层用：认出主进程那句话就原样上屏，认不出来交还给调用方兜底。 */
export function matchNetworkFailureMessage(text: unknown): string | null {
  const message = typeof text === 'string' ? text : text instanceof Error ? text.message : ''
  // 只认整句，不能吞掉生图、视频另加的「提交结果不明确」等提示。
  if (message === networkAuthenticationMessage) return message
  if (message.includes(proxyAuthRequiredMessage)) return proxyAuthRequiredMessage
  const reason = networkFailureReasonForMessage(message)
  return reason ? networkFailureMessages[reason] : null
}

/**
 * 判断一次 HTTP 应答是不是「服务那一侧暂时不可用」要用到的几样东西。只收纯值，
 * 不收 Response：主进程三条请求路径（账号、连接自检、AI 对话）读响应体的方式
 * 各不相同，有的读完、有的直接丢掉，能共用的只有状态码、几个响应头和「响应体
 * 是不是 JSON」这一个结论。
 */
export interface ServiceResponseSignals {
  status: number
  /** 响应体能解析成 JSON 对象为 true；没读响应体的调用方按 content-type 判断。 */
  json: boolean
  /** 响应头读取器；Headers 与测试里的普通对象都满足。 */
  headers?: { get(name: string): string | null } | null
  /** 已经读到的响应体开头，用来认出防护层的验证页；没读就不给。 */
  bodyText?: string
}

/**
 * The gateway-class statuses. 502/503/504 are what a reverse proxy answers
 * while the application behind it is down or restarting; 520-526 are the CDN
 * edge's own family (origin unreachable, origin timed out, origin TLS
 * handshake failed). None of them says anything about the caller's key.
 *
 * 503 is also what new-api answers, as JSON, when a group has no usable
 * channel; callers that can tell those apart (the connection check reads the
 * JSON message) test for that before asking this module.
 */
const gatewayStatuses: ReadonlySet<number> = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526])

/**
 * A CDN challenge is a 403 (managed challenge) or 503 (legacy interstitial)
 * with an HTML body. The `cf-mitigated` header is the documented marker; the
 * body markers cover edges that strip it. A 403 without any of these is left
 * alone: new-api's own "key disabled" 403 is JSON and must keep meaning that.
 */
const challengeBodyPattern = /cf-chl|challenge-platform|just a moment\.\.\.|attention required!|cf-browser-verification/i

function edgeChallenge(signals: ServiceResponseSignals): boolean {
  const mitigated = signals.headers?.get('cf-mitigated')
  if (mitigated && mitigated.trim()) return true
  if (signals.json) return false
  const server = signals.headers?.get('server') ?? ''
  if (/cloudflare/i.test(server)) return true
  return typeof signals.bodyText === 'string' && challengeBodyPattern.test(signals.bodyText.slice(0, maxTextLength * 4))
}

/**
 * 服务那一侧暂时答不了话：网关类状态码、5xx 却不是 JSON（维护页、网关错误页），
 * 以及防护层的人机验证页。2xx 永远不算——JSON 接口回了一张网页、状态码却是
 * 200，那是门户认证替服务器答了话（intercepted），与检查页读状态接口的判法一致。
 */
export function isServiceUnavailableResponse(signals: ServiceResponseSignals): boolean {
  const { status } = signals
  if (!Number.isInteger(status) || status < 400) return false
  if (gatewayStatuses.has(status)) return true
  if (status >= 500 && !signals.json) return true
  if (status === 403) return edgeChallenge(signals)
  return false
}

/** 没读响应体的调用方用：按 content-type 近似「响应体是不是 JSON」。 */
export function isJsonContentType(value: string | null | undefined): boolean {
  return typeof value === 'string' && /^\s*application\/(?:[\w.+-]+\+)?json\b/i.test(value)
}

/**
 * 星芒的接口回的都是 JSON（流式的是 text/event-stream），回网页的是半路上别人答的：公司网的
 * 拦截页、上网认证页、网关的错误页。
 */
export function isHtmlContentType(value: string | null | undefined): boolean {
  return typeof value === 'string' && /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(value)
}

/** 读完了响应体的调用方用：能解析成 JSON 对象（或数组）才算「是 JSON」。 */
export function parsesAsJsonObject(text: string): boolean {
  if (!text) return false
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null
  } catch {
    return false
  }
}
