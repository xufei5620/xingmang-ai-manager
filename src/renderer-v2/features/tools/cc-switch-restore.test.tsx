import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { CcSwitchExitFirstDialog, CcSwitchRestoredDialog, ccSwitchExitFirstText, needsCcSwitchExitFirst, remindsAfterCcSwitchRestore } from './cc-switch-restore'

// yoyo 2026-12-13「CC四件全做」的「先退再恢复」：字照方案原文。
describe('restoring a tool CC Switch took over', () => {
  it('asks to quit CC Switch first only when it forwards the tool through itself', () => {
    expect(needsCcSwitchExitFirst({ ccSwitchLeftover: 'proxy' })).toBe(true)
    expect(needsCcSwitchExitFirst({ ccSwitchLeftover: 'provider' })).toBe(false)
    expect(needsCcSwitchExitFirst({})).toBe(false)
    expect(needsCcSwitchExitFirst(undefined)).toBe(false)
  })

  it('reminds after the restore only for the plain switch, and not right after quitting CC Switch', () => {
    expect(remindsAfterCcSwitchRestore({ ccSwitchLeftover: 'provider' }, false)).toBe(true)
    expect(remindsAfterCcSwitchRestore({ ccSwitchLeftover: 'provider' }, true)).toBe(false)
    expect(remindsAfterCcSwitchRestore({ ccSwitchLeftover: 'proxy' }, false)).toBe(false)
    expect(remindsAfterCcSwitchRestore(undefined, false)).toBe(false)
  })

  it('names the tool in the quit-first dialog and offers cancel or continue', () => {
    expect(ccSwitchExitFirstText('Claude Code')).toBe('Claude Code 目前通过 CC Switch 转发。CC Switch 退出时会再次修改设置，请先完全退出 CC Switch（包括托盘图标），再点击「继续恢复」。')
    const markup = renderToStaticMarkup(<CcSwitchExitFirstDialog name="Codex" onCancel={() => undefined} onContinue={() => undefined} />)
    expect(markup).toContain('请先退出 CC Switch')
    expect(markup).toContain('Codex 目前通过 CC Switch 转发。')
    expect(markup).toContain('cc-switch-exit-first-cancel')
    expect(markup).toContain('取消')
    expect(markup).toContain('cc-switch-exit-first-continue')
    expect(markup).toContain('继续恢复')
  })

  it('says the tool is back on the current account after a plain restore', () => {
    const markup = renderToStaticMarkup(<CcSwitchRestoredDialog onClose={() => undefined} />)
    expect(markup).toContain('已恢复为当前账号')
    expect(markup).toContain('之后如在 CC Switch 中再次切换，设置会再次被修改。如不再使用 CC Switch，建议将其退出。')
    expect(markup).toContain('知道了')
    expect(markup).not.toContain('请先退出 CC Switch')
  })
})
