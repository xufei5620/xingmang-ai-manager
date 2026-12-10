import { isCliModelName } from './cli-model-defaults'
import { relayEndpointForUrl } from './relay-sites'

// Antigravity（谷歌的 agy 命令行和 Antigravity 桌面端）接中转，走的是它没写进文档的「企业网关」模式：有了地址、
// 密钥、接口和型号菜单这四样，它就不要谷歌登录，把请求发到 `<地址>/v1beta/models/<型号>:streamGenerateContent?alt=sse`，
// 密钥放在 `Authorization: Bearer` 里。命令行和桌面端认同一套（桌面端把它交给自带的 language_server）。
// 这四样可以是下面四个环境变量，也可以写在它自己的设置文件 ~/.gemini/config/config.json 顶层的 gateway、models 里，
// 环境变量逐项盖过文件。2026-11-23 先核了环境变量（agy 1.5.15、桌面端 2.34.0），2026-12-06 又核了设置文件
// （agy 1.5.25、桌面端 2.38.0，从开始菜单、程序坞打开的也读它），都是 GitHub 临时机器对本机假接口，没有碰中转；
// 中转那边 /v1beta 认 Bearer、思考强度原样转发，是服务端查出来的。星芒写设置文件（antigravity-config-file.ts），
// 星芒打开它时同一份也放在环境里交给它；这里的四个名字也是星芒内部记这一份设置的写法。admin_settings.json 管的是
// 整台电脑，不写。

/** Antigravity 认的四个网关变量，次序就是星芒记这一份设置的次序。 */
export const antigravityGatewayVariableNames = [
  'AGY_LLM_GATEWAY_URL',
  'AGY_LLM_GATEWAY_API_KEY',
  'AGY_LLM_GATEWAY_WIRE_PROTOCOL',
  'AGY_LLM_GATEWAY_MODELS',
] as const

export type AntigravityGatewayVariableName = typeof antigravityGatewayVariableNames[number]

export type AntigravityGatewayEnvironment = Readonly<Record<AntigravityGatewayVariableName, string>>

/** 写设置那一步的结果：设置文件里已经一字不差时什么都不写，答 unchanged。 */
export type AntigravityEnvironmentWriteOutcome = 'written' | 'unchanged'

/** 撤设置那一步的结果：撤掉了星芒写的那一份（removed），或者本来就没有、已经不是那一份了（unchanged）。 */
export type AntigravityEnvironmentClearOutcome = 'removed' | 'unchanged'

/** 读回来的设置：只有是字符串的那几个，没有的不出现。值里有密钥，只在主进程里用，不进日志、不过 IPC（I3）。 */
export type AntigravityEnvironmentValues = Partial<Record<AntigravityGatewayVariableName, string>>

/**
 * Antigravity 自己菜单里的 Gemini 型号，次序照官方菜单（yoyo 12-04 Ultra 账号的截图，与 antigravity.google/docs/models
 * 个人版一致；4 Argon、3.8 Flash 等 11-30 起不在个人版菜单里，yoyo 12-04 回「反重力四行」不要）。官方另有两个 Claude，
 * 走 Gemini 分组进不来，不列。只列不带后缀的名字：Antigravity 认得它们，显示成「Gemini 4 Neon (High)」这样的官方名字；
 * 中转把同一个型号的各档思考强度拆成 -high、-max 这些名字，写进菜单只会多出同名的几行和原样显示的英文名（yoyo 12-04 截图）。
 * 谷歌换了菜单就照官方改这里。
 */
export const antigravityOfficialModels: readonly string[] = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
]

/**
 * 编排器：写进菜单就多一行「Orchestrator · Gemini 4 Neon High」，跟官方那一行一样（2026-12-04 GitHub 临时机器对假接口实测，
 * 桌面端 2.38.0、agy 1.5.24；不写就没有这一行，写 orchestrator 只会原样发出去）。选它发话，请求都发给 gemini-4-neon；
 * 官方说执行的是 Gemini 4 Hydrogen，这一步没触发到。所以分组里 Neon 和 Hydrogen 都列出来时才放，排在三个型号后面，同官方。
 */
