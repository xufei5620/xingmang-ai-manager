import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { openFixturePage } from './fixture-readiness.mjs'
import { actionTimeoutMs, navigationTimeoutMs, projectRoot, withBrowserFixture } from './harness.mjs'

async function withFixture(run, { viewport = { width: 1100, height: 760 } } = {}) {
  await withBrowserFixture({ viewport }, async (fixture) => {
    await run(await fixture.newPage(), fixture.baseUrl)
  })
}

// Every case in this suite opens its own cold page, so first paint waits on Vite
// transforming the fixture's module graph on demand. Waiting for the mount on the
// shared budget keeps that out of the cases' own timeouts, which stay at the
// default so a real regression still fails fast. This suite runs in the Windows
// node shard, where a page can also lose its navigation outright, so the budget
// is spent as up to three navigations rather than one.
async function visit(page, url) {
  await openFixturePage(page, url, (timeout) => page.locator('#root > *').first().waitFor({ timeout }), { label: 'account commerce fixture' })
}

// 控件的暗色底可能是半透明叠加（disabled 就是 rgba(255,255,255,.075)），只看
// backgroundColor 会把 255 当成「亮底」误判。把从祖先到自身的背景依次画进 1x1 画布，
// 取的才是用户真正看到的那个颜色。
async function compositedBackgroundColor(locator) {
  return locator.evaluate((element) => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const context = canvas.getContext('2d')
    const ancestors = []
    for (let current = element; current; current = current.parentElement) ancestors.unshift(current)
    for (const ancestor of ancestors) {
      context.fillStyle = getComputedStyle(ancestor).backgroundColor
      context.fillRect(0, 0, 1, 1)
    }
    const pixels = Array.from(context.getImageData(0, 0, 1, 1).data)
    return `rgb(${pixels.slice(0, 3).join(', ')})`
  })
}

function parseRgb(value) {
  const channels = value.match(/[\d.]+/g)?.slice(0, 3).map(Number)
  if (!channels || channels.length !== 3) throw new Error(`无法解析颜色: ${value}`)
  return channels
}

function relativeLuminance(value) {
  const [red, green, blue] = parseRgb(value).map((channel) => {
    const normalized = channel / 255
    return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrastRatio(foreground, background) {
  const foregroundLuminance = relativeLuminance(foreground)
  const backgroundLuminance = relativeLuminance(background)
  return (Math.max(foregroundLuminance, backgroundLuminance) + 0.05)
    / (Math.min(foregroundLuminance, backgroundLuminance) + 0.05)
}

test('orders expose loading, retry a failed request, and render the returned order', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=orders-retry`)
    await assert.doesNotReject(() => page.getByRole('heading', { name: '正在读取订单' }).waitFor())
    await page.evaluate(() => window.releaseFirstOrderRequest())
    const retry = page.getByRole('button', { name: '重试' })
    await retry.waitFor()
    assert.match(await page.getByRole('alert').innerText(), /订单服务暂时不可用/)
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.orderCalls), 1)

    await retry.click()
    await page.getByText('XM-ORDER-20260815').waitFor()
    assert.equal(await page.getByText('支付宝', { exact: true }).count(), 1)
    assert.equal(await page.getByText('已到账', { exact: true }).count(), 1)
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.orderCalls), 2)
  })
})

test('redemption blocks duplicate submits, recovers after failure, and refreshes after success', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=redeem-retry`)
    const input = page.getByPlaceholder('输入兑换码')
    const submit = page.getByRole('button', { name: '立即兑换' })
    await input.fill('FIRST-FAILS')
    // 兑换按钮只在请求在途的那段时间里是禁用的（夹具里约 120 毫秒），从 Node 侧
    // 等这个瞬时状态在慢一点的 runner 上必然赛跑：往返一趟回来时按钮早就恢复了，
    // 于是整条用例干等到默认超时。把「点一次、读在途状态、再点一次」放进同一个
    // 页面任务里，这段窗口就不可能在中间关闭，断言的仍是原来那两件事：在途时按钮
    // 禁用且文案变为「正在兑换…」，以及在途时的第二次提交不会再发一次请求。
    const duringSubmit = await page.evaluate(async () => {
      const button = document.querySelector('.account-redeem .primary-button')
      if (!(button instanceof HTMLButtonElement)) throw new Error('未找到兑换提交按钮')
      button.click()
      // React 把这次点击产生的更新排在微任务里刷新，所以要先把微任务排空再读按钮。
      // 排空微任务不会让夹具那 120 毫秒的定时器有机会触发，窗口因此不会中途关闭。
      for (let attempt = 0; attempt < 50 && !button.disabled; attempt += 1) await Promise.resolve()
      const snapshot = { disabled: button.disabled, label: button.textContent?.trim() ?? '' }
      button.click()
      return snapshot
    })
    assert.equal(duringSubmit.disabled, true)
    assert.equal(duringSubmit.label, '正在兑换…')
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.redeemCalls), 1)

    await page.getByTestId('toast').filter({ hasText: '兑换码无效或已使用' }).waitFor()
    assert.equal(await submit.isEnabled(), true)
    assert.equal(await input.inputValue(), 'FIRST-FAILS')

    await input.fill('SECOND-SUCCEEDS')
    await submit.click()
    await page.getByTestId('toast').filter({ hasText: '兑换成功，已增加' }).waitFor()
    assert.equal(await input.inputValue(), '')
    assert.equal(await page.getByTestId('refresh-version').textContent(), '1')
    const state = await page.evaluate(() => window.accountCommerceHarness)
    assert.equal(state.orderCalls, 0)
    assert.equal(state.redeemCalls, 2)
    assert.equal(state.refreshCalls, 1)
  })
})

