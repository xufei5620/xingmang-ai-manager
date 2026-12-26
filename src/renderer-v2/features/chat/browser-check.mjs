import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { createFixtureServer } from '../../../../e2e/harness.mjs'
import { openFixturePage } from '../../../../e2e/fixture-readiness.mjs'
import { assertNoToast, recordToasts, waitForToast } from '../../../../e2e/toast-recording.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const output = path.join(root, '.project-surgeon/audits/20260907-chat-v2')
let server, browser, base
before(async () => {
  await fs.mkdir(output, { recursive: true })
  ;({ server, origin: base } = await createFixtureServer({ root, configFile: false, esbuild: { jsx: 'automatic' } }))
  browser = await chromium.launch({ headless: true, executablePath: process.env.XINGMANG_E2E_CHROMIUM || undefined })
})
after(async () => { await browser?.close(); await server?.close() })
async function open(query = '', stored = {}, init) {
  const page = await browser.newPage({ viewport: { width: 1064, height: 708 } })
  await page.addInitScript(recordToasts)
  if (init) await page.addInitScript(init)
  if (Object.keys(stored).length) await page.addInitScript((records) => {
    if (sessionStorage.getItem('chat-storage-fixture-seeded')) return
    for (const [key, value] of Object.entries(records)) localStorage.setItem(key, value)
    sessionStorage.setItem('chat-storage-fixture-seeded', '1')
  }, stored)
  await page.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { if (location.search.includes('copyFail')) throw new Error('denied'); window.__copied = text } }, configurable: true }) })
  await page.route('**/*', async (route) => { if (new URL(route.request().url()).hostname !== '127.0.0.1') return route.abort(); await route.continue() })
  // Mounting and asserting are two different waits. Vite transforms the module
  // graph on demand, so a cold open on a Windows runner can spend far longer
  // than Playwright's 30s action default before React commits anything - and
  // reports it as the composer failing to appear, which reads like a broken
  // chat surface rather than a slow start. Wait for the first commit on the
  // shared mount budget, then let the composer keep the default so a real
  // regression still fails in 30s.
  //
  // Five of the fourteen Windows browser-shard failures between 2026-09-19 and
  // 2026-09-21 were this open, and none of them was slow: the page never came
  // back at all. openFixturePage spends the same budget as up to three
  // navigations rather than one stare at a dead page.
  await openFixturePage(page, `${base}/src/renderer-v2/features/chat/browser-fixture.html?${query}`,
    (timeout) => page.locator('#root > *').first().waitFor({ timeout }), { label: 'chat fixture' })
  await page.getByTestId('chat-composer-input').waitFor()
  return page
}
async function ready(page) { await page.waitForFunction(() => { const button = document.querySelector('[data-testid=chat-model]'); return button && !button.disabled && button.dataset.model }) }
// 模型菜单按厂商分节列全部分组的模型，不选分组：按钮上带着当前的模型和按哪个分组计费（data-model / data-group），选项只在菜单打开时才有。
async function picked(page) { return page.getByTestId('chat-model').evaluate((button) => ({ group: button.dataset.group, model: button.dataset.model, label: button.querySelector('.chat-model-name').textContent })) }
async function modelMenu(page) {
  const menu = page.getByRole('menu', { name: '模型', exact: true })
  if (!await menu.count()) await page.getByTestId('chat-model').click()
  await menu.waitFor()
  return menu
}
async function closeMenu(page, menu) {
  if (await menu.count()) { await menu.locator('button:not(:disabled)').first().focus(); await page.keyboard.press('Escape') }
  await menu.waitFor({ state: 'detached' })
}
// 每节是一家厂商，一行是那家的标加模型名（icon 是标里写的厂商名，认不出的是空白），不写分组（yoyo 2026-12-10）。
async function vendorSections(menu) { return menu.getByRole('group').evaluateAll((sections) => sections.map((section) => ({ vendor: section.getAttribute('aria-label'), models: [...section.querySelectorAll('[role=menuitemradio]')].map((item) => ({ label: item.querySelector('.xm-menu-choice > span').textContent, icon: item.querySelector('.xm-menu-icon svg title')?.textContent ?? '', checked: item.getAttribute('aria-checked') === 'true', ...(item.querySelector('.xm-menu-choice > small') ? { hint: item.querySelector('.xm-menu-choice > small').textContent } : {}) })) }))) }
async function menuSections(page) { const menu = await modelMenu(page); const list = await vendorSections(menu); await closeMenu(page, menu); return list }
async function pickModel(page, name) { const menu = await modelMenu(page); await menu.getByRole('menuitemradio', { name, exact: true }).click(); await menu.waitFor({ state: 'detached' }) }
// 打开聊天时每个分组都准备一遍，等它们都读完（按钮上的 data-preparing 放下）。
async function allPrepared(page) { await page.waitForFunction(() => document.querySelector('[data-testid=chat-model]')?.dataset.preparing === 'false') }
async function preparedGroups(page, from = 0) { return (await calls(page, 'prepare')).slice(from).map((call) => call.input) }
async function pickChoice(page, testId, label, name) {
  await page.getByTestId(testId).click()
  const menu = page.getByRole('menu', { name: label, exact: true })
  await menu.getByRole('menuitemradio', { name, exact: true }).click()
  await menu.waitFor({ state: 'detached' })
}
async function calls(page, method) { return page.evaluate((method) => window.chatHarness.calls.filter((item) => item.method === method), method) }
async function send(page, prompt = 'fixture prompt') { await ready(page); await page.getByTestId('chat-composer-input').fill(prompt); await page.getByTestId('chat-send').click(); await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'start' || item.method === 'image')); return (await calls(page, 'start')).at(-1)?.input ?? (await calls(page, 'image')).at(-1)?.input }
async function emit(page, event) { await page.evaluate((event) => window.chatHarness.emit(event), event) }

const storedChatKey = 'xingmang-ui-v2:chat:xm-account%3A7'
const legacyChatKey = 'xingmang-ai-chat:v1:7'
function storedWorkspace() {
  const settings = { mode: 'text', group: 'group-a', model: 'gpt-test', systemPrompt: '', parameters: {}, size: '1024x1024', quality: 'low', imageResolution: '1K' }
  const conversation = (id) => ({ id, title: '保存的对话', createdAt: 1, updatedAt: 1, draft: '', settings, messages: [] })
  return { version: 2, owner: 'xm-account:7', activeId: 'saved', conversations: [conversation('saved')], draftConversation: conversation('draft') }
}

async function saved(page, scope = 'xm-account:7') { return page.evaluate((scope) => window.chatHarness.savedWorkspace(scope), scope) }
// waitForFunction does not await an async predicate, and the saved files live
// behind an async store, so poll it here; the predicate runs in the page to
// avoid shipping megabytes of history back on every poll.
async function waitSaved(page, predicate, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (!await page.evaluate(async (source) => {
    const workspace = await window.chatHarness.savedWorkspace('xm-account:7')
    return Boolean(workspace) && new Function('workspace', `return (${source})(workspace)`)(workspace)
  }, predicate.toString())) {
    if (Date.now() > deadline) throw new Error('chat history was not saved in time')
    await page.waitForTimeout(50)
  }
}

test('long localStorage history migrates into the file store and survives autosave and reload without truncation', async () => {
  const state = storedWorkspace()
  const content = `${'历史完整正文'.repeat(9000)}CONTENT-END`
  const reasoning = `${'历史完整思考'.repeat(9000)}REASONING-END`
  state.conversations[0].messages = [{ id: 'long-history', role: 'assistant', content, reasoning, status: 'complete', createdAt: 1 }]
  const raw = JSON.stringify(state)
  const page = await open('strict=1', { [storedChatKey]: raw })
  try {
    await ready(page)
    await page.getByTestId('chat-composer-input').fill('autosave trigger')
    await waitSaved(page, (workspace) => workspace.conversations[0].draft === 'autosave trigger')
    const message = (await saved(page)).conversations[0].messages[0]
    assert.equal(message.content, content)
    assert.equal(message.reasoning, reasoning)
    // Once the file store holds it, the old copy is removed so deleted chats do not linger there.
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), storedChatKey), null)
    await page.reload()
    await page.getByTestId('chat-message-long-history').waitFor()
    assert.equal(await page.locator('.chat-bubble').innerText(), content)
    assert.equal(await page.locator('.chat-reasoning > div').textContent(), reasoning)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'autosave trigger')
  } finally { await page.close() }
})

// This used to pin the opposite: past 4 MB the page stopped saving, and
// anything said after that was gone once the window closed.
test('history past the former 4 MB limit keeps saving, and a reopened window has everything said after it', async () => {
  const state = storedWorkspace()
  // The large record sits in an older conversation: a single request has its
  // own size limit, which is not what this test is about.
  state.conversations.push({ ...state.conversations[0], id: 'older', title: '很长的旧对话', messages: [{ id: 'over-limit', role: 'assistant', content: 'x'.repeat(4 * 1024 * 1024), reasoning: '', status: 'complete', createdAt: 1 }] })
  const page = await open('strict=1', { [storedChatKey]: JSON.stringify(state) })
  try {
    const request = await send(page, 'asked after the limit')
    await emit(page, { type: 'reasoning', requestId: request.requestId, content: 'y'.repeat(4 * 1024 * 1024) })
    await emit(page, { type: 'content', requestId: request.requestId, content: 'ANSWER-AFTER-LIMIT' })
    await emit(page, { type: 'complete', requestId: request.requestId })
    await page.getByTestId('chat-composer-input').fill('draft after the limit')
    await waitSaved(page, (workspace) => workspace.conversations[0].draft === 'draft after the limit' && workspace.conversations[0].messages.at(-1).status === 'complete')
    assert.equal(await page.getByRole('alert').count(), 0)
    await page.reload()
    await page.getByText('ANSWER-AFTER-LIMIT', { exact: true }).waitFor()
    assert.equal(await page.locator('.chat-bubble').filter({ hasText: 'asked after the limit' }).count(), 1)
    assert.equal(await page.locator('.chat-reasoning > div').last().evaluate((element) => element.textContent.length), 4 * 1024 * 1024)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'draft after the limit')
    await page.locator('.chat-conversation-select').filter({ hasText: '很长的旧对话' }).click()
    assert.equal(await page.locator('[data-testid=chat-message-over-limit] .chat-bubble').evaluate((element) => element.textContent.length), 4 * 1024 * 1024)
  } finally { await page.close() }
})

test('legacy import completes before autosave and preserves long history under StrictMode', async () => {
  const content = `${'旧版内容'.repeat(11000)}LEGACY-END`
  const messages = Array.from({ length: 120 }, (_, index) => ({ id: `legacy-${index}`, role: index % 2 ? 'assistant' : 'user', content: index === 119 ? content : `message-${index}`, reasoning: '', status: 'complete', createdAt: index }))
  const raw = JSON.stringify({ version: 1, userId: '7', data: { group: 'group-a', model: 'gpt-test', messages } })
  const page = await open('strict=1', { [legacyChatKey]: raw })
  try {
    await page.getByTestId('chat-message-legacy-119').waitFor()
    await page.getByTestId('chat-composer-input').fill('post migration draft')
    await waitSaved(page, (workspace) => workspace.conversations[0].draft === 'post migration draft')
    const stored = await saved(page)
    assert.equal(stored.conversations[0].messages.length, 120)
    assert.equal(stored.conversations[0].messages.at(-1).content, content)
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), legacyChatKey), null)
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), storedChatKey), null)
  } finally { await page.close() }
})

test('legacy read failures cannot establish an empty history via autosave or unmount', async () => {
  const raw = JSON.stringify({ version: 1, userId: '8', data: { messages: [{ id: 'old', role: 'user', content: 'belongs to someone else' }] } })
  const page = await open('strict=1', { [legacyChatKey]: raw })
  try {
    // 原因只进日志，红条一律说同一句（W24）。
    await page.getByRole('alert').filter({ hasText: '历史聊天记录暂时无法读取，原文件未作修改。当前对话内容不会保存，关闭软件后将丢失。' }).waitFor()
    await page.getByTestId('chat-composer-input').fill('not persisted')
    await page.waitForTimeout(400)
    assert.equal(await saved(page), null)
    await page.evaluate(() => window.chatHarness.switchScope(8))
    await page.waitForFunction(() => document.querySelector('[data-testid=page-chat]')?.getAttribute('data-account-scope') === 'xm-account:8')
    assert.equal(await saved(page), null)
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), legacyChatKey), raw)
  } finally { await page.close() }
})

test('a failed save keeps the result in the window, reports it and leaves the saved files alone until a later save succeeds', async () => {
  const page = await open()
  try {
    const request = await send(page, 'retained question')
    await waitSaved(page, (workspace) => workspace.conversations[0]?.messages.length === 2)
    const previous = await saved(page)
    await page.evaluate(() => window.chatHarness.failHistoryWrites(true))
    await emit(page, { type: 'content', requestId: request.requestId, content: 'VISIBLE-UNSAVED-RESULT' })
    await emit(page, { type: 'complete', requestId: request.requestId })
    await page.getByRole('alert').filter({ hasText: '聊天记录未能保存到本机' }).waitFor()
    assert.equal(await page.getByText('VISIBLE-UNSAVED-RESULT', { exact: true }).count(), 1)
    assert.deepEqual(await saved(page), previous)
    await page.evaluate(() => window.chatHarness.failHistoryWrites(false))
    await page.getByTestId('chat-composer-input').fill('saved again')
    await waitSaved(page, (workspace) => workspace.conversations[0].messages.at(-1).content === 'VISIBLE-UNSAVED-RESULT')
    await page.getByRole('alert').filter({ hasText: '聊天记录未能保存到本机' }).waitFor({ state: 'detached' })
  } finally { await page.close() }
})

// 主进程每 50 毫秒推一段字，以前「停下 250 毫秒才存」一直被重置，整段说完之前一个字都不存（0.2.24 深查聊天页 C1）。
test('a reply that keeps streaming is saved every couple of seconds, not only once it ends', async () => {
  const page = await open()
  try {
    const request = await send(page, 'a long answer please')
    await waitSaved(page, (workspace) => workspace.conversations[0]?.messages.length === 2)
    // Four seconds of chunks with no pause the old 250 ms debounce could catch.
    await page.evaluate(async (requestId) => {
      for (let index = 0; index < 80; index += 1) {
        window.chatHarness.emit({ type: 'content', requestId, content: `chunk-${index} ` })
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }, request.requestId)
    const reply = (await saved(page)).conversations[0].messages[1]
    assert.equal(reply.status, 'streaming')
    assert.ok(reply.content.startsWith('chunk-0 chunk-1 '), `saved reply so far: ${JSON.stringify(reply.content.slice(0, 40))}`)
  } finally { await page.close() }
})

test('quitting mid-reply saves what has arrived before answering the main process', async () => {
  const page = await open()
  try {
    const request = await send(page, 'quit while answering')
    await waitSaved(page, (workspace) => workspace.conversations[0]?.messages.length === 2)
    await emit(page, { type: 'reasoning', requestId: request.requestId, content: 'THINKING-BEFORE-QUIT' })
    await emit(page, { type: 'content', requestId: request.requestId, content: 'ARRIVED-BEFORE-QUIT' })
    // Read straight after the answer, well inside the 250 ms the autosave would still be waiting.
    const reply = await page.evaluate(async () => {
      await window.chatHarness.askBeforeQuit('quit-1')
      return (await window.chatHarness.savedWorkspace('xm-account:7')).conversations[0].messages[1]
    })
    assert.equal(reply.content, 'ARRIVED-BEFORE-QUIT')
    assert.equal(reply.reasoning, 'THINKING-BEFORE-QUIT')
    assert.deepEqual((await calls(page, 'flushed')).map((call) => call.input), ['quit-1'])
  } finally { await page.close() }
})

test('one menu lists the models of every group by vendor, each with its vendor mark and no group name', async () => {
  const page = await open('theme=dark&preferredGroup=1')
  try {
    await page.waitForFunction(() => document.querySelector('[data-testid=chat-model]')?.dataset.group === 'GPT')
    assert.equal(await page.getByTestId('chat-mode').getByRole('button', { name: '智能对话', exact: true }).getAttribute('aria-pressed'), 'true', '首次进入聊天应默认智能对话')
    await ready(page)
    assert.deepEqual(await picked(page), { group: 'GPT', model: 'gpt-5.6-sol', label: 'gpt-5.6-sol' }, '首次进入智能对话应选择截图中的默认模型')
    await allPrepared(page)
    assert.deepEqual((await preparedGroups(page)).sort(), ['GPT', 'default'], 'opening chat reads the models of every group once')
    const menu = await modelMenu(page)
    // 没有分组那一节了；两个分组都有的 other-model 只列一次，不写按哪个分组计费；认不出是哪家的不放标。
    assert.deepEqual(await vendorSections(menu), [
      { vendor: 'OpenAI', models: [{ label: 'gpt-5.6-sol', icon: 'OpenAI', checked: true }] },
      { vendor: '其他', models: [{ label: 'other-model', icon: '', checked: false }] },
    ])
    assert.equal(await menu.getByRole('menuitemradio', { name: 'gpt-5.6-sol', exact: true }).getAttribute('title'), null)
    assert.equal(await page.getByTestId('chat-model').getAttribute('title'), 'gpt-5.6-sol', 'the button no longer names the group either')
    assert.equal(await menu.getByTestId('chat-group-prepare').textContent(), '刷新模型')
    assert.equal(await page.evaluate(() => document.activeElement?.querySelector('.xm-menu-choice > span')?.textContent), 'gpt-5.6-sol', 'the menu opens on the chosen model')
    const surface = await menu.evaluate((element) => ({ background: getComputedStyle(element).backgroundColor, color: getComputedStyle(element).color }))
    assert.notEqual(surface.background, 'rgba(0, 0, 0, 0)')
    assert.notEqual(surface.color, surface.background)
    await pickModel(page, 'other-model')
    assert.deepEqual(await picked(page), { group: 'GPT', model: 'other-model', label: 'other-model' })
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), 'chat-model', 'focus returns to the button after a pick')
    // 计费提示只留输入框下面那一句，右上角那个「自动 · 费用不可预测」去掉了。
    assert.equal(await page.getByTestId('chat-cost-note').textContent(), '按实际用量计费，回复越长花得越多。')
    assert.equal(await page.getByText('回答由模型生成，可能有误，重要内容请核对。', { exact: false }).count(), 1)
    assert.equal(await page.getByTestId('chat-compose-note').textContent(), '回答由模型生成，可能有误，重要内容请核对。按实际用量计费，回复越长花得越多。')
    assert.equal(await page.getByText('自动 · 费用不可预测', { exact: true }).count(), 0)
  } finally { await page.close() }
})

test('streams text and reasoning, stops without losing output, and ignores late content', async () => {
  const page = await open('strict=1')
  try {
    const request = await send(page, 'Explain the result')
    await emit(page, { type: 'reasoning', requestId: request.requestId, content: 'A short reasoning trace' })
    await emit(page, { type: 'content', requestId: request.requestId, content: '**Answer** with a code snippet.' })
    await page.getByText('思考过程', { exact: true }).waitFor()
    await page.getByTestId('chat-stop').click()
    await page.getByText('已停止生成，保留已返回的内容', { exact: true }).waitFor()
    await emit(page, { type: 'content', requestId: request.requestId, content: 'LATE OUTPUT MUST NOT APPEAR' })
    assert.equal(await page.getByText('LATE OUTPUT MUST NOT APPEAR').count(), 0)
    assert.equal(await page.getByText('Answer', { exact: true }).count(), 1)
    assert.equal((await calls(page, 'cancel')).length, 1)
  } finally { await page.close() }
})

test('web links in model output copy their address instead of opening, and other links stay inert', async () => {
  const page = await open()
  try {
    const request = await send(page, 'Give me a link')
    await emit(page, { type: 'content', requestId: request.requestId, content: 'See [the docs](https://example.com/guide), https://example.org/x and [mail](mailto:a@example.com).' })
    await emit(page, { type: 'complete', requestId: request.requestId })
    const link = page.getByTestId('chat-link').first()
    await link.waitFor()
    assert.equal(await page.locator('.chat-bubble a').count(), 0)
    assert.equal(await link.evaluate((element) => element.tagName), 'BUTTON')
    assert.equal((await link.textContent())?.trim(), 'the docs（example.com）')
    assert.equal(await link.getAttribute('title'), '点击复制网址')
    assert.equal((await page.getByTestId('chat-link').nth(1).textContent())?.trim(), 'https://example.org/x')
    const mail = page.getByText('mail', { exact: true })
    assert.equal(await mail.evaluate((element) => element.tagName), 'SPAN')
    assert.equal(await mail.getAttribute('title'), '链接不可直接打开：mailto:a@example.com')
    await link.click()
    await waitForToast(page, '网址已复制，粘贴到浏览器地址栏即可打开')
    assert.equal(await page.evaluate(() => window.__copied), 'https://example.com/guide')
  } finally { await page.close() }
})

test('an answer cut off at the output cap keeps its text and says so under it', async () => {
  const page = await open()
  try {
    const request = await send(page, 'Write a long essay')
    await emit(page, { type: 'content', requestId: request.requestId, content: 'HALF-WRITTEN-ANSWER' })
    await emit(page, { type: 'complete', requestId: request.requestId, cutOff: 'length' })
    const note = page.locator('[data-testid^=chat-message-cut-off-]')
    await note.waitFor()
    assert.equal((await note.textContent())?.trim(), '回答已达到单次输出长度上限，内容不完整。如需查看后续内容，请发送「继续」。')
    assert.equal(await page.getByText('HALF-WRITTEN-ANSWER').count(), 1)
    const reply = page.locator('.chat-message[data-role=assistant]').last()
    assert.equal(await reply.getAttribute('data-status'), 'complete')
    assert.equal(await reply.getByRole('button', { name: '复制回答' }).count(), 1)
    assert.equal(await reply.getByRole('button', { name: '重新生成' }).isEnabled(), true)
  } finally { await page.close() }
})

