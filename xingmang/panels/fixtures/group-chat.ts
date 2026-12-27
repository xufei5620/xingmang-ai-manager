import type { ChatInteractiveRequest } from '../../core/chat-contract'
import type { GroupChatAdoptionView, GroupChatFolderInspection, GroupChatFolderView, GroupChatMemberView, GroupChatRoundView, GroupChatVersionFile, GroupChatVersionView, GroupChatView } from '../../core/group-chat-contract'
import { createMockGroupChatMember, createMockGroupChatView, mockGroupChatAdoptionPreview, mockGroupChatInspection, mockGroupChatMembers } from '../../core/mocks/group-chat-mock'
import claude from '../assets/group-chat/claude.webp'
import claudePhone from '../assets/group-chat/claude-phone.webp'
import codex from '../assets/group-chat/codex.webp'
import codexPhone from '../assets/group-chat/codex-phone.webp'
import deepseek from '../assets/group-chat/deepseek.webp'
import deepseekPhone from '../assets/group-chat/deepseek-phone.webp'
import type { GroupChatDevice, GroupChatDialog, GroupChatDraft, GroupChatFollowUpDraft, GroupChatPicture, GroupChatProject, GroupChatRoundTexts } from '../pages/group-chat/types'

// 界面稿里的示例数据，只给截图比对和离线预览用，正式界面不许引用这个目录。
export interface GroupChatFixture {
  groups: ReadonlyArray<GroupChatView>
  currentGroupId: string | null
  draft: GroupChatDraft
  inspection: GroupChatFolderInspection | null
  dialog: GroupChatDialog | null
}

export const groupChatMembers = [...mockGroupChatMembers.map((member) => ({ ...member, available: true, unavailableReason: null })), { providerId: 'antigravity', displayName: 'Antigravity', available: false, unavailableReason: '未安装', billingSource: 'xingmang-account' as const }]

export const groupChatProjects: ReadonlyArray<GroupChatProject> = [
  { id: 'flower-shop', name: '花店', icon: 'flower', background: '#f6e0e4' },
  { id: 'daily-report', name: '每日销售报表', icon: 'chart-column', background: '#e4ecf6' },
  { id: 'pottery-booking', name: '陶艺课预约', icon: 'calendar-check', background: '#f3ebdd' },
]

export const emptyFollowUpDraft: GroupChatFollowUpDraft = { text: '', attachments: [] }

export const emptyGroupChatDraft: GroupChatDraft = { text: '', providerIds: ['dsh', 'codex'], folder: { kind: 'new' }, attachments: [], includeSecretFiles: false, downloadCloudFiles: false }

const flowerFolder: GroupChatFolderView = { kind: 'project', folderId: 'flower-shop', name: '花店', missing: false }
const noFolder: GroupChatFolderView = { kind: 'none', folderId: null, name: null, missing: false }
const flowerId = 'a1b2c3d4e5f6'
const cardId = 'a6b2c3d4e5f6'

function sampleGroup(groupId: string, title: string, folder: GroupChatFolderView, members: ReadonlyArray<GroupChatMemberView>, adoption: GroupChatAdoptionView | null = null, presentation: GroupChatView['presentation'] = 'versions'): GroupChatView {
  return createMockGroupChatView({ groupId, title, folder, members, adoption, presentation, attachments: [] })
}

function ready(...providerIds: ReadonlyArray<string>): ReadonlyArray<GroupChatMemberView> {
  return providerIds.map((providerId) => createMockGroupChatMember(providerId, { answer: null }))
}

function adopted(providerId: string): GroupChatAdoptionView {
  return { providerId, version: 1 }
}

function working(providerId: string, activity: string): GroupChatMemberView {
  return createMockGroupChatMember(providerId, { state: 'running', versions: [], currentVersion: null, answer: null, activity, hasProgress: false })
}

function preparing(providerId: string, preparePercent: number): GroupChatMemberView {
  return createMockGroupChatMember(providerId, { state: 'preparing', versions: [], currentVersion: null, answer: null, preparePercent, hasProgress: false })
}

function answering(providerId: string, answer: string): GroupChatMemberView {
  return createMockGroupChatMember(providerId, { versions: [], currentVersion: null, answer })
}

