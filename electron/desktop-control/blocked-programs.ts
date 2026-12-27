import type { DesktopBlockedAppKind } from '../ui-bridge/core/desktop-control-contract'
import { normalizeWindowsProgramPath } from './program-identity'
import { compactScreenText, normalizeScreenText } from './screen-text'

/**
 * 永远不许操作的软件。在问客户之前就拦下，客户点头也没用。
 *
 * 名单只用来多拦，不用来放行：放行靠客户点头和 `program-identity.ts`。改了名字绕过名单的程序，
 * 还是要客户亲手允许才动得了。助手那边编译进去的是同一份（脚本从这里生成），改这里就够。
 */

export type BlockedProgramGroup =
  | 'payment'
  | 'password'
  /** 系统设置、安全和清理软件、任务管理器、安装和卸载程序、应用商店、输入法和屏幕键盘。 */
  | 'security'
  /** 终端、命令行、脚本宿主：能点就等于能执行任意命令。 */
  | 'terminal'
  /** 文件管理器、桌面、开始菜单、“运行”框，和各种快速启动：双击一个文件就是运行它。 */
  | 'file-manager'
  /** 自己能执行命令、能改别的程序的：开发工具、调试器、改内存的工具、数据库工具和 AI 软件，操作它们就绕过了星芒这边的允许。 */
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
  password: 'sign-in',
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
    'bitget', 'gate', 'huobi', 'htx', 'tonghuashun', 'eastmoney', 'mt4', 'mt5', 'terminal',
  ],
  password: [
    '1password', 'bitwarden', 'keepass', 'keepassxc', 'lastpass', 'dashlane', 'enpass', 'roboform', 'nordpass', 'proton pass', 'protonpass',
    'padloc', 'buttercup', 'passky', 'ukey', 'usbkey', 'certmgr', 'keytool',
    'keeper', 'keeperpasswordmanager', 'authy', 'authy desktop', 'winauth', 'consent', 'logonui', 'credentialuibroker', 'credwiz', 'keymgr',
  ],
  security: [
    'systemsettings', 'systemsettingsadminflows', 'control', 'mmc', 'regedit', 'regedt32', 'taskmgr', 'msconfig', 'gpedit', 'secpol', 'services',
    'securityhealthhost', 'securityhealthsystray', 'sechealthui', 'msiexec', 'optionalfeatures', 'useraccountcontrolsettings', 'procexp', 'procexp64',
    'processhacker', 'systeminformer', 'autoruns', 'autoruns64', '360safe', '360tray', '360sd', 'qqpcmgr', 'qqpctray', 'hipsmain', 'hipstray',
    'kxetray', 'avp', 'avpui', 'mbam', 'pchunter', 'pchunter64', 'geek', 'revouninstaller', 'iobituninstaller',
    'huorong', 'hrsword', 'ccleaner', 'dism++', 'winaero tweaker', 'rufus', 'diskgenius', 'partitionwizard', 'macrium', 'acronis', 'ventoy2disk',
    'clash', 'clash verge', 'clash-verge', 'v2rayn', 'proxifier', 'openvpn-gui', 'wireguard', 'tailscale-ipn',
    // 输入法和屏幕键盘：点它的键就是在敲键盘，敲到哪个窗口里这里管不着。
    'osk', 'tabtip', 'touchkeyboard', 'freevk', 'comfort on-screen keyboard', 'hot virtual keyboard', 'sogoucloud', 'sogouimebroker', 'sogouinput', 'sogoupinyin', 'sogouwubi', 'sgtool', 'sgmedalloader',
    'pinyinup', 'qqpinyin', 'qqpytool', 'qqpycloud', 'qqwubi', 'baiduime', 'baidupinyin', 'iflyinput', 'iflyime', 'wetype', 'chsime', 'weaselserver', 'weaseldeployer', 'yong', 'xiaolang', 'dyime',
    // 应用商店和软件管家：点一下就装上、卸掉一个软件。
    'winstore.app', 'winstore', '360softmgr', 'softmgr', 'softmanager', 'qqpcsoftmgr', 'qqpcsoftgame', 'lenovoappstore', 'lestore', 'hwappstore', 'appgallery', 'mistore', 'unigetui', 'wingetui',
    'chocolateygui', 'kwsoftmgr', '2345softmgr', 'ludashi', 'baofengsoft', 'driverbooster', 'drvceo', 'drivergenius', 'wisecare365', 'glary utilities', 'bcuninstaller', 'hibituninstaller',
  ],
  terminal: [
    'cmd', 'powershell', 'powershell_ise', 'pwsh', 'wt', 'windowsterminal', 'openconsole', 'conhost', 'wsl', 'wslg', 'bash', 'sh', 'mintty',
    'git-bash', 'git-cmd', 'alacritty', 'wezterm', 'wezterm-gui', 'hyper', 'tabby', 'warp', 'putty', 'plink', 'kitty', 'xshell', 'securecrt',
    'mobaxterm', 'finalshell', 'windterm', 'electerm', 'termius', 'cmder', 'conemu', 'conemu64', 'wscript', 'cscript', 'mshta', 'rundll32',
    'regsvr32', 'python', 'pythonw', 'py', 'node', 'ruby', 'perl', 'java', 'javaw', 'php', 'lua', 'rscript', 'dotnet',
    // 按键精灵、录操作再放、流程自动化：替它点一下就等于执行一整段别人写好的动作。
    'autohotkey', 'autohotkey64', 'autohotkeyu64', 'autoit3', 'autoit3_x64', 'quickmacro', 'qmacro', 'tinytask', 'pulover', 'macrorecorder', 'uibot', 'uibotcreator', 'shadowbot',
    'uipath', 'uipath.studio', 'pad.console.host', 'powerautomate', 'power automate',
  ],
  'file-manager': [
    'explorer', 'startmenuexperiencehost', 'searchhost', 'searchapp', 'shellexperiencehost', 'textinputhost', 'applicationframehost',
    'totalcmd', 'totalcmd64', 'doublecmd', 'xyplorer', 'dopus', 'onecommander', 'files', 'freecommander', 'qdir', 'everything', 'listary',
    'utools', 'quicker', 'wox', 'flow.launcher', 'powertoys', 'powertoys.powerlauncher', 'launchy', 'winrar', '7zfm', 'bandizip', '360zip', 'haozip', 'peazip', 'winscp', 'filezilla',
    'steam', 'steamwebhelper', 'epicgameslauncher', 'wegame',
  ],
  'code-runner': [
    'code', 'code - insiders', 'cursor', 'windsurf', 'trae', 'trae cn', 'kiro', 'zed', 'devenv', 'rider64', 'idea64', 'pycharm64', 'webstorm64',
    'goland64', 'clion64', 'phpstorm64', 'rustrover64', 'datagrip64', 'studio64', 'eclipse', 'sublime_text', 'notepad++', 'atom', 'hbuilderx',
    'wechatdevtools', 'codex', 'claude', 'chatgpt', 'opencode', 'workbuddy', 'antigravity', 'gemini', 'docker desktop',
    'qoder', 'codebuddy', 'codebuddy cn', 'deveco64', 'deveco studio', 'unity', 'unrealeditor', 'godot', 'matlab', 'rstudio', 'spyder', 'jupyterlab', 'gvim', 'emacs', 'nvim-qt',
    'postman', 'apifox', 'apipost', 'insomnia', 'github desktop', 'sourcetree', 'gitkraken', 'tortoisegitproc',
    // 聊天类的 AI 软件自己也会操控电脑、执行命令。
    'doubao', 'kimi', 'copilot', 'chatbox', 'cherry studio', 'lm studio', 'ollama app', 'ollama', 'manus', 'yuanbao', 'tongyi', 'grok', 'deepseek', 'chatglm', 'perplexity', 'jan',
    '豆包', '腾讯元宝', '通义', '通义千问', '智谱清言', '文心一言',
    // 调试器、反编译和改内存的工具：能改别的程序正在做的事。
    'windbg', 'windbgx', 'dbgx.shell', 'dbgview', 'x64dbg', 'x32dbg', 'x96dbg', 'ollydbg', 'immunitydebugger', 'ida', 'ida64', 'idaq', 'idaq64', 'ghidra', 'ghidrarun', 'binaryninja', 'hopper', 'dnspy',
    'ilspy', 'dotpeek64', 'cheatengine', 'cheat engine', 'cheatengine-x86_64', 'cheatengine-x86_64-sse4-avx2', 'cheatengine-i386', 'artmoney', 'gameguardian', 'winhex', 'hxd', 'hxd64', 'resourcehacker',
    'spyxx', 'spyxx_amd64', 'spy++', 'inspect', 'accevent', 'apimonitor-x64', 'apimonitor-x86', 'fiddler', 'fiddler everywhere', 'wireshark', 'charles', 'frida', 'renderdoc', 'qrenderdoc',
    // 数据库工具：一句话就能删掉整张表。
    'navicat', 'dbeaver', 'tableplus', 'dbvisualizer', 'another redis desktop manager', 'heidisql', 'ssms', 'plsqldev', 'sqldeveloper', 'mysqlworkbench', 'pgadmin4', 'sqlyog', 'beekeeper-studio', 'redisinsight', 'mongodbcompass',
  ],
  'remote-screen': [
    'mstsc', 'msrdc', 'msrdcw', 'windowsapp', 'todesk', 'sunloginclient', 'awesun', 'anydesk', 'teamviewer', 'rustdesk', 'parsecd', 'vncviewer',
    'tvnviewer', 'nxplayer', 'gameviewer', 'uuremote', 'moonlight', 'vmware', 'vmplayer', 'vmconnect', 'virtualbox', 'virtualboxvm', 'qemu-system-x86_64',
    'windowssandbox', 'windowssandboxclient', 'wfica32', 'cdviewer', 'vmware-view', 'horizon-client', 'omnissa horizon client', 'raylink', 'gotohttp', 'ultraviewer', 'supremo',
    'splashtop', 'strwinclt', 'dameware', 'radmin', 'ammyy', 'aweray_remote', 'oray', 'remotely', 'chrome remote desktop', 'memu', 'androidemulator', 'genymotion', 'phoneexperiencehost', 'dnplayer', 'ldplayer', 'mumuplayer', 'mumunxdevice', 'nox', 'bluestacks', 'hd-player',
    'scrcpy', 'wsaclient',
  ],
  browser: [
    'chrome', 'msedge', 'firefox', 'opera', 'brave', 'vivaldi', 'iexplore', '360se', '360chrome', '360chromex', 'qqbrowser', 'sogouexplorer',
    'liebao', '2345explorer', 'maxthon', 'ucbrowser', 'quark', 'arc', 'comet', 'dia', 'zen', 'tor',
    'google chrome', 'microsoft edge', 'mozilla firefox', 'chromium', 'thorium', 'cent', 'centbrowser', 'catsxp', 'iridium', 'epic', 'browser', 'yandex', 'whale', 'slimjet', 'falkon', 'midori', 'otter-browser', 'k-meleon', 'mercury', 'helium',
    'waterfox', 'librewolf', 'palemoon', 'seamonkey', 'floorp', 'basilisk', 'mullvadbrowser', 'orion', 'min', 'sidekick', 'wavebox', 'duckduckgo', 'chrome_proxy', 'msedge_proxy',
    'msedgewebview2', '115chrome', '115browser', 'slbrowser', 'huaweibrowser', 'theworld', 'twchrome', 'cocbrowser', 'baidubrowser', 'sogoubrowser', 'xbrowser', 'adspower', 'sunbrowser',
    'atlas', 'fellou', 'tabbit', 'strawberry',
  ],
}

