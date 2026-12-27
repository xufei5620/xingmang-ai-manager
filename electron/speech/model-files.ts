import { desktopPackageBucketOrigin } from '../desktop-package-bucket'

/**
 * 语音包里的两个文件。大小和 SHA-256 写死在这里，下载完、每次加载前都按这两个数核。
 * scripts/sync-speech-models-cos.cjs 照同一份数字把它们搬进存储桶，换模型两边一起改，目录也换下一个号。
 *
 * - SenseVoiceSmall：听写用的模型，FunASR 出品，FunASR Model License v1.1。许可要求写明来源和作者、
 *   保留模型名字，文件名不要改成别的。
 * - Silero VAD：判断有没有人在说话，MIT。
 */
export interface SpeechModelFile {
  readonly name: string
  readonly bytes: number
  readonly sha256: string
}

export const speechVoiceModel: SpeechModelFile = {
  name: 'SenseVoiceSmall-Q8_0.gguf',
  bytes: 252_684_608,
  sha256: '6c759ee4c9748c9b3f7a5a60ca74f0f7e685fb9d45d1378fce7cfd62f59adf29',
}

export const speechDetectorModel: SpeechModelFile = {
  name: 'silero-vad-v6.2-F32.gguf',
  bytes: 1_241_056,
  sha256: '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6',
}

/** 小的在前：大的下完时整个语音包就齐了。 */
export const speechModelFiles: readonly SpeechModelFile[] = [speechDetectorModel, speechVoiceModel]

/** 存储桶里放这两个文件的目录。desktop-package-bucket.ts 的 validateDesktopBucketUrl 只放行写在它名单里的目录。 */
const bucketDirectory = 'xingmang/offline/speech/1'

export function speechModelUrl(file: SpeechModelFile): string {
  return `${desktopPackageBucketOrigin}/${bucketDirectory}/${file.name}`
}
