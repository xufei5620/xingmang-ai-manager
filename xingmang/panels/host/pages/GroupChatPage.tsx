import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { GroupChatDomainService } from '../../../core/group-chat-contract'
import { GroupChatPage as GroupChatView } from '../../pages/group-chat/GroupChatPage'
import { PageStatus } from '../../pages/shared/PageStatus'
import { isPageOpen } from '../../app/features'
import type { ToastMessage } from '../../ui/Toast'
import type { UiDomainApi } from '../bridge'
import { createEmptyDraft, createGroupChatKeeper, createGroupChatStore, emptyFollowUp, type GroupChatStore } from '../group-chat/group-chat-store'
import { groupRequest } from '../page-request'
import { defineHostPage, type HostPageProps } from './define'

declare module '../bridge' {
  interface UiDomainApis { readonly groupChat: UiDomainApi<GroupChatDomainService> }
}

// 同一次登录切页或续期，草稿和正在发送的那一份还在；退出再登录不接上一次的回话。
const keepers = new WeakMap<object, ReturnType<typeof createGroupChatKeeper>>()

function LiveGroupChat({ store, openFeatures, showToast, navigate }: Pick<HostPageProps, 'openFeatures' | 'showToast' | 'navigate'> & { store: GroupChatStore }) {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState)
  const { dialog, followUps } = state
  const home = isPageOpen('apps', openFeatures) ? { id: 'apps', label: '应用中心' } as const : { id: 'home', label: '首页' } as const

  // 从消息里点进来的，直接打开那一个群聊；这一页本来就开着时也要换过去。
  useEffect(() => {
    if (state.phase !== 'ready') return undefined
    function openRequested(): void {
      const groupId = groupRequest.take()
      if (groupId !== null && store.getState().groups.some((group) => group.groupId === groupId)) store.openGroup(groupId)
    }
    openRequested()
    return groupRequest.watch(openRequested)
  }, [store, state.phase])

  async function copy(text: string, done = '已复制') {
    try {
      await navigator.clipboard.writeText(text)
      showToast({ text: done })
    } catch {
      showToast({ text: '复制失败，请重试' })
    }
  }

  if (state.phase !== 'ready') return <PageStatus loading="正在读取群聊" failure={state.phase === 'failed' ? state.failure : undefined} onRetry={() => void store.load()} />

  return (
    <GroupChatView
      openFeatures={openFeatures}
      back={{ label: home.label, onBack: () => navigate(home.id) }}
      members={state.members}
      groups={state.groups}
      unreadable={state.unreadable}
      projects={state.projects}
      currentGroupId={state.currentGroupId}
      draft={state.draft ?? createEmptyDraft(state.members)}
      followUpDraftOf={(groupId) => followUps[groupId] ?? emptyFollowUp}
      inspection={state.inspection}
      busy={state.busy}
      starting={state.starting}
      voice={{ status: 'ready' }}
      dialog={dialog}
      pictureOf={store.pictureOf}
      filesOf={store.filesOf}
      answersOf={store.answersOf}
      onNew={store.openNew}
      onOpenGroup={store.openGroup}
      onDraftChange={store.changeDraft}
      onBrowseFolder={() => void store.browseFolder()}
      onUpload={(groupId) => void store.addImages(groupId)}
      onPasteFiles={(groupId) => void store.addImages(groupId, 'paste')}
      onStart={() => void store.start()}
      onCancelStart={(groupId) => void store.cancelStart(groupId)}
      onFollowUpDraftChange={store.changeFollowUp}
      onFollowUp={(groupId, input) => void store.followUp(groupId, input)}
      onResume={(groupId, providerId) => void store.resume(groupId, providerId)}
      onRecharge={openFeatures.has('recharge') ? () => navigate('recharge') : undefined}
      onStop={(groupId, providerId) => void store.stop(groupId, providerId)}
      onRespond={(groupId, providerId, response) => void store.respond(groupId, providerId, response)}
      onSelectVersion={(groupId, version) => void store.selectVersion(groupId, version)}
      onPreviewAdoption={(groupId, version, destination) => void store.previewAdoption(groupId, version, destination)}
      onDropAdoptionPreview={store.dropAdoptionPreview}
      onBrowseDestination={(groupId, version) => void store.browseDestination(groupId, version)}
      onAdopt={(input) => void store.adopt(input)}
      onUndo={(groupId, notice) => void store.undo(groupId, notice)}
      onConfirmUndo={(previewId) => void store.confirmUndo(previewId)}
      onKeepAsIs={(groupId, noticeId) => void store.keepAsIs(groupId, noticeId)}
      onRequestDelete={(groupId) => void store.requestDelete(groupId)}
      onDelete={(groupId) => void store.deleteGroup(groupId)}
      onDialogClose={store.closeDialog}
      onOpenFolder={(groupId) => void store.show(groupId)}
      onOpenProjectFile={(relativePath) => dialog?.kind === 'undo' && void store.showKept(dialog.groupId, relativePath)}
      onOpenVersionFile={(groupId, version, relativePath) => void store.show(groupId, relativePath, version)}
      onCopy={(text) => void copy(text)}
      // 跟对话页一样，AI 写的网址不替客户打开。
      onOpenLink={(url) => void copy(url, '链接已复制，请在浏览器中打开')}
      // 语音没开放，页面上没有麦克风按钮。
      onVoice={() => undefined}
    />
  )
}

function GroupChatHostPage({ domains, accountScope, openFeatures, showToast, navigate }: HostPageProps<'groupChat'>) {
  const [active, setActive] = useState<{ scope: object; domain: typeof domains.groupChat; store: GroupChatStore } | null>(null)
  const notify = useRef<(message: ToastMessage) => void>(showToast)
  useEffect(() => {
    notify.current = showToast
  }, [showToast])
  useEffect(() => {
    const keeper = keepers.get(accountScope) ?? createGroupChatKeeper()
    keepers.set(accountScope, keeper)
    const created = createGroupChatStore({ domain: domains.groupChat, keeper, notify: (message) => notify.current(message) })
    setActive({ scope: accountScope, domain: domains.groupChat, store: created })
    void created.load()
    return () => created.dispose()
  }, [domains.groupChat, accountScope])
  if (active?.scope !== accountScope || active.domain !== domains.groupChat) return <PageStatus loading="正在读取群聊" onRetry={() => undefined} />
  return <LiveGroupChat store={active.store} openFeatures={openFeatures} showToast={showToast} navigate={navigate} />
}

export const groupChatPage = defineHostPage({
  id: 'group-chat',
  requires: ['groupChat'],
  entry: { label: 'AI 群聊', icon: 'messages-square' },
  insideApp: true,
  Page: GroupChatHostPage,
})
