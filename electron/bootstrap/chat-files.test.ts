import { describe, expect, it, vi } from 'vitest'
import { buildAttachmentFilters, createChatFileHost } from './chat-files'

const openPath = vi.hoisted(() => vi.fn(async (_: string) => undefined))
const createDomainExternalShell = vi.hoisted(() => vi.fn((_: unknown) => ({ openPath })))
vi.mock('electron', () => ({ app: {}, clipboard: {}, dialog: {}, nativeImage: {} }))
vi.mock('./ai-services', () => ({ nativeChatImageCodec: {} }))
vi.mock('./ui-domains/external-shell', () => ({ createDomainExternalShell }))

describe('opening the chosen folder', () => {
  it('opens it directly only when this is known to run as an ordinary user', async () => {
    const { openFolder } = createChatFileHost(() => null)
    for (const mode of ['same-user', 'trusted-only', undefined] as const) await openFolder('/work/shop', mode)
    expect(createDomainExternalShell.mock.calls.map(([parts]) => (parts as { windowsExecution: { highIntegrity: boolean } }).windowsExecution.highIntegrity)).toEqual([false, true, true])
    expect(openPath.mock.calls).toEqual([['/work/shop'], ['/work/shop'], ['/work/shop']])
  })
})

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
