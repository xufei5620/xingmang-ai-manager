import path from 'node:path'
import { staleAccountMessage, type AccountWorkGate, type QueuedAccountWork } from './account-work-gate'
import type { ActiveIdentityReader } from './active-identity'
import type { OrcaAdapterLease, OrcaAdapterSiteId } from './adapters/orca'
import type { ChatCredentialCoordinator } from './chat-credential-coordinator'
import { deepSeekCatalogId, resolveOfferedDeepSeekModel } from './codex-model-catalog'
import { deepSeekCodexModels, isDeepSeekCodexModel } from './deepseek-platform'
import type { HarnessAccountStatus, HarnessAccountStore, HarnessBillingSource } from './harness-account-store'
import { prepareHarnessDirectories, resolveHarnessDirectories } from './harness-directories'
import type { HarnessRuntimeService } from './harness-runtime-service'
import {
  installOrchestrationSkill, uninstallOrchestrationSkill, type OrchestrationSkillResult,
} from './orchestration-skill-ownership'
import { accountRealms, requireAccountRealm, requireRealmUserId, type RealmAccountOwner } from './realm-account'
import type { CredentialPersistence } from './safe-storage-backend'
import type { RendererMessageTarget } from './system-service'

const providers = {
  'xingmang-account': 'xingmang-deepseek',
  'customer-own-credential': 'customer-deepseek',
} as const

export interface HarnessBinding {
  readonly siteId: OrcaAdapterSiteId
  readonly userId: number
  readonly source: HarnessBillingSource
  readonly providerId: string
  readonly group: string | null
}

export interface HarnessChatRequest {
  readonly source: HarnessBillingSource
  readonly model: string
  readonly group?: string | null
  /** 由主进程按原会话取出。新会话才使用偏好设置。 */
  readonly resume?: HarnessBinding
}

/** 仅供主进程的原生聊天与本机转发服务接线。禁止将对象传给 IPC 或把密钥交给子进程。 */
export interface HarnessChatLaunch {
  readonly binding: HarnessBinding
  readonly model: string
  readonly executable: string
  readonly args: string[]
  readonly cwd: string
  readonly environment: Readonly<Record<string, string>>
  /** 每次转发前重新核对归属与型号。调用方不得缓存返回值。 */
  resolveCredential(): Promise<string>
  /** 关闭会话或注销本次转发授权时调用。 */
  revoke(): void
}

// 只在星芒隔离的工具目录使用。外部工具的 orca 命令和登录状态并非此会话的授权。
const orchestrationSkill = [
  '---',
  'name: orchestration',
  'description: 在星芒项目中向其他智能体分派任务、提问和交回结果。',
  '---',
  '默认在当前项目中为每项任务新开会话。只有客户指定或明确返工时才继续已有会话。',
  '主会话用「提交任务清单」请客户确认任务、依赖和各自要改的文件，用「查进度」查看状态。',
  '主会话自己要改的文件也要单列一行，和子任务一起检查。文件重叠时写明在等谁、等哪个文件。',
  '主会话用「处理子任务」验收当前轮次、写明要求退回或答复业务问题。普通消息不能代替回执。',
  '主会话完成自己那一行时，等本行的文件修改和命令都结束，再用同一工具提交通过，不能替子会话交回。',
  '每轮只处理一次。每项最多自动退回两次，仍需返工时请客户决定。客户可随时停止或改判。',
  '文件不重叠且改动可完整还原时可并行。范围重叠、不明或无法还原时排队。发生冲突先停下，请客户决定。',
  '需要额外权限、更换智能体或收费来源、另开会话替代原会话时，必须先请客户确认。',
  '不得改项目外的文件。客户指定只改列出的文件时，提交清单就勾选该限制。超出限制先停下请客户确认。',
  '清单不代替文件权限。未限制范围时，项目内额外改动只限空闲文件，补记到进度，主会话通过前逐项说明理由。',
  '临时增加的文件若有其他任务正在改或刚改过，主会话和子会话都要停下，保留能找回的版本，请客户决定。',
  '子会话仅使用「提问」和「交回结果」，说明实际改动、证据和未验证的部分。',
  '缺少对应工具时停止并告知客户。禁止改用终端命令派活，禁止代替客户批准权限。',
  '',
].join('\n')

