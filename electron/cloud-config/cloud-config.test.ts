import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildAccelerationNodesPayload } from '../acceleration-online-nodes'
import { orderCanvasImageReferenceInputs } from '../canvas-reference-order'
import { buildTemplateReferenceOrder, readTemplateCatalog, type CanvasTemplateEntry } from './canvas-templates'
import { buildCloudConfigSignedText, canonicalJson, cloudConfigFormat, cloudConfigMaximumBytes, type CloudConfigKind } from './envelope'
import { readModelCatalog, resolveCapabilityModel } from './model-capabilities'
import { createCloudConfigStore, fetchCloudConfig, readBundledTime } from './store'

const keys = generateKeyPairSync('ed25519')
const publicKeys = [keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')]
const catalogDirectory = path.resolve(__dirname, '../../bundled-catalog')
const folders: string[] = []

afterEach(async () => {
  for (const folder of folders.splice(0)) await fs.promises.rm(folder, { recursive: true, force: true })
})

function bundled(kind: CloudConfigKind): string {
  return fs.readFileSync(path.join(catalogDirectory, `${kind}.json`), 'utf8')
}

function payloadOf(kind: CloudConfigKind): Record<string, unknown> {
  return structuredClone((JSON.parse(bundled(kind)) as { payload: Record<string, unknown> }).payload)
}

function signText(text: string): string {
  return sign(null, Buffer.from(text, 'utf8'), keys.privateKey).toString('base64')
}

function signed(kind: CloudConfigKind, issuedAt: string, payload: Record<string, unknown> | null): string {
  const digest = payload === null ? null : createHash('sha256').update(canonicalJson(payload)!, 'utf8').digest('hex')
  return JSON.stringify({
    format: cloudConfigFormat(kind), schemaVersion: 1, issuedAt, signature: signText(buildCloudConfigSignedText(kind, issuedAt, digest)!), payload,
  }, null, 2)
}

function versioned(version: string): Record<string, unknown> {
  return { ...payloadOf('model-capabilities'), catalogVersion: version }
}

function open(directory?: string) {
  const root = directory ?? fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-cloud-config-'))
  if (!directory) folders.push(root)
  const log = vi.fn()
  const store = createCloudConfigStore({
    kind: 'model-capabilities', site: 'xm', directory: root, bundled: bundled('model-capabilities'), publicKeys, log,
    read: (payload) => readModelCatalog(payload, { site: 'xm', appVersion: '1.0.0' }),
  })
  return { root, store, log, file: path.join(root, 'xm', 'model-capabilities.json') }
}

const at = (day: number) => `2027-01-0${day}T00:00:00.000Z`

describe('signed canvas configuration', () => {
  it('M05-T01 refuses a signature made for the acceleration node list and keeps the current file', async () => {
    const { store } = open()
    expect(await store.apply(signed('model-capabilities', at(1), versioned('2027.01.01')))).toEqual({ ok: true, state: 'updated' })
    const payload = versioned('2027.01.02')
    const digest = createHash('sha256').update(canonicalJson(payload)!, 'utf8').digest('hex')
    const foreign = JSON.stringify({
      format: cloudConfigFormat('model-capabilities'), schemaVersion: 1, issuedAt: at(2), payload,
      signature: signText(buildAccelerationNodesPayload(at(2), digest)!),
    })
    expect(await store.apply(foreign)).toEqual({ ok: false, reason: 'signature' })
    const crossed = JSON.parse(signed('canvas-templates', at(2), payload)) as Record<string, unknown>
    expect(await store.apply(JSON.stringify({ ...crossed, format: cloudConfigFormat('model-capabilities') }))).toEqual({ ok: false, reason: 'signature' })
    expect(await store.active()).toMatchObject({ source: 'cloud', catalog: { catalogVersion: '2027.01.01' } })
  })

  it('M05-T02 never follows a redirect, stops an oversized body and falls back when the stored file was edited', async () => {
    const url = 'https://updates.test/model-capabilities.json'
    const redirecting = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.redirect === 'error') throw new TypeError('redirected')
      return new Response('{}')
    })
    expect(await fetchCloudConfig({ kind: 'model-capabilities', url, fetch: redirecting })).toBeNull()
    expect(redirecting.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit' })
    const oversized = async () => new Response('x'.repeat(cloudConfigMaximumBytes('model-capabilities') + 1))
    expect(await fetchCloudConfig({ kind: 'model-capabilities', url, fetch: oversized })).toBeNull()
    expect(await fetchCloudConfig({ kind: 'model-capabilities', url, fetch: async () => new Response('gone', { status: 404 }) })).toBeNull()
    expect(await fetchCloudConfig({ kind: 'model-capabilities', url: 'http://updates.test/x.json', fetch: async () => new Response('{}') })).toBeNull()
    expect(await fetchCloudConfig({ kind: 'model-capabilities', url, fetch: async () => new Response('{"a":1}') })).toBe('{"a":1}')

    const { store, file, log } = open()
    await store.apply(signed('model-capabilities', at(1), versioned('2027.01.01')))
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('2027.01.01', '2027.01.09'))
    expect(await store.active()).toMatchObject({ source: 'bundled' })
    expect(log).toHaveBeenCalledWith('cloud-config.stored-rejected', { kind: 'model-capabilities', site: 'xm', reason: 'signature' })
  })

  it('gives up on a server that never answers', async () => {
    const url = 'https://updates.test/model-capabilities.json'
    const silent = (_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('aborted')))
    })
    expect(await fetchCloudConfig({ kind: 'model-capabilities', url, fetch: silent, timeoutMs: 20 })).toBeNull()
  })

  it('M05-T03a keeps the newer stored copy when an older one arrives', async () => {
    const { store } = open()
    await store.apply(signed('model-capabilities', at(3), versioned('2027.01.03')))
    for (const day of [3, 2]) {
      expect(await store.apply(signed('model-capabilities', at(day), versioned('2027.01.02')))).toEqual({ ok: false, reason: 'older' })
    }
    expect(await store.active()).toMatchObject({ source: 'cloud', catalog: { catalogVersion: '2027.01.03' } })
  })

  it('M05-T03b falls back to the packaged copy when nothing valid is stored and an older one arrives', async () => {
    const { store, file } = open()
    const older = signed('model-capabilities', '2026-01-01T00:00:00.000Z', versioned('2026.01.01'))
    expect(await store.apply(older)).toEqual({ ok: false, reason: 'older' })
    expect(await store.active()).toMatchObject({ source: 'bundled' })
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'broken')
    expect(await store.apply(older)).toEqual({ ok: false, reason: 'older' })
    expect(await store.active()).toMatchObject({ source: 'bundled' })
  })

  it('M05-T03c remembers a withdrawal across a restart until something newer arrives', async () => {
    const b = signed('model-capabilities', at(2), versioned('2027.01.02'))
    const { store, root } = open()
    await store.apply(b)
    expect(await store.apply(signed('model-capabilities', at(1), null))).toEqual({ ok: false, reason: 'older' })
    const forged = JSON.parse(signed('model-capabilities', at(4), null)) as Record<string, unknown>
    expect(await store.apply(JSON.stringify({ ...forged, issuedAt: at(5) }))).toEqual({ ok: false, reason: 'signature' })
    expect(await store.active()).toMatchObject({ source: 'cloud', catalog: { catalogVersion: '2027.01.02' } })
    expect(await store.apply(signed('model-capabilities', at(3), null))).toEqual({ ok: true, state: 'withdrawn' })
    expect(await store.active()).toMatchObject({ source: 'bundled' })

    const restarted = open(root).store
    expect(await restarted.active()).toMatchObject({ source: 'bundled' })
    expect(await restarted.apply(b)).toEqual({ ok: false, reason: 'older' })
    expect(await restarted.active()).toMatchObject({ source: 'bundled' })
    expect(await restarted.apply(signed('model-capabilities', at(4), versioned('2027.01.04')))).toEqual({ ok: true, state: 'updated' })
    expect(await restarted.active()).toMatchObject({ source: 'cloud', catalog: { catalogVersion: '2027.01.04' } })
  })

  it('M05-T04 skips a model it does not understand and keeps the others', async () => {
    const { store } = open()
    const payload = payloadOf('model-capabilities')
    const models = payload.models as Record<string, unknown>[]
    const [first] = models
    payload.models = [
      ...models,
      { ...first, id: 'custom', protocolFamily: 'custom-js' },
      { ...first, id: 'elsewhere', endpointUrl: 'https://elsewhere.test' },
      { ...first, id: 'later', minAppVersion: '9.0.0' },
    ]
    expect(await store.apply(signed('model-capabilities', at(1), payload))).toEqual({ ok: true, state: 'updated' })
    const { catalog } = await store.active()
    expect(catalog.models).toHaveLength(models.length)
    expect(catalog.skipped).toBe(3)
  })

  it('rejects a payload whose outer shape is unknown and a file without a signature', async () => {
    const { store } = open()
    expect(await store.apply(signed('model-capabilities', at(1), { models: [] }))).toEqual({ ok: false, reason: 'schema' })
    const unsigned = JSON.parse(signed('model-capabilities', at(1), versioned('2027.01.01'))) as Record<string, unknown>
    delete unsigned.signature
    expect(await store.apply(JSON.stringify(unsigned))).toEqual({ ok: false, reason: 'unsigned' })
    expect(await store.apply('[]')).toEqual({ ok: false, reason: 'malformed' })
    expect(await store.active()).toMatchObject({ source: 'bundled' })
  })
})

