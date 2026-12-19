import { execFile } from 'node:child_process'
import net from 'node:net'
import { promisify } from 'node:util'
import { readBoundedResponseText } from './bounded-response'
import { trustedCommandEnvironment, windowsSystemExecutable } from './command-runner'
import { isRecord } from './input-guards'
import { buildPowerShellConstrainedLanguageBranch } from './powershell-constrained-language'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import { powerShellLiteral, resolveWindowsPowerShellExecutable } from './windows-elevation'
import type { WindowsMachinePaths } from './windows-machine-paths'

const execFileAsync = promisify(execFile)

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1'])
const maximumCdpResponseBytes = 2 * 1024 * 1024
const cdpDiscoveryTimeoutMs = 2_000
const cdpCommandTimeoutMs = 5_000
const cdpDiscoveryAttempts = 30
const cdpDiscoveryDeadlineMs = 20_000
// Codex 的界面还停在启动那一屏时多等一会儿：开关请求连不上时那一屏要停 34–38 秒（#976 实测），
// 原来 20 秒一到就判「没换成」，界面随后变成中文，提示却已经弹出去了。
const cdpStartupScreenDeadlineMs = 45_000
const cdpStartupScreenAttempts = 90
const cdpPortOwnershipRevalidateMs = 5_000
const cdpPortOwnerLookupFailureLimit = 3
// 进了用户看到的「未确认中文界面生效」提示，不带命令原文，也不说技术词。
const cdpPortOwnerUnconfirmedMessage = '本次未能确认 Codex 已就绪'

/**
 * This is deliberately a small, mechanism-level patch. It does not replace
 * Codex assets or copy a third-party implementation; it only makes the
 * already-installed official Chinese resources visible to the running
 * Chromium page when the client has not yet applied its locale flags.
 */
const codexChineseRuntimeSource = String.raw`((documentHook) => {
  const configId = "72216192";
  const previousState = globalThis.__xingmangCodexChineseLocaleState;
  if (previousState && previousState.runtimeVersion === 3) return JSON.stringify(previousState);
  const state = {
    runtimeVersion: 3,
    configId,
    patchedClients: 0,
    patchedConfigs: 0,
    lastPatchAt: 0,
    localeReads: 0,
    nativeI18n: false,
    documentHook,
  };
  try { globalThis.__xingmangCodexChineseLocaleState = state; } catch {}

  const locale = "zh-CN";
  const defineNavigator = (name, value) => {
    try {
      Object.defineProperty(Navigator.prototype, name, { configurable: true, get: () => value });
    } catch {
      try { Object.defineProperty(navigator, name, { configurable: true, get: () => value }); } catch {}
    }
  };
  defineNavigator("language", locale);
  defineNavigator("languages", [locale, "zh"]);

  let verifyingConfig = false;
  // Statsig hands out the stored value object itself, so the write below
  // reaches every later read of the same object. Only a value seen before
  // that write says what OpenAI actually sent. The record lives on the
  // document rather than in this runtime's state: a runtime re-applied after
  // its state was lost in the same document must still know which values an
  // earlier one forced.
  const forcedValuesKey = Symbol.for("xingmang.codexChineseLocale.forcedValues");
  let forcedValues = globalThis[forcedValuesKey];
  if (!(forcedValues instanceof WeakSet)) {
    forcedValues = new WeakSet();
    try { Object.defineProperty(globalThis, forcedValuesKey, { value: forcedValues, configurable: true }); } catch {}
  }
  const forceConfig = (config) => {
    if (!config || (typeof config !== "object" && typeof config !== "function")) return config;
    const previousPatch = config.__xingmangCodexChineseConfigV3;
    if (previousPatch && previousPatch.state === state && previousPatch.get === config.get && typeof config.get === "function") return config;
    let patched = false;
    if (typeof config.get === "function") {
      const originalGet = config.get;
      try {
        Object.defineProperty(config, "get", {
          configurable: true,
          writable: true,
          value: function (key, fallback) {
            if (key === "enable_i18n" || key === "locale_source") {
              if (!verifyingConfig) state.localeReads += 1;
              return key === "enable_i18n" ? true : "SYSTEM";
            }
            // Preserve Statsig's optional arguments (exposure options,
            // defaults, and any future parameters) instead of narrowing the
            // call to the two arguments used by the current build.
            return originalGet.apply(this, arguments);
          },
        });
        patched = true;
      } catch {}
    }
    try {
      const value = config.value;
      if (value && typeof value === "object") {
        // The switch already on from OpenAI means Codex shows Chinese by itself
        // (localeOverride is zh-CN), whether or not it reads it through us.
        if (!forcedValues.has(value) && value.enable_i18n === true) state.nativeI18n = true;
        value.enable_i18n = true;
        value.locale_source = "SYSTEM";
        forcedValues.add(value);
        patched = patched || (value.enable_i18n === true && value.locale_source === "SYSTEM");
      }
    } catch {}
    if (patched) {
      try {
        Object.defineProperty(config, "__xingmangCodexChineseConfigV3", { value: { state, get: config.get }, configurable: true });
      } catch {}
      state.patchedConfigs += 1;
      state.lastPatchAt = Date.now();
    }
    return config;
  };

  const patchClient = (client) => {
    if (!client || (typeof client !== "object" && typeof client !== "function")) return;
    const originalDynamic = client.getDynamicConfig;
    const originalLayer = client.getLayer;
    const previousPatch = client.__xingmangCodexChineseClientV3;
    if (previousPatch && previousPatch.state === state && previousPatch.getDynamicConfig === originalDynamic && previousPatch.getLayer === originalLayer) return;
    if (typeof originalDynamic !== "function" && typeof originalLayer !== "function") return;
    let patched = false;
    try {
      if (typeof originalDynamic === "function") {
        Object.defineProperty(client, "getDynamicConfig", {
          configurable: true,
          writable: true,
          value: function (key) {
            const result = originalDynamic.apply(this, arguments);
            return String(key) === configId ? forceConfig(result) : result;
          },
        });
        patched = true;
      }
      if (typeof originalLayer === "function") {
        Object.defineProperty(client, "getLayer", {
          configurable: true,
          writable: true,
          value: function (key) {
            const result = originalLayer.apply(this, arguments);
            return String(key) === configId ? forceConfig(result) : result;
          },
        });
        patched = true;
      }
      if (patched) {
        Object.defineProperty(client, "__xingmangCodexChineseClientV3", {
          value: { state, getDynamicConfig: client.getDynamicConfig, getLayer: client.getLayer },
          configurable: true,
        });
        state.patchedClients += 1;
        state.lastPatchAt = Date.now();
      }
    } catch {}
  };

  const patchStatsigRoot = (root) => {
    if (!root || (typeof root !== "object" && typeof root !== "function")) return;
    const clients = [root];
    try { clients.push(root.firstInstance); } catch {}
    try { clients.push(typeof root.instance === "function" ? root.instance() : root.instance); } catch {}
    try {
      if (root.instances && typeof root.instances === "object") clients.push(...Object.values(root.instances));
    } catch {}
    const seen = new Set();
    clients.forEach((client) => {
      if (!client || seen.has(client)) return;
      seen.add(client);
      patchClient(client);
      const wasVerifying = verifyingConfig;
      verifyingConfig = true;
      try {
        if (typeof client.getLayer === "function") forceConfig(client.getLayer(configId, { disableExposureLog: true }));
        if (typeof client.getDynamicConfig === "function") forceConfig(client.getDynamicConfig(configId, { disableExposureLog: true }));
      } catch {} finally { verifyingConfig = wasVerifying; }
    });
  };

  // Statsig can be published after the document hook runs. Intercept plain
  // property assignments so a synchronous first locale read cannot beat the
  // polling timer; leave existing getters/setters and sealed roots alone.
  const watched = new WeakMap();
  const watchProperty = (owner, key, onValue) => {
    if (!owner || (typeof owner !== "object" && typeof owner !== "function")) return;
    let keys = watched.get(owner);
    if (!keys) { keys = new Set(); watched.set(owner, keys); }
    if (keys.has(key)) return;
    keys.add(key);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(owner, key);
      if (descriptor && (!descriptor.configurable || !descriptor.writable || descriptor.get || descriptor.set)) return;
      let value = owner[key];
      Object.defineProperty(owner, key, {
        configurable: true,
        enumerable: descriptor ? descriptor.enumerable : true,
        get: () => value,
        set: (next) => { value = next; try { onValue(next); } catch {} },
      });
      onValue(value);
    } catch {}
  };
  const watchRoot = (root) => {
    patchStatsigRoot(root);
    watchProperty(root, "firstInstance", patchStatsigRoot);
    watchProperty(root, "instance", patchStatsigRoot);
  };
  ["__STATSIG__", "statsig", "Statsig"].forEach((key) => watchProperty(globalThis, key, watchRoot));

  const patchStatsig = () => {
    try { patchStatsigRoot(globalThis.__STATSIG__); } catch {}
    try { patchStatsigRoot(globalThis.statsig); } catch {}
    try { patchStatsigRoot(globalThis.Statsig); } catch {}
  };

  patchStatsig();
  const startedAt = Date.now();
  const timer = setInterval(() => {
    patchStatsig();
    // Keep observing during startup: clients/config objects may be replaced
    // after the SDK's asynchronous initialization or an account handshake.
    // That initialization only ends once the switch request gives up, which
    // takes 34-38 s when it cannot get out (#976), so watch past that.
    if (Date.now() - startedAt >= 60_000) {
      clearInterval(timer);
    }
  }, 50);

  return JSON.stringify({
    status: state.patchedClients > 0 && state.patchedConfigs > 0 ? "ok" : "pending",
    configId,
    enable_i18n: true,
    locale_source: "SYSTEM",
    patchedClients: state.patchedClients,
    patchedConfigs: state.patchedConfigs,
    lastPatchAt: state.lastPatchAt,
  });
})`

