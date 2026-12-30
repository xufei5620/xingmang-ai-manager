import { useRef, useState, type ReactNode } from 'react'
import { PageHeader } from '../../app/PageHeader'
import { AppTile } from '../../ui/AppTile'
import { classNames } from '../../ui/class-names'
import { Button, IconButton } from '../../ui/controls'
import { isRepeatedClick } from '../../ui/deliberate-click'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ScrollArea } from '../../ui/ScrollArea'
import type { HostActionResult, MaybePromise } from '../shared/host-action'
import { PageStatus, WorkingLabel } from '../shared/PageStatus'
import { useHostActions } from '../shared/use-host-actions'
import { buildAppCards, describeAttention, teamworkCard, type AppCard, type AppPresentation } from './app-presentation'
import type { AppAttention, AppCenterPageProps, AppCenterWork, AppCenterWorkOption, AppCenterWorks } from './types'
import { WorkHistory } from './WorkHistory'
import './app-center.css'

interface PinButtonProps {
  readonly name: string
  readonly pinned: boolean
  readonly busy: boolean
  onToggle(): void
}

function PinButton({ name, pinned, busy, onToggle }: PinButtonProps) {
  const label = pinned ? '从侧边栏移除' : '添加到侧边栏'
  return (
    <IconButton
      icon={busy ? 'loader-circle' : pinned ? 'pin-off' : 'pin'}
      iconSize={16}
      label={`${label}：${name}`}
      title={label}
      className={classNames('app-pin', busy && 'busy')}
      aria-busy={busy || undefined}
      onClick={onToggle}
    />
  )
}

interface ApplicationCardProps {
  readonly name: string
  readonly card: Pick<AppPresentation, 'summary' | 'icon' | 'background' | 'pictureUrl'> & Partial<Pick<AppCard, 'appId' | 'unavailableReason'>>
  readonly attention?: AppAttention
  /** 等客户处理的几项，或者出了什么错。没有就是 null。 */
  readonly notice?: string | null
  onOpen(): void
  readonly pin?: ReactNode
}

function ApplicationCard({ name, card, attention, notice, onOpen, pin }: ApplicationCardProps) {
  const content = (
    <>
      <span className="app-card-picture" style={{ backgroundImage: `url("${card.pictureUrl}")` }}>
        {notice && (
          <span className={classNames('app-card-notice', attention?.kind, card.appId === 'mail' && 'mail')}>
            {attention?.kind === 'error' ? <Icon name="triangle-alert" size={14} /> : <i />}{notice}
          </span>
        )}
      </span>
      <span className="app-card-text">
        <AppTile icon={card.icon} background={card.background} size={44} />
        <span><b>{name}</b><small>{card.unavailableReason ?? card.summary}</small></span>
      </span>
    </>
  )
  if (card.unavailableReason) return <li className="page-card app-card unavailable"><div className="app-card-open">{content}</div></li>
  return (
    <li className="page-card app-card">
      <button type="button" className="app-card-open" aria-label={notice ? `打开${name}，${notice}` : `打开${name}`} onClick={onOpen}>{content}</button>
      {pin}
    </li>
  )
}

function describeRemoval(kind: AppCenterWork['kind']): string {
  if (kind === 'web') return '在其中填写的内容将一起删除，无法恢复。导入时选择的原文件不受影响。'
  return `仅从应用中心移除，${kind === 'image' ? '图片' : '视频'}本身不会删除。`
}

function RemoveWorkDialog({ work, onCancel, onConfirm }: { readonly work: AppCenterWork; onCancel(): void; onConfirm(): void }) {
  return (
    <Dialog label="从应用中心移除" width={420} className="app-work-dialog" onClose={onCancel}>
      <h2>移除“{work.title}”？</h2>
      <p>{describeRemoval(work.kind)}</p>
      <div className="xm-dialog-actions">
        <Button data-autofocus onClick={onCancel}>取消</Button>
        <Button variant="danger" onClick={onConfirm}>移除</Button>
      </div>
    </Dialog>
  )
}

interface WorkMetadataNoticeProps extends Pick<AppCenterPageProps, 'onReloadWorks' | 'onRecoverMetadata'> {
  readonly works: AppCenterWorks
}