test('link copy falls back to manual copy when the clipboard is unavailable', async () => {
  const page = await open('copyFail=1')
  try {
    const request = await send(page, 'Give me a link')
    await emit(page, { type: 'content', requestId: request.requestId, content: '[docs](https://example.com/guide)' })
    await emit(page, { type: 'complete', requestId: request.requestId })
    await page.getByTestId('chat-link').click()
    await page.getByTestId('chat-copy-fallback').waitFor()
    assert.equal(await page.getByTestId('chat-copy-fallback').getByRole('textbox').inputValue(), 'https://example.com/guide')
  } finally { await page.close() }
})

test('IME Enter and Shift+Enter do not send while a plain Enter sends one request', async () => {
  const page = await open()
  try {
    await ready(page)
    const input = page.getByTestId('chat-composer-input')
    await input.fill('中文输入')
    await input.dispatchEvent('compositionstart')
    await input.press('Enter')
    assert.equal((await calls(page, 'start')).length, 0)
    await input.dispatchEvent('compositionend')
    await input.press('Shift+Enter')
    assert.equal((await calls(page, 'start')).length, 0)
    await input.press('Enter')
    await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'start'))
    assert.equal((await calls(page, 'start')).length, 1)
  } finally { await page.close() }
})

test('retry reuses its original settings without duplicating a user message, edit rebuilds later history', async () => {
  const page = await open()
  try {
    const first = await send(page, 'original question')
    await emit(page, { type: 'error', requestId: first.requestId, message: 'network error' })
    // other-model 只有 group-b 有：选了它，这段对话就改按 group-b 计费。
    await pickModel(page, 'other-model')
    assert.deepEqual(await picked(page), { group: 'group-b', model: 'other-model', label: 'other-model' })
    await ready(page)
    await page.getByRole('button', { name: '重新生成', exact: true }).click()
    await page.getByTestId('chat-confirm').getByRole('button', { name: '重新生成', exact: true }).click()
    await page.waitForFunction(() => window.chatHarness.calls.filter((item) => item.method === 'start').length === 2)
    const retried = (await calls(page, 'start'))[1].input
    assert.equal(retried.group, first.group)
    assert.equal(retried.model, first.model)
    assert.deepEqual(retried.messages, first.messages)
    assert.equal(await page.locator('.chat-message[data-role=user]').count(), 1)
    await emit(page, { type: 'content', requestId: retried.requestId, content: 'completed result' })
    await emit(page, { type: 'complete', requestId: retried.requestId })
    await page.getByRole('button', { name: '编辑后重新发送', exact: true }).click()
    await page.getByTestId('chat-edit-input').fill('edited question')
    await page.getByTestId('chat-edit-send').click()
    await page.waitForFunction(() => window.chatHarness.calls.filter((item) => item.method === 'start').length === 3)
    const edited = (await calls(page, 'start'))[2].input
    assert.deepEqual(edited.messages, [{ role: 'user', content: 'edited question' }])
    assert.equal(await page.locator('.chat-message[data-role=user]').count(), 1)
  } finally { await page.close() }
})

test('a late group preparation keeps the model picked meanwhile, and account stream results cannot replace a newer scope', async () => {
  const page = await open('deferPreparation=1')
  try {
    // group-a 还没读完，菜单先列已经读到的 group-b 的模型。
    await page.waitForFunction(() => document.querySelector('[data-testid="chat-model"] .chat-model-name')?.textContent === '正在准备模型')
    await pickModel(page, 'other-model')
    await ready(page)
    await page.evaluate(() => window.chatHarness.finishPreparation())
    await allPrepared(page)
    assert.deepEqual(await picked(page), { group: 'group-b', model: 'other-model', label: 'other-model' })
    const request = await send(page, 'old account secret')
    await page.evaluate(() => window.chatHarness.switchScope(8))
    await page.waitForFunction(() => document.querySelector('[data-testid=page-chat]')?.getAttribute('data-account-scope') === 'xm-account:8')
    await emit(page, { type: 'content', requestId: request.requestId, content: 'stale account content' })
    assert.equal(await page.getByText('old account secret', { exact: true }).count(), 0)
    assert.equal(await page.getByText('stale account content', { exact: true }).count(), 0)
    assert.ok((await calls(page, 'cancel')).some((item) => item.input === request.requestId))
  } finally { await page.close() }
})

test('image controls use real model capabilities and asset actions use opaque ids', async () => {
  const page = await open('saveCancel=1')
  try {
    await ready(page)
    await allPrepared(page)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    assert.equal((await picked(page)).model, 'gpt-image-2')
    // 生成图片时菜单只列出图的模型，两个分组的都在。
    assert.deepEqual(await menuSections(page), [
      { vendor: 'OpenAI', models: [{ label: 'gpt-image-2', icon: 'OpenAI', checked: true }] },
      { vendor: 'Gemini', models: [{ label: 'Nano Banana 2', icon: 'Gemini', checked: false }] },
      { vendor: 'Grok', models: [{ label: 'grok-imagine-image', icon: 'Grok', checked: false }] },
    ])
    // 谷歌出图写 Nano Banana 系列名，鼠标停上去看得到型号原名（跟用量明细对得上）。
    const nanoMenu = await modelMenu(page)
    assert.equal(await nanoMenu.getByRole('menuitemradio', { name: 'Nano Banana 2', exact: true }).getAttribute('title'), 'gemini-3.1-flash-image')
    await closeMenu(page, nanoMenu)
    assert.equal(await page.getByTestId('chat-image-quality').textContent(), '画质：低')
    await pickChoice(page, 'chat-image-quality', '画质', '高')
    assert.equal(await page.getByTestId('chat-image-quality').textContent(), '画质：高')
    await pickChoice(page, 'chat-image-resolution', '分辨率', '2K')
    assert.equal(await page.getByTestId('chat-image-resolution').textContent(), '分辨率：2K')
    assert.equal(await page.getByTestId('chat-cost-note').textContent(), '按实际用量计费。')
    // 0.2.25 C3：出图没有「回答」可核对，「生成图片」这一档换成说图片的那一句；文本对话那句照旧（见上面模型菜单那条）。
    assert.equal(await page.getByTestId('chat-compose-note').textContent(), '图片由模型生成，按实际用量计费。')
    assert.equal(await page.getByText('回答由模型生成', { exact: false }).count(), 0)
    const request = await send(page, 'A test scene')
    assert.equal(request.quality, 'high')
    assert.equal(request.imageResolution, '2K')
    await page.evaluate((id) => window.chatHarness.completeImage(id), request.requestId)
    await page.getByRole('button', { name: '查看生成图片' }).waitFor()
    // 0.2.25 C2：「重新生成」「删除」接在图片那排按钮后面（细竖线隔开），尺寸仍在最右；没有文字说明的出图回复不再另起一排。
    const reply = page.locator('.chat-message[data-role="assistant"]').last()
    const row = reply.locator('.chat-asset-actions')
    assert.equal(await row.getByRole('button', { name: '重新生成' }).count(), 1)
    assert.equal(await row.getByRole('button', { name: '删除消息' }).count(), 1)
    assert.deepEqual(await row.evaluate((element) => Array.from(element.children).slice(-4).map((child) => child.getAttribute('aria-label') || child.className || child.tagName.toLowerCase())), ['chat-asset-divider', '重新生成', '删除消息', 'small'])
    assert.equal(await reply.locator('.chat-message-tools').count(), 0)
    await page.getByTestId('chat-asset-copy').click()
    await page.getByTestId('chat-asset-save').click()
    await page.getByTestId('chat-asset-menu').click()
    assert.equal((await calls(page, 'copy-asset'))[0].input, 'a'.repeat(43))
    assert.equal((await calls(page, 'save-asset'))[0].input, 'a'.repeat(43))
    assert.equal((await calls(page, 'menu-asset'))[0].input, 'a'.repeat(43))
    assert.equal(await page.getByText('图片已保存', { exact: true }).count(), 0)
    await page.screenshot({ path: path.join(output, 'image-result-light.png') })
  } finally { await page.close() }
})

// 全面方案第 26 件「变清晰」：生成的图和客户自己发的图下面都有，菜单里放大 2 倍、放大 4 倍和那句提醒，字照方案逐字。
// 生成的图带着当初那句描述去（清晰版在作品库里沿用）；做着的那张按钮转圈、点不了；没成把主进程那句话摆出来。
test('a picture in the conversation can be upscaled into a separate copy, with the approved wording', async () => {
  for (const variant of ['done', 'upscaleHold', 'upscaleFail']) {
    const page = await open(variant === 'done' ? '' : `${variant}=1`)
    try {
      await ready(page)
      await allPrepared(page)
      await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
      const request = await send(page, 'A test scene')
      await page.evaluate((id) => window.chatHarness.completeImage(id), request.requestId)
      await page.getByRole('button', { name: '查看生成图片' }).waitFor()
      const button = page.getByTestId('chat-asset-upscale-button')
      assert.equal(await button.textContent(), '变清晰')
      await button.click()
      const menu = page.getByRole('menu', { name: '变清晰' })
      assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['放大 2 倍', '放大 4 倍'])
      assert.equal(await menu.locator('.xm-menu-note').textContent(), '小字或标识放大后可能变形，用于商品页面前请核对。')
      if (variant === 'done') await page.screenshot({ path: path.join(output, 'image-upscale-menu-light.png') })
      await page.getByTestId('chat-asset-upscale-4x').click()
      assert.deepEqual((await calls(page, 'upscale-asset')).map((item) => item.input), [{ assetId: 'a'.repeat(43), scale: 4, prompt: 'A test scene' }])
      if (variant === 'done') {
        await page.getByText('已另存为清晰版，原图保持不变。', { exact: true }).waitFor()
        assert.equal(await button.textContent(), '变清晰')
        assert.equal(await button.isEnabled(), true)
      } else if (variant === 'upscaleHold') {
        await page.getByText('正在提升清晰度…', { exact: true }).first().waitFor()
        assert.equal(await button.textContent(), '正在提升清晰度…')
        assert.equal(await button.isDisabled(), true)
        await page.screenshot({ path: path.join(output, 'image-upscale-working-light.png') })
      } else {
        await page.getByText('提升清晰度失败，请稍后重试；如持续失败，请联系客服。', { exact: true }).waitFor()
        assert.equal(await page.getByText("Error invoking remote method", { exact: false }).count(), 0)
        assert.equal(await button.isEnabled(), true)
      }
    } finally { await page.close() }
  }
})

// 融合第 4 步：出图的型号、尺寸、画质、分辨率按账号记一份，对话里「生成图片」那一档和视频工作台的出图框共用。
// 在一段对话里改了，另一段的「生成图片」跟着变；别处（出图框）改了，开着的这一段也跟着变；文本对话和别的账号不受影响。
test('image settings are remembered once per account and follow into other conversations and changes made elsewhere', async () => {
  const page = await open()
  try {
    await ready(page)
    await allPrepared(page)
    const shared = (id = 7) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null'), `xingmang-ui-v2:image-settings:xm-account:${id}`)
    const controls = async () => ({ ...(await picked(page)), size: await page.getByTestId('chat-image-size').getAttribute('data-value'), quality: await page.getByTestId('chat-image-quality').getAttribute('data-value'), resolution: await page.getByTestId('chat-image-resolution').getAttribute('data-value') })
    // 只是切到「生成图片」不算改过，还没有可记的。
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    assert.equal(await shared(), null)
    await pickChoice(page, 'chat-image-quality', '画质', '高')
    await pickChoice(page, 'chat-image-size', '尺寸', '1536 × 1024')
    assert.deepEqual(await shared(), { model: 'gpt-image-2', group: 'group-a', size: '1536x1024', quality: 'high', imageResolution: '1K' })
    // 手填到一半、还不合规矩的尺寸不记。
    await pickChoice(page, 'chat-image-size', '尺寸', '自定义尺寸')
    await page.getByTestId('chat-image-width').fill('1000')
    assert.equal((await shared()).size, '1536x1024')
    await page.getByTestId('chat-image-width').fill('1008')
    assert.equal((await shared()).size, '1008x1024')
    await pickChoice(page, 'chat-image-size', '尺寸', '1536 × 1024')
    const first = await send(page, 'A test scene')
    assert.deepEqual([first.size, first.quality], ['1536x1024', 'high'])
    await page.evaluate((id) => window.chatHarness.completeImage(id), first.requestId)
    await page.getByRole('button', { name: '查看生成图片' }).waitFor()

    // 新开一段对话切到「生成图片」：就是刚才那一份，不回默认。
    await page.getByTestId('chat-conversation-new').click()
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    assert.deepEqual(await controls(), { group: 'group-a', model: 'gpt-image-2', label: 'gpt-image-2', size: '1536x1024', quality: 'high', resolution: '1K' })
    // 文本对话那一档不跟着动，切回来还在。
    await page.getByTestId('chat-mode').getByRole('button', { name: '智能对话' }).click()
    assert.equal(await page.getByTestId('chat-image-size').count(), 0)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    assert.equal((await controls()).quality, 'high')

    // 别处改了这一份（视频工作台的出图框点了「生成图片」）：开着的这一段马上跟着变。
    await page.evaluate(() => window.chatHarness.shareImageSettings({ model: 'gemini-3.1-flash-image', group: 'group-a', size: '1280x720', quality: 'auto', imageResolution: '2K' }))
    await page.locator('[data-testid="chat-model"][data-model="gemini-3.1-flash-image"]').waitFor()
    assert.equal(await page.getByTestId('chat-image-size').getAttribute('data-value'), '1280x720')
    assert.equal(await page.getByTestId('chat-image-resolution').getAttribute('data-value'), '2K')
    // 记的型号这会儿不在模型表里：型号留着自己的，尺寸、分辨率照样跟过来。
    await page.evaluate(() => window.chatHarness.shareImageSettings({ model: 'gone-image-model', group: 'group-a', size: '1024x1536', quality: 'auto', imageResolution: '4K' }))
    await page.locator('[data-testid="chat-image-size"][data-value="1024x1536"]').waitFor()
    assert.equal((await picked(page)).model, 'gemini-3.1-flash-image')
    assert.equal(await page.getByTestId('chat-image-resolution').getAttribute('data-value'), '4K')

    // 重开页面还在；换一个账号是另一份，从默认开始。
    await page.reload()
    await ready(page)
    await allPrepared(page)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    assert.equal(await page.getByTestId('chat-image-size').getAttribute('data-value'), '1024x1536')
    await page.evaluate(() => window.chatHarness.switchScope(8))
    await ready(page)
    await allPrepared(page)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    assert.deepEqual(await controls(), { group: 'group-a', model: 'gpt-image-2', label: 'gpt-image-2', size: '1024x1024', quality: 'low', resolution: '1K' })
    assert.equal(await shared(8), null)
  } finally { await page.close() }
})

// 表单 F5：自定义尺寸手打成不合规的，不发；离开尺寸框或点发送时，尺寸框下面说清规矩，改对了就收起来。
test('a custom image size the model cannot draw is held back with its rule under the size box', async () => {
  const page = await open()
  try {
    await ready(page)
    await allPrepared(page)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    assert.equal((await picked(page)).model, 'gpt-image-2')
    await pickChoice(page, 'chat-image-size', '尺寸', '自定义尺寸')
    const rule = page.getByTestId('chat-image-size-rule')
    const width = page.getByTestId('chat-image-width')
    // 打字的时候不说，免得一边打一边跳。
    await width.fill('1000')
    assert.equal(await rule.count(), 0)
    await page.getByTestId('chat-composer-input').fill('A test scene')
    assert.equal(await rule.textContent(), '该型号的宽和高均须为 16 的倍数，且在 256 到 4096 之间')
    assert.equal(await width.getAttribute('aria-describedby'), 'chatImageSizeRule')
    // Enter 和发送按钮都不发。
    await page.getByTestId('chat-composer-input').press('Enter')
    await page.getByTestId('chat-send').click()
    assert.equal((await calls(page, 'image')).length, 0)
    assert.equal(await page.locator('.chat-banner').count(), 0, 'the rule sits under the size box, not in a banner')
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'A test scene', 'the description stays in the box')
    // 宽度删空（发出去会是 x1024）也一样拦。
    await width.fill('')
    await page.getByTestId('chat-send').click()
    assert.equal((await calls(page, 'image')).length, 0)
    assert.equal(await rule.count(), 1)
    await page.screenshot({ path: path.join(output, 'image-size-rule-light.png') })
    // 改对了就收起，照常发出去。
    await width.fill('1008')
    await rule.waitFor({ state: 'detached' })
    await page.getByTestId('chat-send').click()
    await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'image'))
    assert.equal((await calls(page, 'image'))[0].input.size, '1008x1024')
  } finally { await page.close() }
})

// 图片文件在外面被删了（D37）：预览、复制、另存都照实说图不在电脑上了，不再叫客户重试——怎么重试都不会成。
test('says the picture is gone from the computer, instead of asking to retry, when its file was removed outside the app', async () => {
  const gone = '该图片已不在本机，可能已被移动或删除。'
  const page = await open('assetGone=1')
  try {
    await ready(page)
    await allPrepared(page)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    const request = await send(page, 'A test scene')
    await page.evaluate((id) => window.chatHarness.completeImage(id), request.requestId)
    const preview = page.locator('.chat-asset-preview img[data-failed="true"]')
    await preview.waitFor()
    assert.equal(await preview.getAttribute('alt'), gone)
    // 格子里放的是缩好的那张（总单 78 R-2），原图没了格子可能还显示得出来；点开大图读的是原图，得照实说不在了。
    await page.locator('.chat-asset-preview').click()
    const enlarged = page.getByTestId('chat-image-preview').locator('.chat-preview-image')
    await page.waitForFunction(() => document.querySelector('.chat-preview-image')?.getAttribute('alt') === '该图片已不在本机，可能已被移动或删除。')
    assert.equal(await enlarged.getAttribute('alt'), gone)
    await page.keyboard.press('Escape')
    await page.getByTestId('chat-image-preview').waitFor({ state: 'detached' })
    const shown = page.locator('.chat-banner[data-tone="bad"] > span')
    await page.getByTestId('chat-asset-copy').click()
    await shown.waitFor()
    assert.equal(await shown.innerText(), gone)
    await page.getByRole('button', { name: '关闭提示' }).click()
    await shown.waitFor({ state: 'detached' })
    await page.getByTestId('chat-asset-save').click()
    await shown.waitFor()
    assert.equal(await shown.innerText(), gone)
    assert.equal(await page.getByText(/请重试|请稍后重试/).count(), 0)
  } finally { await page.close() }
})

// 「重新下载」（yoyo 2026-12-01 回「重下按钮改」）：字一字不差照确认过的那版。
async function sendImage(page, prompt, nth) {
  await page.getByTestId('chat-composer-input').fill(prompt)
  await page.getByTestId('chat-send').click()
  await page.waitForFunction((nth) => window.chatHarness.calls.filter((item) => item.method === 'image').length === nth, nth)
  return (await calls(page, 'image')).at(-1).input
}
test('a paid picture that did not download offers 重新下载 under its reply and fills the reply in without a new paid request', async () => {
  const failed = '图片已生成但下载失败，本次可能已扣费，请勿立即重复提交；请先检查网络，稍后再重新生成'
  const page = await open()
  try {
    await ready(page)
    await allPrepared(page)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()

    // An ordinary failure offers nothing to download.
    const plain = await sendImage(page, 'A plain failure', 1)
    await page.evaluate((id) => window.chatHarness.failImage(id), plain.requestId)
    await page.locator('.chat-message-error').first().waitFor()
    assert.equal(await page.getByTestId('chat-error-redownload').count(), 0)
    assert.equal(await page.getByTestId('chat-error-redownload-note').count(), 0)

    const request = await sendImage(page, 'A paid scene', 2)
    await page.evaluate((id) => window.chatHarness.failImageDownload(id), request.requestId)
    const reply = page.locator('.chat-message[data-status="error"]').last()
    const button = reply.getByTestId('chat-error-redownload')
    const note = reply.getByTestId('chat-error-redownload-note')
    await button.waitFor()
    assert.equal(await reply.locator('.chat-message-error').evaluate((line) => line.firstChild.textContent), failed)
    assert.equal(await button.innerText(), '重新下载')
    assert.equal(await note.innerText(), '图片仍可重新下载，不会再次产生扣费')
    await page.screenshot({ path: path.join(output, 'chat-image-redownload.png') })

    // Not this time, but the link may still work: the button stays.
    await page.evaluate(() => window.chatHarness.queueDownloadRetry('重新下载未成功，请检查网络后重试', 'hold'))
    await button.click()
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid=chat-error-redownload-note]')].at(-1)?.textContent === '重新下载未成功，请检查网络后重试')
    assert.equal(await button.isVisible(), true)

    await button.click()
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid=chat-error-redownload]')].at(-1)?.textContent === '正在重新下载…')
    assert.equal(await button.isDisabled(), true)
    assert.equal(await note.innerText(), '图片仍可重新下载，不会再次产生扣费')
    await page.evaluate(() => window.chatHarness.releaseDownloadRetry())

    const recovered = page.locator(`[data-testid^="chat-message-"][data-status="complete"]`).last()
    await recovered.getByRole('button', { name: '查看生成图片' }).waitFor()
    assert.equal(await page.getByTestId('chat-error-redownload').count(), 0)
    assert.equal(await page.getByTestId('chat-error-redownload-note').count(), 0)
    assert.equal(await page.getByText(failed, { exact: true }).count(), 0)
    assert.deepEqual((await calls(page, 'retry-download')).map((call) => call.input), [request.requestId, request.requestId])
    assert.equal((await calls(page, 'image')).length, 2)
    await waitSaved(page, (workspace) => workspace.conversations.some((conversation) => conversation.messages.some((message) => message.status === 'complete' && message.assets?.[0]?.fileName === 'redownloaded.png' && !message.error)))

    // The link is gone: only the explanation is left.
    const expired = await sendImage(page, 'An expired link', 3)
    await page.evaluate((id) => window.chatHarness.failImageDownload(id), expired.requestId)
    const lastReply = page.locator('.chat-message[data-status="error"]').last()
    await lastReply.getByTestId('chat-error-redownload').waitFor()
    await page.evaluate(() => window.chatHarness.queueDownloadRetry('下载链接已失效，无法取回该图片。如已扣费，请联系客服核对'))
    await lastReply.getByTestId('chat-error-redownload').click()
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid=chat-error-redownload-note]')].at(-1)?.textContent === '下载链接已失效，无法取回该图片。如已扣费，请联系客服核对')
    assert.equal(await lastReply.getByTestId('chat-error-redownload').count(), 0)
    assert.equal(await lastReply.locator('.chat-message-error').evaluate((line) => line.firstChild.textContent), failed)
  } finally { await page.close() }
})

