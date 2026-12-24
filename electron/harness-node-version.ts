import { compareVersionNumbers, parseNodeReleaseVersion } from './versions'

// @deepseek-ai/dsh 0.3.0-rc.4 声明 ^24.22.3 || >=26.13.1。其他 CLI 仍沿用各自的要求。
export function supportsHarnessNode(version: string | null | undefined): boolean {
  if (!version) return false
  const parsed = parseNodeReleaseVersion(version.startsWith('v') ? version : 'v' + version)
  if (!parsed) return false
  return parsed[0] === 24
    ? compareVersionNumbers(parsed, [24, 22, 3]) >= 0
    : compareVersionNumbers(parsed, [26, 13, 1]) >= 0
}
