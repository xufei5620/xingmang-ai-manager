import assert from 'node:assert/strict'
import { actionTimeoutMs } from '../harness.mjs'

function installInstructionBridge() {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const unsupported = async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '暂不可用', retryable: false } })
  const listeners = new Set()
  const writes = window.instructionWrites = []
  let snapshot = { settings: { route: 'auto', scale: '100' }, instructions: '', unavailable: [], pendingRestart: [] }
  const settings = {
    getSettings: async () => ok(snapshot),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async saveInstructions({ text }) {
      writes.push(text)
      // 主程序先广播已经存下的文字，再告诉调用者还有一家没写好。
      snapshot = { ...snapshot, instructions: text }
      for (const notify of listeners) notify({ type: 'settings-changed', snapshot })
      if (writes.length === 1) return { ok: false, error: { code: 'PARTLY_APPLIED', customerMessage: '已保存，但未能写入 Codex', retryable: false } }
      return ok(snapshot)
    },
  }
  window.xingmangUi = {
    account: {
      getSession: async () => ok({ authenticated: true, sessionRevision: 1, account: { userId: 7, username: 'demo', displayName: '示例' }, capabilities: { accountKind: 'xingmang' } }),
      getProfile: unsupported, subscribe: quiet,
    },
    window: { getState: async () => ok({ platform: 'windows', theme: 'light' }), reportReady: async () => ok({ recorded: true }), subscribe: quiet },
    chat: { listProviders: unsupported, getToolColumnPreferences: unsupported, listConversations: unsupported, listDrafts: unsupported, getConversationStatus: unsupported, subscribe: quiet },
    billing: { getBalance: unsupported, getCapabilities: unsupported, topup: { listTopupOrders: unsupported }, subscribe: quiet },
    domains: { list: async () => ok({ ready: ['settings'], failed: [] }), forSession: () => ({ settings }) },
  }
}

export default function register({ check, open, visit }) {
  function checkPartial(name, run) {
    check(name, async (shared) => {
      await open('首页')
      const origin = new URL(shared.url()).origin
      const page = await shared.context().browser().newPage()
      page.setDefaultTimeout(actionTimeoutMs)
      const errors = []
      page.on('pageerror', (error) => errors.push(error))
      try {
        await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        await page.addInitScript(installInstructionBridge)
        await visit(page, '/xingmang/panels/host/index.html', '.composer')
        await page.getByRole('button', { name: /示例/ }).first().click()
        await page.getByRole('menuitem', { name: '设置' }).click()
        const settings = page.getByRole('dialog', { name: '设置', exact: true })
        await settings.getByRole('button', { name: '对话偏好', exact: true }).click()
        const edit = settings.getByRole('button', { name: '编辑' })
        await edit.click()
        const editor = page.getByRole('dialog', { name: '自定义指令' })
        const text = editor.getByRole('textbox')
        const draft = '回答尽量简洁'
        await text.fill(draft)
        await editor.getByRole('button', { name: '保存' }).click()
        await editor.getByText('已保存，但未能写入 Codex').waitFor()
        await page.keyboard.press('Escape')
        await editor.waitFor({ state: 'detached' })
        await settings.getByText(draft, { exact: true }).waitFor()
        await run({ page, settings, edit, editor, text, draft })
        assert.deepEqual(errors, [])
      } finally {
        await page.close()
      }
    })
  }

  checkPartial('partly written instructions survive reopening and switching settings until retry succeeds', async ({ page, settings, edit, editor, text, draft }) => {
    await edit.click()
    const retry = editor.getByRole('button', { name: '重试写入' })
    await editor.waitFor()
    assert.equal(await retry.count(), 1)
    await editor.getByRole('button', { name: '关闭' }).click()
    await settings.getByRole('button', { name: '通用设置', exact: true }).click()
    await settings.getByRole('button', { name: '对话偏好', exact: true }).click()
    await edit.click()
    assert.equal(await text.inputValue(), draft)
    await text.fill('另一稿')
    assert.equal(await retry.count(), 0)
    await text.fill(draft)
    assert.deepEqual(await page.evaluate(() => window.instructionWrites), [draft])
    await retry.click()
    await editor.waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(() => window.instructionWrites), [draft, draft])
    await edit.click()
    assert.equal(await editor.getByRole('button', { name: '保存' }).isDisabled(), true)
  })

  checkPartial('partly written instructions already saved locally do not trigger an unsaved warning', async ({ page, settings }) => {
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await page.waitForFunction(() => !document.querySelector('[role="dialog"][aria-label="设置"]') || document.querySelector('[role="dialog"][aria-label="有没保存的内容"]'))
    assert.equal(await page.getByRole('dialog', { name: '有没保存的内容' }).count(), 0)
    await settings.waitFor({ state: 'detached' })
  })
}
