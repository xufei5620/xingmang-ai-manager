import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'

export default function register({ check, open, visit }) {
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

  check('home: an expired model list points to login and a provider restriction can be read again without sending', async (page) => {
    await visit(page, '/xingmang/panels/preview/home-host.html?catalog=expired', '.composer-notice.blocked')
    await notice(page).getByRole('button', { name: '重新读取' }).waitFor()
    assert.match(await notice(page).innerText(), /登录已过期，请重新登录/)
    assert.doesNotMatch(await notice(page).innerText(), /网络/)
    await composer(page).locator('textarea').fill('保留草稿')
    await page.evaluate(() => {
      window.homeHost.expiredCatalog = false
      window.homeHost.modelRestriction = '当前账号没有可供这个工具使用的模型。'
    })
    await notice(page).getByRole('button', { name: '重新读取' }).click()
    await notice(page).getByText('当前账号没有可供这个工具使用的模型。').waitFor()
    assert.equal(await sendButton(page).isDisabled(), true)
    await page.evaluate(() => { delete window.homeHost.modelRestriction })
    await notice(page).getByRole('button', { name: '重新读取' }).click()
    await notice(page).waitFor({ state: 'detached' })
    assert.equal(await composer(page).locator('textarea').inputValue(), '保留草稿')
    assert.equal(await sendButton(page).isEnabled(), true)
    assert.deepEqual(await calls(page, 'send'), [])
    await composer(page).locator('textarea').fill('')
  })

  check('home: a reinstall hint opens the agents page without resending the sentence', async (page) => {
    await enter(page)
    await page.evaluate(() => { window.homeHost.sendBlock = 'reinstall' })
    await composer(page).locator('textarea').fill('整理文件')
    await sendButton(page).click()
    const card = page.locator('.conversation-notice')
    await card.waitFor()
    assert.match(await card.innerText(), /请在星芒里重新安装 Codex。/)
    assert.deepEqual(await card.locator('button').allTextContents(), ['去重新安装'])
    await card.getByRole('button', { name: '去重新安装' }).click()
    await page.getByText('AI 智能体页', { exact: true }).waitFor()
    assert.equal((await calls(page, 'send')).length, 1)
  })

  check('home: rechecking models keeps the original unsent until the customer explicitly sends it again', async (page) => {
    await enter(page)
    await page.evaluate(() => { window.homeHost.sendBlock = 'no-models' })
    await composer(page).locator('textarea').fill('请列出文件')
    await sendButton(page).click()
    const card = page.locator('.conversation-notice')
    await card.waitFor()
    assert.match(await card.innerText(), /当前账号没有可供这个工具使用的模型。/)
    assert.deepEqual(await card.locator('button').allTextContents(), ['重新读取模型'])
    await page.evaluate(() => { window.homeHost.modelRestriction = '当前账号与这个工具没有共同可用的模型。' })
    await card.getByRole('button', { name: '重新读取模型' }).click()
    await notice(page).getByText('当前账号与这个工具没有共同可用的模型。').waitFor()
    assert.equal(await card.getByRole('button').count(), 0)
    assert.equal((await calls(page, 'send')).length, 1)
    await page.evaluate(() => { delete window.homeHost.sendBlock; delete window.homeHost.modelRestriction })
    await notice(page).getByRole('button', { name: '重新读取' }).click()
    await notice(page).waitFor({ state: 'detached' })
    const resend = page.getByRole('button', { name: '重新发送', exact: true })
    await resend.waitFor()
    assert.equal((await calls(page, 'send')).length, 1)
    await resend.click()
    await page.waitForFunction(() => window.homeHost.calls.filter(([name]) => name === 'send').length === 2)
    assert.deepEqual((await calls(page, 'send')).map(item => item.text), ['请列出文件', '请列出文件'])
  })

  check('home: reselecting an existing folder offers only the picker and never reports a deletion', async (page) => {
    await enter(page)
    await page.getByRole('button', { name: '添加内容' }).click()
    await page.getByRole('menuitem', { name: '工作文件夹' }).click()
    await page.getByRole('menuitem', { name: '选择其他文件夹' }).click()
    await chip(page, '网店').waitFor()
    await page.evaluate(() => { window.homeHost.sendBlock = 'reselect' })
    await composer(page).locator('textarea').fill('接着整理')
    await sendButton(page).click()
    const card = page.locator('.conversation-notice.warning')
    await card.waitFor()
    assert.match(await card.innerText(), /请重新选择这段对话的项目文件夹，再继续。/)
    assert.doesNotMatch(await card.innerText(), /找不到|改名|移走|删除/)
    assert.deepEqual(await card.locator('button').allTextContents(), ['重新选择文件夹'])
    await card.getByRole('button', { name: '重新选择文件夹' }).click()
    await page.waitForFunction(() => document.querySelector('.conversation textarea')?.value === '接着整理')
    assert.deepEqual(await calls(page, 'reselect'), [{ projectId: 'project-网店' }])
    assert.equal((await calls(page, 'select-folder')).length, 1)
    assert.equal((await calls(page, 'send')).length, 1)
  })

  check('home: a disabled chat key opens the stopped group without enabling it or resending the draft', async (page) => {
    await enter(page)
    await page.evaluate(() => { window.homeHost.disabledChatKey = true })
    await composer(page).locator('textarea').fill('继续整理周报')
    await sendButton(page).click()
    await page.getByText('对话用的 API Key 被你停用了', { exact: true }).waitFor()
    await page.getByRole('button', { name: '去启用', exact: true }).click()
    const enable = page.getByRole('button', { name: '启用 我的对话' })
    await enable.waitFor()
    assert.deepEqual(await calls(page, 'enable'), [])
    assert.deepEqual(await calls(page, 'saveGroups'), [])
    await enable.click()
    await enable.waitFor({ state: 'detached' })
    assert.deepEqual(await calls(page, 'enable'), [{ entryId: '3' }])
    await page.getByRole('dialog', { name: '设置' }).getByRole('button', { name: '关闭', exact: true }).click()
    assert.equal((await calls(page, 'send')).length, 1)
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await page.waitForFunction(() => window.homeHost.calls.filter(([name]) => name === 'send').length === 2)
    assert.deepEqual((await calls(page, 'send')).map(input => input.text), ['继续整理周报', '继续整理周报'])
  })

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

  check('home: a skill that was turned off and on again stops blocking as soon as the customer is back', async (page) => {
    await enter(page)
    await openSkills(page)
    await page.getByRole('menuitemcheckbox', { name: '周报整理' }).click({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await composer(page).locator('textarea').fill('整理这一周')
    const turn = (on) => page.evaluate((enabled) => {
      const { homeHost } = window
      homeHost.allSkills ??= homeHost.skills
      homeHost.skills = enabled ? homeHost.allSkills : homeHost.allSkills.slice(1)
    }, on)
    const block = notice(page).getByText('没有找到技能“周报整理”')
    await turn(false)
    await sendButton(page).click()
    await block.waitFor()
    // 去别的窗口里打开了，再回来。
    await turn(true)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await block.waitFor({ state: 'detached', timeout: 5000 })
    assert.equal(await sendButton(page).isDisabled(), false)
    // 在软件里那一页停用、打开的，窗口一直在前面。
    await turn(false)
    await sendButton(page).click()
    await block.waitFor()
    const pages = page.getByRole('navigation', { name: '页面' })
    await pages.getByRole('button', { name: '技能插件' }).click()
    await page.getByRole('heading', { name: '技能插件页' }).waitFor()
    await turn(true)
    await pages.getByRole('button', { name: '首页', exact: true }).click()
    await chip(page, '周报整理').waitFor()
    await block.waitFor({ state: 'detached', timeout: 5000 })
    await sendButton(page).click()
    await page.waitForFunction(() => window.homeHost.calls.some(([name]) => name === 'send'))
    assert.deepEqual((await calls(page, 'send')).map(({ text, skillIds }) => ({ text, skillIds })), [{ text: '整理这一周', skillIds: ['周报整理'] }])
  })

  const box = (page) => composer(page).locator('textarea')

  async function signOut(page) {
    await page.locator('.xm-account-row .account').click()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    await composer(page).waitFor({ state: 'detached' })
  }

  async function signIn(page, userId) {
    await page.evaluate((id) => window.homeHost.signIn(id), userId)
    await page.locator('.composer-model-bar .model').waitFor()
    await page.waitForTimeout(200)
  }

  async function openConversation(page) {
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '历史对话' }).click()
    await page.locator('.history-open').first().click()
    await page.locator('.conversation-composer textarea').waitFor()
    await page.waitForTimeout(200)
  }

  /** 关掉软件再打开。 */
  async function reopen(page) {
    await visit(page, page.url(), '.composer-model-bar .model')
    await page.waitForTimeout(200)
  }

  check('home: words not sent yet are there again after signing out and after a restart, and gone once sent', async (page) => {
    await enter(page)
    await box(page).fill('帮我整理这个月的订单')
    await signOut(page)
    await signIn(page, 8)
    assert.equal(await box(page).inputValue(), '', 'somebody else sees nothing')
    await box(page).fill('同事写的一句')
    await signOut(page)
    await signIn(page, 7)
    assert.equal(await box(page).inputValue(), '帮我整理这个月的订单', 'the same person finds it again')
    await box(page).fill('帮我整理这个月的订单，按金额排序')
    await reopen(page)
    assert.equal(await box(page).inputValue(), '帮我整理这个月的订单，按金额排序', 'also after a restart')

    await sendButton(page).click()
    await page.locator('.conversation-turn').first().waitFor()
    assert.equal(await box(page).inputValue(), '')
    await box(page).fill('还要一份汇总')
    await reopen(page)
    assert.equal(await box(page).inputValue(), '', 'what was sent does not come back')
    await openConversation(page)
    assert.equal(await box(page).inputValue(), '还要一份汇总', 'a conversation keeps its own')
    assert.equal((await calls(page, 'send')).length, 0, 'nothing is sent by itself')
  })

  check('home: words that come back without the skill and folder chosen for them say so until they are chosen again', async (page) => {
    await enter(page)
    async function chooseSkill() {
      await openSkills(page)
      await page.getByRole('menuitemcheckbox', { name: '周报整理' }).click({ timeout: 5000 })
      await page.keyboard.press('Escape')
      await chip(page, '周报整理').waitFor()
    }
    async function chooseFolder() {
      await page.getByRole('button', { name: '添加内容' }).click()
      await page.getByRole('menuitem', { name: '工作文件夹' }).click()
      await page.getByRole('menuitem', { name: '选择其他文件夹' }).click()
      await chip(page, '网店').waitFor()
    }
    const reminder = composer(page).locator('.composer-notice.missing')
    await chooseSkill()
    await chooseFolder()
    await box(page).fill('整理这一周')
    await reopen(page)
    assert.equal(await box(page).inputValue(), '整理这一周')
    await reminder.getByText('技能“周报整理”、工作文件夹“网店”没有保留，请重新选择').waitFor({ timeout: 5000 })
    // 改了字、又关了一次，还是要说。
    await box(page).fill('整理这一周，按天')
    await signOut(page)
    await signIn(page, 7)
    await chooseFolder()
    await reminder.getByText('技能“周报整理”没有保留，请重新选择').waitFor({ timeout: 5000 })
    await chooseSkill()
    await reminder.waitFor({ state: 'detached' })
    await sendButton(page).click()
    await page.locator('.conversation-turn').first().waitFor()
    assert.deepEqual((await calls(page, 'send')).map(({ text, skillIds }) => ({ text, skillIds })), [{ text: '整理这一周，按天', skillIds: ['周报整理'] }])

    // 已有的对话里也一样；看过了可以收起来，收起来以后不再说。
    await chooseSkill()
    await box(page).fill('再整理一份')
    await reopen(page)
    await openConversation(page)
    assert.equal(await box(page).inputValue(), '再整理一份')
    await reminder.getByText('技能“周报整理”没有保留，请重新选择').waitFor({ timeout: 5000 })
    await reminder.getByRole('button', { name: '知道了' }).click()
    await reminder.waitFor({ state: 'detached' })
    await reopen(page)
    await openConversation(page)
    assert.equal(await box(page).inputValue(), '再整理一份')
    assert.equal(await reminder.count(), 0)
  })

  check('home: words that failed to go out come back once, and a message still on its way is not taken for unsent', async (page) => {
    await enter(page)
    await page.evaluate(() => { window.homeHost.refuseSend = true })
    await box(page).fill('第一句')
    await sendButton(page).click()
    await page.getByText('未发送').first().waitFor()
    await box(page).fill('第二句')
    await reopen(page)
    await openConversation(page)
    assert.equal(await box(page).inputValue(), '第一句\n第二句')

    await page.evaluate(() => { window.homeHost.holdSend = true })
    await sendButton(page).click()
    await page.waitForFunction(() => window.homeHost.calls.some(([name]) => name === 'send'))
    await reopen(page)
    await openConversation(page)
    // 不知道到没到，不能悄悄放回输入框让客户再付一次钱，也不能不见了。
    assert.equal(await box(page).inputValue(), '')
    await page.getByText('第二句').first().waitFor()
  })

  check('home: words too long to be kept are said to be so, once, and nothing is cut off', async (page) => {
    await enter(page)
    await box(page).fill('短的')
    await box(page).fill('长'.repeat(201))
    await page.getByText('这段文字太长，退出账号或关闭星芒后不会保留').waitFor({ timeout: 5000 })
    await box(page).fill('长'.repeat(202))
    assert.equal((await box(page).inputValue()).length, 202)
    await reopen(page)
    assert.equal(await box(page).inputValue(), '')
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
