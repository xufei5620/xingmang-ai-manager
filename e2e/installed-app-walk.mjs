// 拿装好的那份程序代码走一遍客户的路：打开 → 登录 → 素材文件夹设得上 → 在首页发一句、收到回答 → 关掉再开还登录着 → 退回经典界面。
//
//   node e2e/installed-app-walk.mjs --resources <装好的 resources 目录> --expected-ui 1.0 \
//     [--require login,storage,chat,reopen,classic] [--tools <装着真 codex、claude 的目录>] [--out output/installed-app-walk]
//
// 对话那一步用真的 codex、claude 去问假账号站，收到写死的一句回答；不给 --tools 就记成没测。
//
// The shipped executable refuses a debugger (its fuses and launch-argument check
// see to that), so nothing can click inside it. This runs the installed app.asar
// itself, byte for byte, under the development Electron with the account sites
// faked by verify-app-fixture.cjs; e2e/installed-app-smoke.mjs is the half that
// starts the shipped executable. No request leaves the machine.
//
// 还没接上的步骤记成「还没接上」，不算通过；--require 点了名的必须过。
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fixtureReadyTimeoutMs } from './fixture-readiness.mjs'
import { greeting, openApplication, prepareSandbox, signIn, waitVisible } from './installed-app-session.mjs'
import { createSmokeRuntime } from './smoke-runtime.mjs'

const require = createRequire(import.meta.url)
const { extractFile } = require('@electron/asar')
const { buildWalkReport, findUnmetSteps, parseExpectedUi, parseOptions, parseRequiredSteps } = require('../scripts/installed-app-support.cjs')

const options = parseOptions(process.argv.slice(2), ['--resources', '--expected-ui', '--require', '--tools', '--out'])
if (!options['--resources']) throw new Error('用法：--resources <装好的 resources 目录> --expected-ui <classic|1.0> [--require 步骤,步骤] [--tools 目录] [--out 目录]')
const appRoot = path.join(path.resolve(options['--resources']), 'app.asar')
const expectedUi = parseExpectedUi(options['--expected-ui'] ?? '1.0')
const required = parseRequiredSteps(options['--require'])
const out = path.resolve(options['--out'] ?? 'output/installed-app-walk')
const packageJson = JSON.parse(extractFile(appRoot, 'package.json').toString('utf8'))
const tools = options['--tools'] ? path.resolve(options['--tools']) : null
const chatQuestion = '用一句话介绍你自己'
const chatAnswer = '你好，我可以帮你**写代码、改文件、整理资料**。想从哪一件开始？'
const visibleAnswer = '写代码、改文件、整理资料'

const runtime = createSmokeRuntime({ name: 'installed-app-walk', totalBudgetMs: 480_000 })
const { stepBudgetMs, progress, withDeadline, run } = runtime
const launch = { appRoot, tools, fixture: { chatAnswer } }
const results = []

class NotWiredError extends Error {}

async function step(name, body) {
  progress(name)
  try {
    results.push({ name, status: 'passed', note: await body() })
  } catch (error) {
    results.push({ name, status: error instanceof NotWiredError ? 'missing' : 'failed', note: error.message })
    if (!(error instanceof NotWiredError)) process.stderr.write(`${error.stack}\n`)
  }
}

async function capture(page, name) {
  await withDeadline(`screenshot ${name}`, stepBudgetMs, () => page.screenshot({ path: path.join(out, `${name}.png`), animations: 'disabled' }))
}

// 从首页发一句，到看见回答为止。选哪一家写明，免得默认换了这里悄悄改测别家。
async function chatFromHome(page, providerName) {
  await page.getByRole('button', { name: '首页', exact: true }).first().click()
  await page.locator('.composer textarea').fill(chatQuestion)
  await page.locator('.composer button.provider').click()
  await page.getByRole('menuitemradio', { name: providerName }).click()
  await page.locator('.composer-send').click()
  const conversation = page.locator('.conversation-page, .conversation').first()
  const answered = await waitVisible(conversation.getByText(visibleAnswer), 90_000)
  await capture(page, `3-${providerName}`)
  assert.ok(answered, `${providerName} 没有收到回答`)
  assert.ok(await conversation.getByText(chatQuestion).first().isVisible(), `${providerName} 的对话里看不到问的那一句`)
}

