import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createOrcaTools, type OrcaToolsOptions } from './index'

const runtime = vi.hoisted(() => vi.fn())
vi.mock('./runtime', () => ({ createToolsRuntime: runtime }))

describe('Orca tool opt-in', () => {
  it('rejects preview, malformed paths and incomplete realm services before loading a runtime', async () => {
    const base = { dataDir: path.resolve('mock-data'), appRoot: path.resolve('mock-app') }
    await expect(createOrcaTools({ ...base, enabled: false } as OrcaToolsOptions)).rejects.toThrow('尚未启用')
    await expect(createOrcaTools({ ...base, enabled: true, dataDir: 'relative' } as OrcaToolsOptions)).rejects.toThrow('独立数据目录')
    await expect(createOrcaTools({ ...base, enabled: true } as OrcaToolsOptions)).rejects.toThrow('缺少')
    expect(runtime).not.toHaveBeenCalled()
  })
})
