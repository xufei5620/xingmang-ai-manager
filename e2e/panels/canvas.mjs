import assert from 'node:assert/strict'

const boardScreen = '应用2_无限画布'
const sections = ['应用2_生成图片', '应用2_生成视频', '应用2_修改图片1_圈选', '应用2_修改图片4_调整角度', '应用2_修改图片5_更换背景', '应用2_修改图片6_扩展画面', '应用2_商品套图', '应用2_高清放大', '应用2_全部画布', '应用2_我的素材', '应用2_提示词库', '应用2_画布模板']

export default function register({ check, open, visit }) {
  const openBoard = (scenario = boardScreen) => open(scenario, '.canvas-board')
  /** 界面稿没有画的几种，见 preview/pages/canvas.tsx 的 extraScreen。 */
  async function openExtra(page, name, ready = '.canvas-board') {
    await openBoard()
    await visit(page, `${page.url()}&canvas=${name}`, ready)
  }
  const node = (page, id) => page.locator(`[data-node="${id}"]`)
  const nodeCount = (page) => page.locator('[data-node]').count()
  const lineCount = (page) => page.locator('[data-edge]').count()
  const selectedIds = (page) => page.locator('[data-node].selected').evaluateAll((nodes) => nodes.map((item) => item.getAttribute('data-node')))
  const placeOf = (page, id) => node(page, id).evaluate((item) => ({ x: item.offsetLeft, y: item.offsetTop, width: item.offsetWidth, height: item.offsetHeight }))
  const worldOf = (page) => page.locator('.canvas-world').evaluate((world) => { const { a, e, f } = new DOMMatrix(world.style.transform); return { scale: a, x: e, y: f } })
  async function middle(locator) {
    const box = await locator.boundingBox()
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  }
  async function drag(page, from, to, release = true) {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 6 })
    if (release) await page.mouse.up()
  }

  // 类名先去掉、滑动还在走：正在走的过渡不会因为去掉类名就停，只看类名会量到半路的位置。
  const boardAtRest = (page) => page.waitForFunction(() => {
    const world = document.querySelector('.canvas-world')
    return world.className === 'canvas-world' && world.getAnimations().length === 0
  })
  async function zoomBoard(page, direction) {
    const before = (await worldOf(page)).scale
    await page.getByRole('button', { name: direction, exact: true }).click()
    await page.waitForFunction((scale) => new DOMMatrix(document.querySelector('.canvas-world').style.transform).a !== scale, before)
    await boardAtRest(page)
  }

  async function addText(page, text) {
    await page.getByRole('toolbar', { name: '画布工具' }).getByRole('button', { name: '文字' }).click()
    const editor = page.locator('textarea.canvas-node-text')
    await editor.fill(text)
    await editor.press('Escape')
    await editor.waitFor({ state: 'detached' })
    return node(page, (await selectedIds(page))[0])
  }

  check('canvas video actions stay above the prompt when the tools wrap', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await open('应用2_生成视频', '.canvas-video-actions')
    // 窄窗口再带上参考帧。底栏的内容会变高，不应盖住最后一条的按钮。
    const prompt = page.locator('.canvas-floating-prompt')
    await prompt.evaluate((bar) => {
      bar.style.maxWidth = '420px'
      const frames = document.createElement('div')
      frames.className = 'canvas-references'
      frames.style.height = '60px'
      bar.firstElementChild.prepend(frames)
    })
    await page.locator('.canvas-scroll .xm-scroll-view').evaluate((view) => { view.scrollTop = view.scrollHeight })
    const actions = await page.locator('.canvas-video-actions').last().boundingBox()
    assert.ok(actions.y + actions.height <= (await prompt.boundingBox()).y)
  })

  check('a failed play request does not start by itself when the drive comes back', async (page) => {
    await open('应用2_生成视频', '.canvas-video-actions')
    const play = page.getByRole('button', { name: '播放视频' })
    await play.click()
    // 预览里的查找不会返回地址。稍后补齐封面并刷新画面，不再点播放。
    await page.evaluate(async () => {
      const { sampleVideoTurns } = await import('/xingmang/panels/fixtures/canvas.ts')
      sampleVideoTurns[0].videoUrl = '/restored-clip.webm'
    })
    await page.getByRole('textbox', { name: '描述你想生成的视频' }).fill('片段')
    assert.equal(await play.count(), 1)
    assert.equal(await page.locator('.canvas-video video').count(), 0)
  })

  check('a focused video in the asset viewer keeps arrow keys for seeking and Escape still closes it', async (page) => {
    await open('应用2_我的素材', '.canvas-assets')
    const title = await page.evaluate(async () => {
      const { sampleAssets } = await import('/xingmang/panels/fixtures/canvas.ts')
      const clip = sampleAssets.find(({ kind }) => kind === 'video')
      clip.mediaUrl = '/viewer-clip.webm'
      return clip.title
    })
    const film = '**/viewer-clip.webm'
    const { promise, resolve } = Promise.withResolvers()
    await page.route(film, async (route) => {
      await promise
      await route.fulfill({ contentType: 'video/webm', body: '' })
    })
    try {
      await page.getByRole('button', { name: `查看素材，${title}` }).click()
      const viewer = page.getByRole('dialog', { name: '查看素材' })
      await viewer.getByRole('button', { name: '播放', exact: true }).click()
      const player = viewer.locator('video')
      assert.ok(await player.evaluate((video) => video === document.activeElement))
      for (const key of ['ArrowRight', 'ArrowLeft']) {
        await page.keyboard.press(key)
        assert.equal(await viewer.locator('.canvas-viewer-bar b').textContent(), title)
      }
      resolve()
      await viewer.getByRole('button', { name: '重试播放' }).waitFor()
      await page.keyboard.press('Escape')
      await viewer.waitFor({ state: 'detached' })
    } finally {
      resolve()
      await page.unroute(film)
    }
  })

  check('the canvas player owns its drag and arrow keys and can retry a broken clip', async (page) => {
    const [client] = await Promise.all([page.waitForRequest(/\/deps\/react-dom_client\.js(?:\?|$)/), open('应用2_全部画布', '.xm-app-layout')])
    await page.evaluate(async (clientUrl) => {
      const { default: ReactDom } = await import(clientUrl)
      const { canvasPage } = await import('/xingmang/panels/host/pages/CanvasPage.tsx')
      const ok = (data) => ({ ok: true, data })
      const subscribe = () => () => undefined
      const canvas = {
        subscribe,
        getOverview: async () => ok({ folderReady: true, maximumNodes: 500, features: { image: true, video: true } }),
        getGenerationOptions: async () => ok({ image: [], video: [] }),
        listProjects: async () => ok([]),
        listTurns: async ({ place }) => ok(place === 'video' ? [{
          turnId: 'turn', place, prompt: '跑鞋', modelName: '示例', video: { seconds: 5 }, referenceAssetIds: [],
          outputs: [{ outputId: 'out', status: 'done', assetId: 'clip' }],
        }] : []),
        getAssetImage: async ({ assetId }) => ok({ assetId, width: 320, height: 180, dataUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=', video: { mediaUrl: '/test-player.webm', durationSeconds: 5 } }),
        createProject: async () => ok({ projectId: 'board', name: '视频', revision: 1, document: { nodes: [], edges: [] } }),
        saveProject: async () => ok({ projectId: 'board', revision: 2 }),
      }
      const place = document.createElement('div')
      place.style.display = 'contents'
      document.querySelector('.xm-app-layout').replaceWith(place)
      ReactDom.createRoot(place).render(canvasPage.render({
        domains: { canvas, storage: { subscribe } }, signedIn: true, platform: 'windows',
        accountScope: {}, openFeatures: new Set(), showToast() {},
      }))
    }, client.url())
    const { promise, resolve } = Promise.withResolvers()
    const film = '**/test-player.webm'
    // 先让播放控件接到拖动和按键，再让读取失败。第二次请求也在本机结束。
    let reads = 0
    await page.route(film, async (route) => {
      reads++
      await promise
      await route.fulfill({ contentType: 'video/webm', body: '' })
    })
    try {
      await page.locator('.xm-column').getByText('生成视频', { exact: true }).click()
      await page.getByRole('button', { name: '添加到画布' }).click()
      const tile = page.locator('[data-node].video')
      await tile.locator('.canvas-play').click()
      const player = tile.locator('video')
      await player.waitFor()
      const id = await tile.getAttribute('data-node')
      const before = await placeOf(page, id)
      const focused = await player.evaluate((video) => document.activeElement === video)
      assert.equal(await player.getAttribute('data-board-control'), 'true')
      await page.keyboard.down('Space')
      const panning = await page.locator('.canvas-board.hand').count()
      await page.keyboard.up('Space')
      assert.equal(panning, 0)
      const from = await middle(player)
      await drag(page, from, { x: from.x + 42, y: from.y })
      await player.press('ArrowRight')
      await boardAtRest(page)
      assert.deepEqual(await placeOf(page, id), before)
      assert.ok(focused)
      resolve()
      await tile.getByText('视频打不开，可能已经移走了').waitFor()
      await tile.getByRole('button', { name: '重试播放' }).click()
      await tile.getByText('视频打不开，可能已经移走了').waitFor()
      assert.equal(reads, 2)
    } finally {
      resolve()
      await page.unroute(film)
    }
  })

  check('canvas nodes can be dragged, undone and redone, and Escape cancels a drag halfway', async (page) => {
    await openBoard()
    const start = await placeOf(page, 'product')
    const from = await middle(node(page, 'product'))
    await drag(page, from, { x: from.x + 60, y: from.y + 40 })
    assert.deepEqual(await placeOf(page, 'product'), { ...start, x: start.x + 60, y: start.y + 40 })
    await page.keyboard.press('Control+z')
    assert.deepEqual(await placeOf(page, 'product'), start)
    await page.keyboard.press('Control+Shift+z')
    assert.equal((await placeOf(page, 'product')).x, start.x + 60)
    await page.keyboard.press('Control+z')

    await drag(page, from, { x: from.x + 90, y: from.y }, false)
    assert.equal((await placeOf(page, 'product')).x, start.x + 90)
    await page.keyboard.press('Escape')
    await page.mouse.up()
    assert.deepEqual(await placeOf(page, 'product'), start)
    assert.equal(await page.getByRole('button', { name: '撤销' }).getAttribute('aria-disabled'), 'true')
  })

  check('canvas history keeps the chosen view when offscreen nodes return', async (page) => {
    await openExtra(page, 'crowded')
    await page.locator('.canvas-board').focus()
    await page.keyboard.press('Control+=')
    await page.keyboard.press('Control+=')
    const view = await worldOf(page)
    assert.ok(view.scale > .25)
    const positions = () => page.locator('[data-node]').evaluateAll((items) => items.map(({ style, dataset }) => [dataset.node, style.left, style.top]))
    const before = await positions()
    await page.keyboard.press('Control+a')
    await page.keyboard.press('Delete')
    assert.equal(await nodeCount(page), 0)
    await page.locator('.canvas-board').getByRole('button', { name: '撤销', exact: true }).click()
    assert.deepEqual(await positions(), before)
    assert.deepEqual(await worldOf(page), view)
    await page.keyboard.press('Control+Shift+z')
    assert.equal(await nodeCount(page), 0)
    await page.keyboard.press('Control+z')
    assert.deepEqual(await positions(), before)
    assert.deepEqual(await worldOf(page), view)
    assert.equal(await page.locator('.xm-toast').count(), 0)
    await page.keyboard.press('Control+Shift+z')
    assert.equal(await nodeCount(page), 0)
    await page.keyboard.press('Control+z')
    // 撤销已经收走原来的提示。另删一次，用新提示检查单独恢复也保持视角。
    await page.keyboard.press('Control+a')
    await page.keyboard.press('Delete')
    assert.equal(await nodeCount(page), 0)
    await page.locator('.xm-toast').getByRole('button', { name: '撤销' }).click()
    assert.deepEqual(await positions(), before)
    assert.deepEqual(await worldOf(page), view)
    await page.locator('.canvas-board').focus()
    await page.keyboard.press('Control+z')
    assert.equal(await nodeCount(page), 0)
    await page.keyboard.press('Control+y')
    assert.deepEqual(await positions(), before)
    assert.deepEqual(await worldOf(page), view)
  })

  check('a text box opens for typing when the mouse slips a pixel during a double click, at any zoom', async (page) => {
    await openBoard()
    const slip = async (id, distance) => {
      const at = await middle(node(page, id))
      await page.mouse.click(at.x, at.y)
      await page.mouse.down({ clickCount: 2 })
      await page.mouse.move(at.x + distance, at.y)
      await page.mouse.up({ clickCount: 2 })
    }
    const typing = node(page, 'text').locator('textarea')
    for (const zoom of [undefined, '放大', '缩小', '缩小']) {
      if (zoom) await zoomBoard(page, zoom)
      const place = await placeOf(page, 'text')
      await slip('text', 2)
      await typing.waitFor()
      assert.deepEqual(await placeOf(page, 'text'), place)
      await page.keyboard.press('Escape')
      await typing.waitFor({ state: 'detached' })
    }
    assert.equal(await page.getByRole('button', { name: '撤销' }).getAttribute('aria-disabled'), 'true')
  })

  check('a drag counts from where the mouse went down, and goes on outside the window', async (page) => {
    await openBoard()
    const start = await placeOf(page, 'product')
    const from = await middle(node(page, 'product'))
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    for (const distance of [1, 2]) {
      await page.mouse.move(from.x + distance, from.y)
      assert.equal((await placeOf(page, 'product')).x, start.x)
    }
    await page.mouse.move(from.x + 3, from.y)
    assert.equal((await placeOf(page, 'product')).x, start.x + 3)
    await page.mouse.up()
    assert.equal((await placeOf(page, 'product')).x, start.x + 3)
    await page.keyboard.press('Control+z')

    // 拖起来以后出了窗口再松手，也算到松手的地方。
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x + 200, from.y)
    const outside = await page.evaluate(() => innerHeight + 40)
    await page.mouse.move(from.x + 200, outside)
    await page.mouse.up()
    assert.equal((await placeOf(page, 'product')).x, start.x + 200)
  })

  check('letting go outside the canvas before a drag has really started leaves the node where it was', async (page) => {
    await openBoard()
    const first = await placeOf(page, 'product')
    const from = await middle(node(page, 'product'))
    const board = await page.locator('.canvas-board').boundingBox()
    // 先把这一格拖到画板左边上，露出一半。
    const edge = { x: board.x + 1, y: from.y }
    await drag(page, from, edge)
    const start = await placeOf(page, 'product')
    // 挪两个像素就出去了，或者一下甩出去：画板都没收到，松手也没收到。
    for (const distance of [2, 150]) {
      await page.mouse.move(edge.x, edge.y)
      await page.mouse.down()
      await page.mouse.move(edge.x - distance, edge.y)
      await page.mouse.up()
      await page.mouse.move(edge.x + 320, edge.y + 40)
      assert.deepEqual(await placeOf(page, 'product'), start)
    }
    // 也没有多出一步撤销。
    await page.keyboard.press('Control+z')
    assert.deepEqual(await placeOf(page, 'product'), first)
  })

  check('canvas lines connect, refuse to go in circles, and can be deleted', async (page) => {
    await openBoard()
    const before = await lineCount(page)
    await drag(page, await middle(page.locator('[data-port="text"]')), await middle(node(page, 'banner')))
    assert.equal(await lineCount(page), before + 1)
    await drag(page, await middle(page.locator('[data-port="banner"]')), await middle(node(page, 'product')))
    assert.equal(await lineCount(page), before + 1)
    const point = await page.locator('[data-edge="product-poster"] .hit').evaluate((path) => {
      const at = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM())
      return { x: at.x, y: at.y }
    })
    await page.mouse.click(point.x, point.y)
    await page.keyboard.press('Delete')
    assert.equal(await page.locator('[data-edge="product-poster"]').count(), 0)
  })

  for (const [direction, label] of [['缩小', 'out'], ['放大', 'in']]) {
    check(`canvas text ports snap just outside a second text box when zoomed ${label}`, async (page) => {
      await openBoard('应用2_新建画布')
      await zoomBoard(page, direction)
      const first = await addText(page, '第一格')
      const start = await middle(first)
      await drag(page, start, { x: start.x - 310, y: start.y })
      const second = await addText(page, '第二格')
      const box = await second.boundingBox()
      const end = { x: box.x + box.width / 2, y: box.y - 8 }
      await drag(page, await middle(first.locator('[data-port]')), end, false)
      try {
        await page.locator('.canvas-node.selected.receiving').waitFor()
      } finally {
        await page.mouse.up()
      }
      assert.equal(await lineCount(page), 1)
      await drag(page, await middle(second.locator('[data-port]')), await middle(first))
      assert.equal(await lineCount(page), 1)
      assert.match(await page.locator('.xm-toast').innerText(), /绕圈/)
      await page.keyboard.press('Control+z')
      assert.equal(await lineCount(page), 0)
    })

    check(`canvas adds text in visible free space after a drag when zoomed ${label}`, async (page) => {
      await openBoard('应用2_新建画布')
      await zoomBoard(page, direction)
      const first = await addText(page, '保留这段文字')
      const start = await middle(first)
      await drag(page, start, { x: start.x - 30, y: start.y + 10 })
      const before = await first.boundingBox()
      const second = await addText(page, '新文字')
      const after = await second.boundingBox()
      const board = await page.locator('.canvas-board').boundingBox()
      assert.deepEqual(await first.boundingBox(), before)
      assert.ok(after.x >= before.x + before.width || after.x + after.width <= before.x ||
        after.y >= before.y + before.height || after.y + after.height <= before.y)
      assert.ok(after.x >= board.x && after.y >= board.y && after.x + after.width <= board.x + board.width && after.y + after.height <= board.y + board.height)
      assert.equal(await first.locator('.canvas-node-text').textContent(), '保留这段文字')
    })
  }

  check('canvas connects across a narrow gap without snapping through the source', async (page) => {
    await openBoard('应用2_新建画布')
    await zoomBoard(page, '缩小')
    const target = await addText(page, '目标')
    const source = await addText(page, '起点')
    const start = await middle(source.locator('[data-port]'))
    const box = await target.boundingBox()
    const end = { x: box.x - 11, y: box.y + box.height / 2 }
    assert.ok(end.x > start.x && end.x - start.x < 11)
    await drag(page, start, end)
    assert.equal(await lineCount(page), 1)
    await page.keyboard.press('Control+z')
    await drag(page, start, { x: start.x - 3, y: end.y })
    assert.equal(await lineCount(page), 0)
    assert.match(await page.locator('.xm-toast').innerText(), /不能连接自己/)
  })

  for (const [width, count] of [[1024, 3], [1100, 5]]) {
    check(`canvas keeps earlier rows visible when adding ${count} pictures at ${width}x700`, async (page) => {
      await page.setViewportSize({ width, height: 700 })
      await openBoard('应用2_新建画布')
      const add = page.getByRole('toolbar', { name: '画布工具' }).getByRole('button', { name: '图片' })
      for (let index = 0; index < count; index += 1) {
        await add.click()
        await boardAtRest(page)
      }
      const board = await page.locator('.canvas-board').boundingBox()
      const prompt = await page.locator('.canvas-board-prompt').boundingBox()
      const pictures = page.locator('.canvas-node.image')
      assert.equal(await pictures.count(), count)
      for (const picture of await pictures.all()) {
        const box = await picture.boundingBox()
        assert.ok(box.y >= board.y && box.y + box.height <= prompt.y, `picture at ${box.y}–${box.y + box.height}, visible area ${board.y}–${prompt.y}`)
      }
    })
  }

  check('canvas keeps the port easy to grab at minimum zoom', async (page) => {
    await openBoard('应用2_新建画布')
    const smaller = page.getByRole('button', { name: '缩小', exact: true })
    for (let step = 0; step < 8 && await smaller.isEnabled(); step += 1) await zoomBoard(page, '缩小')
    assert.equal(await smaller.isEnabled(), false)
    const first = await addText(page, '甲')
    const second = await addText(page, '乙')
    const start = await middle(first.locator('[data-port]'))
    await drag(page, { x: start.x + 6, y: start.y }, await middle(second))
    assert.equal(await lineCount(page), 1)
  })

  for (const zoomed of [false, true]) {
    check(`canvas keeps both text boxes clear of the prompt in a small window ${zoomed ? 'after zooming in' : 'at default zoom'}`, async (page) => {
      await page.setViewportSize({ width: 960, height: 560 })
      await openBoard('应用2_新建画布')
      if (zoomed) {
        await zoomBoard(page, '放大')
        await zoomBoard(page, '放大')
      }
      const first = await addText(page, '原来的文字')
      const second = await addText(page, '新格子')
      await boardAtRest(page)
      const prompt = await page.locator('.canvas-board-prompt').boundingBox()
      for (const item of [first, second]) {
        const box = await item.boundingBox()
        assert.ok(box.y + box.height <= prompt.y)
        assert.ok(await item.locator('.canvas-node-text').evaluate((body) => {
          const bounds = body.getBoundingClientRect()
          return body.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2))
        }))
      }
    })
  }

  check('canvas lines reach the outer half of a visible port at minimum zoom', async (page) => {
    await openExtra(page, 'crowded')
    assert.equal((await worldOf(page)).scale, .25)
    const before = await lineCount(page)
    const from = await middle(page.locator('[data-port="node-262"]'))
    const to = await middle(page.locator('[data-port="node-237"]'))
    await drag(page, from, { x: to.x + 1, y: to.y }, false)
    const receiving = await page.locator('.canvas-node.receiving').evaluateAll((items) => items.map((item) => item.dataset.node))
    await page.mouse.up()
    assert.deepEqual(receiving, ['node-237'])
    assert.equal(await lineCount(page), before + 1)
    await page.keyboard.press('Control+z')
    assert.equal(await lineCount(page), before)
  })

  check('canvas lines reach a visible strip of a node partly covered by the source', async (page) => {
    await openExtra(page, 'crowded')
    const source = node(page, 'node-262')
    const target = await middle(node(page, 'node-237'))
    await drag(page, await middle(source), { x: target.x + 18, y: target.y })
    const drop = { x: (await source.boundingBox()).x - 1.5, y: target.y }
    assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-node]')?.dataset.node, drop), 'node-237')
    const before = await lineCount(page)
    await drag(page, await middle(source.locator('[data-port]')), drop)
    assert.equal(await lineCount(page), before + 1)
  })

  check('canvas zoom keeps the point under the mouse, space pans, and an unsaved view does not run away while dragging', async (page) => {
    await openBoard()
    const mouse = await middle(node(page, 'product'))
    const before = await worldOf(page)
    await page.mouse.move(mouse.x, mouse.y)
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, -200)
    await page.keyboard.up('Control')
    await page.waitForFunction((scale) => new DOMMatrix(document.querySelector('.canvas-world').style.transform).a > scale, before.scale)
    const after = await middle(node(page, 'product'))
    assert.ok(Math.abs(after.x - mouse.x) < 1 && Math.abs(after.y - mouse.y) < 1)

    const panned = await worldOf(page)
    await page.keyboard.down(' ')
    await drag(page, mouse, { x: mouse.x + 50, y: mouse.y + 30 })
    await page.keyboard.up(' ')
    const moved = await worldOf(page)
    assert.deepEqual([Math.round(moved.x - panned.x), Math.round(moved.y - panned.y), moved.scale], [50, 30, panned.scale])
    assert.deepEqual(await selectedIds(page), ['poster'])

    await open('应用2_全部画布', '.canvas-board-card')
    await page.locator('.canvas-board-card').nth(1).click()
    const banner = node(page, 'banner')
    await banner.waitFor()
    const start = await middle(banner)
    await drag(page, start, { x: start.x + 120, y: start.y })
    assert.ok(Math.abs((await middle(banner)).x - start.x - 120) < 1.5)
  })

  check('canvas marquee, groups and resizing work together', async (page) => {
    await openBoard()
    await page.keyboard.press('Escape')
    const board = await page.locator('.canvas-board').boundingBox()
    await drag(page, { x: board.x + 160, y: board.y + 60 }, { x: board.x + 330, y: board.y + 380 })
    assert.deepEqual((await selectedIds(page)).sort(), ['product', 'reference'])
    await page.keyboard.press('Control+g')
    const group = page.locator('.canvas-node.group')
    assert.equal(await group.count(), 1)
    const start = await placeOf(page, 'product')
    const box = await group.boundingBox()
    await drag(page, { x: box.x + 8, y: box.y + box.height - 6 }, { x: box.x + 8, y: box.y + box.height + 44 })
    assert.equal((await placeOf(page, 'product')).y, start.y + 50)

    await node(page, 'poster').click()
    const poster = await placeOf(page, 'poster')
    const corner = await middle(page.locator('[data-resize="poster"]'))
    await drag(page, corner, { x: corner.x + 60, y: corner.y + 85 })
    const larger = await placeOf(page, 'poster')
    assert.ok(larger.width > poster.width)
    assert.ok(Math.abs((larger.height - 25) / larger.width - (poster.height - 25) / poster.width) < .01)
  })

  check('a canvas group comes apart from its menu or the keyboard and leaves everything inside in place', async (page) => {
    await openBoard()
    await page.keyboard.press('Escape')
    const board = await page.locator('.canvas-board').boundingBox()
    await drag(page, { x: board.x + 160, y: board.y + 60 }, { x: board.x + 330, y: board.y + 380 })
    const group = page.locator('.canvas-node.group')
    const start = await placeOf(page, 'product')
    const count = await nodeCount(page)
    const corner = async () => {
      const box = await group.boundingBox()
      return { x: box.x + 8, y: box.y + box.height - 6 }
    }
    for (const takeApart of [
      async () => {
        const at = await corner()
        await page.mouse.click(at.x, at.y, { button: 'right' })
        await page.getByRole('menu').getByRole('menuitem', { name: '拆开分组' }).click()
      },
      async () => {
        const at = await corner()
        await page.mouse.click(at.x, at.y)
        await page.keyboard.press('Control+Shift+g')
      },
    ]) {
      await page.keyboard.press('Control+g')
      assert.equal(await group.count(), 1)
      await takeApart()
      assert.equal(await group.count(), 0)
      assert.equal(await nodeCount(page), count)
      assert.deepEqual(await placeOf(page, 'product'), start)
      assert.deepEqual((await selectedIds(page)).sort(), ['product', 'reference'])
    }
    await page.keyboard.press('Control+z')
    assert.equal(await group.count(), 1)
    await page.keyboard.press('Control+Shift+z')
    await node(page, 'product').click({ button: 'right' })
    assert.equal(await page.getByRole('menuitem', { name: '拆开分组' }).count(), 0)
  })

  check('clicking one of several selected canvas nodes keeps only that one', async (page) => {
    await openBoard()
    await node(page, 'product').click()
    await page.keyboard.press('Control+a')
    assert.equal((await selectedIds(page)).length, 6)
    await node(page, 'product').click()
    assert.deepEqual(await selectedIds(page), ['product'])
    await node(page, 'text').click({ modifiers: ['Shift'] })
    assert.deepEqual((await selectedIds(page)).sort(), ['product', 'text'])
  })

  check('canvas right-click menu acts on the node, never on the board behind the menu', async (page) => {
    await openBoard()
    const count = await nodeCount(page)
    const place = await placeOf(page, 'text')
    await node(page, 'text').click({ button: 'right' })
    await page.keyboard.press('ArrowDown')
    assert.deepEqual(await placeOf(page, 'text'), place)
    await page.getByRole('menu').getByRole('menuitem', { name: '创建副本' }).click()
    assert.equal(await nodeCount(page), count + 1)
    // 副本盖住了原来那格的大半，从左上角点。
    await node(page, 'text').click({ button: 'right', position: { x: 8, y: 8 } })
    await page.getByRole('menu').getByRole('menuitem', { name: '删除' }).click()
    assert.equal(await node(page, 'text').count(), 0)
    await page.keyboard.press('Control+z')
    assert.equal(await node(page, 'text').count(), 1)
  })

  check('choosing a size in the canvas prompt does not drop the selected picture', async (page) => {
    await openBoard()
    await page.locator('.canvas-board-prompt .canvas-chip').first().click()
    await page.getByRole('menu').getByRole('radio', { name: '2 张' }).click()
    assert.deepEqual(await selectedIds(page), ['poster'])
  })

  check('words already linked on the canvas are enough to generate, an empty box alone is not', async (page) => {
    await openBoard()
    const count = await nodeCount(page)
    const words = page.locator('.canvas-board-prompt textarea')
    const generate = page.locator('.canvas-board-prompt').getByRole('button', { name: '生成', exact: true })
    // 画布刚打开的头一秒「生成」不收点击，等它收了再看。
    await generate.click({ trial: true })
    await words.fill('')
    assert.equal(await generate.isEnabled(), true)
    // 没选中东西时没有连着的文字，空着照旧点不了。
    await page.keyboard.press('Escape')
    await page.locator('.canvas-tools').getByRole('button', { name: '图片' }).click()
    assert.equal(await generate.isDisabled(), true)
    await words.fill('傍晚')
    assert.equal(await generate.isEnabled(), true)
    await words.fill('')
    await node(page, 'text').click()
    assert.equal(await generate.isEnabled(), true)
    await words.press('Control+Enter')
    assert.ok(await nodeCount(page) > count + 1)
  })

  // 复制、剪切、粘贴等的是系统发来的事件，Mac 上只有 Command 会发，按 Control 什么都不会来。
  check('canvas copy, cut, paste and text editing work from the keyboard', async (page) => {
    await openBoard()
    const count = await nodeCount(page)
    await node(page, 'product').click()
    await page.keyboard.press('ControlOrMeta+c')
    await page.keyboard.press('ControlOrMeta+v')
    assert.equal(await nodeCount(page), count + 1)
    await page.keyboard.press('ControlOrMeta+x')
    assert.equal(await nodeCount(page), count)
    await page.keyboard.press('ControlOrMeta+v')
    assert.equal(await nodeCount(page), count + 1)

    await node(page, 'text').dblclick()
    await page.keyboard.type('新的文字')
    await page.keyboard.press('Escape')
    assert.equal(await node(page, 'text').locator('.canvas-node-text').textContent(), '新的文字')
    await page.keyboard.press('Control+z')
    assert.equal(await node(page, 'text').locator('.canvas-node-text').textContent(), '橙香，夏日，简洁，预留文字区域')
  })

  check('canvas pictures copied or cut on one board can be pasted on another one, in view', async (page) => {
    await openBoard()
    async function switchTo(name) {
      await page.locator('.canvas-recent', { hasText: name }).click()
      // 客户点完左栏就按粘贴，不会再点一下画板。
      await page.getByRole('region', { name: `画布，${name}` }).waitFor()
    }
    const pictures = (locator) => locator.locator('img').count()
    await node(page, 'product').click()
    await page.keyboard.press('ControlOrMeta+c')
    await switchTo('护肤套装')
    const count = await nodeCount(page)
    await page.keyboard.press('ControlOrMeta+v')
    assert.equal(await nodeCount(page), count + 1)
    const pasted = page.locator('[data-node].selected')
    assert.equal(await pasted.count(), 1)
    assert.equal(await pictures(pasted), 1)
    const first = await middle(pasted)
    const area = await page.locator('.canvas-board').boundingBox()
    assert.ok(first.x > area.x && first.x < area.x + area.width && first.y > area.y && first.y < area.y + area.height)
    // 再贴一次往旁边挪一点，不压在刚贴的那张上。
    await page.keyboard.press('ControlOrMeta+v')
    assert.ok((await middle(pasted)).x > first.x)

    await page.keyboard.press('ControlOrMeta+x')
    assert.equal(await nodeCount(page), count + 1)
    await switchTo('跑鞋上新')
    await page.keyboard.press('ControlOrMeta+v')
    assert.equal(await nodeCount(page), count + 1)
    assert.equal(await pictures(page.locator('[data-node].selected')), 1)
  })

  check('canvas copies keep their shape between boards when only standard clipboard formats survive', async (page) => {
    await openBoard()
    await node(page, 'product').click({ modifiers: ['Shift'] })
    const standard = await page.locator('.canvas-board').evaluate((board) => {
      const clipboardData = new DataTransfer()
      board.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }))
      return { text: clipboardData.getData('text/plain'), html: clipboardData.getData('text/html') }
    })
    assert.equal(standard.text, '商品照\n海报')
    await page.locator('.canvas-recent', { hasText: '护肤套装' }).click()
    const paste = (data) => page.locator('.canvas-board').evaluate((board, { text, html }) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', text)
      if (html) clipboardData.setData('text/html', html)
      board.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
    }, data)
    const before = await lineCount(page)
    await paste({ ...standard, text: standard.text.replace('\n', '\r\n') })
    assert.equal(await page.locator('.canvas-node.image.selected').count(), 2)
    assert.equal(await lineCount(page), before + 1)
    // 另一个地方复制的文字即使完全一样，也只贴文字。
    await paste({ text: standard.text })
    assert.equal(await page.locator('.canvas-node.selected .canvas-node-text').textContent(), standard.text)
    await paste({ ...standard, text: '改过的字' })
    assert.equal(await page.locator('.canvas-node.selected .canvas-node-text').textContent(), '改过的字')
  })

  check('canvas can be used without a mouse and Tab stops once for all nodes', async (page) => {
    await openBoard()
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('[data-node][tabindex="0"]').count(), 1)
    await node(page, 'product').focus()
    await page.keyboard.press('ArrowRight')
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-node')), 'poster')
    await page.keyboard.press('Enter')
    assert.deepEqual(await selectedIds(page), ['poster'])
    const start = await placeOf(page, 'poster')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('Shift+ArrowRight')
    assert.equal((await placeOf(page, 'poster')).x, start.x + 26)
    await page.keyboard.press('Control+z')
    assert.equal((await placeOf(page, 'poster')).x, start.x + 4)

    const order = []
    await page.locator('.canvas-board-name').focus()
    for (let step = 0; step < 40; step += 1) {
      order.push(await page.evaluate(() => {
        const current = document.activeElement
        const area = current.closest('.canvas-board-header, .canvas-tools, .canvas-node-tools, .canvas-board-prompt, .canvas-zoom, [data-node]')?.className.split(' ')[0]
        return { area, item: current.getAttribute('aria-label') || current.textContent.trim().slice(0, 12) || current.tagName }
      }))
      await page.keyboard.press('Tab')
    }
    const areas = [...new Set(order.map(({ area }) => area))].filter(Boolean).slice(0, 6)
    // 少一块时，光看停过哪几块说不清焦点去了哪。
    if (areas.length < 6) console.log(`焦点依次停在：${order.map(({ area, item }) => `${area ?? '画布外'} ${item}`).join('，')}`)
    assert.deepEqual(areas, ['canvas-board-header', 'canvas-tools', 'canvas-node', 'canvas-node-tools', 'canvas-board-prompt', 'canvas-zoom'])
  })

  check('asset deletion asks about the current item, keeps it on cancel or Escape, and offers undo', async (page) => {
    await open('应用2_我的素材', '.canvas-assets')
    const tiles = page.locator('.canvas-assets > button')
    const before = await tiles.count()
    await tiles.first().click()
    const name = page.locator('.canvas-viewer-bar b')
    const first = await name.textContent()
    const remove = page.getByRole('button', { name: '删除', exact: true })
    const dialog = page.getByRole('dialog', { name: '删除素材' })
    const cancel = dialog.getByRole('button', { name: '取消' })
    for (const key of ['ArrowLeft', 'ArrowRight']) {
      await remove.click()
      assert.equal(await tiles.count(), before)
      assert.equal(await dialog.count(), 1)
      assert.ok((await dialog.innerText()).includes(first))
      assert.match(await dialog.innerText(), /提示.*消失前.*撤销/)
      assert.equal(await cancel.evaluate((button) => button === document.activeElement), true)
      await page.keyboard.press(key)
      assert.equal(await name.textContent(), first)
      if (key === 'ArrowLeft') await cancel.click()
      else await page.keyboard.press('Escape')
      assert.equal(await dialog.count(), 0)
      assert.equal(await tiles.count(), before)
      assert.equal(await name.textContent(), first)
      assert.equal(await remove.evaluate((button) => button === document.activeElement), true)
    }
    await remove.click()
    await dialog.getByRole('button', { name: '确认删除' }).click()
    assert.equal(await tiles.count(), before - 1)
    assert.notEqual(await name.textContent(), first)
    assert.equal(await remove.evaluate((button) => button === document.activeElement), true)
    await page.locator('.xm-toast', { hasText: '已删除' }).getByRole('button', { name: '撤销' }).click()
    assert.equal(await tiles.count(), before)
    assert.equal(await tiles.first().getAttribute('aria-label'), `查看素材，${first}`)
  })

  check('double-clicking delete on an asset never takes the next one with it', async (page) => {
    await open('应用2_我的素材', '.canvas-assets')
    const tiles = page.locator('.canvas-assets > button')
    const before = await tiles.count()
    await tiles.first().click()
    const name = page.locator('.canvas-viewer-bar b')
    const first = await name.textContent()
    const remove = page.getByRole('button', { name: '删除', exact: true })
    const { x, y } = await middle(remove)
    const confirm = page.getByRole('dialog', { name: '删除素材' }).getByRole('button', { name: '确认删除' })
    await remove.dblclick()
    assert.equal(await tiles.count(), before)
    assert.equal(await confirm.count(), 1)
    await confirm.click()
    for (const gap of [20, 120, 300, 300]) {
      await page.mouse.click(x, y)
      await page.waitForTimeout(gap)
    }
    assert.equal(await tiles.count(), before - 1)
    assert.notEqual(await name.textContent(), first)
    assert.equal(await confirm.count(), 0)
    assert.equal(await remove.getAttribute('aria-disabled'), 'true')
    // 真的还要删下一张，等它变亮就行。
    await remove.click()
    assert.equal(await tiles.count(), before - 1)
    await confirm.click()
    assert.equal(await tiles.count(), before - 2)
  })

  for (const shortcut of ['Control+z', 'Meta+z']) {
    check(`canvas dismisses the deletion notice when ${shortcut} restores the node`, async (page) => {
      await openBoard()
      if (shortcut === 'Meta+z') await visit(page, `${page.url()}&platform=macos`, '.canvas-board')
      const product = node(page, 'product')
      const lines = await lineCount(page)
      const before = await placeOf(page, 'product')
      await product.click()
      await page.keyboard.press('ArrowRight')
      await page.keyboard.press('Delete')
      const notice = page.locator('.xm-toast', { hasText: '已删除' })
      await notice.getByRole('button', { name: '撤销' }).waitFor()
      assert.equal(await product.count(), 0)

      await page.keyboard.press(shortcut)
      assert.deepEqual(await placeOf(page, 'product'), { ...before, x: before.x + 4 })
      assert.equal(await lineCount(page), lines)
      assert.equal(await notice.count(), 0)
      await page.keyboard.press(shortcut)
      assert.deepEqual(await placeOf(page, 'product'), before)
    })
  }

  check('canvas keeps the deletion notice until the deleted nodes are back', async (page) => {
    await openBoard()
    const product = node(page, 'product')
    const text = node(page, 'text')
    await product.click()
    await page.keyboard.press('Delete')
    const notice = page.locator('.xm-toast', { hasText: '已删除' })
    await notice.waitFor()
    await text.click()
    const before = await placeOf(page, 'text')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('Control+z')
    assert.deepEqual(await placeOf(page, 'text'), before)
    assert.equal(await product.count(), 0)
    assert.equal(await notice.count(), 1)

    await page.locator('.canvas-board-header').getByRole('button', { name: '撤销' }).click()
    assert.equal(await product.count(), 1)
    assert.equal(await notice.count(), 0)
  })

  check('undoing a multi-node deletion shows the next canvas notice without waiting for a timeout', async (page) => {
    await openBoard()
    const count = await nodeCount(page)
    const lines = await lineCount(page)
    await node(page, 'product').click()
    await page.keyboard.press('Control+a')
    await page.keyboard.press('Delete')
    assert.equal(await nodeCount(page), 0)
    await page.locator('.canvas-board-name').click()
    await page.getByRole('menuitem', { name: '保存为模板' }).click()
    const toast = page.locator('.xm-toast')
    await toast.getByRole('button', { name: '撤销' }).hover()
    assert.match(await toast.innerText(), /已删除/)
    await page.keyboard.press('Control+z')
    assert.equal(await nodeCount(page), count)
    assert.equal(await lineCount(page), lines)
    assert.equal(await toast.innerText(), '已保存为模板')
  })

  check('deleting a canvas node offers undo that keeps later edits', async (page) => {
    await openBoard()
    const count = await nodeCount(page)
    const lines = await lineCount(page)
    await node(page, 'product').click()
    await page.keyboard.press('Delete')
    await page.locator('.xm-toast', { hasText: '已删除' }).waitFor()
    await node(page, 'text').click()
    const place = await placeOf(page, 'text')
    await page.keyboard.press('ArrowRight')
    await page.locator('.xm-toast').getByRole('button', { name: '撤销' }).click()
    assert.equal(await nodeCount(page), count)
    assert.equal(await lineCount(page), lines)
    assert.equal((await placeOf(page, 'text')).x, place.x + 4)

    await page.locator('.canvas-board-name').click()
    await page.getByRole('menuitem', { name: '删除' }).click()
    await page.locator('.xm-toast', { hasText: '画布已删除' }).getByRole('button', { name: '撤销' }).click()
    assert.equal(await page.locator('.canvas-board-card', { hasText: '香水新品' }).count(), 1)
  })

  check('every paid canvas button counts a double click once', async (page) => {
    await openBoard()
    const count = await nodeCount(page)
    const generate = page.locator('.canvas-board-prompt').getByRole('button', { name: '生成' })
    assert.match(await generate.getAttribute('title'), /按用量扣费/)
    await generate.dblclick()
    assert.equal(await nodeCount(page), count + 4)

    for (const [scenario, button] of [['应用2_修改图片1_圈选', '生成'], ['应用2_修改图片4_调整角度', '生成'], ['应用2_生成图片_失败', '重试'], ['应用2_生成图片', '重新生成']]) {
      await open(scenario, '.canvas-section')
      await page.getByRole('button', { name: button, exact: true }).first().dblclick()
      await page.locator('.xm-toast', { hasText: '已提交 1 次' }).waitFor()
    }
    await open('应用2_生成视频', '.canvas-section')
    const prompt = page.getByRole('textbox', { name: '描述你想生成的视频' })
    await prompt.fill('慢慢旋转')
    await prompt.press('Enter')
    await prompt.press('Enter')
    await page.locator('.xm-toast', { hasText: '已提交 1 次' }).waitFor()
  })

  check('canvas explains why paid buttons are off and what an unclear result means', async (page) => {
    await openExtra(page, 'offline')
    assert.equal(await page.locator('.canvas-block', { hasText: '网络已断开' }).count(), 1)
    assert.equal(await page.locator('.canvas-board-prompt').getByRole('button', { name: '生成' }).isDisabled(), true)
    await openExtra(page, 'noBalance', '.canvas-edit')
    assert.equal(await page.locator('.canvas-block').getByRole('button', { name: '充值' }).count(), 1)
    assert.equal(await page.locator('.canvas-edit').getByRole('button', { name: '生成', exact: true }).isDisabled(), true)
    await openExtra(page, 'imageUnconfirmed', '.canvas-turns')
    assert.equal(await page.locator('.canvas-output', { hasText: '可能已扣费' }).getByRole('button', { name: '查询结果' }).count(), 1)
    await openExtra(page, 'editUnconfirmed', '.canvas-edit')
    assert.equal(await page.locator('.canvas-edit-result').count(), 2)
    await page.setViewportSize({ width: 960, height: 560 })
    await openExtra(page, 'editUnconfirmed', '.canvas-edit-result')
    const result = await page.locator('.canvas-edit-result').first().boundingBox()
    assert.ok(result.y + result.height <= 560)
    await openExtra(page, 'nodeStates')
    assert.match(await node(page, 'failed').innerText(), /未扣费/)
    assert.match(await node(page, 'unconfirmed').innerText(), /可能已扣费/)
    await openExtra(page, 'notSaved')
    assert.equal(await page.getByRole('button', { name: '未能保存，点此重试' }).count(), 1)
  })

  check('a selection or a crop frame never moves on to another picture, and cropping can be taken back', async (page) => {
    await open('应用2_修改图片1_圈选', '.canvas-edit')
    const drawn = page.locator('.canvas-mask')
    assert.match(await drawn.getAttribute('aria-label'), /已画/)
    await page.locator('.canvas-versions button').nth(1).click()
    assert.doesNotMatch(await drawn.getAttribute('aria-label'), /已画/)
    await page.locator('.canvas-versions button').nth(0).click()
    assert.doesNotMatch(await drawn.getAttribute('aria-label'), /已画/)

    await open('应用2_修改图片2_裁剪', '.canvas-crop')
    const size = await page.locator('.canvas-crop > span').textContent()
    await page.getByRole('button', { name: '裁剪', exact: true }).click()
    await page.locator('.canvas-cropped', { hasText: size }).waitFor()
    assert.equal(await page.locator('.canvas-crop').count(), 0)
    await page.locator('.xm-toast', { hasText: '已裁剪' }).getByRole('button', { name: '撤销' }).click()
    await page.locator('.canvas-crop').waitFor()
    assert.equal(await page.locator('.canvas-cropped').count(), 0)
  })

  check('the enlarge page compares only after the picture is really enlarged', async (page) => {
    await open('应用2_高清放大', '.canvas-upscale')
    assert.equal(await page.getByRole('slider', { name: '拖动对比' }).count(), 0)
    await page.getByRole('radio', { name: '2 倍' }).click()
    assert.match(await page.locator('.canvas-upscale-options').innerText(), /1400 × 934/)
    await openExtra(page, 'upscaled', '.canvas-upscale')
    await page.getByRole('radio', { name: '2 倍' }).click()
    assert.match(await page.locator('.canvas-compare .after-label').innerText(), /2800 × 1868/)
  })

  check('canvas asks before paying again when the last result is still unclear, and imports old canvases once', async (page) => {
    await openExtra(page, 'unresolved', '.canvas-unresolved')
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '先不生成')
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('.canvas-unresolved').count(), 0)
    assert.equal(await page.locator('.xm-toast').count(), 0)
    await openExtra(page, 'unresolved', '.canvas-unresolved')
    // 刚出来的头一秒点了不算，免得连点「重试」的第二下又花一次钱。
    await page.waitForTimeout(1500)
    await page.getByRole('dialog').getByRole('button', { name: '重新生成' }).click()
    await page.locator('.xm-toast', { hasText: '已提交 1 次' }).waitFor()
    await openExtra(page, 'classic', '.canvas-classic')
    await page.getByRole('button', { name: '导入春季海报' }).dblclick()
    await page.locator('.xm-toast', { hasText: '已提交 1 次' }).waitFor()
  })

  check('stopping a turn that has just finished never starts and pays for another one', async (page) => {
    await openExtra(page, 'finishesOnStop', '.canvas-turns')
    const header = page.locator('.canvas-turn-header').last()
    // 第二下在新按钮刚画出来的那一刻就点，跟机器快慢无关。
    await header.evaluate(async (row) => {
      const find = (text) => [...row.querySelectorAll('button')].find((button) => button.textContent.trim() === text)
      find('停止').click()
      for (let frame = 0; frame < 120 && !find('重新生成'); frame += 1) await new Promise((resolve) => { requestAnimationFrame(resolve) })
      find('重新生成').click()
    })
    await page.waitForTimeout(200)
    assert.equal(await page.locator('.xm-toast').count(), 0)
    // 停手看过了再点就算，只发一次。
    await page.waitForTimeout(1500)
    await header.getByRole('button', { name: '重新生成' }).click()
    await page.locator('.xm-toast', { hasText: '已提交 1 次' }).waitFor()

    // 没有顶替谁的，一打开就能点。
    await open('应用2_生成图片', '.canvas-section')
    await page.getByRole('button', { name: '重新生成', exact: true }).first().click()
    await page.locator('.xm-toast', { hasText: '已提交 1 次' }).waitFor()
  })

  check('stopping a queued edit never pays for a retry that takes its place', async (page) => {
    await openExtra(page, 'editQueued', '.canvas-edit-result')
    // 第二下在「重试」刚画出来的那一刻就点，跟机器快慢无关。
    const covered = await page.locator('.canvas-edit-side').evaluate(async (side) => {
      const find = (text) => [...side.querySelectorAll('button')].find((button) => button.textContent.trim() === text)
      const box = find('停止').getBoundingClientRect()
      find('停止').click()
      for (let frame = 0; frame < 120 && !find('重试'); frame += 1) await new Promise((resolve) => { requestAnimationFrame(resolve) })
      const under = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      find('重试').click()
      return under?.closest('button')?.textContent.trim()
    })
    assert.equal(covered, '重试')
    await page.waitForTimeout(200)
    assert.equal(await page.locator('.xm-toast').count(), 0)
    // 停手看过了再点就算，只发一次。
    await page.waitForTimeout(1500)
    await page.locator('.canvas-edit-result').getByRole('button', { name: '重试' }).dblclick()
    await page.locator('.xm-toast', { hasText: '已提交 1 次' }).waitFor()

    // 没有顶替谁的，一打开就能点。
    await openExtra(page, 'editFailed', '.canvas-edit-result')
    await page.locator('.canvas-edit-result').getByRole('button', { name: '重试' }).click()
    await page.locator('.xm-toast', { hasText: '已提交 1 次' }).waitFor()
  })

  check('canvas assets load page by page while scrolling, not all at once', async (page) => {
    await openExtra(page, 'pagedAssets', '.canvas-assets')
    const shown = () => page.locator('.canvas-assets > button').count()
    await page.waitForFunction(() => {
      const mark = document.querySelector('.canvas-more-below')
      return mark.getBoundingClientRect().top > mark.closest('.xm-scroll-view').getBoundingClientRect().bottom + 600
    })
    await page.waitForTimeout(200)
    const first = await shown()
    assert.ok(first < 80)
    for (let step = 0; step < 30 && await shown() < 80; step += 1) {
      // 数完到滚之间最后一页可能正好出来，那条记号就没了，不能等它。
      await page.evaluate(() => document.querySelector('.canvas-more-below')?.scrollIntoView())
      await page.waitForTimeout(50)
    }
    assert.equal(await shown(), 80)
    assert.equal(await page.locator('.canvas-more-below').count(), 0)
  })

  check('canvas has no way into video when video is switched off', async (page) => {
    for (const [name, ready] of [['noVideo', '.canvas-board'], ['noVideoAssets', '.canvas-filters'], ['noVideoAssistant', '.canvas-assistant']]) {
      await openExtra(page, name, ready)
      const words = await page.locator('main').innerText()
      // 示例画布里本来就有一格“短视频”，那是内容，不是入口。
      assert.doesNotMatch(words.replaceAll(/短视频\n/g, ''), /视频/, name)
    }
  })

  check('double-clicking a prompt puts one text on the board and never pays', async (page) => {
    await open('应用2_创作助手1_打开', '.canvas-assistant')
    const before = await nodeCount(page)
    const assistant = page.locator('.canvas-assistant')
    await assistant.getByRole('button', { name: '添加到画布，水中场景' }).dblclick()
    assert.equal(await nodeCount(page), before + 1)
    assert.equal(await page.locator('[data-node].selected .canvas-node-text').innerText(), '透明水面，水花飞溅，蓝绿色调')
    assert.equal(await page.evaluate(() => String(window.getSelection())), '', 'the second click selects no words')
    // 另一条马上接着点也要收，两格不叠在一起。
    await assistant.getByRole('button', { name: '添加到画布，奶油蛋糕' }).click()
    assert.equal(await nodeCount(page), before + 2)
    const boxes = await page.locator('[data-node]').evaluateAll((nodes) => nodes.slice(-2).map((item) => [item.offsetTop, item.offsetTop + item.offsetHeight]))
    assert.ok(boxes[1][0] >= boxes[0][1] || boxes[0][0] >= boxes[1][1], JSON.stringify(boxes))
    await page.waitForTimeout(1300)
    assert.equal(await nodeCount(page), before + 2, 'nothing was generated')
    // 要出图，另外点描述框里的「生成」；描述框不压在助手下面。
    const generate = page.locator('.canvas-board-prompt').getByRole('button', { name: '生成', exact: true })
    const [button, panel] = [await generate.boundingBox(), await assistant.boundingBox()]
    assert.ok(button.x + button.width <= panel.x)
    await generate.click()
    await page.waitForFunction((count) => document.querySelectorAll('[data-node]').length > count, before + 2)
  })

  check('prompts can be searched and kept, and one taken out stays in place until the list changes', async (page) => {
    await open('应用2_创作助手1_打开', '.canvas-assistant')
    const assistant = page.locator('.canvas-assistant')
    const rows = assistant.locator('.canvas-assistant-prompt')
    // 搜索框的定宽规则在竖排的面板里会变成高度，把列表挤到底下去。
    assert.ok((await assistant.locator('.canvas-assistant-search').boundingBox()).height < 50)
    const category = (name) => assistant.getByRole('radio', { name, exact: true }).click()
    await assistant.getByRole('textbox', { name: '搜索提示词' }).fill('背景 食物')
    assert.equal(await rows.count(), 1)
    await rows.getByRole('button', { name: '收藏', exact: true }).click()
    await assistant.getByRole('textbox', { name: '搜索提示词' }).fill('')
    await rows.first().getByRole('button', { name: '收藏', exact: true }).click()
    await category('我的收藏')
    assert.equal(await rows.count(), 2)
    // 双击第一条的爱心：只动它自己，第二条还收藏着。
    await rows.first().locator('.favorite').click()
    assert.equal(await rows.count(), 2)
    assert.equal(await rows.nth(1).locator('.favorite').getAttribute('aria-pressed'), 'true')
    await category('全部')
    await category('我的收藏')
    assert.equal(await rows.count(), 1)
    await assistant.getByRole('textbox', { name: '搜索提示词' }).fill('没有这个词')
    assert.match(await assistant.getByRole('status').innerText(), /没有找到/)
  })

  check('a text on the board can be kept as an own prompt', async (page) => {
    await open('应用2_创作助手1_打开', '.canvas-assistant')
    const assistant = page.locator('.canvas-assistant')
    assert.equal(await assistant.getByRole('button', { name: '收藏选中的文字' }).count(), 0)
    await node(page, 'text').click()
    await assistant.getByRole('button', { name: '收藏选中的文字' }).click()
    await assistant.getByRole('radio', { name: '我的收藏', exact: true }).click()
    assert.match(await assistant.locator('.canvas-assistant-prompt').innerText(), /橙香/)
  })

  check('a board opened by a double click does not take the second click as generate', async (page) => {
    await open('应用2_提示词库', '.canvas-prompts')
    await page.getByRole('button', { name: '添加到画布，圆台展示' }).click()
    const generate = page.locator('.canvas-board-prompt').getByRole('button', { name: '生成', exact: true })
    assert.equal(await generate.getAttribute('aria-disabled'), 'true')
    const before = await nodeCount(page)
    await generate.click({ force: true })
    assert.equal(await nodeCount(page), before)
    await page.waitForFunction(() => document.querySelector('.canvas-board-prompt .canvas-prompt-tools > .xm-button').getAttribute('aria-disabled') !== 'true')
    await generate.click()
    await page.waitForFunction((count) => document.querySelectorAll('[data-node]').length > count, before)
  })

  // 一种窗口一条：合在一条里最长，慢机器上能占掉一整份十分钟里的两分钟。
  for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }]) {
    check(`canvas pages fit ${viewport.width}x${viewport.height} without sideways scrolling or lost buttons`, async (page) => {
      await page.setViewportSize(viewport)
      for (const scenario of [...sections, boardScreen, '应用2_创作助手1_打开']) {
        await open(scenario, '.canvas-section, .canvas-board')
        const lost = await page.evaluate(() => {
          const reachable = (element) => {
            for (let parent = element.parentElement; parent; parent = parent.parentElement) if (parent.matches('.xm-scroll-view, .canvas-versions, .canvas-world')) return true
            return false
          }
          const buttons = [...document.querySelectorAll('main button, main input, main textarea')].filter((element) => element.getClientRects().length > 0 && !reachable(element))
          return {
            wide: document.documentElement.scrollWidth > innerWidth,
            scrolled: [...document.querySelectorAll('.canvas-section, .canvas-edit, .canvas-board, main')].filter((element) => element.scrollTop || element.scrollLeft).length,
            sideways: [...document.querySelectorAll('.xm-scroll-view')].filter((view) => view.scrollWidth > view.clientWidth + 1).length,
            // 花钱、保存这类主要按钮不用滚就要看得见。
            primary: [...document.querySelectorAll('.canvas-section .xm-button.primary, .canvas-board .xm-button.primary')].filter((element) => { const box = element.getBoundingClientRect(); return box.right > innerWidth || box.bottom > innerHeight }).map((element) => element.textContent),
            outside: buttons.filter((element) => { const box = element.getBoundingClientRect(); return box.left < 0 || box.top < 0 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1 }).map((element) => element.getAttribute('aria-label') ?? element.textContent),
          }
        })
        assert.deepEqual(lost, { wide: false, scrolled: 0, sideways: 0, primary: [], outside: [] }, `${scenario} ${viewport.width}x${viewport.height}`)
      }
    })
  }

  check('five hundred canvas nodes still follow the mouse', async (page) => {
    await openExtra(page, 'crowded')
    assert.equal(await nodeCount(page), 500)
    await page.evaluate(() => {
      window.__frames = []
      let last = performance.now()
      const tick = (now) => {
        window.__frames.push(now - last)
        last = now
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    const from = await middle(node(page, 'node-262'))
    const start = await placeOf(page, 'node-262')
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    for (let step = 1; step <= 40; step += 1) await page.mouse.move(from.x + step * 2, from.y)
    await page.mouse.up()
    assert.ok((await placeOf(page, 'node-262')).x > start.x)
    await page.keyboard.down('Control')
    for (let step = 0; step < 30; step += 1) await page.mouse.wheel(0, -14)
    await page.keyboard.up('Control')
    const frames = (await page.evaluate(() => window.__frames)).sort((first, second) => first - second)
    // 只防“整块卡住”：测试机忙的时候偶尔慢一两帧不算。
    assert.ok(frames[Math.floor(frames.length / 2)] < 50, `middle frame ${frames[Math.floor(frames.length / 2)]} ms`)
  })
}