/** Mac 上按 Bundle ID，写到点为止的是一整族。 */
export const macBlockedBundleIds: Readonly<Record<NamedGroup, readonly string[]>> = {
  payment: [
    'com.alipay.', 'com.paypal.', 'org.electrum.', 'com.ledger.', 'io.exodus.', 'com.trezor.', 'org.bitcoinfoundation.', 'com.futunn.', 'cn.com.10jqka.', 'com.binance.', 'com.okx.', 'net.metaquotes.',
    'com.tigerbrokers.', 'com.eastmoney.',
  ],
  password: [
    'com.apple.keychainaccess', 'com.apple.passwords', 'com.apple.securityagent', 'com.apple.localauthentication.', 'com.1password.', 'com.agilebits.',
    'com.bitwarden.', 'org.keepassxc.', 'com.lastpass.', 'com.dashlane.', 'in.sinew.', 'me.proton.pass.', 'com.nordpass.', 'com.authy.',
  ],
  security: [
    'com.apple.systempreferences', 'com.apple.activitymonitor', 'com.apple.console', 'com.apple.diskutility', 'com.apple.migrateassistant',
    'com.apple.installer', 'com.apple.directoryutility', 'com.apple.loginwindow', 'com.apple.controlcenter', 'com.apple.systemuiserver', 'com.apple.dock',
    // 安全和清理软件。
    'com.macpaw.', 'com.malwarebytes.', 'com.kaspersky.', 'com.qihoo.', 'com.tencent.lemon', 'com.intego.', 'com.avast.', 'com.avg.', 'com.bitdefender.', 'com.symantec.', 'com.norton.', 'com.mcafee.', 'com.sophos.',
    'com.eset.', 'com.trendmicro.', 'com.piriform.', 'at.obdev.littlesnitch', 'com.objective-see.', 'com.titanium.onyx', 'com.drbuho.',
    // 应用卸载器。
    'net.freemacsoft.appcleaner', 'com.nektony.', 'com.alienator88.pearcleaner', 'com.apptrap.',
    // 应用商店和软件管家。
    'com.apple.appstore', 'com.setapp.', 'com.corecode.macupdater', 'com.sparklelabs.', 'com.clean.cork',
    // 改网络出口的。
    'com.west2online.clashx', 'com.metacubex.', 'io.github.clash-verge-rev.', 'net.tunnelblick.', 'com.wireguard.', 'io.tailscale.', 'com.nssurge.', 'com.initex.proxifier',
    // 输入法和屏幕键盘。别的输入法见 `classifyMacProgram`：系统规定它们的编号里都带着 `.inputmethod.`。
    'com.apple.keyboardviewer', 'com.apple.characterpaletteim', 'im.rime.', 'com.sogou.',
  ],
  terminal: [
    'com.apple.terminal', 'com.apple.scripteditor2', 'com.apple.automator', 'com.apple.shortcuts', 'com.googlecode.iterm2', 'dev.warp.', 'net.kovidgoyal.kitty',
    'org.alacritty', 'com.github.wez.wezterm', 'com.mitchellh.ghostty', 'co.zeit.hyper', 'org.tabby', 'com.termius.', 'org.hammerspoon.', 'com.stairways.keyboardmaestro.',
    // 脚本自己开出来的窗口，里面跑的是什么看不出来：Python 自带的那个、Java 的、X11 的。
    'org.python.', 'com.tcltk.', 'org.tcl-lang.', 'net.java.openjdk.', 'com.oracle.java.', 'net.adoptium.', 'org.xquartz.', 'org.macosforge.xquartz.',
    'com.hegenberg.', 'com.uipath.', 'com.finalshell.', 'com.electerm.', 'com.netsarang.',
  ],
  'file-manager': [
    'com.apple.finder', 'com.apple.spotlight', 'com.apple.launchpad', 'com.raycast.', 'com.runningwithcrayons.alfred', 'com.binarynights.forklift',
    'com.eltima.cmd1', 'com.cocoatech.pathfinder', 'com.valvesoftware.', 'com.epicgames.', 'com.panic.transmit', 'org.filezilla-project.', 'ch.sudo.cyberduck', 'com.aone.keka', 'com.obdev.launchbar', 'at.obdev.launchbar',
  ],
  'code-runner': [
    'com.microsoft.vscode', 'com.microsoft.vscodeinsiders', 'com.todesktop.', 'com.exafunction.windsurf', 'dev.zed.', 'com.jetbrains.', 'com.google.android.studio',
    'com.sublimetext.', 'com.apple.dt.', 'com.openai.', 'com.anthropic.', 'com.google.antigravity', 'com.docker.', 'com.tencent.wechatdevtools', 'cn.trae.', 'com.trae.', 'com.unity3d.', 'com.epicgames.unrealeditor',
    'com.postmanlabs.', 'com.github.githubclient', 'com.torusknot.sourcetree', 'com.axosoft.gitkraken', 'org.vim.', 'org.gnu.emacs', 'com.neovide.',
    // 聊天类的 AI 软件。
    'com.bot.pc.doubao', 'com.bytedance.doubao', 'com.moonshot.', 'com.tencent.yuanbao', 'com.alibaba.tongyi', 'com.zhipuai.', 'com.deepseek.', 'com.microsoft.copilot', 'com.electron.ollama', 'com.ollama.',
    'ai.elementlabs.lmstudio', 'com.kangfenmao.cherrystudio', 'xyz.chatboxapp.', 'ai.x.', 'im.manus.', 'jan.ai.app',
    // 数据库工具。
    'com.prect.', 'com.navicat.', 'org.jkiss.dbeaver.', 'com.tinyapp.tableplus', 'com.sequel-ace.', 'com.sequelpro.', 'com.oracle.', 'com.mysql.', 'io.beekeeperstudio.', 'com.mongodb.', 'org.pgadmin.',
    'com.redis.', 'org.redislabs.', 'com.dbvis.', 'me.qii404.another-redis-desktop-manager',
    // 调试器、反编译和改内存的工具。
    'com.hexrays.', 'com.hex-rays.', 'com.cryptic-apps.', 'org.ghidra.', 'com.vector35.', 'org.cheatengine.', 'org.cheat-engine.', 'com.zgcoder.bitslicer', 'com.xk72.charles', 'com.proxyman.', 'org.wireshark.', 'com.telerik.',
  ],
  'remote-screen': [
    'com.microsoft.rdc.', 'com.apple.remotedesktop', 'com.apple.screensharing', 'com.teamviewer.', 'com.anydesk.', 'com.philandro.anydesk', 'com.carriez.rustdesk',
    'com.youqu.todesk.', 'com.oray.', 'com.parallels.', 'com.vmware.', 'org.virtualbox.', 'com.utmapp.', 'com.bluestacks.', 'com.apple.iphonesimulator',
    'com.apple.screencontinuity',
  ],
  browser: [
    'com.apple.safari', 'com.apple.safaritechnologypreview', 'com.google.chrome', 'com.google.chrome.', 'com.microsoft.edgemac', 'org.mozilla.', 'com.operasoftware.',
    'com.brave.', 'com.vivaldi.', 'company.thebrowser.', 'com.quark.', 'com.tencent.qqbrowser', 'ai.perplexity.', 'app.zen-browser.', 'org.torproject.',
    'org.chromium.', 'com.maxthon.', 'org.waterfoxproject.', 'io.gitlab.librewolf-community', 'com.duckduckgo.', 'com.kagi.', 'com.yandex.desktop.', 'ru.yandex.desktop.', 'com.naver.whale', 'com.360.', 'org.webkit.minibrowser',
  ],
}

