function readSystem(userAgent: string): string | null {
  if (/iPhone/.test(userAgent)) return 'iPhone'
  if (/iPad/.test(userAgent)) return 'iPad'
  if (/Android/i.test(userAgent)) return '安卓手机'
  if (/Windows/.test(userAgent)) return 'Windows 电脑'
  if (/Macintosh|Mac OS X/.test(userAgent)) return 'Mac'
  if (/Linux|CrOS/.test(userAgent)) return 'Linux 电脑'
  return null
}

// 先认更具体的：Edge、微信、QQ 浏览器的标识里都带着 Chrome 和 Safari。
const browsers: ReadonlyArray<readonly [RegExp, string]> = [
  [/MicroMessenger/i, '微信'],
  [/\bQQBrowser\//, 'QQ 浏览器'],
  [/\bEdg(?:e|A|iOS)?\//, 'Edge'],
  [/\bOPR\//, 'Opera'],
  [/\b(?:Firefox|FxiOS)\//, 'Firefox'],
  [/\b(?:Chrome|CriOS)\//, 'Chrome'],
  [/\bSafari\//, 'Safari'],
]

/** 账号服务只给浏览器标识的原文，客户看不懂。认不出来就说“其他设备”，不猜。 */
export function describeLoginDevice(userAgent: string): string {
  const system = readSystem(userAgent)
  if (/\bxingmang-ai-manager\b/.test(userAgent)) return system ?? '星芒客户端'
  const browser = browsers.find(([pattern]) => pattern.test(userAgent))?.[1]
  if (system && browser) return `${system} · ${browser}`
  return system ?? browser ?? '其他设备'
}

/** 今年的不写年份。读不懂的时间不写。 */
export function describeLastActive(iso: string, now: Date): string {
  const at = new Date(iso)
  if (!iso || Number.isNaN(at.getTime())) return ''
  if (at.toDateString() === now.toDateString()) return '最近使用：今天'
  const day = `${at.getMonth() + 1} 月 ${at.getDate()} 日`
  return `最近使用：${at.getFullYear() === now.getFullYear() ? day : `${at.getFullYear()} 年 ${day}`}`
}
