import type { DesktopBlockedAppKind } from '../ui-bridge/core/desktop-control-contract'
import { normalizeWindowsProgramPath } from './program-identity'
import { compactScreenText, normalizeScreenText } from './screen-text'

/**
 * 永远不许操作的软件，排在“始终允许”前面。
 *
 * 名单只用来多拦，不用来放行：放行靠客户点头和 `program-identity.ts`。改了名字绕过名单的程序，
 * 还是要客户亲手允许才动得了。助手那边编译进去的是同一份（脚本从这里生成），改这里就够。
 */

export type BlockedProgramGroup =
  | 'payment'
  | 'password'
  /** 系统设置、安全软件、任务管理器、安装程序。 */
  | 'security'
  /** 终端、命令行、脚本宿主：能点就等于能执行任意命令。 */
  | 'terminal'
  /** 文件管理器、桌面、开始菜单、“运行”框，和各种快速启动：双击一个文件就是运行它。 */
  | 'file-manager'
  /** 自己能执行命令的开发工具和 AI 软件，操作它们就绕过了星芒这边的允许。 */
  | 'code-runner'
  /** 远程桌面、虚拟机、手机模拟器：里面是什么这里看不见，三层拦截都落空。 */
  | 'remote-screen'
  | 'self'
  /** 看不出是谁：共享盘上的、位置读不出来的。 */
  | 'unknown'
  /** 浏览器。网址读得准不准要真机核过，核过再放开（见 20 号文档）。 */
  | 'browser'

export interface BlockedProgram {
  readonly kind: DesktopBlockedAppKind
  readonly group: BlockedProgramGroup
}

export interface BlockedProgramFacts {
  readonly platform: 'win32' | 'darwin'
  readonly executablePath: string
  readonly bundleId: string | null
  readonly originalName: string | null
  readonly productName: string | null
  readonly description: string | null
  readonly companyName: string | null
  readonly signer: string | null
  readonly windowClass: string
}

/** 星芒自己：装在哪、叫什么。 */
export interface OwnProgram {
  readonly installDirectory: string
  readonly bundleIdPrefix: string
}

type NamedGroup = Exclude<BlockedProgramGroup, 'self' | 'unknown'>

const groupKinds: Readonly<Record<BlockedProgramGroup, DesktopBlockedAppKind>> = {
  payment: 'payment',
  password: 'password',
  security: 'system',
  terminal: 'system',
  'file-manager': 'system',
  'code-runner': 'system',
  'remote-screen': 'system',
  self: 'system',
  unknown: 'system',
  browser: 'system',
}

