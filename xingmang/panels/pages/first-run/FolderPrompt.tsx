import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { usePendingAction } from './use-pending-action'
import './first-run.css'

interface FolderPromptProps {
  /** 例如“选择经营数据所在的文件夹”。 */
  title: string
  onChooseFolder(): void | Promise<void>
  /** 带了示例数据的任务才给，没有就只有“选择文件夹”。 */
  sample?: { label: string; onUse(): void | Promise<void> }
}

/** 这件事要读客户的文件，但没说是哪些：先问，不去翻电脑。 */
export function FolderPrompt({ title, onChooseFolder, sample }: FolderPromptProps) {
  const { pending, run } = usePendingAction()
  return (
    <div className="first-run-card">
      <b>{title}</b>
      <span className="first-run-card-buttons spaced">
        <Button variant="primary" aria-disabled={pending || undefined} onClick={() => run(onChooseFolder)}><Icon name="folder-open" size={16} />选择文件夹</Button>
        {sample && <Button aria-disabled={pending || undefined} onClick={() => run(sample.onUse)}>{sample.label}</Button>}
      </span>
    </div>
  )
}
