import type { AgentsDomainService, AgentToolId } from '../../../core/agents-contract'
import type { ToastMessage } from '../../ui/Toast'
import { readXingmangUiBridge, type UiDomainApi } from '../bridge'

function doNothing() {}

type AgentsApi = Pick<UiDomainApi<AgentsDomainService>, 'launch' | 'subscribe'>

export function untilLoginEnds(remove: () => void): () => void {
  return readXingmangUiBridge()?.account.subscribe((event) => {
    if (event.type === 'account-scope-reset' || event.type === 'session-expired') remove()
  }) ?? doNothing
}

// 打开先回「已受理」，真正的结果可能在切页以后才到。切换了对话，不能把上次的结果当成这次的。
const opening = new WeakMap<AgentsApi, Set<string>>()

const quietOpeningMs = 1_500

/** 打开前要核对安装好的文件，Mac 上刚装完的大软件可能要几十秒。一直没动静，客户会以为没点到。 */
function sayStillOpening(showToast: (message: ToastMessage) => void): void {
  showToast({ text: '正在打开，请稍候。第一次打开会慢一些。', until: untilLoginEnds })
}

/** 打开工具自己的软件，或者在终端里打开它的命令行。结果用提示条说。 */
export async function launchTool(agents: AgentsApi, toolId: AgentToolId, showToast: (message: ToastMessage) => void, conversationId?: string): Promise<void> {
  const input = conversationId === undefined ? { toolId } : { toolId, conversationId }
  const key = JSON.stringify(input)
  const pending = opening.get(agents) ?? new Set<string>()
  if (pending.has(key)) return sayStillOpening(showToast)
  opening.set(agents, pending)
  pending.add(key)

  const slow = setTimeout(() => sayStillOpening(showToast), quietOpeningMs)
  const unsubscribe = agents.subscribe((event) => {
    if (event.type === 'snapshot-changed' || event.type === 'change-cancelled' || event.toolId !== toolId || event.conversationId !== conversationId) return
    if (event.type === 'launch-cancelled') finish()
    // 只有失败和主程序标出的额外提醒需要排在前面。普通成功让位给下一条重要提示。
    else if (event.action === 'launch') finish(event.message, event.tone === 'problem' || event.warning === true)
  })
  // 旧登录收不到新登录的事件，不能一直等下去。
  const unsubscribeAccount = untilLoginEnds(() => finish())
  let done = false
  function finish(message?: string, important = true): void {
    if (done) return
    done = true
    clearTimeout(slow)
    unsubscribe()
    unsubscribeAccount()
    pending.delete(key)
    if (message) showToast({ text: message, important, until: untilLoginEnds })
  }

  try {
    const result = await agents.launch(input)
    if (!result.ok) finish(result.error.code === 'ACCOUNT_SWITCHED' ? undefined : result.error.customerMessage)
  } catch {
    finish('操作未完成，请重试')
  }
}
