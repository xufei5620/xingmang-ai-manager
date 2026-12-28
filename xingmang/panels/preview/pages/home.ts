import type { PreviewPage } from '../preview-page'
import { sampleNews } from '../../fixtures/shell'
import { monday, weekday } from '../sample-scenes'

/** 首页由 PreviewApp 直接画，这里只登记画面。 */
const home: PreviewPage = {
  id: 'home',
  place: 'main',
  scenarios: {
    首页1_首页: { scene: monday },
    首页2_选择厂商: { scene: monday, open: '切换 AI，当前：DeepSeek' },
    首页3_公告: { scene: monday, dialog: 'announcement' },
    首页4_账号菜单: { scene: monday, open: 'Alex 的账号' },
    首页5_消息: { scene: monday, panel: 'messages' },
    首页6_搜索: { scene: monday, dialog: 'search' },
    首页7_新建对话: { scene: monday, dialog: 'new-conversation' },
    首页8_更换背景: { scene: { ...weekday, scene: 'kites' }, open: '更换背景' },
    首页9_选择城市: { scene: { ...weekday, scene: 'kites' }, open: ['更换背景', '杭州'] },
    顶部栏1_公告: { scene: monday, news: sampleNews },
    顶部栏2_公告和更新: { scene: monday, news: sampleNews, updateVersion: '1.0.1' },
    顶部栏3_公告和更新_深色: { theme: 'dark', scene: { ...monday, time: 'night' }, news: sampleNews, updateVersion: '1.0.1' },
    首页_深色: { theme: 'dark', scene: { ...monday, time: 'night' } },
    首页背景_1周一_折纸鸟: { scene: monday },
    首页背景_2周二_纸飞机: { scene: { ...weekday, scene: 'paper-planes' } },
    首页背景_3周三_白鹤: { scene: { ...weekday, scene: 'cranes' } },
    首页背景_4周四_纸鸢: { scene: { ...weekday, scene: 'kites' } },
    首页背景_5周五_晚霞: { scene: { ...weekday, scene: 'sunset' } },
    首页背景_6周六_热气球: { scene: { ...weekday, scene: 'balloons' } },
    首页背景_7周日_日出: { scene: { ...weekday, scene: 'sunrise' } },
    首页背景_时间1清晨: { scene: { ...weekday, scene: 'cranes', time: 'dawn' } },
    首页背景_时间2傍晚: { scene: { ...weekday, scene: 'kites', time: 'dusk' } },
    首页背景_时间3夜晚: { scene: { ...weekday, scene: 'origami-birds', time: 'night' } },
    首页背景_天气1雨: { scene: { ...weekday, scene: 'paper-planes', weather: 'rain' } },
    首页背景_天气2雪: { scene: { ...weekday, scene: 'balloons', weather: 'snow' } },
    首页背景_节日1圣诞: { scene: { ...weekday, scene: 'kites', time: 'night', festival: 'christmas' } },
    首页背景_节日2元旦: { scene: { ...weekday, scene: 'kites', time: 'night', festival: 'new-year' } },
    首页背景_节日3春节: { scene: { ...weekday, scene: 'sunset', time: 'night', festival: 'spring-festival' } },
    首页背景_节日4中秋: { scene: { ...weekday, scene: 'sunset', time: 'night', festival: 'mid-autumn' } },
    首页背景_深色1周六: { theme: 'dark', scene: { ...weekday, scene: 'balloons', time: 'night' } },
    首页背景_深色2圣诞: { theme: 'dark', scene: { ...weekday, scene: 'paper-planes', time: 'night', festival: 'christmas' } },
    菜单_模型: { scene: monday, open: '模型' },
    菜单_思考强度: { scene: monday, open: '思考强度' },
    菜单_权限: { scene: monday, open: '权限' },
    菜单_添加内容: { scene: monday, open: '添加内容' },
    菜单_工作文件夹: { scene: monday, open: ['添加内容', '工作文件夹'] },
    菜单_使用技能: { scene: monday, open: ['添加内容', '使用技能'] },
    菜单_上下文: { scene: monday, open: '上下文窗口' },
    菜单_语音输入: { scene: monday, open: '语音输入' },
    菜单_正在听写: { scene: monday, voice: { status: 'listening', elapsedSeconds: 0 }, text: '将' },
    输入_附件: {
      scene: monday,
      text: '你好',
      folderId: 'pottery',
      attachments: [
        { id: 'timetable', name: '上课时间表.xlsx', icon: 'table-2' },
        { id: 'studio', name: '工作室照片.jpg', icon: 'image', image: true },
      ],
    },
  },
}

export default home
