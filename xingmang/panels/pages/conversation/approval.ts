import type { ChatApprovalDetails, ChatApprovalFileItem } from '../../../core/chat-contract'
import type { DesktopPlatform } from '../../app/types'
import type { IconName } from '../../ui/Icon'
import { flattenStatement } from './format'

export interface ApprovalTag {
  label: string
  warning: boolean
}

export interface ApprovalView {
  icon: IconName
  title: string
  /** 第二行。AI 自己写的要标明，不能看着像星芒确认过。 */
  statement?: { text: string; from: 'ai' | 'app' | 'incomplete' }
  danger: boolean
  tags: ReadonlyArray<ApprovalTag>
  command?: string
  /** 命令必须直接摊开，不给收起。 */
  commandForced: boolean
  files: ReadonlyArray<ChatApprovalFileItem>
  /** 看不全就不能批准，只能拒绝。 */
  canAllow: boolean
}

const icons: Readonly<Record<ChatApprovalDetails['kind'], IconName>> = {
  command: 'terminal', 'edit-file': 'file-pen-line', 'delete-file': 'trash-2', 'ambiguous-delete': 'trash-2', network: 'globe', 'external-folder': 'folder', connector: 'puzzle', other: 'hand',
}

/** 主进程说完整还不够，要批准的那样东西也得真的在。 */
function isComplete(details: ChatApprovalDetails): boolean {
  if (!details.complete) return false
  const command = Boolean(details.command?.trim())
  switch (details.kind) {
    case 'command':
    case 'ambiguous-delete': return command
    case 'edit-file':
    case 'delete-file': return details.files.length > 0
    case 'network': return Boolean(details.networkHost?.trim())
    case 'external-folder': return command || details.files.length > 0 || Boolean(details.folderName?.trim())
    case 'connector': return Boolean(details.connectorName?.trim())
    case 'other': return command || details.files.length > 0 || Boolean(details.aiPurpose?.trim())
  }
}

function titleFor(details: ChatApprovalDetails): string {
  const count = details.files.length
  if (details.files.some(({ change }) => change !== undefined)) {
    return details.files.every(({ change }) => change === 'move') ? `移动 ${count} 个文件` : `更改 ${count} 个文件`
  }
  switch (details.kind) {
    case 'command': return '运行命令'
    case 'edit-file': return count > 0 ? `修改 ${count} 个文件` : '修改文件'
    case 'delete-file': return count > 0 ? `删除 ${count} 个文件` : '删除文件'
    case 'ambiguous-delete': return '运行包含删除操作的命令'
    case 'network': return details.networkHost?.trim() ? `连接网络：${flattenStatement(details.networkHost)}` : '连接网络'
    case 'external-folder': return '访问其他文件夹'
    case 'connector': return details.connectorName?.trim() ? `使用 ${flattenStatement(details.connectorName)}` : '使用外部服务（MCP）'
    case 'other': return '执行操作'
  }
}

function statementFor(details: ChatApprovalDetails, complete: boolean, platform?: DesktopPlatform): ApprovalView['statement'] {
  if (details.kind === 'edit-file' && !details.files.length) return { text: '没法确认文件位置', from: 'incomplete' }
  if (!complete) return { text: '内容不完整，无法批准', from: 'incomplete' }
  if (details.kind === 'ambiguous-delete') return { text: '未能识别将删除哪些文件', from: 'app' }
  if (details.kind === 'delete-file' && details.trashDisposition !== 'unknown') {
    const macos = platform === 'macos'
    if (details.trashDisposition === 'trash') return { text: macos ? '移到废纸篓' : '移到回收站', from: 'app' }
    return { text: macos ? '直接删除，不进入废纸篓' : '直接删除，不进入回收站', from: 'app' }
  }
  const purpose = flattenStatement(details.aiPurpose ?? '')
  return purpose ? { text: purpose, from: 'ai' } : undefined
}

function tagsFor(details: ChatApprovalDetails): ReadonlyArray<ApprovalTag> {
  const tags = details.showCommandReasons.flatMap((reason): ApprovalTag[] => {
    if (reason.code === 'chained-commands') return [{ label: `包含 ${reason.commandCount} 条命令`, warning: false }]
    if (reason.code === 'requires-elevation') return [{ label: '需要管理员权限', warning: true }]
    return reason.code === 'outside-project-folder' ? [{ label: '涉及项目以外的文件夹', warning: true }] : []
  })
  if (details.files.some(({ overwritesExisting }) => overwritesExisting)) tags.push({ label: '会覆盖已有文件', warning: true })
  // 里面的设置和脚本会影响以后每一次操作，光看文件名看不出来。
  if (details.files.some(({ displayName, movedToName = '' }) => /(?:^|\/)\.git(?:\/|$)/im.test(`${displayName}\n${movedToName}`))) tags.push({ label: '涉及 Git 内部文件', warning: true })
  const marked = details.showCommandReasons.some(({ code }) => code === 'outside-project-folder')
  return !marked && details.files.some(({ outsideProjectFolder }) => outsideProjectFolder) ? [...tags, { label: '涉及项目以外的文件夹', warning: true }] : tags
}

export function describeApproval(details: ChatApprovalDetails, platform?: DesktopPlatform): ApprovalView {
  // 移动文件时，主进程有时只能确认越界，不能安全列出文件名。
  const outside = details.kind === 'edit-file' && (
    details.files.some(file => file.outsideProjectFolder)
    || details.showCommandReasons.some(reason => reason.code === 'outside-project-folder')
  )
  const canAllow = !outside && isComplete(details)
  const command = details.command?.trim() ? details.command : undefined
  const statement = outside ? { text: '在工作文件夹以外，不能批准', from: 'incomplete' as const } : statementFor(details, canAllow, platform)
  return {
    icon: icons[details.kind],
    // 越界时只能列出确认不能改的文件，不能把这份清单当成整次修改的总数。
    title: outside ? '修改文件' : titleFor(details),
    statement,
    danger: details.kind === 'delete-file' || details.kind === 'ambiguous-delete',
    tags: tagsFor(details),
    command,
    commandForced: command !== undefined && (!canAllow || !statement || details.kind === 'ambiguous-delete' || details.showCommandReasons.length > 0),
    files: details.files,
    canAllow,
  }
}
