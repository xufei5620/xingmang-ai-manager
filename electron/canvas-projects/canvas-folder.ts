import { setTimeout as delay } from 'node:timers/promises'
import { isMediaRootMoving } from '../media-root-setup'
import { RecoveryBusy, type RecoverySession } from '../recovery-account'
import { recoveryRoot } from '../recovery-delivery'
import { assertRecoveryRoot, openEarlierRecoveryRoots, type EarlierRecoveryRoots, type RecoveryRoot } from '../recovery-media-root'

/** 这一次登录的素材文件夹。画布的工程、图片清单和生成记录都放在里面，换文件夹时一起搬走。 */
export interface CanvasFolder {
  readonly owner: RecoverySession['owner']
  /** 作品存好以后要在这里记一笔，以后才认得出哪份素材文件夹是旧备份。 */
  readonly userData: string
  /** 换了账号、退出以后就抛错。每次写之前、发出结果之前都问一次。 */
  assertCurrent(): void
  /** 改东西用：这一小段时间里文件夹不会被搬走，也没有别的改动插进来。里面不能再叫一次 `change`。 */
  change<T>(work: (root: RecoveryRoot) => Promise<T>): Promise<T>
  /** 只读用，不占锁。 */
  read<T>(work: (root: RecoveryRoot) => Promise<T>): Promise<T>
  /** 正在换文件夹，或者上次换到一半停下了。这时候读写都不行，说成“还不能用”客户会以为坏了。 */
  isMoving(): boolean
  /** 换到现在这个文件夹以前用过的那几个。只许读。硬盘没接上的不在里面。 */
  earlier(): Promise<EarlierRecoveryRoots>
}

/** 看一遍接了哪些硬盘要叫系统工具，慢。一张画布上几百张图一起问的时候只看一遍。 */
const earlierKept = 5_000

const busyPauses = [25, 50, 100, 200, 400, 800, 800, 800] as const

/**
 * 同一次登录只留一份会话。会话自己有一条队，画布和扣费生成用同一份，两边就排在一条队里，
 * 不会互相撞上锁再各自重试。
 */
export function createSessionCache(capture: (userId: number) => RecoverySession): (userId: number) => RecoverySession {
  let known: { readonly id: string; readonly session: RecoverySession } | null = null
  return (userId) => {
    const session = capture(userId)
    const id = JSON.stringify([session.inbox, session.revision])
    if (known?.id !== id) known = { id, session }
    return known.session
  }
}

export function createCanvasFolders(capture: (userId: number) => RecoverySession): (userId: number) => CanvasFolder {
  let known: { readonly session: RecoverySession; readonly folder: CanvasFolder } | null = null

  function open(session: RecoverySession): CanvasFolder {
    // 找文件夹要逐个问硬盘，慢，所以记住；换了文件夹或者硬盘拔了，下面会重新找。
    let pending: Promise<RecoveryRoot> | null = null
    let earlier: { readonly at: number; readonly roots: Promise<EarlierRecoveryRoots> } | null = null

    async function run<T>(work: (root: RecoveryRoot) => Promise<T>, locked: boolean): Promise<T> {
      for (let attempt = 0; ; attempt += 1) {
        session.assertCurrent()
        const opening = pending ??= recoveryRoot(session)
        let entered = false
        async function enter(root: RecoveryRoot): Promise<T> {
          await assertRecoveryRoot(root)
          entered = true
          return work(root)
        }
        try {
          const root = await opening
          return await (locked ? session.locked(() => enter(root), root.directory) : enter(root))
        } catch (error) {
          if (entered) throw error
          const busy = error instanceof RecoveryBusy
          if (!busy && pending === opening) pending = null
          if (attempt >= (busy ? busyPauses.length : 1)) throw error
          if (busy) await delay(busyPauses[attempt])
        }
      }
    }

    return {
      owner: session.owner,
      userData: session.userData,
      assertCurrent: () => session.assertCurrent(),
      change: (work) => run(work, true),
      read: (work) => run(work, false),
      isMoving: () => isMediaRootMoving(session),
      async earlier() {
        session.assertCurrent()
        const at = performance.now()
        // 上面记住的那份是打开时的样子，硬盘后来才接上的不在里面，所以重新找一遍。
        if (!earlier || at - earlier.at > earlierKept) earlier = { at, roots: recoveryRoot(session).then(openEarlierRecoveryRoots) }
        const asked = earlier
        try {
          const found = await asked.roots
          session.assertCurrent()
          return found
        } catch (error) {
          if (earlier === asked) earlier = null
          throw error
        }
      },
    }
  }

  return (userId) => {
    const session = capture(userId)
    if (known?.session !== session) known = { session, folder: open(session) }
    return known.folder
  }
}