export const antigravityOrchestratorModel = 'gemini-pro-orchestrator'
const antigravityOrchestratorNeeds: readonly string[] = ['gemini-4-neon', 'gemini-4-hydrogen']

/**
 * 默认型号：yoyo 12-04 回「反重力默认Neon」，跟官方一样，也是官方次序的第一个。菜单里有它就排第一，Antigravity 拿第一个当默认；
 * 分组没列它时照官方次序，第一个列出来的当默认（中转那边把 Neon 拿掉，菜单就自己变成 Carbon 打头、没有编排器）。
 */
export const antigravityDefaultModel = 'gemini-4-neon'

/**
 * 内置生图用的型号（yoyo 12-10 选「接上生图」）。Antigravity 的内置生图（image-generator 子代理调 generate_image）
 * 走网关时只从型号清单里找它认得的生图型号；清单里一个都没有就报「no image generation models available」，
 * 请求都不发。2026-12-10 GitHub 临时机器对本机假接口实测（agy 1.5.27，Windows、Linux）：清单里有下面任何一个，
 * 它就拿同一把密钥发 `POST <地址>/v1beta/models/<型号>:generateContent`（不是流式，只带提示词和 imageConfig.aspectRatio），
 * 回来的图存进对话目录；这三个不进聊天的模型菜单。`nano-banana-pro-preview`、`gemini-nano-banana-2.1`、
 * `gemini-nano-banana-3`、`nano-banana-3` 它不拿来生图（照样报上面那句），还会被当成聊天型号原名多出一行，所以不收；
 * 中转 Gemini 分组里这几个名字能出图也没用（同日第二轮，run 48492764772）。桌面端 2.39.0 的 language_server 里
 * 认的是同一串名字（只搜了字符串，没演过）。0.2.25、0.2.26 把分组全部型号写进菜单，分组有 gemini-3.1-flash-image
 * 时本来就能生图（同一轮用那时的四个环境变量实测过）；0.2.27 菜单改成官方四行（#2288）把它丢了，这里补回来。
 * 认得的同时有几个时挑哪个没分清（3-pro-image 排在 3.1-flash-image 前面时用了前者，是看先后还是它自己偏好不知道），
 * 所以只放一个，按这里的先后挑分组里列出的第一个：Nano Banana 2 在前，Pro 其次。分组里没有就不放。
 */
export const antigravityImageModels: readonly string[] = [
  'gemini-3.1-flash-image',
  'gemini-3-pro-image',
  'gemini-2.5-flash-image',
]

// genai 是 Gemini 原生接口，中转的 Gemini 分组走的就是它。另一种 openai 打 /v1/chat/completions，思考强度
// 换成 reasoning_effort，型号名照样会被改写（第八轮实测），没有好处。
const antigravityWireProtocol = 'genai'

// 远程地址 Antigravity 只认 https（http 只许本机），后面的 /v1beta 它自己接，所以这里只收站点的裸域。
const invalidGatewayUrlMessage = '连接地址无效，未修改 Antigravity 的设置'

/**
 * 型号菜单就是 AGY_LLM_GATEWAY_MODELS：逗号隔开，整份就是菜单，第一个是默认。yoyo 12-04 问能不能跟官方展示的一样：
 * 这把密钥当时列出的型号里，只留官方菜单里有的那几个（antigravityOfficialModels），照官方的先后排，默认排第一；
 * 编排器要的型号都列出来了，再在后面补上编排器；分组里有内置生图认得的型号（antigravityImageModels），最后再放一个，
 * 它不进聊天菜单，只给内置生图用。菜单跟着分组走：中转那边拿掉哪个型号，菜单里就少哪一行，不用改这里。
 * 留下的不按能不能用再筛，用了报错另说（11-23 定的）。一个官方型号都没列出来时（别的站的分组型号名不一样）照旧整份放进去，
 * 免得菜单是空的、设置写不成；默认在里面就排第一，其余照列表原来的先后。
 *
 * 名字原样进一份逗号分隔的列表，所以照 isCliModelName 收窄（I5）：带逗号、空白、引号的那一个丢掉。
 * Antigravity 认得的名字它自己会改写：-low/-medium/-high/-xhigh 拆成不带后缀的型号加思考强度，
 * gemini-3.1-pro-preview 发成 gemini-3.1-pro 等（第七到十轮实测，五种写法都绕不开）。这里不替它改名。
 */
