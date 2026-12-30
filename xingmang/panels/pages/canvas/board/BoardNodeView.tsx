import { memo, useEffect, useRef } from 'react'
import { classNames } from '../../../ui/class-names'
import { Button } from '../../../ui/controls'
import { Icon, type IconName } from '../../../ui/Icon'
import { isImeComposing } from '../../../ui/ime'
import { chargeLabel, spendTitle } from '../generation-options'
import { Picture } from '../Picture'
import { useSubmitOnce } from '../../../ui/use-submit-once'
import { CancelledPicture, rejectedPromptTitle } from '../OutputTile'
import { VideoPlayer } from '../VideoPlayer'
import { maximumNodeText, titleHeight, type BoardNode, type BoardNodeKind } from './board-model'

const nodeIcons: Readonly<Record<BoardNodeKind, IconName>> = { image: 'image', text: 'type', video: 'video', audio: 'music', group: 'frame' }

/** 这几个都不随画板重画而换，几百格才不用跟着一起画。 */
export interface BoardNodeHandlers {
  onText(id: string, text: string, height: number): void
  onEditEnd(): void
  onRetry(id: string): void
  onRetryPicture?(assetId: string): void
  onEditPrompt(id: string): void
  onCancel(id: string): void
  onCheck(id: string, checkCharge?: true): void
  blocked: boolean
}

function NodeState({ node, blocked, onRetry, onRetryPicture, onEditPrompt, onCheck, onCancel }: Pick<BoardNodeHandlers, 'blocked' | 'onRetry' | 'onRetryPicture' | 'onEditPrompt' | 'onCheck' | 'onCancel'> & { node: BoardNode }) {
  const once = useSubmitOnce()
  // 重试刚送出就能取消排队，只有重复点取消才拦。
  const cancelOnce = useSubmitOnce()
  if (node.awaitingTurn) return <span className="canvas-node-state" role="status">正在核对生成状态</span>
  if (node.state === 'queued') {
    return <span className="canvas-node-state" role="status"><b>排队中</b><Button small data-board-control title="取消排队不扣费" onClick={() => cancelOnce(() => onCancel(node.id))}>取消排队</Button></span>
  }
  if (node.state === 'running') return <span className="canvas-node-state running" role="status"><Icon name="loader-circle" size={22} /><span>已提交，做好后扣费</span></span>
  if (node.state === 'cancelled') {
    return <span className="canvas-node-state" role="status"><CancelledPicture blocked={blocked} onRetry={() => onRetry(node.id)} /></span>
  }
  if (node.state === 'failed' || node.state === 'rejected') {
    const rejected = node.state === 'rejected'
    const reason = rejected ? rejectedPromptTitle : node.failureMessage || '生成失败'
    return (
      <span className="canvas-node-state problem" role="status">
        <b title={reason}>{reason}</b>
        <small>{chargeLabel(node.charge ?? 'unknown')}</small>
        {rejected
          ? <Button small data-board-control onClick={() => onEditPrompt(node.id)}>改描述</Button>
          : <Button small data-board-control title={spendTitle('按原描述重做这一张')} disabled={blocked} onClick={() => once(() => onRetry(node.id))}>重试</Button>}
      </span>
    )
  }
  if (node.state === 'unconfirmed' && node.unsaved) {
    return <span className="canvas-node-state problem"><b>图片没有存下来</b><small>已经生成并扣费，重新保存不会再扣</small><Button small data-board-control onClick={() => once(() => onCheck(node.id))}>重新保存</Button></span>
  }
  if (node.state === 'unconfirmed') {
    return <span className="canvas-node-state problem"><b>结果待核对</b><small>{node.failureMessage ?? '可能已扣费，查询不会再扣'}</small><Button small data-board-control onClick={() => once(() => onCheck(node.id, true))}>查询结果</Button></span>
  }
  if (node.previewUrl || node.kind === 'audio' || node.state === 'planned') return null
  if (node.pictureProblem === 'elsewhere') return <span className="canvas-node-state problem"><b>{node.kind === 'video' ? '视频' : '图片'}在原来的素材文件夹里</b><small>那块硬盘接回来后自动显示</small></span>
  if (node.pictureProblem === 'missing') return <span className="canvas-node-state problem"><b>没有找到{node.kind === 'video' ? '这段视频' : '这张图片'}</b></span>
  const { assetId } = node
  if (assetId && node.pictureProblem === 'unreadable') {
    return (
      <span className="canvas-node-state problem" role="status">
        <b>{node.kind === 'video' ? '视频' : '图片'}读取失败</b>
        {onRetryPicture && <Button small data-board-control onClick={() => onRetryPicture(assetId)}>重新读取</Button>}
      </span>
    )
  }
  if (assetId) return <span className="canvas-node-state" role="status">正在读取{node.kind === 'video' ? '视频' : '图片'}</span>
  return <span className="canvas-node-state"><Icon name={nodeIcons[node.kind]} size={22} />{node.kind === 'video' ? '拖入视频' : '拖入图片，或在下方描述'}</span>
}

