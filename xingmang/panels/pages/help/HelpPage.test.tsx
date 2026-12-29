import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { diagnosisFixed, diagnosisIssues, helpServicesNormal, helpServicesMaintenance } from '../../fixtures/help'
import { helpArticles, helpCategories } from './help-content'
import { HelpArticlePage } from './HelpArticlePage'
import { HelpPage } from './HelpPage'
import type { HelpArticlePageProps, HelpPageProps } from './types'

function doNothing() {}
function succeed() {
  return { ok: true } as const
}

function renderHome(change: Partial<HelpPageProps> = {}): string {
  return renderToStaticMarkup(
    <HelpPage
      sessionRevision={1}
      categories={helpCategories}
      articles={helpArticles}
      view={{ query: '', categoryId: null }}
      diagnosis={{ status: 'done', issues: diagnosisIssues, fixed: [] }}
      services={{ status: 'ready', data: helpServicesNormal }}
      onViewChange={doNothing}
      onOpenDiagnosis={doNothing}
      onStartDiagnosis={doNothing}
      onFixIssue={succeed}
      onReloadServices={doNothing}
      onOpenArticle={doNothing}
      onContactSupport={doNothing}
      onNotify={doNothing}
      {...change}
    />,
  )
}

function renderArticle(change: Partial<HelpArticlePageProps> = {}): string {
  return renderToStaticMarkup(
    <HelpArticlePage
      sessionRevision={1}
      categories={helpCategories}
      articles={helpArticles}
      articleId="api-key"
      diagnosis={{ status: 'done', issues: diagnosisIssues, fixed: [] }}
      solvedArticleIds={[]}
      onOpenArticle={doNothing}
      onOpenTarget={doNothing}
      onOpenDiagnosis={doNothing}
      onFixIssue={succeed}
      onMarkSolved={succeed}
      onContactSupport={doNothing}
      onNotify={doNothing}
      {...change}
    />,
  )
}

describe('HelpPage', () => {
  it('does not claim the computer is fine before a finished check', () => {
    expect(renderHome({ diagnosis: { status: 'idle' } })).toContain('尚未检测')
    expect(renderHome({ diagnosis: { status: 'running' } })).toContain('查看进度')
    expect(renderHome({ diagnosis: { status: 'failed' } })).toContain('检测未完成')
    expect(renderHome({ diagnosis: { status: 'done', issues: [], fixed: [] } })).toContain('未发现问题')
    expect(renderHome()).toContain('2 项需要处理')
  })

  it('keeps an unread service status apart from a healthy one', () => {
    expect(renderHome()).toContain('<p class="good">当前没有维护</p>')
    expect(renderHome()).toContain('重新读取')
    expect(renderHome({ services: { status: 'loading' } })).not.toContain('重新读取')
    const maintenance = renderHome({ services: { status: 'ready', data: helpServicesMaintenance } })
    expect(maintenance).toContain('<p class="warning">正在维护</p>')
    expect(maintenance).toContain('更新于 20:05')
    expect(renderHome({ services: { status: 'ready', data: { maintenance: true } } })).not.toMatch(/更新于/)
    const failed = renderHome({ services: { status: 'failed' } })
    expect(failed).toContain('服务状态读取失败')
    expect(failed).toContain('重新读取')
    expect(failed).not.toContain('当前没有维护')
  })

  it('shows the matching problem of this computer first while searching', () => {
    const html = renderHome({ view: { query: '连不上网', categoryId: null } })
    expect(html.indexOf('立即修复')).toBeGreaterThan(-1)
    expect(html.indexOf('立即修复')).toBeLessThan(html.indexOf('相关问题'))
    expect(html).toContain('无法连接网络')
    expect(html).not.toContain('问题分类')
  })

  it('sends people to support when nothing matches', () => {
    const html = renderHome({ view: { query: 'zzzz', categoryId: null } })
    expect(html).toContain('没有找到相关问题')
  })

  it('leaves out buttons and pictures the host cannot serve', () => {
    const bare = renderHome()
    for (const missing of ['在浏览器中打开', '客服二维码', '运行日志', '用户协议', '隐私政策', '更新内容']) expect(bare).not.toContain(missing)
    const full = renderHome({ supportQrUrl: 'qr.svg', onOpenSupportInBrowser: succeed, onOpenLogs: doNothing, onOpenTerms: doNothing })
    for (const shown of ['在浏览器中打开', '客服二维码', '运行日志', '用户协议']) expect(full).toContain(shown)
  })
})