function WorkMetadataNotice({ works, onReloadWorks, onRecoverMetadata }: WorkMetadataNoticeProps) {
  const actions = useHostActions()
  const [asking, setAsking] = useState<AppCenterWorks>()
  const [failure, setFailure] = useState<{ works: AppCenterWorks; message: string }>()
  const recoveryId = works.metadataRecoveryId
  // 上一次确认已经用过，重读拿到新的确认编号后才能再试。
  const canRecover = Boolean(recoveryId && onRecoverMetadata && failure?.works !== works)
  const busy = actions.anyBusy

  async function recover() {
    if (asking !== works || !recoveryId || !onRecoverMetadata) return
    setAsking(undefined)
    setFailure(undefined)
    const result = await actions.run('recover', () => onRecoverMetadata(recoveryId), '没能重新显示作品，请重新读取后再试')
    if (!result) return
    if (result.ok) onReloadWorks?.()
    else setFailure({ works, message: result.message })
  }

  return (
    <>
      <div className="app-work-notice page-failure" role="alert">
        <p>部分作品的名字、标签和回收站记录读不到，已暂时隐藏这些作品。原文件还在。{canRecover && '如果照样显示，删掉过的可能会重新出现。'}</p>
        {failure?.works === works && <p>{failure.message}</p>}
        {onReloadWorks && <Button variant="quiet" small disabled={busy} onClick={onReloadWorks}>重新读取</Button>}
        {canRecover && (
          <Button small aria-haspopup="dialog" disabled={busy} onClick={() => setAsking(works)}>
            {busy ? <WorkingLabel>正在处理</WorkingLabel> : '照样显示'}
          </Button>
        )}
      </div>
      {canRecover && asking === works && (
        <Dialog label="照样显示这些作品" width={440} className="app-work-dialog" onClose={() => setAsking(undefined)}>
          <h2>照样显示这些作品？</h2>
          <p>星芒会把损坏的记录原样保留在一旁，另建一份。原来改过的名字和标签不会带过来，删掉过的可能会重新出现。</p>
          <div className="xm-dialog-actions">
            <Button data-autofocus onClick={() => setAsking(undefined)}>取消</Button>
            <Button variant="danger" onClick={(event) => { if (!isRepeatedClick(event)) void recover() }}>照样显示</Button>
          </div>
        </Dialog>
      )}
    </>
  )
}

function WorkCard({ work, onOpen, children }: { readonly work: AppCenterWork; onOpen(): void; readonly children: ReactNode }) {
  return (
    <li className="page-card app-work">
      <button type="button" className="app-work-open" aria-label={`打开${work.title}`} onClick={onOpen}>
        <span className="app-work-preview">
          {work.previewUrl
            ? <img src={work.previewUrl} alt="" />
            : work.previewContent
              ? <span>{work.previewContent}</span>
              : <AppTile icon={work.icon} background={work.background} size={44} />}
        </span>
        <b className="xm-nowrap">{work.title}</b>
      </button>
      {children}
    </li>
  )
}

