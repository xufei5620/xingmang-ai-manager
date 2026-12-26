/**
 * 1.0 的手机遥控给不给用。代码写好了，还没拿真的飞书、微信在手机上试过，先不给客户看：
 * 照新手引导预览那样（main.ts 的 XINGMANG_ONBOARDING_PREVIEW），只有从源码跑、又写了这个环境变量才打开，装好的星芒里打不开。
 * 试过以后改这一处就行：组装那边和 main.ts 都问它。main.ts 也要问，不然新界面里经典那一套关了、这一套又看不见。
 */
export function isRemoteControlOffered(packaged: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return !packaged && env.XINGMANG_REMOTE_CONTROL_PREVIEW === '1'
}
