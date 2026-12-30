import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { GroupChatFolderInput, GroupChatMemberView, GroupChatVersionRef, GroupChatView } from '../../../core/group-chat-contract'
import { AppLayout } from '../../app/AppLayout'
import { PageHeader } from '../../app/PageHeader'
import { Button, Segmented } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { isImeComposing } from '../../ui/ime'
import { StatusMark } from '../../ui/marks'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderBadge } from '../../ui/ProviderLogo'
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
  isPreparing,
  logoOf,
  latestRoundOf,
  pickPrompt,
} from './group-chat-state'
import { GroupChatColumn } from './GroupChatColumn'
import { GroupChatRounds, type ReadingPosition } from './GroupChatRounds'
import { AdoptDialog, ConfirmUndoDialog, DeleteDialog, KeepDialog, ReplaceVersionDialog, UndoDialog } from './GroupChatDialogs'
import { MemberPrompt } from './MemberPrompt'
import { NewGroupChat } from './NewGroupChat'
import type { GroupChatDevice, GroupChatFollowUp, GroupChatPageProps, GroupChatPicture } from './types'
import { VersionCard, type VersionCardLayout } from './VersionCard'
import { formatFileSize } from '../conversation/format'

const contentViews = [{ value: 'versions', label: '成品' }, { value: 'rounds', label: '全部问答' }] as const

interface GroupDisplay {
  content?: 'versions' | 'rounds'
  device?: GroupChatDevice
}