export interface HarnessSkillGrant {
  readonly source: HarnessBillingSource
  readonly confirmedDirectory: string
  readonly l2Authorized: boolean
}

interface Options {
  userDataPath: string
  identities: ActiveIdentityReader
  accountWork: AccountWorkGate
  store: HarnessAccountStore
  runtime: HarnessRuntimeService
  chatCredentials: ChatCredentialCoordinator
  credentialPersistence: CredentialPersistence
}

interface Scope {
  readonly owner: RealmAccountOwner
  readonly siteId: OrcaAdapterSiteId
  isCurrent(): boolean
  check(): void
}

function checkSource(source: HarnessBillingSource): void {
  if (source !== 'xingmang-account' && source !== 'customer-own-credential') throw new Error('请选择 DeepSeek 收费来源')
}

function groupName(name?: string | null): string {
  if (typeof name !== 'string' || !name || name.length > 128 || name.trim() !== name || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('请重新选择 DeepSeek 模型分组')
  }
  return name
}

function bind(scope: Scope, request: HarnessChatRequest): HarnessBinding {
  const { source, resume } = request
  checkSource(source)
  if (source === 'customer-own-credential' && request.group != null) throw new Error('自带密钥不使用星芒分组')
  const group = source === 'xingmang-account' ? groupName(request.group) : null
  const userId = Number(scope.owner.userId)
  const providerId = providers[source]
  if (resume !== undefined && (!resume || resume.siteId !== scope.siteId || resume.userId !== userId
    || resume.source !== source || resume.providerId !== providerId || resume.group !== group)) {
    throw new Error('请恢复该对话原来的账号和收费来源后再继续')
  }
  return Object.freeze({ siteId: scope.siteId, userId, providerId, source, group })
}

