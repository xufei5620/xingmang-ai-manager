import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TutorialIllustrationId } from '../../registry/tutorials'
import { TutorialIllustration } from './TutorialIllustration'

// Record 漏键或多键都是编译错，新加一张示意图不会悄悄躲过下面的文案检查。
const everyIllustration: Record<TutorialIllustrationId, true> = {
  'desktop-home': true,
  'desktop-install': true,
  'desktop-config': true,
  'desktop-project': true,
  'desktop-message': true,
  home: true,
  account: true,
  install: true,
  config: true,
  launch: true,
  chat: true,
  canvas: true,
  extensions: true,
  skills: true,
  plugins: true,
  backup: true,
  health: true,
}

function renderedText(kind: TutorialIllustrationId): string {
  // aria-label 读屏会念出来，和看得见的字一样算客户读到的文案。
  const markup = renderToStaticMarkup(<TutorialIllustration kind={kind} />)
  const label = /aria-label="([^"]*)"/.exec(markup)?.[1] ?? ''
  return `${label} ${markup.replace(/<[^>]+>/g, ' ')}`
}

describe('tutorial illustrations', () => {
  it.each(Object.keys(everyIllustration) as TutorialIllustrationId[])('keeps technical words out of the %s illustration', (kind) => {
    const text = renderedText(kind)
    expect(text).not.toMatch(/npm|PATH|TOML|环境变量/i)
    expect(text.replace(/(Codex|Grok) CLI/g, '')).not.toMatch(/CLI/)
  })

  // Gemini CLI 已下线（yoyo 2026-10-14），示意图上的工具选项也不能再画出它。
  it.each(Object.keys(everyIllustration) as TutorialIllustrationId[])('never draws the retired Gemini CLI in the %s illustration', (kind) => {
    expect(renderedText(kind)).not.toContain('Gemini')
  })

  // #1399 起聊天输入框底部只有模式和模型，没有分组按钮。
  it('draws the chat compose bar without a group menu', () => {
    expect(renderedText('chat')).not.toContain('分组')
  })

  it('names the runtimes the way the home runtime card lists them', () => {
    expect(renderedText('install')).toContain('Node.js · Python')
  })
})

describe('tutorial illustrations in the history package', () => {
  function heading(kind: TutorialIllustrationId, packageSite?: 'xm' | 'api'): string {
    return /<strong>([^<]*)<\/strong>/.exec(renderToStaticMarkup(<TutorialIllustration kind={kind} packageSite={packageSite} />))?.[1] ?? ''
  }

  it('asks the history customer to sign in with the history account', () => {
    expect(heading('account', 'api')).toBe('先登录您的历史账号')
    expect(renderToStaticMarkup(<TutorialIllustration kind="account" packageSite="api" />)).not.toContain('星芒账号')
  })

  it('keeps the Xingmang package, and a package not read yet, on the Xingmang account', () => {
    expect(heading('account', 'xm')).toBe('先登录您的星芒账号')
    expect(heading('account')).toBe('先登录您的星芒账号')
  })

  it.each((Object.keys(everyIllustration) as TutorialIllustrationId[]).filter((kind) => kind !== 'account'))('draws the %s illustration the same in both packages', (kind) => {
    expect(renderToStaticMarkup(<TutorialIllustration kind={kind} packageSite="api" />)).toBe(renderToStaticMarkup(<TutorialIllustration kind={kind} />))
  })
})
