import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const panelsRoot = resolve(import.meta.dirname, '..')

/** 有意在别的页面里改样子的，写明是谁的、在哪改。 */
const sharedOnPurpose: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // 分工页借用对话页的输入框，只改自己这一页里的位置。
  ['conversation-composer', new Set(['pages/conversation', 'pages/teamwork'])],
  // 群聊用首页的输入框，智能编程的聊天格子用整个对话页，也都框在自己里面。
  ['composer', new Set(['pages/home', 'pages/group-chat'])],
  ['conversation', new Set(['pages/conversation', 'pages/code'])],
])

function listStyleFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name)
    return entry.isDirectory() ? listStyleFiles(path) : entry.name.endsWith('.css') ? [path] : []
  })
}

/** 一页一家；设置里的几页都用 settings 自己的公用件，整个算一家；外壳和公用部件的样式是另一家。 */
function ownerOf(file: string): string {
  const [area, page] = relative(panelsRoot, file).split(sep)
  return area === 'pages' ? `pages/${page}` : area
}

function readSelectors(css: string): string[] {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{/g)
  return [...rules].map(([, selectors]) => selectors.trim()).filter((selectors) => !selectors.startsWith('@'))
}

/**
 * 每条规则最前面那个类名：它决定这条规则管到谁。写在后面的有前面的框着，不会管到别的页面去。
 * `.failed > .first-run-tone` 这样开头只有一个词、后面带着出处的，也管不到别处，不算。
 */
export function readLeadingClasses(css: string): ReadonlySet<string> {
  const selectors = readSelectors(css).flatMap((list) => list.split(/,(?![^(]*\))/))
  return new Set(selectors.flatMap((selector) => {
    const name = /^\s*(?:[a-z][\w-]*)?\.([\w-]+)/.exec(selector)?.[1]
    return name === undefined || (!name.includes('-') && /\.(?!xm-)\w+-/.test(selector)) ? [] : [name]
  }))
}

function readAllClasses(css: string): ReadonlySet<string> {
  return new Set(readSelectors(css).flatMap((selectors) => [...selectors.matchAll(/\.([a-z][\w-]*)/gi)].map(([, name]) => name)))
}

/**
 * 两页都写在最前面的，后读进来的盖掉先读进来的。`failed` 这样只有一个词的名字谁都可能用，别家写在哪里都算撞上；
 * `composer-send` 这样带着出处的，别的页面框在自己里面改几处是正常借用。
 */
export function findClashes(styles: ReadonlyArray<{ owner: string; css: string }>): string[] {
  const used = styles.map(({ owner, css }) => ({ owner, leading: readLeadingClasses(css), all: readAllClasses(css) }))
  const clashes = new Set<string>()
  for (const { owner, leading } of used) {
    if (!owner.startsWith('pages/')) continue
    for (const name of leading) {
      // xm- 开头的是公用部件，各页本来就要摆放它们。
      if (name.startsWith('xm-')) continue
      const others = used.filter((other) => other.owner !== owner && (name.includes('-') ? other.leading : other.all).has(name)).map((other) => other.owner)
      const allowed = sharedOnPurpose.get(name)
      if (others.some((other) => !allowed?.has(other) || !allowed.has(owner))) clashes.add(`.${name}：${[...new Set([owner, ...others])].sort().join('、')}`)
    }
  }
  return [...clashes].sort()
}

describe('page class names', () => {
  it('reads the class that decides what a rule reaches', () => {
    expect([...readLeadingClasses('/* .old {} */ .code-done > b, .code-row:is(.a, .b) { gap: 0 } @media (max-width: 9px) { button.code-tab .x { gap: 0 } } h2 { gap: 0 }')])
      .toEqual(['code-done', 'code-row', 'code-tab'])
    expect([...readLeadingClasses('.failed > .first-run-tone { gap: 0 } .waiting > .xm-button { gap: 0 }')]).toEqual(['waiting'])
  })

  it('reports a page that styles a name another page or the shell already uses', () => {
    const page = { owner: 'pages/code', css: '.code-done { width: 100% } .code-row .title { gap: 0 }' }
    expect(findClashes([page, { owner: 'pages/settings', css: '.code-done { gap: 0 } .settings-row .title { gap: 0 }' }])).toEqual(['.code-done：pages/code、pages/settings'])
    expect(findClashes([{ owner: 'pages/code', css: '.messages { inset: 0 }' }, { owner: 'styles', css: '.xm-account .messages { width: 36px }' }])).toEqual(['.messages：pages/code、styles'])
    expect(findClashes([page, { owner: 'styles', css: '.xm-card .title { gap: 0 }' }])).toEqual([])
  })

  // 所有页面的样式打在同一份里。智能编程和充值码弹窗都用过 .code-done，分开看都对，合到一起弹窗就只剩半截。
  it('never lets a page restyle another page or the shell', () => {
    expect(findClashes(listStyleFiles(panelsRoot).map((file) => ({ owner: ownerOf(file), css: readFileSync(file, 'utf8') })))).toEqual([])
  })
})
