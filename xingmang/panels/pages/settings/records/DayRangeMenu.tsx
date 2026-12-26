import { useState } from 'react'
import { classNames } from '../../../ui/class-names'
import { IconButton } from '../../../ui/controls'
import { buildCalendarMonth, countMonthsBack, dayRangePresets, describeDay, describeDayRange, resolveDayRange, type Day, type DayRange } from './calendar'
import { FilterChip } from './FilterMenu'

interface DayRangeMenuProps {
  range: DayRange
  today: Day
  /** 最早能选到哪一天。 */
  earliest: Day
  allowAll?: boolean
  onChange(range: DayRange): void
}

const weekdayInitials = ['一', '二', '三', '四', '五', '六', '日']

export function DayRangeMenu({ range, today, earliest, allowAll, onChange }: DayRangeMenuProps) {
  const [monthsBack, setMonthsBack] = useState(0)
  /** 点了第一天、还没点第二天。 */
  const [pickedStart, setPickedStart] = useState<Day | null>(null)
  const month = buildCalendarMonth(today, monthsBack)
  const span = resolveDayRange(range, today)

  function pick(day: Day) {
    if (pickedStart === null) {
      setPickedStart(day)
      return
    }
    onChange(day < pickedStart ? { from: day, to: pickedStart } : { from: pickedStart, to: day })
  }

  function dayClass(day: Day): string {
    if (pickedStart !== null) return classNames(day === pickedStart && 'edge')
    if (!span) return ''
    const single = span.from === span.to
    return classNames(
      (day === span.from || day === span.to) && 'edge',
      day > span.from && day < span.to && 'inside',
      !single && day === span.from && 'first',
      !single && day === span.to && 'last',
    )
  }

  return (
    <div className="rec-days">
      <div className="rec-day-presets">
        {dayRangePresets.filter((preset) => preset !== 'all' || allowAll).map((preset) => {
          const chosen = 'preset' in range && range.preset === preset
          return <button key={preset} type="button" role="menuitemradio" aria-checked={chosen} className="xm-menu-row" onClick={() => onChange({ preset })}>{describeDayRange({ preset })}</button>
        })}
      </div>
      <div className="rec-month">
        <div className="rec-month-title">
          <b>{month.year} 年 {month.month} 月</b>
          <IconButton icon="chevron-left" iconSize={17} label="上个月" disabled={monthsBack >= countMonthsBack(earliest, today)} onClick={() => setMonthsBack(monthsBack + 1)} />
          <IconButton icon="chevron-right" iconSize={17} label="下个月" disabled={monthsBack === 0} onClick={() => setMonthsBack(monthsBack - 1)} />
        </div>
        <div className="rec-month-days">
          {weekdayInitials.map((name) => <span key={name}>{name}</span>)}
          {Array.from({ length: month.leadingBlanks }, (_, index) => <span key={`blank-${index}`} />)}
          {month.days.map((day) => (
            <button key={day} type="button" className={dayClass(day)} aria-label={describeDay(day)} disabled={day > today || day < earliest} onClick={() => pick(day)}>
              {Number(day.slice(8, 10))}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

export function DayRangeChip(props: DayRangeMenuProps) {
  return (
    <FilterChip
      name="时间"
      label={describeDayRange(props.range)}
      icon="calendar-days"
      menuWidth={474}
      menu={(close) => <DayRangeMenu {...props} onChange={(range) => { close(); props.onChange(range) }} />}
    />
  )
}