export function AppCenterPage(props: AppCenterPageProps) {
  const { apps, works, onNotify } = props
  const actions = useHostActions(props.sessionRevision)
  const addButton = useRef<HTMLButtonElement>(null)
  const [choosingWork, setChoosingWork] = useState(false)
  const [removing, setRemoving] = useState<AppCenterWork | null>(null)
  const cards = apps.status === 'ready' ? buildAppCards(apps.data) : []

  async function act(key: string, action: () => MaybePromise<HostActionResult>, failure: string, onDone: () => void) {
    const result = await actions.run(key, action, failure)
    if (!result) return
    if (result.ok) onDone()
    else onNotify({ text: result.message })
  }

  /** 左侧栏里加上或拿掉一个，做完给一个“撤销”，撤销失败也要说。 */
  function togglePin(key: string, name: string, pinned: boolean, save: (pinned: boolean) => MaybePromise<HostActionResult>) {
    const failure = pinned ? `${name}没能从侧边栏移除，请重试` : `${name}没能添加到侧边栏，请重试`
    void act(key, () => save(!pinned), failure, () => onNotify({
      text: pinned ? `${name}已从侧边栏移除` : `${name}已添加到侧边栏`,
      actionLabel: '撤销',
      onAction: () => void act(key, () => save(pinned), '没能撤销，请重试', () => onNotify({ text: '已撤销' })),
    }))
  }

  function addWork(work: AppCenterWorkOption) {
    setChoosingWork(false)
    void act('add-work', () => props.onAddWork(work.id), `${work.title}没能添加，请重试`, () => onNotify({
      text: `${work.title}已添加到应用中心`,
      actionLabel: '打开',
      onAction: () => props.onOpenWork(work.id),
    }))
  }

  async function importPage(from: 'file' | 'folder') {
    const { onImportPage } = props
    if (!onImportPage) return
    setChoosingWork(false)
    const result = await actions.run('add-work', () => onImportPage(from), '网页没能导入，请重试')
    if (!result) return
    if (!result.ok) return onNotify({ text: result.message })
    onNotify({ text: '网页已添加到应用中心', actionLabel: '打开', onAction: () => props.onOpenWork(result.workId) })
  }

  function removeWork(work: AppCenterWork) {
    setRemoving(null)
    void act(`work:${work.id}`, () => props.onRemoveWork(work.id), `${work.title}没能移除，请重试`, () => onNotify({ text: `${work.title}已从应用中心移除` }))
  }

  function renderCurrentWorks() {
    if (!works) return null
    if (works.status !== 'ready') {
      return <PageStatus loading="正在读取作品" failure={works.status === 'failed' ? works.message ?? '作品读取失败' : undefined} onRetry={props.onReloadWorks} />
    }
    const { added, recent, recentUnavailable, metadataUnavailable } = works.data
    const canImport = props.onImportPage !== undefined
    if (added.length === 0 && recent.length === 0 && !canImport && !metadataUnavailable) return null
    const adding = actions.isBusy('add-work')
    return (
      <>
        {metadataUnavailable && (
          <WorkMetadataNotice
            key={`${props.sessionRevision}:${works.data.metadataRecoveryId ?? ''}`}
            works={works.data}
            onReloadWorks={props.onReloadWorks}
            onRecoverMetadata={props.onRecoverMetadata}
          />
        )}
        <ul className="app-center-grid">
          {added.map((work) => {
            const busy = actions.isBusy(`work:${work.id}`)
            return (
              <WorkCard key={work.id} work={work} onOpen={() => props.onOpenWork(work.id)}>
                <PinButton name={work.title} pinned={work.inSidebar} busy={busy} onToggle={() => togglePin(`work:${work.id}`, work.title, work.inSidebar, (pinned) => props.onSetWorkInSidebar(work.id, pinned))} />
                {!busy && <IconButton icon="trash-2" iconSize={16} label={`从应用中心移除 ${work.title}`} title="从应用中心移除" className="app-work-remove" onClick={() => setRemoving(work)} />}
              </WorkCard>
            )
          })}
          {(recent.length > 0 || canImport) && (
            <li>
              <button ref={addButton} type="button" className="app-work-add" aria-haspopup="menu" aria-expanded={choosingWork} aria-busy={adding || undefined} disabled={adding} onClick={() => setChoosingWork(true)}>
                {adding ? <WorkingLabel>正在添加</WorkingLabel> : <><Icon name="plus" size={22} /><b>添加作品</b></>}
              </button>
            </li>
          )}
        </ul>
        {choosingWork && (
          <Popover anchor={addButton} width={300} label={canImport ? '添加作品' : '最近作品'} compact onClose={() => setChoosingWork(false)}>
            <PopoverCard>
              {(recent.length > 0 || recentUnavailable) && <div className="app-work-options-title">{recentUnavailable ? '最近作品暂时无法读取' : '最近作品'}</div>}
              {recent.length > 0 && <div className="app-work-options">
                {recent.map((work) => (
                  <button key={work.id} type="button" role="menuitem" className="xm-choice" disabled={!work.finished} onClick={() => addWork(work)}>
                    <Icon name={work.icon} size={15} />
                    <span className="xm-spacer xm-nowrap">{work.title}</span>
                    {!work.finished && <span className="xm-choice-state">未完成</span>}
                  </button>
                ))}
              </div>}
              {canImport && (
                <>
                  {(recent.length > 0 || recentUnavailable) && <div className="xm-menu-rule" />}
                  <button type="button" role="menuitem" className="xm-choice" onClick={() => void importPage('file')}><Icon name="file-plus" size={15} /><span className="xm-spacer">导入网页文件</span></button>
                  <button type="button" role="menuitem" className="xm-choice" onClick={() => void importPage('folder')}><Icon name="folder-plus" size={15} /><span className="xm-spacer">导入网页文件夹</span></button>
                </>
              )}
            </PopoverCard>
          </Popover>
        )}
      </>
    )
  }

  const currentWorks = renderCurrentWorks()
  // 搜索或当前分类可以没有结果，只有四类全空时才收起入口。
  const history = props.history && Object.values(props.history.page.counts).some((count) => count > 0) ? props.history : null
  return (
    <div className="page-surface app-center">
      <PageHeader title="应用中心" />
      <div className="app-center-body">
        <ScrollArea>
          <div className="app-center-content">
            {apps.status === 'ready' ? (
              <ul className="app-center-grid" aria-label="应用">
                {cards.map((card) => {
                  const { appId, displayName, inMyApps } = card.item
                  return (
                    <ApplicationCard
                      key={appId}
                      name={displayName}
                      card={card}
                      attention={props.attention?.[appId]}
                      notice={describeAttention(card, props.attention?.[appId])}
                      onOpen={() => props.onOpenApp(appId)}
                      pin={<PinButton name={displayName} pinned={inMyApps} busy={actions.isBusy(`app:${appId}`)} onToggle={() => togglePin(`app:${appId}`, displayName, inMyApps, (pinned) => props.onSetInMyApps(appId, pinned))} />}
                    />
                  )
                })}
                {props.onOpenTeamwork && <ApplicationCard name={teamworkCard.name} card={teamworkCard} onOpen={props.onOpenTeamwork} />}
              </ul>
            ) : <PageStatus loading="正在读取应用" failure={apps.status === 'failed' ? apps.message ?? '应用读取失败' : undefined} onRetry={props.onReloadApps} />}
            {(currentWorks || history) && (
              <section aria-label="我的作品">
                <h2 className="app-center-heading">我的作品</h2>
                {currentWorks}
                {history && <WorkHistory {...history} />}
              </section>
            )}
          </div>
        </ScrollArea>
      </div>
      {removing && <RemoveWorkDialog work={removing} onCancel={() => setRemoving(null)} onConfirm={() => removeWork(removing)} />}
    </div>
  )
}
