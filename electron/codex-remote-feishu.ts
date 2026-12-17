import { randomUUID } from 'node:crypto'
import { requestRemoteBytes, requestRemoteJson, RemoteHttpError, type RemoteBytesResponse, type RemoteJsonResponse } from './codex-remote-http'
import {
  decodeFeishuFrame,
  encodeFeishuFrame,
  feishuFrameHeader,
  feishuFrameMethod,
  type FeishuFrame,
} from './codex-remote-feishu-frame'
import { isRecord } from './input-guards'
import { approvalOutcomeTitle, progressCardTitles, progressStepMarks, progressStopButton } from './codex-remote-text'
import type {
  RemoteChannelAdapter,
  RemoteChannelDependencies,
  RemoteChannelHandlers,
  RemoteChannelProblem,
  RemoteChannelStatus,
  RemoteImageFetchResult,
  RemoteInbound,
  RemoteApprovalOutcome,
  RemoteOutbound,
  RemoteOutboundApproval,
  RemotePeer,
  RemoteProgressCard,
} from './codex-remote-channel'

// 飞书渠道：客户自己在飞书开放平台建一个企业自建应用（机器人），把 App ID、App Secret 填进星芒。
// 收消息走飞书的长连接（星芒主动连出去，不用公网地址），发消息走开放平台接口。协议照飞书官方
// Node SDK（@larksuiteoapi/node-sdk 1.76.0 的 WSClient）逐条对过，没有把 SDK 整个引进主进程。
//
// Only https://open.feishu.cn is ever called with the App Secret or the tenant
// token, and the long-connection URL handed back by the endpoint is accepted
// only as wss:// on a feishu.cn host: a tampered endpoint answer must not be
// able to point the socket somewhere else. Message text is never logged (I13).

export const feishuOpenOrigin = 'https://open.feishu.cn'
const allowedOrigins = [feishuOpenOrigin] as const
const label = '飞书'
const requestTimeoutMs = 15_000
const maxResponseBytes = 256 * 1024
const handshakeTimeoutMs = 15_000
const pongTimeoutMs = 30_000
const defaultPingIntervalMs = 120_000
const minPingIntervalMs = 10_000
const minReconnectDelayMs = 2_000
const maxReconnectDelayMs = 60_000
const fragmentTtlMs = 10_000
const maxFragmentsPerEvent = 64
const maxPendingEvents = 32
const maxEventBytes = 1024 * 1024
const seenEventLimit = 256
/** 一条文字消息按这么多字切；飞书单条上限远大于此，切短是为了在手机上好读。 */
const maxTextLength = 4000

// 长连接接口（/callback/ws/endpoint）回的 code，照 SDK 的 ErrorCode。
const endpointCodes = {
  ok: 0,
  systemBusy: 1,
  forbidden: 403,
  authFailed: 514,
  internalError: 1000040343,
  connectionLimit: 1000040350,
} as const

// 开放平台接口里 tenant_access_token 失效的几种 code，碰到就换一个再发一次。
const tokenInvalidCodes = new Set([99991661, 99991663, 99991668])

// 换访问凭证（tenant_access_token/internal）时，只有这几个 code 明说是 App ID、App Secret 或应用本身不对，
// 碰到才停下遥控、让客户回电脑上重新填（YR-4）。原来是「不是 0 就算填错」，飞书一时限流、内部出错也会把
// 遥控整个停掉。照飞书「通用错误码」：10003 参数不对（这个接口只收 App ID 和 App Secret，填错了回的就是它）、
// 10005 应用 ID 无权、10014 应用不可用（多半停用了）、10015 App Secret 不对、20002 App ID 和 App Secret
// 对不上、50003 App ID 无效。别的 code 不说明凭据错，这一次没换到，遥控照旧开着，下一次用到时再换。
const tokenCredentialCodes = new Set([10003, 10005, 10014, 10015, 20002, 50003])
// 换访问凭证碰到这几个 code 是飞书那边一时忙不过来，发消息时按 sendRetryDelaysMs 等一会儿再换：
// 99991400 限流（文档说降低频率后重试）、1500 和 10500 内部错误（稍后重试）。没有 code 的 429、5xx 也一样。
const tokenRetryCodes = new Set([99991400, 1500, 10500])

// 发消息碰到这几个 code 是飞书那边一时忙不过来，等一会儿带同一个 uuid 再发（YKS-4）。照飞书文档：
// 99991400 通用限流、230020 发消息限流（都说降低频率后重试）、1500 内部错误（稍后重试）、
// 230049 消息正在发送中（上一次带同一个 uuid 的还没发完）。别的 code 是参数、权限、对方不收这类，重发也没用。
const sendRetryCodes = new Set([99991400, 230020, 1500, 230049])
/** 发消息遇到一时的失败，第 N 次重发前等多久；两次都不行就照原样报错。 */
const sendRetryDelaysMs = [1_000, 4_000] as const

/**
 * 渠道停下来时电脑卡片上的三句（0.2.24 D23）。原来把飞书的原话、HTTP 状态码和「长连接」这类词照搬上屏，
 * 客户不知道该重填、该关别处还是找客服；现在只说这三种，卡片按 problem 配「重新填写」「重新连接」「联系客服」。
 */
export const feishuProblemMessages = {
  credential: '飞书应用的 App ID 或 App Secret 不正确，请在飞书开放平台核对后重新填写。',
  'connection-limit': '该飞书应用已在其他位置连接，请先断开其他连接后重试。',
  other: '未能建立连接，请点击「重新连接」重试；如问题仍存在，请点击「联系客服」。',
} as const satisfies Record<RemoteChannelProblem, string>

const needsLoginMessage = feishuProblemMessages.credential

/** 保存凭据时飞书回的不是正常应答，红条上那句（D23 之后单批的「飞书保存改」）。 */
export const feishuSaveFailedMessage = '飞书凭据保存失败。请核对 App ID 和 App Secret 是否填写正确，再次点击「保存」；如仍失败，请联系客服。'

export interface FeishuCredential {
  appId: string
  appSecret: string
}

export class FeishuAuthError extends Error {
  constructor(message = needsLoginMessage) {
    super(message)
    this.name = 'FeishuAuthError'
  }
}

/**
 * 换访问凭证没换到，但又不是凭据不对：应答里没有 code（多半是代理或网关的页面），或者 code 不在
 * tokenCredentialCodes 里（限流、飞书内部出错这类）。带着 HTTP 状态和 code 好进日志。
 */
export class FeishuTokenResponseError extends Error {
  constructor(readonly status: number, readonly code: number | null = null) {
    super(`飞书未返回访问凭证（HTTP ${status}）`)
    this.name = 'FeishuTokenResponseError'
  }
}

