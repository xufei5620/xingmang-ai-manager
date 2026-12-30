import { describe, expect, it } from 'vitest'
import { readDrop } from './use-file-drop'

function item(kind: 'file' | 'string', value: { readonly file?: File; readonly directory?: boolean } = {}) {
  return { kind, webkitGetAsEntry: () => value.directory === undefined ? null : { isDirectory: value.directory }, getAsFile: () => value.file ?? null } as unknown as DataTransferItem
}

describe('what was dropped', () => {
  it('tells files from folders and ignores text that came along', () => {
    const [first, second] = [new File(['1'], 'a.png'), new File(['2'], 'b.txt')]
    const items = [item('string'), item('file', { file: first, directory: false }), item('file', { file: new File([], '资料'), directory: true }), item('file', { file: second }), item('file')]
    expect(readDrop({ items: items as unknown as DataTransferItemList })).toEqual({ files: [first, second], folders: 1 })
  })
})
