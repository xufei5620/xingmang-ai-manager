import type { ToastMessage } from '../../../ui/Toast'

export function copyText(text: string, showToast: (message: ToastMessage) => void): void {
  void navigator.clipboard.writeText(text).then(
    () => showToast({ text: '已复制' }),
    () => showToast({ text: '复制失败，请手动选择后复制' }),
  )
}
