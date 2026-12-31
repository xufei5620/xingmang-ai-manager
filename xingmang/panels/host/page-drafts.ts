import { describePage } from '../app/page-trail'
import { teamworkCard } from '../pages/app-center/app-presentation'
import { hasTaskDraft, taskDraftOf } from '../pages/code/task-draft'
import type { GroupChatFollowUpDraft } from '../pages/group-chat/types'
import { hasQuestionDraft, subscribeQuestionDrafts } from '../pages/shared/question-drafts'
import { createGroupChatKeeper, type GroupChatKeeper } from './group-chat/group-chat-store'
import { hasCanvasDraft } from './pages/canvas/kept-canvas'
import { createMailPageMemory, type MailPageMemory } from './pages/mail-controller'
import { hasTeamworkDraft, teamworkDraftsOf } from './pages/teamwork/drafts'
import { createTeamworkStartDraftKeeper, type TeamworkStartDraftKeeper } from './pages/teamwork/start-draft'
import { unsavedWorkOf } from './unsaved-work'

// 和页面用同一份，切走、续期都还在。退出或换人以后，同一个账号再登录也会拿到新的 scope。
const mail = new WeakMap<object, MailPageMemory>()
const groups = new WeakMap<object, GroupChatKeeper>()
const teamworks = new WeakMap<object, TeamworkStartDraftKeeper>()
const pending = new WeakMap<object, Set<symbol>>()
const listeners = new WeakMap<object, Set<() => void>>()

function changed(scope: object): void {
  for (const listener of listeners.get(scope) ?? []) listener()
}

export function mailMemoryOf(accountScope: object): MailPageMemory {
  const memory = mail.get(accountScope) ?? createMailPageMemory()
  mail.set(accountScope, memory)
  return memory
}

export function groupChatKeeperOf(accountScope: object): GroupChatKeeper {
  const keeper = groups.get(accountScope) ?? createGroupChatKeeper(() => changed(accountScope))
  groups.set(accountScope, keeper)
  return keeper
}

export function teamworkStartDraftOf(accountScope: object): TeamworkStartDraftKeeper {
  const keeper = teamworks.get(accountScope) ?? createTeamworkStartDraftKeeper(() => changed(accountScope))
  teamworks.set(accountScope, keeper)
  return keeper
}

/** 待发送消息的修改和补充要求可能同时写着。只记有改动，字仍在原处。 */
export function trackPendingDraft(accountScope: object): () => void {
  const active = pending.get(accountScope) ?? new Set<symbol>()
  pending.set(accountScope, active)
  const entry = Symbol()
  active.add(entry)
  if (active.size === 1) changed(accountScope)
  return () => {
    if (active.delete(entry) && !active.size) changed(accountScope)
  }
}

function hasGroupMessage(draft: Pick<GroupChatFollowUpDraft, 'text' | 'attachments'> | null): boolean {
  return !!draft && (draft.text.trim() !== '' || draft.attachments.length > 0)
}

/** 新开的那份和追问都是每改一次就存盘，只剩没存成的要提醒。 */
function hasGroupDraft({ work, followUp, startDraft }: GroupChatKeeper): boolean {
  return (startDraft.notSaved && hasGroupMessage(work.draft)) || Object.entries(work.followUps).some(([groupId, draft]) => followUp.notSaved.has(groupId) && hasGroupMessage(draft))
}

/**
 * 窗口看是否还有草稿，准备离开账号时才显示这些名称。正文、文件名和邮件信息都不进确认框。
 * `askedOnPage`：离开这一页的那一问已经答过了，正开着的邮件草稿不再问第二遍。
 */
export function pageDraftLabels(accountScope: object, askedOnPage = false): string[] {
  const labels: string[] = []
  if (mail.get(accountScope)?.replyWork.hasDraft() && !(askedOnPage && unsavedWorkOf(accountScope).mailDraft)) labels.push(describePage('mail'))
  if (unsavedWorkOf(accountScope).automationDraft) labels.push(describePage('automations'))
  const group = groups.get(accountScope)
  if (group && hasGroupDraft(group)) labels.push(describePage('group-chat'))
  if (teamworks.get(accountScope)?.atRisk()) labels.push(teamworkCard.name)
  if (hasTaskDraft(accountScope)) labels.push(describePage('coding'))
  if (pending.get(accountScope)?.size) labels.push('待发送消息')
  if (hasQuestionDraft(accountScope)) labels.push('问题卡')
  return labels
}

export function hasPageDraft(accountScope: object): boolean {
  return pageDraftLabels(accountScope).length > 0
}

/** 草稿跟着这一次登录走。离开页面后才收到的保存结果也要算，不能只盯着当前输入框。 */
export function watchPageDrafts(scope: object, report: (busy: boolean) => void): () => void {
  const work = unsavedWorkOf(scope)
  let previous: boolean | undefined
  function check() {
    const group = groups.get(scope)
    const busy = Boolean(work.count() || work.mailDraft || work.settingsDraft || work.supportDraft
      || group?.startDraft.saving || group?.followUp.saving.size || teamworks.get(scope)?.saving()
      || hasPageDraft(scope) || hasTeamworkDraft(scope) || hasCanvasDraft(scope))
    if (busy === previous) return
    previous = busy
    report(busy)
  }
  const active = listeners.get(scope) ?? new Set<() => void>()
  listeners.set(scope, active)
  active.add(check)
  const stop = [
    work.subscribe(check),
    taskDraftOf(scope).subscribe(check),
    mailMemoryOf(scope).replyWork.subscribe(check),
    teamworkDraftsOf(scope).subscribe(check),
    subscribeQuestionDrafts(scope, check),
  ]
  check()
  return () => {
    active.delete(check)
    for (const unsubscribe of stop) unsubscribe()
  }
}
