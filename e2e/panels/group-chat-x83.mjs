import assert from 'node:assert/strict'

export default function register({ check, open }) {
  async function showHistory(page, scenario) {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    // 冷启动时预览页会加载几百份资源，性能记录可能已写满。直接记下这一页实际拿到的 React 地址。
    const modules = {}
    function rememberModule(response) {
      if (!response.ok()) return
      const url = response.url()
      if (/\/deps\/react\.js(?:\?|$)/.test(url)) modules.react = url
      if (/\/deps\/react-dom_client\.js(?:\?|$)/.test(url)) modules.dom = url
    }
    page.on('response', rememberModule)
    try {
      await open('应用3_AI群聊_5已完成', '.group-chat-main')
    } finally {
      page.off('response', rememberModule)
    }
    // 预览页一次给齐所有回复。换成同一个页面配可分批送入的假数据，按操作顺序交回历史和实时文字。
    await page.evaluate(async ({ mode, react, dom }) => {
      const { default: React } = await import(react)
      const { default: ReactDom } = await import(dom)
      const { GroupChatPage } = await import('/xingmang/panels/pages/group-chat/GroupChatPage.tsx')
      const { groupChatUndrawnFixtures, groupChatMembers, groupChatProjects, emptyFollowUpDraft, sampleRoundTexts, samplePicture, sampleVersionFiles } = await import('/xingmang/panels/fixtures/group-chat.ts')
      const fixture = groupChatUndrawnFixtures.versionRounds
      const [group, other] = fixture.groups
      const place = document.createElement('div')
      document.querySelector('.group-chat-main').closest('.xm-app-layout').replaceWith(place)
      const root = ReactDom.createRoot(place)
      const adopted = mode === 'adopted'
      const adoption = adopted ? { providerId: 'codex', version: 2 } : null
      let currentGroupId = group.groupId
      let members = group.members.map((member) => !adopted && member.round === 3 ? { ...member, state: 'running', answer: null } : member)
      const texts = adopted ? { ...sampleRoundTexts } : {}
      if (mode === 'partial') {
        members = members.map((member) => member.providerId === 'claude' ? { ...member, state: 'stopped', answer: null, hasProgress: true } : member)
        texts[1] = { ...sampleRoundTexts[1], claude: null }
      }
      const drafts = new Map()
      const calls = { retries: [], stops: [], sent: [], copies: [], resumes: [] }
      function draw() {
        root.render(React.createElement(GroupChatPage, {
          ...fixture, groups: [{ ...group, members, adoption }, other], currentGroupId, members: groupChatMembers, projects: groupChatProjects,
          openFeatures: new Set(), back: { label: '应用中心', onBack: () => {} },
          pictureOf: (_id, version, device) => samplePicture(version.providerId, device),
          filesOf: () => sampleVersionFiles,
          onOpenGroup(id) {
            currentGroupId = id
            draw()
          },
          followUpDraftOf: (id) => drafts.get(id) ?? emptyFollowUpDraft,
          onFollowUpDraftChange(id, change) {
            drafts.set(id, { ...drafts.get(id) ?? emptyFollowUpDraft, ...change })
            draw()
          },
          onFollowUp(id, { text, providerIds }) {
            calls.sent.push({ id, text, providerIds })
            drafts.delete(id)
            draw()
          },
          answersOf(id, round, retry) {
            if (retry) {
              calls.retries.push([id, round])
              const recovered = mode === 'partial' ? { claude: '停止前写到这里' } : { codex: '停止前的第二轮回复' }
              texts[round] = { ...texts[round], ...recovered }
              draw()
            }
            return texts[round]
          },
          onCopy(text) { calls.copies.push(text) },
          onResume(id, providerId) { calls.resumes.push([id, providerId]) },
          onStop(id, providerId) {
            calls.stops.push([id, providerId])
            members = members.map((member) => member.providerId === providerId ? { ...member, state: 'stopped' } : member)
            draw()
          },
        }))
      }
      window.groupHistory = {
        groupId: group.groupId, calls,
        load() { Object.assign(texts, sampleRoundTexts); draw() },
        stream() {
          members = members.map((member) => member.providerId === 'codex' ? { ...member, answer: '还在写的第三轮回复' } : member)
          draw()
        },
      }
      draw()
    }, { mode: scenario, ...modules })
  }

  check('late group answers respect scroll position, retry one round and keep live member controls in reach', async (page) => {
    await showHistory(page, 'running')
    await page.getByRole('radio', { name: '全部问答' }).click()
    const view = page.locator('.group-chat-answers .xm-scroll-view')
    const first = view.getByRole('group', { name: '第 1 轮' })
    const second = view.getByRole('group', { name: '第 2 轮' })
    const last = view.getByRole('group', { name: '第 3 轮' })
    const id = await page.evaluate(() => window.groupHistory.groupId)
    await first.getByText('正在读取回复').first().waitFor()
    assert.ok(await view.evaluate((element) => element.scrollTop > 0))
    await view.evaluate((element) => { element.scrollTop = 0 })
    await page.evaluate(() => window.groupHistory.load())
    await first.getByText('妈，花会谢，我会常回来。', { exact: true }).waitFor()
    assert.equal(await view.evaluate((element) => element.scrollTop), 0)
    assert.equal(await view.getByRole('button', { name: /^重新读取/ }).count(), 1)
    await second.getByRole('button', { name: '重新读取第 2 轮回复' }).click()
    await second.getByText('停止前的第二轮回复').waitFor()
    assert.equal(await view.getByRole('button', { name: /^重新读取/ }).count(), 0)
    assert.deepEqual(await page.evaluate(() => window.groupHistory.calls.retries), [[id, 2]])

    await view.evaluate((element) => { element.scrollTop = 0 })
    await page.evaluate(() => window.groupHistory.stream())
    await last.getByText('还在写的第三轮回复').waitFor()
    assert.equal(await view.evaluate((element) => element.scrollTop), 0)
    await page.getByRole('button', { name: '展开 花店官网' }).click()
    await page.getByTitle('查看 Codex', { exact: true }).first().click()
    const stop = last.getByRole('button', { name: '停止 Codex', exact: true })
    // click 自带滚动，会掩盖点左栏仍然跳到第一轮、或误开成品全屏的问题。
    assert.equal(await page.locator('.group-chat-card.zoomed').count(), 0)
    assert.ok(await stop.evaluate((button) => {
      const box = button.getBoundingClientRect()
      const area = button.closest('.xm-scroll-view').getBoundingClientRect()
      return box.top >= area.top && box.bottom <= area.bottom
    }))
    await stop.click()
    await stop.waitFor({ state: 'detached' })
    await last.getByRole('button', { name: '停止 DeepSeek' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.groupHistory.calls.stops), [[id, 'codex']])
  })

  check('a stopped group member can reread and copy a partial answer without sending or resuming', async (page) => {
    await showHistory(page, 'partial')
    const id = await page.evaluate(() => window.groupHistory.groupId)
    await page.getByRole('radio', { name: '全部问答' }).click()
    const first = page.getByRole('group', { name: '第 1 轮' })
    const claude = first.locator('[data-provider="claude"]')
    await claude.getByText('未读取到回复').waitFor()
    const retry = first.getByRole('button', { name: '重新读取第 1 轮回复' })
    await retry.click()
    await claude.getByText('停止前写到这里').waitFor()
    await claude.getByText('已停止').waitFor()
    assert.equal(await retry.count(), 0)
    await claude.getByRole('button', { name: '复制' }).click()
    assert.deepEqual(await page.evaluate(() => window.groupHistory.calls), {
      retries: [[id, 1]], stops: [], sent: [], copies: ['停止前写到这里'], resumes: [],
    })
    await claude.getByRole('button', { name: '继续' }).click()
    assert.deepEqual(await page.evaluate(() => window.groupHistory.calls.resumes), [[id, 'claude']])
  })

  check('an adopted group restores its reading position and sends unmodified code to the selected members', async (page) => {
    await showHistory(page, 'adopted')
    const id = await page.evaluate(() => window.groupHistory.groupId)
    const sent = () => page.evaluate(() => window.groupHistory.calls.sent)
    const picker = page.getByRole('group', { name: '选择 AI' })
    const view = page.locator('.group-chat-answers .xm-scroll-view')
    const input = page.locator('.group-chat-composer textarea')
    await page.getByPlaceholder('继续让 Codex 修改').waitFor()
    await page.locator('.group-chat-bar').getByRole('radio', { name: '手机' }).click()
    await page.getByRole('radio', { name: '全部问答' }).click()
    await picker.getByRole('checkbox', { name: 'Codex', checked: true }).click()
    await view.evaluate((element) => { element.scrollTop = 93 })
    await page.getByRole('button', { name: '市集海报', exact: true }).click()
    await page.getByRole('heading', { name: '市集海报' }).waitFor()
    assert.equal(await picker.count(), 0)
    await page.getByRole('button', { name: '花店官网', exact: true }).click()
    await page.getByRole('radio', { name: '全部问答', checked: true }).waitFor()
    assert.equal(await view.evaluate((element) => element.scrollTop), 93)
    assert.equal(await picker.getByRole('checkbox', { checked: true }).count(), 2)
    assert.equal(await picker.getByRole('checkbox', { name: 'Codex', checked: false }).count(), 1)

    const code = '  if (ready) {\n    draw()\n  }\n'
    await input.fill(code)
    await input.press('ControlOrMeta+a')
    await input.press('ControlOrMeta+x')
    assert.equal(await input.inputValue(), '')
    await input.press('ControlOrMeta+v')
    assert.equal(await input.inputValue(), code)
    await input.press('Shift+Enter')
    assert.equal(await input.inputValue(), code + '\n')
    await input.evaluate((element) => {
      for (const ime of [{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }]) {
        element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ...ime, bubbles: true, cancelable: true }))
      }
    })
    assert.deepEqual(await sent(), [])
    await input.press('Enter')
    const first = { id, text: code + '\n', providerIds: ['dsh', 'claude'] }
    assert.deepEqual(await sent(), [first])
    await page.getByRole('radio', { name: '成品' }).click()
    await page.locator('.group-chat-bar').getByRole('radio', { name: '手机', checked: true }).waitFor()
    await page.getByPlaceholder('继续让 Codex 修改').fill('再改一版')
    await input.press('Enter')
    assert.deepEqual(await sent(), [first, { id, text: '再改一版', providerIds: ['codex'] }])
  })
}
