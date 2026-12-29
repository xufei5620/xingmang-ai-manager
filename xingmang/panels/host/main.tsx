import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../styles/index.css'
import { AccountLeaveContext } from '../app/account-leave'
import { ProblemReportingProvider } from '../app/ProblemReportingNotice'
import { SupportDraftProvider } from '../pages/account/SupportDraftWarning'
import { HostApp } from './HostApp'
import { readXingmangUiBridge } from './bridge'
import { HostSettingsSearch } from './settings/HostSettings'
import { reportUiFailure } from './report-failure'

const root = document.getElementById('xm-root')
if (!root) throw new Error('缺少界面挂载点')
// 一页坏了由 PageBoundary 接住；走到这里的是整个界面都画不出来。
const bridge = readXingmangUiBridge()
createRoot(root, { onUncaughtError: (error) => reportUiFailure('interface', error) }).render(
  <StrictMode>
    <ProblemReportingProvider>
      <SupportDraftProvider>
        <AccountLeaveContext value={{}}>
          <HostSettingsSearch account={bridge?.account}><HostApp bridge={bridge} /></HostSettingsSearch>
        </AccountLeaveContext>
      </SupportDraftProvider>
    </ProblemReportingProvider>
  </StrictMode>,
)
