import assert from 'node:assert/strict'

/** 保留正式页面的未保存提示、写入队列和账号范围，只用假数据代替主程序。 */
function installDraftHost(phase) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const service = (methods) => new Proxy(methods, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '未接入' } })) })
  const sample = () => import('/xingmang/panels/fixtures/bots.ts')
  let draft
  let saved = null
  window.draftCalls = []
  const bots = service({
    subscribe: quiet,
    getOverview: async () => {
      const data = await sample()
      draft ??= { ...data.allowedDraft, phase, ...(phase === 'failed' && { failedAt: 'trying', failureMessage: '试运行未完成' }) }
      return ok({ ...data.overview, draft })
    },
    getCompanion: async () => ok((await sample()).salesDoneBot),
    getRequestDraft: async () => window.readFailed
      ? { ok: false, error: { code: 'UNAVAILABLE', customerMessage: '暂时无法读取' } }
      : ok(saved),
    saveRequestDraft: async ({ text }) => {
      if (/[\r\n]/.test(text)) throw new Error('multi-line request')
      saved = text || null
      return ok(null)
    },
    updateDraft: async ({ revision, selectedFileIds, addSite, ...change }) => {
      if (revision !== draft.revision) throw new Error('stale edit')
      const files = selectedFileIds ? draft.files.map(file => ({ ...file, selected: selectedFileIds.includes(file.fileId) })) : draft.files
      const sites = addSite ? [...draft.sites, { siteId: 'sample', name: '样例网站', address: addSite }] : draft.sites
      draft = { ...draft, ...change, files, sites, revision: revision + 1 }
      return ok(draft)
    },
    discardDraft: async () => {
      window.draftCalls.push('discard')
      return ok(null)
    },
    describeDraft: async ({ request }) => {
      window.draftCalls.push(request)
      return ok({ ...draft, draftId: 'another', phase: 'writing', request })
    },
  })
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ subscribe: quiet, getSession: async () => ok((await import('/xingmang/panels/host/fake-bridge.ts')).createFakeSession()) }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }) }),
    domains: { list: async () => ok({ ready: ['bots'], failed: [] }), forSession: () => ({ bots }) },
  }
}