const greetingCard = createMockGroupChatView({
  groupId: cardId,
  title: '母亲节卡片',
  requestText: '撰写母亲节贺卡文案',
  attachments: [],
  folder: noFolder,
  presentation: 'answers',
  members: [
    answering('dsh', '妈，花会谢，我会常回来。\n\n语气亲切，适合日常表达。'),
    answering('codex', '妈妈，节日快乐。今天请好好休息，晚餐由我来准备。\n\n结合实际行动，更显心意。'),
    answering('claude', '每一枝花都由我亲手挑选，愿它陪您度过温暖的一天。\n\n以花寄情，表达含蓄。'),
  ],
})

const doneMembers = ready('dsh', 'codex', 'claude')

function flowerShop(members: ReadonlyArray<GroupChatMemberView> = doneMembers, overrides: Partial<GroupChatView> = {}): GroupChatView {
  return createMockGroupChatView({ groupId: flowerId, members, ...overrides })
}

function groupsWith(current: GroupChatView): ReadonlyArray<GroupChatView> {
  return [
    current === greetingCard ? flowerShop() : current,
    sampleGroup('a2b2c3d4e5f6', '市集海报', flowerFolder, ready('codex', 'claude'), adopted('codex')),
    sampleGroup('a3b2c3d4e5f6', '店名建议', flowerFolder, ready('dsh', 'claude', 'grok'), null, 'answers'),
    sampleGroup('a4b2c3d4e5f6', '报表样式', { kind: 'project', folderId: 'daily-report', name: '每日销售报表', missing: false }, [...ready('dsh'), working('codex', '正在调整表格样式')]),
    sampleGroup('a5b2c3d4e5f6', '首页布局', { kind: 'project', folderId: 'pottery-booking', name: '陶艺课预约', missing: false }, ready('codex', 'claude'), adopted('claude')),
    greetingCard,
  ]
}

function showing(current: GroupChatView, more: Partial<GroupChatFixture> = {}): GroupChatFixture {
  return { groups: groupsWith(current), currentGroupId: current.groupId, draft: emptyGroupChatDraft, inspection: null, dialog: null, ...more }
}

function drafting(draft: Partial<GroupChatDraft> = {}, inspection: GroupChatFolderInspection | null = null): GroupChatFixture {
  return { groups: groupsWith(flowerShop()), currentGroupId: null, draft: { ...emptyGroupChatDraft, ...draft }, inspection, dialog: null }
}

const workshopPhotos: GroupChatFolderInspection = { ...mockGroupChatInspection, folderId: 'workshop-photos', name: '工作室照片', fileCount: 2140, totalBytes: 3.2 * 1024 ** 3, tooLarge: true, secretFiles: [], omitted: [] }
const flowerInspection: GroupChatFolderInspection = { ...mockGroupChatInspection, folderId: 'flower-shop', name: '花店', fileCount: 86, totalBytes: 640 * 1024 ** 2, secretFiles: [], omitted: [] }

/** 选了哪个文件夹就查到什么，点着看的时候用。 */
export const groupChatInspections: Readonly<Record<string, GroupChatFolderInspection>> = {
  'flower-shop': flowerInspection,
  'pottery-booking': mockGroupChatInspection,
  'workshop-photos': workshopPhotos,
  'daily-report': { ...flowerInspection, folderId: 'daily-report', name: '每日销售报表' },
}

// 界面稿里这几句会随时间往下走，照截图那一刻的写。
const running = flowerShop([working('dsh', '已设计 4 类送礼对象'), working('codex', '已读取 6 张照片'), working('claude', '已确定配色与字体')])
const runningLater = flowerShop([working('dsh', '正在排版价格模块'), working('codex', '正在开发下单流程'), working('claude', '已确定配色与字体')])
const chosen = flowerShop(doneMembers, { adoption: adopted('codex') })

