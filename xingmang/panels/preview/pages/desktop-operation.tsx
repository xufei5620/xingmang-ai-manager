import { useState } from 'react'
import { SampleDesktop } from '../../fixtures/SampleDesktop'
import { confirmOrders, enteredOrders, inventoryApp } from '../../fixtures/desktop-control'
import { OperationBar, OperationGlow, OperationPointer } from '../../pages/desktop-control/OperationOverlay'
import type { DesktopOperation } from '../../pages/desktop-control/types'
import { definePreviewPage, type PreviewContext } from '../preview-page'

const deepseek = { name: 'DeepSeek', logo: 'deepseek' } as const
const running: DesktopOperation = { status: 'running', progress: enteredOrders(12) }
const paused: DesktopOperation = { status: 'paused', progress: enteredOrders(12) }

function DesktopOperationPreview({ initial, context }: { initial: DesktopOperation; context: PreviewContext }) {
  const [operation, setOperation] = useState(initial)
  const { status } = operation
  const stop = () => context.notify({ text: '已停止操作' })
  return (
    <div className="xm-app" data-theme={context.theme} data-platform={context.platform}>
      <SampleDesktop dark={context.theme === 'dark'} done={operation.progress?.done ?? 0} field={status === 'confirming' ? 4 : 3} typing={status === 'running'} submitting={status === 'confirming'} onOpenXingmang={context.notYet}>
        {status !== 'paused' && <OperationGlow />}
        <OperationPointer logo="deepseek" left={status === 'confirming' ? 1206 : 902} top={226} faded={status === 'paused'} />
        <OperationBar
          operation={operation}
          provider={deepseek}
          appName={inventoryApp.name}
          onPause={() => setOperation(paused)}
          onResume={() => setOperation(running)}
          onStop={stop}
          onConfirm={stop}
        />
      </SampleDesktop>
    </div>
  )
}

export default definePreviewPage<DesktopOperation>({
  id: 'desktop-operation',
  place: 'window',
  data: running,
  scenarios: {
    电脑操控03_操作中: { data: running },
    电脑操控04_动鼠标自动暂停: { data: paused },
    电脑操控05_提交前确认: { data: confirmOrders },
    电脑操控_深色2_操作中: { theme: 'dark', data: running },
  },
  draw: (operation, context) => <DesktopOperationPreview initial={operation} context={context} />,
})
