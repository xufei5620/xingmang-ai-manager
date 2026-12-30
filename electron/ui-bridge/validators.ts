import { parseDroppedFiles } from '../dropped-files'
import { isRecord } from '../input-guards'
import { CHAT_PROJECT_CONVERSATION_FIELDS, isChatProjectDisplayName } from './core/chat-contract'
import type {
  AccountChangePasswordInput,
  AccountEmailCodeInput,
  AccountLoginInput,
  AccountReauthenticateInput,
  AccountRegisterInput,
  AccountRemoveSavedInput,
  AccountResetPasswordInput,
  AccountRevokeLoginDeviceInput,
  AccountSwitchSavedInput,
  AccountTwoFactorInput,
  AccountUpdateDisplayNameInput,
  ChatAttachmentKind,
  ChatAttachmentSource,
  ChatBillingSourceKind,
  ChatCompactContextInput,
  ChatCreateConversationInput,
  ChatDraftExtra,
  ChatDraftContinuation,
  ChatFileChangeRefInput,
  ChatGetConversationInput,
  ChatHeldQuestion,
  ChatInteractionMode,
  ChatInteractiveResponseInput,
  ChatMarkReadInput,
  ChatMessageAttachmentInput,
  ChatOpenProjectFolderInput,
  ChatPermissionMode,
  ChatPlanDecision,
  ChatRemoveAttachmentInput,
  ChatSaveDraftInput,
  ChatSelectAttachmentsInput,
  ChatSelectProjectFolderInput,
  ChatSendMessageInput,
  ChatStagedAttachmentDraft,
  ChatStartVoiceInputInput,
  ChatStatusInput,
  ChatStopVoiceInputInput,
  ChatUpdateConversationInput,
  ChatUpdateConversationOptionsInput,
  ChatUpdateDefaultsInput,
  ChatUpdateProjectInput,
  ChatUpdateToolColumnPreferencesInput,
  SubscriptionBillingPreference,
  SubscriptionPaymentInput,
  SubscriptionPaymentProvider,
  TopupAffiliateTransferInput,
  TopupOrdersQuery,
  TopupPaymentInput,
  TopupQuoteInput,
  UiBridgeInvokeChannel,
  UiRecoveryPage,
  UiRecoveryService,
  UiThemeChoice,
  UiWindowActivity,
  UiWindowLinkTarget,
  UiWindowService,
} from './contract'

export class UiBridgeValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UiBridgeValidationError'
  }
}

export type UiBridgeValidator = (args: readonly unknown[]) => unknown

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/i
const MODEL_ID_PATTERN = /^[a-zA-Z0-9._:@+[\]-]+(?:\/[a-zA-Z0-9._:@+[\]-]+){0,3}$/
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/

const BILLING_PREFERENCES = new Set<SubscriptionBillingPreference>([
  'subscription_first',
  'wallet_first',
  'subscription_only',
  'wallet_only',
])
const SUBSCRIPTION_PROVIDERS = new Set<SubscriptionPaymentProvider>([
  'epay',
  'stripe',
  'creem',
  'waffo-pancake',
])
const CHAT_PERMISSION_MODES = new Set<ChatPermissionMode>([
  'ask',
  'accept-edits',
  'auto',
  'full-access',
])
const CHAT_INTERACTION_MODES = new Set<ChatInteractionMode>(['default', 'plan'])
const CHAT_BILLING_SOURCES = new Set<ChatBillingSourceKind>([
  'xingmang-account',
  'customer-own-credential',
])
const CHAT_ATTACHMENT_SOURCES = new Set<ChatAttachmentSource>(['dialog', 'paste', 'drop'])
const CHAT_ATTACHMENT_KINDS = new Set<ChatAttachmentKind>(['image', 'text', 'file'])
const CHAT_PERMISSION_DECISIONS = new Set(['allow-once', 'allow-always', 'deny'] as const)
const CHAT_PLAN_DECISIONS = new Set<ChatPlanDecision>(['continue-refining', 'start-execution'])
const CHAT_PROJECT_PROVIDERS = new Set(['codex', 'claude', 'dsh'] as const)
const CHAT_TOOL_COLUMN_ORDERS = new Set(['project', 'time'] as const)
const CLIENT_REQUEST_ID_PATTERN = /^[a-zA-Z0-9-]{1,64}$/
const WINDOW_RESTART_WORK = new Set(['chat', 'video-compose', 'video-image'] as const)
const WINDOW_THEME_CHOICES = new Set<UiThemeChoice>(['light', 'dark', 'auto'])
const RECOVERY_PAGES = new Set<UiRecoveryPage>(['interface', 'crash'])
const WINDOW_LINK_TARGETS = new Set<UiWindowLinkTarget>(['account-website', 'terms', 'privacy', 'support'])

export function fail(message: string): never {
  throw new UiBridgeValidationError(message)
}

export function assertNoArgs(args: readonly unknown[]): void {
  if (args.length > 0) fail('该操作不接受额外参数')
}

export function requireSingleArg(args: readonly unknown[]): unknown {
  if (args.length !== 1) fail('请求参数数量无效')
  return args[0]
}

export function optionalSingleArg(args: readonly unknown[]): unknown {
  if (args.length > 1) fail('请求参数数量无效')
  return args[0]
}

