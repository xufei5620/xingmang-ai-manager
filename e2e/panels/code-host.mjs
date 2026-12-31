import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'

export default function register({ check, open }) {
  const cell = (page, id) => page.locator(`[data-window-id="${id}"]`)
  const cells = (page) => page.locator('.code-area > .code-window[data-window-id]').evaluateAll((elements) => elements.map((element) => element.dataset.windowId).sort())

  /** 从左侧栏点进智能编程。fresh：第一次打开软件，什么都没有。 */
  async function enter(page, { fresh = true, query = '' } = {}) {
    if (fresh) {
      await open('应用1_编程工具', '.code-app')
      await page.evaluate(() => sessionStorage.clear())
    }
    await openFixturePage(page, new URL(`/xingmang/panels/preview/code-host.html${query}`, page.url()).href,
      (timeout) => page.getByRole('button', { name: '智能编程' }).first().waitFor({ timeout }), { label: 'coding page host' })
    await page.getByRole('button', { name: '智能编程' }).first().click()
    await page.locator('.code-app').waitFor()
  }

  async function say(page, id, text) {
    await cell(page, id).locator('textarea').fill(text)
    await cell(page, id).locator('textarea').press('Enter')
    await page.waitForFunction(([conversationId, expected]) => window.codeHost.sent.some((entry) => entry.conversationId === conversationId && entry.text === expected), [id, text])
  }

  async function startTwoCells(page) {
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await say(page, 'chat-1', '检查首页')
    await page.locator('.code-bar').getByRole('button', { name: '新建窗口' }).click()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()
    await say(page, 'chat-2', '检查菜单')
  }

  async function hideCell(page, id) {
    await cell(page, id).hover()
    await cell(page, id).getByRole('button', { name: /关闭窗口/ }).click()
    await cell(page, id).waitFor({ state: 'detached' })
  }

  check('coding: closing a busy cell keeps its own stop action until the answer ends', async (page) => {
    await startTwoCells(page)
    await hideCell(page, 'chat-1')
    const background = page.locator('.code-background')
    assert.match(await page.locator('.code-app').innerText(), /还在后台继续/)
    await background.getByRole('button', { name: '停止', exact: true }).click()
    await background.waitFor({ state: 'detached' })
    await cell(page, 'chat-2').getByRole('button', { name: '停止', exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.getItem('code-host-preview')).projects[0].conversations
      .map(({ conversationId, state }) => [conversationId, state]).sort()), [['chat-1', 'stopped'], ['chat-2', 'running']])
    await hideCell(page, 'chat-2')
    assert.match(await background.innerText(), /检查菜单/)
    await page.evaluate(() => window.codeHost.finish('chat-2'))
    await background.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.code-record').count(), 2)
    assert.equal(await page.evaluate(() => window.codeHost.sent.length), 2)
  })

  check('coding: two hidden cells share a single row when they fit and reopen without confirming work', async (page) => {
    await startTwoCells(page)
    await page.evaluate(() => window.codeHost.ask('chat-2'))
    await cell(page, 'chat-2').getByText('待确认').waitFor()
    await page.locator('.code-app').getByRole('button', { name: '收起侧栏' }).click()
    for (const id of ['chat-1', 'chat-2']) {
      assert.equal(await cell(page, id).getByRole('button', { name: /仅收起，不停止任务/ }).count(), 1)
      await hideCell(page, id)
    }
    await page.setViewportSize({ width: 960, height: 560 })
    const reminders = page.locator('.code-background')
    const row = await reminders.boundingBox()
    const area = await page.locator('.code-area').boundingBox()
    const gap = area.y - (row.y + row.height)
    assert.ok(gap >= 0 && gap < row.height, `space after one row: ${gap}`)
    assert.equal(await reminders.getByRole('button', { name: '停止', exact: true }).count(), 2)
    await reminders.getByRole('button', { name: '检查菜单', exact: true }).click()
    await cell(page, 'chat-2').getByText('待确认').waitFor()
    assert.deepEqual(await page.evaluate(() => window.codeHost.answers), [])
    assert.deepEqual(await cells(page), ['chat-2'])
    assert.match(await reminders.innerText(), /检查首页/)
    await page.locator('.code-bar').getByRole('button', { name: '1 条运行中，1 条待确认', exact: true }).click()
    await page.locator('.code-running').waitFor()
    assert.equal(await page.evaluate(() => window.codeHost.sent.length), 2)
  })

  check('coding: the collapsed column and the sidebar report live work separately even after leaving', async (page) => {
    await startTwoCells(page)
    await page.evaluate(() => window.codeHost.ask('chat-1'))
    await cell(page, 'chat-1').getByText('待确认').waitFor()
    await page.locator('.code-app').getByRole('button', { name: '收起侧栏' }).click()
    const entry = page.locator('.xm-sidebar').getByRole('button', { name: /^智能编程/ })
    const both = '1 条运行中，1 条待确认'
    assert.ok((await page.locator('.code-bar').innerText()).includes(both))
    assert.equal(await entry.getAttribute('data-tip'), '智能编程，' + both)
    await page.getByRole('button', { name: '星芒 AI，返回首页' }).click()
    await page.locator('.code-app').waitFor({ state: 'detached' })
    assert.ok((await entry.innerText()).includes(both))
    await page.evaluate(() => window.codeHost.finish('chat-2'))
    await page.locator('.xm-sidebar').getByRole('button', { name: '智能编程，1 条待确认', exact: true }).waitFor()
    await page.evaluate(() => window.codeHost.finish('chat-1'))
    await page.locator('.xm-sidebar').getByRole('button', { name: '智能编程', exact: true }).waitFor()
  })

  check('coding: pick a folder, open several AIs side by side, talk to each, and find it all again after a restart', async (page) => {
    await enter(page)
    // 还没有项目：点一个工具先选文件夹，选好就开第一格。
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await cell(page, 'chat-1').waitFor()
    await page.locator('.code-bar').getByRole('button', { name: '新建窗口' }).click()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()
    await cell(page, 'chat-2').waitFor()
    assert.deepEqual(await cells(page), ['chat-1', 'chat-2'])

    await say(page, 'chat-1', '把首页改成蓝色')
    await say(page, 'chat-2', '写一份说明')
    await page.locator('.code-record', { hasText: '把首页改成蓝色' }).waitFor()
    await page.evaluate(() => window.codeHost.finish('chat-1', '首页已经是蓝色'))
    await cell(page, 'chat-1').getByText('首页已经是蓝色').waitFor()
    assert.equal(await cell(page, 'chat-2').getByText('首页已经是蓝色').count(), 0)

    await page.locator('.code-bar').getByRole('button', { name: '改动' }).click()
    await page.getByRole('option', { name: /首页\.tsx/ }).waitFor()
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('code-host-preview')).projects[0].layout?.panel === 'changes')

    await enter(page, { fresh: false })
    await cell(page, 'chat-2').waitFor()
    assert.deepEqual(await cells(page), ['chat-1', 'chat-2'])
    await page.getByRole('option', { name: /首页\.tsx/ }).waitFor()
    await cell(page, 'chat-1').getByText('之前的内容暂时无法显示，可以继续对话').waitFor()
    assert.deepEqual(await page.evaluate(() => window.codeHost.restored.sort()), ['chat-1', 'chat-2'])
    await say(page, 'chat-1', '再加一个按钮')
    assert.equal(await cell(page, 'chat-1').getByText('之前的内容暂时无法显示').count(), 0)
  })

  check('coding: refresh populated changes on request, on approval and on returning to the window', async (page) => {
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await cell(page, 'chat-1').waitFor()
    await say(page, 'chat-1', '修改首页')
    await page.locator('.code-bar').getByRole('button', { name: '改动' }).click()
    const panel = page.getByRole('region', { name: '改动' })
    await panel.getByRole('option', { name: /首页\.tsx/ }).waitFor()
    await page.evaluate(() => window.codeHost.setChanges(['手动刷新.txt']))
    const reload = panel.getByRole('button', { name: '重新读取' })
    assert.equal(await reload.count(), 1)
    await reload.click()
    await panel.getByRole('option', { name: /手动刷新/ }).waitFor()
    assert.equal(await panel.getByRole('option', { name: /首页\.tsx/ }).count(), 0)
    await page.evaluate(() => {
      window.codeHost.setChanges(['确认前.txt'])
      window.codeHost.ask('chat-1')
    })
    await panel.getByRole('option', { name: /确认前/ }).waitFor()
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'))
      window.codeHost.setChanges(['外部保存.txt'])
      window.dispatchEvent(new Event('focus'))
    })
    await panel.getByRole('option', { name: /外部保存/ }).waitFor()
    await page.evaluate(() => {
      window.codeHost.setChanges([])
      window.codeHost.finish('chat-1')
    })
    await panel.getByText('暂无改动').waitFor()
    assert.equal(await panel.getByRole('option').count(), 0)
  })

  check('conversation: a second quick click never sends the words still being written, nor stops what was just sent', async (page) => {
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await cell(page, 'chat-1').waitFor()
    const input = cell(page, 'chat-1').locator('textarea')
    const send = cell(page, 'chat-1').getByRole('button', { name: '发送', exact: true })
    const stop = cell(page, 'chat-1').getByRole('button', { name: '停止', exact: true })
    const sent = () => page.evaluate(() => window.codeHost.sent.map(({ text }) => text))
    // 没点中、点中了没发、发了没记上，断言里看着都是空的。按到了哪儿、那一刻按钮什么样一起写进报错。
    await page.evaluate(() => {
      window.presses = []
      for (const type of ['mousedown', 'mouseup', 'click']) {
        window.addEventListener(type, ({ target, clientX, clientY }) => {
          const button = document.querySelector('[data-window-id="chat-1"] .composer-send')
          const { left, top, right, bottom } = button.getBoundingClientRect()
          window.presses.push({
            type, at: [clientX, clientY], hit: target.closest('button')?.getAttribute('aria-label') ?? target.className,
            button: [left, top, right, bottom].map(Math.round), disabled: button.disabled,
            text: document.querySelector('[data-window-id="chat-1"] textarea').value,
          })
        }, true)
      }
    })
    const pressed = () => page.evaluate(() => JSON.stringify({ sent: window.codeHost.sent, presses: window.presses }))
    // 从头到尾鼠标不动：两个按钮就在同一个位置。
    async function clickTwice(button, gap) {
      // 新开的那一格有一小段展开动画，按钮跟着挪十几个像素。等它停下再量，不照半路上的位置点。
      // 动画半路被页面撤掉时 finished 会报 AbortError。撤掉也是停了，再看一遍没有别的在动就量。
      await button.evaluate(async (element) => {
        const moving = () => document.getAnimations()
          .filter(({ effect, playState }) => playState === 'running' && effect?.target?.contains(element))
        for (let list = moving(); list.length > 0; list = moving()) {
          await Promise.all(list.map(({ finished }) => finished.catch(() => undefined)))
        }
      })
      const box = await button.boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.mouse.up()
      await page.waitForTimeout(gap)
      await page.mouse.down()
      await page.mouse.up()
      await page.waitForTimeout(300)
    }

    await input.fill('第一句')
    await clickTwice(send, 250)
    if ((await sent()).length !== 1) assert.fail(`点了两下「发送」，应该正好发出一句：${await pressed()}`)
    assert.deepEqual(await sent(), ['第一句'])
    assert.equal(await stop.count(), 1, '刚发出去的被自己停掉了')

    await input.fill('写到一半的下一句')
    await page.waitForTimeout(600)
    // 「发送」刚换上来那一刻的样子在页面里记：Mac 机器慢时，点完再问已经过了那一小会儿。
    const shownAs = cell(page, 'chat-1').evaluate((root) => new Promise((resolve) => {
      const look = () => {
        const button = root.querySelector('button[aria-label="发送"]')
        if (button) resolve(button.getAttribute('aria-disabled'))
        else requestAnimationFrame(look)
      }
      look()
    }))
    await clickTwice(stop, 250)
    assert.deepEqual(await sent(), ['第一句'])
    assert.equal(await input.inputValue(), '写到一半的下一句')
    assert.equal(await shownAs, 'true')

    // 停手以后点一下就发，回车一直都能发。
    await page.waitForTimeout(1500)
    assert.equal(await send.getAttribute('aria-disabled'), null)
    await send.click()
    await page.waitForFunction(() => window.codeHost.sent.length === 2)
    await page.waitForTimeout(600)
    await stop.click()
    await input.fill('按回车发')
    await send.waitFor()
    await input.press('Enter')
    await page.waitForFunction(() => window.codeHost.sent.length === 3)
  })

  check('coding: a second click never takes up a conversation that has just come under the mouse', async (page) => {
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await cell(page, 'chat-1').waitFor()
    await say(page, 'chat-1', '安装依赖')
    await page.locator('.code-bar').getByRole('button', { name: '新建窗口' }).click()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()
    await cell(page, 'chat-2').waitFor()
    await say(page, 'chat-2', '写一份说明')
    await page.locator('.code-app').getByRole('button', { name: '正在运行' }).click()
    const cards = page.locator('.code-running-card')
    // 换上来的按钮刚画出来就点，跟机器快慢无关。
    const pressNext = (action) => page.evaluate(async ([kind, id]) => {
      const card = (title) => [...document.querySelectorAll('.code-running-card')].find((element) => element.getAttribute('aria-label') === title)
      const button = (label) => [...card('写一份说明').querySelectorAll('button')].find((element) => element.textContent === label)
      const top = () => { const box = card('写一份说明').getBoundingClientRect(); return `${box.left},${box.top}` }
      const before = top()
      if (kind === 'stop') button('停止').click()
      else window.codeHost.finish(id, '装好了')
      for (let frame = 0; frame < 120 && !(kind === 'stop' ? button('重试') : top() !== before); frame += 1) await new Promise((resolve) => { requestAnimationFrame(resolve) })
      if (kind !== 'stop' && top() === before) throw new Error('the card never moved')
      button('重试').click()
    }, action)
    const nothingNew = async () => {
      await page.waitForTimeout(300)
      assert.deepEqual(await page.evaluate(() => window.codeHost.sent.map(({ text }) => text)), ['安装依赖', '写一份说明'])
      assert.equal(await cards.first().isVisible(), true)
    }
    // 「停止」就地换成了「重试」。
    await pressNext(['stop'])
    await nothingNew()
    // 前面那一张做完走了，后面这张挪到它的位置上。
    await page.waitForTimeout(1500)
    await pressNext(['finish', 'chat-1'])
    await nothingNew()
    // 停手看过了再点，照常发一次。
    await page.waitForTimeout(1500)
    await cards.getByRole('button', { name: '重试' }).click()
    await page.waitForFunction(() => window.codeHost.sent.length === 3)
    assert.equal(await page.evaluate(() => window.codeHost.sent[2].text), '写一份说明')
  })

  check('coding: an interruption before the first reply opens the conversation without sending anything after a restart', async (page) => {
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await say(page, 'chat-1', '写一份说明')
    await enter(page, { fresh: false })
    await page.locator('.code-app').getByRole('button', { name: '正在运行' }).click()
    const card = page.locator('.code-running-card')
    await card.getByText('已中断').waitFor()
    const action = card.getByRole('button')
    assert.equal(await action.innerText(), '查看对话')
    await action.click()
    await cell(page, 'chat-1').getByText('之前的内容暂时无法显示，可以继续对话').waitFor()
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent), [])
    await say(page, 'chat-1', '只列一个提纲')
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent.map(({ text }) => text)), ['只列一个提纲'])
  })

  check('coding: the running page only refuses what it shows or opens it, and takes up a stopped conversation once', async (page) => {
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await cell(page, 'chat-1').waitFor()
    await say(page, 'chat-1', '安装依赖')
    const running = page.locator('.code-app').getByRole('button', { name: '正在运行' })
    // 点两下也只发一句。
    async function takeUp(label, texts) {
      await running.click()
      await page.locator('.code-running-card').getByRole('button', { name: '停止' }).click()
      await page.locator('.code-running-card').getByRole('button', { name: label }).waitFor()
      // 列表刚变过的头一秒点了不算。
      await page.waitForTimeout(1500)
      await page.locator('.code-running-card').getByRole('button', { name: label }).dblclick()
      await cell(page, 'chat-1').waitFor()
      await page.waitForFunction((count) => window.codeHost.sent.length >= count, texts.length)
      await page.waitForTimeout(200)
      assert.deepEqual(await page.evaluate(() => window.codeHost.sent.map(({ text }) => text)), texts)
    }
    // 什么都没做就停了的，把原话再发一次。
    await takeUp('重试', ['安装依赖', '安装依赖'])

    await page.evaluate(() => window.codeHost.ask('chat-1'))
    await cell(page, 'chat-1').getByText('待确认').waitFor()
    await running.click()
    const card = page.locator('.code-approval')
    assert.match(await card.innerText(), /Codex 请求运行命令/)
    assert.doesNotMatch(await card.innerText(), /npm install/)
    assert.equal(await card.getByRole('button', { name: '允许一次' }).count(), 0)

    // 主程序那边已经换成另一条了：拒绝只能落在画出来的那一条上，换上来的那条不能跟着被拒绝。
    await page.evaluate(() => window.codeHost.ask('chat-1', 'request-2', true))
    await card.getByRole('button', { name: '拒绝' }).click()
    await page.waitForFunction(() => window.codeHost.answers.length > 0)
    assert.deepEqual(await page.evaluate(() => window.codeHost.answers), [{ requestId: 'request-1', decision: 'deny' }])
    await page.evaluate(() => window.codeHost.ask('chat-1', 'request-2'))

    await card.getByRole('button', { name: '查看' }).click()
    const allow = cell(page, 'chat-1').getByRole('button', { name: '允许一次' })
    await allow.waitFor()
    // 刚换上来的卡片头半秒点了不算。
    await page.waitForTimeout(600)
    await allow.click()
    await page.waitForFunction(() => window.codeHost.answers.length > 1)
    assert.deepEqual(await page.evaluate(() => window.codeHost.answers[1]), { requestId: 'request-2', decision: 'allow-once' })

    // 动过手的，只说接着做。
    await takeUp('继续', ['安装依赖', '安装依赖', '继续'])
  })

  check('coding: leaving during a resume cancels the pending send but a fresh click can continue the work', async (page) => {
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await say(page, 'chat-1', '安装依赖')
    const running = page.locator('.code-app').getByRole('button', { name: '正在运行' })
    const resume = page.locator('.code-running-card').getByRole('button', { name: '重试' })
    await running.click()
    await page.locator('.code-running-card').getByRole('button', { name: '停止' }).click()
    await resume.waitFor()
    // 列表刚变过的头一秒点了不算。
    await page.waitForTimeout(1500)
    const leave = async () => {
      await page.locator('.code-app').getByRole('button', { name: /返回/ }).first().click()
      await page.locator('.code-app').waitFor({ state: 'detached' })
    }
    const coding = page.getByRole('button', { name: '智能编程' }).first()
    for (const destination of ['home', 'tasks']) {
      await running.click()
      await page.evaluate(() => { window.codeHost.holdNextRead = true })
      await resume.click()
      await page.waitForFunction(() => Boolean(window.codeHost.releaseRead))
      if (destination === 'home') await leave()
      else await page.locator('.code-app').getByRole('button', { name: '任务清单' }).click()
      // 让这次读取后面的 Promise 都跑完，再检查有没有偷偷发出去。
      await page.evaluate(() => {
        window.codeHost.releaseRead()
        return new Promise((resolve) => requestAnimationFrame(resolve))
      })
      assert.equal(await page.evaluate(() => window.codeHost.sent.length), 1, destination)
      if (destination === 'home') await coding.click()
    }

    await running.click()
    await resume.click()
    await page.waitForFunction(() => window.codeHost.sent.length > 1)
    await leave()
    await coding.click()
    await running.click()
    await page.locator('.code-running-card').getByRole('button', { name: '停止' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent), ['安装依赖', '安装依赖'].map((text) => ({ conversationId: 'chat-1', text })))
  })

  check('coding: a project leaves the list from its own menu, not while something runs in it, and comes back with undo', async (page) => {
    await enter(page, { query: '?slow' })
    await page.locator('.code-app').getByText('正在读取').waitFor()
    await page.evaluate(() => window.codeHost.release())
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await cell(page, 'chat-1').waitFor()
    await say(page, 'chat-1', '把首页改成蓝色')

    const more = page.getByRole('button', { name: '小店官网，更多' })
    const leave = page.getByRole('menuitem', { name: /从列表移除/ })
    await more.focus()
    await page.keyboard.press('Enter')
    await leave.waitFor()
    assert.equal(await page.getByRole('menuitem').last().innerText().then((text) => text.replace(/\s+/g, ' ')), '从列表移除 进行中')
    assert.equal(await leave.getAttribute('aria-disabled'), 'true')
    await leave.click({ force: true })
    assert.deepEqual(await page.evaluate(() => window.codeHost.removed), [])
    await page.evaluate(() => window.codeHost.ask('chat-1'))
    await page.getByRole('menuitem', { name: '从列表移除 待处理' }).waitFor()
    await page.keyboard.press('Escape')

    await page.evaluate(() => window.codeHost.finish('chat-1'))
    await page.locator('.xm-column-folder', { hasText: '小店官网' }).hover()
    await more.click()
    await leave.click()
    await page.getByText('已从列表移除').waitFor()
    await cell(page, 'chat-1').waitFor({ state: 'detached' })
    assert.equal(await more.count(), 0)
    await page.getByRole('button', { name: '撤销' }).click()
    await cell(page, 'chat-1').waitFor()
    await cell(page, 'chat-1').getByText('做好了').waitFor()
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent.map(({ text }) => text)), ['把首页改成蓝色'])
  })

  check('coding: opening a conversation reveals it after maximizing changes and narrowing the window', async (page) => {
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await say(page, 'chat-1', '改一下首页')
    const changes = page.locator('.code-bar').getByRole('button', { name: '改动' })
    const record = page.locator('.code-record', { hasText: '改一下首页' })
    const maximize = page.locator('.code-window.side').getByRole('button', { name: '最大化' })
    await changes.click()
    await maximize.click()
    await record.click()
    await cell(page, 'chat-1').waitFor()
    assert.equal(await changes.getAttribute('aria-pressed'), 'true')
    await maximize.click()
    await page.setViewportSize({ width: 960, height: 560 })
    await record.click()
    assert.equal(await changes.getAttribute('aria-pressed'), 'false')
    await cell(page, 'chat-1').getByRole('button', { name: '停止', exact: true }).waitFor()
    // 客户自己重新打开仍然能看改动，下次从运行页查看，批准按钮要一并露出来。
    await changes.click()
    await page.getByRole('option', { name: /首页\.tsx/ }).waitFor()
    assert.deepEqual(await cells(page), [])
    await page.evaluate(() => window.codeHost.ask('chat-1'))
    await page.locator('.code-app').getByRole('button', { name: '正在运行' }).click()
    await page.locator('.code-approval').getByRole('button', { name: '查看' }).click()
    await changes.waitFor()
    assert.equal(await changes.getAttribute('aria-pressed'), 'false')
    await cell(page, 'chat-1').getByRole('button', { name: '允许一次' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.codeHost.answers), [])
  })

  check('coding: opening a conversation while the sidebar expands uses the final workspace width', async (page) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    const changes = page.locator('.code-bar').getByRole('button', { name: '改动' })
    const column = page.locator('.code-app .xm-column')
    const area = page.locator('.code-area')
    for (const [viewportWidth, width] of [[1068, 764], [1073, 769], [1074, 770]]) {
      await page.setViewportSize({ width: viewportWidth, height: 560 })
      await changes.click()
      await column.getByRole('button', { name: '收起侧栏' }).click()
      await column.evaluate((element) => Promise.all(element.getAnimations().map(({ finished }) => finished.catch(() => undefined))))
      const collapsed = await area.evaluate((element) => element.clientWidth)
      // 把真实过渡停在还能并排的一帧，避免靠机器的快慢抢在动画结束前点中。
      await page.locator('.code-expand').evaluate(async (button) => {
        button.click()
        await Promise.resolve()
        const slide = document.querySelector('.code-app .xm-column').getAnimations().find((animation) => animation.transitionProperty === 'margin-left')
        slide.pause()
        slide.currentTime = slide.effect.getTiming().duration * 0.4
      })
      const during = await area.evaluate((element) => element.clientWidth)
      assert.ok(during > 770 && during < collapsed, `workspace during expansion: ${during}`)
      await column.locator('.code-record').click()
      await column.evaluate(async (element) => {
        const slide = element.getAnimations().find((animation) => animation.transitionProperty === 'margin-left')
        slide.play()
        await slide.finished
      })
      assert.equal(await area.evaluate((element) => element.clientWidth), width)
      assert.equal(await changes.getAttribute('aria-pressed'), String(width >= 770), `workspace: ${during} -> ${width}`)
      await cell(page, 'chat-1').locator('textarea').waitFor()
    }
  })

  check('coding: a narrow workspace reveals a new window and an assigned task without a second click', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    const bar = page.locator('.code-bar')
    const changes = bar.getByRole('button', { name: '改动' })
    await changes.click()
    await page.getByRole('option', { name: /首页\.tsx/ }).waitFor()
    await bar.getByRole('button', { name: '新建窗口' }).click()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('code-host-preview')).next === 3)
    assert.equal(await changes.getAttribute('aria-pressed'), 'false')
    await cell(page, 'chat-2').locator('textarea').waitFor()
    await changes.click()
    await page.locator('.code-app').getByRole('button', { name: '任务清单' }).click()
    const input = page.getByRole('textbox', { name: '输入任务' })
    await input.fill('改页脚')
    await input.press('Enter')
    await page.getByRole('button', { name: '指派：改页脚' }).click()
    await page.getByRole('menuitem', { name: 'Codex' }).click()
    await cell(page, 'chat-3').locator('textarea').waitFor()
    assert.equal(await cell(page, 'chat-3').locator('textarea').inputValue(), '改页脚')
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent), [])
    await changes.click()
    await page.locator('.code-app').getByRole('button', { name: '任务清单' }).click()
    await page.locator('.code-task').getByRole('button', { name: '查看' }).click()
    await cell(page, 'chat-3').locator('textarea').waitFor()
    assert.equal(await changes.getAttribute('aria-pressed'), 'false')
  })

  check('coding: a narrow list removes one task, undoes after leaving and clears only completed tasks', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await cell(page, 'chat-1').waitFor()
    const app = page.locator('.code-app')
    const tasks = app.getByRole('button', { name: '任务清单' })
    await tasks.click()
    const input = app.getByRole('textbox', { name: '输入任务' })
    const checkbox = (name) => app.getByRole('checkbox', { name, exact: true })
    const undo = page.getByRole('button', { name: '撤销' })
    const long = '核对明天要发布的内容'.repeat(12)
    for (const title of ['改首页', '改页脚', long]) {
      await input.fill(title)
      await input.press('Enter')
      await checkbox(title).waitFor()
    }
    await input.fill('下一项还在写')
    assert.ok(await app.locator('.code-task').evaluateAll((rows) => rows.every((row) => {
      const button = row.querySelector('.code-task-remove').getBoundingClientRect()
      return button.width > 0 && button.right <= row.getBoundingClientRect().right && row.scrollWidth <= row.clientWidth
    })))
    await app.getByRole('button', { name: `删除任务：${long}` }).click()
    await page.getByText('已删除 1 项任务').waitFor()
    assert.equal(await checkbox(long).count(), 0)
    assert.equal(await input.inputValue(), '下一项还在写')
    await app.getByRole('button', { name: /返回/ }).first().click()
    await app.waitFor({ state: 'detached' })
    await undo.click()
    await page.getByRole('button', { name: '智能编程' }).first().click()
    await tasks.click()
    await checkbox(long).waitFor()
    for (const title of ['改首页', '改页脚']) await checkbox(title).click()
    await app.getByRole('button', { name: '清理已完成（2）' }).click()
    await page.getByText('已清理 2 项已完成任务').waitFor()
    assert.equal(await app.locator('.code-task').count(), 1)
    assert.equal(await checkbox(long).isChecked(), false)
    assert.equal(await app.getByRole('button', { name: /清理已完成/ }).count(), 0)
    await undo.click()
    await app.getByRole('button', { name: '清理已完成（2）' }).waitFor()
    assert.deepEqual(await app.locator('.code-task .text b').allTextContents(), [long, '改页脚', '改首页'])
    assert.equal(await input.inputValue(), '下一项还在写')
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent), [])
  })

  async function openTaskList(page, count) {
    await open('应用1_编程工具', '.code-app')
    await page.evaluate((count) => {
      const time = new Date().toISOString()
      const projects = ['小店官网', '订单表格'].map((name, index) => ({
        projectId: 'project-' + index, name, folderLabel: name, lastUsedAt: time, conversations: [], layout: null,
      }))
      const tasks = Array.from({ length: count }, (_, i) => ({
        taskId: 'task-' + i, title: '任务 ' + i, projectId: projects[i % 2].projectId, state: i < 2 ? 'done' : 'todo', updatedAt: time,
      }))
      sessionStorage.setItem('code-host-preview', JSON.stringify({ projects, tasks, next: 1 }))
    }, count)
    await enter(page, { fresh: false })
    const app = page.locator('.code-app')
    await app.getByRole('button', { name: '任务清单' }).click()
    const read = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('code-host-preview')).tasks)
    return {
      app, read, before: await read(),
      undo: page.getByRole('button', { name: '撤销', exact: true }),
      retry: app.getByRole('button', { name: '重试恢复', exact: true }),
      clear: app.getByRole('button', { name: '清理已完成（2）' }),
    }
  }

  check('coding: retry a task batch after undoing the removal of one of its projects', async (page) => {
    const { app, read, before, undo, retry, clear } = await openTaskList(page, 3)
    await clear.click()
    await page.getByText('已清理 2 项已完成任务').waitFor()
    await app.locator('.xm-column-folder', { hasText: '小店官网' }).hover()
    await app.getByRole('button', { name: '小店官网，更多' }).click()
    await page.getByRole('menuitem', { name: /从列表移除/ }).click()
    await page.waitForFunction(() => window.codeHost.removed.length === 1)
    await undo.click()
    await page.getByText('已从列表移除').waitFor()
    assert.deepEqual(await read(), before.slice(2))
    await undo.click()
    await app.getByRole('checkbox', { name: '任务 2' }).waitFor()
    await retry.click()
    await clear.waitFor()
    assert.equal(await retry.count(), 0)
    await enter(page, { fresh: false })
    await app.getByRole('button', { name: '任务清单' }).click()
    await clear.waitFor()
    assert.deepEqual(await read(), before)
    assert.deepEqual(await app.locator('.code-task .text b').allTextContents(), ['任务 2', '任务 0', '任务 1'])
  })

  check('coding: retry a single task from an empty list even after leaving and failing to save', async (page) => {
    const { app, read, before, undo, retry } = await openTaskList(page, 1)
    await app.getByRole('button', { name: '删除任务：任务 0' }).click()
    await page.getByText('已删除 1 项任务').waitFor()
    await app.getByRole('button', { name: /返回/ }).first().click()
    await app.waitFor({ state: 'detached' })
    await page.evaluate(() => { window.codeHost.failSaves = true })
    await undo.click()
    await page.getByRole('button', { name: '智能编程' }).first().click()
    await app.getByRole('button', { name: '任务清单' }).click()
    await retry.click()
    assert.deepEqual(await read(), [])
    await page.evaluate(() => { window.codeHost.failSaves = false })
    await retry.click()
    await app.getByRole('checkbox', { name: '任务 0', checked: true }).waitFor()
    assert.equal(await retry.count(), 0)
    assert.deepEqual(await read(), before)
  })

  check('coding: retry a task batch after making room at the limit without undoing the newer deletion', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    const { app, read, before, undo, retry, clear } = await openTaskList(page, 500)
    await clear.click()
    await page.getByText('已清理 2 项已完成任务').waitFor()
    const input = app.getByRole('textbox', { name: '输入任务' })
    await input.fill('临时任务')
    await input.press('Enter')
    const remove = app.getByRole('button', { name: '删除任务：临时任务' })
    await remove.waitFor()
    await undo.click()
    assert.equal((await read()).length, 499)
    await retry.waitFor()
    await app.getByRole('button', { name: /返回/ }).first().click()
    await app.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '智能编程' }).first().click()
    await app.getByRole('button', { name: '任务清单' }).click()
    await remove.click()
    await page.getByText('已删除 1 项任务').waitFor()
    assert.equal((await read()).length, 498)
    await retry.click()
    await clear.waitFor()
    assert.equal(await retry.count(), 0)
    assert.deepEqual(await read(), before)
    await undo.click()
    await retry.waitFor()
    assert.deepEqual(await read(), before)
  })

  check('coding: only the task being assigned stays busy across page changes', async (page) => {
    await enter(page, { query: '?slow-assign' })
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await cell(page, 'chat-1').waitFor()
    const tasks = page.locator('.code-app').getByRole('button', { name: '任务清单' })
    await tasks.click()
    const input = page.getByRole('textbox', { name: '输入任务' })
    for (const title of ['改首页', '改页脚']) {
      await input.fill(title)
      await input.press('Enter')
      await page.getByRole('button', { name: `指派：${title}` }).waitFor()
    }
    await page.getByRole('button', { name: '指派：改首页' }).click()
    await page.getByRole('menuitem', { name: 'Claude Code' }).evaluate((button) => { button.click(); button.click() })
    await page.locator('.code-app').getByRole('button', { name: '编程工具' }).click()
    await tasks.click()
    const first = page.locator('.code-task', { hasText: '改首页' }).locator('.code-assign')
    assert.equal(await first.isDisabled(), true)
    assert.equal(await first.innerText(), '指派中')
    assert.equal(await page.getByRole('button', { name: '指派：改页脚' }).isEnabled(), true)
    assert.equal(await page.getByRole('button', { name: '删除任务：改首页' }).isDisabled(), true)
    assert.equal(await page.getByRole('button', { name: '删除任务：改页脚' }).isEnabled(), true)
    await page.evaluate(() => window.codeHost.release())
    await cell(page, 'chat-2').locator('textarea').waitFor()
    assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('code-host-preview')).projects[0].conversations.length), 2)
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent), [])

    // 等的时候去了别处：指派照样做完，不把客户拉走，打开那段对话时任务写在输入框里。
    await tasks.click()
    await page.getByRole('button', { name: '指派：改页脚' }).click()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()
    await page.locator('.code-app').getByRole('button', { name: '编程工具' }).click()
    await page.evaluate(() => window.codeHost.release())
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('code-host-preview')).projects[0].conversations.length === 3)
    await page.waitForTimeout(300)
    assert.equal(await cell(page, 'chat-3').count(), 0)
    await tasks.click()
    await page.locator('.code-task', { hasText: '改页脚' }).getByRole('button', { name: '查看' }).click()
    await page.waitForFunction((text) => [...document.querySelectorAll('[data-window-id="chat-3"] textarea')].some((input) => input.value === text), '改页脚')
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent), [])
  })

  for (const fails of [false, true]) {
    check(`coding: returning to the workbench keeps the chosen tool locked until assignment ${fails ? 'fails' : 'succeeds'}`, async (page) => {
      await enter(page, { query: '?slow-assign' })
      await page.getByRole('button', { name: '打开 Codex' }).click()
      await cell(page, 'chat-1').waitFor()
      const app = page.locator('.code-app')
      const tasks = app.getByRole('button', { name: '任务清单' })
      await tasks.click()
      const input = page.getByRole('textbox', { name: '输入任务' })
      await input.fill('改导航')
      await input.press('Enter')
      const assign = page.getByRole('button', { name: '指派：改导航' })
      await assign.click()
      await page.getByRole('menuitem', { name: 'Claude Code' }).click()
      await app.getByRole('button', { name: /返回/ }).first().click()
      await app.waitFor({ state: 'detached' })
      await page.getByRole('button', { name: '智能编程' }).first().click()
      await tasks.click()
      const task = page.locator('.code-task', { hasText: '改导航' })
      await task.waitFor()
      assert.equal(await task.locator('.code-assign').isDisabled(), true)
      assert.match(await task.innerText(), /Claude Code/)
      assert.match(await task.innerText(), /指派中/)
      assert.equal(await task.getByRole('button', { name: '删除任务：改导航' }).isDisabled(), true)
      assert.equal(await assign.count(), 0)
      await page.evaluate((fail) => { window.codeHost.failAssignment = fail; window.codeHost.release() }, fails)
      if (fails) {
        await assign.click()
        await page.getByRole('menuitem', { name: 'Codex', exact: true }).click()
        await cell(page, 'chat-2').locator('textarea').waitFor()
        assert.equal(await cell(page, 'chat-2').locator('textarea').inputValue(), '改导航')
      } else {
        await task.getByRole('button', { name: '查看' }).waitFor()
        assert.match(await task.innerText(), /Claude Code/)
        await task.getByRole('button', { name: '查看' }).click()
        const composer = cell(page, 'chat-2').locator('textarea')
        await composer.waitFor()
        assert.equal(await composer.inputValue(), '改导航')
        await composer.fill('改导航，保留原来的图标')
        await tasks.click()
        await task.getByRole('button', { name: '查看' }).click()
        await composer.waitFor()
        assert.equal(await composer.inputValue(), '改导航，保留原来的图标')
      }
      const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('code-host-preview')))
      assert.equal(saved.projects[0].conversations.length, 2)
      assert.equal(saved.tasks[0].conversationId, 'chat-2')
      assert.equal(saved.tasks[0].providerId, fails ? 'codex' : 'claude')
      assert.deepEqual(await page.evaluate(() => window.codeHost.sent), [])
    })
  }

  check('coding: Escape next to a half-written task leaves the page but keeps the text, and adds nothing', async (page) => {
    await enter(page)
    const app = page.locator('.code-app')
    const tasks = app.getByRole('button', { name: '任务清单' })
    const input = page.getByRole('textbox', { name: '输入任务' })
    const activity = () => page.evaluate(() => window.codeHost.activity)
    const idle = { busy: false, work: [] }
    const busy = { busy: true, work: [] }
    await page.waitForFunction(() => window.codeHost.activity.length > 0)
    assert.deepEqual(await activity(), [idle])
    for (const tabs of [1, 2]) {
      await tasks.click()
      await input.fill('改首页的配色，先不添加')
      for (let step = 0; step < tabs; step += 1) await page.keyboard.press('Tab')
      assert.deepEqual(await activity(), [idle, busy])
      await page.keyboard.press('Escape')
      await app.waitFor({ state: 'detached' })
      assert.deepEqual(await activity(), [idle, busy])
      await page.getByRole('button', { name: '智能编程' }).first().click()
      await tasks.click()
      assert.equal(await input.inputValue(), '改首页的配色，先不添加')
      assert.equal(await page.locator('.code-task').count(), 0)
    }
    await input.press('Enter')
    await page.getByRole('button', { name: '文件夹：小店官网' }).waitFor()
    assert.deepEqual(await activity(), [idle, busy])
    await input.press('Enter')
    await page.locator('.code-task', { hasText: '改首页的配色' }).waitFor()
    assert.equal(await input.inputValue(), '')
    assert.deepEqual(await activity(), [idle, busy, idle])
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent), [])
  })

  check('coding: a task keeps its text until it has been saved, and is only written into the composer', async (page) => {
    await enter(page)
    await page.locator('.code-app').getByRole('button', { name: '任务清单' }).click()
    const input = page.getByRole('textbox', { name: '输入任务' })
    await input.fill('改首页颜色')
    await page.getByRole('button', { name: '添加', exact: true }).click()
    await page.getByRole('button', { name: '文件夹：小店官网' }).waitFor()
    assert.equal(await input.inputValue(), '改首页颜色')
    // 没存成的，写好的字还在；存好了才清掉。
    await page.evaluate(() => { window.codeHost.failSaves = true })
    await page.getByRole('button', { name: '添加', exact: true }).click()
    await page.getByText('保存失败，请重试').waitFor()
    assert.equal(await input.inputValue(), '改首页颜色')
    await page.evaluate(() => { window.codeHost.failSaves = false })
    await page.getByRole('button', { name: '添加', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.code-task-form input').value === '')
    await page.getByRole('button', { name: '指派：改首页颜色' }).click()
    assert.equal(await page.getByRole('menuitem', { name: /DeepSeek/ }).isDisabled(), true)
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()
    await cell(page, 'chat-1').waitFor()
    await page.waitForFunction(() => document.querySelector('[data-window-id="chat-1"] textarea')?.value === '改首页颜色')
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent), [])
  })

  check('coding: install and open stays in the workbench and starts a single empty conversation after installation', async (page) => {
    await enter(page)
    const install = page.getByRole('button', { name: '安装并打开 DeepSeek' })
    await install.evaluate((button) => { button.click(); button.click() })
    assert.deepEqual(await page.evaluate(() => window.codeHost.installs), ['deepseek'])
    assert.equal(await page.getByRole('button', { name: '正在安装 DeepSeek' }).isDisabled(), true)
    assert.equal(await page.evaluate(() => sessionStorage.getItem('code-host-preview')), null)
    await page.evaluate(() => window.codeHost.finishInstall(true))
    await cell(page, 'chat-1').waitFor()
    assert.deepEqual(await cells(page), ['chat-1'])
    assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.getItem('code-host-preview')).projects[0].conversations.map((item) => item.providerId)), ['dsh'])
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent), [])
  })

  check('coding: install and open can be retried and a late install does not take over another section', async (page) => {
    await enter(page)
    const install = page.getByRole('button', { name: '安装并打开 DeepSeek' })
    await install.click()
    assert.deepEqual(await page.evaluate(() => window.codeHost.installs), ['deepseek'])
    await page.evaluate(() => window.codeHost.finishInstall(false))
    await page.getByText(/请检查网络/).first().waitFor()
    await install.click()
    await page.getByRole('button', { name: '正在安装 DeepSeek' }).waitFor()
    await page.locator('.code-app').getByRole('button', { name: '任务清单' }).click()
    await page.evaluate(() => window.codeHost.finishInstall(true))
    await page.getByRole('textbox', { name: '输入任务' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.codeHost.installs), ['deepseek', 'deepseek'])
    assert.equal(await page.evaluate(() => sessionStorage.getItem('code-host-preview')), null)
  })

  check('coding: a tool that cannot be used right now says so everywhere and starts nothing', async (page) => {
    await enter(page)
    await enter(page, { fresh: false, query: '?claude-down' })
    assert.equal(await page.getByRole('button', { name: 'Claude Code 暂不可用' }).isDisabled(), true)
    assert.equal(await page.getByRole('button', { name: '打开 Claude Code' }).count(), 0)
    await page.getByRole('button', { name: '安装并打开 DeepSeek' }).waitFor()
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await cell(page, 'chat-1').waitFor()
    await page.locator('.code-bar').getByRole('button', { name: '新建窗口' }).click()
    assert.equal(await page.getByRole('menuitem', { name: /Claude Code.*暂不可用/ }).isDisabled(), true)
    assert.equal(await page.getByRole('menuitem', { name: /DeepSeek.*未安装/ }).isDisabled(), false)
    assert.deepEqual(await cells(page), ['chat-1'])
  })

  check('coding: a new window is always on screen, however small the main window is', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await cell(page, 'chat-1').waitFor()
    for (const id of ['chat-2', 'chat-3', 'chat-4']) {
      await page.locator('.code-bar').getByRole('button', { name: '新建窗口' }).click()
      await page.getByRole('menuitem', { name: 'Codex' }).click()
      await cell(page, id).waitFor()
    }
    assert.ok((await cells(page)).length < 4)
    // 只露出一部分入口：没接好的不显示。
    for (const name of ['合并请求', '远程电脑', '更多工具']) assert.equal(await page.locator('.code-app').getByRole('button', { name }).count(), 0, name)
    await page.locator('.code-app').getByRole('button', { name: /返回/ }).first().click()
    await page.locator('.composer').first().waitFor()
  })
}
