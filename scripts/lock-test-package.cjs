// 1.0 的 Mac 测试包给 Alex 自己装时用：装进一个 AES-256 加密的磁盘映像再离开打包的机器。
//
// 仓库是公开的，运行记录里的文件登录过 GitHub 的人都能下。所以放上去的只有这一份加了密的，
// 没有密码打不开。密码每次现场随机生成，只用收件人这一次给的公钥封好打进日志：
// 日志谁都看得到，只有拿着对应私钥的人解得开。没给公钥就什么都不做。
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const minimumKeyBits = 3072
const oaepHash = 'sha256'

/** 公钥整份转成一行 base64 从手动运行的输入框里给，换行在那里会丢。 */
function readRecipientKey(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new Error('收件人的公钥要整份转成一行 base64')
  const key = crypto.createPublicKey(Buffer.from(text, 'base64'))
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < minimumKeyBits) {
    throw new Error(`收件人的公钥要用 ${minimumKeyBits} 位以上的 RSA`)
  }
  return key
}

function createPassword() {
  // 只有数字和小写字母，抄起来不会看错，也不会被命令行、输入框改掉。
  return crypto.randomBytes(12).toString('hex')
}

function sealPassword(key, password) {
  return crypto.publicEncrypt({ key, oaepHash, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(password, 'utf8')).toString('base64')
}

function openSealedPassword(privateKey, sealed) {
  return crypto.privateDecrypt({ key: privateKey, oaepHash, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(sealed, 'base64')).toString('utf8')
}

/** 密码从标准输入给，不进命令行参数：同一台机器上别的进程看得到参数。 */
function lockDiskImage(source, target, password, run = execFileSync) {
  const staging = fs.mkdtempSync(path.join(path.dirname(target), 'locked-'))
  try {
    fs.copyFileSync(source, path.join(staging, path.basename(source)))
    run('/usr/bin/hdiutil', ['create', '-encryption', 'AES-256', '-stdinpass', '-format', 'UDRO', '-fs', 'HFS+', '-volname', 'XingMang Test', '-srcfolder', staging, target], { input: password, stdio: ['pipe', 'ignore', 'inherit'] })
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

function main([directory, output], environment = process.env, write = (line) => process.stdout.write(line)) {
  if (!directory || !output) throw new Error('用法：node scripts/lock-test-package.cjs <打包产物目录> <放加密映像的目录>')
  const key = readRecipientKey(environment.HANDOVER_KEY)
  const images = fs.readdirSync(directory).filter((name) => name.endsWith('.dmg')).sort()
  if (images.length === 0) throw new Error(`${directory} 里没有 dmg`)
  const password = createPassword()
  // 万一哪一步把它打出来，日志里也显示成星号。
  write(`::add-mask::${password}\n`)
  fs.mkdirSync(output, { recursive: true })
  for (const name of images) lockDiskImage(path.join(directory, name), path.join(output, name.replace(/\.dmg$/, '-locked.dmg')), password)
  write(`封好的密码：${sealPassword(key, password)}\n`)
}

if (require.main === module) main(process.argv.slice(2))

module.exports = { createPassword, lockDiskImage, main, openSealedPassword, readRecipientKey, sealPassword }