export const codexChineseRuntimeScript = `${codexChineseRuntimeSource}(false);`
const codexChineseNewDocumentScript = `${codexChineseRuntimeSource}(true);`

export interface CodexDesktopCdpTarget {
  id: string
  type: string
  url: string
  webSocketDebuggerUrl: string
}

const codexRendererTargetTypes = new Set(['page', 'iframe', 'webview'])

export interface CodexDesktopCdpInjectionResult {
  injectedTargets: number
  attempts: number
}

interface CdpResponse {
  error: unknown
  result: unknown
}

interface CdpSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void
}

export interface CodexDesktopCdpDependencies {
  fetch?: typeof globalThis.fetch
  createWebSocket?: (url: string) => CdpSocket
  delay?: (milliseconds: number) => Promise<void>
  resolvePortOwnerProcessIds?: (port: number) => Promise<number[]>
}

export interface CodexDesktopCdpInjectionOptions extends CodexDesktopCdpDependencies {
  /**
   * PID reported by the AppX activation manager for the Codex process that was
   * started with the debugging flag. The loopback debugging port has no
   * authentication and is handed out by an advisory allocation, so the port may
   * be held by any local process that won the bind race. Nothing is sent to the
   * port until every listener on it belongs to this process.
   */
  expectedProcessId: number | null
}

function assertCdpPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('Codex Desktop CDP 端口无效')
  }
  return port
}

export function isLoopbackHost(hostname: string): boolean {
  return loopbackHosts.has(hostname.toLowerCase())
}

export function validateCodexDesktopCdpPort(port: number): number {
  return assertCdpPort(port)
}

