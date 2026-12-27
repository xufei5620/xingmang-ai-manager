import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { createThirdPartyCollector } from '../../scripts/third-party-collector.mjs'
import { largeTextPlugin } from './scripts/large-text'

const thirdParty = createThirdPartyCollector({
  bundle: 'panels',
  projectRoot: fileURLToPath(new URL('../..', import.meta.url)),
  expectedOutDir: 'dist-panels',
  renderer: '1.0',
})

// 1.0 新界面正式入口（M1-26a）：只编入 xingmang/panels/host/，绝不打包 preview、fixtures 或比对脚本。
export default defineConfig({
  root: fileURLToPath(new URL('./host', import.meta.url)),
  base: './',
  plugins: [react(), thirdParty.plugin],
  worker: { plugins: () => [thirdParty.workerPlugin()] },
  css: { postcss: { plugins: [largeTextPlugin()] } },
  build: {
    outDir: fileURLToPath(new URL('../../dist-panels', import.meta.url)),
    emptyOutDir: true,
    assetsInlineLimit: 0,
    sourcemap: false,
    modulePreload: { polyfill: false },
  },
})
