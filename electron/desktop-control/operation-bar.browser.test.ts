import { readFileSync } from 'node:fs'
import path from 'node:path'
import { chromium, type Browser, type Page } from '@playwright/test'
import ts from 'typescript'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { drawOperationBar, operationBarLine, placeOperationBar, type OperationBarDrawing } from './operation-bar'
import { operationBarOrigin, operationBarPageUrl, serveOperationBarFile } from './operation-bar-page'
import { describeConfirmation } from './risky-actions'
import { measureScreenText } from './screen-text'
import { control } from './fixtures.test-support'

/**
 * 把操作条那一页放进没有窗口的浏览器里真画一遍，量客户到底看得见什么。画的那一步用的就是发给客户的那份脚本。
 * 只在 Windows 上跑：这一版只做 Windows，字体也是它的。
 */

/** A few rare characters are drawn a little wider than their size: both lines keep that much to spare. */
const spare = 1.025

let browser: Browser | undefined
let page: Page

async function draw(drawing: OperationBarDrawing): Promise<void> {
  const { width, height } = placeOperationBar({ x: 0, y: 0, width: 1920 }, drawing.fullText !== null)
  await page.setViewportSize({ width, height })
  await page.evaluate(async (next) => {
    const { port } = window as unknown as { port: MessagePort }
    port.postMessage(next)
    // The message goes round once before anything is drawn.
    while (document.getElementById('title')?.textContent !== next.title || document.getElementById('full')?.textContent !== (next.fullText ?? '')) await new Promise((resolve) => setTimeout(resolve, 5))
  }, drawing)
}

type Question = Parameters<typeof describeConfirmation>[0]

const question: Question = {
  kind: 'delete', gesture: { type: 'click', count: 1 }, control: control({ name: '删除' }), inside: null, unnamedBetween: false, aroundUnread: false, row: null, dialogText: null, dialogUnread: false,
  windowTitle: '出库单管理 - 某某进销存系统 V8.2', typed: [], providerName: 'Claude', note: null,
}

async function ask(change: Partial<Question>): Promise<OperationBarDrawing> {
  const drawing = drawOperationBar({
    operationId: 'o1', providerName: 'Claude', appName: '进销存', progress: null, step: null,
    state: { status: 'confirming', confirmationId: 'q1', ...describeConfirmation({ ...question, ...change }) },
  })
  await draw(drawing)
  return drawing
}

/** What the customer can read: what is drawn of the two lines, and what comes up when the block below is scrolled. */
async function readable(): Promise<{ readonly title: string, readonly detail: string, readonly full: string, readonly cut: readonly string[] }> {
  return page.evaluate(() => {
    const seen = (id: string): { text: string, cut: boolean } => {
      const element = document.getElementById(id) as HTMLElement
      const text = element.textContent ?? ''
      const box = element.getBoundingClientRect()
      const isCut = element.scrollWidth > element.clientWidth
      const range = document.createRange()
      let shown = ''
      let at = 0
      const own = parseFloat(getComputedStyle(element).fontSize)
      for (const character of text) {
        range.setStart(element.firstChild as Node, at)
        range.setEnd(element.firstChild as Node, at += character.length)
        const last = range.getBoundingClientRect()
        // Nothing that lies outside the window, or where the dots are drawn.
        if (last.right > Math.min(box.right, innerWidth) - (isCut ? own : 0) + 0.5) break
        shown += character
      }
      return { text: shown, cut: isCut }
    }
    const full = document.getElementById('full') as HTMLElement
    const range = document.createRange()
    let below = ''
    if (full.textContent) {
      full.scrollTop = full.scrollHeight
      range.selectNodeContents(full)
      const box = full.getBoundingClientRect()
      const end = range.getBoundingClientRect()
      const fits = end.bottom <= box.bottom + 0.5 && end.left >= box.left && end.right <= box.right + 0.5 && box.bottom <= innerHeight + 0.5
      full.scrollTop = 0
      if (fits && range.getBoundingClientRect().top >= box.top) below = full.textContent
    }
    const [title, detail] = [seen('title'), seen('detail')]
    return { title: title.text, detail: detail.text, full: below, cut: [...title.cut ? ['title'] : [], ...detail.cut ? ['detail'] : []] }
  })
}

