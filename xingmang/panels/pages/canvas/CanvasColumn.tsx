import { ColumnEntry, ColumnHeading } from '../../app/AppLayout'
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
  onOpen(section: CanvasSection): void
  onOpenBoard(id: string): void
}

export function CanvasColumn({ section, boardId, boardName = '新画布', boards, features, onOpen, onOpenBoard }: CanvasColumnProps) {
  const recent = recentBoards(boards, section === 'board' ? boardId : undefined)
  const unsaved = section === 'board' && !boards.some(({ id }) => id === boardId)
  return (
    <>
      <ColumnEntry icon="layout-grid" label="全部画布" selected={section === 'all'} onOpen={() => onOpen('all')} />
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
