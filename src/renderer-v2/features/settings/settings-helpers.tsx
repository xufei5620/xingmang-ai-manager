import { BookOpen, Compass } from 'lucide-react'
import { Button, SettingRow } from '../../ui'
import { settingsItemLabel } from '../../registry/business'
import { shortcutTools } from '../../registry/tools'
import type { WindowOs } from '../app/window-os'
import { createLatestRequest, type LatestRequest } from '../../latest-request'
import type { V2Bridge } from '../../types'
import type { ClaudeToggleResult } from '../../../../electron/ipc-contract'
export type { ClaudeToggleResult }

export const settingsAutoSavedFlashMs = 1800

type AppSettings = Awaited<ReturnType<V2Bridge['getSettings']>>

/** 主进程说的「代理路由」是技术词，界面上换成「连接路径」「通过转发连接」，不出现「代理」。 */
export function proxySummaryText(summary: string): string {
  return summary.replaceAll('使用代理路由', '通过转发连接').replaceAll('代理路由', '连接路径')
}

/**
 * 快捷键弹窗里的键（v4 字表批09）：按这台电脑只写一种，Mac 写 ⌘，别的写 Ctrl。打开工具那一行
 * 按这台电脑上看得到的个数写（和 App 里快捷键本身读同一张表，registry/tools.ts 的 shortcutTools）。
 */
export function launchShortcutMeta(os: WindowOs): string {
  return `${os === 'mac' ? '⌘' : 'Ctrl'} 1–${shortcutTools(os).length}`
}

export function shortcutRows(os: WindowOs): Array<{ keys: string; label: string }> {
  const mod = os === 'mac' ? '⌘' : 'Ctrl'
  return [
    { keys: `${mod} K`, label: '搜索或跳转' },
    { keys: '/', label: '在有搜索框的页面里直接搜索' },
    { keys: `${mod} ,`, label: '打开设置' },
    { keys: launchShortcutMeta(os), label: '打开工具' },
    { keys: `${mod} + / ${mod} -`, label: '放大 / 缩小界面' },
    { keys: `${mod} 0`, label: '恢复自动缩放' },
    // 全屏在主进程 electron/platform/renderer-v2.ts 里接：Mac 是 ⌃⌘F，别的是 F11。
    { keys: os === 'mac' ? '⌃ ⌘ F' : 'F11', label: '全屏' },
    { keys: 'Esc', label: '关闭弹窗或菜单' },
  ]
}

/** 设置页顶上那句。找设置用左栏的「搜索设置」，这里不再教按 Ctrl K。 */
export const settingsPageLead = '改动会立即保存。'

export type ClaudeToggleNotice = { text: string; tone: 'ok' | 'warn' }
/** later：现在不是星芒在管 Claude Code 的配置（官方账号、没登录、自己填的密钥、还没配过），等下次星芒替它保存配置时一起写。 */
const claudeToggleLaterNotice: ClaudeToggleNotice = { text: '设置已记录，将在下次保存 Claude Code 配置时一并写入。', tone: 'ok' }

/**
 * 「点击关闭按钮时」里藏起窗口那一项。Mac 上没有「托盘」这个说法，星芒的图标在屏幕顶部的菜单栏里
 * （深查 TR-5、决定单 D30）；Windows、Linux 照旧。主进程关窗询问框那颗按钮是同一句（window-presentation.ts）。
 */
export function closeToTrayLabel(isMac: boolean): string {
  return isMac ? '收到菜单栏' : '缩到托盘'
}

/** 「点击关闭按钮时」下面那句说明（有地方放星芒图标时）。 */
export function closeToTrayNote(isMac: boolean, accelerationAvailable: boolean): string {
  if (isMac) return '收到菜单栏后，正在进行的安装会继续在后台运行'
  return accelerationAvailable
    ? '缩到托盘后，加速和正在进行的安装会继续在后台运行'
    : '缩到托盘后，正在进行的安装会继续在后台运行'
}

/**
 * 「开机自动启动」那句说明，系统状态读回来之前先摆的。读回来以后用主进程给的那句
 * （electron/platform/system-service.ts），Mac 上同样说菜单栏。
 */
export function launchAtLoginFallbackNote(isMac: boolean): string {
  return isMac
    ? '开机后在菜单栏中待命，不弹出窗口；开机后数分钟内不进行检测和更新，以免占用系统资源。需要时请点击屏幕顶部的星芒图标。'
    : '开机后在托盘中待命，不弹出窗口'
}

/**
 * 「发测试通知」交给系统以后那句（决定单 D68、深查 NT-6）。系统里把星芒的通知关了，大多不会报错
 * （Mac 上一般静默），所以不能再说「已发送」，叫客户没看到时去系统的通知设置里看。
 */