/** 名字、公司、签名里带这些字的，银行和支付客户端几百家，一个个列不完。 */
const publisherWords: ReadonlyArray<{ readonly group: NamedGroup, readonly words: readonly string[] }> = [
  {
    group: 'payment',
    words: [
      '银行', '网银', '银联', '支付宝', '支付', '收银', '钱包', '证券', '期货', '股票', '基金', '外汇', '交易所', '数字货币', '比特币', '彩票', '电子税务', '税务局',
      'bank', 'alipay', 'unionpay', 'wallet', 'securities', 'brokerage', 'crypto', 'bitcoin', 'metatrader',
    ],
  },
  {
    group: 'password',
    words: ['密码管理', '密码本', '身份验证器', '数字证书', '证书助手', '电子签章', '网银盾', '令牌', 'password manager', 'passwordmanager', 'authenticator', 'usbkey', 'ukey'],
  },
  {
    group: 'security',
    words: [
      '杀毒', '安全卫士', '电脑管家', '防火墙', '加速器', '清理大师', 'antivirus', 'firewall', 'uninstall', '卸载', '输入法', '屏幕键盘', '软键盘', '虚拟键盘', 'input method', 'on-screen keyboard', 'onscreen keyboard',
      'virtual keyboard', '应用商店', '应用市场', '应用宝', '软件管家', '软件商店', '驱动管理', 'app store', 'package manager',
    ],
  },
  { group: 'code-runner', words: ['调试器', '反编译', '反汇编', '内存修改', '修改器', '抓包', 'debugger', 'disassembler', 'decompiler', 'cheat engine', 'memory editor', 'hex editor', 'database manager', 'database client'] },
  { group: 'terminal', words: ['按键精灵', '自动点击', '自动化机器人', 'autohotkey', 'macro recorder', 'autoclick', 'auto clicker'] },
  { group: 'remote-screen', words: ['远程控制', '远程桌面', '远程协助', '虚拟机', '模拟器', 'remote desktop', 'remote control', 'virtual machine', 'emulator'] },
  { group: 'browser', words: ['浏览器', 'browser', 'chromium'] },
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
  mozillawindowclass: 'browser',
  ieframe: 'browser',
}

