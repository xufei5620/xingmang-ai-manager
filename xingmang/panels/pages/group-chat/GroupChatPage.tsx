import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { GroupChatFolderInput, GroupChatMemberView, GroupChatVersionRef, GroupChatView } from '../../../core/group-chat-contract'
import { AppLayout } from '../../app/AppLayout'
import { PageHeader } from '../../app/PageHeader'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { StatusMark } from '../../ui/marks'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderBadge } from '../../ui/ProviderLogo'
import { ScrollArea } from '../../ui/ScrollArea'
import { UserBubble } from '../conversation/Bubbles'
import '../conversation/conversation.css'
import '../home/home.css'
import { FolderMenu } from './FolderMenu'
import { FollowUpComposer } from './FollowUpComposer'
import './group-chat.css'
import {
  appendColorRequest,
  currentVersionOf,
  describeAttachments,
  describeOmitted,
  describeUnfinished,
  canKeepAsIs,
  isClickTooSoon,
  listUnrestored,
  toUndoNotice,
  type UnrestoredNotice,
  restoreLabel,
  formatCount,
  isBusy,
  isPreparing,
  logoOf,
  pickPrompt,
} from './group-chat-state'
import { GroupChatColumn } from './GroupChatColumn'
import { AdoptDialog, DeleteDialog, KeepDialog, UndoDialog } from './GroupChatDialogs'
import { MemberPrompt } from './MemberPrompt'
import { NewGroupChat } from './NewGroupChat'
import type { GroupChatDevice, GroupChatPageProps, GroupChatPicture } from './types'
import { VersionCard, type VersionCardLayout } from './VersionCard'
import { formatFileSize } from '../conversation/format'

const noPicture: GroupChatPicture = { status: 'none' }

function DeviceSwitch({ device, onChange }: { device: GroupChatDevice; onChange(device: GroupChatDevice): void }) {
  return (
    <span className="xm-segmented group-chat-device" role="radiogroup" aria-label="预览设备">
      <button type="button" role="radio" aria-checked={device === 'desktop'} onClick={() => onChange('desktop')}><Icon name="monitor" size={15} />电脑</button>
      <button type="button" role="radio" aria-checked={device === 'phone'} onClick={() => onChange('phone')}><Icon name="smartphone" size={15} />手机</button>
    </span>
  )
}

function RequestChip({ group, plain }: { group: GroupChatView; plain?: boolean }) {
  const attachments = plain ? '' : describeAttachments(group.attachments)
  return (
    <span className="group-chat-request" title={group.requestText}>
      <span>{group.requestText}</span>
      {attachments && <i><Icon name={group.attachments.every(({ kind }) => kind === 'image') ? 'images' : 'paperclip'} size={15} />{attachments}</i>}
    </span>
  )
}

