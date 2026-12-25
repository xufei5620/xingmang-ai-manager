import type { ReactNode } from 'react'
import type { QuickStartItem } from '../pages/home/types'
import { Button } from '../ui/controls'
import { Dialog } from '../ui/Dialog'
import { Icon } from '../ui/Icon'

interface NewConversationDialogProps {
  /** 跟首页用同一个输入框。 */
  composer: ReactNode
  suggestions: ReadonlyArray<QuickStartItem>
  onSuggestion(item: QuickStartItem): void
  onClose(): void
}

export function NewConversationDialog({ composer, suggestions, onSuggestion, onClose }: NewConversationDialogProps) {
  return (
    <Dialog bare label="新建对话" width={840} topPercent={25.12} className="xm-new-conversation" closeOnScrim onClose={onClose}>
      <h1>新建对话</h1>
      {composer}
      <div className="xm-new-conversation-ideas">
        {suggestions.map((item) => <Button key={item.id} onClick={() => onSuggestion(item)}><Icon name={item.icon} size={16} />{item.title}</Button>)}
      </div>
    </Dialog>
  )
}