/** 整个窗口就是一张网页的那一类软件。最后才比：密码软件、AI 软件也有这么做的，要按它们自己那一类说。 */
const webPageWindowClass = /^(?:chrome_widgetwin_\d+|cefbrowserwindow|internet explorer_server)$/

/** 普通软件里嵌着的网页，按里面那一块的窗口种类认。只有助手看得到里面有几块。 */
const embeddedPageClass = /^(?:chrome_renderwidgethosthwnd|chrome_widgetwin_\d+|cefbrowserwindow|internet explorer_server|mozillawindowclass|webview2?.*|windows\.ui\.webview.*)$/
/** 选文件的窗口里才有的那几块。 */
const filePickerClass = /^(?:shelldll_defview|duiviewwndclassname|namespacetreecontrol)$/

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

/** 名字后面的版本号、位数、“便携版”、“副本”：`chrome_131.0.6778`、`firefox-portable`、`python312`。名单里只写光名字。 */
const nameSuffix = /(?:[\s_.-]*(?:v?\d+(?:[._]\d+)+|v\d+|\d{2,}|x64|x86|win32|win64|amd64|arm64|portable|beta|dev|canary|nightly|stable)|[\s_.-]+\d+|\s*\([^)]*\)|\s*-?\s*(?:副本|copy))$/

