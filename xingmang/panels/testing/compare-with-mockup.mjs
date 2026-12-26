#!/usr/bin/env node
// 拿界面稿的源码和真实界面在同一个浏览器里各画一遍，比像素，也比每段字的位置、字号、粗细和颜色。
// 用法：
//   npm run panels:preview:build
//   node xingmang/panels/testing/compare-with-mockup.mjs --mockup <界面稿文件夹> [--out <放图的文件夹>] [画面名的一部分 ...]
import { chromium } from '@playwright/test'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PNG } from 'pngjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const dist = path.resolve(here, '../../../dist-panels-preview')
const viewport = { width: 1440, height: 900 }
/** 单个颜色通道差到多少才算不同；照片转成 WebP 以后每个点会差一点点，肉眼看不出来。 */
const channelTolerance = 24
const maximumDifference = 0.5
const maximumOffset = 1
const contentTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png', '.woff2': 'font/woff2' }

function readArguments(argv) {
  const options = { names: [], mockup: process.env.XINGMANG_MOCKUP_DIR, out: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--mockup') options.mockup = argv[index += 1]
    else if (argv[index] === '--out') options.out = argv[index += 1]
    else options.names.push(argv[index])
  }
  if (!options.mockup) throw new Error('缺少 --mockup <界面稿文件夹>')
  return options
}

function serveDist() {
  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname)
    const file = path.join(dist, pathname === '/' ? 'index.html' : pathname)
    if (!file.startsWith(dist) || !fs.existsSync(file)) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': contentTypes[path.extname(file)] ?? 'application/octet-stream' })
    fs.createReadStream(file).pipe(response)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

/** AI 做出来的网页：界面稿里是活的网页，真实界面只能放图片，字和像素都对不上。两边都藏起来，只比外面的边框、按钮和盖在上面的东西。 */
const madePages = '.gfn, .gfn *, .wpg, .wpg *, .group-chat-fan, .group-chat-fan *, .group-chat-picture'

function freeze(hidden) {
  const style = document.createElement('style')
  style.textContent = '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition:none!important;caret-color:transparent!important}canvas{visibility:hidden!important}' + `${hidden}{visibility:hidden!important}`
  document.head.append(style)
}

/** 每段直接露在外面的字：内容、位置、字号、粗细、颜色。 */
function readTexts(hidden) {
  // React 会把“¥”和数字拆成两段文字，合起来再比；页面截完图就扔，改了也没关系。
  document.body.normalize()
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  const rows = []
  while (walker.nextNode()) {
    const node = walker.currentNode
    const parent = node.parentElement
    // `.art` 是封面图里画的字，图对得上就行。
    if (!parent || parent.closest(`script,style,.art,${hidden}`)) continue
    // 界面稿给“…”单独包了一层，一句话成了三段；真实界面靠字体画引号，还是一段。两边都在引号处断开再比。
    let start = 0
    for (const piece of (node.textContent ?? '').split(/(“[^”]*”)/)) {
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + piece.length)
      start += piece.length
      const text = piece.replace(/\s+/g, ' ').trim()
      if (!text) continue
      const box = range.getBoundingClientRect()
      if (box.width < 1 || box.height < 1 || box.top >= innerHeight || box.left >= innerWidth || box.bottom <= 0) continue
      const style = getComputedStyle(parent)
      if (style.visibility === 'hidden') continue
      rows.push({ text, x: box.x, y: box.y + box.height / 2, width: box.width, size: style.fontSize, weight: style.fontWeight, color: style.color })
    }
  }
  return rows
}

function normalizeComparableText(text) {
  return text.replace(/^\d+ 秒后可重新发送$/, 'N 秒后可重新发送')
}

function compareTexts(expected, actual) {
  const left = [...actual]
  const problems = []
  for (const want of expected) {
    const expectedText = normalizeComparableText(want.text)
    const candidates = left.filter(({ text }) => normalizeComparableText(text) === expectedText)
    if (candidates.length === 0) {
      problems.push(`少了「${want.text}」`)
      continue
    }
    const distance = (row) => Math.abs(row.x - want.x) + Math.abs(row.y - want.y)
    const found = candidates.sort((first, second) => distance(first) - distance(second))[0]
    left.splice(left.indexOf(found), 1)
    const shiftX = found.x - want.x
    const shiftY = found.y - want.y
    const notes = []
    if (Math.abs(shiftX) > maximumOffset || Math.abs(shiftY) > maximumOffset) notes.push(`位置差 ${shiftX.toFixed(1)}, ${shiftY.toFixed(1)}`)
    if (found.size !== want.size) notes.push(`字号 ${want.size} 变成 ${found.size}`)
    if (found.weight !== want.weight) notes.push(`粗细 ${want.weight} 变成 ${found.weight}`)
    if (found.color !== want.color) notes.push(`颜色 ${want.color} 变成 ${found.color}`)
    if (notes.length > 0) problems.push(`「${want.text}」${notes.join('，')}`)
  }
  for (const row of left) problems.push(`多了「${row.text}」`)
  return problems
}

