import type {
  GroupChatFolderInspection,
  GroupChatMemberOption,
  GroupChatMemberState,
  GroupChatMemberView,
  GroupChatRoundView,
  GroupChatOmission,
  GroupChatVersionRef,
  GroupChatView,
} from '../../../core/group-chat-contract'
import { mostUrgent, type MarkStatus } from '../../ui/marks'
import type { ProviderLogoName } from '../../ui/ProviderLogo'
import { formatFileSize } from '../conversation/format'
import type { GroupChatDraft, GroupChatProject, UndoNotice } from './types'

const logos: Readonly<Record<string, ProviderLogoName>> = { dsh: 'deepseek', codex: 'openai', claude: 'claude-code', grok: 'grok', antigravity: 'antigravity' }

export function logoOf(providerId: string): ProviderLogoName | undefined {
  return Object.hasOwn(logos, providerId) ? logos[providerId] : undefined
}

const busyStates: ReadonlySet<GroupChatMemberState> = new Set(['preparing', 'running', 'awaiting', 'stopping'])

export function isBusy(member: GroupChatMemberView): boolean {
  return busyStates.has(member.state)
}

/** 停止还没确认的可能还在改文件，也算没停下。 */
export function isGroupBusy(group: GroupChatView): boolean {
  return group.members.some(isBusy)
}

export function markOfMember(member: GroupChatMemberView): MarkStatus | undefined {
  if (member.state === 'awaiting') return 'waiting'
  if (isBusy(member)) return 'running'
  return member.state === 'failed' || member.state === 'interrupted' ? 'failed' : undefined
}

export function isWaitingForChoice(group: GroupChatView): boolean {
  return group.presentation === 'versions' && group.adoption === null && group.members.some(({ state, versions }) => state === 'ready' && versions.length > 0)
}

export function markOfGroup(group: GroupChatView): MarkStatus | undefined {
  const marks = group.members.map(markOfMember)
  if (marks.includes('waiting')) return 'waiting'
  if (marks.includes('running')) return 'running'
  return isWaitingForChoice(group) ? 'waiting' : mostUrgent(marks)
}

/** 鼠标停在左栏那一行上看到的一句。 */
export function summarizeGroup(group: GroupChatView): string {
  const done = group.members.filter(({ state, versions }) => state === 'ready' && versions.length > 0).length
  if (group.members.some(({ state }) => state === 'awaiting')) return '待确认'
  if (isPreparing(group)) return '准备文件中'
  if (isGroupBusy(group)) return group.presentation === 'answers' ? '回答中' : done ? `进行中，已完成 ${done} 个` : '进行中'
  if (group.presentation === 'answers') return '已回答'
  const adopted = group.members.find(({ providerId }) => providerId === group.adoption?.providerId)
  if (adopted) return `已采用 ${adopted.displayName}`
  if (done) return `${done} 个版本待选择`
  return group.members.some(({ state }) => state === 'failed') ? '生成失败' : '已停止'
}

/** 第一次发送前每家各复制一份项目，这时整页显示进度。没有文件要复制的不显示。 */
export function isPreparing(group: GroupChatView): boolean {
  return group.rounds.length === 1 && group.folder.kind === 'project' && group.members.every(({ state, versions }) => state === 'preparing' && versions.length === 0)
}

export interface PendingPrompt {
  member: GroupChatMemberView
  task: string
  position: number
  total: number
}

/** 要客户处理的一次只显示一个，点了某一家就先看它的。 */
export function pickPrompt(group: GroupChatView, preferredId: string | null): PendingPrompt | undefined {
  const waiting = group.members
    .filter(({ pendingRequest }) => pendingRequest !== null)
    .sort((first, second) => (first.pendingRequest?.createdAt ?? '').localeCompare(second.pendingRequest?.createdAt ?? ''))
  const preferred = waiting.findIndex(({ providerId }) => providerId === preferredId)
  const index = Math.max(0, preferred)
  const member = waiting[index]
  return member && { member, task: group.rounds[member.round - 1]?.text ?? group.title, position: index + 1, total: waiting.length }
}