export default function register({ check, open, visit }) {
  const button = (page, name) => page.getByRole('button', { name, exact: true })

  check('keep edits when cancelling custom instructions and reopen the exact text', async (page) => {
    await open('设置_对话偏好', '.settings-page')
    const dialog = page.getByRole('dialog', { name: '自定义指令' })
    const text = '写之前先说明\n  第二行仍保留空格  '
    await button(page, '编辑').click()
    await dialog.getByRole('textbox').fill(text)
    await button(dialog, '取消').click()
    await button(page, '编辑').click()
    assert.equal(await dialog.getByRole('textbox').inputValue(), text)
    await dialog.getByRole('textbox').fill('')
    await button(dialog, '取消').click()
    await button(page, '编辑').click()
    assert.equal(await dialog.getByRole('textbox').inputValue(), '')
  })

  for (const [name, scene, ready, label, example] of [
    ['the first bot', '应用7_Bot_首次打开', '.bots-page', '描述 Bot 的任务', '每天生成 10 道口算题'],
    ['a new bot', '应用7_Bot_新建1描述需求', '.bots-page', '描述 Bot 的任务', '每月 1 日汇总支出'],
    ['a new group chat', '应用3_AI群聊_1新建', '.group-chat-main', '输入你的需求', '为花店制作官网'],
  ]) {
    check(`keep edits when choosing an example in ${name}`, async (page) => {
      await open(scene, ready)
      const input = page.getByRole('textbox', { name: label })
      const shortcut = button(page, example)
      await input.fill('先核对我手写的甲乙两项')
      if (await shortcut.isVisible() && await shortcut.isEnabled()) await shortcut.click()
      assert.equal(await input.inputValue(), '先核对我手写的甲乙两项')
      await input.fill('')
      await shortcut.click()
      assert.equal(await input.inputValue(), example)
      assert.equal(await page.locator('.xm-toast').count(), 0)
    })
  }

  function withBot(name, phase, run) {
    check('keep edits ' + name, async (shared) => {
      await open('应用7_Bot_全部Bot', '.bots-page')
      const origin = new URL(shared.url()).origin
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      try {
        await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        await page.addInitScript(installDraftHost, phase)
        await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
        await page.locator('.xm-sidebar').getByRole('button', { name: /^Bot/ }).first().click()
        await page.locator('.bots-entry').first().waitFor()
        await run(page)
      } finally {
        await page.close()
      }
    })
  }

  withBot('on Escape while changing a bot memory, including during composition', 'configuring', async (page) => {
    await page.locator('.bots-entry', { hasText: '销售对账' }).click()
    await button(page, '添加记忆').click()
    const input = page.getByRole('textbox', { name: '添加记忆' })
    await input.fill('记得保留标题')
    await input.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true })))
    assert.equal(await input.count(), 1)
    assert.equal(await page.getByRole('dialog').count(), 0)
    await input.press('Escape')
    const question = page.getByRole('dialog', { name: '有没保存的内容' })
    await button(question, '继续编辑').click()
    assert.equal(await input.inputValue(), '记得保留标题')
    await input.fill('')
    await input.press('Escape')
    assert.equal(await input.count(), 0)
  })

  for (const phase of ['configuring', 'failed']) {
    withBot('when returning from a new description while ' + phase, phase, async (page) => {
      const calls = () => page.evaluate(() => window.draftCalls)
      const name = page.getByRole('textbox', { name: '名称', exact: true })
      const edit = button(page, '重新描述')
      const dialog = page.getByRole('dialog', { name: '重新描述' })
      const box = dialog.getByRole('textbox', { name: '描述 Bot 的任务' })
      await button(page, '新建 Bot').click()
      await name.fill('周三的表')
      await button(page, '推后 30 分钟').click()
      const file = page.getByRole('checkbox', { name: /进货价/ })
      await file.click()
      await page.getByRole('switch', { name: '允许访问网页' }).click()
      await page.getByRole('textbox', { name: '添加网站' }).fill('https://example.org')
      await button(page, '添加').click()
      await button(page, '移除 样例网站').waitFor()
      await edit.click()
      assert.deepEqual(await calls(), [])
      await box.waitFor()
      await page.waitForFunction(() => !document.querySelector('[aria-label="描述 Bot 的任务"]').readOnly)
      assert.equal(await box.inputValue(), '每天 21:30 汇总销售表')
      await box.fill('改为周三生成')
      await box.press('Enter')
      assert.deepEqual(await calls(), [])
      await button(dialog, '返回原配置').click()
      assert.equal(await name.inputValue(), '周三的表')
      assert.equal(await file.isChecked(), true)
      await button(page, '全部 Bot').click()
      await button(page, '新建 Bot').click()
      assert.equal(await name.inputValue(), '周三的表')
      assert.equal(await file.isChecked(), true)
      assert.equal(await page.getByText('22:00', { exact: true }).count(), 1)
      assert.equal(await button(page, '移除 样例网站').count(), 1)
      await page.evaluate(() => { window.readFailed = true })
      await edit.click()
      await button(dialog, '重新读取').waitFor()
      assert.equal(await box.isEditable(), false)
      assert.equal(await button(dialog, '重新生成').isDisabled(), true)
      await page.evaluate(() => { window.readFailed = false })
      await button(dialog, '重新读取').click()
      await page.waitForFunction(() => document.querySelector('[aria-label="描述 Bot 的任务"]')?.value === '改为周三生成')
      assert.deepEqual(await calls(), [])
      assert.match(await dialog.innerText(), /替换.*无法恢复/)
      const bounds = await dialog.boundingBox()
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 960 && bounds.y + bounds.height <= 560)
      await button(dialog, '重新生成').click()
      await page.getByText('正在生成配置', { exact: true }).waitFor()
      assert.deepEqual(await calls(), ['改为周三生成'])
    })
  }
}
