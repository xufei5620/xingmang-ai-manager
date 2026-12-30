import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { describeDroppedFile, parseDroppedFiles } from './dropped-files'
import { chatDropLimits } from './ui-bridge/core/chat-contract'

const file = { name: '门头.png', sizeBytes: 3, bytes: new Uint8Array([1, 2, 3]) }

describe('files dropped on the page', () => {
  it('takes names, sizes and bytes, and refuses anything that could name a place on this computer', () => {
    expect(parseDroppedFiles([file])).toEqual([file])
    expect(parseDroppedFiles([{ ...file, sizeBytes: 900 }])).toEqual([{ ...file, sizeBytes: 900 }])
    for (const value of [
      undefined, {}, [], [null], Array.from({ length: chatDropLimits.files + 1 }, () => file), [{ ...file, path: '/etc/passwd' }], [{ ...file, name: '' }], [{ ...file, name: 'a'.repeat(1025) }],
      [{ ...file, sizeBytes: 2 }], [{ ...file, sizeBytes: 3.5 }], [{ ...file, sizeBytes: Number.NaN }], [{ ...file, bytes: [1, 2, 3] }], [{ ...file, bytes: 'abc' }],
      [{ ...file, bytes: new Uint8Array(chatDropLimits.fileBytes + 1), sizeBytes: chatDropLimits.fileBytes + 1 }],
    ]) expect(parseDroppedFiles(value)).toBeNull()
  })

  it('keeps no folder in the name and gives the content only when all of it arrived', () => {
    expect(describeDroppedFile({ ...file, name: '照片.PNG' })).toMatchObject({ name: '照片.PNG', extension: '.png', size: 3, bytes: Buffer.from([1, 2, 3]) })
    expect(describeDroppedFile({ ...file, sizeBytes: 900 }).bytes).toBeNull()
  })

  it('never shows a separator or a line break from the name, with random inputs', () => {
    fc.assert(fc.property(fc.string({ minLength: 1, maxLength: 200, unit: 'binary' }), (name) => {
      const shown = describeDroppedFile({ ...file, name }).name
      expect(shown).not.toMatch(/[\\/\r\n]/)
      expect(shown.length).toBeGreaterThan(0)
    }))
  })
})
