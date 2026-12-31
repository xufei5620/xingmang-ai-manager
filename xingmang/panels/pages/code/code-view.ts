import type { MarkStatus } from '../../ui/marks'
import type { CodeConversation, CodeLine, CodeProject, CodeTool, CodeToolId } from './types'

export function findTool(tools: ReadonlyArray<CodeTool>, id: CodeToolId): CodeTool {
  const tool = tools.find((entry) => entry.id === id)
  if (!tool) throw new Error(`没有 ${id} 这个工具`)
  return tool
}

/** 折叠起来的一个项目亮哪种记号。 */
export function markOf(conversation: Pick<CodeConversation, 'state'>): MarkStatus | undefined {
  const { state } = conversation
  if (state === 'answer' || state === 'approval') return 'waiting'
  if (state === 'running' || state === 'failed') return state
  return undefined
}

/** 正在做、等客户处理、出了错的都算没完，打开项目时要摆出来。 */
export function isUnfinished({ state }: Pick<CodeConversation, 'state'>): boolean {
  return state !== 'done' && state !== 'idle'
}

/** 中断过的也会在打开项目时摆出来，但它没有还在跑的任务。 */
export function isActiveConversation({ state }: Pick<CodeConversation, 'state'>): boolean {
  return state === 'running' || state === 'approval' || state === 'answer'
}

/** 里面还有事没完的项目不能从列表里拿掉。等客户处理的先说。 */
export function describeProjectActivity({ conversations }: Pick<CodeProject, 'conversations'>): string | undefined {
  if (conversations.some((conversation) => markOf(conversation) === 'waiting')) return '待处理'
  return conversations.some(({ state }) => state === 'running') ? '进行中' : undefined
}

export interface ConversationRow {
  conversation: CodeConversation
  depth: number
}

/** 分派出去的挂在主对话下面。上级不在列表里、或者互相挂成一圈时，照样要显示，不能整段不见。 */
export function buildConversationTree(conversations: ReadonlyArray<CodeConversation>): ReadonlyArray<ConversationRow> {
  const rows: ConversationRow[] = []
  const seen = new Set<string>()
  const known = new Set(conversations.map(({ id }) => id))
  function add(conversation: CodeConversation, depth: number) {
    if (seen.has(conversation.id)) return
    seen.add(conversation.id)
    rows.push({ conversation, depth })
    for (const child of conversations) if (child.parentId === conversation.id) add(child, depth + 1)
  }
  for (const conversation of conversations) if (!conversation.parentId || !known.has(conversation.parentId)) add(conversation, 0)
  for (const conversation of conversations) add(conversation, 0)
  return rows
}

export function childrenOf(project: CodeProject, conversationId: string): ReadonlyArray<CodeConversation> {
  return project.conversations.filter(({ parentId }) => parentId === conversationId)
}

export type CodeTokenKind = 'plain' | 'string' | 'comment' | 'keyword'

export interface CodeToken {
  kind: CodeTokenKind
  text: string
}

const tokenPattern = /('[^']*'|"[^"]*")|(\/\/.*)|\b(export|function|return|const|async|await|if|interface|false|true|disabled)\b/g

/** 只分出字符串、注释和关键字，够看清楚改了什么；不为它引一整套高亮。 */
export function tokenizeCode(text: string): ReadonlyArray<CodeToken> {
  const tokens: CodeToken[] = []
  let end = 0
  for (const match of text.matchAll(tokenPattern)) {
    if (match.index > end) tokens.push({ kind: 'plain', text: text.slice(end, match.index) })
    tokens.push({ kind: match[1] ? 'string' : match[2] ? 'comment' : 'keyword', text: match[0] })
    end = match.index + match[0].length
  }
  if (end < text.length) tokens.push({ kind: 'plain', text: text.slice(end) })
  return tokens
}

/** 整份文件，没有增减标记。 */
export function toPlainLines(text: string): ReadonlyArray<CodeLine> {
  return text.split('\n').map((line, index) => ({ kind: 'context', number: index + 1, text: line }))
}
