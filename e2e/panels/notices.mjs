import assert from 'node:assert/strict'

/** 提示只数看得见的时间，每 200 毫秒数一次。这里把那一次缩短，不用真等十来秒；别的计时照旧。 */
export async function hurryNotices(page, run) {
  const hurried = await page.addInitScript(() => {
    const start = window.setInterval
    window.setInterval = (tick, delay, ...rest) => start.call(window, tick, delay === 200 ? 20 : delay, ...rest)
  })
  try {
    await run()
  } finally {
    await hurried.dispose()
  }
}

// 预览有各页实际的输入区和确认卡片，但没有首次打开的设置快照。把正式的那一句挂在同一层。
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
      return createPortal(React.createElement(ProblemReportingNotice, { onOpenPrivacy() {} }), document.querySelector('.xm-overlay-root'))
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
    ['group results', '应用3_AI群聊_5已完成', '.group-chat-composer textarea, .group-chat-card:first-child > footer button'],
    ['a group follow-up', '应用3_AI群聊_6已采用', '.group-chat-composer textarea'],
    ['a group approval', '应用3_AI群聊_5已完成', '.conversation-prompt-actions button', 'awaiting'],
    ['a group plan', '应用3_AI群聊_5已完成', '.conversation-prompt-actions button', 'planned'],
    ['an approval card', '对话状态12_批准运行命令', '.conversation-prompt-actions button'],
  ]) {
    check(`a notice at the bottom covers no input, send or confirm button and moves nothing on ${name}`, async (page) => {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      const resources = await page.addInitScript(() => performance.setResourceTimingBufferSize(3000))
      try {
        await open(scenario, groupState ? '.group-chat-composer' : input)
      } finally {
        await resources.dispose()
      }
      const main = page.locator('.xm-main')
      const before = await main.boundingBox()
      await offerNotice(page)
      assert.deepEqual(await main.boundingBox(), before)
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
        const result = await page.evaluate(async (selector) => {
          await document.fonts.ready
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          const notice = document.querySelector('.xm-problem-notice').getBoundingClientRect()
          const version = document.querySelector('.xm-versionbar > button').getBoundingClientRect()
          const panel = document.querySelector('.xm-main').getBoundingClientRect()
          const controls = [...document.querySelectorAll(`${selector}, .composer-send`)]
          const blocked = controls.filter((control) => {
            const box = control.getBoundingClientRect()
            const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
            return !control.contains(hit) || box.top < panel.top || box.bottom > panel.bottom || box.left < panel.left || box.right > panel.right
          }).map((control) => control.getAttribute('aria-label') || control.textContent || control.tagName)
          return { found: controls.length > 1, blocked, below: notice.top >= panel.bottom && notice.bottom <= innerHeight, beside: notice.right <= version.left && notice.left >= panel.left }
        }, input)
        assert.deepEqual(result, { found: true, blocked: [], below: true, beside: true }, `${scenario} ${width}×${height}`)
      }
    })
  }

  check('a notice fades away by itself but waits while the pointer rests on it', (page) => hurryNotices(page, async () => {
    await open('提示条', '.xm-toast')
    const toast = page.locator('.xm-toast')
    await toast.hover()
    await page.waitForTimeout(1500)
    assert.equal(await toast.count(), 1)
    assert.equal(await toast.getAttribute('data-leaving'), null)
    // 淡的那一下很短，隔着浏览器去问，慢机器上问到时已经收掉了。先在页面里守着，再移开鼠标。
    await page.evaluate(() => {
      const toast = document.querySelector('.xm-toast')
      window.noticeFaded = new Promise((resolve) => {
        new MutationObserver((_, observer) => {
          if (!toast.dataset.leaving) return
          observer.disconnect()
          resolve()
        }).observe(toast, { attributes: true })
      })
    })
    await page.mouse.move(700, 300)
    await page.evaluate(() => window.noticeFaded)
    await toast.waitFor({ state: 'detached' })
  }))

  check('a notice that starts to fade comes back when the pointer reaches it, so undo can still be pressed', (page) => hurryNotices(page, async () => {
    await open('提示条', '.xm-toast')
    // 淡的那一下很短，鼠标赶不上：一开始淡就在页面里碰它一下。
    await page.evaluate(() => new Promise((resolve) => {
      const toast = document.querySelector('.xm-toast')
      new MutationObserver((_, observer) => {
        if (!toast.dataset.leaving) return
        observer.disconnect()
        toast.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
        resolve()
      }).observe(toast, { attributes: true })
    }))
    await page.waitForTimeout(700)
    assert.equal(await page.locator('.xm-toast').getAttribute('data-leaving'), null)
    await page.locator('.xm-toast').getByRole('button', { name: '撤销' }).click()
    await page.locator('.xm-toast').waitFor({ state: 'detached' })
  }))
}