/** Windows 上的程序名，不带 .exe，小写。跟文件名和文件里写的原名都比。 */
export const windowsBlockedNames: Readonly<Record<NamedGroup, readonly string[]>> = {
  payment: [
    'alipay', 'alipaysecsvc', 'alipaybsm', 'paypal', 'unionpay',
    // 炒股、下单的客户端：点一下就是一笔钱。
    'hexin', 'xiadan', 'mainfree', 'tdxw', 'dzh', 'qmt', 'ptrade', 'futu', 'futunn', 'tigertrade', 'terminal64', 'metatrader', 'metatrader64',
    'exodus', 'electrum', 'ledger live', 'ledger wallet', 'trezor suite', 'bitcoin-qt', 'binance', 'okx', 'atomic wallet', 'wasabi',
  ],
  password: [
    '1password', 'bitwarden', 'keepass', 'keepassxc', 'lastpass', 'dashlane', 'enpass', 'roboform', 'nordpass', 'proton pass', 'protonpass',
    'keeper', 'keeperpasswordmanager', 'authy', 'authy desktop', 'winauth', 'consent', 'logonui', 'credentialuibroker', 'credwiz', 'keymgr',
  ],
  security: [
    'systemsettings', 'systemsettingsadminflows', 'control', 'mmc', 'regedit', 'regedt32', 'taskmgr', 'msconfig', 'gpedit', 'secpol', 'services',
    'securityhealthhost', 'securityhealthsystray', 'sechealthui', 'msiexec', 'optionalfeatures', 'useraccountcontrolsettings', 'procexp', 'procexp64',
    'processhacker', 'systeminformer', 'autoruns', 'autoruns64', '360safe', '360tray', '360sd', 'qqpcmgr', 'qqpctray', 'hipsmain', 'hipstray',
    'kxetray', 'avp', 'avpui', 'mbam', 'pchunter', 'pchunter64', 'geek', 'revouninstaller', 'iobituninstaller',
  ],
  terminal: [
    'cmd', 'powershell', 'powershell_ise', 'pwsh', 'wt', 'windowsterminal', 'openconsole', 'conhost', 'wsl', 'wslg', 'bash', 'sh', 'mintty',
    'git-bash', 'git-cmd', 'alacritty', 'wezterm', 'wezterm-gui', 'hyper', 'tabby', 'warp', 'putty', 'plink', 'kitty', 'xshell', 'securecrt',
    'mobaxterm', 'finalshell', 'windterm', 'electerm', 'termius', 'cmder', 'conemu', 'conemu64', 'wscript', 'cscript', 'mshta', 'rundll32',
    'regsvr32', 'python', 'pythonw', 'py', 'node', 'ruby', 'perl', 'java', 'javaw', 'autohotkey', 'autohotkey64', 'autoit3',
  ],
  'file-manager': [
    'explorer', 'startmenuexperiencehost', 'searchhost', 'searchapp', 'shellexperiencehost', 'textinputhost', 'applicationframehost',
    'totalcmd', 'totalcmd64', 'doublecmd', 'xyplorer', 'dopus', 'onecommander', 'files', 'freecommander', 'qdir', 'everything', 'listary',
    'utools', 'quicker', 'wox', 'flow.launcher', 'powertoys', 'powertoys.powerlauncher', 'launchy', 'winrar', '7zfm', 'bandizip',
  ],
  'code-runner': [
    'code', 'code - insiders', 'cursor', 'windsurf', 'trae', 'trae cn', 'kiro', 'zed', 'devenv', 'rider64', 'idea64', 'pycharm64', 'webstorm64',
    'goland64', 'clion64', 'phpstorm64', 'rustrover64', 'datagrip64', 'studio64', 'eclipse', 'sublime_text', 'notepad++', 'atom', 'hbuilderx',
    'wechatdevtools', 'codex', 'claude', 'chatgpt', 'opencode', 'workbuddy', 'antigravity', 'gemini', 'docker desktop', 'navicat', 'dbeaver',
  ],
  'remote-screen': [
    'mstsc', 'msrdc', 'msrdcw', 'windowsapp', 'todesk', 'sunloginclient', 'awesun', 'anydesk', 'teamviewer', 'rustdesk', 'parsecd', 'vncviewer',
    'tvnviewer', 'nxplayer', 'gameviewer', 'uuremote', 'moonlight', 'vmware', 'vmplayer', 'vmconnect', 'virtualbox', 'virtualboxvm', 'qemu-system-x86_64',
    'windowssandbox', 'windowssandboxclient', 'wfica32', 'dnplayer', 'ldplayer', 'mumuplayer', 'mumunxdevice', 'nox', 'bluestacks', 'hd-player',
    'scrcpy', 'wsaclient',
  ],
  browser: [
    'chrome', 'msedge', 'firefox', 'opera', 'brave', 'vivaldi', 'iexplore', '360se', '360chrome', '360chromex', 'qqbrowser', 'sogouexplorer',
    'liebao', '2345explorer', 'maxthon', 'ucbrowser', 'quark', 'arc', 'comet', 'dia', 'zen', 'tor',
  ],
}

