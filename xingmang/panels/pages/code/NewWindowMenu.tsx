import { useRef, useState } from 'react'
import { classNames } from '../../ui/class-names'
import { IconButton, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ToolMark } from './ToolMark'
import type { CodeCapabilities, CodeTool, CodeToolId, CodeWindowView } from './types'

export interface NewWindowRequest {
  projectId: string
  toolId: CodeToolId
  view: CodeWindowView
  separateCopy: boolean
}

export interface NewWindowActions {
  /** 客户平时用哪种打开方式。 */
  defaultView: CodeWindowView
  onNewWindow(request: NewWindowRequest): void
  onMoreTools?(): void
}

interface NewWindowButtonProps extends NewWindowActions {
  projectId: string
  tools: ReadonlyArray<CodeTool>
  capabilities: CodeCapabilities
  /** 左栏里只画一个加号。 */
  compact?: boolean
}

const views = [{ view: 'chat', label: '聊天', icon: 'message-circle' }, { view: 'terminal', label: '命令行', icon: 'terminal' }] as const

interface ViewSwitchProps {
  value: CodeWindowView
  large?: boolean
  /** 远程设备上没有聊天。 */
  terminalOnly?: boolean
  onChange(view: CodeWindowView): void
}

/** 打开方式：聊天还是命令行。 */
export function ViewSwitch({ value, large, terminalOnly, onChange }: ViewSwitchProps) {
  return (
    <span className={classNames('code-view-switch', large && 'large')} role="group" aria-label="打开方式">
      {views.map(({ view, label, icon }) => (
        <button key={view} type="button" aria-label={label} aria-pressed={view === value} title={terminalOnly && view === 'chat' ? '远程设备仅支持命令行' : label} disabled={terminalOnly && view === 'chat'} onClick={() => onChange(view)}>
          <Icon name={icon} size={large ? 16 : 15} />{large && label}
        </button>
      ))}
    </span>
  )
}

export function NewWindowButton({ projectId, tools, capabilities, compact, defaultView, onNewWindow, onMoreTools }: NewWindowButtonProps) {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState(defaultView)
  const [separateCopy, setSeparateCopy] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const trigger = { 'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => { setView(defaultView); setSeparateCopy(false); setOpen(!open) } } as const

  function choose(action: () => void) {
    setOpen(false)
    action()
  }

  return (
    <>
      {compact
        ? <IconButton ref={anchor} icon="plus" iconSize={15} label="新建窗口" {...trigger} />
        : <button ref={anchor} type="button" className="xm-button quiet code-new-window" {...trigger}><Icon name="plus" size={17} />新建窗口</button>}
      {open && (
        <Popover compact anchor={anchor} width={272} label="新建窗口" onClose={() => setOpen(false)}>
          <PopoverCard className="code-new-menu">
            {capabilities.terminal && <><div className="code-new-view"><span>打开方式</span><ViewSwitch large value={view} onChange={setView} /></div><div className="xm-menu-rule" /></>}
            {tools.map(({ id, fullName, logo, installed, unavailable }) => (
              <button key={id} type="button" role="menuitem" className="xm-menu-row" disabled={unavailable} onClick={() => choose(() => onNewWindow({ projectId, toolId: id, view: capabilities.terminal ? view : 'chat', separateCopy }))}>
                <ToolMark logo={logo} size={26} /><span className="xm-spacer xm-nowrap">{fullName}</span>{(!installed || unavailable) && <span className="xm-menu-hint">{installed ? '暂不可用' : '未安装'}</span>}
              </button>
            ))}
            {capabilities.moreTools && onMoreTools && (
              <>
                <div className="xm-menu-rule" />
                <button type="button" role="menuitem" className="xm-menu-row" onClick={() => choose(onMoreTools)}><span className="code-mark" style={{ width: 26, height: 26 }}><Icon name="layout-grid" size={15} /></span><span className="xm-spacer">更多工具</span><Icon name="chevron-right" size={16} /></button>
              </>
            )}
            {capabilities.separateCopy && (
              <>
                <div className="xm-menu-rule" />
                <div className="code-new-copy"><span><b>使用独立副本</b><small>避免多个 AI 同时修改时互相覆盖</small></span><Switch checked={separateCopy} label="使用独立副本" onChange={setSeparateCopy} /></div>
              </>
            )}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}
