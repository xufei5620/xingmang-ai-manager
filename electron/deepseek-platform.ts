// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

// Codex「DeepSeek 开放平台」来源（客户自带 DeepSeek 密钥，2026-12-01 yoyo 定，界面字同日回「DS正式文案确认」）
// 在主进程和配置框之间共用的那几样：接口地址、两个型号、创建密钥那一页、密钥格式和五句报错。只 import
// 零依赖的 pasted-api-key：渲染层也打包这个文件。
//
// 地址、型号照 DeepSeek「接入 Codex」与 Responses 文档（2026-12-01）：Responses 的 base_url 是
// https://api.deepseek.com，型号只有 deepseek-flash（能看图）和 deepseek-v4-pro。
import { normalizePastedApiKey } from './pasted-api-key'

/** 写进 Codex 的 base_url；Codex 把请求发到它后面的 /responses。 */
export const deepSeekPlatformBaseUrl = 'https://api.deepseek.com'

/** 「验证密钥」问的那一处：列出这把密钥能用的型号，不扣钱（DeepSeek 文档「列出模型」）。 */
export const deepSeekPlatformModelsUrl = `${deepSeekPlatformBaseUrl}/models`

/**
 * 「前往 DeepSeek 开放平台创建密钥」：DeepSeek 文档里创建 API 密钥的那一页。主进程外链白名单与配置框读同一条
 * （I12 全等匹配），带别的路径、参数的照样拦下。
 */
export const deepSeekPlatformApiKeysUrl = 'https://platform.deepseek.com/api_keys'

/** 两个型号，第一个是默认（能看图，界面写「推荐」）。 */
export const deepSeekCodexModels = ['deepseek-flash', 'deepseek-v4-pro'] as const
export type DeepSeekCodexModel = (typeof deepSeekCodexModels)[number]
export const defaultDeepSeekCodexModel: DeepSeekCodexModel = 'deepseek-flash'

export function isDeepSeekCodexModel(value: string): value is DeepSeekCodexModel {
  return (deepSeekCodexModels as readonly string[]).includes(value)
}

/** 「验证密钥」通过时交回配置框的：这把密钥能用的两个型号里有哪几个。没有密钥，也没有 DeepSeek 的原话。 */
export interface DeepSeekKeyCheckResult {
  /** DeepSeek 没列（以后改了名）时是空的，密钥照样算验证通过。 */
  models: DeepSeekCodexModel[]
}

/** yoyo 确认过的五句（自带密钥-界面字.md 第 3 节），主进程报、配置框认的都是这几句。 */
export const deepSeekKeyMessages = {
  empty: '请输入 DeepSeek 密钥',
  format: 'DeepSeek 密钥格式不正确，请复制完整的密钥',
  invalid: 'DeepSeek 密钥无效，请前往 DeepSeek 开放平台核对后重新输入',
  balance: 'DeepSeek 账户余额不足，请前往 DeepSeek 开放平台充值',
  unreachable: '无法连接 DeepSeek 服务，请检查网络连接后重试',
} as const

// DeepSeek 的密钥是 sk- 加一串字母数字（开放平台「API keys」页复制出来的样子）。这里只拦明显不是密钥的：
// 漏了 sk-、只复制了半截、夹着别的字符；对不对由「验证密钥」问 DeepSeek。
const deepSeekKeyPattern = /^sk-[A-Za-z0-9_-]{16,200}$/

/** 页面和主进程先过同一遍（去掉粘贴带进来的空白、零宽字符），返回要用的那串；格式不对返回 null。 */
export function normalizeDeepSeekKey(value: string): string | null {
  const key = normalizePastedApiKey(value)
  return deepSeekKeyPattern.test(key) ? key : null
}

/** 空的、格式不对的各报各的那句；能用返回 null。 */
export function deepSeekKeyIssue(value: string): string | null {
  if (!normalizePastedApiKey(value)) return deepSeekKeyMessages.empty
  return normalizeDeepSeekKey(value) === null ? deepSeekKeyMessages.format : null
}

/**
 * Codex 配置里的这个地址是不是 DeepSeek 开放平台。只认 https、主机恰好是 api.deepseek.com、没有端口和账号，
 * 路径为空或 /v1（DeepSeek 别的文档里常见的写法）；客户照 DeepSeek 自己的一键脚本写的（末尾带 /）也算。
 * 别的主机名一概不算，免得 api.deepseek.com.evil.example 这种被当成 DeepSeek。
 */
export function isDeepSeekPlatformBaseUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return false
  }
  return url.protocol === 'https:' && url.hostname === 'api.deepseek.com' && url.port === ''
    && url.username === '' && url.password === '' && url.search === '' && url.hash === ''
    && ['', '/', '/v1', '/v1/'].includes(url.pathname)
}