export function requirePlainObject(value: unknown, allowedKeys: readonly string[], label = '请求参数'): Record<string, unknown> {
  if (!isRecord(value)) fail(`${label}格式错误`)
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail(`${label}格式错误`)
  const allowed = new Set(allowedKeys)
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${label}包含未知字段`)
  }
  return value
}

export function requireNonEmptyString(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || value.includes('\0')) {
    fail(`${label}格式错误`)
  }
  return value.trim()
}

export function requireRawSecretString(value: unknown, label: string, maximum = 4_096): string {
  if (typeof value !== 'string' || !value.length || value.length > maximum || value.includes('\0')) {
    fail(`${label}格式错误`)
  }
  return value
}

export function optionalRawSecretString(value: unknown, label: string, maximum = 4_096): string | undefined {
  if (value === undefined) return undefined
  return requireRawSecretString(value, label, maximum)
}

export function optionalTrimmedString(value: unknown, label: string, maximum: number): string | undefined {
  if (value === undefined) return undefined
  return requireNonEmptyString(value, label, maximum)
}

export function requireIdentifier(value: unknown, label: string): string {
  const trimmed = requireNonEmptyString(value, label, 128)
  if (!ID_PATTERN.test(trimmed) || trimmed.includes('..')) fail(`${label}格式无效`)
  return trimmed
}

export function requireProviderId(value: unknown): string {
  const trimmed = requireNonEmptyString(value, '工具标识', 64)
  if (!PROVIDER_ID_PATTERN.test(trimmed) || trimmed.includes('..')) fail('工具标识格式无效')
  return trimmed
}

export function requireModelId(value: unknown): string {
  const trimmed = requireNonEmptyString(value, '模型标识', 128)
  if (!MODEL_ID_PATTERN.test(trimmed) || trimmed.includes('..')) fail('模型标识格式无效')
  return trimmed
}

export function requireSingleLineId(value: unknown, label: string, maximum = 128): string {
  const trimmed = requireNonEmptyString(value, label, maximum)
  if (CONTROL_CHAR_PATTERN.test(trimmed) || trimmed.includes('..')) fail(`${label}格式无效`)
  return trimmed
}

export function requireDisplayLabel(value: unknown, label: string, maximum = 256): string {
  const trimmed = requireNonEmptyString(value, label, maximum)
  if (CONTROL_CHAR_PATTERN.test(trimmed)) fail(`${label}格式无效`)
  return trimmed
}

export function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') fail(`${label}格式错误`)
  return value
}

export function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') fail(`${label}格式错误`)
  return value
}

export function requireLiteralTrue(value: unknown, label: string): true | undefined {
  if (value === undefined) return undefined
  if (value !== true) fail(`${label}格式错误`)
  return true
}

export function requireSafeIntInRange(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail(`${label}格式错误`)
  }
  return value
}

export function requireFinitePositive(value: unknown, label: string, max = 1_000_000_000): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max) {
    fail(`${label}格式错误`)
  }
  return value
}

export function requireEnumValue<T extends string>(value: unknown, allowed: ReadonlySet<T>, label: string): T {
  if (typeof value !== 'string' || !allowed.has(value as T)) fail(`${label}格式错误`)
  return value as T
}

export function requireBoundedStringArray(
  value: unknown,
  label: string,
  maxItems: number,
  parseItem: (item: unknown) => string,
): string[] {
  if (!Array.isArray(value) || value.length > maxItems) fail(`${label}格式错误`)
  const out: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    out.push(parseItem(value[index]))
  }
  return out
}

function validateAccountLogin(args: readonly unknown[]): AccountLoginInput {
  const obj = requirePlainObject(
    requireSingleArg(args),
    ['identifier', 'loginPassword', 'rememberLogin', 'useStoredCredential', 'turnstileToken'],
    '登录参数',
  )
  const identifier = optionalTrimmedString(obj.identifier, '账号标识', 256)
  const loginPassword = optionalRawSecretString(obj.loginPassword, '登录密码', 4_096)
  const rememberLogin = optionalBoolean(obj.rememberLogin, '记住登录状态')
  const useStoredCredential = requireLiteralTrue(obj.useStoredCredential, '使用已存凭据')
  const turnstileToken = optionalTrimmedString(obj.turnstileToken, '安全校验凭据', 4_096)
  if (!useStoredCredential && (!identifier || !loginPassword)) fail('登录参数不完整')
  return {
    ...(identifier !== undefined ? { identifier } : {}),
    ...(loginPassword !== undefined ? { loginPassword } : {}),
    ...(rememberLogin !== undefined ? { rememberLogin } : {}),
    ...(useStoredCredential !== undefined ? { useStoredCredential } : {}),
    ...(turnstileToken !== undefined ? { turnstileToken } : {}),
  }
}

function validateTwoFactorCode(args: readonly unknown[]): AccountTwoFactorInput {
  const obj = requirePlainObject(requireSingleArg(args), ['twoFactorCode'], '两步验证参数')
  return { twoFactorCode: requireNonEmptyString(obj.twoFactorCode, '验证码', 128) }
}

function validateReauthenticate(args: readonly unknown[]): AccountReauthenticateInput {
  const obj = requirePlainObject(
    requireSingleArg(args),
    ['identifier', 'savedAccountId', 'loginPassword', 'turnstileToken'],
    '重新认证参数',
  )
  const identifier = optionalTrimmedString(obj.identifier, '账号标识', 256)
  const savedAccountId = obj.savedAccountId === undefined ? undefined : requireIdentifier(obj.savedAccountId, '已保存账号标识')
  const loginPassword = requireRawSecretString(obj.loginPassword, '登录密码', 4_096)
  const turnstileToken = optionalTrimmedString(obj.turnstileToken, '安全校验凭据', 4_096)
  return {
    ...(identifier !== undefined ? { identifier } : {}),
    ...(savedAccountId !== undefined ? { savedAccountId } : {}),
    loginPassword,
    ...(turnstileToken !== undefined ? { turnstileToken } : {}),
  }
}

function validateEmailCode(args: readonly unknown[]): AccountEmailCodeInput {
  const obj = requirePlainObject(requireSingleArg(args), ['email'], '邮箱参数')
  return { email: requireNonEmptyString(obj.email, '邮箱地址', 256) }
}

function validateRegister(args: readonly unknown[]): AccountRegisterInput {
  const obj = requirePlainObject(
    requireSingleArg(args),
    ['username', 'email', 'registerPassword', 'verificationCode', 'inviteCode'],
    '注册参数',
  )
  const verificationCode = optionalTrimmedString(obj.verificationCode, '邮箱验证码', 128)
  const inviteCode = optionalTrimmedString(obj.inviteCode, '邀请码', 128)
  return {
    username: requireNonEmptyString(obj.username, '用户名', 128),
    email: requireNonEmptyString(obj.email, '邮箱地址', 256),
    registerPassword: requireRawSecretString(obj.registerPassword, '注册密码', 4_096),
    ...(verificationCode !== undefined ? { verificationCode } : {}),
    ...(inviteCode !== undefined ? { inviteCode } : {}),
  }
}

function validateResetPassword(args: readonly unknown[]): AccountResetPasswordInput {
  const obj = requirePlainObject(
    requireSingleArg(args),
    ['email', 'resetInput', 'newLoginPassword', 'rememberLogin'],
    '重置密码参数',
  )
  const rememberLogin = optionalBoolean(obj.rememberLogin, '记住登录状态')
  return {
    email: requireNonEmptyString(obj.email, '邮箱地址', 256),
    resetInput: requireNonEmptyString(obj.resetInput, '重置验证内容', 4_096),
    newLoginPassword: requireRawSecretString(obj.newLoginPassword, '新密码', 4_096),
    ...(rememberLogin !== undefined ? { rememberLogin } : {}),
  }
}

function validateSavedAccountId(args: readonly unknown[]): AccountSwitchSavedInput | AccountRemoveSavedInput {
  const obj = requirePlainObject(requireSingleArg(args), ['savedAccountId'], '已保存账号参数')
  return { savedAccountId: requireIdentifier(obj.savedAccountId, '已保存账号标识') }
}

function validateUpdateDisplayName(args: readonly unknown[]): AccountUpdateDisplayNameInput {
  const obj = requirePlainObject(requireSingleArg(args), ['displayName'], '昵称参数')
  return { displayName: requireNonEmptyString(obj.displayName, '显示名称', 128) }
}

function validateChangePassword(args: readonly unknown[]): AccountChangePasswordInput {
  const obj = requirePlainObject(
    requireSingleArg(args),
    ['currentPassword', 'newPassword', 'useResetTemporaryCredential'],
    '修改密码参数',
  )
  const currentPassword = optionalRawSecretString(obj.currentPassword, '原密码', 4_096)
  const newPassword = requireRawSecretString(obj.newPassword, '新密码', 4_096)
  const useResetTemporaryCredential = requireLiteralTrue(obj.useResetTemporaryCredential, '临时凭据标记')
  return {
    ...(currentPassword !== undefined ? { currentPassword } : {}),
    newPassword,
    ...(useResetTemporaryCredential !== undefined ? { useResetTemporaryCredential } : {}),
  }
}

function validateRevokeLoginDevice(args: readonly unknown[]): AccountRevokeLoginDeviceInput {
  const obj = requirePlainObject(requireSingleArg(args), ['deviceSessionId'], '登录设备参数')
  return { deviceSessionId: requireIdentifier(obj.deviceSessionId, '设备会话标识') }
}

function validateTopupQuote(args: readonly unknown[]): TopupQuoteInput {
  const obj = requirePlainObject(requireSingleArg(args), ['amount'], '充值金额参数')
  return { amount: requireSafeIntInRange(obj.amount, '充值数量', 1, 1_000_000) }
}

function validateTopupPayment(args: readonly unknown[]): TopupPaymentInput {
  const obj = requirePlainObject(requireSingleArg(args), ['amount', 'paymentMethod'], '充值支付参数')
  return {
    amount: requireSafeIntInRange(obj.amount, '充值数量', 1, 1_000_000),
    paymentMethod: requireNonEmptyString(obj.paymentMethod, '支付方式', 64),
  }
}

function validateTopupOrdersQuery(args: readonly unknown[]): TopupOrdersQuery | undefined {
  const raw = optionalSingleArg(args)
  if (raw === undefined) return undefined
  const obj = requirePlainObject(raw, ['page', 'pageSize', 'keyword'], '订单查询参数')
  const page = obj.page === undefined ? undefined : requireSafeIntInRange(obj.page, '订单页码', 1, 1_000_000)
  const pageSize = obj.pageSize === undefined ? undefined : requireSafeIntInRange(obj.pageSize, '订单分页大小', 1, 100)
  let keyword: string | undefined
  if (obj.keyword !== undefined) {
    if (typeof obj.keyword !== 'string' || obj.keyword.length > 128 || obj.keyword.includes('\0')) fail('订单搜索词格式错误')
    keyword = obj.keyword.trim() || undefined
  }
  return {
    ...(page !== undefined ? { page } : {}),
    ...(pageSize !== undefined ? { pageSize } : {}),
    ...(keyword !== undefined ? { keyword } : {}),
  }
}

function validateRedeemTopupCode(args: readonly unknown[]): { readonly code: string } {
  const obj = requirePlainObject(requireSingleArg(args), ['code'], '兑换码参数')
  return { code: requireNonEmptyString(obj.code, '兑换码', 256) }
}

function validateAffiliateTransfer(args: readonly unknown[]): TopupAffiliateTransferInput {
  const obj = requirePlainObject(requireSingleArg(args), ['quota'], '返利转入参数')
  return { quota: requireFinitePositive(obj.quota, '邀请额度') }
}

function validateBillingPreference(args: readonly unknown[]): { readonly preference: SubscriptionBillingPreference } {
  const obj = requirePlainObject(requireSingleArg(args), ['preference'], '订阅扣费顺序参数')
  return { preference: requireEnumValue(obj.preference, BILLING_PREFERENCES, '订阅扣费顺序') }
}

function validateSubscriptionPayment(args: readonly unknown[]): SubscriptionPaymentInput {
  const obj = requirePlainObject(requireSingleArg(args), ['planId', 'provider', 'paymentMethod'], '订阅支付参数')
  const planId = requireSafeIntInRange(obj.planId, '订阅方案标识', 1, 1_000_000_000)
  const provider = requireEnumValue(obj.provider, SUBSCRIPTION_PROVIDERS, '订阅支付渠道')
  if (provider === 'epay') {
    return {
      planId,
      provider,
      paymentMethod: requireNonEmptyString(obj.paymentMethod, '订阅支付方式', 64),
    }
  }
  if (obj.paymentMethod !== undefined) fail('当前订阅支付渠道不接受支付方式参数')
  return { planId, provider }
}

function validatePurchaseSubscriptionBalance(args: readonly unknown[]): { readonly planId: number } {
  const obj = requirePlainObject(requireSingleArg(args), ['planId'], '余额购订参数')
  return { planId: requireSafeIntInRange(obj.planId, '订阅方案标识', 1, 1_000_000_000) }
}

function validateIncludeUnverified(args: readonly unknown[]): { readonly includeUnverified?: boolean } | undefined {
  const raw = optionalSingleArg(args)
  if (raw === undefined) return undefined
  const obj = requirePlainObject(raw, ['includeUnverified'], '视图范围参数')
  const includeUnverified = optionalBoolean(obj.includeUnverified, '包含未核实工具')
  return includeUnverified !== undefined ? { includeUnverified } : {}
}

function validateProviderIdOnly(args: readonly unknown[]): { readonly providerId: string } {
  const obj = requirePlainObject(requireSingleArg(args), ['providerId'], '工具参数')
  return { providerId: requireProviderId(obj.providerId) }
}

function validateGetProviderOptions(args: readonly unknown[]): {
  readonly providerId: string
  readonly conversationId?: string
  readonly pendingAttachmentIds?: readonly string[]
} {
  const obj = requirePlainObject(
    requireSingleArg(args),
    ['providerId', 'conversationId', 'pendingAttachmentIds'],
    '工具选项查询参数',
  )
  const conversationId = obj.conversationId === undefined ? undefined : requireIdentifier(obj.conversationId, '对话标识')
  const pendingAttachmentIds = obj.pendingAttachmentIds === undefined
    ? undefined
    : requireBoundedStringArray(obj.pendingAttachmentIds, '待发送附件列表', 32, (item) => requireIdentifier(item, '附件标识'))
  return {
    providerId: requireProviderId(obj.providerId),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(pendingAttachmentIds !== undefined ? { pendingAttachmentIds } : {}),
  }
}

function parseNullableEffort(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value
  return requireSingleLineId(value, '思考强度', 64)
}

function parseNullableModel(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value
  return requireModelId(value)
}

function validateUpdateDefaults(args: readonly unknown[]): ChatUpdateDefaultsInput {
  const obj = requirePlainObject(
    requireSingleArg(args),
    ['providerId', 'modelId', 'reasoningEffort', 'permissionMode', 'interactionMode', 'fastMode', 'pendingAttachmentIds'],
    '默认配置更新参数',
  )
  const modelId = parseNullableModel(obj.modelId)
  const reasoningEffort = parseNullableEffort(obj.reasoningEffort)
  const permissionMode = obj.permissionMode === undefined || obj.permissionMode === null
    ? obj.permissionMode
    : requireEnumValue(obj.permissionMode, CHAT_PERMISSION_MODES, '权限档位')
  const interactionMode = obj.interactionMode === undefined || obj.interactionMode === null
    ? obj.interactionMode
    : requireEnumValue(obj.interactionMode, CHAT_INTERACTION_MODES, '交互方式')
  const fastMode = obj.fastMode === undefined || obj.fastMode === null
    ? obj.fastMode
    : requireBoolean(obj.fastMode, '快速档开关')
  const pendingAttachmentIds = obj.pendingAttachmentIds === undefined
    ? undefined
    : requireBoundedStringArray(obj.pendingAttachmentIds, '待发送附件列表', 32, (item) => requireIdentifier(item, '附件标识'))
  return {
    providerId: requireProviderId(obj.providerId),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(interactionMode !== undefined ? { interactionMode } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
    ...(pendingAttachmentIds !== undefined ? { pendingAttachmentIds } : {}),
  }
}

function parseStagedAttachmentDraft(value: unknown): ChatStagedAttachmentDraft {
  const obj = requirePlainObject(value, ['name', 'kind', 'mimeType', 'sizeBytes'], '附件草稿参数')
  const mimeType = obj.mimeType === undefined ? undefined : requireSingleLineId(obj.mimeType, '媒体类型', 128)
  return {
    name: requireDisplayLabel(obj.name, '附件名称', 256),
    kind: requireEnumValue(obj.kind, CHAT_ATTACHMENT_KINDS, '附件类型'),
    ...(mimeType !== undefined ? { mimeType } : {}),
    sizeBytes: requireSafeIntInRange(obj.sizeBytes, '附件大小', 0, 512 * 1024 * 1024),
  }
}

function validateSelectAttachments(args: readonly unknown[]): ChatSelectAttachmentsInput | undefined {
  const raw = optionalSingleArg(args)
  if (raw === undefined) return undefined
  const obj = requirePlainObject(
    raw,
    ['source', 'conversationId', 'providerId', 'modelId', 'existingAttachmentIds', 'allowedKinds', 'items', 'files'],
    '附件选择参数',
  )
  const source = obj.source === undefined ? undefined : requireEnumValue(obj.source, CHAT_ATTACHMENT_SOURCES, '附件来源')
  const conversationId = obj.conversationId === undefined ? undefined : requireIdentifier(obj.conversationId, '对话标识')
  const providerId = obj.providerId === undefined ? undefined : requireProviderId(obj.providerId)
  const modelId = obj.modelId === undefined ? undefined : requireModelId(obj.modelId)
  const existingAttachmentIds = obj.existingAttachmentIds === undefined
    ? undefined
    : requireBoundedStringArray(obj.existingAttachmentIds, '已有附件列表', 32, (item) => requireIdentifier(item, '附件标识'))
  const allowedKinds = obj.allowedKinds === undefined
    ? undefined
    : requireBoundedStringArray(obj.allowedKinds, '允许的附件类型', 8, (item) => requireEnumValue(item, CHAT_ATTACHMENT_KINDS, '附件类型')) as ChatAttachmentKind[]
  let items: ChatStagedAttachmentDraft[] | undefined
  if (obj.items !== undefined) {
    if (!Array.isArray(obj.items) || obj.items.length > 32) fail('附件草稿列表格式错误')
    items = []
    for (let index = 0; index < obj.items.length; index += 1) {
      items.push(parseStagedAttachmentDraft(obj.items[index]))
    }
  }
  const files = obj.files === undefined ? undefined : parseDroppedFiles(obj.files) ?? fail('拖入的文件格式错误')
  return {
    ...(source !== undefined ? { source } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(existingAttachmentIds !== undefined ? { existingAttachmentIds } : {}),
    ...(allowedKinds !== undefined ? { allowedKinds } : {}),
    ...(items !== undefined ? { items } : {}),
    ...(files !== undefined ? { files } : {}),
  }
}

function validateRemoveAttachment(args: readonly unknown[]): ChatRemoveAttachmentInput {
  const obj = requirePlainObject(requireSingleArg(args), ['attachmentId', 'conversationId'], '移除附件参数')
  const conversationId = obj.conversationId === undefined ? undefined : requireIdentifier(obj.conversationId, '对话标识')
  return {
    attachmentId: requireIdentifier(obj.attachmentId, '附件标识'),
    ...(conversationId !== undefined ? { conversationId } : {}),
  }
}

function validateSelectProjectFolder(args: readonly unknown[]): ChatSelectProjectFolderInput | undefined {
  const raw = optionalSingleArg(args)
  if (raw === undefined) return undefined
  const obj = requirePlainObject(raw, ['conversationId'], '项目目录选择参数')
  const conversationId = obj.conversationId === undefined ? undefined : requireIdentifier(obj.conversationId, '对话标识')
  return conversationId !== undefined ? { conversationId } : {}
}

function validateOpenProjectFolder(args: readonly unknown[]): ChatOpenProjectFolderInput {
  const raw = requireSingleArg(args)
  if (isRecord(raw) && 'projectId' in raw) return validateProjectIdOnly(args)
  const obj = requirePlainObject(raw, ['folderId', 'conversationId'], '打开文件夹参数')
  const folderId = requireIdentifier(obj.folderId, '文件夹标识')
  return obj.conversationId === undefined ? { folderId } : { folderId, conversationId: requireIdentifier(obj.conversationId, '对话标识') }
}

/** 写那段字时还带着哪几样。名字里的位置由对话服务去掉。 */
function parseDraftExtras(value: unknown): ChatDraftExtra[] {
  if (!Array.isArray(value) || value.length > 64) fail('未发送文字附带内容格式错误')
  return Array.from(value, (item: unknown) => {
    const { kind, name } = requirePlainObject(item, ['kind', 'name'], '未发送文字附带内容')
    if ((kind !== 'attachment' && kind !== 'skill' && kind !== 'folder') || typeof name !== 'string' || name.length > 1_024) fail('未发送文字附带内容格式错误')
    return { kind, name }
  })
}

const draftChoiceFields = ['modelId', 'reasoningEffort', 'permissionMode', 'interactionMode', 'fastMode']
const continuationFields = [...draftChoiceFields, 'retryText', 'retryExtras']
const heldQuestionFields = [...continuationFields, 'dismissed', 'unconfirmed']

function parseDraftChoice(obj: Record<string, unknown>): Omit<ChatDraftContinuation, 'retryText' | 'retryExtras'> {
  return {
    modelId: obj.modelId === null ? null : requireModelId(obj.modelId),
    reasoningEffort: obj.reasoningEffort === null ? null : requireSingleLineId(obj.reasoningEffort, '思考强度', 64),
    permissionMode: obj.permissionMode === null ? null : requireEnumValue(obj.permissionMode, CHAT_PERMISSION_MODES, '权限档位'),
    interactionMode: obj.interactionMode === null ? null : requireEnumValue(obj.interactionMode, CHAT_INTERACTION_MODES, '交互方式'),
    fastMode: obj.fastMode === null ? null : requireBoolean(obj.fastMode, '快速档开关'),
  }
}

function parseDraftContinuation(obj: Record<string, unknown>): ChatDraftContinuation {
  const { retryText, retryExtras } = obj
  if (retryText !== undefined && (typeof retryText !== 'string' || retryText.length > 200_000 || !retryText.trim())) fail('未发送文字格式错误')
  if (retryExtras !== undefined && retryText === undefined) fail('未发送文字附带内容格式错误')
  return {
    ...parseDraftChoice(obj),
    ...(retryText !== undefined ? { retryText } : {}),
    ...(retryExtras !== undefined ? { retryExtras: parseDraftExtras(retryExtras) } : {}),
  }
}

function parseHeldQuestions(value: unknown): ChatHeldQuestion[] {
  if (!Array.isArray(value) || value.length > 200) fail('未发送的问题格式错误')
  const questions: ChatHeldQuestion[] = []
  let bytes = 0
  for (const item of value) {
    const obj = requirePlainObject(item, heldQuestionFields, '未发送的问题')
    const choice = parseDraftContinuation(obj)
    if (choice.retryText === undefined) fail('未发送文字格式错误')
    const question = {
      ...choice, retryText: choice.retryText,
      ...(obj.dismissed !== undefined && { dismissed: requireBoolean(obj.dismissed, '放弃重试') }),
      ...(obj.unconfirmed !== undefined && { unconfirmed: requireBoolean(obj.unconfirmed, '未确认送达') }),
    }
    if (question.dismissed && question.unconfirmed) fail('未发送的问题格式错误')
    bytes += Buffer.byteLength(JSON.stringify(question))
    if (bytes > 8 * 1024 * 1024) fail('未发送的问题太长')
    questions.push(question)
  }
  return questions
}

function parseFolderMove(value: unknown, id: string | null): ChatSaveDraftInput['folderMove'] {
  const obj = requirePlainObject(value, ['from', 'to', 'text', 'extras'], '草稿交接')
  if (id === null) fail('没有说明草稿属于哪条对话')
  if ('from' in obj) {
    const from = requireIdentifier(obj.from, '原对话标识')
    if (from === id || Object.keys(obj).length !== 1) fail('原对话标识无效')
    return { from }
  }
  const to = requireIdentifier(obj.to, '新对话标识')
  if (to === id || typeof obj.text !== 'string' || obj.text.length > 200_000) fail('草稿交接格式错误')
  return { to, text: obj.text, ...(obj.extras !== undefined && { extras: parseDraftExtras(obj.extras) }) }
}

/** 正文不修剪，客户怎么写的就怎么存回去。是谁的、哪一段对话，由对话服务对着当前账号再查一遍。 */
function validateSaveDraft(args: readonly unknown[]): ChatSaveDraftInput {
  const obj = requirePlainObject(requireSingleArg(args), ['owner', 'conversationId', 'text', 'homeOverflow', 'homeFolderId', 'extras', 'unconfirmedText', 'unconfirmedExtras', 'unconfirmedRepeats', 'continuation', 'forkDraftChoice', 'heldQuestions', 'folderMove'], '未发送文字参数')
  const owner = requirePlainObject(obj.owner, ['siteId', 'userId'], '账号参数')
  const { siteId } = owner
  if (siteId !== 'xm' && siteId !== 'api') fail('账号参数格式错误')
  const { text, homeOverflow, extras, unconfirmedText, unconfirmedExtras, unconfirmedRepeats } = obj
  if (typeof text !== 'string' || text.length > 200_000) fail('未发送文字格式错误')
  if (homeOverflow !== undefined && (obj.conversationId !== null || typeof homeOverflow !== 'string' || homeOverflow.length > 200_000
    || !text.trim() || !homeOverflow.trim() || text.trimEnd().length + 1 + homeOverflow.length <= 200_000
    || unconfirmedText !== undefined || unconfirmedExtras !== undefined || unconfirmedRepeats !== undefined)) fail('未发送文字格式错误')
  if (unconfirmedText !== undefined && (typeof unconfirmedText !== 'string' || unconfirmedText.length > 200_000)) fail('未发送文字格式错误')
  const continuation = obj.continuation === undefined ? undefined : parseDraftContinuation(requirePlainObject(obj.continuation, continuationFields, '接续选项'))
  if (continuation && (obj.conversationId === null || (continuation.retryText && unconfirmedText !== undefined))) fail('接续选项格式错误')
  if (obj.forkDraftChoice !== undefined && (obj.conversationId === null || !text.trim())) fail('接续草稿选项格式错误')
  if (obj.heldQuestions !== undefined && obj.conversationId === null) fail('未发送的问题格式错误')
  const conversationId = obj.conversationId === null ? null : requireIdentifier(obj.conversationId, '对话标识')
  const choices = extras === undefined ? undefined : parseDraftExtras(extras)
  if (obj.homeFolderId !== undefined && (conversationId !== null || choices?.filter(item => item.kind === 'folder').length !== 1)) fail('草稿文件夹格式错误')
  if (obj.folderMove !== undefined && (!text.trim() || unconfirmedText !== undefined || continuation)) fail('草稿交接格式错误')
  return {
    owner: { siteId, userId: requireSafeIntInRange(owner.userId, '账号标识', 1, Number.MAX_SAFE_INTEGER) },
    ...(continuation && { continuation }),
    ...(obj.forkDraftChoice !== undefined && { forkDraftChoice: parseDraftChoice(requirePlainObject(obj.forkDraftChoice, draftChoiceFields, '接续草稿选项')) }),
    ...(obj.heldQuestions !== undefined && { heldQuestions: parseHeldQuestions(obj.heldQuestions) }),
    conversationId,
    ...(obj.folderMove !== undefined && { folderMove: parseFolderMove(obj.folderMove, conversationId) }),
    text,
    ...(homeOverflow !== undefined && { homeOverflow }),
    ...(obj.homeFolderId !== undefined && { homeFolderId: requireIdentifier(obj.homeFolderId, '草稿文件夹标识') }),
    ...(choices && { extras: choices }),
    ...(unconfirmedText !== undefined ? { unconfirmedText } : {}),
    ...(unconfirmedExtras !== undefined ? { unconfirmedExtras: parseDraftExtras(unconfirmedExtras) } : {}),
    ...(unconfirmedRepeats !== undefined ? { unconfirmedRepeats: requireSafeIntInRange(unconfirmedRepeats, '未发送文字重复次数', 0, 1_000_000) } : {}),
  }
}

function validateListConversations(args: readonly unknown[], allowUnfinished = false): {
  readonly unfinishedOnly?: true
  readonly providerId?: string
  readonly cursor?: string
  readonly limit?: number
} | undefined {
  const raw = optionalSingleArg(args)
  if (raw === undefined) return undefined
  const fields = ['providerId', 'cursor', 'limit']
  const obj = requirePlainObject(raw, allowUnfinished ? [...fields, 'unfinishedOnly'] : fields, '对话列表查询参数')
  if (Object.hasOwn(obj, 'unfinishedOnly')) {
    if (obj.unfinishedOnly !== true || Object.keys(obj).length !== 1) fail('对话列表查询参数格式错误')
    return { unfinishedOnly: true }
  }
  const providerId = obj.providerId === undefined ? undefined : requireProviderId(obj.providerId)
  const cursor = obj.cursor === undefined ? undefined : requireSingleLineId(obj.cursor, '分页游标', 256)
  const limit = obj.limit === undefined ? undefined : requireSafeIntInRange(obj.limit, '分页大小', 1, 200)
  return {
    ...(providerId !== undefined ? { providerId } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(limit !== undefined ? { limit } : {}),
  }
}

function validateGetConversationStatus(args: readonly unknown[]): ChatStatusInput | undefined {
  const raw = optionalSingleArg(args)
  if (raw === undefined) return undefined
  const { providerId, query } = requirePlainObject(raw, ['providerId', 'query'], '对话状态查询参数')
  if (query !== undefined && (typeof query !== 'string' || query.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(query))) {
    fail('对话搜索内容格式错误')
  }
  return {
    ...(providerId !== undefined ? { providerId: requireProviderId(providerId) } : {}),
    ...(query !== undefined ? { query } : {}),
  }
}

function validateMarkConversationRead(args: readonly unknown[]): ChatMarkReadInput {
  const { conversationId, answeredAt, readSessionId } = requirePlainObject(
    requireSingleArg(args), ['conversationId', 'answeredAt', 'readSessionId'], '对话已读参数',
  )
  if (answeredAt !== null) {
    if (typeof answeredAt !== 'string' || answeredAt.length !== 24) fail('回答时间格式错误')
    const date = new Date(answeredAt)
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== answeredAt) fail('回答时间格式错误')
  }
  return { conversationId: requireIdentifier(conversationId, '对话标识'), answeredAt, readSessionId: requireIdentifier(readSessionId, '登录标记') }
}

function requireChatProjectId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) fail('项目标识格式错误')
  return value
}

function validateUpdateProject(args: readonly unknown[]): ChatUpdateProjectInput {
  const raw = requireSingleArg(args)
  if (!isRecord(raw)) fail('项目更新参数格式错误')
  const { action } = raw
  if (action === 'rename') {
    const { projectId, displayName } = requirePlainObject(raw, ['action', 'projectId', 'displayName'], '项目改名参数')
    if (displayName !== null && !isChatProjectDisplayName(displayName)) fail('项目名称格式错误')
    return { action, projectId: requireChatProjectId(projectId), displayName: displayName === null ? null : displayName.trim() }
  }
  if (action !== 'pin' && action !== 'remove') fail('项目操作类型格式错误')
  const fields = action === 'pin' ? ['action', 'projectId', 'providerId', 'pinned'] : ['action', 'projectId', 'providerId']
  const obj = requirePlainObject(raw, fields, '项目更新参数')
  const projectId = requireChatProjectId(obj.projectId)
  const providerId = requireEnumValue(obj.providerId, CHAT_PROJECT_PROVIDERS, '工具标识')
  if (action === 'pin') return { action, projectId, providerId, pinned: requireBoolean(obj.pinned, '项目置顶状态') }
  return { action, projectId, providerId }
}

function validateProjectIdOnly(args: readonly unknown[]): { readonly projectId: string } {
  const obj = requirePlainObject(requireSingleArg(args), ['projectId'], '项目目录参数')
  return { projectId: requireChatProjectId(obj.projectId) }
}

function validateGetToolColumnPreferences(args: readonly unknown[]): { readonly providerId: string } {
  const obj = requirePlainObject(requireSingleArg(args), ['providerId'], '工具栏设置参数')
  return { providerId: requireEnumValue(obj.providerId, CHAT_PROJECT_PROVIDERS, '工具标识') }
}

function validateUpdateToolColumnPreferences(args: readonly unknown[]): ChatUpdateToolColumnPreferencesInput {
  const obj = requirePlainObject(requireSingleArg(args), ['providerId', 'collapsed', 'order'], '工具栏设置参数')
  const providerId = requireEnumValue(obj.providerId, CHAT_PROJECT_PROVIDERS, '工具标识')
  const collapsed = optionalBoolean(obj.collapsed, '收起状态')
  const order = obj.order === undefined ? undefined : requireEnumValue(obj.order, CHAT_TOOL_COLUMN_ORDERS, '排序方式')
  if (collapsed === undefined && order === undefined) fail('请选择要修改的工具栏设置')
  return {
    providerId,
    ...(collapsed !== undefined ? { collapsed } : {}),
    ...(order !== undefined ? { order } : {}),
  }
}

function validateConversationIdOnly(args: readonly unknown[]): { readonly conversationId: string } {
  const obj = requirePlainObject(requireSingleArg(args), ['conversationId'], '对话参数')
  return { conversationId: requireIdentifier(obj.conversationId, '对话标识') }
}

function validateFolderStatus(args: readonly unknown[]) {
  const raw = requireSingleArg(args)
  return isRecord(raw) && 'conversationId' in raw ? validateConversationIdOnly(args) : validateProjectIdOnly(args)
}

function validateConversationFork(args: readonly unknown[]) {
  const obj = requirePlainObject(requireSingleArg(args), ['conversationId', 'replacementId'], '接续对话参数')
  const conversationId = requireIdentifier(obj.conversationId, '对话标识')
  return 'replacementId' in obj ? { conversationId, replacementId: requireChatProjectId(obj.replacementId) } : { conversationId }
}

function validateGetConversation(args: readonly unknown[]): ChatGetConversationInput {
  const obj = requirePlainObject(requireSingleArg(args), ['conversationId', 'beforeMessageId', 'limit'], '对话查询参数')
  const beforeMessageId = obj.beforeMessageId === undefined ? undefined : requireIdentifier(obj.beforeMessageId, '消息标识')
  const limit = obj.limit === undefined ? undefined : requireSafeIntInRange(obj.limit, '分页大小', 1, 200)
  return {
    conversationId: requireIdentifier(obj.conversationId, '对话标识'),
    ...(beforeMessageId !== undefined ? { beforeMessageId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  }
}

function validateFileChangeRef(args: readonly unknown[]): ChatFileChangeRefInput {
  const obj = requirePlainObject(requireSingleArg(args), ['conversationId', 'changeId'], '文件改动参数')
  return {
    conversationId: requireIdentifier(obj.conversationId, '对话标识'),
    changeId: requireIdentifier(obj.changeId, '改动标识'),
  }
}

function validateCreateConversation(args: readonly unknown[]): ChatCreateConversationInput {
  const obj = requirePlainObject(
    requireSingleArg(args),
    [...CHAT_PROJECT_CONVERSATION_FIELDS, 'projectFolderId'],
    '新建对话参数',
  )
  // 显式传 null 也表示选了默认目录，不能与已有项目同时指定。
  if ('projectId' in obj && 'projectFolderId' in obj) fail('请只选择一个项目或文件夹')
  const projectId = 'projectId' in obj ? requireChatProjectId(obj.projectId) : undefined
  const providerId = projectId === undefined
    ? requireProviderId(obj.providerId)
    : requireEnumValue(obj.providerId, CHAT_PROJECT_PROVIDERS, '工具标识')
  const billingSourceKind = obj.billingSourceKind === undefined
    ? undefined
    : requireEnumValue(obj.billingSourceKind, CHAT_BILLING_SOURCES, '计费来源')
  const title = optionalTrimmedString(obj.title, '对话标题', 256)
  const modelId = obj.modelId === undefined ? undefined : requireModelId(obj.modelId)
  const reasoningEffort = parseNullableEffort(obj.reasoningEffort)
  const permissionMode = obj.permissionMode === undefined
    ? undefined
    : requireEnumValue(obj.permissionMode, CHAT_PERMISSION_MODES, '权限档位')
  const interactionMode = obj.interactionMode === undefined
    ? undefined
    : requireEnumValue(obj.interactionMode, CHAT_INTERACTION_MODES, '交互方式')
  const fastMode = optionalBoolean(obj.fastMode, '快速档')
  const projectLabel = obj.projectLabel === undefined || obj.projectLabel === null
    ? obj.projectLabel
    : requireDisplayLabel(obj.projectLabel, '项目标签', 256)
  const projectFolderId = obj.projectFolderId === undefined || obj.projectFolderId === null
    ? obj.projectFolderId
    : requireIdentifier(obj.projectFolderId, '项目目录标识')
  return {
    providerId,
    ...(billingSourceKind !== undefined ? { billingSourceKind } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(interactionMode !== undefined ? { interactionMode } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
    ...(projectLabel !== undefined ? { projectLabel } : {}),
    ...(projectFolderId !== undefined ? { projectFolderId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
  }
}

function validateUpdateConversationOptions(args: readonly unknown[]): ChatUpdateConversationOptionsInput {
  const obj = requirePlainObject(
    requireSingleArg(args),
    ['conversationId', 'modelId', 'reasoningEffort', 'permissionMode', 'interactionMode', 'fastMode', 'pendingAttachmentIds'],
    '对话选项更新参数',
  )
  const modelId = obj.modelId === undefined ? undefined : requireModelId(obj.modelId)
  const reasoningEffort = parseNullableEffort(obj.reasoningEffort)
  const permissionMode = obj.permissionMode === undefined
    ? undefined
    : requireEnumValue(obj.permissionMode, CHAT_PERMISSION_MODES, '权限档位')
  const interactionMode = obj.interactionMode === undefined
    ? undefined
    : requireEnumValue(obj.interactionMode, CHAT_INTERACTION_MODES, '交互方式')
  const fastMode = optionalBoolean(obj.fastMode, '快速档')
  const pendingAttachmentIds = obj.pendingAttachmentIds === undefined
    ? undefined
    : requireBoundedStringArray(obj.pendingAttachmentIds, '待发送附件列表', 32, (item) => requireIdentifier(item, '附件标识'))
  return {
    conversationId: requireIdentifier(obj.conversationId, '对话标识'),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(interactionMode !== undefined ? { interactionMode } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
    ...(pendingAttachmentIds !== undefined ? { pendingAttachmentIds } : {}),
  }
}

function parseMessageAttachmentInput(value: unknown): ChatMessageAttachmentInput {
  const obj = requirePlainObject(value, ['attachmentId', 'name', 'kind', 'mimeType', 'sizeBytes'], '消息附件参数')
  const mimeType = obj.mimeType === undefined ? undefined : requireSingleLineId(obj.mimeType, '媒体类型', 128)
  return {
    attachmentId: requireIdentifier(obj.attachmentId, '附件标识'),
    name: requireDisplayLabel(obj.name, '附件名称', 256),
    kind: requireEnumValue(obj.kind, CHAT_ATTACHMENT_KINDS, '附件类型'),
    ...(mimeType !== undefined ? { mimeType } : {}),
    sizeBytes: requireSafeIntInRange(obj.sizeBytes, '附件大小', 0, 512 * 1024 * 1024),
  }
}

function validateSendMessage(args: readonly unknown[]): ChatSendMessageInput {
  const obj = requirePlainObject(
    requireSingleArg(args),
    ['conversationId', 'clientRequestId', 'text', 'skillIds', 'attachments', 'modelId', 'reasoningEffort', 'permissionMode', 'interactionMode', 'fastMode'],
    '发送消息参数',
  )
  // 不修剪空白：编号要原样拿去去重，改动一个字符就成了另一条。
  const clientRequestId = obj.clientRequestId
  if (typeof clientRequestId !== 'string' || !CLIENT_REQUEST_ID_PATTERN.test(clientRequestId)) fail('发送编号格式错误')
  const text = obj.text
  if (typeof text !== 'string' || !text.trim() || text.length > 200_000 || text.includes('\0')) {
    fail('消息内容格式错误')
  }
  const skillIds = obj.skillIds === undefined
    ? undefined
    : requireBoundedStringArray(obj.skillIds, '技能列表', 32, (item) => requireSingleLineId(item, '技能标识', 128))
  let attachments: ChatMessageAttachmentInput[] | undefined
  if (obj.attachments !== undefined) {
    if (!Array.isArray(obj.attachments) || obj.attachments.length > 32) fail('消息附件列表格式错误')
    attachments = []
    for (let index = 0; index < obj.attachments.length; index += 1) {
      attachments.push(parseMessageAttachmentInput(obj.attachments[index]))
    }
  }
  const modelId = obj.modelId === undefined ? undefined : requireModelId(obj.modelId)
  const reasoningEffort = parseNullableEffort(obj.reasoningEffort)
  const permissionMode = obj.permissionMode === undefined
    ? undefined
    : requireEnumValue(obj.permissionMode, CHAT_PERMISSION_MODES, '权限档位')
  const interactionMode = obj.interactionMode === undefined
    ? undefined
    : requireEnumValue(obj.interactionMode, CHAT_INTERACTION_MODES, '交互方式')
  const fastMode = optionalBoolean(obj.fastMode, '快速档')
  return {
    conversationId: requireIdentifier(obj.conversationId, '对话标识'),
    clientRequestId,
    text,
    ...(skillIds !== undefined ? { skillIds } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(interactionMode !== undefined ? { interactionMode } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
  }
}

function validateUpdateConversation(args: readonly unknown[]): ChatUpdateConversationInput {
  const obj = requirePlainObject(requireSingleArg(args), ['conversationId', 'title', 'pinned', 'dismissUnfinishedTurnId'], '对话更新参数')
  if (Object.hasOwn(obj, 'dismissUnfinishedTurnId')) {
    if (Object.keys(obj).length !== 2) fail('对话更新参数格式错误')
    return {
      conversationId: requireIdentifier(obj.conversationId, '对话标识'),
      dismissUnfinishedTurnId: requireIdentifier(obj.dismissUnfinishedTurnId, '轮次标识'),
    }
  }
  const title = obj.title === undefined ? undefined : requireDisplayLabel(obj.title, '对话标题', 256)
  const pinned = optionalBoolean(obj.pinned, '置顶')
  if (title === undefined && pinned === undefined) fail('对话更新参数格式错误')
  return {
    conversationId: requireIdentifier(obj.conversationId, '对话标识'),
    ...(title !== undefined ? { title } : {}),
    ...(pinned !== undefined ? { pinned } : {}),
  }
}

function validateStopTurn(args: readonly unknown[]): { readonly conversationId: string; readonly turnId?: string } {
  const obj = requirePlainObject(requireSingleArg(args), ['conversationId', 'turnId'], '停止回复参数')
  const turnId = obj.turnId === undefined ? undefined : requireIdentifier(obj.turnId, '轮次标识')
  return {
    conversationId: requireIdentifier(obj.conversationId, '对话标识'),
    ...(turnId !== undefined ? { turnId } : {}),
  }
}

function validateRespondInteractiveRequest(args: readonly unknown[]): ChatInteractiveResponseInput {
  const raw = requireSingleArg(args)
  if (!isRecord(raw) || (raw.kind !== 'permission' && raw.kind !== 'question' && raw.kind !== 'plan')) {
    fail('交互确认类型格式错误')
  }
  if (raw.kind === 'permission') {
    const obj = requirePlainObject(
      raw,
      ['kind', 'conversationId', 'requestId', 'decision', 'sessionRevision'],
      '权限确认参数',
    )
    const sessionRevision = obj.sessionRevision === undefined
      ? undefined
      : requireSafeIntInRange(obj.sessionRevision, '会话代次', 0, 1_000_000_000)
    return {
      kind: 'permission',
      conversationId: requireIdentifier(obj.conversationId, '对话标识'),
      requestId: requireIdentifier(obj.requestId, '请求标识'),
      decision: requireEnumValue(obj.decision, CHAT_PERMISSION_DECISIONS, '权限决定'),
      ...(sessionRevision !== undefined ? { sessionRevision } : {}),
    }
  }
  if (raw.kind === 'plan') {
    const obj = requirePlainObject(raw, ['kind', 'conversationId', 'requestId', 'decision', 'sessionRevision'], '计划确认参数')
    const sessionRevision = obj.sessionRevision === undefined
      ? undefined
      : requireSafeIntInRange(obj.sessionRevision, '会话代次', 0, 1_000_000_000)
    return {
      kind: 'plan',
      conversationId: requireIdentifier(obj.conversationId, '对话标识'),
      requestId: requireIdentifier(obj.requestId, '请求标识'),
      decision: requireEnumValue(obj.decision, CHAT_PLAN_DECISIONS, '计划决定'),
      ...(sessionRevision !== undefined ? { sessionRevision } : {}),
    }
  }
  const obj = requirePlainObject(
    raw,
    ['kind', 'conversationId', 'requestId', 'answers', 'freeTextNote', 'unanswered', 'freeTextAnswers', 'sessionRevision'],
    '问答响应参数',
  )
  if (!isRecord(obj.answers)) fail('问答选项结果格式错误')
  const answerKeys = Object.keys(obj.answers)
  if (answerKeys.length > 8) fail('问答题目数量超出限制')
  const answers: Record<string, readonly string[]> = {}
  for (const key of answerKeys) {
    const cleanKey = requireIdentifier(key, '题号')
    answers[cleanKey] = requireBoundedStringArray(
      obj.answers[key],
      '选项回答',
      20,
      (item) => requireNonEmptyString(item, '选项文本', 2_000),
    )
  }
  let freeTextAnswers: Record<string, string> | undefined
  if (obj.freeTextAnswers !== undefined) {
    if (!isRecord(obj.freeTextAnswers)) fail('自由输入回答格式错误')
    const freeKeys = Object.keys(obj.freeTextAnswers)
    if (freeKeys.length > 8) fail('自由输入题目数量超出限制')
    freeTextAnswers = {}
    for (const key of freeKeys) {
      const cleanKey = requireIdentifier(key, '题号')
      const entry = obj.freeTextAnswers[key]
      if (typeof entry !== 'string' || entry.length > 2_000 || entry.includes('\0')) fail('自由输入文本格式错误')
      freeTextAnswers[cleanKey] = entry
    }
  }
  let freeTextNote: string | undefined
  if (obj.freeTextNote !== undefined) {
    if (typeof obj.freeTextNote !== 'string' || obj.freeTextNote.length > 2_000 || obj.freeTextNote.includes('\0')) {
      fail('补充说明格式错误')
    }
    freeTextNote = obj.freeTextNote
  }
  const unanswered = optionalBoolean(obj.unanswered, '未作答标记')
  const sessionRevision = obj.sessionRevision === undefined
    ? undefined
    : requireSafeIntInRange(obj.sessionRevision, '会话代次', 0, 1_000_000_000)
  return {
    kind: 'question',
    conversationId: requireIdentifier(obj.conversationId, '对话标识'),
    requestId: requireIdentifier(obj.requestId, '请求标识'),
    answers,
    ...(freeTextNote !== undefined ? { freeTextNote } : {}),
    ...(unanswered !== undefined ? { unanswered } : {}),
    ...(freeTextAnswers !== undefined ? { freeTextAnswers } : {}),
    ...(sessionRevision !== undefined ? { sessionRevision } : {}),
  }
}

function validateCompactContext(args: readonly unknown[]): ChatCompactContextInput {
  const obj = requirePlainObject(requireSingleArg(args), ['conversationId', 'instructions'], '上下文压缩参数')
  let instructions: string | undefined
  if (obj.instructions !== undefined) {
    if (typeof obj.instructions !== 'string' || obj.instructions.length > 4_096 || obj.instructions.includes('\0')) {
      fail('压缩指令格式错误')
    }
    instructions = obj.instructions
  }
  return {
    conversationId: requireIdentifier(obj.conversationId, '对话标识'),
    ...(instructions !== undefined ? { instructions } : {}),
  }
}

function validateStartVoiceInput(args: readonly unknown[]): ChatStartVoiceInputInput | undefined {
  const raw = optionalSingleArg(args)
  if (raw === undefined) return undefined
  const obj = requirePlainObject(raw, ['conversationId'], '开始语音输入参数')
  const conversationId = obj.conversationId === undefined ? undefined : requireIdentifier(obj.conversationId, '对话标识')
  return conversationId !== undefined ? { conversationId } : {}
}

function validateStopVoiceInput(args: readonly unknown[]): ChatStopVoiceInputInput | undefined {
  const raw = optionalSingleArg(args)
  if (raw === undefined) return undefined
  const obj = requirePlainObject(raw, ['cancel'], '结束语音输入参数')
  const cancel = optionalBoolean(obj.cancel, '取消语音标记')
  return cancel !== undefined ? { cancel } : {}
}

function validateWindowReportReady(args: readonly unknown[]): UiWindowActivity {
  const obj = requirePlainObject(requireSingleArg(args), ['busy', 'work'], '窗口就绪报告参数')
  const busy = requireBoolean(obj.busy, '忙碌标记')
  const work = requireBoundedStringArray(
    obj.work,
    '活动任务列表',
    WINDOW_RESTART_WORK.size,
    (item) => requireEnumValue(item, WINDOW_RESTART_WORK, '活动任务标识'),
  )
  return { busy, work: [...new Set(work)] }
}

function validateWindowThemeChoice(args: readonly unknown[]): Parameters<UiWindowService['setThemeChoice']>[0] {
  const obj = requirePlainObject(requireSingleArg(args), ['choice'], '外观参数')
  return { choice: requireEnumValue(obj.choice, WINDOW_THEME_CHOICES, '外观') }
}

function validateWindowLinkTarget(args: readonly unknown[]): Parameters<UiWindowService['openLink']>[0] {
  const obj = requirePlainObject(requireSingleArg(args), ['target'], '打开网页参数')
  return { target: requireEnumValue(obj.target, WINDOW_LINK_TARGETS, '网页') }
}

function validateRecoveryFailure(args: readonly unknown[]): Parameters<UiRecoveryService['reportFailure']>[0] {
  const obj = requirePlainObject(requireSingleArg(args), ['page', 'message'], '出错参数')
  // 错误原文多长都有，截短了照样记，不能因为太长就换不了页。
  if (typeof obj.message !== 'string') fail('出错内容格式错误')
  return { page: requireEnumValue(obj.page, RECOVERY_PAGES, '页面'), message: obj.message.slice(0, 500) }
}

/**
 * 78 条 1.0 隔离通道入参白名单校验表（I5）：逐条严格校验参数数量、对象白名单键值、类型、长度和枚举范围。
 */
export const uiBridgeValidators: Readonly<Record<UiBridgeInvokeChannel, UiBridgeValidator>> = {
  'xingmang-ui:account.getCapabilities': assertNoArgs,
  'xingmang-ui:account.getSession': assertNoArgs,
  'xingmang-ui:account.login': validateAccountLogin,
  'xingmang-ui:account.submitTwoFactorCode': validateTwoFactorCode,
  'xingmang-ui:account.reauthenticate': validateReauthenticate,
  'xingmang-ui:account.getRememberedLogin': assertNoArgs,
  'xingmang-ui:account.clearRememberedLogin': assertNoArgs,
  'xingmang-ui:account.copyResetTemporaryPassword': assertNoArgs,
  'xingmang-ui:account.cancelTwoFactorLogin': assertNoArgs,
  'xingmang-ui:account.sendRegistrationCode': validateEmailCode,
  'xingmang-ui:account.register': validateRegister,
  'xingmang-ui:account.sendPasswordResetCode': validateEmailCode,
  'xingmang-ui:account.resetPassword': validateResetPassword,
  'xingmang-ui:account.listSavedAccounts': assertNoArgs,
  'xingmang-ui:account.switchSavedAccount': validateSavedAccountId,
  'xingmang-ui:account.removeSavedAccount': validateSavedAccountId,
  'xingmang-ui:account.logout': assertNoArgs,
  'xingmang-ui:account.getProfile': assertNoArgs,
  'xingmang-ui:account.updateDisplayName': validateUpdateDisplayName,
  'xingmang-ui:account.changePassword': validateChangePassword,
  'xingmang-ui:account.listLoginDevices': assertNoArgs,
  'xingmang-ui:account.revokeLoginDevice': validateRevokeLoginDevice,
  'xingmang-ui:account.revokeOtherLoginDevices': assertNoArgs,

  'xingmang-ui:billing.getCapabilities': assertNoArgs,
  'xingmang-ui:billing.getBalance': assertNoArgs,
  'xingmang-ui:billing.topup.getTopupInfo': assertNoArgs,
  'xingmang-ui:billing.topup.quoteTopupAmount': validateTopupQuote,
  'xingmang-ui:billing.topup.createTopupPayment': validateTopupPayment,
  'xingmang-ui:billing.topup.closePaymentWindow': assertNoArgs,
  'xingmang-ui:billing.topup.listTopupOrders': validateTopupOrdersQuery,
  'xingmang-ui:billing.topup.redeemTopupCode': validateRedeemTopupCode,
  'xingmang-ui:billing.topup.transferAffiliateQuota': validateAffiliateTransfer,
  'xingmang-ui:billing.topup.openInvoicePortal': assertNoArgs,
  'xingmang-ui:billing.subscription.listPlans': assertNoArgs,
  'xingmang-ui:billing.subscription.getSelf': assertNoArgs,
  'xingmang-ui:billing.subscription.updateBillingPreference': validateBillingPreference,
  'xingmang-ui:billing.subscription.createSubscriptionPayment': validateSubscriptionPayment,
  'xingmang-ui:billing.subscription.purchaseWithBalance': validatePurchaseSubscriptionBalance,
  'xingmang-ui:billing.subscription.closePaymentWindow': assertNoArgs,

  'xingmang-ui:chat.listProviders': validateIncludeUnverified,
  'xingmang-ui:chat.getDefaultProvider': validateIncludeUnverified,
  'xingmang-ui:chat.setDefaultProvider': validateProviderIdOnly,
  'xingmang-ui:chat.getProviderOptions': validateGetProviderOptions,
  'xingmang-ui:chat.getDefaults': validateProviderIdOnly,
  'xingmang-ui:chat.updateDefaults': validateUpdateDefaults,
  'xingmang-ui:chat.selectAttachments': validateSelectAttachments,
  'xingmang-ui:chat.removeAttachment': validateRemoveAttachment,
  'xingmang-ui:chat.selectProjectFolder': validateSelectProjectFolder,
  'xingmang-ui:chat.openProjectFolder': validateOpenProjectFolder,
  'xingmang-ui:chat.getProjectFolderStatus': validateFolderStatus,
  'xingmang-ui:chat.getToolColumnPreferences': validateGetToolColumnPreferences,
  'xingmang-ui:chat.updateToolColumnPreferences': validateUpdateToolColumnPreferences,
  'xingmang-ui:chat.listDrafts': assertNoArgs,
  'xingmang-ui:chat.saveDraft': validateSaveDraft,
  'xingmang-ui:chat.listConversations': args => validateListConversations(args, true),
  'xingmang-ui:chat.listProjects': validateListConversations,
  'xingmang-ui:chat.getConversationStatus': validateGetConversationStatus,
  'xingmang-ui:chat.markConversationRead': validateMarkConversationRead,
  'xingmang-ui:chat.updateProject': validateUpdateProject,
  'xingmang-ui:chat.reselectProjectFolder': validateProjectIdOnly,
  'xingmang-ui:chat.getConversation': validateGetConversation,
  'xingmang-ui:chat.getFileChangeDiff': validateFileChangeRef,
  'xingmang-ui:chat.openFileChangeInSystemApp': validateFileChangeRef,
  'xingmang-ui:chat.revealFileChangeInFolder': validateFileChangeRef,
  'xingmang-ui:chat.createConversation': validateCreateConversation,
  'xingmang-ui:chat.updateConversationOptions': validateUpdateConversationOptions,
  'xingmang-ui:chat.sendMessage': validateSendMessage,
  'xingmang-ui:chat.stopTurn': validateStopTurn,
  'xingmang-ui:chat.updateConversation': validateUpdateConversation,
  'xingmang-ui:chat.removeConversation': validateConversationIdOnly,
  'xingmang-ui:chat.exportConversation': validateConversationIdOnly,
  'xingmang-ui:chat.resetConversationRecords': assertNoArgs,
  'xingmang-ui:chat.respondInteractiveRequest': validateRespondInteractiveRequest,
  'xingmang-ui:chat.openInNativeApp': validateConversationIdOnly,
  'xingmang-ui:chat.forkConversationToCli': validateConversationFork,
  'xingmang-ui:chat.compactContext': validateCompactContext,
  'xingmang-ui:chat.getVoiceInputState': assertNoArgs,
  'xingmang-ui:chat.downloadVoiceModel': assertNoArgs,
  'xingmang-ui:chat.cancelVoiceModelDownload': assertNoArgs,
  'xingmang-ui:chat.openSystemMicrophoneSettings': assertNoArgs,
  'xingmang-ui:chat.startVoiceInput': validateStartVoiceInput,
  'xingmang-ui:chat.stopVoiceInput': validateStopVoiceInput,

  'xingmang-ui:window.getState': assertNoArgs,
  'xingmang-ui:window.minimize': assertNoArgs,
  'xingmang-ui:window.retrySignIn': assertNoArgs,
  'xingmang-ui:window.restartApp': assertNoArgs,
  'xingmang-ui:window.toggleMaximize': assertNoArgs,
  'xingmang-ui:window.close': assertNoArgs,
  'xingmang-ui:window.setThemeChoice': validateWindowThemeChoice,
  'xingmang-ui:window.openLink': validateWindowLinkTarget,
  'xingmang-ui:window.reportReady': validateWindowReportReady,
  'xingmang-ui:recovery.reportFailure': validateRecoveryFailure,
  'xingmang-ui:recovery.getInfo': assertNoArgs,
  'xingmang-ui:recovery.reload': assertNoArgs,
  'xingmang-ui:recovery.exportReport': assertNoArgs,
  'xingmang-ui:recovery.openReportFolder': assertNoArgs,
  'xingmang-ui:recovery.returnToClassic': assertNoArgs,
}
