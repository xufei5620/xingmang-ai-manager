import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openFixturePage } from './fixture-readiness.mjs'
import { createBrowserFixture } from './harness.mjs'

const entry = new URL('./verify-app-1.0-pages.mjs', import.meta.url)
const shared = new URL('./verify-app-1.0.mjs', import.meta.url)

test('importing the original smoke does not parse the caller arguments or start Electron', () => {
  const probe = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    const api = await import(process.argv[1])
    console.log(typeof api.prepareSandbox, typeof api.signIn)
  `, shared.href, '--test-only'], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
  assert.equal(probe.status, 0, probe.stderr)
  assert.equal(probe.stdout.trim(), 'function function')
})

test('the original smoke still checks its own arguments when run directly', () => {
  const probe = spawnSync(process.execPath, [fileURLToPath(shared), '--out'], {
    env: { ...process.env, XINGMANG_VERIFY_APP_XVFB: '1' }, encoding: 'utf8', timeout: 10_000, windowsHide: true,
  })
  assert.equal(probe.status, 1)
  assert.match(probe.stderr, /--out 需要指定输出目录/)
})

test('offers an independent sweep at both required desktop sizes', async () => {
  assert.ok(existsSync(entry), '缺少独立的 1.0 逐页检查入口')
  const { sizes } = await import(entry)
  assert.deepEqual(sizes, [[1210, 760], [960, 560]])
})

test('counts each expected route independently, even when a duplicate keeps the total unchanged', async () => {
  const { missingEntries } = await import(entry)
  const missing = missingEntries(Array(41).fill({ group: '设置', name: '订单发票' }))
  assert.equal(missing.length, 40)
  assert.ok(missing.includes('账号菜单-订单发票'))
  assert.ok(missing.includes('顶栏-消息中心'))
  assert.ok(!missing.includes('设置-订单发票'))
  for (const route of [{ group: '侧栏', name: '充值' }, { group: '账号菜单', name: '余额充值' }]) {
    assert.equal(missingEntries([route]).length, 40)
  }
})

test('runs both entry points through a linked directory instead of silently skipping them', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-linked-entry-'))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const link = path.join(parent, 'e2e')
  await fs.symlink(path.dirname(fileURLToPath(entry)), link, process.platform === 'win32' ? 'junction' : 'dir')
  for (const url of [entry, shared]) {
    const probe = spawnSync(process.execPath, [path.join(link, path.basename(fileURLToPath(url))), '--out'], {
      env: { ...process.env, XINGMANG_VERIFY_APP_XVFB: '1' }, encoding: 'utf8', timeout: 10_000, windowsHide: true,
    })
    assert.equal(probe.status, 1, probe.stderr)
    assert.match(probe.stderr, /--out/)
  }
})

test('checks the active content, not the text of the surrounding shell', async (t) => {
  const { inspectPage, recordVisits } = await import(entry)
  const fixture = createBrowserFixture({ sameOriginOnly: true })
  t.after(() => fixture.stop())
  await fixture.start()
  const page = await fixture.newPage({ viewport: { width: 960, height: 560 } })
  const show = async (body) => {
    const html = `
    <style>body { margin: 0; overflow: hidden } main { width: 880px; overflow: hidden }</style>
    <aside class="xm-sidebar">首页 应用中心 设置</aside>
    <main class="xm-main">${body}<div class="xm-window-controls">关闭</div></main>`
    await openFixturePage(page, `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
      (timeout) => page.locator('main').waitFor({ state: 'attached', timeout }), { label: 'page inspection' })
  }

  await t.test('opens messages from the top bar with and without the unread menu', async () => {
    const { openMessages } = await import(entry)
    for (const unread of [false, true]) {
      await show(`
        <header class="xm-topbar"><button class="xm-topbar-bell" aria-label="${unread ? '消息，2 条未读' : '消息'}"></button></header>
        <button class="xm-messages-all" hidden>查看全部消息</button><div class="message-center" hidden>暂无消息</div>
        <script>
          const all = document.querySelector('.xm-messages-all')
          function openCenter() { all.hidden = true; document.querySelector('.message-center').hidden = false }
          all.onclick = openCenter
          document.querySelector('.xm-topbar-bell').onclick = ${unread} ? () => { all.hidden = false } : openCenter
        </script>`)
      await openMessages(page)
      assert.equal(await page.locator('.message-center').isVisible(), true)
    }
  })

  await t.test('rejects an empty app even when its inner navigation still renders', async () => {
    await show('<div class="xm-app-layout"><aside>画布</aside><div class="xm-app-content"></div></div>')
    assert.match((await page.evaluate(inspectPage, 'main')).errors.join(), /空白/)
  })
  await t.test('does not count settings navigation, the title or a hidden message as content', async () => {
    await show('首页<div class="xm-settings"><nav>账号资料</nav><div class="xm-settings-content"><h1>账号资料</h1><div class="xm-settings-body"><p hidden>等待</p></div></div></div>')
    assert.match((await page.evaluate(inspectPage, '.xm-settings-content')).errors.join(), /空白/)
  })
  await t.test('detects horizontal clipping inside the panel even if the window hides overflow', async () => {
    await show('<div style="width: 921px">超宽画面</div>')
    assert.match((await page.evaluate(inspectPage, 'main')).errors.join(), /横向/)
  })
  await t.test('rejects a rendered fallback and a loading failure', async () => {
    for (const markup of ['<div class="xm-page-error">页面加载失败</div>', '<div class="page-status" role="alert">读取失败</div>']) {
      await show(markup)
      assert.match((await page.evaluate(inspectPage, 'main')).errors.join(), /失败/)
    }
  })
  await t.test('catches inline failures without treating help article titles as errors', async () => {
    for (const body of [
      '<div class="help-services-state">服务状态读取失败<button>重新读取</button></div>',
      '<div class="settings-update-summary"><div role="status"><b>检查更新失败</b><small class="failed">无法更新</small></div></div>',
    ]) {
      await show(body)
      assert.match((await page.evaluate(inspectPage, 'main')).errors.join(), /失败/)
    }
    await show('<div class="rec-empty"><b>暂无订单</b><button>充值</button></div><li>图片生成失败</li>')
    assert.deepEqual((await page.evaluate(inspectPage, 'main')).errors, [])
  })
  await t.test('reports the billing error marker for the default and timeout copy only on visible failures', async () => {
    for (const title of ['暂时读不到，请稍后重试。', '读取超时，请重试。', '稍后再看']) {
      const failed = `<div class="rec-card rec-empty" data-records-failed="true"><b>${title}</b><button>重试</button></div>`
      await show(failed)
      assert.ok((await page.evaluate(inspectPage, 'main')).errors.some((message) => message.includes(title)))
      await show(`<div hidden>${failed}</div><div class="rec-card rec-empty"><b>暂无订单</b></div>`)
      assert.deepEqual((await page.evaluate(inspectPage, 'main')).errors, [])
    }
  })
  await t.test('detects failed initial reads without rejecting valid empty and unavailable states', async () => {
    for (const body of [
      '<div class="automations-loading" role="status">记录读取失败</div>',
      '<div class="canvas-nothing" role="status">读取失败<button>重试</button></div>',
      '<div class="teamwork-start">开始<button class="composer-send" title="AI 列表读取失败"></button></div>',
      '<div class="settings-row"><b>工具配置备份</b><button>重试</button></div>',
      '<div class="agents-card" data-tool="codex"><button>重新检测</button></div>',
    ]) {
      await show(body)
      assert.ok((await page.evaluate(inspectPage, 'main')).errors.length, body)
    }
    await show('<div class="canvas-nothing">还没有画布</div><div class="teamwork-start"><button class="composer-send" title="去安装">安装</button></div><div class="agents-card" data-tool="codex"><button>重新检测</button></div><div class="agents-card" data-tool="claude"><button>打开</button></div>')
    assert.deepEqual((await page.evaluate(inspectPage, 'main')).errors, [])
  })
  await t.test('accepts a useful empty state with vertical scrolling', async () => {
    await show('<div class="page-empty" style="height: 1000px">暂无消息</div>')
    const result = await page.evaluate(inspectPage, 'main')
    assert.deepEqual(result.errors, [])
    assert.match(result.text, /暂无消息/)
  })
  await t.test('waits for the app body to paint after its navigation has changed', async () => {
    const out = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-paint-'))
    t.after(() => fs.rm(out, { recursive: true, force: true }))
    let atCapture
    const visits = recordVisits(page, out, async () => {
      atCapture = await page.locator('.xm-app-content').innerText()
    })
    await visits.visit('侧栏', '画布', async () => {
      await show('<div class="xm-app-layout"><aside>画布</aside><div class="xm-app-content"></div></div>')
      await page.evaluate(() => {
        setTimeout(() => {
          document.querySelector('.xm-app-content').textContent = '新建画布'
        }, 180)
      })
    })
    assert.equal(atCapture, '新建画布')
    assert.deepEqual(visits.results[0].errors, [])
  })
  fixture.assertNoPageErrors()

  await t.test('waits for all visible loading states, including a skeleton after a hidden status', async () => {
    const out = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-loading-'))
    t.after(() => fs.rm(out, { recursive: true, force: true }))
    let atCapture
    const visits = recordVisits(page, out, async () => { atCapture = await page.locator('main').innerText() })
    await visits.visit('侧栏', '历史对话', async () => {
      await show('<div hidden role="status">正在读取</div>历史对话<div class="history-skeleton"></div>')
      await page.evaluate(() => {
        setTimeout(() => { document.querySelector('main').textContent = '暂无对话' }, 800)
      })
    })
    assert.equal(atCapture, '暂无对话')
    assert.deepEqual(visits.results[0].errors, [])
  })

  await t.test('retains evidence and keeps checking after a bad page or click', async () => {
    // 故意报错的页面单独开，下面逐项核对收到的两条错误。
    const broken = await fixture.newPage()
    const out = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-pages-'))
    t.after(() => fs.rm(out, { recursive: true, force: true }))
    const visits = recordVisits(broken, out, (file) => broken.screenshot({ path: file }))
    await visits.visit('侧栏', '坏页', async () => {
      await broken.setContent('<main class="xm-main">内容</main>')
      await broken.evaluate(() => {
        console.error('控制台报错')
        queueMicrotask(() => { throw new Error('页面异常') })
      })
    })
    await visits.visit('应用中心', '没打开', async () => { throw new Error('点击失败') })
    await visits.visit('侧栏', '搜索', async () => {}, 'main', async () => { throw new Error('仍在显示') })
    await visits.visit('设置', '正常', () => broken.setContent('<main class="xm-main">正常内容</main>'))
    const [failed, missed, stuck, passed] = visits.results
    assert.deepEqual(failed.errors.sort(), ['控制台报错', '页面异常'])
    assert.throws(() => fixture.assertNoPageErrors(), { actual: ['about:blank: 页面异常'] })
    assert.deepEqual(missed.errors, ['点击失败'])
    assert.deepEqual(stuck.errors, ['关闭弹层失败 仍在显示'])
    assert.deepEqual(passed.errors, [])
    assert.equal(new Set(visits.results.map((step) => step.screenshot)).size, 4)
    for (const step of visits.results) {
      const image = await fs.readFile(path.join(out, step.screenshot))
      assert.equal(image.toString('ascii', 1, 4), 'PNG')
      assert.ok((await fs.readFile(path.join(out, step.textFile), 'utf8')).trim())
    }
    assert.match(await fs.readFile(path.join(out, passed.textFile), 'utf8'), /正常内容/)
  })
})
