import type { InspirationCategory, InspirationItem } from '../pages/inspiration/types'
import bill from '../assets/inspiration/bill.webp'
import cal from '../assets/inspiration/cal.jpg'
import card from '../assets/inspiration/card.jpg'
import cardFull from '../assets/inspiration/card-full.webp'
import cat from '../assets/inspiration/cat.jpg'
import desk from '../assets/inspiration/desk.webp'
import fire from '../assets/inspiration/fire.jpg'
import game from '../assets/inspiration/game.jpg'
import head from '../assets/inspiration/head.jpg'
import hotel from '../assets/inspiration/hotel.jpg'
import music from '../assets/inspiration/music.jpg'
import port from '../assets/inspiration/port.webp'
import py from '../assets/inspiration/py.webp'
import road from '../assets/inspiration/road.jpg'
import sale from '../assets/inspiration/sale.webp'
import tao from '../assets/inspiration/tao.jpg'
import tune from '../assets/inspiration/tune.jpg'
import vision from '../assets/inspiration/vision.jpg'
import xmas from '../assets/inspiration/xmas.jpg'

/** 预览和用例用的示例，不进正式界面。 */
export const sampleInspirationCategories: ReadonlyArray<InspirationCategory> = [
  { id: 'year-end', label: '年末特辑' },
  { id: 'desk', label: '工作台' },
  { id: 'office', label: '办公' },
  { id: 'content', label: '内容创作' },
  { id: 'commerce', label: '电商经营' },
  { id: 'data', label: '数据分析' },
  { id: 'study', label: '学习' },
  { id: 'life', label: '生活' },
  { id: 'travel', label: '旅行' },
  { id: 'money', label: '理财' },
  { id: 'development', label: '开发' },
]

export const sampleInspirations: ReadonlyArray<InspirationItem> = [
  { id: 'card', title: '新年贺卡', categoryIds: ['year-end', 'content'], coverUrl: card, imageUrl: cardFull, imageRatio: 0.5625, prompt: '给[外婆]设计一张剪纸风格的新年贺卡，文字为“[新年吉祥，年年安康]”。', needs: [], favorite: false },
  { id: 'tao', title: '陶艺课预约', categoryIds: ['commerce', 'development'], coverUrl: tao, imageRatio: 0.5625, prompt: '制作[陶艺课]预约网页，支持选择[时间和人数]并在线付款。', needs: [], favorite: false },
  { id: 'head', title: '耳机详情图', categoryIds: ['commerce', 'content'], coverUrl: head, imageRatio: 0.5625, prompt: '为[这副橙色耳机]制作详情图，标注[续航 40 小时、218 克]，使用暖色光线。', needs: [], favorite: false },
  { id: 'cal', title: '羊年日历', categoryIds: ['year-end', 'content'], coverUrl: cal, imageRatio: 0.5625, prompt: '制作[2027 年]日历，采用[剪影和太阳]风格，每月一张。', needs: [], favorite: false },
  { id: 'vision', title: '2027 愿景板', categoryIds: ['year-end', 'life'], coverUrl: vision, imageRatio: 0.5625, prompt: '将[看海、学游泳、存款十万]制作成愿景板，使用相册中的照片。', needs: [], favorite: false },
  { id: 'desk', title: '我的工作台', categoryIds: ['desk', 'office'], coverUrl: desk, imageRatio: 0.5625, prompt: '制作个人工作台，显示[今日待办、会议和专注时长]。', needs: [], favorite: false },
  { id: 'tune', title: '听歌 App', categoryIds: ['development', 'content'], coverUrl: tune, imageRatio: 0.5625, prompt: '设计一款[音乐]手机 App，包含[歌单、播放、年度回顾]三个页面，使用[橙色和紫色]。', needs: [], favorite: false },
  { id: 'fire', title: '跨年烟花', categoryIds: ['year-end', 'content', 'development'], coverUrl: fire, imageRatio: 0.5625, prompt: '制作烟花网页，点击时绽放烟花并显示[林夏，新年快乐]。', needs: [], favorite: false },
  { id: 'hotel', title: '民宿主页', categoryIds: ['travel', 'commerce', 'development'], coverUrl: hotel, imageRatio: 0.5625, prompt: '为[洱海民宿]制作官网，支持查看房间、价格和在线预订。', needs: [], favorite: false },
  { id: 'road', title: '川西自驾', categoryIds: ['travel', 'life'], coverUrl: road, imageRatio: 0.5625, prompt: '规划[川西][6]天自驾路线，每天驾驶不超过[4 小时]，并在地图上标注。', needs: [], favorite: false },
  { id: 'cat', title: '猫咪表情包', categoryIds: ['content', 'life'], coverUrl: cat, imageRatio: 0.5625, prompt: '将[我家橘猫]制作成[9]张幽默风格的表情包。', needs: [], favorite: false },
  { id: 'music', title: '音乐节海报', categoryIds: ['content'], coverUrl: music, imageRatio: 0.5625, prompt: '设计[山河音乐节]海报，标注[6 月 20 日 江边草地]，采用复古唱片风格。', needs: [], favorite: false },
  { id: 'sale', title: '销售看板', categoryIds: ['data', 'commerce'], coverUrl: sale, imageRatio: 0.5625, prompt: '根据[上个月的订单]制作销售看板，展示每周销售额和退款情况。', needs: [], favorite: false },
  { id: 'bill', title: '记账本', categoryIds: ['desk', 'life', 'money'], coverUrl: bill, imageRatio: 0.5625, prompt: '制作手机记账工具，输入“[买菜 46.5 元]”即可记账，每月生成支出分析。', needs: [], favorite: false },
  { id: 'port', title: '个人网站', categoryIds: ['development', 'content'], coverUrl: port, imageRatio: 0.5625, prompt: '为[开发者林渡]制作深色风格的个人网站，展示[三个作品]。', needs: [], favorite: false },
  { id: 'game', title: '新春跑酷', categoryIds: ['year-end', 'development'], coverUrl: game, imageRatio: 0.5625, prompt: '制作跑酷小游戏，主角为[舞狮]，场景为[庙会]，速度逐渐加快。', needs: [], favorite: false },
  { id: 'xmas', title: '宠物圣诞卡', categoryIds: ['year-end', 'content', 'life'], coverUrl: xmas, imageRatio: 0.5625, prompt: '为[萨摩耶米粒]添加圣诞帽，制作圣诞贺卡。', needs: [], favorite: false },
  { id: 'py', title: 'Python 学习路线', categoryIds: ['study', 'development'], coverUrl: py, imageRatio: 0.5625, prompt: '为[零基础]学习者制定[90 天] Python 学习计划，包含一个实战项目。', needs: [], favorite: false },
]
