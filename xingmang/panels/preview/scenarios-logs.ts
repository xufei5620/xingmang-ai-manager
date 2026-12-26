import type { PreviewScenario } from './scenarios'

export const logScenarios = {
  运行日志: { startId: 'logs', open: '竞品价格表：连接超时，已重试 3 次' },
} satisfies Readonly<Record<string, PreviewScenario>>