const appIdPattern = /^cli_[A-Za-z0-9]{4,64}$/
const appSecretPattern = /^[A-Za-z0-9]{8,128}$/
const approvalNoncePattern = /^[A-Za-z0-9_-]{8,64}$/
// 飞书消息编号（om_ 开头）。拼进更新卡片的接口路径之前先认一遍，不让奇怪的串改了路径。
const feishuMessageIdPattern = /^om_[A-Za-z0-9_-]{1,128}$/
/** 飞书消息里图片的 image_key（YF-14），形如 img_v3_02ab_…；别的样子不拿去拼地址。 */
const feishuImageKeyPattern = /^img_[A-Za-z0-9_-]{1,200}$/
/** 一条消息里最多认这么多张图，再多的当没有；底座自己还有一条每次最多几张的线。 */
const maxImagesPerMessage = 20
const imageRequestTimeoutMs = 30_000
// 取消息里的图碰到这几个 code 是应用没开取图要的权限（YF-14）：照飞书文档，「获取消息中的资源文件」要
// 「获取单聊、群组消息」这一类权限三选一，没开时开放平台回 99991672（应用身份）或 99991679（用户身份）。
const imagePermissionCodes = new Set([99991672, 99991679])
// 文件超过飞书自己的下载上限。
const imageTooLargeCode = 234037

/** 界面填进来的两串字：去掉两边空白，格式不对直接报能上屏的中文。 */
export function validateFeishuCredentialInput(appId: unknown, appSecret: unknown): FeishuCredential {
  const id = typeof appId === 'string' ? appId.trim() : ''
  const secret = typeof appSecret === 'string' ? appSecret.trim() : ''
  if (!appIdPattern.test(id)) throw new Error('App ID 应为以 cli_ 开头的字母和数字组合，请从飞书开放平台的「凭证与基础信息」中复制。')
  if (!appSecretPattern.test(secret)) throw new Error('App Secret 格式不正确，请从飞书开放平台的「凭证与基础信息」中复制。')
  return { appId: id, appSecret: secret }
}

export function parseFeishuCredential(value: string | null): FeishuCredential | null {
  if (!value) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  try {
    return validateFeishuCredentialInput(parsed.appId, parsed.appSecret)
  } catch {
    return null
  }
}

export function serializeFeishuCredential(credential: FeishuCredential): string {
  return JSON.stringify({ appId: credential.appId, appSecret: credential.appSecret })
}

function numberField(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

export interface FeishuTenantToken {
  token: string
  expiresAt: number
}

/**
 * 拿 tenant_access_token，保存凭据前也用它验一遍。飞书明说凭据不对（tokenCredentialCodes）时抛 FeishuAuthError，
 * 别的没换到抛 FeishuTokenResponseError。
 */
export async function requestFeishuTenantToken(
  fetchImpl: typeof fetch,
  credential: FeishuCredential,
  now: number,
  signal?: AbortSignal,
): Promise<FeishuTenantToken> {
  const response = await requestRemoteJson({
    fetch: fetchImpl,
    url: `${feishuOpenOrigin}/open-apis/auth/v3/tenant_access_token/internal`,
    allowedOrigins,
    method: 'POST',
    body: { app_id: credential.appId, app_secret: credential.appSecret },
    timeoutMs: requestTimeoutMs,
    maxResponseBytes,
    label,
    signal,
  })
  const payload = isRecord(response.payload) ? response.payload : {}
  const code = numberField(payload.code)
  const token = stringField(payload.tenant_access_token)
  if (code === 0 && token) {
    const expire = numberField(payload.expire) ?? 7200
    // 提前 5 分钟换，免得发到一半过期。
    return { token, expiresAt: now + Math.max(60, expire - 300) * 1000 }
  }
  if (code !== null && tokenCredentialCodes.has(code)) throw new FeishuAuthError()
  throw new FeishuTokenResponseError(response.status, code)
}

/**
 * 保存凭据前拿去飞书换一次访问凭证：填错了当场说，不等打开遥控才发现连不上。飞书回的不是正常应答、
 * 或者回的 code 不说明凭据错（限流、内部出错）时，HTTP 状态和 code 只进日志，红条上只说
 * feishuSaveFailedMessage；凭据不对、连不上照旧是各自那句。
 */
export async function verifyFeishuCredential(
  deps: Pick<RemoteChannelDependencies, 'fetch' | 'now' | 'log'>,
  credential: FeishuCredential,
): Promise<void> {
  try {
    await requestFeishuTenantToken(deps.fetch, credential, deps.now())
  } catch (error) {
    if (!(error instanceof FeishuTokenResponseError)) throw error
    deps.log('warn', 'feishu.save-token-unexpected', { status: error.status, code: error.code })
    throw new Error(feishuSaveFailedMessage)
  }
}

export type FeishuEndpointResult =
  | { kind: 'ok'; url: string; serviceId: number; pingIntervalMs: number; reconnectNonceMs: number }
  | { kind: 'auth-failed' }
  | { kind: 'connection-limit' }
  | { kind: 'retry' }

/** 长连接地址只认 wss:// 加 feishu.cn 的主机，不带账号密码。 */
export function resolveFeishuSocketUrl(value: unknown): { url: string; serviceId: number } | null {
  if (typeof value !== 'string' || value.length > 4096) return null
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  const host = parsed.hostname.toLowerCase()
  if (parsed.protocol !== 'wss:' || parsed.username || parsed.password) return null
  if (host !== 'feishu.cn' && !host.endsWith('.feishu.cn')) return null
  const serviceId = Number(parsed.searchParams.get('service_id'))
  if (!Number.isSafeInteger(serviceId)) return null
  return { url: parsed.href, serviceId }
}

function clampInterval(seconds: number | null, fallbackMs: number, minimumMs: number): number {
  if (seconds === null || seconds <= 0) return fallbackMs
  return Math.max(minimumMs, Math.min(seconds * 1000, 10 * 60_000))
}

/**
 * 长连接接口的应答分三种去向。只有飞书明说应用被拒（auth_failed、forbidden）才停下遥控、让客户回电脑上重新填；
 * 原来别的不认识的 code、不是 JSON 的 401 / 403（公司网关的拦截页）也算填错，遥控整个停掉，卡片叫客户去改
 * 飞书应用（W-6，跟换访问凭证那边的 YR-4 同一类）。现在这些都按连不上处理，按退避等一会儿再连，飞书恢复了
 * 遥控自己接上；退避有上限，不会把飞书打满。
 */
export function parseFeishuEndpointResponse(payload: unknown): FeishuEndpointResult {
  if (!isRecord(payload)) return { kind: 'retry' }
  const code = numberField(payload.code)
  if (code === endpointCodes.authFailed || code === endpointCodes.forbidden) return { kind: 'auth-failed' }
  if (code === endpointCodes.connectionLimit) return { kind: 'connection-limit' }
  if (code !== endpointCodes.ok) return { kind: 'retry' }
  const data = isRecord(payload.data) ? payload.data : {}
  const socket = resolveFeishuSocketUrl(data.URL)
  if (!socket) return { kind: 'retry' }
  const config = isRecord(data.ClientConfig) ? data.ClientConfig : {}
  return {
    kind: 'ok',
    url: socket.url,
    serviceId: socket.serviceId,
    pingIntervalMs: clampInterval(numberField(config.PingInterval), defaultPingIntervalMs, minPingIntervalMs),
    reconnectNonceMs: clampInterval(numberField(config.ReconnectNonce), 0, 0),
  }
}

/** 富文本（post）里能读成文字的几种节点；@、图片、表情这些不要。 */
function extractPostText(content: Record<string, unknown>): string | null {
  const body = Array.isArray(content.content)
    ? content
    : Object.values(content).find((value): value is Record<string, unknown> => isRecord(value) && Array.isArray(value.content))
  if (!body || !Array.isArray(body.content)) return null
  const lines: string[] = []
  const title = typeof body.title === 'string' ? body.title.trim() : ''
  if (title) lines.push(title)
  for (const paragraph of body.content) {
    if (!Array.isArray(paragraph)) continue
    let line = ''
    for (const node of paragraph) {
      if (!isRecord(node)) continue
      if ((node.tag === 'text' || node.tag === 'a' || node.tag === 'code_block' || node.tag === 'md') && typeof node.text === 'string') {
        line += node.text
      }
    }
    lines.push(line)
  }
  const text = lines.join('\n').trim()
  return text || null
}

/**
 * 飞书消息里的图（YF-14）：图片消息是那一张，富文本（post）是按顺序的每个 img 节点。认不出的 key 不要。
 */
export function extractFeishuImageKeys(messageType: unknown, content: unknown): string[] {
  if ((messageType !== 'image' && messageType !== 'post') || typeof content !== 'string' || content.length > maxEventBytes) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return []
  }
  if (!isRecord(parsed)) return []
  const keys: string[] = []
  function take(value: unknown): void {
    if (keys.length < maxImagesPerMessage && typeof value === 'string' && feishuImageKeyPattern.test(value)) keys.push(value)
  }
  if (messageType === 'image') {
    take(parsed.image_key)
    return keys
  }
  const body = Array.isArray(parsed.content)
    ? parsed
    : Object.values(parsed).find((value): value is Record<string, unknown> => isRecord(value) && Array.isArray(value.content))
  if (!body || !Array.isArray(body.content)) return []
  for (const paragraph of body.content) {
    if (!Array.isArray(paragraph)) continue
    for (const node of paragraph) {
      if (isRecord(node) && node.tag === 'img') take(node.image_key)
    }
  }
  return keys
}

