import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { openFixturePage } from '../fixture-readiness.mjs'

export default function register({ check, open, visit }) {
  /** 从系统里真拖文件进来：文件夹也在里面，页面自己造的拖放事件认不出文件夹。文件名只用英文，Linux 上中文名字会被浏览器丢掉。 */
  async function withDrag(page, work) {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-drop-'))
    const client = await page.context().newCDPSession(page)
    try {
      const make = async (name, text) => {
        const target = path.join(folder, name)
        if (text === undefined) await fs.mkdir(target)
        else await fs.writeFile(target, text)
        return target
      }
      const drag = (type, files, x = 480, y = 60) => client.send('Input.dispatchDragEvent', { type, x, y, data: { items: [], files, dragOperationsMask: 1 } })
      const hover = async (files) => {
        await drag('dragEnter', files)
        await drag('dragOver', files)
      }
      await work({ make, drag, hover })
    } finally {
      await client.detach()
      await fs.rm(folder, { recursive: true, force: true })
    }
  }

  const composer = (page) => page.locator('.composer, .conversation-composer, .group-chat-composer')
  const lit = (page) => page.locator('[data-dropping]')
  const chips = (page) => composer(page).locator('.composer-attachments > span')
  const drops = (page) => page.evaluate(() => window.homeHost.calls.filter(([name]) => name === 'drop').map(([, files]) => files))

  for (const source of ['paste', 'drop']) {
    check(`home: ${source} explains that the selected tool is not installed and keeps the draft`, async (page) => {
      await visit(page, '/xingmang/panels/preview/home-host.html', '.composer-model-bar .model')
      const input = composer(page).locator('textarea')
      await input.fill('先留着这段文字')
      await page.evaluate(() => window.homeHost.setCodexInstalled(false))
      await composer(page).getByText('Codex 未安装', { exact: true }).waitFor()
      if (source === 'paste') {
        await input.evaluate(node => {
          const clipboardData = new DataTransfer()
          clipboardData.items.add(new File(['x'], '截图.png', { type: 'image/png' }))
          node.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
        })
      } else {
        await withDrag(page, async ({ make, hover, drag }) => {
          const files = [await make('notes.txt', '正文')]
          await hover(files)
          await drag('drop', files)
        })
      }
      const notice = page.getByText('Codex 就绪后才能发送附件')
      await notice.or(chips(page).first()).first().waitFor()
      assert.equal(await notice.isVisible(), true)
      assert.equal(await input.inputValue(), '先留着这段文字')
      assert.equal(await chips(page).count(), 0)
      assert.deepEqual(await page.evaluate(() => window.homeHost.calls.filter(([name]) => name === 'select-attachments' || name === 'drop')), [])
      await input.fill('')
    })
  }

  check('home and conversation: files dropped anywhere on the page are added, folders are explained, menus are left alone', async (page) => {
    await open('首页1_首页')
    await openFixturePage(page, new URL('/xingmang/panels/preview/home-host.html', page.url()).href,
      (timeout) => page.locator('.composer-model-bar .model').waitFor({ timeout }), { label: 'home page host' })
    await withDrag(page, async ({ make, drag, hover }) => {
      const files = [await make('orders.txt', '三件'), await make('notes.md', '第一行')]
      const folder = await make('folder')
      // 只有 dragenter 也要亮：指着的元素刚换过时，浏览器只发这一个。
      await drag('dragEnter', files)
      await lit(page).waitFor({ timeout: 4000 })
      await drag('dragOver', files)
      assert.equal(await lit(page).evaluate((element) => element.className), 'composer')
      // 浏览器的调试口不报“拖走了”，这一下由页面自己造。
      await page.evaluate(() => document.body.dispatchEvent(new DragEvent('dragleave', { bubbles: true })))
      await lit(page).waitFor({ state: 'detached' })
      assert.deepEqual(await drops(page), [])

      await hover(files)
      await drag('drop', files)
      await chips(page).nth(1).waitFor()
      await lit(page).waitFor({ state: 'detached' })
      assert.deepEqual(await drops(page), [[['orders.txt', 6], ['notes.md', 9]]])

      await page.getByRole('button', { name: '添加内容' }).click()
      const menu = page.getByRole('menuitem', { name: '上传图片和文件' })
      await menu.waitFor()
      await hover(files)
      await drag('drop', files)
      assert.equal(await lit(page).count(), 0)
      await page.keyboard.press('Escape')
      await menu.waitFor({ state: 'detached' })
      assert.equal((await drops(page)).length, 1)

      await hover([folder])
      await drag('drop', [folder])
      await page.getByText('暂不支持拖入文件夹，请在新建时选择工作文件夹').waitFor()
      assert.equal((await drops(page)).length, 1)

      await composer(page).locator('textarea').fill('看看这两份')
      await composer(page).locator('.composer-send').click()
      await page.locator('.conversation-turn').first().waitFor()
      assert.equal(await chips(page).count(), 0)
      await hover(files.slice(0, 1))
      await lit(page).waitFor({ timeout: 4000 })
      assert.equal(await lit(page).evaluate((element) => element.className), 'conversation-composer')
      await drag('drop', files.slice(0, 1))
      await chips(page).first().waitFor()
      assert.equal(await chips(page).count(), 1)
    })
  })

  check('group chat: a picture dropped on a new or an open chat is passed on', async (page) => {
    await withDrag(page, async ({ make, drag, hover }) => {
      const files = [await make('shop.png', '图')]
      for (const scenario of ['1新建', '5已完成']) {
        await open(`应用3_AI群聊_${scenario}`, '.group-chat-main')
        await composer(page).waitFor()
        await hover(files)
        await lit(page).waitFor({ timeout: 4000 })
        await drag('drop', files)
        await page.getByText('这一步还没做').waitFor({ timeout: 5000 })
        await lit(page).waitFor({ state: 'detached' })
      }
    })
  })
}
