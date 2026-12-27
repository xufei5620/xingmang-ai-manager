import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canvasMessages } from './canvas-failure'

describe('canvas messages', () => {
  it('sends the customer to a settings page by the name that page really has', () => {
    const settings = readFileSync(join(__dirname, '../../xingmang/panels/app/settings.ts'), 'utf8')
    const named = Object.values(canvasMessages).flatMap((message) => [...message.matchAll(/「设置 › ([^」]+)」/g)].map(([, name]) => name))
    expect(named).toHaveLength(1)
    for (const name of named) expect(settings).toContain(`label: '${name}'`)
  })
})
