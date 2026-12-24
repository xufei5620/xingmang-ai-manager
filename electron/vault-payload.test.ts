import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { VaultAsset } from './vault-assets'
import { buildVaultPayload } from './vault-payload'

const copyId = '8a064169-bd9d-4c7e-ae10-ed63d4184aaf'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const image: VaultAsset = { kind: 'image', id: 'A'.repeat(43), extension: 'png', bytes: Buffer.from('image') }
const video: VaultAsset = { kind: 'video', id: 'B'.repeat(43), extension: 'mp4', bytes: Buffer.from('video') }
const audio: VaultAsset = { kind: 'audio', id: 'C'.repeat(43), extension: 'wav', bytes: Buffer.from('audio') }

describe('vault copy payload', () => {
  it('keeps chat prose and text attachments inert while dropping runtime links, credentials and ownership', () => {
    const text = 'https://example.invalid/ 打开 C:\\test\\file.txt {"assetId":"unrelated"}'
    const source = {
      version: 3, owner: 'xm-account:7', siteId: 'solov', userId: '7', accessToken: 'old-token',
      conversation: {
        id: 'old-chat', title: '旅程', draft: text, draftImages: [{ assetId: image.id }],
        settings: { systemPrompt: text, model: 'model', group: 'old-group', parameters: { temperature: 0.5 } },
        messages: [
          { id: 'm1', role: 'user', content: text, files: [{ name: 'file.txt', text, path: 'old-file' }],
            assets: [{ assetId: image.id, fileName: 'xingmang-' + image.id + '.png', localUrl: 'old-url' }] },
          { id: 'm2', role: 'assistant', content: '成片', video: { requestId: 'old-request',
            clip: { assetId: video.id, thumbnailUrl: 'old-thumbnail', durationSeconds: 3 } } },
        ],
      },
    }
    const before = JSON.stringify(source)
    const { content, files } = buildVaultPayload('conversation', copyId, source, [image, video])
    const result = JSON.parse(content)
    expect(result).toMatchObject({ version: 1, kind: 'conversation', copyId })
    const [picture, clip] = result.assets
    expect(picture).toEqual({ id: expect.stringMatching(uuid), kind: 'image', path: 'assets/' + picture.id + '.png', size: image.bytes.length })
    expect(clip).toEqual({ id: expect.stringMatching(uuid), kind: 'video', path: 'assets/' + clip.id + '.mp4', size: video.bytes.length })
    expect(new Set([copyId, picture.id, clip.id]).size).toBe(3)
    expect(files).toEqual([{ path: picture.path, bytes: image.bytes }, { path: clip.path, bytes: video.bytes }])
    expect(result.data.conversation).toEqual({
      id: copyId, title: '旅程', draft: text, draftImages: [{ assetId: picture.id }],
      settings: { systemPrompt: text, model: 'model', parameters: { temperature: 0.5 } },
      messages: [
        { id: 'm1', role: 'user', content: text, files: [{ name: 'file.txt', text }], assets: [{ assetId: picture.id }] },
        { id: 'm2', role: 'assistant', content: '成片', video: { clip: { assetId: clip.id, durationSeconds: 3 } } },
      ],
    })
    expect(content).not.toMatch(/old-|xm-account|solov|userId|owner|accessToken/)
    expect(JSON.stringify(source)).toBe(before)
  })

  it('copies the studio edit, music and finished video without a canvas or pending generation binding', () => {
    const source = {
      version: 1, name: '画面', canvasProjectId: 'old-project',
      project: {
        version: 1, settings: { idea: '夕阳', fit: 'cover', textGroup: 'old-group' },
        shots: [{ id: 'shot', image: { assetId: image.id, url: 'old-url' }, clip: { assetId: video.id },
          caption: '黄昏', requestId: 'old-request', unconfirmed: true, unrecorded: true, trimEnd: 1 }],
        music: { name: '音乐', assetId: audio.id, clipSound: 'quiet' }, exported: { assetId: video.id },
      },
    }
    const { content } = buildVaultPayload('studio', copyId, source, [image, video, audio])
    const { data, assets } = JSON.parse(content)
    expect(data.project).toEqual({
      version: 1, settings: { idea: '夕阳', fit: 'cover' },
      shots: [{ id: 'shot', image: { assetId: assets[0].id }, clip: { assetId: assets[1].id }, caption: '黄昏', trimEnd: 1 }],
      music: { name: '音乐', assetId: assets[2].id, clipSound: 'quiet' }, exported: { assetId: assets[1].id },
    })
    expect(content).not.toMatch(/old-|canvasProjectId|unconfirmed|unrecorded/)
  })

  it('rewrites all workflow references, keeps graph links, and strips nested locations and task identifiers', () => {
    const settings = {
      adoptedAssetId: image.id, imageEditMask: { sourceAssetId: image.id, points: [[0, 1]] },
      title: '/imagine 夕阳', storyboardTask: { kind: 'scene' },
      nested: { local_path: 'old-path', serverURL: 'old-url', href: 'old-href', jobId: 'old-job',
        directory: 'old-directory', api_key: 'old-key', owner: 'old-user', projectId: 'old-project', sessionRevision: 42,
        scope: 'old-scope', site: 'old-site', runId: 'old-run', previous_asset_id: image.id },
    }
    const workflow = {
      schemaVersion: 2, name: '画布', nodes: [{ id: 'n', kind: 'image-edit', data: {
        settings, result: { kind: 'image', assetId: image.id, taskId: 'old-task', localUrl: 'old-uri' },
        candidateAssetIds: [image.id, image.id], prompt: '夕阳',
      } }], edges: [{ id: 'edge', source: 'n', target: 'n' }],
      sequences: [{ clips: [{ assetId: video.id, mediaKind: 'video', takeId: 'video-' + video.id, sourceNodeId: 'n', requestId: 'old-request' }],
        audioClips: [{ assetId: audio.id }], exportedAssetId: video.id }],
    }
    const { content } = buildVaultPayload('canvas', copyId, workflow, [video, audio, image])
    const { data, assets } = JSON.parse(content)
    const [film, music, picture] = assets
    expect(data.nodes[0].data).toMatchObject({
      result: { assetId: picture.id }, candidateAssetIds: [picture.id, picture.id],
      settings: { adoptedAssetId: picture.id, imageEditMask: { sourceAssetId: picture.id, points: [[0, 1]] },
        title: '/imagine 夕阳', storyboardTask: { kind: 'scene' }, nested: { previous_asset_id: picture.id } },
    })
    expect(data.edges).toEqual(workflow.edges)
    expect(data.sequences).toEqual([{ clips: [{ assetId: film.id, mediaKind: 'video', takeId: 'video-' + film.id, sourceNodeId: 'n' }],
      audioClips: [{ assetId: music.id }], exportedAssetId: film.id }])
    expect(content).not.toMatch(/old-|sessionRevision|AAAAA|BBBBB|CCCCC/)
  })

  it('does not leave phantom clips or results for in-flight generations', () => {
    const conversation = { messages: [{ role: 'assistant', content: '文字', video: { requestId: 'old', unconfirmed: true } }] }
    const { content } = buildVaultPayload('conversation', copyId, { conversation }, [])
    expect(JSON.parse(content).data.conversation.messages).toEqual([{ role: 'assistant', content: '文字' }])
    const nodes = [{ data: { prompt: '描述', result: { kind: 'video', taskId: 'old' } } }]
    const workflow = buildVaultPayload('canvas', copyId, { nodes }, [])
    expect(JSON.parse(workflow.content).data.nodes).toEqual([{ data: { prompt: '描述' } }])
  })

  it.each([image, video])('exports an independent $kind and only its selected bytes', (asset) => {
    const kind = asset.kind === 'image' ? 'image' : 'video'
    const source = { assetId: asset.id, path: 'old-path', taskId: 'old-task' }
    const { content, files } = buildVaultPayload(kind, copyId, source, [asset])
    const { data, assets } = JSON.parse(content)
    expect(data).toEqual({ assetId: assets[0].id })
    expect(files[0].path).toBe('assets/' + data.assetId + '.' + asset.extension)
    expect(files[0].bytes).toEqual(asset.bytes)
    expect(buildVaultPayload(kind, copyId, source, [asset]).files[0].path).not.toBe(files[0].path)
  })

  it('rejects missing, repeated, mismatched and unrelated files, and malformed identifiers', () => {
    const source = { assetId: image.id }
    expect(() => buildVaultPayload('canvas', copyId, {}, new Array<VaultAsset>(1))).toThrow()
    for (const assets of [[], [image, image], [image, audio], [video], [{ ...image, kind: 'video' as const, extension: 'mp4' }],
      [{ ...image, extension: 'mp4' }], [{ ...image, extension: 'png/../../a' }], [{ ...image, bytes: Buffer.alloc(0) }]]) {
      expect(() => buildVaultPayload('image', copyId, source, assets)).toThrow()
    }
    for (const id of [copyId.toUpperCase(), copyId.replace('-4c7e', '-1c7e'), '../' + copyId]) {
      expect(() => buildVaultPayload('image', id, source, [image])).toThrow()
    }
    expect(() => buildVaultPayload('canvas', copyId, { candidateAssetIds: [image.id, ''] }, [image])).toThrow()
    expect(() => buildVaultPayload('canvas', copyId, { settings: { lutAssetId: 'unknown' } }, [])).toThrow()
  })

  it('uses the legacy library extension for every supported media format', () => {
    for (const [asset, extensions] of [[image, ['png', 'jpg', 'webp']], [video, ['mp4']], [audio, ['mp3', 'wav', 'ogg', 'm4a']]] as const) {
      for (const extension of extensions) {
        const { content, files } = buildVaultPayload('canvas', copyId, { assetId: asset.id }, [{ ...asset, extension }])
        const { data } = JSON.parse(content)
        expect(files[0].path).toBe('assets/' + data.assetId + '.' + extension)
      }
    }
  })

  it('rejects prototype keys, executable properties, cyclic references and oversized structures', () => {
    for (const key of ['__proto__', 'prototype', 'constructor']) {
      const data = JSON.parse('{"settings":{"' + key + '":{"polluted":true}}}')
      expect(() => buildVaultPayload('canvas', copyId, data, [])).toThrow()
    }
    let ran = false
    const trap = { get prompt() { ran = true; return 'secret' } }
    expect(() => buildVaultPayload('canvas', copyId, trap, [])).toThrow()
    expect(ran).toBe(false)
    const cycle: Record<string, unknown> = {}
    cycle.loop = cycle
    expect(() => buildVaultPayload('canvas', copyId, cycle, [])).toThrow()
    let deep = {}
    for (let i = 0; i < 100; i++) deep = { child: deep }
    expect(() => buildVaultPayload('canvas', copyId, deep, [])).toThrow()
    expect(() => buildVaultPayload('canvas', copyId, { prompt: '字'.repeat(11_200_000) }, [])).toThrow()
  })

  it('bounds total media at 64 files and 512 MiB without copying buffers in memory', () => {
    const shared = Buffer.alloc(8 * 1024 * 1024)
    const assets = Array.from({ length: 64 }, (_, i) => ({ ...video, id: String(i).padStart(43, 'A'), bytes: shared }))
    const source = { candidateAssetIds: assets.map(({ id }) => id) }
    const { files } = buildVaultPayload('canvas', copyId, source, assets)
    expect(files).toHaveLength(64)
    expect(files.every(({ bytes }) => bytes === shared)).toBe(true)
    expect(() => buildVaultPayload('canvas', copyId, source, [...assets, image])).toThrow(/上限/)
    const over = [{ ...assets[0], bytes: Buffer.alloc(shared.length + 1) }, ...assets.slice(1)]
    expect(() => buildVaultPayload('canvas', copyId, source, over)).toThrow(/上限/)
  })

  it('never derives paths from arbitrary text or treats text as a structured reference with random inputs', () => {
    fc.assert(fc.property(fc.string(), (text) => {
      const source = { nodes: [{ data: { prompt: text, result: { assetId: image.id, localUrl: text } } }] }
      const { content, files } = buildVaultPayload('canvas', copyId, source, [image])
      const { data, assets } = JSON.parse(content)
      expect(data.nodes[0].data).toEqual({ prompt: text, result: { assetId: assets[0].id } })
      expect(assets[0].id).toMatch(uuid)
      expect(files[0].path).toBe('assets/' + assets[0].id + '.png')
    }))
  })
})
