import path from 'node:path'
import type { RemoteApprovalKind } from '../codex-remote-channel'
import { truncateRemoteText } from '../codex-remote-text'
import type { HostedApprovalDetails, HostedChatProviderId, HostedChatWriteTarget } from './hosted-chat-port'
import { approvalReplyHint, providerNames } from './messages'
import { hideFullPaths, looksDeceptive, toApprovalText, toPhoneText, type PhoneTextOptions } from './phone-text'

export interface ApprovalView {
  /** 能不能在手机上点允许。 */
  readonly allowable: boolean
  readonly kind: RemoteApprovalKind
  /** 不带「请回复同意 N」的正文，飞书的卡片用它。 */
  readonly body: string
  /** 带着怎么回复的整段字。 */
  readonly text: string
}

interface ApprovalViewInput {
  readonly approval: HostedApprovalDetails
  readonly writeTargets: readonly HostedChatWriteTarget[] | null
  readonly approvalId: string
  readonly provider: HostedChatProviderId
  /** 渠道一条消息最多多少个字。 */
  readonly maxLength: number
  readonly options: PhoneTextOptions
}

/** 要给客户看全的那几行；凑不齐就是不能在手机上同意，`refusal` 是原因。 */
type Content =
  | { readonly lines: readonly string[]; readonly refusal: null }
  | { readonly lines: null; readonly refusal: string }

const maximumPurposeLength = 200
const listLimit = 200

function refuse(refusal: string): Content {
  return { lines: null, refusal }
}

function describeTitle(approval: HostedApprovalDetails): { readonly kind: RemoteApprovalKind; readonly action: string } {
  switch (approval.kind) {
    case 'command':
      return { kind: 'command', action: '运行命令' }
    case 'edit-file':
      return { kind: 'file-change', action: '新建或修改文件' }
    case 'delete-file':
      return { kind: 'file-change', action: approval.trashDisposition === 'trash' ? '把文件移到回收站' : '删除文件' }
    case 'ambiguous-delete':
      return { kind: 'file-change', action: '删除文件' }
    case 'network':
      return { kind: 'network', action: '访问网站' }
    case 'external-folder':
      return { kind: 'file-change', action: '写入项目文件夹以外的位置' }
    case 'connector':
    case 'other':
      return { kind: 'other', action: '执行一项操作' }
  }
}

/** 名字里带着位置的只留最后一段；空的、看不清的不收。 */
function fileName(displayName: string, options: PhoneTextOptions): string | null {
  const name = displayName.trim()
  if (!name || looksDeceptive(name) || /[\r\n]/.test(name)) return null
  const shown = toApprovalText(name, options)
  if (shown === null) return null
  return hideFullPaths(shown)
}

function fileLines(input: ApprovalViewInput): Content {
  const { approval, writeTargets, options } = input
  if (approval.files.length === 0) return refuse('没有列出是哪些文件')
  if (approval.files.length > listLimit) return refuse('文件太多，手机上放不下')
  const outside: string[] = []
  const inside: string[] = []
  for (const file of approval.files) {
    const name = fileName(file.displayName, options)
    if (name === null) return refuse('文件名在手机上显示不全')
    const target = writeTargets?.length === 1 && approval.files.length === 1 ? writeTargets[0] : null
    // 说要写的跟真正要写的不是同一个文件，手机上看不出来。
    if (target && path.win32.basename(target.absolutePath) !== path.win32.basename(file.displayName.trim())) return refuse('文件名对不上')
    const line = `${target ? (target.change === 'create' ? '新建 ' : '修改 ') : ''}${name}`
    if (file.outsideProjectFolder || approval.kind === 'external-folder') outside.push(line)
    else inside.push(line)
  }
  const folder = approval.folderName ? fileName(approval.folderName, options) : null
  return {
    refusal: null,
    lines: [
      ...inside,
      ...(outside.length > 0 ? [`注意，不在项目文件夹里${folder ? `（${folder}）` : ''}：`, ...outside] : []),
    ],
  }
}

function commandLines(input: ApprovalViewInput): Content {
  const { approval, options } = input
  const command = approval.command?.trim()
  if (!command) return refuse('没有给出完整命令')
  if (looksDeceptive(command)) return refuse('命令里有看不见的内容')
  const reasons = new Map(approval.showCommandReasons.map((reason) => [reason.code, reason]))
  if (reasons.has('outside-project-folder')) return refuse('命令会用到项目文件夹以外的位置')
  if (reasons.has('ambiguous-delete')) return refuse('命令可能会删除文件')
  const shown = toApprovalText(command, options)
  if (shown === null) return refuse('命令里有不能发到手机的内容')
  const chained = reasons.get('chained-commands')
  return {
    refusal: null,
    lines: [...(chained ? [`注意，里面连着${chained.commandCount ? ` ${chained.commandCount} ` : '多'}条命令。`] : []), '命令原文：', shown],
  }
}

function networkLines(input: ApprovalViewInput): Content {
  const host = input.approval.networkHost?.trim()
  // 只认纯主机名：写不清去哪里的不能在手机上同意。
  if (!host || host.length > 253 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i.test(host)) return refuse('没有写清要访问哪个网站')
  return { refusal: null, lines: [`网站：${host}`] }
}

function describeContent(input: ApprovalViewInput): Content {
  const { approval } = input
  if (!approval.complete) return refuse('内容不完整')
  if (approval.showCommandReasons.some(({ code }) => code === 'requires-elevation')) return refuse('需要管理员权限')
  if (approval.trashDisposition === 'permanent') return refuse('会永久删除，不能恢复')
  switch (approval.kind) {
    case 'command':
      return commandLines(input)
    case 'edit-file':
    case 'external-folder':
      return fileLines(input)
    case 'delete-file':
      return approval.trashDisposition === 'trash' ? fileLines(input) : refuse('不能确定删除后还能不能恢复')
    case 'network':
      return networkLines(input)
    case 'ambiguous-delete':
      return refuse('不能确定会删除哪些文件')
    case 'connector':
    case 'other':
      return refuse('这类操作只能在电脑上同意')
  }
}

/**
 * 一条要客户点头的操作，手机上怎么写、能不能点允许。能同意的一定是整段放得下、看得全的；
 * 放不下、说不清、恢复不了的只给「拒绝」，不截短了再问。
 */
export function describeApproval(input: ApprovalViewInput): ApprovalView {
  const { approval, approvalId, provider, maxLength, options } = input
  const { kind, action } = describeTitle(approval)
  const title = `${providerNames[provider]} 请求${action}（第 ${approvalId} 条）`
  const purpose = approval.aiPurpose?.trim()
    ? [`AI 的说明：${truncateRemoteText(toPhoneText(approval.aiPurpose.replace(/\s+/g, ' ').trim(), options), maximumPurposeLength)}`]
    : []
  const content = describeContent(input)
  if (content.lines) {
    const body = [title, ...purpose, ...content.lines].join('\n')
    const text = `${body}\n${approvalReplyHint(approvalId, true)}`
    if (text.length <= maxLength) return { allowable: true, kind, body, text }
  }
  const body = [title, ...purpose, `${content.refusal ?? '内容太长，手机上放不下'}，不能在手机上同意。`].join('\n')
  return { allowable: false, kind, body, text: `${body}\n${approvalReplyHint(approvalId, false)}` }
}