/** 交给底座的取图句柄：哪条消息里的哪张图。取的时候两段都再核一遍。 */
export function feishuImageRef(messageId: string, imageKey: string): string {
  return `${messageId}/${imageKey}`
}

function parseFeishuImageRef(ref: string): { messageId: string; imageKey: string } | null {
  const [messageId, imageKey, extra] = ref.split('/')
  if (extra !== undefined || !messageId || !imageKey) return null
  return feishuMessageIdPattern.test(messageId) && feishuImageKeyPattern.test(imageKey) ? { messageId, imageKey } : null
}

/** 飞书报错时回的是 JSON，取里面的 code；不是 JSON 返回 null。 */
function feishuErrorCode(response: RemoteBytesResponse): number | null {
  try {
    const payload: unknown = JSON.parse(response.bytes.toString('utf8'))
    return isRecord(payload) ? numberField(payload.code) : null
  } catch {
    return null
  }
}

/** 把飞书消息的 content（JSON 字符串）读成纯文字；读不出来是 null（带图的另由 extractFeishuImageKeys 认）。 */
export function extractFeishuText(messageType: unknown, content: unknown): string | null {
  if (typeof content !== 'string' || content.length > maxEventBytes) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (messageType === 'text') {
    const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
    return text || null
  }
  if (messageType === 'post') return extractPostText(parsed)
  return null
}

