import { describe, expect, it } from 'vitest'
import {
  dismissImageToolInstalled,
  emptyImageToolInstalledNote,
  imageToolInstalledKey,
  imageToolInstalledShown,
  imageToolInstalledText,
  noteImageToolInstalled,
  parseImageToolHosts,
  readImageToolInstalledNote,
  type ImageToolInstalledStorage,
} from './image-tool-installed'

function memoryStorage(initial?: string): ImageToolInstalledStorage & { values: Map<string, string> } {
  const values = new Map<string, string>()
  if (initial !== undefined) values.set(imageToolInstalledKey, initial)
  return { values, getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value) } }
}

describe('renderer-v2 picture tool installed notice', () => {
  it('shows the tools of the round in hand before anything was stored', () => {
    expect(imageToolInstalledShown(emptyImageToolInstalledNote, ['codex'], 1000)).toEqual(['codex'])
    // Nothing newly registered, or no finished round to tie it to: nothing to say.
    expect(imageToolInstalledShown(emptyImageToolInstalledNote, undefined, 1000)).toEqual([])
    expect(imageToolInstalledShown(emptyImageToolInstalledNote, ['codex'], undefined)).toEqual([])
  })

  it('keeps the notice when a later sync round brings nothing new', () => {
    const storage = memoryStorage()
    const first = noteImageToolInstalled(storage, emptyImageToolInstalledNote, ['codex'], 1000)
    expect(first).toEqual({ tools: ['codex'], seen: 1000 })
    // The round after a route change, or after another install, reports no registration at all.
    expect(imageToolInstalledShown(first, undefined, 2000)).toEqual(['codex'])
    expect(noteImageToolInstalled(storage, first, undefined, 2000)).toBe(first)
    expect(readImageToolInstalledNote(storage)).toEqual(first)
  })

  it('adds a tool registered in a later round and lists them in the home page order', () => {
    const storage = memoryStorage()
    const first = noteImageToolInstalled(storage, emptyImageToolInstalledNote, ['grok'], 1000)
    const second = noteImageToolInstalled(storage, first, ['claude'], 2000)
    expect(second).toEqual({ tools: ['claude', 'grok'], seen: 2000 })
    expect(imageToolInstalledShown(first, ['claude'], 2000)).toEqual(['claude', 'grok'])
  })

  it('counts one round once however often the home page mounts with it', () => {
    const storage = memoryStorage()
    const first = noteImageToolInstalled(storage, emptyImageToolInstalledNote, ['codex'], 1000)
    expect(noteImageToolInstalled(storage, first, ['codex'], 1000)).toBe(first)
    expect(imageToolInstalledShown(first, ['codex'], 1000)).toEqual(['codex'])
  })

  it('stays closed for the round it was closed on, including after the home page is mounted again', () => {
    const storage = memoryStorage()
    const shown = noteImageToolInstalled(storage, emptyImageToolInstalledNote, ['codex'], 1000)
    const closed = dismissImageToolInstalled(storage, shown, 1000)
    expect(closed).toEqual({ tools: [], seen: 1000 })
    // Back on the home page with the same round still in hand.
    const remounted = readImageToolInstalledNote(storage)
    expect(imageToolInstalledShown(remounted, ['codex'], 1000)).toEqual([])
    expect(noteImageToolInstalled(storage, remounted, ['codex'], 1000)).toBe(remounted)
    // A tool registered after that is news again.
    expect(imageToolInstalledShown(remounted, ['grok'], 3000)).toEqual(['grok'])
  })

  it('closes a notice that was shown before the effect had stored the round', () => {
    const storage = memoryStorage()
    const closed = dismissImageToolInstalled(storage, emptyImageToolInstalledNote, 1000)
    expect(closed).toEqual({ tools: [], seen: 1000 })
    expect(imageToolInstalledShown(closed, ['codex'], 1000)).toEqual([])
  })

  it('keeps only tools the picture tool is registered in, whatever was sent or stored', () => {
    expect(parseImageToolHosts(['grok', 'codexDesktop', 'gemini', '../etc', 7, null, 'claude', 'claude'])).toEqual(['claude', 'grok'])
    expect(parseImageToolHosts('codex')).toEqual([])
    expect(parseImageToolHosts(undefined)).toEqual([])
    expect(readImageToolInstalledNote(memoryStorage('{"tools":["codex","<script>"],"seen":5}'))).toEqual({ tools: ['codex'], seen: 5 })
    for (const raw of ['not json', '[]', 'null', '{"tools":["codex"]}', '{"tools":["codex"],"seen":"5"}', '{"tools":["codex"],"seen":-1}', `{"tools":["${'x'.repeat(600)}"],"seen":1}`]) {
      expect(readImageToolInstalledNote(memoryStorage(raw))).toEqual(emptyImageToolInstalledNote)
    }
  })

  it('never lets storage failures break the page', () => {
    const broken: ImageToolInstalledStorage = {
      getItem: () => { throw new Error('拒绝访问') },
      setItem: () => { throw new Error('拒绝访问') },
    }
    expect(readImageToolInstalledNote(broken)).toEqual(emptyImageToolInstalledNote)
    expect(readImageToolInstalledNote(null)).toEqual(emptyImageToolInstalledNote)
    // 写不进去也照样在这一次里算数：出得来，也关得掉。
    const shown = noteImageToolInstalled(broken, emptyImageToolInstalledNote, ['codex'], 1000)
    expect(shown).toEqual({ tools: ['codex'], seen: 1000 })
    expect(dismissImageToolInstalled(broken, shown, 1000)).toEqual({ tools: [], seen: 1000 })
    expect(dismissImageToolInstalled(null, shown, 1000)).toEqual({ tools: [], seen: 1000 })
  })

  it('names the tools to reopen, and says Codex for the config its CLI and desktop app share', () => {
    expect(imageToolInstalledText(['codex'])).toBe('画图工具已安装至 Codex。重新打开 Codex 后，输入「画一张图」即可使用。')
    expect(imageToolInstalledText(['claude'])).toBe('画图工具已安装至 Claude Code。重新打开 Claude Code 后，输入「画一张图」即可使用。')
    expect(imageToolInstalledText(['claude', 'codex', 'grok'])).toBe('画图工具已安装至 Claude Code、Codex、Grok CLI。重新打开上述工具后，输入「画一张图」即可使用。')
  })
})
