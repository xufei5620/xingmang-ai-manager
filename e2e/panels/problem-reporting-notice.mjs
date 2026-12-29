import assert from 'node:assert/strict'

// 预览有各页实际的输入区和确认卡片，但没有首次打开的设置快照。把正式说明挂在同一层。
async function offerNotice(page) {
  await page.evaluate(async () => {
    const loaded = performance.getEntriesByType('resource').map(({ name }) => name)
    const { default: React } = await import(loaded.find((name) => /\/deps\/react\.js/.test(name)))
    const { default: { createRoot } } = await import(loaded.find((name) => /\/deps\/react-dom_client\.js/.test(name)))
    const { default: { createPortal } } = await import(loaded.find((name) => /\/deps\/react-dom\.js/.test(name)))
    const { ProblemReportingProvider, ProblemReportingNotice, useOfferProblemNotice } = await import('/xingmang/panels/app/ProblemReportingNotice.tsx')
    function FirstVisit() {
      const offer = useOfferProblemNotice()
      React.useEffect(() => offer({ markShown() {} }), [offer])
      return createPortal(React.createElement(ProblemReportingNotice), document.querySelector('.xm-overlay-root'))
    }
    createRoot(document.createElement('div')).render(React.createElement(ProblemReportingProvider, null, React.createElement(FirstVisit)))
  })
  await page.getByRole('region', { name: '问题报告说明' }).waitFor()
}

export default function register({ check, open }) {
  for (const [name, scenario, input, groupState] of [
    ['the home page', '首页1_首页', '.composer textarea'],
    ['a conversation', '对话状态08_回答完成', '.conversation textarea'],
    ['a new group chat', '应用3_AI群聊_1新建', '.group-chat-new textarea'],
    ['a group draft with a folder warning', '应用3_AI群聊_2文件夹过大', '.group-chat-new textarea'],
    ['group results', '应用3_AI群聊_5已完成', '.group-chat-composer input, .group-chat-card:first-child > footer button'],
    ['a group follow-up', '应用3_AI群聊_6已采用', '.group-chat-composer input'],
    ['a group approval', '应用3_AI群聊_5已完成', '.conversation-prompt-actions button', 'awaiting'],
    ['a group plan', '应用3_AI群聊_5已完成', '.conversation-prompt-actions button', 'planned'],
    ['an approval card', '对话状态12_批准运行命令', '.conversation-prompt-actions button'],
  ]) {
    check('first visit keeps controls clear of the reporting notice on ' + name, async (page) => {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      const resources = await page.addInitScript(() => performance.setResourceTimingBufferSize(3000))
      try {
        await open(scenario, groupState ? '.group-chat-composer' : input)
      } finally {
        await resources.dispose()
      }
      await offerNotice(page)
      if (groupState) {
        await page.evaluate(async (state) => {
          const { groupChatFixtures, groupChatUndrawnFixtures } = await import('/xingmang/panels/fixtures/group-chat.ts')
          groupChatFixtures.done.groups[0] = groupChatUndrawnFixtures[state].groups[0]
        }, groupState)
        await page.getByRole('button', { name: '市集海报', exact: true }).click()
        await page.locator('.group-chat-entry', { hasText: '花店官网' }).click()
        await page.locator(input).first().waitFor()
      }
      // 最小窗口开到 125% 时，可排版的面积是 853×498。
      for (const [width, height] of [[960, 560], [853, 498], [1180, 575], [1440, 900]]) {
        await page.setViewportSize({ width, height })
        const result = await page.evaluate(async (input) => {
          await document.fonts.ready
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          const notice = document.querySelector('.xm-problem-notice')
          const box = notice.getBoundingClientRect()
          const panel = document.querySelector('.xm-main').getBoundingClientRect()
          const controls = [...document.querySelectorAll(input + ', .composer-send')]
          const blocked = controls.filter((control) => {
            const rect = control.getBoundingClientRect()
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
            return !control.contains(hit) || rect.top < panel.top || rect.bottom > panel.bottom || rect.left < panel.left || rect.right > panel.right
          }).map((control) => control.getAttribute('aria-label') || control.textContent || control.tagName)
          return { count: controls.length, blocked, separate: box.bottom <= panel.top && box.top >= 0 && box.width > 0 }
        }, input)
        const label = scenario + ' ' + width + '×' + height
        assert.ok(result.count >= 2, label)
        assert.deepEqual(result.blocked, [], label)
        assert.ok(result.separate, label)
      }
      const panel = page.locator('.xm-main')
      const before = await panel.boundingBox()
      await page.getByRole('button', { name: '知道了', exact: true }).click()
      await page.locator('.xm-problem-notice').waitFor({ state: 'detached' })
      assert.ok((await panel.boundingBox()).height > before.height)
    })
  }
}