function parseMillis(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

export interface FeishuEventContext {
  /** 认得的私聊会话：open_id → chat_id。卡片按钮回调不带 chat_type，靠它认是不是私聊里点的。 */
  p2pChats: Map<string, string>
}

export interface ParsedFeishuEvent {
  eventId: string | null
  inbound: RemoteInbound | null
}

/** 解析一条合并好的事件（schema 2.0）。认不出、不是人发的，inbound 为 null，照样回执。 */
export function parseFeishuEvent(payload: unknown, context: FeishuEventContext): ParsedFeishuEvent {
  if (!isRecord(payload) || !isRecord(payload.header) || !isRecord(payload.event)) return { eventId: null, inbound: null }
  const header = payload.header
  const event = payload.event
  const eventId = stringField(header.event_id)
  const eventType = header.event_type
  if (eventType === 'im.message.receive_v1') {
    const sender = isRecord(event.sender) ? event.sender : {}
    const senderId = isRecord(sender.sender_id) ? sender.sender_id : {}
    const message = isRecord(event.message) ? event.message : {}
    const openId = stringField(senderId.open_id)
    const messageId = stringField(message.message_id)
    if (sender.sender_type !== 'user' || !openId || !messageId) return { eventId, inbound: null }
    const direct = message.chat_type === 'p2p'
    const chatId = stringField(message.chat_id)
    if (direct && chatId) {
      context.p2pChats.delete(openId)
      context.p2pChats.set(openId, chatId)
      while (context.p2pChats.size > 1_024) {
        context.p2pChats.delete(context.p2pChats.keys().next().value!)
      }
    }
    const peer: RemotePeer = { channel: 'feishu', userId: openId }
    const sentAt = parseMillis(message.create_time)
    const base = { peer, direct, replyContext: messageId, ...(sentAt ? { sentAt } : {}) }
    const text = extractFeishuText(message.message_type, message.content)
    const images = extractFeishuImageKeys(message.message_type, message.content).map((key) => feishuImageRef(messageId, key))
    if (images.length > 0) {
      return { eventId, inbound: { ...base, kind: 'image', messageId, images, ...(text !== null ? { text } : {}) } }
    }
    return {
      eventId,
      inbound: text === null ? { ...base, kind: 'unsupported', messageId } : { ...base, kind: 'text', messageId, text },
    }
  }
  if (eventType === 'card.action.trigger') {
    const operator = isRecord(event.operator) ? event.operator : {}
    const action = isRecord(event.action) ? event.action : {}
    const value = isRecord(action.value) ? action.value : {}
    const actionContext = isRecord(event.context) ? event.context : {}
    const openId = stringField(operator.open_id)
    const chatId = stringField(actionContext.open_chat_id) ?? stringField(event.open_chat_id)
    if ('stop' in value) {
      // 进度卡上的「停止」（YF-15）：随机串认不出也交给底座，让它回一句是上一轮的卡片。
      if (!openId) return { eventId, inbound: null }
      const stopNonce = typeof value.stop === 'string' && approvalNoncePattern.test(value.stop) ? value.stop : null
      const direct = Boolean(chatId) && context.p2pChats.get(openId) === chatId
      return { eventId, inbound: { kind: 'stop', peer: { channel: 'feishu', userId: openId }, direct, nonce: stopNonce } }
    }
    const approvalId = typeof value.approval === 'string' && /^\d{1,4}$/.test(value.approval) ? value.approval : null
    // 随机串认不出也照样交给底座，让它回一句卡片失效，而不是点了没反应。
    const nonce = typeof value.nonce === 'string' && approvalNoncePattern.test(value.nonce) ? value.nonce : null
    const decision = value.decision === 'accept' || value.decision === 'decline' ? value.decision : null
    if (!openId || !approvalId || !decision) return { eventId, inbound: null }
    const direct = Boolean(chatId) && context.p2pChats.get(openId) === chatId
    return {
      eventId,
      inbound: { kind: 'approval', peer: { channel: 'feishu', userId: openId }, direct, approvalId, nonce, decision },
    }
  }
  return { eventId, inbound: null }
}

/**
 * 审批卡片（消息卡片 1.0 写法）：正文是底座写好的纯文字，下面两颗按钮。按钮里带上这一条的随机串，
 * 旧卡片留在聊天记录里随时能点，底座靠它认出点的是不是当下这一条。
 */
const approvalOutcomeTemplates: Record<RemoteApprovalOutcome, string> = {
  accepted: 'green',
  declined: 'grey',
  expired: 'grey',
}

/**
 * 审批卡。处理过以后（YK-8，带 outcome）原地改成「已同意 / 已拒绝 / 没回，已自动拒绝」，按钮去掉、正文留着；
 * 要能改就得一开始就是共享卡片（update_multi，飞书只许更新共享卡片，更新前后都得是 true）。
 */
export function buildFeishuApprovalCard(message: RemoteOutboundApproval, outcome?: RemoteApprovalOutcome): Record<string, unknown> {
  const { request } = message
  const body = { tag: 'div', text: { tag: 'plain_text', content: message.text } }
  if (outcome) {
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: { template: approvalOutcomeTemplates[outcome], title: { tag: 'plain_text', content: approvalOutcomeTitle(outcome, request.approvalId) } },
      elements: [body],
    }
  }
  const button = (text: string, type: 'primary' | 'danger', decision: 'accept' | 'decline') => ({
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    value: { approval: request.approvalId, nonce: request.nonce, decision },
  })
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: `需要您确认（第 ${request.approvalId} 条）` } },
    elements: [
      body,
      { tag: 'action', actions: [button('同意', 'primary', 'accept'), button('拒绝', 'danger', 'decline')] },
    ],
  }
}

const progressTemplates: Record<RemoteProgressCard['state'], string> = {
  running: 'blue',
  done: 'green',
  stopped: 'grey',
  failed: 'red',
}

/**
 * 进度卡（YF-15，消息卡片 1.0 写法）：标题、计划里的每一步、「已经 N 分钟」和「停止」。之后每次原地更新
 * 同一张，所以要 update_multi（飞书只许更新共享卡片，更新前后都得是 true）。做完以后只剩标题和步骤。
 */
export function buildFeishuProgressCard(card: RemoteProgressCard): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = []
  if (card.steps.length) {
    const lines = card.steps.map((step) => `${progressStepMarks[step.status]} ${step.text}`)
    elements.push({ tag: 'div', text: { tag: 'plain_text', content: lines.join('\n') } })
  }
  if (card.elapsed) elements.push({ tag: 'div', text: { tag: 'plain_text', content: card.elapsed } })
  if (card.stopNonce) {
    elements.push({
      tag: 'action',
      actions: [{ tag: 'button', text: { tag: 'plain_text', content: progressStopButton }, type: 'danger', value: { stop: card.stopNonce } }],
    })
  }
  // 卡片不能一个元素都没有：没报计划又做完了的，只留一道分隔线。
  if (!elements.length) elements.push({ tag: 'hr' })
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: progressTemplates[card.state], title: { tag: 'plain_text', content: progressCardTitles[card.state] } },
    elements,
  }
}

export function buildFeishuMessageBody(peer: RemotePeer, message: RemoteOutbound): Record<string, unknown> {
  if (message.kind === 'approval') {
    return { receive_id: peer.userId, msg_type: 'interactive', content: JSON.stringify(buildFeishuApprovalCard(message)) }
  }
  return { receive_id: peer.userId, msg_type: 'text', content: JSON.stringify({ text: message.text }) }
}

export type FeishuSendOutcome = 'sent' | 'token-invalid' | 'retry' | 'failed'

/** 发消息接口回来以后怎么办：发出去了、换个令牌再发、等一会儿再发，还是直接报错。 */
export function classifyFeishuSendResponse(status: number, code: number | null): FeishuSendOutcome {
  if (code === 0) return 'sent'
  if (code !== null && tokenInvalidCodes.has(code)) return 'token-invalid'
  if (code !== null && sendRetryCodes.has(code)) return 'retry'
  // 网关、负载均衡回的 5xx 和 429 多半不是 JSON，没有 code 也按一时的失败算。
  if (status === 429 || status >= 500) return 'retry'
  return 'failed'
}

/**
 * 请求根本没拿到回应（断网、超时），或者换访问凭证时飞书一时忙不过来（429、5xx、tokenRetryCodes，YR-4）时
 * 返回原因，可以带同一个 uuid 再发；别的失败返回 null。地址不在允许范围、被重定向、凭据不对这类照旧直接报错，
 * 重发也是同样的结果。
 */
