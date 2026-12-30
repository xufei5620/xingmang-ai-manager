import { useState } from 'react'
import type { CanvasOutput, CanvasTurn } from '../../../../core/canvas-contract'
import { Button, IconButton } from '../../../ui/controls'
import { Dialog } from '../../../ui/Dialog'
import { Icon } from '../../../ui/Icon'
import { useSubmitOnce } from '../../../ui/use-submit-once'
import { checkedPictureCharge, pictureReceipt } from '../picture-receipt'

interface GenerationHistoryProps {
  turns: readonly CanvasTurn[]
  picture(assetId: string): string | undefined
  onCheck(turnId: string, outputId: string, checkCharge?: true): Promise<void>
  onDownload(assetId: string): void
  onAddToBoard(assetId: string): void
}

const batch = 12

function statusOf(output: CanvasOutput): string {
  switch (output.status) {
    case 'queued': return '排队中'
    case 'running': return '正在生成'
    case 'unsaved': return output.customerMessage ?? '图片还没有存下来，重新保存不会再扣费'
    case 'unconfirmed': return output.customerMessage ?? '结果待核对，查询不会再扣费'
    case 'done': return '已生成'
    case 'insufficient-balance': return '余额不足'
    case 'rejected': return '内容未通过审核'
    case 'failed': {
      const charge = checkedPictureCharge(output)
      if (charge) return pictureReceipt(charge, output.customerMessage)
      return output.cancelled ? '已取消' : '生成失败'
    }
  }
}

/** 只取原来那一张。即使格子已删、原图暂时读不到，这里也不需要重新生成。 */
function HistoryOutput({ turnId, output, position, picture, onDownload, onAddToBoard, onCheck }: Omit<GenerationHistoryProps, 'turns'> & { turnId: string; output: CanvasOutput; position: number }) {
  const { status, assetId, outputId } = output
  const [checking, setChecking] = useState(false)
  const once = useSubmitOnce()
  const url = assetId ? picture(assetId) : undefined
  async function check() {
    setChecking(true)
    try { await onCheck(turnId, outputId, status === 'unconfirmed' ? true : undefined) } finally { setChecking(false) }
  }
  return (
    <div className="canvas-record">
      {url ? <img src={url} alt={`第 ${position} 张`} /> : <span className="xm-number">{position}</span>}
      <span role="status">{statusOf(output)}</span>
      {assetId && <Button small onClick={() => once(() => onDownload(assetId))}>下载</Button>}
      {assetId && status === 'done' && <Button small onClick={() => once(() => onAddToBoard(assetId))}>添加到画布</Button>}
      {(status === 'unsaved' || status === 'unconfirmed') && (
        <Button small variant="primary" disabled={checking} onClick={() => void check()}>{checking ? '正在核对…' : status === 'unsaved' ? '重新保存' : '查询结果'}</Button>
      )}
    </div>
  )
}

export function GenerationHistory({ turns, onAddToBoard, ...actions }: GenerationHistoryProps) {
  const [limit, setLimit] = useState(0)
  if (turns.length === 0) return null
  const pending = turns.some((turn) => turn.outputs.some(({ status }) => status === 'unsaved' || status === 'unconfirmed'))
  const close = () => setLimit(0)
  return (
    <>
      <Button className="canvas-records-open" aria-label="生成记录" aria-haspopup="dialog" title={pending ? '生成记录里还有图片待保存或核对' : '生成记录'} onClick={() => setLimit(batch)}>
        <Icon name="history" size={16} /><span>生成记录</span>{pending && <i />}
      </Button>
      {limit > 0 && (
        <Dialog label="生成记录" width={540} className="canvas-records" onClose={close} closeOnScrim>
          <header><h2>生成记录</h2><IconButton data-autofocus label="关闭" icon="x" onClick={close} /></header>
          {turns.slice(-limit).reverse().map(({ turnId, prompt, outputs, createdAt }) => (
            <section key={turnId}>
              <h3 title={prompt}>{prompt || '修改图片'}</h3>
              <time dateTime={createdAt}>{new Date(createdAt).toLocaleString('zh-CN')}</time>
              {outputs.map((output, index) => (
                <HistoryOutput key={output.outputId} output={output} turnId={turnId} position={index + 1} {...actions} onAddToBoard={(id) => { close(); onAddToBoard(id) }} />
              ))}
            </section>
          ))}
          {limit < turns.length && <Button onClick={() => setLimit(limit + batch)}>查看更多</Button>}
        </Dialog>
      )}
    </>
  )
}