export function validateCodexDesktopCdpTarget(
  target: CodexDesktopCdpTarget,
  port: number,
): string | null {
  assertCdpPort(port)
  if (!target || !codexRendererTargetTypes.has(target.type.toLowerCase()) || !target.webSocketDebuggerUrl) return null
  if (/^(?:devtools|chrome-extension):/i.test(target.url)) return null
  let endpoint: URL
  try {
    endpoint = new URL(target.webSocketDebuggerUrl)
  } catch {
    return null
  }
  if (
    endpoint.protocol !== 'ws:'
    || !isLoopbackHost(endpoint.hostname)
    || endpoint.port !== String(port)
    || endpoint.username
    || endpoint.password
    || endpoint.hash
    || endpoint.search
    || !endpoint.pathname.startsWith('/devtools/')
  ) return null
  return endpoint.href
}

export function filterCodexDesktopCdpTargets(
  targets: readonly CodexDesktopCdpTarget[],
  port: number,
): CodexDesktopCdpTarget[] {
  return targets.filter((target) => validateCodexDesktopCdpTarget(target, port) !== null)
}

/**
 * extraArguments 是同一次激活要一起带上的别的启动参数（codex-desktop-startup-route.ts 拼好的那一个），
 * 由它自己校验过，这里原样接在后面。
 */
export function buildCodexDesktopCdpArguments(port: number, extraArguments = ''): string {
  assertCdpPort(port)
  return [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--remote-allow-origins=http://127.0.0.1:${port}`,
    '--lang=zh-CN',
    ...(extraArguments ? [extraArguments] : []),
  ].join(' ')
}

export function validateCodexDesktopAppUserModelId(value: string): string {
  const appId = value.trim()
  if (!/^OpenAI\.Codex(?:Beta)?_[A-Za-z0-9.]+!App$/i.test(appId)) {
    throw new Error('Codex Desktop 应用标识不可信')
  }
  return appId
}

/**
 * Picks a free loopback port for the debugging flag. The allocation is only
 * advisory: the listener is closed again before Codex can bind it, so any
 * local process may win that gap. Ownership of the bound port is therefore
 * verified against the activated Codex PID before anything is sent to it.
 */
export function getAvailableLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const address = server.address()
      server.close((error) => {
        if (error) {
          reject(error)
          return
        }
        if (!address || typeof address === 'string') {
          reject(new Error('无法分配 Codex Desktop CDP 端口'))
          return
        }
        resolve(assertCdpPort(address.port))
      })
    })
  })
}

export type CodexDesktopCdpPortOwnership = 'unbound' | 'owned' | 'foreign'

/**
 * The activation script runs under trustedCommandEnvironment(), where a cmdlet
 * left to autoloading costs the whole System32 module scan (20 s and more on
 * the CI runner, see buildPowerShellModuleImportStatement) against a 10 s limit.
 */
export const codexDesktopActivationModules = ['Microsoft.PowerShell.Utility'] as const
export const codexDesktopCdpCommandTimeoutMs = 10_000

/**
 * The port's listeners come from the inbox netstat.exe, which reads the same
 * TCP owner table Get-NetTCPConnection took OwningProcess from. The cmdlet
 * went through a PowerShell start, the NetTCPIP module and WMI's network
 * provider, a path no other probe in this app takes. Across 44 packaging runs
 * on 2026-10-03 it took 1.1 s at the median, over 3 s in six and past this
 * limit in two (#796, #816), while the CIM process queries in the same runs
 * never reached 1.4 s. The lookup repeats while Codex starts, so each slow one
 * was a lost round.
 */
export const codexDesktopCdpPortOwnerArguments = ['-a', '-n', '-o'] as const
// netstat prints every connection on the machine, about 90 bytes a row, and
// download or P2P clients hold thousands. A table cut off at the buffer is a
// failed lookup, never a partial answer.
const codexDesktopCdpPortOwnerOutputBytes = 8 * 1024 * 1024
// A listening socket has no remote end. The state column is translated on
// some Windows languages (German prints ABHÖREN); the address never is.
const listeningRemoteEndpoints = new Set(['0.0.0.0:0', '[::]:0'])

function endpointPort(endpoint: string): number | null {
  const value = endpoint.slice(endpoint.lastIndexOf(':') + 1)
  return /^\d{1,5}$/.test(value) ? Number(value) : null
}

/**
 * Reads `netstat -a -n -o`, whose TCP rows are
 *   TCP  <local address>:<port>  <remote address>:<port>  <state>  <pid>
 * with IPv6 addresses in brackets. Only rows listening on the port count. An
 * accepted connection, or one left in TIME_WAIT (PID 0) once it closed, keeps
 * the port as its local end without listening on it, and another process's
 * outgoing connection can use the same port number on another local address.
 * The PID is the last column, so a state translated into several words cannot
 * shift it. A listener whose PID cannot be read gives null rather than being
 * left out: dropping it could pass a port that someone else also listens on.
 *
 * Only the protocol, the two addresses and the PID are read. On Windows in
 * other languages netstat writes its header in the console code page (GBK on
 * Simplified Chinese Windows), which reaches us through execFile's UTF-8
 * decoding as replacement characters, and German Windows translates the state
 * too; none of the columns read here is ever translated.
 */
export function parseCodexDesktopCdpPortOwners(output: string, port: number): number[] | null {
  assertCdpPort(port)
  const owners: number[] = []
  let tcpRows = 0
  for (const line of output.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/)
    if (columns.length < 4 || !/^TCP(?:v6)?$/i.test(columns[0])) continue
    const localPort = endpointPort(columns[1])
    if (localPort === null) continue
    tcpRows += 1
    if (localPort !== port) continue
    if (!listeningRemoteEndpoints.has(columns[2]) && columns[3].toUpperCase() !== 'LISTENING') continue
    const value = columns.length > 4 ? columns[columns.length - 1] : ''
    const processId = /^\d+$/.test(value) ? Number(value) : 0
    if (!Number.isSafeInteger(processId) || processId <= 0) return null
    if (!owners.includes(processId)) owners.push(processId)
  }
  // Windows always listens on a few ports of its own (RPC on 135 among them),
  // so output without a single TCP row is a table this parser cannot read, not
  // an idle machine. Read as "nobody listens", it would wait out the whole
  // deadline on every launch; as a failed lookup it gives up after three rounds.
  return tcpRows ? owners : null
}

