import { describe, expect, it } from 'vitest'
import { chatDropLimits } from '../../core/chat-contract'
import { readDroppedFiles } from './dropped-files'

const file = (name: string, size = 20) => new File([new Uint8Array(size).fill(7)], name)

describe('reading dropped files', () => {
  it('reads whole files when they may fit', async () => {
    expect(await readDroppedFiles({ files: [file('门头.png', 3)] }, 1)).toEqual([{ name: '门头.png', sizeBytes: 3, bytes: new Uint8Array([7, 7, 7]) }])
  })

  it('reads only the beginning of files the main process will turn down anyway', async () => {
    const oversize = file('视频.mp4', chatDropLimits.fileBytes + 1)
    expect((await readDroppedFiles({ files: [oversize, file('a.png')] }, 5)).map(({ sizeBytes, bytes }) => [sizeBytes, bytes.length])).toEqual([[chatDropLimits.fileBytes + 1, chatDropLimits.headBytes], [20, 20]])
    expect((await readDroppedFiles({ files: [file('a.png'), file('b.png')] }, 1)).map(({ bytes }) => bytes.length)).toEqual([chatDropLimits.headBytes, chatDropLimits.headBytes])
    expect(await readDroppedFiles({ files: Array.from({ length: chatDropLimits.files + 3 }, (_, index) => file(`${index}.png`)) }, 5)).toHaveLength(chatDropLimits.files)
  })

  it('still names a file that cannot be read', async () => {
    const busy = Object.assign(file('占着.xlsx'), { arrayBuffer: async () => { throw new DOMException('busy', 'NotReadableError') } })
    expect(await readDroppedFiles({ files: [busy] }, 1)).toEqual([{ name: '占着.xlsx', sizeBytes: 20, bytes: new Uint8Array() }])
  })
})
