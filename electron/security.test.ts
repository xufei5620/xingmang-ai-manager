import fs from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  isAllowedAppNavigationUrl,
  isAllowedExternalUrl,
  hasDisallowedPackagedDebugSwitch,
  isTrustedIpcSenderUrl,
  resolveAllowedExternalUrl,
  resolvePackagedApplicationFile,
  resolveTrustedMainWindow,
  resolvePackagedLaunchArguments,
  type ApplicationUrlPolicy,
} from './security'
import { relaySiteExternalUrls, relaySites, supportServiceUrl } from './relay-sites'
import { accelerationWorkerArgument } from './acceleration-worker-entry'
import { loginLaunchArgument } from './login-launch'
import { uninstallCleanupArgument, uninstallClearLoginArgument } from './uninstall-cleanup-entry'
import { buildUnexpectedExitRelaunchArgs } from './unexpected-exit'

const windowsPolicy: ApplicationUrlPolicy = {
  rendererRoot: 'C:\\Program Files\\XingMang API\\resources\\app\\dist',
  devServerUrl: 'http://localhost:5173',
  packagedBaseUrl: 'xingmang://app/',
}

describe('application URL security', () => {
  it('checks the current main window URL, lifetime and stream recipient at delivery time', () => {
    let url = 'xingmang://app/index.html'
    let closed = false
    let destroyed = false
    const target = {
      isDestroyed: () => closed,
      webContents: { id: 42, isDestroyed: () => destroyed, getURL: () => url },
    }
    expect(resolveTrustedMainWindow(null, windowsPolicy, false)).toBeNull()
    expect(resolveTrustedMainWindow(target, windowsPolicy, false)).toBe(target)
    expect(resolveTrustedMainWindow(target, windowsPolicy, false, 42)).toBe(target)
    expect(resolveTrustedMainWindow(target, windowsPolicy, false, 43)).toBeNull()
    expect(resolveTrustedMainWindow(target, windowsPolicy, true)).toBeNull()
    for (url of ['', 'about:blank', 'xingmang-canvas://app/index.html', 'https://payment.example.test']) {
      expect(resolveTrustedMainWindow(target, windowsPolicy, false, 42)).toBeNull()
    }
    url = 'http://localhost:5173/'
    expect(resolveTrustedMainWindow(target, windowsPolicy, false)).toBe(target)
    destroyed = true
    expect(resolveTrustedMainWindow(target, windowsPolicy, false)).toBeNull()
    destroyed = false
    closed = true
    expect(resolveTrustedMainWindow(target, windowsPolicy, false)).toBeNull()
  })

  it('accepts only the configured development server origin', () => {
    expect(isTrustedIpcSenderUrl('http://localhost:5173/', windowsPolicy)).toBe(true)
    expect(isTrustedIpcSenderUrl('http://localhost:5173/settings?tab=general#theme', windowsPolicy)).toBe(true)
    expect(isAllowedAppNavigationUrl('http://localhost:5173/onboarding', windowsPolicy)).toBe(true)

    expect(isTrustedIpcSenderUrl('https://localhost:5173/', windowsPolicy)).toBe(false)
    expect(isTrustedIpcSenderUrl('http://localhost:5174/', windowsPolicy)).toBe(false)
    expect(isTrustedIpcSenderUrl('http://localhost.example:5173/', windowsPolicy)).toBe(false)
    expect(isTrustedIpcSenderUrl('http://user@localhost:5173/', windowsPolicy)).toBe(false)
  })

  it('accepts packaged files only within the renderer root', () => {
    expect(isTrustedIpcSenderUrl(
      'file:///C:/Program%20Files/XingMang%20API/resources/app/dist/index.html',
      windowsPolicy,
    )).toBe(true)
    expect(isAllowedAppNavigationUrl(
      'file:///c:/program%20files/xingmang%20api/resources/app/dist/assets/index.js',
      windowsPolicy,
    )).toBe(true)

    expect(isTrustedIpcSenderUrl(
      'file:///C:/Program%20Files/XingMang%20API/resources/app/dist-copy/index.html',
      windowsPolicy,
    )).toBe(false)
    expect(isTrustedIpcSenderUrl(
      'file:///C:/Program%20Files/XingMang%20API/resources/app/secret.txt',
      windowsPolicy,
    )).toBe(false)
    expect(isTrustedIpcSenderUrl(
      'file:///C:/Program%20Files/XingMang%20API/resources/app/dist/%2e%2e/secret.txt',
      windowsPolicy,
    )).toBe(false)
    expect(isTrustedIpcSenderUrl(
      'file:///C:/Program%20Files/XingMang%20API/resources/app/dist/assets%2fsecret.txt',
      windowsPolicy,
    )).toBe(false)
    expect(isTrustedIpcSenderUrl(
      'file://server/share/XingMang/index.html',
      windowsPolicy,
    )).toBe(false)
  })

  it('maps only the packaged application protocol into the renderer root', () => {
    expect(isTrustedIpcSenderUrl('xingmang://app/index.html?theme=dark', windowsPolicy)).toBe(true)
    expect(resolvePackagedApplicationFile(
      'xingmang://app/assets/index.js',
      windowsPolicy,
    )).toBe('C:\\Program Files\\XingMang API\\resources\\app\\dist\\assets\\index.js')
    expect(resolvePackagedApplicationFile('xingmang://app/', windowsPolicy)).toBe(
      'C:\\Program Files\\XingMang API\\resources\\app\\dist\\index.html',
    )

    expect(isTrustedIpcSenderUrl('xingmang://other/index.html', windowsPolicy)).toBe(false)
    expect(isTrustedIpcSenderUrl('xingmang://user@app/index.html', windowsPolicy)).toBe(false)
    expect(isTrustedIpcSenderUrl('xingmang://app/assets%2fsecret.js', windowsPolicy)).toBe(false)
    expect(isTrustedIpcSenderUrl('xingmang://app/%5c%5cserver/share', windowsPolicy)).toBe(false)
  })

  it('rejects malformed URLs and non-application schemes', () => {
    expect(isAllowedAppNavigationUrl('', windowsPolicy)).toBe(false)
    expect(isAllowedAppNavigationUrl('not a URL', windowsPolicy)).toBe(false)
    expect(isAllowedAppNavigationUrl('javascript:alert(1)', windowsPolicy)).toBe(false)
    expect(isAllowedAppNavigationUrl('data:text/html,hello', windowsPolicy)).toBe(false)
    expect(isAllowedAppNavigationUrl('https://xm.solov.cc/', windowsPolicy)).toBe(false)
  })

  it('does not enable development origins from invalid policy URLs', () => {
    expect(isTrustedIpcSenderUrl('http://localhost:5173/', {
      rendererRoot: windowsPolicy.rendererRoot,
      devServerUrl: 'javascript:alert(1)',
    })).toBe(false)
    expect(isTrustedIpcSenderUrl('http://localhost:5173/', {
      rendererRoot: windowsPolicy.rendererRoot,
      devServerUrl: 'http://user@localhost:5173/',
    })).toBe(false)
  })

  it('does not trust a development origin when packaged policy omits it', () => {
    expect(isTrustedIpcSenderUrl('https://attacker.example/', {
      rendererRoot: windowsPolicy.rendererRoot,
      devServerUrl: undefined,
      packagedBaseUrl: windowsPolicy.packagedBaseUrl,
    })).toBe(false)
    expect(isTrustedIpcSenderUrl('xingmang://app/index.html', {
      rendererRoot: windowsPolicy.rendererRoot,
      devServerUrl: undefined,
      packagedBaseUrl: windowsPolicy.packagedBaseUrl,
    })).toBe(true)
  })
})