/**
 * `unbound` means nothing listens on the port yet, which is the normal state
 * while Codex is still starting. Every listener must belong to the process we
 * activated: the query filters by local port only, so a second listener on
 * another local address is a different peer answering on the same port.
 */
export function classifyCodexDesktopCdpPortOwnership(
  owners: readonly number[],
  expectedProcessId: number,
): CodexDesktopCdpPortOwnership {
  if (!owners.length) return 'unbound'
  return owners.every((owner) => owner === expectedProcessId) ? 'owned' : 'foreign'
}

export interface CodexDesktopCdpPortOwnerLookupOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  machinePaths?: WindowsMachinePaths
  /** Test seam; production runs netstat through execFile. */
  run?: (executable: string, argv: readonly string[], env: NodeJS.ProcessEnv) => Promise<string>
}

async function runNetstat(executable: string, argv: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync(executable, [...argv], {
    env,
    windowsHide: true,
    timeout: codexDesktopCdpCommandTimeoutMs,
    maxBuffer: codexDesktopCdpPortOwnerOutputBytes,
  })
  return stdout
}

export async function resolveCodexDesktopCdpPortOwners(
  port: number,
  options: CodexDesktopCdpPortOwnerLookupOptions = {},
): Promise<number[]> {
  assertCdpPort(port)
  if ((options.platform ?? process.platform) !== 'win32') throw new Error('Codex Desktop 调试端口归属查询仅支持 Windows')
  const env = options.env ?? process.env
  const stdout = await (options.run ?? runNetstat)(
    windowsSystemExecutable('netstat.exe', env, 'win32', options.machinePaths),
    codexDesktopCdpPortOwnerArguments,
    trustedCommandEnvironment(env, options.machinePaths),
  )
  const owners = parseCodexDesktopCdpPortOwners(stdout, port)
  if (!owners) throw new Error('Codex Desktop 调试端口的监听进程无法识别')
  return owners
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

// The AppModel call needs Add-Type. A restricted session must stop before
// even the UTF-8 setup and tell the caller to use plain AppsFolder activation.
// Empty output would mean an activation with an unknown PID, not a refusal.
const activationRestricted = 'XINGMANG_CODEX_ACTIVATION_RESTRICTED'
export const codexDesktopActivationGuard = buildPowerShellConstrainedLanguageBranch([
  powerShellLiteral(activationRestricted),
]).join('\n')

export const codexDesktopActivationScript = String.raw`${codexDesktopActivationGuard}
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
${buildPowerShellModuleImportStatement(codexDesktopActivationModules)}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class XingMangCodexAppActivation {
  [ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
  private class ApplicationActivationManager {}

  [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IApplicationActivationManager {
    [PreserveSig]
    int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId,
      [MarshalAs(UnmanagedType.LPWStr)] string arguments, uint options, out uint processId);
  }

  public static uint Activate(string appUserModelId, string arguments) {
    var manager = (IApplicationActivationManager)Activator.CreateInstance(typeof(ApplicationActivationManager));
    uint processId;
    var result = manager.ActivateApplication(appUserModelId, arguments, 0, out processId);
    if (result < 0) Marshal.ThrowExceptionForHR(result);
    return processId;
  }
}
'@
[XingMangCodexAppActivation]::Activate($env:XINGMANG_CODEX_APP_ID, $env:XINGMANG_CODEX_ARGS)`

/**
 * 0x80270254 (E_APPLICATION_NOT_REGISTERED, "This app does not support the
 * contract specified or is not installed") from ActivateApplication. .NET
 * appends the code to the COMException text in every UI language
 * ("(Exception from HRESULT: 0x80270254)" / "(异常来自 HRESULT:0x80270254)"),
 * so the hex form is what survives localisation.
 */
const codexDesktopActivationNotRegisteredPattern = /0x80270254(?![0-9a-f])/i

/**
 * WinINet timeout, name resolution, connection and connection-reset failures
 * (0x80072EE2 / EE7 / EFD / EFE / EFF) from ActivateApplication. A Store-signed
 * package has its licence checked online before Windows creates the process;
 * when that check cannot reach Microsoft, AppModel-Runtime logs event 203
 * ("[LaunchProcess]") and the Start menu fails the same way. 2026-11-23, a
 * Win11 Home 26H2 26300.10075 machine: activation returned 0x80072EE2 while the
 * network was down and the same package opened once it came back. Only EE2 has
 * been seen on a real machine; the other four mirror the list the Store
 * install path already treats as "cannot reach Microsoft".
 */
const codexDesktopActivationNetworkPattern = /0x80072E(?:E2|E7|FD|FE|FF)(?![0-9a-f])/i

/**
 * 0x800705B4 (ERROR_TIMEOUT) from ActivateApplication: Windows gave up waiting
 * before it created the process. AppModel-Runtime logs event 203 with the same
 * code and "[LaunchProcess]". 2026-11-23, a Win11 Home 21H2 22000.2245 machine
 * whose Windows Update service had been blocked on purpose (a deny-Everyone ACE
 * on SoftwareDistribution\Download, so wuauserv quit with access denied every
 * two minutes): activation returned this code and the package's own service sat
 * in START_PENDING with no process. Within five seconds of lifting the block
 * both came up; after the block went back and Windows restarted, Codex still
 * opened. The code alone does not say why, so the launch path only uses it as
 * the cue to look at the Windows Update service (windows-update-service-state.ts).
 */
const codexDesktopActivationTimeoutPattern = /0x800705B4(?![0-9a-f])/i

/**
 * Did any layer of this activation failure carry the code? The wrappers above
 * cut their own message to 500 characters, and PowerShell may put a CLIXML
 * preamble in front of the error, so the code can sit only on the execFile
 * error's stderr further down the cause chain.
 */
function activationFailureCarries(error: unknown, pattern: RegExp): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    const record = current as { message?: unknown; stderr?: unknown; cause?: unknown }
    for (const text of [record.message, record.stderr]) {
      if (typeof text === 'string' && pattern.test(text)) return true
    }
    current = record.cause
  }
  return false
}