/** 安装程序和卸载程序。 */
const installerName = /^(?:unins\d*|uninstall.*|setup.*|.*[-_ ]setup|.*installer)$/

/** 光名字也比一遍。原来的写法在前面：名单里有 `terminal64`、`7zfm` 这种数字就是名字的。 */
function nameVariants(name: string): readonly string[] {
  const variants = [name]
  for (let rest = name.replace(nameSuffix, ''); rest && rest !== variants.at(-1); rest = rest.replace(nameSuffix, '')) variants.push(rest)
  return variants
}

const nameGroups: ReadonlyMap<string, NamedGroup> = new Map((Object.keys(windowsBlockedNames) as NamedGroup[])
  .flatMap((group) => windowsBlockedNames[group].map((name) => [name, group] as const)))

function classifyNames(values: ReadonlyArray<string | null>): NamedGroup | null {
  for (const name of values.map(programName).flatMap(nameVariants)) {
    const group = nameGroups.get(name)
    if (group) return group
  }
  return null
}

function classifyWindowsProgram(facts: BlockedProgramFacts): BlockedProgramGroup | null {
  const path = normalizeWindowsProgramPath(facts.executablePath)
  if (!path) return 'unknown'
  const group = classifyNames([path, facts.originalName, facts.productName, facts.description])
  if (group) return group
  const name = programName(path)
  if (installerName.test(name)) return 'security'
  return /^[a-z]:\\windows\\/.test(path) && !allowedWindowsFolderNames.has(name) ? 'security' : null
}

