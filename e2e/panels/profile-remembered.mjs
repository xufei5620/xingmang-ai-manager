import assert from 'node:assert/strict'

export default function register({ check, open }) {
  async function openProfile(page, failSession) {
    // 冷启动时首页的资源数可能超过性能记录上限，直接等这一页请求的 React。
    const [client] = await Promise.all([
      page.waitForRequest(/\/deps\/react-dom_client\.js(?:\?|$)/),
      open('首页'),
    ])
    await page.evaluate(async ({ client, failSession }) => {
      const { default: ReactDom } = await import(client)
      const { profileSettings } = await import('/xingmang/panels/host/settings/local/ProfileSettings.tsx')
      const { createFakeBridge, createFakeSession } = await import('/xingmang/panels/host/fake-bridge.ts')
      const ok = (data) => ({ ok: true, data })
      const failure = { ok: false, error: { code: 'SERVER_ERROR', customerMessage: '暂时读不到', retryable: false } }
      let session = createFakeSession()
      const profile = () => ({ ...session.account, email: 'member@example.test', updatedAt: new Date().toISOString() })
      const calls = { clears: 0, profiles: 0, devices: 0, sessionChecks: 0 }
      const state = window.profileTest = { calls }
      const { bridge, emit } = createFakeBridge({ account: {
        getProfile: async () => { calls.profiles++; return ok(profile()) },
        listLoginDevices: async () => { calls.devices++; return ok([]) },
        getSession: async () => {
          if (state.cleared) calls.sessionChecks++
          return failSession && calls.sessionChecks === 1 ? failure : ok(session)
        },
        getRememberedLogin: async () => {
          if (state.unknown) return failure
          const saved = !state.cleared
          if (saved && state.holdOld) await new Promise((resolve) => { state.finishOld = resolve })
          if (!saved && !failSession) await new Promise((resolve) => { state.finishCheck = resolve })
          return ok({ hasStoredCredential: saved, identifier: saved ? profile().username : null })
        },
        clearRememberedLogin: async () => {
          calls.clears++
          const original = session
          if (state.delayClear) await new Promise((resolve) => { state.finishClear = resolve })
          if (original === session) state.cleared = true
          return ok({ cleared: true })
        },
      } })
      state.changed = () => emit.account({ type: 'profile-changed', sessionRevision: session.sessionRevision, profile: profile() })
      const place = document.createElement('div')
      place.id = 'profile-test'
      place.style.cssText = 'position: fixed; inset: 0; z-index: 9999; background: #fff'
      document.body.append(place)
      let root
      state.reopen = (change) => {
        root?.unmount()
        if (change) session = createFakeSession(change)
        root = ReactDom.createRoot(place)
        root.render(profileSettings.render({ account: bridge.account, domains: bridge.domains.forSession(session.sessionRevision), platform: 'windows' }))
      }
      state.reopen()
    }, { client: client.url(), failSession })
    const profile = page.locator('#profile-test')
    await profile.getByText('本机', { exact: true }).evaluate((row) => { window.profileTest.device = row })
    return profile
  }

  for (const [who, change] of [
    ['the same session', null],
    ['another user', { userId: 8, revision: 2 }],
    ['the same number on the other site', { lease: { siteId: 'api', userId: 7, sessionRevision: 1 } }],
    ['a new login by the same user', { revision: 2 }],
  ]) {
    check(`a pending password removal follows only its own session when reopening for ${who}`, async (page) => {
      const profile = await openProfile(page, false)
      const clear = profile.getByRole('button', { name: '清除已记住的密码' })
      await page.evaluate(() => { window.profileTest.delayClear = true })
      await clear.click()
      await page.waitForFunction(() => Boolean(window.profileTest.finishClear))
      await page.evaluate((change) => window.profileTest.reopen(change), change)
      await profile.getByText('本机', { exact: true }).waitFor()
      const disabled = await clear.isDisabled()
      await page.evaluate(() => window.profileTest.finishClear())
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      assert.equal(await clear.count(), change ? 1 : 0)
      assert.equal(disabled, !change)
      assert.equal(await page.evaluate(() => window.profileTest.calls.clears), 1)
      if (change) {
        assert.equal(await clear.isEnabled(), true)
        assert.equal(await page.evaluate(() => window.profileTest.calls.sessionChecks), 0)
      } else {
        assert.equal(await profile.getByText(/下次登录时勾选/).isVisible(), true)
        await page.evaluate(() => window.profileTest.finishCheck())
      }
    })
  }

  for (const failSession of [false, true]) {
    check(`a cleared password stays cleared when the local check ${failSession ? 'cannot read the session' : 'is still pending'}`, async (page) => {
      const profile = await openProfile(page, failSession)
      const clear = profile.getByRole('button', { name: '清除已记住的密码' })
      // 清除前的资料通知已经读到了旧值，故意让它最后才回来。
      await page.evaluate(() => {
        window.profileTest.holdOld = true
        window.profileTest.changed()
      })
      await page.waitForFunction(() => Boolean(window.profileTest.finishOld))
      await clear.click()
      const afterPaint = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      await afterPaint()
      if (!failSession) assert.equal(await page.evaluate(() => Boolean(window.profileTest.finishCheck)), true)
      assert.equal(await clear.count(), 0)
      assert.equal(await profile.getByText('这台电脑已记住密码').count(), 0)
      assert.equal(await profile.getByText(/下次登录时勾选/).isVisible(), true)
      await page.evaluate(() => window.profileTest.finishCheck?.())
      await afterPaint()
      await page.evaluate(() => window.profileTest.finishOld())
      await afterPaint()
      assert.equal(await clear.count(), 0)
      assert.equal(await profile.getByText(/下次登录时勾选/).isVisible(), true)
      assert.equal(await profile.getByText('本机', { exact: true }).evaluate((row) => row === window.profileTest.device), true)
      assert.deepEqual(await page.evaluate(() => window.profileTest.calls), { clears: 1, profiles: 2, devices: 1, sessionChecks: 1 })

      // 后来的新通知仍然生效。无法确认归属时，既不能说已记住，也不能说没记住。
      await page.evaluate(() => {
        window.profileTest.unknown = true
        window.profileTest.changed()
      })
      await profile.getByText(/暂时无法确认是否已记住密码/).waitFor()
      assert.equal(await clear.count(), 0)
      assert.equal(await profile.getByText(/下次登录时勾选/).count(), 0)
    })
  }
}