export function isCodexDesktopActivationNotRegistered(error: unknown): boolean {
  return activationFailureCarries(error, codexDesktopActivationNotRegisteredPattern)
}

/** Windows refused to start the package because its online licence check timed out or could not connect. */
export function isCodexDesktopActivationNetworkFailure(error: unknown): boolean {
  return activationFailureCarries(error, codexDesktopActivationNetworkPattern)
}

/** Windows timed out before it created the package's process (see codexDesktopActivationTimeoutPattern). */
export function isCodexDesktopActivationTimeout(error: unknown): boolean {
  return activationFailureCarries(error, codexDesktopActivationTimeoutPattern)
}

class CodexDesktopActivationRestrictedError extends Error {}

// activateCodexDesktopWithCdp wraps an AppModel error once. Never infer a
// restriction from a localised PowerShell error or an arbitrary command line.
export function isCodexDesktopActivationRestricted(error: unknown): boolean {
  return error instanceof CodexDesktopActivationRestrictedError
    || (error instanceof Error && error.cause instanceof CodexDesktopActivationRestrictedError)
}

export function parseCodexDesktopActivationProcessId(output: string): number | null {
  const normalized = output.trim()
  if (normalized === activationRestricted) throw new CodexDesktopActivationRestrictedError('Windows 脚本语言受限，无法带参数打开 Codex 桌面端')
  if (!/^\d+$/.test(normalized)) return null
  const processId = Number(normalized)
  return Number.isInteger(processId) && processId > 0 ? processId : null
}

