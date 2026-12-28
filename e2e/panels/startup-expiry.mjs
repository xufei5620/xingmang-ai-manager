import assert from 'node:assert/strict'
import { actionTimeoutMs } from '../harness.mjs'

const message = '登录已过期，请重新输入密码登录。'

function installFakeHost({ restoring, customerMessage }) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const listeners = new Set()
  const expired = {
    authenticated: false, account: null, lease: null, sessionRevision: 1, pendingTwoFactor: null, restoring: null,
    capabilities: { accountKind: 'xingmang', supportsPasswordLogin: true, supportsRememberLogin: true },
    expiredNotice: { expiredUserId: null, identifierHint: null, reason: 'sessionExpired', customerMessage },
  }
  const initial = restoring ? {
    ...expired, sessionRevision: 0, expiredNotice: null,
    restoring: { siteId: 'xm', accountUserId: 7, retrying: true, customerMessage: '暂时连不上账号服务' },
  } : expired
  window.expireSession = () => {
    for (const listener of listeners) listener({ type: 'session-changed', sessionRevision: 1, session: expired })
  }
  window.resetScope = () => {
    for (const listener of listeners) listener({ type: 'account-scope-reset', sessionRevision: 1, lease: null })
  }
  window.loginAttempts = 0
  window.xingmangUi = {
    account: {
      getSession: async () => ok(initial),
      getRememberedLogin: async () => ok({ identifier: null, hasStoredCredential: false }),
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      login: async () => { window.loginAttempts += 1; throw new Error('Unexpected sign-in attempt') },
    },
    window: {
      getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }),
      reportReady: async () => ok({ recorded: true }),
      subscribe: quiet,
    },
    billing: { subscribe: quiet },
    chat: { subscribe: quiet },
    domains: { list: async () => ok({ ready: [], failed: [] }), forSession: () => ({}) },
  }
}

export default function register({ check, open, visit }) {
  for (const restoring of [false, true]) {
    const when = restoring ? 'after a restore attempt' : 'on the first session read'
    check(`startup expiry is shown before any sign-in attempt ${when}`, async (shared) => {
      // 其他用例给共享页装过自己的主程序，另开一页，以免几份启动脚本相互覆盖。
      await open('登录1_登录', '.login-form')
      const origin = new URL(shared.url()).origin
      const page = await shared.context().browser().newPage()
      try {
        page.setDefaultTimeout(actionTimeoutMs)
        await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        await page.addInitScript(installFakeHost, { restoring, customerMessage: message })
        await visit(page, '/xingmang/panels/host/index.html', restoring ? '.composer' : '.login-form')
        if (restoring) {
          // 账号代次先变、会话稍后到。即使中间已经画过一帧也得说清为什么要重登。
          await page.evaluate(async () => {
            window.resetScope()
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            window.expireSession()
          })
        }

        const form = page.locator('.login-form')
        await form.getByText(message, { exact: true }).waitFor()
        assert.equal(await page.evaluate(() => window.loginAttempts), 0)
        if (restoring) {
          const account = form.locator('[data-login-field="u"]')
          await account.fill('draft@example.com')
          // 同一份过期快照再到一次，不能重建表单，把客户刚填的内容冲掉。
          await page.evaluate(async () => {
            window.expireSession()
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          })
          assert.equal(await account.inputValue(), 'draft@example.com')
        }
      } finally {
        await page.close()
      }
    })
  }
}
