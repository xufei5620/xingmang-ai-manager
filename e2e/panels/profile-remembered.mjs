import assert from 'node:assert/strict'

export default function register({ check, open }) {
  async function openProfile(page, failSession) {
    await open('首页')
    await page.evaluate(async (failSession) => {
      const resources = performance.getEntriesByType('resource').map(({ name }) => name)
      const { default: ReactDom } = await import(resources.find((name) => /\/deps\/react-dom_client\.js/.test(name)))
      const { profileSettings } = await import('/xingmang/panels/host/settings/local/ProfileSettings.tsx')
      const { createFakeBridge, createFakeSession } = await import('/xingmang/panels/host/fake-bridge.ts')
      const ok = (data) => ({ ok: true, data })
      const failure = { ok: false, error: { code: 'SERVER_ERROR', customerMessage: '暂时读不到', retryable: false } }
      const session = createFakeSession()
      const profile = { ...session.account, email: 'member@example.test', updatedAt: new Date().toISOString() }
      const calls = { clears: 0, profiles: 0, devices: 0, sessionChecks: 0 }
      const state = window.profileTest = { calls }
      const { bridge, emit } = createFakeBridge({ account: {
        getProfile: async () => { calls.profiles++; return ok(profile) },
        listLoginDevices: async () => { calls.devices++; return ok([]) },
        getSession: async () => {
          if (calls.clears) calls.sessionChecks++
          return failSession && calls.sessionChecks === 1 ? failure : ok(session)
        },
        getRememberedLogin: async () => {
          if (state.unknown) return failure
          const saved = calls.clears === 0
          if (saved && state.holdOld) await new Promise((resolve) => { state.finishOld = resolve })
          if (!saved && !failSession) await new Promise((resolve) => { state.finishCheck = resolve })
          return ok({ hasStoredCredential: saved, identifier: saved ? profile.username : null })
        },
        clearRememberedLogin: async () => { calls.clears++; return ok({ cleared: true }) },
      } })
      state.changed = () => emit.account({ type: 'profile-changed', sessionRevision: 1, profile })
      const place = document.createElement('div')
      place.id = 'profile-test'
      place.style.cssText = 'position: fixed; inset: 0; z-index: 9999; background: #fff'
      document.body.append(place)
      ReactDom.createRoot(place).render(profileSettings.render({ account: bridge.account, domains: bridge.domains.forSession(1), platform: 'windows' }))
    }, failSession)
    const profile = page.locator('#profile-test')
    await profile.getByText('本机', { exact: true }).evaluate((row) => { window.profileTest.device = row })
    return profile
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