export function buildAntigravityModelMenu(models: readonly string[]): string[] {
  const usable = [...new Set(models.map((model) => model.trim()))].filter(isCliModelName)
  const official = antigravityOfficialModels.filter((model) => usable.includes(model))
  if (!official.length) {
    if (!usable.includes(antigravityDefaultModel)) return usable
    return [antigravityDefaultModel, ...usable.filter((model) => model !== antigravityDefaultModel)]
  }
  const menu = official.includes(antigravityDefaultModel)
    ? [antigravityDefaultModel, ...official.filter((model) => model !== antigravityDefaultModel)]
    : official
  if (antigravityOrchestratorNeeds.every((model) => usable.includes(model))) menu.push(antigravityOrchestratorModel)
  const imageModel = antigravityImageModels.find((model) => usable.includes(model))
  if (imageModel) menu.push(imageModel)
  return menu
}

/**
 * 站点 Gemini 那一项的地址，收成 Antigravity 要的样子：https、只有域名、是中转某条线路自己的地址。
 * 密钥跟着这个地址走，所以别名、路径、查询串、账号密码一律不收，不认识的主机也不收。
 */
export function normalizeAntigravityGatewayUrl(value: string): string {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(invalidGatewayUrlMessage)
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash
    || parsed.pathname !== '/' || !relayEndpointForUrl(parsed.origin)) {
    throw new Error(invalidGatewayUrlMessage)
  }
  return parsed.origin
}

export interface AntigravityGatewayInput {
  /** 当前账号站点、当前线路上 Gemini 那一项的地址（relayProviderBaseUrls 的 gemini）。 */
  baseUrl: string
  /** Gemini 分组的密钥。 */
  apiKey: string
  /** 这把密钥 /v1/models 当时列出的型号。 */
  models: readonly string[]
}

/**
 * 要写给 Antigravity 的那一份设置。地址、密钥、型号有一样不对就整份不给，调用方什么都不写，
 * 免得留下一半新一半旧的设置。
 */
export function buildAntigravityGatewayEnvironment(input: AntigravityGatewayInput): AntigravityGatewayEnvironment {
  const url = normalizeAntigravityGatewayUrl(input.baseUrl)
  const apiKey = input.apiKey.trim()
  // 密钥会进设置文件和交给 Antigravity 的环境：不许空白、引号、反斜杠、%、$ 和控制字符。
  if (!/^[A-Za-z0-9._~+/=-]{8,256}$/.test(apiKey)) throw new Error('密钥格式无效，未修改 Antigravity 的设置')
  const menu = buildAntigravityModelMenu(input.models)
  if (!menu.length) throw new Error('当前密钥没有可用的模型，未修改 Antigravity 的设置')
  return {
    AGY_LLM_GATEWAY_URL: url,
    AGY_LLM_GATEWAY_API_KEY: apiKey,
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: antigravityWireProtocol,
    AGY_LLM_GATEWAY_MODELS: menu.join(','),
  }
}

/**
 * 写之前再核一遍整份：四个都在、都不空、都不跨行。调用方本该只拿 buildAntigravityGatewayEnvironment 的结果来，
 * 这里挡的是别的路子拼出来的半份，免得留下一半新一半旧的设置。
 */
export function assertCompleteAntigravityEnvironment(environment: AntigravityEnvironmentValues): asserts environment is AntigravityGatewayEnvironment {
  for (const name of antigravityGatewayVariableNames) {
    const value: unknown = environment[name]
    if (typeof value !== 'string' || !value || /[\0\r\n]/.test(value)) {
      throw new Error('Antigravity 的连接设置不完整，未作任何修改')
    }
  }
}
