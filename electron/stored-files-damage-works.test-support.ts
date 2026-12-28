import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, vi } from 'vitest'
import { createDomainFixture } from './bootstrap/ui-domains/domain-fixture.test-support'
import { createWorksRuntime, type WorksDependencies } from './bootstrap/ui-domains/works'
import { createWorksStore, listWorksAccounts } from './bootstrap/ui-domains/works-store'
import { damageFile, damageSuite, knownOverwrite } from './stored-files-damage-fixtures.test-support'
import { worksDomain } from './ui-bridge/domains/works'
import { until } from './until.test-support'

const owner = { siteId: 'xm', userId: 7 } as const
const page = { id: 'page-' + 'a'.repeat(24), kind: 'web', title: '便签', inSidebar: false } as const
const copy = { entry: 'index.html', files: new Map([['index.html', Buffer.from('<title>便签</title>')]]) }

async function saveWorks(root: string, clearing: string[] = []) {
  const store = createWorksStore(root, owner)
  const directory = path.join(root, 'ui-works', 'xm-7')
  const list = { works: [page], clearing }
  await store.writePage(page.id, copy)
  await store.write(list)
  expect(await store.read()).toEqual(list)
  expect(await store.readPage(page.id)).toEqual(copy)
  return { store, listFile: path.join(directory, 'works.json'), pageFile: path.join(directory, page.id + '.json') }
}

function openWorks(root: string) {
  const dependencies: WorksDependencies = {
    accounts: () => listWorksAccounts(root),
    store: account => createWorksStore(root, account),
    listLibrary: async () => [],
    readMedia: async () => { throw new Error('Unexpected media read') },
    choose: async () => null,
    clearStorage: async () => undefined,
    deleteStorage: async () => undefined,
    openView(options) {
      options.onOpen()
      return { capture: async () => null, place: vi.fn(), close: vi.fn() }
    },
  }
  return createDomainFixture({ definition: worksDomain, create: env => createWorksRuntime(env, dependencies) })
}

export function registerWorkTests(): void {
  damageSuite('app center works index', async (root, kind) => {
    const { store, listFile } = await saveWorks(root)
    const bytes = await damageFile(listFile, kind)
    const fixture = openWorks(root)
    try {
      const listed = await fixture.call('getWorks')
      if (kind === 'unknown' || kind === 'future') {
        expect(listed).toMatchObject({ ok: true, data: { added: [page] } })
      } else {
        expect(listed).toMatchObject({ ok: false, error: { customerMessage: '我的作品暂时读不到，请重新读取', retryable: true } })
        expect(await fixture.call('setInSidebar', { workId: page.id, inSidebar: true })).toMatchObject({ ok: false, error: { code: 'FAILED' } })
      }
      expect(await store.readPage(page.id)).toEqual(copy)
      expect(await readFile(listFile)).toEqual(bytes)
    } finally {
      fixture.host.dispose()
    }
  })

  damageSuite('imported web work', async (root, kind) => {
    const { pageFile } = await saveWorks(root)
    const bytes = await damageFile(pageFile, kind)
    const fixture = openWorks(root)
    try {
      expect(await fixture.call('getWorks')).toMatchObject({ ok: true, data: { added: [page] } })
      const place = { bounds: { x: 0, y: 0, width: 800, height: 600 }, visible: true }
      expect(await fixture.call('openWork', { workId: page.id, ...place })).toMatchObject({ ok: true, data: { opening: true } })
      const outcome = kind === 'unknown' ? { state: 'open' } : { state: 'failed', message: '这个作品的文件找不到了' }
      await until(() => expect(fixture.events()).toMatchObject([{ type: 'view', workId: page.id, ...outcome }]))
      expect(await readFile(pageFile)).toEqual(bytes)
    } finally {
      fixture.host.dispose()
    }
  })

  for (const startup of [true, false]) {
    knownOverwrite(startup ? 'works cleanup at startup' : 'pinning a work to the sidebar', async root => {
      const { listFile, store } = await saveWorks(root, startup ? ['page-' + 'b'.repeat(24)] : [])
      const bytes = await damageFile(listFile, 'future')
      const fixture = openWorks(root)
      try {
        expect(await fixture.call('getWorks')).toMatchObject({ ok: true, data: { added: [page] } })
        if (!startup) {
          expect(await readFile(listFile)).toEqual(bytes)
          expect(await fixture.call('setInSidebar', { workId: page.id, inSidebar: true })).toMatchObject({ ok: true })
        }
        expect(await store.readPage(page.id)).toEqual(copy)
        return (await readFile(listFile)).equals(bytes)
      } finally {
        fixture.host.dispose()
      }
    })
  }
}