// The macOS renderer root is a POSIX path inside the .app bundle. Nothing
// covered that shape before, so a regression that only bites the mac build
// would have reached a release green.
describe('application URL security on a POSIX renderer root', () => {
  const macPolicy: ApplicationUrlPolicy = {
    rendererRoot: '/Applications/星芒AI管理工具.app/Contents/Resources/app/dist',
    devServerUrl: 'http://localhost:5173',
    packagedBaseUrl: 'xingmang://app/',
  }
  const bundle = '/Applications/%E6%98%9F%E8%8A%92AI%E7%AE%A1%E7%90%86%E5%B7%A5%E5%85%B7.app'
  const distUrl = `file://${bundle}/Contents/Resources/app/dist`

  it('maps only the packaged application protocol into the renderer root', () => {
    expect(isTrustedIpcSenderUrl('xingmang://app/index.html?theme=dark', macPolicy)).toBe(true)
    expect(resolvePackagedApplicationFile('xingmang://app/assets/index.js', macPolicy)).toBe(
      '/Applications/星芒AI管理工具.app/Contents/Resources/app/dist/assets/index.js',
    )
    expect(resolvePackagedApplicationFile('xingmang://app/', macPolicy)).toBe(
      '/Applications/星芒AI管理工具.app/Contents/Resources/app/dist/index.html',
    )

    expect(isTrustedIpcSenderUrl('xingmang://other/index.html', macPolicy)).toBe(false)
    expect(isTrustedIpcSenderUrl('xingmang://user@app/index.html', macPolicy)).toBe(false)
    expect(isTrustedIpcSenderUrl('xingmang://app/assets%2fsecret.js', macPolicy)).toBe(false)
    expect(isTrustedIpcSenderUrl('xingmang://app/%5c%5cserver/share', macPolicy)).toBe(false)
  })

  it('keeps every traversal spelling inside the renderer root', () => {
    // ../ and %2e%2e are both collapsed by the URL parser before the resolver
    // sees them, so these stay inside the root instead of being rejected.
    for (const traversal of [
      'xingmang://app/../secret.txt',
      'xingmang://app/%2e%2e/secret.txt',
      'xingmang://app/assets/%2e%2e/%2e%2e/secret.txt',
    ]) {
      expect(resolvePackagedApplicationFile(traversal, macPolicy)).toBe(
        '/Applications/星芒AI管理工具.app/Contents/Resources/app/dist/secret.txt',
      )
    }

    // An encoded separator is never decoded into a real one, so it cannot
    // rebuild the traversal the parser just collapsed.
    for (const encoded of [
      'xingmang://app/..%2fsecret.txt',
      'xingmang://app/%2e%2e%2fsecret.txt',
      'xingmang://app/assets%5c..%5c..%5csecret.txt',
    ]) {
      expect(resolvePackagedApplicationFile(encoded, macPolicy)).toBe(null)
      expect(isTrustedIpcSenderUrl(encoded, macPolicy)).toBe(false)
    }
  })

  // fileURLToPath demands a drive letter on Windows and throws for a POSIX
  // file URL, so only the hosts that can parse one run this.
  it.runIf(process.platform !== 'win32')('accepts packaged files only within the renderer root', () => {
    expect(isTrustedIpcSenderUrl(`${distUrl}/index.html`, macPolicy)).toBe(true)
    expect(isAllowedAppNavigationUrl(`${distUrl}/assets/index.js`, macPolicy)).toBe(true)

    expect(isTrustedIpcSenderUrl(`file://${bundle}/Contents/Resources/app/dist-copy/index.html`, macPolicy))
      .toBe(false)
    expect(isTrustedIpcSenderUrl(`file://${bundle}/Contents/Resources/app/secret.txt`, macPolicy))
      .toBe(false)
    expect(isTrustedIpcSenderUrl(`${distUrl}/%2e%2e/secret.txt`, macPolicy)).toBe(false)
    expect(isTrustedIpcSenderUrl(`${distUrl}/assets%2fsecret.txt`, macPolicy)).toBe(false)
    expect(isTrustedIpcSenderUrl('file://server/share/XingMang/index.html', macPolicy)).toBe(false)
  })

  it.runIf(process.platform !== 'win32')('does not treat a case variant of the root as inside it', () => {
    // APFS is case-insensitive by default but case-preserving, and the
    // containment check is pure string math, so the variant must not pass.
    expect(isTrustedIpcSenderUrl(
      `file://${bundle}/contents/resources/app/dist/index.html`,
      macPolicy,
    )).toBe(false)
  })
})

