import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'

const evidence = process.env.PRODUCT_EVIDENCE
const sceneTitles = ['白底主图', '细节特写', '使用场景']

// A small, deterministic drawing served only over the fixture's loopback origin. Real image
// decoding and layout run in Chromium, including an intentionally wrong first proof.
function productDrawing(key) {
  const scene = key === 's'
  const detail = key === 'd' || key === 'e'
  const original = key === 'o'
  const height = detail ? 1500 : 1200
  const ridges = Array.from({ length: 47 }, (_, i) => '<path d="M' + (456 + i * 6.2) + ' 272v88"/>').join('')
  const leaves = Array.from({ length: 9 }, (_, i) => '<ellipse cx="0" cy="-126" rx="29" ry="126" transform="translate(' + (i * 26) + ' ' + (-i * 48) + ') rotate(' + (i % 2 ? 72 : -36) + ')" />').join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}" viewBox="${detail ? '354 443 492 615' : '0 0 1200 1200'}">
    <defs>
      <linearGradient id="bg" x2="0.94" y2="0.77"><stop stop-color="${scene ? '#d7c4a8' : '#e1dfd9'}"/><stop offset=".54" stop-color="${scene ? '#f9f0dc' : '#f8f7f4'}"/><stop offset="1" stop-color="${scene ? '#c9ae92' : '#d2cfc8'}"/></linearGradient>
      <linearGradient id="ceramic"><stop stop-color="#aaa69b"/><stop offset=".05" stop-color="#d8d4c9"/><stop offset=".22" stop-color="#fffdf5"/><stop offset=".46" stop-color="#f3efe4"/><stop offset=".79" stop-color="#ddd8cb"/><stop offset=".96" stop-color="#bbb7aa"/><stop offset="1" stop-color="#d3cfc4"/></linearGradient>
      <linearGradient id="metal"><stop stop-color="#7b603c"/><stop offset=".07" stop-color="#ae8854"/><stop offset=".29" stop-color="#f5dbaf"/><stop offset=".6" stop-color="#c19c66"/><stop offset=".9" stop-color="#846333"/><stop offset="1" stop-color="#ba9868"/></linearGradient>
      <linearGradient id="base" x2=".98" y2=".23"><stop stop-color="#f8ebd3"/><stop offset="1" stop-color="#a1896c"/></linearGradient>
      <filter id="blur" x="-100%" y="-200%" width="300%" height="500%"><feGaussianBlur stdDeviation="21"/></filter>
    </defs>
    <rect width="1200" height="1200" fill="${key === 'm' ? 'white' : 'url(#bg)'}"/>
    ${scene ? `<path d="M-200 540L810 0h310L-80 760M-90 794L1300 70V330L0 1030" fill="#fffbea" opacity=".72" filter="url(#blur)"/>
      <g transform="translate(1010 770)" fill="#75784c" opacity=".76"><path d="M-33 96Q115-95 250-470" stroke="#696b43" stroke-width="6" fill="none"/>${leaves}</g>
      <path d="M0 790h1200v410H0z" fill="url(#base)"/>
      <path d="M139 958h912v155c0 134-912 134-912 0z" fill="url(#base)"/>
      <ellipse cx="595" cy="958" rx="456" ry="112" fill="#f3e6d0"/>
      <path d="M-30 965L426 1200H242L-30 1098" fill="#766345" opacity=".24" filter="url(#blur)"/>` : ''}
    <g transform="${scene ? 'translate(62 37) scale(.90)' : 'translate(0 -10)'}">
      <ellipse cx="665" cy="1026" rx="246" ry="36" fill="#4a3e31" opacity=".23" filter="url(#blur)"/>
      <ellipse cx="600" cy="1024" rx="174" ry="21" fill="#3b3121" opacity=".25" filter="url(#blur)"/>
      <rect x="465" y="290" width="270" height="146" rx="32" fill="url(#ceramic)"/>
      <path d="M465 349Q467 370 441 391Q407 417 406 476V961Q406 1024 463 1031Q600 1042 737 1031Q794 1024 794 961V476Q793 417 759 391Q733 370 735 349Z" fill="url(#ceramic)"/>
      <path d="M421 997Q600 1025 779 997" fill="none" stroke="#aa9e89" stroke-width="3" opacity=".38"/>
      <rect x="452" y="193" width="296" height="166" rx="24" fill="url(#metal)"/>
      <ellipse cx="600" cy="205" rx="145" ry="18" fill="#e4c294"/>
      <g stroke="#6b4d2e" opacity=".2" stroke-width="2" transform="translate(0 -38)">${ridges}</g>
      <path d="M454 338Q600 356 746 338" fill="none" stroke="#5b472d" stroke-width="6"/>
      <g stroke="#706547" stroke-width="4" fill="none"><path d="M553 706l36-46 18 23 18-21 28 44zM571 706l19-23 21 23"/><circle cx="616" cy="643" r="9"/></g>
      <g text-anchor="middle" fill="#62593f"><text x="604" y="760" font-family="serif" font-size="35" letter-spacing="9">${key === 'd' ? 'MOR' : 'MORI'}</text><text x="602" y="790" font-family="sans-serif" font-size="12" letter-spacing="5">STUDIO</text></g>
    </g>
  </svg>`
}

// The file store outlives the renderer. No project is kept in browser storage.
// Only argument shapes, counts and boolean assertions go to the evidence file.
async function attachHost(page) {
  const projects = new Map()
  const log = []
  const missing = new Set()
  await page.exposeFunction('productFiles', (key, value) => {
    if (value !== undefined) projects.set(key, value)
    return projects.get(key) ?? null
  })
  await page.exposeFunction('productStep', entry => { log.push(entry) })
  await page.exposeFunction('currentFiles', ids => ids.filter(id => !missing.has(id[0])))
  await page.route('**/product-art/*', async route => {
    const id = new URL(route.request().url()).pathname.split('/').pop()
    const missingFile = missing.has(id[0])
    await route.fulfill({ status: missingFile ? 404 : 200, contentType: 'image/svg+xml',
      headers: { 'Cache-Control': 'no-store' }, body: missingFile ? '' : productDrawing(id[0]) })
  })
  await page.evaluate(installMock)
  return { projects, log, missing }
}
function installMock() {
  const host = window.xingmang
  const img = HTMLImageElement.prototype
  const native = Object.getOwnPropertyDescriptor(img, 'src')
  const pathFor = value => /^xingmang-asset:\/\/image\/[A-Za-z0-9_-]{43}$/.test(value) ? '/product-art/' + value.split('/').pop() : value
  Object.defineProperty(img, 'src', { ...native, set(value) { native.set.call(this, pathFor(value)) } })
  const set = img.setAttribute
  img.setAttribute = function (key, value) { return set.call(this, key, key === 'src' ? pathFor(value) : value) }
  const state = window.product = { calls: [], saved: [], retries: [], mode: '', revision: 1, picked: 'o', cancelSave: false, stopped: 0 }
  const asset = key => ({ assetId: key.repeat(43), localUrl: 'xingmang-asset://image/' + key.repeat(43), mimeType: 'image/png', fileName: 'sample.png' })
  const session = async () => {
    const current = await host.getAccountSession()
    if (!current.authenticated) throw new Error('账号已退出')
    return { scope: (current.siteId === 'solov-api' ? 'api-account:' : 'xm-account:') + current.account.userId, revision: state.revision }
  }
  const guard = async supplied => {
    const bound = await session()
    if (!supplied || supplied.scope !== bound.scope || supplied.revision !== bound.revision) throw new Error('账号已切换')
  }
  host.onAccountSessionChanged(() => { state.revision++ })
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { state.copied = text } } })
  host.readAiChatHistory = async (key, check) => {
    if (!key.startsWith('product:')) return { index: null, conversations: [] }
    const productSession = await session()
    if (key !== 'product:v1:' + productSession.scope) throw new Error('账号不符')
    const index = await window.productFiles(key)
    const snapshot = { index, conversations: [], productSession }
    if (!check) return snapshot
    await guard(check)
    const book = JSON.parse(index)
    const current = book?.items.find(row => row.id === book.current)
    const ids = current ? [current.reference, ...Object.values(current.shots).map(shot => shot.versions.at(-1)?.assetId)].filter(Boolean) : []
    return { ...snapshot, productImages: await window.currentFiles(ids), productOriginalOnly: state.originalOnly }
  }
  host.writeAiChatHistory = async input => {
    if (!input.scope.startsWith('product:')) return
    await guard(input.productSession)
    if (input.scope !== 'product:v1:' + input.productSession.scope || input.keys.length || input.put.length) throw new Error('项目归属错误')
    if (state.failWrite) throw new Error('存储空间不足')
    if (state.holdSave && input.index.includes('"phase":"submitted"')) await new Promise(resolve => { state.releaseSave = resolve })
    await window.productFiles(input.scope, input.index)
  }
  host.pickAiChatImages = async (limit, binding) => {
    await guard(binding)
    if (limit !== 1) throw new Error('仅允许一张原图')
    return state.picked ? [asset(state.picked)] : []
  }
  host.saveAiChatAsset = async (id, binding) => {
    await guard(binding)
    state.saved.push(id)
    return { saved: !state.cancelSave }
  }
  host.generateAiImage = async (input, binding) => {
    await guard(binding)
    state.calls.push(input)
    const role = input.prompt.includes('白底主图') ? 'main' : input.prompt.includes('细节特写') ? 'detail' : 'scene'
    const key = role === 'main' ? 'm' : role === 'scene' ? 's' : input.prompt.includes('退回的问题') ? 'e' : 'd'
    await window.productStep({ action: 'edit', role, keys: Object.keys(input).sort(), binding: Object.keys(binding).sort(),
      references: input.sourceAssetIds.length, count: state.calls.length, corrected: key === 'e' })
    if (state.mode === 'hold') await new Promise(resolve => { state.release = resolve })
    if (state.mode === 'error') throw new Error('生成请求未完成')
    if (state.mode === 'download') throw new Error('图片已生成但下载失败，本次可能已扣费，请勿立即重复提交；请先检查网络，稍后再重新生成')
    return [asset(key)]
  }
  host.cancelAiChat = async () => { state.stopped++; return { canceled: true, mayStillComplete: true } }
  host.retryAiImageDownload = async (id, binding) => {
    await guard(binding)
    state.retries.push(id)
    return [asset('m')]
  }
}

async function step(page, label, count) {
  assert.equal(await page.evaluate(() => window.product.calls.length), count, label)
  await page.evaluate(entry => window.productStep(entry), { action: label, generationCount: count })
}
async function viewProduct(page) {
  await page.getByTestId('nav-chat').click()
  await page.getByTestId('product-open').click()
  await expect(page.getByTestId('product-studio')).toBeVisible()
}
async function fillFirst(page) {
  const by = id => page.getByTestId('product-' + id)
  await by('name').fill('MORI 随行杯 · 350 mL')
  await by('facts').fill('象牙白陶瓷杯身，香槟金旋盖')
  await by('keep').fill('山形标志与 MORI 字样')
  await by('avoid').fill('吸管、挂绳和宣传字')
  await by('style').fill('暖灰自然光，MORI 随行杯')
  await by('import').click()
  await by('next').click()
  await expect(by('generate')).toBeEnabled()
}
async function capture(page, name) {
  if (!evidence) return
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: path.join(evidence, name + '.png'), animations: 'disabled' })
}
async function layout(page) {
  const sizes = await page.evaluate(() => [...document.querySelectorAll('.product-head,.product-canvas,.product-tabs,.product-controls,.product-strip,.product-compare-tools,.product-scroll,.product-inspector')].map(node => {
    const rect = node.getBoundingClientRect()
    return [node.className, node.scrollWidth - node.clientWidth, rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight]
  }))
  assert.ok(sizes.length >= 6)
  const project = await page.getByTestId('product-project').boundingBox()
  const next = await page.getByTestId('product-new').boundingBox()
  assert.ok(project.x + project.width <= next.x, 'the project picker must not cover New')
  assert.deepEqual(sizes.filter(([, overflow, visible]) => !visible || overflow > 1), [])
}
async function generate(page, role, after, expected = 'review') {
  const by = id => page.getByTestId('product-' + id)
  await by('generate').click()
  await expect(by('charge')).toContainText(sceneTitles[role])
  await expect(by('charge')).toContainText('计费')
  for (const term of ['原图', '位置', '时间', '设备', '文件名', '取消']) await expect(by('charge')).toContainText(term)
  await step(page, 'opened charge dialog', after - 1)
  await by('send').click()
  await page.waitForFunction(n => window.product.calls.length === n, after)
  await step(page, 'confirmed single edit', after)
  if (expected === 'review') {
    await expect(by('version')).toBeVisible()
    await expect(by('check-0')).toBeEnabled()
  } else if (expected === 'error') await expect(by('attempt')).toBeVisible()
}
async function approve(page) {
  const by = id => page.getByTestId('product-' + id)
  await expect(by('approve')).toBeDisabled()
  for (let i = 0; i < 3; i++) await by('check-' + i).click()
  await by('approve').click()
  await expect(by('reopen')).toBeVisible()
}
async function exercise(page, proof = false) {
  const by = id => page.getByTestId('product-' + id)
  const host = await attachHost(page)
  await page.getByTestId('nav-chat').click()
  await page.getByTestId('chat-composer-input').fill('保留独立对话草稿')
  if (proof) await capture(page, '01-entry')
  await by('open').click()
  await expect(by('studio')).toBeVisible()
  await expect(by('next')).toBeDisabled()
  await step(page, 'opened new product', 0)
  if (proof) await capture(page, '02-new')
  await fillFirst(page)
  await by('brief').fill('完整白底，盖子和杯底都要入镜。')
  await by('frame').click()
  await page.getByRole('menuitemradio', { name: '正面平视' }).click()
  await by('role-scene').click()
  await by('role-main').click()
  await step(page, 'filled facts, imported and switched shots', 0)
  await by('generate').click()
  await by('cancel').click()
  await step(page, 'cancelled approval', 0)
  await generate(page, 0, 1)
  const valid = await page.evaluate(() => {
    const input = window.product.calls[0]
    return ['MORI 随行杯', '象牙白', '山形标志', '挂绳', '暖灰', '盖子和杯底', '正面平视', '白底主图'].every(value => input.prompt.includes(value))
      && input.sourceAssetIds.length === 1 && input.sourceAssetIds[0] === 'o'.repeat(43)
      && input.group === '图片创作' && input.model === 'gpt-image-2' && !!input.requestId && !!input.size
  })
  assert.ok(valid, 'the selected reference, role, facts, constraints and brief reached the image edit IPC')
  await layout(page)
  if (proof) await capture(page, '03-main')
  await by('zoom').click()
  await expect(page.locator('.product-frame[data-zoomed="true"]')).toHaveCount(2)
  await page.locator('.product-frame').first().press('ArrowLeft')
  assert.equal(await page.locator('.product-frame img').evaluateAll(nodes => new Set(nodes.map(node => node.style.transformOrigin)).size), 1)
  await approve(page)
  await step(page, 'inspected and approved main', 1)
  await by('continue').click()
  await generate(page, 1, 2)
  await by('return').click()
  await expect(by('return-confirm')).toBeDisabled()
  await by('reason').fill('标志漏了末尾的 I，请对照原图完整保留')
  await by('return-confirm').click()
  await expect(by('rework')).toBeVisible()
  if (proof) await capture(page, '04-rejected')
  await by('rework').click()
  await step(page, 'returned detail with reason', 2)
  await generate(page, 1, 3)
  assert.ok(await page.evaluate(() => window.product.calls[2].prompt.includes('标志漏了末尾的 I')))
  await by('version').click()
  await page.getByRole('menuitemradio', { name: /V1.*已退回/ }).click()
  await expect(by('approve')).toHaveCount(0)
  await page.getByRole('button', { name: '回到当前版本' }).click()
  await approve(page)
  await step(page, 'reviewed previous proof and approved corrected detail', 3)
  await by('continue').click()
  await generate(page, 2, 4)
  assert.ok(await page.evaluate(() => {
    const inputs = window.product.calls
    return inputs.every(input => input.sourceAssetIds[0] === 'o'.repeat(43)) && new Set(inputs.map(i => i.requestId)).size === 4
      && inputs[3].prompt.includes('使用场景') && !inputs[3].prompt.includes('漏了末尾')
  }))
  await approve(page)
  await step(page, 'approved third image', 4)
  await expect(by('delivery')).toBeEnabled()
  await expect(by('delivery')).toContainText('3/3')
  await expect(page.locator('.product-frame img')).toHaveCount(2)
  await layout(page)
  if (proof) await capture(page, '05-scene-dark-1280')
  return host
}

// Redraw the very same saved project in independent fixture windows. JPEG and PNG are
// captured directly by Playwright, with no postprocessing or second copy of the UI.
async function inspectProofs(open, clean, source) {
  const current = 'product:v1:xm-account:17'
  await expect.poll(() => {
    const snapshot = JSON.parse(source.projects.get(current) || 'null')
    if (!snapshot) return false
    return Object.values(snapshot.items[0].shots).every(shot => shot.versions.at(-1)?.status === 'passed')
  }).toBe(true)
  const windows = [{ theme: 'light', scale: 1 }, { theme: 'dark', scale: 1 }]
  if (evidence) windows.push({ theme: 'dark', scale: 0.54 })
  for (const { theme, scale } of windows) {
    const page = await open('productDemo&chatImage&theme=' + theme, false, null, null, scale)
    page.setDefaultTimeout(6500)
    try {
      const fixture = await attachHost(page)
      fixture.projects.set(current, source.projects.get(current))
      await viewProduct(page)
      await expect(page.getByTestId('product-delivery')).toBeEnabled()
      await expect(page.getByTestId('product-version')).toContainText('已通过')
      await page.waitForFunction(() => {
        const images = [...document.querySelectorAll('.product-frame img, .product-mini img')]
        return images.length === 5 && images.every(img => img.complete && img.naturalWidth)
      })
      await page.evaluate(() => document.fonts.ready)
      if (scale !== 1) {
        let bytes = 0
        for (const quality of [52, 46, 40, 34, 29, 22, 16]) {
          const jpeg = await page.screenshot({ type: 'jpeg', quality, animations: 'disabled', path: path.join(evidence, 'preview.jpg') })
          bytes = jpeg.byteLength
          if (bytes < 13470) {
            console.log('product preview CSS 1280x820, scale', scale, 'quality', quality, 'bytes', bytes)
            break
          }
        }
        assert.ok(bytes < 13470)
      } else {
        for (const [width, height] of [[1280, 820], [960, 560]]) {
          await page.setViewportSize({ width, height })
          await layout(page)
          await capture(page, 'proof-' + theme + '-' + width)
          await step(page, theme + ' ' + width + ' restored reviewed assets', 0)
        }
        await page.getByTestId('product-tab-shoot').click()
        await layout(page)
        await page.getByTestId('product-tab-facts').click()
        await layout(page)
      }
      await clean(page)
    } catch (error) {
      await capture(page, 'failed-' + theme + '-proof')
      throw error
    } finally { await page.close() }
  }
}

async function showInvite(page, code) {
  await page.evaluate(value => {
    window.xingmang.takeExternalDeepLink = async () => ({ kind: 'invite', code: value })
    window.v2Test.emit('onExternalDeepLink')
  }, code)
  await expect(page.locator('.xm-toast[role="status"]').filter({ hasText: code })).toHaveCount(1)
}

// 通知浮在顶层时，按钮仍会通过可见性和布局检查。点击前还须核对命中对象，
// 否则 Playwright 可能等短提示自行消失后才按下，漏掉切页时的遮挡。
async function clearOfToasts(control) {
  await expect(control).toBeVisible()
  await expect(control).toBeInViewport({ ratio: 1 })
  const result = await control.evaluate(button => {
    const rect = button.getBoundingClientRect()
    const [front] = document.elementsFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    const stack = document.querySelector('.xm-toasts').getBoundingClientRect()
    return { hit: button.contains(front), below: rect.top >= stack.bottom }
  })
  assert.deepEqual(result, { hit: true, below: true })
}

export function registerProductChecks({ test, open, clean }) {
  test('a live toast leaves product actions clickable across creation views and releases its space', async () => {
    const page = await open('productDemo&chatImage&theme=light&inviteLink=XM-PROD', false, null, null, 1.1)
    try {
      await page.setViewportSize({ width: 1070, height: 627 })
      await attachHost(page)
      const toast = page.locator('.xm-toast').filter({ hasText: 'XM-PROD' })
      const by = id => page.getByTestId('product-' + id)
      await expect(toast).toBeVisible()
      await viewProduct(page)
      for (const id of ['new', 'reuse', 'delete', 'back']) await clearOfToasts(by(id))
      await by('new').click()
      await expect(by('project')).toHaveText('未命名商品 2')
      await by('reuse').click()
      await expect(by('reuse-create')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(by('reuse-create')).toHaveCount(0)
      await clearOfToasts(by('delete'))
      await by('delete').click()
      await expect(by('delete-confirm')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(by('delete-confirm')).toHaveCount(0)
      await by('back').click()
      await clearOfToasts(by('open'))
      await by('open').click()
      await clearOfToasts(by('reuse'))
      await toast.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(toast).toHaveCount(0)
      await expect.poll(async () => (await page.locator('.product-head').boundingBox()).y)
        .toBe((await page.getByTestId('page-viewport').boundingBox()).y)
      await clean(page)
    } finally { await page.close() }
  })

  test('a stack of actionable toasts clears home, creation and product controls in a short window', async () => {
    const page = await open('productDemo&chatImage&theme=dark')
    try {
      await page.setViewportSize({ width: 960, height: 560 })
      await attachHost(page)
      await page.getByTestId('home-hero').waitFor()
      const rows = page.locator('.xm-toast[role="status"]')
      for (const code of ['XM-FIRST', 'XM-' + 'LONG'.repeat(24), 'XM-LAST']) {
        await showInvite(page, code)
      }
      await expect(rows).toHaveCount(3)
      await clearOfToasts(page.getByTestId('home-recent-card').getByRole('button', { name: '全部记录', exact: true }))
      await page.getByTestId('nav-chat').click()
      await clearOfToasts(page.getByTestId('chat-send'))
      await clearOfToasts(page.getByTestId('product-open'))
      await page.getByTestId('product-open').click()
      await clearOfToasts(page.getByTestId('product-reuse'))
      await fillFirst(page)
      const generate = page.getByTestId('product-generate')
      await clearOfToasts(generate)
      await generate.click()
      await expect(page.getByTestId('product-charge')).toBeVisible()
      await page.getByTestId('product-cancel').click()
      await expect(page.getByTestId('product-charge')).toHaveCount(0)
      await rows.last().getByRole('button', { name: '复制邀请码' }).click()
      await expect.poll(() => page.evaluate(() => window.product.copied)).toBe('XM-LAST')
      assert.equal(await page.evaluate(() => window.product.calls.length), 0)
      await clean(page)
    } finally { await page.close() }
  })

  test('a toast arriving over a product dialog clears its title and leaves the dialog in charge of focus', async () => {
    const page = await open('productDemo&chatImage&theme=dark')
    try {
      await page.setViewportSize({ width: 960, height: 560 })
      await attachHost(page)
      await viewProduct(page)
      await page.getByTestId('product-reuse').click()
      const dialog = page.locator('dialog[open]')
      const create = page.getByTestId('product-reuse-create')
      await expect(create).toBeVisible()
      const code = 'XM-' + 'LONG'.repeat(24)
      await showInvite(page, code)
      await clearOfToasts(dialog.getByRole('heading'))
      await clearOfToasts(create)
      assert.equal(await dialog.evaluate(el => el.contains(document.activeElement)), true)
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect(page.getByTestId('product-reuse')).toBeFocused()
      await clearOfToasts(page.getByTestId('product-reuse'))
      await page.getByRole('button', { name: '复制邀请码' }).click()
      await expect.poll(() => page.evaluate(() => window.product.copied)).toBe(code)
      await clean(page)
    } finally { await page.close() }
  })

  test('product studio blocks a lossy inline edit before approval and lets the customer change the source', async () => {
    const page = await open('productDemo&chatImage&library&theme=light')
    try {
      await attachHost(page)
      await page.evaluate(() => {
        window.product.originalOnly = true
        window.xingmang.prepareAiChatGroup = async group => ({ group, models: ['gemini-3.1-flash-image'], keyCreated: false })
      })
      await viewProduct(page)
      const by = id => page.getByTestId('product-' + id)
      await fillFirst(page)
      await by('refresh').click()
      await expect(by('model')).toContainText('gemini-3.1-flash-image')
      await by('generate').click()
      await expect(by('charge')).toContainText('2048')
      await expect(by('send')).toBeDisabled()
      await by('cancel').click()
      await by('import').click()
      await step(page, 'returned to replace the source without sending', 0)
    } finally { await clean(page) }
  })

  test('product studio delivers three reviewed edits, returns one, preserves raw saves and reuses safe preferences', async () => {
    const page = await open('productDemo&chatImage&library&theme=dark')
    page.setDefaultTimeout(5500)
    const by = id => page.getByTestId('product-' + id)
    try {
      const host = await exercise(page, true)
      await inspectProofs(open, clean, host)
      await by('delivery').click()
      const dialog = by('delivery-dialog')
      await expect(dialog).toContainText('1200 × 1500 · 4:5')
      await expect(dialog).toContainText('比例不一致')
      await expect(dialog).toContainText('AI 生成标记')
      await by('copy').click()
      await expect(by('export-status')).toContainText('已复制')
      assert.ok(await page.evaluate(() => window.product.copied.includes('细节特写 · V2') && window.product.copied.includes('使用场景')))
      await page.evaluate(() => { window.product.cancelSave = true })
      await by('save-main').click()
      await expect(by('export-status')).toContainText('已取消另存')
      await page.evaluate(() => { window.product.cancelSave = false })
      for (const key of ['main', 'detail', 'scene']) {
        await by('save-' + key).click()
        await expect(by('export-status')).toContainText('已另存所选图片')
      }
      await capture(page, '06-delivery')
      await by('delivery-close').click()
      await page.evaluate(() => { window.product.cancelSave = true })
      await by('save-original').click()
      await expect(by('notice')).toContainText('已取消另存')
      assert.ok(await page.evaluate(() => window.product.saved.map(key => key[0]).join('') === 'mmeso'))
      await step(page, 'copied checklist, saved originals and cancelled save', 4)
      await by('back').click()
      await expect(page.getByTestId('chat-composer-input')).toHaveValue('保留独立对话草稿')
      await by('open').click()
      await expect(by('delivery')).toBeEnabled()
      await page.getByTestId('nav-home').click()
      await page.getByTestId('nav-chat').click()
      await expect(by('delivery')).toBeEnabled()
      await step(page, 'reopened and changed page', 4)
      await by('reuse').click()
      await expect(by('style-preview')).toHaveValue(/MORI/)
      await by('style-clear').click()
      await expect(by('style-preview')).toHaveValue('')
      await expect(by('carry').getByRole('switch')).toBeDisabled()
      await by('style-preview').fill('暖灰自然光，MORI 随行杯')
      await expect(by('carry').getByRole('switch')).toHaveAttribute('aria-checked', 'false')
      await by('carry').getByRole('switch').click()
      await by('style-preview').fill('柔和自然光')
      await expect(by('carry').getByRole('switch')).toHaveAttribute('aria-checked', 'false')
      await by('carry').getByRole('switch').click()
      await capture(page, '07-reuse')
      await by('reuse-create').click()
      for (const name of ['name', 'facts', 'keep', 'avoid']) await expect(by(name)).toHaveValue('')
      await expect(by('style')).toHaveValue('柔和自然光')
      await expect(by('delivery')).toBeDisabled()
      await expect(by('studio').locator('img')).toHaveCount(0)
      await by('tab-shoot').click()
      await expect(by('frame')).toContainText('正面平视')
      assert.equal((await by('brief').inputValue()).includes('杯底'), false)
      await step(page, 'reused framing and reviewed style only', 4)
      await by('delete').click()
      await by('delete-confirm').click()
      await expect(by('delivery')).toBeEnabled()
      await by('tab-facts').click()
      await by('facts').fill('象牙白陶瓷，规格已复核')
      await expect(by('delivery')).toContainText('0/3')
      await by('tab-review').click()
      await expect(by('check-0')).toHaveAttribute('aria-checked', 'false')
      await expect(by('approve')).toBeDisabled()
      await capture(page, '08-recheck')
      await step(page, 'updated facts, invalidated reviews', 4)
      assert.ok(await page.evaluate(() => !Object.values(localStorage).some(text => text.includes('MORI') || text.includes('象牙白'))))
      await clean(page)
      if (evidence) await fs.writeFile(path.join(evidence, 'steps.json'), JSON.stringify(host.log, null, 2))
    } catch (error) {
      await capture(page, 'failed-flow')
      throw error
    } finally { await page.close() }
  })

  test('product recovery retries downloads without editing, handles missing files, reloads and isolates two accounts and realms', async () => {
    const page = await open('productDemo&chatImage&library')
    const by = id => page.getByTestId('product-' + id)
    page.setDefaultTimeout(6500)
    try {
      const host = await attachHost(page)
      await viewProduct(page)
      await by('library').click()
      await page.getByTestId('create-library-item-' + 'libimg-poster-'.padEnd(43, '0')).click()
      await page.getByTestId('create-library-picker-ok').click()
      await expect(by('save-original')).toBeEnabled()
      await by('name').fill('款式甲')
      await expect(by('tab-facts')).toHaveAttribute('aria-current', 'step')
      await by('next').click()
      await page.evaluate(() => { window.product.mode = 'download' })
      await generate(page, 0, 1, 'error')
      await by('redownload').click()
      await expect(by('check-0')).toBeVisible()
      assert.ok(await page.evaluate(() => {
        const state = window.product
        return state.retries.length === 1 && state.retries[0] === state.calls[0].requestId && state.calls[0].sourceAssetIds[0].startsWith('libimg-poster-')
      }))
      await approve(page)
      await step(page, 'redownloaded same request and approved it', 1)
      await by('tab-shoot').click()
      await page.evaluate(() => { window.product.mode = 'error' })
      await generate(page, 0, 2, 'error')
      await expect(by('delivery')).toContainText('1/3')
      await step(page, 'failed regeneration retained approval', 2)
      await page.reload()
      await page.waitForFunction(() => !!window.xingmang && !!window.v2Test)
      await page.evaluate(installMock)
      await viewProduct(page)
      await expect(by('delivery')).toContainText('1/3')
      await expect(by('version')).toContainText('已通过')
      await step(page, 'restored failure and approval after renderer reload', 0)
      const notify = () => page.evaluate(() => window.v2Test.emit('onAiAssetsChanged', { mediaType: 'image', reason: 'updated' }))
      host.missing.add('m')
      await notify()
      await expect(by('role-main')).toContainText('成图缺失')
      await expect(by('delivery')).toContainText('0/3')
      await capture(page, '12-missing-result')
      host.missing.clear()
      await notify()
      await expect(by('delivery')).toContainText('1/3')
      host.missing.add('l')
      await notify()
      await expect(by('role-main')).toContainText('原图缺失')
      await expect(by('save-original')).toBeDisabled()
      await capture(page, '13-missing-original')
      await by('import').click()
      await expect(by('role-main')).toContainText('需重新生成')
      await expect(by('approve')).toHaveCount(0)
      await step(page, 'changed reference after missing files', 0)
      await by('tab-shoot').click()
      await page.evaluate(() => { window.product.mode = 'hold' })
      await generate(page, 0, 1, 'held')
      const switchSession = async (siteId, userId) => {
        await page.evaluate(({ siteId, userId }) => window.v2Test.emit('onAccountSessionChanged', { authenticated: true, siteId,
          realmId: siteId === 'solov-api' ? 'api-account' : 'xm-account',
          account: { userId, username: '新店铺', group: 'default', role: 1, quota: 100, usedQuota: 0 } }), { siteId, userId })
        await expect(by('studio')).toHaveCount(0)
        await viewProduct(page)
      }
      await switchSession('solov-api', 17)
      await expect(by('name')).toHaveValue('')
      await page.evaluate(() => window.product.release())
      await expect(by('studio').locator('img')).toHaveCount(0)
      await by('name').fill('款式乙')
      await switchSession('solov-api', 18)
      await expect(by('name')).toHaveValue('')
      await expect(by('delivery')).toContainText('0/3')
      await switchSession('solov', 17)
      await expect(by('attempt')).toContainText('上次请求结果未确认')
      await expect(by('delivery')).toContainText('0/3')
      await step(page, 'late completion did not cross realms, accounts or revisions', 1)
      await clean(page)
      if (evidence) await fs.writeFile(path.join(evidence, 'recovery.json'), JSON.stringify(host.log, null, 2))
    } catch (error) {
      await capture(page, 'failed-recovery')
      throw error
    } finally { await page.close() }
  })

  test('product checkout blocks offline or unsaved edits, cancels pending approval on leave and permits one explicit send', async () => {
    const page = await open('productDemo&chatImage')
    page.setDefaultTimeout(6300)
    const by = id => page.getByTestId('product-' + id)
    try {
      const host = await attachHost(page)
      await viewProduct(page)
      await fillFirst(page)
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
        window.dispatchEvent(new Event('offline'))
      })
      await expect(by('generate')).toBeDisabled()
      await step(page, 'blocked offline', 0)
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
        window.dispatchEvent(new Event('online'))
        window.product.failWrite = true
      })
      await by('brief').fill('按实拍图保留原标签')
      await expect(by('save-retry')).toBeVisible()
      await expect(by('generate')).toBeDisabled()
      await page.evaluate(() => { window.product.failWrite = false; window.product.holdSave = true })
      await by('save-retry').click()
      await by('generate').click()
      await by('send').click()
      await page.waitForFunction(() => !!window.product.releaseSave)
      await by('back').click()
      await expect(by('open')).toBeVisible()
      await page.evaluate(() => { window.product.releaseSave(); window.product.holdSave = false })
      await by('open').click()
      await expect(by('generate')).toBeEnabled()
      await step(page, 'left while saving the request number', 0)
      await page.evaluate(() => { window.product.mode = 'hold' })
      await by('generate').click()
      await by('send').evaluate(node => { node.click(); node.click() })
      await page.waitForFunction(() => !!window.product.release)
      await expect(by('role-detail')).toBeDisabled()
      await step(page, 'double confirmation produced one request', 1)
      await by('stop').click()
      await page.waitForFunction(() => window.product.stopped === 1)
      await page.evaluate(() => window.product.release())
      await by('role-detail').click()
      await expect(by('tab-review')).toBeDisabled()
      await by('role-main').click()
      await expect(by('tab-review')).toBeDisabled()
      await step(page, 'stopped, late completion ignored', 1)
      await clean(page)
      if (evidence) await fs.writeFile(path.join(evidence, 'safety.json'), JSON.stringify(host.log, null, 2))
    } catch (error) {
      await capture(page, 'failed-checkout')
      throw error
    } finally { await page.close() }
  })
}
