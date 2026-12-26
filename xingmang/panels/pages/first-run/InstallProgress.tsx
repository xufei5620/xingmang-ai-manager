import { classNames } from '../../ui/class-names'

/** 工具没报进度时 percent 是 null：来回走，不写数字，也不让读屏软件念一个编出来的数。 */
export function InstallProgress({ label, percent }: { label: string; percent: number | null }) {
  return (
    <span
      className={classNames('first-run-progress', percent === null && 'indeterminate')}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
    >
      <i style={percent === null ? undefined : { width: `${percent}%` }} />
    </span>
  )
}