// 登录以后软件会自己建好素材文件夹；没建成就照客户那样选推荐的第一个位置。
// 这台机器的硬盘认不出来的话，这里会停在「没有认出这块硬盘」那一句上。
async function setMediaFolder(page) {
  await page.getByRole('button', { name: /的账号$/ }).click()
  await page.locator('.xm-menu-row').filter({ hasText: '设置' }).click()
  await page.getByRole('dialog', { name: '设置' }).getByRole('button', { name: '数据隐私' }).click()
  const ready = page.getByRole('button', { name: '打开素材文件夹' })
  const choose = page.getByRole('button', { name: '选择位置' })
  assert.ok(await waitVisible(ready.or(choose), 60_000), '设置里一直没显示素材文件夹的状态')
  const automatic = await ready.isVisible()
  if (!automatic) {
    await choose.click()
    const dialog = page.getByRole('dialog', { name: '选择素材文件夹' })
    if (!await waitVisible(dialog.getByRole('radio'))) throw new Error(`没有可选的位置：${await dialog.innerText()}`)
    await dialog.getByRole('button', { name: '使用此位置' }).click()
    if (!await waitVisible(ready, 60_000)) throw new Error(`选了位置，没设上：${await dialog.innerText().catch(() => '')}`)
  }
  await capture(page, '2-素材文件夹')
  await page.keyboard.press('Escape')
  return automatic ? '登录以后自动建好了' : '选了推荐的位置，设上了'
}

// 没过的时候把几家工具当时的状态写进日志：选不上是没找到、没起来，还是只是太慢，光看截图分不出来。
async function describeProviders(page) {
  for (const attempt of [1, 2]) {
    const { elapsed, result } = await page.evaluate(async () => {
      const startedAt = performance.now()
      const result = await window.xingmangUi.chat.listProviders()
      return { elapsed: Math.round(performance.now() - startedAt), result }
    })
    const states = result.ok
      ? result.data.providers.map(({ id, availability, unavailableReason }) => `${id} ${availability} ${unavailableReason ?? ''}`.trim()).join('；')
      : `${result.error.code} ${result.error.customerMessage}`
    progress(`第 ${attempt} 次问工具状态，用了 ${elapsed} 毫秒：${states}`)
  }
}

