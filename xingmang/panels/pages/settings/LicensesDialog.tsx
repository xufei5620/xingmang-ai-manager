import { useEffect, useId, useState } from 'react'
import { Button } from '../../ui/controls'
import { classNames } from '../../ui/class-names'
import { Icon } from '../../ui/Icon'
import { SettingsSubdialog } from './SettingsSubdialog'
import { parseThirdPartyNotices, type ThirdPartyNotice } from './third-party-notices'

/** 随软件带的第三方许可清单，原文交过来，由页面拆成一条条。 */
export type LicensesResult = { ok: true; text: string } | { ok: false; message: string }

interface LicensesDialogProps {
  onRead(): Promise<LicensesResult>
  onClose(): void
}

type Loaded = { status: 'reading' } | { status: 'failed'; message: string } | { status: 'ready'; notices: ReadonlyArray<ThirdPartyNotice> }

function LicenseRow({ notice, open, onToggle }: { notice: ThirdPartyNotice; open: boolean; onToggle(): void }) {
  const textId = useId()
  return (
    <div className="settings-license">
      <button type="button" className="settings-row" aria-expanded={open} aria-controls={open ? textId : undefined} onClick={onToggle}>
        <span className="settings-row-text"><span>{notice.title}</span></span>
        <span className="settings-faint">{notice.license}</span>
        <span className={classNames('settings-license-arrow', open && 'open')}><Icon name="chevron-down" size={16} /></span>
      </button>
      {open && <pre id={textId}>{notice.text}</pre>}
    </div>
  )
}

const unreadable = { status: 'failed', message: '许可清单读取失败' } as const

function toLoaded(result: LicensesResult): Loaded {
  if (!result.ok) return { status: 'failed', message: result.message }
  const notices = parseThirdPartyNotices(result.text)
  return notices.length > 0 ? { status: 'ready', notices } : unreadable
}

/** 清单有几百 KB，点开才读，一次只展开一条。 */
export function LicensesDialog({ onRead, onClose }: LicensesDialogProps) {
  const [loaded, setLoaded] = useState<Loaded>({ status: 'reading' })
  const [attempt, setAttempt] = useState(0)
  const [openIndex, setOpenIndex] = useState<number>()

  useEffect(() => {
    let current = true
    onRead().then(
      (result) => current && setLoaded(toLoaded(result)),
      () => current && setLoaded(unreadable),
    )
    return () => { current = false }
    // 上层每次渲染都会给一个新函数，只在打开和点“重试”时读。
  }, [attempt])

  return (
    <SettingsSubdialog label="开源许可" width={740} top={110} className="settings-licenses" closeOnScrim onClose={onClose}>
      <h2>开源许可</h2>
      {loaded.status === 'reading' && <p className="settings-empty-list" role="status">正在读取</p>}
      {loaded.status === 'failed' && (
        <div className="settings-empty-list" role="alert">
          <p>{loaded.message}</p>
          <Button onClick={() => { setLoaded({ status: 'reading' }); setAttempt(attempt + 1) }}>重试</Button>
        </div>
      )}
      {loaded.status === 'ready' && (
        <>
          <p className="settings-lead">{loaded.notices.length} 个组件</p>
          <div className="settings-card">
            {loaded.notices.map((notice, index) => <LicenseRow key={index} notice={notice} open={index === openIndex} onToggle={() => setOpenIndex(index === openIndex ? undefined : index)} />)}
          </div>
        </>
      )}
    </SettingsSubdialog>
  )
}