describe('external URL allowlist', () => {
  const allowlist = [
    'https://xm.solov.cc',
    'https://xm.solov.cc/keys',
    'https://nodejs.org/',
    supportServiceUrl,
    'ms-windows-store://pdp/?ProductId=9PLM9XGG6VKS',
  ]

  it('matches normalized HTTPS URLs and the exact local Microsoft Store URI', () => {
    expect(isAllowedExternalUrl('https://xm.solov.cc/', allowlist)).toBe(true)
    expect(isAllowedExternalUrl('https://xm.solov.cc/keys', allowlist)).toBe(true)
    expect(isAllowedExternalUrl('https://nodejs.org/', allowlist)).toBe(true)
    expect(isAllowedExternalUrl(supportServiceUrl, allowlist)).toBe(true)
    expect(isAllowedExternalUrl('ms-windows-store://pdp/?ProductId=9PLM9XGG6VKS', allowlist)).toBe(true)
  })

  it('rejects lookalike hosts, extra URL data, credentials, and other schemes', () => {
    expect(isAllowedExternalUrl('https://xm.solov.cc.evil.example/keys', allowlist)).toBe(false)
    expect(isAllowedExternalUrl('https://xm.solov.cc/keys?redirect=1', allowlist)).toBe(false)
    expect(isAllowedExternalUrl('https://xm.solov.cc/keys#token', allowlist)).toBe(false)
    expect(isAllowedExternalUrl('https://user@xm.solov.cc/keys', allowlist)).toBe(false)
    expect(isAllowedExternalUrl('http://xm.solov.cc/keys', allowlist)).toBe(false)
    expect(isAllowedExternalUrl(supportServiceUrl + '?redirect=1', allowlist)).toBe(false)
    expect(isAllowedExternalUrl(supportServiceUrl + '/extra', allowlist)).toBe(false)
    // Derived from the constant so a support-account change cannot quietly
    // turn these into assertions about a URL nobody uses any more.
    expect(isAllowedExternalUrl(supportServiceUrl.replace('work.weixin.qq.com', 'work.weixin.qq.com.evil.example'), allowlist)).toBe(false)
    expect(isAllowedExternalUrl(supportServiceUrl.replace('https://', 'http://'), allowlist)).toBe(false)
    expect(isAllowedExternalUrl('ms-windows-store://pdp/?ProductId=OTHER', allowlist)).toBe(false)
    expect(isAllowedExternalUrl('ms-windows-store://search/?query=Codex', allowlist)).toBe(false)
    expect(isAllowedExternalUrl('javascript:alert(1)', allowlist)).toBe(false)
    expect(isAllowedExternalUrl('not a URL', allowlist)).toBe(false)
  })

  it('resolves an allowed link to the allowlist entry itself, never to the caller text', () => {
    // The check compares parsed hrefs, so spellings that parse to an allowed
    // page pass it. What reaches the OS browser must be the entry that was
    // matched, not the raw string the check never looked at as text.
    for (const spelling of [
      ' https://xm.solov.cc/keys',
      'https://xm.solov.cc/ke\tys',
      'https:\\\\XM.solov.%63c\\x\\..\\keys',
      'https://xm.solov.cc/keys',
    ]) {
      expect(resolveAllowedExternalUrl(spelling, allowlist)).toBe('https://xm.solov.cc/keys')
    }
    expect(resolveAllowedExternalUrl('https://xm.solov.cc/', allowlist)).toBe('https://xm.solov.cc')
    expect(resolveAllowedExternalUrl('https://xm.solov.cc/keys?redirect=1', allowlist)).toBeNull()
    expect(resolveAllowedExternalUrl('not a URL', allowlist)).toBeNull()
  })
})