// 发版前复查 C4-28：停了以后主进程接着收的那张图生成了、扣了费却没下下来，那条回复跟当场没下下来一样放「重新下载」。
test('a picture still coming in after a stop that did not download offers 重新下载 under its reply', async () => {
  const failed = '图片已生成但下载失败，本次可能已扣费，请勿立即重复提交；请先检查网络，稍后再重新生成'
  const stopped = '已停止等待，服务端仍可能完成生成并计费，完成后图片将存入作品库'
  const page = await open('cancelReject=1')
  try {
    await ready(page)
    await allPrepared(page)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    const request = await sendImage(page, 'A paid scene', 1)
    await page.getByTestId('chat-stop').click()
    const confirm = page.getByTestId('chat-confirm')
    await confirm.getByRole('checkbox').check()
    await confirm.getByRole('button', { name: '停止等待', exact: true }).click()
    await page.getByText(stopped, { exact: true }).waitFor()

    // Word about some other request changes nothing.
    await emit(page, { requestId: 'someone-else', type: 'image-download-held' })
    assert.equal(await page.getByTestId('chat-error-redownload').count(), 0)

    await emit(page, { requestId: request.requestId, type: 'image-download-held' })
    const reply = page.locator('.chat-message[data-status="error"]').last()
    const button = reply.getByTestId('chat-error-redownload')
    await button.waitFor()
    assert.equal(await reply.locator('.chat-message-error').evaluate((line) => line.firstChild.textContent), failed)
    assert.equal(await reply.getByTestId('chat-error-redownload-note').innerText(), '图片仍可重新下载，不会再次产生扣费')
    assert.equal(await page.getByText(stopped, { exact: true }).count(), 0)

    await button.click()
    const recovered = page.locator('[data-testid^="chat-message-"][data-status="complete"]').last()
    await recovered.getByRole('button', { name: '查看生成图片' }).waitFor()
    assert.deepEqual((await calls(page, 'retry-download')).map((call) => call.input), [request.requestId])
    assert.equal((await calls(page, 'image')).length, 1, 'downloading again never pays again')
  } finally { await page.close() }
})

test('canceling paid image work requires acknowledgement and ignores a late asset result', async () => {
  const page = await open('cancelReject=1')
  try {
    await ready(page)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    const request = await send(page, 'A paid image')
    await page.getByTestId('chat-stop').click()
    const confirm = page.getByTestId('chat-confirm')
    // 停了也收图（yoyo 2026-12-09 同意）：确认框说清楚扣了费的图会进作品库。
    await confirm.getByText('停止等待后服务端仍可能继续生成图片并计费，已产生的费用不会自动退回。图片生成完成后将存入作品库。', { exact: true }).waitFor()
    assert.equal(await confirm.getByRole('button', { name: '停止等待', exact: true }).isDisabled(), true)
    await confirm.getByRole('checkbox').check()
    await confirm.getByRole('button', { name: '停止等待', exact: true }).click()
    await page.getByText('已停止等待，服务端仍可能完成生成并计费，完成后图片将存入作品库', { exact: true }).waitFor()
    await page.evaluate((id) => window.chatHarness.completeImage(id), request.requestId)
    assert.equal(await page.getByRole('button', { name: '查看生成图片' }).count(), 0)
    await page.getByRole('button', { name: '重新生成', exact: true }).click()
    assert.equal(await page.getByTestId('chat-confirm').getByRole('button', { name: '重新生成', exact: true }).isDisabled(), true)
  } finally { await page.close() }
})

test('parameters and system prompt are applied to the request and text copy has a manual fallback', async () => {
  const page = await open('copyFail=1')
  try {
    await ready(page)
    await page.getByTestId('chat-parameters-open').click()
    // 滑块从「默认」起步，一动就有值：从 1 往左三格是 0.7。
    const temperature = page.getByTestId('chat-parameter-temperature')
    await temperature.focus()
    for (let step = 0; step < 3; step++) await page.keyboard.press('ArrowLeft')
    assert.equal(await temperature.inputValue(), '0.7')
    await page.getByTestId('chat-parameter-maxTokens').fill('2048')
    await page.getByTestId('chat-system-prompt').fill('Be precise')
    await page.getByTestId('chat-parameters-apply').click()
    await page.getByTestId('chat-parameters').waitFor({ state: 'detached' })
    await waitForToast(page, '参数已应用到当前对话')
    const request = await send(page, 'test message')
    assert.deepEqual(request.parameters, { temperature: .7, maxTokens: 2048 })
    assert.deepEqual(request.messages[0], { role: 'system', content: 'Be precise' })
    await emit(page, { type: 'content', requestId: request.requestId, content: 'copy me' })
    await emit(page, { type: 'complete', requestId: request.requestId })
    await page.locator('.chat-message[data-role=assistant]').getByRole('button', { name: '复制回答', exact: true }).click()
    await page.getByTestId('chat-copy-fallback').waitFor()
    assert.equal(await page.getByTestId('chat-copy-fallback').getByRole('textbox').inputValue(), 'copy me')
  } finally { await page.close() }
})

test('each code block copies only its own text and inline code gets no button', async () => {
  const page = await open()
  try {
    const request = await send(page, 'how to install')
    await emit(page, { type: 'content', requestId: request.requestId, content: 'Run `npm` like this:\n\n```powershell\nnpm install -g demo\n```\n\nThen check:\n\n```\ndemo --version\n```\n' })
    await emit(page, { type: 'complete', requestId: request.requestId })
    const assistant = page.locator('.chat-message[data-role=assistant]')
    const buttons = assistant.getByTestId('chat-code-copy')
    assert.equal(await buttons.count(), 2)
    // 代码块头上写语言；没写语言的就叫「代码」。
    assert.deepEqual(await assistant.locator('.chat-code-head > span').allTextContents(), ['powershell', '代码'])
    await buttons.first().click()
    await page.waitForFunction(() => document.querySelector('[data-testid=chat-code-copy]')?.textContent?.trim() === '已复制')
    assert.equal(await page.evaluate(() => window.__copied), 'npm install -g demo')
    await waitForToast(page, '代码已复制')
    await buttons.nth(1).click()
    await page.waitForFunction(() => window.__copied === 'demo --version')
    await page.waitForFunction(() => document.querySelector('[data-testid=chat-code-copy]')?.textContent?.trim() === '复制', undefined, { timeout: 5000 })
  } finally { await page.close() }
})

test('formulas in replies render as math while money, code and the user message stay as written', async () => {
  const page = await open('copyFail=1')
  try {
    const request = await send(page, 'what is $x^2$')
    const reply = '面积是 $\\frac{a}{b}$，余额只剩 $5，充 $10。\n\n$$\n\\sum_{i=1}^{n} i\n$$\n\n写错的 $\\frac{a$ 保留。\n\n```\necho $HOME$\n```'
    await emit(page, { type: 'content', requestId: request.requestId, content: reply })
    await emit(page, { type: 'complete', requestId: request.requestId })
    const assistant = page.locator('.chat-message[data-role=assistant]')
    await assistant.locator('math').first().waitFor()
    assert.equal(await assistant.locator('.chat-math math').count(), 2)
    assert.equal(await assistant.locator('.chat-math-block math[display=block]').count(), 1)
    assert.ok(await assistant.locator('mfrac').count() >= 1)
    assert.match((await assistant.locator('.chat-bubble').textContent()) ?? '', /余额只剩 \$5，充 \$10/)
    const broken = assistant.locator('.chat-math-raw')
    assert.equal((await broken.textContent())?.trim(), '$\\frac{a$')
    assert.equal(await broken.getAttribute('title'), '公式无法显示，已保留原文')
    const size = await assistant.locator('.chat-math-block').evaluate((element) => element.getBoundingClientRect().height)
    assert.ok(size > 20, `display formula should be laid out as math, got ${size}px`)
    await assistant.getByTestId('chat-code-copy').click()
    await page.getByTestId('chat-copy-fallback').waitFor()
    assert.equal(await page.getByTestId('chat-copy-fallback').getByRole('textbox').inputValue(), 'echo $HOME$')
    await page.getByLabel('关闭', { exact: true }).click()
    await page.getByTestId('chat-copy-fallback').waitFor({ state: 'detached' })
    await assistant.getByRole('button', { name: '复制回答', exact: true }).click()
    await page.getByTestId('chat-copy-fallback').waitFor()
    assert.equal(await page.getByTestId('chat-copy-fallback').getByRole('textbox').inputValue(), reply)
    const user = page.locator('.chat-message[data-role=user]')
    assert.equal(await user.locator('math').count(), 0)
    assert.match((await user.textContent()) ?? '', /what is \$x\^2\$/)
  } finally { await page.close() }
})

test('code block copy falls back to manual copy when the clipboard is unavailable', async () => {
  const page = await open('copyFail=1')
  try {
    const request = await send(page, 'command please')
    await emit(page, { type: 'content', requestId: request.requestId, content: '```\necho hi\n```' })
    await emit(page, { type: 'complete', requestId: request.requestId })
    await page.getByTestId('chat-code-copy').click()
    await page.getByTestId('chat-copy-fallback').waitFor()
    assert.equal(await page.getByTestId('chat-copy-fallback').getByRole('textbox').inputValue(), 'echo hi')
    assert.equal((await page.getByTestId('chat-code-copy').textContent())?.trim(), '复制')
  } finally { await page.close() }
})

test('new conversations preserve unsent drafts and local history can be restored after reload', async () => {
  const page = await open()
  try {
    await ready(page)
    await page.getByTestId('chat-composer-input').fill('unsent local draft')
    await page.getByTestId('chat-conversation-new').click()
    await page.locator('.chat-conversation-select').filter({ hasText: 'unsent local draft' }).click()
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'unsent local draft')
    await waitSaved(page, (workspace) => JSON.stringify(workspace).includes('unsent local draft'))
    await page.reload()
    await ready(page)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'unsent local draft')
    const request = await send(page, 'stored conversation')
    await emit(page, { type: 'content', requestId: request.requestId, content: 'stored response' })
    await emit(page, { type: 'complete', requestId: request.requestId })
    await page.getByTestId('chat-conversation-clear').click()
    await page.getByTestId('chat-confirm').getByRole('button', { name: '确认删除' }).click()
    assert.equal(await page.locator('.chat-message').count(), 0)
  } finally { await page.close() }
})

// 融合第 1 步：「新建」也是做视频、开画布的入口，点得多。以前每点一次左边就多一条空的「新对话」。
test('the new button returns to the blank page without listing an empty conversation, and the first message is what lists it', async () => {
  const page = await open()
  try {
    const first = await send(page, 'first topic')
    await emit(page, { type: 'content', requestId: first.requestId, content: 'first answer' })
    await emit(page, { type: 'complete', requestId: first.requestId })
    const rows = page.locator('.chat-conversation-select')
    const title = page.locator('.chat-bar strong')
    assert.equal(await rows.count(), 1)
    assert.equal(await title.textContent(), 'first topic')
    const model = await page.getByTestId('chat-model').getAttribute('data-model')
    for (let click = 0; click < 3; click += 1) await page.getByTestId('chat-conversation-new').click()
    await page.getByTestId('chat-empty').waitFor()
    assert.equal(await rows.count(), 1)
    assert.equal(await page.locator('.chat-conversation-select[aria-current=page]').count(), 0)
    assert.equal(await title.textContent(), '新建')
    // 空白页跟着刚才那段对话的模型走。
    assert.equal(await page.getByTestId('chat-model').getAttribute('data-model'), model)
    // 回到那段对话再点「新建」，还是同一页空白，不多一条。
    await rows.first().click()
    await page.locator('.chat-message').first().waitFor()
    await page.getByTestId('chat-conversation-new').click()
    await page.getByTestId('chat-empty').waitFor()
    assert.equal(await rows.count(), 1)
    // 发了第一句才算一段对话。
    await page.getByTestId('chat-composer-input').fill('second topic')
    await page.getByTestId('chat-send').click()
    await page.waitForFunction(() => window.chatHarness.calls.filter((item) => item.method === 'start').length === 2)
    assert.equal(await rows.count(), 2)
    assert.equal(await title.textContent(), 'second topic')
    assert.equal(await page.locator('.chat-conversation-select[aria-current=page]').textContent().then((text) => text.startsWith('second topic')), true)
  } finally { await page.close() }
})

test('a late image from a previous account does not appear in the current account', async () => {
  const page = await open()
  try {
    await ready(page)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    const request = await send(page, 'old owner image')
    await page.evaluate(() => window.chatHarness.switchScope(8))
    await page.waitForFunction(() => document.querySelector('[data-testid=page-chat]')?.getAttribute('data-account-scope') === 'xm-account:8')
    await page.evaluate((id) => window.chatHarness.completeImage(id), request.requestId)
    assert.equal(await page.getByRole('button', { name: '查看生成图片' }).count(), 0)
    assert.equal(await page.getByText('old owner image', { exact: true }).count(), 0)
  } finally { await page.close() }
})

test('group fetch failure can be retried without clearing the user draft', async () => {
  const page = await open('groupFail=1')
  try {
    await page.getByTestId('chat-groups-retry').waitFor()
    await page.getByTestId('chat-composer-input').fill('keep while offline')
    await page.evaluate(() => window.chatHarness.resetGroupFailure())
    await page.getByTestId('chat-groups-retry').click()
    await ready(page)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'keep while offline')
    assert.equal(await page.getByTestId('chat-groups-retry').count(), 0)
  } finally { await page.close() }
})

test('keyboard refresh keeps the model menu focused, navigable and dismissible while busy and after it settles', async () => {
  const page = await open('deferPreparation=1')
  try {
    await page.waitForFunction(() => window.chatHarness.calls.some((entry) => entry.method === 'prepare' && entry.input === 'group-a'))
    await page.evaluate(() => window.chatHarness.finishPreparation())
    await ready(page)
    await allPrepared(page)
    const trigger = page.getByTestId('chat-model')
    const menu = await modelMenu(page)
    const refresh = menu.getByTestId('chat-group-prepare')
    await menu.locator('[role=menuitemradio]:focus').waitFor()
    for (const closeWhileBusy of [false, true]) {
      const start = (await preparedGroups(page)).length
      await page.keyboard.press('End')
      assert.equal(await refresh.evaluate((button) => button === document.activeElement), true)
      await page.keyboard.press('Enter')
      await menu.locator('[aria-busy=true]').waitFor()
      assert.equal(await refresh.evaluate((button) => button === document.activeElement), true, 'busy refresh keeps keyboard focus')
      // 打开菜单、窗口重新获得焦点也会读分组。手动刷新才会重新准备这两个已有分组。
      const before = await preparedGroups(page)
      assert.deepEqual(before.slice(start).sort(), ['group-a', 'group-b'], 'Enter prepares each group once')
      if (closeWhileBusy) {
        const reads = (await calls(page, 'groups')).length
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        await page.waitForFunction((count) => window.chatHarness.calls.filter((entry) => entry.method === 'groups').length > count, reads)
        assert.equal(await refresh.evaluate((button) => button === document.activeElement), true)
      }
      await page.keyboard.press('Enter')
      assert.deepEqual(await preparedGroups(page), before, 'busy refresh cannot run twice')
      await page.keyboard.press('ArrowUp')
      assert.equal(await menu.locator('[role=menuitemradio]:focus').count(), 1)
      await page.keyboard.press('End')
      if (!closeWhileBusy) {
        await page.evaluate(() => window.chatHarness.finishPreparation())
        await allPrepared(page)
        assert.equal(await refresh.evaluate((button) => button === document.activeElement), true, 'the completed refresh stays focused')
      }
      await page.keyboard.press('Escape')
      await menu.waitFor({ state: 'detached' })
      assert.equal(await trigger.evaluate((button) => button === document.activeElement), true)
      if (closeWhileBusy) {
        await page.evaluate(() => window.chatHarness.finishPreparation())
        await allPrepared(page)
        assert.equal(await trigger.evaluate((button) => button === document.activeElement), true)
      } else {
        await page.keyboard.press('Enter')
        await menu.locator('[role=menuitemradio]:focus').waitFor()
      }
      assert.deepEqual(await preparedGroups(page), before, 'settling the refresh cannot replay the second Enter')
    }
  } finally { await page.close() }
})

test('opening the model menu refreshes the group list, reads only a newly added group and keeps the draft and model; 刷新模型 reads every group again', async () => {
  const page = await open('preferredGroup=1')
  try {
    await ready(page)
    await allPrepared(page)
    await pickModel(page, 'other-model')
    await page.getByTestId('chat-composer-input').fill('keep this unsent draft')
    const before = (await calls(page, 'groups')).length
    const prepared = (await calls(page, 'prepare')).length
    await page.evaluate(() => {
      window.chatHarness.setGroups(['default', 'GPT', 'new-live-group'])
      window.chatHarness.deferGroupList()
    })
    const menu = await modelMenu(page)
    await page.waitForFunction((count) => window.chatHarness.calls.filter((entry) => entry.method === 'groups').length > count, before)
    assert.equal((await calls(page, 'groups')).length, before + 1)
    assert.equal(await menu.isVisible(), true, 'background refresh must leave the open menu in place')
    assert.equal(await page.getByTestId('chat-model').isDisabled(), false)
    await page.evaluate(() => window.chatHarness.releaseGroupList())
    // 账号多了一个分组：只读这一个（这时给它签对话密钥），原来那两个不再读一遍。
    await page.waitForFunction((count) => window.chatHarness.calls.filter((entry) => entry.method === 'prepare').length > count, prepared)
    await allPrepared(page)
    assert.deepEqual(await preparedGroups(page, prepared), ['new-live-group'])
    assert.deepEqual(await picked(page), { group: 'GPT', model: 'other-model', label: 'other-model' })
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'keep this unsent draft')
    assert.equal((await calls(page, 'start')).length + (await calls(page, 'image')).length, 0)
    // 菜单底部的「刷新模型」把每个分组的模型都再读一遍，菜单不关。
    await menu.getByTestId('chat-group-prepare').click()
    await page.waitForFunction((count) => window.chatHarness.calls.filter((entry) => entry.method === 'prepare').length >= count + 4, prepared)
    assert.deepEqual((await preparedGroups(page, prepared + 1)).sort(), ['GPT', 'default', 'new-live-group'])
    await waitForToast(page, '已刷新：有 2 个模型可用')
    assert.equal(await menu.isVisible(), true)
    assert.equal((await picked(page)).model, 'other-model')
  } finally { await page.close() }
})

test('when the group of the current model goes away the model stays named and send and retry wait until the user picks another model', async () => {
  const page = await open()
  try {
    const request = await send(page, 'saved question')
    await emit(page, { type: 'complete', requestId: request.requestId })
    await page.getByTestId('chat-composer-input').fill('draft after revoked group')
    const prepared = (await calls(page, 'prepare')).length
    await page.evaluate(() => { window.chatHarness.setGroups(['group-b']); window.dispatchEvent(new Event('focus')) })
    await page.getByTestId('chat-group-unavailable').waitFor()
    assert.equal(await page.getByTestId('chat-group-unavailable').textContent(), '当前模型已不可用，请更换模型。已保存的消息和草稿将继续保留。')
    // 后台刷新不悄悄换模型：按钮上照旧写着 gpt-test，菜单里只剩还在的分组的模型。
    assert.deepEqual(await picked(page), { group: 'group-a', model: 'gpt-test', label: 'gpt-test' })
    assert.deepEqual(await menuSections(page), [{ vendor: '其他', models: [{ label: 'other-model', icon: '', checked: false }] }])
    assert.equal(await page.getByTestId('chat-send').isDisabled(), true)
    assert.equal(await page.getByRole('button', { name: '重新生成', exact: true }).isDisabled(), true)
    await page.getByTestId('chat-composer-input').press('Enter')
    assert.equal((await calls(page, 'start')).length, 1)
    // Enter follows the greyed-out send button: nothing is sent and no red line blames the group.
    assert.equal(await page.locator('.chat-banner').count(), 0)
    assert.equal((await calls(page, 'prepare')).length, prepared)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'draft after revoked group')
    assert.equal(await page.locator('.chat-message[data-role="user"]').getByText('saved question', { exact: true }).count(), 1)
    await pickModel(page, 'other-model')
    await ready(page)
    assert.deepEqual(await picked(page), { group: 'group-b', model: 'other-model', label: 'other-model' })
    assert.equal(await page.getByTestId('chat-group-unavailable').count(), 0)
    assert.equal(await page.getByTestId('chat-send').isDisabled(), false)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'draft after revoked group')
  } finally { await page.close() }
})

test('a remembered group the site has since removed falls back to the recommended one and says the billing group changed', async () => {
  const state = storedWorkspace()
  state.conversations[0].settings = { ...state.conversations[0].settings, group: 'retired-group' }
  const page = await open('', { [storedChatKey]: JSON.stringify(state) })
  try {
    await ready(page)
    assert.equal((await picked(page)).group, 'group-a')
    assert.equal(await page.locator('.chat-banner[data-tone="neutral"] > span').innerText(), '原分组「retired-group」已不可用，已切换为「group-a」，此后按「group-a」分组计费。')
    assert.equal(await page.getByTestId('chat-group-unavailable').count(), 0)
    await page.getByTestId('chat-composer-input').fill('asked in the new group')
    await page.getByTestId('chat-send').click()
    await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'start'))
    assert.equal((await calls(page, 'start')).at(-1).input.group, 'group-a')
    assert.equal(await page.locator('.chat-banner').count(), 0)
  } finally { await page.close() }
})

