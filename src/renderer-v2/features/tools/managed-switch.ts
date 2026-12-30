import type { ToolPresentation } from './model'
import { uninstallPrompt, type UninstallPrompt, type UninstallTarget } from './uninstall-confirmation'

/**
 * 「改用星芒安装」要装哪一版（第三十一批 B）。首页的「更新到推荐版本」「更新」和新手引导
 * 都点名了版本；没点名的只有工具卡片「…」里的「重新安装」，那时和主进程不点名的安装落在同一处
 * （resolveCliInstallVersion：钉在推荐版本上装推荐版本，否则装最新版）。确认框要写出版本号，
 * 装下去的又必须正是写出来的那一版，所以在这里定下来、安装时点名交给主进程。最新版这次
 * 没查到时退回推荐版本；两样都没有就是 null，调用方照旧走普通安装（主进程会拒，原样报错）。
 */
export function managedSwitchVersion(
  tool: Pick<ToolPresentation, 'latestVersion' | 'versionAdvice'>,
  requested?: string,
): string | null {
  if (requested) return requested
  const advice = tool.versionAdvice
  if (advice?.pinned && advice.recommendedVersion) return advice.recommendedVersion
  return tool.latestVersion ?? advice?.recommendedVersion ?? null
}

export interface ManagedSwitchConfirmation extends UninstallPrompt {
  title: string
  okLabel: string
}

/** 旧快照没有可核对的目标，保留原来的确认文字。 */
export function managedSwitchConfirmation(version: string, target?: UninstallTarget): ManagedSwitchConfirmation {
  return {
    title: '是否改用星芒安装的 Claude Code？',
    ...(target ? uninstallPrompt(target, version) : {
      body: `本机的 Claude Code 由官方安装器安装，星芒无法直接更新。点击「改用星芒安装」后，星芒将先卸载原版本，再安装 ${version}。工具配置、账号数据和历史记录将保留，之后可在星芒中一键更新。`,
    }),
    okLabel: '改用星芒安装',
  }
}
