const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createPassword, lockDiskImage, main, openSealedPassword, readRecipientKey, sealPassword } = require('./lock-test-package.cjs')

function createKeys(modulusLength = 3072) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength })
  return { privateKey, line: Buffer.from(publicKey.export({ type: 'spki', format: 'pem' })).toString('base64') }
}

function createFolder(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-lock-package-'))
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  return folder
}

test('only the holder of the private key can read the password in the log', () => {
  const { line, privateKey } = createKeys()
  const password = createPassword()
  assert.match(password, /^[0-9a-f]{24}$/)
  assert.notEqual(createPassword(), password)
  const sealed = sealPassword(readRecipientKey(line), password)
  assert.equal(sealed.includes(password), false)
  assert.equal(openSealedPassword(privateKey, sealed), password)
  assert.throws(() => openSealedPassword(createKeys().privateKey, sealed))
})

test('refuses to hand anything over without a proper recipient key', () => {
  for (const value of [undefined, '', '   ', '-----BEGIN PUBLIC KEY-----', Buffer.from('not a key').toString('base64'), createKeys(2048).line]) {
    assert.throws(() => readRecipientKey(value))
  }
  const { publicKey } = crypto.generateKeyPairSync('ed25519')
  assert.throws(() => readRecipientKey(Buffer.from(publicKey.export({ type: 'spki', format: 'pem' })).toString('base64')), /RSA/)
})

test('gives the password to hdiutil on standard input and leaves no unlocked copy behind', (t) => {
  const folder = createFolder(t)
  const source = path.join(folder, 'app.dmg')
  fs.writeFileSync(source, 'package')
  const calls = []
  lockDiskImage(source, path.join(folder, 'app-locked.dmg'), 'secret', (file, args, options) => {
    calls.push({ file, args, input: options.input })
    assert.deepEqual(fs.readdirSync(args[args.indexOf('-srcfolder') + 1]), ['app.dmg'])
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].file, '/usr/bin/hdiutil')
  assert.equal(calls[0].input, 'secret')
  assert.equal(calls[0].args.includes('secret'), false)
  assert.ok(calls[0].args.includes('AES-256'))
  assert.deepEqual(fs.readdirSync(folder), ['app.dmg'])
})

test('writes nothing when the build left no image or no key was given', (t) => {
  const folder = createFolder(t)
  const lines = []
  assert.throws(() => main([folder, path.join(folder, 'out')], { HANDOVER_KEY: createKeys().line }, (line) => lines.push(line)), /没有 dmg/)
  fs.writeFileSync(path.join(folder, 'app.dmg'), 'package')
  assert.throws(() => main([folder, path.join(folder, 'out')], {}, (line) => lines.push(line)), /公钥/)
  assert.deepEqual(lines, [])
  assert.equal(fs.existsSync(path.join(folder, 'out')), false)
})

test('locks every image so that it only opens with the sealed password', { skip: process.platform !== 'darwin' }, (t) => {
  const folder = createFolder(t)
  const built = path.join(folder, 'built')
  const output = path.join(folder, 'out')
  fs.mkdirSync(built)
  const names = ['Apple-Silicon-arm64.dmg', 'Intel-x64.dmg']
  for (const name of names) fs.writeFileSync(path.join(built, name), `contents of ${name}`)
  const { line, privateKey } = createKeys()
  let log = ''
  main([built, output], { HANDOVER_KEY: line }, (text) => { log += text })
  const password = openSealedPassword(privateKey, /封好的密码：(\S+)/.exec(log)[1])
  assert.deepEqual(fs.readdirSync(output).sort(), names.map((name) => name.replace('.dmg', '-locked.dmg')))
  for (const name of names) {
    const locked = path.join(output, name.replace('.dmg', '-locked.dmg'))
    assert.throws(() => execFileSync('/usr/bin/hdiutil', ['imageinfo', '-stdinpass', locked], { input: 'wrong', stdio: ['pipe', 'ignore', 'ignore'] }))
    const mount = path.join(folder, `mount-${name}`)
    fs.mkdirSync(mount)
    execFileSync('/usr/bin/hdiutil', ['attach', '-stdinpass', '-nobrowse', '-readonly', '-mountpoint', mount, locked], { input: password, stdio: ['pipe', 'ignore', 'inherit'] })
    try {
      assert.equal(fs.readFileSync(path.join(mount, name), 'utf8'), `contents of ${name}`)
    } finally {
      execFileSync('/usr/bin/hdiutil', ['detach', '-force', mount], { stdio: 'ignore' })
    }
  }
})