export interface FolderGroups {
  /** 没进项目列表的（还没写入过的新文件夹）用群聊编号当键。 */
  key: string
  name: string
  icon: GroupChatProject['icon']
  background: string
  groups: ReadonlyArray<GroupChatView>
}

/** 左栏：用了文件夹的收在项目下面，先后跟项目列表一样；没用文件夹的放“其他群聊”。 */
export function arrangeGroups(groups: ReadonlyArray<GroupChatView>, projects: ReadonlyArray<GroupChatProject>): { folders: ReadonlyArray<FolderGroups>; others: ReadonlyArray<GroupChatView> } {
  const others = groups.filter(({ folder }) => folder.kind === 'none')
  const byKey = new Map<string, GroupChatView[]>()
  for (const group of groups) {
    if (group.folder.kind === 'none') continue
    const key = group.folder.folderId ?? group.groupId
    byKey.set(key, [...byKey.get(key) ?? [], group])
  }
  const known = projects.flatMap((project) => {
    const inside = byKey.get(project.id)
    byKey.delete(project.id)
    return inside ? [{ key: project.id, name: project.name, icon: project.icon, background: project.background, groups: inside }] : []
  })
  const rest = [...byKey].map(([key, inside]) => ({ key, name: inside[0]?.folder.name ?? inside[0]?.title ?? '新建文件夹', icon: 'folder' as const, background: '#dfe9f5', groups: inside }))
  return { folders: [...rest, ...known], others }
}

/** 扣哪里：都一样就说一次，不一样就分开写。只写事实，不估钱。 */
export function describeBilling(chosen: ReadonlyArray<GroupChatMemberOption>): string {
  if (chosen.length === 0) return '请先选择 AI'
  const own = chosen.filter(({ billingSource }) => billingSource === 'customer-own-credential').map(({ displayName }) => displayName)
  const ours = chosen.filter(({ billingSource }) => billingSource !== 'customer-own-credential').map(({ displayName }) => displayName)
  const sources = own.length === 0 ? (chosen.length === 1 ? ['API'] : []) : [...(ours.length ? [`${ours.join('、')}：API`] : []), `${own.join('、')}：自有 API Key`]
  return [...(chosen.length > 1 ? [`${chosen.length} 个 AI 分别计费`] : []), ...sources].join('，')
}

export function chosenMembers(members: ReadonlyArray<GroupChatMemberOption>, providerIds: ReadonlyArray<string>): ReadonlyArray<GroupChatMemberOption> {
  return members.filter(({ providerId, available }) => available && providerIds.includes(providerId))
}

export type FolderNotice =
  | { kind: 'too-large'; text: string }
  | { kind: 'cloud'; text: string; accepted: boolean }
  | { kind: 'secrets'; text: string; accepted: boolean }

/** 选好文件夹以后要先告诉客户的。查到的不是现在选的那个就不用。 */
export function describeFolder(draft: GroupChatDraft, inspection: GroupChatFolderInspection | null): ReadonlyArray<FolderNotice> {
  if (draft.folder.kind !== 'project' || inspection?.folderId !== draft.folder.folderId) return []
  if (inspection.tooLarge) {
    const text = inspection.totalBytes > 1024 ** 3
      ? `“${inspection.name}”大小为 ${formatFileSize(inspection.totalBytes)}，超出 1 GB 上限`
      : `“${inspection.name}”有 ${formatCount(inspection.fileCount)} 个文件，超出 20,000 个上限`
    return [{ kind: 'too-large', text }]
  }
  const notices: FolderNotice[] = []
  if (inspection.cloudOnlyFiles > 0) {
    const amount = `${formatCount(inspection.cloudOnlyFiles)} 个文件，共 ${formatFileSize(inspection.cloudOnlyBytes)}`
    notices.push({ kind: 'cloud', accepted: draft.downloadCloudFiles, text: draft.downloadCloudFiles ? `发送后将先从网盘下载 ${amount}` : `有 ${amount}，尚未从网盘下载` })
  }
  const [first] = inspection.secretFiles
  if (first !== undefined) {
    const names = inspection.secretFiles.length === 1 ? first : `${first} 等 ${inspection.secretFiles.length} 个文件`
    notices.push({ kind: 'secrets', accepted: draft.includeSecretFiles, text: draft.includeSecretFiles ? `${names} 将提供给所选 AI` : `${names} 可能包含密钥，默认不提供给 AI` })
  }
  return notices
}

