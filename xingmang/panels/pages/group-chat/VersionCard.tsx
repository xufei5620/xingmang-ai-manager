import { useRef, useState, type ReactNode } from 'react'
import type { GroupChatMemberView, GroupChatVersionFile, GroupChatView } from '../../../core/group-chat-contract'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, Segmented } from '../../ui/controls'
import { PendingTag } from '../../ui/marks'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderBadge, ProviderLogo } from '../../ui/ProviderLogo'
import { ScrollArea } from '../../ui/ScrollArea'
import { FileRow } from '../conversation/FileChanges'
import { Icon } from '../../ui/Icon'
import { adoptLabel, canAdopt, describeUnfinished, isAdopted, isBusy, logoOf, requestOf } from './group-chat-state'
import type { GroupChatDevice, GroupChatPicture } from './types'

/** plain 并排挑；featured 已采用、放大看；aside 缩在右边；zoomed 铺满。 */
export type VersionCardLayout = 'plain' | 'featured' | 'aside' | 'zoomed'

interface VersionCardProps {
  group: GroupChatView
  member: GroupChatMemberView
  layout: VersionCardLayout
  device: GroupChatDevice
  picture: GroupChatPicture
  files: ReadonlyArray<GroupChatVersionFile> | undefined
  /** 全屏时能直接换到的几家。 */
  switchable: ReadonlyArray<GroupChatMemberView>
  /** 改完以后那一家说的话，客户关掉就不再显示。 */
  reply?: string
  onReplyClose(): void
  onDeviceChange(device: GroupChatDevice): void
  onZoom(providerId: string | null): void
  onAdopt(button: HTMLButtonElement): void
  onUseColors(): void
  onReselect(): void
  /** 点过“重新选择”又想保留项目里那一版：回到原来的排法，什么都不写。 */
  onKeepAdopted(): void
  onSelectVersion(version: number): void
  onOpenFolder(): void
  onOpenFile(relativePath: string): void
  onStop(): void
  onResume(): void
  onRecharge?(): void
  onShowRequest(): void
  onCopy(text: string): void
}

const deviceIcons = [{ value: 'desktop', label: '电脑预览', icon: 'monitor' }, { value: 'phone', label: '手机预览', icon: 'smartphone' }] as const
const maximumFiles = 6

function VersionFiles({ files, onOpenFile }: { files: ReadonlyArray<GroupChatVersionFile> | undefined; onOpenFile(relativePath: string): void }) {
  const [showAll, setShowAll] = useState(false)
  if (!files) return <div className="group-chat-center" role="status"><span>正在读取文件</span></div>
  const visible = showAll ? files : files.slice(0, maximumFiles)
  return (
    <div className="group-chat-files">
      {visible.map(({ relativePath, change }) => <FileRow key={relativePath} name={relativePath} kind={change} openHint={`打开 ${relativePath}`} onOpen={change === 'deleted' ? undefined : () => onOpenFile(relativePath)} />)}
      {files.length > visible.length && <button type="button" className="conversation-file more" onClick={() => setShowAll(true)}>还有 {files.length - visible.length} 个<Icon name="chevron-down" size={16} /></button>}
    </div>
  )
}

function Picture({ picture, device, name }: { picture: GroupChatPicture; device: GroupChatDevice; name: string }) {
  if (picture.status === 'ready') return <img className={classNames('group-chat-picture', device)} src={picture.url} width={picture.width} height={picture.height} alt={`${name} 做的网页`} />
  return <div className="group-chat-center" role="status"><span>{picture.status === 'loading' ? '正在生成预览' : '预览读取失败，不影响采用'}</span></div>
}

