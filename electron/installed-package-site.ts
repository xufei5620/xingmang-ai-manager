import { resolvePackageSite } from './package-site'

// 主进程在登录前也要认得当前安装包。与 main.ts 同源，不从旧日志、备份或工具配置推断站点。
const metadata: { xingmangPackageSite?: unknown } = require('../package.json')
export const installedPackageSite = resolvePackageSite(metadata.xingmangPackageSite)
