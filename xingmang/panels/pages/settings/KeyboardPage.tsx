import { useState } from 'react'
import type { DesktopPlatform } from '../../app/types'
import { Button, IconButton, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'
import { KeyCaps } from './SettingsParts'
import { formatShortcut, type ReservedShortcut } from './shortcut'
import { ShortcutDialog } from './ShortcutDialog'
import type { SettingsActionResult } from './use-settings-action'

export type VoicePackState =
  | { status: 'missing' }
  | { status: 'downloading'; percent: number }
  | { status: 'ready'; sizeLabel: string }

export interface VoiceSettings {
  enabled: boolean
  /** 没设过是 null。 */
  shortcut: ReadonlyArray<string> | null
  microphoneAllowed: boolean
  pack: VoicePackState
}

export interface VoiceHandlers {
  onVoiceEnabledChange(enabled: boolean): void
  onSaveShortcut(keys: ReadonlyArray<string>): Promise<SettingsActionResult>
  onClearShortcut(): void
  onMicrophoneSettings(): void
  onDownloadPack(): void
  onCancelPackDownload(): void
  onRemovePack(): void
}

interface KeyboardPageProps {
  platform: DesktopPlatform
  /** 不给就不显示语音输入这一段。 */
  voice?: VoiceSettings & VoiceHandlers
}

export const appShortcuts: ReadonlyArray<ReservedShortcut> = [
  { label: '新建对话', note: '打开网页作品或光标在作品里时除外', keys: ['CommandOrControl', 'N'] },
  { label: '搜索页面、设置和对话', keys: ['CommandOrControl', 'K'] },
  { label: '打开设置', keys: ['CommandOrControl', ','] },
  { label: '帮助与客服', note: '打开网页作品时除外', keys: ['F1'] },
  { label: '关闭弹窗', keys: ['Esc'] },
]

function VoicePackRow({ pack, ...props }: { pack: VoicePackState } & Pick<VoiceHandlers, 'onDownloadPack' | 'onCancelPackDownload' | 'onRemovePack'>) {
  return (
    <SettingsRow title="语音包" description="语音在本机识别，无需联网">
      {pack.status === 'missing' && <Button onClick={props.onDownloadPack}><Icon name="download" size={16} />下载</Button>}
      {pack.status === 'downloading' && <><span className="xm-number" role="status">{pack.percent}%</span><Button onClick={props.onCancelPackDownload}>取消</Button></>}
      {pack.status === 'ready' && <><span className="settings-value small">{pack.sizeLabel}</span><Button aria-label="删除语音包" onClick={props.onRemovePack}>删除</Button></>}
    </SettingsRow>
  )
}

export function KeyboardPage({ platform, voice }: KeyboardPageProps) {
  const [choosing, setChoosing] = useState(false)
  return (
    <SettingsPage section="shortcuts">
      <SettingsHeading trailing={<span className="settings-faint">暂不支持修改</span>}>快捷键</SettingsHeading>
      <SettingsCard>{appShortcuts.map(({ label, note, keys }) => <SettingsRow key={label} title={label} description={note}><KeyCaps keys={formatShortcut(keys, platform)} /></SettingsRow>)}</SettingsCard>
      {voice && (
        <>
          <SettingsHeading>语音输入</SettingsHeading>
          <SettingsCard>
            <SettingsRow title="启用语音输入"><Switch label="启用语音输入" checked={voice.enabled} onChange={voice.onVoiceEnabledChange} /></SettingsRow>
            <SettingsRow title="语音快捷键" description="可修改">
              {voice.shortcut
                ? <><KeyCaps keys={formatShortcut(voice.shortcut, platform)} /><Button aria-label="更改语音快捷键" onClick={() => setChoosing(true)}>更改</Button><IconButton icon="x" iconSize={16} label="清除语音快捷键" title="清除" onClick={voice.onClearShortcut} /></>
                : <Button aria-label="设置语音快捷键" onClick={() => setChoosing(true)}>设置</Button>}
            </SettingsRow>
            <SettingsRow title="麦克风">
              {voice.microphoneAllowed
                ? <span className="settings-value small">系统默认</span>
                : <><span className="settings-warning"><Icon name="mic-off" size={16} />未授权</span><Button onClick={voice.onMicrophoneSettings}>打开系统设置</Button></>}
            </SettingsRow>
            <VoicePackRow pack={voice.pack} onDownloadPack={voice.onDownloadPack} onCancelPackDownload={voice.onCancelPackDownload} onRemovePack={voice.onRemovePack} />
          </SettingsCard>
        </>
      )}
      {voice && choosing && <ShortcutDialog platform={platform} initialKeys={voice.shortcut} reserved={appShortcuts} onSave={voice.onSaveShortcut} onClose={() => setChoosing(false)} />}
    </SettingsPage>
  )
}
