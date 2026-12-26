import { memo, useEffect, useRef, useState } from 'react'
import { classNames } from '../../../ui/class-names'
import { Icon, type IconName } from '../../../ui/Icon'
import { Picture } from '../Picture'
import { titleHeight, type BoardNode, type BoardNodeKind } from './board-model'

const nodeIcons: Readonly<Record<BoardNodeKind, IconName>> = { image: 'image', text: 'type', video: 'video', audio: 'music', group: 'frame' }

function NodeState({ node }: { node: BoardNode }) {
  if (node.state === 'running') return <span className="canvas-node-state running" role="status" aria-label="正在生成"><Icon name="loader-circle" size={26} /></span>
  if (node.state === 'failed') return <span className="canvas-node-state"><Icon name="circle-alert" size={22} />生成失败</span>
  if (node.state === 'unconfirmed') return <span className="canvas-node-state"><Icon name="hourglass" size={22} />结果待核对</span>
  if (node.previewUrl || node.kind === 'audio' || node.state === 'planned') return null
  return <span className="canvas-node-state"><Icon name={nodeIcons[node.kind]} size={22} />{node.kind === 'video' ? '拖入视频' : '拖入图片，或在下方描述'}</span>
}

function VideoBody({ node }: { node: BoardNode }) {
  const [playing, setPlaying] = useState(false)
  if (playing && node.mediaUrl) return <video src={node.mediaUrl} controls autoPlay onEnded={() => setPlaying(false)} />
  return (
    <>
      {node.previewUrl && !node.state && <button type="button" className="canvas-play" aria-label={`播放${node.title}`} data-board-control onClick={() => setPlaying(true)}><Icon name="play" size={23} /></button>}
      {node.durationLabel && <span className="canvas-duration">{node.durationLabel}</span>}
    </>
  )
}

interface TextBodyProps {
  node: BoardNode
  editing: boolean
  onText(id: string, text: string, height: number): void
  onEditEnd(): void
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
        if (event.key === 'Escape') onEditEnd()
      }}
    />
  )
}

interface BoardNodeViewProps extends Omit<TextBodyProps, 'node'> {
  node: BoardNode
  selected: boolean
  /** 只选了这一格时才出现改大小的角。 */
  resizable: boolean
  /** 正在往这一格连线，而且连得上。 */
  receiving: boolean
}

/** 画板上的一格。拖动、连线都由画板统一接，这里只画。 */
export const BoardNodeView = memo(function BoardNodeView({ node, selected, resizable, receiving, ...text }: BoardNodeViewProps) {
  const connectable = node.kind !== 'group'
  return (
    <div
      className={classNames('canvas-node', node.kind, selected && 'selected', receiving && 'receiving', node.state)}
      style={{ left: node.x, top: node.y, width: node.width, height: node.height + titleHeight }}
      data-node={node.id}
      role="group"
      tabIndex={0}
      aria-label={`${node.title}${selected ? '，已选中' : ''}`}
    >
      <div className="canvas-node-title"><Icon name={nodeIcons[node.kind]} size={14} />{node.title}</div>
      {node.kind === 'text'
        ? <TextBody node={node} {...text} />
        : node.kind === 'group'
          ? <div className="canvas-node-group" />
          : (
            <Picture className="canvas-node-body" src={node.previewUrl}>
              {node.kind === 'video' && <VideoBody node={node} />}
              {node.kind === 'audio' && (node.mediaUrl ? <audio src={node.mediaUrl} controls data-board-control /> : <span className="canvas-node-audio"><Icon name="music" size={20} />{node.durationLabel ?? '拖入声音'}</span>)}
              <NodeState node={node} />
            </Picture>
          )}
      {connectable && <i className="canvas-port" data-port={node.id} aria-hidden="true" />}
      {resizable && <i className="canvas-resize" data-resize={node.id} aria-hidden="true" />}
    </div>
  )
})