test('top-up payment exits the waiting state when the payment window reports a timeout', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=visual&section=topup`)
    const submit = page.getByRole('button', { name: '确认充值' })
    await submit.waitFor()
    await assert.doesNotReject(() => submit.waitFor({ state: 'visible' }))
    await page.waitForFunction(() => {
      const button = Array.from(document.querySelectorAll('button'))
        .find((candidate) => candidate.textContent?.includes('确认充值'))
      return button instanceof HTMLButtonElement && !button.disabled
    })
    await submit.click()
    await page.getByRole('button', { name: '使用支付宝支付' }).click()
    await page.getByText('正在等待支付结果', { exact: true }).waitFor()

    await page.evaluate(() => window.emitPaymentWindowTerminal({
      status: 'expired',
      tradeNo: 'XM-VISUAL-PAYMENT',
    }))

    await page.getByText('支付已超时', { exact: true }).waitFor()
    assert.equal(await page.getByText('正在等待支付结果', { exact: true }).count(), 0)
    assert.match(await page.getByTestId('toast').innerText(), /支付已超时/)
  })
})

test('top-up payment reports a manually closed payment window without cancelling the order', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=visual&section=topup`)
    const submit = page.getByRole('button', { name: '确认充值' })
    await submit.waitFor()
    await page.waitForFunction(() => {
      const button = Array.from(document.querySelectorAll('button'))
        .find((candidate) => candidate.textContent?.includes('确认充值'))
      return button instanceof HTMLButtonElement && !button.disabled
    })
    await submit.click()
    await page.getByRole('button', { name: '使用支付宝支付' }).click()
    await page.getByText('正在等待支付结果', { exact: true }).waitFor()

    await page.evaluate(() => window.emitPaymentWindowTerminal({
      status: 'closed',
      tradeNo: 'XM-VISUAL-PAYMENT',
    }))

    await page.getByText('支付窗口已关闭', { exact: true }).waitFor()
    assert.equal(await page.getByText('正在等待支付结果', { exact: true }).count(), 0)
    assert.match(await page.getByRole('status').filter({ hasText: '支付窗口已关闭' }).innerText(), /订单没有取消/)
    assert.match(await page.getByTestId('toast').innerText(), /支付窗口已手动关闭/)
  })
})

test('a top-up window closed before its open reply still reports settlement after dismissal', async () => {
  await withBrowserFixture({ sameOriginOnly: true, actionTimeoutMs, navigationTimeoutMs }, async (fixture) => {
    const page = await fixture.newPage()
    await visit(page, `${fixture.baseUrl}/e2e/v2-business-fixture.html?page=account&accountTab=recharge`)
    await page.getByRole('button', { name: '到账 $10，实付 ¥10.00', exact: true }).waitFor()
    await page.evaluate(() => window.topupQuoteHarness.holdNextPayment())
    await page.getByTestId('account-recharge-submit').click()
    await page.waitForFunction(() => JSON.parse(document.documentElement.dataset.calls ?? '[]').some((call) => call.name === 'create-topup-payment'))
    await page.evaluate(() => {
      window.emitPaymentWindowTerminal({ status: 'closed', tradeNo: 'XM-VISUAL-TOPUP', confirming: true })
      window.topupQuoteHarness.releasePayment()
    })
    const notice = page.getByTestId('account-payment-notice')
    await notice.getByText('正在确认订单 XM-VISUAL-TOPUP 是否到账…', { exact: true }).waitFor()
    await notice.getByRole('button', { name: '收起提示', exact: true }).click()
    await page.evaluate(() => window.emitPaymentWindowTerminal({ status: 'success', tradeNo: 'OTHER-ORDER' }))
    assert.equal(await notice.count(), 0)
    await page.evaluate(() => window.emitPaymentWindowTerminal({ status: 'success', tradeNo: 'XM-VISUAL-TOPUP' }))
    await notice.getByText('订单 XM-VISUAL-TOPUP 已到账，余额已更新。', { exact: true }).waitFor()
    await page.getByText('当前余额 $14.00', { exact: true }).waitFor()
  })
})

test('profile save remains retryable after failure and reloads the accepted display name', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=profile-retry`)
    const input = page.getByLabel('显示名称')
    await input.waitFor()
    assert.equal(await input.inputValue(), '交互测试用户')
    await input.fill('新的显示名称')
    await page.getByRole('button', { name: '保存资料' }).click()
    await page.getByTestId('toast').filter({ hasText: '资料服务暂时不可用' }).waitFor()
    assert.equal(await input.inputValue(), '新的显示名称')
    assert.equal(await page.getByRole('button', { name: '保存资料' }).isEnabled(), true)

    await page.getByRole('button', { name: '保存资料' }).click()
    await page.getByTestId('toast').filter({ hasText: '资料已更新' }).waitFor()
    assert.equal(await input.inputValue(), '新的显示名称')
    const state = await page.evaluate(() => window.accountCommerceHarness)
    assert.equal(state.profileUpdateCalls, 2)
    assert.equal(state.profileCalls, 2)
    assert.equal(state.profileName, '新的显示名称')
  })
})

test('security validates passwords and confirms every session revocation scope', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=security`)
    await page.locator('input[autocomplete="current-password"]').waitFor()

    await page.getByRole('button', { name: '确认修改' }).click()
    await page.getByText('请输入原密码', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.passwordCalls), 0)

    const originalPassword = page.locator('input[autocomplete="current-password"]')
    const newPasswords = page.locator('input[autocomplete="new-password"]')
    await originalPassword.fill('OldPass123')
    await newPasswords.nth(0).fill('NewPass123')
    await newPasswords.nth(1).fill('NewPass123')
    await page.getByRole('button', { name: '确认修改' }).click()
    await page.getByTestId('toast').filter({ hasText: '密码修改成功' }).waitFor()
    assert.equal(await originalPassword.inputValue(), '')
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.rememberedLoginClears), 1)

    await page.locator('[data-account-tab="devices"]').click()
    await page.getByText('10.0.0.2', { exact: false }).waitFor()

    const remoteA = page.locator('.account-session-list article').filter({ hasText: '10.0.0.2' })
    await remoteA.getByRole('button', { name: '撤销' }).click()
    let dialog = page.getByRole('alertdialog', { name: '撤销此登录设备' })
    await dialog.waitFor()
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.sessionRevokeCalls), 0)
    await dialog.getByRole('button', { name: '确认退出' }).click()
    await remoteA.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.sessionRevokeCalls), 1)

    await page.getByRole('button', { name: '退出其他设备' }).click()
    dialog = page.getByRole('alertdialog', { name: '退出所有其他设备' })
    await dialog.waitFor()
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.otherSessionRevokeCalls), 0)
    await dialog.getByRole('button', { name: '确认退出' }).click()
    await page.locator('.account-session-list article').filter({ hasText: '10.0.0.3' }).waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.otherSessionRevokeCalls), 1)

    const current = page.locator('.account-session-list article').filter({ hasText: '10.0.0.1' })
    await current.getByRole('button', { name: '退出当前设备' }).click()
    dialog = page.getByRole('alertdialog', { name: '退出当前设备' })
    await dialog.waitFor()
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.logoutCalls), 0)
    await dialog.getByRole('button', { name: '确认退出' }).click()
    await page.waitForFunction(() => window.accountCommerceHarness.logoutCalls === 1)
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.sessionRevokeCalls), 2)
  })
})

