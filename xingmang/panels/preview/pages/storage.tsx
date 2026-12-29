import { useState } from 'react'
import { createStorageMock, type StorageMockOptions } from '../../../core/mocks/storage-mock'
import { SettingsPage } from '../../pages/settings/SettingsLayout'
import { StorageFolderSection } from '../../pages/storage/StorageFolderSection'
import { definePreviewPage, type PreviewContext } from '../preview-page'

function StoragePreview({ data, context }: { data: StorageMockOptions; context: PreviewContext }) {
  const [service] = useState(() => {
    const mock = createStorageMock(data)
    // 加 ?variant=earlier、lost、changed 看另外几种状态。
    const variant = new URLSearchParams(window.location.search).get('variant')
    if (variant === 'earlier') mock.show({ state: 'missing', displayLocation: null, earlierFolder: { foundId: 'found-1', displayLocation: 'D 盘 · 星芒AI素材', works: 36, boards: 2, missingWorks: 0 } })
    if (variant === 'lost') mock.show({ state: 'unavailable' })
    if (variant === 'changed') {
      mock.show({
        lastMove: {
          result: 'failed', finishedAt: '2026-12-27T00:00:00.000Z', changedWorkPlaceId: 'place-c',
          customerMessage: '作品「海浪.png」跟当初保存的不一样，可能被别的软件改过，已停止搬家。确认后可以按现在的样子搬。',
        },
      })
    }
    return mock
  })
  return <SettingsPage section="privacy"><StorageFolderSection service={service} isWindows={context.platform === 'windows'} onViewUsage={() => context.goTo('usage')} /></SettingsPage>
}

/** 界面稿里没有这几张，所以不登记画面，只留一个能点进去看的入口。 */
export default definePreviewPage<StorageMockOptions>({
  id: 'storage',
  place: 'settings',
  highlightId: 'privacy',
  data: { state: 'ready', needsReviewWorks: 2 },
  scenarios: {},
  draw: (data, context) => <StoragePreview data={data} context={context} />,
})
