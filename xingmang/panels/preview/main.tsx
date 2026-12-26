import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../styles/index.css'
import { reportCaughtError } from './BrokenPage'
import { PreviewApp } from './PreviewApp'
import { scenarios } from './scenarios'

declare global {
  interface Window {
    /** 做好了哪些画面，给比对脚本看。 */
    xingmangScenarioNames?: ReadonlyArray<string>
  }
}

window.xingmangScenarioNames = Object.keys(scenarios)

const root = document.getElementById('xm-root')
if (!root) throw new Error('缺少界面挂载点')
createRoot(root, { onCaughtError: reportCaughtError }).render(<StrictMode><PreviewApp /></StrictMode>)