describe('HelpArticlePage', () => {
  it('links key problems to the affected provider or overrides without assuming a fix', () => {
    for (const id of ['provider-claude', 'provider-grok', 'provider-environment-override', 'codex-dotenv', 'workspace-config-override']) {
      const issue = { ...diagnosisIssues[1], id, title: '请检查当前工具的配置', fixable: false }
      const html = renderArticle({ diagnosis: { status: 'done', issues: [issue], fixed: diagnosisFixed } })
      expect(html, id).toContain('请检查当前工具的配置')
      expect(html).toContain('查看处理方法')
      expect(html).not.toContain('可点击“修复”')
      expect(html).toContain('在终端中打开')
      expect(html).toContain('账号来源')
    }
  })

  it('matches connection and proxy results without promising a system proxy reset', () => {
    for (const [articleId, id] of [['offline', 'relay-dns'], ['offline', 'certificate-trust'], ['proxy', 'system-proxy-software'], ['proxy', 'claude-settings-proxy']]) {
      const issue = { ...diagnosisIssues[0], id, title: '检测到连接问题', fixable: false }
      const html = renderArticle({ articleId, diagnosis: { status: 'done', issues: [issue], fixed: diagnosisFixed } })
      expect(html, id).toContain(issue.title)
      expect(html).toContain('查看处理方法')
      expect(html).not.toContain('已清除当前用户失效的代理设置')
      expect(html).not.toContain('企业网络证书')
    }
    const proxy = renderArticle({ articleId: 'proxy' })
    expect(proxy).toContain('另行设置的本机代理无法连接')
    expect(proxy).toContain('当前 Windows 用户')
    expect(proxy).toContain('HTTP_PROXY、HTTPS_PROXY、ALL_PROXY')
    expect(proxy).toContain('系统设置')
    expect(proxy).toContain('当前用户')
    expect(proxy).toContain('不能撤销')
  })

  it('lists the steps, marks the current article and offers the local fix', () => {
    const html = renderArticle()
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('Codex 的 API Key 已失效')
    expect(html).toContain('使用官方账号的工具需要在该工具内重新登录。')
    expect(html).toContain('未解决，联系客服')
  })

  it('replaces the fix with its result once the problem is gone', () => {
    const html = renderArticle({ diagnosis: { status: 'done', issues: [], fixed: diagnosisFixed } })
    expect(html).toContain('Codex 已重新配置')
    expect(html).not.toContain('立即修复')
  })

  it('does not offer a fix button for a problem it cannot repair', () => {
    const html = renderArticle({ diagnosis: { status: 'done', issues: diagnosisIssues.map((issue) => ({ ...issue, fixable: false })), fixed: [] } })
    expect(html).toContain('查看处理方法')
    expect(html).not.toContain('立即修复')
  })

  it('remembers a solved article and does not ask when feedback goes nowhere', () => {
    expect(renderArticle({ solvedArticleIds: ['api-key'] })).toContain('感谢反馈')
    const silent = renderArticle({ onMarkSolved: undefined })
    expect(silent).not.toContain('已解决')
    expect(silent).toContain('联系客服')
  })

  it('stays usable when the article no longer exists', () => {
    expect(renderArticle({ articleId: 'removed', back: { label: '帮助与客服', onBack: doNothing } })).toMatch(/返回帮助与客服.*没有找到这个问题/)
  })
})
