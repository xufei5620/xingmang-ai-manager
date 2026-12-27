import { describe, expect, it, vi } from 'vitest'
import { UI_BACKEND_METHOD_IDS, UI_DOMAIN_CAPABILITY_MATRIX } from '../../xingmang/core/capability-matrix'
import type { AnyUiDomainDefinition } from './domains/define'

vi.mock('electron', () => ({ ipcMain: {}, shell: {} }))

describe('capability matrix', () => {
  it('names every method of every registered domain, once', async () => {
    const definitions: Readonly<Record<string, AnyUiDomainDefinition>> = await import('./domains/registry')
    const registered = Object.entries(definitions).flatMap(([id, { methods }]) => [...Object.keys(methods), 'subscribe'].map((name) => `${id}.${name}`))
    const separate = UI_BACKEND_METHOD_IDS.filter((name) => name.split('.')[0]! in definitions)
    const together = Object.entries(UI_DOMAIN_CAPABILITY_MATRIX).flatMap(([id, { methods }]) => methods.map((name) => `${id}.${name}`))
    expect([...separate, ...together].sort()).toEqual(registered.sort())
  })
})
