import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { createFixtureServer } from '../../../../e2e/harness.mjs'
import { fixtureReadyTimeoutMs, openFixturePage } from '../../../../e2e/fixture-readiness.mjs'

// 拼片引擎在真浏览器里跑：WebCodecs 编解码、后台线程、MP4 读写都只有浏览器里才有，
// node 里的单元测试只核得了纯计算那一半。片段是页面现做的纯色视频，不碰网络。

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
let server, browser, base
before(async () => {
  ;({ server, origin: base } = await createFixtureServer({ root, configFile: false }))
  browser = await chromium.launch({ headless: true, executablePath: process.env.XINGMANG_E2E_CHROMIUM || undefined })
})
after(async () => { await browser?.close(); await server?.close() })

async function open() {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/*', async (route) => { if (new URL(route.request().url()).hostname !== '127.0.0.1') return route.abort(); await route.continue() })
  await openFixturePage(page, `${base}/src/renderer-v2/features/video-studio/browser-fixture.html`,
    (timeout) => page.waitForFunction(() => Boolean(window.videoStudioHarness), null, { timeout }), { label: 'video studio fixture' })
  return { page, errors }
}

function near(actual, expected, tolerance, label) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: expected ${expected} ± ${tolerance}, got ${actual}`)
}

function closeColor(actual, expected, label) {
  for (const [index, channel] of expected.entries()) near(actual[index], channel, 40, `${label} channel ${index}`)
}

test('joins clips of different sizes, rates and audio into one MP4 with a caption', async () => {
  const { page, errors } = await open()
  const summary = await page.evaluate(async () => {
    const harness = window.videoStudioHarness
    const clips = await harness.sampleClips()
    const result = await harness.compose({ clips, options: { aspect: '16:9', resolution: 480, fit: 'cover', frameRate: 30 } })
    const inspected = await harness.inspect(result.data, {
      colors: [{ time: 0.5, x: 427, y: 200 }, { time: 1.75, x: 427, y: 240 }, { time: 3, x: 427, y: 240 }],
      bright: [{ time: 0.5, top: 405, bottom: 450 }, { time: 3, top: 405, bottom: 450 }],
      loudness: [{ from: 0.2, to: 0.8 }, { from: 1.3, to: 2.3 }, { from: 2.7, to: 3.3 }],
    })
    const stages = [...new Set(result.progress.map((item) => item.stage))]
    const ratios = result.progress.map((item) => item.ratio)
    return { result: { ...result, data: result.data.byteLength, progress: undefined }, inspected, stages, lastRatio: ratios.at(-1), sorted: ratios.every((value, index) => index === 0 || value >= ratios[index - 1]) }
  })
  assert.deepEqual(errors, [])
  assert.equal(summary.result.width, 854)
  assert.equal(summary.result.height, 480)
  assert.equal(summary.result.duration, 3.5)
  assert.ok(summary.result.data > 1000, 'the MP4 must hold data')
  assert.ok(['avc', 'vp9', 'av1'].includes(summary.result.videoCodec), summary.result.videoCodec)
  assert.ok(['aac', 'opus'].includes(summary.result.audioCodec), summary.result.audioCodec)
  assert.match(summary.result.mimeType, /^video\/mp4/)
  assert.deepEqual(summary.stages, ['reading', 'rendering', 'finishing'])
  assert.equal(summary.lastRatio, 1)
  assert.equal(summary.sorted, true)

  const { inspected } = summary
  assert.equal(inspected.width, 854)
  assert.equal(inspected.height, 480)
  assert.equal(inspected.videoCodec, summary.result.videoCodec)
  assert.equal(inspected.packetCount, 105)
  near(inspected.videoDuration, 3.5, 0.04, 'video duration')
  assert.equal(inspected.audioSampleRate, 48000)
  assert.equal(inspected.audioChannels, 2)
  near(inspected.audioDuration, 3.5, 0.08, 'audio duration')
  closeColor(inspected.colors[0], [255, 0, 0], 'first clip')
  closeColor(inspected.colors[1], [0, 0, 255], 'second clip')
  closeColor(inspected.colors[2], [0, 255, 0], 'third clip')
  assert.ok(inspected.bright[0] > 50, `the caption must be burnt into the first clip (${inspected.bright[0]} bright pixels)`)
  assert.equal(inspected.bright[1], 0, 'the third clip has no caption')
  assert.ok(inspected.loudness[0] > 0.1, `the first clip keeps its tone (${inspected.loudness[0]})`)
  assert.ok(inspected.loudness[1] < 0.01, `the silent clip stays silent (${inspected.loudness[1]})`)
  assert.ok(inspected.loudness[2] > 0.1, `the mono clip plays on the left channel too (${inspected.loudness[2]})`)
  await page.close()
})

test('letterboxes instead of cropping when asked to contain, and honours trims', async () => {
  const { page, errors } = await open()
  const summary = await page.evaluate(async () => {
    const harness = window.videoStudioHarness
    const clips = [
      { data: await harness.makeClip({ width: 240, height: 320, frameRate: 30, seconds: 2, color: '#0000ff' }), trimStart: 0.5, trimEnd: 0.5 },
    ]
    const result = await harness.compose({ clips, options: { aspect: '16:9', resolution: 480, fit: 'contain', frameRate: 25 } })
    return { duration: result.duration, audioCodec: result.audioCodec, inspected: await harness.inspect(result.data, { colors: [{ time: 0.5, x: 20, y: 240 }, { time: 0.5, x: 427, y: 240 }] }) }
  })
  assert.deepEqual(errors, [])
  assert.equal(summary.duration, 1)
  assert.equal(summary.audioCodec, null, 'no clip has sound, so the film has no audio track')
  assert.equal(summary.inspected.audioCodec, null)
  assert.equal(summary.inspected.packetCount, 25)
  closeColor(summary.inspected.colors[0], [0, 0, 0], 'letterbox')
  closeColor(summary.inspected.colors[1], [0, 0, 255], 'picture')
  await page.close()
})

test('drops the hidden lead-in of a clip whose first frames are stamped before zero', async () => {
  const { page, errors } = await open()
  const summary = await page.evaluate(async () => {
    const harness = window.videoStudioHarness
    const data = await harness.makeClip({ width: 320, height: 240, frameRate: 30, seconds: 1, color: '#0000ff', tone: { frequency: 440, channels: 2 }, lead: { seconds: 0.25, color: '#ff0000' } })
    const source = await harness.inspect(data.slice(0), { colors: [{ time: 0.1, x: 160, y: 120 }] })
    const result = await harness.compose({ clips: [{ data }], options: { aspect: '16:9', resolution: 480, fit: 'cover', frameRate: 30 } })
    return {
      source,
      duration: result.duration,
      inspected: await harness.inspect(result.data, { colors: [{ time: 0.1, x: 427, y: 240 }], loudness: [{ from: 0.02, to: 0.2 }] }),
    }
  })
  assert.deepEqual(errors, [])
  // 原片在播放器里 0.1 秒就是蓝的：红的那几帧藏在 0 之前。
  closeColor(summary.source.colors[0], [0, 0, 255], 'source at 0.1s')
  assert.equal(summary.duration, 1)
  assert.equal(summary.inspected.packetCount, 30)
  closeColor(summary.inspected.colors[0], [0, 0, 255], 'film at 0.1s')
  assert.ok(summary.inspected.loudness[0] > 0.1, `the sound starts with the picture (${summary.inspected.loudness[0]})`)
  await page.close()
})

test('dips to black between shots and fades out at the end, picture and sound together', async () => {
  const { page, errors } = await open()
  const summary = await page.evaluate(async () => {
    const harness = window.videoStudioHarness
    const toned = (color) => harness.makeClip({ width: 320, height: 240, frameRate: 30, seconds: 2, color, tone: { frequency: 440, channels: 2 } })
    const options = { aspect: '16:9', resolution: 480, fit: 'cover', frameRate: 30 }
    const clips = async () => [{ data: await toned('#ff0000') }, { data: await toned('#0000ff') }]
    const faded = await harness.compose({ clips: await clips(), options: { ...options, transition: 'fade', fadeOut: true } }, { worker: true })
    const cut = await harness.compose({ clips: await clips(), options })
    const probe = {
      // 第一段中间、换段前最后一帧、换段后第一帧、第二段中间、片尾最后一帧。
      colors: [{ time: 1, x: 427, y: 240 }, { time: 1.98, x: 427, y: 240 }, { time: 2.02, x: 427, y: 240 }, { time: 3, x: 427, y: 240 }, { time: 3.98, x: 427, y: 240 }],
      loudness: [{ from: 0.5, to: 1.5 }, { from: 1.96, to: 2.04 }, { from: 3.94, to: 4 }],
    }
    return { duration: faded.duration, faded: await harness.inspect(faded.data, probe), cut: await harness.inspect(cut.data, probe) }
  })
  assert.deepEqual(errors, [])
  near(summary.duration, 4, 0.01, 'fades do not change the length')
  const [middle, beforeCut, afterCut, second, end] = summary.faded.colors
  closeColor(middle, [255, 0, 0], 'first shot in full')
  closeColor(beforeCut, [0, 0, 0], 'first shot has dipped to black')
  closeColor(afterCut, [0, 0, 0], 'second shot comes up from black')
  closeColor(second, [0, 0, 255], 'second shot in full')
  closeColor(end, [0, 0, 0], 'the film fades out')
  const [loud, atCut, atEnd] = summary.faded.loudness
  assert.ok(atCut < loud / 3, `the sound dips with the picture between shots (${loud} → ${atCut})`)
  assert.ok(atEnd < loud / 5, `the sound fades out with the film (${loud} → ${atEnd})`)
  // Without fades the old straight cut stays exactly as it was.
  closeColor(summary.cut.colors[1], [255, 0, 0], 'straight cut keeps the last frame')
  closeColor(summary.cut.colors[4], [0, 0, 255], 'no fade at the end unless asked')
  assert.ok(summary.cut.loudness[2] > summary.cut.loudness[0] / 2, 'no sound fade unless asked')
  await page.close()
})

test('still dips to black, not white, when the shots carry captions', async () => {
  const { page, errors } = await open()
  const colors = await page.evaluate(async () => {
    const harness = window.videoStudioHarness
    const clip = (color) => harness.makeClip({ width: 320, height: 240, frameRate: 30, seconds: 2, color })
    const clips = [{ data: await clip('#ff0000'), caption: '第一句' }, { data: await clip('#0000ff'), caption: '第二句' }]
    const options = { aspect: '16:9', resolution: 480, fit: 'cover', frameRate: 30, transition: 'fade', fadeOut: true }
    const film = await harness.compose({ clips, options })
    // 字幕在下面，量上面没字幕的地方：第一段中间、换段前最后一帧、换段后第一帧、片尾最后一帧。
    const probe = { colors: [{ time: 1, x: 427, y: 60 }, { time: 1.98, x: 427, y: 60 }, { time: 2.02, x: 427, y: 60 }, { time: 3.98, x: 427, y: 60 }] }
    return (await harness.inspect(film.data, probe)).colors
  })
  assert.deepEqual(errors, [])
  const [middle, beforeCut, afterCut, end] = colors
  closeColor(middle, [255, 0, 0], 'first shot in full')
  closeColor(beforeCut, [0, 0, 0], 'the captioned shot dips to black')
  closeColor(afterCut, [0, 0, 0], 'the next captioned shot comes up from black')
  closeColor(end, [0, 0, 0], 'the captioned film fades out to black')
  await page.close()
})

test('prints the caption at the size and place asked for', async () => {
  const { page, errors } = await open()
  const summary = await page.evaluate(async () => {
    const harness = window.videoStudioHarness
    const options = { aspect: '16:9', resolution: 480, fit: 'cover', frameRate: 25 }
    const film = async (style) => {
      const clips = [{ data: await harness.makeClip({ width: 320, height: 240, frameRate: 25, seconds: 1, color: '#0000ff' }), caption: '字幕大小位置' }]
      const result = await harness.compose({ clips, options: { ...options, ...style } })
      return (await harness.inspect(result.data, { bright: [{ time: 0.5, top: 0, bottom: 160 }, { time: 0.5, top: 160, bottom: 320 }, { time: 0.5, top: 320, bottom: 480 }] })).bright
    }
    return { plain: await film({}), top: await film({ captionPosition: 'top' }), middle: await film({ captionPosition: 'middle' }), small: await film({ captionSize: 'small' }), large: await film({ captionSize: 'large' }) }
  })
  assert.deepEqual(errors, [])
  const [plainTop, plainMiddle, plainBottom] = summary.plain
  assert.ok(plainBottom > 50 && plainTop === 0 && plainMiddle === 0, `by default the caption sits at the bottom (${summary.plain})`)
  assert.ok(summary.top[0] > 50 && summary.top[2] === 0, `at the top when asked (${summary.top})`)
  assert.ok(summary.middle[1] > 50 && summary.middle[0] === 0 && summary.middle[2] === 0, `in the middle when asked (${summary.middle})`)
  assert.ok(summary.small[2] < plainBottom && plainBottom < summary.large[2], `small, medium and large grow in that order (${summary.small[2]}, ${plainBottom}, ${summary.large[2]})`)
  await page.close()
})

test('lays a song under the film, starts it over when it runs out and fades it out at the end', async () => {
  const { page, errors } = await open()
  const summary = await page.evaluate(async () => {
    const harness = window.videoStudioHarness
    const options = { aspect: '16:9', resolution: 480, fit: 'cover', frameRate: 30 }
    const silent = () => harness.makeClip({ width: 320, height: 240, frameRate: 30, seconds: 2, color: '#0000ff' })
    const toned = () => harness.makeClip({ width: 320, height: 240, frameRate: 30, seconds: 2, color: '#ff0000', tone: { frequency: 440, channels: 2 } })
    // 两段没声音的片段（共 4 秒）、一首 1.5 秒的歌：歌放两遍多，最后 2 秒淡出。
    const withMusic = await harness.compose({ clips: [{ data: await silent() }, { data: await silent() }], options, music: { data: await harness.makeSong(1.5), gain: 0.8 }, clipGain: 0.3 }, { worker: true })
    // 不要原声、也没配乐：成片不带声音。
    const muted = await harness.compose({ clips: [{ data: await toned() }], options, clipGain: 0 })
    // 原声调小：还在，只是轻了。
    const quiet = await harness.compose({ clips: [{ data: await toned() }], options, clipGain: 0.3 })
    const loud = await harness.compose({ clips: [{ data: await toned() }], options })
    const unreadable = await harness.failure(async () => harness.compose({ clips: [{ data: await silent() }], options, music: { data: new TextEncoder().encode('not a song').buffer, gain: 0.8 } }))
    return {
      withMusic: { audioCodec: withMusic.audioCodec, inspected: await harness.inspect(withMusic.data, { loudness: [{ from: 0.2, to: 1.2 }, { from: 1.6, to: 1.9 }, { from: 3.85, to: 3.98 }] }) },
      muted: { audioCodec: muted.audioCodec },
      quiet: (await harness.inspect(quiet.data, { loudness: [{ from: 0.5, to: 1 }] })).loudness[0],
      loud: (await harness.inspect(loud.data, { loudness: [{ from: 0.5, to: 1 }] })).loudness[0],
      unreadable,
    }
  })
  assert.deepEqual(errors, [])
  assert.ok(['aac', 'opus'].includes(summary.withMusic.audioCodec), 'a film of silent clips gets a sound track once it has a song')
  const [first, again, last] = summary.withMusic.inspected.loudness
  assert.ok(first > 0.15, `the song plays from the start (${first})`)
  assert.ok(again > 0.15, `the song starts over after 1.5 seconds (${again})`)
  assert.ok(last < first / 5, `the song has all but faded out by the very end (${first} → ${last})`)
  assert.equal(summary.muted.audioCodec, null, 'with the clip sound off and no song there is nothing to hear')
  assert.ok(summary.quiet > 0.05 && summary.quiet < summary.loud * 0.5, `turning the clip sound down keeps it, quieter (${summary.quiet} vs ${summary.loud})`)
  assert.equal(summary.unreadable.message, '该歌曲无法读取，请更换配乐后重试（支持 MP3、M4A、WAV、OGG）')
  await page.close()
})

test('runs the same job in a background worker and follows a codec preference', async () => {
  const { page, errors } = await open()
  const summary = await page.evaluate(async () => {
    const harness = window.videoStudioHarness
    const clips = await harness.sampleClips()
    const lengths = clips.map((clip) => clip.data.byteLength)
    const result = await harness.compose({ clips, options: { aspect: '9:16', resolution: 480, fit: 'cover', frameRate: 24 }, encoding: { video: ['vp9'], audio: ['opus'] } }, { worker: true })
    const transferred = clips.map((clip) => clip.data.byteLength)
    const inspected = await harness.inspect(result.data, { colors: [{ time: 2, x: 240, y: 427 }] })
    return { lengths, transferred, result: { ...result, data: result.data.byteLength, progress: result.progress.length }, inspected }
  })
  assert.deepEqual(errors, [])
  assert.ok(summary.lengths.every((length) => length > 0))
  assert.deepEqual(summary.transferred, [0, 0, 0], 'the clip bytes move to the worker instead of being copied')
  assert.equal(summary.result.width, 480)
  assert.equal(summary.result.height, 854)
  assert.equal(summary.result.videoCodec, 'vp9')
  assert.equal(summary.result.audioCodec, 'opus')
  assert.equal(summary.inspected.videoCodec, 'vp9')
  assert.equal(summary.inspected.audioCodec, 'opus')
  assert.equal(summary.inspected.packetCount, 84)
  assert.ok(summary.result.progress > 0, 'the worker reports progress back to the page')
  closeColor(summary.inspected.colors[0], [0, 0, 255], 'second clip in portrait')
  await page.close()
})

test('stops promptly when cancelled, in the page and in the worker', async () => {
  const { page, errors } = await open()
  const summary = await page.evaluate(async () => {
    const harness = window.videoStudioHarness
    const make = () => harness.makeClip({ width: 320, height: 240, frameRate: 30, seconds: 2, color: '#ff0000' })
    const options = { aspect: '16:9', resolution: 480, fit: 'cover', frameRate: 30 }
    return {
      page: await harness.failure(async () => harness.compose({ clips: [{ data: await make() }], options }, { abortAt: 0.3 })),
      worker: await harness.failure(async () => harness.compose({ clips: [{ data: await make() }], options }, { abortAt: 0.3, worker: true })),
    }
  })
  assert.deepEqual(errors, [])
  assert.equal(summary.page.name, 'AbortError')
  assert.equal(summary.worker.name, 'AbortError')
  await page.close()
})

test('explains which clip it cannot read', async () => {
  const { page, errors } = await open()
  const summary = await page.evaluate(async () => {
    const harness = window.videoStudioHarness
    const good = await harness.makeClip({ width: 320, height: 240, frameRate: 30, seconds: 1, color: '#ff0000' })
    const junk = new TextEncoder().encode('not a video at all').buffer
    const options = { aspect: '16:9', resolution: 480, fit: 'cover', frameRate: 30 }
    return {
      page: await harness.failure(() => harness.compose({ clips: [{ data: good.slice(0) }, { data: junk.slice(0) }], options })),
      worker: await harness.failure(() => harness.compose({ clips: [{ data: good }, { data: junk }], options }, { worker: true })),
      tooShort: await harness.failure(async () => harness.compose({ clips: [{ data: await harness.makeClip({ width: 320, height: 240, frameRate: 30, seconds: 1, color: '#ff0000' }), trimStart: 0.9 }], options })),
    }
  })
  assert.deepEqual(errors, [])
  assert.deepEqual(summary.page, { name: 'VideoStudioError', message: '第 2 段不是能读的视频文件（支持 MP4、MOV、WebM）' })
  assert.equal(summary.worker.message, '第 2 段不是能读的视频文件（支持 MP4、MOV、WebM）')
  assert.equal(summary.tooShort.message, '第 1 段裁剪首尾后不足 0.2 秒，无法使用')
  await page.close()
})

// —— 视频剪辑页 ——
// 页面接假的主进程桥（page-fixture.tsx），片段用上面那套现做的纯色视频，拼片走真的后台线程。

async function openStudio(search = '') {
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/*', async (route) => { if (new URL(route.request().url()).hostname !== '127.0.0.1') return route.abort(); await route.continue() })
  await openFixturePage(page, `${base}/src/renderer-v2/features/video-studio/page-fixture.html${search}`,
    (timeout) => page.getByTestId('video-idea-input').waitFor({ timeout }), { label: 'video studio page' })
  // 模型表读完、两个模型都落定了才算打开好。
  await page.locator('[data-testid="video-text-model"][data-model="gpt-5.6-sol"]').waitFor()
  await page.locator('[data-testid="video-video-model"][data-model="grok-imagine-video-1.5"]').waitFor()
  return { page, errors }
}

// 点开一个下拉菜单选一项（同对话页的浏览器用例）。
async function pickChoice(page, testId, label, name) {
  await page.getByTestId(testId).click()
  const menu = page.getByRole('menu', { name: label, exact: true })
  await menu.getByRole('menuitemradio', { name, exact: true }).click()
  await menu.waitFor({ state: 'detached' })
}

function studioCalls(page, method) {
  return page.evaluate((name) => window.videoStudioPage.calls.filter((call) => call.method === name).map((call) => call.input), method)
}

async function writeStoryboard(page, idea, plan) {
  await page.getByTestId('video-idea-input').fill(idea)
  await page.getByTestId('video-shot-count').selectOption(String(plan.shots.length))
  await page.getByTestId('video-plan').click()
  await page.getByTestId('video-plan-stop').waitFor()
  await page.evaluate((value) => window.videoStudioPage.finishPlan(value), plan)
  await page.getByTestId(`video-shot-${plan.shots.length - 1}`).waitFor()
}

test('writes a storyboard, generates every shot and joins them into one film', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '一只橘猫在雨夜找回家的路', { title: '回家的猫', shots: [{ prompt: '红色的街', caption: 'Hello 星芒' }, { prompt: '蓝色的雨' }, { prompt: '绿色的门', caption: '到家了' }] })
  const [plan] = await studioCalls(page, 'plan')
  assert.deepEqual({ ...plan, requestId: typeof plan.requestId }, {
    requestId: 'string', group: 'GPT', model: 'gpt-5.6-sol', idea: '一只橘猫在雨夜找回家的路', shotCount: 3, secondsPerShot: 6, aspect: '9:16', captions: true,
  })
  assert.match(await page.getByTestId('video-shots').textContent(), /回家的猫.*3 个镜头 · 每段 6 秒 · 共约 18 秒/)

  // 把绿色那一镜挪到第二个。
  await page.getByTestId('video-shot-up-2').click()
  assert.equal(await page.getByTestId('video-shot-prompt-1').inputValue(), '绿色的门')

  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 3)
  const requests = await studioCalls(page, 'generate')
  assert.deepEqual(requests.map((input) => ({ ...input, requestId: undefined })), ['红色的街', '绿色的门', '蓝色的雨'].map((prompt) => ({
    requestId: undefined, group: '图片模型', model: 'grok-imagine-video-1.5', prompt, seconds: '6', width: 720, height: 1280,
  })))
  await page.evaluate((requestId) => window.videoStudioPage.progress({ requestId, stage: 'processing', value: 40 }), requests[0].requestId)
  await page.getByTestId('video-shot-0').getByText('生成中 40%').waitFor()
  assert.equal(await page.getByTestId('video-compose').isDisabled(), true, 'nothing to join until every clip is back')

  const colors = { 红色的街: '#ff0000', 绿色的门: '#00ff00', 蓝色的雨: '#0000ff' }
  for (const input of requests) await page.evaluate(([requestId, color]) => window.videoStudioPage.finishClip(requestId, color), [input.requestId, colors[input.prompt]])
  for (const index of [0, 1, 2]) await page.getByTestId(`video-shot-${index}`).getByText('已生成').waitFor()
  // 这里的缩略图地址出不来，和 Linux 上主进程取不到视频封面一样：不留裂图，镜头上照样有播放键和镜头号。
  await page.waitForFunction(() => document.querySelectorAll('.video-studio-thumb img').length === 0)
  for (const index of [0, 1, 2]) {
    const thumb = page.getByTestId(`video-shot-${index}`).getByRole('button', { name: `预览第 ${index + 1} 段` })
    assert.equal(await thumb.locator('b').textContent(), String(index + 1))
    assert.equal(await thumb.locator('svg').count(), 1)
  }

  // 点击镜头缩略图先在窗口内弹窗预览，再点「用播放器打开」交给外部播放器。
  await page.getByTestId('video-shot-0').getByRole('button', { name: '预览第 1 段' }).click()
  const clipPreview = page.getByTestId('video-clip-preview')
  await clipPreview.waitFor()
  const previewSrc = await clipPreview.getByTestId('video-clip-preview-player').getAttribute('src')
  assert.equal(previewSrc?.startsWith('xingmang-asset://video/'), true)
  await clipPreview.locator('footer').getByRole('button', { name: '关闭', exact: true }).click()
  await clipPreview.waitFor({ state: 'detached' })

  await page.getByTestId('video-compose').click()
  // 真的在后台线程里拼三段，慢机器上要好一会儿；用和冷启动同一份的宽限，不另写一个数。
  await page.getByTestId('video-result').waitFor({ timeout: fixtureReadyTimeoutMs })
  await page.waitForFunction(() => document.querySelectorAll('.video-studio-thumb img').length === 0)
  const inspected = await page.evaluate(async () => {
    const data = window.videoStudioPage.exported()
    return window.videoStudioHarness.inspect(data, {
      colors: [{ time: 0.5, x: 360, y: 400 }, { time: 1.5, x: 360, y: 400 }, { time: 2.5, x: 360, y: 400 }],
      bright: [{ time: 0.5, top: 0, bottom: 1280 }, { time: 2.5, top: 0, bottom: 1280 }],
    })
  })
  assert.equal(inspected.width, 720)
  assert.equal(inspected.height, 1280)
  near(inspected.videoDuration, 3, 0.05, 'film duration')
  closeColor(inspected.colors[0], [255, 0, 0], 'first shot')
  closeColor(inspected.colors[1], [0, 255, 0], 'moved shot')
  closeColor(inspected.colors[2], [0, 0, 255], 'last shot')
  assert.ok(inspected.bright[0] > 50, 'the first caption is burnt in')
  assert.equal(inspected.bright[1], 0, 'the shot without a caption stays clean')
  assert.equal((await studioCalls(page, 'read')).length, 3)
  assert.equal((await studioCalls(page, 'store')).length, 1)
  assert.match(await page.getByTestId('video-notice').textContent(), /合成完成/)
  // 这几段都没声音，提示说的是没声音、没提文件夹，提示上就不挂「打开文件夹」；成片那一行照样有。
  assert.equal(await page.getByTestId('video-notice-folder').count(), 0)

  await page.getByTestId('video-result-open').click()
  const [opened] = await studioCalls(page, 'open')
  assert.match(opened, /^v+\d+$/)
  await page.getByTestId('video-result-folder').click()
  await page.waitForFunction(() => window.videoStudioPage.calls.some((call) => call.method === 'folder'))
  assert.deepEqual(await studioCalls(page, 'folder'), ['ai-output'])
  // 另存为：对话框里默认用片名当文件名（主进程再洗一遍）。
  await page.getByTestId('video-result-save').click()
  await page.waitForFunction(() => window.videoStudioPage.calls.some((call) => call.method === 'save'))
  assert.deepEqual(await studioCalls(page, 'save'), [{ assetId: opened, suggestedName: '回家的猫' }])
  assert.equal(await page.getByTestId('video-error').count(), 0)

  // 重开页面：分镜、片段和成片都还在，没有再发任何付费请求。
  await page.reload()
  await page.getByTestId('video-result').waitFor()
  for (const index of [0, 1, 2]) await page.getByTestId(`video-shot-${index}`).getByText('已生成').waitFor()
  assert.equal(await page.getByTestId('video-shot-prompt-1').inputValue(), '绿色的门')
  assert.deepEqual(await studioCalls(page, 'generate'), [])

  // 重写分镜的时候不能拼：拼完的成片会挂到换过的分镜上。
  await page.getByTestId('video-plan').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '重新编写' }).click()
  await page.getByTestId('video-plan-stop').waitFor()
  assert.equal(await page.getByTestId('video-compose').isDisabled(), true, 'no joining while the storyboard is being rewritten')
  assert.equal(await page.getByTestId('video-captions').getByRole('switch').isDisabled(), true, 'the caption switch waits for the storyboard too')
  await page.getByTestId('video-export').getByText('请等待分镜编写完成后再合成。').waitFor()
  await page.evaluate(() => window.videoStudioPage.failPlan('本次 AI 未按格式生成分镜，请将想法描述得更具体，或更换文字模型后重试'))
  await page.getByTestId('video-error').waitFor()
  assert.equal(await page.getByTestId('video-compose').isDisabled(), false, 'the storyboard that is still there can be joined again')
  await page.getByTestId('video-result').waitFor()
  assert.deepEqual(errors, [])
  await page.close()
})

// 创作页复查第 5 条：片段要等好几分钟，客户多半切走了。一轮片段都回来了、合成好了，窗口不在前台时各报一声（同对话里出视频）；
// 一段都没出成的那一轮不报，窗口在前台时不报。
test('sends one system notification when a round of clips is back and one when the film is joined, while the window is behind', async () => {
  const { page, errors } = await openStudio()
  await page.evaluate(() => {
    window.__notified = []
    window.xingmangPlatform = { notifyActivity: async (kind, key) => { window.__notified.push([kind, key]); return 'requested' } }
    document.hasFocus = () => false
  })
  await writeStoryboard(page, '红绿两段', { title: '两段', shots: [{ prompt: '红色的街' }, { prompt: '绿色的门' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
  const [red, green] = await studioCalls(page, 'generate')
  // 回来一段还不报：这一轮还有一段在出。
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#00ff00'), green.requestId)
  await page.getByTestId('video-shot-1').getByText('已生成').waitFor()
  assert.deepEqual(await page.evaluate(() => window.__notified), [])
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#ff0000'), red.requestId)
  await page.waitForFunction(() => window.__notified.length === 1)
  assert.deepEqual(await page.evaluate(() => window.__notified), [['task', `video:${green.requestId}`]])

  await page.getByTestId('video-compose').click()
  await page.getByTestId('video-result').waitFor({ timeout: fixtureReadyTimeoutMs })
  await page.waitForFunction(() => window.__notified.length === 2)
  const [, joined] = await page.evaluate(() => window.__notified)
  assert.equal(joined[0], 'task')
  assert.match(joined[1], /^video:v+\d+$/)

  // 重新生成第二段没出成：不报。
  const regenerate = async (index) => {
    await page.getByTestId(`video-shot-generate-${index}`).click()
    await page.getByTestId('video-confirm').getByRole('button', { name: '重新生成' }).click()
    await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
    return (await page.evaluate(() => window.videoStudioPage.pendingClips()))[0].requestId
  }
  await page.evaluate((requestId) => window.videoStudioPage.failClip(requestId, '上游超时'), await regenerate(1))
  await page.getByTestId('video-shot-1').getByText('生成失败').waitFor()
  // 窗口在前台时出成了也不报。
  await page.evaluate(() => { document.hasFocus = () => true })
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#0000ff'), await regenerate(0))
  await page.waitForFunction(() => document.querySelector('[data-testid=video-shot-0]')?.dataset.status === 'done' && window.videoStudioPage.pendingClips().length === 0)
  assert.equal(await page.evaluate(() => window.__notified.length), 2)
  assert.deepEqual(errors, [])
  await page.close()
})

// 审查清单 JJ-1：生成到一半关掉软件，钱扣了的那段要回到镜头上，不能显示「还没生成」让客户再花一次钱。
test('picks shots that were still generating back up after the page reopens, without paying again', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '城市夜景', { title: '夜景', shots: [{ prompt: '霓虹招牌' }, { prompt: '车流' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
  const requests = (await studioCalls(page, 'generate')).map((input) => input.requestId)

  // 刷新页面当作关掉再打开：原来那两次请求的应答没了，两段照样当在生成，拿原来的请求号去接，不发新的生成。
  await page.reload()
  await page.waitForFunction(() => window.videoStudioPage.pendingResumes().length === 2)
  assert.deepEqual([...new Set(await studioCalls(page, 'resume'))].sort(), [...requests].sort())
  for (const index of [0, 1]) await page.getByTestId(`video-shot-${index}`).getByText('生成中').waitFor()
  await page.getByTestId('video-generate-stop').waitFor()
  await page.evaluate((requestId) => window.videoStudioPage.progress({ requestId, stage: 'processing', value: 70 }), requests[0])
  await page.getByTestId('video-shot-0').getByText('生成中 70%').waitFor()

  // 这两单钱已经扣了，点「停止生成」也拿不回来：不去停，接着等，镜头不变回「还没生成」。
  await page.getByTestId('video-generate-stop').click()
  await page.getByTestId('video-notice').getByText(/其中 2 段仍在补查/).waitFor()
  assert.deepEqual(await studioCalls(page, 'cancel'), [])
  for (const index of [0, 1]) await page.getByTestId(`video-shot-${index}`).getByText('生成中').waitFor()
  assert.equal(await page.getByTestId('video-generate-all').count(), 0)

  await page.evaluate((requestId) => window.videoStudioPage.finishResume(requestId, '#ff0000'), requests[0])
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  assert.match(await page.getByTestId('video-notice').textContent(), /其中 1 段仍在补查/)
  // 主进程那边没有这一单（没交出去，或者服务端说失败了）：回到「还没生成」，可以再点生成。
  await page.evaluate((requestId) => window.videoStudioPage.dropResume(requestId), requests[1])
  await page.getByTestId('video-shot-1').getByText('尚未生成').waitFor()
  assert.equal(await page.getByTestId('video-notice').filter({ hasText: '仍在补查' }).count(), 0)
  assert.equal(await page.getByTestId('video-generate-all').textContent(), '生成剩下的 1 段')
  assert.deepEqual(await studioCalls(page, 'generate'), [])
  assert.equal(await page.getByTestId('video-error').count(), 0)

  // 再打开一次：接回来的那段已经记在镜头上，没有还要接的。
  await page.reload()
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  await page.getByTestId('video-shot-1').getByText('尚未生成').waitFor()
  assert.deepEqual(await studioCalls(page, 'resume'), [])
  assert.deepEqual(errors, [])
  await page.close()
})

// #1406 P1-1：点了「停止生成」，钱已经扣了的那几段不能变回「还没生成」，不然「生成剩下的」一点就是同一段付两次钱。
test('stops a storyboard and the clips not yet sent, and keeps waiting for the ones already billed', async () => {
  const { page, errors } = await openStudio()
  await page.getByTestId('video-idea-input').fill('海边日落')
  await page.getByTestId('video-plan').click()
  await page.getByTestId('video-plan-stop').click()
  await page.getByTestId('video-plan').waitFor()
  assert.equal((await studioCalls(page, 'cancel')).length, 1)
  assert.equal(await page.getByTestId('video-error').count(), 0, 'stopping on purpose is not an error')

  await writeStoryboard(page, '海边日落', { title: '日落', shots: [{ prompt: '海浪' }, { prompt: '夕阳' }, { prompt: '礁石' }] })
  await page.getByTestId('video-generate-all').click()
  assert.match(await page.getByTestId('video-confirm').textContent(), /仍可能继续生成并计费/)
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 3)
  const [first, second, third] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  // 第三段还没交给服务端：停下就不花钱。
  await page.evaluate((requestId) => window.videoStudioPage.unsent(requestId), third.requestId)
  await page.evaluate((requestId) => window.videoStudioPage.failClip(requestId, '这次的描述没通过安全审核，换个说法再试'), first.requestId)
  await page.getByTestId('video-shot-0').getByText('这次的描述没通过安全审核，换个说法再试').waitFor()
  await page.getByTestId('video-shot-0').getByText('生成失败').waitFor()

  await page.getByTestId('video-generate-stop').click()
  await page.getByTestId('video-notice').getByText('已停止。其中 1 段仍在补查，服务端可能继续生成并计费。请勿重复提交，请在作品库和用量账单核对结果。').waitFor()
  // 提示只是请客户去作品库核对，片段还没回来，旁边不挂「打开文件夹」。
  assert.equal(await page.getByTestId('video-notice-folder').count(), 0)
  assert.deepEqual((await studioCalls(page, 'cancel')).slice(1).sort(), [second.requestId, third.requestId].sort())
  // 已经交出去的那段拿原来的请求号接着等，镜头上还是「生成中」，卡片上也没有「生成剩下的」。
  await page.waitForFunction(() => window.videoStudioPage.pendingResumes().length === 1)
  assert.deepEqual(await studioCalls(page, 'resume'), [second.requestId])
  await page.getByTestId('video-shot-1').getByText('生成中').waitFor()
  await page.getByTestId('video-shot-2').getByText('尚未生成').waitFor()
  assert.equal(await page.getByTestId('video-shot-2').getByRole('alert').count(), 0, 'a clip stopped on purpose shows no error')
  assert.equal(await page.getByTestId('video-generate-all').count(), 0, 'nothing to pay for again while the billed clip is still coming')

  // 再点一次停止：接着等的那段停不下来，不再去停它。
  await page.getByTestId('video-notice').getByRole('button', { name: '关闭' }).click()
  await page.getByTestId('video-generate-stop').click()
  await page.getByTestId('video-notice').getByText(/其中 1 段仍在补查/).waitFor()
  assert.equal((await studioCalls(page, 'cancel')).length, 3)

  await page.evaluate((requestId) => window.videoStudioPage.finishResume(requestId, '#ff8800'), second.requestId)
  await page.getByTestId('video-shot-1').getByText('已生成').waitFor()
  assert.equal(await page.getByTestId('video-notice').filter({ hasText: '仍在补查' }).count(), 0)
  assert.equal(await page.getByTestId('video-generate-all').textContent(), '生成剩下的 2 段')
  assert.equal((await studioCalls(page, 'generate')).length, 3)
  assert.equal(await page.getByTestId('video-error').count(), 0)

  // 一镜没写描述就一段都不发。
  await page.getByTestId('video-shot-prompt-2').fill('  ')
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.getByTestId('video-error').getByText('第 3 个镜头尚未填写画面描述').waitFor()
  assert.equal((await studioCalls(page, 'generate')).length, 3)
  assert.deepEqual(errors, [])
  await page.close()
})

// 连点「停止生成」：取消在途期间按钮禁用，且取消回复早于生成请求报错返回时再次点击，也不得重复发 cancelAiVideo 把已扣费状态覆盖成失败。
test('ignores duplicate stop clicks while cancel is in flight or before generate settles, and still resumes billed clips', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '雨夜街头', { title: '雨夜', shots: [{ prompt: '路灯' }, { prompt: '积水' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
  const [first, second] = await page.evaluate(() => window.videoStudioPage.pendingClips())

  // 场景 1：cancelAiVideo 尚在途时，同帧连续触发两次点击，按钮进入禁用态且每段只发一次 cancelAiVideo。
  await page.evaluate(() => window.videoStudioPage.holdCancel('reply'))
  await page.evaluate(() => {
    const button = document.querySelector('[data-testid=video-generate-stop]')
    button?.click()
    button?.click()
  })
  await page.waitForFunction(() => document.querySelector('[data-testid=video-generate-stop]')?.disabled === true)
  assert.deepEqual((await studioCalls(page, 'cancel')).sort(), [first.requestId, second.requestId].sort())

  await page.evaluate(() => window.videoStudioPage.releaseCancel())
  await page.getByTestId('video-notice').getByText('已停止。其中 2 段仍在补查，服务端可能继续生成并计费。请勿重复提交，请在作品库和用量账单核对结果。').waitFor()
  await page.waitForFunction(() => document.querySelector('[data-testid=video-generate-stop]')?.disabled === false)
  await page.waitForFunction(() => window.videoStudioPage.pendingResumes().length === 2)
  assert.deepEqual((await studioCalls(page, 'resume')).sort(), [first.requestId, second.requestId].sort())
  await page.evaluate((requestId) => window.videoStudioPage.finishResume(requestId, '#22aa44'), first.requestId)
  await page.evaluate((requestId) => window.videoStudioPage.finishResume(requestId, '#2266dd'), second.requestId)
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  await page.getByTestId('video-shot-1').getByText('已生成').waitFor()

  // 场景 2：cancelAiVideo 已返回 mayStillComplete=true、按钮恢复可点，但 generateAiVideo 报错晚一拍才回来；
  // 此时再点一次「停止生成」，必须复用已有取消结果而不重发 cancelAiVideo，最终仍能接回已扣费片段而非标为失败。
  await page.getByTestId('video-shot-generate-0').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '重新生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  const [retry] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  const cancelsBefore = (await studioCalls(page, 'cancel')).length
  await page.evaluate(() => window.videoStudioPage.holdCancel('reject'))
  await page.getByTestId('video-generate-stop').click()
  await page.getByTestId('video-notice').getByText(/其中 1 段仍在补查/).waitFor()
  assert.equal((await studioCalls(page, 'cancel')).length, cancelsBefore + 1)

  await page.getByTestId('video-notice').getByRole('button', { name: '关闭' }).click()
  await page.getByTestId('video-generate-stop').click()
  await page.getByTestId('video-notice').getByText(/其中 1 段仍在补查/).waitFor()
  assert.equal((await studioCalls(page, 'cancel')).length, cancelsBefore + 1)

  await page.evaluate(() => window.videoStudioPage.releaseCancel())
  await page.waitForFunction((requestId) => window.videoStudioPage.pendingResumes().includes(requestId), retry.requestId)
  await page.getByTestId('video-shot-0').getByText('生成中').waitFor()
  assert.equal(await page.getByTestId('video-shot-0').getByRole('alert').count(), 0)
  await page.evaluate((requestId) => window.videoStudioPage.finishResume(requestId, '#ee8822'), retry.requestId)
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  assert.deepEqual(errors, [])
  await page.close()
})

// #1406 P1-1：停下时刚交出去、主进程拿不到结果的那一段，按主进程那句报错算失败，不悄悄变回「还没生成」。
test('marks a clip stopped mid-submission as failed when nothing comes back', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '山间小路', { title: '小路', shots: [{ prompt: '晨雾' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  const [clip] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  await page.getByTestId('video-generate-stop').click()
  await page.waitForFunction(() => window.videoStudioPage.pendingResumes().length === 1)
  await page.evaluate((requestId) => window.videoStudioPage.dropResume(requestId), clip.requestId)
  await page.getByTestId('video-shot-0').getByText('生成失败').waitFor()
  await page.getByTestId('video-shot-0').getByText('视频提交结果不明确，服务端可能已创建任务，请勿立即重复提交').waitFor()
  assert.equal((await studioCalls(page, 'generate')).length, 1)
  assert.deepEqual(errors, [])
  await page.close()
})

// 主进程那句「提交结果不明确」（electron/ai-video-submission.ts）：交出去了、没拿到任务号，钱可能扣了，片段接不回来。
const unclear = '视频提交结果不明确，服务端可能已创建任务，请勿立即重复提交'

// #1489 N2：提交没收到答复的那一段，关掉重开以后不能变回「还没生成」，「生成剩下的」再付一次钱之前要客户自己点头。
test('keeps a clip whose submission went unanswered flagged after reopening, and asks before paying for it again', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '海边', { title: '海边', shots: [{ prompt: '浪花' }, { prompt: '海鸥' }, { prompt: '灯塔' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 3)
  const [first, second, third] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  await page.evaluate(([requestId, message]) => window.videoStudioPage.failClip(requestId, message), [first.requestId, unclear])
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#0088ff'), second.requestId)
  await page.getByTestId('video-shot-0').getByText(unclear).waitFor()
  await page.getByTestId('video-shot-1').getByText('已生成').waitFor()

  // 第三段还在提交时关掉软件。重开以后只接第三段；第一段没有任务号可接，照样是失败加那句提醒。
  await page.reload()
  await page.waitForFunction(() => window.videoStudioPage.pendingResumes().length === 1)
  assert.deepEqual([...new Set(await studioCalls(page, 'resume'))], [third.requestId])
  await page.getByTestId('video-shot-0').getByText('生成失败').waitFor()
  await page.getByTestId('video-shot-0').getByText(unclear).waitFor()
  // 主进程说第三段也是交出去了、没拿到任务号：同样提醒，不变回「还没生成」。
  await page.evaluate(([requestId, message]) => window.videoStudioPage.failResume(requestId, message), [third.requestId, unclear])
  await page.getByTestId('video-shot-2').getByText(unclear).waitFor()
  assert.deepEqual(await studioCalls(page, 'generate'), [])

  // 再打开一次：两段都还是那句提醒，不去接，也不发生成。
  await page.reload()
  for (const index of [0, 2]) await page.getByTestId(`video-shot-${index}`).getByText(unclear).waitFor()
  assert.deepEqual(await studioCalls(page, 'resume'), [])
  assert.equal(await page.getByTestId('video-generate-all').textContent(), '生成剩下的 2 段')

  // 「生成剩下的 2 段」：确认框另外说清可能多扣一次，先勾「我已了解影响」才能点。
  await page.getByTestId('video-generate-all').click()
  const confirm = page.getByTestId('video-confirm')
  await confirm.getByTestId('video-confirm-unconfirmed').getByText('这几段上次提交时未收到星芒的响应：费用可能已扣除，但片段无法取回。重新生成将再次计费，可能产生重复扣费。').waitFor()
  assert.equal(await confirm.getByRole('button', { name: '开始生成' }).isDisabled(), true)
  await confirm.getByRole('button', { name: '取消' }).click()
  await confirm.waitFor({ state: 'detached' })

  // 单独重新生成第一段：确认后沿用原来的请求号重新提交（MiniMax 拿它去重），不去接。
  await page.getByTestId('video-shot-generate-0').click()
  await confirm.getByTestId('video-confirm-unconfirmed').getByText(/^这一段上次提交时未收到星芒的响应/).waitFor()
  await confirm.getByRole('checkbox').check()
  await confirm.getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  const [again] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  assert.equal(again.requestId, first.requestId)
  assert.equal(again.prompt, '浪花')
  assert.deepEqual(await studioCalls(page, 'resume'), [])
  await page.getByTestId('video-shot-0').getByText('生成中').waitFor()
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#00ff88'), first.requestId)
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()

  // 跟一段新加的一起生成：只点名那一段，没问题的那段照常。
  await page.getByTestId('video-shot-add').click()
  await page.getByTestId('video-shot-prompt-3').fill('日出')
  await page.getByTestId('video-generate-all').click()
  await confirm.getByTestId('video-confirm-unconfirmed').getByText(/^其中第 3 段上次提交时未收到星芒的响应/).waitFor()
  await confirm.getByRole('button', { name: '取消' }).click()
  // 生成好的那一段重开以后不再提醒。
  await page.reload()
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  await page.getByTestId('video-shot-2').getByText(unclear).waitFor()
  assert.equal(await page.getByTestId('video-shot-0').getByRole('alert').count(), 0)
  assert.deepEqual(errors, [])
  await page.close()
})

// #1489 N2 同页那条路：「暂时查不到进度」的那一镜点重新生成，接回时主进程说它其实没拿到任务号，就停下提醒，不换新请求号再付一次。
test('stops and warns when picking a clip back up turns out the submission went unanswered', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '雪山', { title: '雪山', shots: [{ prompt: '山顶' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  const [clip] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  await page.evaluate((requestId) => window.videoStudioPage.failClip(requestId, '暂时无法查询视频进度，服务端可能仍在生成，请勿重复提交；下次启动时将继续查询（任务 task_1）。'), clip.requestId)
  await page.getByTestId('video-shot-0').getByText('生成失败').waitFor()
  await page.getByTestId('video-shot-generate-0').click()
  assert.equal(await page.getByTestId('video-confirm-unconfirmed').count(), 0, 'nothing says it was unanswered yet')
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction((requestId) => window.videoStudioPage.pendingResumes().includes(requestId), clip.requestId)
  await page.evaluate(([requestId, message]) => window.videoStudioPage.failResume(requestId, message), [clip.requestId, unclear])
  await page.getByTestId('video-shot-0').getByText(unclear).waitFor()
  assert.equal((await studioCalls(page, 'generate')).length, 1)
  await page.getByTestId('video-shot-generate-0').click()
  await page.getByTestId('video-confirm-unconfirmed').waitFor()
  assert.deepEqual(errors, [])
  await page.close()
})

// #1489 N2：结果不明的那一段确认了再付一次，这一单却没交出去就停下了、或者被服务端拒了：上一次那一单照样可能扣了钱，提醒不能丢。
test('keeps the warning when paying again for an unanswered clip does not go through', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '森林', { title: '森林', shots: [{ prompt: '树影' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  const [clip] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  await page.evaluate(([requestId, message]) => window.videoStudioPage.failClip(requestId, message), [clip.requestId, unclear])
  await page.getByTestId('video-shot-0').getByText(unclear).waitFor()
  const confirm = page.getByTestId('video-confirm')
  async function payAgain() {
    await page.getByTestId('video-shot-generate-0').click()
    await confirm.getByTestId('video-confirm-unconfirmed').waitFor()
    await confirm.getByRole('checkbox').check()
    await confirm.getByRole('button', { name: '开始生成' }).click()
    await page.waitForFunction((requestId) => window.videoStudioPage.pendingClips().some((pending) => pending.requestId === requestId), clip.requestId)
  }

  // 还没交给服务端就点了停止：回到失败加那句提醒，不是「还没生成」。
  await payAgain()
  await page.evaluate((requestId) => window.videoStudioPage.unsent(requestId), clip.requestId)
  await page.getByTestId('video-generate-stop').click()
  await page.getByTestId('video-shot-0').getByText(unclear).waitFor()
  await page.getByTestId('video-shot-0').getByText('生成失败').waitFor()

  // 这回被服务端拒了：上屏的是这一回的原因，再生成时确认框照样提醒可能多扣。
  await payAgain()
  await page.evaluate((requestId) => window.videoStudioPage.failClip(requestId, '这次的描述没通过安全审核，换个说法再试'), clip.requestId)
  await page.getByTestId('video-shot-0').getByText('这次的描述没通过安全审核，换个说法再试').waitFor()
  await page.reload()
  await page.getByTestId('video-shot-0').getByText(unclear).waitFor()
  assert.deepEqual(await studioCalls(page, 'resume'), [])
  await page.getByTestId('video-shot-generate-0').click()
  await confirm.getByTestId('video-confirm-unconfirmed').waitFor()
  assert.deepEqual(errors, [])
  await page.close()
})

// 总单 #42（11-18 复核 N2）：交出去前主进程没能在本机记下这一单（磁盘满、文件被杀毒软件占着），提交到一半关掉了软件。
// 重开以后先去主进程接；主进程查不到也不能变回「还没生成」，照「结果不明」提醒，再生成之前确认框说清可能多扣一次。
test('keeps the may-have-been-charged warning after reopening when the main process could not write the submission down', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '草原', { title: '草原', shots: [{ prompt: '骏马' }, { prompt: '牧羊' }, { prompt: '落日' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 3)
  const [first, second, third] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  // 主进程说第一段、第三段交出去前没记下；第三段随后被服务端明确拒了，页面等到了这个结果。
  for (const clip of [first, third]) {
    await page.evaluate((requestId) => window.videoStudioPage.progress({ requestId, stage: 'processing', unrecorded: true }), clip.requestId)
  }
  await page.evaluate((requestId) => window.videoStudioPage.failClip(requestId, '这次的描述没通过安全审核，换个说法再试'), third.requestId)
  await page.getByTestId('video-shot-2').getByText('这次的描述没通过安全审核，换个说法再试').waitFor()

  // 第一段、第二段还在提交时关掉软件。重开以后三段都先去接（第三段记着失败的那一单），主进程那边都查不到。
  await page.reload()
  await page.waitForFunction(() => window.videoStudioPage.pendingResumes().length === 3)
  for (const clip of [first, second, third]) await page.evaluate((requestId) => window.videoStudioPage.dropResume(requestId), clip.requestId)
  // 第一段是主进程没记下的那一单：照结果不明提醒。第二段主进程记得下（查不到就是没交出去或被拒了），第三段页面等到过结果：都回到「还没生成」。
  await page.getByTestId('video-shot-0').getByText(unclear).waitFor()
  await page.getByTestId('video-shot-0').getByText('生成失败').waitFor()
  await page.getByTestId('video-shot-1').getByText('尚未生成').waitFor()
  await page.getByTestId('video-shot-2').getByText('尚未生成').waitFor()
  assert.deepEqual(await studioCalls(page, 'generate'), [])

  // 再打开一次：照样提醒，没有任务号可接，也不去接。
  await page.reload()
  await page.getByTestId('video-shot-0').getByText(unclear).waitFor()
  assert.deepEqual(await studioCalls(page, 'resume'), [])

  // 重新生成第一段：确认框说清可能多扣一次，勾了「我已了解影响」才能点；确认后沿用原来的请求号（MiniMax 拿它去重）。
  await page.getByTestId('video-shot-generate-0').click()
  const confirm = page.getByTestId('video-confirm')
  await confirm.getByTestId('video-confirm-unconfirmed').getByText(/^这一段上次提交时未收到星芒的响应/).waitFor()
  assert.equal(await confirm.getByRole('button', { name: '开始生成' }).isDisabled(), true)
  await confirm.getByRole('checkbox').check()
  await confirm.getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  const [again] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  assert.equal(again.requestId, first.requestId)
  assert.deepEqual(errors, [])
  await page.close()
})

// #1489 R28-4：模型表还没读完就点了生成，读完以后记着的模型换成了默认的；排在后面的那一段照客户确认时的模型出，不悄悄换。
test('makes every queued clip with the model the person confirmed, even if the model list settles on another one meanwhile', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '城市', { title: '城市', shots: [{ prompt: '一' }, { prompt: '二' }, { prompt: '三' }, { prompt: '四' }] })
  // 先等手上那一笔存完，再改存着的那份：不然关页面时补存的那一笔会把这里改的盖回去。
  await page.evaluate(async () => {
    await window.videoStudioPage.flush()
    const key = 'fixture:video-studio-projects:xm-account:7'
    const stored = JSON.parse(localStorage.getItem(key))
    for (const [id, content] of Object.entries(stored.projects)) {
      const file = JSON.parse(content)
      file.project.settings.videoModel = 'grok-imagine-video'
      stored.projects[id] = JSON.stringify(file)
    }
    localStorage.setItem(key, JSON.stringify(stored))
  })
  await page.goto(`${base}/src/renderer-v2/features/video-studio/page-fixture.html?models=held`)
  await page.locator('[data-testid="video-video-model"][data-model="grok-imagine-video"]').waitFor()
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByText('用「grok-imagine-video」生成 4 段、每段 6 秒，每段单独计费。').waitFor()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 3)

  await page.evaluate(() => window.videoStudioPage.releaseModels())
  await page.locator('[data-testid="video-video-model"][data-model="grok-imagine-video-1.5"]').waitFor()
  const [first] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#123456'), first.requestId)
  await page.waitForFunction(() => window.videoStudioPage.calls.filter((call) => call.method === 'generate').length === 4)
  const generated = await studioCalls(page, 'generate')
  assert.deepEqual(generated.map((input) => [input.prompt, input.model, input.seconds]), [['一', 'grok-imagine-video', '6'], ['二', 'grok-imagine-video', '6'], ['三', 'grok-imagine-video', '6'], ['四', 'grok-imagine-video', '6']])
  assert.deepEqual(errors, [])
  await page.close()
})

// #2578：有按次报价、预计从 API 扣时才报当前余额。读不到余额或仓库里还是别的账号的余额时，只报来源。
test('tells the current balance when confirming clips, and leaves it out when there is none for this account', async () => {
  const plain = '用「grok-imagine-video-1.5」生成 2 段、每段 6 秒，每段单独计费，预计约 $1.60（估算）。预计扣费来源：API。'
  for (const [search, sentence] of [['?prices=1&balance=1234.5', `${plain}当前余额 $1,234.50。`], ['?prices=1', plain], ['?prices=1&balance=1234.5&balanceScope=xm-account:8', plain]]) {
    const { page, errors } = await openStudio(search)
    // 仓库读回来以后再看确认框，别让「还没读到」把「别的账号的不报」那一种蒙混过去。
    if (search.includes('balance=')) await page.waitForFunction(() => window.videoStudioPage.balance() === 1234.5)
    await writeStoryboard(page, '咖啡馆', { title: '咖啡', shots: [{ prompt: '拉花' }, { prompt: '窗外' }] })
    await page.getByTestId('video-generate-all').click()
    const confirm = page.getByTestId('video-confirm')
    await confirm.getByText(sentence, { exact: true }).waitFor()
    assert.equal(await confirm.getByText('当前余额').count(), sentence === plain ? 0 : 1, search)
    assert.deepEqual(errors, [])
    await page.close()
  }
})

// #1406 P2-1 后半：余额前面报「预计约 $x」，按这次用的模型和分组、一段一次算（价目同画布和个人中心价格表那份）。
// 视频标「估算」；画图不到一分写「不到 $0.01」；价目是页面打开时读好的，十分钟内再打开确认框不再多读。
test('quotes the price of the chosen model and group before the balance, from one read of the price list', async () => {
  const { page, errors } = await openStudio('?balance=12.5&prices=1')
  await page.waitForFunction(() => window.videoStudioPage.balance() === 12.5)
  await page.waitForFunction(() => window.videoStudioPage.calls.some((call) => call.method === 'prices'))
  const reads = (await studioCalls(page, 'prices')).length
  await writeStoryboard(page, '咖啡馆', { title: '咖啡', shots: [{ prompt: '拉花' }, { prompt: '窗外' }] })
  const confirm = page.getByTestId('video-confirm')

  await page.getByTestId('video-generate-all').click()
  await confirm.getByText('用「grok-imagine-video-1.5」生成 2 段、每段 6 秒，每段单独计费，预计约 $1.60（估算）。预计扣费来源：API。当前余额 $12.50。', { exact: true }).waitFor()
  await confirm.getByRole('button', { name: '取消' }).click()
  await confirm.waitFor({ state: 'detached' })

  // 画图的价在出图框左下角，按框里选的型号和它的分组算。
  await page.getByTestId('video-shot-draw-0').click()
  const drawDialog = page.getByTestId('video-draw-dialog')
  await drawDialog.locator('[data-testid="video-image-model"][data-model="gpt-image-2"]').waitFor()
  await drawDialog.getByTestId('video-draw-cost').getByText('按实际用量计费，预计不到 $0.01。预计扣费来源：API。当前余额 $12.50。', { exact: true }).waitFor()
  // 换一个价目里没有的型号：不能沿用刚才那一项的预计来源和余额。
  await pickChoice(page, 'video-image-model', '模型', 'Nano Banana 2')
  await drawDialog.getByTestId('video-draw-cost').getByText('按实际用量计费。扣费来源：不确定，以用量记录为准。', { exact: true }).waitFor()
  await drawDialog.getByTestId('video-draw-cancel').click()
  await drawDialog.waitFor({ state: 'detached' })

  // 只生成第一段，生成好了再点重新生成：报的是一段的价。
  await page.getByTestId('video-shot-generate-0').click()
  await confirm.getByText('用「grok-imagine-video-1.5」生成 1 段、每段 6 秒，每段单独计费，预计约 $0.80（估算）。预计扣费来源：API。当前余额 $12.50。', { exact: true }).waitFor()
  await confirm.getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  const [first] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#00ff88'), first.requestId)
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  await page.getByTestId('video-shot-generate-0').click()
  await confirm.getByText('是否重新生成此片段？').waitFor()
  await confirm.getByText('用「grok-imagine-video-1.5」重新生成 1 段（每段 6 秒），将再次扣费，预计约 $0.80（估算）。预计扣费来源：API。当前余额 $12.50。新片段生成后将替换当前片段，原片段仍保留在作品库中。', { exact: true }).waitFor()
  await confirm.getByRole('button', { name: '取消' }).click()

  assert.equal((await studioCalls(page, 'prices')).length, reads, 'opening the dialogs again within ten minutes does not read the price list again')
  assert.deepEqual(errors, [])
  await page.close()
})

// 读到订阅后才会查套餐名。两种确认框的首帧都是「不确定」，等本次应答绘制完再核对。
async function waitForStudioSubscription(page, previousPlans) {
  await page.waitForFunction((before) => window.videoStudioPage.calls.filter((call) => call.method === 'subscription-plans').length > before, previousPlans)
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

test('allows a subscription to pay for a shot picture and clips at zero balance, but still waits for each confirmation', async () => {
  for (const [billing, source] of [
    ['subscription', '预计扣费来源：订阅 · 模拟套餐 A。'],
    ['unnamed', '预计扣费来源：订阅。'],
    ['incomplete', '扣费来源：不确定，以用量记录为准。'],
    ['subscription&long-title=1', `预计扣费来源：订阅 · ${'MockPlan'.repeat(16)}。`],
  ]) {
    const { page, errors } = await openStudio(`?prices=1&billing=${billing}`)
    await page.waitForFunction(() => window.videoStudioPage.balance() === 0)
    await writeStoryboard(page, '咖啡馆', { title: '咖啡', shots: [{ prompt: '拉花' }, { prompt: '窗外' }] })
    assert.equal((await studioCalls(page, 'subscription')).length, 0)
    assert.equal((await studioCalls(page, 'subscription-plans')).length, 0)

    await page.getByTestId('video-shot-draw-0').click()
    const draw = page.getByTestId('video-draw-dialog')
    await waitForStudioSubscription(page, 0)
    await draw.getByTestId('video-draw-cost').getByText(`按实际用量计费，预计不到 $0.01。${source}`, { exact: true }).waitFor()
    assert.ok(await draw.locator('footer').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    assert.equal((await studioCalls(page, 'image')).length, 0)
    assert.equal(await draw.getByTestId('video-draw-ok').isEnabled(), true)
    await draw.getByTestId('video-draw-ok').click()
    await page.waitForFunction(() => window.videoStudioPage.pendingDrawings().length === 1)
    const [drawing] = await studioCalls(page, 'image')
    await page.evaluate((id) => window.videoStudioPage.finishDrawing(id, 'd'.repeat(43)), drawing.requestId)
    await page.getByTestId('video-shot-image-thumb-0').waitFor()

    const reads = (await studioCalls(page, 'subscription')).length
    const planReads = (await studioCalls(page, 'subscription-plans')).length
    await page.getByTestId('video-generate-all').click()
    const confirm = page.getByTestId('video-confirm')
    await waitForStudioSubscription(page, planReads)
    await confirm.getByText(`用「grok-imagine-video-1.5」生成 2 段、每段 6 秒，每段单独计费，预计约 $1.60（估算）。${source}`, { exact: true }).waitFor()
    assert.ok(await confirm.locator('.xm-dialog-body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    assert.ok((await studioCalls(page, 'subscription')).length > reads, 'the clip confirmation gets a fresh subscription')
    assert.equal((await studioCalls(page, 'generate')).length, 0)
    const start = confirm.getByRole('button', { name: '开始生成' })
    assert.equal(await start.isEnabled(), true)
    await start.click()
    await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
    assert.deepEqual(errors, [])
    await page.close()
  }
})

test('reads the subscription again on every confirmation and never reuses an earlier source after a failure', async () => {
  const { page, errors } = await openStudio('?prices=1&balance=12.4&billing=failed')
  await page.waitForFunction(() => window.videoStudioPage.balance() === 12.4)
  await writeStoryboard(page, '咖啡馆', { title: '咖啡', shots: [{ prompt: '拉花' }, { prompt: '窗外' }] })
  const confirm = page.getByTestId('video-confirm')
  for (const failed of [true, false, true]) {
    await page.evaluate((value) => window.videoStudioPage.failSubscriptionReads(value), failed)
    const reads = (await studioCalls(page, 'subscription')).length
    await page.getByTestId('video-generate-all').click()
    await page.waitForFunction((before) => window.videoStudioPage.calls.filter((call) => call.method === 'subscription').length > before, reads)
    const source = failed ? '扣费来源：不确定，以用量记录为准。' : '预计扣费来源：API。当前余额 $12.40。'
    await confirm.getByText(`用「grok-imagine-video-1.5」生成 2 段、每段 6 秒，每段单独计费，预计约 $1.60（估算）。${source}`, { exact: true }).waitFor()
    await confirm.getByRole('button', { name: '取消' }).click()
    await confirm.waitFor({ state: 'detached' })
  }
  assert.equal((await studioCalls(page, 'generate')).length, 0)
  assert.deepEqual(errors, [])
  await page.close()
})

// 审查清单 严重-1 后半：「暂时查不到进度」这类失败时服务端多半还在出，点重新生成先拿原来的请求号接回，接不回来才再花钱。
test('retrying a clip that failed while the server may still be working picks the old one up before paying again', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '咖啡馆', { title: '咖啡', shots: [{ prompt: '拉花' }, { prompt: '窗外' }] })
  await page.getByTestId('video-generate-all').click()
  assert.equal(await page.getByTestId('video-confirm-resume').count(), 0, 'nothing to pick up on a first round')
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
  const [first, second] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  await page.evaluate((requestId) => window.videoStudioPage.failClip(requestId, '暂时无法查询视频进度，服务端可能仍在生成，请勿重复提交；下次启动时将继续查询（任务 task_1）。'), first.requestId)
  await page.evaluate((requestId) => window.videoStudioPage.failClip(requestId, '这次的描述没通过安全审核，换个说法再试'), second.requestId)
  for (const index of [0, 1]) await page.getByTestId(`video-shot-${index}`).getByText('生成失败').waitFor()

  // 两镜都还记着上一单：确认框说清会先接回、接回了不再扣费，不让人以为一律再付一次。
  await page.getByTestId('video-generate-all').click()
  const both = page.getByTestId('video-confirm')
  assert.equal(await both.getByTestId('video-confirm-resume').textContent(), '其中 2 段将先接回上次已提交的任务，接回成功不再扣费。')
  assert.equal(await both.locator('p').last().getAttribute('data-testid'), 'video-confirm-resume', 'it closes the dialog text')
  await both.getByRole('button', { name: '取消' }).click()

  // 第一镜：服务端其实出好了，接回来就是，不再提交。
  await page.getByTestId('video-shot-generate-0').click()
  assert.equal(await page.getByTestId('video-confirm-resume').textContent(), '其中 1 段将先接回上次已提交的任务，接回成功不再扣费。')
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingResumes().length === 1)
  assert.deepEqual(await studioCalls(page, 'resume'), [first.requestId])
  await page.getByTestId('video-shot-0').getByText('生成中').waitFor()
  assert.equal(await page.getByTestId('video-shot-0').getByRole('alert').count(), 0, 'the old error goes away while it is being picked up')
  await page.evaluate((requestId) => window.videoStudioPage.finishResume(requestId, '#884400'), first.requestId)
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  assert.equal((await studioCalls(page, 'generate')).length, 2)

  // 第二镜：主进程那边没有这一单（提交时就被拒了），这才重新提交。
  await page.getByTestId('video-shot-generate-1').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction((requestId) => window.videoStudioPage.pendingResumes().includes(requestId), second.requestId)
  await page.evaluate((requestId) => window.videoStudioPage.dropResume(requestId), second.requestId)
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  const [third] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  assert.notEqual(third.requestId, second.requestId)
  assert.equal(third.prompt, '窗外')
  assert.equal((await studioCalls(page, 'generate')).length, 3)

  // 这一单又没等到结果；再点重新生成，接回的时候点了停止，主进程又说没有这一单：停下了就不再花钱。
  await page.evaluate((requestId) => window.videoStudioPage.failClip(requestId, '暂时无法查询视频进度，服务端可能仍在生成，请勿重复提交；下次启动时将继续查询（任务 task_3）。'), third.requestId)
  await page.getByTestId('video-shot-1').getByText('生成失败').waitFor()
  await page.getByTestId('video-shot-generate-1').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction((requestId) => window.videoStudioPage.pendingResumes().includes(requestId), third.requestId)
  await page.getByTestId('video-generate-stop').click()
  await page.getByTestId('video-notice').waitFor()
  assert.equal((await studioCalls(page, 'cancel')).length, 0)
  await page.evaluate((requestId) => window.videoStudioPage.dropResume(requestId), third.requestId)
  await page.getByTestId('video-shot-1').getByText('尚未生成').waitFor()
  assert.equal((await studioCalls(page, 'generate')).length, 3)
  assert.equal(await page.getByTestId('video-error').count(), 0)
  assert.deepEqual(errors, [])
  await page.close()
})

// 提示里说到「作品库」（旧说法「AI 作品文件夹」），旁边就能直接打开它；主进程说打不开时按失败说一句，提示留着好再试。
// #1406 小项：粘进看不见的控制字符，主进程会拒掉整句、报对不上原因的「想法要写 1 到 2000 个字」。发之前先去掉。
test('drops invisible control characters pasted into the idea before asking for a storyboard', async () => {
  const { page, errors } = await openStudio()
  await page.getByTestId('video-idea-input').fill('一只橘猫\u000b在雨夜\u0001找回家的路\n最后到家')
  await page.getByTestId('video-plan').click()
  await page.getByTestId('video-plan-stop').waitFor()
  const [plan] = await studioCalls(page, 'plan')
  assert.equal(plan.idea, '一只橘猫在雨夜找回家的路\n最后到家')
  await page.evaluate(() => window.videoStudioPage.failPlan('已停止生成分镜'))
  await page.getByTestId('video-plan').waitFor()
  assert.equal(await page.getByTestId('video-error').count(), 0)
  assert.deepEqual(errors, [])
  await page.close()
})

test('opens the AI output folder from a notice that mentions it', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '一盏灯', { title: '灯', shots: [{ prompt: '亮起来', caption: '' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  const [clip] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#ffffff', true), clip.requestId)
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  await page.getByTestId('video-compose').click()
  await page.getByTestId('video-result').waitFor({ timeout: fixtureReadyTimeoutMs })
  await page.getByTestId('video-notice').getByText('合成完成，成片已保存至作品库。').waitFor()

  await page.getByTestId('video-notice-folder').click()
  await page.waitForFunction(() => window.videoStudioPage.calls.some((call) => call.method === 'folder'))
  assert.deepEqual(await studioCalls(page, 'folder'), ['ai-output'])
  assert.equal(await page.getByTestId('video-error').count(), 0)
  await page.evaluate(() => window.videoStudioPage.folderOpens(false))
  await page.getByTestId('video-notice-folder').click()
  await page.getByTestId('video-error').getByText('无法打开该文件夹，请重新打开星芒后重试。').waitFor()
  assert.equal(await page.getByTestId('video-notice-folder').count(), 1, 'the notice stays so the folder can be tried again')
  assert.deepEqual(errors, [])
  await page.close()
})

// 「用一张图开头」（yoyo 2026-11-09「图开头改」）：选图走对话页那条通道，选几张就按顺序给几个镜头，生成时带上这张图，重开页面还在。
test('starts shots from pictures picked on the computer and keeps them after reopening', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '新款水杯', { title: '水杯', shots: [{ prompt: '水杯在桌上' }, { prompt: '倒水' }, { prompt: '拿起水杯' }] })
  const [first, second] = ['m', 'n'].map((letter) => letter.repeat(43))
  assert.equal(await page.getByTestId('video-shot-image-0').getAttribute('title'), '生成时以此图作为首帧，适合商品图、人物照片')

  // 在对话框里点了取消：什么都不变。
  await page.getByTestId('video-shot-image-0').click()
  await page.waitForFunction(() => window.videoStudioPage.calls.some((call) => call.method === 'pick-images'))
  assert.equal(await page.getByTestId('video-shot-image-thumb-0').count(), 0)

  // 一次选两张：第一镜一张，第二镜一张，第三镜还是空的。
  await page.evaluate((ids) => window.videoStudioPage.pickImages(ids), [first, second])
  await page.getByTestId('video-shot-image-0').click()
  await page.getByTestId('video-shot-image-thumb-1').waitFor()
  assert.deepEqual(await studioCalls(page, 'pick-images'), [4, 4])
  assert.equal(await page.getByTestId('video-shot-image-thumb-0').count(), 1)
  assert.equal(await page.getByTestId('video-shot-image-2').textContent(), '用一张图开头')
  for (const index of [0, 1]) {
    await page.getByTestId(`video-shot-image-menu-${index}`).click()
    assert.equal(await page.getByTestId(`video-shot-image-change-${index}`).textContent(), '更换图片')
    assert.equal(await page.getByTestId(`video-shot-image-remove-${index}`).textContent(), '不使用此图')
    await page.keyboard.press('Escape')
  }

  // 第二镜不用了，回到「用一张图开头」。
  await page.getByTestId('video-shot-image-menu-1').click()
  await page.getByTestId('video-shot-image-remove-1').click()
  await page.getByTestId('video-shot-image-1').waitFor()
  assert.equal(await page.getByTestId('video-shot-image-thumb-1').count(), 0)

  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 3)
  const requests = await studioCalls(page, 'generate')
  assert.deepEqual(requests.map((input) => input.imageAssetIds ?? null), [[first], null, null])
  // 生成的时候换不了图，免得出来的片段和镜头上的图对不上。
  assert.equal(await page.getByTestId('video-shot-image-menu-0').isDisabled(), true)

  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#ff0000'), requests[0].requestId)
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  // 有了片段左边就是片段，选的图留一张小的在按钮旁边。
  await page.getByTestId('video-shot-image-preview-0').waitFor()
  assert.equal(await page.getByTestId('video-shot-image-thumb-0').count(), 0)

  // 重开页面：第一镜的图还在。
  await page.reload()
  await page.getByTestId('video-shot-image-preview-0').waitFor()
  assert.equal(await page.getByTestId('video-shot-image-1').textContent(), '用一张图开头')
  assert.deepEqual(errors, [])
  await page.close()
})

// 「AI 生成图片」：弹出来的是跟对话里「生成图片」同一个出图框（融合第 4 步），交出去走对话页出图那条（这里是假的桥）。
// 画好的图和自己选的图一样当这一镜的开头；停下、没画出来、余额不够各有去处。
test('draws a shot picture with AI in the shared picture dialog before paying for the clip, and starts the clip from it', async () => {
  const { page, errors } = await openStudio('?balance=12.5')
  await page.waitForFunction(() => window.videoStudioPage.balance() === 12.5)
  await writeStoryboard(page, '新款水杯', { title: '水杯', shots: [{ prompt: '水杯在桌上' }, { prompt: '倒水' }] })
  const [first, second] = ['d', 'e'].map((letter) => letter.repeat(43))
  // 画镜头图的型号不在「想法」卡里了，点了按钮在出图框里选。
  assert.equal(await page.getByTestId('video-image-model').count(), 0)
  assert.equal(await page.getByTestId('video-idea').getByText('画镜头图').count(), 0)
  const draw = page.getByTestId('video-shot-draw-0')
  assert.equal(await draw.textContent(), 'AI 生成图片')
  assert.equal(await draw.getAttribute('title'), '根据此镜头的画面描述先生成一张图片，确认后再用于生成视频；生成图片单独计费')

  await draw.click()
  const dialog = page.getByTestId('video-draw-dialog')
  await dialog.getByRole('heading', { name: '为第 1 个镜头生成图片', exact: true }).waitFor()
  await dialog.getByText('与对话中的「图片生成」共用同一设置，生成的图片将保存至作品库。', { exact: true }).waitFor()
  await dialog.getByText('生成开始后如中途停止，服务端仍可能继续生成并计费。', { exact: true }).waitFor()
  assert.equal(await dialog.getByTestId('video-draw-prompt').inputValue(), '水杯在桌上')
  await dialog.locator('[data-testid="video-image-model"][data-model="gpt-image-2"][data-group="图片模型"]').waitFor()
  // 竖屏 9:16 的视频：尺寸先按画面挑好（720p）；画质、分辨率同对话里的默认。
  assert.equal(await dialog.getByTestId('video-draw-size').getAttribute('data-value'), '720x1280')
  assert.equal(await dialog.getByTestId('video-draw-quality').textContent(), '画质：低')
  assert.equal(await dialog.getByTestId('video-draw-resolution').textContent(), '分辨率：1K')
  await dialog.getByTestId('video-draw-cost').getByText('按实际用量计费。扣费来源：不确定，以用量记录为准。', { exact: true }).waitFor()
  assert.equal(await dialog.getByTestId('video-draw-ok').textContent(), '生成图片')
  // 取消：什么都不交。
  await dialog.getByTestId('video-draw-cancel').click()
  await dialog.waitFor({ state: 'detached' })
  assert.equal((await studioCalls(page, 'image')).length, 0)

  await draw.click()
  await dialog.getByTestId('video-draw-ok').click()
  await dialog.waitFor({ state: 'detached' })
  await page.waitForFunction(() => window.videoStudioPage.pendingDrawings().length === 1)
  const [request] = await studioCalls(page, 'image')
  // 交出去的同对话里「生成图片」那一档：尺寸、画质、分辨率都带上。
  assert.deepEqual({ ...request, requestId: typeof request.requestId }, { requestId: 'string', group: '图片模型', model: 'gpt-image-2', prompt: '水杯在桌上', size: '720x1280', quality: 'low', imageResolution: '1K' })

  // 画着的时候：重启、退出要点名，换账号、退出登录要先问一句（yoyo 2026-12-09 同意「分镜图也问」）。
  assert.deepEqual(await page.evaluate(() => window.videoStudioPage.askFirst()), { restartWork: ['video-image'], imageWork: true })
  // 画着的时候：这一镜的描述、出视频、删都不让动，也不能整批生成；别的镜头照样能画。
  const row = page.getByTestId('video-shot-0')
  await row.getByText('正在生成图片').waitFor()
  assert.equal(await page.getByTestId('video-shot-draw-stop-0').textContent(), '停止生成图片')
  for (const id of ['video-shot-prompt-0', 'video-shot-generate-0', 'video-shot-remove-0', 'video-generate-all', 'video-plan']) assert.equal(await page.getByTestId(id).isDisabled(), true, id)
  assert.equal(await page.getByTestId('video-shot-image-0').count(), 0)

  await page.evaluate(([requestId, assetId]) => window.videoStudioPage.finishDrawing(requestId, assetId), [request.requestId, first])
  // 假桥里的作品库地址打不开，缩略图会退成底色；换上的是哪一张，最后出视频时看请求。
  await page.getByTestId('video-shot-image-thumb-0').waitFor()
  assert.equal(await row.getByText('正在生成图片').count(), 0)
  assert.equal(await draw.textContent(), '重新生成图片')
  assert.deepEqual(await page.evaluate(() => window.videoStudioPage.askFirst()), { restartWork: [], imageWork: false })

  // 再画一张，中途停下：已经画好的那张留着，不报错。
  await draw.click()
  await dialog.getByText('与对话中的「图片生成」共用同一设置，生成的图片将保存至作品库。生成后将替换此镜头当前的图片，原图仍保留在作品库中。', { exact: true }).waitFor()
  await dialog.getByTestId('video-draw-ok').click()
  await page.getByTestId('video-shot-draw-stop-0').click()
  await draw.waitFor()
  assert.equal((await studioCalls(page, 'cancel-image')).length, 1)
  assert.equal(await page.getByTestId('video-shot-image-thumb-0').count(), 1)
  assert.equal(await page.getByTestId('video-shot-draw-error-0').count(), 0)
  assert.equal(await page.getByTestId('video-error').count(), 0)

  // 第二镜没画出来：原因写在这一镜下面，再画一次就清掉。
  await page.getByTestId('video-shot-draw-1').click()
  await dialog.getByRole('heading', { name: '为第 2 个镜头生成图片', exact: true }).waitFor()
  await dialog.getByTestId('video-draw-ok').click()
  await page.waitForFunction(() => window.videoStudioPage.pendingDrawings().length === 1)
  let [pending] = await page.evaluate(() => window.videoStudioPage.pendingDrawings())
  assert.equal(pending.prompt, '倒水')
  await page.evaluate((requestId) => window.videoStudioPage.failDrawing(requestId, '图片没画出来：描述里有不能画的内容'), pending.requestId)
  assert.equal(await page.getByTestId('video-shot-draw-error-1').textContent(), '图片没画出来：描述里有不能画的内容')

  // 余额不够：照页面顶上那条说，带「前往充值」，这一镜下面不另写。
  await page.getByTestId('video-shot-draw-1').click()
  await dialog.getByTestId('video-draw-ok').click()
  await page.waitForFunction(() => window.videoStudioPage.pendingDrawings().length === 1)
  assert.equal(await page.getByTestId('video-shot-draw-error-1').count(), 0)
  pending = (await page.evaluate(() => window.videoStudioPage.pendingDrawings()))[0]
  await page.evaluate((requestId) => window.videoStudioPage.failDrawing(requestId, '当前账号余额不足，请充值后重试，无需重新登录或重新填写密钥'), pending.requestId)
  await page.getByTestId('video-error').getByRole('button', { name: '前往充值' }).waitFor()
  assert.equal(await page.getByTestId('video-shot-draw-error-1').count(), 0)

  await page.getByTestId('video-shot-draw-1').click()
  await dialog.getByTestId('video-draw-ok').click()
  await page.waitForFunction(() => window.videoStudioPage.pendingDrawings().length === 1)
  pending = (await page.evaluate(() => window.videoStudioPage.pendingDrawings()))[0]
  await page.evaluate(([requestId, assetId]) => window.videoStudioPage.finishDrawing(requestId, assetId), [pending.requestId, second])
  await page.getByTestId('video-shot-image-thumb-1').waitFor()

  // 重开页面画好的图还在，拿去出视频就从这两张图开头。
  await page.reload()
  await page.getByTestId('video-shot-image-thumb-0').waitFor()
  await page.locator('[data-testid="video-video-model"][data-model="grok-imagine-video-1.5"]').waitFor()
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
  assert.deepEqual((await studioCalls(page, 'generate')).map((input) => input.imageAssetIds), [[first], [second]])
  assert.deepEqual(errors, [])
  await page.close()
})

// 分镜图画好了、扣过费、只是没下下来（C4-10「分镜图重下」）：红字下面放「重新下载」，按请求号再下一次，不再画、不再扣费。
test('downloads a paid storyboard picture again instead of drawing and paying for it twice', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '新款水杯', { title: '水杯', shots: [{ prompt: '水杯在桌上' }, { prompt: '倒水' }] })
  const dialog = page.getByTestId('video-draw-dialog')
  await page.getByTestId('video-shot-draw-0').click()
  await dialog.getByTestId('video-draw-ok').click()
  await page.waitForFunction(() => window.videoStudioPage.pendingDrawings().length === 1)
  const [drawing] = await page.evaluate(() => window.videoStudioPage.pendingDrawings())
  await page.evaluate((requestId) => window.videoStudioPage.failDrawing(requestId, '图片已生成但下载失败，本次可能已扣费，请勿立即重复提交；请先检查网络，稍后再重新生成'), drawing.requestId)

  const retry = page.getByTestId('video-shot-redownload-0')
  const note = page.getByTestId('video-shot-redownload-note-0')
  assert.match(await page.getByTestId('video-shot-draw-error-0').textContent(), /^图片已生成但下载失败/)
  assert.equal(await retry.textContent(), '重新下载')
  assert.equal(await note.textContent(), '图片仍可重新下载，不会再次产生扣费')

  // 下着的时候转圈、不让再点；交出去的是画图那一次的请求号，没有再画一张。
  await retry.click()
  assert.equal(await retry.textContent(), '正在重新下载…')
  assert.equal(await retry.isDisabled(), true)
  assert.deepEqual(await studioCalls(page, 'redownload'), [drawing.requestId])
  assert.equal((await studioCalls(page, 'image')).length, 1)

  // 又没下下来：说明换成主进程那句，按钮还在。
  await page.evaluate((requestId) => window.videoStudioPage.failRedownload(requestId, '重新下载未成功，请检查网络后重试'), drawing.requestId)
  await page.waitForFunction(() => document.querySelector('[data-testid="video-shot-redownload-0"]')?.textContent === '重新下载')
  assert.equal(await note.textContent(), '重新下载未成功，请检查网络后重试')

  // 下成了：跟当时就下成了一样，换上这张图，红字、按钮、说明都没了。
  await retry.click()
  await page.evaluate(([requestId, assetId]) => window.videoStudioPage.finishRedownload(requestId, assetId), [drawing.requestId, 'd'.repeat(43)])
  await page.getByTestId('video-shot-image-thumb-0').waitFor()
  for (const id of ['video-shot-draw-error-0', 'video-shot-redownload-0', 'video-shot-redownload-note-0']) assert.equal(await page.getByTestId(id).count(), 0, id)

  // 链接没了（超过 24 小时、换过账号）：按钮去掉，只说取不回来。
  await page.getByTestId('video-shot-draw-1').click()
  await dialog.getByTestId('video-draw-ok').click()
  await page.waitForFunction(() => window.videoStudioPage.pendingDrawings().length === 1)
  const [otherDrawing] = await page.evaluate(() => window.videoStudioPage.pendingDrawings())
  await page.evaluate((requestId) => window.videoStudioPage.failDrawing(requestId, '图片已生成但下载失败，本次可能已扣费，请勿立即重复提交；请先检查网络，稍后再重新生成'), otherDrawing.requestId)
  await page.getByTestId('video-shot-redownload-1').click()
  await page.evaluate((requestId) => window.videoStudioPage.failRedownload(requestId, '下载链接已失效，无法取回该图片。如已扣费，请联系客服核对'), otherDrawing.requestId)
  await page.waitForFunction(() => !document.querySelector('[data-testid="video-shot-redownload-1"]'))
  assert.equal(await page.getByTestId('video-shot-redownload-note-1').textContent(), '下载链接已失效，无法取回该图片。如已扣费，请联系客服核对')

  // 没画出来的别的原因，没有东西可下，不放按钮。
  await page.getByTestId('video-shot-draw-1').click()
  await dialog.getByTestId('video-draw-ok').click()
  await page.waitForFunction(() => window.videoStudioPage.pendingDrawings().length === 1)
  const [third] = await page.evaluate(() => window.videoStudioPage.pendingDrawings())
  await page.evaluate((requestId) => window.videoStudioPage.failDrawing(requestId, '图片没画出来：描述里有不能画的内容'), third.requestId)
  await page.getByTestId('video-shot-draw-error-1').waitFor()
  assert.equal(await page.getByTestId('video-shot-redownload-1').count(), 0)
  assert.equal(await page.getByTestId('video-shot-redownload-note-1').count(), 0)
  assert.deepEqual(errors, [])
  await page.close()
})

// 出图框里改的东西各归各处：画面只管这一张图，不写回镜头；型号、画质、分辨率和手选的尺寸记进跟对话共用的那一份，
// 下次打开（别的镜头、重开页面）还是它；按视频画面自动挑的尺寸不记。参考图跟着请求走，换到不会改图的型号时拦住。
test('remembers what the picture dialog chose in the settings shared with chat, sends reference pictures, and leaves the shot description alone', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '新款水杯', { title: '水杯', shots: [{ prompt: '水杯在桌上' }, { prompt: '倒水' }] })
  const dialog = page.getByTestId('video-draw-dialog')
  const sharedKey = 'xingmang-ui-v2:image-settings:xm-account:7'
  const shared = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null'), sharedKey)
  assert.equal(await shared(), null)

  await page.getByTestId('video-shot-draw-0').click()
  // 没有报价也读不到余额：左下角提示来源不确定。
  await dialog.getByTestId('video-draw-cost').getByText('按实际用量计费。扣费来源：不确定，以用量记录为准。', { exact: true }).waitFor()
  await dialog.getByTestId('video-draw-prompt').fill('水杯在桌上，逆光')
  await pickChoice(page, 'video-draw-quality', '画质', '高')
  await pickChoice(page, 'video-draw-resolution', '分辨率', '2K')
  assert.equal(await dialog.getByTestId('video-draw-quality').textContent(), '画质：高')
  // 加两张参考图：缩略图排在画面下面，能拿掉。
  const [one, two] = ['r', 's'].map((letter) => letter.repeat(43))
  await page.evaluate((ids) => window.videoStudioPage.pickImages(ids), [one, two])
  assert.equal(await dialog.getByTestId('video-draw-attach').getAttribute('title'), '添加参考图后，将参照该图片生成')
  await dialog.getByTestId('video-draw-attach').click()
  await dialog.getByTestId('video-draw-reference-remove').nth(1).waitFor()
  assert.deepEqual(await studioCalls(page, 'pick-images'), [4])
  // 换到 Gemini：参考图跟着它出图的对话请求发，照样能带（yoyo 12-10）。
  await pickChoice(page, 'video-image-model', '模型', 'Nano Banana 2')
  assert.equal(await dialog.getByTestId('video-draw-references-blocked').count(), 0)
  assert.equal(await dialog.getByTestId('video-draw-attach').isDisabled(), false)
  assert.equal(await dialog.getByTestId('video-draw-ok').isDisabled(), false)
  // 带着参考图换到不会改图的型号：说清楚、点不了「生成图片」，换回来就好。
  await pickChoice(page, 'video-image-model', '模型', 'jimeng_high_aes_general_v21_L')
  await dialog.getByTestId('video-draw-references-blocked').getByText('当前模型不支持图片编辑，请更换支持图片编辑的模型，或先移除图片', { exact: true }).waitFor()
  assert.equal(await dialog.getByTestId('video-draw-ok').isDisabled(), true)
  assert.equal(await dialog.getByTestId('video-draw-attach').isDisabled(), true)
  assert.equal(await dialog.getByTestId('video-draw-attach').getAttribute('title'), '当前模型不支持图片编辑，请更换支持图片编辑的模型后再添加图片')
  // 这个型号没有画质档位，那一格不出来。
  assert.equal(await dialog.getByTestId('video-draw-quality').count(), 0)
  await pickChoice(page, 'video-image-model', '模型', 'gpt-image-2')
  assert.equal(await dialog.getByTestId('video-draw-references-blocked').count(), 0)
  assert.equal(await dialog.getByTestId('video-draw-quality').textContent(), '画质：高')
  await dialog.getByTestId('video-draw-reference-remove').first().click()
  assert.equal(await dialog.getByTestId('video-draw-reference-remove').count(), 1)
  await dialog.getByTestId('video-draw-ok').click()
  await dialog.waitFor({ state: 'detached' })
  await page.waitForFunction(() => window.videoStudioPage.pendingDrawings().length === 1)
  let [request] = await studioCalls(page, 'image')
  assert.deepEqual({ ...request, requestId: typeof request.requestId }, { requestId: 'string', group: '图片模型', model: 'gpt-image-2', prompt: '水杯在桌上，逆光', size: '720x1280', quality: 'high', imageResolution: '2K', sourceAssetIds: [two] })
  // 框里改的画面只管这一张图：镜头自己的描述没变。
  assert.equal(await page.getByTestId('video-shot-prompt-0').inputValue(), '水杯在桌上')
  // 记下的那一份：型号、画质、分辨率照框里的；尺寸是按竖屏自动挑的，不记，还是对话里的默认。
  assert.deepEqual(await shared(), { model: 'gpt-image-2', group: '图片模型', size: '1024x1024', quality: 'high', imageResolution: '2K' })
  await page.evaluate(([requestId, assetId]) => window.videoStudioPage.finishDrawing(requestId, assetId), [request.requestId, 't'.repeat(43)])
  await page.getByTestId('video-shot-image-thumb-0').waitFor()

  // 另一个镜头打开：画质、分辨率跟着上一次；画面是它自己的，参考图不带过来。
  await page.getByTestId('video-shot-draw-1').click()
  assert.equal(await dialog.getByTestId('video-draw-prompt').inputValue(), '倒水')
  assert.equal(await dialog.getByTestId('video-draw-quality').textContent(), '画质：高')
  assert.equal(await dialog.getByTestId('video-draw-resolution').textContent(), '分辨率：2K')
  assert.equal(await dialog.getByTestId('video-draw-size').getAttribute('data-value'), '720x1280')
  assert.equal(await dialog.getByTestId('video-draw-reference-remove').count(), 0)
  // 手选一个尺寸：这回记下来。
  await pickChoice(page, 'video-draw-size', '尺寸', '1024 × 1536')
  // 画面清空了点不了。
  await dialog.getByTestId('video-draw-prompt').fill('  ')
  assert.equal(await dialog.getByTestId('video-draw-ok').isDisabled(), true)
  await dialog.getByTestId('video-draw-prompt').fill('倒水')
  await dialog.getByTestId('video-draw-ok').click()
  await page.waitForFunction(() => window.videoStudioPage.pendingDrawings().length === 1)
  request = (await studioCalls(page, 'image'))[1]
  assert.deepEqual({ ...request, requestId: typeof request.requestId }, { requestId: 'string', group: '图片模型', model: 'gpt-image-2', prompt: '倒水', size: '1024x1536', quality: 'high', imageResolution: '2K' })
  assert.deepEqual(await shared(), { model: 'gpt-image-2', group: '图片模型', size: '1024x1536', quality: 'high', imageResolution: '2K' })
  await page.evaluate(([requestId, assetId]) => window.videoStudioPage.finishDrawing(requestId, assetId), [request.requestId, 'u'.repeat(43)])
  await page.getByTestId('video-shot-image-thumb-1').waitFor()

  // 重开页面：记的那一份还在；这个尺寸本来就是竖的，跟竖屏视频对得上，原样用。
  await page.reload()
  await page.getByTestId('video-shot-image-thumb-1').waitFor()
  await page.locator('[data-testid="video-video-model"][data-model="grok-imagine-video-1.5"]').waitFor()
  await page.getByTestId('video-shot-draw-0').click()
  await dialog.locator('[data-testid="video-image-model"][data-model="gpt-image-2"]').waitFor()
  assert.equal(await dialog.getByTestId('video-draw-size').getAttribute('data-value'), '1024x1536')
  assert.equal(await dialog.getByTestId('video-draw-quality').textContent(), '画质：高')

  // 手填尺寸：填得不合这个型号的规矩时不交，在下面说清规矩；改对了才交。
  await pickChoice(page, 'video-draw-size', '尺寸', '自定义尺寸')
  await dialog.getByTestId('video-draw-width').fill('1000')
  await dialog.getByTestId('video-draw-ok').click()
  await dialog.getByTestId('video-draw-size-rule').waitFor()
  // 重开页面以后假桥从头记：这一回还没交过。
  assert.equal((await studioCalls(page, 'image')).length, 0)
  await dialog.getByTestId('video-draw-width').fill('1008')
  await dialog.getByTestId('video-draw-height').fill('1792')
  assert.equal(await dialog.getByTestId('video-draw-size-rule').count(), 0)
  await dialog.getByTestId('video-draw-ok').click()
  await page.waitForFunction(() => window.videoStudioPage.pendingDrawings().length === 1)
  request = (await studioCalls(page, 'image'))[0]
  assert.equal(request.size, '1008x1792')
  assert.equal((await shared()).size, '1008x1792')
  assert.deepEqual(errors, [])
  await page.close()
})

// 剪头剪尾：每段开头、结尾按档剪掉几秒，拼出来的成片跟着短；换上新片段时清掉，重开页面还在。
test('trims the start and end of each clip into the joined film, forgets the trim with a new clip and keeps it after reopening', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '早餐', { title: '早餐', shots: [{ prompt: '煎蛋' }, { prompt: '咖啡' }] })
  assert.equal(await page.getByTestId('video-shot-trim-start-0').count(), 0)
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
  const requests = await studioCalls(page, 'generate')
  await page.evaluate(([red, blue]) => Promise.all([window.videoStudioPage.finishClip(red, '#ff0000', false, 3), window.videoStudioPage.finishClip(blue, '#0000ff', false, 3)]), requests.map((input) => input.requestId))
  await page.getByTestId('video-shot-trim-start-1').waitFor()
  // 三秒的片段剪完至少留一秒：一头最多剪 2 秒，另一头剪了以后跟着少。
  assert.deepEqual(await page.getByTestId('video-shot-trim-start-0').locator('option').allTextContents(), ['不剪', '0.5 秒', '1 秒', '1.5 秒', '2 秒'])
  await page.getByTestId('video-shot-trim-start-0').selectOption('1')
  await page.getByTestId('video-shot-trim-end-1').selectOption('0.5')
  assert.deepEqual(await page.getByTestId('video-shot-trim-end-0').locator('option').allTextContents(), ['不剪', '0.5 秒', '1 秒'])
  await page.getByText('共约 11 秒').waitFor()

  await page.getByTestId('video-compose').click()
  await page.getByTestId('video-result').waitFor({ timeout: fixtureReadyTimeoutMs })
  const inspected = await page.evaluate(() => window.videoStudioHarness.inspect(window.videoStudioPage.exported(), { colors: [{ time: 1.5, x: 360, y: 640 }, { time: 3, x: 360, y: 640 }] }))
  near(inspected.videoDuration, 4.5, 0.1, 'trimmed film duration')
  closeColor(inspected.colors[0], [255, 0, 0], 'first shot keeps its last two seconds')
  closeColor(inspected.colors[1], [0, 0, 255], 'second shot follows')

  // 剪的长短一变，成片就对不上了，不再挂着。
  await page.getByTestId('video-shot-trim-end-1').selectOption('0')
  assert.equal(await page.getByTestId('video-result').count(), 0)

  // 重开页面剪掉的还在。
  await page.reload()
  await page.locator('[data-testid="video-shot-trim-start-0"]').waitFor()
  assert.equal(await page.getByTestId('video-shot-trim-start-0').inputValue(), '1')
  assert.equal(await page.getByTestId('video-shot-trim-end-1').inputValue(), '0')

  // 重新生成第一段：新片段从头用起，剪掉的清零。
  await page.locator('[data-testid="video-video-model"][data-model="grok-imagine-video-1.5"]').waitFor()
  await page.getByTestId('video-shot-generate-0').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '重新生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  // 重新生成的时候还是旧片段，剪不了。
  assert.equal(await page.getByTestId('video-shot-trim-start-0').isDisabled(), true)
  const [again] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#00ff00', false, 3), again.requestId)
  await page.waitForFunction(() => document.querySelector('[data-testid="video-shot-trim-start-0"]')?.value === '0')
  assert.deepEqual(errors, [])
  await page.close()
})

// 镜头之间淡入淡出、结尾淡出：缺省直接切、不淡；选了以后拼出来的成片跟着淡，重开页面还在。
test('fades between shots and at the end of the joined film once chosen, and keeps the choice after reopening', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '日落', { title: '日落', shots: [{ prompt: '太阳' }, { prompt: '海面' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
  const requests = await studioCalls(page, 'generate')
  await page.evaluate(([red, blue]) => Promise.all([window.videoStudioPage.finishClip(red, '#ff0000'), window.videoStudioPage.finishClip(blue, '#0000ff')]), requests.map((input) => input.requestId))
  assert.equal(await page.getByTestId('video-transition').inputValue(), 'cut')
  assert.equal(await page.getByTestId('video-fade-out').getByRole('switch').getAttribute('aria-checked'), 'false')
  await page.getByTestId('video-transition').selectOption('fade')
  await page.getByTestId('video-fade-out').getByRole('switch').click()

  await page.getByTestId('video-compose').click()
  await page.getByTestId('video-result').waitFor({ timeout: fixtureReadyTimeoutMs })
  const inspected = await page.evaluate(() => window.videoStudioHarness.inspect(window.videoStudioPage.exported(), { colors: [{ time: 0.3, x: 360, y: 640 }, { time: 0.98, x: 360, y: 640 }, { time: 1.98, x: 360, y: 640 }] }))
  closeColor(inspected.colors[0], [255, 0, 0], 'first shot in full')
  closeColor(inspected.colors[1], [0, 0, 0], 'dips to black before the second shot')
  closeColor(inspected.colors[2], [0, 0, 0], 'fades out at the end')

  await page.reload()
  await page.getByTestId('video-transition').waitFor()
  assert.equal(await page.getByTestId('video-transition').inputValue(), 'fade')
  assert.equal(await page.getByTestId('video-fade-out').getByRole('switch').getAttribute('aria-checked'), 'true')
  // 换回直接切，成片就对不上了，不再挂着（Mac 验收 R8）。
  await page.getByTestId('video-result').waitFor()
  await page.getByTestId('video-transition').selectOption('cut')
  assert.equal(await page.getByTestId('video-result').count(), 0)
  assert.deepEqual(errors, [])
  await page.close()
})

// 每个镜头单独定时长：不定就跟「每段时长」；长短不一时确认框说一共多少秒，出片按各自的长短；重开页面还在。
test('lets one shot be longer than the rest and asks the video model for each length', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '开箱', { title: '开箱', shots: [{ prompt: '拆盒子' }, { prompt: '拿出耳机' }, { prompt: '戴上' }] })
  assert.equal(await page.getByTestId('video-shot-seconds-0').inputValue(), '6')
  await page.getByTestId('video-shot-seconds-2').selectOption('10')
  await page.getByText('3 个镜头 · 共约 22 秒').waitFor()
  await page.getByTestId('video-generate-all').click()
  const confirm = page.getByTestId('video-confirm')
  await confirm.getByText('用「grok-imagine-video-1.5」生成 3 段、共 22 秒，每段单独计费。扣费来源：不确定，以用量记录为准。', { exact: true }).waitFor()
  await confirm.getByRole('button', { name: '取消' }).click()

  // 改「每段时长」：没单独定的跟着走，定过的不动。
  await page.getByTestId('video-seconds').selectOption('8')
  assert.equal(await page.getByTestId('video-shot-seconds-0').inputValue(), '8')
  assert.equal(await page.getByTestId('video-shot-seconds-2').inputValue(), '10')

  await page.reload()
  await page.locator('[data-testid="video-video-model"][data-model="grok-imagine-video-1.5"]').waitFor()
  assert.equal(await page.getByTestId('video-shot-seconds-2').inputValue(), '10')
  await page.getByTestId('video-generate-all').click()
  await confirm.getByText('用「grok-imagine-video-1.5」生成 3 段、共 26 秒，每段单独计费。扣费来源：不确定，以用量记录为准。', { exact: true }).waitFor()
  await confirm.getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 3)
  assert.deepEqual((await studioCalls(page, 'generate')).map((input) => input.seconds), ['8', '8', '10'])
  // 出着的时候改不了时长：那一单已经按原来的长短交出去了。
  assert.equal(await page.getByTestId('video-shot-seconds-2').isDisabled(), true)
  assert.deepEqual(errors, [])
  await page.close()
})

// 字幕大小、位置：关了「加字幕」就不出这两项；选了以后拼出来跟着变，重开页面还在。
test('moves the burnt-in captions to the top once chosen, and keeps the choice after reopening', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '早安', { title: '早安', shots: [{ prompt: '窗外', caption: '早上好' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  const [request] = await studioCalls(page, 'generate')
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#0000ff'), request.requestId)
  assert.equal(await page.getByTestId('video-caption-position').inputValue(), 'bottom')
  assert.equal(await page.getByTestId('video-caption-size').inputValue(), 'medium')
  await page.getByTestId('video-caption-position').selectOption('top')
  await page.getByTestId('video-caption-size').selectOption('large')

  await page.getByTestId('video-compose').click()
  await page.getByTestId('video-result').waitFor({ timeout: fixtureReadyTimeoutMs })
  const bright = await page.evaluate(async () => (await window.videoStudioHarness.inspect(window.videoStudioPage.exported(), { bright: [{ time: 0.5, top: 0, bottom: 400 }, { time: 0.5, top: 880, bottom: 1280 }] })).bright)
  assert.ok(bright[0] > 50 && bright[1] === 0, `the caption is printed at the top (${bright})`)

  await page.reload()
  await page.getByTestId('video-caption-position').waitFor()
  assert.equal(await page.getByTestId('video-caption-position').inputValue(), 'top')
  assert.equal(await page.getByTestId('video-caption-size').inputValue(), 'large')
  // 字幕换个大小，成片就对不上了，不再挂着（Mac 验收 R8）。
  await page.getByTestId('video-result').waitFor()
  await page.getByTestId('video-caption-size').selectOption('small')
  assert.equal(await page.getByTestId('video-result').count(), 0)
  // 关了「加字幕」，这两项跟着收起来。
  await page.getByTestId('video-captions').getByRole('switch').click()
  assert.equal(await page.getByTestId('video-caption-position').count(), 0)
  assert.deepEqual(errors, [])
  await page.close()
})

// 「加配乐」：歌由主进程的系统对话框选、存进作品库（这里是假的桥），拼片时按编号读回来混进去；重开页面还在。
test('lays a picked song under the joined film, with the clip sound turned down by default, and keeps it after reopening', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '海边散步', { title: '海边', shots: [{ prompt: '海浪' }, { prompt: '沙滩' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
  const requests = await studioCalls(page, 'generate')
  for (const input of requests) await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#0000ff'), input.requestId)
  for (const index of [0, 1]) await page.getByTestId(`video-shot-${index}`).getByText('已生成').waitFor()

  const add = page.getByTestId('video-music-add')
  assert.equal(await add.getAttribute('title'), '从本机选择一首歌曲作为背景音乐，支持 MP3、M4A、WAV、OGG')
  assert.equal(await add.textContent(), '加配乐')
  // 在对话框里点了取消：什么都不变。
  await add.click()
  await page.waitForFunction(() => window.videoStudioPage.calls.some((call) => call.method === 'pick-music'))
  assert.equal(await page.getByTestId('video-music-name').count(), 0)
  // 主进程认不出这个文件：页面上照那一句说。
  await page.evaluate(() => window.videoStudioPage.pickSong('unreadable'))
  await add.click()
  await page.getByTestId('video-error').getByText('该歌曲无法读取，请更换配乐后重试（支持 MP3、M4A、WAV、OGG）').waitFor()

  await page.evaluate(() => window.videoStudioPage.pickSong({ name: '海风', seconds: 0.8, frequency: 660 }))
  await add.click()
  await page.getByTestId('video-music-name').getByText('海风').waitFor()
  assert.equal(await page.getByTestId('video-music-change').textContent(), '更换配乐')
  assert.equal(await page.getByTestId('video-music-remove').textContent(), '不使用配乐')
  assert.equal(await page.getByTestId('video-clip-sound').inputValue(), 'quiet')
  assert.deepEqual(await page.getByTestId('video-clip-sound').locator('option').allTextContents(), ['照常', '调小', '关掉'])

  await page.getByTestId('video-compose').click()
  await page.getByTestId('video-result').waitFor({ timeout: fixtureReadyTimeoutMs })
  const [songId] = await studioCalls(page, 'read-music')
  assert.match(songId, /^v+\d+$/)
  const inspected = await page.evaluate(() => window.videoStudioHarness.inspect(window.videoStudioPage.exported(), { loudness: [{ from: 0.1, to: 0.7 }, { from: 0.9, to: 1.4 }] }))
  assert.ok(['aac', 'opus'].includes(inspected.audioCodec), 'clips without sound get a sound track from the song')
  const [first, again] = inspected.loudness
  assert.ok(first > 0.1, `the song plays under the film (${first})`)
  assert.ok(again > 0.1, `the song starts over once it runs out (${again})`)
  assert.equal(await page.getByTestId('video-error').count(), 0)

  // 换个原声音量，上一次的成片就跟现在对不上了，不再挂着。
  await page.getByTestId('video-clip-sound').selectOption('off')
  await page.waitForFunction(() => !document.querySelector('[data-testid="video-result"]'))

  // 重开页面：歌和原声那一项都还在；不用配乐就回到「加配乐」。
  await page.reload()
  await page.getByTestId('video-music-name').getByText('海风').waitFor()
  assert.equal(await page.getByTestId('video-clip-sound').inputValue(), 'off')
  await page.getByTestId('video-music-remove').click()
  await page.getByTestId('video-music-add').waitFor()
  assert.deepEqual(errors, [])
  await page.close()
})

// 融合第 1 步 + Phase 3 并发会话：每条视频各存各的，一条一个文件；A 忙时可自由新建或切换到 B，
// 仅锁定正在处理中的具体条目不可删除；重开页面换回时，没等到结果的那段拿原请求号接回，不再付一次钱。
test('keeps several films side by side, switches between them and picks a waiting clip back up without paying again', async () => {
  const { page, errors } = await openStudio()
  const films = () => page.evaluate(() => window.videoStudioPage.films())
  // 刚打开、什么都没写的那一条不列出来，也不存。
  assert.deepEqual(await films(), [])
  await writeStoryboard(page, '咖啡馆', { title: '咖啡', shots: [{ prompt: '拉花' }, { prompt: '窗外' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
  const [first, second] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  const [coffeeBeforeFinish] = await films()
  // 生成着的时候仅锁定当前这一条不可删除，切走/新建不再被全局封锁。
  assert.equal(await page.evaluate((id) => window.videoStudioPage.removeFilm(id), coffeeBeforeFinish.id), false)
  assert.equal(await page.getByTestId('video-shot-prompt-0').inputValue(), '拉花')
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#884400'), first.requestId)
  await page.evaluate((requestId) => window.videoStudioPage.failClip(requestId, '暂时无法查询视频进度，服务端可能仍在生成，请勿重复提交；下次启动时将继续查询（任务 task_1）。'), second.requestId)
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  await page.getByTestId('video-shot-1').getByText('生成失败').waitFor()
  const [coffee] = await films()
  assert.deepEqual({ name: coffee.name, progress: coffee.progress, open: coffee.open }, { name: '咖啡', progress: '2 个镜头 · 已生成 1 段', open: true })

  // 新开一条：是空的，画面比例、模型这些照上一条；咖啡那一条原样留在列表里。
  const sunsetId = await page.evaluate(() => window.videoStudioPage.newFilm())
  assert.notEqual(sunsetId, coffee.id)
  await page.waitForFunction(() => document.querySelector('[data-testid="video-idea-input"]')?.value === '')
  assert.equal(await page.getByTestId('video-shots').count(), 0)
  await page.locator('[data-testid="video-video-model"][data-model="grok-imagine-video-1.5"]').waitFor()
  assert.deepEqual((await films()).map((film) => film.name), ['咖啡'])
  // 没写东西又点一次新建，还是这一条空的，不会攒出一堆空白的。
  assert.equal(await page.evaluate(() => window.videoStudioPage.newFilm()), sunsetId)

  await writeStoryboard(page, '海边日落', { title: '日落', shots: [{ prompt: '海浪' }] })
  assert.deepEqual((await films()).map((film) => [film.name, film.open]), [['日落', true], ['咖啡', false]])
  // 重开页面：两条都在，接着的是最近动过的那一条；另一条里没等到结果的那段，没打开它就不去接。
  await page.reload()
  await page.getByTestId('video-shot-0').waitFor()
  assert.equal(await page.getByTestId('video-shot-prompt-0').inputValue(), '海浪')
  assert.deepEqual((await films()).map((film) => [film.name, film.progress, film.open]), [['日落', '1 个镜头 · 已生成 0 段', true], ['咖啡', '2 个镜头 · 已生成 1 段', false]])
  assert.deepEqual(await studioCalls(page, 'resume'), [])

  // 换回咖啡：那段没等到的拿原来的请求号去接，不新提交；日落原样留着。
  assert.equal(await page.evaluate((id) => window.videoStudioPage.openFilm(id), coffee.id), 'opened')
  await page.waitForFunction((requestId) => window.videoStudioPage.pendingResumes().includes(requestId), second.requestId)
  // 换一条视频是工作台重新挂一次，开发版 StrictMode 把发起接回的那一下跑两遍（同上面重开页面那几条），所以按请求号去重了比。
  assert.deepEqual([...new Set(await studioCalls(page, 'resume'))], [second.requestId])
  assert.equal(await page.getByTestId('video-shot-prompt-0').inputValue(), '拉花')
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  await page.getByTestId('video-shot-1').getByText('生成中').waitFor()
  // 光是打开看一眼不算动过它：日落还排在前面。
  assert.deepEqual((await films()).map((film) => [film.name, film.open]), [['日落', false], ['咖啡', true]])
  // 接着的时候：咖啡本身不能删，但可以自由切到日落编辑，咖啡在后台继续接回不中断。
  assert.equal(await page.evaluate((id) => window.videoStudioPage.removeFilm(id), coffee.id), false)
  assert.equal(await page.evaluate((id) => window.videoStudioPage.openFilm(id), sunsetId), 'opened')
  await page.waitForFunction(() => document.querySelector('[data-testid="video-shot-prompt-0"]')?.value === '海浪')
  assert.deepEqual(await page.evaluate(() => window.videoStudioPage.busyIds()), [coffee.id])
  await page.evaluate((requestId) => window.videoStudioPage.finishResume(requestId, '#004488'), second.requestId)
  await page.waitForFunction(() => window.videoStudioPage.busyIds().length === 0)
  // 切回咖啡：后台接回的结果毫发无损，且一单都没新提交。
  assert.equal(await page.evaluate((id) => window.videoStudioPage.openFilm(id), coffee.id), 'opened')
  await page.waitForFunction(() => document.querySelector('[data-testid="video-shot-prompt-0"]')?.value === '拉花')
  await page.getByTestId('video-shot-1').getByText('已生成').waitFor()
  // 重开页面以后一单都没新提交：那段是接回来的。
  assert.deepEqual(await studioCalls(page, 'generate'), [])

  // 改名只换名字；删掉没开着的那一条，开着的不受影响。
  await page.evaluate((id) => window.videoStudioPage.renameFilm(id, '  晨间\n咖啡  '), coffee.id)
  assert.equal(await page.evaluate((id) => window.videoStudioPage.removeFilm(id), sunsetId), true)
  assert.deepEqual((await films()).map((film) => film.name), ['晨间 咖啡'])
  assert.equal(await page.getByTestId('video-shot-prompt-0').inputValue(), '拉花')
  await page.reload()
  await page.getByTestId('video-shot-1').getByText('已生成').waitFor()
  assert.deepEqual((await films()).map((film) => [film.name, film.progress, film.open]), [['晨间 咖啡', '2 个镜头 · 已生成 2 段', true]])
  assert.deepEqual(await studioCalls(page, 'resume'), [])
  assert.equal(await page.getByTestId('video-error').count(), 0)
  assert.deepEqual(errors, [])
  await page.close()
})

// Phase 3 死结 ① 并发验收：A 项目出片中可自由切换到 B 项目编辑并新建 C 项目，A 在隐藏保活容器中照常收进度和结果，切回 A 毫发无损。
// 收起的「想法」不能再被 Tab 进去：还在生成的那条视频切走时不卸下、只是不画，切回来这一块是重新挂上的，
// 原来在 effect 里补的 inert 不会再跑。
test('keeps a folded idea out of reach after switching away from a generating film and back', async () => {
  const { page, errors } = await openStudio()
  const folded = () => page.getByTestId('video-idea').locator('.video-studio-idea-collapse').evaluate((el) => el.inert)
  await writeStoryboard(page, '咖啡馆', { title: '咖啡', shots: [{ prompt: '拉花' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  await page.getByTestId('video-idea-toggle').click()
  await page.getByTestId('video-idea-summary').waitFor()
  assert.equal(await folded(), true)
  const [coffee] = await page.evaluate(() => window.videoStudioPage.films())
  await page.evaluate(() => window.videoStudioPage.newFilm())
  await page.waitForFunction(() => document.querySelector('[data-testid="video-idea-input"]')?.value === '')
  assert.equal(await page.evaluate((id) => window.videoStudioPage.openFilm(id), coffee.id), 'opened')
  await page.getByTestId('video-idea-summary').waitFor()
  assert.equal(await folded(), true)
  assert.deepEqual(errors, [])
  await page.close()
})

test('lets you open another film or start a new one while film A generates in the background without losing A\'s progress or result', async () => {
  const { page, errors } = await openStudio()
  const films = () => page.evaluate(() => window.videoStudioPage.films())

  // 先准备两个已有项目：B（海边）与 A（雪山），并在 A 上启动出片。
  await writeStoryboard(page, '海边漫步', { title: '海边', shots: [{ prompt: '沙滩脚印' }] })
  const [filmB] = await films()
  const filmAId = await page.evaluate(() => window.videoStudioPage.newFilm())
  assert.notEqual(filmAId, filmB.id)
  await writeStoryboard(page, '雪山清晨', { title: '雪山', shots: [{ prompt: '日照金山' }, { prompt: '云海翻涌' }] })
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
  const [shotA1, shotA2] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  assert.deepEqual(await page.evaluate(() => window.videoStudioPage.busyIds()), [filmAId])

  // A 出片中：自由切到 B 编辑，A 在后台保持挂载与忙碌态；A 不可删除，但 B 可自由编辑。
  assert.equal(await page.evaluate((id) => window.videoStudioPage.openFilm(id), filmB.id), 'opened')
  await page.waitForFunction(() => document.querySelector('[data-testid="video-shot-prompt-0"]')?.value === '沙滩脚印')
  await page.getByTestId('video-shot-prompt-0').fill('黄昏沙滩脚印')
  assert.equal(await page.evaluate((id) => window.videoStudioPage.removeFilm(id), filmAId), false)

  // 继续新建 C 项目并编写分镜，A 仍在后台安全保活并接收进度与最终片段。
  const filmCId = await page.evaluate(() => window.videoStudioPage.newFilm())
  assert.notEqual(filmCId, filmAId)
  assert.notEqual(filmCId, filmB.id)
  await page.waitForFunction(() => document.querySelector('[data-testid="video-idea-input"]')?.value === '')
  await writeStoryboard(page, '城市夜景', { title: '夜景', shots: [{ prompt: '霓虹雨街' }] })
  assert.equal(await page.getByTestId('video-shot-prompt-0').inputValue(), '霓虹雨街')
  assert.ok((await page.evaluate(() => window.videoStudioPage.mountedIds())).includes(filmAId))

  // 在停留在 C 项目期间，推送 A 的进度并完成两段片段。
  await page.evaluate((requestId) => window.videoStudioPage.progress({ requestId, stage: 'generating', value: 65 }), shotA1.requestId)
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#224488'), shotA1.requestId)
  await page.evaluate((requestId) => window.videoStudioPage.finishClip(requestId, '#336699'), shotA2.requestId)
  await page.waitForFunction(() => window.videoStudioPage.busyIds().length === 0)

  // 切回 A 项目：两段片段均已落盘完成且零重复提交，B 和 C 的编辑也完整保留。
  assert.equal(await page.evaluate((id) => window.videoStudioPage.openFilm(id), filmAId), 'opened')
  await page.waitForFunction(() => document.querySelector('[data-testid="video-shot-prompt-0"]')?.value === '日照金山')
  await page.getByTestId('video-shot-0').getByText('已生成').waitFor()
  await page.getByTestId('video-shot-1').getByText('已生成').waitFor()
  const finalFilms = await films()
  assert.deepEqual(
    finalFilms.map((film) => [film.name, film.progress, film.busy]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['海边', '1 个镜头 · 已生成 0 段', false],
      ['雪山', '2 个镜头 · 已生成 2 段', false],
      ['夜景', '1 个镜头 · 已生成 0 段', false],
    ].sort((a, b) => a[0].localeCompare(b[0])),
  )
  assert.equal((await studioCalls(page, 'generate')).length, 2)
  assert.equal(await page.getByTestId('video-error').count(), 0)
  assert.deepEqual(errors, [])
  await page.close()
})

test('blocks imports while writing a storyboard and until the film has been saved', async () => {
  const { page, errors } = await openStudio()
  await page.getByTestId('video-idea-input').fill('海边')
  await page.getByTestId('video-plan').click()
  await page.getByTestId('video-plan-stop').waitFor()
  assert.match(await page.evaluate(() => window.videoStudioPage.tryImport()), /正在编写分镜/)
  assert.deepEqual(await page.evaluate(() => window.videoStudioPage.askFirst()), { restartWork: [], imageWork: false })
  await page.evaluate(() => {
    window.videoStudioPage.failProjectWrites(true)
    window.videoStudioPage.finishPlan({ title: '海边', shots: [{ prompt: '海边日落' }] })
  })
  await page.getByTestId('video-shot-0').waitFor()
  assert.match(await page.evaluate(() => window.videoStudioPage.tryImport()), /未保存/)
  assert.deepEqual(await studioCalls(page, 'unmount'), [])
  assert.equal(await page.getByTestId('video-shot-prompt-0').inputValue(), '海边日落')
  // 这一次写入连请求都没交出去，仍要保留待重试的那份。
  await page.evaluate(() => window.videoStudioPage.failProjectWrites('throw'))
  assert.match(await page.evaluate(() => window.videoStudioPage.tryImport()), /未保存/)
  const writes = await page.evaluate(() => window.videoStudioPage.projectWrites())
  await page.evaluate(() => window.videoStudioPage.failProjectWrites(false))
  assert.equal(await page.evaluate(() => window.videoStudioPage.tryImport()), 'ok')
  assert.equal(await page.evaluate(() => window.videoStudioPage.projectWrites()), writes + 1)
  assert.equal((await studioCalls(page, 'unmount')).length, 1)
  await page.reload()
  await page.getByTestId('video-shot-0').waitFor()
  assert.equal(await page.getByTestId('video-shot-prompt-0').inputValue(), '海边日落')
  // 只剩一笔删除没存下，也不能卸页后把旧的那一条又读回来。
  await page.evaluate(() => {
    const studio = window.videoStudioPage
    studio.failProjectWrites(true)
    studio.removeFilm(studio.films()[0].id)
  })
  assert.match(await page.evaluate(() => window.videoStudioPage.tryImport()), /未保存/)
  await page.evaluate(() => window.videoStudioPage.failProjectWrites(false))
  assert.equal(await page.evaluate(() => window.videoStudioPage.tryImport()), 'ok')
  await page.reload()
  await page.getByTestId('video-idea-input').waitFor()
  assert.deepEqual(await page.evaluate(() => window.videoStudioPage.films()), [])
  assert.deepEqual(errors, [])
  await page.close()
})

// 存不下的时候页面上要说，存得下了提醒自己收掉；没存下的那一笔下一次改动时补上。
test('says so when a film cannot be saved on this computer, and saves it once writing works again', async () => {
  const { page, errors } = await openStudio()
  await page.evaluate(() => window.videoStudioPage.failProjectWrites(true))
  await page.getByTestId('video-idea-input').fill('海边')
  await page.getByTestId('video-storage-warning').getByText('本机无法保存此分镜，关闭软件后需重新编写。已生成的片段仍保留在作品库中。').waitFor()
  await page.evaluate(() => window.videoStudioPage.failProjectWrites(false))
  await page.getByTestId('video-idea-input').fill('海边日落')
  await page.waitForFunction(() => !document.querySelector('[data-testid="video-storage-warning"]'))
  await page.reload()
  await page.waitForFunction(() => document.querySelector('[data-testid="video-idea-input"]')?.value === '海边日落')
  assert.deepEqual(errors, [])
  await page.close()
})

// 打字时一个字一次改动，不必每个字都过一次主进程；发付费请求之前那一笔不等。
// 请求号存不下就不交片段：交了以后关掉软件，这一段接不回来、钱白花。「仅重试保存」只存，不替客户交。
test('does not send clips while the film cannot be saved, and 仅重试保存 only saves it', async () => {
  const { page, errors } = await openStudio()
  await writeStoryboard(page, '山间小路', { title: '小路', shots: [{ prompt: '晨雾' }, { prompt: '溪水' }] })
  await page.evaluate(() => window.videoStudioPage.flush())
  await page.evaluate(() => window.videoStudioPage.failProjectWrites(true))
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.getByTestId('video-error').getByText('分镜未能保存，本次片段请求未提交。请先重试保存，再确认生成。', { exact: true }).waitFor()
  await page.locator('[data-testid="video-shot-0"][data-status="idle"]').waitFor()
  await page.locator('[data-testid="video-shot-1"][data-status="idle"]').waitFor()
  assert.equal((await studioCalls(page, 'generate')).length, 0)
  const warning = page.getByTestId('video-storage-warning')
  await warning.getByText('本机无法保存此分镜，关闭软件后需重新编写。已生成的片段仍保留在作品库中。').waitFor()
  // 还是存不下：提醒照旧，不报「已保存」。
  await warning.getByTestId('video-retry-save').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="video-retry-save"]')?.disabled === false)
  assert.equal(await warning.count(), 1)
  assert.equal(await page.getByTestId('video-notice').count(), 0)
  // 存下了：只存草稿，提醒和那句报错都收掉，片段一段都没交。
  await page.evaluate(() => window.videoStudioPage.failProjectWrites(false))
  await warning.getByTestId('video-retry-save').click()
  await page.getByTestId('video-notice').getByText('分镜已保存。本次只保存草稿，未发起新请求。', { exact: true }).waitFor()
  await page.waitForFunction(() => !document.querySelector('[data-testid="video-storage-warning"]'))
  assert.equal(await page.getByTestId('video-error').count(), 0)
  assert.equal((await studioCalls(page, 'generate')).length, 0)
  const stored = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('fixture:video-studio-projects:xm-account:7')).projects).map((content) => JSON.parse(content).project.shots.map((shot) => shot.requestId ?? null)))
  assert.deepEqual(stored, [[null, null]])
  // 客户自己再点生成、再确认一次，才交。
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 2)
  assert.equal((await studioCalls(page, 'generate')).length, 2)
  assert.deepEqual(errors, [])
  await page.close()
})

test('saves typing in batches, and writes a clip request down at once before it is sent', async () => {
  const { page, errors } = await openStudio()
  const before = await page.evaluate(() => window.videoStudioPage.projectWrites())
  await page.getByTestId('video-idea-input').pressSequentially('一只橘猫在下雨的街头找回家的路', { delay: 5 })
  await page.evaluate(() => window.videoStudioPage.flush())
  const typed = await page.evaluate(() => window.videoStudioPage.projectWrites()) - before
  assert.ok(typed >= 1 && typed <= 4, `fifteen keystrokes should take a few writes, took ${typed}`)
  await writeStoryboard(page, '橘猫', { title: '橘猫', shots: [{ prompt: '街头' }] })
  await page.evaluate(() => window.videoStudioPage.flush())
  await page.getByTestId('video-generate-all').click()
  await page.getByTestId('video-confirm').getByRole('button', { name: '开始生成' }).click()
  await page.waitForFunction(() => window.videoStudioPage.pendingClips().length === 1)
  // 请求发出去的那一刻，带着请求号的那一份已经落下了：这时候断电，重开还能拿它去接回。
  const [pending] = await page.evaluate(() => window.videoStudioPage.pendingClips())
  const stored = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('fixture:video-studio-projects:xm-account:7')).projects).map((content) => JSON.parse(content).project.shots.map((shot) => shot.requestId)))
  assert.deepEqual(stored, [[pending.requestId]])
  assert.deepEqual(errors, [])
  await page.close()
})

// 创作工坊时间轴的「导出成片」借这里同一套编解码：画布内核的合成流程加上桌面接上的那个入口，
// 在真浏览器里剪两段、带字幕和配乐合成一遍，再解开成片量颜色、字幕和声音。
async function openTimelineExport() {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/*', async (route) => { if (new URL(route.request().url()).hostname !== '127.0.0.1') return route.abort(); await route.continue() })
  await openFixturePage(page, `${base}/e2e/canvas-timeline-export-fixture.html`,
    (timeout) => page.waitForFunction(() => Boolean(window.timelineExportHarness && window.videoStudioHarness), null, { timeout }), { label: 'canvas timeline export fixture' })
  return { page, errors }
}

function timelineExportScript() {
  return async (overrides) => {
    const studio = window.videoStudioHarness
    const red = 'R'.repeat(43)
    const blue = 'B'.repeat(43)
    const music = 'M'.repeat(43)
    const assets = [
      { kind: 'video', assetId: red, mimeType: 'video/mp4', data: await studio.makeClip({ width: 320, height: 240, frameRate: 24, seconds: 2, color: '#ff0000', tone: { frequency: 440, channels: 2 } }) },
      { kind: 'video', assetId: blue, mimeType: 'video/mp4', data: await studio.makeClip({ width: 240, height: 320, frameRate: 30, seconds: 1.5, color: '#0000ff' }) },
      { kind: 'audio', assetId: music, mimeType: 'audio/wav', data: await studio.makeSong(3) },
    ]
    const sequence = {
      id: 'cut', name: '剪辑', aspectRatio: '16:9', fps: 24,
      clips: [
        { id: 'one', label: '红色镜头', assetId: red, mediaKind: 'video', startSeconds: 0, durationSeconds: 1, trimInSeconds: 0.5, trimOutSeconds: 1.5, sourceDurationSeconds: 2, gain: 1 },
        { id: 'two', label: '蓝色镜头', assetId: blue, mediaKind: 'video', startSeconds: 1, durationSeconds: 1, trimInSeconds: 0, trimOutSeconds: 1, sourceDurationSeconds: 1.5 },
      ],
      subtitles: [{ id: 'cap', text: overrides.caption ?? '星芒字幕', startSeconds: 0.25, durationSeconds: 0.5, position: 'bottom', size: 'md' }],
      audioClips: overrides.withoutMusic ? [] : [{ id: 'music', label: '配乐', track: 'a2-music', assetId: music, startSeconds: 1, durationSeconds: 1, gain: 0.8 }],
    }
    const result = await window.timelineExportHarness.runExport({ sequence, assets, ...overrides.request })
    if (!result.ok) return { ...result, inspected: null }
    const inspected = await studio.inspect(result.data, {
      colors: [{ time: 0.5, x: 427, y: 120 }, { time: 1.5, x: 427, y: 120 }],
      bright: [{ time: 0.5, top: 380, bottom: 470 }, { time: 1.5, top: 380, bottom: 470 }],
      loudness: [{ from: 0.2, to: 0.8 }, { from: 1.2, to: 1.8 }],
    })
    return { ...result, data: result.data.byteLength, inspected }
  }
}

test('the workshop timeline exports trimmed shots, a caption and music as one MP4', async () => {
  const { page, errors } = await openTimelineExport()
  const summary = await page.evaluate(timelineExportScript(), {})
  assert.deepEqual(errors, [])
  assert.equal(summary.ok, true, summary.message)
  assert.equal(summary.assetId, 'E'.repeat(43))
  assert.deepEqual(summary.aborted, [])
  assert.ok(['avc', 'vp9', 'av1'].includes(summary.encoding.video), summary.encoding.video)
  assert.ok(['aac', 'opus'].includes(summary.encoding.audio), summary.encoding.audio)
  const { inspected } = summary
  assert.equal(inspected.width, 854)
  assert.equal(inspected.height, 480)
  near(inspected.videoDuration, 2, 0.1, 'video duration')
  near(inspected.packetCount, 48, 1, 'frame count')
  assert.ok(['aac', 'opus'].includes(inspected.audioCodec), inspected.audioCodec)
  closeColor(inspected.colors[0], [255, 0, 0], 'the trimmed red shot')
  closeColor(inspected.colors[1], [0, 0, 255], 'the blue shot')
  assert.ok(inspected.bright[0] > 50, `the caption is burnt into the red shot: ${inspected.bright[0]}`)
  assert.equal(inspected.bright[1], 0, 'the caption ends with its cue')
  assert.ok(inspected.loudness[0] > 0.05, `the red shot keeps its own sound: ${inspected.loudness[0]}`)
  assert.ok(inspected.loudness[1] > 0.05, `the music plays under the silent blue shot: ${inspected.loudness[1]}`)
  for (const stage of ['准备合成', '准备写入', '确认保存']) assert.ok(summary.stages.includes(stage), `${stage} in ${summary.stages.join(', ')}`)
  await page.close()
})

test('the workshop export shows the host message and releases the session when saving stops midway', async () => {
  const { page, errors } = await openTimelineExport()
  const summary = await page.evaluate(timelineExportScript(), { withoutMusic: true, request: { failWriteAt: { call: 1, message: '当前账号或画布项目已切换，请重新导出' } } })
  assert.deepEqual(errors, [])
  assert.equal(summary.ok, false)
  assert.equal(summary.message, '当前账号或画布项目已切换，请重新导出')
  assert.deepEqual(summary.aborted, ['fixture-session'])
  await page.close()
})

test('the workshop export refuses a caption it cannot show in full before saving anything', async () => {
  const { page, errors } = await openTimelineExport()
  const summary = await page.evaluate(timelineExportScript(), { withoutMusic: true, caption: '星'.repeat(400) })
  assert.deepEqual(errors, [])
  assert.equal(summary.ok, false)
  assert.equal(summary.message, '字幕过长，无法完整显示，请拆分字幕或缩小字号')
  assert.ok(!summary.stages.includes('准备写入'), summary.stages.join(', '))
  await page.close()
})
