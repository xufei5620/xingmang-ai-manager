import { IconButton } from '../../ui/controls'
import { showTime, stepDailyTime } from './mail-view'

export function TimeStepper({ time, hideTime, onChange }: { time: string; hideTime?: boolean; onChange(time: string): void }) {
  return (
    <span className="mail-stepper">
      <IconButton icon="minus" iconSize={16} label="提前 30 分钟" onClick={() => onChange(stepDailyTime(time, -30))} />
      {!hideTime && <b aria-live="polite">{showTime(time)}</b>}
      <IconButton icon="plus" iconSize={16} label="推后 30 分钟" onClick={() => onChange(stepDailyTime(time, 30))} />
    </span>
  )
}
