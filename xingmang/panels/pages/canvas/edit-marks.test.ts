import { describe, expect, it } from 'vitest'
import { marksFor, restoreStrokes, type EditMarks } from './edit-marks'

const drawn: EditMarks = {
  imageId: 'cup', strokes: [{ tool: 'brush', width: 0.1, points: [[0.1, 0.1]] }], sides: ['left'], crop: { x: 1, y: 2, width: 30, height: 40 },
}

describe('marks drawn on a picture', () => {
  it('stay with the same picture and are gone on another one', () => {
    expect(marksFor(drawn, 'cup')).toBe(drawn)
    expect(marksFor(drawn, 'cup-blue')).toEqual({ imageId: 'cup-blue', strokes: [], sides: [] })
    expect(marksFor(marksFor(drawn, 'cup-blue'), 'cup')).toEqual({ imageId: 'cup', strokes: [], sides: [] })
    expect(marksFor(drawn, undefined)).toEqual({ imageId: undefined, strokes: [], sides: [] })
  })

  it('come back after clearing, but never onto another picture or over something new', () => {
    const cleared = { ...drawn, strokes: [] }
    expect(restoreStrokes(cleared, drawn)).toEqual(drawn)
    const other = marksFor(cleared, 'cup-blue')
    expect(restoreStrokes(other, drawn)).toBe(other)
    const again: EditMarks = { ...cleared, strokes: [{ tool: 'lasso', width: 0, points: [[0.5, 0.5]] }] }
    expect(restoreStrokes(again, drawn)).toBe(again)
  })
})
