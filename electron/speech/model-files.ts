import { desktopPackageBucketOrigin } from '../desktop-package-bucket'

/**
 * 语音包里的两个文件。大小和 SHA-256 写死在这里，下载完、每次加载前都按这两个数核。
 * 换模型就改这张表；许可和来源在 changes 分片和“开源许可”里另有一份，要一起改。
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

/**
 * 待定：语音包还没放进星芒的存储桶，放在桶里哪个目录也没定。为空时整个听写回报“没开放”，入口不显示。
 *
 * 放好以后把目录填在这里（例如 `xingmang/offline/speech/1`，两个文件放在它下面，名字照上面的表），
 * 并在 desktop-package-bucket.ts 的 validateDesktopBucketUrl 允许的目录里加上 `speech`，
 * model-files.test.ts 会核对这两处对得上。
 */
export const speechModelBucketDirectory: string | null = null

export function speechModelUrl(file: SpeechModelFile, bucketDirectory: string): string {
  return `${desktopPackageBucketOrigin}/${bucketDirectory}/${file.name}`
}
