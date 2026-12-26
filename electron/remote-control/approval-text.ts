import path from 'node:path'
import type { RemoteApprovalKind } from '../codex-remote-channel'
import { truncateRemoteText } from '../codex-remote-text'
import type { HostedApprovalDetails, HostedApprovalTargets, HostedChatFileChange, HostedChatProviderId, HostedChatWriteTarget } from './hosted-chat-port'
import { approvalReplyHint, providerNames, type ApprovalPlace } from './messages'
import { hideFullPaths, looksDeceptive, toApprovalText, toPhoneText, type PhoneTextOptions } from './phone-text'

export interface ApprovalView {
  /** 能不能在手机上点允许。 */
  readonly allowable: boolean
  readonly place: ApprovalPlace
  readonly kind: RemoteApprovalKind
  /** 不带「请回复同意 N」的正文，飞书的卡片用它。 */
  readonly body: string
  /** 带着怎么回复的整段字。 */
  readonly text: string
}

interface ApprovalViewInput {
  readonly approval: HostedApprovalDetails
  readonly targets: HostedApprovalTargets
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
/** 只能拒绝的，最多列这么多个文件名让客户知道是哪些。 */
const refusedListLimit = 10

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
      return { kind: 'network', action: approval.command ? '运行一条要访问网站的命令' : '访问网站' }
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

function pathParts(value: string): readonly string[] {
  return value.split(/[\\/]+/).filter(Boolean)
}

/** 列给客户看的名字，是不是真正要写的那个文件：名字里带着文件夹的，文件夹也要对上。 */
function isSameFile(target: HostedChatWriteTarget, displayName: string): boolean {
  const shown = pathParts(displayName.trim())
  const real = pathParts(target.absolutePath)
  return shown.length > 0 && shown.length < real.length && shown.every((part, index) => part === real[real.length - shown.length + index])
}

/** 整个换掉的要说清楚：客户以为只改几处，原来的内容就没了。 */
function writeLabel({ overwritesExisting }: HostedApprovalDetails['files'][number], { change }: HostedChatWriteTarget): string {
  if (change === 'create') return '新建 '
  return overwritesExisting ? '覆盖已有的 ' : '修改 '
}

/** 列出的文件跟真正要写的一个对一个；数目、名字有一样对不上就是 null。 */
function matchTargets(input: ApprovalViewInput): readonly HostedChatWriteTarget[] | null {
  const { files } = input.approval
  const remaining = [...input.targets.writeTargets ?? []]
  if (remaining.length !== files.length) return null
  const matched: HostedChatWriteTarget[] = []
  for (const { displayName } of files) {
    const index = remaining.findIndex((target) => isSameFile(target, displayName))
    if (index < 0) return null
    matched.push(...remaining.splice(index, 1))
  }
  return matched
}

function fileLines(input: ApprovalViewInput): Content {
  const { approval, options } = input
  if (approval.files.length === 0) return refuse('没有列出是哪些文件')
  if (approval.files.length > listLimit) return refuse('文件太多，手机上放不下')
  // 移到回收站的本来就没有要写的文件。别的拿不到、对不上真正要写哪几个，手机上看不出来，不能同意。
  const writes = approval.kind !== 'delete-file'
  const targets = writes ? matchTargets(input) : null
  if (writes && !targets) return refuse('不能确认会改哪些文件')
  const folder = approval.folderName ? fileName(approval.folderName, options) : null
  const outside: string[] = []
  const inside: string[] = []
  for (const [index, file] of approval.files.entries()) {
    const name = fileName(file.displayName, options)
    if (name === null) return refuse('文件名在手机上显示不全')
    const line = `${targets ? writeLabel(file, targets[index]) : ''}${name}`
    if (file.outsideProjectFolder || approval.kind === 'external-folder') outside.push(line)
    else inside.push(line)
  }
  if (outside.length > 0 && !folder) return refuse('没有写清在哪个文件夹')
  return {
    refusal: null,
    lines: [...inside, ...(outside.length > 0 ? [`注意，不在项目文件夹里（${folder}）：`, ...outside] : [])],
  }
}

function commandLines(input: ApprovalViewInput): Content {
  const { approval, options } = input
  const command = approval.command?.trim()
  if (!command) return refuse('没有给出完整命令')
  if (looksDeceptive(command)) return refuse('命令里有看不见的内容')
  const reasons = new Map<string, HostedApprovalDetails['showCommandReasons'][number]>(approval.showCommandReasons.map((reason) => [reason.code, reason]))
  // 同一条命令换个文件夹运行，动的就是别的东西。
  const folder = approval.folderName ? fileName(approval.folderName, options) : null
  if (approval.folderName && !folder) return refuse('运行命令的文件夹在手机上显示不全')
  const shown = toApprovalText(command, options)
  if (shown === null) return refuse('命令里有不能发到手机的内容')
  const chained = reasons.get('chained-commands')
  return {
    refusal: null,
    lines: [
      ...(folder ? [`在这个文件夹里运行：${folder}`] : []),
      ...(chained && 'commandCount' in chained ? [`注意，里面连着 ${chained.commandCount} 条命令。`] : []),
      ...(reasons.has('unrecognized-command') ? ['注意，看不出这条命令会做什么，请看清原文。'] : []),
      '命令原文：', shown,
    ],
  }
}

function networkLines(input: ApprovalViewInput): Content {
  const host = input.approval.networkHost?.trim()
  // 只认纯主机名：写不清去哪里的不能在手机上同意。
  if (!host || host.length > 253 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i.test(host)) return refuse('没有写清要访问哪个网站')
  // 联网是跟着一条命令来的：同意的是这条命令，要让客户看见它。
  const command = input.approval.command === undefined ? null : commandLines(input)
  if (command?.refusal) return command
  return { refusal: null, lines: [`网站：${host}`, ...(command?.lines ?? [])] }
}

function isRemoval({ change }: HostedChatFileChange): boolean {
  return change === 'delete' || change === 'move'
}

/** 说得出为什么的先说：删除、越界这些到这里都标成不完整，只说「内容不完整」客户看不懂。 */
function refusalOf({ approval, targets }: ApprovalViewInput): string | null {
  const reasons = new Set<string>(approval.showCommandReasons.map(({ code }) => code))
  const canUndo = approval.kind === 'delete-file' && approval.trashDisposition === 'trash'
  if (approval.trashDisposition === 'permanent') return '会永久删除，不能恢复'
  if (!canUndo && targets.fileChanges?.some(isRemoval)) return '会删除或移动文件'
  if (approval.kind === 'delete-file' && !canUndo) return '不能确定删除后还能不能恢复'
  if (approval.kind === 'ambiguous-delete') return '不能确定会删除哪些文件'
  if (reasons.has('ambiguous-delete')) return '命令可能会删除文件'
  if (reasons.has('requires-elevation')) return '需要管理员权限'
  if (reasons.has('outside-project-folder')) return '命令会用到项目文件夹以外的位置'
  return approval.complete ? null : '内容不完整'
}

function describeContent(input: ApprovalViewInput): Content {
  const { approval } = input
  const refusal = refusalOf(input)
  if (refusal) return refuse(refusal)
  switch (approval.kind) {
    case 'command':
      return commandLines(input)
    case 'edit-file':
    case 'external-folder':
    case 'delete-file':
      return fileLines(input)
    case 'network':
      return networkLines(input)
    case 'ambiguous-delete':
    case 'connector':
    case 'other':
      return refuse('这类操作需要您在电脑前确认')
  }
}

/** 不能在手机上同意的，也让客户知道动的是哪些文件。只有文件名，写不出来的跳过。 */
function refusedFileLines({ approval, targets, options }: ApprovalViewInput): readonly string[] {
  // 有的工具一次删一个，只写在清单里。
  const changes = targets.fileChanges ?? (approval.kind === 'delete-file' && approval.trashDisposition !== 'trash'
    ? approval.files.map(({ displayName }) => ({ absolutePath: displayName, change: 'delete' as const })) : [])
  if (!changes.some(isRemoval)) return []
  const lines = changes.slice(0, refusedListLimit).flatMap((change) => {
    const name = fileName(path.win32.basename(change.absolutePath), options)
    if (!name) return []
    if (change.change !== 'move') return [`${change.change === 'delete' ? '删除' : change.change === 'create' ? '新建' : '修改'} ${name}`]
    const movedTo = fileName(path.win32.basename(change.movedTo), options)
    return movedTo ? [`移动 ${name}，新的名字是 ${movedTo}`] : []
  })
  return changes.length > lines.length ? [...lines, `一共 ${changes.length} 个文件。`] : lines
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
    const text = `${body}\n${approvalReplyHint(approvalId, 'phone')}`
    if (text.length <= maxLength) return { allowable: true, place: 'phone', kind, body, text }
  }
  const place = approval.complete ? 'computer' : 'nowhere'
  const body = [
    title, ...purpose, ...refusedFileLines(input),
    `${content.refusal ?? '内容太长，手机上放不下'}，${place === 'computer' ? '不能在手机上同意' : '只能拒绝'}。`,
  ].join('\n')
  return { allowable: false, place, kind, body, text: `${body}\n${approvalReplyHint(approvalId, place)}` }
}
