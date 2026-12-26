import { describe, expect, it } from 'vitest'
import { inventoryWindow, observation, ownProgram } from './fixtures.test-support'
import type { AgentObservation, AgentWindow } from './protocol'
import { checkTarget, inspectOperableWindow, type TargetRules } from './target-check'

const rules: TargetRules = { platform: 'win32', own: ownProgram, browsers: false }

function begin(window: AgentWindow = inventoryWindow()) {
  const found = inspectOperableWindow(window, rules)
  if (!found || !('target' in found)) throw new Error('expected an operable window')
  return found.target
}

function check(change: Partial<AgentObservation> = {}, action: Parameters<typeof checkTarget>[2] = { type: 'input', pointed: true }) {
  return checkTarget(begin(), observation(change), action, rules)
}

function withWindow(change: Partial<AgentWindow>) {
  return check({ window: inventoryWindow(change) })
}

describe('inspectOperableWindow', () => {
  it('offers ordinary programs and explains the blocked ones', () => {
    expect(inspectOperableWindow(inventoryWindow(), rules)).toMatchObject({ target: { windowId: '1001', signer: 'CN=Sample Software Ltd' } })
    expect(inspectOperableWindow(inventoryWindow({ executablePath: 'D:\\Alipay\\Alipay.exe' }), rules)).toEqual({ blocked: 'payment', group: 'payment' })
  })

  it('leaves out windows with administrator rights and programs it cannot identify', () => {
    expect(inspectOperableWindow(inventoryWindow({ elevated: true }), rules)).toBeNull()
    expect(inspectOperableWindow(inventoryWindow({ elevated: null }), rules)).toBeNull()
    expect(inspectOperableWindow(inventoryWindow({ signer: null, digest: null }), rules)).toBeNull()
  })
})

