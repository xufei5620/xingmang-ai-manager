import { Button, SettlingButton } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { spendTitle } from './generation-options'
import { useSubmitOnceShown } from '../../ui/use-submit-once'

interface UnresolvedDialogProps {
  onCancel(): void
  /** 客户确定要新做一次，会再扣一次费。 */
  onStartNew(): void
  /** 上一次已经有说法了，是没做成，只是扣没扣费说不准：没有结果可以再查，去看用量明细。 */
  failed?: boolean
  charged?: boolean
}

/** 上一次可能已经扣了费还没查清，又点了生成：先问一句，不替客户决定再花一次钱。 */
export function UnresolvedDialog({ onCancel, onStartNew, failed, charged }: UnresolvedDialogProps) {
  const guard = useSubmitOnceShown()
  const title = charged ? '上一次已扣费，再生成一次？' : failed ? '上一次可能已经扣费，再生成一次？' : '上一次的结果还没核对清楚'
  const advice = charged ? '之前的图片没找回来。' : failed ? '上一次没有做成，请先到用量明细核对。' : '可能已经扣费。可以先点它上面的“查询结果”，查询不会再扣；'
  return (
    <Dialog label={title} width={420} className="canvas-unresolved" onClose={onCancel}>
      <h2>{title}</h2>
      <p>{advice}重新生成会再扣一次费用。</p>
      <div>
        <Button data-autofocus onClick={onCancel}>先不生成</Button>
        <SettlingButton guard={guard} variant="primary" title={spendTitle('重新生成')} onSubmit={onStartNew}>重新生成</SettlingButton>
      </div>
    </Dialog>
  )
}