function PreparingGroup({ group, inspection, onCancel }: { group: GroupChatView; inspection: GroupChatPageProps['inspection']; onCancel(): void }) {
  const known = inspection?.folderId === group.folder.folderId ? inspection : null
  return (
    <>
      <div className="group-chat-bar"><RequestChip group={group} plain /></div>
      <div className="group-chat-preparing">
        <h2>正在准备项目文件</h2>
        {known && <p>{formatCount(known.fileCount)} 个文件，{formatFileSize(known.totalBytes)}</p>}
        <div>
          {group.members.map(({ providerId, displayName, preparePercent }) => {
            const logo = logoOf(providerId)
            const done = preparePercent >= 100
            return (
              <div key={providerId} className="group-chat-preparing-row">
                {logo && <ProviderBadge name={logo} />}<b>{displayName}</b>
                <span role="progressbar" aria-label={`${displayName} 的文件`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={preparePercent}><i style={{ width: `${preparePercent}%` }} /></span>
                <small className={done ? 'done' : undefined}>{done ? <><Icon name="check" size={16} />已就绪</> : preparePercent > 0 ? `${preparePercent}%` : '等待中'}</small>
              </div>
            )
          })}
        </div>
        <footer><span>{describeOmitted(group.omitted, group.secretFilesIncluded ? [] : known?.secretFiles ?? [])}</span><Button onClick={onCancel}>取消</Button></footer>
      </div>
    </>
  )
}

function Answer({ member, onCopy, onResume }: { member: GroupChatMemberView; onCopy(text: string): void; onResume(): void }) {
  const logo = logoOf(member.providerId)
  const unfinished = describeUnfinished(member)
  const { answer } = member
  const [lead, ...rest] = (answer ?? '').split('\n\n')
  return (
    <div className="group-chat-answer" data-provider={member.providerId}>
      {logo && <ProviderBadge name={logo} />}
      <div className="xm-spacer">
        <b>{member.displayName}</b>
        {isBusy(member) && !member.stopUnconfirmed
          ? <span className="group-chat-thinking" role="status">{member.state === 'stopping' ? '正在停止' : member.activity ?? '思考中'}</span>
          : unfinished
            ? <div className="group-chat-answer-row"><span className="group-chat-unfinished">{unfinished.title}{unfinished.detail && `，${unfinished.detail}`}</span><Button small onClick={onResume}>{unfinished.actionLabel}</Button></div>
            : <div className="group-chat-answer-row"><div className="group-chat-answer-text"><p>{answer === null ? '未读取到回复' : lead}</p>{rest.length > 0 && <span>{rest.join('\n\n')}</span>}</div>{answer !== null && <IconButton icon="copy" iconSize={17} label="复制" onClick={() => onCopy(answer)} />}</div>}
      </div>
    </div>
  )
}

function OpenGroup({ group, zoomedId, onZoom, ...props }: { group: GroupChatView; zoomedId: string | null; onZoom(providerId: string | null): void } & GroupChatPageProps) {
  const { groupId } = group
  const [device, setDevice] = useState<GroupChatDevice>('desktop')
  const [chosenIds, setChosenIds] = useState<ReadonlyArray<string>>(() => group.members.map(({ providerId }) => providerId))
  /** 点了“重新选择”以后先并排摆开，项目里的那一版不动。 */
  const [reselecting, setReselecting] = useState(false)
  /** 客户点开要先看的那一家。答完就放回按先后排，不然它接连来问时别家一直轮不到。 */
  const [promptId, setPromptId] = useState<string | null>(null)
  const [closedReply, setClosedReply] = useState<string | null>(null)
  const [destination, setDestination] = useState<GroupChatVersionRef | null>(null)
  const [keepingId, setKeepingId] = useState<string | null>(null)
  const adoptButton = useRef<HTMLButtonElement | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const featured = reselecting ? undefined : group.members.find(({ providerId }) => providerId === group.adoption?.providerId)
  const zoomed = group.members.find(({ providerId, currentVersion }) => providerId === zoomedId && currentVersion !== null)
  const covered = zoomed !== undefined
  const notices = listUnrestored(group)
  const noticeKey = notices.map(({ noticeId, reason }) => `${noticeId}/${reason}`).join(' ')
  const noticeChange = useRef({ key: noticeKey, at: -Infinity })
  useLayoutEffect(() => {
    if (noticeChange.current.key !== noticeKey) noticeChange.current = { key: noticeKey, at: performance.now() }
  }, [noticeKey])

  function restore(notice: UnrestoredNotice, clickedAt: number): void {
    if (canKeepAsIs(notice.reason) && isClickTooSoon(clickedAt, noticeChange.current.at)) return
    props.onUndo(groupId, toUndoNotice(notice))
  }

  // 弹窗开着时情况变了，那一条不在了、不能这样留了，弹窗也收掉。
  const keeping = notices.find(({ noticeId, reason }) => noticeId === keepingId && canKeepAsIs(reason))
  const prompt = pickPrompt(group, promptId)
  const adoption = group.adoption && `${group.adoption.providerId}/${group.adoption.version}`

  useEffect(() => setReselecting(false), [adoption])
  useEffect(() => {
    if (!zoomed) return undefined
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented) onZoom(null)
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [onZoom, zoomed])

  function adopt(member: GroupChatMemberView, button: HTMLButtonElement) {
    const version = currentVersionOf(member)
    if (!version) return
    if (group.folder.kind !== 'none' || group.folder.missing) {
      // 原来的文件夹不在了，另建一个；弹窗里写明，客户点了才写。
      props.onPreviewAdoption(groupId, version, ...(group.folder.missing ? [{ kind: 'new' } as const] : []))
      return
    }
    adoptButton.current = button
    setDestination(version)
  }

  function chooseDestination(folder: GroupChatFolderInput) {
    if (destination && folder.kind !== 'none') props.onPreviewAdoption(groupId, destination, folder)
    setDestination(null)
  }

  function drawCard(member: GroupChatMemberView, layout: VersionCardLayout) {
    const version = currentVersionOf(member)
    // 接着问了一句、没动文件的，不会多出一版，所以不看版本，有话就显示。
    const reply = member.answer !== null && member.answer !== closedReply ? member.answer : undefined
    return (
      <VersionCard
        key={member.providerId}
        group={group}
        member={member}
        layout={layout}
        device={device}
        picture={version ? props.pictureOf(groupId, version, device) : noPicture}
        files={version && props.filesOf(groupId, version)}
        switchable={group.members.filter(({ state, currentVersion }) => state === 'ready' && currentVersion !== null)}
        reply={reply}
        onReplyClose={() => setClosedReply(member.answer)}
        onDeviceChange={setDevice}
        onZoom={onZoom}
        onAdopt={(button) => adopt(member, button)}
        onUseColors={() => { props.onFollowUpDraftChange(groupId, { text: appendColorRequest(props.followUpDraftOf(groupId).text, member.displayName) }); input.current?.focus() }}
        onReselect={() => setReselecting(true)}
        onKeepAdopted={() => setReselecting(false)}
        onSelectVersion={(number) => props.onSelectVersion(groupId, { providerId: member.providerId, version: number })}
        onOpenFolder={() => props.onOpenFolder(groupId)}
        onOpenFile={(path) => version && props.onOpenVersionFile(groupId, version, path)}
        onStop={() => props.onStop(groupId, member.providerId)}
        onResume={() => props.onResume(groupId, member.providerId)}
        onShowRequest={() => {
          // 要答的那张卡片在下面，全屏时被盖着点不到，先退出来。
          onZoom(null)
          setPromptId(member.providerId)
        }}
        onCopy={props.onCopy}
      />
    )
  }

  if (isPreparing(group)) return <PreparingGroup group={group} inspection={props.inspection} onCancel={() => props.onCancelStart(groupId)} />

  return (
    <>
      {group.presentation === 'answers'
        ? (
          <div className="group-chat-answers">
            <ScrollArea>
              <UserBubble text={group.requestText} />
              {group.members.map((member) => <Answer key={member.providerId} member={member} onCopy={props.onCopy} onResume={() => describeUnfinished(member)?.actionLabel === '再次停止' ? props.onStop(groupId, member.providerId) : props.onResume(groupId, member.providerId)} />)}
            </ScrollArea>
          </div>
        )
        : (
          <>
            <div className="group-chat-bar" inert={covered}><RequestChip group={group} /><span className="xm-spacer" /><DeviceSwitch device={device} onChange={setDevice} /></div>
            {notices.map((notice) => (
              <div key={notice.earlierFolder ? 'earlier' : 'current'} className="group-chat-folder-notice group-chat-unrestored" role="alert">
                <Icon name="triangle-alert" size={17} />
                <span title={notice.files.join('\n')}>{notice.text}</span>
                {canKeepAsIs(notice.reason) && notice.noticeId !== null && <Button variant="quiet" disabled={props.busy} onClick={() => setKeepingId(notice.noticeId)}>保留现状</Button>}
                <Button disabled={props.busy} onClick={(event) => restore(notice, event.timeStamp)}>{restoreLabel(notice.reason)}</Button>
              </div>
            ))}
            {featured
              ? <div className="group-chat-chosen" inert={covered}>{drawCard(featured, 'featured')}{group.members.length > 1 && <div className="group-chat-aside">{group.members.filter((member) => member !== featured).map((member) => drawCard(member, 'aside'))}</div>}</div>
              : <div className="group-chat-cards" inert={covered}>{group.members.map((member) => drawCard(member, 'plain'))}</div>}
          </>
        )}
      <div className="group-chat-footer" inert={covered}>
        {prompt
          ? <MemberPrompt key={`${prompt.member.providerId}/${prompt.member.pendingRequest?.requestId}`} prompt={prompt} busy={props.busy} onRespond={(response) => { setPromptId(null); props.onRespond(groupId, prompt.member.providerId, response) }} onStop={() => props.onStop(groupId, prompt.member.providerId)} onOpenLink={props.onOpenLink} onCopy={props.onCopy} />
          : (
            <FollowUpComposer
              openFeatures={props.openFeatures}
              group={group}
              members={props.members}
              chosenIds={chosenIds}
              onChosenChange={setChosenIds}
              focusedId={featured?.providerId ?? null}
              draft={props.followUpDraftOf(groupId)}
              onDraftChange={(change) => props.onFollowUpDraftChange(groupId, change)}
              inputRef={input}
              tuning={props.tuning}
              busy={props.busy}
              onSend={(followUp) => props.onFollowUp(groupId, followUp)}
              onStopAll={() => props.onStop(groupId)}
              onUpload={() => props.onUpload(groupId)}
              onPasteFiles={() => props.onPasteFiles(groupId)}
              onVoice={() => props.onVoice(groupId)}
            />
          )}
      </div>
      {zoomed && drawCard(zoomed, 'zoomed')}
      {keeping && keepingId !== null && <KeepDialog fileCount={keeping.files.length} busy={props.busy} onKeep={() => { setKeepingId(null); props.onKeepAsIs(groupId, keepingId) }} onClose={() => setKeepingId(null)} />}
      {destination && (
        <Popover compact anchor={adoptButton} width={316} label="保存到" onClose={() => setDestination(null)}>
          <PopoverCard><FolderMenu projects={props.projects} onSelect={chooseDestination} onBrowse={() => { props.onBrowseDestination(groupId, destination); setDestination(null) }} /></PopoverCard>
        </Popover>
      )}
    </>
  )
}

export function GroupChatPage(props: GroupChatPageProps) {
  const { groups, projects, currentGroupId, dialog, back } = props
  const [zoomedId, setZoomedId] = useState<string | null>(null)
  const current = groups.find(({ groupId }) => groupId === currentGroupId)

  function open(groupId: string) {
    setZoomedId(null)
    if (groupId !== currentGroupId) props.onOpenGroup(groupId)
  }

  function openMember(groupId: string, providerId: string) {
    if (groupId !== currentGroupId) props.onOpenGroup(groupId)
    const member = groups.find((group) => group.groupId === groupId)?.members.find((item) => item.providerId === providerId)
    setZoomedId(member && member.currentVersion !== null ? providerId : null)
    requestAnimationFrame(() => document.querySelector(`.group-chat-main [data-provider="${CSS.escape(providerId)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
  }

  return (
    <AppLayout
      appId="group-chat"
      back={back}
      column={<GroupChatColumn groups={groups} projects={projects} currentGroupId={currentGroupId} zoomedId={zoomedId} onOpenGroup={open} onOpenMember={openMember} unreadable={props.unreadable} onUndo={props.onUndo} onRequestDelete={props.onRequestDelete} />}
    >
      <div className="group-chat-main">
        {current
          ? (
            <>
              <PageHeader
                title={current.title}
                meta={current.folder.name !== null && (current.folder.missing
                  ? <span className="group-chat-missing"><StatusMark status="failed" label="未找到文件夹" />未找到文件夹</span>
                  : <Button variant="quiet" small className="group-chat-folder-link" title={`打开文件夹 ${current.folder.name}`} onClick={() => props.onOpenFolder(current.groupId)}><Icon name="folder-open" size={17} /><span>{current.folder.name}</span></Button>)}
              >
                <Button onClick={() => { setZoomedId(null); props.onNew() }}><Icon name="plus" size={17} />新建群聊</Button>
              </PageHeader>
              <OpenGroup key={current.groupId} {...props} group={current} zoomedId={zoomedId} onZoom={setZoomedId} />
            </>
          )
          : <NewGroupChat openFeatures={props.openFeatures} members={props.members} projects={projects} draft={props.draft} inspection={props.inspection} busy={props.busy} onDraftChange={props.onDraftChange} onBrowseFolder={props.onBrowseFolder} onUpload={props.onUpload} onPasteFiles={props.onPasteFiles} onStart={props.onStart} onVoice={props.onVoice} />}
      </div>
      {dialog?.kind === 'adopt' && <AdoptDialog key={dialog.preview.previewId} preview={dialog.preview} writePercent={groups.find(({ groupId }) => groupId === dialog.preview.groupId)?.writePercent} replacesMissingFolder={groups.some(({ groupId, folder }) => groupId === dialog.preview.groupId && folder.missing)} members={props.members} busy={props.busy} onAdopt={props.onAdopt} onClose={props.onDialogClose} />}
      {dialog?.kind === 'undo' && <UndoDialog restored={dialog.restored} kept={dialog.kept} blocked={dialog.blocked} busy={props.busy} onRetry={() => props.onUndo(dialog.groupId, dialog.notice)} onOpenFile={props.onOpenProjectFile} onClose={props.onDialogClose} />}
      {dialog?.kind === 'delete' && <DeleteDialog title={dialog.title} preview={dialog.preview} members={props.members} busy={props.busy} onDelete={() => props.onDelete(dialog.preview.groupId)} onClose={props.onDialogClose} />}
    </AppLayout>
  )
}
