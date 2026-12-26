import type { GroupChatMemberOption } from '../../../core/group-chat-contract'
import { classNames } from '../../ui/class-names'
import { Icon } from '../../ui/Icon'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { logoOf } from './group-chat-state'

interface MemberPickerProps {
  members: ReadonlyArray<GroupChatMemberOption>
  chosenIds: ReadonlyArray<string>
  /** 新建时带名字，接着改时只有图标。 */
  named?: boolean
  onChange(providerIds: ReadonlyArray<string>): void
}

export function MemberPicker({ members, chosenIds, named, onChange }: MemberPickerProps) {
  return (
    <div className={classNames('group-chat-picker', named && 'named')} role="group" aria-label="选择 AI">
      {members.map(({ providerId, displayName, available, unavailableReason }) => {
        const chosen = available && chosenIds.includes(providerId)
        const logo = logoOf(providerId)
        return (
          <button
            key={providerId}
            type="button"
            role="checkbox"
            aria-checked={chosen}
            aria-label={displayName}
            title={unavailableReason === null ? displayName : `${displayName}，${unavailableReason}`}
            disabled={!available}
            onClick={() => onChange(chosen ? chosenIds.filter((id) => id !== providerId) : [...chosenIds, providerId])}
          >
            {logo && <ProviderLogo name={logo} size={named ? 20 : 19} />}
            {named && <span>{displayName}</span>}
            {named && unavailableReason !== null && <small>{unavailableReason}</small>}
            <i><Icon name="check" size={11} /></i>
          </button>
        )
      })}
    </div>
  )
}