test('regenerating before the group has its models says they are still being prepared', async () => {
  const state = storedWorkspace()
  state.conversations[0].messages = [
    { id: 'saved-question', role: 'user', content: 'saved question', reasoning: '', status: 'complete', createdAt: 1 },
    { id: 'saved-answer', role: 'assistant', content: 'saved answer', reasoning: '', status: 'complete', createdAt: 2 },
  ]
  const page = await open('deferPreparation=1', { [storedChatKey]: JSON.stringify(state) })
  try {
    await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'prepare'))
    await page.getByRole('button', { name: '重新生成', exact: true }).click()
    await page.getByTestId('chat-confirm').getByRole('button', { name: '重新生成', exact: true }).click()
    assert.equal(await page.locator('.chat-banner > span').innerText(), '模型准备中，请稍后发送')
    assert.equal((await calls(page, 'start')).length, 0)
  } finally { await page.close() }
})

test('focus and reactivation refresh groups without polling, and only a newly added group is read', async () => {
  const page = await open()
  try {
    await ready(page)
    await allPrepared(page)
    await page.clock.install()
    await page.evaluate(() => Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true }))
    await page.getByTestId('chat-composer-input').fill('persistent draft')
    const prepared = (await calls(page, 'prepare')).length
    const listed = (await calls(page, 'groups')).length
    await page.evaluate(() => { window.chatHarness.setGroups(['group-a', 'focus-group']); window.dispatchEvent(new Event('focus')) })
    await page.waitForFunction((count) => window.chatHarness.calls.filter((entry) => entry.method === 'groups').length > count, listed)
    await page.evaluate(() => window.chatHarness.setActive(false))
    await page.getByTestId('page-chat').waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.querySelector('[data-testid="page-chat"]').hidden)
    const inactive = (await calls(page, 'groups')).length
    await page.clock.fastForward(31000)
    assert.equal((await calls(page, 'groups')).length, inactive)
    await page.evaluate(() => { window.chatHarness.setGroups(['group-a', 'reactivated-group']); window.chatHarness.setActive(true) })
    await page.waitForFunction((count) => window.chatHarness.calls.filter((entry) => entry.method === 'groups').length > count, inactive)
    const reactivated = (await calls(page, 'groups')).length
    await page.clock.fastForward(10 * 60_000)
    assert.equal((await calls(page, 'groups')).length, reactivated, 'a visible, focused chat page must not poll the group list')
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')) })
    const hidden = (await calls(page, 'groups')).length
    await page.clock.fastForward(31000)
    assert.equal((await calls(page, 'groups')).length, hidden)
    await page.evaluate(() => {
      window.chatHarness.setGroups(['group-a', 'visible-group'])
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.waitForFunction((count) => window.chatHarness.calls.filter((entry) => entry.method === 'groups').length > count, hidden)
    await page.waitForFunction((count) => window.chatHarness.calls.filter((entry) => entry.method === 'prepare').length >= count + 3, prepared)
    // group-a 一直在，不再读；每次新冒出来的分组各读一次。
    assert.deepEqual(await preparedGroups(page, prepared), ['focus-group', 'reactivated-group', 'visible-group'])
    assert.equal((await calls(page, 'start')).length + (await calls(page, 'image')).length, 0)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'persistent draft')
  } finally { await page.close() }
})

test('a background list failure retains existing options and model while exposing an explicit retry', async () => {
  const page = await open()
  try {
    await ready(page)
    await allPrepared(page)
    await page.getByTestId('chat-composer-input').fill('offline draft')
    const prepared = (await calls(page, 'prepare')).length
    await page.evaluate(() => { window.chatHarness.failGroupList(); window.dispatchEvent(new Event('focus')) })
    await page.getByTestId('chat-groups-retry').waitFor()
    assert.deepEqual(await picked(page), { group: 'group-a', model: 'gpt-test', label: 'gpt-test' })
    assert.equal(await page.getByTestId('chat-model').isDisabled(), false)
    await page.evaluate(() => { window.chatHarness.resetGroupFailure(); window.chatHarness.setGroups(['group-a', 'recovered-group']) })
    await page.getByTestId('chat-groups-retry').click()
    await page.getByTestId('chat-groups-retry').waitFor({ state: 'detached' })
    await page.waitForFunction((count) => window.chatHarness.calls.filter((entry) => entry.method === 'prepare').length > count, prepared)
    await allPrepared(page)
    assert.deepEqual(await preparedGroups(page, prepared), ['recovered-group'])
    assert.deepEqual(await menuSections(page), [
      { vendor: 'OpenAI', models: [{ label: 'gpt-test', icon: 'OpenAI', checked: true }] },
      { vendor: 'Claude', models: [{ label: 'claude-test', icon: 'Claude', checked: false }] },
      { vendor: '其他', models: [{ label: 'other-model', icon: '', checked: false }] },
    ])
    assert.deepEqual(await picked(page), { group: 'group-a', model: 'gpt-test', label: 'gpt-test' })
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'offline draft')
  } finally { await page.close() }
})

test('groups granted after an empty initial list are read on the next refresh and their models offered', async () => {
  const page = await open('emptyGroups=1')
  try {
    await page.waitForFunction(() => document.querySelector('[data-testid="chat-model"] .chat-model-name')?.textContent === '暂无可用模型')
    assert.deepEqual(await menuSections(page), [{ vendor: '模型', models: [] }])
    assert.equal(await page.getByTestId('chat-send').isDisabled(), true)
    await page.getByTestId('chat-composer-input').fill('draft before access granted')
    await page.evaluate(() => { window.chatHarness.setGroups(['group-a']); window.dispatchEvent(new Event('focus')) })
    await ready(page)
    await allPrepared(page)
    assert.deepEqual(await preparedGroups(page), ['group-a'])
    assert.deepEqual(await picked(page), { group: 'group-a', model: 'gpt-test', label: 'gpt-test' })
    assert.equal(await page.getByTestId('chat-send').isDisabled(), false)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'draft before access granted')
  } finally { await page.close() }
})

test('a group whose models were not read is mentioned under the composer, and 刷新模型 brings its models back', async () => {
  const page = await open('prepareFail=group-b')
  try {
    await ready(page)
    await allPrepared(page)
    assert.equal(await page.getByTestId('chat-groups-partly-failed').textContent(), '部分分组的模型未能获取，请点击模型菜单中的「刷新模型」。')
    const menu = await modelMenu(page)
    assert.deepEqual((await vendorSections(menu)).map((section) => section.vendor), ['OpenAI', 'Claude'])
    await page.evaluate(() => window.chatHarness.failPreparation(null))
    const prepared = (await calls(page, 'prepare')).length
    await menu.getByTestId('chat-group-prepare').click()
    await page.waitForFunction((count) => window.chatHarness.calls.filter((entry) => entry.method === 'prepare').length >= count + 2, prepared)
    await waitForToast(page, '已刷新：有 3 个模型可用')
    assert.deepEqual((await vendorSections(menu)).map((section) => section.vendor), ['OpenAI', 'Claude', '其他'])
    assert.equal(await page.getByTestId('chat-groups-partly-failed').count(), 0)
    assert.deepEqual(await picked(page), { group: 'group-a', model: 'gpt-test', label: 'gpt-test' })
  } finally { await page.close() }
})

test('when no group has its models read the menu says to refresh and nothing can be sent', async () => {
  const page = await open('prepareFail=all')
  try {
    await allPrepared(page)
    assert.equal((await picked(page)).label, '暂无可用模型')
    const menu = await modelMenu(page)
    assert.equal(await menu.locator('.xm-menu-empty').textContent(), '未获取到模型，请点击「刷新模型」')
    await closeMenu(page, menu)
    assert.equal(await page.locator('.chat-composer .chat-message-error').count(), 1)
    await page.getByTestId('chat-composer-input').fill('cannot go out yet')
    assert.equal(await page.getByTestId('chat-send').isDisabled(), true)
    assert.equal(await page.getByTestId('chat-groups-partly-failed').count(), 0)
  } finally { await page.close() }
})

test('hidden chat keeps its request and drafts', async () => {
  const page = await open()
  try {
    const request = await send(page, 'background request')
    await page.getByTestId('chat-composer-input').fill('next draft')
    assert.equal(await page.getByTestId('chat-stop').count(), 1)
    await page.evaluate(() => window.chatHarness.setActive(false))
    await page.getByTestId('page-chat').waitFor({ state: 'hidden' })
    assert.equal(await page.getByTestId('page-chat').isVisible(), false)
    assert.equal((await calls(page, 'cancel')).length, 0)
    await emit(page, { type: 'content', requestId: request.requestId, content: 'background result' })
    await emit(page, { type: 'complete', requestId: request.requestId })
    await page.getByTestId('chat-send').waitFor({ state: 'attached' })
    await page.getByTestId('chat-composer-input').dispatchEvent('keydown', { key: 'Enter', bubbles: true })
    assert.equal((await calls(page, 'start')).length, 1)
    await page.evaluate(() => window.chatHarness.setActive(true))
    await page.getByTestId('page-chat').waitFor({ state: 'visible' })
    await page.getByText('background result', { exact: true }).waitFor()
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'next draft')
  } finally { await page.close() }
})

test('hidden chat removes native popup surfaces and preserves an edited message draft', async () => {
  const page = await open()
  try {
    const request = await send(page, 'initial message')
    await emit(page, { type: 'complete', requestId: request.requestId })
    await page.getByTestId('chat-parameters-open').click()
    await page.getByTestId('chat-parameters').waitFor()
    await page.evaluate(() => window.chatHarness.setActive(false))
    await page.getByTestId('page-chat').waitFor({ state: 'hidden' })
    assert.equal(await page.locator(':popover-open').count(), 0)
    assert.equal(await page.locator('dialog[open]').count(), 0)
    await page.evaluate(() => window.chatHarness.setActive(true))
    await page.getByTestId('page-chat').waitFor({ state: 'visible' })
    assert.equal(await page.getByTestId('chat-parameters').count(), 0, 'the parameters dialog does not come back on its own')
    await page.getByTestId('chat-model').click()
    await page.getByRole('menu', { name: '模型', exact: true }).waitFor()
    await page.evaluate(() => window.chatHarness.setActive(false))
    await page.getByTestId('page-chat').waitFor({ state: 'hidden' })
    assert.equal(await page.locator(':popover-open').count(), 0)
    await page.evaluate(() => window.chatHarness.setActive(true))
    await page.getByTestId('page-chat').waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '编辑后重新发送', exact: true }).click()
    await page.getByTestId('chat-edit-input').fill('preserved edited draft')
    await page.evaluate(() => window.chatHarness.setActive(false))
    await page.getByTestId('page-chat').waitFor({ state: 'hidden' })
    assert.equal(await page.locator('dialog[open]').count(), 0)
    await page.evaluate(() => window.chatHarness.setActive(true))
    await page.getByTestId('page-chat').waitFor({ state: 'visible' })
    await page.getByTestId('chat-edit-dialog').waitFor()
    assert.equal(await page.getByTestId('chat-edit-input').inputValue(), 'preserved edited draft')
  } finally { await page.close() }
})

test('default, empty and failed chat surfaces fit the fixed desktop content frame', async () => {
  for (const theme of ['light', 'dark']) for (const os of ['win', 'mac']) for (const mode of ['default', 'empty', 'failed']) {
    const page = await open(`theme=${theme}&os=${os}${mode === 'failed' ? '&groupFail=1' : ''}`)
    try {
      assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), undefined)
      if (mode === 'default') {
        const request = await send(page, '测试聊天布局')
        await emit(page, { type: 'content', requestId: request.requestId, content: '已经收到你的问题。\n\n这是一段本地测试回复。' })
        await emit(page, { type: 'complete', requestId: request.requestId })
      } else if (mode === 'empty') await ready(page)
      else await page.getByTestId('chat-groups-retry').waitFor()
      const overflow = await page.evaluate(() => [...document.querySelectorAll('.chat-page button,.chat-page input,.chat-page textarea,.chat-page select')].filter((item) => { const box = item.getBoundingClientRect(); return box.width && (box.left < 0 || box.right > innerWidth || box.top < 0 || box.bottom > innerHeight) }).map((item) => item.getAttribute('aria-label') || item.textContent))
      assert.deepEqual(overflow, [])
      await page.screenshot({ path: path.join(output, `chat-${theme}-${os}-${mode}.png`) })
    } finally { await page.close() }
  }
})


test('Sub2API opens with its Codex_pro group and gpt-5.6-sol model', async () => {
  const page = await open('sub2api=1&preferredGroup=1')
  try {
    await page.waitForFunction(() => document.querySelector('[data-testid="chat-model"]')?.dataset.group === 'Codex_pro')
    await ready(page)
    assert.equal((await picked(page)).model, 'gpt-5.6-sol')
  } finally { await page.close() }
})

test('generating an image takes reference pictures and a generated one to keep editing, only with a model that edits', async () => {
  const page = await open('jimeng=1')
  try {
    await ready(page)
    await allPrepared(page)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    assert.equal((await picked(page)).model, 'gpt-image-2')
    const attach = page.getByTestId('chat-attach-image')
    assert.equal(await attach.getAttribute('title'), '添加参考图（也可直接粘贴截图）')
    await attach.click()
    await page.locator('.chat-draft-image').first().waitFor()
    assert.equal(await page.getByTestId('chat-cost-note').textContent(), '按实际用量计费，带参考图的会更贵一些。')
    assert.equal(await page.getByTestId('chat-compose-note').textContent(), '图片由模型生成，按实际用量计费，带参考图的会更贵一些。')
    // 光有参考图不够，要写上怎么改。
    assert.equal(await page.getByTestId('chat-send').isDisabled(), true)
    await page.getByTestId('chat-composer-input').fill('把背景换成海边')
    await page.getByTestId('chat-send').click()
    await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'image'))
    const request = (await calls(page, 'image')).at(-1).input
    assert.equal((await calls(page, 'pick-images')).length, 1)
    // 加进来的图只以主进程给的编号发出去。
    assert.equal(request.sourceAssetIds.length, 1)
    assert.match(request.sourceAssetIds[0], /^p0+\d+$/)
    assert.equal(await page.locator('[data-role="user"] .chat-asset-preview').count(), 1)
    await page.evaluate((id) => window.chatHarness.completeImage(id), request.requestId)
    await page.getByRole('button', { name: '查看生成图片' }).waitFor()
    // 用户自己发的参考图上没有「基于此图继续编辑」，生成的图上有。
    assert.equal(await page.locator('[data-role="user"]').getByTestId('chat-asset-reuse').count(), 0)
    // 切回文本对话再点它：回到「生成图片」，这张图放进输入框当参考图。
    await page.getByTestId('chat-mode').getByRole('button', { name: '智能对话' }).click()
    await page.locator('[data-role="assistant"]').getByTestId('chat-asset-reuse').click()
    await page.locator('.chat-draft-image').first().waitFor()
    assert.equal(await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).getAttribute('aria-pressed'), 'true')
    await page.getByTestId('chat-composer-input').fill('再加一只海鸥')
    await page.getByTestId('chat-send').click()
    await page.waitForFunction(() => window.chatHarness.calls.filter((item) => item.method === 'image').length === 2)
    const second = (await calls(page, 'image')).at(-1).input
    assert.deepEqual(second.sourceAssetIds, ['a'.repeat(43)])
    await page.evaluate((id) => window.chatHarness.completeImage(id), second.requestId)
    // 换成 Gemini：参考图跟着它出图的对话请求发，照样能带（yoyo 12-10 截图里 gemini-3-pro-image 的按钮是灰的）。
    await page.locator('[data-role="assistant"]').getByTestId('chat-asset-reuse').first().click()
    await page.locator('.chat-draft-image').first().waitFor()
    await pickModel(page, 'Nano Banana 2')
    assert.equal(await page.getByTestId('chat-images-unsupported').count(), 0)
    assert.equal(await attach.getAttribute('title'), '添加参考图（也可直接粘贴截图）')
    assert.equal(await attach.isDisabled(), false)
    await page.getByTestId('chat-composer-input').fill('换成夜景')
    await page.getByTestId('chat-send').click()
    await page.waitForFunction(() => window.chatHarness.calls.filter((item) => item.method === 'image').length === 3)
    const gemini = (await calls(page, 'image')).at(-1).input
    assert.equal(gemini.model, 'gemini-3.1-flash-image')
    assert.deepEqual(gemini.sourceAssetIds, ['a'.repeat(43)])
    await page.evaluate((id) => window.chatHarness.completeImage(id), gemini.requestId)
    // 换成不能改图的模型：参考图留着，说清楚为什么发不了。
    await page.locator('[data-role="assistant"]').getByTestId('chat-asset-reuse').first().click()
    await page.locator('.chat-draft-image').first().waitFor()
    await pickModel(page, 'jimeng_high_aes_general_v21_L')
    assert.equal(await page.getByTestId('chat-images-unsupported').textContent(), '当前模型不支持图片编辑，请更换支持图片编辑的模型，或先移除图片')
    assert.equal(await attach.getAttribute('title'), '当前模型不支持图片编辑，请更换支持图片编辑的模型后再添加图片')
    await page.getByTestId('chat-composer-input').fill('还是那张图')
    assert.equal(await page.getByTestId('chat-send').isDisabled(), true)
    await page.getByTestId('chat-draft-image-remove').click()
    assert.equal(await page.getByTestId('chat-send').isDisabled(), false)
    // 停在改不了图的模型上再点「基于此图继续编辑」：换成同一分组里能改图的那个，并说一声（创作页深查第 4 条）。
    await page.locator('[data-role="assistant"]').getByTestId('chat-asset-reuse').first().click()
    await page.locator('.chat-draft-image').first().waitFor()
    const before = await picked(page)
    assert.equal(before.model, 'gpt-image-2')
    assert.equal(before.group, 'group-a')
    assert.equal(await page.locator('.chat-banner span').textContent(), '已切换为支持图片编辑的模型：gpt-image-2')
    assert.equal(await page.getByTestId('chat-images-unsupported').count(), 0)
  } finally { await page.close() }
})

test('a model that reads images takes picked and pasted screenshots and sends them as references', async () => {
  const page = await open()
  try {
    await ready(page)
    assert.equal(await page.getByTestId('chat-attach-image').isDisabled(), true, 'gpt-test cannot read images')
    await pickModel(page, 'claude-test')
    await page.getByTestId('chat-attach-image').click()
    await page.locator('.chat-draft-image').first().waitFor()
    assert.deepEqual((await calls(page, 'pick-images')).map((call) => call.input), [4])
    await page.getByTestId('chat-composer-input').evaluate((element) => {
      const data = new DataTransfer()
      data.items.add(new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' }))
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    })
    await page.waitForFunction(() => document.querySelectorAll('.chat-draft-image').length === 2)
    assert.deepEqual((await calls(page, 'paste-image')).map((call) => call.input), [3], 'the main process learns how many more images fit')
    assert.equal(await page.getByTestId('chat-cost-note').textContent(), '按实际用量计费，带图片的提问会更贵一些。')
    assert.equal(await page.getByTestId('chat-send').isDisabled(), false, 'images alone are enough to send')
    await page.getByTestId('chat-send').click()
    await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'start'))
    const request = (await calls(page, 'start')).at(-1).input
    assert.equal(request.messages.at(-1).role, 'user')
    assert.equal(request.messages.at(-1).images.length, 2)
    assert.equal(await page.locator('.chat-draft-image').count(), 0)
    await page.locator('[data-role="user"] .chat-asset-preview').first().waitFor()
    await emit(page, { type: 'complete', requestId: request.requestId })
    await waitSaved(page, (workspace) => workspace.conversations[0]?.messages[0]?.assets?.length === 2)

    await pickModel(page, 'gpt-test')
    await page.getByTestId('chat-composer-input').evaluate((element) => {
      const data = new DataTransfer()
      data.items.add(new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' }))
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    })
    await page.getByText('当前模型不支持识别图片').first().waitFor()
    assert.equal((await calls(page, 'paste-image')).length, 1, 'a model that cannot read images never reads the clipboard')
  } finally { await page.close() }
})

test('a paste the main process finds no picture in points at the image button instead of doing nothing', async () => {
  const page = await open('emptyClipboard=1')
  try {
    await ready(page)
    await pickModel(page, 'claude-test')
    await page.getByTestId('chat-composer-input').evaluate((element) => {
      const data = new DataTransfer()
      data.items.add(new File([new Uint8Array([1, 2, 3])], '截图.png', { type: 'image/png' }))
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    })
    await page.getByRole('alert').filter({ hasText: '图片粘贴失败，请点击输入框右下角带加号的图片按钮选择图片' }).waitFor()
    assert.deepEqual((await calls(page, 'paste-image')).map((call) => call.input), [4])
    assert.equal(await page.locator('.chat-draft-image').count(), 0)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), '', 'the file is not pasted as text either')

    await page.getByTestId('chat-attach-image').click()
    await page.locator('.chat-draft-image').first().waitFor()
    assert.equal(await page.getByRole('alert').filter({ hasText: '图片粘贴失败' }).count(), 0, 'adding the image with the button clears the hint')
  } finally { await page.close() }
})

