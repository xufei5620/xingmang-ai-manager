// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

/**
 * 这一包是哪个站的（yoyo 2026-12-03 选「两包」）：0.2.26 起每版出两套包，星芒站一套、历史站一套。
 * 两套的应用身份、名字、图标、安装文件名、Mac 签名证书都一样，一台电脑上只有一个星芒，装另一套直接覆盖；
 * 两套都能登两种账号，这一条不能拿掉：老的历史账号客户还挂在星芒站的更新清单上（0.2.25 及以前只认那一份）。
 *
 * 打包时由 XINGMANG_PACKAGE_SITE 定（electron-builder.config.cjs），写进包里 package.json 的
 * xingmangPackageSite。只有历史站那套写这一项：不加开关打出来的包跟以前一个字节都不差，主进程读不到就是星芒站。
 *
 * 历史站那套跟星芒站不一样的只有这几处默认值：登录框默认的账号来源、没登录时的客服、「打开下载页」和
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
 * 打开登录框时默认选哪个账号来源。历史站那套默认历史账号：yoyo 选「两包」时同意「登录默认星芒账号」
 * 在那套上不适用。缺省（星芒站那套、还没读到平台能力）= 星芒账号，旧行为。
 */
export function defaultAccountSiteIdFor(site: PackageSite | undefined): 'solov' | 'solov-api' {
  return site === 'api' ? 'solov-api' : 'solov'
}
