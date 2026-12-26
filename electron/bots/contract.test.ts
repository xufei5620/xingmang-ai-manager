import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, expectTypeOf, it } from 'vitest'
import type * as core from '../../xingmang/core/companion-contract'
import type * as local from './contract'

describe('bots contract copy', () => {
  it('matches the published contract word for word', () => {
    const published = fs.readFileSync(path.resolve('xingmang/core/companion-contract.ts'), 'utf8').replaceAll('\r\n', '\n')
    const copy = fs.readFileSync(path.resolve('electron/bots/contract.ts'), 'utf8').replaceAll('\r\n', '\n')
    const start = '/** Bot 域'
    expect(copy.slice(copy.indexOf(start))).toBe(published.slice(published.indexOf(start)))
  })

  it('produces values the renderer contract accepts', () => {
    expectTypeOf<local.CompanionDetail>().toExtend<core.CompanionDetail>()
    expectTypeOf<local.CompanionDraft>().toExtend<core.CompanionDraft>()
    expectTypeOf<local.CompanionOverview>().toExtend<core.CompanionOverview>()
  })
})