async function main() {
  await fs.mkdir(out, { recursive: true })
  const profile = await prepareSandbox()
  let session
  try {
    await step('home', async () => {
      session = await openApplication(profile, launch, runtime)
      const { page, errors } = session
      const bridge = expectedUi === '1.0' ? 'xingmangUi' : 'xingmang'
      await page.waitForFunction((name) => typeof window[name] === 'object', bridge, { timeout: fixtureReadyTimeoutMs })
      const other = expectedUi === '1.0' ? 'xingmang' : 'xingmangUi'
      assert.equal(await page.evaluate((name) => typeof window[name], other), 'undefined', '两套界面的接口不该同时在')
      if (expectedUi === '1.0') {
        const signInPage = page.getByRole('region', { name: '账号登录' })
        assert.ok(await waitVisible(signInPage.or(page.getByText(greeting)), fixtureReadyTimeoutMs), '没等到登录页或首页')
      } else {
        await page.getByTestId('welcome-page').waitFor({ timeout: fixtureReadyTimeoutMs })
      }
      await capture(page, '1-打开')
      assert.deepEqual(errors, [], '页面报错')
      return `打开就是${expectedUi === '1.0' ? '新界面' : '经典界面'}`
    })
    if (results[0].status !== 'passed' || expectedUi !== '1.0') return finish()

    await step('login', async () => {
      const { page } = session
      if (!await waitVisible(page.getByRole('region', { name: '账号登录' }), 5_000)) throw new NotWiredError('没登录时没有登录页')
      await signIn(page)
      await capture(page, '2-登录后')
      return '假账号登录成功，到了首页'
    })
    const signedIn = results.at(-1).status === 'passed'

    await step('storage', async () => {
      if (!signedIn) throw new NotWiredError('登录还没接上')
      try {
        return await setMediaFolder(session.page)
      } catch (error) {
        await capture(session.page, '2-素材文件夹-没过').catch(() => undefined)
        // A later step starts from the home page, not from under an open dialog.
        await session.page.reload().catch(() => undefined)
        await waitVisible(session.page.getByText(greeting), fixtureReadyTimeoutMs)
        // 没点名要过的平台只记下来：借来的 Mac 是虚拟机，它的硬盘不一定报成内置的。
        if (required.includes('storage')) throw error
        throw new NotWiredError(`没设上，这个平台先不挡：${error.message}`)
      }
    })

    await step('chat', async () => {
      if (!signedIn) throw new NotWiredError('登录还没接上')
      if (!tools) throw new NotWiredError('没给 --tools，这次没测')
      for (const providerName of ['Codex', 'Claude Code']) {
        await chatFromHome(session.page, providerName).catch(async (error) => {
          await capture(session.page, `3-${providerName}-没过`).catch(() => undefined)
          await describeProviders(session.page).catch((reason) => progress(`问不到工具状态：${reason.message}`))
          throw error
        })
      }
      return 'Codex、Claude Code 各发一句，都收到了回答'
    })

    await step('reopen', async () => {
      if (!signedIn) throw new NotWiredError('登录还没接上')
      await session.close()
      session = await openApplication(profile, launch, runtime)
      assert.ok(await waitVisible(session.page.getByText(greeting), fixtureReadyTimeoutMs), '重开以后没直接到首页')
      assert.equal(await session.page.getByRole('region', { name: '账号登录' }).isVisible(), false, '重开以后又要登录')
      await capture(session.page, '4-重开')
      return '关掉再开还登录着'
    })

    await step('classic', async () => {
      await session.close()
      // The tray entry writes exactly this file before it relaunches
      // (ui-trial-preference.ts); ui-tray-switch-smoke.mjs covers the click.
      await fs.writeFile(path.join(profile.userData, 'ui-trial-preference.json'), '{"version":1,"ui":"classic"}\n')
      session = await openApplication(profile, launch, runtime)
      await session.page.waitForFunction(() => typeof window.xingmang === 'object', null, { timeout: fixtureReadyTimeoutMs })
      if (signedIn) {
        assert.ok(!await waitVisible(session.page.getByTestId('welcome-page'), 10_000), '退回经典界面以后要重新登录')
      } else {
        await session.page.getByTestId('welcome-page').waitFor({ timeout: fixtureReadyTimeoutMs })
      }
      await capture(session.page, '5-经典界面')
      return `退回经典界面能用${signedIn ? '，还登录着' : ''}`
    })
    return finish()
  } finally {
    await session?.close()
    await fs.copyFile(path.join(profile.userData, 'logs', 'runtime.jsonl'), path.join(out, 'runtime.jsonl')).catch(() => undefined)
    await fs.rm(profile.sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => undefined)
  }
}

async function finish() {
  const report = buildWalkReport({ version: packageJson.version, platform: process.platform, results, required })
  await fs.writeFile(path.join(out, 'report.md'), report)
  process.stdout.write(`${report}\n`)
  const unmet = findUnmetSteps(required, results)
  const failed = results.filter((result) => result.status === 'failed').map((result) => result.name)
  assert.deepEqual([...new Set([...unmet, ...failed])], [], '必须过的步骤没过')
  return { passed: true, out }
}

await run(main)
