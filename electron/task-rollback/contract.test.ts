import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, expectTypeOf, it } from 'vitest'
import type { TaskRollbackDomainService as CoreService } from '../../xingmang/core/task-rollback-contract'
import type { TaskRollbackDomainService } from './contract'

function readBody(file: string): string {
  const text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
  return text.slice(text.indexOf('/**\n * 一键退回与换 AI 检查域的硬上限配置'))
}

describe('task rollback contract mirror', () => {
  it('stays word for word the same as the frozen contract the pages use', () => {
    const body = readBody(path.join(__dirname, 'contract.ts'))
    expect(body.length).toBeGreaterThan(1_000)
    expect(body).toBe(readBody(path.join(__dirname, '../../xingmang/core/task-rollback-contract.ts')))
  })

  it('has the same types on both sides', () => {
    expectTypeOf<TaskRollbackDomainService>().toEqualTypeOf<CoreService>()
  })
})