interface TextBodyProps extends Pick<BoardNodeHandlers, 'onText' | 'onEditEnd'> {
  node: BoardNode
  editing: boolean
}

function TextBody({ node, editing, onText, onEditEnd }: TextBodyProps) {
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!editing) return
    field.current?.focus()
    field.current?.select()
  }, [editing])
  if (!editing) return <div className="canvas-node-text">{node.text || <span>双击输入文字</span>}</div>
  return (
    <textarea
      ref={field}
      className="canvas-node-text"
      aria-label="文字内容"
      data-board-control
      maxLength={maximumNodeText}
      value={node.text ?? ''}
      onChange={(event) => {
        event.target.style.height = '0'
        const height = Math.max(43, event.target.scrollHeight)
        event.target.style.height = ''
        onText(node.id, event.target.value, height)
      }}
      onBlur={onEditEnd}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key === 'Escape' && !isImeComposing(event.nativeEvent)) onEditEnd()
      }}
    />
  )
}

interface BoardNodeViewProps extends BoardNodeHandlers {
  node: BoardNode
  editing: boolean
  selected: boolean
  tabStop: boolean
  /** 只选了这一格时才出现改大小的角。 */
  resizable: boolean
  /** 正在往这一格连线，而且连得上。 */
  receiving: boolean
}

/** 画板上的一格。拖动、连线都由画板统一接，这里只画。 */
export const BoardNodeView = memo(function BoardNodeView({ node, selected, tabStop, resizable, receiving, editing, onText, onEditEnd, ...recovery }: BoardNodeViewProps) {
  const connectable = node.kind !== 'group'
  return (
    <div
      className={classNames('canvas-node', node.kind, selected && 'selected', receiving && 'receiving', node.state)}
      style={{ left: node.x, top: node.y, width: node.width, height: node.height + titleHeight }}
      data-node={node.id}
      role="group"
      tabIndex={tabStop ? 0 : -1}
      aria-label={`${node.title}${selected ? '，已选中' : ''}`}
    >
      <div className="canvas-node-title"><Icon name={nodeIcons[node.kind]} size={14} />{node.title}</div>
      {node.kind === 'text'
        ? <TextBody node={node} editing={editing} onText={onText} onEditEnd={onEditEnd} />
        : node.kind === 'group'
          ? <div className="canvas-node-group" />
          : (
            <Picture className="canvas-node-body" src={node.previewUrl}>
              {node.kind === 'video' && node.previewUrl && !node.state && <VideoPlayer key={node.mediaUrl} board label={`播放${node.title}`} src={node.mediaUrl} durationLabel={node.durationLabel} />}
              {node.kind === 'audio' && (node.mediaUrl ? <audio src={node.mediaUrl} controls data-board-control /> : <span className="canvas-node-audio"><Icon name="music" size={20} />{node.durationLabel ?? '拖入声音'}</span>)}
              <NodeState node={node} {...recovery} />
            </Picture>
          )}
      {connectable && <i className="canvas-port" data-port={node.id} aria-hidden="true" />}
      {resizable && <i className="canvas-resize" data-resize={node.id} aria-hidden="true" />}
    </div>
  )
})
