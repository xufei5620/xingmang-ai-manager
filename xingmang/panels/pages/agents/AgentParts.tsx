import { useRef, useState, type CSSProperties } from 'react'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo, type ProviderLogoName } from '../../ui/ProviderLogo'
import { moreToolCatalog } from './more-tools'
import type { AgentChoice, AgentsPageProps, MoreToolId } from './types'

export function DeepSeekAlternative({ platform, tools, onOpenTool }: Pick<AgentsPageProps, 'platform' | 'tools' | 'onOpenTool'>) {
  return (
    <div className="agents-desktop-alternative">
      <p>{platform === 'linux' ? '星芒暂不支持在 Linux 上打开 DeepSeek 桌面版' : 'DeepSeek 还没有这种电脑的桌面版'}</p>
      {tools.some(({ id }) => id === 'deepseek') && <Button onClick={() => onOpenTool('deepseek')}>查看命令行版</Button>}
    </div>
  )
}

function tileStyle(size: number, roundness: number): CSSProperties {
  return { width: size, height: size, borderRadius: size * roundness }
}

export function AgentTile({ logo, size }: { logo: ProviderLogoName; size: number }) {
  return <span className="agents-tile" style={tileStyle(size, .28)}><ProviderLogo name={logo} size={size * .58} onLight /></span>
}

export function MoreToolTile({ id, size = 38 }: { id: MoreToolId; size?: number }) {
  return <span className="agents-tile" style={tileStyle(size, .29)}><img src={moreToolCatalog[id].iconUrl} alt="" style={{ width: size * .68, height: size * .68 }} /></span>
}

/** 百分比不知道时只画一条来回走的，不编数字。 */
export function ProgressBar({ label, percent }: { label: string; percent: number | null }) {
  return (
    <div className={classNames('agents-progress', percent === null && 'unknown')} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
      <i style={percent === null ? undefined : { width: `${percent}%` }} />
    </div>
  )
}

interface ChoiceButtonProps {
  label: string
  choices: ReadonlyArray<AgentChoice>
  value?: string
  width: number
  icon?: IconName
  /** 垫着底色的那种。 */
  filled?: boolean
  onChange(id: string): void
}

/** 一行右边点开来选的那个按钮：默认模型、安装位置。 */
export function ChoiceButton({ label, choices, value, width, icon, filled, onChange }: ChoiceButtonProps) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const chosen = choices.find(({ id }) => id === value)
  const shown = chosen ? (filled && chosen.hint ? `${chosen.label}，${chosen.hint}` : chosen.label) : '请选择'
  return (
    <>
      <button ref={button} type="button" className={classNames('agents-choice', filled && 'filled')} aria-haspopup="menu" aria-expanded={open} aria-label={`${label}：${shown}`} onClick={() => setOpen(true)}>
        {icon && <Icon name={icon} size={16} />}<span className="xm-nowrap">{shown}</span><Icon name="chevron-down" size={15} />
      </button>
      {open && (
        <Popover anchor={button} width={width} label={label} compact onClose={() => setOpen(false)}>
          <div className="agents-menu-heading">{label}</div>
          <PopoverCard>
            {choices.map((choice) => (
              <button key={choice.id} type="button" role="menuitemradio" aria-checked={choice.id === value} className="xm-menu-row" onClick={() => { setOpen(false); onChange(choice.id) }}>
                {icon && <Icon name={icon} size={17} />}<span className="xm-nowrap">{choice.label}</span><span className="xm-spacer" />
                {choice.hint && <span className="xm-menu-hint">{choice.hint}</span>}
                {choice.id === value && <Icon name="check" size={16} className="xm-menu-check" />}
              </button>
            ))}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}