/** 现在为什么不能发送。能发送时是 undefined。 */
export function findStartBlock(draft: GroupChatDraft, members: ReadonlyArray<GroupChatMemberOption>, inspection: GroupChatFolderInspection | null): string | undefined {
  if (!draft.text.trim()) return '请输入你的需求'
  if (chosenMembers(members, draft.providerIds).length === 0) return '请先选择 AI'
  const notices = describeFolder(draft, inspection)
  if (notices.some(({ kind }) => kind === 'too-large')) return '所选文件夹超出上限'
  if (notices.some((notice) => notice.kind === 'cloud' && !notice.accepted)) return '所选文件夹有文件尚未下载'
  return undefined
}

export function formatCount(value: number): string {
  return value.toLocaleString('en-US')
}

const omissionLabels: Readonly<Record<GroupChatOmission, string>> = { dependencies: '依赖包', 'version-control': '.git', links: '链接', unsupported: '无法读取的文件' }

export function describeOmitted(omitted: ReadonlyArray<GroupChatOmission>, secretFiles: ReadonlyArray<string>): string {
  const [secret] = secretFiles
  const names = [...omitted.map((omission) => omissionLabels[omission]), ...(secret === undefined ? [] : [secretFiles.length > 1 ? `${secret} 等 ${secretFiles.length} 个文件` : secret])]
  return names.length ? `未包含：${names.join('、')}` : ''
}

export interface FollowUpTargets {
  providerIds: ReadonlyArray<string>
  placeholder: string
}

/** 已采用一版、还在看它的时候只跟它说，不然发给选中的那几家。 */
export function resolveFollowUp(group: GroupChatView, chosenIds: ReadonlyArray<string>, focusedId: string | null): FollowUpTargets {
  const focused = group.members.find(({ providerId }) => providerId === focusedId)
  if (focused) return { providerIds: [focused.providerId], placeholder: `继续让 ${focused.displayName} 修改` }
  return { providerIds: chosenIds, placeholder: group.presentation === 'answers' ? '继续提问' : '补充修改要求' }
}

/** “使用此配色”往输入框里写的话。话还在，发送时就把那一版一起带上；客户删了就不带。 */
export function colorRequest(displayName: string): string {
  return `使用 ${displayName} 的配色`
}

/** 接在客户写了一半的话后面，已经写过的不再加一遍。 */
export function appendColorRequest(text: string, displayName: string): string {
  const request = colorRequest(displayName)
  const written = text.trimEnd()
  if (written.includes(request)) return text
  return written === '' ? request : `${written}${/[，。；、！？,.;!?]$/.test(written) ? '' : '，'}${request}`
}

export function referencesIn(text: string, group: GroupChatView, targetIds: ReadonlyArray<string>): ReadonlyArray<GroupChatVersionRef> {
  return group.members.flatMap(({ providerId, displayName, currentVersion }) => (
    currentVersion !== null && text.includes(colorRequest(displayName)) && targetIds.some((id) => id !== providerId) ? [{ providerId, version: currentVersion }] : []
  ))
}

export interface FailureView {
  title: string
  detail: string | undefined
  canRecharge?: true
  /** 做过事就接着做，什么都没做才从头再来：再来一次会再扣一次钱。 */
  actionLabel: '继续' | '重试' | '再次停止'
}

/** 没做完的那一家要写什么。正常的返回 undefined。 */
export function latestRoundOf(group: GroupChatView): GroupChatRoundView {
  return group.rounds[group.rounds.length - 1]
}

/** 有些成员后来没再被问到，它的最新回复也是历史。打开时没读到的，仍能按这一轮补读。 */
export function needsRoundRead(group: GroupChatView, member: GroupChatMemberView, round: number): boolean {
  if (member.round !== round) return true
  if (round >= group.rounds.length || member.answer !== null || member.stopUnconfirmed) return false
  // 停下前可能已经存过半段。还在写的、没有进展就停了的，不拿旧文件代替。
  return member.state === 'ready' || (member.hasProgress && !isBusy(member))
}

