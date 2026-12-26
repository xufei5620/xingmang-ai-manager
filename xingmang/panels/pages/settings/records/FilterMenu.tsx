import { useRef, useState, type ReactNode } from 'react'
import { classNames } from '../../../ui/class-names'
import { Icon, type IconName } from '../../../ui/Icon'
import { Popover, PopoverCard } from '../../../ui/Popover'

interface FilterChipProps {
  /** 读屏软件先念它，再念当前选的是什么。 */
  name: string
  label: string
  icon?: IconName
  /** 正在起筛选作用，写成蓝色。 */
  active?: boolean
  menuWidth: number
  menu(close: () => void): ReactNode
}

export function FilterChip({ name, label, icon, active, menuWidth, menu }: FilterChipProps) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const close = () => setOpen(false)
  return (
    <>
      <button ref={button} type="button" className={classNames('rec-chip', active && 'active')} aria-haspopup="menu" aria-expanded={open} aria-label={`${name}，${label}`} onClick={() => setOpen(true)}>
        {icon && <Icon name={icon} size={16} />}
        <span className="xm-nowrap">{label}</span>
        <Icon name="chevron-down" size={15} />
      </button>
      {open && <Popover compact anchor={button} width={menuWidth} label={name} onClose={close}><PopoverCard>{menu(close)}</PopoverCard></Popover>}
    </>
  )
}

export interface ChoiceOption<TValue extends string | number | null> {
  value: TValue
  label: string
  mark?: ReactNode
}

interface ChoiceMenuProps<TValue extends string | number | null> {
  options: ReadonlyArray<ChoiceOption<TValue>>
  value: TValue
  onChoose(value: TValue): void
}

export function ChoiceMenu<TValue extends string | number | null>({ options, value, onChoose }: ChoiceMenuProps<TValue>) {
  return options.map((option) => (
    <button key={option.value} type="button" role="menuitemradio" aria-checked={option.value === value} className="xm-menu-row" onClick={() => onChoose(option.value)}>
      {option.mark}
      <span className="xm-spacer xm-nowrap">{option.label}</span>
      {option.value === value && <Icon name="check" size={16} className="xm-menu-check" />}
    </button>
  ))
}
