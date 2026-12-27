import type { RemoteControlDomainService } from '../../../core/remote-control-contract'
import { PhoneRemote } from '../../pages/phone/PhoneRemote'
import type { UiDomainApi } from '../bridge'
import { defineHostPage, type HostPageProps } from './define'

declare module '../bridge' {
  interface UiDomainApis { readonly remoteControl: UiDomainApi<RemoteControlDomainService> }
}

/** 读快照、收推送、弹窗都在 PhoneRemote 里，换了登录它会用新的那份重读。 */
function PhoneHostPage({ domains, openFeatures, showToast, navigate }: HostPageProps<'remoteControl'>) {
  const from = openFeatures.has('apps') ? 'apps' : 'home'
  return (
    <PhoneRemote
      service={domains.remoteControl}
      back={{ label: from === 'apps' ? '应用中心' : '首页', onBack: () => navigate(from) }}
      onProblem={(text) => showToast({ text })}
    />
  )
}

export const phonePage = defineHostPage({
  id: 'phone',
  requires: ['remoteControl'],
  entry: { label: '手机遥控', icon: 'smartphone' },
  Page: PhoneHostPage,
})
