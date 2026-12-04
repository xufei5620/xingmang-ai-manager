// 临时：连上 Antigravity 桌面端的调试端口，打开型号菜单抄下每一行，按需选一行发一句话，核完就删。
const { chromium } = require(process.env.PW_DIR + '/node_modules/playwright-core')

const port = process.argv[2]
const pick = process.argv[3]

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clean(text) {
  return String(text || '').replace(/#t=[^\s"']*/g, '#t=REDACTED').replace(/\n{3,}/g, '\n\n')
}

async function bodyText(page) {
  return clean(await page.evaluate(() => document.body ? document.body.innerText : '').catch((e) => `evaluate failed: ${e.message}`))
}

async function findEditor(page) {
  for (const selector of ['textarea', '[contenteditable="true"]', '[role="textbox"]']) {
    for (const handle of await page.$$(selector)) {
      if (await handle.isVisible().catch(() => false)) return handle
    }
  }
  return null
}

async function modelButton(page) {
  // The picker sits under the chat box and shows the current model name.
  const found = await page.evaluateHandle(() => {
    const pattern = /(Gemini|gemini-|Orchestrat|Claude)/
    const all = Array.from(document.querySelectorAll('button, [role="button"], [aria-haspopup], [role="combobox"]'))
      .filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && pattern.test(el.innerText || el.getAttribute('aria-label') || '')
      })
      .sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)
    return all[0] || null
  })
  return found.asElement()
}

async function dumpMenu(page, label) {
  const rows = await page.evaluate(() => {
    const holders = Array.from(document.querySelectorAll('[role="menu"], [role="listbox"], [role="dialog"], [data-radix-popper-content-wrapper], [cmdk-list]'))
    return holders.map((el) => (el.innerText || '').trim()).filter(Boolean)
  }).catch((e) => [`dump failed: ${e.message}`])
  console.log(`--- menu (${label}):`)
  console.log(rows.length ? rows.join('\n=====\n') : '(no menu container found)')
}

async function send(page, wait) {
  const editor = await findEditor(page)
  if (!editor) {
    console.log('no chat editor found')
    return
  }
  await editor.click()
  await page.keyboard.type('Reply with the single word pong.')
  await page.keyboard.press('Enter')
  console.log('sent a prompt, waiting')
  await sleep(wait)
  console.log('--- after prompt:\n' + (await bodyText(page)).slice(-2000))
}

async function main() {
  let browser = null
  for (let i = 0; i < 40 && !browser; i += 1) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    } catch {
      await sleep(1000)
    }
  }
  if (!browser) {
    console.log('CDP connect failed')
    return
  }
  await sleep(10000)
  const pages = browser.contexts().flatMap((c) => c.pages())
  for (const p of pages) console.log('page:', clean(p.url()), JSON.stringify(await p.title().catch(() => '')))
  const page = pages.find((p) => p.url().startsWith('https://127.0.0.1')) || pages[0]
  if (!page) {
    console.log('no page')
    return
  }
  let editor = await findEditor(page)
  for (let step = 0; step < 8 && !editor; step += 1) {
    let clicked = false
    for (const b of await page.$$('button, [role="button"], a')) {
      const label = ((await b.innerText().catch(() => '')) || '').trim()
      if (/^(continue|next|skip|get started|start|accept|agree|i agree|done|ok|got it|let'?s go|finish|use default|dark|light)\b/i.test(label) && await b.isVisible().catch(() => false)) {
        console.log(`click: ${label.slice(0, 40)}`)
        await b.click().catch((e) => console.log('click failed', e.message))
        clicked = true
        break
      }
    }
    await sleep(3000)
    editor = await findEditor(page)
    if (!clicked) break
  }
  console.log('--- first look:\n' + (await bodyText(page)).slice(0, 1500))
  const button = await modelButton(page)
  if (!button) {
    console.log('no model button found')
    return
  }
  console.log('model button text:', JSON.stringify(await button.innerText().catch(() => '')))
  const before = (await bodyText(page)).split('\n')
  await button.click()
  await sleep(2000)
  await dumpMenu(page, 'opened')
  const added = (await bodyText(page)).split('\n').filter((line) => !before.includes(line))
  console.log('--- lines that appeared when the menu opened:\n' + added.join('\n'))
  if (pick === '-') {
    await page.keyboard.press('Escape')
    await sleep(500)
    await send(page, 40000)
    return
  }
  let target = null
  for (const row of await page.$$('[role="menuitem"], [role="option"], [role="menuitemradio"], [cmdk-item], li, button, div')) {
    const text = ((await row.innerText().catch(() => '')) || '').trim()
    if (text && text.length < 80 && new RegExp(pick, 'i').test(text) && await row.isVisible().catch(() => false)) target = row
  }
  if (!target) {
    console.log(`no menu row matching ${pick}`)
    await page.keyboard.press('Escape')
    return
  }
  console.log('picking row:', JSON.stringify(await target.innerText().catch(() => '')))
  await target.click().catch((e) => console.log('pick failed', e.message))
  await sleep(1500)
  const now = await modelButton(page)
  console.log('model button now:', JSON.stringify(now ? await now.innerText().catch(() => '') : '(gone)'))
  await send(page, 60000)
}

main().catch((e) => console.log('driver error:', e.message)).finally(() => process.exit(0))
