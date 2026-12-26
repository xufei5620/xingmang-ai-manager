import type { SettingsSectionId } from '../../../app/settings'
import { SettingsCard, SettingsPage, SettingsRow } from '../../../pages/settings/SettingsLayout'
import { Button } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'

/** 还没读到，或者没读出来。 */
export function SettingsState({ section, failure, onRetry }: { section: SettingsSectionId; failure?: string; onRetry(): void }) {
  return (
    <SettingsPage section={section}>
      <SettingsCard>
        {failure === undefined
          ? <SettingsRow title={<span role="status">正在读取</span>} />
          : <SettingsRow title={<span role="alert">{failure}</span>}><Button onClick={onRetry}><Icon name="refresh-cw" size={16} />重试</Button></SettingsRow>}
      </SettingsCard>
    </SettingsPage>
  )
}
