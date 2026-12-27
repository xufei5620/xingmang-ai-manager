import { contextBridge } from 'electron'

// 作品、网页预览那两种窗口里的每个小框都会先跑这一段，单独进程的也跑。它只从网页里拿走用不到的接口，
// 什么都不给网页，也不跟主进程说话；加任何别的东西以前先看 AGENTS.md 的 I15。
contextBridge.executeInMainWorld({
  func: () => {
    const page = globalThis as { RTCPeerConnection?: unknown; webkitRTCPeerConnection?: unknown }
    delete page.RTCPeerConnection
    delete page.webkitRTCPeerConnection
  },
})
