import { Button } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { ExtensionArtwork } from './ExtensionArtwork'
import type { BundlePlan } from './plugins-state'

interface LookFirstDialogProps {
  entries: BundlePlan['toLook']
  onOpen(itemId: string): void
  onClose(): void
}

/** 成套添加时要先看的那几个：写明为什么，点开详情看过再加。加完一个回到这里接着看下一个。 */
export function LookFirstDialog({ entries, onOpen, onClose }: LookFirstDialogProps) {
  return (
    <Dialog label="需要单独添加" width={520} className="plugins-look-first" closeOnScrim onClose={onClose}>
      <h2>以下 {entries.length} 项需要单独添加</h2>
      <div className="plugins-look">
        {entries.map(({ item, reason }) => (
          <button key={item.id} type="button" onClick={() => onOpen(item.id)}>
            <ExtensionArtwork art={item.art} size={40} />
            <span className="plugins-look-text"><b>{item.name}</b><small>{reason}</small></span>
            <Icon name="chevron-right" size={18} />
          </button>
        ))}
      </div>
      <div className="xm-dialog-actions"><Button data-autofocus onClick={onClose}>关闭</Button></div>
    </Dialog>
  )
}