/** 卡片上那一版、那段回复是照哪句话做的。只问过一句的，页面上已经写着，不再写一遍。 */
export function requestOf(group: GroupChatView, member: GroupChatMemberView): string {
  const { rounds } = group
  if (rounds.length < 2) return ''
  if (member.currentVersion === null) return rounds[member.round - 1]?.text ?? ''
  const version = member.versions.find(({ number }) => number === member.currentVersion)
  // 第一版文件可能是聊了几轮才做的。旧记录没注明时，只有还停在第一轮才能确定。
  if (!version) return ''
  return version.request ?? (member.round === 1 ? rounds[0].text : '')
}

/** 跟首页对话的停止卡片同一句：什么都没回、请求却已经发出去的，点「重试」以前先说清。 */
function describeRetryCost({ mayHaveCharged, hasProgress, failure }: GroupChatMemberView): string | undefined {
  const reason = failure?.customerMessage
  if (!mayHaveCharged || hasProgress) return reason
  return reason ? `${reason.replace(/。$/, '')}，重试可能再次扣费` : '重试可能再次扣费'
}

export function describeUnfinished(member: GroupChatMemberView): FailureView | undefined {
  if (member.stopUnconfirmed) return { title: '未确认停止', detail: `${member.displayName} 可能仍在运行`, actionLabel: '再次停止' }
  const actionLabel = member.hasProgress ? '继续' : '重试'
  if (member.state === 'stopped') {
    // 旧记录没有停下时的步骤，只有本轮确实留下的文字能说明进度。
    const partial = member.round > 1 && member.currentVersion !== null && member.answer?.trim()
    const detail = describeRetryCost(member) ?? (partial ? '已收到部分回复，未生成新版本' : undefined)
    return { title: '已停止', detail, actionLabel }
  }
  if (member.state === 'interrupted') return { title: '已中断', detail: member.failure?.customerMessage, actionLabel: '继续' }
  if (member.state !== 'failed') return undefined
  if (member.failure?.code === 'INSUFFICIENT_BALANCE') {
    // 已经有本轮进度，就不能确认是钱包拦住了这次发送。以前的成品不算本轮进度。
    if (member.hasProgress) return { title: '回答已中断', detail: '已保留本轮进度', actionLabel }
    return { title: '余额不足', detail: undefined, actionLabel, canRecharge: true }
  }
  return { title: member.versions.length > 0 ? '修改失败' : '生成失败', detail: describeRetryCost(member), actionLabel }
}

function listNames(files: ReadonlyArray<string>): string {
  return `${files.slice(0, 2).join('、')}${files.length > 2 ? ` 等 ${files.length} 个文件` : ''}`
}

/** 写到一半没成、又没能全部恢复。恢复完之前不能写入；原来的文件夹找不到了，可以另存。 */
export function describeUnrestored({ unrestoredFiles: files, unrestoredReason, folder, undoPending }: Pick<GroupChatView, 'unrestoredFiles' | 'unrestoredReason' | 'folder' | 'undoPending'>): string {
  const names = listNames(files)
  const title = undoPending ? '撤销未完成' : '上次写入未完成'
  if (!folder.missing && undoPending && unrestoredReason === null) return `撤销未完成，${names} 需要重新确认撤销清单。备份已保留。`
  if (!folder.missing && (unrestoredReason ?? 'busy') === 'busy') return `${title}，${names}可能正在使用，请关闭后重试`
  const reason = folder.missing ? '找不到原文件夹。可以重新连接后重试，也可以采用版本保存到新文件夹' : describeHold(unrestoredReason ?? 'busy')
  return `${title}，${names}尚未改回写入前的内容。${reason}`
}

function describeHold(reason: NonNullable<GroupChatView['unrestoredReason']>): string {
  if (reason === 'missing') return '找不到原文件夹，请重新连接后重试'
  if (reason === 'unsure') return '无法确认是否为原来的文件夹，请确认后再改回'
  if (reason === 'changed') return '改回后，你修改过的文件会保留'
  return '文件可能正在使用，请关闭后重试'
}

/** 正在使用的关掉软件就能改回，文件夹找不到的看不到现在什么样，都不给「保留现状」。 */
export function canKeepAsIs(reason: GroupChatView['unrestoredReason']): boolean {
  return reason === 'unsure' || reason === 'changed'
}