test('local tutorial searches, recovers empty results, navigates internally, and opens support callbacks', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, baseUrl + '/e2e/account-commerce-fixture.html?scenario=tutorial')
    const search = page.getByRole('searchbox', { name: '搜索教程' })
    await search.fill('管理员 镜像')
    await page.getByRole('heading', { name: '自动安装与更新' }).waitFor()
    assert.equal(await page.getByText('1 个主题', { exact: true }).count(), 1)
    await page.getByRole('button', { name: '打开安装卸载' }).click()
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.navigationTarget), 'maintenance')

    await search.fill('充值')
    await page.getByRole('heading', { name: '账户、充值与 Key' }).waitFor()
    await page.getByRole('button', { name: '打开个人中心' }).click()
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.accountCenterCalls), 1)

    await search.fill('不存在的主题')
    await page.getByRole('heading', { name: '没找到相关教程' }).waitFor()
    await page.getByRole('button', { name: '清除搜索' }).click()
    await page.getByRole('heading', { name: '首次使用' }).waitFor()
    await page.getByRole('navigation', { name: '教程目录' }).getByRole('button', { name: '出问题怎么办' }).click()
    await page.getByRole('heading', { name: '出问题怎么办' }).waitFor()
    await page.getByRole('button', { name: '打开检查' }).click()
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.navigationTarget), 'health')

    await page.getByRole('button', { name: '联系售后' }).click()
    await page.getByRole('button', { name: '打开售后会话' }).click()
    const state = await page.evaluate(() => window.accountCommerceHarness)
    assert.equal(state.supportCalls, 2)
    assert.equal(await page.locator("a[href*='feishu'], a[href*='s4621e8xzb']").count(), 0)
    assert.doesNotMatch((await page.locator('body').innerText()).toLowerCase(), /feishu|s4621e8xzb/)
  })
})

test('usage logs support filters, advanced search, pagination, reset and keyboard-dismissed details', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=visual&section=usage&theme=dark`)
    await page.locator('[data-account-tab="usage"]').waitFor()
    assert.equal(await page.getByText('日志明细', { exact: true }).count(), 0)
    assert.equal((await page.locator('.account-usage-heading').innerText()).trim(), '43 条记录')
    const activeUsageNav = page.locator('[data-account-tab="usage"]')
    const inactiveDashboardNav = page.locator('[data-account-tab="dashboard"]')
    await inactiveDashboardNav.hover()
    assert.equal(await activeUsageNav.getAttribute('aria-current'), 'page')
    assert.equal(await inactiveDashboardNav.getAttribute('aria-current'), null)
    assert.notEqual(
      await activeUsageNav.evaluate((element) => getComputedStyle(element).backgroundColor),
      await inactiveDashboardNav.evaluate((element) => getComputedStyle(element).backgroundColor),
    )
    await page.screenshot({ path: 'test-results/account-usage-hover-dark.png', fullPage: false })
    await page.getByLabel('模型名称').fill(' gpt-5.4 ')
    await page.getByLabel('分组').fill(' codex-pro ')
    await page.getByLabel('日志类型').selectOption('2')
    await page.getByRole('button', { name: /更多筛选/ }).click()
    await page.getByLabel('令牌名称').fill(' Codex-Pro 主密钥 ')
    await page.getByLabel('请求 ID', { exact: true }).fill(' req-fixture-1 ')
    await page.getByLabel('上游请求 ID').fill(' up-fixture-1 ')
    await page.getByRole('button', { name: '搜索' }).click()
    await page.waitForFunction(() => window.accountCommerceHarness.usageQueries.length >= 2)
    const searched = await page.evaluate(() => window.accountCommerceHarness.usageQueries.at(-1))
    assert.deepEqual(searched, {
      page: 1, pageSize: 20, type: 2, modelName: 'gpt-5.4', group: 'codex-pro',
      tokenName: 'Codex-Pro 主密钥', requestId: 'req-fixture-1', upstreamRequestId: 'up-fixture-1',
    })

    await page.getByRole('button', { name: '第 2 页' }).click()
    await page.waitForFunction(() => window.accountCommerceHarness.usageQueries.at(-1)?.page === 2)
    assert.equal((await page.evaluate(() => window.accountCommerceHarness.usageQueries.at(-1))).page, 2)

    await page.locator('.account-usage-table-row').first().click()
    const dialog = page.getByRole('dialog', { name: '日志详情' })
    await dialog.waitFor()
    assert.match(await dialog.innerText(), /缓存读取 Token/)
    assert.match(await dialog.innerText(), /req-fixture-1/)
    await dialog.getByRole('button', { name: '关闭日志详情' }).press('Escape')
    await dialog.waitFor({ state: 'detached' })

    await page.getByRole('button', { name: '重置' }).click()
    await page.waitForFunction(() => window.accountCommerceHarness.usageQueries.at(-1)?.page === 1 && !window.accountCommerceHarness.usageQueries.at(-1)?.modelName)
    assert.equal(await page.getByLabel('模型名称').inputValue(), '')
    assert.equal(await page.getByLabel('令牌名称').inputValue(), '')
  })
})

test('task logs support status filters, pagination and details', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=visual&section=tasks`)
    await page.locator('[data-account-tab="tasks"]').waitFor()
    assert.equal((await page.locator('.account-task-heading').innerText()).trim(), '22 条记录')
    const firstTaskRow = page.locator('.account-task-table-row').first()
    assert.match(await firstTaskRow.innerText(), /Sora/)
    assert.doesNotMatch(await firstTaskRow.innerText(), /(^|\s)55(\s|$)/)
    await page.getByLabel('平台').fill(' openai ')
    await page.getByLabel('状态').selectOption('SUCCESS')
    await page.getByLabel('动作').fill(' video ')
    await page.getByRole('button', { name: '搜索' }).click()
    await page.waitForFunction(() => window.accountCommerceHarness.taskQueries.length >= 2)
    assert.deepEqual(await page.evaluate(() => window.accountCommerceHarness.taskQueries.at(-1)), {
      page: 1, pageSize: 20, platform: 'openai', status: 'SUCCESS', action: 'video',
    })
    await page.getByRole('button', { name: '第 2 页' }).click()
    await page.waitForFunction(() => window.accountCommerceHarness.taskQueries.at(-1)?.page === 2)

    await page.locator('.account-task-table-row').nth(1).click()
    const dialog = page.getByRole('dialog', { name: '任务详情' })
    await dialog.waitFor()
    assert.match(await dialog.innerText(), /上游服务暂时不可用/)
    await page.getByRole('button', { name: '关闭任务详情' }).click()
    await dialog.waitFor({ state: 'detached' })
  })
})

