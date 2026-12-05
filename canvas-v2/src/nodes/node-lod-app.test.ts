import { readFileSync } from 'node:fs'
import * as ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { canvasNodeLodForZoom, canvasNodeSummaryEnterZoomFor, type CanvasNodeLod } from './node-lod'

const source = ts.createSourceFile('App.tsx', readFileSync(new URL('../App.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const callbacks = new Map<string, string>()
function visit(node: ts.Node) {
  if (ts.isJsxOpeningElement(node) && node.tagName.getText(source) === 'ReactFlow') {
    for (const attr of node.attributes.properties) if (ts.isJsxAttribute(attr) && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) callbacks.set(`ReactFlow.${attr.name.getText(source)}`, attr.initializer.expression.getText(source))
  }
  ts.forEachChild(node, visit)
}
visit(source)
function actual(name: string, environment: Record<string, unknown>): (...args: unknown[]) => unknown {
  const expression = callbacks.get(name)
  if (!expression) throw new Error(`Missing production callback ${name}`)
  const code = ts.transpileModule(`return (${expression});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...Object.keys(environment), code)(...Object.values(environment)) as (...args: unknown[]) => unknown
}

// React Flow hands onMove / onMoveEnd the DOM event of a pan or zoom gesture, and
// null when the camera moves because the editor asked it to (setCenter, fitView,
// setViewport, the minimap).
function moveHandlers(initial: CanvasNodeLod) {
  let lod = initial
  const setNodeLod = vi.fn((update: CanvasNodeLod | ((current: CanvasNodeLod) => CanvasNodeLod)) => { lod = typeof update === 'function' ? update(lod) : update })
  const environment = { canvasNodeLodForZoom, setNodeLod, setDocumentViewport: vi.fn() }
  const move = actual('ReactFlow.onMove', environment)
  const end = actual('ReactFlow.onMoveEnd', environment)
  return {
    lod: () => lod,
    move: (event: unknown, zoom: number) => move(event, { x: 0, y: 0, zoom }),
    end: (event: unknown, zoom: number) => end(event, { x: 0, y: 0, zoom }),
    setDocumentViewport: environment.setDocumentViewport,
  }
}

const enter = canvasNodeSummaryEnterZoomFor(1)

describe('actual App node detail level while the camera moves', () => {
  // Adding a node pans to it with setCenter. d3's default zoom interpolation
  // backs out a little on a long pan, so a canvas resting just above the
  // threshold dips under it for a frame or two and lands where it started.
  // These are zoom values one 180 ms focus took on a 1036 px wide pane resting
  // at 75.04% (desktop canvas smoke, 2026-12-04: the frames sampled there went
  // as low as 72.6%). Every other note collapsed to its summary and, inside the
  // hysteresis band, never came back.
  const focusFrames = [0.7504, 0.7431, 0.7302, 0.7261, 0.7298, 0.7427, 0.7504]

  it('keeps every node at full detail through a focus move that dips below the threshold on the way', () => {
    expect(Math.min(...focusFrames)).toBeLessThan(enter)
    const flow = moveHandlers('detail')
    for (const zoom of focusFrames) {
      flow.move(null, zoom)
      expect(flow.lod()).toBe('detail')
    }
    flow.end(null, focusFrames.at(-1)!)
    expect(flow.lod()).toBe('detail')
  })

  it('settles the detail level where a programmatic move lands, not on the frames before it', () => {
    const out = moveHandlers('detail')
    for (const zoom of [1, 0.8, 0.6, 0.4]) out.move(null, zoom)
    expect(out.lod()).toBe('detail')
    out.end(null, 0.4)
    expect(out.lod()).toBe('summary')

    const back = moveHandlers('summary')
    for (const zoom of [0.4, 0.7, 0.9, 1]) back.move(null, zoom)
    expect(back.lod()).toBe('summary')
    back.end(null, 1)
    expect(back.lod()).toBe('detail')
  })

  it('still follows a wheel or pinch zoom frame by frame, keeping the hysteresis', () => {
    const wheel = { type: 'wheel' }
    const flow = moveHandlers('detail')
    flow.move(wheel, enter - 0.01)
    expect(flow.lod()).toBe('summary')
    flow.move(wheel, enter + 0.01)
    expect(flow.lod()).toBe('summary')
    flow.move(wheel, 1)
    expect(flow.lod()).toBe('detail')
  })

  it('still records the viewport the move ends on', () => {
    const flow = moveHandlers('detail')
    flow.end(null, 0.5)
    expect(flow.setDocumentViewport).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 0, zoom: 0.5 })
  })
})
