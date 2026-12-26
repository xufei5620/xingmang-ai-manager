import book from '../../assets/covers/book.webp'
import bug from '../../assets/covers/bug.webp'
import form from '../../assets/covers/form.webp'
import photo from '../../assets/covers/photo.webp'
import sheet from '../../assets/covers/sheet.webp'
import web from '../../assets/covers/web.webp'
import type { QuickStartItem } from './types'

const deepseek = { name: 'DeepSeek', logo: 'deepseek' } as const
const claudeCode = { name: 'Claude Code', logo: 'claude-code' } as const
const grok = { name: 'Grok', logo: 'grok' } as const
const codex = { name: 'Codex', logo: 'openai' } as const

/** 点了只把这句话填进输入框，不替客户发。 */
export const quickStartItems: ReadonlyArray<QuickStartItem> = [
  { id: 'report', title: '经营周报', icon: 'chart-column', prompt: '每周一汇总上周的订单、评价和同行价格，生成经营周报', coverUrl: sheet, helpers: [deepseek, claudeCode, grok, codex] },
  { id: 'website', title: '制作网页', icon: 'app-window', prompt: '制作一个陶艺课预约网页，支持在线选择时间', coverUrl: web, helpers: [grok, deepseek, claudeCode, codex] },
  { id: 'signup', title: '活动报名', icon: 'clipboard-list', prompt: '制作一份周末活动报名表，支持手机填写', coverUrl: form, helpers: [claudeCode, codex, deepseek] },
  { id: 'ledger', title: '记账工具', icon: 'wallet', prompt: '开发一个记账工具，支持每日记录和月度汇总', coverUrl: book, helpers: [claudeCode, codex, deepseek] },
  { id: 'photos', title: '整理照片', icon: 'images', prompt: '将相机照片按地点和时间重命名并归类', coverUrl: photo, helpers: [codex, deepseek, claudeCode] },
  { id: 'fix', title: '修复错误', icon: 'bug', prompt: '记账工具启动时闪退，请定位原因并修复', coverUrl: bug, helpers: [claudeCode, codex] },
]
