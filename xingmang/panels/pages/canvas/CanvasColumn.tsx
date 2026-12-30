import { ColumnEntry, ColumnHeading } from '../../app/AppLayout'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Picture } from './Picture'
import { sectionAvailable } from './features'
import type { CanvasEntry, CanvasFeatures, CanvasSection, CanvasToolEntry } from './types'

const toolGroups: ReadonlyArray<{ title: string; tools: ReadonlyArray<CanvasToolEntry> }> = [
  {
    title: '生成修改',
    tools: [
      { section: 'image', icon: 'image', label: '生成图片' },
      { section: 'edit', icon: 'wand-sparkles', label: '修改图片' },
      { section: 'kit', icon: 'shopping-bag', label: '商品套图' },
      { section: 'video', icon: 'clapperboard', label: '生成视频' },
      { section: 'upscale', icon: 'image-upscale', label: '高清放大' },
    ],
  },
  {
    title: '素材灵感',
    tools: [
      { section: 'assets', icon: 'images', label: '我的素材' },
      { section: 'prompts', icon: 'book-open-text', label: '提示词库' },
      { section: 'templates', icon: 'layout-template', label: '画布模板' },
    ],
  },
]
const recentCount = 3

/** 最近三个；正在看的、没存上的不在里面时，也列出来。 */
export function recentBoards(boards: ReadonlyArray<CanvasEntry>, currentId: string | undefined): CanvasEntry[] {
  return boards.filter(({ id, unsaved }, index) => index < recentCount || unsaved || id === currentId)
}

interface CanvasColumnProps {
  section: CanvasSection
  boardId: string | undefined
  /** 正开着的这张叫什么。还没存过的不在 `boards` 里。 */
  boardName?: string
  boards: ReadonlyArray<CanvasEntry>
  features: CanvasFeatures
  submitting?: boolean
  /** 刚进来还没打开生成页也能看到，换页后仍能在同一处重读。 */
  modelProblem?: { videoOnly: boolean; needsPreparation?: boolean; groupsIncomplete?: boolean; loading: boolean; onReload(): void }
  onOpen(section: CanvasSection): void
  onOpenBoard(id: string): void
}

export function CanvasColumn({ section, boardId, boardName = '新画布', boards, features, submitting, modelProblem, onOpen, onOpenBoard }: CanvasColumnProps) {
  const recent = recentBoards(boards, section === 'board' ? boardId : undefined)
  const unsaved = section === 'board' && !boards.some(({ id }) => id === boardId)
  return (
    <>
      <ColumnEntry icon="layout-grid" label="全部画布" selected={section === 'all'} onOpen={() => onOpen('all')} />
      {submitting && <div className="canvas-block canvas-model-problem" role="status">正在提交…</div>}
      {modelProblem && (
        <div className="canvas-block canvas-model-problem" role="status">
          <span>{modelProblem.loading ? '正在读取模型…' : modelProblem.needsPreparation ? '请在画图时点「生成」准备模型。'
            : modelProblem.groupsIncomplete ? '有一组没读到，点一下重试。'
            : modelProblem.videoOnly ? '没有读到视频模型，请检查网络后再试。' : '没有读到模型，请检查网络后再试。'}</span>
          <Button small disabled={modelProblem.loading} onClick={modelProblem.onReload}>重新读取</Button>
        </div>
      )}
      {toolGroups.map(({ title, tools }) => ({ title, tools: tools.filter((tool) => sectionAvailable(tool.section, features)) })).map(({ title, tools }) => tools.length > 0 && (
        <div key={title}>
          <ColumnHeading>{title}</ColumnHeading>
          {tools.map((tool) => <ColumnEntry key={tool.section} icon={tool.icon} label={tool.label} selected={section === tool.section} onOpen={() => onOpen(tool.section)} />)}
        </div>
      ))}
      {(recent.length > 0 || unsaved) && <ColumnHeading>最近打开</ColumnHeading>}
      {unsaved && <ColumnEntry className="canvas-recent" media={<span className="canvas-new-tile"><Icon name="frame" size={16} /></span>} label={boardName} selected onOpen={() => onOpen('board')} />}
      {recent.map((board) => <ColumnEntry key={board.id} className="canvas-recent" media={<Picture src={board.thumbnailUrl}>{!board.thumbnailUrl && <Icon name="frame" size={16} />}</Picture>} label={board.name} title={board.name} selected={section === 'board' && board.id === boardId} onOpen={() => onOpenBoard(board.id)} />)}
    </>
  )
}