export function transientFeishuRequestFailure(error: unknown): 'network' | 'timeout' | 'token-unavailable' | null {
  if (error instanceof FeishuTokenResponseError) {
    const momentary = error.status === 429 || error.status >= 500 || (error.code !== null && tokenRetryCodes.has(error.code))
    return momentary ? 'token-unavailable' : null
  }
  if (!(error instanceof RemoteHttpError)) return null
  return error.reason === 'network' || error.reason === 'timeout' ? error.reason : null
}

interface FragmentEntry {
  parts: Array<Uint8Array | undefined>
  bytes: number
  createdAt: number
}

/** 大事件会拆成几帧（同一个 message_id，sum 帧，seq 从 0 起）。合并有数量、大小、时间上限。 */
export class FeishuFragmentCache {
  private readonly entries = new Map<string, FragmentEntry>()

  merge(messageId: string, sum: number, seq: number, data: Uint8Array, now: number): Uint8Array | null {
    this.prune(now)
    if (!Number.isInteger(sum) || sum <= 0 || sum > maxFragmentsPerEvent || !Number.isInteger(seq) || seq < 0 || seq >= sum) {
      throw new Error('invalid fragment metadata')
    }
    if (sum === 1) return data
    let entry = this.entries.get(messageId)
    if (!entry) {
      if (this.entries.size >= maxPendingEvents) throw new Error('too many pending fragments')
      entry = { parts: new Array<Uint8Array | undefined>(sum).fill(undefined), bytes: 0, createdAt: now }
      this.entries.set(messageId, entry)
    }
    if (entry.parts.length !== sum) {
      this.entries.delete(messageId)
      throw new Error('fragment count changed')
    }
    if (!entry.parts[seq]) {
      entry.parts[seq] = data
      entry.bytes += data.byteLength
    }
    if (entry.bytes > maxEventBytes) {
      this.entries.delete(messageId)
      throw new Error('event too large')
    }
    const parts = entry.parts
    if (!parts.every((part): part is Uint8Array => part !== undefined)) return null
    this.entries.delete(messageId)
    const merged = new Uint8Array(entry.bytes)
    let offset = 0
    for (const part of parts) {
      merged.set(part, offset)
      offset += part.byteLength
    }
    return merged
  }

  clear(): void {
    this.entries.clear()
  }

  private prune(now: number): void {
    for (const [id, entry] of this.entries) {
      if (now - entry.createdAt > fragmentTtlMs) this.entries.delete(id)
    }
  }
}

/** 主进程用全局 WebSocket（WHATWG 那套）；测试里换成假的。 */
export interface FeishuSocket {
  binaryType: string
  readonly readyState: number
  send(data: Uint8Array): void
  close(): void
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

export interface FeishuChannelOptions {
  createSocket?(url: string): FeishuSocket
  random?(): number
  /** 发消息重发前的等待；测试里换成立即返回的。 */
  sleep?(milliseconds: number): Promise<void>
}

const socketOpen = 1
const textDecoder = new TextDecoder('utf-8', { fatal: true })
const textEncoder = new TextEncoder()

function defaultCreateSocket(url: string): FeishuSocket {
  return new WebSocket(url)
}

function defaultSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(done, milliseconds)
    // 退出时不为了一次重发拖着进程；道别那句另有自己的时限。
    timer.unref?.()
    function done(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return null
}

class FeishuRemoteChannel implements RemoteChannelAdapter {
  readonly id = 'feishu' as const
  readonly capabilities = { approvalButtons: true, maxTextLength }
  private handlers: RemoteChannelHandlers | null = null
  private credential: FeishuCredential | null = null
  private token: FeishuTenantToken | null = null
  private tokenRequest: Promise<FeishuTenantToken> | null = null
  private socket: FeishuSocket | null = null
  private generation = 0
  private running = false
  private serviceId = 0
  private pingIntervalMs = defaultPingIntervalMs
  private reconnectNonceMs = 0
  private reconnectDelayMs = minReconnectDelayMs
  private pingTimer: NodeJS.Timeout | null = null
  private pongTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private handshakeTimer: NodeJS.Timeout | null = null
  private abort: AbortController | null = null
  private lifecycleAbort: AbortController | null = null
  private sendAbort = new AbortController()
  /** cancelPendingSends 一次加一（M14）：发消息时记下，等完重发回来变了，就是关遥控时让停的，不再发。 */
  private sendEpoch = 0
  private readonly fragments = new FeishuFragmentCache()
  private readonly seenEvents = new Set<string>()
  private readonly eventContext: FeishuEventContext = { p2pChats: new Map() }
  private lastStatus: RemoteChannelStatus = { state: 'stopped' }
  /** 电脑上的时间比飞书快多少，每次连长连接、发消息时拿回应里的时间重估（RemoteInbound.clockAheadMs）。 */
  private clockAheadMs: number | undefined

  constructor(
    private readonly deps: RemoteChannelDependencies,
    private readonly options: FeishuChannelOptions,
  ) {}

  async start(handlers: RemoteChannelHandlers): Promise<void> {
    await this.stop()
    this.handlers = handlers
    this.running = true
    this.lifecycleAbort = new AbortController()
    let stored: string | null
    try {
      stored = await this.deps.readCredential()
    } catch {
      // 不往外抛：抛出去底座会把读凭据的原话（系统钥匙串的英文报错这类）摆上卡片。这里只说「其余」那句。
      if (!this.running) return
      this.running = false
      this.deps.log('warn', 'feishu.credential-read-failed')
      this.setStatus({ state: 'error', message: feishuProblemMessages.other, problem: 'other', halted: true })
      return
    }
    this.credential = parseFeishuCredential(stored)
    if (!this.running) return
    if (!this.credential) {
      this.running = false
      this.setStatus({ state: 'needs-login', message: '尚未填写飞书应用的 App ID 和 App Secret。' })
      return
    }
    this.reconnectDelayMs = minReconnectDelayMs
    void this.connect()
  }

  async stop(): Promise<void> {
    this.running = false
    this.generation += 1
    this.abort?.abort()
    this.abort = null
    this.lifecycleAbort?.abort()
    this.lifecycleAbort = null
    this.clearTimers()
    const socket = this.socket
    this.socket = null
    if (socket) {
      try {
        socket.close()
      } catch {
        // Already closed.
      }
    }
    this.fragments.clear()
    this.token = null
    this.tokenRequest = null
    if (this.lastStatus.state !== 'stopped') this.setStatus({ state: 'stopped' })
  }

  cancelPendingSends(): void {
    this.sendEpoch += 1
    this.sendAbort.abort()
    this.sendAbort = new AbortController()
  }

  async send(peer: RemotePeer, message: RemoteOutbound): Promise<void> {
    await this.post(buildFeishuMessageBody(peer, message))
  }

