import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { createThirdPartyCollector } from '../../scripts/third-party-collector.mjs'
import { largeTextPlugin } from './scripts/large-text'

const thirdParty = createThirdPartyCollector({
  bundle: 'panels-crash',
  projectRoot: fileURLToPath(new URL('../..', import.meta.url)),
  expectedOutDir: 'dist-panels',
  renderer: '1.0',
})

// 整个界面画不出来时换上的那一页，单独构建一次：跟主界面放进同一次构建，React 和按钮会被抽进公用脚本，
// 那个文件坏了两边一起打不开。排在 vite.config.ts 后面跑，不清目录。
export default defineConfig({
  root: fileURLToPath(new URL('./host', import.meta.url)),
  base: './',
  plugins: [react(), thirdParty.plugin],
  worker: { plugins: () => [thirdParty.workerPlugin()] },
  css: { postcss: { plugins: [largeTextPlugin()] } },
  build: {
    outDir: fileURLToPath(new URL('../../dist-panels', import.meta.url)),
    emptyOutDir: false,
    assetsInlineLimit: 0,
    sourcemap: false,
    modulePreload: { polyfill: false },
    rolldownOptions: { input: fileURLToPath(new URL('./host/crash.html', import.meta.url)) },
  },
})