/** 说清楚是改回去，不是接着写完。 */
export function restoreLabel(reason: GroupChatView['unrestoredReason']): string {
  return canKeepAsIs(reason) ? '改回写入前' : '重试'
}

export function describeEarlierFolder({ name, unrestoredFiles, reason }: NonNullable<GroupChatView['earlierFolder']>): string {
  if (reason === 'busy') return `“${name}”上次写入未完成，${listNames(unrestoredFiles)}可能正在使用，请关闭后重试`
  return `“${name}”上次写入未完成，${unrestoredFiles.length} 个文件尚未改回写入前的内容。${describeHold(reason)}`
}

export interface UnrestoredNotice {
  readonly noticeId: string | null
  readonly text: string
  readonly files: ReadonlyArray<string>
  readonly reason: GroupChatView['unrestoredReason']
  readonly earlierFolder: boolean
}

/** 客户点的是哪一条，原样带回去。 */
export function toUndoNotice({ noticeId, reason, earlierFolder }: UnrestoredNotice): UndoNotice | undefined {
  return noticeId !== null && reason !== null ? { noticeId, reason, earlierFolder } : undefined
}

/** 横条变了以后，头半秒点「改回写入前」不算：多半是连点「重试」的第二下。 */
export const noticeSettleMs = 500

export function isClickTooSoon(clickedAt: number, changedAt: number): boolean {
  return clickedAt - changedAt < noticeSettleMs
}

/** 现在用着的文件夹在前，另存以前的那个在后。 */
export function listUnrestored(group: GroupChatView): ReadonlyArray<UnrestoredNotice> {
  const { unrestoredFiles, unrestoredNoticeId, unrestoredReason, earlierFolder } = group
  return [
    ...(unrestoredFiles.length > 0 ? [{ noticeId: unrestoredNoticeId, text: describeUnrestored(group), files: unrestoredFiles, reason: unrestoredReason, earlierFolder: false }] : []),
    ...(earlierFolder ? [{ noticeId: earlierFolder.noticeId, text: describeEarlierFolder(earlierFolder), files: earlierFolder.unrestoredFiles, reason: earlierFolder.reason, earlierFolder: true }] : []),
  ]
}

export function describeAttachments(attachments: GroupChatView['attachments']): string | undefined {
  const [first] = attachments
  if (!first) return undefined
  if (attachments.length === 1) return first.name
  return attachments.every(({ kind }) => kind === 'image') ? `${attachments.length} 张图片` : `${attachments.length} 个附件`
}

export function currentVersionOf({ providerId, currentVersion }: GroupChatMemberView): GroupChatVersionRef | undefined {
  return currentVersion === null ? undefined : { providerId, version: currentVersion }
}

/** 正在做、没停稳的那一家不能采用，采用了可能还会变。 */
export function canAdopt(group: GroupChatView, member: GroupChatMemberView): boolean {
  return (group.unrestoredFiles.length === 0 || group.folder.missing) && currentVersionOf(member) !== undefined && !isBusy(member) && !member.stopUnconfirmed && (!isAdopted(group, member) || group.folder.missing)
}

export function adoptLabel(group: GroupChatView, member: GroupChatMemberView): string {
  // 采用过的那个文件夹找不到了，这一版还拿得出来。
  if (isAdopted(group, member)) return '保存到新文件夹'
  if (member.currentVersion !== null && describeUnfinished(member)) return `采用第 ${member.currentVersion} 版`
  return group.adoption?.providerId === member.providerId ? '采用新版本' : '采用此版本'
}

/** 确认写入时说的是哪一版。这一家只做过一版的不写第几版。 */
export function versionLabel(group: Pick<GroupChatView, 'members'> | undefined, { providerId, version }: GroupChatVersionRef): string {
  const versions = group?.members.find((member) => member.providerId === providerId)?.versions ?? []
  return versions.length > 1 ? `第 ${version} 版` : '版本'
}

export function isAdopted({ adoption }: GroupChatView, { providerId, currentVersion }: GroupChatMemberView): boolean {
  return adoption?.providerId === providerId && adoption.version === currentVersion
}
