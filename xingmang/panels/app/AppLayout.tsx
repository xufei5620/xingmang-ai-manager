import type { ReactNode } from 'react'
import { AppTile } from '../ui/AppTile'
import { BackButton, type BackTarget } from '../ui/BackButton'
import { classNames } from '../ui/class-names'
import { IconButton } from '../ui/controls'
import { Icon, type IconName } from '../ui/Icon'
import { StatusMark, type MarkStatus } from '../ui/marks'
import { ScrollArea } from '../ui/ScrollArea'
import { sidebarApps } from './navigation'
import type { SidebarPageId } from './features'

interface AppLayoutProps {
  /** 名字、图标和底色跟左侧栏里那一项是同一份，所以只给编号。 */
  appId: SidebarPageId
  back: BackTarget
  /** 应用名右边的按钮。 */
  action?: ReactNode
  /** 应用自己的左栏，用下面几个 `Column…` 拼。 */
  column: ReactNode
  /** 右边的内容，相对这一块定位。 */
  children: ReactNode
}

/** 应用的外框：左边 200 宽的一栏，上面是返回和应用名；右边是内容。 */
export function AppLayout({ appId, back, action, column, children }: AppLayoutProps) {
  const app = sidebarApps.find(({ id }) => id === appId)
  if (!app) throw new Error(`左侧栏里没有 ${appId} 这个应用`)
  return (
    <div className="xm-app-layout">
      <aside className="xm-column" aria-label={app.label}>
        <ScrollArea>
          <BackButton {...back} />
          <div className="xm-column-title"><AppTile icon={app.icon} background={app.background} size={26} /><b>{app.label}</b>{action}</div>
          {column}
        </ScrollArea>
      </aside>
      <div className="xm-app-content">{children}</div>
    </div>
  )
}

interface ColumnEntryProps {
  icon?: IconName
  /** 不是线条图标的，例如小鸟、日期、邮箱标志。 */
  media?: ReactNode
  label: string
  title?: string
  selected?: boolean
  /** 右边的记号，例如 `StatusMark`、`PendingTag`。 */
  trailing?: ReactNode
  /** 行高、缩进跟平常不一样时用，样式写在自己那一页的样式表里。 */
  className?: string
  onOpen(): void
}

export function ColumnEntry({ icon, media, label, title, selected, trailing, className, onOpen }: ColumnEntryProps) {
  return (
    <button type="button" className={classNames('xm-nav-item', className)} aria-current={selected ? 'page' : undefined} title={title} onClick={onOpen}>
      {icon && <Icon name={icon} />}{media}<span className="xm-column-label">{label}</span>{trailing}
    </button>
  )
}

export function ColumnHeading({ children }: { children: string }) {
  return <div className="xm-column-heading">{children}</div>
}

interface FoldProps {
  open: boolean
  onToggle(): void
  /** 收起来时亮出里面最急的一件，用 `mostUrgent` 挑。 */
  status?: MarkStatus
  children: ReactNode
}

function FoldBody({ open, children }: { open: boolean; children: ReactNode }) {
  return <div className="xm-fold" data-open={open} inert={!open}><div>{children}</div></div>
}

function FoldArrow() {
  return <Icon name="chevron-right" size={14} className="xm-fold-arrow" />
}

/** 一段能收起来的列表，例如“我的项目”。 */
export function ColumnSection({ title, open, onToggle, status, onCollapseAll, children }: FoldProps & { title: string; onCollapseAll?(): void }) {
  return (
    <section className="xm-column-section">
      <div className="xm-column-section-title">
        <button type="button" aria-expanded={open} title={open ? '收起' : '展开'} onClick={onToggle}><FoldArrow /><span>{title}</span>{!open && status && <StatusMark status={status} />}</button>
        {open && onCollapseAll && <IconButton icon="chevrons-down-up" iconSize={15} label={`收起全部${title}`} title="全部收起" onClick={onCollapseAll} />}
      </div>
      <FoldBody open={open}>{children}</FoldBody>
    </section>
  )
}

interface ColumnFolderProps extends FoldProps {
  name: string
  icon: IconName
  background: string
  /** 收着、而现在看的就在里面。 */
  selected?: boolean
  /** 点名字要做的跟展开不一样时才给。 */
  onOpen?(): void
  /** 鼠标移上去才出来的按钮。 */
  action?: ReactNode
}

/** 一个项目，展开以后是它里面的对话。 */
export function ColumnFolder({ name, icon, background, open, selected, status, onToggle, onOpen, action, children }: ColumnFolderProps) {
  const toggleLabel = `${open ? '收起' : '展开'} ${name}`
  return (
    <div>
      <div className={classNames('xm-column-folder', selected && 'selected')}>
        <button type="button" className="xm-column-toggle" tabIndex={onOpen ? undefined : -1} aria-hidden={onOpen ? undefined : true} aria-expanded={onOpen ? open : undefined} aria-label={onOpen && toggleLabel} title={open ? '收起' : '展开'} onClick={onToggle}><FoldArrow /></button>
        <button type="button" className="xm-column-name" aria-expanded={onOpen ? undefined : open} title={onOpen ? name : toggleLabel} onClick={onOpen ?? onToggle}>
          <span className="xm-folder-tile" style={{ background }}><Icon name={icon} size={14} /></span><span className="xm-column-label">{name}</span>{!open && status && <StatusMark status={status} />}
        </button>
        {action}
      </div>
      <FoldBody open={open}>{children}</FoldBody>
    </div>
  )
}
