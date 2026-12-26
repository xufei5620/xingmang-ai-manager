import { useState } from 'react'
import { historySummary, invitedSummary, justJoinedSummary, nobodyYetSummary } from '../../fixtures/invite'
import { InvitePage, type InvitePageProps } from '../../pages/invite/InvitePage'
import { formatReward } from '../../pages/invite/reward'
import type { InviteState, InviteSummary, TransferOutcome, TransferRequest } from '../../pages/invite/types'
import { definePreviewPage, type PreviewContext } from '../preview-page'

interface InvitePreviewData extends Pick<InvitePageProps, 'justJoined' | 'initialBackground' | 'initialText' | 'initialTransfer'> {
  summary: InviteSummary
  /** 转入、复制、保存的请求都抛错。 */
  requestsFail?: boolean
}

function InvitePreview({ data: { summary: initialSummary, requestsFail, ...page }, context }: { data: InvitePreviewData; context: PreviewContext }) {
  const [summary, setSummary] = useState(initialSummary)
  const [balance, setBalance] = useState(128.5)
  const state: InviteState = { status: 'ready', summary }

  async function share(done: string): Promise<void> {
    if (requestsFail) throw new Error('no reply')
    context.notify({ text: done })
  }

  async function transfer(request: TransferRequest): Promise<TransferOutcome> {
    if (requestsFail) throw new Error('no reply')
    const moved = request.kind === 'all' ? summary.availableReward : request.amount
    setSummary({ ...summary, availableReward: summary.availableReward - moved })
    setBalance(balance + moved)
    context.notify({ text: `已转入 ${formatReward(moved)}` })
    return { status: 'done' }
  }

  return (
    <InvitePage
      {...page}
      back={context.back}
      dark={context.theme === 'dark'}
      name="Alex"
      balance={balance}
      state={state}
      onCopyCode={() => context.notify({ text: '邀请码已复制' })}
      onCopyLink={() => context.notify({ text: '邀请链接已复制' })}
      onCopyImage={() => share('图片已复制，可直接粘贴发送')}
      onSaveImage={() => share('图片已保存')}
      onImageFailed={(text) => context.notify({ text })}
      onTransfer={transfer}
      onTransferLost={() => context.notify({ text: '没收到结果，返利可能已经转入，请核对余额' })}
      onReload={context.notYet}
    />
  )
}

export default definePreviewPage<InvitePreviewData>({
  id: 'invite',
  place: 'main',
  overHero: true,
  data: { summary: invitedSummary },
  scenarios: {
    邀请好友1_首页: {},
    邀请好友2_新好友加入: { data: { summary: justJoinedSummary, justJoined: true } },
    邀请好友3_暂无邀请: { data: { summary: nobodyYetSummary } },
    邀请好友4_历史账号: { data: { summary: historySummary } },
    邀请好友5_更换背景和文字: { data: { summary: invitedSummary, initialBackground: { kind: 'scene', id: 'sunset' }, initialText: '周末一起来试试' } },
    邀请好友6_转入余额: { data: { summary: invitedSummary, initialTransfer: {} } },
    邀请好友6_转入余额_超出: { data: { summary: invitedSummary, initialTransfer: { text: '99', error: '不能超过可用返利' } } },
    邀请好友_请求没有结果: { data: { summary: invitedSummary, requestsFail: true } },
    邀请好友_深色: { theme: 'dark' },
  },
  draw: (data, context) => <InvitePreview data={data} context={context} />,
})
