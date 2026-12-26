import { useState } from 'react'
import { sampleInspirationCategories, sampleInspirations } from '../../fixtures/inspiration'
import { InspirationPage, type InspirationPageProps } from '../../pages/inspiration/InspirationPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'

type InspirationPreviewData = Pick<InspirationPageProps, 'initialItemId'>

function InspirationPreview({ data, context }: { data: InspirationPreviewData; context: PreviewContext }) {
  const [items, setItems] = useState(sampleInspirations)
  return (
    <InspirationPage
      {...data}
      state={{ status: 'ready', categories: sampleInspirationCategories, items }}
      onReload={context.notYet}
      onFavorite={(id, favorite) => setItems((current) => current.map((item) => item.id === id ? { ...item, favorite } : item))}
      onUse={(_id, prompt) => context.notify({ text: prompt })}
    />
  )
}

export default definePreviewPage<InspirationPreviewData>({
  id: 'inspiration',
  place: 'main',
  data: {},
  scenarios: {
    灵感广场: {},
    灵感广场_详情: { data: { initialItemId: 'card' } },
    邀请好友7_入口: { open: 'Alex 的账号' },
  },
  draw: (data, context) => <InspirationPreview data={data} context={context} />,
})