test('text files picked in a text conversation go out with the message and stay on its card after a reload', async () => {
  const page = await open()
  try {
    await ready(page)
    await page.evaluate(() => window.chatHarness.queueTextFiles([{ name: '报错日志.txt', size: 12_288, text: 'Error: boom', truncated: false }, { name: 'big.log', size: 9_000_000, text: 'x'.repeat(12_000), truncated: true }]))
    await page.getByTestId('chat-attach-file').click()
    await page.getByTestId('chat-draft-files').waitFor()
    assert.deepEqual((await calls(page, 'pick-text-files')).map((call) => call.input), [{ remainingFiles: 3, remainingChars: 30_000 }])
    assert.deepEqual(await page.locator('[data-testid=chat-draft-files] .chat-file').evaluateAll((cards) => cards.map((card) => card.textContent)), ['报错日志.txt· 12 KB', 'big.log· 8.6 MB · 只读了前 12,000 字'])
    await page.getByText('「big.log」太长，只读了前 12,000 个字。').waitFor()
    // Removing the long one and picking again asks only for what is left.
    await page.getByTestId('chat-draft-file-remove').nth(1).click()
    await page.evaluate(() => window.chatHarness.queueTextFiles('Error: 该文件无法读取，可能已被其他软件打开，请关闭相关软件后重试。'))
    await page.getByTestId('chat-attach-file').click()
    await page.getByText('该文件无法读取，可能已被其他软件打开，请关闭相关软件后重试。').waitFor()
    assert.deepEqual((await calls(page, 'pick-text-files')).at(-1).input, { remainingFiles: 2, remainingChars: 30_000 - 'Error: boom'.length })
    assert.equal(await page.locator('[data-testid=chat-draft-files] .chat-file').count(), 1)

    // A file alone is enough to send, and goes ahead of nothing.
    assert.equal(await page.getByTestId('chat-send').isDisabled(), false)
    await page.getByTestId('chat-send').click()
    await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'start'))
    const request = (await calls(page, 'start')).at(-1).input
    assert.deepEqual(request.messages.at(-1), { role: 'user', content: '<file name="报错日志.txt">\nError: boom\n</file>' })
    assert.equal(await page.getByTestId('chat-draft-files').count(), 0)
    await page.locator('[data-role="user"] [data-testid=chat-message-files] .chat-file').waitFor()
    await emit(page, { type: 'complete', requestId: request.requestId })
    await waitSaved(page, (workspace) => workspace.conversations[0]?.messages[0]?.files?.[0]?.name === '报错日志.txt')
    await page.reload()
    await page.locator('[data-role="user"] [data-testid=chat-message-files] .chat-file').waitFor()

    // Generating an image takes no files: the button goes and a file left in the draft blocks sending.
    await page.evaluate(() => window.chatHarness.queueTextFiles([{ name: 'a.txt', size: 3, text: 'abc', truncated: false }]))
    await ready(page)
    await page.getByTestId('chat-attach-file').click()
    await page.getByTestId('chat-draft-files').waitFor()
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    assert.equal(await page.getByTestId('chat-attach-file').count(), 0)
    await page.getByTestId('chat-files-image-mode').waitFor()
    await page.getByTestId('chat-composer-input').fill('一只猫')
    assert.equal(await page.getByTestId('chat-send').isDisabled(), true)
  } finally { await page.close() }
})

test('a paste past 40000 characters keeps its tail, says how long it is under the composer counting picked files, and greys out sending until it is cut down', async () => {
  const page = await open()
  try {
    await ready(page)
    const input = page.getByTestId('chat-composer-input')
    // A picked file counts toward the limit too, the same way the message is put together when it goes out.
    const attached = { name: 'a.txt', size: 30_000, text: 'f'.repeat(30_000), truncated: false }
    await page.evaluate((file) => window.chatHarness.queueTextFiles([file]), attached)
    await page.getByTestId('chat-attach-file').click()
    await page.getByTestId('chat-draft-files').waitFor()
    const typed = 'y'.repeat(10_000)
    await input.fill(typed)
    const together = `<file name="a.txt">\n${attached.text}\n</file>\n\n${typed}`.length
    assert.ok(together > 40000 && typed.length < 40000)
    assert.equal(await page.getByTestId('chat-draft-too-long').textContent(), `最多 40000 字，当前 ${together} 字，请删减后发送。`)
    assert.equal(await page.getByTestId('chat-send').isDisabled(), true)
    await page.getByTestId('chat-draft-file-remove').click()
    assert.equal(await page.getByTestId('chat-draft-too-long').count(), 0)
    assert.equal(await page.getByTestId('chat-send').isDisabled(), false)
    await input.fill('')
    // An error log whose last line is the one that matters (D42): it used to be cut off silently.
    const log = 'x'.repeat(44990) + '\n最后一行才是真正的报错'
    await input.focus()
    await page.keyboard.insertText(log)
    assert.equal(await input.inputValue(), log, 'nothing is cut off the end')
    const notice = page.getByTestId('chat-draft-too-long')
    assert.equal(await notice.textContent(), `最多 40000 字，当前 ${log.length} 字，请删减后发送。`)
    assert.equal(await input.getAttribute('aria-describedby'), await notice.getAttribute('id'))
    assert.equal(await page.getByTestId('chat-send').isDisabled(), true)
    await input.press('Enter')
    await page.getByTestId('chat-send').click({ force: true })
    assert.equal((await calls(page, 'start')).length, 0, 'neither Enter nor the greyed button sends it')
    assert.equal(await page.locator('.chat-banner').count(), 0, 'no red bar on top of the sentence under the composer')
    await input.fill(log.slice(-40000))
    assert.equal(await notice.count(), 0)
    assert.equal(await input.getAttribute('aria-describedby'), null)
    await page.getByTestId('chat-send').click()
    await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'start'))
    const sent = (await calls(page, 'start'))[0].input
    assert.equal(sent.messages.at(-1).content, log.slice(-40000))
    await emit(page, { type: 'content', requestId: sent.requestId, content: 'answer' })
    await emit(page, { type: 'complete', requestId: sent.requestId })
    // Editing a sent message and sending it again has the same limit, said the same way under its box.
    await page.getByRole('button', { name: '编辑后重新发送', exact: true }).click()
    const edit = page.getByTestId('chat-edit-input')
    await edit.fill('')
    await page.keyboard.insertText(log)
    assert.equal(await edit.inputValue(), log)
    assert.equal(await page.getByTestId('chat-edit-dialog').getByRole('alert').textContent(), `最多 40000 字，当前 ${log.length} 字，请删减后发送。`)
    assert.equal(await page.getByTestId('chat-edit-send').isDisabled(), true)
    await edit.fill('shorter question')
    assert.equal(await page.getByTestId('chat-edit-dialog').getByRole('alert').count(), 0)
    assert.equal(await page.getByTestId('chat-edit-send').isDisabled(), false)
  } finally { await page.close() }
})

// Excel and WPS copy cells as text plus a picture of the table. The composer
// used to take every such paste as a screenshot and drop the text.
test('pasting spreadsheet cells keeps the text instead of reading a screenshot', async () => {
  const page = await open()
  try {
    await ready(page)
    function pasteCells(element) {
      const data = new DataTransfer()
      data.setData('text/plain', '姓名\t金额\n张三\t12\n')
      data.setData('text/html', '<table><tr><td>姓名</td><td>金额</td></tr></table>')
      data.items.add(new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' }))
      return element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }
    // A synthetic paste never inserts text, so "not cancelled" is what shows the browser keeps its own paste.
    assert.equal(await page.getByTestId('chat-composer-input').evaluate(pasteCells), true, 'a model that cannot read images still gets the text')
    assert.equal(await page.getByText('当前模型不支持识别图片').count(), 0)
    await pickModel(page, 'claude-test')
    assert.equal(await page.getByTestId('chat-composer-input').evaluate(pasteCells), true, 'a model that reads images still gets the text, not a picture of it')
    assert.equal((await calls(page, 'paste-image')).length, 0)
    assert.equal(await page.locator('.chat-draft-image').count(), 0)
  } finally { await page.close() }
})

// A long conversation used to re-parse every message's markdown on each key
// typed into the composer. Counting renders instead of timing them keeps this
// steady on a slow runner: React's development build stamps actualStartTime on
// every fiber that runs in a commit, so a row that skipped leaves no stamp.
test('typing in the composer does not re-render the markdown of existing messages', async () => {
  const state = storedWorkspace()
  state.conversations[0].messages = Array.from({ length: 40 }, (_, index) => index % 2
    ? { id: `m${index}`, role: 'assistant', content: `**回复 ${index}**\n\n- 一\n- 二\n\n\`\`\`bash\necho ${index}\n\`\`\``, reasoning: '', status: 'complete', createdAt: index }
    : { id: `m${index}`, role: 'user', content: `问题 ${index}`, status: 'complete', createdAt: index })
  const page = await open('', { [storedChatKey]: JSON.stringify(state) }, () => {
    window.__markdownRenders = 0
    let lastCommit = 0
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { supportsFiber: true, renderers: new Map(), inject: () => 1, onScheduleFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
      onCommitFiberRoot(_id, root) {
        const stack = [root.current]
        while (stack.length) {
          const fiber = stack.pop()
          if (typeof fiber.type === 'function' && fiber.type.name === 'Markdown' && fiber.actualStartTime > lastCommit) window.__markdownRenders++
          if (fiber.sibling) stack.push(fiber.sibling)
          if (fiber.child) stack.push(fiber.child)
        }
        lastCommit = performance.now()
      } }
  })
  try {
    await page.getByTestId('chat-message-m39').waitFor()
    assert.ok(await page.evaluate(() => window.__markdownRenders) >= 40, 'the probe sees the rows render when they mount')
    const before = await page.evaluate(() => window.__markdownRenders)
    await page.getByTestId('chat-composer-input').pressSequentially('打字不卡')
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), '打字不卡')
    assert.equal(await page.evaluate(() => window.__markdownRenders) - before, 0)
  } finally { await page.close() }
})

test('an empty chat says where conversations go, and its examples only fill the composer', async () => {
  const page = await open()
  try {
    await ready(page)
    assert.equal(await page.getByTestId('chat-conversation-empty').textContent(), '暂无内容。请在右侧输入框中输入您的需求。')
    assert.equal(await page.getByText('还没有对话', { exact: true }).count(), 0)
    const empty = page.getByTestId('chat-empty')
    await empty.getByRole('heading', { name: '今天想创作什么？', exact: true }).waitFor()
    await empty.getByText('提问、写作、绘图均可在下方输入框中完成，额度与工具共用同一账号。', { exact: true }).waitFor()
    // 说明下面先是三个入口（这里没有出视频，只有两个），例句在它们下面。
    const examples = empty.locator('.chat-empty-examples').getByRole('button')
    assert.deepEqual(await empty.getByTestId('chat-start-modes').getByRole('button').allTextContents(), ['图片生成描述生成 · 参考图编辑', '智能对话问答 · 写作 · 翻译 · 编程'])
    assert.deepEqual(await examples.allTextContents(), ['帮我把这段话改得更通顺', '把下面的内容翻译成英文', '帮我写一条朋友圈文案，卖的是……', '这个 Excel 公式怎么写：我想……', '帮我写一个批量重命名文件的脚本', '这段报错是什么意思'])
    await page.getByTestId('chat-example-3').click()
    const input = page.getByTestId('chat-composer-input')
    // 半句话的示例填进去时不带省略号，光标在末尾，接着打就是客户自己的话。
    assert.equal(await input.inputValue(), '帮我写一条朋友圈文案，卖的是')
    assert.equal(await input.evaluate((element) => element === document.activeElement), true)
    await page.waitForFunction(() => { const element = document.querySelector('#chatIn'); return element instanceof HTMLTextAreaElement && element.selectionStart === element.value.length && element.selectionEnd === element.value.length })
    assert.equal((await calls(page, 'start')).length, 0, 'an example is never sent on its own')
    // 输入框里有字了就不再摆例句：再点一颗会把打的字换掉。
    assert.equal(await examples.count(), 0)
    await input.fill('')
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成', exact: true }).click()
    await empty.getByText('提问、写作、绘图均可在下方输入框中完成，额度与工具共用同一账号。', { exact: true }).waitFor()
    // 图片那一档换成出图的例句（走查第 4 条「两档例句」），点了一样只填进输入框。
    assert.deepEqual(await examples.allTextContents(), ['咖啡店新品海报，暖色调', '电商主图：白色运动鞋，纯白背景', '小红书封面：秋日露营', '国风山水插画，手机壁纸', '柴犬穿宇航服，三维卡通风格', '护肤品产品图，柔和自然光'])
    await page.getByTestId('chat-example-2').click()
    assert.equal(await input.inputValue(), '电商主图：白色运动鞋，纯白背景')
    assert.equal((await calls(page, 'start')).length, 0, 'a picture example is never sent on its own')
  } finally { await page.close() }
})

for (const selectAll of [true, false]) {
  test(`a chat example keeps the user's immediate ${selectAll ? 'select all' : 'move to the start'}`, async () => {
    const page = await open()
    try {
      await ready(page)
      // 一次页面调用把选区改在下一帧之前，分开两次操作可能刚好错过这个时机。
      const selection = await page.getByTestId('chat-example-3').evaluate(async (button, selectAll) => {
        button.click()
        await Promise.resolve()
        const input = document.querySelector('#chatIn')
        if (!(input instanceof HTMLTextAreaElement) || !input.value || input !== document.activeElement) throw new Error('example did not fill the focused composer')
        if (selectAll) input.select()
        else input.setSelectionRange(0, 0)
        await new Promise((resolve) => requestAnimationFrame(resolve))
        return [input.selectionStart, input.selectionEnd]
      }, selectAll)
      const text = '帮我写一条朋友圈文案，卖的是'
      assert.deepEqual(selection, [0, selectAll ? text.length : 0])
      const input = page.getByTestId('chat-composer-input')
      if (selectAll) {
        await page.keyboard.press('Delete')
        assert.equal(await input.inputValue(), '')
        await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成', exact: true }).click()
        assert.equal(await page.getByTestId('chat-empty').locator('.chat-empty-examples').getByRole('button').count(), 6)
      } else {
        await page.keyboard.insertText('请')
        assert.equal(await input.inputValue(), '请' + text)
      }
      assert.equal((await calls(page, 'start')).length, 0)
    } finally { await page.close() }
  })
}

async function assertKeepsChatMounted(page) {
  assert.match(await page.evaluate(() => window.chatHarness.tryWorksImport()), /未保存/)
  assert.equal(await page.evaluate(() => window.chatHarness.reloadCreate()), false)
  assert.equal((await calls(page, 'unmount')).length, 0)
}

test('a pending attachment blocks import and reload until the picker or paste returns', async () => {
  const page = await open('holdAttachments=1')
  try {
    await ready(page)
    await pickModel(page, 'claude-test')
    await page.getByTestId('chat-attach-image').click()
    await assertKeepsChatMounted(page)
    await page.evaluate(() => window.chatHarness.releaseAttachment())
    await page.locator('.chat-draft-image').waitFor()
    await page.getByTestId('chat-composer-input').evaluate((element) => {
      const data = new DataTransfer()
      data.items.add(new File(['image'], 'shot.png', { type: 'image/png' }))
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    })
    await assertKeepsChatMounted(page)
    await page.evaluate(() => window.chatHarness.releaseAttachment())
    await page.locator('.chat-draft-image').nth(1).waitFor()
    await page.evaluate(() => window.chatHarness.queueTextFiles([{ name: 'test.txt', size: 5, text: 'hello', truncated: false }]))
    await page.getByTestId('chat-attach-file').click()
    await assertKeepsChatMounted(page)
    await page.evaluate(() => window.chatHarness.releaseAttachment())
    await page.getByTestId('chat-draft-files').waitFor()
    assert.equal(await page.evaluate(() => window.chatHarness.reloadCreate()), true)
    assert.equal((await calls(page, 'unmount')).length, 1)
    const draft = (await saved(page)).draftConversation
    assert.equal(draft.draftImages.length, 2)
    assert.equal(draft.draftFiles[0].name, 'test.txt')
  } finally { await page.close() }
})

test('an unsaved phrase blocks import and reload even while chat is hidden, until saved', async () => {
  const page = await open('strict=1')
  try {
    await ready(page)
    await page.getByTestId('chat-phrases-open').click()
    const input = page.getByTestId('chat-phrase-input')
    await input.fill('还没存的新常用语')
    await assertKeepsChatMounted(page)
    await page.evaluate(() => window.chatHarness.setActive(false))
    await page.getByTestId('page-chat').waitFor({ state: 'hidden' })
    await assertKeepsChatMounted(page)
    await page.evaluate(() => window.chatHarness.setActive(true))
    assert.equal(await input.inputValue(), '还没存的新常用语')
    await page.getByTestId('chat-phrase-save').click()
    assert.equal(await page.evaluate(() => window.chatHarness.reloadCreate()), true)
    assert.equal((await saved(page)).phrases[0], '还没存的新常用语')
  } finally { await page.close() }
})

test('closing the phrases dialog from its footer protects unsaved text', async () => {
  const page = await open()
  try {
    await ready(page)
    await page.getByTestId('chat-phrases-open').click()
    const dialog = page.getByTestId('chat-phrases-dialog')
    const input = dialog.getByTestId('chat-phrase-input')
    await input.fill('这句还没存')
    await dialog.getByTestId('chat-phrases-close').click()
    assert.equal(await dialog.getByRole('alert').count(), 1)
    await dialog.getByRole('button', { name: '继续编辑' }).click()
    assert.equal(await input.inputValue(), '这句还没存')
    await dialog.getByTestId('chat-phrases-close').click()
    await dialog.getByRole('button', { name: '不保存' }).click()
    await dialog.waitFor({ state: 'detached' })
    await page.getByTestId('chat-phrases-open').click()
    await input.fill('已保存的话')
    await dialog.getByTestId('chat-phrase-save').click()
    await input.fill('未保存的新句子')
    await dialog.getByTestId('chat-phrase-use').click()
    await dialog.getByRole('button', { name: '继续编辑' }).click()
    assert.equal(await input.inputValue(), '未保存的新句子')
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), '')
  } finally { await page.close() }
})

test('saved phrases fill the composer without sending, survive a reload and can be deleted', async () => {
  const page = await open()
  try {
    await ready(page)
    const input = page.getByTestId('chat-composer-input')
    await input.fill('帮我看看这段话')
    await page.getByTestId('chat-phrases-open').click()
    const dialog = page.getByTestId('chat-phrases-dialog')
    await dialog.getByTestId('chat-phrases-empty').waitFor()
    assert.equal(await dialog.getByTestId('chat-phrases-empty').textContent(), '暂无常用语。保存常用语后，点击即可填入。')
    // 打开时把输入框里写好的字带进来，点「存下来」就存。
    const phraseInput = dialog.getByTestId('chat-phrase-input')
    assert.equal(await phraseInput.inputValue(), '帮我看看这段话')
    await phraseInput.fill('回答尽量简短，用大白话')
    await dialog.getByTestId('chat-phrase-save').click()
    assert.equal(await phraseInput.inputValue(), '')
    assert.equal(await dialog.getByTestId('chat-phrase-save').isDisabled(), true)
    assert.deepEqual(await dialog.locator('.chat-phrase-text').allTextContents(), ['回答尽量简短，用大白话'])
    await dialog.getByTestId('chat-phrase-use').click()
    await dialog.waitFor({ state: 'detached' })
    await page.waitForFunction(() => document.activeElement?.id === 'chatIn')
    assert.equal(await input.inputValue(), '帮我看看这段话\n回答尽量简短，用大白话')
    assert.equal(await input.evaluate((element) => element.selectionStart === element.value.length), true)
    assert.equal((await calls(page, 'start')).length, 0, 'a saved phrase is never sent on its own')
    await waitSaved(page, (workspace) => workspace.phrases?.[0] === '回答尽量简短，用大白话')

    await page.reload()
    await page.getByTestId('chat-composer-input').waitFor()
    await ready(page)
    await page.getByTestId('chat-phrases-open').click()
    const reopened = page.getByTestId('chat-phrases-dialog')
    assert.deepEqual(await reopened.locator('.chat-phrase-text').allTextContents(), ['回答尽量简短，用大白话'])
    await reopened.getByTestId('chat-phrase-remove').click()
    await reopened.getByTestId('chat-phrases-empty').waitFor()
    await waitSaved(page, (workspace) => !workspace.phrases)
    await reopened.getByTestId('chat-phrases-close').click()
    await reopened.waitFor({ state: 'detached' })
  } finally { await page.close() }
})

test('re-reading history while attaching a file waits for the new file before replacing the page', async () => {
  const page = await open('historyReadFail=1&holdAttachments=1')
  try {
    await ready(page)
    await allPrepared(page)
    const read = page.getByTestId('chat-history-reload')
    await page.evaluate(() => {
      window.chatHarness.failHistoryReads(false)
      window.chatHarness.queueTextFiles([{ name: '新附件.txt', text: 'hello', size: 5, truncated: false }])
    })
    await page.getByTestId('chat-attach-file').click()
    assert.equal(await read.isDisabled(), true)
    await page.evaluate(() => window.chatHarness.releaseAttachment())
    await page.getByTestId('chat-draft-files').waitFor()
    await read.click()
    await read.waitFor({ state: 'detached' })
    await page.getByTestId('chat-draft-files').waitFor()
    assert.match(await page.getByTestId('chat-draft-files').textContent(), /新附件\.txt/)
    await waitSaved(page, (workspace) => workspace.draftConversation?.draftFiles?.[0]?.text === 'hello')
  } finally { await page.close() }
})

test('keeps a file-only draft through an attempted works import, reload and failed save', async () => {
  const page = await open()
  try {
    await ready(page)
    await page.getByTestId('chat-composer-input').fill('原来没写完的文字')
    await waitSaved(page, (workspace) => workspace.draftConversation?.draft === '原来没写完的文字')
    const previousId = (await saved(page)).draftConversation.id
    await page.goto(`${base}/src/renderer-v2/features/chat/browser-fixture.html?historyReadFail=1`)
    await ready(page)
    await page.evaluate(() => window.chatHarness.queueTextFiles([{ name: 'test.txt', size: 5, text: 'hello', truncated: false }]))
    await page.getByTestId('chat-attach-file').click()
    await page.getByTestId('chat-draft-files').waitFor()
    await page.evaluate(() => window.chatHarness.failHistoryReads(false))
    assert.match(await page.evaluate(() => window.chatHarness.tryWorksImport()), /重新读取/)
    await page.evaluate(() => window.chatHarness.failHistoryWrites(true))
    await page.getByTestId('chat-history-reload').click()
    await page.getByTestId('chat-history-reload').waitFor({ state: 'detached' })
    await allPrepared(page)
    assert.match(await page.getByTestId('chat-draft-files').textContent(), /test\.txt/)
    assert.match(await page.evaluate(() => window.chatHarness.tryWorksImport()), /未保存/)
    await page.evaluate(() => window.chatHarness.failHistoryWrites(false))
    assert.equal(await page.evaluate(() => window.chatHarness.tryWorksImport()), 'ok')
    assert.equal((await saved(page)).draftConversation.draftFiles[0].name, 'test.txt')
    await page.goto(`${base}/src/renderer-v2/features/chat/browser-fixture.html`)
    await page.getByTestId('chat-draft-files').waitFor()
    await page.getByTestId(`chat-conversation-${previousId}`).click()
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), '原来没写完的文字')
    assert.equal(await page.getByTestId('chat-draft-files').count(), 0)
  } finally { await page.close() }
})

