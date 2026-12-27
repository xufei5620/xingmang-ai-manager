import type { ChatActivityRecord, ChatConversationDetail, ChatFileChangeItem, ChatMessageRecord, ChatPermissionPromptRequest } from '../../core/chat-contract'
import type { ConversationScenario } from './conversation'
import { askQuestions, smsKeyQuestion } from './questions'

const turnId = 'turn-1'
const createdAt = new Date(2025, 11, 26, 19, 43, 0).toISOString()

function message(messageId: string, role: ChatMessageRecord['role'], content: string, change: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return { messageId, turnId, role, content, createdAt, status: 'completed', ...change }
}

function step(activityId: string, kind: ChatActivityRecord['kind'], change: Partial<ChatActivityRecord> = {}): ChatMessageRecord {
  return message(activityId, 'tool', '', { activity: { activityId, sequence: 1, kind, status: 'completed', ...change } })
}

function changed(names: ReadonlyArray<readonly [name: string, added: number, removed: number]>): ChatMessageRecord['fileChanges'] {
  const items = names.map(([name, linesAdded, linesRemoved]): ChatFileChangeItem => ({ changeId: name, relativePath: name, outsideProjectFolder: false, kind: linesRemoved > 0 ? 'modified' : 'added', isText: true, linesAdded, linesRemoved, diffAvailable: true }))
  return { turnId, items, totalCount: items.length, complete: true }
}

const potteryFiles = [['booking.ts', 5, 1], ['slots.ts', 28, 4], ['page.tsx', 64, 12], ['sms.ts', 19, 0], ['booking.test.ts', 47, 0]] as const
const pages = Array.from({ length: 9 }, (_, index) => step(`page-${index}`, 'web'))
const pottery: ReadonlyArray<ChatMessageRecord> = [
  message('user', 'user', '制作一个陶艺课预约网页，支持在线选择时间'),
  ...pages,
  message('survey', 'assistant', '已分析 9 家店铺。用户最关注剩余名额和改期功能。'),
  step('edit', 'edit-file', { fileNames: potteryFiles.map(([name]) => name) }),
  message('ready', 'assistant', '页面已可预览。每个时段显示剩余名额，满员后不可预约。', { fileChanges: changed(potteryFiles) }),
]
const sms: ChatPermissionPromptRequest = {
  kind: 'permission',
  requestId: 'install-sms',
  conversationId: 'conversation-orders',
  turnId,
  sessionRevision: 1,
  toolName: 'shell',
  allowAlwaysSupported: false,
  approval: { kind: 'command', complete: true, aiPurpose: '安装短信组件，用于发送预约提醒', command: 'npm install tencentcloud-sms', files: [], trashDisposition: 'unknown', showCommandReasons: [], folderName: '陶艺课预约', queuePosition: 1, queueTotal: 1 },
  createdAt,
}

function potteryScenario(detail: Partial<ChatConversationDetail>, change: Partial<ConversationScenario> = {}): ConversationScenario {
  return { title: '陶艺课预约', workPanelOpen: true, detail: { messages: pottery, projectFolder: { folderId: 'pottery', displayName: '陶艺课预约', isDefaultWorkspace: false }, activeTurnId: turnId, ...detail }, ...change }
}

const waiting = potteryScenario({ runState: 'awaiting-answer', pendingRequest: sms, hasPendingRequest: true })
const installed = message('installed', 'assistant', '短信组件已安装，发送测试短信需要 API Key。')
const prices: ReadonlyArray<ChatMessageRecord> = [
  message('user', 'user', '查询 4 家同行的价格并生成对比表'),
  step('page-1', 'web'),
  step('page-2', 'web'),
  message('found', 'assistant', '已获取前两家的价格。'),
  step('edit', 'edit-file', { fileNames: ['价格表.csv'] }),
  message('end', 'system', '', { status: 'failed', hasProgress: true, failure: { code: 'NETWORK_ERROR', customerMessage: '', retryable: false }, fileChanges: changed([['价格表.csv', 6, 0]]) }),
]

/** 做过东西的几段对话。界面稿右边的“预览”和任务清单还没有数据来源，这几张照现在能给的画。键是界面稿里的画面名。 */
export const projectScenarios: Readonly<Record<string, ConversationScenario>> = {
  对话1_陶艺课预约: waiting,
  对话2_网络中断: { title: '竞品价格表', workPanelOpen: true, detail: { messages: prices } },
  对话3_新对话: { provider: 'deepseek', title: '撰写春节放假通知，排版后可…', selection: { usedPercent: 2 }, detail: { messages: [message('user', 'user', '撰写春节放假通知，排版后可直接打印'), message('thinking', 'reasoning', '', { status: 'streaming', activity: { activityId: 'thinking', sequence: 1, kind: 'thinking', status: 'running' } })], projectFolder: { folderId: 'default', displayName: '默认文件夹', isDefaultWorkspace: true }, runState: 'running', activeTurnId: turnId } },
  对话_更多操作: { ...waiting, open: ['更多'] },
  多AI分工24_查看命令: { ...waiting, open: ['查看命令'] },
  AI提问06_保密内容: potteryScenario({ ...askQuestions([smsKeyQuestion]), messages: [...pottery, installed] }, { typed: 'sk12345678901' }),
  AI提问08_保密内容已填写: potteryScenario({ runState: 'running', messages: [...pottery, installed] }, { questionLog: [{ requestId: 'question-1', turnId, questions: [smsKeyQuestion], afterMessageId: 'installed', result: { kind: 'answered', entries: [{ question: smsKeyQuestion.question, answer: '已填写', secret: true }] } }] }),
}
