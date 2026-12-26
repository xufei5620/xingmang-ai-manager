import { describe, expect, it } from 'vitest'
import { classifyBlockedProgram, macBlockedBundleIds, windowsBlockedNames, type BlockedProgramFacts } from './blocked-programs'
import { inventoryWindow, ownProgram } from './fixtures.test-support'

function windows(change: Partial<BlockedProgramFacts> = {}) {
  return classifyBlockedProgram({ ...inventoryWindow(), platform: 'win32', ...change }, ownProgram)
}

function mac(bundleId: string | null, change: Partial<BlockedProgramFacts> = {}) {
  return classifyBlockedProgram({
    platform: 'darwin', executablePath: '/Applications/App.app/Contents/MacOS/App', bundleId,
    originalName: null, productName: null, description: null, companyName: null, signer: 'TEAM123', windowClass: '', ...change,
  }, ownProgram)
}

describe('programs that are never operated on Windows', () => {
  it('lets an ordinary program through', () => {
    expect(windows()).toBeNull()
    expect(windows({ executablePath: 'D:\\WXWork\\WXWork.exe', originalName: 'WXWork.exe', productName: '企业微信', description: '企业微信', companyName: 'Tencent' })).toBeNull()
    expect(windows({ executablePath: 'C:\\Windows\\System32\\notepad.exe', originalName: 'NOTEPAD.EXE.MUI', productName: 'Windows', description: '记事本', companyName: 'Microsoft Corporation' })).toBeNull()
  })

  it('blocks every listed name, and the original name of a renamed copy', () => {
    for (const [group, names] of Object.entries(windowsBlockedNames)) {
      for (const name of names) {
        expect(windows({ executablePath: `D:\\Tools\\${name}.exe` })?.group, name).toBeDefined()
        expect(windows({ originalName: `${name.toUpperCase()}.EXE` })?.group, `${group} ${name}`).toBeDefined()
      }
    }
  })

  it('says which kind the customer ran into', () => {
    expect(windows({ executablePath: 'D:\\Alipay\\Alipay.exe' })).toEqual({ kind: 'payment', group: 'payment' })
    expect(windows({ executablePath: 'D:\\KeePass\\KeePass.exe' })).toEqual({ kind: 'sign-in', group: 'password' })
    expect(windows({ executablePath: 'C:\\Windows\\explorer.exe' })).toEqual({ kind: 'system', group: 'file-manager' })
    expect(windows({ executablePath: 'C:\\Windows\\System32\\cmd.exe' })).toEqual({ kind: 'system', group: 'terminal' })
  })

  it('recognises a bank or a wallet by what the file says about itself', () => {
    expect(windows({ productName: '某某银行网银助手' })?.kind).toBe('payment')
    expect(windows({ companyName: '某某证 券股份有限公司' })?.kind).toBe('payment')
    expect(windows({ signer: 'CN=Sample Bank Co., Ltd.' })?.kind).toBe('payment')
    expect(windows({ description: 'My Password Manager' })?.kind).toBe('sign-in')
  })

  it('knows a listed name with a version, a bit width or "portable" behind it', () => {
    const named = (name: string) => windows({ executablePath: `D:\\Tools\\${name}.exe`, originalName: null, productName: null, description: null })?.group
    for (const name of ['chrome_131.0.6778', 'chrome-131', 'chrome131', 'Chrome (2)', 'chrome - 副本', 'chrome - Copy (3)', 'firefox-portable', 'FirefoxPortable', 'msedge.v130', 'brave_x64']) expect(named(name), name).toBe('browser')
    expect(named('python312')).toBe('terminal')
    expect(named('ToDesk_4.7.2.1_x64')).toBe('remote-screen')
    for (const name of ['stock2024', 'erp-client_v3.2', 'orders']) expect(named(name), name).toBeUndefined()
  })

  it('knows a browser, a recorder or a remote screen it has never heard of by what it calls itself', () => {
    expect(windows({ productName: '某某极速浏览器' })?.group).toBe('browser')
    expect(windows({ description: 'Sample Web Browser' })?.group).toBe('browser')
    expect(windows({ description: '鼠标自动点击工具' })?.group).toBe('terminal')
    expect(windows({ productName: '某某远程协助' })?.group).toBe('remote-screen')
    expect(windows({ windowClass: 'MozillaWindowClass' })?.group).toBe('browser')
    // Many chat and office programs are one web page in a window. A password manager built that way is still a password manager.
    expect(windows({ windowClass: 'Chrome_WidgetWin_1' })?.group).toBe('browser')
    expect(windows({ windowClass: 'Chrome_WidgetWin_1', executablePath: 'D:\\1Password\\1Password.exe', originalName: '1Password.exe' })?.group).toBe('password')
  })

  it('blocks a console window whatever program opened it', () => {
    for (const windowClass of ['ConsoleWindowClass', 'CASCADIA_HOSTING_WINDOW_CLASS', 'wndclass_desked_gsk']) {
      expect(windows({ windowClass })?.group, windowClass).toBe('terminal')
    }
    expect(windows({ windowClass: 'CabinetWClass' })?.group).toBe('file-manager')
  })

  it('blocks everything in the Windows folder except a few plain editors', () => {
    expect(windows({ executablePath: 'C:\\Windows\\System32\\brand-new-tool.exe', originalName: null })?.group).toBe('security')
    expect(windows({ executablePath: 'D:\\Windows Apps\\stock.exe' })).toBeNull()
  })

  it('blocks installers, uninstallers and programs it cannot place', () => {
    for (const name of ['setup', 'setup_1.2', 'stock-setup', 'unins000', 'uninstall', 'StockInstaller']) {
      expect(windows({ executablePath: `D:\\Downloads\\${name}.exe`, originalName: null })?.group, name).toBe('security')
    }
    expect(windows({ executablePath: '\\\\server\\share\\stock.exe' })?.group).toBe('unknown')
  })

  it('never operates its own windows', () => {
    expect(windows({ executablePath: 'd:\\apps\\xingmang\\helper\\any.exe' })).toEqual({ kind: 'system', group: 'self' })
    expect(windows({ executablePath: 'D:\\Apps\\XingMangOther\\any.exe' })).toBeNull()
    expect(mac('com.xingmang.ai.manager.computer-use')?.group).toBe('self')
  })
})

