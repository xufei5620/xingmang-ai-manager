import { useState } from 'react'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { sceneLayouts, weeklyScenes } from './hero-scene'
import { sceneImages } from './scene-images'
import type { HeroCity, HeroPreferences, HeroWeather } from './types'

const weatherNames: Readonly<Record<HeroWeather, string>> = { clear: '晴', rain: '雨', snow: '雪' }
const automaticPreview = [
  { scene: 'origami-birds', position: 12 },
  { scene: 'sunset', position: 60 },
  { scene: 'cranes', position: 92 },
] as const

interface BackgroundMenuProps {
  preferences: HeroPreferences
  cities: ReadonlyArray<HeroCity>
  dark: boolean
  onChange(change: Partial<HeroPreferences>): void
  onUpload(file: File): void
}

function CityPicker({ cities, current, onPick, onBack }: { cities: ReadonlyArray<HeroCity>; current: string; onPick(city: string): void; onBack(): void }) {
  const [query, setQuery] = useState('')
  const matches = cities.filter(({ name }) => name.includes(query.trim()))
  return (
    <>
      <div className="background-city-search">
        <IconButton icon="chevron-left" label="返回" onClick={onBack} />
        <label><Icon name="search" size={16} /><input autoFocus placeholder="搜索城市" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      </div>
      <div className="background-cities">
        {matches.map(({ name, weather }) => (
          <button key={name} type="button" role="menuitemradio" aria-checked={name === current} className="xm-menu-row" onClick={() => onPick(name)}>
            <span className="xm-spacer">{name}</span>
            <span className="xm-menu-hint">{weatherNames[weather]}</span>
            {name === current && <Icon name="check" size={16} className="xm-menu-check" />}
          </button>
        ))}
        {!matches.length && <div className="background-no-city">没有匹配的城市</div>}
      </div>
    </>
  )
}

export function BackgroundMenu({ preferences, cities, dark, onChange, onUpload }: BackgroundMenuProps) {
  const [choosingCity, setChoosingCity] = useState(false)
  if (choosingCity) {
    return (
      <CityPicker
        cities={cities}
        current={preferences.city}
        onBack={() => setChoosingCity(false)}
        onPick={(city) => {
          onChange({ city })
          setChoosingCity(false)
        }}
      />
    )
  }
  return (
    <>
      <div className="background-tiles">
        <button type="button" aria-pressed={preferences.choice === 'auto'} onClick={() => onChange({ choice: 'auto' })}>
          <span>{automaticPreview.map(({ scene, position }, index) => <i key={scene} style={{ left: `${index * 33.4}%`, width: '33.6%', backgroundImage: `url("${sceneImages[scene].dayThumbnail}")`, backgroundPosition: `${position}% 0` }} />)}</span>
          自动
        </button>
        {weeklyScenes.map((scene) => (
          <button key={scene} type="button" aria-pressed={preferences.choice === scene} onClick={() => onChange({ choice: scene })}>
            <span><i style={{ inset: 0, backgroundImage: `url("${dark ? sceneImages[scene].nightThumbnail : sceneImages[scene].dayThumbnail}")` }} /></span>
            {sceneLayouts[scene].name}
          </button>
        ))}
        <label className={classNames(preferences.choice === 'custom' && 'selected')}>
          <span className="upload">{preferences.customUrl ? <i style={{ inset: 0, backgroundImage: `url("${preferences.customUrl}")` }} /> : <Icon name="plus" size={20} />}</span>
          {preferences.customUrl ? '自选图片' : '上传图片'}
          <input
            type="file"
            accept="image/*"
            onChange={(event) => {
              const file = event.target.files?.[0]
              if (file) onUpload(file)
            }}
          />
        </label>
      </div>
      <div className="xm-menu-rule background-rule" />
      <div className="background-option"><span>随时间变化</span><Switch label="随时间变化" checked={preferences.followTime} onChange={(followTime) => onChange({ followTime })} /></div>
      {cities.length > 0 && (
        <div className="background-option">
          <span>随天气变化</span>
          {preferences.followWeather && <Button variant="quiet" small onClick={() => setChoosingCity(true)}>{preferences.city || '选择城市'}<Icon name="chevron-right" size={15} /></Button>}
          <Switch label="随天气变化" checked={preferences.followWeather} onChange={(followWeather) => onChange({ followWeather })} />
        </div>
      )}
      <div className="background-option"><span>节日主题</span><Switch label="节日主题" checked={preferences.followFestivals} onChange={(followFestivals) => onChange({ followFestivals })} /></div>
    </>
  )
}
