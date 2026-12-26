import { useState } from 'react'
import { sampleBundles, samplePlugins, sampleSkills } from '../../fixtures/plugins'
import { PluginsPage, type PluginsPageProps } from '../../pages/plugins/PluginsPage'
import type { ExtensionItem } from '../../pages/plugins/types'
import { definePreviewPage, type PreviewContext } from '../preview-page'

interface PluginsPreviewData extends Pick<PluginsPageProps, 'initialTab' | 'initialItemId'> {
  /** 换掉几个示例里的内容，例如加上添加前要看的话。 */
  changes?: Readonly<Record<string, Partial<ExtensionItem>>>
  /** 连接服务的请求抛错。 */
  connectFails?: boolean
}

function PluginsPreview({ data: { changes = {}, connectFails, ...page }, context }: { data: PluginsPreviewData; context: PreviewContext }) {
  const [items, setItems] = useState<ReadonlyArray<ExtensionItem>>(() => [...samplePlugins, ...sampleSkills].map((item) => ({ ...item, ...changes[item.id] })))

  function change(ids: ReadonlyArray<string>, update: (item: ExtensionItem) => ExtensionItem) {
    setItems((current) => current.map((item) => ids.includes(item.id) ? update(item) : item))
  }

  function add(ids: ReadonlyArray<string>) {
    change(ids, (item) => ({
      ...item,
      installs: [...item.installs, ...item.addsTo.map((toolName) => ({ id: `${toolName}:${item.id}`, toolName, enabled: true, canToggle: true, canRemove: true }))],
      addsTo: [],
    }))
    context.notify({ text: '已添加' })
  }

  return (
    <PluginsPage
      {...page}
      state={{ status: 'ready', items, bundles: sampleBundles, problems: [] }}
      onReload={context.notYet}
      onAdd={(id) => add([id])}
      onAddTogether={add}
      onToggle={(id, installIds, enabled) => change([id], (item) => ({ ...item, installs: item.installs.map((install) => installIds.includes(install.id) ? { ...install, enabled } : install) }))}
      onRemove={(id, installIds) => {
        change([id], (item) => {
          const removed = item.installs.filter((install) => installIds.includes(install.id))
          return { ...item, installs: item.installs.filter((install) => !removed.includes(install)), addsTo: [...item.addsTo, ...removed.map(({ toolName }) => toolName)] }
        })
        context.notify({ text: '已移除' })
      }}
      onUseExample={context.notYet}
      onCreateByConversation={context.notYet}
      onImportFolder={context.notYet}
      onImportArchive={context.notYet}
      onConnectServer={async () => {
        if (connectFails) throw new Error('no reply')
        context.notify({ text: '已连接' })
        return null
      }}
    />
  )
}

export default definePreviewPage<PluginsPreviewData>({
  id: 'skills',
  place: 'main',
  data: {},
  scenarios: {
    技能插件: {},
    技能插件_详情: { data: { initialItemId: 'figma' } },
    技能插件_成套添加要先看: { data: { changes: { shopify: { caution: '会在您的电脑上运行，并能读取您登录的店铺。' }, wordpress: { addsTo: [] } } } },
    技能插件_连接没有结果: { data: { connectFails: true } },
  },
  draw: (data, context) => <PluginsPreview data={data} context={context} />,
})