function comparePixels(expected, actual) {
  const mark = new PNG({ width: expected.width, height: expected.height })
  let different = 0
  const box = { left: expected.width, top: expected.height, right: 0, bottom: 0 }
  for (let index = 0; index < expected.data.length; index += 4) {
    const delta = Math.max(
      Math.abs(expected.data[index] - actual.data[index]),
      Math.abs(expected.data[index + 1] - actual.data[index + 1]),
      Math.abs(expected.data[index + 2] - actual.data[index + 2]),
    )
    const changed = delta > channelTolerance
    if (changed) {
      different += 1
      const x = (index / 4) % expected.width
      const y = Math.floor(index / 4 / expected.width)
      box.left = Math.min(box.left, x)
      box.right = Math.max(box.right, x)
      box.top = Math.min(box.top, y)
      box.bottom = Math.max(box.bottom, y)
    }
    mark.data[index] = changed ? 230 : 255 - (255 - actual.data[index]) / 4
    mark.data[index + 1] = changed ? 0 : 255 - (255 - actual.data[index + 1]) / 4
    mark.data[index + 2] = changed ? 60 : 255 - (255 - actual.data[index + 2]) / 4
    mark.data[index + 3] = 255
  }
  return { percent: (different / (expected.width * expected.height)) * 100, box, mark }
}

async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready
    const urls = [...document.querySelectorAll('*')].flatMap((element) => [...getComputedStyle(element).backgroundImage.matchAll(/url\("([^"]+)"\)/g)].map((match) => match[1]))
    await Promise.all([...new Set(urls)].map((url) => new Promise((resolve) => {
      const image = new Image()
      image.onload = resolve
      image.onerror = resolve
      image.src = url
    })))
    await Promise.all([...document.images].map((image) => image.complete || image.decode().catch(() => undefined)))
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await page.waitForTimeout(80)
}

async function drawMockup(page, mockup, { page: name, script }) {
  await page.goto(`${pathToFileURL(path.join(mockup, 'local.html')).href}?${Math.random()}#${name}`)
  await page.evaluate(freeze, madePages)
  // 界面稿自己的全局变量：关掉演示用的说明条，再切到要比的状态。
  await page.evaluate('window.NOALT = 1; S.ann = false; draw()')
  if (script) await page.evaluate(/click\(\)$|^toast/.test(script) ? script : `${script}; draw()`)
  await settle(page)
}

async function drawActual(page, origin, name) {
  await page.goto(`${origin}/?scenario=${encodeURIComponent(name)}`)
  await page.evaluate(freeze, madePages)
  await settle(page)
}

const options = readArguments(process.argv.slice(2))
const states = JSON.parse(fs.readFileSync(path.join(here, 'mockup-states.json'), 'utf8'))
const server = await serveDist()
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ executablePath: process.env.XINGMANG_E2E_CHROMIUM || undefined })
// 界面稿的画面全登记在 mockup-states.json 里，只比真实界面已经做出来的那些；做出了哪些问预览自己。
const finished = await readFinishedNames()
const wanted = Object.keys(states).filter((name) => options.names.length === 0 || options.names.some((part) => name.includes(part)))
const names = wanted.filter((name) => finished.has(name))
if (options.names.length > 0 && names.length < wanted.length) console.log(`还没做：${wanted.filter((name) => !finished.has(name)).join('、')}`)
if (options.out) fs.mkdirSync(options.out, { recursive: true })
let failures = 0

async function readFinishedNames() {
  const page = await browser.newPage()
  try {
    await page.goto(origin)
    const found = await page.evaluate(() => window.xingmangScenarioNames)
    if (!found?.length) throw new Error('预览里一张画面都没有，先重新构建')
    for (const name of found) if (!states[name]) throw new Error(`mockup-states.json 里没有「${name}」`)
    return new Set(found)
  } finally {
    await page.close()
  }
}

async function compareOne(context, name) {
  const [mockupPage, actualPage] = await Promise.all([context.newPage(), context.newPage()])
  try {
    const errors = []
    actualPage.on('pageerror', (error) => errors.push(error.message))
    actualPage.on('console', (message) => message.type() === 'error' && errors.push(message.text()))
    await Promise.all([drawMockup(mockupPage, options.mockup, states[name]), drawActual(actualPage, origin, name)])
    // 鼠标都停在角上，免得一边是悬停样子。
    const [expected, actual, expectedTexts, actualTexts] = await Promise.all([mockupPage.screenshot(), actualPage.screenshot(), mockupPage.evaluate(readTexts, madePages), actualPage.evaluate(readTexts, madePages)])
    const pixels = comparePixels(PNG.sync.read(expected), PNG.sync.read(actual))
    const problems = [...errors.map((error) => `报错：${error}`), ...compareTexts(expectedTexts, actualTexts)]
    if (options.out) {
      fs.writeFileSync(path.join(options.out, `${name}_1界面稿.png`), expected)
      fs.writeFileSync(path.join(options.out, `${name}_2真实界面.png`), actual)
      fs.writeFileSync(path.join(options.out, `${name}_3差别.png`), PNG.sync.write(pixels.mark, { deflateLevel: 1 }))
    }
    const passed = pixels.percent <= maximumDifference && problems.length === 0
    if (!passed) failures += 1
    const { box } = pixels
    console.log(`${passed ? '通过' : '不同'} ${name} ${pixels.percent.toFixed(3)}%${passed ? '' : ` 范围 ${box.left},${box.top} 到 ${box.right},${box.bottom}`}`)
    for (const problem of problems.slice(0, 12)) console.log(`    ${problem}`)
    if (problems.length > 12) console.log(`    还有 ${problems.length - 12} 处`)
  } finally {
    await Promise.all([mockupPage.close(), actualPage.close()])
  }
}

try {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: 'reduce' })
  const waiting = [...names]
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let name = waiting.shift(); name; name = waiting.shift()) await compareOne(context, name)
  }))
} finally {
  await browser.close()
  server.close()
}
console.log(`${names.length} 张里 ${names.length - failures} 张通过（不同的点不超过 ${maximumDifference}%，字的位置差不超过 ${maximumOffset} 像素）`)
process.exitCode = failures > 0 ? 1 : 0
