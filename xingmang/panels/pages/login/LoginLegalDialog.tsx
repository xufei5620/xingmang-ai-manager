import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { Segmented } from '../../ui/controls'
import type { LoginLegalDocument } from './types'

interface LoginLegalDialogProps {
  readonly documents: ReadonlyArray<LoginLegalDocument>
  readonly activeId: LoginLegalDocument['id']
  onSelect(id: LoginLegalDocument['id']): void
  onClose(): void
}

export function LoginLegalDialog({ documents, activeId, onSelect, onClose }: LoginLegalDialogProps) {
  const active = documents.find((doc) => doc.id === activeId) ?? documents[0]
  if (!active) return null

  return (
    <Dialog label={active.title} width={680} topPercent={110 / 9} className="login-legal-dialog" closeOnScrim onClose={onClose}>
      <button type="button" className="login-legal-close" title="关闭 Esc" aria-label="关闭" onClick={onClose}>
        <Icon name="x" size={19} />
      </button>
      <div className="login-legal-header">
        <Segmented
          label="服务条款与隐私政策"
          options={documents.map((doc) => ({ value: doc.id, label: doc.title }))}
          value={active.id}
          onChange={onSelect}
        />
      </div>
      <div className="login-legal-body">
        <ScrollArea>
          <div className="login-legal-content">
            {active.sections.map((section) => (
              <div key={section.heading}>
                <h3>{section.heading}</h3>
                <p>{section.body}</p>
              </div>
            ))}
            <p className="login-legal-updated">{active.updatedLabel}</p>
          </div>
        </ScrollArea>
      </div>
    </Dialog>
  )
}
