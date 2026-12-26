import { useEffect, useState } from 'react'
import { createSamplePhoneService, phoneSample, type SamplePhoneService } from '../../fixtures/phone'
import type { RemoteControlSnapshot } from '../../../core/remote-control-contract'
import { PhoneRemote } from '../../pages/phone/PhoneRemote'
import { definePreviewPage, type PreviewContext } from '../preview-page'

declare global {
  interface Window {
    /** 界面稿没画的那些状态由手机那头触发，浏览器用例从这里往前推。 */
    phonePreview?: SamplePhoneService
  }
}

function PhonePreview({ sample, context }: { sample: RemoteControlSnapshot; context: PreviewContext }) {
  const [phone] = useState(() => createSamplePhoneService(sample))
  useEffect(() => {
    window.phonePreview = phone
    return () => { delete window.phonePreview }
  }, [phone])
  return <PhoneRemote service={phone.service} back={context.back} onProblem={(text) => context.notify({ text })} />
}

export default definePreviewPage<RemoteControlSnapshot>({
  id: 'phone',
  place: 'main',
  data: phoneSample,
  scenarios: { 应用5_手机遥控: {} },
  draw: (sample, context) => <PhonePreview sample={sample} context={context} />,
})
