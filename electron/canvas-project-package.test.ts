import fs from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  buildCanvasProjectPackage,
  maximumCanvasProjectAssets,
  parseCanvasProjectPackage,
  parseCanvasProjectWorkflow,
  readCanvasProjectAssetSources,
  remapCanvasProjectWorkflow,
} from './canvas-project-package'

const assetId = 'A'.repeat(43)
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

function workflow(): string {
  return JSON.stringify({
    schemaVersion: 2, name: '离线工程', nodes: [{
      id: 'image-1', kind: 'image-input', definitionVersion: 1, position: { x: 0, y: 0 },
      data: { prompt: '', model: '', result: { kind: 'image', assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png' }, candidateAssetIds: [assetId] },
    }], edges: [],
  })
}

describe('canvas project package', () => {
  it('round-trips owned image bytes and remaps stable references', () => {
    const content = buildCanvasProjectPackage(workflow(), [{
      asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png', fileName: `xingmang-${assetId}.png` },
      bytes: png,
    }], '2026-08-13T00:00:00.000Z')
    const parsed = parseCanvasProjectPackage(content)
    const replacement = 'B'.repeat(43)
    const remapped = remapCanvasProjectWorkflow(parsed.workflow, new Map([[assetId, replacement]]))

    expect(parsed.assets[0].bytes.equals(png)).toBe(true)
    expect(remapped).not.toContain(assetId)
    expect(remapped).toContain(replacement)
    expect(content).not.toMatch(/apiKey|accessToken|refreshToken|Authorization|[A-Z]:\\/i)
  })

  it('refuses too many assets before reading any body', async () => {
    let reads = 0
    const ids = Array.from({ length: maximumCanvasProjectAssets + 1 }, (_, index) => String(index).padStart(43, 'a'))
    await expect(readCanvasProjectAssetSources(ids, async (id) => {
      reads += 1
      return { asset: { assetId: id, localUrl: `xingmang-asset://image/${id}`, mimeType: 'image/png', fileName: 'x.png' }, bytes: png }
    })).rejects.toThrow('画布项目资产数量超出安全上限')
    expect(reads).toBe(0)
  })

  it('reads with bounded concurrency and stops once the byte budget is exceeded', async () => {
    let active = 0
    let maxActive = 0
    let reads = 0
    const big = Buffer.alloc(30 * 1024 * 1024)
    const ids = Array.from({ length: maximumCanvasProjectAssets }, (_, index) => String(index).padStart(43, 'a'))
    await expect(readCanvasProjectAssetSources(ids, async (id) => {
      reads += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 1))
      active -= 1
      return { asset: { assetId: id, localUrl: `xingmang-asset://image/${id}`, mimeType: 'image/png', fileName: 'x.png' }, bytes: big }
    })).rejects.toThrow('画布项目超出 96 MB 安全上限')
    expect(maxActive).toBeLessThanOrEqual(4)
    expect(reads).toBeLessThan(10)
  })

  it('keeps the requested order when every asset fits', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((character) => character.repeat(43))
    const sources = await readCanvasProjectAssetSources(ids, async (id) => {
      await new Promise((resolve) => setTimeout(resolve, id.startsWith('a') ? 5 : 0))
      return { asset: { assetId: id, localUrl: `xingmang-asset://image/${id}`, mimeType: 'image/png', fileName: 'x.png' }, bytes: png }
    })
    expect(sources.map((source) => source.asset.assetId)).toEqual(ids)
  })

  it('accepts every node data field the renderer schema can serialize', () => {
    // The renderer's serializer and this validator are two hand-maintained
    // lists in different tsconfig programs, so nothing makes them agree.
    // `group` and `imageResolution` were added to the schema and not here,
    // which failed every autosave whose node carried either one.
    const schema = fs.readFileSync(
      path.join(__dirname, '..', 'canvas-v2', 'src', 'persistence', 'workflow-schema.ts'),
      'utf8',
    )
    const block = schema.slice(schema.indexOf('interface PersistedWorkflowNodeV2'))
    const dataBlock = block.slice(block.indexOf('data: {'), block.indexOf('\n}'))
    const fields = [...dataBlock.matchAll(/^\s{4}([a-zA-Z]+)\??:/gm)].map((match) => match[1])
    expect(fields).toContain('group')
    expect(fields).toContain('imageResolution')
    expect(fields).toContain('latestAttemptDurationMs')

    const sample: Record<string, unknown> = {
      prompt: '多行\n提示词', model: 'gpt-image-2', group: '生图分组', quality: 'low',
      size: '1152x1536', imageResolution: '4K', seconds: '5',
      result: { kind: 'image', assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png' },
      settings: { videoMode: 'auto' }, candidateAssetIds: [assetId],
      latestAttemptDurationMs: 8_123,
      // The xingmang-canvas kernel's six (#1393); the validator has taken them since #1425.
      dirty: true, imageCandidateCount: 2, videoCandidateCount: 4, outputText: '生成的文字', textWebSearch: true,
      promptReferences: [{ start: 0, end: 2, presetId: 'preset-1', version: 1, name: '预设', prompt: '多行' }],
    }
    // Every declared field must be represented in the sample, so a new schema
    // field cannot slip past this test either.
    expect(Object.keys(sample).sort()).toEqual([...fields].sort())

    const document = JSON.parse(workflow())
    document.nodes[0].data = sample
    expect(() => parseCanvasProjectWorkflow(JSON.stringify(document))).not.toThrow()
  })

  it('accepts every asset reference field the renderer schema can serialize', () => {
    const schema = fs.readFileSync(
      path.join(__dirname, '..', 'canvas-v2', 'src', 'persistence', 'workflow-schema.ts'),
      'utf8',
    )
    const block = schema.slice(schema.indexOf('interface PersistedAssetRefV2'))
    const fields = [...block.slice(0, block.indexOf('\n}')).matchAll(/^\s{2}([a-zA-Z]+)\??:/gm)].map((match) => match[1])
    expect(fields).toContain('durationSeconds')

    const sample: Record<string, unknown> = {
      kind: 'video',
      assetId,
      localUrl: `xingmang-asset://video/${assetId}`,
      mimeType: 'video/mp4',
      width: 1280,
      height: 720,
      durationSeconds: 5.2,
      taskId: 'task-1',
    }
    expect(Object.keys(sample).sort()).toEqual([...fields].sort())

    const document = JSON.parse(workflow())
    document.nodes[0].data.result = sample
    expect(() => parseCanvasProjectWorkflow(JSON.stringify(document))).not.toThrow()
    document.nodes[0].data.result = { ...sample, filePath: 'C:\\\\Users\\\\secret.mp4' }
    expect(() => parseCanvasProjectWorkflow(JSON.stringify(document))).toThrow('未知或敏感字段')
  })

  it('rejects sensitive fields, remote locations and dangling edges', () => {
    const sensitive = JSON.parse(workflow())
    sensitive.nodes[0].data.settings = { apiKey: 'sk-secret' }
    expect(() => parseCanvasProjectWorkflow(JSON.stringify(sensitive))).toThrow('不安全')
    sensitive.nodes[0].data.settings = { source: 'https://private.invalid/x' }
    expect(() => parseCanvasProjectWorkflow(JSON.stringify(sensitive))).toThrow('不安全')
    const dangling = JSON.parse(workflow())
    dangling.edges = [{ id: 'e', source: 'missing', sourceHandle: 'out:image', target: 'image-1', targetHandle: 'in:image' }]
    expect(() => parseCanvasProjectWorkflow(JSON.stringify(dangling))).toThrow('不存在的节点')
    const hostileViewport = JSON.parse(workflow())
    hostileViewport.viewport = { x: 0, y: 0, zoom: 1, accessToken: 'hidden' }
    expect(() => parseCanvasProjectWorkflow(JSON.stringify(hostileViewport))).toThrow('视口格式错误')
  })

  it('rejects damaged, duplicated and excessive asset entries', () => {
    const content = JSON.parse(buildCanvasProjectPackage(workflow(), []))
    const encoded = png.toString('base64')
    const sha256 = '0'.repeat(64)
    content.assets = [{ assetId, mimeType: 'image/png', bytesBase64: encoded, sha256 }]
    expect(() => parseCanvasProjectPackage(JSON.stringify(content))).toThrow('完整性')
    content.assets = Array.from({ length: maximumCanvasProjectAssets + 1 }, () => ({ assetId, mimeType: 'image/png', bytesBase64: encoded, sha256 }))
    expect(() => parseCanvasProjectPackage(JSON.stringify(content))).toThrow('资产清单')
  })

  it('rejects unbounded or sensitive provenance metadata', () => {
    const content = JSON.parse(buildCanvasProjectPackage(workflow(), []))
    content.provenance = [{ name: '来源', license: 'MIT', accessToken: 'hidden' }]
    expect(() => parseCanvasProjectPackage(JSON.stringify(content))).toThrow('未知或敏感字段')
    content.provenance = Array.from({ length: 65 }, () => ({ name: '来源', license: 'MIT' }))
    expect(() => parseCanvasProjectPackage(JSON.stringify(content))).toThrow('来源清单')
  })

  it('keeps audio and video references without treating them as embedded images', () => {
    const audioId = 'C'.repeat(43)
    const videoId = 'D'.repeat(43)
    const content = JSON.stringify({
      schemaVersion: 2, name: '媒体项目', mediaGroups: { image: '生图分组', video: 'grok', text: '对话分组', imageModel: 'gpt-image-2', videoModel: 'grok-imagine-video', textModel: 'gpt-5.4' },
      nodes: [
        { id: 'audio', kind: 'audio-input', definitionVersion: 1, position: { x: 0, y: 0 }, data: { prompt: '', model: '', result: { kind: 'audio', assetId: audioId, localUrl: `xingmang-asset://audio/${audioId}`, mimeType: 'audio/wav' } } },
        { id: 'video', kind: 'video-input', definitionVersion: 1, position: { x: 300, y: 0 }, data: { prompt: '', model: '', seconds: '5', result: { kind: 'video', assetId: videoId, localUrl: `xingmang-asset://video/${videoId}`, mimeType: 'video/mp4' } } },
      ],
      edges: [],
    })
    const parsed = parseCanvasProjectWorkflow(content)
    expect(parsed.assetIds).toEqual([])
    expect(parsed.workflow).toMatchObject({
      mediaGroups: {
        image: '生图分组', video: 'grok', text: '对话分组',
        imageModel: 'gpt-image-2', videoModel: 'grok-imagine-video', textModel: 'gpt-5.4',
      },
    })
    expect(buildCanvasProjectPackage(content, [])).toContain(`xingmang-asset://audio/${audioId}`)
  })

  it('accepts drama fields persisted in the existing settings bag', () => {
    const document = JSON.parse(workflow())
    document.nodes[0] = {
      id: 'char-1', kind: 'drama-character', definitionVersion: 1, position: { x: 12, y: 24 },
      data: {
        prompt: '定妆', model: '',
        settings: { assetKind: 'character', name: '虞晚', elementId: 'yuwan', appearance: '红衣金饰', locked: true },
      },
    }
    expect(() => parseCanvasProjectWorkflow(JSON.stringify(document))).not.toThrow()
  })

  it('accepts the node data keys the canvas kernel adds and checks their shape', () => {
    // A rollback to this release must still open what the kernel saved (#1392).
    const reference = { start: 0, end: 4, presetId: 'cinematic-poster', version: 2, name: '名'.repeat(160), prompt: '电影感海报' }
    function withData(extra: Record<string, unknown>): string {
      const document = JSON.parse(workflow())
      document.nodes[0].data = { ...document.nodes[0].data, ...extra }
      return JSON.stringify(document)
    }
    const accepted = withData({
      dirty: true, textWebSearch: false, imageCandidateCount: 4, videoCandidateCount: 1,
      outputText: '生成好的文案\n第二行'.repeat(1_000), promptReferences: [reference],
    })
    expect(parseCanvasProjectWorkflow(accepted).workflow).toMatchObject({
      nodes: [{ data: { dirty: true, imageCandidateCount: 4, promptReferences: [reference] } }],
    })

    const rejected: Array<[Record<string, unknown>, string]> = [
      [{ dirty: 'yes' }, '开关错误'],
      [{ textWebSearch: 1 }, '开关错误'],
      [{ imageCandidateCount: 5 }, '生成数量错误'],
      [{ imageCandidateCount: 1.5 }, '生成数量错误'],
      [{ videoCandidateCount: 0 }, '生成数量错误'],
      [{ outputText: 'x'.repeat(32_001) }, '输出文字错误'],
      [{ outputText: 'bad\0text' }, '输出文字错误'],
      [{ promptReferences: { 0: reference } }, '提示词引用格式错误'],
      [{ promptReferences: Array.from({ length: 65 }, () => reference) }, '提示词引用格式错误'],
      [{ promptReferences: [{ ...reference, start: 5, end: 4 }] }, '提示词引用格式错误'],
      [{ promptReferences: [{ ...reference, end: 100_001 }] }, '提示词引用格式错误'],
      [{ promptReferences: [{ ...reference, version: 0 }] }, '提示词引用格式错误'],
      [{ promptReferences: [{ ...reference, name: '名'.repeat(161) }] }, '提示词引用格式错误'],
      [{ promptReferences: [{ ...reference, presetId: '' }] }, '提示词引用格式错误'],
      [{ promptReferences: [{ ...reference, prompt: 'bad\0' }] }, '提示词引用格式错误'],
      [{ promptReferences: [{ ...reference, apiKey: 'sk-secret' }] }, '未知或敏感字段'],
      [{ promptReferences: [{ ...reference, url: 'https://evil.test' }] }, '未知或敏感字段'],
    ]
    for (const [extra, message] of rejected) {
      expect(() => parseCanvasProjectWorkflow(withData(extra)), JSON.stringify(extra).slice(0, 80)).toThrow(message)
    }
  })

  it('treats a note\'s own text as prose and keeps the location rule everywhere else', () => {
    function withNode(kind: string, settings: Record<string, unknown>): string {
      const document = JSON.parse(workflow())
      document.nodes[0] = { id: 'note-1', kind, definitionVersion: 1, position: { x: 0, y: 0 }, data: { prompt: '', model: '', settings } }
      return JSON.stringify(document)
    }
    // What people paste on a sticky note: links, slash commands, file paths.
    for (const text of ['https://example.com/brief', '/imagine 一只猫', 'D:\\素材\\参考.png', '\\\\server\\share', 'data:text/plain,hi', 'x'.repeat(100_000)]) {
      expect(() => parseCanvasProjectWorkflow(withNode('note', { text, color: 'yellow' })), text.slice(0, 40)).not.toThrow()
    }
    expect(() => parseCanvasProjectWorkflow(withNode('note', { text: 'x'.repeat(100_001) }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('note', { text: 'bad\0text' }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('note', { text: 42 }))).toThrow('设置不安全')
    // The same strings on any other node kind or under any other key are
    // still locations.
    expect(() => parseCanvasProjectWorkflow(withNode('prompt', { text: 'https://example.com/brief' }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('note', { text: '便签', source: 'https://example.com' }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('note', { text: '便签', nested: { text: 'D:\\素材' } }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('note', { text: 'x'.repeat(10_001), color: 'x'.repeat(10_001) }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('note', { text: '便签', apiKey: 'sk-secret' }))).toThrow('设置不安全')
  })

  it('keeps node names, group names and the drama bible style as typed and the location rule everywhere else (#1368 item 4)', () => {
    function withNode(kind: string, settings: Record<string, unknown>): string {
      const document = JSON.parse(workflow())
      document.nodes[0] = { id: 'named-1', kind, definitionVersion: 1, position: { x: 0, y: 0 }, data: { prompt: '', model: '', settings } }
      return JSON.stringify(document)
    }
    // What people type as a name or a style: a link, a slash command, a drive, a share.
    const labels = ['https://www.xiaohongshu.com/explore/1 的配色', '/imagine 赛博朋克', 'D:\\素材\\猫', '\\\\server\\share', 'data:先放这里', 'file:草稿', 'x'.repeat(10_000)]
    for (const label of labels) {
      for (const kind of ['image-generate', 'group', 'note', 'drama-bible']) {
        expect(() => parseCanvasProjectWorkflow(withNode(kind, { title: label })), `${kind} ${label.slice(0, 30)}`).not.toThrow()
      }
      expect(() => parseCanvasProjectWorkflow(withNode('drama-bible', { stylePrompt: label, aspectRatio: '16:9' })), label.slice(0, 30)).not.toThrow()
      expect(() => parseCanvasProjectWorkflow(withNode('note', { text: label, title: label })), label.slice(0, 30)).not.toThrow()
    }
    expect(() => parseCanvasProjectWorkflow(withNode('group', { title: 'x'.repeat(10_001) }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('drama-bible', { stylePrompt: 'x'.repeat(10_001) }))).toThrow('设置不安全')
    // Every other key, nested names and the style key on other kinds are still locations.
    expect(() => parseCanvasProjectWorkflow(withNode('drama-bible', { stylePrompt: '厚涂', worldTone: 'https://example.com' }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('drama-shot', { stylePrompt: 'https://example.com' }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('group', { title: '分组', source: 'D:\\素材' }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('group', { title: '分组', nested: { title: 'https://example.com' } }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('group', { title: { url: 'https://example.com' } }))).toThrow('设置不安全')
    expect(() => parseCanvasProjectWorkflow(withNode('group', { title: '分组', apiKey: 'sk-secret' }))).toThrow('设置不安全')
  })

  it('accepts a mask-sized settings array and still bounds it', () => {
    function withMask(pointCount: number): string {
      const document = JSON.parse(workflow())
      const points = Array.from({ length: pointCount }, (_, index) => ({ x: (index % 64) / 64, y: Math.floor(index / 64) / 64 }))
      document.nodes[0].data.settings = { imageEditMask: { version: 1, sourceAssetId: assetId, strokes: [{ tool: 'brush', size: 0.05, points }] } }
      return JSON.stringify(document)
    }
    expect(() => parseCanvasProjectWorkflow(withMask(4_096))).not.toThrow()
    expect(() => parseCanvasProjectWorkflow(withMask(4_097))).toThrow('设置不安全')
  })

  describe('node settings location rule with random inputs', () => {
    function withNode(kind: string, settings: Record<string, unknown>): string {
      const document = JSON.parse(workflow())
      document.nodes[0] = { id: 'named-1', kind, definitionVersion: 1, position: { x: 0, y: 0 }, data: { prompt: '', model: '', settings } }
      return JSON.stringify(document)
    }
    const kinds = fc.constantFrom('image-generate', 'group', 'note', 'drama-bible', 'drama-shot', 'prompt', 'future-node')
    const location = fc.tuple(fc.constantFrom('https://', 'http://', 'data:', 'file:', '/', 'D:\\', 'c:/', '\\\\'), fc.string({ maxLength: 40 })).map(([start, rest]) => start + rest)
    const key = fc.string({ minLength: 1, maxLength: 24 }).filter((name) => !/(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|secret|password)/i.test(name))

    it('accepts any name of up to 10 000 characters as a title on any kind', () => {
      fc.assert(fc.property(kinds, fc.oneof(location, fc.string({ maxLength: 200 })), (kind, title) => {
        expect(() => parseCanvasProjectWorkflow(withNode(kind, { title }))).not.toThrow()
      }))
    })

    it('still refuses a location under any other root key, unless it is a note\'s text or the drama bible\'s style', () => {
      fc.assert(fc.property(kinds, key, location, (kind, name, value) => {
        const exempt = name === 'title' || (kind === 'note' && name === 'text') || (kind === 'drama-bible' && name === 'stylePrompt')
        const parse = () => parseCanvasProjectWorkflow(withNode(kind, { [name]: value }))
        if (exempt) expect(parse).not.toThrow()
        else expect(parse).toThrow('设置不安全')
      }))
    })

    it('still refuses a location nested under a name key', () => {
      fc.assert(fc.property(kinds, fc.constantFrom('title', 'stylePrompt', 'text'), location, (kind, name, value) => {
        expect(() => parseCanvasProjectWorkflow(withNode(kind, { [name]: { [name]: value } }))).toThrow('设置不安全')
        expect(() => parseCanvasProjectWorkflow(withNode(kind, { [name]: [value] }))).toThrow('设置不安全')
      }))
    })
  })

  describe('workflow timeline sequences (契约 1)', () => {
    const videoId = 'V'.repeat(43)
    const audioId = 'M'.repeat(43)
    const exportId = 'E'.repeat(43)
    const imageId = 'I'.repeat(43)

    function validSequence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        id: 'seq-main',
        name: '主序列',
        aspectRatio: '16:9',
        fps: 30,
        clips: [
          {
            id: 'clip-1',
            sourceNodeId: 'image-1',
            takeId: 'take-1',
            assetId: videoId,
            mediaKind: 'video',
            label: '镜头 1',
            startSeconds: 0,
            durationSeconds: 5,
            sourceDurationSeconds: 6,
            trimInSeconds: 0.5,
            trimOutSeconds: 0.5,
            linkMode: 'slot-preserving',
            gain: 1,
            muted: false,
            borrowed: true,
            requestId: 'req-1',
            unconfirmed: false,
            unrecorded: false,
            transitionOut: { kind: 'dissolve', durationSeconds: 0.5 },
          },
          {
            id: 'clip-2',
            assetId: imageId,
            mediaKind: 'image',
            label: '静态插图',
            startSeconds: 5,
            durationSeconds: 3,
            trimInSeconds: 0,
            trimOutSeconds: 0,
          },
        ],
        subtitles: [
          { id: 'sub-1', clipId: 'clip-1', text: '第一句台词', startSeconds: 0, durationSeconds: 5, position: 'bottom', size: 'md' },
        ],
        audioClips: [
          { id: 'aud-1', track: 'a2-music', assetId: audioId, label: '配乐 1', startSeconds: 0, durationSeconds: 8, trimInSeconds: 0, gain: 0.3, muted: false, fadeOutSeconds: 1.5 },
        ],
        exportedAssetId: exportId,
        ...overrides,
      }
    }

    it('accepts valid sequences and activeSequenceId, collects image clip assets, and remaps exportedAssetId', () => {
      const document = JSON.parse(workflow())
      document.sequences = [validSequence()]
      document.activeSequenceId = 'seq-main'
      const parsed = parseCanvasProjectWorkflow(JSON.stringify(document))
      expect(parsed.assetIds).toContain(assetId)
      expect(parsed.assetIds).toContain(imageId)
      expect(parsed.assetIds).not.toContain(videoId)
      expect(parsed.assetIds).not.toContain(audioId)

      const newExport = 'X'.repeat(43)
      const remapped = JSON.parse(remapCanvasProjectWorkflow(parsed.workflow, new Map([[exportId, newExport], [videoId, 'Y'.repeat(43)]])))
      expect(remapped.sequences[0].exportedAssetId).toBe(newExport)
      expect(remapped.sequences[0].clips[0].assetId).toBe('Y'.repeat(43))

      // Round-trips cleanly inside a portable .xingcanvas package too.
      const pkg = buildCanvasProjectPackage(JSON.stringify(document), [
        { asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png', fileName: 'a.png' }, bytes: png },
        { asset: { assetId: imageId, localUrl: `xingmang-asset://image/${imageId}`, mimeType: 'image/png', fileName: 'b.png' }, bytes: png },
      ], '2026-12-11T00:00:00.000Z')
      const unpacked = parseCanvasProjectPackage(pkg)
      expect(unpacked.workflow.sequences).toEqual(document.sequences)
      expect(unpacked.workflow.activeSequenceId).toBe('seq-main')
    })

    it('keeps legacy workflows without sequences 100% accepted', () => {
      const parsed = parseCanvasProjectWorkflow(workflow())
      expect(parsed.workflow).not.toHaveProperty('sequences')
      expect(parsed.workflow).not.toHaveProperty('activeSequenceId')
    })

    it('rejects unknown/sensitive keys, filesystem paths, invalid assetIds, out-of-range numbers, and dangling activeSequenceId', () => {
      const makeDoc = (patch: (doc: Record<string, unknown>) => void) => {
        const doc = JSON.parse(workflow())
        doc.sequences = [validSequence()]
        doc.activeSequenceId = 'seq-main'
        patch(doc)
        return JSON.stringify(doc)
      }

      const invalidDocs = [
        // Dangling activeSequenceId or activeSequenceId without sequences
        makeDoc((doc) => { doc.activeSequenceId = 'seq-missing' }),
        makeDoc((doc) => { delete doc.sequences; doc.activeSequenceId = 'seq-main' }),
        // Duplicate sequence id / too many sequences
        makeDoc((doc) => { doc.sequences = [validSequence(), validSequence()] }),
        makeDoc((doc) => { doc.sequences = Array.from({ length: 17 }, (_, i) => validSequence({ id: `s-${i}` })) }),
        // Unknown/sensitive field
        makeDoc((doc) => { (doc.sequences as Array<Record<string, unknown>>)[0].apiKey = 'sk-leak' }),
        makeDoc((doc) => { ((doc.sequences as Array<{ clips: Array<Record<string, unknown>> }>)[0].clips[0]).filePath = 'C:\\a.mp4' }),
        // Path injection in name / label / id
        makeDoc((doc) => { (doc.sequences as Array<Record<string, unknown>>)[0].name = 'C:\\Users\\secret' }),
        makeDoc((doc) => { ((doc.sequences as Array<{ clips: Array<Record<string, unknown>> }>)[0].clips[0]).label = 'https://evil.example/a' }),
        makeDoc((doc) => { ((doc.sequences as Array<{ audioClips: Array<Record<string, unknown>> }>)[0].audioClips[0]).label = '/etc/passwd' }),
        // Bad assetId / exportedAssetId
        makeDoc((doc) => { (doc.sequences as Array<Record<string, unknown>>)[0].exportedAssetId = 'bad-id' }),
        makeDoc((doc) => { ((doc.sequences as Array<{ clips: Array<Record<string, unknown>> }>)[0].clips[0]).assetId = '../secret' }),
        makeDoc((doc) => { ((doc.sequences as Array<{ audioClips: Array<Record<string, unknown>> }>)[0].audioClips[0]).assetId = 'short' }),
        // Numeric bounds & enum violations
        makeDoc((doc) => { (doc.sequences as Array<Record<string, unknown>>)[0].fps = 14 }),
        makeDoc((doc) => { (doc.sequences as Array<Record<string, unknown>>)[0].fps = 61 }),
        makeDoc((doc) => { (doc.sequences as Array<Record<string, unknown>>)[0].aspectRatio = '21:9' }),
        makeDoc((doc) => { ((doc.sequences as Array<{ clips: Array<Record<string, unknown>> }>)[0].clips[0]).durationSeconds = 0 }),
        makeDoc((doc) => { ((doc.sequences as Array<{ clips: Array<Record<string, unknown>> }>)[0].clips[0]).gain = 2.5 }),
        makeDoc((doc) => { ((doc.sequences as Array<{ clips: Array<Record<string, unknown>> }>)[0].clips[0]).transitionOut = { kind: 'dissolve', durationSeconds: 6 } }),
        makeDoc((doc) => { ((doc.sequences as Array<{ subtitles: Array<Record<string, unknown>> }>)[0].subtitles[0]).position = 'left' }),
        makeDoc((doc) => { ((doc.sequences as Array<{ audioClips: Array<Record<string, unknown>> }>)[0].audioClips[0]).track = 'a3-extra' }),
        makeDoc((doc) => { ((doc.sequences as Array<{ audioClips: Array<Record<string, unknown>> }>)[0].audioClips[0]).fadeOutSeconds = 11 }),
      ]
      for (const bad of invalidDocs) {
        expect(() => parseCanvasProjectWorkflow(bad)).toThrow()
      }
    })
  })
})