/** Mac 上按 Bundle ID，写到点为止的是一整族。 */
export const macBlockedBundleIds: Readonly<Record<NamedGroup, readonly string[]>> = {
  payment: ['com.alipay.', 'com.paypal.', 'org.electrum.', 'com.ledger.', 'io.exodus.', 'com.trezor.', 'org.bitcoinfoundation.', 'com.futunn.', 'cn.com.10jqka.'],
  password: [
    'com.apple.keychainaccess', 'com.apple.passwords', 'com.apple.securityagent', 'com.apple.localauthentication.', 'com.1password.', 'com.agilebits.',
    'com.bitwarden.', 'org.keepassxc.', 'com.lastpass.', 'com.dashlane.', 'in.sinew.', 'me.proton.pass.', 'com.nordpass.', 'com.authy.',
  ],
  security: [
    'com.apple.systempreferences', 'com.apple.activitymonitor', 'com.apple.console', 'com.apple.diskutility', 'com.apple.migrateassistant',
    'com.apple.installer', 'com.apple.directoryutility', 'com.apple.loginwindow', 'com.apple.controlcenter', 'com.apple.systemuiserver', 'com.apple.dock',
  ],
  terminal: [
    'com.apple.terminal', 'com.apple.scripteditor2', 'com.apple.automator', 'com.apple.shortcuts', 'com.googlecode.iterm2', 'dev.warp.', 'net.kovidgoyal.kitty',
    'org.alacritty', 'com.github.wez.wezterm', 'com.mitchellh.ghostty', 'co.zeit.hyper', 'org.tabby', 'com.termius.', 'org.hammerspoon.', 'com.stairways.keyboardmaestro.',
  ],
  'file-manager': [
    'com.apple.finder', 'com.apple.spotlight', 'com.apple.launchpad', 'com.raycast.', 'com.runningwithcrayons.alfred', 'com.binarynights.forklift',
    'com.eltima.cmd1', 'com.cocoatech.pathfinder',
  ],
  'code-runner': [
    'com.microsoft.vscode', 'com.microsoft.vscodeinsiders', 'com.todesktop.', 'com.exafunction.windsurf', 'dev.zed.', 'com.jetbrains.', 'com.google.android.studio',
    'com.sublimetext.', 'com.apple.dt.', 'com.openai.', 'com.anthropic.', 'com.google.antigravity', 'com.docker.', 'com.tencent.wechatdevtools', 'cn.trae.', 'com.trae.',
  ],
  'remote-screen': [
    'com.microsoft.rdc.', 'com.apple.remotedesktop', 'com.apple.screensharing', 'com.teamviewer.', 'com.anydesk.', 'com.philandro.anydesk', 'com.carriez.rustdesk',
    'com.youqu.todesk.', 'com.oray.', 'com.parallels.', 'com.vmware.', 'org.virtualbox.', 'com.utmapp.', 'com.bluestacks.', 'com.apple.iphonesimulator',
    'com.apple.screencontinuity',
  ],
  browser: [
    'com.apple.safari', 'com.apple.safaritechnologypreview', 'com.google.chrome', 'com.google.chrome.', 'com.microsoft.edgemac', 'org.mozilla.', 'com.operasoftware.',
    'com.brave.', 'com.vivaldi.', 'company.thebrowser.', 'com.quark.', 'com.tencent.qqbrowser', 'ai.perplexity.', 'app.zen-browser.', 'org.torproject.',
  ],
}

/** 名字、公司、签名里带这些字的，银行和支付客户端几百家，一个个列不完。 */
const publisherWords: ReadonlyArray<{ readonly group: 'payment' | 'password' | 'security', readonly words: readonly string[] }> = [
  { group: 'payment', words: ['银行', '网银', '银联', '支付宝', '支付', '收银', '钱包', '证券', '期货', '股票', 'bank', 'alipay', 'unionpay', 'wallet'] },
  { group: 'password', words: ['密码管理', '密码本', 'password manager', 'passwordmanager', 'authenticator'] },
  { group: 'security', words: ['杀毒', '安全卫士', '电脑管家', 'antivirus', 'uninstall', '卸载'] },
]

/** 别的程序开出来的命令行窗口，进程名写的是那个程序自己，只有窗口种类说得出它是命令行。 */
const windowClassGroups: Readonly<Record<string, BlockedProgramGroup>> = {
  consolewindowclass: 'terminal',
  pseudoconsolewindow: 'terminal',
  cascadia_hosting_window_class: 'terminal',
  mintty: 'terminal',
  putty: 'terminal',
  // Excel、Word 里的宏编辑器：写几行就能执行命令。
  wndclass_desked_gsk: 'terminal',
  tscshellcontainerclass: 'remote-screen',
  progman: 'file-manager',
  workerw: 'file-manager',
  shell_traywnd: 'file-manager',
  cabinetwclass: 'file-manager',
  credential_dialog_xaml_host: 'password',
}

