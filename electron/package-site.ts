// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

/**
 * 这一包是哪个站的（yoyo 2026-12-03 选「两包」）：0.2.27 起每版出两套包，星芒站一套、历史站一套。
 * 两套的应用身份、名字、图标、安装文件名、Mac 签名证书都一样，一台电脑上只有一个星芒，装另一套直接覆盖。
 *
 * 两套各自只认自己那一种账号（yoyo 2026-12-04：「星芒站就只能注册登录使用星芒站，历史站就只能注册登录历史站」，
 * 历史站那套只登录、不注册），两套互不提对方、互不引导（yoyo 同日：「后续两个软件分别只对应两个站点，相互之间不关联」）。
 * 老的历史账号客户还挂在星芒站的更新清单上（0.2.26 及以前只认那一份），第一次升级装上的一定是星芒站那套：本机存的是
 * 历史账号时，星芒站那套不恢复它的登录，欢迎页只说「本机之前登录的账号无法在本软件中使用」、请他登录星芒账号或联系客服，
 * 不提历史站、不给下载；记录照旧留在账号库里不删。
 *
 * 打包时由 XINGMANG_PACKAGE_SITE 定（electron-builder.config.cjs），写进包里 package.json 的
 * xingmangPackageSite。只有历史站那套写这一项：不加开关打出来的包跟以前一个字节都不差，主进程读不到就是星芒站。
 *
 * 除了认哪种账号，历史站那套跟星芒站不一样的只有这几处默认值：没登录时的客服、「打开下载页」和
 * Claude 桌面端「下载离线安装包」去的教程页、更新目录（打包时写进 app-update.yml，状态文件跟着它走，
 * 见 update-feed-route.ts、service-status.ts）。登录以后按账号走的那些照旧按账号走。
 */
export type PackageSite = 'xm' | 'api'

/**
 * 包里写的那一项认成哪个站。只认精确的 'api'：没写、写错一律当星芒站，也就是跟以前一样的那套行为。
 * 打包配置对开关本身是严格的（拼错就不出包），这里只防包里的值被认偏。
 */
export function resolvePackageSite(value: unknown): PackageSite {
  return value === 'api' ? 'api' : 'xm'
}

/**
 * 这一套包认的那一种账号：历史站那套只认历史账号，星芒站那套（缺省、还没读到平台能力）只认星芒账号。
 * 主进程拿它拦登录和开机恢复（realm-account-service.ts 的 accountSite），界面拿它定登录框和欢迎页。
 */
export function accountSiteFor(site: PackageSite | undefined): 'solov' | 'solov-api' {
  return site === 'api' ? 'solov-api' : 'solov'
}
