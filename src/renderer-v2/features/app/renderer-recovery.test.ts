import { afterEach, describe, expect, it } from 'vitest'
import { parseRendererRecovery, resetRendererRecoveryForTest, takeRendererRecovery, withoutRendererRecovery } from './renderer-recovery'

function target(href: string) {
  const replaced: Array<{ state: unknown; url: string | null | undefined }> = []
  const page = {
    location: { href, search: new URL(href).search },
    history: {
      state: { kept: true },
      replaceState(state: unknown, _unused: string, url?: string | null) {
        replaced.push({ state, url })
        page.location.href = url ?? page.location.href
        page.location.search = new URL(page.location.href).search
      },
    },
  }
  return { page, replaced }
}

describe('renderer recovery', () => {
  afterEach(() => { resetRendererRecoveryForTest() })

  it('reads the reason the host put on the address after a crash reload', () => {
    const at = new Date(2026, 11, 15, 9, 0)
    expect(parseRendererRecovery('?theme=dark&recovered=oom', at)).toEqual({ at, reason: 'oom' })
    expect(parseRendererRecovery('?recovered=abnormal-exit', at)).toEqual({ at, reason: 'abnormal-exit' })
  })

  it('treats a missing or unfamiliar mark as an ordinary start', () => {
    const at = new Date()
    for (const search of ['', '?theme=dark', '?recovered=', '?recovered=OOM', '?recovered=%3Cb%3E', `?recovered=${'a'.repeat(33)}`]) {
      expect(parseRendererRecovery(search, at)).toBeNull()
    }
  })

  it('removes only the mark and keeps the appearance settings on the address', () => {
    expect(withoutRendererRecovery('app://local/index.html?theme=dark&recovered=oom&hc=1'))
      .toBe('app://local/index.html?theme=dark&hc=1')
    expect(withoutRendererRecovery('app://local/index.html?theme=dark')).toBeNull()
  })

  it('takes the mark once and clears it from the address so a later reload starts as usual', () => {
    const { page, replaced } = target('app://local/index.html?theme=light&recovered=killed')
    const first = takeRendererRecovery(page)
    expect(first?.reason).toBe('killed')
    expect(replaced).toEqual([{ state: { kept: true }, url: 'app://local/index.html?theme=light' }])
    // A boot retry in the same page still sees the same recovery.
    expect(takeRendererRecovery(page)).toBe(first)
    expect(replaced).toHaveLength(1)
  })

  it('leaves an ordinary address alone', () => {
    const { page, replaced } = target('app://local/index.html?theme=light')
    expect(takeRendererRecovery(page)).toBeNull()
    expect(replaced).toEqual([])
  })
})
