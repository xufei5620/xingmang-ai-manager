import { Button } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { spendTitle } from './generation-options'
import { useSubmitOnceShown } from './use-submit-once'

interface UnresolvedDialogProps {
  onCancel(): void
  /** 客户确定要新做一次，会再扣一次费。 */
  onStartNew(): void
}

/** 上一次可能已经扣了费还没查清，又点了生成：先问一句，不替客户决定再花一次钱。 */
export function UnresolvedDialog({ onCancel, onStartNew }: UnresolvedDialogProps) {
  const once = useSubmitOnceShown()
  return (
    <Dialog label="上一次的结果还没核对清楚" width={420} className="canvas-unresolved" onClose={onCancel}>
      <h2>上一次的结果还没核对清楚</h2>
      <p>可能已经扣费。可以先点那一张上的“查询结果”，查询不会再扣；重新生成会再扣一次费用。</p>
      <div>
        <Button data-autofocus onClick={onCancel}>先不生成</Button>
        {/* 不用 disabled：那样 Tab 会跳过它，读屏也念不到。 */}
        <Button variant="primary" title={spendTitle('重新生成')} aria-disabled={!once.ready || undefined} onClick={(event) => once.submit(event, onStartNew)}>重新生成</Button>
      </div>
    </Dialog>
  )
}