export async function activateCodexDesktopWithCdp(
  appUserModelId: string,
  port: number,
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraArguments = '',
): Promise<number | null> {
  try {
    return await activateCodexDesktop(appUserModelId, buildCodexDesktopCdpArguments(port, extraArguments), baseEnv)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Codex Desktop 中文增强启动失败：${message.slice(0, 500)}`, { cause: error })
  }
}

/**
 * The launch service answers a failed CDP activation by falling back to an
 * ordinary launch and leaves only a console line, which a packaged build does
 * not keep. Production wraps the seam with this so the failure, with the
 * PowerShell error on its cause chain, reaches the runtime log and the
 * feedback report; the launch itself sees the same rejection as before.
 */
export function withCodexDesktopCdpFailureReport(
  activate: typeof activateCodexDesktopWithCdp,
  report: (error: unknown) => void,
): typeof activateCodexDesktopWithCdp {
  return async (appUserModelId, port, baseEnv, extraArguments) => {
    try {
      return await activate(appUserModelId, port, baseEnv, extraArguments)
    } catch (error) {
      report(error)
      throw error
    }
  }
}

/**
 * The same seam for the injection step: when Codex is up but the Chinese patch
 * could not be confirmed, the launch result only carries a fixed sentence for
 * the customer, so the underlying reason (no page found, timeout, port owner)
 * reaches the runtime log through this wrapper instead.
 */
export function withCodexDesktopLocaleFailureReport(
  inject: typeof injectCodexDesktopChineseLocale,
  report: (error: unknown) => void,
): typeof injectCodexDesktopChineseLocale {
  return async (port, options) => {
    try {
      return await inject(port, options)
    } catch (error) {
      report(error)
      throw error
    }
  }
}

/**
 * Activates the registered AppX application through the Windows activation
 * manager and returns the PID reported by AppModel.  Unlike the CDP variant,
 * this path does not add browser/debugging flags; it is used for ordinary
 * launches where we still need a reliable PID even if WMI temporarily hides
 * the packaged executable path.
 */
export async function activateCodexDesktop(
  appUserModelId: string,
  argumentsValue = '',
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<number | null> {
  if (process.platform !== 'win32') throw new Error('Codex Desktop AppX 激活仅支持 Windows')
  const appId = validateCodexDesktopAppUserModelId(appUserModelId)
  if (argumentsValue.includes('\0') || argumentsValue.length > 2_048) {
    throw new Error('Codex Desktop 激活参数无效')
  }
  try {
    const { stdout } = await execFileAsync(resolveWindowsPowerShellExecutable(), [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodePowerShellCommand(codexDesktopActivationScript),
    ], {
      env: {
        ...trustedCommandEnvironment(baseEnv),
        XINGMANG_CODEX_APP_ID: appId,
        XINGMANG_CODEX_ARGS: argumentsValue,
      },
      windowsHide: true,
      timeout: codexDesktopCdpCommandTimeoutMs,
      maxBuffer: 256 * 1024,
    })
    return parseCodexDesktopActivationProcessId(stdout)
  } catch (error) {
    if (error instanceof CodexDesktopActivationRestrictedError) throw error
    const failure = error as { stderr?: unknown; message?: unknown }
    const stderr = typeof failure.stderr === 'string' ? failure.stderr.trim() : ''
    const message = stderr || (typeof failure.message === 'string' ? failure.message.trim() : '')
    throw new Error(`Codex Desktop AppX 激活失败：${(message || 'Windows AppX 激活失败').slice(0, 500)}`, { cause: error })
  }
}

function defaultWebSocket(url: string): CdpSocket {
  const Constructor = globalThis.WebSocket
  if (!Constructor) throw new Error('当前运行时不支持 CDP WebSocket')
  return new Constructor(url)
}

function cdpMessageText(data: unknown): string | null {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  return null
}

async function sendCdpCommand(
  socket: CdpSocket,
  id: number,
  method: string,
  params: Record<string, unknown>,
): Promise<CdpResponse> {
  if (socket.readyState !== 1) throw new Error('Codex Desktop CDP WebSocket 尚未连接')
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      cleanup()
      reject(new Error(`CDP 命令 ${method} 超时`))
    }, cdpCommandTimeoutMs)
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      timer = null
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('error', onError)
      socket.removeEventListener('close', onClose)
    }
    const onMessage = (event: unknown) => {
      if (!isRecord(event)) return
      const text = cdpMessageText(event.data)
      if (!text || text.length > maximumCdpResponseBytes) return
      let value: unknown
      try { value = JSON.parse(text) } catch { return }
      if (!isRecord(value) || value.id !== id) return
      cleanup()
      resolve({ error: value.error, result: value.result })
    }
    const onError = () => {
      cleanup()
      reject(new Error(`CDP 命令 ${method} 连接失败`))
    }
    const onClose = () => {
      cleanup()
      reject(new Error(`CDP 命令 ${method} 连接已关闭`))
    }
    socket.addEventListener('message', onMessage)
    socket.addEventListener('error', onError)
    socket.addEventListener('close', onClose)
    try {
      socket.send(JSON.stringify({ id, method, params }))
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

async function injectTarget(
  target: CodexDesktopCdpTarget,
  port: number,
  createWebSocket: (url: string) => CdpSocket,
  reloadState: { attempted: boolean; previousDocument: number | null },
): Promise<CdpInjectionSession> {
  const endpoint = validateCodexDesktopCdpTarget(target, port)
  if (!endpoint) throw new Error('Codex Desktop CDP 页面地址未通过安全校验')
  const socket = createWebSocket(endpoint)
  const waitForOpen = new Promise<void>((resolve, reject) => {
    if (socket.readyState === 1) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('Codex Desktop CDP WebSocket 连接超时'))
    }, cdpCommandTimeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
      socket.removeEventListener('open', onOpen)
      socket.removeEventListener('error', onError)
      socket.removeEventListener('close', onClose)
    }
    const onOpen = () => { cleanup(); resolve() }
    const onError = () => { cleanup(); reject(new Error('Codex Desktop CDP WebSocket 连接失败')) }
    const onClose = () => { cleanup(); reject(new Error('Codex Desktop CDP WebSocket 已关闭')) }
    socket.addEventListener('open', onOpen)
    socket.addEventListener('error', onError)
    socket.addEventListener('close', onClose)
  })
  try {
    await waitForOpen
    let commandId = 0
    const enable = await sendCdpCommand(socket, ++commandId, 'Page.enable', {})
    if (enable.error) throw new Error('CDP Page.enable 返回错误')
    const registration = await sendCdpCommand(socket, ++commandId, 'Page.addScriptToEvaluateOnNewDocument', {
      source: codexChineseNewDocumentScript,
    })
    if (registration.error) throw new Error('CDP 中文脚本注册失败')
    const applyRuntime = async () => {
      const evaluation = await sendCdpCommand(socket, ++commandId, 'Runtime.evaluate', {
        expression: codexChineseRuntimeScript,
        awaitPromise: false,
        returnByValue: true,
        userGesture: true,
        allowUnsafeEvalBlockedByCSP: true,
      })
      if (evaluation.error || (isRecord(evaluation.result) && evaluation.result.exceptionDetails)) {
        throw new Error('CDP 中文脚本执行失败')
      }
    }
    const inspectRuntime = async () => readRendererProbeResult(await sendCdpCommand(socket, ++commandId, 'Runtime.evaluate', {
      expression: codexRendererProbeScript,
      awaitPromise: false,
      returnByValue: true,
      userGesture: false,
      allowUnsafeEvalBlockedByCSP: true,
    }))
    await applyRuntime()
    return {
      endpoint,
      close: () => { try { socket.close(1000, 'done') } catch { /* best effort */ } },
      inspect: async () => {
        let probe = await inspectRuntime()
        // A navigation can replace the document without changing its target
        // id or socket endpoint. Recover a missing hook in the live context
        // instead of repeatedly probing the same unpatched page.
        if (!probe.patchInstalled && probe.documentIdentity !== null) {
          await applyRuntime()
          probe = await inspectRuntime()
        }
        if (reloadState.previousDocument !== null) {
          // Page.reload can acknowledge before navigation begins. Reads in
          // the old document, including on a reconnected socket, must never
          // satisfy verification for the replacement document.
          if (probe.documentIdentity === null || probe.documentIdentity === reloadState.previousDocument) {
            return { ...probe, ready: false }
          }
          reloadState.previousDocument = null
        }
        if (probe.ready) return probe
        // Keep the same CDP session (and its new-document hook) alive across
        // reload. A ready renderer alone says nothing about its locale.
        // Slow document loading must not consume the only reload attempt.
        if (!reloadState.attempted && probe.rendererReady && probe.documentReady && probe.patchReady && probe.documentIdentity !== null) {
          reloadState.attempted = true
          reloadState.previousDocument = probe.documentIdentity
          const reload = await sendCdpCommand(socket, ++commandId, 'Page.reload', { ignoreCache: false })
          if (reload.error) throw new Error('CDP 中文配置重新加载失败')
          // The current execution context belongs to the old document. Do
          // not treat its successful probe as proof for the replacement
          // document; the next bounded discovery pass must observe the hook
          // and locale reads after navigation has settled.
          return {
            ...probe,
            ready: false,
            rendererReady: false,
            documentReady: false,
            patchReady: false,
            interfaceShown: false,
          }
        }
        return probe
      },
    }
  } catch (error) {
    try { socket.close(1000, 'done') } catch { /* best effort */ }
    throw error
  }
}

interface CdpRendererProbe {
  ready: boolean
  rendererReady: boolean
  documentReady: boolean
  patchReady: boolean
  patchInstalled: boolean
  documentIdentity: number | null
  /**
   * Codex 自己的界面已经画出来了（有成段的文字），不再是启动时那一屏只转圈的白底。开关请求连不上时
   * 那一屏要停约 35 秒（#976），这期间 Codex 还没读过语言开关。
   */
  interfaceShown: boolean
  localeReadObserved: boolean
  /** OpenAI 那边下发的中文开关本来就开着：星芒写好了 localeOverride，Codex 自己就会显示中文。 */
  nativeLocaleEnabled: boolean
}

interface CdpInjectionSession {
  endpoint: string
  inspect(): Promise<CdpRendererProbe>
  close(): void
}

const codexRendererProbeScript = String.raw`(() => {
  const text = document.body?.innerText || "";
  const state = globalThis.__xingmangCodexChineseLocaleState;
  return JSON.stringify({
    codexRendererProbe: true,
    hasBridge: Boolean(globalThis.electronBridge && typeof globalThis.electronBridge.sendMessageFromView === "function"),
    hasAppRoot: Boolean(document.querySelector("#root")),
    textLength: text.length,
    documentReady: document.readyState !== "loading",
    documentIdentity: performance.timeOrigin,
    patchInstalled: Boolean(state && state.runtimeVersion === 3),
    patchReady: Boolean(state && state.patchedClients > 0 && state.patchedConfigs > 0),
    localeReadObserved: Boolean(state && state.localeReads > 0),
    nativeLocaleEnabled: Boolean(state && state.nativeI18n),
    navigatorLocale: navigator.language,
  });
})();`

// 页面上有这么多字，才算 Codex 的界面画出来了；启动那一屏只有转圈的图标。
const codexInterfaceTextLength = 40

function readRendererProbeResult(response: CdpResponse): CdpRendererProbe {
  const unavailable = { ready: false, rendererReady: false, documentReady: false, patchReady: false, patchInstalled: false, documentIdentity: null, interfaceShown: false, localeReadObserved: false, nativeLocaleEnabled: false }
  if (response.error || !isRecord(response.result) || response.result.exceptionDetails) return unavailable
  const value = isRecord(response.result.result) ? response.result.result.value : undefined
  if (typeof value !== 'string') return unavailable
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>
    const rendererReady = parsed.codexRendererProbe === true
      && parsed.hasBridge === true
      && (parsed.hasAppRoot === true || (typeof parsed.textLength === 'number' && parsed.textLength >= codexInterfaceTextLength))
    const patchReady = parsed.patchReady === true && parsed.navigatorLocale === 'zh-CN'
    const documentReady = parsed.documentReady === true
    const patchInstalled = parsed.patchInstalled === true
    const documentIdentity = typeof parsed.documentIdentity === 'number' && Number.isFinite(parsed.documentIdentity) && parsed.documentIdentity > 0
      ? parsed.documentIdentity : null
    const localeReadObserved = parsed.localeReadObserved === true
    const nativeLocaleEnabled = parsed.nativeLocaleEnabled === true
    // 两种都算换成了：Codex 经补丁读到了开关；或者 OpenAI 那边的开关本来就开着，界面已经画出来，
    // 它自己就是中文。后一种以前不算，界面明明是中文，星芒却报「没换成」。
    const chineseConfirmed = (patchReady && localeReadObserved)
      || (nativeLocaleEnabled && typeof parsed.textLength === 'number' && parsed.textLength >= codexInterfaceTextLength)
    return {
      ready: rendererReady && documentReady && patchInstalled && documentIdentity !== null && chineseConfirmed,
      rendererReady,
      documentReady,
      patchReady,
      patchInstalled,
      documentIdentity,
      interfaceShown: typeof parsed.textLength === 'number' && parsed.textLength >= codexInterfaceTextLength,
      localeReadObserved,
      nativeLocaleEnabled,
    }
  } catch {
    return unavailable
  }
}

/**
 * 「没核对上」只进运行日志（客户看到的是一句固定的话）。带上最后一次看到的页面状态，下回
 * 有人报「点了显示中文还是英文」，从日志就分得清是界面没画出来、补丁没挂上、找不到开关，
 * 还是 Codex 一直没去读开关。
 */
function describeRendererProbe(probe: CdpRendererProbe | null): string {
  if (!probe) return ''
  return `（界面${probe.interfaceShown ? '已画出' : '还停在启动那一屏'}，补丁${probe.patchInstalled ? '已挂上' : '没挂上'}，`
    + `${probe.patchReady ? '找到了' : '没找到'}语言开关，Codex ${probe.localeReadObserved ? '读过' : '没读过'}开关，`
    + `OpenAI 下发的开关${probe.nativeLocaleEnabled ? '开着' : '没开'}）`
}

async function listTargets(
  port: number,
  fetchImpl: typeof globalThis.fetch,
): Promise<CodexDesktopCdpTarget[]> {
  const response = await fetchImpl(`http://127.0.0.1:${assertCdpPort(port)}/json/list`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(cdpDiscoveryTimeoutMs),
  })
  if (!response.ok) throw new Error(`CDP 目标查询返回 HTTP ${response.status}`)
  const body = await readBoundedResponseText(response, maximumCdpResponseBytes, 'CDP 目标', {
    oversizeMessage: 'CDP 目标响应过大',
  })
  const value = JSON.parse(body) as unknown
  if (!Array.isArray(value)) throw new Error('CDP 目标响应格式无效')
  return value.filter((entry): entry is CodexDesktopCdpTarget => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    const record = entry as Record<string, unknown>
    return typeof record.id === 'string'
      && typeof record.type === 'string'
      && typeof record.url === 'string'
      && typeof record.webSocketDebuggerUrl === 'string'
  })
}

