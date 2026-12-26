import type { ChatConversationDetail, ChatMessageRecord, ChatQuestionItem, ChatQuestionPromptRequest } from '../../core/chat-contract'
import type { ConversationScenario } from './conversation'

const turnId = 'turn-1'
const conversationId = 'conversation-orders'
const requestId = 'question-1'
const createdAt = new Date(2025, 11, 26, 14, 31, 0).toISOString()

const format: ChatQuestionItem = {
  id: 'format',
  header: '格式',
  question: '通知使用哪种格式？',
  multiSelect: false,
  allowFreeText: true,
  options: [
    { label: 'Word 文档', description: '便于继续修改', recommended: true },
    { label: 'PDF', description: '排版固定，适合直接打印' },
    { label: '图片', description: '便于发送到微信群' },
  ],
}
const content: ChatQuestionItem = {
  id: 'content',
  header: '内容',
  question: '通知需要包含哪些内容？',
  multiSelect: true,
  allowFreeText: true,
  options: [{ label: '放假与返岗日期', recommended: true }, { label: '值班安排' }, { label: '快递停发提醒' }, { label: '安全注意事项' }],
}
const signature: ChatQuestionItem = { id: 'signature', header: '落款', question: '落款使用哪个名称？', multiSelect: false, allowFreeText: true, options: [] }
export const smsKeyQuestion: ChatQuestionItem = { id: 'key', header: 'API Key', question: '请输入短信平台的 API Key', multiSelect: false, allowFreeText: true, secretInput: true, options: [] }
const several = [format, content, signature]

const messages: ReadonlyArray<ChatMessageRecord> = [
  { messageId: 'user', turnId, role: 'user', content: '撰写春节放假通知，排版后可直接打印', createdAt, status: 'completed' },
  { messageId: 'folder', turnId, role: 'tool', content: '', createdAt, status: 'completed', activity: { activityId: 'folder', sequence: 1, kind: 'list-directory', status: 'completed', label: '已创建新文件夹' } },
  { messageId: 'reply', turnId, role: 'assistant', content: '我会先拆分步骤，再逐步完成。', createdAt, status: 'completed' },
]

export function askQuestions(questions: ReadonlyArray<ChatQuestionItem>): Partial<ChatConversationDetail> {
  const pendingRequest: ChatQuestionPromptRequest = { kind: 'question', requestId, conversationId, turnId, sessionRevision: 1, questions, createdAt }
  return { runState: 'awaiting-answer', activeTurnId: turnId, pendingRequest, hasPendingRequest: true }
}

function scenario(detail: Partial<ChatConversationDetail>, change: Partial<ConversationScenario> = {}): ConversationScenario {
  return {
    provider: 'deepseek',
    title: '撰写春节放假通知，排版后可…',
    selection: { usedPercent: 2 },
    // 新开的对话还没有选过文件夹。
    detail: { messages, projectFolder: { folderId: 'default', displayName: '默认文件夹', isDefaultWorkspace: true }, ...detail },
    ...change,
  }
}

const running = { runState: 'running', activeTurnId: turnId } as const
/** 预览按按钮上的字找，选项的字连着编号和说明。 */
const word = '1Word 文档推荐便于继续修改'
const choices = [word, content.question, '1放假与返岗日期推荐', '2值班安排']
const single = scenario(askQuestions([format]))
const multiple = scenario(askQuestions(several), { open: choices })
/** 没等到回答就停了的那一轮。 */
const stopped = { messages: messages.map((message) => message.messageId === 'reply' ? { ...message, status: 'stopped' as const, hasProgress: true } : message) }
const expired = { requestId, turnId, questions: [format], afterMessageId: 'reply', result: { kind: 'unanswered', byCustomer: false } } as const
const skipped = { requestId, turnId, questions: [format], afterMessageId: 'reply', result: { kind: 'skipped', entries: [{ question: format.question, header: format.header }] } } as const

/** 键是界面稿里的画面名。 */
export const questionScenarios: Readonly<Record<string, ConversationScenario>> = {
  AI提问01_单选: single,
  AI提问02_已选择: { ...single, open: [word] },
  AI提问03_多题多选: multiple,
  AI提问04_其他答案: { ...single, typed: '网页，可转发链接' },
  AI提问05_仅填写: { ...multiple, open: [...choices, signature.question] },
  AI提问07_已回答: scenario(running, { questionLog: [{ requestId, turnId, questions: several, afterMessageId: 'reply', result: { kind: 'answered', entries: [{ question: format.question, header: '格式', answer: 'Word 文档' }, { question: content.question, header: '内容', answer: '放假与返岗日期、值班安排' }, { question: signature.question, header: '落款' }] } }] }),
  AI提问09_已跳过: scenario(running, { questionLog: [skipped] }),
  AI提问10_已过期: scenario(stopped, { questionLog: [expired] }),
  AI提问11_补充回答: scenario(stopped, { questionLog: [expired], open: ['回答并继续', '2PDF排版固定，适合直接打印'] }),
  AI提问_深色1_单选: { ...single, theme: 'dark' },
  AI提问_深色2_多题多选: { ...multiple, theme: 'dark' },
}
