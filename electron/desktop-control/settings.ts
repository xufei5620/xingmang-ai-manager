/**
 * 用户可能改主意的几件事，都在这一处（docs/1.0/20 第 11 节）。次数和时间上限在 operation-limits.ts。
 */
export const desktopControlChoices = {
  /** 第一版不操作浏览器：网址读得准不准要真机核过。改成 true 以后，网址那一层拦截照样在。 */
  browsers: false,
  /**
   * 带电脑操控的对话，Claude、Codex 自己在本机存的记录里会有窗口的图。照存，打开时跟客户说明。
   * 改成 false 就让这类对话不存，但也不能接着聊。
   */
  keepConversationRecords: true,
} as const
