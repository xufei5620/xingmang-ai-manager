import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'

export interface MissingExtras {
  readonly text: string
  readonly choices?: readonly { label: string; onChoose(): void }[]
  onDismiss(): void
}

/** 字还在、当时选好的附件之类没留住。照着发就跟原来想的不一样，所以一直写着，等客户重新选了或者说知道了。 */
export function MissingNotice({ missing }: { missing: MissingExtras | undefined }) {
  if (!missing) return null
  return (
    <div className="composer-notice missing" role="status">
      <Icon name="info" size={15} />
      <span>{missing.text}</span>
      {missing.choices?.map(choice => <Button key={choice.label} small onClick={choice.onChoose}>{choice.label}</Button>)}
      <Button variant="quiet" small onClick={missing.onDismiss}>知道了</Button>
    </div>
  )
}
