import { useRef, useState } from 'react'
import { PageHeader } from '../../app/PageHeader'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { ScrollArea } from '../../ui/ScrollArea'
import { findTool } from './code-view'
import { CodeLayout, type CodeFrameProps } from './CodeColumn'
import { ViewSwitch } from './NewWindowMenu'
import { ToolMark } from './ToolMark'
import type { CodeToolId, CodeWindowView, RecentWork } from './types'

export interface CodeDevice {
  id: string
  name: string
  /** 别的电脑上只能用命令行。 */
  remote?: boolean
}

/** 前面还有别的在装时先等着，轮到了自己接着装。 */
export type ToolInstallLabel = '等待安装' | '安装中'

export interface ToolsPageProps extends CodeFrameProps {
  projectId?: string
  installing?: ReadonlyMap<CodeToolId, ToolInstallLabel>
  devices: ReadonlyArray<CodeDevice>
  deviceId: string
  view: CodeWindowView
  /** 别的编程工具的图标，排在一行里。 */
  moreToolIcons: ReadonlyArray<{ id: string; name: string; imageUrl: string }>
  recents: ReadonlyArray<RecentWork>
  onProjectChange(projectId: string): void
  onAddFolder(): void
  onDeviceChange(deviceId: string): void
  onViewChange(view: CodeWindowView): void
  onOpenTool(toolId: CodeToolId): void
  onOpenDesktopApp(toolId: CodeToolId): void
  onOpenRecent(recentId: string): void
}

interface PickerProps {
  icon: IconName
  iconSize?: number
  label: string
  value?: string
  placeholder: string
  options: ReadonlyArray<{ id: string; name: string }>
  /** 菜单最下面的一项，例如选择别的文件夹。 */
  extra?: { icon: IconName; label: string; onSelect(): void }
  onChange(id: string): void
}

/** 一个胶囊按钮，点开挑一项。 */
export function Picker({ icon, iconSize = 17, label, value, placeholder, options, extra, onChange }: PickerProps) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const name = options.find(({ id }) => id === value)?.name ?? placeholder
  function choose(action: () => void) {
    setOpen(false)
    action()
  }
  return (
    <>
      <button ref={anchor} type="button" className="code-picker" title={label} aria-label={`${label}：${name}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name={icon} size={iconSize} /><span>{name}</span><Icon name="chevron-down" size={15} /></button>
      {open && (
        <Popover compact anchor={anchor} width={272} label={label} onClose={() => setOpen(false)}>
          <PopoverCard>
            {options.map((option) => <button key={option.id} type="button" role="menuitemradio" aria-checked={option.id === value} className="xm-menu-row" onClick={() => choose(() => onChange(option.id))}><Icon name={icon} size={18} /><span className="xm-spacer code-ellipsis">{option.name}</span>{option.id === value && <Icon name="check" size={18} className="xm-menu-check" />}</button>)}
            {extra && <>{options.length > 0 && <div className="xm-menu-rule" />}<button type="button" role="menuitem" className="xm-menu-row" onClick={() => choose(extra.onSelect)}><Icon name={extra.icon} size={18} /><span className="xm-spacer">{extra.label}</span></button></>}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

export function FolderPicker({ projects, projectId, iconSize, onChange, onAddFolder }: Pick<ToolsPageProps, 'projects' | 'projectId' | 'onAddFolder'> & { iconSize?: number; onChange(id: string): void }) {
  return <Picker icon="folder" iconSize={iconSize} label="文件夹" placeholder="选择文件夹" value={projectId} options={projects} extra={{ icon: 'folder-plus', label: '选择其他文件夹', onSelect: onAddFolder }} onChange={onChange} />
}

export function ToolsPage(props: ToolsPageProps) {
  const { tools, capabilities, projects, devices, deviceId, view, moreToolIcons, recents, onMoreTools } = props
  const remote = Boolean(devices.find(({ id }) => id === deviceId)?.remote)
  return (
    <CodeLayout {...props} section="tools" projectId={undefined}>
      <PageHeader title="编程工具" />
      <div className="code-page"><ScrollArea><div className="code-tools">
        <div className="code-tools-choices">
          <FolderPicker projects={projects} projectId={props.projectId} onChange={props.onProjectChange} onAddFolder={props.onAddFolder} />
          {devices.length > 1 && <Picker icon="monitor" label="设备" placeholder="选择设备" value={deviceId} options={devices} onChange={props.onDeviceChange} />}
          {capabilities.terminal && <ViewSwitch large value={remote ? 'terminal' : view} terminalOnly={remote} onChange={props.onViewChange} />}
        </div>
        <div className="code-tool-cards">
          {tools.map(({ id, name, fullName, logo, installed, unavailable, unavailableReason, desktopAppName }) => {
            const installing = props.installing?.get(id)
            return <article key={id} className={classNames('code-tool-card', id)}>
              <div className="logo"><ProviderLogo name={logo} size={54} /></div>
              <b>{fullName}</b>
              <div className="actions">
                {installing
                  ? <Button disabled aria-busy="true" aria-label={`${installing === '等待安装' ? installing : '正在安装'} ${name}`}>{installing}</Button>
                  : unavailable
                    ? <Button disabled aria-label={`${name} 暂不可用`}>暂不可用</Button>
                    : <Button aria-label={`${installed ? '打开' : '安装并打开'} ${name}`} onClick={() => props.onOpenTool(id)}>{installed ? '打开' : '安装并打开'}</Button>}
                {installed && desktopAppName && capabilities.desktopApps && !remote && <Button title={desktopAppName} aria-label={`打开 ${desktopAppName}`} onClick={() => props.onOpenDesktopApp(id)}>桌面端</Button>}
              </div>
              {!installing && unavailable && unavailableReason && <small>{unavailableReason}</small>}
            </article>
          })}
        </div>
        {capabilities.moreTools && onMoreTools && (
          <button type="button" className="code-more-tools" onClick={onMoreTools}>
            <b>更多工具</b><span>{moreToolIcons.map(({ id, name, imageUrl }) => <i key={id} title={name}><img src={imageUrl} alt="" /></i>)}</span><Icon name="chevron-right" size={18} />
          </button>
        )}
        {recents.length > 0 && (
          <>
            <h2>最近使用</h2>
            <div className="code-list">
              {recents.map(({ id, toolId, title, projectName, timeLabel }) => (
                <button key={id} type="button" className="code-recent" onClick={() => props.onOpenRecent(id)}>
                  <ToolMark logo={findTool(tools, toolId).logo} size={38} /><span className="text"><b>{title}</b>{projectName !== undefined && projectName !== title && <small>{projectName}</small>}</span><time>{timeLabel}</time>
                </button>
              ))}
            </div>
          </>
        )}
      </div></ScrollArea></div>
    </CodeLayout>
  )
}