export const testNotificationHandedOffText = '测试通知已提交给系统。如未收到，请在系统通知设置中确认星芒的通知已开启。'
/** 那句旁边的按钮，打开哪一页由主进程定（electron/platform/system-service.ts 的 notificationSettingsTarget）。 */
export const openNotificationSettingsLabel = '打开系统通知设置'
/** 系统没让打开时补的那句，说法同检查页「没能打开网络设置」（network-settings-fix.ts）。 */
export const notificationSettingsUnavailableText = '无法打开系统通知设置，请在系统设置中找到「通知」。'
/** Windows、Mac 有能直接打开的系统通知设置页；Linux 各家桌面的设置程序不一样，不给按钮。 */
export function canOpenNotificationSettings(platform: string): boolean {
  return platform === 'windows' || platform === 'macos'
}

/**
 * 「仅允许 Claude Code 修改项目文件夹内的文件」拨完以后那句小提示（Fable 第二轮 Q6）。kept：Claude Code 自己的设置里
 * 客户写过这一项（星芒没写过），星芒不替他改，开关照样记下。
 */
export function claudeWriteBoundaryNotice(result: ClaudeToggleResult): ClaudeToggleNotice {
  if (result.applied === 'kept') return { text: '设置已记录。Claude Code 自身设置中已有此项，星芒未作修改。', tone: 'warn' }
  if (result.applied === 'later') return claudeToggleLaterNotice
  return { text: result.enabled ? '已开启，新打开的 Claude Code 将按此设置运行。' : '已关闭，新打开的 Claude Code 将不再限制文件修改范围。', tone: 'ok' }
}

/** 「Claude Code 提交代码时不署名」拨完以后那句小提示（同类对比 备选 6），说法同上。 */
export function claudeCommitAttributionNotice(result: ClaudeToggleResult): ClaudeToggleNotice {
  if (result.applied === 'kept') return { text: '设置已记录。Claude Code 自身设置中已有署名项，星芒未作修改。', tone: 'warn' }
  if (result.applied === 'later') return claudeToggleLaterNotice
  return { text: result.enabled ? '已开启，新打开的 Claude Code 提交代码时将不再署名。' : '已关闭，新打开的 Claude Code 提交代码时将照常署名。', tone: 'ok' }
}

/**
 * 设置页「版本更新」里的两个重来入口。两件事名字很像、做的事不一样：「新手引导」重走
 * 安装配置的四步引导，「界面导览」只是把首页上那几条操作提示再放一遍。
 */
export function OnboardingGuideRow({ openGuide }: { openGuide: () => void }) {
  return (
    <SettingRow
      title={settingsItemLabel('guide')}
      anchor="guide"
      description={null}
      control={
        <Button
          size="sm"
          icon={BookOpen}
          onClick={openGuide}
          testId="settings-start-guide"
        >
          再看一遍
        </Button>
      }
    />
  )
}

export function OnboardingTourRow({ replayTour }: { replayTour: () => void }) {
  return (
    <SettingRow
      title={settingsItemLabel('tour')}
      anchor="tour"
      description={null}
      control={
        <Button
          size="sm"
          icon={Compass}
          onClick={replayTour}
          testId="settings-replay-tour"
        >
          重看导览
        </Button>
      }
    />
  )
}

/**
 * 窗口回到前台重读「关闭窗口时」的请求纪元守卫（AGENTS.md T6）：既防连续两次 focus / visibilitychange 慢读盖快读，
 * 也防重读在途时用户改了设置并很快保存完（pending 已归零），慢旧的 getSettings() 回来把刚保存的新值盖回去。
 */
export function createCloseBehaviorRefresher(options: {
  request?: LatestRequest
  isVisible?: () => boolean
  isWriting: () => boolean
  getSettings: () => Promise<Pick<AppSettings, 'closeBehavior'>>
  applyCloseBehavior: (closeBehavior: AppSettings['closeBehavior']) => void
}) {
  const request = options.request ?? createLatestRequest()
  return {
    refresh(): Promise<void> {
      if (options.isVisible && !options.isVisible()) return Promise.resolve()
      if (options.isWriting()) return Promise.resolve()
      const current = request.begin()
      return options
        .getSettings()
        .then((latest) => {
          if (!current() || options.isWriting()) return
          options.applyCloseBehavior(latest.closeBehavior)
        })
        .catch(() => undefined)
    },
    invalidate(): void {
      request.invalidate()
    },
  }
}

/** 顶栏切深浅色后，降级分支（无平台桥或未读到平台状态时）把设置页缓存的 settings.theme 同步到最新值。 */
export function syncSettingsTheme<S extends { theme?: string }, T extends { settings: S }>(
  previous: T | null,
  theme: S['theme'] | undefined,
): T | null {
  if (!previous || theme === undefined || previous.settings.theme === theme) return previous
  return { ...previous, settings: { ...previous.settings, theme } }
}
