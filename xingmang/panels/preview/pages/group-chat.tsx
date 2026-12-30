import { useState } from 'react'
import type { GroupChatUndoPreview, GroupChatView } from '../../../core/group-chat-contract'
import { mockGroupChatAdoptionPreview } from '../../../core/mocks/group-chat-mock'
import { emptyFollowUpDraft, emptyGroupChatDraft, groupChatFixtures, groupChatInspections, groupChatMembers, groupChatProjects, samplePicture, sampleRoundTexts, sampleVersionFiles, type GroupChatFixture } from '../../fixtures/group-chat'
import { composerProviders, composerSelections } from '../../fixtures/home'
import { GroupChatPage } from '../../pages/group-chat/GroupChatPage'
import { describeUnfinished } from '../../pages/group-chat/group-chat-state'
import type { GroupChatDraft, GroupChatFollowUpDraft } from '../../pages/group-chat/types'
import { settleSelection } from '../../pages/home/composer-state'
import type { ComposerSelection } from '../../pages/home/types'
import { definePreviewPage, type PreviewContext } from '../preview-page'

const codex = composerProviders.find(({ id }) => id === 'codex')
const codexSelection = composerSelections.codex

export const sampleUndoFiles: Pick<GroupChatUndoPreview, 'restore' | 'remove' | 'kept' | 'blocked'> = {
  restore: ['index.html'],
  remove: ['订花.html'],
  kept: ['门头.jpg'],
  blocked: ['价目表.xlsx'],
}

function GroupChatPreview({ fixture, context }: { fixture: GroupChatFixture; context: PreviewContext }) {
  const [state, setState] = useState(fixture)
  const [selection, setSelection] = useState<ComposerSelection>({ ...codexSelection, usedPercent: 9 })
  const [followUps, setFollowUps] = useState<Readonly<Record<string, GroupChatFollowUpDraft>>>({})
  const [remaining, setRemaining] = useState<ReadonlyMap<string, readonly string[]>>(new Map())
  const followUpDraftOf = (groupId: string) => followUps[groupId] ?? emptyFollowUpDraft
  const { groups, currentGroupId, draft, dialog } = state
  const change = (next: Partial<GroupChatFixture>) => setState((current) => ({ ...current, ...next }))
  const updateGroup = (groupId: string, update: (group: GroupChatView) => GroupChatView) => setState((current) => ({ ...current, groups: current.groups.map((group) => group.groupId === groupId ? update(group) : group) }))
  function changeDraft(next: Partial<GroupChatDraft>) {
    const folder = next.folder ?? draft.folder
    change({ draft: { ...draft, ...next }, inspection: folder.kind === 'project' ? groupChatInspections[folder.folderId] ?? null : null })
  }
  function previewUndo(groupId: string) {
    const group = groups.find((item) => item.groupId === groupId)
    if (!group) return
    // 示例里第二次已关闭价目表，只剩它要改回去。
    const retry = remaining.get(groupId)
    const files = retry ? { restore: retry, remove: [], kept: [], blocked: [] } : sampleUndoFiles
    const preview = { groupId, previewId: crypto.randomUUID(), folderName: group.folder.name ?? group.title, ...files }
    change({ dialog: { kind: 'confirm-undo', title: group.title, preview } })
  }
  return (
    <GroupChatPage
      openFeatures={context.openFeatures}
      back={context.back}
      members={groupChatMembers}
      groups={groups}
      projects={groupChatProjects}
      currentGroupId={currentGroupId}
      draft={draft}
      inspection={state.inspection}
      voice={{ status: 'ready' }}
      dialog={dialog}
      tuning={codex && { provider: codex, selection, onChange: (next) => setSelection((current) => ({ ...current, ...settleSelection(codex, { ...current, ...next }) })) }}
      pictureOf={(_groupId, { providerId }, device) => samplePicture(providerId, device)}
      filesOf={() => sampleVersionFiles}
      answersOf={(_groupId, round) => sampleRoundTexts[round]}
      onNew={() => change({ currentGroupId: null, draft: emptyGroupChatDraft, inspection: null })}
      onOpenGroup={(groupId) => change({ currentGroupId: groupId })}
      onDraftChange={changeDraft}
      onBrowseFolder={() => changeDraft({ folder: { kind: 'project', folderId: 'workshop-photos' } })}
      onUpload={context.notYet}
      onPasteFiles={context.notYet}
      onDropFiles={context.notYet}
      onStart={() => setState(groupChatFixtures.running)}
      onCancelStart={() => setState({ ...groupChatFixtures.drafting, draft })}
      followUpDraftOf={followUpDraftOf}
      onFollowUpDraftChange={(groupId, next) => setFollowUps((current) => ({ ...current, [groupId]: { ...current[groupId] ?? emptyFollowUpDraft, ...next } }))}
      onFollowUp={context.notYet}
      onResume={context.notYet}
      onStop={(groupId, providerId) => updateGroup(groupId, (group) => ({ ...group, members: group.members.map((member) => member.state === 'running' && (providerId === undefined || member.providerId === providerId) ? { ...member, state: 'stopped', activity: null } : member) }))}
      onRespond={context.notYet}
      onSelectVersion={(groupId, { providerId, version }) => {
        const replacePreviewId = crypto.randomUUID()
        updateGroup(groupId, (group) => ({
          ...group,
          members: group.members.map((member) => {
            if (member.providerId !== providerId) return member
            const preview = describeUnfinished(member) && member.hasProgress
              ? { unfinishedFromVersion: member.unfinishedFromVersion ?? member.currentVersion ?? undefined, replacePreviewId }
              : {}
            return { ...member, ...preview, currentVersion: version }
          }),
        }))
      }}
      onPreviewAdoption={(groupId, { providerId, version }) => change({ dialog: { kind: 'adopt', preview: { ...mockGroupChatAdoptionPreview, groupId, providerId, version } } })}
      onBrowseDestination={context.notYet}
      onAdopt={() => {
        if (dialog?.kind !== 'adopt') return
        const { groupId, providerId, version } = dialog.preview
        updateGroup(groupId, (group) => ({ ...group, adoption: { providerId, version } }))
        change({ dialog: null })
        context.notify({ text: `已将 ${groupChatMembers.find((member) => member.providerId === providerId)?.displayName} 的版本保存到“${dialog.preview.folderName}”`, actionLabel: '撤销', onAction: () => previewUndo(groupId) })
      }}
      onUndo={(groupId, notice) => {
        if (!notice) return previewUndo(groupId)
        updateGroup(groupId, (group) => notice.reason === 'busy' ? { ...group, unrestoredReason: 'changed' } : notice.earlierFolder ? { ...group, earlierFolder: null } : { ...group, unrestoredFiles: [], unrestoredReason: null })
        change({ dialog: null })
      }}
      onConfirmUndo={(previewId) => {
        if (dialog?.kind !== 'confirm-undo' || dialog.preview.previewId !== previewId) return
        const { groupId, restore, remove, kept, blocked } = dialog.preview
        const next = new Map(remaining)
        if (blocked.length > 0) next.set(groupId, blocked)
        else {
          next.delete(groupId)
          updateGroup(groupId, (group) => ({ ...group, adoption: null }))
        }
        setRemaining(next)
        change({ dialog: kept.length + blocked.length > 0 ? { kind: 'undo', groupId, restored: restore.length + remove.length, kept, blocked } : null })
      }}
      onKeepAsIs={(groupId) => updateGroup(groupId, (group) => ({ ...group, earlierFolder: null }))}
      onRequestDelete={(groupId) => {
        const group = groups.find((item) => item.groupId === groupId)
        if (group) change({ dialog: { kind: 'delete', title: group.title, preview: { groupId, totalBytes: 640 * 1024 ** 2, unrestoredFiles: group.earlierFolder?.unrestoredFiles ?? [], unusedVersions: group.members.filter(({ versions, providerId }) => versions.length > 0 && providerId !== group.adoption?.providerId).map(({ providerId }) => ({ providerId, version: 1 })) } } })
      }}
      onDelete={(groupId) => change({ groups: groups.filter((group) => group.groupId !== groupId), currentGroupId: currentGroupId === groupId ? null : currentGroupId, dialog: null })}
      onDialogClose={() => change({ dialog: null })}
      onOpenFolder={context.notYet}
      onOpenProjectFile={context.notYet}
      onOpenVersionFile={context.notYet}
      onOpenLink={context.notYet}
      onCopy={() => context.notify({ text: '已复制' })}
      onVoice={context.notYet}
    />
  )
}

