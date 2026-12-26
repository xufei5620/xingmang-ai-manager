import { Button } from '../../ui/controls'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { InstallProgress } from './InstallProgress'
import { joinName } from './install-copy'
import type { InstallTarget } from './types'
import { usePendingAction } from './use-pending-action'
import './first-run.css'

interface InstallOthersStripProps {
  /** 这次分工里还没装的几家。一家都不缺就不显示。 */
  missing: ReadonlyArray<InstallTarget>
  installing?: { name: string; percent: number | null }
  onInstall(): void | Promise<void>
}

/** 任务清单底下那一条。只有客户点了才装，不点就用已经装好的那一家做。 */
export function InstallOthersStrip({ missing, installing, onInstall }: InstallOthersStripProps) {
  const { pending, run } = usePendingAction()
  if (missing.length === 0) return null
  const title = installing && joinName('正在安装', installing.name)
  return (
    <div className="first-run-others">
      <span className="first-run-others-logos">{missing.map(({ id, name, logo }) => <span key={id} title={name}><ProviderLogo name={logo} size={16} onLight /></span>)}</span>
      {installing && title ? (
        <>
          <span role="status">{title}</span>
          <InstallProgress label={title} percent={installing.percent} />
          {installing.percent !== null && <span className="first-run-percent xm-number">{installing.percent}%</span>}
        </>
      ) : (
        <>
          <span className="first-run-others-text">安装后可由多个 AI 同时执行并互相检查</span>
          <Button aria-disabled={pending || undefined} onClick={() => run(onInstall)}>安装</Button>
        </>
      )}
    </div>
  )
}