export async function injectCodexDesktopChineseLocale(
  port: number,
  options: CodexDesktopCdpInjectionOptions,
): Promise<CodexDesktopCdpInjectionResult> {
  assertCdpPort(port)
  const expectedProcessId = options.expectedProcessId
  if (expectedProcessId === null || !Number.isInteger(expectedProcessId) || expectedProcessId <= 0) {
    throw new Error('未取得 Codex Desktop 进程号，无法确认调试端口归属')
  }
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('当前运行时不支持 CDP HTTP 查询')
  const createWebSocket = options.createWebSocket ?? defaultWebSocket
  const delay = options.delay ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)))
  const resolvePortOwnerProcessIds = options.resolvePortOwnerProcessIds ?? resolveCodexDesktopCdpPortOwners
  let ownershipVerifiedAt = 0
  // Re-reading the TCP table starts a process, so a confirmation is reused for
  // a short while instead of running on every discovery attempt.
  // null means the lookup itself failed or ran out of time. That says nothing
  // about who holds the port, so the round sends nothing, exactly as for an
  // unbound port, and the next round asks again inside the same deadline.
  // 当初用 PowerShell 查，第一次查就可能吃完 10 秒限时（2026-10-01 打包冒烟实测到
  // 10 秒以上），这一下就让切中文整步放弃，提示里还冒出整串 PowerShell 命令。
  const inspectPortOwnership = async (): Promise<CodexDesktopCdpPortOwnership | null> => {
    if (ownershipVerifiedAt && Date.now() - ownershipVerifiedAt < cdpPortOwnershipRevalidateMs) return 'owned'
    let owners: number[]
    try {
      owners = await resolvePortOwnerProcessIds(port)
    } catch {
      return null
    }
    const ownership = classifyCodexDesktopCdpPortOwnership(owners, expectedProcessId)
    if (ownership === 'foreign') {
      throw new Error(`Codex Desktop 调试端口 ${port} 被其他进程占用，已取消中文增强`)
    }
    if (ownership === 'owned') ownershipVerifiedAt = Date.now()
    return ownership
  }
  let lastError: unknown = null
  let unansweredLookups = 0
  let injectedTargets = 0
  const sessions = new Map<string, CdpInjectionSession>()
  const reloadStates = new Map<string, { attempted: boolean; previousDocument: number | null }>()
  let rendererFound = false
  let lastRendererProbe: CdpRendererProbe | null = null
  // 最近一轮看到的 Codex 页面还停在启动那一屏：这时它还没读过开关，按「没换成」收尾太早。
  let codexStarting = false
  const startedAt = Date.now()
  const withinBudget = (attempt: number): boolean => codexStarting
    ? attempt <= cdpStartupScreenAttempts && Date.now() < startedAt + cdpStartupScreenDeadlineMs
    : attempt <= cdpDiscoveryAttempts && Date.now() < startedAt + cdpDiscoveryDeadlineMs
  try {
    for (let attempt = 1; withinBudget(attempt); attempt += 1) {
      // A squatted port must abort the whole injection: retrying would only
      // keep handing the payload to whoever answers on it.
      const ownership = await inspectPortOwnership()
      if (ownership === null) {
        unansweredLookups += 1
        lastError = new Error(cdpPortOwnerUnconfirmedMessage)
        // A lookup that can never work here (netstat blocked or missing) must
        // not start another process every half second until the deadline; a
        // slow one gets its retries.
        if (unansweredLookups >= cdpPortOwnerLookupFailureLimit) break
        await delay(500)
        continue
      }
      unansweredLookups = 0
      if (ownership === 'unbound') {
        lastError = new Error('Codex Desktop 调试端口尚未就绪')
        await delay(500)
        continue
      }
      try {
        const priority: Record<string, number> = { page: 0, iframe: 1, webview: 2 }
        const targets = filterCodexDesktopCdpTargets(await listTargets(port, fetchImpl), port)
          .sort((left, right) => priority[left.type.toLowerCase()]! - priority[right.type.toLowerCase()]!)
        let startingThisRound: boolean | null = null
        const visibleIds = new Set(targets.map((target) => target.id))
        for (const [id, session] of sessions) {
          if (!visibleIds.has(id)) {
            session.close()
            sessions.delete(id)
          }
        }
        for (const target of targets) {
          try {
            let session = sessions.get(target.id)
            if (session && session.endpoint !== validateCodexDesktopCdpTarget(target, port)) {
              session.close()
              sessions.delete(target.id)
              session = undefined
            }
            if (!session) {
              const identity = `${target.id}:${target.webSocketDebuggerUrl}`
              const reloadState = reloadStates.get(identity) ?? { attempted: false, previousDocument: null }
              reloadStates.set(identity, reloadState)
              session = await injectTarget(target, port, createWebSocket, reloadState)
              sessions.set(target.id, session)
              injectedTargets += 1
            }
            const result = await session.inspect()
            rendererFound ||= result.rendererReady
            if (result.ready) return { injectedTargets, attempts: attempt }
            if (result.rendererReady) {
              lastRendererProbe = result
              startingThisRound = (startingThisRound ?? true) && !result.interfaceShown
            }
          } catch (error) {
            lastError = error
            // A crashed/replaced renderer needs a fresh registration. Keeping
            // a stale target id in a set used to prevent all later retries.
            sessions.get(target.id)?.close()
            sessions.delete(target.id)
          }
        }
        if (startingThisRound !== null) codexStarting = startingThisRound
      } catch (error) {
        lastError = error
      }
      await delay(500)
    }
  } finally {
    for (const session of sessions.values()) session.close()
  }
  const detail = lastError instanceof Error ? `：${lastError.message}` : ''
  if (rendererFound) throw new Error(`Codex Desktop 页面已启动，但未确认中文配置生效${describeRendererProbe(lastRendererProbe)}${detail}`)
  // No page was looked for after the last lookup failed, so "no page found"
  // would be the wrong reason to give.
  if (unansweredLookups) throw new Error(cdpPortOwnerUnconfirmedMessage)
  throw new Error(`Codex Desktop 启动后未找到可注入的页面${detail}`)
}
