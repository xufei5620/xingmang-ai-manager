import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { inspectMacUpdateChannel, verifyMacUpdateSignature } from './macos-update-channel'

// Exercise the system verifier without a signing identity. An ad-hoc bundle can
// prove integrity against its identifier, but must never select a release feed.
it.runIf(process.platform === 'darwin')('accepts Finder decoration but rejects a one-byte change in a signed Mac app', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-update-signature-'))
  const bundle = path.join(root, 'Finder Test.app')
  const executable = path.join(bundle, 'Contents/MacOS/Test')
  const requirement = 'identifier "com.xingmang.ai.manager"'
  const options = { timeout: 10_000, stdio: 'pipe' as const }
  try {
    fs.mkdirSync(path.dirname(executable), { recursive: true })
    const resource = path.join(bundle, 'Contents/Resources/app.asar')
    fs.mkdirSync(path.dirname(resource))
    fs.writeFileSync(resource, 'signed')
    fs.copyFileSync('/usr/bin/true', executable)
    fs.chmodSync(executable, 0o755)
    fs.writeFileSync(path.join(bundle, 'Contents/Info.plist'), [
      '<plist version="1.0"><dict>',
      '<key>CFBundleIdentifier</key><string>com.xingmang.ai.manager</string>',
      '<key>CFBundleExecutable</key><string>Test</string>',
      '<key>CFBundlePackageType</key><string>APPL</string>',
      '</dict></plist>',
    ].join(''))
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', bundle], options)
    await verifyMacUpdateSignature(bundle, requirement)
    const outside = path.join(root, 'outside')
    fs.writeFileSync(outside, 'outside the app')
    for (const flag of ['0004', '0404']) {
      if (flag === '0404') {
        const icon = path.join(bundle, 'Icon\r')
        fs.writeFileSync(icon, '')
        execFileSync('/usr/bin/xattr', ['-wx', 'com.apple.ResourceFork', '00010203', icon], options)
      }
      execFileSync('/usr/bin/xattr', ['-wx', 'com.apple.FinderInfo', '00'.repeat(8) + flag + '00'.repeat(22), bundle], options)
      await verifyMacUpdateSignature(bundle, requirement)
      const extra = path.join(bundle, 'extra')
      fs.writeFileSync(extra, 'extra')
      await expect(verifyMacUpdateSignature(bundle, requirement)).rejects.toThrow()
      fs.unlinkSync(extra)
      await verifyMacUpdateSignature(bundle, requirement)
      const link = path.join(bundle, 'Contents/Resources/outside')
      fs.symlinkSync(outside, link)
      await expect(verifyMacUpdateSignature(bundle, requirement)).rejects.toThrow()
      fs.unlinkSync(link)
      await verifyMacUpdateSignature(bundle, requirement)
    }
    await expect(verifyMacUpdateSignature(bundle, 'identifier "com.example.other"')).rejects.toThrow()
    expect(await inspectMacUpdateChannel(executable)).toBeNull()
    fs.writeFileSync(resource, 'signeD')
    await expect(verifyMacUpdateSignature(bundle, requirement)).rejects.toThrow()
    fs.writeFileSync(resource, 'signed')
    await verifyMacUpdateSignature(bundle, requirement)
    const bytes = fs.readFileSync(executable)
    bytes[0] ^= 1
    fs.writeFileSync(executable, bytes)
    await expect(verifyMacUpdateSignature(bundle, requirement)).rejects.toThrow()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