test('history that cannot be read is left alone, and reading it again brings it back with what was said meanwhile', async () => {
  const page = await open()
  try {
    const first = await send(page, 'said before')
    await emit(page, { type: 'content', requestId: first.requestId, content: 'earlier answer' })
    await emit(page, { type: 'complete', requestId: first.requestId })
    await waitSaved(page, (workspace) => workspace.conversations[0]?.messages.length === 2)
    const before = await saved(page)
    await page.goto(`${base}/src/renderer-v2/features/chat/browser-fixture.html?historyReadFail=1`)
    await page.getByTestId('chat-composer-input').waitFor()
    const banner = page.getByRole('alert').filter({ hasText: '历史聊天记录暂时无法读取，原文件未作修改。当前对话内容不会保存，关闭软件后将丢失。' })
    await banner.waitFor()
    assert.equal(await page.getByTestId('chat-conversation-empty').textContent(), '历史对话读取失败')
    const meanwhile = await send(page, 'said meanwhile')
    await emit(page, { type: 'content', requestId: meanwhile.requestId, content: 'answer meanwhile' })
    await emit(page, { type: 'complete', requestId: meanwhile.requestId })
    await page.waitForTimeout(400)
    assert.deepEqual(await saved(page), before, 'nothing is written over a record that could not be read')
    // 还是读不出来：红条和按钮都留着，记录照旧不碰；读不出来的原因再提示一次，看得出确实读过了。
    await assertNoToast(page, '历史聊天记录暂时无法读取，原文件未作修改')
    await page.getByTestId('chat-history-reload').click()
    await page.waitForFunction(() => window.chatHarness.calls.filter((item) => item.method === 'read-history').length === 2)
    await waitForToast(page, '历史聊天记录暂时无法读取，原文件未作修改')
    await page.getByTestId('chat-history-reload').waitFor()
    await banner.waitFor()
    await page.evaluate(() => window.chatHarness.failHistoryReads(false))
    await page.getByTestId('chat-history-reload').click()
    await banner.waitFor({ state: 'detached' })
    assert.equal(await page.getByTestId('chat-history-reload').count(), 0)
    await assertNoToast(page, '历史聊天记录暂时无法读取，原文件未作修改')
    assert.equal(await page.locator('.chat-conversation-select').count(), 2)
    await page.getByText('answer meanwhile', { exact: true }).waitFor()
    await waitSaved(page, (workspace) => workspace.conversations.length === 2)
    const merged = await saved(page)
    assert.deepEqual(merged.conversations.map((conversation) => conversation.messages[0].content), ['said meanwhile', 'said before'])
  } finally { await page.close() }
})

// 0.2.24 深查聊天页 C2：以前一段对话的文件坏了，整份记录读不出来，以后聊的也全都不存，「重新读取」永远读不出来。
test('one broken conversation file is set aside on its own while the rest keep loading and saving', async () => {
  const page = await open()
  try {
    for (const [index, prompt] of ['first topic', 'second topic', 'third topic'].entries()) {
      if (index) await page.getByTestId('chat-conversation-new').click()
      await ready(page)
      await page.getByTestId('chat-composer-input').fill(prompt)
      await page.getByTestId('chat-send').click()
      await page.waitForFunction((count) => window.chatHarness.calls.filter((item) => item.method === 'start').length === count, index + 1)
      const request = (await calls(page, 'start')).at(-1).input
      await emit(page, { type: 'content', requestId: request.requestId, content: `answer to ${prompt}` })
      await emit(page, { type: 'complete', requestId: request.requestId })
    }
    await waitSaved(page, (workspace) => workspace.conversations.length === 3 && workspace.conversations.every((conversation) => conversation.messages.length === 2))
    const brokenKey = await page.evaluate(() => window.chatHarness.breakConversation(1, 'truncate'))

    await page.reload()
    await page.getByTestId('chat-composer-input').waitFor()
    await page.getByRole('status').filter({ hasText: '有 1 段对话无法读取，已单独保留，其余对话不受影响。' }).waitFor()
    assert.equal(await page.getByRole('alert').count(), 0, 'the rest still saves, so there is no red bar')
    assert.equal(await page.getByTestId('chat-history-reload').count(), 0)
    assert.equal(await page.locator('.chat-conversation-select').count(), 2)
    const logged = (await calls(page, 'log')).map((call) => call.input)
    assert.ok(logged.some((entry) => entry.context === 'chat-history' && entry.level === 'warn' && entry.message.includes(`c-${brokenKey}.json 读不出来`)), JSON.stringify(logged))

    // Saving goes on, and the broken file is moved aside exactly as it was instead of being deleted.
    await page.getByTestId('chat-composer-input').fill('typed after the broken file')
    await waitSaved(page, (workspace) => workspace.conversations.length === 2 && JSON.stringify(workspace).includes('typed after the broken file'))
    const aside = await page.evaluate(() => window.chatHarness.asideFiles())
    assert.deepEqual(aside.map((file) => file.key), [brokenKey])
    assert.throws(() => JSON.parse(aside[0].content), 'the copy kept aside is the truncated file, untouched')

    await page.reload()
    await page.getByTestId('chat-composer-input').waitFor()
    await page.locator('.chat-conversation-select').nth(1).waitFor()
    assert.equal(await page.locator('.chat-conversation-select').count(), 2)
    assert.equal(await page.getByText('无法读取', { exact: false }).count(), 0, 'once set aside it is not reported again')
  } finally { await page.close() }
})

test('the first read of the history shows the page-loading block instead of a blank page', async () => {
  const page = await open()
  try {
    await page.goto(`${base}/src/renderer-v2/features/chat/browser-fixture.html?historyReadHold=1`)
    const loading = page.getByTestId('page-chat').getByTestId('route-loading')
    await loading.waitFor()
    assert.equal(await loading.textContent(), '正在加载页面…')
    assert.equal(await page.getByTestId('page-chat').getAttribute('aria-busy'), 'true')
    assert.equal(await page.getByTestId('chat-composer-input').count(), 0, 'nothing can be typed over a record that is still being read')
    await page.evaluate(() => window.chatHarness.releaseHistoryReads())
    await page.getByTestId('chat-composer-input').waitFor()
    assert.equal(await page.getByTestId('route-loading').count(), 0)
  } finally { await page.close() }
})

test('a reply that fails before any text shows only its reason, with no empty bubble', async () => {
  const page = await open()
  try {
    const request = await send(page, 'will fail')
    await emit(page, { type: 'error', requestId: request.requestId, message: 'network error' })
    const reply = page.locator('.chat-message[data-role=assistant]')
    const reason = reply.locator('.chat-message-error')
    await reason.waitFor()
    assert.equal(await reply.locator('.chat-bubble').count(), 0)
    assert.equal(await page.locator('.chat-message[data-role=user] .chat-bubble').count(), 1)
    // 红字放在气泡的位置：和头像挨着、顶边对齐。
    const [avatar, line] = await Promise.all([reply.locator('.chat-avatar').boundingBox(), reason.boundingBox()])
    assert.ok(Math.abs(line.y - avatar.y) <= 4, `the reason sits beside the avatar (${line.y} vs ${avatar.y})`)
  } finally { await page.close() }
})

test('the composer starts one line high, grows with the text and scrolls inside past about eight lines', async () => {
  const page = await open()
  try {
    await ready(page)
    const input = page.getByTestId('chat-composer-input')
    const size = () => input.evaluate((element) => ({ height: element.getBoundingClientRect().height, line: parseFloat(getComputedStyle(element).lineHeight), scrolls: element.scrollHeight > element.clientHeight }))
    const one = await size()
    assert.ok(Math.abs(one.height - (one.line + 6)) <= 1, `one line high (${one.height})`)
    await input.fill('一\n二\n三')
    assert.ok(Math.abs((await size()).height - (3 * one.line + 6)) <= 1)
    await input.fill(Array.from({ length: 20 }, (_, index) => `第 ${index + 1} 行`).join('\n'))
    const full = await size()
    assert.ok(Math.abs(full.height - (8 * one.line + 6)) <= 1, `stops at eight lines (${full.height})`)
    assert.equal(full.scrolls, true)
  } finally { await page.close() }
})

test('a reference image and nine lines leave the send button reachable in short windows', async () => {
  for (const [width, height, sidebar, theme] of [[1280, 448, 224, 'light'], [1164, 407, 60, 'dark']]) {
    const page = await open(`video=1&theme=${theme}`)
    try {
      await ready(page)
      await allPrepared(page)
      // 夹具没有外壳，扣掉侧栏、顶栏和状态栏，和主窗口一样裁掉创作页之外的内容。
      await page.setViewportSize({ width, height })
      await page.locator('#root').evaluate((root, sidebar) => {
        Object.assign(root.style, { width: `calc(100% - ${sidebar}px)`, height: 'calc(100% - 72px)', overflow: 'hidden' })
      }, sidebar)
      await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
      await page.getByTestId('chat-attach-image').click()
      await page.getByTestId('chat-draft-images').waitFor()
      const prompt = Array.from({ length: 9 }, (_, index) => `第 ${index + 1} 行`).join('\n')
      await page.getByTestId('chat-composer-input').fill(prompt)
      const sendButton = page.getByTestId('chat-send')
      const geometry = await sendButton.evaluate((button) => {
        const frame = document.querySelector('#root').getBoundingClientRect()
        const send = button.getBoundingClientRect()
        return { bottom: send.bottom, limit: frame.bottom, hit: button.contains(document.elementFromPoint(send.x + send.width / 2, send.y + send.height / 2)) }
      })
      assert.ok(geometry.bottom <= geometry.limit && geometry.hit, `${width}×${height} ${JSON.stringify(geometry)}`)
      await sendButton.click()
      const image = await nextCall(page, 'image', 0)
      assert.equal(image.prompt, prompt)
      assert.equal(image.sourceAssetIds.length, 1)
    } finally { await page.close() }
  }
})

test('the conversation list groups by day, finds by title and clears everything after one confirmation', async () => {
  const state = storedWorkspace()
  const settings = state.conversations[0].settings
  const noon = new Date(); noon.setHours(12, 0, 0, 0)
  const conversation = (id, title, updatedAt, messages = []) => ({ id, title, createdAt: updatedAt, updatedAt, draft: '', settings, messages })
  state.conversations = [
    conversation('today', '今天聊的', Date.now(), [{ id: 't1', role: 'user', content: '你好', status: 'complete', createdAt: 1 }, { id: 't2', role: 'assistant', content: '你好呀', reasoning: '', status: 'complete', createdAt: 2 }]),
    conversation('yesterday', '昨天聊的', noon.getTime() - 86_400_000),
    conversation('older', '很久以前聊的', noon.getTime() - 10 * 86_400_000),
  ]
  state.activeId = 'today'
  state.draftConversation.draft = '还没发出去的话'
  const page = await open('', { [storedChatKey]: JSON.stringify(state) })
  try {
    const list = page.getByRole('navigation', { name: '做过的东西列表' })
    await list.getByTestId('chat-conversation-older').waitFor()
    assert.deepEqual(await list.locator('.chat-conversation-day').allTextContents(), ['今天', '昨天', '更早'])
    assert.equal(await page.getByTestId('chat-conversation-today').textContent(), '今天聊的2 条消息')
    assert.equal(await page.getByTestId('chat-conversation-older').textContent(), '很久以前聊的0 条消息')
    // 搜索框一直在，搜不到时说搜的是什么。
    await page.getByTestId('chat-conversation-search').fill('昨天')
    assert.deepEqual(await list.locator('.chat-conversation-select strong').allTextContents(), ['昨天聊的'])
    await page.getByTestId('chat-conversation-search').fill('没有这个')
    assert.equal(await page.getByTestId('chat-conversation-search-empty').textContent(), '未找到「没有这个」相关的内容')
    await page.getByTestId('chat-conversation-search').fill('')
    await page.getByRole('button', { name: '「今天聊的」更多操作', exact: true }).click()
    const menu = page.getByRole('menu', { name: '对话操作', exact: true })
    assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['重命名', '置顶', '导出此对话', '删除此对话…'])
    await menu.getByRole('menuitem', { name: '导出此对话', exact: true }).click()
    await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'export-text'))
    assert.equal((await calls(page, 'export-text'))[0].input.title, '今天聊的')
    await page.getByRole('button', { name: '「昨天聊的」更多操作', exact: true }).click()
    await menu.getByRole('menuitem', { name: '删除此对话…', exact: true }).click()
    const confirm = page.getByTestId('chat-confirm')
    await confirm.getByRole('heading', { name: '删除「昨天聊的」？', exact: true }).waitFor()
    await confirm.getByText('该对话将从本机删除且无法恢复，已产生的用量不受影响。', { exact: true }).waitFor()
    await confirm.getByRole('button', { name: '删除', exact: true }).click()
    await page.getByTestId('chat-conversation-yesterday').waitFor({ state: 'detached' })
    // 页头的「导出此对话」导出正在看的这一段。
    await page.getByTestId('chat-conversation-export').click()
    await page.waitForFunction(() => window.chatHarness.calls.filter((item) => item.method === 'export-text').length === 2)
    await page.getByTestId('chat-conversations-clear').click()
    await confirm.getByRole('heading', { name: '清空全部对话？', exact: true }).waitFor()
    await confirm.getByText('聊天记录将从本机全部删除且无法恢复，用量账单不受影响。', { exact: true }).waitFor()
    await confirm.getByRole('button', { name: '全部清空', exact: true }).click()
    await waitForToast(page, '对话已清空')
    assert.equal(await list.locator('.chat-conversation-select').count(), 0)
    assert.equal(await page.getByTestId('chat-conversations-clear').count(), 0)
    // 没发出去的草稿也算本机记录，清空后不会再冒出来。
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), '')
    await waitSaved(page, (workspace) => workspace.conversations.length === 0 && workspace.draftConversation.draft === '' && workspace.draftConversation.settings.model === 'gpt-test')
  } finally { await page.close() }
})

// Fable 第二轮 Y2：聊多了找不到、重要的被挤下去，所以能改名、能置顶。改名不挪位置，置顶的排在最上面单独一段。
test('a conversation can be renamed and pinned to the top, and both survive a reload', async () => {
  const state = storedWorkspace()
  const settings = state.conversations[0].settings
  const noon = new Date(); noon.setHours(12, 0, 0, 0)
  const message = (id) => [{ id: `${id}-q`, role: 'user', content: '问题', status: 'complete', createdAt: 1 }, { id: `${id}-a`, role: 'assistant', content: '回答', reasoning: '', status: 'complete', createdAt: 2 }]
  const conversation = (id, title, updatedAt) => ({ id, title, createdAt: updatedAt, updatedAt, draft: '', settings, messages: message(id) })
  state.conversations = [conversation('today', '今天聊的', Date.now()), conversation('older', '很久以前聊的', noon.getTime() - 10 * 86_400_000)]
  state.activeId = 'today'
  const page = await open('', { [storedChatKey]: JSON.stringify(state) })
  try {
    const list = page.getByRole('navigation', { name: '做过的东西列表' })
    await list.getByTestId('chat-conversation-older').waitFor()
    const menu = page.getByRole('menu', { name: '对话操作', exact: true })
    await page.getByRole('button', { name: '「很久以前聊的」更多操作', exact: true }).click()
    await menu.getByRole('menuitem', { name: '重命名', exact: true }).click()
    const dialog = page.getByTestId('chat-rename-dialog')
    await dialog.getByRole('heading', { name: '重命名对话', exact: true }).waitFor()
    const input = page.getByTestId('chat-rename-input')
    assert.equal(await input.inputValue(), '很久以前聊的')
    assert.equal(await input.evaluate((element) => element === document.activeElement), true)
    // 没改或者删空了，「保存」是灰的。
    assert.equal(await page.getByTestId('chat-rename-save').isDisabled(), true)
    await input.fill('   ')
    assert.equal(await page.getByTestId('chat-rename-save').isDisabled(), true)
    await input.fill('  年终总结  ')
    await input.press('Enter')
    await dialog.waitFor({ state: 'detached' })
    await list.getByText('年终总结', { exact: true }).waitFor()
    // 改名不挪位置：还在「更早」里。
    assert.deepEqual(await list.locator('.chat-conversation-day').allTextContents(), ['今天', '更早'])
    await page.getByRole('button', { name: '「年终总结」更多操作', exact: true }).click()
    await menu.getByRole('menuitem', { name: '置顶', exact: true }).click()
    await page.waitForFunction(() => [...document.querySelectorAll('.chat-conversation-day')].map((item) => item.textContent).join() === '置顶,今天')
    assert.deepEqual(await list.locator('.chat-conversation-select strong').allTextContents(), ['年终总结', '今天聊的'])
    await waitSaved(page, (workspace) => workspace.conversations.some((item) => item.id === 'older' && item.pinned === true && item.renamed === true && item.title === '年终总结'))
    await page.reload()
    await list.getByTestId('chat-conversation-older').waitFor()
    assert.deepEqual(await list.locator('.chat-conversation-day').allTextContents(), ['置顶', '今天'])
    await page.getByRole('button', { name: '「年终总结」更多操作', exact: true }).click()
    assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['重命名', '取消置顶', '导出此对话', '删除此对话…'])
    await menu.getByRole('menuitem', { name: '取消置顶', exact: true }).click()
    await page.waitForFunction(() => [...document.querySelectorAll('.chat-conversation-day')].map((item) => item.textContent).join() === '今天,更早')
    // 取消也能退出改名框，不改名字。
    await page.getByRole('button', { name: '「今天聊的」更多操作', exact: true }).click()
    await menu.getByRole('menuitem', { name: '重命名', exact: true }).click()
    await input.fill('不要了')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await list.getByText('今天聊的', { exact: true }).waitFor()
    assert.equal(await page.locator('.chat-bar strong').textContent(), '今天聊的')
  } finally { await page.close() }
})

test('a conversation that could not be saved says whether to pick another folder or free up the disk', async () => {
  // D16：没权限、盘满了跟设置页导出同一套说法；认不出原因的照旧说可以重试。
  const expected = {
    denied: '该位置不允许保存文件，请选择其他文件夹（如「下载」）后重新导出。',
    full: '该磁盘空间已满，请清理部分空间或选择其他磁盘后重新导出。',
    other: '对话导出失败，请重试',
  }
  const state = storedWorkspace()
  state.conversations[0].messages = [{ id: 'm1', role: 'user', content: '你好', status: 'complete', createdAt: 1 }, { id: 'm2', role: 'assistant', content: '你好呀', reasoning: '', status: 'complete', createdAt: 2 }]
  for (const [failure, banner] of Object.entries(expected)) {
    const page = await open(`exportFail=${failure}`, { [storedChatKey]: JSON.stringify(state) })
    try {
      await ready(page)
      await page.getByTestId('chat-conversation-export').click()
      await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'export-text'))
      const shown = page.locator('.chat-banner[data-tone="bad"] > span')
      await shown.waitFor()
      assert.equal(await shown.innerText(), banner)
    } finally { await page.close() }
  }
})

test('a message typed while offline stays in the composer and goes out from the banner once the network is back', async () => {
  const page = await open()
  try {
    await ready(page)
    await page.context().setOffline(true)
    await page.getByTestId('chat-composer-input').fill('sent after reconnecting')
    await page.getByTestId('chat-send').click()
    await page.getByRole('alert').filter({ hasText: '发送失败：网络未连接。请在网络恢复后点击「重试」。' }).waitFor()
    assert.equal((await calls(page, 'start')).length, 0)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), 'sent after reconnecting')
    await page.context().setOffline(false)
    await page.getByTestId('chat-send-retry').click()
    await page.waitForFunction(() => window.chatHarness.calls.some((item) => item.method === 'start'))
    assert.deepEqual((await calls(page, 'start'))[0].input.messages.at(-1), { role: 'user', content: 'sent after reconnecting' })
    assert.equal(await page.getByTestId('chat-send-retry').count(), 0)
  } finally { await page.close() }
})

test('an offline message edit stays in its dialog and can be resent after reconnecting without replacing a separate draft', async () => {
  const page = await open()
  try {
    const first = await send(page, '第一版')
    await emit(page, { type: 'complete', requestId: first.requestId })
    await page.getByTestId('chat-composer-input').fill('下一条的草稿')
    await page.getByRole('button', { name: '编辑后重新发送' }).click()
    await page.getByTestId('chat-edit-input').fill('第二版')
    await page.context().setOffline(true)
    const resend = page.getByTestId('chat-edit-send')
    await resend.click({ force: true })
    assert.equal(await page.getByTestId('chat-edit-dialog').count(), 1)
    assert.match(await page.getByTestId('chat-edit-dialog').getByRole('alert').textContent(), /网络未连接/)
    assert.equal(await page.getByTestId('chat-edit-input').inputValue(), '第二版')
    assert.equal(await page.getByTestId('chat-send-retry').count(), 0)
    assert.equal((await calls(page, 'start')).length, 1)
    await assertKeepsChatMounted(page)
    await page.context().setOffline(false)
    await resend.click()
    const edited = await nextCall(page, 'start', 1)
    assert.deepEqual(edited.messages, [{ role: 'user', content: '第二版' }])
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), '下一条的草稿')
    assert.equal(await page.locator('.chat-message[data-role=user]').count(), 1)
    await emit(page, { type: 'complete', requestId: edited.requestId })
    await page.getByTestId('chat-send').waitFor()
    assert.equal(await page.evaluate(() => window.chatHarness.reloadCreate()), true)
  } finally { await page.close() }
})

