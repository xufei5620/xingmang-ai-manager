import assert from 'node:assert/strict'

export default function register({ check, open }) {
  check('group chat leaves the IME confirmation Enter alone and sends on the next Enter', async (page) => {
    await open('应用3_AI群聊_1新建', '.group-chat-new')
    const input = page.getByPlaceholder('输入你的需求')
    await input.fill('给花店写一份介绍')
    assert.equal(await page.locator('.group-chat-new .composer-send').isEnabled(), true)
    for (const keys of [{ isComposing: true }, { shiftKey: true }, { isComposing: false, keyCode: 229 }]) {
      const leftToEditor = await input.evaluate((field, init) =>
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })), keys)
      assert.equal(leftToEditor, true, JSON.stringify(keys))
      assert.equal(await input.inputValue(), '给花店写一份介绍')
    }
    await input.press('Enter')
    await page.getByRole('button', { name: '停止 Codex', exact: true }).waitFor()
  })

  for (const hasProgress of [false, true]) {
    check(`group chat ignores a click meant for stop before ${hasProgress ? 'resume' : 'retry'} settles`, async (page) => {
      await open('应用3_AI群聊_4进行中', '.group-chat-main')
      await page.evaluate(async (progress) => {
        const { groupChatFixtures } = await import('/xingmang/panels/fixtures/group-chat.ts')
        const [group] = groupChatFixtures.running.groups
        groupChatFixtures.running.groups[0] = {
          ...group, presentation: 'answers', members: group.members.map((member) => ({ ...member, hasProgress: progress })),
        }
      }, hasProgress)
      await page.getByRole('button', { name: '市集海报', exact: true }).click()
      await page.locator('.group-chat-entry', { hasText: '花店官网' }).click()
      const answer = page.locator('.group-chat-answer[data-provider="codex"]')
      const stop = answer.getByRole('button', { name: '停止 Codex' })
      // 在新按钮刚画出来时单击，系统不会把这一下算成双击。
      const initial = await stop.evaluate(async (button) => {
        const row = button.closest('.group-chat-answer')
        button.click()
        await new Promise((resolve) => requestAnimationFrame(resolve))
        const next = row.querySelector('.group-chat-unfinished + button')
        next.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
        return { label: next.textContent, disabled: next.getAttribute('aria-disabled'), shown: performance.now() }
      })
      const label = hasProgress ? '继续' : '重试'
      assert.equal(initial.label, label)
      const sent = page.getByText('这一步还没做', { exact: true })
      const next = answer.getByRole('button', { name: label, exact: true })
      await answer.locator('.group-chat-unfinished + button:not([aria-disabled])').waitFor()
      assert.equal(await sent.count(), 0)
      assert.equal(initial.disabled, 'true')
      assert.ok(await page.evaluate((shown) => performance.now() - shown >= 500, initial.shown))
      await next.click()
      await sent.waitFor()
    })
  }

  check('group chat lets an unfinished card preview and adopt a previous version without changing the work to resume', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await open('应用3_AI群聊_5已完成', '.group-chat-main')
    await page.evaluate(async () => {
      const { groupChatFixtures, groupChatUndrawnFixtures } = await import('/xingmang/panels/fixtures/group-chat.ts')
      const [group] = groupChatUndrawnFixtures.versionRounds.groups
      groupChatFixtures.done.groups[0] = {
        ...group, members: group.members.map((member) => member.providerId === 'codex' ? { ...member, state: 'stopped' } : member),
      }
    })
    await page.getByRole('button', { name: '市集海报', exact: true }).click()
    await page.locator('.group-chat-entry', { hasText: '花店官网' }).click()
    const card = page.locator('.group-chat-card.plain[data-provider="codex"]')
    const earlier = card.getByRole('radio', { name: '版本 1' })
    assert.equal(await earlier.count(), 1)
    await earlier.click()
    assert.equal(await earlier.isChecked(), true)
    assert.match(await card.locator('.group-chat-strip').innerText(), /仅预览第 1 版.*在第 2 版上/)
    assert.equal(await page.getByText('这一步还没做', { exact: true }).count(), 0)
    await card.getByRole('button', { name: '继续', exact: true }).click({ trial: true })
    await card.getByRole('button', { name: '采用第 1 版' }).click()
    await page.getByRole('dialog').getByRole('heading', { name: /^将 Codex 的第 1 版写入/ }).waitFor()
    await page.getByRole('dialog').getByRole('button', { name: '写入', exact: true }).click()
    const chosen = page.locator('.group-chat-card.featured[data-provider="codex"]')
    await chosen.getByRole('button', { name: '重新选择' }).waitFor()
    assert.equal(await chosen.getByRole('radio', { name: '版本 1' }).isChecked(), true)
  })

  check('group chat keeps all files and the version picker reachable beside another adopted result', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await open('应用3_AI群聊_6已采用', '.group-chat-main')
    await page.evaluate(async () => {
      const { groupChatFixtures } = await import('/xingmang/panels/fixtures/group-chat.ts')
      const [group] = groupChatFixtures.adopted.groups
      const [first, ...others] = group.members
      const versions = Array.from({ length: 12 }, (_, i) => ({ ...first.versions[0], number: i + 1 }))
      const files = {
        ...first, providerId: 'grok', displayName: 'Grok', versions, currentVersion: 12, state: 'failed',
        failure: { code: 'REQUEST_EXPIRED', customerMessage: '未能确认工具收到拒绝答复，本次任务未完成' },
      }
      groupChatFixtures.adopted.groups[0] = { ...group, members: [files, ...others] }
    })
    await page.getByRole('button', { name: '市集海报', exact: true }).click()
    await page.locator('.group-chat-entry', { hasText: '花店官网' }).click()
    const card = page.locator('.group-chat-card.aside[data-provider="grok"]')
    await card.getByRole('button', { name: '版本 12', exact: true }).click()
    await page.getByRole('menuitemradio', { name: '版本 1', exact: true }).click()
    await card.getByRole('button', { name: '改用第 1 版' }).click({ trial: true })
    const more = card.locator('.conversation-file.more')
    await more.scrollIntoViewIfNeeded()
    assert.equal(await more.evaluate((button) => {
      const box = button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    }), true)
    await more.click()
    assert.equal(await more.count(), 0)
  })
}
