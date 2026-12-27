import { useEffect, useMemo, useRef, useState } from 'react'
import { PageHeader } from '../../../app/PageHeader'
import type { StorageDomainService, StorageFolderState } from '../../../../core/storage-contract'
import { StorageFolderSection } from '../../../pages/storage/StorageFolderSection'
import { Button } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import { ScrollArea } from '../../../ui/ScrollArea'
import type { UiDomainApi } from '../../bridge'

interface CanvasFolderGateProps {
  storage: UiDomainApi<StorageDomainService>
  isWindows: boolean
  /** 还没存上的画布有几个，选好以后会接着存。 */
  unsavedCount: number
  /** 文件夹那边说好了、画布还是读不了时，再看一眼。 */
  onRecheck(): Promise<void>
  /** 手上有画着的才给。 */
  onBackToBoard?(): void
  onSupport?(): void
}

const titles: Readonly<Record<StorageFolderState, string>> = {
  checking: '正在检查素材文件夹',
  'check-failed': '素材文件夹还用不了',
  missing: '先选好素材文件夹',
  ready: '素材文件夹还用不了',
  unavailable: '素材文件夹找不到了',
  moving: '正在更换素材文件夹',
  'move-paused': '先把素材文件夹换完',
}

function useFolderState(storage: CanvasFolderGateProps['storage']): StorageFolderState | undefined {
  const [state, setState] = useState<StorageFolderState>()
  useEffect(() => {
    let current = true
    const unsubscribe = storage.subscribe((event) => { if (event.type === 'storage-changed') setState(event.snapshot.state) })
    // 事件比第一次读到的新，别让晚到的旧状态盖回去。
    void storage.getState().then((result) => { if (current && result.ok) setState((known) => known ?? result.data.state) }, () => undefined)
    return () => {
      current = false
      unsubscribe()
    }
  }, [storage])
  return state
}

/** 素材文件夹没选好之前，画布没有地方存。先在这里选好，不让客户画了存不下来。选不成的说清楚为什么，不替他反复弹选择框。 */
export function CanvasFolderGate({ storage, isWindows, unsavedCount, onRecheck, onBackToBoard, onSupport }: CanvasFolderGateProps) {
  const state = useFolderState(storage)
  const [refused, setRefused] = useState<string>()
  const [checking, setChecking] = useState(false)
  const [stillUnusable, setStillUnusable] = useState(false)
  // 盘是开着软件时没的，文件夹那边还当它好好的，不会给「找回原文件夹」。先让它自己看一眼。
  const looked = useRef(false)
  async function check(): Promise<void> {
    setChecking(true)
    setStillUnusable(false)
    try {
      const result = await storage.recheck()
      await onRecheck()
      setStillUnusable(!result.ok || result.data.state === 'ready')
    } catch {
      setStillUnusable(true)
    } finally {
      setChecking(false)
    }
  }
  useEffect(() => {
    if (state !== 'ready' || looked.current) return
    looked.current = true
    void check()
  })
  // 选择框关掉以后，没选成的原因还要看得见。
  const service = useMemo(() => ({
    ...storage,
    async chooseFolder(input: Parameters<typeof storage.chooseFolder>[0]) {
      const result = await storage.chooseFolder(input)
      setRefused(result.ok ? undefined : result.error.customerMessage)
      return result
    },
  }), [storage])

  return (
    <div className="canvas-section">
      <PageHeader title="无限画布" />
      <div className="canvas-scroll">
        <ScrollArea>
          <div className="canvas-folder">
            <Icon name="folder" size={34} />
            <h2>{titles[state === undefined || (checking && state === 'ready') ? 'checking' : state]}</h2>
            <p>画布和图片都存在素材文件夹里，没有它就存不下来。{unsavedCount > 0 && `还有 ${unsavedCount} 个画布没存上，文件夹能用以后会接着存。`}</p>
            <StorageFolderSection service={service} isWindows={isWindows} />
            {stillUnusable && state === 'ready' && (
              <div className="canvas-folder-refused" role="alert">
                <Icon name="circle-alert" size={16} />
                <p>素材文件夹还是用不了。请看看硬盘有没有接好、文件夹能不能打开，再试一次。仍不行请联系客服。</p>
              </div>
            )}
            {refused && (
              <div className="canvas-folder-refused" role="alert">
                <Icon name="circle-alert" size={16} />
                <p>刚才没有选成：{refused}<br />选好以前画布打不开。可以换个位置再试，仍不行请联系客服。</p>
              </div>
            )}
            <div className="canvas-folder-actions">
              {onBackToBoard && <Button onClick={onBackToBoard}>先回画布</Button>}
              {state === 'ready' && <Button disabled={checking} onClick={() => void check()}>{checking ? '正在检查' : '再试一次'}</Button>}
              {(refused || (stillUnusable && state === 'ready')) && onSupport && <Button onClick={onSupport}>联系客服</Button>}
            </div>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