test('an offline video edit returns from the price dialog to the same edit and asks again after reconnecting', async () => {
  const page = await open('video=1')
  try {
    await enterVideoMode(page)
    const first = await startVideo(page, '雨天')
    await page.evaluate((id) => window.chatHarness.completeVideo(id), first.requestId)
    await page.locator('[data-testid=chat-video][data-state=done]').waitFor()
    await page.getByRole('button', { name: '编辑后重新发送' }).click()
    await page.getByTestId('chat-edit-input').fill('雪天')
    await page.getByTestId('chat-edit-send').click()
    const confirm = page.getByTestId('chat-confirm').getByRole('button', { name: '开始生成' })
    await confirm.waitFor()
    await page.context().setOffline(true)
    await confirm.click()
    assert.equal(await page.getByTestId('chat-edit-dialog').count(), 1)
    assert.equal(await page.getByTestId('chat-edit-input').inputValue(), '雪天')
    await assertKeepsChatMounted(page)
    await page.context().setOffline(false)
    await page.getByTestId('chat-edit-send').click()
    await confirm.waitFor()
    assert.match(await page.getByTestId('chat-confirm').textContent(), /预计约 \$0\.25/)
    assert.equal((await calls(page, 'video')).length, 1)
    await confirm.click()
    assert.equal((await nextCall(page, 'video', 1)).prompt, '雪天')
  } finally { await page.close() }
})

test('an offline retry expires when the draft, model or mode changes and cannot submit an unpriced video', async () => {
  const page = await open('video=1')
  try {
    await ready(page)
    await allPrepared(page)
    const input = page.getByTestId('chat-composer-input')
    const retry = page.getByTestId('chat-send-retry')
    await input.fill('离线时的问题')
    for (const change of [() => enterVideoMode(page), () => input.fill('问题已修改'), () => pickModel(page, 'claude-test')]) {
      await page.context().setOffline(true)
      await page.getByTestId('chat-send').click()
      await retry.waitFor()
      await page.context().setOffline(false)
      await change()
      assert.equal(await retry.count(), 0)
      if ((await picked(page)).model === 'grok-imagine-video-1.5') {
        await page.getByTestId('chat-send').click()
        const dialog = page.getByTestId('chat-confirm')
        assert.match(await dialog.textContent(), /预计约 \$0\.25/)
        await dialog.getByRole('button', { name: '取消', exact: true }).click()
        await page.getByTestId('chat-mode').getByRole('button', { name: '智能对话' }).click()
      }
    }
    assert.equal((await calls(page, 'video')).length + (await calls(page, 'start')).length, 0)
    assert.equal(await input.inputValue(), '问题已修改')
  } finally { await page.close() }
})

test('adding a text file after an offline send invalidates the retry without replacing the draft', async () => {
  const page = await open()
  try {
    await ready(page)
    const input = page.getByTestId('chat-composer-input')
    await input.fill('原始问题')
    await page.context().setOffline(true)
    await page.getByTestId('chat-send').click()
    const retry = page.getByTestId('chat-send-retry')
    await retry.waitFor()
    await page.context().setOffline(false)
    await page.evaluate(() => window.chatHarness.queueTextFiles([{ name: '附件.txt', text: 'new', size: 3, truncated: false }]))
    await page.getByTestId('chat-attach-file').click()
    await page.getByTestId('chat-draft-files').waitFor()
    assert.equal(await retry.count(), 0)
    assert.equal(await input.inputValue(), '原始问题')
    assert.equal((await calls(page, 'start')).length, 0)
  } finally { await page.close() }
})

test('an unchanged offline video retry asks for a new price confirmation', async () => {
  const page = await open('video=1')
  try {
    await enterVideoMode(page)
    const dialog = await askVideo(page, '确认后断网')
    await page.context().setOffline(true)
    await dialog.getByRole('button', { name: '开始生成' }).click()
    await page.getByTestId('chat-send-retry').waitFor()
    await page.context().setOffline(false)
    await page.getByTestId('chat-send-retry').click()
    assert.equal(await dialog.count(), 1)
    assert.match(await dialog.textContent(), /预计约 \$0\.25/)
    assert.equal((await calls(page, 'video')).length, 0)
    await dialog.getByRole('button', { name: '开始生成' }).click()
    assert.equal((await nextCall(page, 'video', 0)).prompt, '确认后断网')
    assert.equal((await calls(page, 'video')).length, 1)
  } finally { await page.close() }
})

test('a reply still coming in when the network drops says so under it and can be stopped (D43)', async () => {
  const page = await open()
  try {
    const request = await send(page, 'network drops midway')
    await emit(page, { type: 'content', requestId: request.requestId, content: 'half of the answer' })
    await page.getByText('half of the answer', { exact: true }).waitFor()
    const notice = page.locator('.chat-message[data-role=assistant] [data-testid=chat-message-offline]')
    assert.equal(await notice.count(), 0)
    await page.context().setOffline(true)
    await notice.waitFor()
    assert.equal(await notice.innerText(), '网络已断开，本条回复可能无法继续，可先停止。')
    // 3 分钟的时限照旧，界面不替它先停：字还留着、停止按钮还在，只是告诉人可以先停。
    assert.equal(await page.getByTestId('chat-stop').count(), 1)
    assert.equal((await calls(page, 'cancel')).length, 0)
    await page.context().setOffline(false)
    await notice.waitFor({ state: 'detached' })
    await page.context().setOffline(true)
    await notice.waitFor()
    await page.getByTestId('chat-stop').click()
    await page.getByText('已停止生成，保留已返回的内容', { exact: true }).waitFor()
    assert.equal(await notice.count(), 0)
    assert.equal(await page.getByText('half of the answer', { exact: true }).count(), 1)
    assert.equal((await calls(page, 'cancel')).length, 1)
  } finally { await page.context().setOffline(false); await page.close() }
})

test('the parameters dialog starts every slider at the model default, explains bad numbers and only changes the conversation on apply', async () => {
  const page = await open('openParameters=1')
  try {
    // 顶部搜索的「聊天参数设置」一进聊天页就打开这个对话框。
    const dialog = page.getByTestId('chat-parameters')
    await dialog.waitFor()
    assert.equal(await dialog.getByRole('heading', { name: '参数设置', exact: true }).count(), 1)
    assert.deepEqual(await dialog.locator('.xm-slider b').allTextContents(), ['默认', '默认', '默认', '默认'])
    assert.deepEqual(await dialog.locator('.xm-slider small').allTextContents(), ['越高越有创意，越低越稳定', '通常无需修改', '调高可以减少重复用词', '调高会更愿意换话题'])
    assert.equal(await page.getByTestId('chat-parameter-maxTokens').getAttribute('placeholder'), '不限')
    assert.equal(await page.getByTestId('chat-parameter-seed').getAttribute('placeholder'), '不填则每次随机')
    assert.equal(await page.getByTestId('chat-system-prompt').getAttribute('placeholder'), '比如：你是一位耐心的编程老师，回答尽量简短')
    await page.getByTestId('chat-parameter-topP').focus()
    await page.keyboard.press('ArrowLeft')
    assert.equal(await dialog.locator('.xm-slider b').nth(1).textContent(), '0.95')
    await page.getByTestId('chat-parameter-maxTokens').fill('1.5')
    await page.getByTestId('chat-parameters-apply').click()
    await dialog.getByText('要填整数，比如 4096（不填就是不限）', { exact: true }).waitFor()
    await page.getByTestId('chat-system-prompt').fill('你是一位耐心的编程老师')
    await page.getByTestId('chat-parameters-reset').click()
    assert.deepEqual(await dialog.locator('.xm-slider b').allTextContents(), ['默认', '默认', '默认', '默认'])
    assert.equal(await page.getByTestId('chat-parameter-maxTokens').inputValue(), '')
    assert.equal(await page.getByTestId('chat-system-prompt').inputValue(), '你是一位耐心的编程老师', 'reset leaves the system prompt alone (X-5)')
    await page.getByTestId('chat-parameter-seed').fill('42')
    await page.getByTestId('chat-parameters-cancel').click()
    await dialog.waitFor({ state: 'detached' })
    await page.evaluate(() => window.chatHarness.openParameters())
    await dialog.waitFor()
    assert.equal(await page.getByTestId('chat-parameter-seed').inputValue(), '', 'canceling keeps nothing')
    await page.getByTestId('chat-parameter-seed').fill('42')
    await page.getByTestId('chat-parameters-apply').click()
    await dialog.waitFor({ state: 'detached' })
    const request = await send(page, 'seeded')
    assert.deepEqual(request.parameters, { seed: 42 })
  } finally { await page.close() }
})

// —— 输入框的第三档「生成视频」（融合第 2 步）——
// 夹具带 ?video 时对话页拿到「创作」页给的那一份（价目、余额、做过的视频），视频那几条通道由测试放行（browser-fixture.tsx）。
const videoGoneText = '该视频已不在本机，可能已被移动或删除。'
const videoCheckingText = '服务端可能仍在生成视频并计费。正在查询原任务，请勿重复提交。请在作品库和用量账单核对结果。'
const videoUnconfirmedText = '视频提交结果不明确，服务端可能已创建任务，请勿立即重复提交'
const videoQuote = '用「grok-imagine-video-1.5」生成 1 段、5 秒，单独计费，预计约 $0.25（估算）。'
const videoApiSource = '预计扣费来源：API。当前余额 $12.40。'
const videoApiLine = videoQuote + videoApiSource
const videoUnknownSource = '扣费来源：不确定，以用量记录为准。'
async function enterVideoMode(page) {
  await ready(page)
  await allPrepared(page)
  await page.getByTestId('chat-mode').getByRole('button', { name: '视频生成' }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid=chat-model]')?.dataset.model === 'grok-imagine-video-1.5')
}
async function askVideo(page, prompt) {
  await page.getByTestId('chat-composer-input').fill(prompt)
  await page.getByTestId('chat-send').click()
  const dialog = page.getByTestId('chat-confirm')
  await dialog.waitFor()
  return dialog
}
async function nextCall(page, method, from) {
  await page.waitForFunction(({ method, from }) => window.chatHarness.calls.filter((item) => item.method === method).length > from, { method, from })
  return (await calls(page, method)).at(-1).input
}
async function startVideo(page, prompt = '一只橘猫在雨里慢慢走') {
  const from = (await calls(page, 'video')).length
  const dialog = await askVideo(page, prompt)
  await dialog.getByRole('button', { name: '开始生成', exact: true }).click()
  return nextCall(page, 'video', from)
}
async function lastSavedMessage(page) { return page.evaluate(async () => (await window.chatHarness.savedWorkspace()).conversations[0].messages.at(-1)) }

test('a video is priced before it is sent, shows how far it is and ends as a clip that can be saved, opened and handed to a film', async () => {
  const page = await open('video=1')
  try {
    await enterVideoMode(page)
    // 这一档只列出视频的模型；切过来就把价目读好，确认框打开时已经在手上。
    assert.deepEqual((await menuSections(page)).flatMap((section) => section.models.map((model) => model.label)).sort(), ['grok-imagine-video-1.5', 'minimax-h3-base'])
    assert.ok((await calls(page, 'video-prices')).length >= 1)
    assert.equal(await page.getByTestId('chat-composer-input').getAttribute('placeholder'), '描述您想要的视频，例如：海边日落，镜头慢慢拉远')
    assert.equal(await page.getByTestId('chat-video-aspect').textContent(), '横屏 16:9')
    assert.equal(await page.getByTestId('chat-video-seconds').textContent(), '5 秒')
    assert.equal(await page.getByTestId('chat-cost-note').textContent(), '生成一段视频需要几分钟，按段计费，发送前将显示预计费用。')
    // 画面、时长两个小菜单排在输入框那一行；窗口窄到下面那排放不下时，右边那一组（常用、添加开头图、发送）整组换到
    // 下一行、还靠右，发送按钮不会一个人掉到左下角。
    const wide = page.viewportSize()
    await page.setViewportSize({ width: 820, height: wide.height })
    assert.deepEqual(await page.evaluate(() => {
      const bar = document.querySelector('.chat-compose-bar').getBoundingClientRect()
      const [phrases, send, mode] = ['chat-phrases-open', 'chat-send', 'chat-mode'].map((id) => document.querySelector(`[data-testid="${id}"]`).getBoundingClientRect())
      return { wrapped: send.top >= mode.bottom, sameRow: Math.abs(phrases.top - send.top) < send.height, gap: Math.round(bar.right - send.right) }
    }), { wrapped: true, sameRow: true, gap: 0 })
    await page.setViewportSize(wide)

    // 切到视频只读价目，每次打开确认框才查这次的扣费来源。取消就什么都不发，打的字还在。
    assert.equal((await calls(page, 'subscription-self')).length, 0)
    const prompt = '一只橘猫在雨里慢慢走'
    const dialog = await askVideo(page, prompt)
    assert.equal(await dialog.getByRole('heading').textContent(), '生成 1 段视频？')
    await dialog.getByText(videoApiLine, { exact: true }).waitFor()
    assert.equal((await calls(page, 'subscription-self')).length, 1)
    assert.equal((await calls(page, 'subscription-plans')).length, 0)
    assert.deepEqual(await dialog.locator('p').allTextContents(), [
      videoApiLine,
      '生成一段需要几分钟。中途停止后，服务端仍可能继续生成并计费。',
    ])
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal((await calls(page, 'video')).length, 0)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), prompt)

    const request = await startVideo(page, prompt)
    assert.equal((await calls(page, 'subscription-self')).length, 2)
    assert.deepEqual({ ...request, requestId: typeof request.requestId }, { requestId: 'string', group: 'group-a', model: 'grok-imagine-video-1.5', prompt, seconds: '5', width: 1280, height: 720 })
    // 交给主进程之前，请求号已经存进这条回复里了：交完就断电，重开也拿得回这一段。
    assert.deepEqual((await lastSavedMessage(page)).video, { requestId: request.requestId })

    const waiting = page.getByTestId('chat-video-pending')
    await waiting.getByText('正在生成视频', { exact: true }).waitFor()
    await waiting.getByText('生成需要几分钟，可先进行其他操作，完成后将保留在此处', { exact: true }).waitFor()
    await page.getByText('正在生成视频…', { exact: true }).waitFor()
    assert.equal(await page.getByTestId('chat-video-progress').count(), 0)
    const progress = (event) => page.evaluate((event) => window.chatHarness.videoProgress(event), { requestId: request.requestId, ...event })
    await progress({ stage: 'processing', value: 42 })
    await waiting.getByText('正在生成视频 42%', { exact: true }).waitFor()
    assert.equal(await page.getByTestId('chat-video-progress').getByRole('progressbar').getAttribute('aria-valuenow'), '42')
    // 同一步里没带数字的那一下留着上一次的；换了一步从头算。
    await progress({ stage: 'processing' })
    await waiting.getByText('正在生成视频 42%', { exact: true }).waitFor()
    await progress({ stage: 'downloading' })
    await waiting.getByText('正在下载', { exact: true }).waitFor()
    await progress({ stage: 'downloading', value: 80 })
    await waiting.getByText('正在下载 80%', { exact: true }).waitFor()
    await progress({ stage: 'saving' })
    await waiting.getByText('正在保存', { exact: true }).waitFor()
    assert.equal(await page.getByTestId('chat-video-progress').count(), 0)
    // 别的请求的进度不串到这一段上。
    await page.evaluate(() => window.chatHarness.videoProgress({ requestId: 'someone-else', stage: 'processing', value: 7 }))
    await waiting.getByText('正在保存', { exact: true }).waitFor()

    await page.evaluate((id) => window.chatHarness.completeVideo(id), request.requestId)
    const clip = page.locator('[data-testid=chat-video][data-state=done]')
    await clip.waitFor()
    assert.equal(await waiting.count(), 0)
    assert.equal(await clip.locator('.chat-asset-actions small').textContent(), '1280 × 720 · 5 秒')
    assert.equal(await page.getByTestId('chat-video-play').locator('b').textContent(), '0:05')
    await waitSaved(page, (workspace) => workspace.conversations[0].messages.at(-1)?.status === 'complete')
    const saved = await lastSavedMessage(page)
    assert.equal(saved.status, 'complete')
    assert.equal(saved.video.requestId, undefined)
    const assetId = saved.video.clip.assetId
    await page.screenshot({ path: path.join(output, 'video-result-light.png') })

    await page.getByTestId('chat-video-save').click()
    await page.locator('.chat-banner').getByText('视频已保存', { exact: true }).waitFor()
    assert.deepEqual((await calls(page, 'video-save'))[0].input, { assetId, suggestedName: prompt })
    await page.getByTestId('chat-video-menu').click()
    await page.getByTestId('chat-video-open').click()
    assert.equal((await nextCall(page, 'video-open', 0)), assetId)

    // 「添加到视频」：已有的视频一行一条，镜头放满的点不了；选了就接到那一条最后，不用再生成。
    await page.getByTestId('chat-video-compose').click()
    const menu = page.getByRole('menu', { name: '选择要添加到的视频', exact: true })
    await menu.waitFor()
    assert.equal((await page.getByTestId('chat-video-compose-new').textContent()).trim(), '新建视频')
    assert.match(await page.getByTestId('chat-video-compose-film-cat').textContent(), /橘猫回家.*4 个镜头/)
    assert.equal(await page.getByTestId('chat-video-compose-film-full').isDisabled(), true)
    await page.getByTestId('chat-video-compose-film-cat').click()
    const composed = await nextCall(page, 'video-compose', 0)
    assert.equal(composed.filmId, 'film-cat')
    assert.deepEqual(composed.source, { prompt, clip: saved.video.clip })
    assert.deepEqual(composed.made, { aspect: '16:9', model: 'grok-imagine-video-1.5', group: 'group-a', seconds: 5 })
    // 带按钮的提示不会自己消失，直接看页面上那一条就行；点「查看」打开那条视频，提示跟着收起。
    const added = page.getByTestId('chat-toasts').getByRole('status')
    await added.getByText('已添加为「橘猫回家」的最后一个镜头', { exact: true }).waitFor()
    const toast = await added.boundingBox()
    const send = await page.getByTestId('chat-send').boundingBox()
    assert.ok(toast && send && toast.y + toast.height <= send.y, 'an actionable toast must leave the send row accessible')
    await added.getByRole('button', { name: '查看', exact: true }).click()
    assert.equal(await nextCall(page, 'video-open-film', 0), 'film-cat')
    await added.waitFor({ state: 'detached' })
    await page.getByTestId('chat-video-compose').click()
    await page.getByTestId('chat-video-compose-new').click()
    assert.equal((await nextCall(page, 'video-compose', 1)).filmId, null)
    await added.getByText(`已添加为「${prompt}」的最后一个镜头`, { exact: true }).waitFor()
    assert.equal((await calls(page, 'video')).length, 1, 'handing a clip to a film generates nothing')

    // 重开以后片段还在，不再去问主进程、更不会再交一单。
    await page.reload()
    await page.getByTestId('chat-composer-input').waitFor()
    await clip.waitFor()
    assert.equal((await calls(page, 'video')).length + (await calls(page, 'video-resume')).length, 0)

    // 点了才放：这时才去读视频文件，地址是作品库里这一段的。夹具里读不到，照「文件不在了」说。
    assert.equal(await page.locator('video').count(), 0)
    await page.evaluate(() => {
      window.__videoSources = []
      new MutationObserver((records) => { for (const record of records) for (const node of record.addedNodes) if (node instanceof HTMLVideoElement) window.__videoSources.push(node.getAttribute('src')) }).observe(document.body, { childList: true, subtree: true })
    })
    await page.getByTestId('chat-video-play').click()
    await clip.getByRole('alert').getByText(videoGoneText, { exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.__videoSources), [`xingmang-asset://video/${assetId}`])
  } finally { await page.close() }
})

test('stopping a video before it reaches the server costs nothing, and after that it says the server may still charge and keeps checking', async () => {
  const page = await open('video=1')
  try {
    await enterVideoMode(page)
    const unsent = await startVideo(page, '第一段')
    await page.evaluate((id) => window.chatHarness.holdVideoUnsent(id), unsent.requestId)
    await page.getByTestId('chat-video-stop').click()
    await page.locator('.chat-message[data-role=assistant][data-status=canceled]').waitFor()
    assert.equal((await calls(page, 'video-cancel'))[0].input, unsent.requestId)
    assert.equal(await page.getByText(videoCheckingText, { exact: true }).count(), 0)
    // 没花钱的那一单什么都不留：重开不会去接它。
    await waitSaved(page, (workspace) => workspace.conversations[0].messages.at(-1)?.status === 'canceled')
    assert.deepEqual((await lastSavedMessage(page)).video, {})
    assert.equal((await calls(page, 'video-resume')).length, 0)

    // 已经交给服务端的：停不下来，扣没扣钱这时还不知道，说清可能还在出、在按原请求号查，接着等它回来。
    const sent = await startVideo(page, '第二段')
    await page.getByTestId('chat-video-stop').click()
    await page.locator('.chat-banner').getByText(videoCheckingText, { exact: true }).waitFor()
    assert.equal(await nextCall(page, 'video-resume', 0), sent.requestId)
    await page.getByTestId('chat-video-pending').waitFor()
    assert.deepEqual((await lastSavedMessage(page)).video, { requestId: sent.requestId })
    // 接回的那一单再点停止：只说一遍那句话，不去取消、也不再交一单。
    await page.getByTestId('chat-video-stop').click()
    assert.equal((await calls(page, 'video-cancel')).length, 2)
    await page.evaluate((id) => window.chatHarness.finishVideoResume(id, 'clip'), sent.requestId)
    await page.locator('[data-testid=chat-video][data-state=done]').waitFor()
    assert.equal(await page.getByText(videoCheckingText, { exact: true }).count(), 0)
    assert.equal((await calls(page, 'video')).length, 2)

    // 停下以后主进程说没有这一单（提交到一半就停了）：照没成功留着，不悄悄变回「已停止」。
    const lost = await startVideo(page, '第三段')
    await page.getByTestId('chat-stop').click()
    assert.equal(await nextCall(page, 'video-resume', 1), lost.requestId)
    await page.evaluate((id) => window.chatHarness.finishVideoResume(id, 'missing'), lost.requestId)
    const failed = page.locator('.chat-message[data-role=assistant][data-status=error]')
    await failed.waitFor()
    assert.match(await failed.locator('.chat-message-error').textContent(), /已停止等待；服务端可能仍在生成视频/)
    assert.equal(await page.getByText(videoCheckingText, { exact: true }).count(), 0)
  } finally { await page.close() }
})

