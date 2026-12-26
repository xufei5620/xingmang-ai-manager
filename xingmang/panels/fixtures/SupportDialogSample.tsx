import { SupportDialog } from '../pages/help/SupportDialog'
import type { ToastMessage } from '../ui/Toast'
import { supportAccountLines, supportQrSample, supportReportSample, supportScreenshotSample } from './help'
import { changeSession, type SupportSession } from './support-session'

/** 帮助那几页共用的“联系客服”弹窗，示例动作都马上成功。只给离线预览用。 */
export function SupportDialogSample({ session, notify }: { session: SupportSession; notify(message: ToastMessage): void }) {
  if (!session.supportOpen) return null
  return (
    <SupportDialog
      sessionRevision={0}
      draft={session.draft}
      report={{ status: 'ready', data: supportReportSample }}
      accountLines={supportAccountLines}
      qrUrl={supportQrSample}
      onDraftChange={(change) => changeSession(({ draft }) => ({ draft: { ...draft, ...change } }))}
      onCaptureScreenshot={() => ({ ok: true, screenshot: supportScreenshotSample })}
      onCopyMessage={() => ({ ok: true, screenshotIncluded: true })}
      onCopyAccount={() => ({ ok: true })}
      onOpenConversation={() => ({ ok: true })}
      onClose={(unsent) => {
        changeSession(() => ({ supportOpen: false, draftKept: unsent }))
        if (unsent) notify({ text: '内容已保留', actionLabel: '继续编辑', onAction: () => changeSession(() => ({ supportOpen: true })) })
      }}
      onNotify={notify}
    />
  )
}