function classifyMacProgram(facts: BlockedProgramFacts): BlockedProgramGroup | null {
  const bundleId = facts.bundleId?.toLowerCase()
  if (!bundleId) return 'unknown'
  if (bundleId.includes('.inputmethod.')) return 'security'
  for (const group of Object.keys(macBlockedBundleIds) as NamedGroup[]) {
    if (macBlockedBundleIds[group].some((known) => known.endsWith('.') ? bundleId.startsWith(known) : bundleId === known)) return group
  }
  if (bundleId.startsWith('com.apple.')) return allowedAppleBundleIds.has(bundleId) ? null : 'security'
  // 编号只列得出常见的几家，名字两边差不多，Windows 那张也拿来比一遍。
  return classifyNames([facts.executablePath, facts.productName, facts.description])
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
  if (named) return blocked(named.group)
  return webPageWindowClass.test(facts.windowClass.toLowerCase()) ? blocked('browser') : null
}

/** 助手照同样的名单再核一遍，见 agent-rules.test-support.ts。 */
export const blockedProgramRules = {
  names: windowsBlockedNames, publisherWords, windowClasses: windowClassGroups, webPageClass: webPageWindowClass.source, embeddedPageClass: embeddedPageClass.source, filePickerClass: filePickerClass.source,
  allowedWindowsFolderNames: [...allowedWindowsFolderNames], nameSuffix: nameSuffix.source, installerName: installerName.source,
}
