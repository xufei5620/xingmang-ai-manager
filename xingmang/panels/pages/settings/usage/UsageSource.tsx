import type { ReactNode } from 'react'
import type { UsageSourceId } from '../../../../core/usage-contract'
import { AppTile } from '../../../ui/AppTile'
import { Icon, type IconName } from '../../../ui/Icon'
import { ProviderLogo, type ProviderLogoName } from '../../../ui/ProviderLogo'

type SourceMark = { logo: ProviderLogoName } | { icon: IconName } | { tile: IconName; background: string }

const sources: Readonly<Record<UsageSourceId, { label: string; mark: SourceMark }>> = {
  codex: { label: 'Codex', mark: { logo: 'openai' } },
  'claude-code': { label: 'Claude Code', mark: { logo: 'claude-code' } },
  canvas: { label: '无限画布', mark: { tile: 'brush', background: 'linear-gradient(150deg, #ffbd85, #e4653f)' } },
  deepseek: { label: 'DeepSeek', mark: { logo: 'deepseek' } },
  grok: { label: 'Grok', mark: { logo: 'grok' } },
  antigravity: { label: 'Antigravity', mark: { logo: 'antigravity' } },
  chat: { label: 'AI 对话', mark: { icon: 'message-circle' } },
  'external-app': { label: 'API Key', mark: { icon: 'key-round' } },
  unknown: { label: '其他', mark: { icon: 'ellipsis' } },
}

export function describeUsageSource(sourceId: UsageSourceId): string {
  return sources[sourceId].label
}

export function UsageMark({ sourceId, size = 24 }: { sourceId: UsageSourceId; size?: number }) {
  const { mark } = sources[sourceId]
  if ('tile' in mark) return <AppTile icon={mark.tile} background={mark.background} size={size} />
  return <UsageCircle size={size}>{'logo' in mark ? <ProviderLogo name={mark.logo} size={size * .58} onLight /> : <Icon name={mark.icon} size={size * .56} />}</UsageCircle>
}

export function UsageCircle({ size, children }: { size: number; children: ReactNode }) {
  return <span className="usage-circle" style={{ width: size, height: size }}>{children}</span>
}
