import { useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import type { GroupChatMemberOption, GroupChatView } from '../../../core/group-chat-contract'
import type { OpenFeatures } from '../../app/features'
import { classNames } from '../../ui/class-names'
import { ContextRing } from '../../ui/ContextRing'
import { IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { useFileDrop, type DroppedFiles } from '../../ui/use-file-drop'
import { SendOrStopButton } from '../conversation/SendOrStopButton'
import { pasteFiles } from '../home/Composer'
import { ContextMenu, EffortMenu, ModelMenu, PermissionMenu } from '../home/ComposerMenus'
import { resolveComposer } from '../home/composer-state'
import { AttachmentChips } from './AttachmentChips'
import { chosenMembers, describeBilling, isBusy, isGroupBusy, referencesIn, resolveFollowUp } from './group-chat-state'
import { MemberPicker } from './MemberPicker'
import type { GroupChatFollowUp, GroupChatFollowUpDraft, GroupChatTuning } from './types'

interface FollowUpComposerProps {
  openFeatures: OpenFeatures
  group: GroupChatView
  members: ReadonlyArray<GroupChatMemberOption>
  chosenIds: ReadonlyArray<string>
  onChosenChange(providerIds: ReadonlyArray<string>): void
  /** 已采用、正放大看的那一家。 */
  focusedId: string | null
  draft: GroupChatFollowUpDraft
  onDraftChange(change: Partial<GroupChatFollowUpDraft>): void
  inputRef: RefObject<HTMLTextAreaElement | null>
  tuning?: GroupChatTuning
  busy?: boolean
  onSend(input: GroupChatFollowUp): void
  onStopAll(): void
  onUpload(): void
  onPasteFiles(): void
  /** 从文件夹、桌面拖进来的，落在页面哪儿都算。 */
  onDropFiles(dropped: DroppedFiles): void
  onVoice(): void
}

type TuningMenu = 'permission' | 'model' | 'effort' | 'context'
const menuWidths: Readonly<Record<TuningMenu, number>> = { permission: 396, model: 372, effort: 350, context: 316 }
const menuLabels: Readonly<Record<TuningMenu, string>> = { permission: '权限', model: '模型', effort: '思考强度', context: '上下文窗口' }

function TuningBar({ provider, selection, onChange }: GroupChatTuning) {
  const [menu, setMenu] = useState<TuningMenu | null>(null)
  const anchor = useRef<HTMLButtonElement>(null)
  const { model, efforts, effort, permission } = resolveComposer(provider, selection)
  const trigger = (name: TuningMenu) => ({ type: 'button' as const, title: menuLabels[name], 'aria-haspopup': 'menu' as const, 'aria-expanded': menu === name, ref: menu === name ? anchor : undefined, onClick: () => setMenu(name) })
  const choose = (change: Parameters<typeof onChange>[0]) => {
    onChange(change)
    setMenu(null)
  }
  return (
    <>
      {provider.permissions.length > 0 && <button {...trigger('permission')} className={classNames('composer-permission', (!permission || permission.risky) && 'risky')}><Icon name={permission?.icon ?? 'hand'} size={17} />{permission?.name ?? '选择权限'}<Icon name="chevron-down" size={14} /></button>}
      <span className="xm-spacer" />
      <span className="group-chat-tuning">
        {provider.models.length > 0 && <button {...trigger('model')}>{model?.name ?? '选择模型'}<Icon name="chevron-down" size={14} /></button>}
        {efforts.length > 0 && <button {...trigger('effort')}>{effort?.name ?? '思考强度'}<Icon name="chevron-down" size={14} /></button>}
        {model && <button {...trigger('context')} aria-label="上下文窗口"><ContextRing usedPercent={selection.usedPercent} /></button>}
      </span>
      {menu && (
        <Popover key={menu} compact anchor={anchor} width={menuWidths[menu]} label={menuLabels[menu]} onClose={() => setMenu(null)}>
          <PopoverCard>
            {menu === 'permission' && <PermissionMenu provider={provider} selection={selection} onChange={choose} />}
            {menu === 'model' && <ModelMenu provider={provider} selection={selection} onChange={choose} />}
            {menu === 'effort' && <EffortMenu provider={provider} selection={selection} onChange={onChange} />}
            {menu === 'context' && <ContextMenu contextThousands={model?.contextThousands} usedPercent={null} onCompact={() => setMenu(null)} />}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

export function FollowUpComposer({ openFeatures, group, members, chosenIds, onChosenChange, focusedId, draft, onDraftChange, inputRef, tuning, busy, onSend, onStopAll, onUpload, onPasteFiles, onDropFiles, onVoice }: FollowUpComposerProps) {
  const box = useRef<HTMLDivElement>(null)
  const dropping = useFileDrop(box, onDropFiles)
  const { text, attachments } = draft
  const target = resolveFollowUp(group, chosenIds, focusedId)
  const running = isGroupBusy(group)
  // 没停稳的可能还在改文件，这时不能再给它派活。
  const targets = chosenMembers(members, target.providerIds).filter(({ providerId }) => !group.members.some((member) => member.providerId === providerId && (isBusy(member) || member.stopUnconfirmed)))
  const chosen = chosenMembers(members, target.providerIds)
  // 只算这一次真会问的几家。都在做的时候还发不出去，先按选中的写。
  const billing = targets.length === 0 && chosen.length > 0 && !running ? '所选 AI 尚未停止' : describeBilling(running ? chosen : targets)
  const ready = text.trim().length > 0 && targets.length > 0 && !running && !busy

  function send() {
    const providerIds = targets.map(({ providerId }) => providerId)
    // 只在判空时去掉空白，发送时保留粘贴代码的首行缩进和末尾换行。
    onSend({ text, providerIds, attachments, references: referencesIn(text, group, providerIds) })
  }

  function sendOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    event.preventDefault()
    if (ready) send()
  }

  return (
    <div className="group-chat-composer" ref={box} data-dropping={dropping || undefined}>
      {draft.unconfirmed && <span role="status" className="group-chat-folder-notice">上次追问可能已发出，请先查看群聊记录。修改后再发会作为新问题。</span>}
      <AttachmentChips attachments={attachments} onChange={(next) => onDraftChange({ attachments: next })} />
      <textarea ref={inputRef} rows={1} value={text} placeholder={target.placeholder} aria-label={target.placeholder} autoComplete="off" onChange={(event) => onDraftChange({ text: event.target.value })} onKeyDown={sendOnEnter} onPaste={(event) => pasteFiles(event, onPasteFiles)} />
      <div>
        <IconButton icon="plus" iconSize={20} label="添加图片" onClick={onUpload} />
        {focusedId === null
          ? <><MemberPicker members={members} chosenIds={chosenIds} onChange={onChosenChange} /><span className="xm-spacer" /><span className="group-chat-billing">{billing}</span></>
          : tuning ? <TuningBar {...tuning} /> : <><span className="xm-spacer" /><span className="group-chat-billing">{billing}</span></>}
        {openFeatures.has('voice') && <IconButton icon="mic" iconSize={18} label="语音输入" onClick={onVoice} />}
        <SendOrStopButton stop={running ? { label: '全部停止', onStop: onStopAll } : undefined} send={{ title: '发送', disabled: !ready, onSend: send }} />
      </div>
    </div>
  )
}
