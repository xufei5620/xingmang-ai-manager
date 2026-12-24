import http from 'node:http'
import https from 'node:https'

export const XM_BLOCKED_ORCA_CLOUD_DOMAINS = [
  'orca.dev',
  'onorca.dev',
  'stably.ai',
  'clerk.accounts.dev',
  'posthog.com',
  'backend.composio.dev',
  'dns.google',
  'cdn.agentclientprotocol.com',
  'huggingface.co',
  'schemastore.org',
  'json-schema.org',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'avatars.githubusercontent.com',
  'docs.canvas.best',
  'hm.baidu.com',
  'googletagmanager.com'
] as const

const XM_BLOCKED_ORCA_PATH_PREFIXES = [
  { hostname: 'www.google.com', pathPrefix: '/s2/favicons' },
  { hostname: 'github.com', pathPrefix: '/stablyai/orca' },
  { hostname: 'raw.githubusercontent.com', pathPrefix: '/stablyai/orca' },
  { hostname: 'github.com', pathPrefix: '/stablyai/orca-plugins' },
  { hostname: 'github.com', pathPrefix: '/stablyai/orca-community-plugins' }
] as const

const XM_BLOCKED_ORCA_URL_SUBSTRINGS = ['antigravity-cli-auto-updater'] as const

export interface BlockedCloudAttempt {
  readonly origin: string
  readonly method: string
  readonly at: number
}

export interface XmDecloudNetworkGuardHandle {
  isActive(): boolean
  getBlockedAttempts(): readonly BlockedCloudAttempt[]
  uninstall(): void
}

const MAX_BLOCKED_LOG = 200

const UNSAFE_CHILD_ENV_KEYS = new Set([
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_PATH',
  'NODE_REPL_HISTORY',
  'PSMODULEPATH',
  'DOTNET_STARTUP_HOOKS',
  'DOTNET_ADDITIONAL_DEPS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BROWSER',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'SSLKEYLOGFILE',
  'ENV',
  'BASH_ENV',
  'PERL5OPT',
  'RUBYOPT',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'JAVA_TOOL_OPTIONS',
  'ORCA_CONNECTOR_URL',
  'ORCA_PUSH_GATEWAY_URL',
  'ORCA_ARTIFACTS_API_URL',
  'ORCA_RELAY_URL'
])

const UNSAFE_CHILD_ENV_PREFIXES = [
  'ORCA_CLOUD_',
  'ORCA_CONNECTOR_',
  'ORCA_PUSH_GATEWAY_',
  'ORCA_ARTIFACTS_',
  'POSTHOG_',
  'CLERK_',
  'BASH_FUNC_',
  'PYTHON'
] as const

export function sanitizeOrcaChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue
    const upper = key.toUpperCase()
    if (UNSAFE_CHILD_ENV_KEYS.has(upper)) continue
    if (UNSAFE_CHILD_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue
    clean[key] = value
  }
  clean.XINGMANG_ORCA_DECLOUD = '1'
  if (!clean.NODE_ENV) {
    clean.NODE_ENV = 'production'
  }
  return clean
}

function normalizeHostname(rawHostname: string): string {
  return rawHostname.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.+$/, '')
}

export function isBlockedOrcaCloudHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname)
  if (!normalized) return false
  return XM_BLOCKED_ORCA_CLOUD_DOMAINS.some(
    (domain) => normalized === domain || normalized.endsWith(`.${domain}`)
  )
}

function isBlockedOrcaCloudParsedUrl(parsed: URL): boolean {
  const normalized = normalizeHostname(parsed.hostname)
  if (!normalized) return false
  if (isBlockedOrcaCloudHostname(normalized)) return true
  const pathname = parsed.pathname.toLowerCase()
  if (
    XM_BLOCKED_ORCA_PATH_PREFIXES.some(
      (rule) =>
        normalized === rule.hostname &&
        (pathname === rule.pathPrefix || pathname.startsWith(`${rule.pathPrefix}/`))
    )
  ) {
    return true
  }
  const fullLower = parsed.toString().toLowerCase()
  return XM_BLOCKED_ORCA_URL_SUBSTRINGS.some((token) => fullLower.includes(token))
}

export function parseBlockedOrcaCloudOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    if (!isBlockedOrcaCloudParsedUrl(parsed)) return null
    return parsed.origin
  } catch {
    return null
  }
}

export function isBlockedOrcaCloudUrl(rawUrl: string): boolean {
  return parseBlockedOrcaCloudOrigin(rawUrl) !== null
}

function readFetchTargetUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  if (input && typeof input === 'object' && typeof input.url === 'string') return input.url
  return ''
}

function readFetchMethod(input: string | URL | Request, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase()
  if (
    typeof input === 'object' &&
    input !== null &&
    !(input instanceof URL) &&
    typeof input.method === 'string'
  ) {
    return input.method.toUpperCase()
  }
  return 'GET'
}

interface HttpRequestTargetInfo {
  readonly url: string
  readonly method: string
}

function readHttpRequestTarget(
  first: unknown,
  second: unknown,
  defaultProtocol: 'http:' | 'https:'
): HttpRequestTargetInfo {
  const options =
    typeof first === 'object' && first !== null && !(first instanceof URL)
      ? (first as Record<string, unknown>)
      : typeof second === 'object' && second !== null && typeof second !== 'function'
        ? (second as Record<string, unknown>)
        : undefined
  const method =
    typeof options?.method === 'string' ? options.method.toUpperCase() : 'GET'

  if (typeof first === 'string') {
    return { url: first, method }
  }
  if (first instanceof URL) {
    return { url: first.toString(), method }
  }
  if (options) {
    if (typeof options.href === 'string') {
      return { url: options.href, method }
    }
    const protocol =
      typeof options.protocol === 'string' ? options.protocol : defaultProtocol
    const rawHost =
      typeof options.hostname === 'string'
        ? options.hostname
        : typeof options.host === 'string'
          ? options.host
          : ''
    if (rawHost) {
      const hostPart = rawHost.includes(':') && !rawHost.startsWith('[') ? rawHost : rawHost
      const pathPart = typeof options.path === 'string' ? options.path : '/'
      return { url: `${protocol}//${hostPart}${pathPart.startsWith('/') ? pathPart : `/${pathPart}`}`, method }
    }
  }
  return { url: '', method }
}

const GUARD_SYMBOL = Symbol.for('xingmang.orca.decloudNetworkGuard')

interface GuardRegistry {
  [GUARD_SYMBOL]?: XmDecloudNetworkGuardHandle | null
}

function installOnObject<T extends object, K extends keyof T>(
  target: T,
  key: K,
  replacement: T[K]
): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key)
  const original = target[key]
  if (descriptor && descriptor.writable === false && descriptor.configurable) {
    Object.defineProperty(target, key, {
      value: replacement,
      writable: true,
      configurable: true,
      enumerable: descriptor.enumerable
    })
    return () => {
      Object.defineProperty(target, key, descriptor)
    }
  }
  target[key] = replacement
  return () => {
    target[key] = original
  }
}

