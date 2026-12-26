import type { PreviewScenario } from './scenarios'

export const diagnosisScenarios = {
  检测修复1_检测中: { startId: 'diagnosis', support: { runningAt: 9 } },
  检测修复2_需要处理: { startId: 'diagnosis' },
  检测修复3_已修复: { startId: 'diagnosis', support: { allFixed: true } },
  检测修复_深色: { startId: 'diagnosis', theme: 'dark' },
} satisfies Readonly<Record<string, PreviewScenario>>
