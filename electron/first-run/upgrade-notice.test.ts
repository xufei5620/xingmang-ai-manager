import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createUpgradeNotice, type UpgradeNoticeController, type UpgradeNoticeOptions } from './upgrade-notice'
import type { FirstRunRelocationLink } from '../ui-bridge/core/first-run-contract'

const links: FirstRunRelocationLink[] = [
  { linkId: 'cli', kind: 'legacy-cli-config', label: '安装与配置', displayLocation: '安装与配置' },
  { linkId: 'back', kind: 'rollback-guide', label: '退回经典版', displayLocation: '设置' },
]
let directory: string
let opened: UpgradeNoticeController[] = []

function open(overrides: Partial<UpgradeNoticeOptions> = {}) {
  const notice = createUpgradeNotice({
    filePath: path.join(directory, 'upgrade-notice.json'), currentVersion: '1.0.0',
    installedRelease: { justUpdated: true, previousVersion: '0.2.27' }, links, rollbackTargetVersion: null,
    now: () => new Date('2026-12-30T00:00:00Z'), ...overrides,
  })
  opened.push(notice)
  return notice
}

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-upgrade-notice-')))
})
afterEach(async () => {
  await Promise.all(opened.map((notice) => notice.whenSaved()))
  opened = []
  fs.rmSync(directory, { recursive: true, force: true })
})

describe('upgrade notice', () => {
  const later = { installedRelease: { justUpdated: false, previousVersion: '1.0.0' } }

  it('survives a restart until seen, then never returns', async () => {
    const first = open()
    expect(first.snapshot()).toMatchObject({ visible: true, previousVersion: '0.2.27', seen: false })
    await first.whenSaved()
    const second = open(later)
    expect(second.snapshot().visible).toBe(true)
    expect(await second.markSeen()).toMatchObject({ visible: false, seen: true })
    expect(open(later).snapshot()).toMatchObject({ visible: false, seen: true })
    expect(open({ installedRelease: { justUpdated: true, previousVersion: '0.2.28' } }).snapshot().visible).toBe(false)
  })

  it.each([
    ['0.2.19', true, '1.0.0', true], [null, true, '1.0.0', true], [null, false, '1.0.0', false],
    ['1.0.0', true, '1.0.1', false], ['0.2.27', true, '0.2.28', false],
  ])('from %s (updated: %s) to %s shows: %s', (previousVersion, justUpdated, currentVersion, visible) => {
    expect(open({ currentVersion, installedRelease: { justUpdated, previousVersion } }).snapshot().visible).toBe(visible)
  })

  it('stops after a week and offers a way back only when there is one', () => {
    let time = Date.parse('2026-12-30T00:00:00Z')
    expect(open().snapshot().relocationLinks.map((link) => link.linkId)).toEqual(['cli'])
    const notice = open({ filePath: path.join(directory, 'other.json'), rollbackTargetVersion: '0.2.28', now: () => new Date(time) })
    expect(notice.snapshot().relocationLinks).toHaveLength(2)
    time += 8 * 24 * 60 * 60 * 1000
    expect(notice.snapshot()).toMatchObject({ visible: false, rollbackTargetVersion: null })
  })

  it('ignores a damaged record', () => {
    fs.writeFileSync(path.join(directory, 'upgrade-notice.json'), '{"version":1')
    expect(open(later).snapshot().visible).toBe(false)
  })
})