export function createHarnessService(options: Options) {
  const { identities, accountWork, store, runtime, chatCredentials } = options
  const durable = options.credentialPersistence === 'durable'
  let tail = Promise.resolve()

  function capture(lease: OrcaAdapterLease): Scope {
    const identity = identities.capture()
    const realmId = requireAccountRealm(identity.realmId)
    const owner = Object.freeze({ realmId, userId: requireRealmUserId(identity.userId) })
    const siteId = realmId === 'xm-account' ? 'xm' : 'api'
    if (!lease || identity.siteId !== accountRealms[realmId].siteId || lease.siteId !== siteId
      || lease.userId !== Number(owner.userId) || lease.sessionRevision !== identity.sessionRevision) {
      throw new Error(staleAccountMessage)
    }
    function check(): void {
      identities.assertCurrent(identity)
    }
    function isCurrent(): boolean {
      try { check(); return true } catch { return false }
    }
    return { owner, siteId, isCurrent, check }
  }

  // 与排队安装分开，只串行同一站的密钥文件操作。慢响应不能跨重登、切站或者覆盖较新的设置。
  function serialized<T>(scope: Scope, operation: () => Promise<T>): Promise<T> {
    const result = tail.then(() => accountWork.run(async () => {
      scope.check()
      const value = await operation()
      scope.check()
      return value
    }))
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  async function queued<T>(lease: OrcaAdapterLease, action: (scope: Scope, work: QueuedAccountWork) => Promise<T>): Promise<T> {
    const scope = capture(lease)
    const work = accountWork.queue()
    try {
      const result = await action(scope, work)
      scope.check()
      return result
    } finally {
      work.release()
    }
  }

  function status(scope: Scope): Promise<HarnessAccountStatus> {
    if (!durable) return Promise.resolve({ source: 'xingmang-account', ownKeyConfigured: false })
    return serialized(scope, () => store.getStatus(scope.owner, scope.isCurrent))
  }

  async function inspect(lease: OrcaAdapterLease) {
    const scope = capture(lease)
    const [account, installation] = await Promise.all([status(scope), runtime.inspect()])
    scope.check()
    return { ...account, canSaveOwnKey: durable, runtime: installation }
  }

  function skillLocation(scope: Scope, source: HarnessBillingSource) {
    checkSource(source)
    const { dshHome, userDataPath } = resolveHarnessDirectories({
      userDataPath: options.userDataPath, owner: scope.owner, source, isCurrent: scope.isCurrent,
    })
    return { skillsDirectory: path.join(dshHome, 'skills'), userDataPath }
  }

  function skillDirectory(lease: OrcaAdapterLease, source: HarnessBillingSource): string {
    return skillLocation(capture(lease), source).skillsDirectory
  }

  function changeSkill(lease: OrcaAdapterLease, grant: HarnessSkillGrant, action: 'install' | 'uninstall') {
    const { source, confirmedDirectory, l2Authorized } = grant
    return queued(lease, async (scope, work): Promise<OrchestrationSkillResult> => {
      if (l2Authorized !== true || !confirmedDirectory) return { status: 'denied' }
      checkSource(source)
      return runtime.configure(work, async (): Promise<OrchestrationSkillResult> => {
        // Pin the skill and receipt to a single validated relocation. Never re-resolve
        // the two sides separately, even if a junction changes back before publication.
        const location = skillLocation(scope, source)
        if (location.skillsDirectory !== confirmedDirectory) return { status: 'denied' }
        const current = () => {
          if (!scope.isCurrent()) return false
          const next = skillLocation(scope, source)
          return next.skillsDirectory === confirmedDirectory && next.userDataPath === location.userDataPath
        }
        const apply = action === 'install' ? installOrchestrationSkill : uninstallOrchestrationSkill
        return apply({
          ...location, owner: scope.owner,
          sourceId: source, toolId: 'dsh', content: orchestrationSkill, l2Authorized, isCurrent: current,
        })
      })
    })
  }

  async function install(lease: OrcaAdapterLease, target: RendererMessageTarget, grant?: HarnessSkillGrant) {
    const approved = grant && { ...grant }
    const installation = await queued(lease, (_scope, work) => runtime.install(work, target))
    // 同一份程序可以共用下载任务，授权和写入结果必须逐个账号处理。
    if (!approved || !installation.ready) return installation
    return { ...installation, skill: await changeSkill(lease, approved, 'install') }
  }

  function requireStorage(): void {
    if (!durable) throw new Error('系统安全存储不可用，暂时无法使用自带 DeepSeek 密钥')
  }

  async function updateKey(lease: OrcaAdapterLease, key: string | null) {
    const scope = capture(lease)
    requireStorage()
    return serialized(scope, () => key === null
      ? store.removeOwnKey(scope.owner, scope.isCurrent)
      : store.saveOwnKey(scope.owner, key, scope.isCurrent))
  }

  async function saveOwnKey(lease: OrcaAdapterLease, key: string) {
    if (typeof key !== 'string') throw new Error('请填写 DeepSeek 密钥')
    return updateKey(lease, key)
  }

  async function selectSource(lease: OrcaAdapterLease, source: HarnessBillingSource) {
    const scope = capture(lease)
    checkSource(source)
    if (source === 'xingmang-account' && !durable) return status(scope)
    requireStorage()
    return serialized(scope, () => store.selectSource(scope.owner, source, scope.isCurrent))
  }

  // 仅在用户明确选择分组后调用。部分历史站点列模型要先建分组密钥，启动探测和安装均不调用。
  async function offered(scope: Scope, source: HarnessBillingSource, group?: string | null): Promise<string[]> {
    checkSource(source)
    if (source === 'customer-own-credential') {
      if (group != null) throw new Error('自带密钥不使用星芒分组')
      return (await status(scope)).ownKeyConfigured ? [...deepSeekCodexModels] : []
    }
    if (group == null) return []
    const name = groupName(group)
    return accountWork.run(async () => {
      scope.check()
      const groups = await chatCredentials.listGroups()
      scope.check()
      if (!groups.some((item) => item.name === name)) return []
      const result = await chatCredentials.prepareGroup(name)
      scope.check()
      if (result.group !== name) return []
      return deepSeekCodexModels.flatMap((id) => resolveOfferedDeepSeekModel(id, result.models) ?? [])
    })
  }

  async function availableModels(lease: OrcaAdapterLease, source: HarnessBillingSource, group?: string) {
    const scope = capture(lease)
    const result = await offered(scope, source, group)
    scope.check()
    return result
  }

  function ownKeyRevision(scope: Scope) {
    requireStorage()
    return serialized(scope, () => store.getOwnKeyRevision(scope.owner, scope.isCurrent))
  }

  function sessionAuthorization(scope: Scope, binding: HarnessBinding, revision: string | null) {
    let revoked = false
    function check(): void {
      scope.check()
      if (revoked) {
        throw new Error('本次 DeepSeek 授权已失效，请重新打开对话')
      }
    }
    async function resolveCredential(model: string): Promise<string> {
      check()
      if (binding.source === 'customer-own-credential') {
        requireStorage()
        const key = await serialized(scope, () => {
          check()
          return store.readOwnKey(scope.owner, scope.isCurrent, revision)
        })
        check()
        if (!key) throw new Error('请恢复这条对话使用的 DeepSeek 密钥')
        return key
      }
      return accountWork.run(async () => {
        const group = groupName(binding.group)
        const credential = await chatCredentials.resolveCredential(group)
        check()
        if (credential.userId !== binding.userId || credential.group !== group
          || !credential.models.includes(model) || !credential.apiKey) {
          throw new Error('当前账号或分组无法使用该 DeepSeek 型号')
        }
        return credential.apiKey
      })
    }
    return { check, resolveCredential, revoke: () => { revoked = true } }
  }

  async function launch<T>(lease: OrcaAdapterLease, request: HarnessChatRequest, start: (launch: HarnessChatLaunch) => Promise<T>) {
    const { source, model: requested, resume } = request
    return queued(lease, async (scope, work) => {
      const binding = bind(scope, request)
      const catalogId = source === 'xingmang-account' ? deepSeekCatalogId(requested) : requested
      if (!isDeepSeekCodexModel(catalogId)) throw new Error('请选择可用的 DeepSeek 型号')
      // 代号与密钥在同一份加密记录内。其他实例替换密钥后，运行中的会话不能改用新钥。
      const revision = source === 'customer-own-credential' ? await ownKeyRevision(scope) : null
      const authorization = sessionAuthorization(scope, binding, revision)
      async function checkSourcePreference(): Promise<void> {
        if (!resume && (await status(scope)).source !== source) throw new Error('收费来源已更改，请重新确认')
        if (source === 'customer-own-credential' && await ownKeyRevision(scope) !== revision) {
          throw new Error('本次 DeepSeek 授权已失效，请重新打开对话')
        }
        authorization.check()
      }
      try {
        return await runtime.launch(work, async (binary) => {
          // 分组预检在历史账号站可能创建密钥，先拒绝过期的收费选择。
          await checkSourcePreference()
          const available = await offered(scope, source, binding.group)
          authorization.check()
          const model = resolveOfferedDeepSeekModel(catalogId, available)
          if (!model) throw new Error(source === 'customer-own-credential'
            ? '请先配置自己的 DeepSeek 密钥' : '当前账号或分组没有这个 DeepSeek 型号')
          const dirs = await prepareHarnessDirectories({
            userDataPath: options.userDataPath, owner: scope.owner, source, isCurrent: scope.isCurrent,
          })
          await checkSourcePreference()
          // 启动目录独立于项目，避免引导阶段读取项目 .env。项目目录由 ACP 的 session/new 传入。
          // 本机网关另发会话授权；这里不读进程的 DEEPSEEK_*，也不提供直接连接模型的后备路径。
          const result = await start({
            binding, model, executable: binary.nodeExecutable,
            args: ['--no-global-search-paths', binary.entrypoint, '--profile', 'acp', ...dirs.sessionArgs],
            cwd: dirs.dshHome,
            environment: Object.freeze({
              DSH_HOME: dirs.dshHome,
              DSH_AGENTS_HOME: path.join(dirs.dshHome, '.agents'),
              DSH_TELEMETRY_DISABLED: '1',
            }),
            resolveCredential: () => authorization.resolveCredential(model),
            revoke: authorization.revoke,
          })
          authorization.check()
          return result
        })
      } catch (error) {
        authorization.revoke()
        throw error
      }
    })
  }

  return {
    skillDirectory, removeSkill: (lease: OrcaAdapterLease, grant: HarnessSkillGrant) => changeSkill(lease, grant, 'uninstall'),
    inspect, install, saveOwnKey, removeOwnKey: (lease: OrcaAdapterLease) => updateKey(lease, null),
    selectSource, availableModels, launch,
  }
}
