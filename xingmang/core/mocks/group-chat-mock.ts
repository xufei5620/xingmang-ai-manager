import type {
  GroupChatAdoptionPreview,
  GroupChatFolderInspection,
  GroupChatMemberOption,
  GroupChatMemberView,
  GroupChatView,
} from '../group-chat-contract'

/** 界面开发和用例用的示例数据。跟界面稿里的花店官网是同一件事。 */

const createdAt = '2026-12-26T02:00:00.000Z'

export const mockGroupChatMembers: readonly GroupChatMemberOption[] = [
  { providerId: 'dsh', displayName: 'DeepSeek', available: true, unavailableReason: null, billingSource: 'xingmang-account' },
  { providerId: 'codex', displayName: 'Codex', available: true, unavailableReason: null, billingSource: 'xingmang-account' },
  { providerId: 'claude', displayName: 'Claude Code', available: true, unavailableReason: null, billingSource: 'xingmang-account' },
  { providerId: 'grok', displayName: 'Grok', available: false, unavailableReason: '未安装', billingSource: 'xingmang-account' },
]

export function createMockGroupChatMember(providerId: string, overrides: Partial<GroupChatMemberView> = {}): GroupChatMemberView {
  return {
    providerId,
    displayName: mockGroupChatMembers.find((member) => member.providerId === providerId)?.displayName ?? providerId,
    state: 'ready',
    preparePercent: 100,
    activity: null,
    versions: [{ number: 1, request: null, createdAt, added: 7, modified: 2, deleted: 0 }],
    currentVersion: 1,
    round: 1,
    answer: '网页已完成。',
    failure: null,
    hasProgress: true,
    stopUnconfirmed: false,
    pendingRequest: null,
    ...overrides,
  }
}

export function createMockGroupChatView(overrides: Partial<GroupChatView> = {}): GroupChatView {
  const group = {
    groupId: 'a1b2c3d4e5f6',
    title: '花店官网',
    requestText: '为花店制作官网，使用附件照片，支持在线下单',
    attachments: [{ name: '花店照片，6 张', kind: 'image' as const }],
    folder: { kind: 'project' as const, folderId: 'flower-shop', name: '花店', missing: false },
    omitted: [],
    secretFilesIncluded: false,
    presentation: 'versions' as const,
    members: ['dsh', 'codex', 'claude'].map((providerId) => createMockGroupChatMember(providerId)),
    adoption: null,
    unrestoredFiles: [],
    unrestoredReason: null,
    unrestoredNoticeId: null,
    earlierFolder: null,
    writePercent: null,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  }
  const { requestText, attachments, members } = group
  return { rounds: [{ number: 1, text: requestText, attachments, askedAt: createdAt, members: members.map(({ providerId }) => ({ providerId, end: null })) }], ...group }
}

export const mockGroupChatInspection: GroupChatFolderInspection = {
  folderId: 'pottery-booking',
  name: '陶艺课预约',
  fileCount: 1204,
  totalBytes: 210 * 1024 ** 2,
  tooLarge: false,
  secretFiles: ['.env'],
  omitted: ['dependencies', 'version-control'],
  cloudOnlyFiles: 0,
  cloudOnlyBytes: 0,
}

export const mockGroupChatAdoptionPreview: GroupChatAdoptionPreview = {
  previewId: 'b1b2c3d4e5f6',
  groupId: 'a1b2c3d4e5f6',
  providerId: 'codex',
  version: 1,
  folderName: '花店',
  added: ['订花.html', '样式.css', '脚本.js', '图片/杏子.jpg', '图片/郁金香.jpg', '图片/向日葵.jpg', '图片/大波斯菊.jpg'],
  modified: [],
  conflicts: [
    { relativePath: 'index.html', reason: 'edited', modifiedAt: '2026-12-26T02:42:00.000Z', copyName: 'index（Codex）.html' },
    { relativePath: '价目表.xlsx', reason: 'edited', modifiedAt: '2026-12-26T02:15:00.000Z', copyName: '价目表（Codex）.xlsx' },
  ],
  deletions: [{ relativePath: '旧首页.html', editedByCustomer: false }],
}
