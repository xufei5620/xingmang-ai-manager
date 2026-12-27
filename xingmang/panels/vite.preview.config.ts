import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { largeTextPlugin } from './scripts/large-text'

// 1.0 新界面的离线预览，只用示例数据；产物写进 dist-panels-preview，与正式 dist-panels 隔离。
export default defineConfig({
  root: fileURLToPath(new URL('./preview', import.meta.url)),
  base: './',
  plugins: [react()],
  css: { postcss: { plugins: [largeTextPlugin()] } },
  build: {
    outDir: fileURLToPath(new URL('../../dist-panels-preview', import.meta.url)),
    emptyOutDir: true,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
  server: { host: '127.0.0.1', port: 5183, strictPort: true, fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] } },
})
