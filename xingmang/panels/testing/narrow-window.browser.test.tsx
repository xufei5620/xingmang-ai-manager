import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { renderToStaticMarkup } from 'react-dom/server'
import { preprocessCSS, resolveConfig } from 'vite'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { agentTools, withStatus } from '../fixtures/agents'
import { deepseekTarget, firstRunFixtures } from '../fixtures/first-run'
import { composerProviders, composerSelections, heroPreferences } from '../fixtures/home'
import { createChatSession, emptyChatState } from '../host/chat/chat-session'
import { unfinishedComposerProps } from '../host/chat/composer-props'
import { toComposerProvider } from '../host/chat/provider-options'
import { createFakeBridge, createFakeProvider } from '../host/fake-bridge'
import type { TeamworkStartDraftKeeper, TeamworkStartDraftState } from '../host/pages/teamwork/start-draft'
import { TeamworkStart } from '../host/pages/teamwork/TeamworkStart'
import { AgentsPage } from '../pages/agents/AgentsPage'
import { InstallBar } from '../pages/first-run/InstallBar'
import { HomePage } from '../pages/home/HomePage'
import { quickStartItems } from '../pages/home/quick-start-items'
import { fitCount } from '../ui/use-fit-count'

// Vitest 默认不加载样式。直接读页面与外壳的源码，让 Chromium 计算容器查询和实际尺寸。
const source = [
  'styles/tokens', 'styles/base', 'styles/ui', 'styles/shell', 'styles/page', 'pages/shared/page',
  'pages/agents/agents', 'pages/first-run/first-run', 'pages/home/home', 'host/pages/teamwork/teamwork-start',
].map((name) => readFileSync(new URL(`../${name}.css`, import.meta.url), 'utf8')).join('\n')
let styles: string
let browser: Browser
let page: Page

function noop() {}

beforeAll(async () => {
  const config = await resolveConfig({ configFile: resolve(import.meta.dirname, '../vite.config.ts'), logLevel: 'silent' }, 'build')
  styles = (await preprocessCSS(source, resolve(config.root, 'layout.css'), config)).code
  browser = await chromium.launch({ executablePath: process.env.XINGMANG_E2E_CHROMIUM || undefined })
  page = await browser.newPage()
})

afterAll(async () => { await browser?.close() })

async function show(content: React.ReactElement, large = false) {
  const html = renderToStaticMarkup(<div className="xm-app" data-large-text={large}><main className="xm-main wide">{content}</main></div>)
  await page.setContent(`<!doctype html><html lang="zh-CN"><style>${styles}</style><body>${html}</body></html>`)
}

async function bounds(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error(`Not visible: ${locator}`)
  return box
}

function agentsPage(tools: typeof agentTools) {
  return <AgentsPage platform="windows" tools={tools} moreTools={[]} onOpenTool={noop} onInstall={noop} onInstallAll={noop}
    onRetry={noop} onCancel={noop} onUpdate={noop} onReinstall={noop} onUninstall={noop} onLaunch={noop}
    onOpenInTerminal={noop} onRestart={noop} onRecheck={noop} onSourceChange={noop} onEnterOwnKey={noop}
    onModelChange={noop} onDriveChange={noop} onOpenLocation={noop} onShowBackups={noop} onSupport={noop} />
}

