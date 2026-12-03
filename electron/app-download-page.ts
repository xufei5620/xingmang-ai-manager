// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

/**
 * 星芒自己的安装包下载页。自动更新走不通（比如「必须更新」那层提示里下载一直失败）
 * 时，给用户一条手动下载的路。主进程外链白名单与渲染层都读这一条（I12 全等匹配），
 * 这个文件不许引入任何运行时依赖：渲染层也会打包它。
 */
import type { PackageSite } from './package-site'

export const appReleaseDownloadUrl = 'https://docs-new.solov.cc/guide/manager#download-installers'

/**
 * 历史站那套包（package-site.ts）的下载页：历史站教程页的同一节。历史站的包要从历史站自己的下载区装，
 * 去星芒站那边下到的是星芒站那套。
 */
export const apiSiteAppReleaseDownloadUrl = 'https://docs-sub.solov.cc/guide/manager#download-installers'

/** 这一包的「打开下载页」去哪：星芒站那套（缺省）照旧是 appReleaseDownloadUrl。 */
export function appReleaseDownloadUrlFor(site: PackageSite | undefined): string {
  return site === 'api' ? apiSiteAppReleaseDownloadUrl : appReleaseDownloadUrl
}