// Random inputs (fast-check): text glued around an allowlisted link, lookalike
// hosts and userinfo. A failing run prints its seed and the smallest link that
// got through; that is a hole in the allowlist check, not a flaky test.
describe('external URL allowlist with random inputs', () => {
  const allowlist = [
    ...relaySiteExternalUrls(relaySites),
    'https://nodejs.org/',
    supportServiceUrl,
    'ms-windows-store://pdp/?ProductId=9PLM9XGG6VKS',
  ]
  const allowedHrefs = allowlist.map((entry) => new URL(entry).href)
  const httpsEntries = allowlist.filter((entry) => entry.startsWith('https://'))
  // The characters URL parsing turns on, percent escapes, and two characters
  // IDNA folds into a dot.
  const urlNoise = fc.string({
    unit: fc.constantFrom(...'abcxyz019-_.~/\\?#@:%&=+;,!$\'()*[] \t\n'.split(''), '\u3002', '\uff0e', '\u00e9', '%2e', '%40', '%2f'),
    maxLength: 12,
  })

  function landsOnAllowedPage(candidate: string): boolean {
    let target: URL
    try {
      target = new URL(candidate)
    } catch {
      return false
    }
    return target.username === '' && target.password === '' && allowedHrefs.includes(target.href)
  }

  it('lets text around an allowlisted link through only when it still lands on that exact page', () => {
    fc.assert(fc.property(urlNoise, fc.constantFrom(...allowlist), urlNoise, (before, entry, after) => {
      const candidate = `${before}${entry}${after}`
      if (isAllowedExternalUrl(candidate, allowlist)) expect(landsOnAllowedPage(candidate)).toBe(true)
    }), { numRuns: 500 })
  })

  // URL parsing drops leading and trailing spaces and control characters and
  // every tab or line break, so these spellings pass the check while differing
  // from the entry as text. The browser must still be handed the entry.
  it('resolves a link spelled differently from an allowlist entry to that entry itself', () => {
    const blank = fc.string({ unit: fc.constantFrom(' ', '\t', '\n', '\r', '\u0000', '\u001f'), maxLength: 4 })
    fc.assert(fc.property(blank, fc.constantFrom(...allowlist), fc.array(fc.nat(), { maxLength: 4 }), blank, (before, entry, cuts, after) => {
      let spelled = entry
      for (const cut of cuts) {
        const at = cut % (spelled.length + 1)
        spelled = `${spelled.slice(0, at)}${cut % 2 === 0 ? '\t' : '\n'}${spelled.slice(at)}`
      }
      const resolved = resolveAllowedExternalUrl(`${before}${spelled}${after}`, allowlist)
      expect(resolved !== null && allowlist.includes(resolved)).toBe(true)
      expect(new URL(String(resolved)).href).toBe(new URL(entry).href)
    }), { numRuns: 300 })
  })

  // A bare `:` is left out of the joints: `:443` is the default port and lands
  // on the same page, which the first property already covers.
  it('refuses a host with anything added before or after it', () => {
    const label = fc.string({ unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'.split('')), minLength: 1, maxLength: 8 })
    fc.assert(fc.property(fc.constantFrom(...httpsEntries), label, fc.constantFrom('', '.', '-', '@', ':443@', '%2e', '\u3002'), fc.boolean(), (entry, extra, joint, prepend) => {
      const url = new URL(entry)
      const host = prepend ? `${extra}${joint}${url.host}` : `${url.host}${joint}${extra}`
      expect(isAllowedExternalUrl(`https://${host}${url.pathname}${url.search}`, allowlist)).toBe(false)
    }), { numRuns: 300 })
  })

  it('refuses an allowlisted page that carries a user name or password', () => {
    const part = fc.string({ unit: fc.constantFrom(...'abcxyz019-_.~%'.split('')), maxLength: 8 })
    fc.assert(fc.property(fc.constantFrom(...httpsEntries), part, part, (entry, user, password) => {
      fc.pre(user !== '' || password !== '')
      const url = new URL(entry)
      expect(isAllowedExternalUrl(`https://${user}${password ? `:${password}` : ''}@${url.host}${url.pathname}${url.search}`, allowlist)).toBe(false)
    }), { numRuns: 300 })
  })

  it('accepts an allowlisted page whatever letter case its scheme and host are written in', () => {
    fc.assert(fc.property(fc.constantFrom(...httpsEntries), fc.array(fc.boolean(), { minLength: 64, maxLength: 64 }), (entry, flips) => {
      const url = new URL(entry)
      const origin = `https://${url.host}`.split('').map((character, index) => (flips[index % flips.length] ? character.toUpperCase() : character)).join('')
      expect(isAllowedExternalUrl(`${origin}${url.pathname}${url.search}`, allowlist)).toBe(true)
    }), { numRuns: 200 })
  })
})

describe('packaged debug switch security', () => {
  it('detects Electron and Chromium debugging switches', () => {
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '--inspect'])).toBe(true)
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '--inspect-brk=127.0.0.1:9229'])).toBe(true)
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '--remote-debugging-port=9222'])).toBe(true)
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '--REMOTE-DEBUGGING-PIPE'])).toBe(true)
  })

  it('allows normal application and Chromium switches', () => {
    expect(hasDisallowedPackagedDebugSwitch([
      'app.exe',
      '--user-data-dir=C:\\Users\\tester\\AppData\\Local\\XingMang',
      '--disable-gpu',
    ])).toBe(false)
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '--inspection-mode'])).toBe(false)
  })

  it('detects blocked switches written with a single dash on every platform', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(hasDisallowedPackagedDebugSwitch(['app', '-remote-debugging-port=9222'], platform)).toBe(true)
      expect(hasDisallowedPackagedDebugSwitch(['app', '-Remote-Debugging-Pipe'], platform)).toBe(true)
      expect(hasDisallowedPackagedDebugSwitch(['app', '-inspect'], platform)).toBe(true)
    }
  })

  it('detects blocked switches written with a slash on Windows', () => {
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '/remote-debugging-port=9222'], 'win32')).toBe(true)
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '/REMOTE-DEBUGGING-PIPE'], 'win32')).toBe(true)
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '/gpu-launcher=cmd.exe /c calc'], 'win32')).toBe(true)
  })

  it('treats a leading slash as a path outside Windows', () => {
    expect(hasDisallowedPackagedDebugSwitch(['app', '/remote-debugging-port'], 'darwin')).toBe(false)
    expect(hasDisallowedPackagedDebugSwitch(['app', '/remote-debugging-port'], 'linux')).toBe(false)
    expect(hasDisallowedPackagedDebugSwitch([
      '/Applications/星芒AI管理工具.app/Contents/MacOS/星芒AI管理工具',
    ], 'darwin')).toBe(false)
  })

  it('detects blocked switches surrounded by whitespace Chromium trims', () => {
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', ' --remote-debugging-port=9222'], 'win32')).toBe(true)
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '\t/gpu-launcher=calc.exe '], 'win32')).toBe(true)
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '\u3000-remote-debugging-pipe'], 'win32')).toBe(true)
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '\u0085--inspect'], 'win32')).toBe(true)
    expect(hasDisallowedPackagedDebugSwitch(['app', '\n--renderer-cmd-prefix=sh -c id'], 'linux')).toBe(true)
  })

  it('detects switches that make Chromium launch a command', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(hasDisallowedPackagedDebugSwitch(['app', '--gpu-launcher=cmd.exe /c calc'], platform)).toBe(true)
      expect(hasDisallowedPackagedDebugSwitch(['app', '--renderer-cmd-prefix=calc.exe'], platform)).toBe(true)
      expect(hasDisallowedPackagedDebugSwitch(['app', '--utility-cmd-prefix=calc.exe'], platform)).toBe(true)
      expect(hasDisallowedPackagedDebugSwitch(['app', '--browser-subprocess-path=C:\\evil.exe'], platform)).toBe(true)
      expect(hasDisallowedPackagedDebugSwitch(['app', '--zygote-cmd-prefix=sh -c id'], platform)).toBe(true)
    }
  })

  it('detects the remaining Node inspector spellings', () => {
    expect(hasDisallowedPackagedDebugSwitch(['app', '--inspect-wait'], 'linux')).toBe(true)
    expect(hasDisallowedPackagedDebugSwitch(['app', '--inspect-brk-node=9229'], 'win32')).toBe(true)
  })

  it('still checks arguments after a bare double dash', () => {
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '--', '/remote-debugging-port=9222'], 'win32')).toBe(true)
  })

  it('allows the arguments the app itself launches with', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(hasDisallowedPackagedDebugSwitch([
        'app',
        loginLaunchArgument,
        accelerationWorkerArgument,
        '--user-data-dir=/tmp/xingmang-acceleration-profile-abc',
        uninstallCleanupArgument,
        uninstallClearLoginArgument,
        // electron-builder's StartApp after an update, and Electron's relaunch.
        '--updated',
        'xingmang://open',
        'xingmang://account/login?next=/wallet',
        '--',
        '-',
        '/',
      ], platform)).toBe(false)
    }
    // Windows starts a COM activator with -Embedding or /Embedding; older macOS
    // Finder adds a process serial number.
    expect(hasDisallowedPackagedDebugSwitch(['app.exe', '-Embedding', '/Embedding', '-ToastActivated'], 'win32')).toBe(false)
    expect(hasDisallowedPackagedDebugSwitch(['app', '-psn_0_12345'], 'darwin')).toBe(false)
    expect(hasDisallowedPackagedDebugSwitch([
      'C:\\Program Files\\星芒AI管理工具\\星芒AI管理工具.exe',
      '/c',
      'C:\\Users\\tester\\Documents\\remote-debugging-port',
    ], 'win32')).toBe(false)
  })
})

