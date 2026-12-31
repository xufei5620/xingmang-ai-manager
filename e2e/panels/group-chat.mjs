import assert from 'node:assert/strict'

/** 正式窗口接假主程序。新建和追问的回话都可以留到切完页再给。 */
function installGroupChatHost(withGroup = false) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入' } })) })
  const sample = () => import('/xingmang/panels/fixtures/group-chat.ts')
  const groups = []
  const ready = withGroup && sample().then(({ groupChatFixtures }) => groups.push(groupChatFixtures.done.groups[0]))
  const drafts = new Map()
  window.groupStarts = []
  window.groupFollowUps = []
  window.groupRetries = []
  const calls = window.groupActions = []
  const listeners = new Set()
  window.groupActivity = []
  window.removeQuestionGroup = (groupId) => {
    for (const listener of listeners) listener({ type: 'group-removed', sessionRevision: 1, groupId })
  }
  const groupChat = service({
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    async getSnapshot() {
      await ready
      if (location.search === '?balance-failure' && !groups.length) {
        const [group] = (await sample()).groupChatFixtures.failed.groups
        const failure = { code: 'INSUFFICIENT_BALANCE', customerMessage: '余额不足', retryable: true }
        // The sidebar and page can both request the initial snapshot before the import resolves.
        groups[0] ??= { ...group, members: group.members.map((member) => member.state === 'failed' ? { ...member, failure } : member) }
      }
      if (location.search === '?adopt-others' && !groups.length) {
        const { groupChatFixtures, groupChatUndrawnFixtures } = await sample()
        const [group] = groupChatUndrawnFixtures.awaiting.groups
        const claude = groupChatFixtures.done.groups[0].members.find(member => member.providerId === 'claude')
        const codex = group.members.find(member => member.providerId === 'codex')
        const pendingRequest = { ...codex.pendingRequest, approval: { ...codex.pendingRequest.approval, kind: 'command', files: [], command: 'ls', aiPurpose: '查看页面文件' } }
        groups[0] ??= { ...group, members: [claude, { ...codex, pendingRequest, activity: '正在运行命令' }] }
      }
      if (location.search === '?two-versions' && !groups.length) {
        const [group] = (await sample()).groupChatUndrawnFixtures.versionRounds.groups
        groups[0] ??= { ...group, members: group.members.map((member) => member.providerId === 'codex' ? { ...member, state: 'stopped' } : member) }
      }
      return ok({ lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, groups: [...groups], unreadable: 0 })
    },
    respond: async (input) => {
      calls.push(input)
      const [claude, codex] = groups[0].members
      groups[0] = { ...groups[0], members: [claude, { ...codex, state: 'running', activity: '已拒绝，等待 AI 回复', pendingRequest: null }] }
      return ok(groups[0])
    },
    selectVersion: async ({ groupId, providerId, version }) => {
      const index = groups.findIndex((group) => group.groupId === groupId)
      const members = groups[index].members.map((member) => {
        if (member.providerId !== providerId) return member
        const preview = member.state === 'stopped' ? { unfinishedFromVersion: 2, replacePreviewId: 'abcd1234ef56' } : {}
        return { ...member, ...preview, currentVersion: version }
      })
      groups[index] = { ...groups[index], members }
      return ok(groups[index])
    },
    previewAdoption: async (input) => {
      // 停下的那一家有两版，读清单要等测试放行。
      if (location.search === '?two-versions') {
        calls.push(input.version)
        await new Promise((resolve) => { window.finishAdoptionPreview = resolve })
      }
      return ok({ ...input, folderName: '花店', previewId: 'abcdef012345', added: ['index.html'], modified: [], conflicts: [], deletions: [] })
    },
    adopt: async () => {
      groups[0] = { ...groups[0], adoption: { providerId: 'claude', version: 1, stopOthersId: '012345abcdef' } }
      return ok(groups[0])
    },
    stop: async (input) => {
      calls.push(input)
      const [claude, codex] = groups[0].members
      groups[0] = { ...groups[0], members: [claude, { ...codex, state: 'stopped', pendingRequest: null, activity: null }] }
      return ok({ group: groups[0], stopped: ['codex'], unconfirmed: [] })
    },
    resume: async (input) => { window.groupRetries.push(input); return ok(groups[0]) },
    // 放在页面外面，重开页面就像重开星芒。
    readStartDraft: async () => ok(JSON.parse(sessionStorage.getItem('group-start-draft') ?? 'null')),
    async saveStartDraft(input) {
      if (input.text || input.attachments.length) sessionStorage.setItem('group-start-draft', JSON.stringify(input))
      else sessionStorage.removeItem('group-start-draft')
      return ok(null)
    },
    listFollowUpDrafts: async () => ok(structuredClone([...drafts.values()])),
    async saveFollowUpDraft(input) {
      if (input.text || input.attachments.length) drafts.set(input.groupId, structuredClone(input))
      else drafts.delete(input.groupId)
      return ok(null)
    },
    chooseImages: async () => ok({ images: [{ attachmentId: 'picture2', name: '门头.png', kind: 'image', sizeBytes: 3 }] }),
    async followUp(input) {
      window.groupFollowUps.push(input)
      await new Promise((resolve) => { window.finishGroupFollowUp = resolve })
      if (drafts.get(input.groupId)?.clientRequestId === input.clientRequestId) drafts.delete(input.groupId)
      return ok(groups.find((group) => group.groupId === input.groupId))
    },
    listMembers: async () => ok((await sample()).groupChatMembers),
    listFolders: async () => ok([{ folderId: 'flower-shop', name: '花店' }]),
    inspectFolder: async ({ folderId }) => ok((await sample()).groupChatInspections[folderId]),
    readAnswers: async ({ groupId }) => ok(groups.find((group) => group.groupId === groupId)),
    start: async (input) => {
      window.groupStarts.push(input)
      // 先在页面里备好回话，测试只同步放行这一笔，避免跨页面求值等待临时的导入 Promise。
      const [group] = (await sample()).groupChatFixtures.preparing.groups
      return new Promise((resolve) => {
        window.finishGroupStart = (accepted) => {
          delete window.finishGroupStart
          if (!accepted) return resolve({ ok: false, error: { code: 'STORAGE_FAILED', customerMessage: '发送失败，请重试' } })
          groups.push(group)
          sessionStorage.removeItem('group-start-draft')
          resolve(ok(group))
        }
      })
    },
  })
  window.xingmangUi = {
    window: service({
      subscribe: quiet,
      getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }),
      reportReady: async ({ busy }) => { window.groupActivity.push(busy); return ok({ recorded: true }) },
    }),
    account: service({ subscribe: quiet, getSession: async () => ok((await import('/xingmang/panels/host/fake-bridge.ts')).createFakeSession()) }),
    billing: service({ subscribe: quiet, topup: service({}) }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }) }),
    domains: { list: async () => ok({ ready: location.search === '?balance-failure' ? ['groupChat', 'payments'] : ['groupChat'], failed: [] }), forSession: () => ({ groupChat, payments: service({ subscribe: quiet }) }) },
  }
}