export const groupChatFixtures = {
  drafting: drafting(),
  tooLarge: drafting({ text: '将这些照片制作成电子相册', folder: { kind: 'project', folderId: 'workshop-photos' } }, workshopPhotos),
  secrets: drafting({ text: '重新设计预约页首页', folder: { kind: 'project', folderId: 'pottery-booking' } }, mockGroupChatInspection),
  preparing: showing(flowerShop([preparing('dsh', 100), preparing('codex', 48), preparing('claude', 0)]), { inspection: flowerInspection }),
  running: showing(running),
  runningLater: showing(runningLater),
  done: showing(flowerShop()),
  adopted: showing(chosen),
  conflicts: showing(flowerShop(), { dialog: { kind: 'adopt', preview: mockGroupChatAdoptionPreview } }),
  undone: showing(flowerShop(), { dialog: { kind: 'undo', groupId: flowerId, restored: 7, kept: ['订花.html', '门头.jpg'], blocked: [] } }),
  failed: showing(flowerShop([
    ...ready('dsh', 'claude'),
    createMockGroupChatMember('grok', { state: 'failed', versions: [], currentVersion: null, answer: null, hasProgress: false, failure: { code: 'MEMBER_UNAVAILABLE', customerMessage: '模型服务繁忙，请稍后重试', retryable: true } }),
  ])),
  answers: showing(greetingCard),
} satisfies Readonly<Record<string, GroupChatFixture>>

function awaiting(providerId: string, pendingRequest: ChatInteractiveRequest): GroupChatMemberView {
  return createMockGroupChatMember(providerId, { state: 'awaiting', versions: [], currentVersion: null, answer: null, pendingRequest })
}

function deletionRequest(requestId: string, file: string, second: number): ChatInteractiveRequest {
  return {
    kind: 'permission',
    requestId,
    conversationId: `group-${requestId}`,
    turnId: `turn-${requestId}`,
    sessionRevision: 1,
    createdAt: `2026-12-26T02:00:0${second}.000Z`,
    toolName: 'command',
    allowAlwaysSupported: false,
    approval: { kind: 'delete-file', files: [{ displayName: file, sizeBytes: 48 * 1024, outsideProjectFolder: false }], folderName: '花店', trashDisposition: 'permanent', queuePosition: 1, queueTotal: 1, showCommandReasons: [], complete: true },
  }
}

const planRequest: ChatInteractiveRequest = { kind: 'plan', requestId: 'plan', conversationId: 'group-plan', turnId: 'turn-plan', sessionRevision: 1, planMarkdown: '### 计划\n\n1. 先做首页，再做价目表\n2. 换成深红色', createdAt: '2026-12-26T02:00:00.000Z' }

function version(number: number, request: string | null = null): GroupChatVersionView {
  return { number, request, createdAt: '2026-12-26T02:00:00.000Z', added: 7, modified: 2, deleted: 0 }
}

const threeRounds: ReadonlyArray<GroupChatRoundView> = ['撰写母亲节贺卡文案', '改短一些，不超过 20 个字', '再写一句适合发朋友圈的'].map((text, index) => ({
  number: index + 1,
  text,
  attachments: [],
  askedAt: '2026-12-26T02:00:00.000Z',
  members: index === 1 ? [{ providerId: 'dsh', end: 'ready' }, { providerId: 'codex', end: 'stopped' }] : ['dsh', 'codex', 'claude'].map((providerId) => ({ providerId, end: index === 0 ? 'ready' : null })),
}))

/** 前两轮里各家说过的话。 */
export const sampleRoundTexts: Readonly<Record<number, GroupChatRoundTexts>> = {
  1: { dsh: '妈，花会谢，我会常回来。\n\n语气亲切，适合日常表达。', codex: '妈妈，节日快乐。今天请好好休息，晚餐由我来准备。', claude: '每一枝花都由我亲手挑选，愿它陪您度过温暖的一天。' },
  2: { dsh: '妈，花会谢，我常回来。', codex: null },
}

