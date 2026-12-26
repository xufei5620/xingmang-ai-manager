import type { PreviewScenario } from './scenarios'

export interface AppCenterScenario {
  /** 还没连邮箱时的几个数。 */
  withoutMail?: boolean
}

export const appCenterScenarios = {
  应用中心: { startId: 'apps' },
  应用中心_未连接邮箱: { startId: 'apps', appCenter: { withoutMail: true } },
  应用中心_添加作品: { startId: 'apps', open: '添加作品' },
  应用中心_深色: { startId: 'apps', theme: 'dark' },
} satisfies Readonly<Record<string, PreviewScenario>>