// 主面板从 960 增到 961 时刚排成四列，Grok 在第一行最右端。
it('fits the longest Grok progress in its card when four columns first fit with large text', async () => {
  await page.setViewportSize({ width: 1037, height: 560 })
  const tools = withStatus(agentTools, 'grok', { status: { kind: 'running', step: 'cancelling', percent: null, uncancellable: true } })
  await show(agentsPage(tools), true)
  const label = page.locator('[data-tool="grok"] .agents-percent')
  expect(await label.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
})

// 最小 960×560 窗口的自动缩放下限是 90%，再乘界面的 100% 或 125%。
describe.each([[1067, 622], [960, 560], [853, 498]])('minimum window at %i × %i', (width, height) => {
  beforeEach(() => page.setViewportSize({ width, height }))

  it('keeps Grok and the other agent cards and controls within the scroll view', async () => {
    const tools = withStatus(agentTools, 'deepseek', { status: { kind: 'not-installed' } })
    await show(agentsPage(tools))
    const cards = page.locator('.agents-card')
    expect(await cards.count()).toBe(tools.length)
    expect(await page.locator('[data-tool="grok"] button').count()).toBeGreaterThan(0)
    expect(await cards.evaluateAll((items) => {
      const view = document.querySelector('.agents-page .xm-scroll-view')!.getBoundingClientRect()
      return items.filter((item) => {
        const card = item.getBoundingClientRect()
        return card.left < view.left || card.right > view.right || [...item.querySelectorAll('button')].some((button) => {
          const box = button.getBoundingClientRect()
          return box.left < card.left || box.right > card.right || box.width === 0 || button.scrollWidth > button.clientWidth + 1
        })
      }).map((item) => item.getAttribute('data-tool'))
    })).toEqual([])
  })

  it('keeps the install action beside the missing coordinator notice', async () => {
    const provider = toComposerProvider(createFakeProvider('dsh', { displayName: 'DeepSeek', availability: 'not-installed', models: [], permissionSupport: { supported: false } }))
    const chat = createChatSession({ chat: createFakeBridge().bridge.chat, createId: () => 'id', now: () => new Date(0), notify: noop })
    const written: TeamworkStartDraftState = { text: '', folder: null, changes: {}, reading: false }
    const draft = { getState: () => written, subscribe: () => noop } as Partial<TeamworkStartDraftKeeper> as TeamworkStartDraftKeeper
    await show(<TeamworkStart chat={chat} state={{ ...emptyChatState, catalog: 'ready', providers: [provider], providerId: provider.id }}
      entrance={{ items: [], draft, start: async () => undefined, open: noop }} back={{ label: '应用中心', shortcut: 'Alt ←', onBack: noop }} onNotify={noop} onOpenAgents={noop} />)
    const text = await bounds(page.getByText('DeepSeek 未安装', { exact: true }))
    const action = await bounds(page.getByRole('button', { name: '去安装' }))
    const box = await bounds(page.locator('.composer'))
    expect(action.x).toBeGreaterThan(text.x + text.width)
    expect(action.x + action.width).toBeLessThan(box.x + box.width)
    expect(Math.abs(action.y + action.height / 2 - text.y - text.height / 2)).toBeLessThan(2)
  })

  it.each([false, true])('shows quick start titles before scrolling (first run with sample: %s)', async (installing) => {
    const first = installing ? firstRunFixtures.第一次打开02_选好任务附示例数据 : undefined
    // 静态渲染不跑 ResizeObserver。扣掉收起的侧栏、右边距和卡片区两侧留白。
    const count = fitCount(width - 68 - 8 - 48, 200, 16, quickStartItems.length)
    await show(<HomePage openFeatures={new Set(['teamwork'])} dark={false} now={new Date(2026, 11, 29, 12)} hero={heroPreferences} cities={[]}
      composer={{ ...unfinishedComposerProps, text: first?.text ?? '', providers: composerProviders, providerId: 'deepseek', selection: composerSelections.deepseek,
        sample: first?.sampleLabel ? { label: first.sampleLabel, onRemove: noop } : undefined,
        footer: first?.install && <InstallBar target={deepseekTarget} view={first.install} platform="windows" actions={{ onInstall: noop }} />,
        attachments: [], folders: [], folderId: null, skills: [], chosenSkillIds: [], onTextChange: noop, onProviderChange: noop,
        onSelectionChange: noop, onSend: noop, onBrowseFolder: noop, onRemoveAttachment: noop, onSkillToggle: noop }}
      quickStart={quickStartItems.slice(0, count)} recentWorks={[]} onHeroChange={noop} onHeroUpload={noop}
      onQuickStart={noop} onOpenWork={noop} onMoreIdeas={noop} onAllWorks={noop} />, installing)
    expect(await page.locator('.first-run-bar').count()).toBe(installing ? 1 : 0)
    const cards = page.locator('.home-cover')
    expect(await cards.count()).toBe(count)
    const scroll = page.locator('.home-page .xm-scroll-view')
    const view = await bounds(scroll)
    for (const card of await cards.all()) {
      const rect = await bounds(card)
      expect(rect.x).toBeGreaterThanOrEqual(view.x)
      expect(rect.x + rect.width).toBeLessThanOrEqual(view.x + view.width)
      expect(Math.min(rect.height, view.y + view.height - rect.y)).toBeGreaterThanOrEqual(44)
      const title = await bounds(card.locator('b'))
      expect(title.y + title.height).toBeLessThanOrEqual(view.y + view.height)
    }
    // 空白首页上的装饰层不应单独撑出一截滚动区。
    if (!installing) expect(await scroll.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1)
  })
})