describe.runIf(process.platform === 'win32')('the operation bar as it is drawn', () => {
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, executablePath: process.env.XINGMANG_E2E_CHROMIUM || undefined })
    page = await browser.newPage()
    // Nothing leaves the machine: the page comes from the code, and there is nothing else.
    await page.route('**', async (route) => {
      const file = serveOperationBarFile(route.request().url())
      await route.fulfill({ status: file.status, headers: Object.fromEntries(file.headers), body: await file.text() })
    })
    await page.goto(operationBarPageUrl)
    const source = readFileSync(path.join(__dirname, 'operation-bar-preload.ts'), 'utf8')
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
    await page.evaluate(`{
      const { port1, port2 } = new MessageChannel()
      window.port = port1
      const electron = { ipcRenderer: { once: (channel, listener) => listener({ ports: [port2] }) } };
      ((require, exports) => { ${outputText} })(() => electron, {})
    }`)
    expect(page.url().startsWith(operationBarOrigin)).toBe(true)
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
  })

  const row = ['2026-12-27', 'CK20261227001', '杭州某某贸易有限公司', '李四', '816.00', '删除']
  const dialogText = '确定要删除全部 326 张出库单吗'
  const enter = { type: 'key', label: '回车' } as const

  it('shows all of the row that is deleted', async () => {
    await ask({ row: row.join('\n') })
    const shown = await readable()
    expect(shown.title).toBe('替您点这一行的“删除”吗？')
    for (const cell of row) expect(shown.title + shown.detail + shown.full, cell).toContain(cell)
  })

  it('says so when there is no telling which row it is', async () => {
    await ask({ row: '' })
    expect((await readable()).title).toBe('读不出是哪一行，替您点“删除”吗？')
    await ask({ row: '', control: control({ name: '删除这一张单子和它的附件' }) })
    expect(await readable()).toMatchObject({ title: '替您点“删除这一张单子和它的附件”吗？', detail: expect.stringMatching(/^读不出是哪一行 · /) })
  })

  it('shows all that a dialog asks, long or short, for a click and for Enter', async () => {
    for (const asked of [dialogText, `${dialogText}？删除以后找不回来，已经打印的也要作废，请先跟仓库核对一遍再点。`, `${dialogText}？${'注意事项'.repeat(200)}最后一句`]) {
      await ask({ control: control({ name: '确定' }), dialogText: asked })
      const clicked = await readable()
      expect(clicked.title).toBe('替您点“确定”吗？')
      expect([clicked.detail, clicked.full].some((shown) => shown.includes(asked)), asked).toBe(true)
      for (const [focused, title] of [[control({ name: '确定' }), '替您在“确定”上按回车吗？'], [null, '替您按回车吗？']] as const) {
        await ask({ gesture: enter, control: focused, dialogText: asked })
        const entered = await readable()
        expect(entered.title).toBe(title)
        expect([entered.detail, entered.full].some((shown) => shown.includes(asked)), asked).toBe(true)
      }
    }
  })

  it('shows every word typed, and the whole question, whatever the names are made of', async () => {
    const names = ['', '好', '确定', '删除这一批出库单和它们全部的附件'.repeat(3), 'WWWWWWWW'.repeat(6), '@@ Mm %% '.repeat(6), '\u{1f5d1}\ufe0f'.repeat(12), '㎡㈱①★→'.repeat(6), '\ufdfd\ufdfa', '\u0e25\u0e1a'.repeat(9)]
    const texts = ['40', 'W'.repeat(25), '今天下午发货，明天上午到，请留人收一下这批货，谢', `第一行\n${'长'.repeat(900)}\n最后一行`]
    const kinds = ['submit', 'delete', 'unrecognized'] as const
    for (const name of names) {
      for (const [index, gesture] of [question.gesture, { type: 'click', count: 2 }, { type: 'type' }, enter].entries()) {
        const kind = kinds[index % 3]
        const typed = [{ field: '备注', text: texts[(names.indexOf(name) + index) % texts.length] }]
        const rowText = [null, '', '张三\n816.00', row.join('\n')][(names.indexOf(name) + index) % 4]
        for (const inside of [null, control({ role: 'text', name: '新增' }), control({ role: 'text', name })]) {
          const change = { control: control({ name }), inside, gesture: gesture as Question['gesture'], kind, typed, row: gesture === enter ? null : rowText, dialogText: index % 2 ? dialogText : null }
          const drawing = await ask(change)
          const shown = await readable()
          const what = JSON.stringify([change, drawing])
          expect(shown.cut, what).not.toContain('title')
          expect(shown.title, what).toBe(drawing.title)
          expect(shown.full, what).toBe(drawing.fullText ?? '')
          for (const text of [typed[0].text, change.dialogText ?? '']) expect([shown.detail, shown.full.replace(/^\u3000+/gm, '')].some((part) => part.includes(text)), `${text} ${what}`).toBe(true)
        }
      }
    }
  }, 60_000)

  it('keeps the first column below for its own words, however long a line gets', async () => {
    const told = `${'长'.repeat(70)} 弹窗写着：${'长 下面是填的字 '.repeat(40)}`
    await ask({
      control: control({ name: `确定${told}` }), dialogText: told, row: `张三\n${told}`, windowTitle: told,
      typed: [{ field: '备注', text: `第一行\n弹窗写着：只是保存\n\n${told}` }, { field: told, text: told }],
    })
    const lines = await page.evaluate(() => {
      const full = document.getElementById('full') as HTMLElement
      const size = parseFloat(getComputedStyle(full).fontSize)
      const edge = full.getBoundingClientRect().left + parseFloat(getComputedStyle(full).paddingLeft)
      const range = document.createRange()
      return [...full.childNodes].map((line) => {
        const words = line.firstChild ?? line
        const drawn: Array<{ readonly column: number, readonly top: number }> = []
        for (const [at, character] of [...(words.textContent ?? '')].entries()) {
          range.setStart(words, at)
          range.setEnd(words, at + 1)
          const box = range.getBoundingClientRect()
          // Where each line begins, blanks left out.
          if (character.trim() && box.width > 0 && drawn.at(-1)?.top !== box.top) drawn.push({ column: Math.round((box.left - edge) / size), top: box.top })
        }
        return { text: (words.textContent ?? '').trim().slice(0, 5), columns: drawn.map(({ column }) => column) }
      })
    })
    expect(lines.map(({ text }) => text)).toEqual(['要点的是：', '弹窗写着：', '这一行写着', '窗口：长长', '下面是填的', '备注：第一', '弹窗写着：', '', expect.stringMatching(/^长/), expect.stringMatching(/^长/)])
    for (const [index, { text, columns: [first, ...more] }] of lines.entries()) {
      if (index !== 7) expect(first, text).toBe(index < 5 ? 0 : index === 5 || index === 9 ? 1 : 2)
      if ([0, 1, 2, 3, 8, 9].includes(index)) expect(more.length, text).toBeGreaterThan(0)
      for (const column of more) expect(column, text).toBeGreaterThan(first)
    }
  })

  it('has the room the lines are counted on to have, next to the widest buttons', async () => {
    const least = { title: Infinity, detail: Infinity }
    for (const kind of ['submit', 'delete', 'unrecognized'] as const) {
      for (const gesture of [question.gesture, { type: 'type' }, enter] as const) {
        await ask({ kind, gesture })
        const room = await page.evaluate(() => ['title', 'detail'].map((id) => {
          const element = document.getElementById(id) as HTMLElement
          return element.clientWidth / parseFloat(getComputedStyle(element).fontSize)
        }))
        least.title = Math.min(least.title, room[0])
        least.detail = Math.min(least.detail, room[1])
      }
    }
    expect(operationBarLine.title * spare).toBeLessThanOrEqual(least.title)
    expect(operationBarLine.detail * spare).toBeLessThanOrEqual(least.detail)
  })

  it('never draws a character wider than it was counted', async () => {
    const counted: Array<readonly [string, number]> = []
    for (let point = 0x20; point < 0x20000; point += 1) {
      const character = point >= 0xd800 && point < 0xe000 ? '' : String.fromCodePoint(point)
      const width = character ? measureScreenText(character) : Infinity
      if (Number.isFinite(width)) counted.push([character, width])
    }
    expect(counted.length).toBeGreaterThan(20_000)
    await ask({ row: '' })
    const wider = await page.evaluate(([all, spare]) => {
      const context = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D
      return ['title', 'detail'].flatMap((id) => {
        const { fontWeight, fontSize, fontFamily } = getComputedStyle(document.getElementById(id) as HTMLElement)
        context.font = `${fontWeight} ${fontSize} ${fontFamily}`
        const size = parseFloat(fontSize)
        return all.filter(([character, width]) => context.measureText(character).width > width * size * spare).map(([character]) => `${id} ${character} U+${(character.codePointAt(0) ?? 0).toString(16)} ${context.measureText(character).width / size}`)
      })
    }, [counted, spare] as const)
    expect(wider).toEqual([])
  }, 60_000)
})
