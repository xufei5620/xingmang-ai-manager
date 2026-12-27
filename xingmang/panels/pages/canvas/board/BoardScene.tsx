import { memo, useMemo } from 'react'
import { edgePath, inputPort, layoutEdges, outputPort, type BoardDocument, type BoardNode } from './board-model'
import { BoardNodeView, type BoardNodeHandlers } from './BoardNodeView'

const BoardEdges = memo(function BoardEdges({ document, selected }: { document: BoardDocument; selected: ReadonlySet<string> }) {
  const lines = useMemo(() => layoutEdges(document), [document])
  const sources = new Set(document.edges.map(({ from }) => from))
  const targets = new Set(document.edges.map(({ to }) => to))
  return (
    <svg className="canvas-edges" width="1" height="1" aria-hidden="true">
      {lines.map((line) => {
        const path = edgePath(line)
        return <g key={line.id} data-edge={line.id} className={selected.has(line.id) ? 'selected' : undefined}><path className="hit" d={path} /><path d={path} /></g>
      })}
      {document.nodes.filter(({ id }) => sources.has(id)).map((node) => <circle key={`out-${node.id}`} cx={outputPort(node).x} cy={outputPort(node).y} r="4.5" />)}
      {document.nodes.filter(({ id }) => targets.has(id)).map((node) => <circle key={`in-${node.id}`} cx={inputPort(node).x} cy={inputPort(node).y} r="4.5" />)}
    </svg>
  )
})

interface BoardSceneProps extends BoardNodeHandlers {
  document: BoardDocument
  selected: ReadonlySet<string>
  /** Tab 键停在哪一格。几百格只占一站，进来以后用方向键走。 */
  tabStopId: string | undefined
  resizableId: string | undefined
  receivingId: string | undefined
  editingId: string | undefined
}

/** 画板上的全部内容。平移、缩放只动外面那一层，这里不用重画。 */
export const BoardScene = memo(function BoardScene({ document, selected, tabStopId, resizableId, receivingId, editingId, ...handlers }: BoardSceneProps) {
  function draw(node: BoardNode) {
    return <BoardNodeView key={node.id} node={node} selected={selected.has(node.id)} tabStop={node.id === tabStopId} resizable={node.id === resizableId} receiving={node.id === receivingId} editing={node.id === editingId} {...handlers} />
  }
  return (
    <>
      {document.nodes.filter(({ kind }) => kind === 'group').map(draw)}
      <BoardEdges document={document} selected={selected} />
      {document.nodes.filter(({ kind }) => kind !== 'group').map(draw)}
    </>
  )
})