export default definePreviewPage<GroupChatFixture>({
  id: 'group-chat',
  place: 'main',
  data: groupChatFixtures.drafting,
  scenarios: {
    应用3_AI群聊_1新建: { data: groupChatFixtures.drafting },
    应用3_AI群聊_2文件夹过大: { data: groupChatFixtures.tooLarge },
    应用3_AI群聊_2含密钥文件: { data: groupChatFixtures.secrets },
    应用3_AI群聊_3准备文件: { data: groupChatFixtures.preparing },
    应用3_AI群聊_4进行中: { data: groupChatFixtures.running },
    应用3_AI群聊_5已完成: { data: groupChatFixtures.done },
    应用3_AI群聊_6已采用: { data: groupChatFixtures.adopted },
    应用3_AI群聊_7文件冲突: { data: groupChatFixtures.conflicts },
    应用3_AI群聊_8撤销结果: { data: groupChatFixtures.undone },
    应用3_AI群聊_9生成失败: { data: groupChatFixtures.failed },
    应用3_AI群聊_仅提问: { data: groupChatFixtures.answers },
    应用3_AI群聊_选择文件夹: { data: groupChatFixtures.drafting, open: '新建文件夹' },
    应用3_AI群聊_展开对话: { data: groupChatFixtures.done, open: ['展开 花店官网', '展开 每日销售报表'] },
    应用3_AI群聊_全屏查看: { data: groupChatFixtures.done, open: '全屏预览 Claude Code' },
    应用3_AI群聊_深色: { theme: 'dark', data: groupChatFixtures.runningLater, open: '展开 花店官网' },
  },
  draw: (fixture, context) => <GroupChatPreview fixture={fixture} context={context} />,
})
