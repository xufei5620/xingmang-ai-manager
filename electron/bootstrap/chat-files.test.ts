import { describe, expect, it, vi } from 'vitest'
import { buildAttachmentFilters } from './chat-files'

vi.mock('electron', () => ({ app: {}, clipboard: {}, dialog: {}, nativeImage: {} }))
vi.mock('./ai-services', () => ({ nativeChatImageCodec: {} }))

describe('chat file dialogs', () => {
  it('offers pictures and text together, with every file as a second choice', () => {
    const [first, second] = buildAttachmentFilters(['image', 'text'])
    expect(first.extensions).toEqual(expect.arrayContaining(['png', 'webp', 'txt', 'md']))
    expect(second).toEqual({ name: '所有文件', extensions: ['*'] })
  })

  it('keeps to one kind when only that kind is allowed', () => {
    expect(buildAttachmentFilters(['image'])).toEqual([{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }])
    expect(buildAttachmentFilters(['text'])[0].extensions).not.toContain('png')
  })
})
