import type { PreviewPage } from '../preview-page'
import { monday } from '../sample-scenes'

/** 首页输入框上的两样：正在听写、带上了电脑操控。首页由 PreviewApp 直接画，这里只登记画面。 */
const composerExtras: PreviewPage = {
  scenarios: {
    语音输入1_正在听写: { scene: monday, voice: { status: 'listening', elapsedSeconds: 3 }, text: '将上周的订单按商品汇总，并生成' },
    语音输入2_麦克风未授权: { scene: monday, voice: { status: 'no-permission' }, open: '语音输入' },
    电脑操控01_从首页开启: { scene: monday, desktopControl: 'on', text: '将订单表格录入进销存' },
  },
}

export default composerExtras
