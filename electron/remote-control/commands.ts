import type { HostedChatProviderId } from './hosted-chat-port'

export type RemoteDecision = 'accept' | 'decline'

export type PhoneCommand =
  | { readonly kind: 'prompt'; readonly text: string }
  | { readonly kind: 'conversations' | 'status' | 'stop' | 'retry' | 'confirm-retry' | 'resume' | 'close' | 'help' }
  | { readonly kind: 'use-conversation'; readonly index: number }
  | { readonly kind: 'new-conversation'; readonly providerId: HostedChatProviderId | null }
  /** 没带编号是 null：一律不算数，只回一句请带上编号。 */
  | { readonly kind: 'approval'; readonly decision: RemoteDecision; readonly approvalId: string | null }

const plainWords = {
  对话: 'conversations',
  状态: 'status',
  停止: 'stop',
  重试: 'retry',
  确认重试: 'confirm-retry',
  继续: 'resume',
  关闭遥控: 'close',
  帮助: 'help',
} as const

const providerWords: Readonly<Record<string, HostedChatProviderId>> = { claude: 'claude', codex: 'codex', deepseek: 'dsh' }

function isPlainWord(word: string): word is keyof typeof plainWords {
  return Object.hasOwn(plainWords, word)
}

/**
 * 手机上的字是外面来的，只有这几个词算指令，别的一律原样当作要跟 AI 说的话：
 * 不从里面认文件夹、型号和权限。
 */
export function parsePhoneCommand(input: string): PhoneCommand {
  const text = input.trim()
  const word = text
    .replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .replace(/^[/／]\s*/, '')
    .replace(/[。.！!]$/, '')
    .trim()
  if (isPlainWord(word)) return { kind: plainWords[word] }
  const conversation = /^对话\s*(\d{1,2})$/.exec(word)
  if (conversation) return { kind: 'use-conversation', index: Number(conversation[1]) }
  const started = /^新对话(?:\s*([A-Za-z]+))?$/.exec(word)
  if (started) {
    if (!started[1]) return { kind: 'new-conversation', providerId: null }
    const providerId = providerWords[started[1].toLowerCase()]
    if (providerId) return { kind: 'new-conversation', providerId }
  }
  const approval = /^(同意|拒绝)(?:\s*(?:第\s*)?(\d{1,4})\s*条?)?$/.exec(word)
  if (approval) {
    return {
      kind: 'approval',
      decision: approval[1] === '同意' ? 'accept' : 'decline',
      approvalId: approval[2] ? String(Number(approval[2])) : null,
    }
  }
  return { kind: 'prompt', text }
}
