import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { STORAGE_FOLDER_STATES, type StorageCopyCleanup, type StorageSnapshot } from '../../../core/storage-contract'
import { describeFoundTitle, describePlace, formatSpace, movePercent } from './storage-copy'
import { StorageFolderCard } from './StorageFolderSection'

const ready: StorageSnapshot = {
  sessionRevision: 1, state: 'ready', displayLocation: 'D 盘 · 星芒AI素材', createdByDefault: false, missingWorks: 0, earlierFolder: null, progress: null, lastMove: null,
  waitingWorks: 0, needsReviewWorks: 0,
}

function draw(change: Partial<StorageSnapshot>, failure?: string, cleanup?: StorageCopyCleanup, olderCopyBytes?: number) {
  const nothing = () => {}
  return renderToStaticMarkup(
    <StorageFolderCard
      snapshot={{ ...ready, ...change }} pending={false} failure={failure} cleanup={cleanup} olderCopyBytes={olderCopyBytes} onChoose={nothing} onFind={nothing} onRecheck={nothing}
      onOpen={nothing} onContinue={nothing} onCancel={nothing} onViewUsage={nothing} onUseEarlier={nothing} onLost={nothing} onAcceptChanged={nothing}
    />,
  )
}

function buttons(html: string) {
  return [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((match) => match[1])
}

describe('storage folder', () => {
  it.each([[1024 ** 2, '1 MB'], [512 * 1024, '不到 1 MB']] as const)('still offers to clean %s bytes when reopening without the previous receipt', (bytes, size) => {
    const reopened = draw({}, undefined, undefined, bytes)
    expect(reopened).toContain('清理重复的旧副本')
    expect(reopened).toContain(`更换文件夹时留下，约占 ${size}`)
    expect(draw({}, undefined, undefined, 0)).not.toContain('清理重复的旧副本')
  })

  it('keeps failed copies available for retry until cleanup succeeds', () => {
    const remaining = { count: 2, bytes: 3 * 1024 ** 2 }
    const partial = draw({}, undefined, { freedBytes: 60 * 1024 ** 2, remaining })
    expect(partial).toContain('已释放 60 MB，剩余 2 个文件未能清理')
    expect(partial).toContain('3 MB')
    expect(partial).toContain('清理重复的旧副本')
    const blocked = draw({}, undefined, { freedBytes: 0, remaining })
    expect(blocked).toContain('2 个文件未能清理')
    expect(blocked).not.toContain('没有可以清理的文件')
    expect(blocked).toContain('清理重复的旧副本')
    const retry = draw({}, undefined, { freedBytes: remaining.bytes })
    expect(retry).toContain('已清理，释放 3 MB')
    expect(retry).not.toContain('清理重复的旧副本')
  })

  it('says that only an older copy was found and how much it lacks', () => {
    const html = draw({ state: 'unavailable', missingWorks: 5 })
    expect(html).toContain('缺少后来的 5 件作品')
    expect(html).toContain('找回原文件夹')
  })

  it('says that the disk may not be connected when the folder cannot be found', () => {
    const html = draw({ state: 'unavailable', displayLocation: '星芒AI素材' })
    expect(html).toContain('未找到素材文件夹')
    expect(html).toContain('原文件夹：星芒AI素材。硬盘可能没有接上，或文件夹已被移动、改名')
    expect(html).not.toContain('保存在此处')
  })

  it('offers exactly what works in each state', () => {
    expect(Object.fromEntries(STORAGE_FOLDER_STATES.map((state) => [state, buttons(draw({ state }))]))).toEqual({
      checking: [],
      'check-failed': ['重新检查'],
      missing: ['找回原文件夹', '选择位置'],
      ready: ['打开', '更换'],
      unavailable: ['换新位置', '重新检查', '找回原文件夹'],
      moving: ['取消'],
      'move-paused': ['取消更换', '继续'],
    })
  })

  it('shows the progress and hides the outcome of an earlier move', () => {
    const lastMove = { result: 'failed', customerMessage: '新位置的空间不够', finishedAt: '', changedWorkPlaceId: null } as const
    const moving = draw({ state: 'moving', lastMove, progress: { files: 3, totalFiles: 12, bytes: 25, totalBytes: 100 } })
    expect(moving).toContain('aria-valuenow="25"')
    expect(moving).toContain('已复制 3/12 个文件')
    expect(moving).not.toContain('空间不够')
    expect(draw({ state: 'moving', progress: { files: 12, totalFiles: 12, bytes: 100, totalBytes: 100 } })).toContain('文件已复制，正在核对')
    expect(draw({ lastMove })).toMatch(/role="alert".*新位置的空间不够/)
  })

  it('offers the folder of an earlier installation first', () => {
    const html = draw({ state: 'missing', earlierFolder: { foundId: 'a', displayLocation: 'D 盘 · 星芒AI素材', works: 36, boards: 0, missingWorks: 0 } })
    expect(html).toContain('D 盘 · 星芒AI素材，36 件作品。如果后来换过文件夹，请选后来那个')
    expect(buttons(html)).toEqual(['选择其他位置', '继续使用'])
  })

  it('counts the canvases of a found folder too, and never calls it empty when they could not be counted', () => {
    const found = { foundId: 'a', displayLocation: 'D 盘 · 星芒AI素材', works: 3, boards: 1, missingWorks: 0 }
    expect(describeFoundTitle(found)).toBe('找到 3 件作品、1 个画布')
    expect(describeFoundTitle({ ...found, works: 0 })).toBe('找到 1 个画布')
    expect(describeFoundTitle({ ...found, boards: null })).toBe('找到 3 件作品')
    expect(describeFoundTitle({ ...found, works: 0, boards: 0 })).toBe('这个文件夹里还没有作品')
    expect(describeFoundTitle({ ...found, works: 0, boards: null })).toBe('找到素材文件夹')
    expect(draw({ state: 'missing', earlierFolder: found })).toContain('D 盘 · 星芒AI素材，3 件作品、1 个画布。如果后来换过文件夹')
    expect(draw({ state: 'missing', earlierFolder: { ...found, works: 0, boards: null } })).toContain('D 盘 · 星芒AI素材。如果后来换过文件夹')
  })

  it('lets the customer move a changed work only after it was named', () => {
    const lastMove = { result: 'failed', customerMessage: '作品「a.png」跟当初保存的不一样', finishedAt: '', changedWorkPlaceId: 'p' } as const
    expect(buttons(draw({ lastMove }))).toContain('按现在的样子搬')
    expect(buttons(draw({ lastMove: { ...lastMove, changedWorkPlaceId: null } }))).not.toContain('按现在的样子搬')
  })

  it('never offers to generate again while a result is unknown', () => {
    const html = draw({ needsReviewWorks: 2 })
    expect(html).toContain('2 件作品结果待核对')
    expect(buttons(html)).toContain('查看用量')
    expect(html).not.toContain('重试')
  })

  it('describes places in words a customer can compare', () => {
    const place = { placeId: 'a', displayLocation: 'C 盘 · 星芒AI素材', availableBytes: 38.6 * 1024 ** 3, onSystemDisk: true, syncedBy: null }
    expect(describePlace(place, true)).toBe('剩余 38 GB，系统盘')
    expect(describePlace(place, false)).toBe('剩余 38 GB')
    expect(describePlace({ ...place, availableBytes: null, syncedBy: 'OneDrive' }, true)).toBe('由 OneDrive 同步')
    expect([formatSpace(2 * 1024 ** 4), formatSpace(1.5 * 1024 ** 3), formatSpace(10)]).toEqual(['2.0 TB', '1.5 GB', '1 MB'])
    expect(movePercent({ files: 1, totalFiles: 4, bytes: 0, totalBytes: 0 })).toBe(25)
  })
})
