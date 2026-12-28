import { useRef, useState, type ReactNode } from 'react'
import type { ThemeChoice } from '../../app/types'
import { Button, Segmented, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'
import '../home/home.css'

export type InterfaceScale = '90' | '100' | '110' | '125'

export interface AppearancePreferences {
  scale: InterfaceScale
  largeText: boolean
  reduceMotion: boolean
  highContrast: boolean
  hardwareAcceleration: boolean
}

interface AppearancePageProps {
  theme: ThemeChoice
  preferences: AppearancePreferences
  /** 不给就不显示这一段。 */
  background?: {
    thumbnailUrl: string
    description: string
    /** 首页那个换背景的菜单，两处用同一份。 */
    menu: ReactNode
  }
  /** 这台电脑上改不了的几项，不显示。 */
  unavailable?: ReadonlyArray<string>
  /** 硬件加速改了，要重开软件才生效。 */
  accelerationPending?: boolean
  onThemeChange(theme: ThemeChoice): void
  onChange(change: Partial<AppearancePreferences>): void
  onReset(): void
}

const themes: ReadonlyArray<{ value: ThemeChoice; label: string }> = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'auto', label: '跟随系统' },
]
const scales: ReadonlyArray<{ value: InterfaceScale; label: string }> = [
  { value: '90', label: '90%' },
  { value: '100', label: '100%' },
  { value: '110', label: '110%' },
  { value: '125', label: '125%' },
]

function ThemePicture({ theme }: { theme: 'light' | 'dark' }) {
  return (
    <span className={`settings-theme-picture ${theme}`}>
      <span className="side"><i /><i /><i /><i /><i /></span>
      <span className="main"><i /><span><i /><i /></span></span>
    </span>
  )
}

export function AppearancePage({ theme, preferences, background, unavailable = [], accelerationPending, onThemeChange, onChange, onReset }: AppearancePageProps) {
  const [choosing, setChoosing] = useState(false)
  const changeButton = useRef<HTMLButtonElement>(null)
  return (
    <SettingsPage section="appearance" actions={<Button onClick={onReset}><Icon name="undo-2" size={16} />恢复默认</Button>}>
      {!unavailable.includes('theme') && <div className="settings-themes" role="radiogroup" aria-label="主题">
        {themes.map(({ value, label }) => (
          <button key={value} type="button" role="radio" aria-checked={value === theme} onClick={() => onThemeChange(value)}>
            <span className="settings-theme">{value !== 'dark' && <ThemePicture theme="light" />}{value !== 'light' && <ThemePicture theme="dark" />}</span>
            <span className="settings-theme-name">{value === theme && <Icon name="circle-check" size={17} />}{label}</span>
          </button>
        ))}
      </div>}
      {background && (
        <>
          <SettingsHeading>首页背景</SettingsHeading>
          <SettingsCard>
            <SettingsRow title="背景图片" description={background.description}>
              <span className="settings-background" style={{ backgroundImage: `url("${background.thumbnailUrl}")` }} />
              <button ref={changeButton} type="button" className="xm-button" aria-haspopup="menu" aria-expanded={choosing} onClick={() => setChoosing(true)}>更改</button>
            </SettingsRow>
          </SettingsCard>
        </>
      )}
      <SettingsHeading>字号</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="界面大小"><Segmented<InterfaceScale> label="界面大小" options={scales} value={preferences.scale} onChange={(scale) => onChange({ scale })} /></SettingsRow>
        {!unavailable.includes('largeText') && <SettingsRow title="大字模式"><Switch label="大字模式" checked={preferences.largeText} onChange={(largeText) => onChange({ largeText })} /></SettingsRow>}
      </SettingsCard>
      <SettingsHeading>显示</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="减少动画" description="关闭后仍跟随系统的动画设置"><Switch label="减少动画" checked={preferences.reduceMotion} onChange={(reduceMotion) => onChange({ reduceMotion })} /></SettingsRow>
        {!unavailable.includes('highContrast') && <SettingsRow title="增强对比度"><Switch label="增强对比度" checked={preferences.highContrast} onChange={(highContrast) => onChange({ highContrast })} /></SettingsRow>}
        <SettingsRow title="硬件加速" description={accelerationPending ? '重启星芒后生效' : '出现黑屏或花屏时请关闭'}><Switch label="硬件加速" checked={preferences.hardwareAcceleration} onChange={(hardwareAcceleration) => onChange({ hardwareAcceleration })} /></SettingsRow>
      </SettingsCard>
      {background && choosing && <Popover anchor={changeButton} width={392} label="首页背景" compact onClose={() => setChoosing(false)}><PopoverCard>{background.menu}</PopoverCard></Popover>}
    </SettingsPage>
  )
}
