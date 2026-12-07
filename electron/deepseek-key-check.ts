// 配置框「验证密钥」和保存 DeepSeek 开放平台来源之前，主进程替客户问 DeepSeek 一次这把密钥能不能用：
// GET https://api.deepseek.com/models，列型号不扣钱。I10 四件都在这里：地址写死、10 秒超时、响应体
// 上限 256 KB、不跟跳转（跳转一律当连不上，免得带着密钥被带去别的主机）。密钥只放在 Authorization 头里，
// 不进日志、不回渲染层。
import { readBoundedResponseText } from './bounded-response'
import {
  deepSeekKeyMessages,
  deepSeekPlatformModelsUrl,
  isDeepSeekCodexModel,
  type DeepSeekCodexModel,
  type DeepSeekKeyCheckResult,
} from './deepseek-platform'
import { classifyNetworkFailure, networkFailureCode, type NetworkFailureReason } from './network-failure'

const checkTimeoutMs = 10_000
const maxResponseBytes = 256 * 1024

/** 验证没过的原因，日志只记它，不记原话（原话里可能带着请求的地址和密钥片段）。 */
export type DeepSeekKeyFailure = 'invalid' | 'balance' | 'unreachable'

export class DeepSeekKeyCheckError extends Error {
  readonly failure: DeepSeekKeyFailure
  readonly status: number | null
  /** 连不上时 network-failure.ts 认出来的是哪一种（断网、代理、证书……），只给日志；认不出是 null。 */
  readonly networkReason: NetworkFailureReason | null
  /** 同上，只取一个错误码词（ERR_…、ECONNREFUSED），不拿原文。 */
  readonly networkCode: string | null

  constructor(failure: DeepSeekKeyFailure, status: number | null = null, cause?: unknown) {
    super(deepSeekKeyMessages[failure])
    this.name = 'DeepSeekKeyCheckError'
    this.failure = failure
    this.status = status
    this.networkReason = cause === undefined ? null : classifyNetworkFailure(cause)
    this.networkCode = cause === undefined ? null : networkFailureCode(cause)
  }
}

/**
 * DeepSeek 的错误码表（2026-12-01）：401 是密钥不对，402 是余额用完。403 也按密钥不对说：同一把密钥在
 * DeepSeek 那边被停用时只会是这两种之一。其余的（429 太频繁、5xx 维护、拦截页、跳转）客户能做的只有过一会儿
 * 再试，统一说连不上，原样状态码留给日志。
 */
export function deepSeekKeyFailureForStatus(status: number): DeepSeekKeyFailure {
  if (status === 401 || status === 403) return 'invalid'
  if (status === 402) return 'balance'
  return 'unreachable'
}

/** 从 /models 的回答里挑出认得的型号；回答不是那个样子（被换成了别的页面）返回 null。 */
export function deepSeekModelsFromResponse(text: string): DeepSeekCodexModel[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { data?: unknown }).data)) return null
  const models: DeepSeekCodexModel[] = []
  for (const entry of (parsed as { data: unknown[] }).data) {
    const id = entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : null
    if (typeof id === 'string' && isDeepSeekCodexModel(id) && !models.includes(id)) models.push(id)
  }
  return models
}

export async function checkDeepSeekKey(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<DeepSeekKeyCheckResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('DeepSeek 验证超时')), checkTimeoutMs)
  try {
    let response: Response
    try {
      response = await fetchImpl(deepSeekPlatformModelsUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
      })
    } catch (error) {
      throw new DeepSeekKeyCheckError('unreachable', null, error)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new DeepSeekKeyCheckError(deepSeekKeyFailureForStatus(response.status), response.status)
    }
    // fetch 跟了跳转（实现不认 manual）也不收：只认回答确实来自 DeepSeek 那一处。
    if (response.url && !sameEndpoint(response.url)) {
      await response.body?.cancel().catch(() => undefined)
      throw new DeepSeekKeyCheckError('unreachable', response.status)
    }
    let text: string
    try {
      text = await readBoundedResponseText(response, maxResponseBytes, 'DeepSeek 型号列表', { guard: { signal: controller.signal } })
    } catch (error) {
      throw new DeepSeekKeyCheckError('unreachable', response.status, error)
    }
    const models = deepSeekModelsFromResponse(text)
    if (models === null) throw new DeepSeekKeyCheckError('unreachable', response.status)
    return { models }
  } finally {
    clearTimeout(timer)
  }
}

function sameEndpoint(value: string): boolean {
  try {
    const url = new URL(value)
    const expected = new URL(deepSeekPlatformModelsUrl)
    return url.origin === expected.origin && url.pathname === expected.pathname && url.username === '' && url.password === ''
  } catch {
    return false
  }
}
