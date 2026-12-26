import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'

export default function register({ check, open }) {
  const cell = (page, id) => page.locator(`[data-window-id="${id}"]`)
  const cells = (page) => page.locator('.code-area > .code-window[data-window-id]').evaluateAll((elements) => elements.map((element) => element.dataset.windowId).sort())

  /** 从左侧栏点进智能编程。fresh：第一次打开软件，什么都没有。 */
  async function enter(page, { fresh = true } = {}) {
    if (fresh) {
      await open('应用1_编程工具', '.code-app')
      await page.evaluate(() => sessionStorage.clear())
    }
    await openFixturePage(page, new URL('/xingmang/panels/preview/code-host.html', page.url()).href,
      (timeout) => page.getByRole('button', { name: '智能编程' }).first().waitFor({ timeout }), { label: 'coding page host' })
    await page.getByRole('button', { name: '智能编程' }).first().click()
    await page.locator('.code-app').waitFor()
  }

  async function say(page, id, text) {
    await cell(page, id).locator('textarea').fill(text)
    await cell(page, id).locator('textarea').press('Enter')
    await page.waitForFunction(([conversationId, expected]) => window.codeHost.sent.some((entry) => entry.conversationId === conversationId && entry.text === expected), [id, text])
  }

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

  check('coding: approving from the running page answers the right conversation, and continue sends one message', async (page) => {
    await enter(page)
    await page.getByRole('button', { name: '打开 Codex' }).click()
    await cell(page, 'chat-1').waitFor()
    await say(page, 'chat-1', '安装依赖')
    await page.evaluate(() => window.codeHost.ask('chat-1'))
    await cell(page, 'chat-1').getByText('待确认').waitFor()

    await page.locator('.code-app').getByRole('button', { name: '正在运行' }).click()
    const card = page.locator('.code-approval')
    assert.match(await card.innerText(), /npm install/)
    await card.getByRole('button', { name: '允许一次' }).click()
    await card.waitFor({ state: 'detached' })
    await page.locator('.code-running-card').getByRole('button', { name: '停止' }).click()
    const again = page.locator('.code-running-card').getByRole('button', { name: '继续' })
    await again.waitFor()
    await again.dblclick()
    await cell(page, 'chat-1').waitFor()
    await page.waitForFunction(() => window.codeHost.sent.length > 1)
    await page.waitForTimeout(200)
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent.map(({ text }) => text)), ['安装依赖', '继续'])
  })

  check('coding: a task keeps its text until a folder is chosen, and is only written into the composer', async (page) => {
    await enter(page)
    await page.locator('.code-app').getByRole('button', { name: '任务清单' }).click()
    const input = page.getByRole('textbox', { name: '输入任务' })
    await input.fill('改首页颜色')
    await page.getByRole('button', { name: '添加', exact: true }).click()
    await page.getByRole('button', { name: '文件夹：小店官网' }).waitFor()
    assert.equal(await input.inputValue(), '改首页颜色')
    await page.getByRole('button', { name: '添加', exact: true }).click()
    await page.getByRole('button', { name: '指派：改首页颜色' }).click()
    assert.equal(await page.getByRole('menuitem', { name: /DeepSeek/ }).isDisabled(), true)
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()
    await cell(page, 'chat-1').waitFor()
    await page.waitForFunction(() => document.querySelector('[data-window-id="chat-1"] textarea')?.value === '改首页颜色')
    assert.deepEqual(await page.evaluate(() => window.codeHost.sent), [])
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