describe('checkTarget', () => {
  it('passes when the allowed window is in front and nothing covers the spot', () => {
    expect(check()).toEqual({ ok: true })
    expect(check({}, { type: 'look' })).toEqual({ ok: true })
  })

  it('stops on a locked screen, an administrator prompt or an unknown state', () => {
    for (const session of ['locked', 'secure-desktop', 'unknown'] as const) expect(check({ session }), session).toMatchObject({ ok: false, code: 'blocked_session' })
  })

  it('stops when the window, the process or the program is no longer the same', () => {
    expect(withWindow({ windowId: '1002' })).toMatchObject({ code: 'target_gone' })
    expect(withWindow({ processId: 4201 })).toMatchObject({ code: 'target_gone' })
    expect(withWindow({ processStartedAt: '133700000000000001' })).toMatchObject({ code: 'target_changed' })
    expect(withWindow({ signer: 'CN=Someone Else' })).toMatchObject({ code: 'target_changed' })
    expect(withWindow({ signatureTrusted: false, digest: 'a'.repeat(64) })).toMatchObject({ code: 'target_changed' })
    expect(withWindow({ executablePath: 'D:\\Inventory\\other.exe' })).toMatchObject({ code: 'target_changed' })
  })

  it('stops on a blocked program even though the customer allowed the window', () => {
    expect(withWindow({ windowClass: 'ConsoleWindowClass' })).toEqual({ ok: false, code: 'blocked_app', blocked: 'system', group: 'terminal' })
    expect(withWindow({ elevated: true })).toMatchObject({ code: 'blocked_elevated' })
    expect(withWindow({ elevated: null })).toMatchObject({ code: 'blocked_elevated' })
  })

  it('stops on sensitive titles, pages, password boxes and file windows, also when only looking', () => {
    for (const action of [{ type: 'look' }, { type: 'input', pointed: false }] as const) {
      expect(check({ window: inventoryWindow({ title: '登录 - 进销存' }) }, action)).toMatchObject({ code: 'blocked_title', blocked: 'sign-in' })
      expect(check({ webAddress: 'https://cashier.alipay.com/' }, action)).toMatchObject({ code: 'blocked_title', blocked: 'payment' })
      expect(check({ passwordVisible: true }, action)).toMatchObject({ code: 'blocked_password' })
      expect(check({ passwordVisible: null }, action)).toMatchObject({ code: 'blocked_password' })
      expect(check({ fileDialog: true }, action)).toMatchObject({ code: 'file_dialog' })
    }
  })

  it('checks the small window in front as strictly as the main one', () => {
    const popup = (change: Partial<AgentWindow>) => check({ popup: inventoryWindow({ windowId: '1009', windowClass: '#32770', title: '提示', ...change }) })
    expect(popup({})).toEqual({ ok: true })
    expect(popup({ title: '请输入密码' })).toMatchObject({ code: 'blocked_title', blocked: 'sign-in' })
    expect(popup({ windowClass: 'wndclass_desked_gsk' })).toMatchObject({ code: 'blocked_app', group: 'terminal' })
    expect(popup({ processId: 9 })).toMatchObject({ code: 'target_covered' })
    expect(popup({ elevated: true })).toMatchObject({ code: 'blocked_elevated' })
    expect(popup({ elevated: null })).toMatchObject({ code: 'blocked_elevated' })
  })

  it('stops as soon as there is any web page, whatever the program is called', () => {
    for (const webAddress of ['https://erp.example.com/orders', 'http://127.0.0.1:8080/', 'app://main/index.html', 'about:blank', '']) {
      expect(check({ webAddress }, { type: 'look' }), webAddress).toMatchObject({ ok: false, blocked: 'system' })
    }
    // Whatever is wrong with the address, what the customer hears is that there is a page inside.
    for (const webAddress of ['https://erp.example.com/orders', 'app://main/index.html', '']) {
      expect(check({ webAddress }), webAddress).toEqual({ ok: false, code: 'blocked_app', blocked: 'system', group: 'browser' })
    }
    expect(withWindow({ windowClass: 'Chrome_WidgetWin_1' })).toMatchObject({ code: 'blocked_app', group: 'browser' })
  })

  it('keeps browsers out, and once they are let in still needs a readable, harmless address', () => {
    const chrome = inventoryWindow({ executablePath: 'D:\\Chrome\\chrome.exe', originalName: 'chrome.exe', productName: 'Google Chrome', description: 'Google Chrome', companyName: 'Google LLC', title: '订单' })
    expect(inspectOperableWindow(chrome, rules)).toEqual({ blocked: 'system', group: 'browser' })
    const open = { ...rules, browsers: true }
    const found = inspectOperableWindow(chrome, open)
    if (!found || !('target' in found)) throw new Error('expected an operable window')
    const at = (webAddress: string | null) => checkTarget(found.target, observation({ window: chrome, webAddress }), { type: 'look' }, open)
    expect(at('https://erp.example.com/orders')).toEqual({ ok: true })
    expect(at(null)).toMatchObject({ code: 'blocked_title', blocked: 'system' })
    expect(at('chrome://settings')).toMatchObject({ code: 'blocked_title', blocked: 'system' })
    expect(at('https://erp.example.com/login')).toMatchObject({ code: 'blocked_title', blocked: 'sign-in' })
  })

  it('does nothing while another window is in front', () => {
    for (const foreground of [null, { windowId: '1002', processId: 4200 }, { windowId: '1001', processId: 9 }]) {
      expect(check({ foreground })).toMatchObject({ code: 'target_not_foreground' })
      expect(check({ foreground }, { type: 'look' })).toMatchObject({ code: 'target_not_foreground' })
    }
    expect(check({ minimized: true })).toMatchObject({ code: 'target_not_foreground' })
  })

  it('does not click through the operation bar or anything else on top', () => {
    expect(check({ owner: { windowId: '77', processId: 500 } })).toMatchObject({ code: 'target_covered' })
    expect(check({ owner: null })).toMatchObject({ code: 'outside_window' })
    expect(check({ owner: null }, { type: 'input', pointed: false })).toEqual({ ok: true })
  })
})
