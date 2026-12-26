import fs from 'node:fs'
import path from 'node:path'

/**
 * 识别库在不在。库还没有加进依赖，也可以有的平台不带：缺了就当这块功能没开放，入口不显示。
 * 包名和各平台的对应关系跟 Orca 用的是同一套（vendor/orca/src/shared/speech/native-recognizer/transcribe-cpp-packages.json）。
 */

/** 接口是照这一版写的，换版本要连着 transcribe-engine.ts 一起核。 */
export const transcribePackageVersion = '0.6.0'

const nativePackages: Readonly<Record<string, string>> = {
  'win32-x64': '@transcribe-cpp/win32-x64-cpu-vulkan',
  'darwin-arm64': '@transcribe-cpp/darwin-arm64-metal',
  'darwin-x64': '@transcribe-cpp/darwin-x64-cpu',
  'linux-x64': '@transcribe-cpp/linux-x64-cpu-vulkan',
  'linux-arm64': '@transcribe-cpp/linux-arm64-cpu-vulkan',
}

/** 这台电脑要用到的四个包：接口、调用本机库的 koffi、koffi 自己的本机部分、识别库的本机部分。 */
export function speechEnginePackages(platform: string, arch: string): readonly string[] {
  const native = nativePackages[`${platform}-${arch}`]
  return native ? ['transcribe-cpp', 'koffi', `@koromix/koffi-${platform}-${arch}`, native] : []
}

function packageVersion(directory: string): string | null {
  try {
    const text = fs.readFileSync(path.join(directory, 'package.json'), 'utf8')
    const parsed = JSON.parse(text) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

/** 四个包都在、版本对得上才给出位置；差一个都是 null。 */
export function findSpeechEngine(candidates: readonly string[], platform: string, arch: string): string | null {
  const packages = speechEnginePackages(platform, arch)
  if (packages.length === 0) return null
  return candidates.find((directory) => packages.every((name) => {
    const version = packageVersion(path.join(directory, ...name.split('/')))
    return version !== null && (!name.includes('transcribe-cpp') || version === transcribePackageVersion)
  })) ?? null
}

/**
 * 只看软件自己带的那一份。装好的软件放在 resources 里：识别库是本机文件，系统读不了打成一包的
 * app.asar。不去全局或上级目录找，免得加载到别人放的同名库。
 */
export function speechEngineDirectories(options: { isPackaged: boolean, resourcesPath: string, appPath: string }): readonly string[] {
  return [path.join(options.isPackaged ? options.resourcesPath : options.appPath, 'node_modules')]
}
