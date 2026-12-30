import type { PackageUi } from '../package-ui'

/**
 * 1.0 的手机遥控给不给用。代码写好了，还没拿真的飞书、微信在手机上试过，先不给客户看：
 * 照新手引导预览那样（main.ts 的 XINGMANG_ONBOARDING_PREVIEW），只有从源码跑、又写了这个环境变量才打开，装好的星芒里打不开。
 * 试过以后改这一处就行：组装和主程序按同一个开关决定。
 */
export function isRemoteControlOffered(packaged: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return !packaged && env.XINGMANG_REMOTE_CONTROL_PREVIEW === '1'
}

export type RemoteControlMode = 'classic' | 'current' | 'paused'

/** 1.0 安装版没有管理入口时，两套都停。只有从源码运行才保留未开预览时的经典遥控。 */
export function resolveRemoteControlMode(ui: PackageUi, packaged: boolean, env: NodeJS.ProcessEnv = process.env): RemoteControlMode {
  if (ui === 'classic') return 'classic'
  if (isRemoteControlOffered(packaged, env)) return 'current'
  return packaged ? 'paused' : 'classic'
}

/** 新遥控只从自己的页面开。旧的绑定齐全，也不能让托盘多出一个开启入口。 */
export function resolveRemoteTrayState(mode: RemoteControlMode, on: boolean, ready: boolean) {
  return { remoteControlOn: mode !== 'paused' && on, remoteControlReady: mode === 'classic' && ready }
}
