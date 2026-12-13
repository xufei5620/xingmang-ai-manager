import type { ConnectionCheckLayer } from '../../../../electron/ipc-contract'
import { redactSecretPatterns } from '../../../../electron/redaction-patterns'
import { userFacingErrorMessage } from '../../business-common'
import { diagnosticStateLabel, groupDiagnostics } from '../app/diagnostic-group'
import { connectionLayerLabels } from '../tools/connection-check'

interface Finding {
  code: string
  state: string
  title: string
  details?: Record<string, unknown> | null
}

interface Connection {
  name: string
  result: { ok: boolean; layer: ConnectionCheckLayer } | null
}

function safeLabel(label: string) {
  // Only display names belong in a copyable draft. Never send paths, URLs,
  // arbitrary diagnostic details, response bodies or error text.
  return redactSecretPatterns(userFacingErrorMessage(label))
    .replace(/(?:https?:\/\/|[A-Za-z]:\/|\/)[^，。；]*/gi, '（已隐藏）')
}

export function healthSupportDraft(items: readonly Finding[], connections: readonly Connection[]): string {
  const issues = groupDiagnostics(items).problem
    .filter((item) => !(item.state === 'warn' && /^PROVIDER_(CLAUDE|CODEX|GROK)$/.test(item.code) && item.details?.exists === false))
    .map((item) => `· ${safeLabel(item.title)}（${diagnosticStateLabel(item.state)}）`)
  const failures: string[] = []
  for (const { name, result } of connections) {
    if (result?.ok || result?.layer === 'unconfigured') continue
    failures.push(`· ${safeLabel(name)}（${result ? connectionLayerLabels[result.layer] : '自检未完成'}）`)
  }
  if (!issues.length && !failures.length) return '我在「检查」页未发现需要处理的项目，使用时仍遇到以下问题。'
  return [
    '我刚在「检查」页完成检查，需要协助排查以下情况。',
    ...(issues.length ? ['异常或待处理检查项', ...issues] : []),
    ...(failures.length ? ['连接自检异常', ...failures] : []),
  ].join('\n')
}
