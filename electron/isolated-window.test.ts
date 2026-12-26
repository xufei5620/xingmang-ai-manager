import { describe, expect, it, vi } from 'vitest'
import { canvasRendererIsolation } from './canvas-window'
import { isolatedWindowArguments } from './isolated-window'

vi.mock('electron', () => ({ app: {}, BrowserWindow: class {}, ipcMain: {}, session: {}, shell: {}, dialog: {}, protocol: {}, net: {}, nativeTheme: {} }))

describe('isolated window arguments', () => {
  it('keeps the exact spelling the renderer accepts', () => {
    expect(isolatedWindowArguments).toEqual(['--blink-settings=dnsPrefetchingEnabled=false'])
  })

  it('applies to the canvas window', () => {
    expect(canvasRendererIsolation.additionalArguments).toEqual(isolatedWindowArguments)
  })
})
