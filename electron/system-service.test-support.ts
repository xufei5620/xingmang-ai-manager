import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import type { ProviderId } from './catalog'
import { createSystemService, type SystemServiceOptions } from './system-service'

// system-service*.test.ts 里 createSystemService 那一大段共用的夹具。那段原来全在
// system-service.test.ts 一个文件里，Windows 跑道上这一个文件就占 100~225 秒（12-15 量的
// 十二次，中位 147），分片没法把一个文件拆到两片，慢机器上一片就被它推到 15 分钟边上，
// 所以把那段按用例的主题搬成三个文件，每个文件仍包在同名的 describe('createSystemService')
// 里，用例的完整名字一条没变：
// - system-service.test.ts：设置读写、官方账号与 Console 密钥、查工具与 Git、验密钥，以及后面
//   其余的 describe
// - system-service.route-follow.test.ts：线路偏好、按选中的线路写配置、自动换线路跟着写
// - system-service.model-catalog.test.ts：保存进注入的目录、Codex 型号目录、开机换下架型号、
//   Claude Code 的备用型号和 /model 菜单

export const temporaryDirectories: string[] = []

// api.solov.cc(sub2api 站点)写进 CLI 配置的 base URL,按 relay-sites.ts 的
// solov-api 条目逐字抄写。故意不 import 那张表:测试要钉住的正是这四个取值,
// 从表里读回来就等于什么都没验。
export const sub2ApiProviderBaseUrls: Record<ProviderId, string> = {
  claude: 'https://api.solov.cc',
  codex: 'https://api.solov.cc/v1',
  grok: 'https://api.solov.cc/v1',
  gemini: 'https://api.solov.cc',
}

export function createService(options: SystemServiceOptions = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-system-service-'))
  temporaryDirectories.push(directory)
  return createSystemService(new AppSettingsStore(path.join(directory, 'settings.json'), directory), options)
}

/** 每个用例之后都要做的复原：时钟、mock、全局与环境变量的替身，以及用例建的临时目录。 */
export function resetSystemServiceTestState(): void {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}
