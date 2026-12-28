import os from 'node:os'
import path from 'node:path'

/** 导出时只在主进程里拿来匹配，不把原值放进报告或返回给页面。 */
export function readReportIdentityNames(): string[] {
  const names = [os.hostname(), path.basename(os.homedir())]
  try {
    names.push(os.userInfo().username)
  } catch {
    // 有的 Linux 账号在用户表里查不到，目录名那一份还在。
  }
  return names
}
