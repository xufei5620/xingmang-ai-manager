import { describe, expect, it } from 'vitest'
import { attachAppearanceChangeListener, notifyAppearanceChanged, type PlatformAppearanceSnapshot } from './appearance-change-bridge'

describe('appearance change bridge', () => {
  it('passes on only real theme or high contrast changes, and stops after detaching', () => {
    const seen: PlatformAppearanceSnapshot[] = []
    const detach = attachAppearanceChangeListener((appearance) => seen.push(appearance))
    notifyAppearanceChanged({ theme: 'light', highContrast: false })
    // The platform service pushes its whole state on every unrelated change (notifications, privacy).
    notifyAppearanceChanged({ theme: 'light', highContrast: false })
    notifyAppearanceChanged({ theme: 'light', highContrast: true })
    notifyAppearanceChanged({ theme: 'dark', highContrast: true })
    notifyAppearanceChanged({ theme: 'dark', highContrast: true })
    expect(seen).toEqual([
      { theme: 'light', highContrast: false },
      { theme: 'light', highContrast: true },
      { theme: 'dark', highContrast: true },
    ])
    detach()
    notifyAppearanceChanged({ theme: 'light', highContrast: false })
    expect(seen).toHaveLength(3)
  })

  it('lets a detach from an older listener leave the newer one attached', () => {
    const older: string[] = []
    const newer: string[] = []
    const detachOlder = attachAppearanceChangeListener(() => older.push('older'))
    attachAppearanceChangeListener((appearance) => newer.push(appearance.theme))
    detachOlder()
    notifyAppearanceChanged({ theme: 'dark', highContrast: false })
    expect(older).toEqual([])
    expect(newer).toEqual(['dark'])
  })
})
