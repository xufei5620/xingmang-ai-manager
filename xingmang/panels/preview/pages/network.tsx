import { useState } from 'react'
import { NetworkPage, type NetworkPreferences } from '../../pages/settings/NetworkPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

function NetworkPreview({ context }: { context: PreviewContext }) {
  const [network, setNetwork] = useState<NetworkPreferences>({ route: 'auto', remindRestart: true, downloadSource: 'auto', certificate: null })
  return <NetworkPage preferences={network} onChange={(change) => setNetwork({ ...network, ...change })} onDiagnose={context.notYet} onAddCertificate={() => setNetwork({ ...network, certificate: { name: 'company-root.cer', expiryLabel: '有效期至 2029 年 6 月' } })} onRemoveCertificate={() => setNetwork({ ...network, certificate: null })} />
}

export default definePreviewPage({
  id: 'network',
  place: 'settings',
  data: {},
  scenarios: {
    设置_网络设置: { scene: monday },
  },
  draw: (_, context) => <NetworkPreview context={context} />,
})
