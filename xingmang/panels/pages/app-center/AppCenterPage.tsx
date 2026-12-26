import { useRef, useState, type ReactNode } from 'react'
import { PageHeader } from '../../app/PageHeader'
import { AppTile } from '../../ui/AppTile'
import { classNames } from '../../ui/class-names'
import { IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ScrollArea } from '../../ui/ScrollArea'
import type { HostActionResult, MaybePromise } from '../shared/host-action'
import { PageStatus, WorkingLabel } from '../shared/PageStatus'
import { useHostActions } from '../shared/use-host-actions'
import { buildAppCards, describeAttention, type AppCard } from './app-presentation'
import type { AppAttention, AppCenterPageProps, AppCenterWork, AppCenterWorkOption } from './types'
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

function ApplicationCard({ card, attention, onOpen, pin }: { readonly card: AppCard; readonly attention?: AppAttention; onOpen(): void; readonly pin: ReactNode }) {
  const notice = describeAttention(card, attention)
  const { displayName } = card.item
  const content = (
    <>
      <span className="app-card-picture" style={{ backgroundImage: `url("${card.pictureUrl}")` }}>
        {notice && (
          <span className={classNames('app-card-notice', attention?.kind)}>
            {attention?.kind === 'error' ? <Icon name="triangle-alert" size={14} /> : <i />}{notice}
          </span>
        )}
      </span>
      <span className="app-card-text">
        <AppTile icon={card.icon} background={card.background} size={44} />
        <span><b>{displayName}</b><small>{card.unavailableReason ?? card.summary}</small></span>
      </span>
    </>
  )
  if (card.unavailableReason) return <li className="page-card app-card unavailable"><div className="app-card-open">{content}</div></li>
  return (
    <li className="page-card app-card">
      <button type="button" className="app-card-open" aria-label={notice ? `打开${displayName}，${notice}` : `打开${displayName}`} onClick={onOpen}>{content}</button>
      {pin}
    </li>
  )
}

function WorkCard({ work, onOpen, children }: { readonly work: AppCenterWork; onOpen(): void; readonly children: ReactNode }) {
  return (
    <li className="page-card app-work">
      <button type="button" className="app-work-open" aria-label={`打开${work.title}`} onClick={onOpen}>
        <span className="app-work-preview">
          {work.previewUrl ? <img src={work.previewUrl} alt="" /> : work.previewContent && <span>{work.previewContent}</span>}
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

  async function restoreWork(work: AppCenterWork): Promise<HostActionResult> {
    const added = await props.onAddWork(work.id)
    return added.ok && work.inSidebar ? props.onSetWorkInSidebar(work.id, true) : added
  }

  function removeWork(work: AppCenterWork) {
    void act(`work:${work.id}`, () => props.onRemoveWork(work.id), `${work.title}没能移除，请重试`, () => onNotify({
      text: `${work.title}已从应用中心移除`,
      actionLabel: '撤销',
      onAction: () => void act(`work:${work.id}`, () => restoreWork(work), '没能撤销，请重试', () => onNotify({ text: '已撤销' })),
    }))
  }

  function renderWorks() {
    if (works.status !== 'ready') {
      return (
        <section aria-label="我的作品">
          <h2 className="app-center-heading">我的作品</h2>
          <PageStatus loading="正在读取作品" failure={works.status === 'failed' ? works.message ?? '作品读取失败' : undefined} onRetry={props.onReloadWorks} />
        </section>
      )
    }
    const { added, recent } = works.data
    if (added.length === 0 && recent.length === 0) return null
    const adding = actions.isBusy('add-work')
    return (
      <section aria-label="我的作品">
        <h2 className="app-center-heading">我的作品</h2>
        <ul className="app-center-grid">
          {added.map((work) => {
            const busy = actions.isBusy(`work:${work.id}`)
            return (
              <WorkCard key={work.id} work={work} onOpen={() => props.onOpenWork(work.id)}>
                <PinButton name={work.title} pinned={work.inSidebar} busy={busy} onToggle={() => togglePin(`work:${work.id}`, work.title, work.inSidebar, (pinned) => props.onSetWorkInSidebar(work.id, pinned))} />
                {!busy && <IconButton icon="trash-2" iconSize={16} label={`从应用中心移除 ${work.title}`} title="从应用中心移除" className="app-work-remove" onClick={() => removeWork(work)} />}
              </WorkCard>
            )
          })}
          {recent.length > 0 && (
            <li>
              <button ref={addButton} type="button" className="app-work-add" aria-haspopup="menu" aria-expanded={choosingWork} aria-busy={adding || undefined} disabled={adding} onClick={() => setChoosingWork(true)}>
                {adding ? <WorkingLabel>正在添加</WorkingLabel> : <><Icon name="plus" size={22} /><b>添加作品</b></>}
              </button>
            </li>
          )}
        </ul>
        {choosingWork && (
          <Popover anchor={addButton} width={300} label="最近作品" compact onClose={() => setChoosingWork(false)}>
            <PopoverCard>
              <div className="app-work-options-title">最近作品</div>
              <div className="app-work-options">
                {recent.map((work) => (
                  <button key={work.id} type="button" role="menuitem" className="xm-choice" disabled={!work.finished} onClick={() => addWork(work)}>
                    <Icon name={work.icon} size={15} />
                    <span className="xm-spacer xm-nowrap">{work.title}</span>
                    {!work.finished && <span className="xm-choice-state">未完成</span>}
                  </button>
                ))}
              </div>
            </PopoverCard>
          </Popover>
        )}
      </section>
    )
  }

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
                      card={card}
                      attention={props.attention?.[appId]}
                      onOpen={() => props.onOpenApp(appId)}
                      pin={<PinButton name={displayName} pinned={inMyApps} busy={actions.isBusy(`app:${appId}`)} onToggle={() => togglePin(`app:${appId}`, displayName, inMyApps, (pinned) => props.onSetInMyApps(appId, pinned))} />}
                    />
                  )
                })}
              </ul>
            ) : <PageStatus loading="正在读取应用" failure={apps.status === 'failed' ? apps.message ?? '应用读取失败' : undefined} onRetry={props.onReloadApps} />}
            {renderWorks()}
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
