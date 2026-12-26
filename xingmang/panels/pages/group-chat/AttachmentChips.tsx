import { Icon } from '../../ui/Icon'
import type { ComposerAttachment } from '../home/types'

/** 加了什么都看得见、能拿掉，发出去的就是这几样。 */
export function AttachmentChips({ attachments, onChange }: { attachments: ReadonlyArray<ComposerAttachment>; onChange(attachments: ReadonlyArray<ComposerAttachment>): void }) {
  if (attachments.length === 0) return null
  return (
    <div className="composer-attachments">
      {attachments.map(({ id, name, icon }) => (
        <span key={id}><Icon name={icon} size={15} /><span className="xm-nowrap">{name}</span><button type="button" title="移除" aria-label={`移除 ${name}`} onClick={() => onChange(attachments.filter((attachment) => attachment.id !== id))}><Icon name="x" size={13} /></button></span>
      ))}
    </div>
  )
}