export function installXmDecloudNetworkGuard(): XmDecloudNetworkGuardHandle {
  const registry = globalThis as unknown as GuardRegistry
  const existing = registry[GUARD_SYMBOL]
  if (existing && existing.isActive()) {
    return existing
  }

  let active = true
  const blockedAttempts: BlockedCloudAttempt[] = []
  const restores: Array<() => void> = []

  const recordBlocked = (origin: string, method: string): void => {
    if (blockedAttempts.length >= MAX_BLOCKED_LOG) {
      blockedAttempts.shift()
    }
    blockedAttempts.push({ origin, method, at: Date.now() })
  }

  const originalFetch = globalThis.fetch
  if (typeof originalFetch === 'function') {
    const guardedFetch: typeof fetch = (input, init) => {
      const targetUrl = readFetchTargetUrl(input)
      const blockedOrigin = parseBlockedOrcaCloudOrigin(targetUrl)
      if (blockedOrigin) {
        const method = readFetchMethod(input, init)
        recordBlocked(blockedOrigin, method)
        return Promise.reject(
          new Error(`[xm-decloud] Blocked Orca cloud fetch to ${blockedOrigin}`)
        )
      }
      return originalFetch.call(globalThis, input, init)
    }
    restores.push(installOnObject(globalThis, 'fetch', guardedFetch))
  }

  const wrapHttpFn = (
    mod: typeof http | typeof https,
    key: 'request' | 'get',
    protocol: 'http:' | 'https:'
  ): void => {
    const original = mod[key] as (...args: unknown[]) => http.ClientRequest
    const wrapped = (...args: unknown[]): http.ClientRequest => {
      const { url, method } = readHttpRequestTarget(args[0], args[1], protocol)
      const blockedOrigin = parseBlockedOrcaCloudOrigin(url)
      if (blockedOrigin) {
        recordBlocked(blockedOrigin, method)
        throw new Error(`[xm-decloud] Blocked Orca cloud ${protocol.slice(0, -1)} request to ${blockedOrigin}`)
      }
      return original.apply(mod, args)
    }
    restores.push(installOnObject(mod, key, wrapped as typeof mod.request))
  }

  wrapHttpFn(http, 'request', 'http:')
  wrapHttpFn(http, 'get', 'http:')
  wrapHttpFn(https, 'request', 'https:')
  wrapHttpFn(https, 'get', 'https:')

  if (typeof process.versions?.electron === 'string') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electron = require('electron') as {
        net?: {
          fetch?: typeof fetch
          request?: (options: unknown) => unknown
        }
      }
      const electronNet = electron?.net
      if (electronNet && typeof electronNet.fetch === 'function') {
        const origNetFetch = electronNet.fetch
        const guardedNetFetch: typeof fetch = (input, init) => {
          const targetUrl = readFetchTargetUrl(input)
          const blockedOrigin = parseBlockedOrcaCloudOrigin(targetUrl)
          if (blockedOrigin) {
            recordBlocked(blockedOrigin, readFetchMethod(input, init))
            return Promise.reject(
              new Error(`[xm-decloud] Blocked Orca cloud net.fetch to ${blockedOrigin}`)
            )
          }
          return origNetFetch.call(electronNet, input, init)
        }
        restores.push(installOnObject(electronNet, 'fetch', guardedNetFetch))
      }
      if (electronNet && typeof electronNet.request === 'function') {
        const origNetRequest = electronNet.request
        const guardedNetRequest = (options: unknown): unknown => {
          const target =
            typeof options === 'string'
              ? { url: options, method: 'GET' }
              : readHttpRequestTarget(options, undefined, 'https:')
          const blockedOrigin = parseBlockedOrcaCloudOrigin(target.url)
          if (blockedOrigin) {
            recordBlocked(blockedOrigin, target.method)
            throw new Error(`[xm-decloud] Blocked Orca cloud net.request to ${blockedOrigin}`)
          }
          return origNetRequest.call(electronNet, options)
        }
        restores.push(installOnObject(electronNet, 'request', guardedNetRequest))
      }
    } catch {
      // Outside Electron main/utility runtimes; Node http/https/fetch guards remain active.
    }
  }

  const handle: XmDecloudNetworkGuardHandle = {
    isActive: () => active,
    getBlockedAttempts: () => [...blockedAttempts],
    uninstall: () => {
      if (!active) return
      active = false
      while (restores.length > 0) {
        const restore = restores.pop()
        restore?.()
      }
      if (registry[GUARD_SYMBOL] === handle) {
        registry[GUARD_SYMBOL] = null
      }
    }
  }

  registry[GUARD_SYMBOL] = handle
  return handle
}
