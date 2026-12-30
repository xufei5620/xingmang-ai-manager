import { useEffect, useState } from 'react'
import { heroCities, heroPreferences } from '../../fixtures/home'
import { BackgroundMenu } from '../../pages/home/BackgroundMenu'
import { sceneImages } from '../../pages/home/scene-images'
import { AppearancePage, type AppearancePreferences } from '../../pages/settings/AppearancePage'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

const defaultAppearance: AppearancePreferences = { scale: '100', largeText: false, reduceMotion: false, highContrast: false, hardwareAcceleration: true }

function AppearancePreview({ context }: { context: PreviewContext }) {
  const [appearance, setAppearance] = useState(defaultAppearance)
  const [hero, setHero] = useState(heroPreferences)
  const { largeText, highContrast, reduceMotion } = appearance
  useEffect(() => {
    const { dataset } = document.documentElement
    const chosen = Object.entries({ largeText, highContrast, reducedMotion: reduceMotion })
    for (const [name, on] of chosen) if (on) dataset[name] = 'true'
    return () => { for (const [name] of chosen) delete dataset[name] }
  }, [largeText, highContrast, reduceMotion])
  return (
    <AppearancePage
      theme={context.theme}
      preferences={appearance}
      background={{
        thumbnailUrl: sceneImages['origami-birds'][context.theme === 'dark' ? 'nightThumbnail' : 'dayThumbnail'],
        description: '周一 折纸鸟，杭州 晴',
        menu: <BackgroundMenu preferences={hero} cities={heroCities} dark={context.theme === 'dark'} onChange={(change) => setHero({ ...hero, ...change })} onUpload={context.notYet} />,
      }}
      onThemeChange={context.notYet}
      onChange={(change) => setAppearance({ ...appearance, ...change })}
      onReset={() => setAppearance({ ...defaultAppearance, hardwareAcceleration: appearance.hardwareAcceleration })}
    />
  )
}

export default definePreviewPage({
  id: 'appearance',
  place: 'settings',
  data: {},
  scenarios: {
    设置_外观设置: { scene: monday },
  },
  draw: (_, context) => <AppearancePreview context={context} />,
})
