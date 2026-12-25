import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../styles/index.css'
import { PreviewApp } from './PreviewApp'

const root = document.getElementById('xm-root')
if (!root) throw new Error('缺少界面挂载点')
createRoot(root).render(<StrictMode><PreviewApp /></StrictMode>)
