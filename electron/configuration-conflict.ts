// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).
import { uiPageNames } from './ui-page-names'

/**
 * 客户自己改过的设置跟当前账号的连接冲突（#2375 C3、G1，Codex 的见下面）。客户设过的值星芒不动，所以只能不写、告诉他：
 * - claudeCloudBackend：Claude Code 的 settings.json 里 env 开着改走云厂商的开关（workspace-config-overrides.ts 的
 *   claudePlatformSwitches）。地址和密钥都不再是当前账号的，首页却显示连好了，一问就要 AWS / Google 的凭据。
 * - grokModelList：Grok 的 config.toml 里 models.allowed_models 名单没有默认那一项。Grok 只用名单里的，请求发去
 *   客户自己的服务，文件里写的是当前账号。
 */
export type ConfigurationConflict = 'claudeCloudBackend' | 'grokModelList' | CodexConfigurationConflict

/**
 * Codex 的三种（#2375 CX2～CX4），都是客户自己写的、星芒不改，Codex 照这样也走不了当前账号：
 * - codexLegacyProfile：顶层写着 profile（旧写法的自选配置档），Codex 0.171 起整份配置不认，新建不了对话。
 * - codexModelCatalog：客户自己设的 model_catalog_json 指的文件不在、不是 JSON 或没有型号，Codex 起不来。
 * - codexUnmergeable：TOML 1.1 才有的写法，Codex 读得了、星芒合并不了；原来叫客户重置，会清掉他的设置。
 */
export type CodexConfigurationConflict = 'codexLegacyProfile' | 'codexModelCatalog' | 'codexUnmergeable'

/**
 * 首页卡片、引导页那一行和保存被拦下时都说这一句（yoyo 2026-12-15 同意「设置冲突提示」，「工具名按实际」）。
 * 主进程拦保存时抛它，渲染层照它显示，两边一个字不差。
 */
export function describeConfigurationConflict(tool: string): string {
  return `${tool} 里还有您自己改过的设置，会和当前账号的连接冲突，星芒未做改动。${uiPageNames().ownSettingsConflict}。`
}
