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
    await page.reload()
    await page.locator('.composer-model-bar .model').waitFor()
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

  /** 关掉软件再打开，登录还没恢复好：首页先出来了，左下角写着“正在登录”。 */
  async function reopenWhileRestoring(page, saved = '') {
    await box(page).fill(saved)
    await page.evaluate(() => window.homeHost.restoreSlowly())
    await page.reload()
    await page.getByText('正在登录').waitFor()
    await box(page).click()
  }

  const boxState = (page) => box(page).evaluate((element) => ({ text: element.value, before: element.value.slice(0, element.selectionStart), focused: element === document.activeElement }))

  check('home: words typed before the sign-in is back stay, after the ones from last time, and typing goes on where it was', async (page) => {
    await enter(page)
    await reopenWhileRestoring(page, '上次没发的')
    // 主程序一时没说清是不是还在恢复：登录页不能闪出来，把正打着的字打断。
    await page.evaluate(() => setTimeout(() => window.homeHost.stayRestoring(), 100))
    await page.keyboard.type('abcdef', { delay: 60 })
    // 回到中间接着写，写到一半登录恢复好了。
    for (let step = 0; step < 3; step += 1) await page.keyboard.press('ArrowLeft')
    await page.evaluate(() => setTimeout(() => window.homeHost.signIn(7), 150))
    await page.keyboard.type('0123456789', { delay: 40 })
    await page.locator('.composer-model-bar .model').waitFor()
    assert.deepEqual(await boxState(page), { text: '上次没发的\nabc0123456789def', before: '上次没发的\nabc0123456789', focused: true })
    // 强行关掉再打开，两段都还在。
    await reopen(page)
    assert.equal(await box(page).inputValue(), '上次没发的\nabc0123456789def')
  })

  check('home: a word being composed when the sign-in comes back is not broken', async (page) => {
    await enter(page)
    await reopenWhileRestoring(page, '上次没发的')
    await page.keyboard.type('ab')
    await page.keyboard.press('ArrowLeft')
    const keyboard = await page.context().newCDPSession(page)
    const compose = (text) => keyboard.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    await compose('ni')
    await page.evaluate(() => window.homeHost.signIn(7))
    await page.locator('.composer-model-bar .model').waitFor()
    assert.equal(await box(page).inputValue(), 'anib', 'the word is left alone')
    await compose('ni hao')
    assert.equal(await box(page).inputValue(), 'ani haob')
    await keyboard.send('Input.insertText', { text: '你好' })
    await keyboard.detach()
    assert.deepEqual(await boxState(page), { text: '上次没发的\na你好b', before: '上次没发的\na你好', focused: true })
    await reopen(page)
    assert.equal(await box(page).inputValue(), '上次没发的\na你好b')
  })

  check('home: sending before the sign-in is back does nothing, and afterwards the words go out once', async (page) => {
    await enter(page)
    await reopenWhileRestoring(page)
    await page.keyboard.type('整理这一周')
    assert.equal(await sendButton(page).isDisabled(), true)
    await page.keyboard.press('Enter')
    assert.match(await box(page).inputValue(), /^整理这一周\s*$/)
    await page.evaluate(() => window.homeHost.signIn(7))
    await page.locator('.composer-model-bar .model').waitFor()
    assert.deepEqual(await calls(page, 'create'), [])
    await sendButton(page).dblclick()
    await page.locator('.conversation-turn').first().waitFor()
    assert.deepEqual((await calls(page, 'send')).map(({ text }) => text.trim()), ['整理这一周'])
    await reopen(page)
    assert.equal(await box(page).inputValue(), '')
  })

  check('home: words typed before the sign-in is back never reach somebody else, nor whoever signs in at the login page', async (page) => {
    await enter(page)
    // 9 号只在这一条里用，别的用例给 8 号留了字。
    for (const steps of [[9], [null, 9], [null, 7]]) {
      await reopenWhileRestoring(page, '上次没发的')
      await page.keyboard.type('刚打的')
      for (const userId of steps) {
        await page.evaluate((id) => window.homeHost.signIn(id), userId)
        if (userId === null) await composer(page).waitFor({ state: 'detached' })
      }
      await page.locator('.composer-model-bar .model').waitFor()
      await page.waitForTimeout(200)
      assert.equal(await box(page).inputValue(), steps.at(-1) === 7 ? '上次没发的' : '')
      if (steps.at(-1) !== 7) await signIn(page, 7)
    }
    await box(page).fill('')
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
