import assert from 'node:assert/strict'

async function assertPaintedArrowTip(page, left, y) {
  // 滤镜能让箭头完全透明，命中区域和样式里的背景色却不变。沿中线取两端各 3 个像素。
  // 箭头向卡片内也伸了约 10px，对照色取内侧 12–14px 的空白，避开箭头和文字。
  const clip = { x: Math.round(left) - 7, y: Math.floor(y), width: 22, height: 1 }
  const png = await page.screenshot({ clip, scale: 'css' })
  const { tip, card } = await page.evaluate(async (bytes) => {
    const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }))
    const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height })
    const context = canvas.getContext('2d')
    context.drawImage(image, 0, 0)
    image.close()
    const sample = (x) => [...context.getImageData(x, 0, 3, 1).data]
    return { tip: sample(0), card: sample(canvas.width - 3) }
  }, [...png])
  assert.deepEqual(tip, card, 'the painted arrow tip must match the notice background')
}

export default function register({ check, open }) {
  let tracking = false
  // 预览页只画状态。这里接上正式的待发控制器，记录交给主程序的每一步。
  async function openFailedMessage(page, failureCode, installState = { phase: 'ready' }, permission) {
    if (!tracking) {
      // 首次加载时资源较多，保留同一份 React 的地址，避免另载一份。
      await page.addInitScript(() => performance.setResourceTimingBufferSize(2000))
      tracking = true
    }
    await open('首页')
    await page.evaluate(async ({ failureCode, installState, permission }) => {
      const loaded = performance.getEntriesByType('resource').map(({ name }) => name)
      const { default: React } = await import(loaded.find((name) => /\/deps\/react\.js/.test(name)))
      const { default: ReactDom } = await import(loaded.find((name) => /\/deps\/react-dom_client\.js/.test(name)))
      const { HostPendingMessage } = await import('/xingmang/panels/host/first-run/HostPendingMessage.tsx')
      const { HostHome } = await import('/xingmang/panels/host/chat/HostHome.tsx')
      const { emptyChatState } = await import('/xingmang/panels/host/chat/chat-session.ts')
      const { defaultHostHeroPreferences } = await import('/xingmang/panels/host/host-state.ts')
      const { useFirstRunHome } = await import('/xingmang/panels/host/first-run/use-first-run.ts')
      const { createFakeProvider } = await import('/xingmang/panels/host/fake-bridge.ts')
      const { toComposerProvider } = await import('/xingmang/panels/host/chat/provider-options.ts')
      const quiet = () => undefined
      const providerId = installState.providerId ?? 'codex'
      const draft = { providerId, text: '做周报', folderId: null, attachmentIds: [], skillIds: [], permissionMode: permission?.previous }
      const phase = installState.phase === 'failed' ? 'paused-on-install-failed' : 'dispatch-failed'
      const pendingSend = { phase, pendingSendId: 'p1', draft, failureCode, canEdit: true, dispatchedConversationId: null }
      const choices = permission ? { [providerId]: { permissionMode: permission.shown } } : {}
      const state = { ...emptyChatState, catalog: 'ready', providerId, providers: [toComposerProvider(createFakeProvider(providerId))], choices }
      const calls = window.pendingCalls = []
      const chat = { getState: () => state, onOpenCopy: quiet, followDefaultProvider: quiet, leaveProject: quiet, refreshSkills: quiet, returnToHome: (text) => calls.push(['home', text]) }
      const record = (name) => async (input) => {
        calls.push([name, input])
        return { ok: true, data: pendingSend }
      }
      const firstRun = {
        getState: async () => ({ ok: true, data: { defaultTool: { effectiveProviderId: providerId }, installState, pendingSend } }),
        retryDefaultToolInstall: record('prepare'),
        subscribe(listener) {
          window.announce = (phase = pendingSend.phase) => {
            const pending = window.announced = { ...pendingSend, phase }
            listener({ type: 'pending-send-changed', pendingSend: pending })
          }
          return quiet
        },
        async withdrawPendingSend(input) {
          calls.push(['withdraw', input])
          if (window.holdWithdrawal) await new Promise((resolve) => { window.finishWithdrawal = resolve })
          return { ok: true, data: { returnedDraft: draft, snapshot: { phase: 'withdrawn' } } }
        },
        beginEditPendingSend: record('begin'), commitEditPendingSend: record('commit'), retryDispatchPendingSend: record('retry'),
      }
      function Host() {
        const [atHome, setAtHome] = React.useState(false)
        const [balance, setBalance] = React.useState(null)
        window.showBalance = setBalance
        const [login, setLogin] = React.useState({ owner: 'xm:1', revision: 1 })
        const accountScope = React.useMemo(() => ({}), [login.owner])
        window.login = setLogin
        const api = React.useMemo(() => ({ ...firstRun, async getState() {
          const { data } = await firstRun.getState()
          return { ok: true, data: { ...data, sessionRevision: login.revision, pendingSend: { ...pendingSend } } }
        } }), [login])
        const onOpenPending = () => setAtHome(false)
        const home = useFirstRunHome({ firstRun: login.expired ? undefined : api, owner: login.owner, chat, chatState: state, balance, notify: quiet, onOpenPending, onLeavePending: quiet })
        window.shown = home?.snapshot
        if (atHome && home) return React.createElement(HostHome, {
          chat, state, firstRun: home, platform: 'windows', openFeatures: new Set(), dark: false, hero: defaultHostHeroPreferences,
          onHeroChange: quiet, onOpenConversation: quiet, onOpenPending, onOpenTeamwork: quiet, onOpenAgents: quiet, onOpenSkills: quiet, onNotify: quiet,
        })
        return home && React.createElement(HostPendingMessage, {
          accountScope, home, chat, state, platform: 'windows', openFeatures: new Set(), header: { back: { label: '首页', onBack: () => setAtHome(true) } }, onRecharge: quiet,
        })
      }
      const place = document.createElement('div')
      place.id = 'pending-test'
      place.style.cssText = 'position: fixed; inset: 0; z-index: 9999; background: #fff'
      document.body.append(place)
      ReactDom.createRoot(place).render(React.createElement(Host))
    }, { failureCode, installState, permission })
    const view = page.locator('#pending-test')
    await view.locator('.first-run-bubble').waitFor()
    return view
  }

  check('a failed pending message keeps extra words on Enter and sends them only on explicit retry', async (page) => {
    const view = await openFailedMessage(page, 'NETWORK_ERROR')
    const input = view.getByPlaceholder('补充要求')
    await input.fill('加上日期')
    await input.press('Enter')
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [])
    assert.equal(await input.inputValue(), '加上日期')
    await view.getByRole('button', { name: '重新发送' }).evaluate((button) => { button.click(); button.click() })
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [
      ['begin', { pendingSendId: 'p1' }], ['commit', { pendingSendId: 'p1', text: '做周报\n加上日期' }],
    ])
  })

  check('a paused message retries tool configuration once without resending directly', async (page) => {
    const view = await openFailedMessage(page, null, {
      providerId: 'codex', phase: 'failed', actionHint: 'configure-tool', retryable: true, failureKind: 'unknown', customerMessage: '请稍后重试。',
    })
    const alert = await view.getByRole('alert').textContent()
    assert.match(alert, /配置未完成/)
    assert.match(alert, /成功后自动发送/)
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [])
    await view.getByRole('button', { name: '重试配置' }).evaluate((button) => { button.click(); button.click() })
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [['prepare', {}]])
  })

  check('an unconfigured tool keeps the pending text and retries configuration with the addition only on resend', async (page) => {
    const view = await openFailedMessage(page, 'TOOL_NOT_CONFIGURED')
    const alert = await view.getByRole('alert').textContent()
    assert.match(alert, /配置未完成/)
    assert.match(alert, /先重新配置/)
    assert.doesNotMatch(alert, /服务暂时不可用|已就绪/)
    const input = view.getByPlaceholder('补充要求')
    await input.fill('加上日期')
    await input.press('Enter')
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [])
    assert.equal(await input.inputValue(), '加上日期')
    await view.getByRole('button', { name: '重新发送' }).click()
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [
      ['begin', { pendingSendId: 'p1' }], ['commit', { pendingSendId: 'p1', text: '做周报\n加上日期' }],
    ])
  })

  check('a setup retry includes the unsent addition before resuming the paused message', async (page) => {
    const view = await openFailedMessage(page, null, {
      providerId: 'codex', phase: 'failed', actionHint: 'configure-tool', retryable: true, failureKind: 'unknown', customerMessage: '请重试配置。',
    })
    await view.getByPlaceholder('补充要求').fill('加上日期')
    await view.getByRole('button', { name: '重试配置' }).click()
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [
      ['begin', { pendingSendId: 'p1' }], ['commit', { pendingSendId: 'p1', text: '做周报\n加上日期' }], ['prepare', {}],
    ])
  })

  for (const [providerId, label] of [['codex', '请求审批'], ['claude', '手动']]) {
    check(`a ${providerId} recheck commits the permission shown on the card before resuming`, async (page) => {
      const view = await openFailedMessage(page, null, {
        providerId, phase: 'failed', actionHint: 'configure-tool', retryable: false, failureKind: 'unknown', customerMessage: '请重新选择账号来源。',
      }, { previous: 'full-access', shown: 'ask' })
      assert.equal(await view.locator('.composer-permission').textContent(), label)
      await view.getByRole('button', { name: '重新检测' }).click()
      assert.deepEqual(await page.evaluate(() => window.pendingCalls), [
        ['begin', { pendingSendId: 'p1' }], ['commit', { pendingSendId: 'p1', text: '做周报', permissionMode: 'ask' }], ['prepare', {}],
      ])
    })
  }

  check('home explains automatic dispatch and resumes configuration once when there are no additions', async (page) => {
    const view = await openFailedMessage(page, null, {
      providerId: 'codex', phase: 'failed', actionHint: 'configure-tool', retryable: true, failureKind: 'unknown', customerMessage: '请稍后重试。',
    })
    await view.getByRole('button', { name: /首页/ }).click()
    const bar = view.locator('.first-run-bar')
    assert.match(await bar.innerText(), /配置成功后自动发送等待中的消息/)
    await bar.getByRole('button', { name: '重试配置' }).evaluate((button) => { button.click(); button.click() })
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [['prepare', {}]])
  })

  check('home takes an unsubmitted addition back for review before the pending card can resume setup once', async (page) => {
    const view = await openFailedMessage(page, null, {
      providerId: 'codex', phase: 'failed', actionHint: 'configure-tool', retryable: false, failureKind: 'unknown', customerMessage: '请重新选择账号来源。',
    })
    const input = view.getByPlaceholder('补充要求')
    await input.fill('加上日期')
    const back = view.getByRole('button', { name: /首页/ })
    await back.click()
    await view.getByRole('button', { name: '查看', exact: true }).click()
    assert.equal(await input.inputValue(), '加上日期')
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [])
    await back.click()
    const bar = view.locator('.first-run-bar')
    assert.match(await bar.innerText(), /请先核对补充要求，检测成功后自动发送等待中的消息/)
    await bar.getByRole('button', { name: '重新检测' }).evaluate((button) => { button.click(); button.click() })
    assert.equal(await input.inputValue(), '加上日期')
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [])
    assert.match(await view.getByRole('alert').innerText(), /检测成功后自动发送这条消息和补充要求/)
    await view.getByRole('button', { name: '重新检测' }).evaluate((button) => { button.click(); button.click() })
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [
      ['begin', { pendingSendId: 'p1' }], ['commit', { pendingSendId: 'p1', text: '做周报\n加上日期' }], ['prepare', {}],
    ])
  })

  check('a pending message blocked with an unknown balance can be sent manually once a positive balance arrives', async (page) => {
    const view = await openFailedMessage(page, 'INSUFFICIENT_BALANCE')
    const card = view.locator('.first-run-card.balance')
    assert.equal(await card.getByRole('button').textContent(), '充值')
    await page.evaluate(() => window.showBalance('12.00'))
    await card.getByText(/12/).waitFor()
    assert.equal(await card.getByRole('button').textContent(), '发送')
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [])
    await card.getByRole('button').click()
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [['retry', { pendingSendId: 'p1' }]])
  })

  check('withdrawing a failed message returns the original and local addition once without a send', async (page) => {
    const view = await openFailedMessage(page, 'NETWORK_ERROR')
    const input = view.getByPlaceholder('补充要求')
    await input.fill('补上日期\n保留格式')
    await input.press('Enter')
    await view.getByRole('button', { name: '撤回' }).evaluate((button) => { button.click(); button.click() })
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [
      ['withdraw', { pendingSendId: 'p1' }], ['home', '做周报\n补上日期\n保留格式'],
    ])
  })

  check('a repeated balance refusal keeps the first amount until a real dispatch fails again', async (page) => {
    const view = await openFailedMessage(page, 'INSUFFICIENT_BALANCE')
    const card = view.locator('.first-run-card.balance')
    await page.evaluate(() => window.showBalance('12.00'))
    await card.getByText(/12/).waitFor()
    await page.evaluate(() => window.announce())
    await page.waitForFunction(() => window.shown.pendingSend === window.announced)
    assert.equal(await card.getByRole('button').textContent(), '发送')
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [])
    await card.getByRole('button').click()
    await page.evaluate(() => { window.announce('auto-dispatching'); window.announce() })
    await page.waitForFunction(() => window.shown.pendingSend === window.announced)
    assert.equal(await card.getByRole('button').textContent(), '充值')
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [['retry', { pendingSendId: 'p1' }]])
  })

  check('a renewed login keeps the recharged action only for the original account and site', async (page) => {
    const view = await openFailedMessage(page, 'INSUFFICIENT_BALANCE')
    const card = view.locator('.first-run-card.balance')
    await page.evaluate(() => window.showBalance('12.00'))
    await card.getByText(/12/).waitFor()
    await page.evaluate(() => window.login({ owner: 'xm:1', expired: true }))
    await card.waitFor({ state: 'detached' })
    for (const [revision, owner, expected] of [[2, 'xm:1', '发送'], [3, 'api:1', '充值'], [4, 'api:2', '充值']]) {
      await page.evaluate((login) => window.login(login), { owner, revision })
      await page.waitForFunction((id) => window.shown?.sessionRevision === id, revision)
      assert.equal(await card.getByRole('button').textContent(), expected)
      if (revision === 3) {
        await page.evaluate(() => window.showBalance('18.00'))
        await card.getByText(/18/).waitFor()
        assert.equal(await card.getByRole('button').textContent(), '发送')
      }
    }
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [])
  })

  check('a delayed withdrawal cannot put a local addition into another account', async (page) => {
    const view = await openFailedMessage(page, 'INSUFFICIENT_BALANCE')
    await view.getByPlaceholder('补充要求').fill('加上日期')
    await page.evaluate(() => { window.holdWithdrawal = true })
    await view.getByRole('button', { name: '撤回' }).click()
    await page.evaluate(() => window.login({ owner: 'xm:2', revision: 2 }))
    await page.waitForFunction(() => window.shown?.sessionRevision === 2)
    await page.evaluate(() => window.finishWithdrawal())
    assert.deepEqual(await page.evaluate(() => window.pendingCalls), [['withdraw', { pendingSendId: 'p1' }]])
    assert.equal(await view.getByPlaceholder('补充要求').inputValue(), '')
  })

  check('the waiting message is edited from the keyboard and the focus comes back to the edit button', async (page) => {
    await open('第一次打开08_安装前已发送', '.first-run-message')
    const edit = page.getByRole('button', { name: '修改' })
    await edit.focus()
    await page.keyboard.press('Enter')
    const input = page.getByRole('textbox', { name: '修改内容' })
    assert.equal(await input.evaluate((element) => element === document.activeElement), true)
    await page.keyboard.type('，销售额按商品分类')
    await page.keyboard.press('Enter')
    await page.locator('.first-run-bubble', { hasText: '销售额按商品分类' }).waitFor()
    assert.equal(await edit.evaluate((element) => element === document.activeElement), true)
    await page.keyboard.press('Enter')
    await page.keyboard.type('不要这句')
    await page.keyboard.press('Escape')
    await edit.waitFor()
    assert.equal(await page.locator('.first-run-bubble', { hasText: '不要这句' }).count(), 0)
  })

  check('the upgrade notice points at its row in wide and narrow windows and blocks nothing', async (page) => {
    const notice = page.getByRole('region', { name: '安装配置已移至 AI 智能体' })
    for (const viewport of [{ width: 1440, height: 900 }, { width: 960, height: 560 }, { width: 853, height: 498 }]) {
      await page.setViewportSize(viewport)
      await open('旧版升级1_提示安装配置的新位置')
      await notice.waitFor()
      await notice.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)))
      const box = await notice.boundingBox()
      const row = await page.locator('.xm-nav-item.minor').boundingBox()
      assert.ok(box.x >= row.x + row.width, 'the notice must not cover the row it points at')
      assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, 'the notice must stay inside the window')
      const icon = await page.locator('.xm-nav-item.minor > svg').boundingBox()
      // 伪元素命中的是卡片本身。先在卡片左边扫过箭头，再沿中线找到尖端，不能只读样式里的底距。
      const tip = await notice.evaluate((element) => {
        const { left, top, bottom } = element.getBoundingClientRect()
        const arrow = getComputedStyle(element, '::before')
        if (Number(arrow.opacity) === 0 || arrow.backgroundColor !== getComputedStyle(element).backgroundColor) return null
        const hits = []
        for (let y = top + 0.5; y < bottom; y++) {
          if (document.elementFromPoint(left - 7, y) === element) hits.push(y)
        }
        if (!hits.length) return null
        const y = (hits[0] + hits.at(-1)) / 2
        let reach = 0
        while (reach < 12 && document.elementFromPoint(left - reach - 1, y) === element) reach++
        return { y, reach }
      })
      assert.notEqual(tip, null, 'the arrow tip must be visible outside the notice')
      assert.ok(Math.abs(tip.reach - 7 * Math.SQRT2) <= 1.5, 'the rotated square must meet the left edge at its centre')
      assert.ok(Math.abs(tip.y - (icon.y + icon.height / 2)) <= 1.5, 'the arrow must point at the middle of the icon')
      assert.ok(Math.abs(tip.y - (row.y + row.height / 2)) <= 1.5, 'the arrow must point at the middle of the row')
      assert.ok(box.y + box.height - tip.y - 7 >= 18, 'the arrow must stay on the straight part of the edge')
      await assertPaintedArrowTip(page, box.x, tip.y)
      assert.equal(await notice.evaluate((element) => element.contains(document.activeElement)), false)
      await page.keyboard.press('Control+k')
      await page.getByRole('dialog').waitFor()
    }
  })

  check('the upgrade notice leaves the right edge of the agents row clickable throughout sidebar expansion', async (page) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.setViewportSize({ width: 1179, height: 560 })
    await open('旧版升级1_提示安装配置的新位置', '.upgrade-notice')
    const sidebar = page.locator('.xm-sidebar')
    await page.locator('.upgrade-notice').evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)))
    // 侧栏和主面板同步滑动。只快进侧栏会把它移到主面板下面，测到别的遮挡。
    await sidebar.evaluate((element) => {
      element.addEventListener('transitionrun', function sample(event) {
        if (event.target !== element || event.propertyName !== 'width') return
        element.removeEventListener('transitionrun', sample)
        const row = element.querySelector('.xm-nav-item.minor')
        const slides = [
          element.getAnimations().find((animation) => animation.transitionProperty === 'width'),
          document.querySelector('.xm-main').getAnimations().find((animation) => animation.transitionProperty === 'left'),
        ]
        const missed = []
        for (const fraction of [0.1, 0.25, 0.5, 0.75, 0.95]) {
          for (const slide of slides) slide.currentTime = slide.effect.getTiming().duration * fraction
          const { right, top, height } = row.getBoundingClientRect()
          for (const y of [top + 8, top + height / 2, top + height - 8]) {
            const hit = document.elementFromPoint(right - 8, y)
            if (!row.contains(hit)) missed.push([fraction, y, hit?.className])
          }
        }
        window.blockedAgentsRow = missed
      })
    })
    await page.setViewportSize({ width: 1180, height: 560 })
    await page.waitForFunction(() => window.blockedAgentsRow)
    assert.deepEqual(await page.evaluate(() => window.blockedAgentsRow), [])
  })

  check('short windows keep the home composer and both upgrade actions reachable', async (page) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await open('旧版升级1_提示安装配置的新位置', '.upgrade-notice')
    const covered = []
    // 窗口 1600×560 在默认缩放、放大到 125% 后，分别只剩下这两种页面高度。
    for (const viewport of [{ width: 1280, height: 448 }, { width: 1024, height: 358 }]) {
      await page.setViewportSize(viewport)
      const blocked = await page.evaluate(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const input = document.querySelector('.composer-input textarea')
        const buttons = document.querySelectorAll('.upgrade-notice-buttons button')
        const missed = []
        if (buttons.length !== 2) missed.push('missing upgrade actions')
        for (const element of [input, document.querySelector('.composer-add'), document.querySelector('.composer-permission'), ...buttons]) {
          const box = element.getBoundingClientRect()
          const x = box.left + (element === input ? 8 : box.width / 2)
          if (!element.contains(document.elementFromPoint(x, box.top + box.height / 2))) {
            missed.push(element.getAttribute('aria-label') || element.textContent || element.className)
          }
        }
        return missed
      })
      if (blocked.length) covered.push({ viewport, blocked })
    }
    assert.deepEqual(covered, [])
  })
}
