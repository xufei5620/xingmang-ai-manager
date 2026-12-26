import type { ActiveProviderId } from '../catalog'
import { isImageChatGroup, resolveAiModelCapability } from '../ai-chat-protocol'
import { resolveManagedCliGroup, type AccountGroupHints } from '../managed-cli-groups'

/** 直接请求模型，不启动各家的命令行工具，所以按型号系列分，不按工具分。 */
export type ModelFamily = 'deepseek' | 'gpt' | 'claude' | 'grok' | 'gemini'

export const modelFamilies: readonly ModelFamily[] = ['deepseek', 'gpt', 'claude', 'grok', 'gemini']

interface FamilyRule {
  readonly displayName: string
  /** 这一系列平时归哪个分组；没有对应工具的靠型号名去各个分组里找。 */
  readonly provider: ActiveProviderId | null
  readonly models: RegExp
  /** 排在前面的先用，都没有再用剩下的。 */
  readonly tiers: readonly RegExp[]
  readonly excluded: RegExp
}

const rules: Readonly<Record<ModelFamily, FamilyRule>> = {
  deepseek: { displayName: 'DeepSeek', provider: null, models: /^deepseek-/i, tiers: [/flash|chat/i, /pro/i], excluded: /reasoner|coder|ocr|vl/i },
  gpt: { displayName: 'GPT', provider: 'codex', models: /^gpt-\d/i, tiers: [], excluded: /mini|nano|codex|-pro|audio|realtime|search|transcribe|tts/i },
  claude: { displayName: 'Claude', provider: 'claude', models: /^claude-(?:opus|sonnet|haiku|fable|\d)/i, tiers: [/sonnet/i, /opus/i], excluded: /instant/i },
  grok: { displayName: 'Grok', provider: 'grok', models: /^grok-\d/i, tiers: [], excluded: /mini|code|build|vision/i },
  gemini: { displayName: 'Gemini', provider: null, models: /^gemini-\d/i, tiers: [/flash/i, /pro/i], excluded: /lite|live|tts|audio|embedding|computer/i },
}

export function modelFamilyName(family: ModelFamily): string {
  return rules[family].displayName
}

/** claude-opus-5-5 是 5.5，deepseek-v4-pro 是 4；末尾的日期不算版本。 */
function readVersion(model: string): number {
  const match = /(?:^|[-v])(\d{1,2})(?:[.-](\d{1,2}))?(?![\d])/i.exec(model)
  return match ? Number(match[1]) + Number(match[2] ?? 0) / 100 : 0
}

export function pickFamilyModel(models: readonly string[], family: ModelFamily): string | null {
  const { models: pattern, tiers, excluded } = rules[family]
  const usable = models.filter((model) => pattern.test(model) && !excluded.test(model) && resolveAiModelCapability(model).kind === 'chat')
  function tierOf(model: string): number {
    const tier = tiers.findIndex((rule) => rule.test(model))
    return tier < 0 ? tiers.length : tier
  }
  return usable.sort((first, second) => (
    tierOf(first) - tierOf(second)
    || readVersion(second) - readVersion(first)
    || first.length - second.length
    || first.localeCompare(second)
  ))[0] ?? null
}

/** 先看这一系列平时用的那个分组，再看别的；画图的分组不看。 */
export function orderFamilyGroups(
  groups: readonly { readonly name: string }[],
  family: ModelFamily,
  siteId: string | undefined,
  hints: AccountGroupHints | null,
): string[] {
  const names = groups.map(({ name }) => name).filter((name) => !isImageChatGroup(name, hints?.image ?? []))
  const { provider, displayName } = rules[family]
  const usual = provider ? resolveManagedCliGroup(provider, groups, siteId, [], hints).group : null
  function rank(name: string): number {
    if (name === usual) return 0
    return name.toLowerCase().includes(displayName.toLowerCase()) ? 1 : 2
  }
  return names.sort((first, second) => rank(first) - rank(second))
}