describe('packaged Windows launch allowlist', () => {
  const executable = 'C:\\Program Files\\星芒AI管理工具\\星芒AI管理工具.exe'

  it('starts with every argument something we know of launches the app with', () => {
    for (const args of [
      [],
      [loginLaunchArgument],
      ['--updated'],
      [uninstallCleanupArgument],
      [uninstallCleanupArgument, uninstallClearLoginArgument],
      [accelerationWorkerArgument, '--user-data-dir=C:\\Users\\tester\\AppData\\Local\\Temp\\xingmang-acceleration-abc'],
      ['--user-data-dir=C:\\Users\\tester\\AppData\\Local\\Temp\\xingmang-packaged-smoke-abc\\user-data'],
      ['-Embedding'],
      ['/Embedding'],
      ['-ToastActivated'],
      ['xingmang://open'],
      ['xingmang://account/login?next=/wallet'],
      ['C:\\Users\\tester\\Documents\\remote-debugging-port'],
    ]) {
      expect(resolvePackagedLaunchArguments([executable, ...args], 'win32'), args.join(' ')).toEqual({ action: 'start' })
    }
  })

  it('starts with the arguments an unexpected-exit relaunch passes', () => {
    for (const visible of [true, false]) {
      const args = buildUnexpectedExitRelaunchArgs([loginLaunchArgument], visible)
      expect(resolvePackagedLaunchArguments([executable, ...args], 'win32')).toEqual({ action: 'start' })
    }
  })

  it('reads allowed names the way Chromium does', () => {
    expect(resolvePackagedLaunchArguments([executable, '/LAUNCHED-AT-LOGIN', ' -updated'], 'win32')).toEqual({ action: 'start' })
  })

  it('relaunches without the switches it does not know, keeping the rest in order', () => {
    expect(resolvePackagedLaunchArguments([
      executable,
      '--disable-gpu',
      'xingmang://open',
      '/c',
      loginLaunchArgument,
      '--Enable-Logging',
      '--log-file=C:\\Windows\\x.log',
    ], 'win32')).toEqual({
      action: 'relaunch',
      args: ['xingmang://open', loginLaunchArgument],
      dropped: ['disable-gpu', 'c', 'enable-logging', 'log-file'],
    })
  })

  it('drops a bare switch terminator and every switch after it', () => {
    expect(resolvePackagedLaunchArguments([executable, '--', '--lang=en', 'xingmang://open'], 'win32')).toEqual({
      action: 'relaunch',
      args: ['xingmang://open'],
      dropped: ['', 'lang'],
    })
  })

  it('never relaunches into another relaunch', () => {
    const first = resolvePackagedLaunchArguments([executable, '--proxy-server=127.0.0.1:8080', 'xingmang://open', '-Embedding'], 'win32')
    expect(first.action).toBe('relaunch')
    if (first.action !== 'relaunch') return
    expect(resolvePackagedLaunchArguments([executable, ...first.args], 'win32')).toEqual({ action: 'start' })
  })

  it('exits on a blocked switch rather than relaunching around it', () => {
    expect(resolvePackagedLaunchArguments([executable, '--disable-gpu', '/gpu-launcher=calc.exe'], 'win32')).toEqual({ action: 'exit' })
  })

  it('exits a helper launch that carries anything else', () => {
    expect(resolvePackagedLaunchArguments([executable, uninstallCleanupArgument, '--lang=en'], 'win32')).toEqual({ action: 'exit' })
    expect(resolvePackagedLaunchArguments([executable, accelerationWorkerArgument, '--user-data-dir=C:\\p', '--lang=en'], 'win32')).toEqual({ action: 'exit' })
  })

  it('keeps macOS and Linux on the blocklist alone', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(resolvePackagedLaunchArguments(['app', '--disable-gpu', '-psn_0_12345'], platform)).toEqual({ action: 'start' })
      expect(resolvePackagedLaunchArguments(['app', '--gpu-launcher=sh'], platform)).toEqual({ action: 'exit' })
    }
  })
})