/** Windows 文件夹里的程序一律不许，只放行这几个。多数系统工具都在那里，列放行的比列禁止的稳。 */
const allowedWindowsFolderNames: ReadonlySet<string> = new Set(['notepad', 'mspaint', 'write', 'wordpad', 'charmap'])
/** Mac 上苹果自带的同样，只放行这几个写字、看图、做表的。 */
const allowedAppleBundleIds: ReadonlySet<string> = new Set([
  'com.apple.textedit', 'com.apple.notes', 'com.apple.preview', 'com.apple.iwork.pages', 'com.apple.iwork.numbers', 'com.apple.iwork.keynote',
  'com.apple.calculator', 'com.apple.stickies', 'com.apple.freeform',
])

function blocked(group: BlockedProgramGroup): BlockedProgram {
  return { kind: groupKinds[group], group }
}

function programName(value: string | null): string {
  if (!value) return ''
  const name = normalizeScreenText(value).split(/[\\/]/).at(-1) ?? ''
  return name.replace(/\.(exe|com|scr|dll|mui)$/, '').replace(/\.exe$/, '')
}

const nameGroups: ReadonlyMap<string, NamedGroup> = new Map((Object.keys(windowsBlockedNames) as NamedGroup[])
  .flatMap((group) => windowsBlockedNames[group].map((name) => [name, group] as const)))

function classifyWindowsProgram(facts: BlockedProgramFacts): BlockedProgramGroup | null {
  const path = normalizeWindowsProgramPath(facts.executablePath)
  if (!path) return 'unknown'
  const names = [programName(path), programName(facts.originalName), programName(facts.productName), programName(facts.description)]
  for (const name of names) {
    const group = nameGroups.get(name)
    if (group) return group
  }
  // 安装程序和卸载程序。
  if (/^(unins\d*|uninstall.*|setup.*|.*[-_ ]setup|.*installer)$/.test(names[0])) return 'security'
  if (/^[a-z]:\\windows\\/.test(path) && !allowedWindowsFolderNames.has(names[0])) return 'security'
  return null
}

function classifyMacProgram(facts: BlockedProgramFacts): BlockedProgramGroup | null {
  const bundleId = facts.bundleId?.toLowerCase()
  if (!bundleId) return 'unknown'
  for (const group of Object.keys(macBlockedBundleIds) as NamedGroup[]) {
    if (macBlockedBundleIds[group].some((known) => known.endsWith('.') ? bundleId.startsWith(known) : bundleId === known)) return group
  }
  if (bundleId.startsWith('com.apple.') && !allowedAppleBundleIds.has(bundleId)) return 'security'
  return null
}

function isOwn(facts: BlockedProgramFacts, own: OwnProgram): boolean {
  if (facts.platform === 'darwin') return facts.bundleId?.toLowerCase().startsWith(own.bundleIdPrefix.toLowerCase()) === true
  const directory = normalizeWindowsProgramPath(own.installDirectory.replace(/[\\/]+$/, ''))
  const path = normalizeWindowsProgramPath(facts.executablePath)
  return directory !== null && path !== null && path.startsWith(`${directory}\\`)
}

/** 给 null 才接着看客户允没允许。 */
export function classifyBlockedProgram(facts: BlockedProgramFacts, own: OwnProgram): BlockedProgram | null {
  if (isOwn(facts, own)) return blocked('self')
  const byClass = windowClassGroups[facts.windowClass.toLowerCase()]
  if (byClass) return blocked(byClass)
  const group = facts.platform === 'darwin' ? classifyMacProgram(facts) : classifyWindowsProgram(facts)
  if (group) return blocked(group)
  const words = [facts.originalName, facts.productName, facts.description, facts.companyName, facts.signer]
    .map((value) => value ? compactScreenText(value) : '').join('\n')
  const named = publisherWords.find((entry) => entry.words.some((word) => words.includes(compactScreenText(word))))
  return named ? blocked(named.group) : null
}
