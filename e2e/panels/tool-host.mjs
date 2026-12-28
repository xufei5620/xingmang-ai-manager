import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'

export default function register({ check, open }) {
  /** 真的首页、历史对话和工具自己的一栏，主程序是假的，一打开就有几个工具、十来个项目的对话。 */
  async function enter(page, { from = '历史对话', query = '' } = {}) {
    await open('首页1_首页')
    await page.evaluate(() => sessionStorage.clear())
    await openFixturePage(page, new URL(`/xingmang/panels/preview/home-host.html?talks=sample${query}`, page.url()).href,
      (timeout) => page.locator('.composer-model-bar .model').waitFor({ timeout }), { label: 'tool column host' })
    if (from) await page.locator('.xm-sidebar').getByRole('button', { name: from, exact: true }).click()
  }

  const column = (page) => page.locator('.tool-column')
  const row = (page, title) => column(page).locator('.tool-talk', { hasText: title })
  const folder = (page, name) => column(page).getByRole('region', { name, exact: true })
  const title = (page) => page.locator('.xm-page-header h1')
  const titleIs = (page, text) => page.locator('.xm-page-header h1', { hasText: text }).waitFor({ timeout: 5000 })
  const input = (page) => page.locator('.conversation-composer textarea')
  const calls = (page, name) => page.evaluate((wanted) => window.homeHost.calls.filter(([called]) => called === wanted).map(([, detail]) => detail), name)
  const more = async (page, name, action) => {
    await row(page, name).hover()
    await column(page).getByRole('button', { name: `${name}，更多` }).click()
    await page.getByRole('menuitem', { name: action, exact: true }).click()
  }
  const openTalk = (page, name) => page.locator('.history-row').getByRole('button', { name, exact: true }).click()

  check('a tool keeps its column while the customer goes through its conversations, and back returns to where they came from', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await titleIs(page, '按供应商拆分明细')
    // 换着看时这一栏一直是同一个，没有拆掉重画。
    await column(page).evaluate((element) => { element.dataset.kept = 'yes' })
    await row(page, '导出客户名单').click()
    await titleIs(page, '导出客户名单')
    await column(page).getByRole('button', { name: '新建对话' }).click()
    await titleIs(page, '新建对话')
    await column(page).locator('.tool-switcher').click()
    // 只列用得了的；等客户处理的那个工具亮着。
    assert.deepEqual(await page.getByRole('menuitemradio').allTextContents(), ['DeepSeek', 'Codex', 'Claude Code'])
    await page.getByRole('menuitemradio', { name: 'Claude Code' }).getByRole('img', { name: '待确认' }).waitFor()
    await page.getByRole('menuitemradio', { name: 'Claude Code' }).click()
    await titleIs(page, '报名页面改成两步')
    await row(page, '加一个课程日历').click()
    await column(page).locator('.tool-switcher').click()
    await page.getByRole('menuitemradio', { name: 'Codex' }).click()
    // 回到这个工具里刚才看的那一条。
    await titleIs(page, '导出客户名单')
    assert.equal(await column(page).getAttribute('data-kept'), 'yes')
    await column(page).getByRole('button', { name: '返回历史对话' }).click()
    await column(page).waitFor({ state: 'detached' })
    await page.getByText('按供应商拆分明细', { exact: true }).first().waitFor()
  })

  check('a new conversation goes to the tool on screen, shows up in its column, and leaves the choice on the home page alone', async (page) => {
    await enter(page)
    await openTalk(page, '报名页面改成两步')
    await column(page).getByRole('button', { name: '新建对话' }).click()
    await titleIs(page, '新建对话')
    // 点了就能直接写。
    assert.equal(await input(page).evaluate((element) => element === document.activeElement), true)
    await page.keyboard.type('整理报名名单')
    await page.keyboard.press('Enter')
    await titleIs(page, '整理报名名单')
    assert.deepEqual((await calls(page, 'create')).map(({ providerId }) => providerId), ['claude'])
    assert.deepEqual((await calls(page, 'send')).map(({ text }) => text), ['整理报名名单'])
    const created = folder(page, '未选择文件夹').locator('.tool-talk', { hasText: '整理报名名单' })
    await created.locator('[aria-current="page"]').waitFor({ timeout: 5000 })
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await page.getByRole('button', { name: '切换 AI，当前：Codex' }).waitFor()
    assert.equal(await page.locator('.composer textarea').inputValue(), '')
  })

  check('a folder picked for the new conversation becomes a project of its own', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await column(page).getByRole('button', { name: '新建对话' }).click()
    await page.getByRole('button', { name: '新文件夹' }).click()
    await page.getByRole('menuitem', { name: '选择其他文件夹' }).click()
    await page.locator('.tool-start-folder', { hasText: '网店' }).waitFor()
    await input(page).fill('核对库存')
    await page.locator('.composer-send').click()
    await folder(page, '网店').locator('.tool-talk', { hasText: '核对库存' }).waitFor({ timeout: 5000 })
    assert.equal((await calls(page, 'create'))[0].projectFolderId, 'folder-1')
    assert.equal(await page.locator('.conversation-folder').textContent(), '网店')
  })

  check('words written in the column are still there on the home page, and the other way round', async (page) => {
    await enter(page, { from: null })
    await page.locator('.composer textarea').fill('先写一半')
    await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话', exact: true }).click()
    await openTalk(page, '按供应商拆分明细')
    await column(page).getByRole('button', { name: '新建对话' }).click()
    assert.equal(await input(page).inputValue(), '先写一半')
    await input(page).fill('先写一半，再补一句')
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    assert.equal(await page.locator('.composer textarea').inputValue(), '先写一半，再补一句')
  })

  check('a conversation can be renamed, pinned and removed from the column, and removing the open one starts a new one', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await more(page, '按供应商拆分明细', '重命名')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('12 月供应商明细')
    await page.keyboard.press('Enter')
    await titleIs(page, '12 月供应商明细')
    await more(page, '12 月供应商明细', '置顶')
    await column(page).locator('.tool-pinned', { hasText: '12 月供应商明细' }).waitFor()
    assert.equal(await folder(page, '进货表整理').locator('.tool-talk', { hasText: '12 月供应商明细' }).count(), 0)
    await more(page, '12 月供应商明细', '从列表移除')
    await page.getByRole('dialog', { name: '从列表移除' }).getByRole('button', { name: '移除', exact: true }).click()
    await titleIs(page, '新建对话')
    await row(page, '12 月供应商明细').waitFor({ state: 'detached' })
    assert.deepEqual((await calls(page, 'update')).map(({ title: named, pinned }) => named ?? pinned), ['12 月供应商明细', true])
    assert.equal((await calls(page, 'remove')).length, 1)
  })

  const projectMenu = async (page, name) => {
    await folder(page, name).locator('.tool-project-row').hover()
    await column(page).getByRole('button', { name: `${name}，更多`, exact: true }).click()
  }
  const folders = (page) => column(page).getByRole('region').evaluateAll((all) => all.map((each) => each.getAttribute('aria-label')))

  check('the project menu offers only what works, and the original app only when it is installed', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await projectMenu(page, '陶艺课网站')
    assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['重命名', '置顶', '从列表移除'])
    await page.keyboard.press('Escape')
    assert.equal(await column(page).getByRole('button', { name: '未选择文件夹，更多' }).count(), 0)
    await column(page).getByRole('button', { name: '打开原版 Codex' }).click()
    assert.deepEqual(await calls(page, 'launch'), [{ toolId: 'codex-desktop' }])
    await column(page).locator('.tool-switcher').click()
    await page.getByRole('menuitemradio', { name: 'Claude Code' }).click()
    await titleIs(page, '报名页面改成两步')
    assert.equal(await column(page).getByRole('button', { name: /打开原版/ }).count(), 0)
  })

  check('a project keeps the name and place the customer gave it, and clearing the name brings back the one of the folder', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await projectMenu(page, '进货表整理')
    await page.getByRole('menuitem', { name: '重命名' }).click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('十二月进货')
    await page.keyboard.press('Enter')
    await folder(page, '十二月进货').waitFor()
    // 标题旁边跟着改，不会一边一个名字。
    await page.locator('.conversation-folder', { hasText: '十二月进货' }).waitFor()
    await projectMenu(page, '陶艺课网站')
    await page.getByRole('menuitem', { name: '置顶', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.tool-project')?.getAttribute('aria-label') === '陶艺课网站')
    await folder(page, '陶艺课网站').locator('.tool-project-row').waitFor()
    await projectMenu(page, '十二月进货')
    await page.getByRole('menuitem', { name: '重命名' }).click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Delete')
    await page.getByPlaceholder('恢复文件夹名称').waitFor()
    await page.keyboard.press('Enter')
    await folder(page, '进货表整理').waitFor()
    await projectMenu(page, '进货表整理')
    await page.getByRole('menuitem', { name: '重命名' }).click()
    await page.keyboard.type('进货/退货')
    await page.keyboard.press('Enter')
    await page.getByText('项目名称中有不支持的符号，请换一个').waitFor()
    assert.deepEqual((await calls(page, 'project')).map(({ action, displayName, pinned }) => [action, displayName ?? pinned ?? null]), [['rename', '十二月进货'], ['pin', true], ['rename', null], ['rename', '进货表整理进货/退货']])
  })

  check('removing the project on screen starts a new conversation, and its conversations stay in the history', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    // 里面有一条正在做的，先不能移走。
    await projectMenu(page, '进货表整理')
    await page.getByRole('menuitem', { name: '从列表移除' }).click()
    const dialog = page.getByRole('dialog', { name: '从列表移除' })
    assert.equal(await dialog.getByRole('button', { name: '移除', exact: true }).isDisabled(), true)
    await dialog.getByRole('button', { name: '取消' }).click()
    const wanted = '12 月对账'
    await folder(page, wanted).locator('.tool-project-name').click()
    const talk = await folder(page, wanted).locator('.tool-talk .tool-label').first().textContent()
    await folder(page, wanted).locator('.tool-talk-open').first().click()
    await titleIs(page, talk)
    await projectMenu(page, wanted)
    await page.getByRole('menuitem', { name: '从列表移除' }).click()
    await dialog.getByText('历史对话中仍可查看').waitFor()
    await dialog.getByRole('button', { name: '移除', exact: true }).click()
    await titleIs(page, '新建对话')
    await folder(page, wanted).waitFor({ state: 'detached' })
    // 没有删，在这一栏里搜得到，点开照样能看；项目不跟着回来。
    await column(page).getByRole('button', { name: '搜索对话' }).click()
    await page.keyboard.type(wanted)
    await page.waitForFunction(() => document.querySelectorAll('.tool-column .tool-talk').length === 6)
    await row(page, talk).locator('.tool-talk-open').click()
    await titleIs(page, talk)
    await column(page).getByRole('button', { name: '取消搜索' }).click()
    assert.equal((await folders(page)).includes(wanted), false)
    await column(page).locator('.tool-switcher').click()
    await page.getByRole('menuitem', { name: '全部历史对话' }).click()
    await page.locator('.history-row').getByRole('button', { name: talk, exact: true }).first().waitFor()
  })

  check('a folder that is gone is said where the message was written, and another one takes the words along into the same project', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await page.evaluate(() => { window.homeHost.goneFolder = '进货表整理' })
    await input(page).fill('再按月份分一次')
    await page.locator('.composer-send').click()
    await page.getByText('找不到项目文件夹').waitFor({ timeout: 5000 })
    await folder(page, '进货表整理').getByText('不存在').waitFor()
    await projectMenu(page, '进货表整理')
    assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['重新选择文件夹', '重命名', '置顶', '从列表移除'])
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '重新选择文件夹' }).click()
    await titleIs(page, '再按月份分一次')
    assert.equal(await input(page).inputValue(), '再按月份分一次')
    await page.locator('.composer-send').click()
    await page.locator('.conversation-turn', { hasText: '已完成' }).waitFor({ timeout: 5000 })
    // 还是同一个项目，旧的几条跟新的在一起。
    const joined = folder(page, '进货表整理（新）')
    await joined.locator('.tool-talk', { hasText: '再按月份分一次' }).waitFor({ timeout: 5000 })
    await joined.locator('.tool-talk', { hasText: '按供应商拆分明细' }).waitFor()
    assert.equal(await column(page).getByText('不存在').count(), 0)
    assert.deepEqual(await calls(page, 'reselect'), [{ projectId: 'project-进货表整理' }])
    // 旧的那几条还在旧文件夹里，发不出去只在那一条里说；项目现在的文件夹好好的。
    await row(page, '合并订单与退货记录').click()
    await titleIs(page, '合并订单与退货记录')
    await input(page).fill('接着合并')
    await page.locator('.composer-send').click()
    await page.getByText('找不到项目文件夹').waitFor({ timeout: 5000 })
    assert.equal(await column(page).getByText('不存在').count(), 0)
  })

  check('choosing another folder from the project menu takes along only the words of the conversation being looked at', async (page) => {
    await enter(page)
    const send = async (talk, words) => {
      await row(page, talk).click()
      await titleIs(page, talk)
      await input(page).fill(words)
      await page.locator('.composer-send').click()
      await page.getByText('找不到项目文件夹').waitFor({ timeout: 5000 })
    }
    const sidebar = page.locator('.xm-sidebar')
    await sidebar.getByRole('button', { name: '首页', exact: true }).click()
    await page.locator('textarea').fill('首页写着的')
    await sidebar.getByRole('button', { name: '历史对话', exact: true }).click()
    await openTalk(page, '按供应商拆分明细')
    await page.evaluate(() => { window.homeHost.goneFolder = '进货表整理' })
    await send('合并订单与退货记录', '甲的草稿')
    await send('按供应商拆分明细', '乙的草稿')
    await projectMenu(page, '进货表整理')
    await page.getByRole('menuitem', { name: '重新选择文件夹' }).click()
    await titleIs(page, '乙的草稿')
    assert.equal(await input(page).inputValue(), '乙的草稿')
    // 前面两次都没发成，新对话里的等客户自己发。
    assert.deepEqual([(await calls(page, 'create')).length, (await calls(page, 'send')).length], [1, 2])
    // 项目已经换到新文件夹了，不再说它不存在；另一条没发出去的原样留在它自己那里，点它旁边的按钮才带走。
    const moved = folder(page, '进货表整理（新）')
    await moved.waitFor()
    assert.equal(await column(page).getByText('不存在').count(), 0)
    await row(page, '合并订单与退货记录').click()
    await page.locator('.conversation-turn', { hasText: '甲的草稿' }).getByText('找不到项目文件夹').waitFor()
    // 首页写着的是另一件事，没有混进来，也没有丢。
    await column(page).getByRole('button', { name: '新建对话' }).click()
    assert.equal(await input(page).inputValue(), '首页写着的')
  })

  check('without a conversation of that project open, choosing another folder leaves every unsent message where it is', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await page.evaluate(() => { window.homeHost.goneFolder = '进货表整理' })
    await input(page).fill('甲的草稿')
    await page.locator('.composer-send').click()
    await page.getByText('找不到项目文件夹').waitFor({ timeout: 5000 })
    await column(page).getByRole('button', { name: '新建对话' }).click()
    await titleIs(page, '新建对话')
    await projectMenu(page, '进货表整理')
    await page.getByRole('menuitem', { name: '重新选择文件夹' }).click()
    await page.locator('.tool-start-folder', { hasText: '进货表整理（新）' }).waitFor()
    assert.equal(await input(page).inputValue(), '')
    await row(page, '按供应商拆分明细').click()
    await page.locator('.conversation-turn', { hasText: '甲的草稿' }).getByText('找不到项目文件夹').waitFor()
  })

  check('a conversation without a folder of its own goes on in one the customer chooses, words and all', async (page) => {
    await enter(page)
    await openTalk(page, '把这张表转成 Excel')
    await page.evaluate(() => { window.homeHost.goneFolder = '默认工作区' })
    await input(page).fill('再加一列合计')
    await page.locator('.composer-send').click()
    await page.getByText('找不到默认工作文件夹').waitFor({ timeout: 5000 })
    // 这一组不是哪个项目，不说它不存在。
    assert.equal(await column(page).getByText('不存在').count(), 0)
    await page.getByRole('button', { name: '选择文件夹', exact: true }).click()
    await titleIs(page, '再加一列合计')
    assert.equal(await input(page).inputValue(), '再加一列合计')
    assert.deepEqual([(await calls(page, 'reselect')).length, (await calls(page, 'select-folder')).length], [0, 1])
    await folder(page, '网店').locator('.tool-talk', { hasText: '再加一列合计' }).waitFor({ timeout: 5000 })
  })

  check('searching in the column finds a conversation by name or by project and opens it', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await column(page).getByRole('button', { name: '搜索对话' }).click()
    await page.keyboard.type('陶艺')
    await column(page).getByText('搜索结果').waitFor()
    assert.equal(await column(page).locator('.tool-talk').count(), 8)
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('手机上按钮')
    await page.waitForFunction(() => document.querySelectorAll('.tool-column .tool-talk').length === 1)
    await page.keyboard.press('Enter')
    await titleIs(page, '手机上按钮太小')
    await column(page).getByRole('button', { name: '取消搜索' }).click()
    await folder(page, '陶艺课网站').locator('[aria-current="page"]').waitFor()
  })

  check('a list that cannot be read says so and comes back on request, with the conversation still usable beside it', async (page) => {
    await enter(page, { query: '&lists=refused' })
    await openTalk(page, '按供应商拆分明细')
    await column(page).getByRole('alert').getByText('对话读取失败').waitFor({ timeout: 5000 })
    await titleIs(page, '按供应商拆分明细')
    await page.evaluate(() => { window.homeHost.refuseLists = false })
    await column(page).getByRole('button', { name: '重新读取' }).click()
    await row(page, '按供应商拆分明细').locator('[aria-current="page"]').waitFor()
  })

  check('a tool that is not installed any more still lists its conversations on this computer', async (page) => {
    await enter(page)
    await page.evaluate(() => window.homeHost.setCodexInstalled(false))
    // 换个账号登录，用得了的名单里从头就没有 Codex。
    await page.evaluate(() => { window.homeHost.signIn(8) })
    await page.locator('.composer-model-bar .model, .xm-sidebar').first().waitFor()
    await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话', exact: true }).click()
    await openTalk(page, '按供应商拆分明细')
    await titleIs(page, '按供应商拆分明细')
    await row(page, '按供应商拆分明细').locator('[aria-current="page"]').waitFor({ timeout: 5000 })
    assert.ok((await folders(page)).includes('陶艺课网站'))
  })

  check('a failed read keeps its way out while searching, and a list that could not be refreshed says so', async (page) => {
    await enter(page, { query: '&lists=refused' })
    await openTalk(page, '按供应商拆分明细')
    const problem = column(page).getByRole('alert')
    await problem.getByText('对话读取失败').waitFor({ timeout: 5000 })
    await problem.getByText('对话列表读不出来').waitFor()
    await column(page).getByRole('button', { name: '搜索对话' }).click()
    await page.keyboard.type('陶艺')
    assert.equal(await column(page).getByText('正在搜索').count(), 0)
    await page.evaluate(() => { window.homeHost.refuseLists = false })
    await problem.getByRole('button', { name: '重新读取' }).click()
    await page.waitForFunction(() => document.querySelectorAll('.tool-column .tool-talk').length === 8)
    await column(page).getByRole('button', { name: '取消搜索' }).click()
    // 同一个人重新登录，这一栏没刷新成功：旧的还在，说清楚，能再读。
    await page.evaluate(() => { window.homeHost.refuseLists = true; window.homeHost.signIn(7) })
    await problem.getByText('对话未能更新').waitFor({ timeout: 5000 })
    await row(page, '按供应商拆分明细').waitFor()
    await page.evaluate(() => { window.homeHost.refuseLists = false })
    await problem.getByRole('button', { name: '重新读取' }).click()
    await problem.waitFor({ state: 'detached' })
    await row(page, '按供应商拆分明细').waitFor()
  })

  check('a conversation that is created after the customer went elsewhere does not pull them back', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await column(page).getByRole('button', { name: '新建对话' }).click()
    await page.evaluate(() => { window.homeHost.holdCreate = true })
    await input(page).fill('先发这一句')
    await page.locator('.composer-send').click()
    await page.waitForFunction(() => window.homeHost.calls.some(([name]) => name === 'create'))
    await row(page, '导出客户名单').click()
    await titleIs(page, '导出客户名单')
    await page.evaluate(() => window.homeHost.releaseCreate())
    // 那一条照样建好、列出来，人还留在正看着的这条。
    await row(page, '先发这一句').waitFor({ timeout: 5000 })
    await page.waitForFunction(() => window.homeHost.calls.some(([name]) => name === 'send'))
    assert.equal(await title(page).textContent(), '导出客户名单')
  })

  check('a folded column stays folded on the next visit, with the way back beside the title', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await column(page).getByRole('button', { name: '收起侧栏' }).click()
    await column(page).waitFor({ state: 'hidden' })
    await page.locator('.xm-page-header').getByRole('button', { name: '返回历史对话' }).click()
    await openTalk(page, '导出客户名单')
    await titleIs(page, '导出客户名单')
    assert.equal(await column(page).isVisible(), false)
    await page.locator('.xm-page-header').getByRole('button', { name: '展开侧栏' }).click()
    await row(page, '导出客户名单').waitFor()
  })

  check('the column and the page beside it fit the smallest window in light and dark', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    for (const [width, height, theme] of [[960, 560, 'light'], [853, 498, 'light'], [853, 498, 'dark']]) {
      await page.setViewportSize({ width, height })
      await page.evaluate((wanted) => { for (const root of document.querySelectorAll('.xm-app')) root.dataset.theme = wanted }, theme)
      for (const go of [() => row(page, '按供应商拆分明细').click(), () => column(page).getByRole('button', { name: '新建对话' }).click()]) {
        await go()
        const problems = await page.evaluate(() => {
          const reach = (element) => {
            const box = element.getBoundingClientRect()
            return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
          }
          const issues = document.documentElement.scrollWidth > innerWidth ? ['scrolls sideways'] : []
          for (const selector of ['.composer-send', '.composer-add', '.tool-column-native', '.tool-switcher', '.tool-start-folder']) {
            const element = document.querySelector(selector)
            if (element && !reach(element)) issues.push(`cannot reach ${selector}`)
          }
          return issues
        })
        assert.deepEqual(problems, [], `${width}x${height} ${theme} ${await title(page).textContent()}`)
      }
    }
  })
}
