import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { PageId } from '../../registry/pages'
import { BrandIcon, Button, Dialog } from '../../ui'
import { DialogExitButton, DialogExitLink } from './dialog-parts'
import { describeConnection, type ConnectionContext, type ConnectionTool } from './tool-connection'
import './tool-connection.css'

interface Props {
  tool: ConnectionTool
  context: ConnectionContext
  primary: { label: string; run(): void; disabled: boolean; waitHint?: string } | null
  onInspect(): Promise<unknown>
  onConfigure?(): void
  onHelp?(): void
  onNavigate(page: PageId, section?: string): void
  onClose(): void
  supportsUsage: boolean
}

export function ToolConnectionDialog({ tool, context, primary, onInspect, onConfigure, onHelp, onNavigate, onClose, supportsUsage }: Props) {
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState(false)
  // 未安装项保留安装提示。共享配置仍在核对时，沿用原来的操作锁。
  const missingDuringSync = primary?.waitHint && 'provider' in tool && !tool.status.installed && !tool.error
  const facts = describeConnection(tool, missingDuringSync ? { ...context, pending: false } : context)
  const recheck = async () => {
    if (checking || context.pending) return
    setChecking(true)
    try { await onInspect(); setChecked(true) }
    catch { setChecked(false) } // 工具箱提供本轮的分区错误，不复述原始错误。
    finally { setChecking(false) }
  }
  const goCheck = () => onNavigate('health', 'target' in tool || !tool.status.installed || tool.id === 'codexDesktop' ? undefined : 'connections')
  const review = facts.action === 'review'
  const action = facts.action === 'home' ? primary
    : facts.action === 'support' && onHelp ? { label: '联系客服', run: onHelp }
    : (review || facts.action === 'setup') && onConfigure
      ? { label: facts.listed === false ? '核对模型' : context.config?.configurationConflict ? '查看冲突' : review ? '核对来源' : context.account ? '设置当前账号' : '选择来源', run: onConfigure } : null
  const waiting = facts.action === 'wait' || context.pending
  const inspected = context.checkedAt && !context.pending && !context.failed ? new Date(context.checkedAt) : null
  const when = inspected && Number.isFinite(inspected.getTime())
    ? '程序检测于 ' + inspected.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : null
  const modelCheck = facts.listed === undefined ? '未确认可用模型' : facts.listed ? '清单已列出所设模型' : '清单未列出所设模型'
  const launch = facts.opened ? '已请求打开' : facts.running ? '检测到正在运行' : '未确认打开'
  const configured = facts.account || facts.model || facts.listed !== undefined
  const backup = 'provider' in tool && context.config?.exists && (review || facts.action === 'setup')
  const scan = <Button variant={action ? 'ghost' : 'primary'} icon={RefreshCw} disabled={waiting} loading={checking}
    testId={action ? 'connection-inspect' : 'connection-primary'} onClick={() => void recheck()}>重新检测</Button>
  return <Dialog open title={<span className="v2-access-title"><span aria-hidden="true"><BrandIcon tool={tool.id} variant="tile" size={32} /></span>{tool.name} · 接入详情</span>}
    onClose={onClose} width={480} testId="tool-connection"
    footer={<>
      <DialogExitButton variant="ghost" testId="connection-health" after={goCheck}>前往检查</DialogExitButton>
      {scan}
      {action && <DialogExitButton variant="primary" disabled={checking || waiting || ('disabled' in action && action.disabled)}
        aria-describedby={primary?.waitHint ? 'connection-wait' : undefined} testId="connection-primary" after={action.run}>{action.label}</DialogExitButton>}
    </>}>
    <div className="v2-access" aria-live="polite" aria-busy={checking || waiting}>
      <dl>
        <dt>本机程序</dt><dd>{facts.program}</dd>
        <dt>账号来源</dt><dd>{facts.source}{facts.shared && <small>{facts.shared}</small>}</dd>
        <dt>连接设置</dt><dd>{facts.settings}
          {(facts.model || facts.route) && <small>{[facts.model, facts.route].filter(Boolean).join(' · ')}</small>}
        </dd>
        {configured && <><dt>模型清单</dt><dd>{modelCheck}</dd></>}
        <dt>客户端</dt><dd>{launch} · 实际使用待确认</dd>
      </dl>
      {primary?.waitHint && <p id="connection-wait">{primary.waitHint}，请等待核对完成后再操作。</p>}
      {facts.note && <p className="v2-access-note">{facts.note}</p>}
      {backup && <DialogExitLink testId="connection-backups" after={() => onNavigate('backups')}>查看已保存的备份</DialogExitLink>}
      {facts.account && <p>请在客户端确认实际回复。若仍沿用旧设置，请重开工具。</p>}
      {supportsUsage && facts.usageVerified && !checking && <p>
        <DialogExitLink testId="connection-usage" after={() => onNavigate('account', 'usage')}>查看用量账单</DialogExitLink>
        ，按提问时间、模型和对应密钥核对。记录可能延迟，无需重复提问。其他客户端可能共用密钥，Grok 辅助请求和 Codex 预热也可能留下记录。时间、名称或费用相符都不能证明已收到回复。
      </p>}
      <small>{checking || waiting ? '正在核对…' : when ?? (checked ? '已结束本次检测' : '本轮检测')} · 查看详情不会发送模型请求</small>
    </div>
  </Dialog>
}
