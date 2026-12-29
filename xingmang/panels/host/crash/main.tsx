import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../../styles/index.css'
import { reportUiFailure } from '../report-failure'
import { HostCrashPage, readCrashAddress } from './HostCrashPage'

const root = document.getElementById('xm-root')
if (!root) throw new Error('缺少界面挂载点')
// 故障页不启动设置服务，第一屏和稍后显示的操作按钮都要用上这三项。
const address = readCrashAddress(window.location.search)
if (address.highContrast) document.documentElement.dataset.highContrast = 'true'
if (address.largeText) document.documentElement.dataset.largeText = 'true'
if (address.reducedMotion) document.documentElement.dataset.reducedMotion = 'true'
createRoot(root, { onUncaughtError: (error) => reportUiFailure('crash', error) }).render(<StrictMode><HostCrashPage address={address} /></StrictMode>)