test('legacy account deep links map into the nine-tab workspace and preserve secondary destinations', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=visual&section=orders`)
    assert.equal(await page.getByRole('tab', { name: '我的订单', exact: true }).getAttribute('aria-selected'), 'true')
    await page.getByRole('tab', { name: '我的账号', exact: true }).click()
    assert.equal(await page.locator('.account-center-recharge-button').count(), 1)
    await page.locator('.account-center-recharge-button').click()
    assert.equal(await page.getByRole('tab', { name: '充值与订阅', exact: true }).getAttribute('aria-selected'), 'true')
    assert.equal(await page.getByRole('tab', { name: '余额充值', exact: true }).getAttribute('aria-selected'), 'true')
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=visual&section=security`)
    assert.equal(await page.locator('[data-account-tab="overview"]').getAttribute('aria-current'), 'page')
    assert.equal(await page.getByRole('tab', { name: '修改密码', exact: true }).getAttribute('aria-selected'), 'true')
  })
})

test('nine account tabs activate manually and preserve drafts and loaded filter state', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=visual&section=profile`)
    const tabs = page.getByRole('tablist', { name: '个人中心分区' })
    assert.equal(await tabs.getByRole('tab').count(), 9)
    const overview = tabs.getByRole('tab', { name: '我的账号', exact: true })
    await page.getByLabel('显示名称', { exact: true }).fill('保留的账号草稿')
    await overview.focus()
    await overview.press('ArrowRight')
    const dashboard = tabs.getByRole('tab', { name: '用量看板', exact: true })
    assert.equal(await dashboard.evaluate((element) => element === document.activeElement), true)
    assert.equal(await overview.getAttribute('aria-selected'), 'true')
    assert.equal(await page.locator('.account-dashboard-panel').count(), 0)
    await dashboard.press('Enter')
    assert.equal(await dashboard.getAttribute('aria-selected'), 'true')
    await dashboard.press('End')
    assert.equal(await tabs.getByRole('tab', { name: '登录设备', exact: true }).evaluate((element) => element === document.activeElement), true)
    assert.equal(await dashboard.getAttribute('aria-selected'), 'true')
    await page.keyboard.press('Home')
    await page.keyboard.press('Enter')
    assert.equal(await page.getByLabel('显示名称', { exact: true }).inputValue(), '保留的账号草稿')

    await tabs.getByRole('tab', { name: '调用明细', exact: true }).click()
    await page.getByLabel('模型名称', { exact: true }).fill('gpt-5.4')
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    await page.waitForFunction(() => window.accountCommerceHarness.usageQueries.at(-1)?.modelName === 'gpt-5.4')
    const requestCount = await page.evaluate(() => window.accountCommerceHarness.usageQueries.length)
    await tabs.getByRole('tab', { name: '我的订单', exact: true }).click()
    await tabs.getByRole('tab', { name: '调用明细', exact: true }).click()
    assert.equal(await page.getByLabel('模型名称', { exact: true }).inputValue(), 'gpt-5.4')
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.usageQueries.length), requestCount)

    await tabs.getByRole('tab', { name: '充值与订阅', exact: true }).click()
    assert.equal(await page.getByRole('tab', { name: '余额充值', exact: true }).getAttribute('aria-selected'), 'true')
    await page.getByRole('tab', { name: '余额充值', exact: true }).focus()
    await page.keyboard.press('End')
    assert.equal(await page.getByRole('tab', { name: '兑换码', exact: true }).evaluate((element) => element === document.activeElement), true)
    await page.keyboard.press('Enter')
    await page.getByPlaceholder('输入兑换码').fill('PRESERVED-DRAFT')
    await tabs.getByRole('tab', { name: '我的订单', exact: true }).click()
    await tabs.getByRole('tab', { name: '充值与订阅', exact: true }).click()
    assert.equal(await page.getByPlaceholder('输入兑换码').inputValue(), 'PRESERVED-DRAFT')
    await page.getByRole('button', { name: '立即兑换', exact: true }).click()
    await page.getByTestId('toast').filter({ hasText: '兑换成功' }).waitFor()
    await tabs.getByRole('tab', { name: '我的账号', exact: true }).click()
    assert.equal(await page.getByLabel('显示名称', { exact: true }).inputValue(), '保留的账号草稿')
    await page.getByRole('tab', { name: '账号概览', exact: true }).click()
    await page.getByRole('button', { name: '编辑资料', exact: true }).click()
    assert.equal(await page.locator('.account-center-body').evaluate((element) => element === document.activeElement), true)
    assert.equal(await page.getByLabel('显示名称', { exact: true }).inputValue(), '保留的账号草稿')
  })
})

test('login device errors wait for explicit retry and keep a recoverable device view', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=devices-retry`)
    await page.getByRole('alert').filter({ hasText: '设备服务暂时不可用' }).waitFor()
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.sessionListCalls), 1)
    await page.getByRole('tab', { name: '我的账号', exact: true }).click()
    await page.getByRole('tab', { name: '登录设备', exact: true }).click()
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.sessionListCalls), 1)
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await page.getByText('10.0.0.2', { exact: false }).waitFor()
    assert.equal(await page.evaluate(() => window.accountCommerceHarness.sessionListCalls), 2)
  })
})

