/**
 * 显示外面内容、或者跑第三方前端代码的隔离窗口，`webPreferences` 里都带上这一份。
 * 大小写要一字不差，改动会被 isolated-window.test.ts 拦下。
 */
export const isolatedWindowArguments: readonly string[] = Object.freeze(['--blink-settings=dnsPrefetchingEnabled=false'])
