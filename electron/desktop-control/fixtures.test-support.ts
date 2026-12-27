import type { OwnProgram } from './blocked-programs'
import type { AgentControl, AgentObservation, AgentWindow, DialogLine } from './protocol'

export const ownProgram: OwnProgram = { installDirectory: 'D:\\Apps\\XingMang', bundleIdPrefix: 'com.xingmang.' }

export function inventoryWindow(change: Partial<AgentWindow> = {}): AgentWindow {
  return {
    windowId: '1001', processId: 4200, processStartedAt: '133700000000000000',
    executablePath: 'D:\\Inventory\\inventory.exe', bundleId: null, signer: 'CN=Sample Software Ltd', signatureTrusted: true, digest: null,
    originalName: 'inventory.exe', productName: '进销存', description: '进销存管理', companyName: '示例软件',
    windowClass: 'WindowsForms10.Window.8', title: '出库单 - 进销存', bounds: { x: 100, y: 80, width: 1200, height: 800 }, elevated: false,
    ...change,
  }
}

export function control(change: Partial<AgentControl> = {}): AgentControl {
  return { ref: 'e12', depth: 2, role: 'button', name: '保存', value: null, enabled: true, focused: false, bounds: { x: 900, y: 700, width: 80, height: 32 }, ...change }
}

/** What a dialog says in so many words, on nothing but a piece of text. */
export function says(text: string): readonly DialogLine[]
export function says(text: string | null): readonly DialogLine[] | null
export function says(text: string | null): readonly DialogLine[] | null {
  return text === null ? null : text ? [{ from: 'said', text }] : []
}

export function observation(change: Partial<AgentObservation> = {}): AgentObservation {
  return {
    kind: 'observation', window: inventoryWindow(), popup: null,
    foreground: { windowId: '1001', processId: 4200 }, owner: { windowId: '1001', processId: 4200 },
    session: 'unlocked', passwordVisible: false, fileDialog: false, minimized: false, webAddress: null,
    control: control(), around: null, unnamedBetween: false, aroundUnread: false, row: null, rowDigest: null, focused: null, dialog: null, dialogUnread: false, controlInDialog: false, controlInTitleBar: false, focusedInDialog: false,
    ...change,
  }
}
