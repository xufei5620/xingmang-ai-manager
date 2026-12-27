import { IconButton } from '../../ui/controls'
import { showTime } from './mail-view'

export function TimeStepper({ time, hideTime, onStep }: { time: string; hideTime?: boolean; onStep(minutes: number): void }) {
  return (
    <span className="mail-stepper">
      <IconButton icon="minus" iconSize={16} label="提前 30 分钟" onClick={() => onStep(-30)} />
      {!hideTime && <b aria-live="polite">{showTime(time)}</b>}
      <IconButton icon="plus" iconSize={16} label="推后 30 分钟" onClick={() => onStep(30)} />
    </span>
  )
}
