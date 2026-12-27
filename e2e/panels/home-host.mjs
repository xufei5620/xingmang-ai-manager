import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'

export default function register({ check, open }) {
  /** 真的首页，主程序是假的。 */
  async function enter(page) {
    await open('首页1_首页')
    await openFixturePage(page, new URL('/xingmang/panels/preview/home-host.html', page.url()).href,
      (timeout) => page.locator('.composer-model-bar .model').waitFor({ timeout }), { label: 'home page host' })
  }

  const composer = (page) => page.locator('.composer, .conversation-composer')
  const chip = (page, name) => composer(page).locator('.composer-attachments > span', { hasText: name })
  const calls = (page, name) => page.evaluate((wanted) => window.homeHost.calls.filter(([called]) => called === wanted).map(([, input]) => input), name)
  const notice = (page) => composer(page).locator('.composer-notice.blocked')
  const sendButton = (page) => composer(page).locator('.composer-send')

  async function openSkills(page) {
    await page.getByRole('button', { name: '添加内容' }).click()
    await page.getByRole('menuitem', { name: '使用技能' }).click()
  }

  async function pickProvider(page, name) {
    await page.locator('.composer-model-bar .provider').click()
    await page.getByRole('menuitemradio', { name }).click()
  }

  check('home: the folder that was picked can be opened, and the customer is told when it cannot', async (page) => {
    await enter(page)
    await page.getByRole('button', { name: '添加内容' }).click()
    await page.getByRole('menuitem', { name: '工作文件夹' }).click()
    await page.getByRole('menuitem', { name: '选择其他文件夹' }).click()
    await chip(page, '网店').waitFor()
    const openFolder = chip(page, '网店').getByRole('button', { name: '打开文件夹' })
    await openFolder.click({ timeout: 5000 })
    await page.waitForFunction(() => window.homeHost.calls.some(([name]) => name === 'open-folder'))
    // 界面只说是哪一个，位置由主程序自己找。
    assert.deepEqual(await calls(page, 'open-folder'), [{ folderId: 'folder-1' }])
    for (const problem of ['这个文件夹已不存在，可能已改名、移走或删除，请重新选择。', '没有权限打开这个文件夹。']) {
      await page.evaluate((text) => { window.homeHost.folderProblem = text }, problem)
      await openFolder.click()
      await page.getByText(problem).waitFor()
    }
    await chip(page, '网店').getByRole('button', { name: '移除 网店' }).click()
    await chip(page, '网店').waitFor({ state: 'detached' })
  })

  check('home: a skill picked from the menu goes out with the message and shows on it, in the conversation as well', async (page) => {
    await enter(page)
    await openSkills(page)
    const first = page.getByRole('menuitemcheckbox', { name: '周报整理' })
    await first.waitFor({ timeout: 5000 })
    await page.getByText('把零散的记录整理成一份周报').waitFor()
    await first.click()
    assert.equal(await first.getAttribute('aria-checked'), 'true')
    await page.keyboard.press('Escape')
    await chip(page, '周报整理').waitFor()
    await composer(page).locator('textarea').fill('整理这一周')
    await sendButton(page).click()
    const bubble = page.locator('.conversation-turn').first()
    await bubble.getByText('周报整理').waitFor()
    await bubble.getByText('整理这一周').waitFor()
    assert.deepEqual((await calls(page, 'send')).map(({ text, skillIds }) => ({ text, skillIds })), [{ text: '整理这一周', skillIds: ['周报整理'] }])

    // 已经发出去的不留到下一句；下一句可以另选。
    assert.equal(await composer(page).locator('.composer-attachments').count(), 0)
    await openSkills(page)
    await page.getByRole('menuitemcheckbox', { name: 'sales-report' }).click()
    await page.keyboard.press('Escape')
    await composer(page).locator('textarea').fill('再出一份报表')
    await sendButton(page).click()
    await page.waitForFunction(() => window.homeHost.calls.filter(([name]) => name === 'send').length === 2)
    assert.deepEqual((await calls(page, 'send'))[1].skillIds, ['sales-report'])
  })

  check('home: no skill installed, or the list cannot be read, is said in the menu with a way on', async (page) => {
    await enter(page)
    await page.evaluate(() => { window.homeHost.skills = null })
    await openSkills(page)
    await page.getByText('技能没有读到，请稍后重试').waitFor({ timeout: 5000 })
    await page.evaluate(() => { window.homeHost.skills = [] })
    await page.getByRole('menuitem', { name: '重新读取' }).click()
    await page.getByText('Codex 还没有安装技能').waitFor()
    await page.getByRole('menuitem', { name: '去技能插件' }).click()
    await page.getByRole('heading', { name: '技能插件页' }).waitFor()
  })

  check('home: an AI that cannot use skills says so and offers Codex, installed or not', async (page) => {
    await enter(page)
    await pickProvider(page, 'DeepSeek')
    await openSkills(page)
    await page.getByText('DeepSeek 暂不支持使用技能，可换用 Codex').waitFor({ timeout: 5000 })
    await page.getByRole('menuitem', { name: '去技能插件' }).waitFor()
    await page.getByRole('menuitem', { name: '换用 Codex' }).click()
    // 换好以后菜单还开着，直接就能选。
    await page.getByRole('menuitemcheckbox', { name: '周报整理' }).waitFor()
    assert.match(await page.locator('.composer-model-bar .provider').getAttribute('aria-label'), /Codex/)
    await page.keyboard.press('Escape')

    await pickProvider(page, 'Claude Code')
    await page.evaluate(() => window.homeHost.setCodexInstalled(false))
    await openSkills(page)
    await page.getByText('Claude Code 暂不支持使用技能，可换用 Codex').waitFor()
    await page.getByRole('menuitem', { name: '换用 Codex' }).click()
    await page.getByRole('heading', { name: 'AI 智能体页' }).waitFor()
  })

  check('home: a chosen skill never goes missing silently, whether the AI was changed or the skill was removed', async (page) => {
    await enter(page)
    await openSkills(page)
    await page.getByRole('menuitemcheckbox', { name: '周报整理' }).click({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await composer(page).locator('textarea').fill('整理这一周')

    await pickProvider(page, 'DeepSeek')
    await chip(page, '周报整理').getByText('DeepSeek 用不了').waitFor()
    await notice(page).getByText('DeepSeek 暂不支持使用技能').waitFor()
    assert.equal(await sendButton(page).isDisabled(), true)
    await pickProvider(page, 'Codex')
    await notice(page).waitFor({ state: 'detached' })

    // 选好以后在别处删掉了：点发送时才知道，没有建对话，也没有发出去。
    await page.evaluate(() => { window.homeHost.skills = window.homeHost.skills.slice(1) })
    await sendButton(page).click()
    await notice(page).getByText('没有找到技能“周报整理”').waitFor()
    await chip(page, '周报整理').getByText('找不到').waitFor()
    assert.deepEqual([await calls(page, 'create'), await calls(page, 'send')], [[], []])
    await chip(page, '周报整理').getByRole('button', { name: '移除 周报整理' }).click()
    assert.equal(await sendButton(page).isDisabled(), false)
  })

  check('conversation: a skill the main process no longer finds gives the words and the skill back', async (page) => {
    await enter(page)
    await openSkills(page)
    await page.getByRole('menuitemcheckbox', { name: '周报整理' }).click({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await composer(page).locator('textarea').fill('整理这一周')
    await page.evaluate(() => { window.homeHost.refuseSkills = true })
    await sendButton(page).click()
    await page.getByText('没有找到所选的技能，可能已被移除、停用或改名。').waitFor()
    assert.equal(await page.locator('.conversation-composer textarea').inputValue(), '整理这一周')
    await chip(page, '周报整理').waitFor()
  })
}
