import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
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

test('checks the active content, not the text of the surrounding shell', async (t) => {
  const { inspectPage, recordVisits } = await import(entry)
  const fixture = createBrowserFixture({ sameOriginOnly: true })
  t.after(() => fixture.stop())
  await fixture.start()
  const page = await fixture.newPage({ viewport: { width: 960, height: 560 } })
  const show = (body) => page.setContent(`
    <style>body { margin: 0; overflow: hidden } main { width: 880px; overflow: hidden }</style>
    <aside class="xm-sidebar">首页 应用中心 设置</aside>
    <main class="xm-main">${body}<div class="xm-window-controls">关闭</div></main>`)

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
      '<div class="rec-empty"><b>加载失败</b><button>重试</button></div>',
    ]) {
      await show(body)
      assert.match((await page.evaluate(inspectPage, 'main')).errors.join(), /失败/)
    }
    await show('<div class="rec-empty"><b>暂无订单</b><button>充值</button></div><li>图片生成失败</li>')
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
    await visits.visit('设置', '正常', () => broken.setContent('<main class="xm-main">正常内容</main>'))
    const [failed, missed, passed] = visits.results
    assert.deepEqual(failed.errors.sort(), ['控制台报错', '页面异常'])
    assert.throws(() => fixture.assertNoPageErrors(), { actual: ['about:blank: 页面异常'] })
    assert.deepEqual(missed.errors, ['点击失败'])
    assert.deepEqual(passed.errors, [])
    assert.equal(new Set(visits.results.map((step) => step.screenshot)).size, 3)
    for (const step of visits.results) {
      const image = await fs.readFile(path.join(out, step.screenshot))
      assert.equal(image.toString('ascii', 1, 4), 'PNG')
      assert.ok((await fs.readFile(path.join(out, step.textFile), 'utf8')).trim())
    }
    assert.match(await fs.readFile(path.join(out, passed.textFile), 'utf8'), /正常内容/)
  })
})
