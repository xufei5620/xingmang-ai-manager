import type { ChatActivityKind, ChatMessageRecord, ChatQuestionRecord } from '../ui-bridge/core/chat-contract'
import { redactSecretPatterns } from '../redaction-patterns'
import { hideLocalPaths, type HistoryPathScope } from './history/transcript'

const maximumLine = 200

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > maximumLine ? line.slice(0, maximumLine - 1) + '…' : line
}

function question({ state, items }: ChatQuestionRecord): string[] {
  const lines = items.map(item => {
    const answer = item.secretFilled !== undefined ? item.secretFilled ? '已填写' : ''
      : [...item.selected, ...(item.freeText ? [item.freeText] : [])].join('、')
    return `- 提问：${oneLine(item.question)} 回答：${answer ? oneLine(answer) : state === 'expired' ? '已过期' : '没有回答'}`
  })
  return [lines.join('\n')]
}

const stepNames: Readonly<Record<ChatActivityKind, string>> = {
  thinking: '思考', 'read-file': '读取文件', 'list-directory': '查看文件夹', search: '搜索', command: '运行命令',
  'edit-file': '修改文件', web: '浏览网页', connector: '使用外部服务（MCP）', subagent: '子智能体', other: '其他操作',
}

function step(message: ChatMessageRecord): string | null {
  const activity = message.activity
  if (!activity || activity.kind === 'thinking') return null
  const names = activity.fileNames?.join('、')
  const label = oneLine(activity.label ?? '')
  const detail = activity.kind === 'command' ? label : names || label
  // Our own words are a whole sentence. What the tool calls itself means nothing to a reader.
  const text = label.startsWith('已') ? label : oneLine(stepNames[activity.kind] + (detail ? `：${detail}` : ''))
  const result = activity.status === 'failed' ? '（失败）' : activity.status === 'denied' ? '（没有获准）' : activity.status === 'stopped' ? '（已停止）' : ''
  return '- ' + text + result
}

/**
 * Questions and answers, with one line for every step. What the AI was
 * thinking, what a command printed and where files are on this computer stay
 * out: people pass these files on.
 */
export function buildConversationMarkdown(title: string, messages: readonly ChatMessageRecord[], scope: HistoryPathScope): string {
  const parts: string[] = [`# ${oneLine(title)}`]
  let steps: string[] = []
  function flush() {
    if (steps.length) parts.push(steps.join('\n'))
    steps = []
  }
  for (const message of messages) {
    if (message.role === 'reasoning') continue
    if (message.role === 'tool') {
      const line = step(message)
      if (line) steps.push(line)
      continue
    }
    if (message.question) {
      flush()
      parts.push(...question(message.question))
      continue
    }
    if (!message.content.trim() && !message.attachments?.length) continue
    flush()
    if (message.role === 'system') {
      parts.push('> ' + oneLine(message.content))
      continue
    }
    const files = message.attachments?.length ? `\n\n附件：${message.attachments.map(file => oneLine(file.name)).join('、')}` : ''
    parts.push(`## ${message.role === 'user' ? '我' : 'AI'}\n\n${message.content.trim()}${files}`)
  }
  flush()
  return hideLocalPaths(redactSecretPatterns(parts.join('\n\n')), scope) + '\n'
}

/** A name every system accepts for a file. */
export function exportFileName(title: string): string {
  const name = title.replace(/[<>:"/\\|?*\0-\x1f]+/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '').slice(0, 60).trim()
  return (name && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name) ? name : '对话') + '.md'
}