function VersionPicker({ member, onSelectVersion }: Pick<VersionCardProps, 'member' | 'onSelectVersion'>) {
  const { versions, currentVersion } = member
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  if (versions.length === 2) {
    return (
      <span className="xm-segmented group-chat-versions" role="radiogroup" aria-label="版本">
        {versions.map(({ number }) => <button key={number} type="button" role="radio" aria-checked={number === currentVersion} aria-label={`版本 ${number}`} onClick={() => onSelectVersion(number)}><span>版本</span>{number}</button>)}
      </span>
    )
  }
  // 卡片最窄只有 212 像素，版本多时不能把旁边的操作挤出卡片。
  return (
    <>
      <button type="button" className="xm-button small group-chat-version-menu" ref={anchor} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(true)}>版本 {currentVersion}<Icon name="chevron-down" size={14} /></button>
      {open && (
        <Popover compact anchor={anchor} width={176} label="版本" onClose={() => setOpen(false)}>
          <PopoverCard>
            {versions.map(({ number }) => (
              <button key={number} type="button" role="menuitemradio" aria-checked={number === currentVersion} className="xm-menu-row" onClick={() => { setOpen(false); onSelectVersion(number) }}>
                <span className="xm-spacer">版本 {number}</span>{number === currentVersion && <Icon name="check" size={16} className="xm-menu-check" />}
              </button>
            ))}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

export function VersionCard(props: VersionCardProps) {
  const { group, member, layout, device, picture, files } = props
  const { displayName: name, versions, currentVersion, unfinishedFromVersion } = member
  const logo = logoOf(member.providerId)
  const busy = isBusy(member)
  const hasVersion = currentVersion !== null
  const unfinished = describeUnfinished(member)
  const adopted = isAdopted(group, member)
  const zoomed = layout === 'zoomed'
  const answerOnly = !hasVersion && member.state === 'ready'
  const resume = member.stopUnconfirmed ? props.onStop : props.onResume
  const resumeButton = unfinished && <Button small={hasVersion} onClick={resume}>{unfinished.actionLabel}</Button>
  const recovery = unfinished?.canRecharge && props.onRecharge
    ? <div className="group-chat-answer-row"><Button small={hasVersion} variant="primary" onClick={props.onRecharge}>充值</Button>{resumeButton}</div>
    : resumeButton
  const own = group.adoption?.providerId === member.providerId
  const adoptable = canAdopt(group, member)
  // 内容里已经写着的，标题下面不再写一遍。
  const activity = member.state === 'running' ? member.activity ?? '修改中' : '修改中'
  const progress = unfinishedFromVersion === undefined ? activity : `正在第 ${unfinishedFromVersion} 版上修改，当前仅预览第 ${currentVersion} 版`
  const note = member.stopUnconfirmed || (member.state === 'stopping' && !hasVersion) ? '' : member.state === 'stopping' ? '停止中' : busy && hasVersion ? progress : adopted && group.adoption && layout === 'plain' ? '已采用' : requestOf(group, member)

  const reply = layout === 'featured' && props.reply && !busy && (
    <div className="group-chat-reply" role="status">
      {logo && <ProviderBadge name={logo} />}
      <span className="xm-spacer">{props.reply}</span>
      <IconButton icon="x" iconSize={16} label="关闭" onClick={props.onReplyClose} />
    </div>
  )
  let body: ReactNode
  if (hasVersion) {
    body = (
      <div className={classNames('group-chat-view', busy && 'editing')} role="group" aria-label={picture.status === 'none' ? `${name} 的文件` : `${name} 做的网页`}>
        <ScrollArea>{picture.status === 'none' ? <VersionFiles files={files} onOpenFile={props.onOpenFile} /> : <Picture picture={picture} device={device} name={name} />}</ScrollArea>
        {unfinished && (
          <div className="group-chat-feedback">
            <div className="group-chat-strip" role="status">
              <span className="xm-spacer">
                <b>{unfinished.title}</b>{unfinished.detail}
                {member.replacePreviewId && <span> 仅预览第 {currentVersion} 版。点「{unfinished.actionLabel}」会保留未完成的修改{unfinishedFromVersion !== undefined && `，在第 ${unfinishedFromVersion} 版上接着改`}。</span>}
              </span>
              {recovery}
            </div>
            {reply}
          </div>
        )}
      </div>
    )
  } else if (unfinished) {
    body = <div className="group-chat-center"><b>{unfinished.title}</b>{unfinished.detail && <span>{unfinished.detail}</span>}{recovery}</div>
  } else if (answerOnly) {
    body = <div className="group-chat-view"><ScrollArea><p className="group-chat-text">{member.answer === '' ? '没有文字回复' : member.answer ?? '未读取到回复'}</p></ScrollArea></div>
  } else {
    body = <div className="group-chat-skeleton" role="status"><i /><i /><i /><i /><i /><span>{member.state === 'stopping' ? '正在停止' : member.state === 'preparing' ? `准备文件中${member.preparePercent > 0 ? ` ${member.preparePercent}%` : ''}` : member.state === 'awaiting' ? '等待确认' : member.activity ?? '思考中'}</span></div>
  }

  return (
    <section className={classNames('group-chat-card', layout)} aria-label={name} data-provider={member.providerId}>
      <header>
        {logo && <ProviderBadge name={logo} />}
        <div className="xm-spacer"><b title={name}>{name}</b>{(layout !== 'aside' || (busy && hasVersion)) && note && <small title={note}>{note}</small>}</div>
        {member.state === 'awaiting' && <button type="button" className="group-chat-pending" title="查看请求" onClick={props.onShowRequest}><PendingTag>待确认</PendingTag></button>}
        {zoomed && props.switchable.length > 1 && (
          <span className="xm-segmented group-chat-switch" role="radiogroup" aria-label="查看哪一家">
            {props.switchable.map(({ providerId, displayName }) => {
              const switchLogo = logoOf(providerId)
              return <button key={providerId} type="button" role="radio" aria-checked={providerId === member.providerId} title={displayName} onClick={() => props.onZoom(providerId)}>{switchLogo && <ProviderLogo name={switchLogo} size={17} />}{displayName}</button>
            })}
          </span>
        )}
        {zoomed && <span className="group-chat-devices"><Segmented label="预览设备" options={deviceIcons} value={device} onChange={props.onDeviceChange} /></span>}
        {zoomed && adoptable && <Button variant="primary" onClick={(event) => props.onAdopt(event.currentTarget)}>{adoptLabel(group, member)}</Button>}
        {hasVersion && versions.length > 1 && !busy && !member.stopUnconfirmed && <VersionPicker member={member} onSelectVersion={props.onSelectVersion} />}
        {busy && member.state !== 'stopping' && <IconButton icon="square" iconSize={14} label={`停止 ${name}`} title="停止" onClick={props.onStop} />}
        {layout === 'featured' && <IconButton icon="folder-open" label="打开文件夹" onClick={props.onOpenFolder} />}
        {!zoomed && hasVersion && picture.status !== 'none' && !busy && <IconButton icon="maximize-2" iconSize={layout === 'featured' ? 17 : 16} label={layout === 'featured' ? '全屏预览' : `全屏预览 ${name}`} title="全屏预览" onClick={() => props.onZoom(member.providerId)} />}
        {layout === 'featured' && (own && adoptable
          ? <Button variant="primary" className="group-chat-reselect" onClick={(event) => props.onAdopt(event.currentTarget)}>{adoptLabel(group, member)}</Button>
          : <Button className="group-chat-reselect" onClick={props.onReselect}>重新选择</Button>)}
        {zoomed && <IconButton icon="minimize-2" label="退出全屏" title="退出全屏 Esc" onClick={() => props.onZoom(null)} />}
      </header>
      {body}
      {layout === 'plain' && hasVersion && (adoptable || adopted) && (
        <footer>{adopted && !adoptable
          ? <Button title="保留此版本" onClick={props.onKeepAdopted}><Icon name="check" size={16} />已采用</Button>
          : <Button onClick={(event) => props.onAdopt(event.currentTarget)}>{adoptLabel(group, member)}</Button>}</footer>
      )}
      {layout === 'aside' && adoptable && (
        <footer>
          {!unfinished && picture.status !== 'none' && <Button variant="quiet" onClick={props.onUseColors}>使用此配色</Button>}
          <Button variant="quiet" onClick={(event) => props.onAdopt(event.currentTarget)}>{unfinished ? `改用第 ${currentVersion} 版` : '改用此版本'}</Button>
        </footer>
      )}
      {answerOnly && member.answer && <footer><Button onClick={() => props.onCopy(member.answer ?? '')}><Icon name="copy" size={16} />复制</Button></footer>}
      {!(hasVersion && unfinished) && reply}
    </section>
  )
}