  /** 发进度卡（YF-15），交回它的 message_id，之后的 updateProgress 拿它原地更新。 */
  async sendProgress(peer: RemotePeer, card: RemoteProgressCard): Promise<string> {
    return await this.postCard(peer, buildFeishuProgressCard(card))
  }

  /**
   * 原地更新进度卡（YF-15）。只换一次令牌，不等不重发：进度隔一会儿就会再更新，下一次带的总是最新的样子。
   */
  async updateProgress(handle: string, card: RemoteProgressCard): Promise<void> {
    await this.patchCard(handle, buildFeishuProgressCard(card), 'feishu.progress-update-failed')
  }

  /** 发审批卡（YK-8），交回它的 message_id，处理过以后 updateApproval 拿它改样子。 */
  async sendApproval(peer: RemotePeer, message: RemoteOutboundApproval): Promise<string> {
    return await this.postCard(peer, buildFeishuApprovalCard(message))
  }

  /** 审批卡改成处理过的样子（YK-8）：标题换成结果，按钮去掉。改不成只是样子没变，手机上那句文字照样发。 */
  async updateApproval(handle: string, message: RemoteOutboundApproval, outcome: RemoteApprovalOutcome): Promise<void> {
    await this.patchCard(handle, buildFeishuApprovalCard(message, outcome), 'feishu.approval-update-failed')
  }

  /**
   * 取消息里的一张图（YF-14，GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image）。
   * 只去 open.feishu.cn，读到 maxBytes 就停；令牌失效换一次，别的失败不重试，手机上说一声让他再发。
   */
  async fetchImage(ref: string, maxBytes: number): Promise<RemoteImageFetchResult> {
    const parsed = parseFeishuImageRef(ref)
    if (!parsed || !this.credential) return { ok: false, reason: 'failed' }
    for (let attempt = 0; ; attempt += 1) {
      let response: RemoteBytesResponse
      try {
        const token = await this.tenantToken()
        response = await requestRemoteBytes({
          fetch: this.deps.fetch,
          url: `${feishuOpenOrigin}/open-apis/im/v1/messages/${parsed.messageId}/resources/${parsed.imageKey}?type=image`,
          allowedOrigins,
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          timeoutMs: imageRequestTimeoutMs,
          maxResponseBytes: maxBytes,
          label,
          ...(this.lifecycleAbort ? { signal: this.lifecycleAbort.signal } : {}),
        })
      } catch (error) {
        if (error instanceof RemoteHttpError && error.reason === 'oversize') return { ok: false, reason: 'too-large' }
        this.deps.log('warn', 'feishu.image-fetch-failed', { reason: error instanceof RemoteHttpError ? error.reason : 'unknown' })
        return { ok: false, reason: 'failed' }
      }
      this.noteServerTime(response.serverTime)
      if (response.ok && response.contentType !== 'application/json') return { ok: true, bytes: response.bytes }
      const code = feishuErrorCode(response)
      if (code !== null && tokenInvalidCodes.has(code) && attempt === 0) {
        this.token = null
        continue
      }
      this.deps.log('warn', 'feishu.image-fetch-failed', { status: response.status, code })
      if (code !== null && imagePermissionCodes.has(code)) return { ok: false, reason: 'permission' }
      if (code === imageTooLargeCode) return { ok: false, reason: 'too-large' }
      return { ok: false, reason: 'failed' }
    }
  }

  private async postCard(peer: RemotePeer, card: Record<string, unknown>): Promise<string> {
    const payload = await this.post({ receive_id: peer.userId, msg_type: 'interactive', content: JSON.stringify(card) })
    const data = isRecord(payload.data) ? payload.data : {}
    const messageId = stringField(data.message_id)
    if (!messageId || !feishuMessageIdPattern.test(messageId)) throw new Error('飞书未返回该卡片的编号')
    return messageId
  }