interface OpenGroupProps extends GroupChatPageProps {
  group: GroupChatView
  zoomedId: string | null
  onZoom(providerId: string | null): void
  display?: GroupDisplay
  onDisplayChange(change: GroupDisplay): void
  positions: RefObject<Map<string, ReadingPosition>>
}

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
  // 下面摆的是最近问的那一句做出来的，这里写的也得是那一句。
  const { text, attachments: files } = latestRoundOf(group)
  const attachments = plain ? '' : describeAttachments(files)
  return (
    <span className="group-chat-request" title={text}>
      <span>{text}</span>
      {attachments && <i><Icon name={files.every(({ kind }) => kind === 'image') ? 'images' : 'paperclip'} size={15} />{attachments}</i>}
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

function OpenGroup({ group, zoomedId, onZoom, display = {}, onDisplayChange, positions, ...props }: OpenGroupProps) {
  const { groupId } = group
  const { device = 'desktop', content = 'versions' } = display
  const followUpDraft = props.followUpDraftOf(groupId)
  const setDevice = (device: GroupChatDevice) => onDisplayChange({ device })
  /** 点了“重新选择”以后先并排摆开，项目里的那一版不动。 */
  const [reselecting, setReselecting] = useState(false)
  /** 客户点开要先看的那一家。答完就放回按先后排，不然它接连来问时别家一直轮不到。 */
  const [promptId, setPromptId] = useState<string | null>(null)
  const [closedReply, setClosedReply] = useState<string | null>(null)
  const [destination, setDestination] = useState<GroupChatVersionRef | null>(null)
  // 主程序切版还会改变下次继续时用的工作文件。没做完时，翻看旧版只影响预览和明确选中的那次采用。
  const [previews, setPreviews] = useState<ReadonlyMap<string, { round: number; version: number }>>(() => new Map())
  const [keepingId, setKeepingId] = useState<string | null>(null)
  const [replacement, setReplacement] = useState<{ versions: string[]; followUp: GroupChatFollowUp } | null>(null)
  const adoptButton = useRef<HTMLButtonElement | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const showsRounds = group.presentation === 'answers' || (content === 'rounds' && group.rounds.length > 1)
  const featured = reselecting || showsRounds ? undefined : group.members.find(({ providerId }) => providerId === group.adoption?.providerId)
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
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      event.preventDefault()
      onZoom(null)
    }
    // 在外壳的 window 监听之前接住，退出放大预览时不能跟着离开群聊。
    document.addEventListener('keydown', closeOnEscape)
    return () => document.removeEventListener('keydown', closeOnEscape)
  }, [onZoom, zoomed])

  function sendFollowUp(followUp: GroupChatFollowUp) {
    const changes = group.members.flatMap(({ providerId, displayName, currentVersion, replacePreviewId }) =>
      replacePreviewId && followUp.providerIds.includes(providerId) ? [{ id: replacePreviewId, label: `${displayName} 的第 ${currentVersion} 版` }] : [])
    if (changes.length === 0) return props.onFollowUp(groupId, followUp)
    setReplacement({
      versions: changes.map(({ label }) => label),
      followUp: { ...followUp, replacePreviewIds: changes.map(({ id }) => id) },
    })
  }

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

  function resume(providerId: string) {
    // 在成品卡和「全部问答」里都能继续。继续后又停下时，轮号可能没变。
    if (previews.has(providerId)) {
      setPreviews((current) => {
        const next = new Map(current)
        next.delete(providerId)
        return next
      })
    }
    props.onResume(groupId, providerId)
  }

  function drawCard(source: GroupChatMemberView, layout: VersionCardLayout) {
    const { providerId, round } = source
    const unfinished = describeUnfinished(source)
    const preview = unfinished && previews.get(providerId)
    const member = preview?.round === round && source.versions.some(({ number }) => number === preview.version)
      ? { ...source, currentVersion: preview.version }
      : source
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
        onSelectVersion={(number) => {
          if (number === member.currentVersion) return
          if (unfinished) {
            props.onDropAdoptionPreview(groupId, providerId)
            setPreviews((current) => new Map(current).set(providerId, { round, version: number }))
          } else props.onSelectVersion(groupId, { providerId, version: number })
        }}
        onOpenFolder={() => props.onOpenFolder(groupId)}
        onOpenFile={(path) => version && props.onOpenVersionFile(groupId, version, path)}
        onStop={() => props.onStop(groupId, member.providerId)}
        onResume={() => resume(providerId)}
        onRecharge={props.onRecharge}
        onShowRequest={() => {
          // 要答的那张卡片在下面，全屏时被盖着点不到，先退出来。
          onZoom(null)
          setPromptId(member.providerId)
        }}
        onCopy={props.onCopy}
      />
    )
  }

  const roundList = <GroupChatRounds group={group} covered={covered} positions={positions} answersOf={props.answersOf} onCopy={props.onCopy} onStop={(providerId) => props.onStop(groupId, providerId)} onResume={resume} onRecharge={props.onRecharge} onShowRequest={setPromptId} />

  if (isPreparing(group)) return <PreparingGroup group={group} inspection={props.inspection} onCancel={() => props.onCancelStart(groupId)} />

  return (
    <>
      {group.presentation === 'answers'
        ? roundList
        : (
          <>
            <div className="group-chat-bar" inert={covered}>{!showsRounds && <RequestChip group={group} />}<span className="xm-spacer" />{group.rounds.length > 1 && <span className="group-chat-content"><Segmented label="显示内容" options={contentViews} value={content} onChange={(next) => onDisplayChange({ content: next })} /></span>}{!showsRounds && <DeviceSwitch device={device} onChange={setDevice} />}</div>
            {showsRounds ? roundList : featured
              ? <div className="group-chat-chosen" inert={covered}>{drawCard(featured, 'featured')}{group.members.length > 1 && <div className="group-chat-aside">{group.members.filter((member) => member !== featured).map((member) => drawCard(member, 'aside'))}</div>}</div>
              : <div className="group-chat-cards" inert={covered}>{group.members.map((member) => drawCard(member, 'plain'))}</div>}
            {/* 要客户处理的都在输入框这一头，不横在各家的版本上面。 */}
            {notices.map((notice) => (
              <div key={notice.earlierFolder ? 'earlier' : 'current'} className="group-chat-folder-notice group-chat-unrestored" role="alert">
                <Icon name="triangle-alert" size={17} />
                <span title={notice.files.join('\n')}>{notice.text}</span>
                {canKeepAsIs(notice.reason) && notice.noticeId !== null && <Button variant="quiet" disabled={props.busy} onClick={() => setKeepingId(notice.noticeId)}>保留现状</Button>}
                <Button disabled={props.busy} onClick={(event) => restore(notice, event.timeStamp)}>{restoreLabel(notice.reason)}</Button>
              </div>
            ))}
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
              chosenIds={followUpDraft.chosenIds ?? group.members.map(({ providerId }) => providerId)}
              onChosenChange={(chosenIds) => props.onFollowUpDraftChange(groupId, { chosenIds })}
              focusedId={featured?.providerId ?? null}
              draft={followUpDraft}
              onDraftChange={(change) => props.onFollowUpDraftChange(groupId, change)}
              inputRef={input}
              tuning={props.tuning}
              busy={props.busy}
              onSend={sendFollowUp}
              onStopAll={() => props.onStop(groupId)}
              onUpload={() => props.onUpload(groupId)}
              onPasteFiles={() => props.onPasteFiles(groupId)}
              onDropFiles={(dropped) => props.onDropFiles(groupId, dropped)}
              onVoice={() => props.onVoice(groupId)}
            />
          )}
      </div>
      {zoomed && drawCard(zoomed, 'zoomed')}
      {replacement && replacement.followUp.text === followUpDraft.text && replacement.followUp.attachments === followUpDraft.attachments && (
        <ReplaceVersionDialog versions={replacement.versions} busy={props.busy} onClose={() => setReplacement(null)} onConfirm={() => {
          setReplacement(null)
          props.onFollowUp(groupId, replacement.followUp)
        }} />
      )}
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
  // HostApp 换账号时整页卸载。只记在这一页，切群能接着看，不把上一个人的选择带过去。
  const [displays, setDisplays] = useState<ReadonlyMap<string, GroupDisplay>>(() => new Map())
  const positions = useRef(new Map<string, ReadingPosition>())
  const [zoomedId, setZoomedId] = useState<string | null>(null)
  const [jump, setJump] = useState<{ groupId: string; providerId: string } | null>(null)
  const main = useRef<HTMLDivElement>(null)
  const current = groups.find(({ groupId }) => groupId === currentGroupId)

  function changeDisplay(change: GroupDisplay) {
    if (!current) return
    setDisplays((previous) => new Map(previous).set(current.groupId, { ...previous.get(current.groupId), ...change }))
  }

  function open(groupId: string) {
    setZoomedId(null)
    if (groupId !== currentGroupId) props.onOpenGroup(groupId)
  }

  function openMember(groupId: string, providerId: string) {
    open(groupId)
    setJump({ groupId, providerId })
  }

  // 同一家可能回答过多轮。等目标群渲染后再找它最近回答的那一轮，只有看成品时才全屏。
  useLayoutEffect(() => {
    if (!jump || current?.groupId !== jump.groupId) return
    const { providerId } = jump
    const selector = `[data-provider="${CSS.escape(providerId)}"]`
    const answer = main.current?.querySelector(`${selector}[data-latest]`)
    const member = current.members.find((item) => item.providerId === providerId)
    if (answer) answer.scrollIntoView({ block: 'start' })
    else if (member && member.currentVersion !== null) setZoomedId(providerId)
    else main.current?.querySelector(selector)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    setJump(null)
  }, [current, jump])

  return (
    <AppLayout
      appId="group-chat"
      back={back}
      column={<GroupChatColumn groups={groups} projects={projects} currentGroupId={currentGroupId} zoomedId={zoomedId} onOpenGroup={open} onOpenMember={openMember} unreadable={props.unreadable} onUndo={props.onUndo} onRequestDelete={props.onRequestDelete} />}
    >
      <div className="group-chat-main" ref={main}>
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
              <OpenGroup key={current.groupId} {...props} group={current} zoomedId={zoomedId} onZoom={setZoomedId} display={displays.get(current.groupId)} onDisplayChange={changeDisplay} positions={positions} />
            </>
          )
          : <NewGroupChat openFeatures={props.openFeatures} members={props.members} projects={projects} draft={props.draft} inspection={props.inspection} busy={props.busy} starting={props.starting} onDraftChange={props.onDraftChange} onBrowseFolder={props.onBrowseFolder} onUpload={props.onUpload} onPasteFiles={props.onPasteFiles} onDropFiles={props.onDropFiles} onStart={props.onStart} onVoice={props.onVoice} />}
      </div>
      {dialog?.kind === 'adopt' && <AdoptDialog key={dialog.preview.previewId} preview={dialog.preview} group={groups.find(({ groupId }) => groupId === dialog.preview.groupId)} writePercent={groups.find(({ groupId }) => groupId === dialog.preview.groupId)?.writePercent} replacesMissingFolder={groups.some(({ groupId, folder }) => groupId === dialog.preview.groupId && folder.missing)} members={props.members} busy={props.busy} onAdopt={props.onAdopt} onClose={props.onDialogClose} />}
      {dialog?.kind === 'confirm-undo' && <ConfirmUndoDialog key={dialog.preview.previewId} title={dialog.title} preview={dialog.preview} busy={props.busy} onConfirm={props.onConfirmUndo} onClose={props.onDialogClose} />}
      {dialog?.kind === 'undo' && <UndoDialog restored={dialog.restored} summary={dialog.summary} kept={dialog.kept} blocked={dialog.blocked} busy={props.busy} onRetry={() => props.onUndo(dialog.groupId, dialog.notice)} onOpenFile={props.onOpenProjectFile} onClose={props.onDialogClose} />}
      {dialog?.kind === 'delete' && <DeleteDialog title={dialog.title} preview={dialog.preview} members={props.members} busy={props.busy} onDelete={() => props.onDelete(dialog.preview.groupId)} onClose={props.onDialogClose} />}
    </AppLayout>
  )
}
