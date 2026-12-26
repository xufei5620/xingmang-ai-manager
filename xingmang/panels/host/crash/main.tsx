import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../../styles/index.css'
import { reportUiFailure } from '../report-failure'
import { HostCrashPage } from './HostCrashPage'

const root = document.getElementById('xm-root')
if (!root) throw new Error('缺少界面挂载点')
createRoot(root, { onUncaughtError: (error) => reportUiFailure('crash', error) }).render(<StrictMode><HostCrashPage search={window.location.search} /></StrictMode>)