  /** 原地更新一张发过的卡片（PATCH /open-apis/im/v1/messages/:message_id）。 */
  private async patchCard(handle: string, card: Record<string, unknown>, failureEvent: string): Promise<void> {
    if (!this.credential) throw new Error('飞书渠道未运行')
    if (!feishuMessageIdPattern.test(handle)) throw new Error('飞书卡片编号无效')
    const body = { content: JSON.stringify(card) }
    for (let attempt = 0; ; attempt += 1) {
      const token = await this.tenantToken()
      const response = await requestRemoteJson({
        fetch: this.deps.fetch,
        url: `${feishuOpenOrigin}/open-apis/im/v1/messages/${handle}`,
        allowedOrigins,
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}` },
        body,
        timeoutMs: requestTimeoutMs,
        maxResponseBytes,
        label,
        ...(this.lifecycleAbort ? { signal: this.lifecycleAbort.signal } : {}),
      })
      this.noteServerTime(response.serverTime)
      const payload = isRecord(response.payload) ? response.payload : {}
      const code = numberField(payload.code)
      const outcome = classifyFeishuSendResponse(response.status, code)
      if (outcome === 'sent') return
      if (outcome === 'token-invalid' && attempt === 0) {
        this.token = null
        continue
      }
      this.deps.log('warn', failureEvent, { status: response.status, code })
      throw new Error(`飞书未能更新该卡片（错误码 ${code ?? response.status}）`)
    }
  }

  /** 发一条消息，交回飞书的应答（发进度卡要从里面取 message_id）。 */
  private async post(message: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.credential) throw new Error('飞书渠道未运行')
    // 一条消息不管重发几次都带同一个 uuid：第一次其实已经发到了、只是回应在路上断了时，飞书一小时内
    // 只认一次，手机上不会出现两条一样的（尤其是审批卡，两张卡同一个编号会让人以为要点两次）。
    const body = { ...message, uuid: randomUUID() }
    const epoch = this.sendEpoch
    const sendSignal = this.sendAbort.signal
    const requestSignal = this.lifecycleAbort
      ? AbortSignal.any([this.lifecycleAbort.signal, sendSignal])
      : sendSignal
    let tokenRefreshed = false
    let retries = 0
    for (;;) {
      // 电脑上关了遥控（M14）：等着重发、换完令牌要再发的这一条不再发。不然手机上先收到「已关闭」，过几秒又冒出一条。
      if (epoch !== this.sendEpoch || sendSignal.aborted) {
        this.deps.log('info', 'feishu.send-cancelled', { retry: retries })
        throw new Error('飞书遥控已关闭，这条消息不再发送')
      }
      let response: RemoteJsonResponse
      try {
        const token = await this.tenantToken()
        response = await requestRemoteJson({
          fetch: this.deps.fetch,
          url: `${feishuOpenOrigin}/open-apis/im/v1/messages?receive_id_type=open_id`,
          allowedOrigins,
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body,
          timeoutMs: requestTimeoutMs,
          maxResponseBytes,
          label,
          signal: requestSignal,
        })
      } catch (error) {
        if (epoch !== this.sendEpoch || sendSignal.aborted) {
          this.deps.log('info', 'feishu.send-cancelled', { retry: retries })
          throw new Error('飞书遥控已关闭，这条消息不再发送')
        }
        const reason = transientFeishuRequestFailure(error)
        if (!reason) throw error
        if (retries >= sendRetryDelaysMs.length) {
          this.deps.log('warn', 'feishu.send-failed', { reason })
          throw error
        }
        this.deps.log('warn', 'feishu.send-retry', { reason, retry: retries + 1 })
        await this.sleep(sendRetryDelaysMs[retries], requestSignal)
        retries += 1
        continue
      }
      this.noteServerTime(response.serverTime)
      const payload = isRecord(response.payload) ? response.payload : {}
      const code = numberField(payload.code)
      const outcome = classifyFeishuSendResponse(response.status, code)
      if (outcome === 'sent') return payload
      if (outcome === 'token-invalid' && !tokenRefreshed) {
        tokenRefreshed = true
        this.token = null
        continue
      }
      if (outcome === 'retry' && retries < sendRetryDelaysMs.length) {
        this.deps.log('warn', 'feishu.send-retry', { status: response.status, code, retry: retries + 1 })
        await this.sleep(sendRetryDelaysMs[retries], requestSignal)
        retries += 1
        continue
      }
      this.deps.log('warn', 'feishu.send-failed', { status: response.status, code })
      throw new Error(`飞书未能发送该消息（错误码 ${code ?? response.status}）`)
    }
  }

  private sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (this.options.sleep) return this.options.sleep(milliseconds)
    return defaultSleep(milliseconds, signal)
  }

  private noteServerTime(serverTime: number | undefined): void {
    if (serverTime !== undefined) this.clockAheadMs = this.deps.now() - serverTime
  }

  private setStatus(status: RemoteChannelStatus): void {
    if (status.state === this.lastStatus.state && status.message === this.lastStatus.message && status.problem === this.lastStatus.problem
      && status.halted === this.lastStatus.halted) return
    this.lastStatus = status
    this.handlers?.onStatus(status)
  }

  private tenantToken(): Promise<string> {
    const credential = this.credential
    if (!credential) return Promise.reject(new Error('飞书渠道未运行'))
    if (this.token && this.token.expiresAt > this.deps.now()) return Promise.resolve(this.token.token)
    if (!this.tokenRequest) {
      const request = requestFeishuTenantToken(this.deps.fetch, credential, this.deps.now())
      this.tokenRequest = request
      request.then(
        (token) => {
          if (this.tokenRequest === request) this.token = token
        },
        (error: unknown) => {
          // 不停遥控的那些也记下状态和 code，好对上飞书实际回了什么（YR-4）；应答原文不记。
          if (error instanceof FeishuTokenResponseError) this.deps.log('warn', 'feishu.token-failed', { status: error.status, code: error.code })
        },
      ).finally(() => {
        if (this.tokenRequest === request) this.tokenRequest = null
      })
    }
    return this.tokenRequest.then((token) => token.token).catch((error: unknown) => {
      if (error instanceof FeishuAuthError) this.failAuth()
      throw error
    })
  }

  private failAuth(): void {
    this.deps.log('warn', 'feishu.auth-failed')
    void this.stop().then(() => this.setStatus({ state: 'needs-login', message: needsLoginMessage, problem: 'credential' }))
  }

  private clearTimers(): void {
    for (const timer of [this.pingTimer, this.pongTimer, this.reconnectTimer, this.handshakeTimer]) {
      if (timer) clearTimeout(timer)
    }
    this.pingTimer = null
    this.pongTimer = null
    this.reconnectTimer = null
    this.handshakeTimer = null
  }

  private async connect(): Promise<void> {
    const credential = this.credential
    if (!this.running || !credential) return
    const generation = ++this.generation
    this.setStatus(this.lastStatus.state === 'connected' || this.lastStatus.message
      ? { state: 'connecting', message: '无法连接飞书，正在重试。' }
      : { state: 'connecting' })
    const controller = new AbortController()
    this.abort = controller
    let result: FeishuEndpointResult
    try {
      const response = await requestRemoteJson({
        fetch: this.deps.fetch,
        url: `${feishuOpenOrigin}/callback/ws/endpoint`,
        allowedOrigins,
        method: 'POST',
        headers: { locale: 'zh' },
        body: { AppID: credential.appId, AppSecret: credential.appSecret },
        timeoutMs: requestTimeoutMs,
        maxResponseBytes,
        label,
        signal: controller.signal,
      })
      this.noteServerTime(response.serverTime)
      result = parseFeishuEndpointResponse(response.payload)
      if (result.kind === 'retry') {
        // 飞书回了话却没给连接地址（忙、内部出错、不认识的 code、网关拦截页）：记下状态和 code，好对上飞书实际回了什么
        // （W-6）；应答原文不记。
        const code = isRecord(response.payload) ? numberField(response.payload.code) : null
        this.deps.log('warn', 'feishu.endpoint-retry', { status: response.status, code })
      }
    } catch (error) {
      if (generation !== this.generation) return
      this.deps.log('warn', 'feishu.endpoint-failed', {
        reason: error instanceof RemoteHttpError ? error.reason : 'unknown',
      })
      result = { kind: 'retry' }
    }
    if (generation !== this.generation || !this.running) return
    if (result.kind === 'auth-failed') {
      this.failAuth()
      return
    }
    if (result.kind === 'connection-limit') {
      this.deps.log('warn', 'feishu.connection-limit')
      await this.stop()
      this.setStatus({ state: 'error', message: feishuProblemMessages['connection-limit'], problem: 'connection-limit', halted: true })
      return
    }
    if (result.kind === 'retry') {
      this.scheduleReconnect()
      return
    }
    this.serviceId = result.serviceId
    this.pingIntervalMs = result.pingIntervalMs
    this.reconnectNonceMs = result.reconnectNonceMs
    this.openSocket(result.url, generation)
  }

  private openSocket(url: string, generation: number): void {
    let socket: FeishuSocket
    try {
      socket = (this.options.createSocket ?? defaultCreateSocket)(url)
      socket.binaryType = 'arraybuffer'
    } catch {
      this.deps.log('warn', 'feishu.socket-create-failed')
      this.scheduleReconnect()
      return
    }
    this.socket = socket
    let opened = false
    this.handshakeTimer = setTimeout(() => {
      if (opened || generation !== this.generation) return
      this.deps.log('warn', 'feishu.handshake-timeout')
      this.dropSocket(generation)
    }, handshakeTimeoutMs)
    this.handshakeTimer.unref?.()
    socket.addEventListener('open', () => {
      if (generation !== this.generation) return
      opened = true
      if (this.handshakeTimer) clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
      this.reconnectDelayMs = minReconnectDelayMs
      this.deps.log('info', 'feishu.connected')
      this.setStatus({ state: 'connected' })
      this.ping(generation)
    })
    socket.addEventListener('message', (event) => {
      if (generation !== this.generation) return
      this.onSocketMessage(event.data, generation)
    })
    socket.addEventListener('error', () => {
      if (generation !== this.generation) return
      this.deps.log('warn', 'feishu.socket-error')
    })
    socket.addEventListener('close', () => {
      if (generation !== this.generation) return
      this.deps.log('info', 'feishu.socket-closed')
      this.dropSocket(generation)
    })
  }

  /** 这条连接不能用了：清掉、按退避重连。 */
  private dropSocket(generation: number): void {
    if (generation !== this.generation) return
    const socket = this.socket
    this.socket = null
    this.generation += 1
    this.clearTimers()
    if (socket) {
      try {
        socket.close()
      } catch {
        // Already closed.
      }
    }
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return
    const jitter = this.reconnectNonceMs > 0 ? Math.floor((this.options.random ?? Math.random)() * this.reconnectNonceMs) : 0
    const delay = Math.min(maxReconnectDelayMs, this.reconnectDelayMs + jitter)
    this.reconnectDelayMs = Math.min(maxReconnectDelayMs, this.reconnectDelayMs * 2)
    this.setStatus({ state: 'connecting', message: '无法连接飞书，正在重试。' })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private sendFrame(frame: FeishuFrame): void {
    const socket = this.socket
    if (!socket || socket.readyState !== socketOpen) return
    try {
      socket.send(encodeFeishuFrame(frame))
    } catch {
      this.deps.log('warn', 'feishu.frame-send-failed')
    }
  }

  private ping(generation: number): void {
    if (generation !== this.generation) return
    this.sendFrame({
      seqId: 0n,
      logId: 0n,
      service: this.serviceId,
      method: feishuFrameMethod.control,
      headers: [{ key: 'type', value: 'ping' }],
    })
    if (this.pongTimer) clearTimeout(this.pongTimer)
    this.pongTimer = setTimeout(() => {
      this.deps.log('warn', 'feishu.pong-timeout')
      this.dropSocket(generation)
    }, pongTimeoutMs)
    this.pongTimer.unref?.()
    this.pingTimer = setTimeout(() => this.ping(generation), this.pingIntervalMs)
    this.pingTimer.unref?.()
  }

  private onSocketMessage(data: unknown, generation: number): void {
    const bytes = toBytes(data)
    if (!bytes) return
    // 收到任何一帧都说明连接还活着。
    if (this.pongTimer) clearTimeout(this.pongTimer)
    this.pongTimer = null
    let frame: FeishuFrame
    try {
      frame = decodeFeishuFrame(bytes)
    } catch {
      this.deps.log('warn', 'feishu.frame-invalid', { bytes: bytes.byteLength })
      return
    }
    if (frame.method === feishuFrameMethod.control) {
      this.onControlFrame(frame)
      return
    }
    if (frame.method === feishuFrameMethod.data) this.onDataFrame(frame, generation)
  }

  private onControlFrame(frame: FeishuFrame): void {
    if (feishuFrameHeader(frame, 'type') !== 'pong' || !frame.payload) return
    try {
      const pong: unknown = JSON.parse(textDecoder.decode(frame.payload))
      if (isRecord(pong)) {
        this.pingIntervalMs = clampInterval(numberField(pong.PingInterval), this.pingIntervalMs, minPingIntervalMs)
        const nonce = numberField(pong.ReconnectNonce)
        if (nonce !== null) this.reconnectNonceMs = clampInterval(nonce, 0, 0)
      }
    } catch {
      this.deps.log('warn', 'feishu.pong-invalid')
    }
  }

  private onDataFrame(frame: FeishuFrame, generation: number): void {
    if (feishuFrameHeader(frame, 'type') !== 'event') return
    const messageId = feishuFrameHeader(frame, 'message_id') ?? ''
    let merged: Uint8Array | null
    try {
      merged = this.fragments.merge(
        messageId,
        Number(feishuFrameHeader(frame, 'sum') ?? '1'),
        Number(feishuFrameHeader(frame, 'seq') ?? '0'),
        frame.payload ?? new Uint8Array(),
        this.deps.now(),
      )
    } catch {
      this.deps.log('warn', 'feishu.fragment-invalid')
      return
    }
    if (!merged) return
    let payload: unknown = null
    try {
      payload = JSON.parse(textDecoder.decode(merged))
    } catch {
      this.deps.log('warn', 'feishu.event-unparsable', { bytes: merged.byteLength })
    }
    // 先回执再处理：飞书 3 秒内收不到回执会重投，底座处理慢也不该让它重投。
    this.acknowledge(frame, generation)
    if (payload === null) return
    if (isRecord(payload) && 'encrypt' in payload) {
      this.deps.log('warn', 'feishu.event-encrypted')
      return
    }
    const parsed = parseFeishuEvent(payload, this.eventContext)
    if (parsed.eventId) {
      if (this.seenEvents.has(parsed.eventId)) return
      this.seenEvents.add(parsed.eventId)
      if (this.seenEvents.size > seenEventLimit) {
        const oldest = this.seenEvents.values().next().value
        if (oldest !== undefined) this.seenEvents.delete(oldest)
      }
    }
    if (!parsed.inbound) return
    const inbound = this.clockAheadMs === undefined ? parsed.inbound : { ...parsed.inbound, clockAheadMs: this.clockAheadMs }
    try {
      this.handlers?.onInbound(inbound)
    } catch {
      this.deps.log('error', 'feishu.inbound-handler-failed')
    }
  }

  private acknowledge(frame: FeishuFrame, generation: number): void {
    if (generation !== this.generation) return
    this.sendFrame({
      ...frame,
      headers: [...frame.headers, { key: 'biz_rt', value: '0' }],
      payload: textEncoder.encode(JSON.stringify({ code: 200, data: Buffer.from('{}').toString('base64') })),
    })
  }
}

export function createFeishuRemoteChannel(deps: RemoteChannelDependencies, options: FeishuChannelOptions = {}): RemoteChannelAdapter {
  return new FeishuRemoteChannel(deps, options)
}
