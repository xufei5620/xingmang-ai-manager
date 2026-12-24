import { settingsSections, type SettingsSection, setupStates, setupTools, type SetupSummary, type SetupTool, type SetupView } from '../setup'
import { resolvePlacement, type Bounds } from './placement'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Never forward free text, button arguments, paths or account data to the desktop shell.
export function parseSetupSummary(value: unknown): SetupSummary | null {
  if (!record(value)) return null
  const result: SetupSummary = {}
  for (const [name, state] of Object.entries(value)) {
    const key = setupTools.find((item) => item === name)
    const status = setupStates.find((item) => item === state)
    if (!key || !status) return null
    result[key] = status
  }
  return result
}

interface Viewport {
  tool: SetupTool | null
  section?: SettingsSection
  offset?: number
  dark: boolean
  bounds: Bounds | null
}

export function parseViewport(value: unknown, area: Pick<Bounds, 'width' | 'height'>, zoom: number): Viewport | null {
  if (!record(value) || Object.keys(value).length !== 3 || typeof value.dark !== 'boolean') return null
  const tool = setupTools.find((id) => id === value.tool)
  const bounds = resolvePlacement(value.bounds, area, zoom)
  if (!tool || tool.endsWith('Desktop') || !bounds || bounds.y < 32 || bounds.width < 180 || bounds.height < 28) return null
  const rect = value.bounds as Bounds
  if (Math.round((rect.x + rect.width) * zoom) > area.width
      || Math.round((rect.y + rect.height) * zoom) > area.height) return null
  return { tool, dark: value.dark, bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }
}

// Keep the settings page mounted while clipped, including pending payments.
export function parseSettingsViewport(value: unknown, area: Pick<Bounds, 'width' | 'height'>, zoom: number): Viewport | null {
  if (!record(value) || Object.keys(value).length !== 4 || typeof value.dark !== 'boolean') return null
  const section = settingsSections.find((id) => id === value.section)
  const offset = value.offset
  if (!section || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > 32768) return null
  const next = { section, offset, tool: null, dark: value.dark }
  if (value.bounds === null) return { ...next, bounds: null }
  const bounds = resolvePlacement(value.bounds, area, zoom)
  if (!bounds || bounds.y < 32 || bounds.width < 100) return null
  const { x, y, width, height } = value.bounds as Bounds
  if (Math.round((x + width) * zoom) > area.width || Math.round((y + height) * zoom) > area.height) return null
  return { ...next, bounds: { x, y, width, height } }
}

// The isolated panel and the workbench paint on different frames. Do not reuse
// a previous tool's live buttons while the panel is switching to the new viewport.
export function createSetupPresentation() {
  let view: SetupView = { tool: null, revision: 0, dark: false }
  let viewport: Viewport | null = null
  let painted = 0
  return {
    view: () => view,
    change(next: Viewport | null, force = false) {
      viewport = next
      const tool = next?.tool ?? null
      const dark = next?.dark ?? false
      const section = next?.section
      const sameSurface = !force && view.tool === tool && view.dark === dark && view.section === section
      if (sameSurface && view.offset === next?.offset) return false
      // A scroll only changes the visible slice of the same controls.
      const scrolling = sameSurface && painted === view.revision
      view = { tool, dark, revision: view.revision + 1, ...(section ? { section, offset: next?.offset } : {}) }
      if (scrolling) painted = view.revision
      return true
    },
    rendered(revision: unknown) {
      if (revision !== view.revision) return false
      painted = revision as number
      return true
    },
    placement(normal: unknown) {
      return painted === view.revision ? (viewport ? viewport.bounds : normal) : null
    },
  }
}