/** One line for each kind of program: what it is called on Windows, and its bundle id on a Mac. */
const kinds: ReadonlyArray<[string, string, readonly string[], readonly string[]]> = [
  ['banks, shares and wallets', 'payment', ['alipay', 'futunn', 'electrum'], ['com.alipay.mac', 'com.futunn.FutuOpenD', 'org.electrum.electrum']],
  ['password programs', 'password', ['1Password', 'KeePassXC'], ['com.1password.1password', 'org.keepassxc.keepassxc']],
  ['security and cleaning programs', 'security', ['360Safe', 'CCleaner', 'HipsMain'], ['com.macpaw.CleanMyMac5', 'com.piriform.ccleaner', 'com.tencent.Lemon']],
  ['uninstallers', 'security', ['Geek', 'BCUninstaller'], ['net.freemacsoft.AppCleaner', 'com.nektony.App-Cleaner-SIII']],
  ['shops and managers for software', 'security', ['360SoftMgr', 'UniGetUI'], ['com.apple.AppStore', 'com.setapp.DesktopClient']],
  ['input methods and keyboards on the screen', 'security', ['SogouImeBroker', 'BaiduIme', 'FreeVK'], ['com.sogou.inputmethod.sogou', 'com.baidu.inputmethod.BaiduIM', 'com.sample.inputmethod.New']],
  ['command lines', 'terminal', ['WindowsTerminal', 'Xshell'], ['com.apple.Terminal', 'com.googlecode.iterm2']],
  ['windows opened by a script', 'terminal', ['pythonw', 'javaw'], ['org.python.python', 'net.java.openjdk.java']],
  ['recorders of keys and clicks', 'terminal', ['AutoHotkey64', 'UiPath.Studio'], ['com.stairways.keyboardmaestro.editor', 'com.uipath.Assistant']],
  ['file managers and launchers', 'file-manager', ['TotalCmd64', 'Everything'], ['com.apple.finder', 'com.raycast.macos']],
  ['developer tools', 'code-runner', ['Code', 'devenv'], ['com.microsoft.VSCode', 'com.apple.dt.Xcode']],
  ['debuggers and memory editors', 'code-runner', ['x64dbg', 'windbg', 'cheatengine-x86_64'], ['com.hexrays.ida', 'com.cryptic-apps.hopper-web-4', 'com.zgcoder.BitSlicer']],
  ['database tools', 'code-runner', ['Navicat', 'DBeaver', 'HeidiSQL'], ['com.navicat.NavicatPremium', 'org.jkiss.dbeaver.core.product', 'com.tinyapp.TablePlus']],
  ['chat programs with an AI', 'code-runner', ['Doubao', 'Kimi', 'ChatGPT'], ['com.bot.pc.doubao', 'com.openai.chat', 'ai.elementlabs.lmstudio']],
  ['remote screens and virtual machines', 'remote-screen', ['ToDesk', 'VirtualBox'], ['com.youqu.todesk.mac', 'org.virtualbox.app.VirtualBox']],
  ['browsers, Chromium itself too', 'browser', ['chrome', 'Chromium'], ['com.google.Chrome', 'org.chromium.Chromium']],
]

describe('the two lists', () => {
  for (const [what, group, onWindows, onMac] of kinds) {
    it(`cover ${what} on both systems`, () => {
      for (const name of onWindows) expect(windows({ executablePath: `D:\\Tools\\${name}.exe`, originalName: null, productName: null, description: null })?.group, name).toBe(group)
      for (const id of onMac) expect(mac(id)?.group, id).toBe(group)
    })
  }

  it('know a program by its name on a Mac as well, but not a plain editor of the system', () => {
    expect(mac('com.sample.unknown', { productName: 'DBeaver' })?.group).toBe('code-runner')
    expect(mac('com.sample.unknown', { executablePath: '/Applications/Doubao.app/Contents/MacOS/Doubao' })?.group).toBe('code-runner')
    expect(mac('com.apple.Notes', { productName: 'Files' })).toBeNull()
  })

  it('know these by what they say about themselves, in any folder', () => {
    for (const [productName, group] of [
      ['某某拼音输入法', 'security'], ['某某屏幕键盘', 'security'], ['某某应用商店', 'security'], ['某某软件管家', 'security'], ['Sample Debugger', 'code-runner'], ['某某内存修改工具', 'code-runner'],
    ]) expect(windows({ productName })?.group, productName).toBe(group)
  })
})

describe('programs that are never operated on a Mac', () => {
  it('blocks every listed bundle id and family', () => {
    for (const [group, ids] of Object.entries(macBlockedBundleIds)) {
      for (const id of ids) expect(mac(id.endsWith('.') ? `${id}Sample` : id.toUpperCase())?.group, `${group} ${id}`).toBeDefined()
    }
  })

  it('blocks apple programs except the plain editors, and anything without a bundle id', () => {
    expect(mac('com.apple.TextEdit')).toBeNull()
    expect(mac('com.apple.SomethingNew')?.group).toBe('security')
    expect(mac(null)?.group).toBe('unknown')
    expect(mac('com.sample.stock')).toBeNull()
  })
})
