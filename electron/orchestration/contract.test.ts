import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, expectTypeOf, it } from 'vitest'
import type { TeamworkDomainService as CoreService } from '../../xingmang/core/teamwork-contract'
import type { TeamworkDomainService } from './contract'

function readBody(file: string): string {
  const text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
  return text.slice(text.indexOf('/**\n * 多 AI 分工'))
}

describe('teamwork contract mirror', () => {
  it('stays word for word the same as the contract the pages use', () => {
    const body = readBody(path.join(__dirname, 'contract.ts'))
    expect(body.length).toBeGreaterThan(1_000)
    expect(body).toBe(readBody(path.join(__dirname, '../../xingmang/core/teamwork-contract.ts')))
  })

  it('has the same types on both sides', () => {
    expectTypeOf<TeamworkDomainService>().toEqualTypeOf<CoreService>()
  })
})
