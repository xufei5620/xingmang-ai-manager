import { useState } from 'react'
import { succeed, wait } from '../../fixtures/settings-sample'
import { useSteps, type Step } from '../../fixtures/settings-steps'
import { ApiKeysPage, type AccessKeySummary } from '../../pages/settings/ApiKeysPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

const sampleKeys: ReadonlyArray<AccessKeySummary> = [
  { id: 'editor', name: '编辑器', tail: '7f2a', usedLabel: '¥3.20', enabled: true },
  { id: 'team', name: '团队成员', tail: '91cd', usedLabel: '¥6.40', enabled: true },
]

interface ApiKeysScene {
  steps?: ReadonlyArray<Step>
}

function ApiKeysPreview({ data, context }: { data: ApiKeysScene; context: PreviewContext }) {
  const [keys, setKeys] = useState(sampleKeys)
  const [ownKey, setOwnKey] = useState(false)
  useSteps(data.steps)

  async function changeEnabled(id: string, enabled: boolean) {
    setKeys((current) => current.map((key) => key.id === id ? { ...key, enabled } : key))
    return { ok: true } as const
  }

  return (
    <ApiKeysPage
      keys={keys}
      onReload={context.notYet}
      onCreate={async ({ name: wanted }) => {
        await wait(120)
        const created: AccessKeySummary = { id: wanted, name: wanted, tail: 'k3d8', usedLabel: '¥0.00', enabled: true }
        setKeys((current) => [created, ...current])
        return { ok: true, key: created }
      }}
      modelScopes={[{ value: 'all', label: '全部模型' }, { value: 'text', label: '仅文本模型' }, { value: 'media', label: '仅图片与视频' }]}
      onEnable={(id) => changeEnabled(id, true)}
      onDisable={(id) => changeEnabled(id, false)}
      onDelete={async (id) => {
        setKeys((current) => current.filter((key) => key.id !== id))
        return { ok: true }
      }}
      onReveal={async (id) => ({ ok: true, secret: `sk-example-${keys.find((key) => key.id === id)?.tail ?? ''}` })}
      onCopySecret={succeed}
      onCopyAddress={succeed}
      onTest={async () => ({ ok: true, summary: '连接正常，412 毫秒' })}
      ownDeepSeekKey={{ saved: ownKey, onAdd: () => setOwnKey(true), onRemove: () => setOwnKey(false) }}
    />
  )
}

export default definePreviewPage<ApiKeysScene>({
  id: 'api-keys',
  place: 'settings',
  data: {},
  scenarios: {
    '设置_API Key': { scene: monday },
    '设置_API Key_新建': { scene: monday, data: { steps: [{ click: '新建' }, { fill: '名称', value: '翻译软件' }, { click: '90 天' }] } },
    '设置_API Key_已创建': { scene: monday, data: { steps: [{ click: '新建' }, { fill: '名称', value: '翻译软件' }, { click: '创建' }] } },
  },
  draw: (data, context) => <ApiKeysPreview data={data} context={context} />,
})
