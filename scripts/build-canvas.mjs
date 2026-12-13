// 桌面画布构建：登记第三方包名单（D97）和时间轴支持情况。
//
// canvas-v2/ 不碰（项目规矩、AGENTS.md T13）：配置照用画布那份，插件从这里以内联配置传进去，
// Vite 把它跟配置文件里的 plugins 接在一起；后台线程（图层抠图）那一半挂在 worker.plugins 上。
// 另由桌面标出真正包含时间轴合成器的构建。内核代码和来源清单不变。
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { createThirdPartyCollector } from './third-party-collector.mjs'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const canvasRoot = path.join(projectRoot, 'canvas-v2')
const thirdParty = createThirdPartyCollector({
  bundle: 'canvas',
  projectRoot,
  expectedOutDir: path.join('canvas-v2', 'dist'),
})

// 旧内核已有时间轴界面，但不跟踪纯剪辑改动，导出只复制首个源片。
// 只有成片模块和桌面编码器都实际进入当前版产物，宿主才开放这一组功能。
const desktopTimeline = {
  name: 'desktop-canvas-timeline',
  generateBundle(_options, bundle) {
    if (process.env.XINGMANG_RENDERER !== 'v2') return
    const modules = new Set(Object.values(bundle)
      .flatMap((entry) => entry.type === 'chunk' ? Object.keys(entry.modules) : [])
      .map((id) => id.replaceAll('\\', '/')))
    const includes = (file) => modules.has(path.join(projectRoot, file).replaceAll('\\', '/'))
    if (includes('canvas-v2/src/timeline/composition-export.ts')
      && includes('src/renderer-v2/features/video-studio/canvas-timeline/codecs.ts')) {
      this.emitFile({ type: 'asset', fileName: 'desktop-timeline-v1', source: '' })
    }
  },
}

await build({
  root: canvasRoot,
  configFile: path.join(canvasRoot, 'vite.config.ts'),
  plugins: [thirdParty.plugin, desktopTimeline],
  worker: { plugins: () => [thirdParty.workerPlugin()] },
})