describe('packaged launch arguments from the Windows installer', () => {
  const repository = path.join(__dirname, '..')
  const windowsExecutable = 'C:\\Program Files\\星芒AI管理工具\\星芒AI管理工具.exe'

  it('lets every command line the uninstall hooks start this app with through', () => {
    const installer = fs.readFileSync(path.join(repository, 'build', 'installer.nsh'), 'utf8')
    const defines = new Map([...installer.matchAll(/^!define (\w+) "([^"]*)"$/gm)].map((match) => [match[1], match[2]]))
    // taskkill only names the app as the image to close; it never starts it.
    const launches = installer.split('\n')
      .filter((line) => /\bExec\w*\b/.test(line) && line.includes('${APP_EXECUTABLE_FILENAME}'))
      .filter((line) => !/\bExec\w*\s+`"\$SYSDIR\\taskkill\.exe" /.test(line))
    expect(launches.length).toBeGreaterThan(0)
    for (const line of launches) {
      const tail = line.match(/\$\{APP_EXECUTABLE_FILENAME\}"([^']*)'/)
      expect(tail, line).not.toBeNull()
      const args = (tail?.[1] ?? '').trim().split(/\s+/).filter(Boolean)
        .map((token) => token.replace(/^\$\{(\w+)\}$/, (_whole, name: string) => defines.get(name) ?? token))
      expect(args.length, line).toBeGreaterThan(0)
      for (const argument of args) expect(argument, line).not.toContain('${')
      expect(resolvePackagedLaunchArguments([windowsExecutable, ...args], 'win32'), line).toEqual({ action: 'start' })
    }
  })

  // The finish page's "run" box (assistedInstaller.nsh, oneClick is off) and the
  // silent update relaunch (common.nsh) each pick the arguments they hand to
  // ExecShellAsUser.
  it.each([
    ['assistedInstaller.nsh', /StrCpy \$1 "([^"]*)"/g],
    ['common.nsh', /StrCpy \$startAppArgs "([^"]*)"/g],
  ] as const)('lets the arguments electron-builder %s starts the app with through', (template, assignment) => {
    const source = fs.readFileSync(path.join(repository, 'node_modules', 'app-builder-lib', 'templates', 'nsis', template), 'utf8')
    expect(source).toContain('${StdUtils.ExecShellAsUser} $0 "$launchLink" "open"')
    const values = [...source.matchAll(assignment)].map((match) => match[1])
    expect(values).toContain('--updated')
    for (const value of values) {
      const args = value.split(/\s+/).filter(Boolean)
      expect(resolvePackagedLaunchArguments([windowsExecutable, ...args], 'win32'), value).toEqual({ action: 'start' })
    }
  })
})
