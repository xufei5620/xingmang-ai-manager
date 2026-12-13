import { ChevronDown } from 'lucide-react'
import type { ActiveProviderId } from '../../../../electron/catalog'
import { Menu, type MenuItem, type MenuNote } from '../../ui'
import { officialAccountNames } from '../../registry/tools'
import { spacedName } from './model'

// 首页卡片左下角的来源牌和它点开的「用哪个账号」菜单。命令行工具（含 Codex 桌面端）、Claude Desktop
// 和 Antigravity 的卡原来各抄一份字，改个说法得记着改几处（#1073 评论第 2 条），现在都从这里拿。

/** 来源牌上写的字。 */
export const sourceChipLabels = { account: '当前账号', official: '官方账号', manual: '自己的密钥', deepseek: 'DeepSeek' } as const

export interface SourceMenuChoice {
  checked: boolean
  /** 缺省 = 能点。 */
  disabled?: boolean
  onSelect(): void
}

export interface SourceMenuInput {
  /** 卡片的工具 id，拼进每一项的 testId。 */
  tool: string
  /**
   * 官方账号那一项写哪家的账号名；Codex 还要多一句和桌面端共用配置。Antigravity 不是命令行工具（不在
   * officialAccountNames 里），官方账号是谷歌账号，命令行和桌面端读同一份设置，也多一句。
   */
  provider: ActiveProviderId | 'antigravity'
  account: SourceMenuChoice
  /** signedIn：已经登录的官方账号写邮箱和套餐；缺省 = 写怎么登录。 */
  official: SourceMenuChoice & { signedIn?: string | null }
  /** 「手动填写密钥」只有命令行工具有；缺省 = 不给这一项。 */
  manual?: SourceMenuChoice
  /** 「DeepSeek 开放平台」（客户自己的 DeepSeek 密钥）只有 Codex 有；缺省 = 不给这一项。 */
  deepseek?: SourceMenuChoice
  /** 「更多配置…」：Antigravity 没有配置窗口，缺省 = 不给这一项，连同它上面那条分隔线。 */
  more?: { disabled?: boolean; onSelect(): void }
}

// 两张卡读同一份配置的，菜单里多说一句：切一张，另一张跟着变。
export const sharedSourceNotes: Partial<Record<SourceMenuInput['provider'], string>> = {
  codex: 'Codex CLI 与 Codex 桌面端共用此配置',
  antigravity: 'Antigravity 与 Antigravity 命令行共用此设置',
}

function officialChoiceWords(provider: SourceMenuInput['provider']): { label: string; description: string } {
  // 谷歌账号用 Antigravity 不一定要订阅（个人账号有免费额度），不说「官方订阅」。
  if (provider === 'antigravity') return { label: 'Google 账号', description: '使用您自己的 Google 账号登录' }
  return { label: officialAccountNames[provider] ?? sourceChipLabels.official, description: '使用您的官方订阅登录' }
}

export function buildSourceMenuItems(input: SourceMenuInput): Array<MenuItem | MenuNote | 'divider'> {
  const { tool, account, official, manual, deepseek, more } = input
  const officialWords = officialChoiceWords(input.provider)
  const note = sharedSourceNotes[input.provider]
  return [
    { label: sourceChipLabels.account, description: '按用量从当前账号扣费', checked: account.checked, disabled: account.disabled,
      testId: `tool-${tool}-source-account`, onSelect: account.onSelect },
    { label: officialWords.label, description: official.signedIn || officialWords.description,
      checked: official.checked, disabled: official.disabled, testId: `tool-${tool}-source-official`, onSelect: official.onSelect },
    ...(manual ? [{ label: '手动填写密钥', description: '粘贴在星芒创建的密钥', checked: manual.checked, disabled: manual.disabled,
      testId: `tool-${tool}-source-manual`, onSelect: manual.onSelect }] : []),
    ...(deepseek ? [{ label: 'DeepSeek 开放平台', description: '使用您的 DeepSeek 密钥', checked: deepseek.checked, disabled: deepseek.disabled,
      testId: `tool-${tool}-source-deepseek`, onSelect: deepseek.onSelect }] : []),
    ...(note ? [{ note }] : []),
    ...(more ? ['divider' as const, { label: '更多配置…', disabled: more.disabled, onSelect: more.onSelect }] : []),
  ]
}

/** 来源牌本身：写着现在用的是哪个，点开是上面那份菜单。name 是工具名，空格这里补。 */
export function SourceMenu({ tool, name, chip, chipTitle, items }: { tool: string; name: string; chip: string; chipTitle?: string; items: Array<MenuItem | MenuNote | 'divider'> }) {
  const label = `${spacedName(name)}正在使用${chipTitle ?? chip}，点击切换`
  return <Menu align="start" heading="用哪个账号使用 AI" label={label} testId={`tool-${tool}-source-menu`} items={items}
    anchor={<button type="button" className="v2-source-chip" data-testid={`tool-${tool}-source`} aria-label={label} title={chipTitle}>
      <span>{chip}</span><ChevronDown size={13} aria-hidden="true" /></button>} />
}