test('sidebar keeps the full balance visible and uses stable collapsed icon slots', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, baseUrl + '/e2e/account-commerce-fixture.html?scenario=sidebar&theme=dark')
    const sidebar = page.locator('.sidebar')
    const balance = page.locator('.account-balance')
    await balance.waitFor()
    assert.equal((await balance.locator('.account-balance-label').textContent())?.trim(), '余额')
    assert.equal((await balance.locator('.account-balance-value').textContent())?.trim(), '$12345.67')
    assert.equal(await page.locator('.account-recharge-button').count(), 1)
    assert.equal((await balance.locator('.account-recharge-button').textContent())?.trim(), '充值')
    assert.equal(await balance.locator('.account-refresh-button').count(), 1)
    assert.equal(await page.locator('.account-actions .account-refresh-button').count(), 0)
    const refreshBeforeRecharge = await page.evaluate(() => {
      const refresh = document.querySelector('.account-balance .account-refresh-button')
      const recharge = document.querySelector('.account-balance .account-recharge-button')
      if (!(refresh instanceof HTMLElement) || !(recharge instanceof HTMLElement)) return false
      return refresh.compareDocumentPosition(recharge) === Node.DOCUMENT_POSITION_FOLLOWING
    })
    assert.equal(refreshBeforeRecharge, true)

    const expanded = await page.evaluate(() => {
      const sidebar = document.querySelector('.sidebar')
      const balance = document.querySelector('.account-balance')
      const accountCopy = document.querySelector('.account-copy')
      const serviceButtons = Array.from(document.querySelectorAll('.sidebar-service-button'))
      if (!(sidebar instanceof HTMLElement) || !(balance instanceof HTMLElement) || !(accountCopy instanceof HTMLElement)) return null
      const sidebarRect = sidebar.getBoundingClientRect()
      const balanceRect = balance.getBoundingClientRect()
      const serviceRects = serviceButtons.map((button) => button.getBoundingClientRect())
      return {
        documentOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        balanceClipped: balance.scrollWidth > balance.clientWidth,
        balanceInsideSidebar: balanceRect.left >= sidebarRect.left && balanceRect.right <= sidebarRect.right,
        serviceRows: serviceRects.map((rect) => Math.round(rect.top)),
        systemLabel: document.querySelector('.nav-more-toggle .nav-label')?.textContent,
      }
    })
    assert.ok(expanded)
    assert.equal(expanded.documentOverflow, false)
    assert.equal(expanded.balanceClipped, false)
    assert.equal(expanded.balanceInsideSidebar, true)
    assert.deepEqual(expanded.serviceRows, [])
    assert.equal(await page.locator('.sidebar-service-button').count(), 0)
    assert.equal(await page.locator('.sidebar-official-button').count(), 0)
    assert.equal(expanded.systemLabel, '更多')
    assert.equal(await page.locator('.nav-more-toggle').getAttribute('aria-expanded'), 'false')
    assert.equal(await page.locator('.nav-more-items').count(), 0)
    for (const id of ['health', 'tutorial', 'settings']) {
      const destination = sidebar.locator(`[data-navigation-id="${id}"]`)
      assert.equal(await destination.count(), 1)
      await destination.click()
      assert.equal(await page.evaluate(() => window.accountCommerceHarness.navigationTarget), id)
    }
    await sidebar.screenshot({ path: 'test-results/sidebar-expanded-dark.png' })

    await page.getByRole('button', { name: '更多' }).click()
    assert.equal(await page.locator('.nav-more-toggle').getAttribute('aria-expanded'), 'true')
    const popover = page.locator('.nav-more-popover')
    await popover.waitFor()
    assert.deepEqual(await popover.locator('.nav-item').evaluateAll((elements) => elements.map((element) => element.getAttribute('data-navigation-id'))), ['backups', 'maintenance', 'feedback', 'updates'])
    const expandedPopoverRect = await popover.boundingBox()
    const expandedSidebarRect = await sidebar.boundingBox()
    assert.ok(expandedPopoverRect)
    assert.ok(expandedSidebarRect)
    assert.ok(expandedPopoverRect.x >= expandedSidebarRect.x + expandedSidebarRect.width)
    assert.ok(expandedPopoverRect.x + expandedPopoverRect.width <= 960)
    assert.ok(expandedPopoverRect.y >= 0)
    assert.ok(expandedPopoverRect.y + expandedPopoverRect.height <= 620)
    for (const id of ['backups', 'maintenance', 'feedback', 'updates']) {
      await popover.locator(`[data-navigation-id="${id}"]`).click()
      assert.equal(await page.evaluate(() => window.accountCommerceHarness.navigationTarget), id)
      await popover.waitFor({ state: 'detached' })
      await page.getByRole('button', { name: '更多' }).click()
      await popover.waitFor()
    }
    await page.locator('body').click({ position: { x: 600, y: 100 } })
    await popover.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.nav-more-toggle').getAttribute('aria-expanded'), 'false')

    await page.getByRole('button', { name: '收起侧边栏' }).click()
    await page.locator('.sidebar-collapsed').waitFor()
    await page.getByRole('button', { name: '更多' }).click()
    await popover.waitFor()
    assert.equal(await popover.locator('.nav-item').count(), 4)
    const popoverRect = await popover.boundingBox()
    assert.ok(popoverRect)
    assert.equal((await sidebar.boundingBox()).width, 60)
    assert.ok(popoverRect.x >= 60)
    assert.ok(popoverRect.x + popoverRect.width <= 960)
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '更多' }).click()
    await popover.waitFor()
    const collapsed = await page.evaluate(() => {
      const sidebar = document.querySelector('.sidebar')
      const nav = document.querySelector('.main-nav')
      const brand = document.querySelector('.brand-block')
      const bottom = document.querySelector('.sidebar-bottom')
      const root = document.querySelector('#root')
      const shell = document.querySelector('.app-shell')
      const items = Array.from(document.querySelectorAll('.main-nav > .nav-group > .nav-item'))
      const icons = items.map((item) => item.querySelector(':scope > svg'))
      if (!(sidebar instanceof HTMLElement) || !(nav instanceof HTMLElement) || !(brand instanceof HTMLElement)
        || !(bottom instanceof HTMLElement)
        || !(root instanceof HTMLElement) || !(shell instanceof HTMLElement)) return null
      const sidebarRect = sidebar.getBoundingClientRect()
      const navRect = nav.getBoundingClientRect()
      const brandRect = brand.getBoundingClientRect()
      const bottomRect = bottom.getBoundingClientRect()
      const rootRect = root.getBoundingClientRect()
      const shellRect = shell.getBoundingClientRect()
      return {
        pageScrollY: window.scrollY,
        documentScrollTop: document.documentElement.scrollTop,
        bodyScrollTop: document.body.scrollTop,
        rootScrollTop: root.scrollTop,
        shellScrollTop: shell.scrollTop,
        sidebarScrollTop: sidebar.scrollTop,
        navScrollLeft: nav.scrollLeft,
        navScrollTop: nav.scrollTop,
        nav: {
          left: navRect.left, right: navRect.right, width: navRect.width,
          clientWidth: nav.clientWidth, scrollWidth: nav.scrollWidth,
        },
        moreChevronDisplay: getComputedStyle(document.querySelector('.nav-more-chevron')).display,
        itemSizes: items.map((item) => {
          const rect = item.getBoundingClientRect()
          return {
            id: item.getAttribute('data-navigation-id') ?? item.getAttribute('aria-label') ?? item.textContent?.trim(),
            width: rect.width,
            height: rect.height,
            left: rect.left,
            right: rect.right,
          }
        }),
        iconSizes: icons.map((icon) => {
          if (!(icon instanceof SVGElement)) return null
          const rect = icon.getBoundingClientRect()
          return { width: rect.width, height: rect.height, left: rect.left, right: rect.right }
        }),
        sidebar: { top: sidebarRect.top, bottom: sidebarRect.bottom, left: sidebarRect.left, right: sidebarRect.right },
        brand: { top: brandRect.top, bottom: brandRect.bottom },
        bottom: { top: bottomRect.top, bottom: bottomRect.bottom },
        root: { top: rootRect.top, bottom: rootRect.bottom },
        shell: { top: shellRect.top, bottom: shellRect.bottom },
      }
    })
    assert.ok(collapsed)
    assert.deepEqual(
      {
        pageScrollY: collapsed.pageScrollY,
        documentScrollTop: collapsed.documentScrollTop,
        bodyScrollTop: collapsed.bodyScrollTop,
        rootScrollTop: collapsed.rootScrollTop,
        shellScrollTop: collapsed.shellScrollTop,
        sidebarScrollTop: collapsed.sidebarScrollTop,
      },
      { pageScrollY: 0, documentScrollTop: 0, bodyScrollTop: 0, rootScrollTop: 0, shellScrollTop: 0, sidebarScrollTop: 0 },
      `折叠侧栏祖先出现隐藏滚动: ${JSON.stringify(collapsed)}`,
    )
    assert.equal(collapsed.navScrollLeft, 0)
    assert.ok(collapsed.navScrollTop >= 0)
    assert.equal(collapsed.moreChevronDisplay, 'none')
    assert.ok(
      collapsed.brand.top >= 0 && collapsed.brand.bottom <= 620,
      `品牌区越过折叠侧栏边界: ${JSON.stringify({ brand: collapsed.brand, sidebar: collapsed.sidebar, nav: collapsed.nav, navScrollTop: collapsed.navScrollTop })}`,
    )
    assert.ok(
      collapsed.bottom.top >= 0 && collapsed.bottom.bottom <= 620,
      `账户与控制区越过折叠侧栏边界: ${JSON.stringify({ bottom: collapsed.bottom, sidebar: collapsed.sidebar, nav: collapsed.nav })}`,
    )
    for (const item of collapsed.itemSizes) {
      assert.deepEqual({ width: item.width, height: item.height }, { width: 44, height: 36 })
    }
    const outsideItems = collapsed.itemSizes.filter((item) => (
      item.left < collapsed.sidebar.left || item.right > collapsed.sidebar.right
    ))
    assert.deepEqual(
      outsideItems,
      [],
      `导航项越过折叠侧栏边界: ${JSON.stringify({ outsideItems, sidebar: collapsed.sidebar, nav: collapsed.nav })}`,
    )
    for (const icon of collapsed.iconSizes) {
      assert.ok(icon)
      assert.deepEqual({ width: icon.width, height: icon.height }, { width: 20, height: 20 })
      assert.ok(icon.left >= collapsed.sidebar.left && icon.right <= collapsed.sidebar.right)
    }
    await sidebar.screenshot({ path: 'test-results/sidebar-collapsed-dark.png' })
  }, { viewport: { width: 960, height: 620 } })
})