test('video checks in different conversations keep independent notices', async () => {
  const page = await open('video=1')
  try {
    await enterVideoMode(page)
    const first = await startVideo(page, '第一段')
    await page.getByTestId('chat-stop').click()
    assert.equal(await nextCall(page, 'video-resume', 0), first.requestId)
    await page.getByText(videoCheckingText, { exact: true }).waitFor()
    await page.getByTestId('chat-conversation-new').click()
    await page.getByTestId('chat-empty').waitFor()
    assert.equal(await page.getByText(videoCheckingText, { exact: true }).count(), 0)
    const second = await startVideo(page, '第二段')
    await page.getByTestId('chat-stop').click()
    assert.equal(await nextCall(page, 'video-resume', 1), second.requestId)
    await page.getByText(videoCheckingText, { exact: true }).waitFor()
    await page.evaluate((id) => window.chatHarness.finishVideoResume(id, 'clip'), first.requestId)
    await waitSaved(page, (workspace) => workspace.conversations.some((item) => item.messages.at(-1)?.video?.clip))
    assert.equal(await page.getByText(videoCheckingText, { exact: true }).count(), 1)
    await page.evaluate((id) => window.chatHarness.finishVideoResume(id, 'clip'), second.requestId)
    await page.locator('[data-testid=chat-video][data-state=done]').waitFor()
    assert.equal(await page.getByText(videoCheckingText, { exact: true }).count(), 0)
  } finally { await page.close() }
})

test('a video is not sent while the conversation cannot be saved, and 仅重试保存 only saves it', async () => {
  const page = await open('video=1')
  try {
    await enterVideoMode(page)
    const unsaved = '聊天记录未能保存到本机，本次视频请求未提交。请保留窗口，重试保存后再确认生成。'
    await page.evaluate(() => window.chatHarness.failHistoryWrites(true))
    const dialog = await askVideo(page, '一只橘猫在雨里慢慢走')
    await dialog.getByRole('button', { name: '开始生成', exact: true }).click()
    // 请求号存不下就不交：交了以后关掉软件，这一段接不回来、钱白花。这一条照「已停止」收起。
    const banner = page.getByRole('alert').filter({ hasText: unsaved })
    await banner.waitFor()
    await page.locator('.chat-message[data-role=assistant][data-status=canceled]').waitFor()
    assert.equal((await calls(page, 'video')).length, 0)
    assert.equal(await page.getByTestId('chat-video-pending').count(), 0)
    // 之后自动保存再失败，横条也还是这一句，不换回一般那句（那句没说这一单没交）。
    await page.getByTestId('chat-composer-input').fill('先存一下')
    // 自动保存停 250 毫秒就存（storage.ts 的 autosaveQuietMs），等它四倍。
    await page.waitForTimeout(1_000)
    assert.equal(await banner.count(), 1)
    // 还是存不下：照旧那一句，按钮能再点。
    await banner.getByTestId('chat-history-retry-save').click()
    await page.waitForFunction(() => !document.querySelector('[data-testid=chat-history-retry-save]')?.disabled)
    assert.equal(await banner.count(), 1)
    // 存下了：只存记录，不替客户再交一单。
    await page.evaluate(() => window.chatHarness.failHistoryWrites(false))
    await banner.getByTestId('chat-history-retry-save').click()
    await page.locator('.chat-banner[data-tone=neutral]').getByText('聊天记录已保存。本次只保存记录，未发起新请求。', { exact: true }).waitFor()
    assert.equal(await banner.count(), 0)
    assert.equal((await calls(page, 'video')).length, 0)
    const stored = await lastSavedMessage(page)
    assert.equal(stored.status, 'canceled')
    assert.deepEqual(stored.video, {})
    // 客户自己再点「重新生成」、再确认一次，才交。
    await page.locator('.chat-message[data-role=assistant][data-status=canceled]').getByRole('button', { name: '重新生成', exact: true }).click()
    const again = page.getByTestId('chat-confirm')
    await again.waitFor()
    await again.getByRole('button', { name: '重新生成', exact: true }).click()
    const request = await nextCall(page, 'video', 0)
    assert.equal(request.prompt, '一只橘猫在雨里慢慢走')
  } finally { await page.close() }
})

test('a video still being made when the app closed is picked back up by its request id instead of being paid for twice', async () => {
  const page = await open('video=1')
  try {
    await enterVideoMode(page)
    const request = await startVideo(page)
    await page.reload()
    await page.getByTestId('chat-composer-input').waitFor()
    assert.equal(await nextCall(page, 'video-resume', 0), request.requestId)
    await page.getByTestId('chat-video-pending').waitFor()
    assert.equal((await calls(page, 'video')).length, 0, 'reopening only asks, it never submits again')
    await page.evaluate((id) => window.chatHarness.finishVideoResume(id, 'clip'), request.requestId)
    await page.locator('[data-testid=chat-video][data-state=done]').waitFor()
    await waitSaved(page, (workspace) => workspace.conversations[0].messages.at(-1)?.status === 'complete')
    const resumedSaved = await lastSavedMessage(page)
    assert.equal(resumedSaved.video.requestId, undefined)
    assert.ok(resumedSaved.video.clip)

    // 主进程说没有这一单：照没生成出来说，重新生成是新的一单（还是先问价）。
    const second = await startVideo(page, '再来一段')
    await page.reload()
    await page.getByTestId('chat-composer-input').waitFor()
    assert.equal(await nextCall(page, 'video-resume', 0), second.requestId)
    await page.evaluate((id) => window.chatHarness.finishVideoResume(id, 'missing'), second.requestId)
    const failed = page.locator('.chat-message[data-role=assistant][data-status=error]')
    await failed.waitFor()
    assert.equal(await failed.locator('.chat-message-error').textContent(), '此片段生成失败，请稍后重新生成')
    await failed.getByRole('button', { name: '重新生成', exact: true }).click()
    const dialog = page.getByTestId('chat-confirm')
    await dialog.getByText(videoApiLine, { exact: true }).waitFor()
    assert.deepEqual(await dialog.locator('p').allTextContents(), [
      '重新生成会发起新的付费请求，并替换此条及之后的回复。',
      videoApiLine,
      '生成一段需要几分钟。中途停止后，服务端仍可能继续生成并计费。',
    ])
    await dialog.getByRole('button', { name: '重新生成', exact: true }).click()
    const again = await nextCall(page, 'video', 0)
    assert.notEqual(again.requestId, second.requestId)
    assert.equal(again.prompt, '再来一段')
    assert.equal((await calls(page, 'video-resume')).length, 1)
  } finally { await page.close() }
})

test('regenerating a video whose submission got no answer reuses its request id and warns about paying twice', async () => {
  const page = await open('video=1')
  try {
    await enterVideoMode(page)
    const request = await startVideo(page)
    await page.evaluate(({ id, message }) => window.chatHarness.failVideo(id, message), { id: request.requestId, message: videoUnconfirmedText })
    const failed = page.locator('.chat-message[data-role=assistant][data-status=error]')
    await failed.waitFor()
    assert.equal(await failed.locator('.chat-message-error').textContent(), videoUnconfirmedText)
    await waitSaved(page, (workspace) => workspace.conversations[0].messages.at(-1)?.status === 'error')
    assert.deepEqual((await lastSavedMessage(page)).video, { requestId: request.requestId, unconfirmed: true })
    // 结果不明的那一单重开以后不当它还在出：不去接、也不自己重交，等客户点重新生成。
    await page.reload()
    await page.getByTestId('chat-composer-input').waitFor()
    await failed.waitFor()
    assert.equal((await calls(page, 'video')).length + (await calls(page, 'video-resume')).length, 0)

    await failed.getByRole('button', { name: '重新生成', exact: true }).click()
    const dialog = page.getByTestId('chat-confirm')
    await dialog.waitFor()
    assert.equal(await page.getByTestId('chat-confirm-unconfirmed').textContent(), '这一段上次提交时未收到星芒的响应：费用可能已扣除，但片段无法取回。重新生成将再次计费，可能产生重复扣费。')
    const confirm = dialog.getByRole('button', { name: '重新生成', exact: true })
    assert.equal(await confirm.isDisabled(), true)
    await dialog.getByRole('checkbox').check()
    await confirm.click()
    // 沿用原来的请求号重新交：服务端其实收下过的话，凭它不会再出一份。
    const again = await nextCall(page, 'video', 0)
    assert.equal(again.requestId, request.requestId)
    assert.deepEqual((await lastSavedMessage(page)).video, { requestId: request.requestId, unconfirmed: true })
    await page.evaluate((id) => window.chatHarness.completeVideo(id), request.requestId)
    await page.locator('[data-testid=chat-video][data-state=done]').waitFor()

    // 上一单没等到结果就失败了（请求号还在）：重新生成先拿它问主进程，接得回来就不用再付一次。
    const slow = await startVideo(page, '第二段')
    await page.evaluate((id) => window.chatHarness.failVideo(id, '暂时查不到进度，请稍后再看'), slow.requestId)
    await failed.waitFor()
    assert.equal(await failed.locator('.chat-message-error').textContent(), '暂时查不到进度，请稍后再看')
    await failed.getByRole('button', { name: '重新生成', exact: true }).click()
    await dialog.waitFor()
    assert.equal(await page.getByTestId('chat-confirm-unconfirmed').count(), 0)
    // 会先接回那一单，确认框不说「会发起新的付费请求」，说清查到了不再扣费。
    assert.equal(await dialog.locator('p').first().textContent(), '将先查询上次已提交的任务，查到即取回、不再扣费；查不到才会发起新的付费请求。此条及之后的回复将被替换。')
    await dialog.getByRole('button', { name: '重新生成', exact: true }).click()
    assert.equal(await nextCall(page, 'video-resume', 0), slow.requestId)
    assert.equal((await calls(page, 'video')).length, 2, 'asks for the old job first')
    await page.evaluate((id) => window.chatHarness.finishVideoResume(id, 'clip'), slow.requestId)
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=chat-video][data-state=done]').length === 2)
    assert.equal((await calls(page, 'video')).length, 2, 'the clip came back, so nothing was submitted again')
  } finally { await page.close() }
})

test('editing a sent video prompt asks the same priced question before paying again, and cancelling goes back to the edit', async () => {
  const page = await open('video=1')
  try {
    await enterVideoMode(page)
    const ask = await askVideo(page, '一只橘猫在雨里慢慢走')
    const waitNote = await ask.locator('p').last().textContent()
    await ask.getByRole('button', { name: '取消', exact: true }).click()
    await ask.waitFor({ state: 'detached' })
    const first = await startVideo(page, '一只橘猫在雨里慢慢走')
    await page.evaluate((id) => window.chatHarness.completeVideo(id), first.requestId)
    const clip = page.locator('[data-testid=chat-video][data-state=done]')
    await clip.waitFor()
    const from = (await calls(page, 'video')).length
    await page.getByRole('button', { name: '编辑后重新发送', exact: true }).click()
    const edit = page.getByTestId('chat-edit-input')
    await edit.fill('猫'.repeat(1501))
    assert.equal(await page.getByTestId('chat-edit-send').isDisabled(), true)
    assert.equal(await page.getByTestId('chat-edit-dialog').getByRole('alert').textContent(), '视频描述最多 1500 字，当前 1501 字，请删减后再发送。')
    assert.equal(await edit.inputValue(), '猫'.repeat(1501))
    assert.equal(await page.getByTestId('chat-confirm').count(), 0)
    await edit.fill('猫'.repeat(1500))
    assert.equal(await page.getByTestId('chat-edit-send').isDisabled(), false)
    await page.getByTestId('chat-edit-input').fill('一只橘猫在雪里慢慢走')
    await page.getByTestId('chat-edit-send').click()
    // 改了旧消息再发也是新的一段、单独计费：跟新发一样先问价，编辑框收起，什么都还没交。
    const dialog = page.getByTestId('chat-confirm')
    await dialog.waitFor()
    assert.equal(await page.getByTestId('chat-edit-dialog').count(), 0)
    assert.equal(await dialog.getByRole('heading').textContent(), '生成 1 段视频？')
    // 第三行是新发时也有的那句等待说明，跟新发的确认框比，不在这里钉字。
    await dialog.getByText(videoApiLine, { exact: true }).waitFor()
    const lines = await dialog.locator('p').allTextContents()
    assert.deepEqual(lines.slice(0, 2), [
      '确认后将替换这条消息及之后的回复。',
      videoApiLine,
    ])
    assert.equal(lines.length, 3)
    assert.equal(lines[2], waitNote)
    assert.equal((await calls(page, 'video')).length, from)
    // 取消回到编辑框，改过的字还在，原来那一段也还在。
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await page.getByTestId('chat-edit-dialog').waitFor()
    assert.equal(await page.getByTestId('chat-edit-input').inputValue(), '一只橘猫在雪里慢慢走')
    assert.equal((await calls(page, 'video')).length, from)
    assert.equal(await clip.count(), 1)
    // 点了「开始生成」才交，交的是改过的字，替换原来那一条和它的回复。
    await page.getByTestId('chat-edit-send').click()
    await dialog.waitFor()
    await dialog.getByRole('button', { name: '开始生成', exact: true }).click()
    const request = await nextCall(page, 'video', from)
    assert.equal(request.prompt, '一只橘猫在雪里慢慢走')
    assert.notEqual(request.requestId, first.requestId)
    assert.equal((await calls(page, 'video')).length, from + 1)
    assert.equal(await page.getByTestId('chat-edit-dialog').count(), 0)
    assert.equal(await page.locator('.chat-message[data-role=user]').count(), 1)
    assert.equal(await clip.count(), 0)
  } finally { await page.close() }
})

for (const [query, source, planReads] of [
  ['billing=subscription', '预计扣费来源：订阅 · 模拟套餐 A。', 1],
  ['billing=subscription&long-title=1', `预计扣费来源：订阅 · ${'MockPlan'.repeat(16)}。`, 1],
  ['billing=incomplete', videoUnknownSource, 1],
  ['stale-price=1', videoApiSource, 0],
  ['billing=subscription&stale-price=1', videoUnknownSource, 1],
  ['billing=failed', videoUnknownSource, 0],
  ['noBalance=1', '预计扣费来源：API。', 0],
]) {
  test(`a video confirmation shows its quote and the applicable funding source for ${query}`, async () => {
    const page = await open(`video=1&${query}`)
    try {
      await enterVideoMode(page)
      const dialog = await askVideo(page, '一只橘猫在雨里慢慢走')
      // 首帧也会写「不确定」，即使预期读取失败，也要等到这一次确实发起了查询。
      await nextCall(page, 'subscription-self', 0)
      if (planReads) {
        // 收到订阅后才会读套餐名。让这次响应先画出来，避免把等待时的「不确定」当作结果。
        await nextCall(page, 'subscription-plans', 0)
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      }
      await dialog.getByText(videoQuote + source, { exact: true }).waitFor()
      const body = dialog.locator('.xm-dialog-body')
      assert.equal(await body.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true)
      if (source !== videoApiSource) assert.doesNotMatch(await dialog.textContent(), /当前余额/)
      assert.equal((await calls(page, 'subscription-plans')).length, planReads)
      assert.equal((await calls(page, 'video')).length, 0)
      await dialog.getByRole('button', { name: '开始生成', exact: true }).click()
      assert.equal((await nextCall(page, 'video', 0)).prompt, '一只橘猫在雨里慢慢走')
    } finally { await page.close() }
  })
}

test('a video model without a price says the cost cannot be estimated instead of leaving the line short', async () => {
  const page = await open('video=1')
  try {
    await enterVideoMode(page)
    await pickModel(page, 'minimax-h3-base')
    const seconds = (await page.getByTestId('chat-video-seconds').textContent()).replace(' 秒', '')
    const dialog = await askVideo(page, '一只橘猫在雨里慢慢走')
    const line = `用「minimax-h3-base」生成 1 段、${seconds} 秒，单独计费，暂时无法估算费用。${videoApiSource}`
    await dialog.getByText(line, { exact: true }).waitFor()
    assert.equal(await dialog.locator('p').first().textContent(), line)
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal((await calls(page, 'video')).length, 0)
  } finally { await page.close() }
})

test('用此图生成视频 on a generated image switches to the video mode with that image as the start frame', async () => {
  const page = await open('video=1')
  try {
    await ready(page)
    await allPrepared(page)
    await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成' }).click()
    const image = await send(page, '一只橘猫坐在窗台上')
    await page.evaluate((id) => window.chatHarness.completeImage(id), image.requestId)
    await page.getByRole('button', { name: '查看生成图片' }).waitFor()
    const animate = page.getByTestId('chat-asset-animate')
    assert.equal((await animate.textContent()).trim(), '用此图生成视频')
    assert.equal(await animate.getAttribute('title'), '以此图为开头生成视频，将切换至「视频生成」')
    await animate.click()
    await page.waitForFunction(() => document.querySelector('[data-testid=chat-model]')?.dataset.model === 'grok-imagine-video-1.5')
    assert.equal(await page.getByTestId('chat-draft-images').locator('.chat-draft-image').count(), 1)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), '一只橘猫坐在窗台上')
    const request = await startVideo(page, '它慢慢回头看镜头')
    assert.deepEqual(request.imageAssetIds, ['a'.repeat(43)])
    assert.equal(request.prompt, '它慢慢回头看镜头')
  } finally { await page.close() }
})

test('the video mode is greyed out with the reason when the account cannot use it, and absent where nothing offers it', async () => {
  for (const [access, reason] of [['unsupported', '当前账号不支持生成视频'], ['suspended', '生成视频暂时停用']]) {
    const page = await open(`video=1&videoAccess=${access}`)
    try {
      await ready(page)
      const option = page.getByTestId('chat-mode').getByRole('button', { name: '视频生成' })
      assert.equal(await option.isDisabled(), true)
      assert.equal(await option.getAttribute('title'), reason)
      assert.equal(await page.getByTestId('chat-empty').getByText('做视频').count(), 0)
      // 起始页的入口不放一个点不了的：视频那一个整个不出。
      assert.deepEqual(await page.getByTestId('chat-start-modes').getByRole('button').evaluateAll((buttons) => buttons.map((button) => button.dataset.testid)), ['chat-start-mode-image', 'chat-start-mode-text'])
    } finally { await page.close() }
  }
  const plain = await open()
  try {
    await ready(plain)
    assert.deepEqual(await plain.getByTestId('chat-mode').getByRole('button').allTextContents(), ['智能对话', '图片生成'])
    assert.equal(await plain.getByTestId('chat-start-mode-video').count(), 0)
  } finally { await plain.close() }
})

// 全面方案第 30 件（yoyo 11-28 回「功能名入口」）：起始页标题下面三个入口，跟输入框下的切换是同一个值。
test('the three entries under the start page title switch the mode below the box and put the cursor in it', async () => {
  const page = await open('video=1')
  try {
    await ready(page)
    await allPrepared(page)
    const entries = page.getByTestId('chat-start-modes')
    assert.deepEqual(await entries.getByRole('button').allTextContents(), ['图片生成描述生成 · 参考图编辑', '视频生成描述生成 · 图片转视频', '智能对话问答 · 写作 · 翻译 · 编程'])
    const pressed = () => entries.getByRole('button').evaluateAll((buttons) => buttons.filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.dataset.testid))
    assert.deepEqual(await pressed(), ['chat-start-mode-text'])
    await page.getByTestId('chat-start-mode-image').click()
    assert.equal(await page.getByTestId('chat-mode').getByRole('button', { name: '图片生成', exact: true }).getAttribute('aria-pressed'), 'true')
    assert.deepEqual(await pressed(), ['chat-start-mode-image'])
    // 光标是下一帧才放进去的（同点示例）。
    await page.waitForFunction(() => document.activeElement?.id === 'chatIn')
    assert.equal(await page.getByTestId('chat-composer-input').getAttribute('placeholder'), '描述您想要的画面，例如：星空下的山野，一轮金色落日')
    await page.waitForFunction(() => document.querySelector('[data-testid=chat-model]')?.dataset.model === 'gpt-image-2')
    await page.getByTestId('chat-start-mode-video').click()
    await page.waitForFunction(() => document.querySelector('[data-testid=chat-model]')?.dataset.model === 'grok-imagine-video-1.5')
    assert.deepEqual(await pressed(), ['chat-start-mode-video'])
    // 已经是这一档再点一下：不动选好的模型，只把光标放回框里。
    await page.getByTestId('chat-model').focus()
    await page.getByTestId('chat-start-mode-video').click()
    await page.waitForFunction(() => document.activeElement?.id === 'chatIn')
    assert.equal(await page.getByTestId('chat-model').getAttribute('data-model'), 'grok-imagine-video-1.5')
    // 换了输入框下的切换，入口跟着按下。
    await page.getByTestId('chat-mode').getByRole('button', { name: '智能对话', exact: true }).click()
    assert.deepEqual(await pressed(), ['chat-start-mode-text'])
    // 发了第一句以后不再显示。
    await send(page, '你好')
    await page.getByTestId('chat-start-modes').waitFor({ state: 'detached' })
  } finally { await page.close() }
})

test('no more than three videos are made at once', async () => {
  const page = await open('video=1')
  try {
    await enterVideoMode(page)
    for (const prompt of ['第一段', '第二段', '第三段']) {
      await startVideo(page, prompt)
      await page.getByTestId('chat-conversation-new').click()
      await page.getByTestId('chat-empty').waitFor()
    }
    const dialog = await askVideo(page, '第四段')
    await dialog.getByRole('button', { name: '开始生成', exact: true }).click()
    await page.locator('.chat-banner').getByText('已有 3 段视频正在生成，请等待其中一段完成后再发送', { exact: true }).waitFor()
    assert.equal((await calls(page, 'video')).length, 3)
    assert.equal(await page.getByTestId('chat-composer-input').inputValue(), '第四段')
  } finally { await page.close() }
})
