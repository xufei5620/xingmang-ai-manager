import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { OpenFeatures } from '../../app/features'
import { classNames } from '../../ui/class-names'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ScrollArea } from '../../ui/ScrollArea'
import { BackgroundMenu } from './BackgroundMenu'
import { Composer, type ComposerProps } from './Composer'
import { HeroBackground } from './HeroBackground'
import { resolveHeroScene, resolveWeatherEffect } from './hero-scene'
import { QuickStart } from './QuickStart'
import { RecentWorks } from './RecentWorks'
import type { HeroCity, HeroPreferences, HeroScene, QuickStartItem, RecentWork } from './types'
import { WeatherLayer } from './WeatherLayer'
import './home.css'

export interface HomePageProps {
  /** 首页和输入框里通往别处的入口，没在里面的不显示。 */
  openFeatures: OpenFeatures
  dark: boolean
  now: Date
  hero: HeroPreferences
  /** 截图比对和设置里预览时，直接指定画面。 */
  sceneOverride?: Partial<HeroScene>
  cities: ReadonlyArray<HeroCity>
  composer: Omit<ComposerProps, 'containerRef' | 'openFeatures'>
  /** 从输入框后面探出头的东西，例如安装时的小鸟。 */
  composerPerch?: ReactNode
  unfinished?: { title: string; onOpen(): void; onDismiss(): void }
  quickStart: ReadonlyArray<QuickStartItem>
  recentWorks: ReadonlyArray<RecentWork>
  onHeroChange(change: Partial<HeroPreferences>): void
  onHeroUpload(file: File): void
  onQuickStart(item: QuickStartItem): void
  onOpenWork(id: string): void
  onMoreIdeas(): void
  onAllWorks(): void
}

export function HomePage(props: HomePageProps) {
  const composerBox = useRef<HTMLDivElement>(null)
  const backgroundButton = useRef<HTMLButtonElement>(null)
  const [choosingBackground, setChoosingBackground] = useState(false)
  const [typingCount, setTypingCount] = useState(0)
  const { cities, dark, hero, now, openFeatures, sceneOverride } = props
  const scene = useMemo<HeroScene>(() => {
    const weather = cities.find(({ name }) => name === hero.city)?.weather ?? 'clear'
    return { ...resolveHeroScene({ now, preferences: hero, weather, dark }), ...sceneOverride }
  }, [cities, dark, hero, now, sceneOverride])

  return (
    <div className="home-page">
      <ScrollArea>
        <div className={classNames('home-canvas', props.recentWorks.length === 0 && 'without-works')}>
          <HeroBackground scene={scene} dark={dark} />
          <IconButton
            ref={backgroundButton}
            icon="image"
            label="更换背景"
            className="home-background-button"
            aria-haspopup="menu"
            aria-expanded={choosingBackground}
            onClick={() => setChoosingBackground(true)}
          />
          <div className="home-lead">
            <h1>想做什么，交给星芒</h1>
            {props.unfinished && (
              <div className="home-unfinished">
                <button type="button" title={props.unfinished.title} onClick={props.unfinished.onOpen}>
                  <span>上次没写完：{props.unfinished.title}</span>
                  <Icon name="chevron-right" size={16} />
                </button>
                <IconButton icon="x" iconSize={16} label="关闭上次没写完的提示" onClick={props.unfinished.onDismiss} />
              </div>
            )}
            <div className="home-composer">
              {props.composerPerch}
              <Composer
                {...props.composer}
                openFeatures={openFeatures}
                containerRef={composerBox}
                onTextChange={(text) => {
                  setTypingCount((count) => count + 1)
                  props.composer.onTextChange(text)
                }}
              />
            </div>
          </div>
          <WeatherLayer effect={resolveWeatherEffect(scene)} dark={dark} composer={composerBox} typingCount={typingCount} />
          <section className="home-section" aria-labelledby="home-quick-start-title">
            <header><h2 id="home-quick-start-title">快速开始</h2>{openFeatures.has('inspiration') && <Button variant="quiet" onClick={props.onMoreIdeas}>更多灵感<Icon name="chevron-right" size={16} /></Button>}</header>
            <QuickStart items={props.quickStart} showHelpers={openFeatures.has('teamwork')} onSelect={props.onQuickStart} />
          </section>
          {props.recentWorks.length > 0 && (
            <section className="home-section works" aria-labelledby="home-works-title">
              <header><h2 id="home-works-title">最近作品</h2>{openFeatures.has('history') && <Button variant="quiet" onClick={props.onAllWorks}>全部<Icon name="chevron-right" size={16} /></Button>}</header>
              <RecentWorks works={props.recentWorks} onOpen={props.onOpenWork} />
            </section>
          )}
        </div>
      </ScrollArea>
      {choosingBackground && (
        <Popover compact anchor={backgroundButton} width={392} label="更换背景" onClose={() => setChoosingBackground(false)}>
          <PopoverCard><BackgroundMenu preferences={hero} cities={cities} dark={dark} onChange={props.onHeroChange} onUpload={props.onHeroUpload} /></PopoverCard>
        </Popover>
      )}
    </div>
  )
}
