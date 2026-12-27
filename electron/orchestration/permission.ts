import type { ChatPermissionMode } from '../ui-bridge/core/chat-contract'
import { FolderFileError, resolveFolderFile, type FolderFile, type ProjectFolder } from '../task-rollback/file-state'
import type { AgentRequestedAction } from './agent-port'

export interface ResolvedFileAction {
  readonly file: FolderFile
  readonly operation: 'write' | 'delete' | 'move'
  readonly destination: FolderFile | null
}

export type PermissionDecision =
  /** 留好副本、拿到文件以后就能答应，不用再问。 */
  | { readonly verdict: 'allow-after-copy'; readonly files: ReadonlyArray<ResolvedFileAction> }
  | { readonly verdict: 'ask'; readonly kind: 'write' | 'delete'; readonly files: ReadonlyArray<ResolvedFileAction> }
  | { readonly verdict: 'ask'; readonly kind: 'command'; readonly command: string }
  | { readonly verdict: 'ask'; readonly kind: 'other'; readonly summary: string }
  /** 内容不完整，只给客户「拒绝」。 */
  | { readonly verdict: 'ask-deny-only'; readonly summary: string }
  | { readonly verdict: 'deny'; readonly reason: string }

export interface PermissionInput {
  /** 只有做任务的那一轮能改东西；列清单、检查、总结的都不行。 */
  readonly mayChange: boolean
  /** 检查的那一轮，这一家看文件也得运行命令：命令照样逐条问客户，写文件还是不行。 */
  readonly mayAskToRead?: boolean
  readonly mode: ChatPermissionMode
  readonly folder: ProjectFolder
  /** 客户点「开始」时看到的那几个文件，加上客户自己点过「复制后修改」的副本。 */
  readonly consented: ReadonlySet<string>
  readonly action: AgentRequestedAction
  readonly incomplete: boolean
}

export function isHiddenPath(relative: string): boolean {
  return relative.split('/').some((name) => name.startsWith('.'))
}

/**
 * The single place that decides whether a request goes through, is put to the customer, or is
 * refused. It only ever sees host-side facts: the folder, the mode the customer picked and the
 * list the customer accepted. Nothing an AI writes reaches it except the request itself.
 */
export function decidePermission(input: PermissionInput): PermissionDecision {
  const readsByCommand = input.mayAskToRead === true && input.action.kind === 'command'
  if (!input.mayChange && !readsByCommand) return { verdict: 'deny', reason: '这一轮只能查看，不能修改文件或运行命令。' }
  const { action } = input
  if (action.kind === 'command') {
    if (input.incomplete || !action.command.trim()) return { verdict: 'ask-deny-only', summary: action.command }
    return { verdict: 'ask', kind: 'command', command: action.command }
  }
  if (action.kind === 'other') return input.incomplete ? { verdict: 'ask-deny-only', summary: action.summary } : { verdict: 'ask', kind: 'other', summary: action.summary }

  const files: ResolvedFileAction[] = []
  try {
    for (const item of action.files) {
      if (item.operation === 'move' && !item.destination) return { verdict: 'ask-deny-only', summary: '' }
      files.push({
        file: resolveFolderFile(input.folder, item.path),
        operation: item.operation,
        destination: item.operation === 'move' ? resolveFolderFile(input.folder, item.destination ?? '') : null,
      })
    }
  } catch (error) {
    if (error instanceof FolderFileError && error.problem === 'outside-folder') return { verdict: 'deny', reason: '此文件不在所选文件夹内，不能修改。' }
    return { verdict: 'deny', reason: '无法确认此文件的位置，不能修改。' }
  }
  if (input.incomplete || files.length === 0) return { verdict: 'ask-deny-only', summary: files.map(({ file }) => file.relative).join('、') }
  if (files.some(({ operation }) => operation === 'delete')) return { verdict: 'ask', kind: 'delete', files }
  // Dot files and dot folders carry settings that other programs run on their own (hooks,
  // editor tasks, tool configuration), and a customer reading a file list will not know that.
  if (files.some(({ file, destination }) => isHiddenPath(file.key) || destination !== null && isHiddenPath(destination.key))) return { verdict: 'ask', kind: 'write', files }
  // 挪走一个文件，对原来那个位置来说就是没了：清单里写明的只是写入，不含这一种。
  const covered = files.every(({ file, operation }) => operation === 'write' && input.consented.has(file.key))
  return covered || input.mode !== 'ask' ? { verdict: 'allow-after-copy', files } : { verdict: 'ask', kind: 'write', files }
}
