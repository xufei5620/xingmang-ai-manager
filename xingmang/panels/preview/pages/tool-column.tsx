import { ToolPreview, type ToolScene } from '../../fixtures/ToolPreview'
import { longTalks, manyTalks, missingTalks, twinTalks } from '../../fixtures/tool-talks'
import { definePreviewPage } from '../preview-page'

export default definePreviewPage<ToolScene>({
  id: 'tool',
  place: 'main',
  // 左边没有“一个工具”这一项，亮的是它所在的历史对话。
  highlightId: 'history',
  insideApp: true,
  data: {},
  scenarios: {
    工具对话01_Codex: {},
    工具对话02_Claude_Code: { data: { tool: 'claude-code', activeId: 'orders-1' } },
    工具对话03_DeepSeek: { data: { tool: 'deepseek', activeId: 'orders-1' } },
    工具对话04_切换工具: { open: 'Codex' },
    工具对话05_新建对话: { data: { startingIn: 'orders' } },
    工具对话06_侧栏收起: { data: { collapsed: true } },
    工具对话07_按时间: { data: { order: 'time' } },
    工具对话08_搜索: { open: '搜索对话' },
    工具对话09_10个项目各30条: { data: { talks: manyTalks } },
    工具对话10_名称很长: { data: { talks: longTalks } },
    工具对话11_文件夹不可用: { data: { talks: missingTalks } },
    工具对话12_对话菜单: { open: '按供应商拆分明细，更多' },
    工具对话13_项目菜单: { open: '陶艺课网站，更多' },
    工具对话14_重命名: { open: ['合并订单与退货记录，更多', '重命名'] },
    工具对话15_从列表移除: { open: ['合并订单与退货记录，更多', '从列表移除'] },
    工具对话16_正在读取: { data: { status: 'loading' } },
    工具对话17_读取失败: { data: { status: 'failed' } },
    工具对话18_暂无对话: { data: { talks: { pinned: [], projects: [] }, startingIn: null } },
    工具对话19_深色: { theme: 'dark' },
    工具对话20_同名项目: { data: { talks: twinTalks } },
    工具对话21_新建时文件夹不可用: { data: { talks: missingTalks, startingIn: 'usb' } },
  },
  draw: (scene, { openFeatures, back, goTo, notify }) => <ToolPreview scene={scene} openFeatures={openFeatures} back={back} onShowAll={() => goTo('history')} onNotify={notify} />,
})
