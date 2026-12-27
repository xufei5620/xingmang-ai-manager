import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { parseThirdPartyNotices } from './third-party-notices'

const { buildThirdPartyNotices }: { buildThirdPartyNotices(entries: object): string } = createRequire(import.meta.url)('../../../../scripts/third-party-notices.cjs')

const packaged = { name: 'react', version: '19.2.8', license: 'MIT', source: 'https://github.com/facebook/react', usedIn: new Set(['interface']), texts: [{ name: 'LICENSE', text: 'MIT License\n\nCopyright (c) Meta Platforms, Inc.' }] }
const extra = { name: 'Electron', version: '45.7.0', license: 'MIT', source: 'https://github.com/electron/electron', usedIn: ['application'], notes: ['Chromium: see LICENSES.chromium.html.'], texts: [] }

describe('third-party notices', () => {
  it('splits the file the packaging script writes into one entry per component and keeps the license text', () => {
    const notices = parseThirdPartyNotices(buildThirdPartyNotices({ packages: [packaged], extras: [extra] }))
    expect(notices.map(({ title, license }) => [title, license])).toEqual([['Electron 45.7.0', 'MIT'], ['react 19.2.8', 'MIT']])
    expect(notices[0].text).toContain('Chromium: see LICENSES.chromium.html.')
    expect(notices[1].text).toContain('Copyright (c) Meta Platforms, Inc.')
  })

  it('shows the whole text when the format is not the one it knows', () => {
    expect(parseThirdPartyNotices('MIT License\nCopyright')).toEqual([{ title: '第三方组件许可', license: '', text: 'MIT License\nCopyright' }])
    expect(parseThirdPartyNotices('  \n')).toEqual([])
  })
})
