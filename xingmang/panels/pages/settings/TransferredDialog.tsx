import type { ReactNode } from 'react'
import { Button } from '../../ui/controls'
import { SettingsCard, SettingsRow } from './SettingsLayout'
import { FailureLine } from './SettingsParts'
import { SettingsSubdialog } from './SettingsSubdialog'
import './transferred-dialog.css'

interface ReadActions {
  failure?: string
  onRetry(): void
  onClose(): void
}

interface TransferredDialogProps extends ReadActions {
  items?: readonly { readonly id: string; readonly title: string }[]
  onRead(id: string): void
  children?: ReactNode
}

interface TransferredTextProps extends ReadActions {
  conversation?: {
    readonly title: string
    readonly messages: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[]
  }
}

function ReadStatus({ failure, onRetry }: Pick<ReadActions, 'failure' | 'onRetry'>) {
  if (!failure) return <p className="settings-empty-list" role="status">正在读取</p>
  return <div className="settings-row"><FailureLine message={failure} /><Button onClick={onRetry}>重试</Button></div>
}

export function TransferredDialog({ items, onRead, onClose, children, ...read }: TransferredDialogProps) {
  return (
    <SettingsSubdialog label="导入的对话" width={600} top={100} onClose={onClose} footer={<><span className="xm-spacer" /><Button onClick={onClose}>完成</Button></>}>
      <h2>导入的对话</h2>
      <p className="settings-lead">本机保存的是脱敏后的只读文字副本，不能接着执行工具。再次导出对话时也会带上这些副本。</p>
      {!items ? <ReadStatus {...read} /> : items.length === 0
        ? <p className="settings-empty-list">当前账号还没有导入的对话</p>
        : (
          <SettingsCard className="settings-transferred">
            {items.map(({ id, title }) => (
              <SettingsRow key={id} title={title || '未命名对话'}>
                <Button aria-label={`查看对话 ${title || '未命名对话'}`} onClick={() => onRead(id)}>查看</Button>
              </SettingsRow>
            ))}
          </SettingsCard>
        )}
      {children}
    </SettingsSubdialog>
  )
}

/** 导入的文字不解释成 Markdown、链接或工具卡片。 */
export function TransferredMessages({ conversation }: Required<Pick<TransferredTextProps, 'conversation'>>) {
  return (
    <div className="settings-transferred" role="region" aria-label="只读对话内容" tabIndex={0}>
      <h2>{conversation.title || '未命名对话'}</h2>
      <p className="settings-lead">只读副本 · 对话正文已脱敏</p>
      {conversation.messages.length === 0 && <p className="settings-empty-list">这段对话没有可查看的正文</p>}
      {conversation.messages.map(({ role, content }, index) => (
        <section key={index}>
          <b>{role === 'user' ? '我' : '助手'}</b>
          <p>{content}</p>
        </section>
      ))}
    </div>
  )
}

export function TransferredText({ conversation, onClose, ...read }: TransferredTextProps) {
  return (
    <SettingsSubdialog label="对话正文" width={660} top={80} onClose={onClose} footer={<Button onClick={onClose}>返回对话列表</Button>}>
      {conversation ? <TransferredMessages conversation={conversation} /> : <ReadStatus {...read} />}
    </SettingsSubdialog>
  )
}