/** 界面稿没画、照规矩补的几种状况。只给用例和比对时临时看，不进示例清单。 */
export const groupChatUndrawnFixtures = {
  awaiting: showing(flowerShop([awaiting('dsh', deletionRequest('one', '旧首页.html', 1)), awaiting('codex', deletionRequest('two', '价目表.xlsx', 2)), working('claude', '正在排版')])),
  /** 已经有一版，又在等客户看计划。 */
  planned: showing(flowerShop([createMockGroupChatMember('codex', { state: 'awaiting', answer: null, pendingRequest: planRequest }), ...ready('dsh', 'claude')])),
  unrestored: showing(flowerShop(doneMembers, { unrestoredFiles: ['index.html', '价目表.xlsx', '门头.jpg'], unrestoredReason: 'busy', unrestoredNoticeId: 'f1f1f1f1f1f1' })),
  /** 另存过以后，原来的文件夹又接上了，认不准或者有文件被占用。 */
  earlierFolder: showing(flowerShop(doneMembers, { adoption: adopted('codex'), earlierFolder: { noticeId: 'e1e1e1e1e1e1', name: '花店素材', unrestoredFiles: ['index.html', '价目表.xlsx'], reason: 'changed' } })),
  undoBlocked: showing(chosen, { dialog: { kind: 'undo', groupId: flowerId, restored: 5, kept: ['订花.html'], blocked: ['价目表.xlsx'] } }),
  newVersion: showing(flowerShop([createMockGroupChatMember('codex', { versions: [version(1), version(2, '标题换成深红')], currentVersion: 2, answer: '已将标题换成深红色。' }), ...ready('dsh', 'claude')], { adoption: adopted('codex') })),
  stopped: showing(flowerShop([
    createMockGroupChatMember('dsh', { state: 'interrupted', versions: [], currentVersion: null, answer: null }),
    createMockGroupChatMember('codex', { state: 'stopping', versions: [], currentVersion: null, answer: null }),
    createMockGroupChatMember('claude', { state: 'stopped', versions: [], currentVersion: null, answer: null, stopUnconfirmed: true }),
  ])),
  /** 接着问过两次，只回了话。第二句只问了两家。 */
  rounds: showing({ ...greetingCard, rounds: threeRounds, members: greetingCard.members.map((member) => ({ ...member, round: 3, answer: `${member.displayName} 的第三轮回复` })) }),
  /** 接着改过两次，有成品。Claude Code 这次没被问到。 */
  versionRounds: showing(flowerShop([
    ...['dsh', 'codex'].map((providerId) => createMockGroupChatMember(providerId, { round: 3, versions: [version(1), version(2, threeRounds[2].text)], currentVersion: 2 })),
    createMockGroupChatMember('claude'),
  ], { rounds: threeRounds.map((round) => round.number === 3 ? { ...round, members: round.members.slice(0, 2) } : round) })),
  mixed: showing(flowerShop([answering('dsh', '花店现在有照片吗？有的话先添加进来。'), createMockGroupChatMember('grok'), ...ready('codex')])),
  missingFolder: showing(flowerShop(doneMembers, { folder: { ...flowerFolder, missing: true } })),
  removing: showing(chosen, { dialog: { kind: 'delete', title: '花店官网', preview: { groupId: flowerId, totalBytes: 640 * 1024 ** 2, unrestoredFiles: [], unusedVersions: [{ providerId: 'dsh', version: 1 }, { providerId: 'claude', version: 1 }] } } }),
} satisfies Readonly<Record<string, GroupChatFixture>>

const pictures: Readonly<Record<string, Readonly<Record<GroupChatDevice, GroupChatPicture>>>> = {
  dsh: { desktop: { status: 'ready', url: deepseek, width: 1120, height: 2010 }, phone: { status: 'ready', url: deepseekPhone, width: 390, height: 1990 } },
  codex: { desktop: { status: 'ready', url: codex, width: 1120, height: 2020 }, phone: { status: 'ready', url: codexPhone, width: 390, height: 2000 } },
  claude: { desktop: { status: 'ready', url: claude, width: 1120, height: 2180 }, phone: { status: 'ready', url: claudePhone, width: 390, height: 2010 } },
}

export function samplePicture(providerId: string, device: GroupChatDevice): GroupChatPicture {
  return pictures[providerId]?.[device] ?? { status: 'none' }
}

export const sampleVersionFiles: ReadonlyArray<GroupChatVersionFile> = mockGroupChatAdoptionPreview.added.map((relativePath) => ({ relativePath, change: 'added', sizeBytes: 18_432 }))