export default function register({ check, open, visit }) {
  const openGroupChat = (scenario) => open(`应用3_AI群聊_${scenario}`, '.group-chat-main')

  async function visitGroupHost(page, shared, withGroup = false, search = '') {
    const origin = new URL(shared.url()).origin
    await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    await page.addInitScript(installGroupChatHost, withGroup)
    await visit(page, `/xingmang/panels/host/index.html${search}`, '.xm-sidebar')
  }

  check('group question drafts stay with each member when switching prompts and leaving the page', async (shared) => {
    await openGroupChat('1新建')
    const page = await shared.context().browser().newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      await visitGroupHost(page, shared)
      await page.evaluate(async () => {
        const { groupChat } = window.xingmangUi.domains.forSession()
        const [base] = (await import('/xingmang/panels/fixtures/group-chat.ts')).groupChatUndrawnFixtures.awaiting.groups
        const initial = await groupChat.getSnapshot()
        const members = base.members.slice(0, 2).map((member, index) => ({
          ...member, displayName: index ? '乙' : '甲',
          pendingRequest: {
            ...member.pendingRequest, kind: 'question', requestId: 'same-id',
            questions: [{ id: 'cover', question: '哪张做封面？', options: [] }],
          },
        }))
        const group = { ...base, presentation: 'answers', members }
        window.questionGroupId = group.groupId
        groupChat.getSnapshot = async () => ({ ok: true, data: { ...initial.data, groups: [group] } })
        groupChat.readAnswers = async () => ({ ok: true, data: group })
      })
      const sidebar = page.locator('.xm-sidebar')
      async function enter() {
        await sidebar.getByRole('button', { name: /^AI 群聊/ }).click()
        await page.locator('.group-chat-entry').click()
        await page.locator('.group-chat-prompt').waitFor()
      }
      async function answerOf(name) {
        await page.getByRole('button', { name: '查看 ' + name + ' 的请求' }).click()
        return page.getByRole('region', { name: name + ' 待确认' }).getByRole('textbox')
      }
      await enter()
      await (await answerOf('甲')).fill('用合影')
      const other = await answerOf('乙')
      assert.equal(await other.inputValue(), '')
      await other.fill('用风景')
      assert.equal(await (await answerOf('甲')).inputValue(), '用合影')
      await sidebar.getByRole('button', { name: '首页', exact: true }).click()
      await page.locator('.group-chat-main').waitFor({ state: 'detached' })
      await enter()
      assert.equal(await (await answerOf('乙')).inputValue(), '用风景')
      assert.deepEqual(await page.evaluate(() => window.groupActions), [])
      await sidebar.getByRole('button', { name: '首页', exact: true }).click()
      await page.locator('.group-chat-main').waitFor({ state: 'detached' })
      await page.evaluate(() => window.removeQuestionGroup('other'))
      assert.deepEqual(await page.evaluate(() => window.groupActivity), [false, true])
      await page.evaluate(() => window.removeQuestionGroup(window.questionGroupId))
      assert.deepEqual(await page.evaluate(() => window.groupActivity), [false, true, false])
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })

  check('a group approval identifies the task and adoption lets the customer stop only its peers', async (shared) => {
    await openGroupChat('1新建')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await visitGroupHost(page, shared, false, '?adopt-others')
      await page.locator('.xm-sidebar').getByRole('button', { name: /^AI 群聊/ }).click()
      await page.locator('.group-chat-entry').click()
      const owner = page.locator('.group-chat-prompt-owner')
      await owner.waitFor()
      assert.match(await owner.textContent(), /Codex.*为花店制作官网/)
      const prompt = page.getByRole('region', { name: 'Codex 待确认' })
      await prompt.getByText('查看页面文件', { exact: false }).first().waitFor()
      // 跟真实点击一样等过审批卡刚出现的半秒。
      await page.waitForTimeout(550)
      await prompt.getByRole('button', { name: '拒绝' }).click()
      const codex = page.locator('.group-chat-card[data-provider="codex"]')
      await codex.getByText('已拒绝，等待 AI 回复').waitFor()
      const calls = () => page.evaluate(() => window.groupActions)
      assert.equal((await calls())[0].response.decision, 'deny')
      await page.getByRole('button', { name: '采用此版本', exact: true }).click()
      await page.getByRole('dialog').getByRole('button', { name: '写入', exact: true }).click()
      const stop = page.locator('.xm-toast').getByRole('button', { name: '停下其他 AI' })
      await stop.waitFor()
      const undo = page.locator('.xm-toast').getByRole('button', { name: '撤销', exact: true })
      assert.equal(await undo.isVisible(), true)
      const [left, right] = await Promise.all([stop.boundingBox(), undo.boundingBox()])
      assert.ok(left.x + left.width < right.x && right.x + right.width <= 960 && right.y + right.height <= 560)
      assert.equal((await calls()).length, 1)
      await stop.click()
      await codex.getByText('已停止', { exact: true }).waitFor()
      assert.deepEqual((await calls()).slice(1), [{ groupId: 'a1b2c3d4e5f6', afterAdoption: '012345abcdef' }])
      await page.locator('.group-chat-card.featured[data-provider="claude"]').waitFor()
    } finally {
      await page.close()
    }
  })

  check('selecting an older version on a stopped card asks before replacing unfinished work', async (shared) => {
    await openGroupChat('5已完成')
    const page = await shared.context().browser().newPage({ viewport: { width: 1280, height: 800 } })
    try {
      await visitGroupHost(page, shared, false, '?two-versions')
      await page.locator('.xm-sidebar').getByRole('button', { name: 'AI 群聊' }).click()
      await page.locator('.group-chat-entry').first().click()
      const card = page.locator('.group-chat-card[data-provider="codex"]')
      await card.getByRole('radio', { name: '版本 1' }).click()
      await card.getByRole('button', { name: '采用第 1 版' }).waitFor()
      const draft = '给这一版换个标题'
      const input = page.getByPlaceholder('补充修改要求')
      await input.fill(draft)
      await input.press('Enter')
      const dialog = page.getByRole('dialog', { name: '换回旧版并发送' })
      await page.waitForFunction(() => window.groupFollowUps.length || document.querySelector('[role="dialog"]'))
      assert.deepEqual(await page.evaluate(() => window.groupFollowUps), [])
      assert.match(await dialog.innerText(), /Codex 的第 1 版/)
      await dialog.getByRole('button', { name: '取消' }).click()
      await dialog.waitFor({ state: 'detached' })
      assert.equal(await input.inputValue(), draft)
      assert.match(await card.locator('.group-chat-strip').innerText(), /仅预览第 1 版.*在第 2 版上/)
      assert.deepEqual(await page.evaluate(() => window.groupFollowUps), [])
      await input.press('Enter')
      await dialog.getByRole('button', { name: '换回旧版并发送' }).click()
      await page.waitForFunction(() => window.finishGroupFollowUp)
      const sent = await page.evaluate(() => window.groupFollowUps)
      assert.equal(sent.length, 1)
      assert.equal(sent[0].text, draft)
      assert.ok(sent[0].providerIds.includes('codex'))
      assert.deepEqual(sent[0].replacePreviewIds, ['abcd1234ef56'])
      await page.evaluate(() => window.finishGroupFollowUp())
    } finally {
      await page.close()
    }
  })

  check('switching versions while the file list is read adopts what was clicked last', async (shared) => {
    await openGroupChat('5已完成')
    const page = await shared.context().browser().newPage({ viewport: { width: 1280, height: 800 } })
    try {
      await visitGroupHost(page, shared, false, '?two-versions')
      await page.locator('.xm-sidebar').getByRole('button', { name: 'AI 群聊' }).click()
      await page.locator('.group-chat-entry').first().click()
      const card = page.locator('.group-chat-card[data-provider="codex"]')
      const dialog = page.getByRole('dialog')
      const finish = () => page.evaluate(() => { const done = window.finishAdoptionPreview; delete window.finishAdoptionPreview; done() })
      await card.getByRole('radio', { name: '版本 2' }).click()
      await card.getByRole('button', { name: '采用第 2 版' }).click()
      await page.waitForFunction(() => window.finishAdoptionPreview)
      await card.getByRole('radio', { name: '版本 1' }).click()
      // 切走以后，先点的那一版读完了也不弹出来。
      await finish()
      await page.waitForTimeout(100)
      assert.equal(await dialog.count(), 0)
      await card.getByRole('button', { name: '采用第 1 版' }).click()
      await page.waitForFunction(() => window.finishAdoptionPreview)
      await finish()
      await dialog.getByRole('heading', { name: '将 Codex 的第 1 版写入“花店”', exact: true }).waitFor()
      assert.deepEqual(await page.evaluate(() => window.groupActions), [2, 1])
    } finally {
      await page.close()
    }
  })

  check('leaving the group chat takes the adoption notice away and the card can still stop the other AI', async (shared) => {
    await openGroupChat('1新建')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await page.addInitScript(installGroupChatHost)
      await visit(page, '/xingmang/panels/host/index.html?adopt-others', '.xm-sidebar')
      const sidebar = page.locator('.xm-sidebar')
      const entry = sidebar.getByRole('button', { name: /^AI 群聊/ })
      await entry.click()
      await page.locator('.group-chat-entry').click()
      const prompt = page.getByRole('region', { name: 'Codex 待确认' })
      await prompt.getByText('查看页面文件', { exact: false }).first().waitFor()
      await page.waitForTimeout(550)
      await prompt.getByRole('button', { name: '拒绝' }).click()
      await page.getByRole('button', { name: '采用此版本', exact: true }).click()
      await page.getByRole('dialog').getByRole('button', { name: '写入', exact: true }).click()
      const stop = page.locator('.xm-toast').getByRole('button', { name: '停下其他 AI' })
      await stop.waitFor()
      // 离开后这一页的操作都不算数了，按钮不能还留着让人以为停下了。
      await sidebar.getByRole('button', { name: '首页', exact: true }).click()
      await page.locator('.group-chat-main').waitFor({ state: 'detached' })
      await stop.waitFor({ state: 'detached' })
      await entry.click()
      await page.locator('.group-chat-entry').click()
      const codex = page.locator('.group-chat-card[data-provider="codex"]')
      await codex.getByRole('button', { name: /停止/ }).click()
      await codex.getByText('已停止', { exact: true }).waitFor()
      const calls = await page.evaluate(() => window.groupActions)
      assert.deepEqual(calls.slice(1), [{ groupId: 'a1b2c3d4e5f6', providerId: 'codex' }])
    } finally {
      await page.close()
    }
  })

  check('recharge from a failed member opens billing without resending the group request', async (shared) => {
    await openGroupChat('1新建')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await page.addInitScript(installGroupChatHost)
      await visit(page, '/xingmang/panels/host/index.html?balance-failure', '.xm-sidebar')
      await page.locator('.xm-sidebar').getByRole('button', { name: /^AI 群聊/ }).click()
      await page.locator('.group-chat-entry').click()
      const member = page.locator('.group-chat-card').filter({ hasText: '余额不足' })
      await member.getByRole('button', { name: '充值', exact: true }).click()
      const settings = page.getByRole('dialog', { name: '设置' })
      await settings.locator('[aria-current="page"]').filter({ hasText: '余额充值' }).waitFor()
      await page.keyboard.press('Escape')
      await settings.waitFor({ state: 'hidden' })
      await member.getByRole('button', { name: '重试', exact: true }).waitFor()
      assert.deepEqual(await page.evaluate(() => [...window.groupStarts, ...window.groupRetries, ...window.groupFollowUps]), [])
    } finally {
      await page.close()
    }
  })

  for (const away of [false, true]) {
    check(`a group start survives leaving the page when the answer comes ${away ? 'while away' : 'after returning'}`, async (shared) => {
      await openGroupChat('1新建')
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      try {
        await visitGroupHost(page, shared)
        const sidebar = page.locator('.xm-sidebar')
        const entry = sidebar.getByRole('button', { name: /^AI 群聊/ })
        const leave = async () => {
          await sidebar.getByRole('button', { name: '首页', exact: true }).click()
          await page.locator('.group-chat-main').waitFor({ state: 'detached' })
        }
        const input = page.getByPlaceholder('输入你的需求')
        const send = page.locator('.group-chat-new .composer-send')
        const folder = page.locator('.group-chat-folder-button')
        const sending = page.getByText('正在发送', { exact: true })
        const starts = () => page.evaluate(() => window.groupStarts)
        await entry.click()
        await input.fill('为花店制作官网')
        await folder.click()
        await page.getByRole('menuitemradio', { name: '花店' }).click()
        await send.click()
        await leave()
        await entry.click()
        await sending.waitFor()
        assert.equal(await input.inputValue(), '为花店制作官网')
        assert.equal(await input.isEditable(), false)
        assert.equal(await page.getByRole('checkbox', { name: 'Claude Code' }).isDisabled(), true)
        assert.equal(await send.isDisabled(), true)
        await input.dispatchEvent('keydown', { key: 'Enter' })
        assert.equal((await starts()).length, 1)

        // 失败后能用原先的内容和编号再发。客户离开时，不让回话把人拉回群聊。
        for (const accepted of [false, true]) {
          if (away) await leave()
          await page.waitForFunction(() => typeof window.finishGroupStart === 'function')
          await page.evaluate((success) => window.finishGroupStart(success), accepted)
          if (away) {
            assert.equal(await page.locator('.group-chat-main').count(), 0)
            if (!accepted) assert.equal(await page.getByText('发送失败，请重试', { exact: true }).count(), 0)
            await entry.click()
          }
          if (accepted) break
          await page.getByText('发送失败，请重试', { exact: true }).waitFor()
          assert.equal(await input.inputValue(), '为花店制作官网')
          assert.equal(await folder.innerText(), '花店')
          assert.equal(await input.isEditable(), true)
          await input.press('Enter')
          await sending.waitFor()
        }
        await page.getByRole('heading', { name: '花店官网', exact: true }).waitFor()
        const requests = await starts()
        assert.equal(requests.length, 2)
        assert.deepEqual(requests[1], requests[0])
        await page.getByRole('button', { name: '新建群聊', exact: true }).click()
        assert.equal(await input.inputValue(), '')
      } finally {
        await page.close()
      }
    })
  }

  check('cancelling a version change after a second stop keeps the draft and sends nothing', async (shared) => {
    await openGroupChat('6已采用')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await page.addInitScript(installGroupChatHost)
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      await page.evaluate(async () => {
        const { groupChat } = window.xingmangUi.domains.forSession()
        const [group] = (await import('/xingmang/panels/fixtures/group-chat.ts')).groupChatUndrawnFixtures.versionRounds.groups
        const initial = await groupChat.getSnapshot()
        const snapshot = (state, replacePreviewId) => ({
          ...group, adoption: { providerId: 'codex', version: 2 },
          members: group.members.map(member => member.providerId === 'codex'
            ? { ...member, state, hasProgress: true, currentVersion: 1, unfinishedFromVersion: 2, replacePreviewId }
            : member),
        })
        let current = snapshot('stopped', 'aaaabbbbcccc')
        groupChat.getSnapshot = async () => ({ ok: true, data: { ...initial.data, groups: [current] } })
        groupChat.readAnswers = async () => ({ ok: true, data: current })
        groupChat.resume = async () => {
          current = snapshot('running')
          return { ok: true, data: current }
        }
        groupChat.stop = async () => {
          current = snapshot('stopped', 'dddd11112222')
          return { ok: true, data: { group: current, stopped: ['codex'], unconfirmed: [] } }
        }
        groupChat.followUp = async (input) => {
          window.groupActions.push(input)
          return { ok: true, data: current }
        }
      })
      await page.locator('.xm-sidebar').getByRole('button', { name: /^AI 群聊/ }).click()
      await page.locator('.group-chat-entry', { hasText: '花店官网' }).click()
      const card = page.locator('.group-chat-card.featured')
      const resume = card.getByRole('button', { name: '继续', exact: true })
      await resume.click()
      await card.getByRole('button', { name: '停止 Codex' }).click()
      await resume.waitFor()
      assert.match(await card.locator('.group-chat-strip').innerText(), /仅预览第 1 版.*在第 2 版上/)
      const input = page.getByPlaceholder('继续让 Codex 修改')
      const draft = '给这版润色一下'
      await input.fill(draft)
      await input.press('Enter')
      const dialog = page.getByRole('dialog', { name: '换回旧版并发送' })
      await dialog.getByText(/Codex 的第 1 版/).waitFor()
      await dialog.getByRole('button', { name: '取消' }).click()
      await dialog.waitFor({ state: 'detached' })
      assert.equal(await input.inputValue(), draft)
      assert.deepEqual(await page.evaluate(() => window.groupActions), [])
      await input.press('Enter')
      await dialog.getByRole('button', { name: '换回旧版并发送' }).click()
      await dialog.waitFor({ state: 'detached' })
      const sent = await page.evaluate(() => window.groupActions)
      assert.equal(sent.length, 1)
      assert.equal(sent[0].text, draft)
      assert.deepEqual(sent[0].replacePreviewIds, ['dddd11112222'])
    } finally {
      await page.close()
    }
  })

  check('the host asks again after an undo expires and sends only the confirmed preview id', async (shared) => {
    await openGroupChat('6已采用')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await visitGroupHost(page, shared)
      const groupId = await page.evaluate(async () => {
        const { groupChat } = window.xingmangUi.domains.forSession()
        const [group] = (await import('/xingmang/panels/fixtures/group-chat.ts')).groupChatFixtures.adopted.groups
        const initial = await groupChat.getSnapshot()
        groupChat.getSnapshot = async () => ({ ok: true, data: { ...initial.data, groups: [group] } })
        window.undoRequests = []
        groupChat.previewUndo = async ({ groupId }) => {
          const first = window.undoRequests.length === 0
          const previewId = first ? 'aaaabbbbcccc' : 'dddd11112222'
          return { ok: true, data: {
            groupId, previewId, folderName: '花店', restore: first ? ['首页.html'] : [],
            remove: first ? ['新图.png', '样式/主题.css'] : ['样式/主题.css'], removeDirectories: ['样式'],
            kept: first ? [] : ['新图.png'], blocked: [],
          } }
        }
        groupChat.undoAdoption = async (input) => {
          window.undoRequests.push(input)
          if (window.undoRequests.length === 1) return { ok: false, error: { code: 'PREVIEW_EXPIRED', customerMessage: '文件有变化，请重新确认' } }
          return { ok: true, data: { group: { ...group, adoption: null }, restored: 1, removed: 1, removedDirectories: 1, kept: ['新图.png'], blocked: [] } }
        }
        return group.groupId
      })
      await page.locator('.xm-sidebar').getByRole('button', { name: /^AI 群聊/ }).click()
      await page.locator('.group-chat-row', { hasText: '花店官网' }).hover()
      await page.getByRole('button', { name: '更多，花店官网', exact: true }).click()
      await page.getByRole('menuitem', { name: '撤销上次写入' }).click()
      const dialog = page.getByRole('dialog')
      const confirm = dialog.getByRole('button', { name: '确认撤销', exact: true })
      const requests = () => page.evaluate(() => window.undoRequests)
      await dialog.getByRole('group', { name: '永久删除' }).getByText('新图.png').waitFor()
      assert.match(await dialog.textContent(), /文件夹空了才会删除/)
      assert.equal(await dialog.getByText('样式', { exact: true }).count(), 1)
      assert.deepEqual(await requests(), [])
      await confirm.click()
      await dialog.getByRole('group', { name: '保留当前版本' }).getByText('新图.png').waitFor()
      assert.deepEqual(await requests(), [{ groupId, previewId: 'aaaabbbbcccc' }])
      await confirm.click()
      await dialog.getByRole('heading', { name: '已撤销 1 个文件，1 个未撤销' }).waitFor()
      assert.match(await dialog.textContent(), /删除 1 个文件，清理 1 个空文件夹/)
      assert.deepEqual(await requests(), [{ groupId, previewId: 'aaaabbbbcccc' }, { groupId, previewId: 'dddd11112222' }])
    } finally {
      await page.close()
    }
  })

  check('a group follow-up accepted after returning keeps the new words and picture', async (shared) => {
    await openGroupChat('5已完成')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await visitGroupHost(page, shared, true)
      const sidebar = page.locator('.xm-sidebar')
      const entry = sidebar.getByRole('button', { name: /^AI 群聊/ })
      const composer = page.locator('.group-chat-composer')
      const input = composer.locator('textarea')
      const reopen = async () => {
        await sidebar.getByRole('button', { name: '首页', exact: true }).click()
        await composer.waitFor({ state: 'detached' })
        await entry.click()
        await input.waitFor()
      }
      await entry.click()
      await page.locator('.group-chat-entry', { hasText: '花店官网' }).click()
      await input.fill('标题放大')
      await input.press('Enter')
      await page.waitForFunction(() => typeof window.finishGroupFollowUp === 'function')
      await reopen()
      assert.equal(await input.inputValue(), '')
      await input.fill('换用这张图')
      await composer.getByRole('button', { name: '添加图片' }).click()
      const picture = composer.getByRole('button', { name: '移除 门头.png' })
      await picture.waitFor()
      assert.equal(await composer.locator('.composer-send:disabled').count(), 1)
      await page.evaluate(() => window.finishGroupFollowUp())
      await composer.locator('.composer-send:enabled').waitFor()
      await reopen()
      assert.equal(await input.inputValue(), '换用这张图')
      assert.equal(await picture.count(), 1)
      const saved = await page.evaluate(async () => (await window.xingmangUi.domains.forSession().groupChat.listFollowUpDrafts()).data)
      assert.deepEqual(saved.map(({ text, attachments }) => [text, attachments.map(({ name }) => name)]), [['换用这张图', ['门头.png']]])
      assert.deepEqual(await page.evaluate(() => window.groupFollowUps.map(({ text }) => text)), ['标题放大'])
      // 只问一家：换页回来还是那一家，按一次只交给它。
      const chosen = () => composer.locator('[role="checkbox"][aria-checked="true"]').evaluateAll((ticks) => ticks.map((tick) => tick.getAttribute('aria-label')))
      while ((await chosen()).length > 1) await composer.locator('[role="checkbox"][aria-checked="true"]').last().click()
      const only = await chosen()
      assert.equal(only.length, 1)
      await reopen()
      assert.deepEqual(await chosen(), only)
      await input.press('Enter')
      await page.waitForFunction(() => window.groupFollowUps.length === 2)
      const [everyone, one] = await page.evaluate(() => window.groupFollowUps.map(({ providerIds }) => providerIds.length))
      assert.ok(everyone > 1)
      assert.equal(one, 1)
    } finally {
      await page.close()
    }
  })

  check('a half-written new group chat is still there after the app is opened again', async (shared) => {
    await openGroupChat('1新建')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await visitGroupHost(page, shared)
      const box = page.locator('.group-chat-new')
      const show = () => page.locator('.xm-sidebar').getByRole('button', { name: /^AI 群聊/ }).click()
      const chosen = () => box.locator('[role="checkbox"][aria-checked="true"], [aria-pressed="true"]').evaluateAll((ticks) => ticks.map((tick) => tick.getAttribute('aria-label') ?? tick.textContent))
      await show()
      await box.locator('textarea').fill('给花店做官网')
      await box.getByRole('button', { name: '添加图片' }).click()
      await box.getByRole('button', { name: '移除 门头.png' }).waitFor()
      await box.locator('.group-chat-folder-button').click()
      await page.getByRole('menuitemradio', { name: /花店/ }).or(page.getByRole('menuitem', { name: /花店/ })).first().click()
      const picked = await chosen()
      await page.reload()
      await show()
      await box.getByRole('button', { name: '移除 门头.png' }).waitFor()
      assert.equal(await box.locator('textarea').inputValue(), '给花店做官网')
      assert.match(await box.locator('.group-chat-folder-button').innerText(), /花店/)
      assert.deepEqual(await chosen(), picked)
      assert.deepEqual(await page.evaluate(() => window.groupStarts), [])
    } finally {
      await page.close()
    }
  })

  check('every group chat state fits a 960x560 window with its buttons in reach', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    for (const scenario of ['1新建', '2文件夹过大', '2含密钥文件', '3准备文件', '4进行中', '5已完成', '6已采用', '7文件冲突', '8撤销结果', '仅提问', '全屏查看']) {
      await openGroupChat(scenario)
      const result = await page.evaluate(() => {
        // 并排的卡片本来就要横着滑，滑得到就行；别的按钮都要看得见。
        const outside = [...document.querySelectorAll('.group-chat-main button, [role="dialog"] button')].filter((button) => {
          const box = button.getBoundingClientRect()
          return box.width > 0 && !button.closest('.group-chat-cards, .group-chat-aside, .xm-scroll-view, .group-chat-preparing') && (box.left < 0 || box.right > innerWidth || box.bottom > innerHeight)
        })
        return { sideways: document.documentElement.scrollWidth > innerWidth, outside: outside.map((button) => button.textContent || button.title) }
      })
      assert.deepEqual(result, { sideways: false, outside: [] }, scenario)
    }
  })

  for (const platform of ['windows', 'macos']) {
    check(`the new group chat scrolls to the bottom of all three samples at 125% with large text on ${platform}`, async (page) => {
      // 960×560 的最小窗口，自动缩放 0.9 再乘界面大小 125%。
      await page.setViewportSize({ width: 853, height: 498 })
      await visit(page, `/xingmang/panels/preview/index.html?platform=${platform}&scenario=${encodeURIComponent('应用3_AI群聊_1新建')}`, '.group-chat-new')
      await page.evaluate(async () => {
        // 预览服务器没走打包时的大字处理，按相同的规则放大输入区和示例按钮的小字。
        document.documentElement.dataset.largeText = 'true'
        const controls = document.querySelectorAll('.group-chat-new :is(button, textarea, small, .group-chat-billing)')
        const sizes = [...controls].map((node) => [node, parseFloat(getComputedStyle(node).fontSize)])
        for (const [node, size] of sizes) if (size <= 20) node.style.fontSize = `${size + 2}px`
        await document.fonts.ready
        await Promise.all([...document.querySelectorAll('.group-chat-fan img')].map((image) => image.decode()))
      })
      // 字体加载完时按钮可能还在从原字号过渡到大字，等排版稳定再量。
      await page.waitForFunction(() => [...document.querySelectorAll('.group-chat-new button')].every((button) =>
        !button.style.fontSize || getComputedStyle(button).fontSize === button.style.fontSize))
      const main = page.locator('.group-chat-main')
      const area = await main.boundingBox()
      const middle = await main.locator('.group-chat-fan img').nth(1).boundingBox()
      assert.ok(middle.y < area.y + area.height, '第一屏要能看出下面还有示例')
      // 直接写 scrollTop 连 overflow:hidden 都能滚，必须用滚轮。
      await page.mouse.move(area.x + area.width / 2, area.y + area.height - 20)
      await page.mouse.wheel(0, 1200)
      await page.waitForFunction((bottom) => {
        return document.querySelector('.group-chat-fan img:last-child').getBoundingClientRect().bottom <= bottom + 1
      }, area.y + area.height, { timeout: 5000 })
      const cards = await main.locator('.group-chat-fan img').evaluateAll((images) => images.map((image) => image.getBoundingClientRect().toJSON()))
      assert.equal(cards.length, 3)
      for (const card of cards) {
        const fits = card.left >= area.x - 1 && card.right <= area.x + area.width + 1
          && card.top >= area.y - 1 && card.bottom <= area.y + area.height + 1
        assert.ok(card.width > 0 && card.height > 0 && fits, JSON.stringify({ area, card }))
      }
      await page.mouse.wheel(0, -1200)
      await page.waitForFunction((top) => document.querySelector('.group-chat-new h1').getBoundingClientRect().top >= top, area.y)
      await page.getByRole('button', { name: '为花店制作官网' }).click()
      assert.equal(await page.getByPlaceholder('输入你的需求').inputValue(), '为花店制作官网')
    })
  }

  check('every question asked so far can be scrolled back to, in a plain chat and beside the versions', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    async function show(name) {
      await openGroupChat('5已完成')
      await page.evaluate(async (fixtureName) => {
        const { groupChatFixtures, groupChatUndrawnFixtures } = await import('/xingmang/panels/fixtures/group-chat.ts')
        const [group] = groupChatUndrawnFixtures.versionRounds.groups
        const plain = groupChatUndrawnFixtures.rounds.groups[0]
        groupChatFixtures.done.groups[0] = { ...(fixtureName === 'versionRounds' ? group : { ...group, ...plain }), groupId: group.groupId, title: '花店官网' }
      }, name)
      await page.getByRole('button', { name: '市集海报', exact: true }).click()
      await page.locator('.group-chat-entry', { hasText: '花店官网' }).click()
    }
    const view = page.locator('.group-chat-answers .xm-scroll-view')
    const seen = (text) => page.locator('.group-chat-round').getByText(text, { exact: true }).evaluate((element) => {
      const box = element.getBoundingClientRect()
      const area = element.closest('.xm-scroll-view').getBoundingClientRect()
      return box.top >= area.top - 1 && box.bottom <= area.bottom + 1
    })
    for (const name of ['rounds', 'versionRounds']) {
      await show(name)
      if (name === 'versionRounds') {
        assert.equal(await page.locator('.group-chat-request').innerText(), '再写一句适合发朋友圈的')
        if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${name}-cards.png` })
        await page.getByRole('radio', { name: '全部问答' }).click()
      }
      await view.waitFor()
      if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${name}.png` })
      assert.equal(await seen('再写一句适合发朋友圈的'), true, `${name}: opens at the last question`)
      await view.evaluate((element) => { element.scrollTop = 0 })
      assert.equal(await seen('撰写母亲节贺卡文案'), true, `${name}: the first question is at the top`)
      assert.equal(await page.locator('.group-chat-round').nth(1).getByText('已停止').count(), 1)
      if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${name}-top.png` })
    }
    await page.getByRole('radio', { name: '成品' }).click()
    await page.locator('.group-chat-cards').waitFor()
    if (process.env.SHOT) {
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.getByRole('radio', { name: '全部问答' }).click()
      await page.screenshot({ path: `${process.env.SHOT}-wide.png` })
    }
  })

  check('the folder left behind can be restored, and what a deletion would lose is listed, in the smallest window', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openGroupChat('5已完成')
    await page.evaluate(async () => {
      const { groupChatFixtures, groupChatUndrawnFixtures } = await import('/xingmang/panels/fixtures/group-chat.ts')
      const [group] = groupChatUndrawnFixtures.earlierFolder.groups
      const unrestoredFiles = Array.from({ length: 40 }, (_, index) => `页面/第 ${index + 1} 页.html`)
      groupChatFixtures.done.groups[0] = { ...group, earlierFolder: { ...group.earlierFolder, unrestoredFiles } }
    })
    await page.getByRole('button', { name: '市集海报', exact: true }).click()
    await page.locator('.group-chat-entry', { hasText: '花店官网' }).click()
    await page.getByRole('button', { name: '改回写入前', exact: true }).waitFor()
    await page.locator('.group-chat-row', { hasText: '花店官网' }).hover()
    await page.getByRole('button', { name: '更多，花店官网', exact: true }).click()
    await page.getByRole('menuitem', { name: '删除' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('group', { name: '还没恢复的文件' }).waitFor()
    assert.match(await dialog.textContent(), /删除后无法恢复。.*写入前的备份.*不能再撤销/)
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-delete.png` })
    const box = await dialog.getByRole('button', { name: '删除', exact: true }).boundingBox()
    assert.ok(box.y + box.height <= 560)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-notice.png` })
    await page.getByRole('button', { name: '保留现状', exact: true }).click()
    await dialog.getByText('现在的文件保持不变。写入前的备份将一并删除，以后不能再改回。').waitFor()
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-keep.png` })
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '取消')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '改回写入前', exact: true }).waitFor()
    await page.getByRole('button', { name: '保留现状', exact: true }).click()
    await dialog.getByRole('button', { name: '保留现状', exact: true }).click()
    await page.getByRole('button', { name: '改回写入前', exact: true }).waitFor({ state: 'detached' })
  })

  check('a second quick click on trying again does not land on going back', async (page) => {
    const retry = page.getByRole('button', { name: '重试', exact: true })
    const goBack = page.getByRole('button', { name: '改回写入前', exact: true })
    for (const gap of [0, 120, 250]) {
      await openGroupChat('5已完成')
      await page.evaluate(async () => {
        const { groupChatFixtures, groupChatUndrawnFixtures } = await import('/xingmang/panels/fixtures/group-chat.ts')
        groupChatFixtures.done.groups[0] = groupChatUndrawnFixtures.unrestored.groups[0]
      })
      await page.getByRole('button', { name: '市集海报', exact: true }).click()
      await page.locator('.group-chat-entry', { hasText: '花店官网' }).click()
      await retry.waitFor()
      const box = await retry.boundingBox()
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
      await page.mouse.click(x, y)
      if (gap > 0) await page.waitForTimeout(gap)
      await page.mouse.click(x, y)
      await goBack.waitFor()
      await page.waitForTimeout(600)
      assert.equal(await goBack.count(), 1, `${gap} ms`)
    }
    // 看清楚了再点，照样有用。
    await goBack.click()
    await goBack.waitFor({ state: 'detached' })
  })

  check('keeps every character of a long paste, and passes a pasted picture on instead of ignoring it', async (page) => {
    for (const [scenario, label] of [['1新建', '输入你的需求'], ['5已完成', null]]) {
      await openGroupChat(scenario)
      const box = label ? page.getByLabel(label) : page.locator('.group-chat-composer textarea')
      await box.fill('测'.repeat(5000))
      await box.press('ControlOrMeta+a')
      await box.press('ControlOrMeta+x')
      assert.equal(await box.inputValue(), '')
      await box.press('ControlOrMeta+v')
      assert.equal(await box.inputValue(), '测'.repeat(5000))
      const taken = await box.evaluate((element) => {
        const clipboardData = new DataTransfer()
        clipboardData.items.add(new File([new Uint8Array(8)], 'a.png', { type: 'image/png' }))
        return !element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
      })
      assert.equal(taken, true, scenario)
    }
  })

  check('the last of several versions can be scrolled to from the list on the left', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openGroupChat('4进行中')
    await page.getByRole('button', { name: '展开 花店官网', exact: true }).click()
    await page.getByTitle('查看 Claude Code', { exact: true }).first().click()
    await page.waitForFunction(() => {
      const box = document.querySelector('.group-chat-main [data-provider="claude"]').getBoundingClientRect()
      return box.right <= innerWidth
    }, undefined, { timeout: 2000 })
  })

  check('Escape leaves the enlarged version, and Tab cannot reach what it covers', async (page) => {
    await openGroupChat('5已完成')
    await page.getByRole('button', { name: '全屏预览 Claude Code', exact: true }).click()
    const zoomed = page.locator('.group-chat-card.zoomed')
    await zoomed.waitFor()
    const covered = () => page.getByPlaceholder('补充修改要求').evaluate((element) => element.closest('[inert]') !== null)
    assert.equal(await covered(), true)
    await page.keyboard.press('Escape')
    await zoomed.waitFor({ state: 'detached' })
    assert.equal(await covered(), false)
  })

  check('Codex and Claude Code each show their own page and can be adopted from the enlarged preview', async (page) => {
    const pictures = new Set()
    for (const name of ['Codex', 'Claude Code']) {
      await openGroupChat('5已完成')
      await page.getByRole('button', { name: `全屏预览 ${name}`, exact: true }).click()
      const zoomed = page.locator('.group-chat-card.zoomed')
      const pictureOf = (card) => card.getByRole('img', { name: `${name} 做的网页`, exact: true }).evaluate(async (image) => {
        await image.decode()
        return image.currentSrc
      })
      const source = await pictureOf(zoomed)
      pictures.add(source)
      await zoomed.getByRole('button', { name: '采用此版本', exact: true }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('heading', { name: `将 ${name} 的版本写入“花店”`, exact: true }).waitFor()
      await dialog.getByRole('button', { name: '写入', exact: true }).click()
      await dialog.waitFor({ state: 'detached' })
      await page.keyboard.press('Escape')
      assert.equal(await pictureOf(page.locator('.group-chat-card.featured')), source)
    }
    assert.equal(pictures.size, 2)
  })

  check('adopting keeps both copies and deletes nothing unless the customer changes it, and starts on Cancel', async (page) => {
    await openGroupChat('5已完成')
    await page.getByRole('button', { name: '采用此版本', exact: true }).first().click()
    const dialog = page.getByRole('dialog')
    assert.equal(await dialog.getByRole('radio', { name: '保留两份', checked: true }).count(), 2)
    assert.equal(await dialog.getByRole('checkbox', { name: '同时删除' }).getAttribute('aria-checked'), 'false')
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '取消')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.group-chat-card.featured').count(), 0)
  })

  check('a request can be answered after opening it from the enlarged version', async (page) => {
    await openGroupChat('5已完成')
    // 界面稿没画“已有一版又在等确认”，把示例换成它，再切一次对话让页面重画。
    await page.evaluate(async () => {
      const { groupChatFixtures, groupChatUndrawnFixtures } = await import('/xingmang/panels/fixtures/group-chat.ts')
      groupChatFixtures.done.groups[0] = groupChatUndrawnFixtures.planned.groups[0]
    })
    await page.getByRole('button', { name: '市集海报', exact: true }).click()
    await page.locator('.group-chat-entry', { hasText: '花店官网' }).click()
    await page.getByRole('button', { name: '展开 花店官网', exact: true }).click()
    await page.getByTitle('查看 Codex', { exact: true }).first().click()
    const zoomed = page.locator('.group-chat-card.zoomed')
    await zoomed.getByTitle('查看请求', { exact: true }).click()
    await zoomed.waitFor({ state: 'detached' })
    await page.getByText('先做首页，再做价目表').waitFor()
    await page.setViewportSize({ width: 960, height: 560 })
    // 真点一下，被盖着或者掉到窗口外面都会在这里红。
    await page.getByRole('button', { name: '继续完善', exact: true }).click({ timeout: 3000 })
  })

  check('a long plan scrolls by itself and keeps its buttons inside a 960x560 window', async (page) => {
    await openGroupChat('5已完成')
    for (const adopted of [false, true]) {
      await page.setViewportSize({ width: 960, height: 560 })
      await page.evaluate(async (chosen) => {
        const { groupChatFixtures, groupChatUndrawnFixtures } = await import('/xingmang/panels/fixtures/group-chat.ts')
        const [planned] = groupChatUndrawnFixtures.planned.groups
        const members = planned.members.map((member) => member.pendingRequest
          ? { ...member, pendingRequest: { ...member.pendingRequest, planMarkdown: Array.from({ length: 60 }, (_, index) => `${index + 1}. 修改第 ${index + 1} 处`).join('\n') } }
          : member)
        groupChatFixtures.done.groups[0] = { ...planned, members, adoption: chosen ? groupChatUndrawnFixtures.newVersion.groups[0].adoption : planned.adoption }
      }, adopted)
      await page.getByRole('button', { name: '市集海报', exact: true }).click()
      await page.locator('.group-chat-entry', { hasText: '花店官网' }).click()
      const plan = page.getByRole('group', { name: '计划内容' })
      await plan.waitFor()
      assert.equal(await page.locator('.group-chat-card.featured').count(), adopted ? 1 : 0)
      const { shown, whole } = await plan.evaluate((element) => ({ shown: element.clientHeight, whole: element.scrollHeight }))
      assert.ok(shown >= 60 && whole > shown, `plan shows ${shown} of ${whole}`)
      for (const name of ['继续完善', '开始执行']) {
        const box = await page.getByRole('button', { name: new RegExp(`^${name}`) }).boundingBox()
        assert.ok(box && box.y + box.height <= 560, `${name} ends at ${box && box.y + box.height}`)
      }
      if (process.env.SHOT) await page.screenshot({ path: `/tmp/plan-${adopted}.png` })
    }
  })

  check('a version the project already matches can still be chosen', async (page) => {
    await openGroupChat('5已完成')
    await page.evaluate(async () => {
      const { mockGroupChatAdoptionPreview } = await import('/xingmang/core/mocks/group-chat-mock.ts')
      Object.assign(mockGroupChatAdoptionPreview, { added: [], modified: [], conflicts: [], deletions: [] })
    })
    await page.getByRole('button', { name: '采用此版本', exact: true }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('项目中的文件与此版本一致').waitFor()
    await dialog.getByRole('button', { name: '采用', exact: true }).click({ timeout: 3000 })
    await page.locator('.group-chat-card.featured').waitFor()
  })

  check('choosing again can be called off, back to the adopted version', async (page) => {
    await openGroupChat('6已采用')
    await page.getByRole('button', { name: '重新选择', exact: true }).click()
    await page.locator('.group-chat-card.featured').waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '已采用', exact: true }).click()
    await page.locator('.group-chat-card.featured').waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
  })

  check('a conflicting file named like a built-in still starts on keeping both', async (page) => {
    await openGroupChat('5已完成')
    await page.evaluate(async () => {
      const { mockGroupChatAdoptionPreview } = await import('/xingmang/core/mocks/group-chat-mock.ts')
      const [conflict] = mockGroupChatAdoptionPreview.conflicts
      Object.assign(mockGroupChatAdoptionPreview, { conflicts: [{ ...conflict, relativePath: 'constructor' }] })
    })
    await page.getByRole('button', { name: '采用此版本', exact: true }).first().click()
    const choices = page.getByRole('radiogroup', { name: 'constructor 怎么处理' })
    await choices.waitFor()
    assert.equal(await choices.getByRole('radio', { checked: true }).count(), 1)
  })

  check('undo from the menu lists each outcome and only proceeds on confirmation, including a retry', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openGroupChat('6已采用')
    async function requestUndo() {
      await page.locator('.group-chat-row', { hasText: '花店官网' }).hover()
      await page.getByRole('button', { name: '更多，花店官网', exact: true }).click()
      await page.getByRole('menuitem', { name: '撤销上次写入' }).click()
    }
    const dialog = page.getByRole('dialog')
    const confirm = dialog.getByRole('button', { name: '确认撤销', exact: true })
    await requestUndo()
    assert.equal(await dialog.count(), 1, 'the first click must only open a preview')
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '取消')
    assert.match(await dialog.textContent(), /“花店”/)
    for (const [action, path] of [['改回写入前', 'index.html'], ['永久删除', '订花.html'], ['保留当前版本', '门头.jpg'], ['暂时无法处理', '价目表.xlsx']]) {
      const section = dialog.getByRole('group', { name: action, exact: true })
      assert.equal(await section.getByText(path, { exact: true }).count(), 1, action)
    }
    assert.match(await dialog.textContent(), /永久删除.*不进回收站/)
    assert.equal(await page.locator('.group-chat-card.featured').count(), 1)
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-confirm-undo.png` })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.group-chat-card.featured').count(), 1)
    await requestUndo()
    await confirm.click()
    await dialog.getByRole('heading', { name: '已撤销 2 个文件，2 个未撤销' }).waitFor()
    await dialog.getByRole('button', { name: '重试' }).click()
    await confirm.waitFor()
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '取消')
    assert.equal(await dialog.getByText('价目表.xlsx', { exact: true }).count(), 1)
    assert.equal(await dialog.getByText('订花.html', { exact: true }).count(), 0)
    await confirm.click()
    await dialog.waitFor({ state: 'detached' })
  })

  check('undo from the saved notification keeps long file names readable and actions in reach', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openGroupChat('5已完成')
    await page.evaluate(async () => {
      const { sampleUndoFiles } = await import('/xingmang/panels/preview/pages/group-chat.tsx')
      const restore = Array.from({ length: 40 }, (_, index) => `页面/第 ${index + 1} 页.html`)
      restore[0] = `页面/${'花店 & 送花指南'.repeat(12)}\u202e.html`
      Object.assign(sampleUndoFiles, { restore, removeDirectories: ['页面', '页面/新建'] })
    })
    await page.getByRole('button', { name: '采用此版本', exact: true }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '写入', exact: true }).click()
    await page.locator('.xm-toast').getByRole('button', { name: '撤销', exact: true }).click()
    await dialog.getByRole('heading', { name: '撤销“花店官网”的上次写入？' }).waitFor()
    const files = dialog.getByRole('group', { name: '撤销涉及的文件' })
    assert.ok((await files.textContent()).includes(`页面/${'花店 & 送花指南'.repeat(12)}\\u202e.html`))
    assert.equal(await files.evaluate((element) => element.scrollHeight > element.clientHeight && element.scrollWidth <= element.clientWidth), true)
    await files.getByText('页面/第 40 页.html', { exact: true }).scrollIntoViewIfNeeded()
    await files.getByText('页面/新建', { exact: true }).scrollIntoViewIfNeeded()
    const confirm = await dialog.getByRole('button', { name: '确认撤销' }).boundingBox()
    assert.ok(confirm && confirm.y >= 0 && confirm.y + confirm.height <= 560)
    await dialog.getByRole('button', { name: '取消' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.group-chat-card.featured').count(), 1)
  })

  check('deleting a group says how much goes away and which versions were never adopted', async (page) => {
    await openGroupChat('6已采用')
    await page.locator('.group-chat-row', { hasText: '花店官网' }).hover()
    await page.getByRole('button', { name: '更多，花店官网', exact: true }).click()
    await page.getByRole('menuitem', { name: '删除' }).click()
    const dialog = page.getByRole('dialog', { name: '删除“花店官网”' })
    assert.match(await dialog.textContent(), /释放 640 MB。已采用到项目的文件不受影响。.*DeepSeek 版本 1Claude Code 版本 1/)
    assert.match(await dialog.textContent(), /删除后无法恢复。.*写入前的备份.*不能再撤销/)
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '取消')
    await dialog.getByRole('button', { name: '删除', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.group-chat-row', { hasText: '花店官网' }).count(), 0)
  })

  for (const [width, height] of [[1440, 900], [960, 560]]) {
    check(`an adopted page keeps its reply and resume action in reach at ${width}x${height}, even after reopening`, async (page) => {
      await page.setViewportSize({ width, height })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await openGroupChat('6已采用')
      const reason = '未能确认工具收到拒绝答复，本次任务未完成'
      const reply = '我正在补充配送说明。'.repeat(width === 960 ? 20 : 1)
      await page.evaluate(async ({ reason, reply }) => {
        const { groupChatFixtures } = await import('/xingmang/panels/fixtures/group-chat.ts')
        const [group] = groupChatFixtures.adopted.groups
        groupChatFixtures.adopted.groups[0] = {
          ...group,
          members: group.members.map((member) => member.providerId === group.adoption.providerId
            ? { ...member, state: 'stopped', hasProgress: true, answer: reply, failure: { code: 'REQUEST_EXPIRED', customerMessage: reason } }
            : member),
        }
      }, { reason, reply })
      const card = page.locator('.group-chat-card.featured')
      const resume = card.getByRole('button', { name: '继续', exact: true })
      for (const stage of ['first', 'reopened']) {
        await page.getByRole('button', { name: '市集海报', exact: true }).click()
        await page.getByRole('button', { name: '花店官网', exact: true }).click()
        await resume.waitFor()
        assert.equal(await card.locator('.group-chat-reply .xm-spacer').innerText(), reply)
        assert.ok((await card.locator('.group-chat-strip').innerText()).includes(reason))
        const visible = await card.evaluate((element) => {
          const elements = ['header', '.group-chat-reply .xm-spacer', '.group-chat-strip .xm-spacer', '.group-chat-strip button']
          return elements.map((selector) => {
            const item = element.querySelector(selector)
            const rect = item.getBoundingClientRect()
            return item.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
          })
        })
        assert.deepEqual(visible, [true, true, true, true], stage)
      }
      await resume.click()
      // 预览页用这条提示代替向主进程发送继续请求。
      await page.getByText('这一步还没做', { exact: true }).waitFor()
      await card.locator('.group-chat-reply').getByRole('button', { name: '关闭' }).click()
      await card.locator('.group-chat-reply').waitFor({ state: 'detached' })
      await resume.click({ trial: true })
    })
  }

  check('a second quick click never sends the follow-up still being written, nor stops the one just sent', async (page) => {
    await openGroupChat('6已采用')
    // 示例页发出去没人收，这里只把输入框单独画出来，发出去就换成正在做。
    await page.evaluate(async () => {
      const loaded = performance.getEntriesByType('resource').map(({ name }) => name)
      const { default: React } = await import(loaded.find((name) => /\/deps\/react\.js/.test(name)))
      const { default: ReactDom } = await import(loaded.find((name) => /\/deps\/react-dom_client\.js/.test(name)))
      const { FollowUpComposer } = await import('/xingmang/panels/pages/group-chat/FollowUpComposer.tsx')
      const { groupChatFixtures, groupChatMembers } = await import('/xingmang/panels/fixtures/group-chat.ts')
      const { groups, currentGroupId } = groupChatFixtures.done
      const group = groups.find(({ groupId }) => groupId === currentGroupId)
      const quiet = () => undefined
      window.followUp = { sent: [], stops: 0 }
      function Host() {
        const [running, setRunning] = React.useState(false)
        const [draft, setDraft] = React.useState({ text: '', attachments: [] })
        const inputRef = React.useRef(null)
        return React.createElement(FollowUpComposer, {
          openFeatures: new Set(), members: groupChatMembers, chosenIds: group.members.map(({ providerId }) => providerId), focusedId: null, draft, inputRef,
          group: { ...group, members: group.members.map((member) => ({ ...member, state: running ? 'running' : 'stopped' })) },
          onChosenChange: quiet, onUpload: quiet, onPasteFiles: quiet, onVoice: quiet,
          onDraftChange: (change) => setDraft((current) => ({ ...current, ...change })),
          onSend: ({ text }) => {
            window.followUp.sent.push(text)
            setDraft({ text: '', attachments: [] })
            setRunning(true)
          },
          onStopAll: () => {
            window.followUp.stops += 1
            setRunning(false)
          },
        })
      }
      const place = document.createElement('div')
      place.id = 'follow-up'
      place.style.cssText = 'position: fixed; inset: 0; z-index: 9999; background: #fff'
      document.body.append(place)
      ReactDom.createRoot(place).render(React.createElement(Host))
    })
    const input = page.locator('#follow-up textarea')
    const press = page.locator('#follow-up .composer-send')
    const read = () => page.evaluate(() => window.followUp)
    async function clickTwice() {
      const box = await press.boundingBox()
      await page.mouse.click(box.x + 18, box.y + 18)
      await page.waitForTimeout(250)
      await page.mouse.click(box.x + 18, box.y + 18)
      await page.waitForTimeout(150)
    }
    await input.fill('标题放大')
    await clickTwice()
    assert.deepEqual(await read(), { sent: ['标题放大'], stops: 0 })
    await input.fill('写到一半')
    await page.waitForTimeout(600)
    await clickTwice()
    assert.deepEqual(await read(), { sent: ['标题放大'], stops: 1 })
    assert.equal(await input.inputValue(), '写到一半')
    await page.waitForTimeout(1500)
    await press.click()
    assert.deepEqual(await read(), { sent: ['标题放大', '写到一半'], stops: 1 })
  })

  check('half-written words stay when a color is borrowed, when nothing took them, and across groups', async (page) => {
    await openGroupChat('6已采用')
    const input = page.getByPlaceholder('继续让 Codex 修改')
    await input.fill('标题放大')
    await page.getByRole('button', { name: '使用此配色', exact: true }).first().click()
    assert.equal(await input.inputValue(), '标题放大，使用 DeepSeek 的配色')
    // 示例里没有主程序，发出去没人收。
    await input.press('Enter')
    assert.equal(await input.inputValue(), '标题放大，使用 DeepSeek 的配色')
    await page.getByRole('button', { name: '市集海报', exact: true }).click()
    await page.getByRole('heading', { name: '市集海报' }).waitFor()
    await page.getByRole('button', { name: '花店官网', exact: true }).click()
    assert.equal(await input.inputValue(), '标题放大，使用 DeepSeek 的配色')
  })

  check('a new group sends with Enter only once it has words, and not while composing Chinese', async (page) => {
    await openGroupChat('1新建')
    const input = page.getByPlaceholder('输入你的需求')
    await input.press('Enter')
    assert.equal(await page.locator('.group-chat-new').count(), 1)
    await input.fill('为花店制作官网')
    await input.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true })))
    assert.equal(await page.locator('.group-chat-new').count(), 1)
    await input.press('Enter')
    await page.locator('.group-chat-new').waitFor({ state: 'detached' })
  })
}
