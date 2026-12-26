import { useRef, useState, type ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderBadge } from '../../ui/ProviderLogo'
import type { TeamworkProvider } from './types'

interface ProviderMenuProps {
  label: string
  width: number
  className: string
  triggerLabel?: string
  disabled?: boolean
  /** 按钮在右边时用，菜单的右边跟按钮对齐。 */
  alignRight?: boolean
  providers: ReadonlyArray<TeamworkProvider>
  selectedId?: string
  coordinatorId?: string
  suggestedId?: string
  onSelect(providerId: string): void
  children: ReactNode
}

/** 点一下按钮，挑一家 AI。清单、详情里换人和换检查的人都用它。 */
export function ProviderMenu(props: ProviderMenuProps) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)

  function choose(id: string) {
    setOpen(false)
    if (id !== props.selectedId) props.onSelect(id)
  }

  return (
    <>
      <button ref={anchor} type="button" className={props.className} aria-haspopup="menu" aria-expanded={open} aria-label={props.triggerLabel} disabled={props.disabled} onClick={() => setOpen(true)}>
        {props.children}<Icon name="chevron-down" size={15} />
      </button>
      {open && (
        <Popover compact anchor={anchor} boundary={props.alignRight ? anchor : undefined} width={props.width} label={props.label} onClose={() => setOpen(false)}>
          <PopoverCard>
            <div className="teamwork-menu-heading">{props.label}</div>
            {props.providers.map(({ id, name, logo, unavailableLabel }) => {
              const selected = id === props.selectedId
              return (
                <button key={id} type="button" role="menuitemradio" aria-checked={selected} className={classNames('xm-choice', selected && 'current')} disabled={unavailableLabel !== undefined} onClick={() => choose(id)}>
                  <ProviderBadge name={logo} />
                  <span className="teamwork-fill"><b>{name}</b>{id === props.coordinatorId && <small>主 AI</small>}</span>
                  {unavailableLabel !== undefined
                    ? <span className="xm-choice-state">{unavailableLabel}</span>
                    : id === props.suggestedId && !selected && <span className="xm-choice-state">推荐</span>}
                  {selected && <span className="xm-choice-check"><Icon name="check" size={17} /></span>}
                </button>
              )
            })}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

/** 叠在一起的几个小圆标，鼠标停上去看是哪一家。 */
export function ProviderStack({ providers }: { providers: ReadonlyArray<TeamworkProvider> }) {
  return (
    <span className="teamwork-stack">
      {providers.map(({ id, name, logo }) => <span key={id} role="img" title={name} aria-label={name}><ProviderBadge name={logo} /></span>)}
    </span>
  )
}
