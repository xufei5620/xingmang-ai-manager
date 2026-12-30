import { describe, expect, it } from 'vitest'
import { createMockGroupChatMember, createMockGroupChatView, mockGroupChatInspection } from '../../../core/mocks/group-chat-mock'
import { emptyGroupChatDraft, groupChatMembers, groupChatProjects, groupChatUndrawnFixtures } from '../../fixtures/group-chat'
import { appendColorRequest, arrangeGroups, canAdopt, colorRequest, describeBilling, describeFolder, describeUnfinished, describeUnrestored, findStartBlock, isClickTooSoon, pickPrompt, referencesIn, resolveFollowUp, restoreLabel } from './group-chat-state'

const draft = { ...emptyGroupChatDraft, text: '做一张海报' }
const folderDraft = { ...draft, folder: { kind: 'project', folderId: mockGroupChatInspection.folderId } as const }

describe('group chat state', () => {
  it('explains why a new group cannot be sent yet', () => {
    expect(findStartBlock({ ...draft, text: '  ' }, groupChatMembers, null)).toBe('请输入你的需求')
    expect(findStartBlock({ ...draft, providerIds: ['antigravity'] }, groupChatMembers, null)).toBe('请先选择 AI')
    expect(findStartBlock(folderDraft, groupChatMembers, { ...mockGroupChatInspection, tooLarge: true })).toBe('所选文件夹超出上限')
    expect(findStartBlock(folderDraft, groupChatMembers, { ...mockGroupChatInspection, cloudOnlyFiles: 3, cloudOnlyBytes: 9 })).toBe('所选文件夹有文件尚未下载')
    expect(findStartBlock(draft, groupChatMembers, null)).toBeUndefined()
  })

  it('leaves files that look like secrets out until the customer says otherwise', () => {
    const inspection = { ...mockGroupChatInspection, secretFiles: ['.env'] }
    expect(describeFolder(folderDraft, inspection)).toEqual([{ kind: 'secrets', accepted: false, text: '.env 可能包含密钥，默认不提供给 AI' }])
    expect(describeFolder({ ...folderDraft, folder: { kind: 'project', folderId: 'another' } }, inspection)).toEqual([])
  })

  it('says where each member is billed without estimating an amount', () => {
    const [first, second] = groupChatMembers
    if (!first || !second) throw new Error('fixture')
    expect(describeBilling([first])).toBe('API')
    expect(describeBilling([first, second])).toBe('2 个 AI 分别计费')
    expect(describeBilling([first, { ...second, billingSource: 'customer-own-credential' }])).toBe(`2 个 AI 分别计费，${first.displayName}：API，${second.displayName}：自有 API Key`)
  })

  it('offers continue once work was done, retry when nothing was, and stop again when unsure', () => {
    const failed = createMockGroupChatMember('codex', { state: 'failed', versions: [], currentVersion: null })
    expect(describeUnfinished({ ...failed, hasProgress: true })?.actionLabel).toBe('继续')
    expect(describeUnfinished({ ...failed, hasProgress: false })?.actionLabel).toBe('重试')
    expect(describeUnfinished({ ...failed, state: 'stopped', stopUnconfirmed: true })?.actionLabel).toBe('再次停止')
    expect(describeUnfinished(createMockGroupChatMember('codex'))).toBeUndefined()
  })

  it('says what a retry may cost only when nothing came back from a request that went out', () => {
    const failure = { code: 'PROVIDER_ERROR', customerMessage: '网络已断开。', retryable: true }
    const failed = createMockGroupChatMember('codex', { state: 'failed', versions: [], currentVersion: null, hasProgress: false, failure })
    expect(describeUnfinished({ ...failed, mayHaveCharged: true })).toMatchObject({ detail: '网络已断开，重试可能再次扣费', actionLabel: '重试' })
    expect(describeUnfinished({ ...failed, state: 'stopped', failure: null, mayHaveCharged: true })).toMatchObject({ title: '已停止', detail: '重试可能再次扣费' })
    expect(describeUnfinished(failed)?.detail).toBe('网络已断开。')
    expect(describeUnfinished({ ...failed, hasProgress: true, mayHaveCharged: true })?.detail).toBe('网络已断开。')
  })

  it('explains an automatic stop without adding a reason to a manual stop', () => {
    const stopped = createMockGroupChatMember('claude', { state: 'stopped', hasProgress: true, failure: null })
    const failure = { code: 'REQUEST_EXPIRED', customerMessage: '未能确认工具收到拒绝答复，本次任务未完成', retryable: false }
    expect(describeUnfinished({ ...stopped, failure })).toEqual({ title: '已停止', detail: failure.customerMessage, actionLabel: '继续' })
    expect(describeUnfinished(stopped)?.detail).toBeUndefined()
  })

  it('allows adopting only a settled version that is not in the project yet', () => {
    const member = createMockGroupChatMember('codex')
    const group = createMockGroupChatView()
    expect(canAdopt(group, member)).toBe(true)
    expect(canAdopt(group, { ...member, state: 'running' })).toBe(false)
    expect(canAdopt(group, { ...member, stopUnconfirmed: true })).toBe(false)
    expect(canAdopt({ ...group, adoption: { providerId: 'codex', version: 1 } }, member)).toBe(false)
    expect(canAdopt({ ...group, unrestoredFiles: ['index.html'] }, member)).toBe(false)
    // 原来的文件夹找不到了，等不到它恢复，要能另存出来。
    expect(canAdopt({ ...group, unrestoredFiles: ['index.html'], folder: { ...group.folder, missing: true } }, member)).toBe(true)
  })

  it('names the files a broken write left behind', () => {
    const { folder } = createMockGroupChatView()
    expect(describeUnrestored({ unrestoredFiles: ['a.html'], unrestoredReason: 'busy', folder })).toContain('可能正在使用')
    expect(describeUnrestored({ unrestoredFiles: ['a.html'], unrestoredReason: 'unsure', folder })).toContain('无法确认是否为原来的文件夹')
    expect(describeUnrestored({ unrestoredFiles: ['a.html'], unrestoredReason: 'changed', folder })).not.toContain('正在使用')
    expect([restoreLabel('busy'), restoreLabel('unsure'), restoreLabel('changed')]).toEqual(['重试', '改回写入前', '改回写入前'])
    expect(describeUnrestored({ unrestoredFiles: ['a.html', 'b.css', 'c.js'], unrestoredReason: 'busy', folder })).toContain('a.html、b.css 等 3 个文件可能正在使用，请关闭后重试')
    expect(describeUnrestored({ unrestoredFiles: ['a.html'], unrestoredReason: 'missing', folder: { ...folder, missing: true } })).toContain('保存到新文件夹')
  })

  it('ignores going back only right after the notice changed', () => {
    expect([0, 120, 250, 499].map((gap) => isClickTooSoon(1000 + gap, 1000))).toEqual([true, true, true, true])
    expect([isClickTooSoon(1500, 1000), isClickTooSoon(0, -Infinity)]).toEqual([false, false])
  })

  it('shows one request at a time, oldest first, unless a member is picked', () => {
    const { groups: [group] } = groupChatUndrawnFixtures.awaiting
    if (!group) throw new Error('fixture')
    expect(pickPrompt(group, null)).toMatchObject({ member: { providerId: 'dsh' }, position: 1, total: 2 })
    expect(pickPrompt(group, 'codex')).toMatchObject({ member: { providerId: 'codex' }, position: 2, total: 2 })
    expect(pickPrompt(group, 'claude')?.member.providerId).toBe('dsh')
  })

  it('adds the sentence about a version after what the customer already wrote', () => {
    const request = colorRequest('DeepSeek')
    expect(appendColorRequest('', 'DeepSeek')).toBe(request)
    expect(appendColorRequest('标题放大', 'DeepSeek')).toBe(`标题放大，${request}`)
    expect(appendColorRequest('标题放大。', 'DeepSeek')).toBe(`标题放大。${request}`)
    expect(appendColorRequest(`${request}，再放大`, 'DeepSeek')).toBe(`${request}，再放大`)
  })

  it('passes a version along only while the sentence about it is still there', () => {
    const group = createMockGroupChatView()
    const text = colorRequest('DeepSeek')
    expect(referencesIn(text, group, ['codex'])).toEqual([{ providerId: 'dsh', version: 1 }])
    expect(referencesIn('改成蓝色', group, ['codex'])).toEqual([])
    expect(referencesIn(text, group, ['dsh'])).toEqual([])
  })

  it('talks only to the adopted member while it is shown large', () => {
    const group = createMockGroupChatView()
    expect(resolveFollowUp(group, ['dsh', 'codex'], 'codex').providerIds).toEqual(['codex'])
    expect(resolveFollowUp(group, ['dsh', 'codex'], null).providerIds).toEqual(['dsh', 'codex'])
  })

  it('files groups under their project, unknown folders first and folderless ones apart', () => {
    const inProject = createMockGroupChatView({ groupId: 'one' })
    const fresh = createMockGroupChatView({ groupId: 'two', title: '新群聊', folder: { kind: 'new', folderId: null, name: null, missing: false } })
    const loose = createMockGroupChatView({ groupId: 'three', folder: { kind: 'none', folderId: null, name: null, missing: false } })
    const { folders, others } = arrangeGroups([inProject, fresh, loose], groupChatProjects)
    expect(folders.map(({ name, groups }) => [name, groups.length])).toEqual([['新群聊', 1], ['花店', 1]])
    expect(others).toEqual([loose])
  })
})
