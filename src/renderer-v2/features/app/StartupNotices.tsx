import { useState, type ReactNode } from 'react'
import { Button, Notice } from '../../ui'
import type { StartupCheckId, StartupNotice, StartupNoticeAction } from './startup-notice'

/**
 * 角落里同时摊开几张。升级后第一次开机，「已更新」「设置已补齐」「环境检查」「维护」
 * 能一起来，全摊开时 1366×768 的屏幕第四张就出了底边，最后那张的按钮点不到。
 * 以前摊开两张，0.2.24 装机时「匿名使用情况」和「已更新」两张叠起来，盖住了首页的
 * 工具卡和最近记录（yoyo 11-18）。现在一次只摊开一张，其余折成一行「还有 N 条提示」，
 * 点掉这张下一张顶上来。
 */
export const STARTUP_NOTICE_VISIBLE_LIMIT = 1

/**
 * 一次只摊开一张时先给哪张：要选显示方式的排最前（显示已经换了，不选就一直挂着），
 * 然后是出了事要他知道的，再是有空看一眼的，再是纯告知、「知道了」就完的；登录后说一次的
 * 错误报告、使用统计两张告知卡排最后：它们不急，客户刚更新完先告诉他「已更新」。
 * 写成无缺省的 Record：新增一种提示时编译器会逼着给它排个位置。
 */
const startupNoticeRank: Record<StartupCheckId, number> = {
  'display-compat': 0,
  'display-relaunch': 0,
  'crash-reporting': 4,
  'usage-stats': 4,
  'unexpected-exit': 1,
  // 界面刚中断过、自动回到原页面：跟「星芒意外退出」同一档，先告诉他东西没丢。
  'renderer-recovered': 1,
  'vault-recovered': 1,
  'settings-save': 1,
  // Codex 有个对话一直发不出去：客户这会儿正卡着，先说。
  'codex-payload': 1,
  diagnostics: 2,
  update: 2,
  appearance: 2,
  // 开着的 Claude Desktop 要重开一次才用上改好的设置，比纯告知的「已更新」先说。
  'claude-desktop-repaired': 2,
  // 换了线路、开着的工具要重开才走新线路：和上面一样是要客户动一下手的。
  'route-restart': 2,
  // 失效的代理让 Codex 桌面端连不上：同开机环境检查那一档，要客户去检查页点一下。
  'closed-proxy': 2,
  updated: 3,
  'template-filled': 3,
}

/** 按上面的先后排；同一档里保持先来后到。 */
export function orderStartupNotices(notices: readonly StartupNotice[]): StartupNotice[] {
  return notices.map((notice, index) => ({ notice, index }))
    .sort((a, b) => startupNoticeRank[a.notice.id] - startupNoticeRank[b.notice.id] || a.index - b.index)
    .map((entry) => entry.notice)
}

/**
 * 启动期后台检查的坏消息挂在角落，不抢焦点、不吃点击、随手能关掉。容器本身
 * 不接收指针事件，否则它会挡住底下那一片按钮——这条提示存在的意义恰恰是不挡路。
 */
export function StartupNotices({ notices, onDismiss, onOpen, leading }: {
  notices: readonly StartupNotice[]
  onDismiss(id: StartupCheckId): void
  onOpen(id: StartupCheckId, action: StartupNoticeAction): void
  /**
   * 排在最前、始终摊开的几张（开机安装倒数、维护提示）：它们和启动检查一样不该挡路，
   * 所以共用这个角落；倒数卡关不掉也不能被折起来，所以不参与折叠，只按实际张数占位。
   */
  leading?: readonly ReactNode[]
}) {
  const [expanded, setExpanded] = useState(false)
  const pinned = leading ?? []
  if (!notices.length && !pinned.length) return null
  const ordered = orderStartupNotices(notices)
  // 最前面那几张也各占一个位置：它们和卡片挤的是同一块屏幕。
  const room = Math.max(0, STARTUP_NOTICE_VISIBLE_LIMIT - pinned.length)
  const hidden = Math.max(0, ordered.length - room)
  const shown = expanded || hidden === 0 ? ordered : ordered.slice(0, room)
  return <div className="v2-startup-notices" data-testid="startup-notices">
    <div className="v2-startup-notices-list" data-testid="startup-notices-list">
      {pinned}
      {shown.map((notice) => {
        const action = notice.action
        const secondary = notice.secondaryAction
        const body = notice.items?.length
          ? <>{notice.body}<ul className="v2-startup-notice-items">{notice.items.map((item, index) => <li key={index}>{item}</li>)}</ul></>
          : notice.body
        return <Notice key={notice.id} tone={notice.tone} title={notice.title} body={body}
          testId={`startup-notice-${notice.id}`}
          // 按钮本身就是「知道了」时不再放一个关闭叉：两颗做同一件事的按钮只会让人犹豫点哪个。
          // 二选一的提示也不放：关掉等于没选。
          onDismiss={secondary || (action && 'dismiss' in action) ? undefined : () => onDismiss(notice.id)}
          actions={action ? <>
            <Button size="sm" variant={secondary ? 'primary' : undefined} testId={secondary ? `startup-notice-${notice.id}-primary` : undefined} onClick={() => onOpen(notice.id, action)}>{action.label}</Button>
            {secondary && <Button size="sm" testId={`startup-notice-${notice.id}-secondary`} onClick={() => onOpen(notice.id, secondary)}>{secondary.label}</Button>}
          </> : undefined} />
      })}
    </div>
    {hidden > 0 && <Button size="sm" variant="ghost" testId="startup-notices-toggle" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : `还有 ${hidden} 条提示`}</Button>}
  </div>
}
