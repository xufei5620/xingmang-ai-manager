import path from 'node:path'
import { isRecord } from './input-guards'
import type { PackageUi } from './package-ui'
import { ensureSafeDataDirectory, readSafeUtf8FileSync, removeSafeDataFile, writeAtomicSafeUtf8File } from './safe-local-data'

export const UI_TRIAL_PREFERENCE_FILENAME = 'ui-trial-preference.json'

const UI_TRIAL_PREFERENCE_MAX_BYTES = 4096
const UI_TRIAL_PREFERENCE_LABEL = '界面切换偏好'

export function uiTrialPreferencePath(userDataDirectory: string): string {
  return path.join(userDataDirectory, UI_TRIAL_PREFERENCE_FILENAME)
}

export function parseUiTrialPreference(raw: string | null): PackageUi | null {
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null
  if (parsed.ui === 'classic' || parsed.ui === '1.0') return parsed.ui
  return null
}

/**
 * 同步读取试用界面偏好：文件缺失、损坏或存在非法重解析点时安全返回 null，绝不阻塞启动。
 */
export function readUiTrialPreferenceSync(userDataDirectory: string): PackageUi | null {
  try {
    const raw = readSafeUtf8FileSync(
      uiTrialPreferencePath(userDataDirectory),
      UI_TRIAL_PREFERENCE_LABEL,
      UI_TRIAL_PREFERENCE_MAX_BYTES,
    )
    return parseUiTrialPreference(raw)
  } catch {
    return null
  }
}

export async function writeUiTrialPreference(userDataDirectory: string, ui: PackageUi): Promise<void> {
  ensureSafeDataDirectory(userDataDirectory, '应用数据目录')
  const payload = `${JSON.stringify({ version: 1, ui })}\n`
  await writeAtomicSafeUtf8File(
    uiTrialPreferencePath(userDataDirectory),
    payload,
    UI_TRIAL_PREFERENCE_LABEL,
  )
}

export async function clearUiTrialPreference(userDataDirectory: string): Promise<void> {
  await removeSafeDataFile(
    uiTrialPreferencePath(userDataDirectory),
    UI_TRIAL_PREFERENCE_LABEL,
  )
}