describe('canvas templates', () => {
  type Draft = { meta: Record<string, unknown>; slots: Record<string, unknown>[]; graph: { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[]; maxConcurrency: number } }

  function draft(): Draft {
    return (payloadOf('canvas-templates').templates as Draft[])[0]
  }

  function readOne(change: (entry: Draft) => void = () => undefined): CanvasTemplateEntry | null {
    const entry = draft()
    change(entry)
    const catalog = readTemplateCatalog({ catalogVersion: '2027.01.01', templates: [entry] }, { site: 'xm', appVersion: '1.0.0' })!
    expect(catalog.templates.length + catalog.skipped).toBe(1)
    return catalog.templates[0] ?? null
  }

  function slot(entry: Draft, type: string): Record<string, unknown> {
    return entry.slots.find((item) => item.type === type)!
  }

  it('accepts the packaged templates and models for both sites', () => {
    for (const site of ['xm', 'api'] as const) {
      const templates = readTemplateCatalog(payloadOf('canvas-templates'), { site, appVersion: '1.0.0' })!
      expect(templates).toMatchObject({ skipped: 0 })
      expect(templates.templates.length).toBeGreaterThan(0)
      const models = readModelCatalog(payloadOf('model-capabilities'), { site, appVersion: '1.0.0' })!
      expect(models.skipped).toBe(0)
      for (const { meta } of templates.templates) expect(resolveCapabilityModel(models, meta.logicalCapabilityId)?.modality).toBe('image')
    }
    expect(readBundledTime('2026.12.22.1')).toBe(Date.UTC(2026, 11, 22))
  })

  it('M05-T05 refuses expressions, too many nodes, missing fields and unknown parameters', () => {
    expect(readOne()).not.toBeNull()
    const generate = (entry: Draft) => entry.graph.nodes.find(({ kind }) => kind === 'image-generate')!.params as Record<string, unknown>
    const broken: ((entry: Draft) => void)[] = [
      (entry) => { generate(entry).prompt = '{{slot.promo_prompt + 1}}' },
      (entry) => { generate(entry).prompt = '{{slot.nobody}}' },
      (entry) => { generate(entry).prompt = '{{slot.product_image}}' },
      (entry) => { generate(entry).aspectRatio = '{{slot.promo_prompt}}' },
      (entry) => { entry.graph.nodes = Array.from({ length: 25 }, (_, index) => ({ id: `n${index}`, kind: 'output', position: { x: 0, y: 0 }, params: { label: '成品' } })); entry.graph.edges = [] },
      (entry) => { delete slot(entry, 'image').maxCount },
      (entry) => { delete slot(entry, 'text').maxLength },
      (entry) => { delete slot(entry, 'ratio').allowedRatios },
      (entry) => { entry.slots.push({ id: 'tone', type: 'select', label: '色调', required: false }) },
      (entry) => { slot(entry, 'image').options = [] },
      ...['url', 'endpointUrl', 'script', 'code'].map((key) => (entry: Draft) => { generate(entry)[key] = 'x' }),
      (entry) => { entry.meta.preview = { src: 'https://elsewhere.test/a.png' } },
      (entry) => { entry.meta.preview = { src: 'bundled://../a.png' } },
      (entry) => { entry.graph.maxConcurrency = 5 },
      (entry) => { entry.graph.edges.push({ id: 'loop', source: 'n_out', target: 'n_gen', role: 'output', outputIndex: 0 }) },
      (entry) => { entry.graph.edges[0].target = 'nowhere' },
      (entry) => { entry.graph.edges[0].role = 'reference' },
      (entry) => { entry.slots.push(structuredClone(entry.slots[0])) },
    ]
    for (const [index, change] of broken.entries()) expect(readOne(change), `case ${index}`).toBeNull()
  })

  it('M05-T05 skips a template whose default does not fit and never adjusts the default', () => {
    const text = (value: string) => (entry: Draft) => { Object.assign(slot(entry, 'text'), { maxLength: 10, default: value }) }
    expect(readOne(text('一二三四五六七八九十一'))).toBeNull()
    expect(readOne(text('一二三四五六七八九十'))?.slots.find(({ type }) => type === 'text')).toMatchObject({ default: '一二三四五六七八九十' })
    const select = (value: string) => (entry: Draft) => {
      entry.slots.push({ id: 'tone', type: 'select', label: '色调', required: false, default: value, options: [{ value: 'clean', label: '干净' }, { value: 'warm', label: '暖色' }] })
    }
    expect(readOne(select('neon'))).toBeNull()
    expect(readOne(select('clean'))).not.toBeNull()
    const ratio = (value: string) => (entry: Draft) => { slot(entry, 'ratio').default = value }
    expect(readOne(ratio('2:3'))).toBeNull()
    expect(readOne(ratio('3:4'))).not.toBeNull()
  })

  it('keeps the good templates of a file that also has a bad one', () => {
    const bad = draft()
    bad.meta.id = 'xm.tpl.bad'
    slot(bad, 'ratio').default = '2:3'
    const catalog = readTemplateCatalog({ catalogVersion: '2027.01.01', templates: [bad, draft()] }, { site: 'xm', appVersion: '1.0.0' })
    expect(catalog).toMatchObject({ skipped: 1, templates: [{ meta: { id: draft().meta.id } }] })
  })

  it('M05-T06 always puts the product picture ahead of the style picture', () => {
    const reversed = readOne((entry) => { entry.graph.edges.reverse() })!
    const order = buildTemplateReferenceOrder(reversed, 'n_gen')!
    expect(order.slots).toEqual([{ role: 'source', edgeId: 'e_prod_to_gen', outputIndex: 0 }, { role: 'reference', edgeId: 'e_ref_to_gen', outputIndex: 0 }])
    const inputs = [{ edgeId: 'e_ref_to_gen', outputIndex: 0, assetId: 'style' }, { edgeId: 'e_prod_to_gen', outputIndex: 0, assetId: 'product' }]
    expect(orderCanvasImageReferenceInputs(inputs, order).map(({ assetId }) => assetId)).toEqual(['product', 'style'])
  })
})