test('StrictMode account panels finish their initial requests instead of staying on loading overlays', async () => {
  await withFixture(async (page, baseUrl) => {
    for (const section of ['dashboard', 'usage', 'tasks']) {
      await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=visual&section=${section}&strict=true`)
      await page.waitForFunction(() => !document.body.textContent?.includes('正在汇总模型调用数据')
        && !document.body.textContent?.includes('正在读取使用日志')
        && !document.body.textContent?.includes('正在读取任务日志'))
      assert.equal(await page.locator('[aria-busy="true"]').count(), 0)
    }
  })
})

test('sidebar started collapsed keeps every primary icon inside the rail', async () => {
  await withFixture(async (page, baseUrl) => {
    await visit(page, baseUrl + '/e2e/account-commerce-fixture.html?scenario=sidebar&theme=dark&collapsed=true&more=true')
    await page.locator('.main-nav > .nav-group > .nav-item').first().waitFor({ state: 'visible' })
    const result = await page.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const sidebar = document.querySelector('.sidebar')
      const nav = document.querySelector('.main-nav')
      const items = Array.from(document.querySelectorAll('.main-nav > .nav-group > .nav-item'))
      if (!(sidebar instanceof HTMLElement) || !(nav instanceof HTMLElement)) return null
      nav.scrollLeft = 80
      nav.dispatchEvent(new Event('scroll'))
      const sidebarRect = sidebar.getBoundingClientRect()
      return {
        navScrollLeft: nav.scrollLeft,
        items: items.map((item) => {
          const icon = item.querySelector(':scope > svg')
          const itemRect = item.getBoundingClientRect()
          const iconRect = icon?.getBoundingClientRect()
          return {
            itemLeft: itemRect.left,
            itemRight: itemRect.right,
            iconLeft: iconRect?.left ?? -1,
            iconRight: iconRect?.right ?? -1,
          }
        }),
        sidebarLeft: sidebarRect.left,
        sidebarRight: sidebarRect.right,
      }
    })
    assert.ok(result)
    assert.ok(result.items.length > 0)
    assert.equal(result.navScrollLeft, 0)
    for (const item of result.items) {
      assert.ok(item.itemLeft >= result.sidebarLeft && item.itemRight <= result.sidebarRight)
      assert.ok(item.iconLeft >= result.sidebarLeft && item.iconRight <= result.sidebarRight)
    }
  }, { viewport: { width: 960, height: 620 } })
})

test('visual fixture renders every account section and tutorial in both themes', async () => {
  await withFixture(async (page, baseUrl) => {
    const sections = [
      ['overview', '我的账号', '$4.00'],
      ['dashboard', '用量看板', 'gpt-5.6-sol'],
      ['subscriptions', '充值与订阅', '星芒专业版'],
      ['topup', '充值与订阅', '支付宝'],
      ['orders', '我的订单', 'XM-ORDER-20260815'],
      ['redeem', '充值与订阅', null],
      ['usage', '调用明细', 'gpt-5.4'],
      ['tasks', '异步任务', 'sora-2'],
      ['keys', '密钥', 'Codex-Pro 主密钥'],
      ['invite', '邀请返利', 'FIXTURE'],
      ['profile', '我的账号', '显示名称'],
      ['security', '我的账号', '更新密码后'],
      ['devices', '登录设备', '10.0.0.2'],
      ['tutorial', '教程', '首次使用'],
    ]

    for (const theme of ['light', 'dark']) {
      for (const [section, heading, marker] of sections) {
        const url = new URL('/e2e/account-commerce-fixture.html', baseUrl)
        url.searchParams.set('scenario', 'visual')
        url.searchParams.set('theme', theme)
        url.searchParams.set('section', section)
        await visit(page, url.href)
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme)
        assert.equal(await page.locator('body').getAttribute('data-fixture-section'), section)
        await page.getByRole('heading', { name: heading, exact: true }).first().waitFor()
        if (section === 'redeem') {
          await page.getByPlaceholder('输入兑换码').waitFor()
        } else {
          const markerLocator = section === 'dashboard'
            ? page.locator('.account-dashboard-legend').getByText(marker, { exact: true }).first()
            : page.getByText(marker, { exact: false }).first()
          await markerLocator.waitFor()
        }
        const layout = await page.evaluate(() => ({
          clientWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
          clientHeight: document.documentElement.clientHeight,
          scrollHeight: document.documentElement.scrollHeight,
          hasAccountWorkspace: Boolean(document.querySelector('.account-center-workspace')),
          hasTutorial: Boolean(document.querySelector('.tutorial-page')),
        }))
        assert.equal(layout.scrollWidth <= layout.clientWidth, true, theme + '/' + section + ' 不应出现文档级横向溢出')
        assert.equal(layout.scrollHeight <= layout.clientHeight, true, theme + '/' + section + ' 不应出现文档级纵向溢出')
        assert.equal(layout.hasAccountWorkspace || layout.hasTutorial, true, theme + '/' + section + ' 应渲染可验收工作区')

        if (section === 'devices') {
          const scrollResult = await page.evaluate(() => {
            const body = document.querySelector('.account-center-body')
            const target = Array.from(document.querySelectorAll('button'))
              .find((element) => element.textContent?.includes('退出其他设备'))
            if (!(body instanceof HTMLElement) || !(target instanceof HTMLElement)) return null
            target.scrollIntoView({ block: 'end' })
            const bodyRect = body.getBoundingClientRect()
            const targetRect = target.getBoundingClientRect()
            return {
              scrolled: body.scrollTop > 0,
              visible: targetRect.top >= bodyRect.top - 1 && targetRect.bottom <= bodyRect.bottom + 1,
            }
          })
          assert.equal(scrollResult?.visible, true)
        }

        if (section === 'keys') {
          const stickyResult = await page.evaluate(() => {
            const table = document.querySelector('.account-center-keys-table')
            const actions = document.querySelector('.account-center-keys-row .account-center-keys-actions')
            if (!(table instanceof HTMLElement) || !(actions instanceof HTMLElement)) return null
            table.scrollLeft = table.scrollWidth
            const tableRect = table.getBoundingClientRect()
            const actionsRect = actions.getBoundingClientRect()
            return {
              scrolled: table.scrollLeft > 0,
              sticky: getComputedStyle(actions).position === 'sticky',
              visible: actionsRect.left >= tableRect.left - 1 && actionsRect.right <= tableRect.right + 1,
            }
          })
          assert.deepEqual(stickyResult, { scrolled: true, sticky: true, visible: true })
        }
      }
    }
  }, { viewport: { width: 960, height: 620 } })
})

test('dark account form controls use readable adaptive surfaces in every interaction state', async () => {
  await withFixture(async (page, baseUrl) => {
    const artifactDirectory = path.join(projectRoot, 'test-results', 'change-11')
    await fs.mkdir(artifactDirectory, { recursive: true })

    for (const section of ['usage', 'tasks']) {
      await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=visual&theme=dark&section=${section}`)
      const gridSelector = section === 'usage' ? '.account-usage-filter-grid' : '.account-task-filter-grid'
      const controls = page.locator(`${gridSelector} input, ${gridSelector} select`)
      await controls.first().waitFor()
      const styles = await controls.evaluateAll((elements) => elements.map((element) => {
        const style = getComputedStyle(element)
        const placeholder = element instanceof HTMLInputElement
          ? getComputedStyle(element, '::placeholder').color
          : null
        return {
          background: style.backgroundColor,
          border: style.borderTopColor,
          color: style.color,
          colorScheme: style.colorScheme,
          placeholder,
        }
      }))

      for (const style of styles) {
        assert.ok(Math.max(...parseRgb(style.background)) < 80, `${section} 暗色控件不应显示高亮白底`)
        assert.ok(contrastRatio(style.color, style.background) >= 4.5, `${section} 控件正文对比度不足`)
        assert.ok(contrastRatio(style.border, style.background) >= 1.3, `${section} 控件边界不清晰`)
        assert.equal(style.colorScheme, 'dark', `${section} 原生控件应使用暗色配色`)
        if (style.placeholder) {
          assert.ok(contrastRatio(style.placeholder, style.background) >= 4.5, `${section} placeholder 对比度不足`)
        }
      }

      const firstInput = controls.first()
      await firstInput.focus()
      await firstInput.evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => undefined)))
      })
      const focusStyle = await firstInput.evaluate((element) => {
        const style = getComputedStyle(element)
        const swatch = document.createElement('span')
        swatch.style.color = 'var(--accent)'
        element.parentElement.appendChild(swatch)
        const accent = getComputedStyle(swatch).color
        swatch.remove()
        return { background: style.backgroundColor, border: style.borderTopColor, shadow: style.boxShadow, accent }
      })
      assert.ok(Math.max(...parseRgb(focusStyle.background)) < 80, `${section} focus 状态不应变成亮色背景`)
      assert.equal(focusStyle.border, focusStyle.accent, `${section} focus 边框应使用当前皮肤的强调色`)
      assert.notEqual(focusStyle.shadow, 'none')

      // 背景色带 150ms 过渡：禁用之后立刻读，拿到的还是上一帧的 focus 底色，这条断言
      // 于是从来没真的看过 disabled 状态。等过渡跑完再读，macOS 上偶发的失败也随之消失。
      await firstInput.evaluate(async (element) => {
        element.disabled = true
        await Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => undefined)))
      })
      const disabledBackground = await compositedBackgroundColor(firstInput)
      assert.ok(Math.max(...parseRgb(disabledBackground)) < 60, `${section} disabled 状态不应变成亮色背景`)
    }

    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=visual&theme=light&section=usage`)
    const lightBackground = await page.locator('.account-usage-filter-grid input').first().evaluate((element) => getComputedStyle(element).backgroundColor)
    assert.ok(Math.min(...parseRgb(lightBackground)) > 230, '亮色主题应继续使用柔和浅色输入面')

    await visit(page, `${baseUrl}/e2e/account-commerce-fixture.html?scenario=visual&theme=dark&section=usage`)
    for (const selector of ['.account-usage-page-buttons button.active', '.account-center-recharge-button']) {
      const target = page.locator(selector).first()
      const background = await compositedBackgroundColor(target)
      const color = await target.evaluate((element) => getComputedStyle(element).color)
      assert.ok(contrastRatio(color, background) >= 4.5, `${selector} 文字对比度不足`)
    }
    await page.screenshot({ path: path.join(artifactDirectory, '1590x875-usage-dark.png'), fullPage: false })
  }, { viewport: { width: 1590, height: 875 } })
})

test('Change-8 account navigation and log tables pass multi-viewport visual checks', async () => {
  await withFixture(async (page, baseUrl) => {
    const artifactDirectory = path.join(projectRoot, 'test-results', 'change-8')
    await fs.mkdir(artifactDirectory, { recursive: true })
    const viewports = [
      { width: 960, height: 620 },
      { width: 1366, height: 768 },
      { width: 1590, height: 875 },
      { width: 3840, height: 2160 },
    ]
    for (const viewport of viewports) {
      await page.setViewportSize(viewport)
      for (const section of ['overview', 'dashboard', 'usage', 'tasks']) {
        const url = new URL('/e2e/account-commerce-fixture.html', baseUrl)
        url.searchParams.set('scenario', 'visual')
        url.searchParams.set('theme', 'dark')
        url.searchParams.set('section', section)
        await visit(page, url.href)
        await page.locator('.account-center-workspace').waitFor()
        if (section === 'dashboard') {
          await page.locator('.account-dashboard-legend').getByText('gpt-5.6-sol', { exact: true }).first().waitFor()
        }
        const metrics = await page.evaluate((targetSection) => {
          const workspace = document.querySelector('.account-center-workspace')
          const body = document.querySelector('.account-center-body')
          const navButtons = Array.from(document.querySelectorAll('.account-center-navigation nav button'))
          const tableSection = targetSection === 'usage' || targetSection === 'tasks'
          const table = document.querySelector(targetSection === 'usage' ? '.account-usage-table-scroll' : '.account-task-table-scroll')
          const sticky = document.querySelector(targetSection === 'usage' ? '.account-usage-table-row > :last-child' : '.account-task-table-row > :last-child')
          if (!(workspace instanceof HTMLElement) || !(body instanceof HTMLElement)) return null
          if (table instanceof HTMLElement) table.scrollLeft = table.scrollWidth
          const tableRect = table instanceof HTMLElement ? table.getBoundingClientRect() : null
          const stickyRect = sticky instanceof HTMLElement ? sticky.getBoundingClientRect() : null
          return {
            documentOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            documentOverflowY: document.documentElement.scrollHeight > document.documentElement.clientHeight,
            workspaceInsideViewport: workspace.getBoundingClientRect().right <= document.documentElement.clientWidth + 1,
            navButtonCount: navButtons.length,
            navButtonsVisible: navButtons.length > 0 && navButtons.every((button) => {
              const rect = button.getBoundingClientRect()
              return rect.width > 0 && rect.height > 0
            }),
            // 只有两个表格分区有横向滚动的末列,其余分区报 null。表格分区里
            // 选择器找不到表或末列,正是这条用例要抓的漂移,所以判 false 而不是放行。
            stickyVisible: tableSection
              ? Boolean(tableRect && stickyRect
                && getComputedStyle(sticky).position === 'sticky'
                && stickyRect.left >= tableRect.left - 1
                && stickyRect.right <= tableRect.right + 1)
              : null,
          }
        }, section)
        assert.ok(metrics)
        assert.equal(metrics.documentOverflowX, false, `${viewport.width}x${viewport.height}/${section} 文档横向溢出`)
        assert.equal(metrics.documentOverflowY, false, `${viewport.width}x${viewport.height}/${section} 文档纵向溢出`)
        assert.equal(metrics.workspaceInsideViewport, true)
        assert.ok(metrics.navButtonCount >= 4, `${viewport.width}x${viewport.height}/${section} 只找到 ${metrics.navButtonCount} 个账号导航按钮`)
        assert.equal(metrics.navButtonsVisible, true)
        assert.equal(metrics.stickyVisible, section === 'usage' || section === 'tasks' ? true : null, `${viewport.width}x${viewport.height}/${section} 表格末列未固定在可视区内`)
        await page.screenshot({
          path: path.join(artifactDirectory, `${viewport.width}x${viewport.height}-${section}-dark.png`),
          fullPage: false,
        })
      }
    }
  }, { viewport: { width: 1590, height: 875 } })
})
