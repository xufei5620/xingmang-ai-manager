const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  assertControlFields,
  assertDesktopEntry,
  assertIconEntries,
  assertIconFile,
  assertMimePackage,
  assertPackagedMetadata,
  assertPayloadEntries,
  assertPostinst,
  assertUpdateConfig,
  debianVersion,
  elfArchitecture,
  parseArguments,
  parseContentsListing,
  parseControlFields,
  parseDependencies,
  pngDimensions,
  resolveDebPath,
} = require('./verify-linux-deb.cjs')
const { debFileName } = require('./linux-artifact-names.cjs')

const CONTROL = [
  'Package: xingmang-ai-manager',
  'Version: 0.2.14~beta.1',
  'License: Proprietary',
  'Vendor: 星芒文化',
  'Architecture: amd64',
  'Maintainer: 星芒文化',
  'Installed-Size: 412345',
  'Depends: libgtk-3-0t64 | libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0t64 | libatspi2.0-0, libuuid1, libsecret-1-0, libgbm1, libasound2t64 | libasound2, libxkbcommon0, libcups2t64 | libcups2, libudev1',
  'Recommends: fonts-noto-cjk | fonts-wqy-microhei | fonts-wqy-zenhei, gnome-keyring | kwalletmanager',
  'Section: devel',
  'Priority: optional',
  'Homepage: https://github.com/xufei5620/xingmang-ai-manager',
  'Description: 星芒AI管理工具',
  ' 一键安装和配置 AI 编程工具。',
  '',
].join('\n')

// What scripts/generate-app-icons.mjs puts in build/linux/icons.
const ICON_SIZES = [16, 32, 48, 64, 128, 256, 512]

function iconPath(size) {
  return `./usr/share/icons/hicolor/${size}x${size}/apps/xingmang-ai-manager.png`
}

// The first 24 bytes of a PNG: signature, then the IHDR chunk's length, type,
// width and height.
function pngHeader(width, height, { type = 'IHDR' } = {}) {
  const header = Buffer.alloc(33)
  header.writeUInt32BE(0x89504e47, 0)
  header.writeUInt32BE(0x0d0a1a0a, 4)
  header.writeUInt32BE(13, 8)
  header.write(type, 12, 4, 'ascii')
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  return header
}

function listing(lines) {
  return lines.map(([mode, owner, file]) => `${mode} ${owner}         0 2026-10-02 06:00 ${file}`).join('\n')
}

const PAYLOAD = [
  ['drwxr-xr-x', 'root/root', './'],
  ['drwxr-xr-x', 'root/root', './opt/'],
  ['drwxr-xr-x', 'root/root', './opt/xingmang-ai-manager/'],
  ['-rwxr-xr-x', 'root/root', './opt/xingmang-ai-manager/xingmang-ai-manager'],
  ['-rwxr-xr-x', 'root/root', './opt/xingmang-ai-manager/chrome-sandbox'],
  ['-rw-r--r--', 'root/root', './opt/xingmang-ai-manager/libffmpeg.so'],
  ['lrwxrwxrwx', 'root/root', './opt/xingmang-ai-manager/libvk.so -> libvulkan.so.1'],
  ['drwxr-xr-x', 'root/root', './opt/xingmang-ai-manager/resources/'],
  ['-rw-r--r--', 'root/root', './opt/xingmang-ai-manager/resources/app.asar'],
  ['-rw-r--r--', 'root/root', './opt/xingmang-ai-manager/resources/package-type'],
  ['drwxr-xr-x', 'root/root', './usr/'],
  ['drwxr-xr-x', 'root/root', './usr/share/'],
  ['drwxr-xr-x', 'root/root', './usr/share/applications/'],
  ['-rw-r--r--', 'root/root', './usr/share/applications/xingmang-ai-manager.desktop'],
  ['drwxr-xr-x', 'root/root', './usr/share/icons/'],
  ['drwxr-xr-x', 'root/root', './usr/share/icons/hicolor/'],
  ...ICON_SIZES.flatMap((size) => [
    ['drwxr-xr-x', 'root/root', `./usr/share/icons/hicolor/${size}x${size}/`],
    ['drwxr-xr-x', 'root/root', `./usr/share/icons/hicolor/${size}x${size}/apps/`],
    ['-rw-r--r--', 'root/root', iconPath(size)],
  ]),
  ['drwxr-xr-x', 'root/root', './usr/share/doc/'],
  ['drwxr-xr-x', 'root/root', './usr/share/doc/xingmang-ai-manager/'],
  ['-rw-r--r--', 'root/root', './usr/share/doc/xingmang-ai-manager/changelog.gz'],
  ['drwxr-xr-x', 'root/root', './usr/share/mime/'],
  ['drwxr-xr-x', 'root/root', './usr/share/mime/packages/'],
  ['-rw-r--r--', 'root/root', './usr/share/mime/packages/xingmang-ai-manager.xml'],
]

function payloadWith(replace) {
  return parseContentsListing(listing(PAYLOAD.map((line) => replace(line) ?? line)))
}

const POSTINST = [
  '#!/bin/bash',
  '',
  "if type update-alternatives 2>/dev/null >&1; then",
  "    update-alternatives --install '/usr/bin/xingmang-ai-manager' 'xingmang-ai-manager' '/opt/xingmang-ai-manager/xingmang-ai-manager' 100 || ln -sf '/opt/xingmang-ai-manager/xingmang-ai-manager' '/usr/bin/xingmang-ai-manager'",
  'fi',
  '',
  '# Upstream probed `unshare --user` here as root; we always install the helper.',
  "if ! { chown root:root '/opt/xingmang-ai-manager/chrome-sandbox' && chmod 4755 '/opt/xingmang-ai-manager/chrome-sandbox'; }; then",
  '    exit 1',
  'fi',
  '',
].join('\n')

const DESKTOP = [
  '[Desktop Entry]',
  'Name=星芒AI管理工具',
  'Exec=/opt/xingmang-ai-manager/xingmang-ai-manager %U',
  'Terminal=false',
  'Type=Application',
  'Icon=xingmang-ai-manager',
  'StartupWMClass=xingmang-ai-manager',
  'MimeType=application/x-xingcanvas;x-scheme-handler/xingmang;',
  'Categories=Development;',
  '',
  '[Desktop Action Extra]',
  'Exec=/opt/xingmang-ai-manager/xingmang-ai-manager --other',
  '',
].join('\n')

function elfHeader({ elfClass = 2, endian = 1, machine = 62 } = {}) {
  const header = Buffer.alloc(64)
  header.writeUInt32BE(0x7f454c46, 0)
  header[4] = elfClass
  header[5] = endian
  header.writeUInt16LE(machine, 18)
  return header
}

test('Debian versions sort prereleases below the release they precede', () => {
  // dpkg orders "~" below everything, so 0.2.14~beta.1 upgrades to 0.2.14;
  // with "-" it would read as Debian revision "beta.1" of upstream 0.2.14.
  assert.equal(debianVersion('0.2.14-beta.1'), '0.2.14~beta.1')
  assert.equal(debianVersion('0.2.13'), '0.2.13')
})

test('control fields parse continuation lines and dependency alternatives', () => {
  const fields = parseControlFields(CONTROL)
  assert.equal(fields.get('Package'), 'xingmang-ai-manager')
  assert.equal(fields.get('Description'), '星芒AI管理工具\n一键安装和配置 AI 编程工具。')
  assert.deepEqual(parseDependencies('a, b | c (>= 1.2), d (<< 2)'), [['a'], ['b', 'c'], ['d']])
  assert.throws(() => parseControlFields(' orphan continuation'), /续行前面没有字段/)
  assert.throws(() => parseControlFields('not a field'), /无法解析控制文件/)
})

test('control fields must match the package being verified', () => {
  const fields = parseControlFields(CONTROL)
  assert.doesNotThrow(() => assertControlFields(fields, { version: '0.2.14-beta.1', arch: 'x64' }))
  assert.throws(() => assertControlFields(fields, { version: '0.2.14-beta.1', arch: 'arm64' }), /Architecture/)
  assert.throws(() => assertControlFields(fields, { version: '0.2.15', arch: 'x64' }), /Version/)
  assert.throws(() => assertControlFields(fields, { version: '0.2.14-beta.1', arch: 'ia32' }), /不支持的 Linux 架构/)

  const renamed = new Map(fields)
  renamed.set('Package', '星芒AI管理工具')
  assert.throws(() => assertControlFields(renamed, { version: '0.2.14-beta.1', arch: 'x64' }), /Package/)

  const noHomepage = new Map(fields)
  noHomepage.delete('Homepage')
  assert.throws(() => assertControlFields(noHomepage, { version: '0.2.14-beta.1', arch: 'x64' }), /Homepage 不能为空/)
})

test('control fields refuse dependency lists that break the first launch', () => {
  const base = parseControlFields(CONTROL)
  function withDepends(depends) {
    const fields = new Map(base)
    fields.set('Depends', depends)
    return fields
  }
  const options = { version: '0.2.14-beta.1', arch: 'x64' }
  // Without libsecret the keyring login cannot even load.
  assert.throws(() => assertControlFields(withDepends(base.get('Depends').replace('libsecret-1-0, ', '')), options), /libsecret-1-0/)
  // Only the t64 name breaks Ubuntu 22.04 and Debian 12.
  assert.throws(() => assertControlFields(withDepends(base.get('Depends').replace('libasound2t64 | libasound2', 'libasound2t64')), options), /libasound2t64 \| libasound2/)
  const withIndicator = new Map(base)
  withIndicator.set('Recommends', 'libappindicator3-1')
  assert.throws(() => assertControlFields(withIndicator, options), /libappindicator3-1/)
  withIndicator.set('Recommends', 'libayatana-appindicator3-1')
  assert.doesNotThrow(() => assertControlFields(withIndicator, options))
})

test('the contents listing keeps owners, permissions and link targets apart', () => {
  const entries = parseContentsListing(listing(PAYLOAD))
  const link = entries.find((entry) => entry.type === 'l')
  assert.equal(link.path, './opt/xingmang-ai-manager/libvk.so')
  assert.equal(link.target, 'libvulkan.so.1')
  const executable = entries.find((entry) => entry.path === './opt/xingmang-ai-manager/xingmang-ai-manager')
  assert.deepEqual(
    { type: executable.type, permissions: executable.permissions, owner: executable.owner, group: executable.group },
    { type: '-', permissions: 'rwxr-xr-x', owner: 'root', group: 'root' },
  )
  // Paths with spaces stay whole.
  assert.equal(parseContentsListing('-rw-r--r-- root/root 1 2026-10-02 06:00 ./usr/share/doc/xingmang-ai-manager/a b')[0].path, './usr/share/doc/xingmang-ai-manager/a b')
  assert.throws(() => parseContentsListing('garbage'), /无法解析 deb 内容清单/)
})

test('an untampered payload passes', () => {
  assert.doesNotThrow(() => assertPayloadEntries(parseContentsListing(listing(PAYLOAD))))
})

test('the payload refuses anything an ordinary user could rewrite', () => {
  const asar = './opt/xingmang-ai-manager/resources/app.asar'
  assert.throws(
    () => assertPayloadEntries(payloadWith(([mode, owner, file]) => (file === asar ? [mode, 'builder/builder', file] : null))),
    /属主是 builder\/builder/,
  )
  assert.throws(
    () => assertPayloadEntries(payloadWith(([, owner, file]) => (file === asar ? ['-rw-rw-r--', owner, file] : null))),
    /组或其他用户可写/,
  )
  assert.throws(
    () => assertPayloadEntries(payloadWith(([, owner, file]) => (file === './opt/xingmang-ai-manager/' ? ['drwxr-xrwx', owner, file] : null))),
    /组或其他用户可写/,
  )
})

test('the payload refuses setuid bits, stray locations and escaping links', () => {
  const sandbox = './opt/xingmang-ai-manager/chrome-sandbox'
  assert.throws(
    () => assertPayloadEntries(payloadWith(([, owner, file]) => (file === sandbox ? ['-rwsr-xr-x', owner, file] : null))),
    /setuid\/setgid/,
  )
  assert.throws(
    () => assertPayloadEntries(parseContentsListing(listing([...PAYLOAD, ['-rwxr-xr-x', 'root/root', './usr/bin/xingmang-ai-manager']]))),
    /意料之外的位置.*usr\/bin/,
  )
  assert.throws(
    () => assertPayloadEntries(parseContentsListing(listing([...PAYLOAD, ['-rw-r--r--', 'root/root', './etc/apparmor.d/xingmang']]))),
    /意料之外的位置/,
  )
  for (const target of ['/etc/shadow', '../../../etc/shadow']) {
    assert.throws(
      () => assertPayloadEntries(parseContentsListing(listing([...PAYLOAD, ['lrwxrwxrwx', 'root/root', `./opt/xingmang-ai-manager/evil -> ${target}`]]))),
      /指向包外的链接/,
      target,
    )
  }
})

test('the payload must carry the files a launch needs and not the Electron default app', () => {
  for (const required of [
    './opt/xingmang-ai-manager/xingmang-ai-manager',
    './opt/xingmang-ai-manager/chrome-sandbox',
    './opt/xingmang-ai-manager/resources/app.asar',
    './opt/xingmang-ai-manager/resources/package-type',
    './usr/share/applications/xingmang-ai-manager.desktop',
    './usr/share/mime/packages/xingmang-ai-manager.xml',
  ]) {
    const entries = parseContentsListing(listing(PAYLOAD.filter(([, , file]) => file !== required)))
    assert.throws(() => assertPayloadEntries(entries), new RegExp(`缺少 ${required.replace(/[.]/g, '\\.')}`), required)
  }
  assert.throws(
    () => assertPayloadEntries(parseContentsListing(listing([...PAYLOAD, ['-rw-r--r--', 'root/root', './opt/xingmang-ai-manager/resources/default_app.asar']]))),
    /default_app\.asar/,
  )
  assert.throws(
    () => assertPayloadEntries(payloadWith(([, owner, file]) => (file === './opt/xingmang-ai-manager/xingmang-ai-manager' ? ['-rw-r--r--', owner, file] : null))),
    /主程序不是可执行的普通文件/,
  )
  assert.throws(() => assertPayloadEntries([]), /内容清单是空的/)
})

test('the payload has to carry the 48px and 256px menu icons', () => {
  const icons = assertIconEntries(parseContentsListing(listing(PAYLOAD)))
  assert.deepEqual(icons.map((icon) => icon.size), ICON_SIZES)
  assert.equal(icons.find((icon) => icon.size === 48).path, iconPath(48))
  for (const size of [48, 256]) {
    const entries = parseContentsListing(listing(PAYLOAD.filter(([, , file]) => file !== iconPath(size))))
    assert.throws(() => assertIconEntries(entries), new RegExp(`缺少 ${size}x${size} 的应用图标`), String(size))
  }
  // What electron-builder made of the single 1024px app-icon.png before: Ubuntu's
  // hicolor theme has no 1024x1024 directory, so menus never found it.
  const only1024 = PAYLOAD
    .filter(([, , file]) => !/\/hicolor\/\d+x\d+\//.test(file))
    .concat([
      ['drwxr-xr-x', 'root/root', './usr/share/icons/hicolor/1024x1024/'],
      ['drwxr-xr-x', 'root/root', './usr/share/icons/hicolor/1024x1024/apps/'],
      ['-rw-r--r--', 'root/root', iconPath(1024)],
    ])
  assert.doesNotThrow(() => assertPayloadEntries(parseContentsListing(listing(only1024))))
  assert.throws(() => assertIconEntries(parseContentsListing(listing(only1024))), /缺少 48x48 的应用图标/)
})

test('menu icons must be ordinary files in square size directories', () => {
  // Icons named after some other program do not count towards ours.
  const renamed = PAYLOAD.map(([mode, owner, file]) => [mode, owner, file.replace('/apps/xingmang-ai-manager.png', '/apps/other.png')])
  assert.throws(() => assertIconEntries(parseContentsListing(listing(renamed))), /缺少 48x48/)
  const linked = payloadWith(([, owner, file]) => (file === iconPath(48) ? ['lrwxrwxrwx', owner, `${file} -> ../../256x256/apps/xingmang-ai-manager.png`] : null))
  assert.throws(() => assertIconEntries(linked), /不是普通文件/)
  const oblong = parseContentsListing(listing([...PAYLOAD, ['-rw-r--r--', 'root/root', './usr/share/icons/hicolor/48x96/apps/xingmang-ai-manager.png']]))
  assert.throws(() => assertIconEntries(oblong), /不是正方形/)
})

test('each menu icon really is the size its directory promises', () => {
  assert.deepEqual(pngDimensions(pngHeader(48, 48)), { width: 48, height: 48 })
  const icon = { path: iconPath(48), size: 48 }
  assert.doesNotThrow(() => assertIconFile(icon, pngHeader(48, 48)))
  assert.throws(() => assertIconFile(icon, pngHeader(1024, 1024)), /实际是 1024x1024，和所在目录的 48x48 对不上/)
  assert.throws(() => assertIconFile(icon, pngHeader(48, 47)), /对不上/)
  assert.throws(() => assertIconFile(icon, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), /48x48\/apps\/xingmang-ai-manager\.png 不是 PNG 文件/)
  assert.throws(() => assertIconFile(icon, pngHeader(48, 48, { type: 'IDAT' })), /缺少 IHDR/)
  assert.throws(() => assertIconFile(icon, pngHeader(48, 48).subarray(0, 20)), /不是 PNG 文件/)
})

test('postinst must always make chrome-sandbox setuid root', () => {
  assert.doesNotThrow(() => assertPostinst(POSTINST))
  assert.throws(() => assertPostinst(`# comment first\n${POSTINST}`), /第一行必须是 #!\/bin\/bash/)
  assert.throws(() => assertPostinst(POSTINST.replace('chmod 4755', 'chmod 0755')), /chmod 4755/)
  assert.throws(() => assertPostinst(POSTINST.replace('chown root:root', 'chown root')), /chown root:root/)
  // The upstream probe as a command is refused; the same word in a comment is not.
  assert.throws(() => assertPostinst(`${POSTINST}if unshare --user true; then chmod 0755 x; fi\n`), /用户命名空间/)
  assert.throws(() => assertPostinst(`${POSTINST}echo '--no-sandbox' >> /etc/environment\n`), /关闭沙箱/)
})

test('the menu entry has to start the app sandboxed and own its window and links', () => {
  assert.doesNotThrow(() => assertDesktopEntry(DESKTOP))
  assert.throws(
    () => assertDesktopEntry(DESKTOP.replace('%U\n', '--no-sandbox %U\n')),
    /关闭沙箱/,
  )
  assert.throws(() => assertDesktopEntry(DESKTOP.replace('Exec=/opt/xingmang-ai-manager/xingmang-ai-manager %U', 'Exec=xingmang-ai-manager %U')), /Exec/)
  assert.throws(() => assertDesktopEntry(DESKTOP.replace('StartupWMClass=xingmang-ai-manager', 'StartupWMClass=星芒AI管理工具')), /StartupWMClass/)
  assert.throws(() => assertDesktopEntry(DESKTOP.replace('x-scheme-handler/xingmang;', '')), /xingmang:\/\//)
  assert.throws(() => assertDesktopEntry(DESKTOP.replace('application/x-xingcanvas;', '')), /双击画布项目文件/)
  assert.throws(() => assertDesktopEntry(DESKTOP.replace('Terminal=false', 'Terminal=true')), /Terminal/)
})

test('the package teaches the system that .xingcanvas files are canvas projects', () => {
  // What electron-builder 26.15.3 writes for linux.fileAssociations (LinuxTargetHelper.computeMimeTypeFiles).
  const mimePackage = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">',
    '<mime-type type="application/x-xingcanvas">',
    '  <glob pattern="*.xingcanvas"/>',
    '    <comment>星芒画布项目</comment>',
    '  <icon name="x-office-document" />',
    '</mime-type>',
    '</mime-info>',
  ].join('\n')
  assert.doesNotThrow(() => assertMimePackage(mimePackage))
  assert.throws(() => assertMimePackage(mimePackage.replace('application/x-xingcanvas', 'application/x-other')), /没有声明 application\/x-xingcanvas/)
  assert.throws(() => assertMimePackage(mimePackage.replace('*.xingcanvas', '*.json')), /没有认 \.xingcanvas/)
})

test('the payload may only add the canvas project MIME file under /usr/share/mime', () => {
  assert.throws(
    () => assertPayloadEntries(parseContentsListing(listing([...PAYLOAD, ['-rw-r--r--', 'root/root', './usr/share/mime/packages/other.xml']]))),
    /意料之外的位置/,
  )
})

test('ELF headers decide which architecture a binary was built for', () => {
  assert.equal(elfArchitecture(elfHeader({ machine: 62 })), 'x64')
  assert.equal(elfArchitecture(elfHeader({ machine: 183 })), 'arm64')
  assert.throws(() => elfArchitecture(elfHeader({ machine: 3 })), /未知的 ELF 机器类型 3/)
  assert.throws(() => elfArchitecture(elfHeader({ elfClass: 1 })), /64 位小端/)
  assert.throws(() => elfArchitecture(Buffer.from('MZ not an elf file at all')), /不是 ELF/)
})

test('the packaged metadata keeps the menu link and the updater switched off', () => {
  const metadata = { name: 'xingmang-ai-manager', desktopName: 'xingmang-ai-manager.desktop', xingmangLocalBuild: true }
  assert.doesNotThrow(() => assertPackagedMetadata(metadata))
  assert.throws(() => assertPackagedMetadata({ ...metadata, desktopName: undefined }), /desktopName/)
  assert.throws(() => assertPackagedMetadata({ ...metadata, xingmangLocalBuild: false }), /xingmangLocalBuild/)
  assert.throws(() => assertPackagedMetadata({ ...metadata, name: 'other' }), /name 是 other/)
})

test('a release package has its updater on and says it is unsigned', () => {
  const metadata = {
    name: 'xingmang-ai-manager',
    desktopName: 'xingmang-ai-manager.desktop',
    xingmangLocalBuild: false,
    xingmangUnsignedRelease: true,
  }
  assert.doesNotThrow(() => assertPackagedMetadata(metadata, { release: true }))
  // 本地测试包冒充发布包：装上以后永远收不到更新。
  assert.throws(() => assertPackagedMetadata({ ...metadata, xingmangLocalBuild: true }, { release: true }), /xingmangLocalBuild 必须为 false/)
  // 没标「无签名」：主进程不会在下载前问一句，也不会自己再核一遍 SHA-512。
  assert.throws(() => assertPackagedMetadata({ ...metadata, xingmangUnsignedRelease: undefined }, { release: true }), /xingmangUnsignedRelease/)
  // 反过来，发布包也过不了本地测试包的校验。
  assert.throws(() => assertPackagedMetadata(metadata), /xingmangLocalBuild 必须为 true/)
  assert.throws(() => assertPackagedMetadata({ ...metadata, desktopName: undefined }, { release: true }), /desktopName/)
})

test('a release package updates only from the feed its version publishes to', () => {
  const config = [
    'provider: generic',
    'url: https://updatesnew.shenfengwl.fun/xingmang-manager/',
    'updaterCacheDirName: xingmang-ai-manager-updater',
    '',
  ].join('\n')
  assert.doesNotThrow(() => assertUpdateConfig(config, { version: '0.2.14' }))
  // 0.1.3 以前的版本才用旧桶；新版本指过去就是从没人在发的地方找更新。
  assert.throws(
    () => assertUpdateConfig(config.replace('updatesnew.', 'updates.'), { version: '0.2.14' }),
    /更新地址是 https:\/\/updates\.shenfengwl\.fun\/xingmang-manager\/，期望 https:\/\/updatesnew\./,
  )
  assert.throws(() => assertUpdateConfig(config.replace('https://', 'http://'), { version: '0.2.14' }), /更新地址不合格/)
  assert.throws(() => assertUpdateConfig(config.replace('generic', 'github'), { version: '0.2.14' }), /provider 是「github」/)
  assert.throws(() => assertUpdateConfig(`${config}publisherName:\n  - XingMang\n`, { version: '0.2.14' }), /publisherName/)
  assert.throws(() => assertUpdateConfig('- just\n- a list\n', { version: '0.2.14' }), /顶层必须是对象/)
  assert.throws(() => assertUpdateConfig('url: [unterminated', { version: '0.2.14' }), /不是有效的 YAML/)
})

test('the release directory must hold exactly the expected deb', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-linux-deb-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  // electron-builder 的 deb 文件名照抄原版本号，只有控制字段的 Version 才把「-」换成
  // 「~」（FpmTarget 的 `${name}_${version}_${arch}.${ext}` 与 getSanitizedVersion）。
  assert.throws(() => resolveDebPath(directory, '0.2.14-beta.1', 'x64'), /找不到 xingmang-ai-manager_0\.2\.14-beta\.1_amd64\.deb/)
  fs.writeFileSync(path.join(directory, 'xingmang-ai-manager_0.2.14-beta.1_amd64.deb'), '')
  assert.equal(resolveDebPath(directory, '0.2.14-beta.1', 'x64'), path.join(directory, 'xingmang-ai-manager_0.2.14-beta.1_amd64.deb'))
  assert.throws(() => resolveDebPath(directory, '0.2.14-beta.1', 'arm64'), /arm64\.deb/)
  fs.writeFileSync(path.join(directory, 'xingmang-ai-manager-0.2.14-beta.1.AppImage'), '')
  assert.throws(() => resolveDebPath(directory, '0.2.14-beta.1', 'x64'), /只出 deb.*AppImage/)
})

test('the deb name is the one electron-builder writes, raw version included', () => {
  // 名字猜错，发布时 apt 装不上、清单校验也会把正确的包拒掉。直接拿 electron-builder
  // 自己的命名格式和宏展开来比，升级 electron-builder 改了命名这里会先红。
  const fpmTarget = fs.readFileSync(require.resolve('app-builder-lib/out/targets/FpmTarget.js'), 'utf8')
  assert.ok(fpmTarget.includes('nameFormat = "${name}_${version}_${arch}.${ext}"'))
  const { expandMacro } = require('app-builder-lib/out/util/macroExpander')
  for (const [version, arch, debArch] of [['0.2.14', 'x64', 'amd64'], ['0.2.14-beta.1', 'arm64', 'arm64']]) {
    const written = expandMacro('${name}_${version}_${arch}.${ext}', debArch, { name: 'xingmang-ai-manager', version }, { ext: 'deb' })
    assert.equal(debFileName(version, arch), written)
  }
})

test('the command line takes a release directory and an explicit architecture', () => {
  assert.deepEqual(parseArguments(['out', '--arch', 'arm64']), { releaseDirectory: path.resolve('out'), arch: 'arm64', release: false })
  assert.deepEqual(parseArguments(['out', '--arch', 'x64', '--release']), { releaseDirectory: path.resolve('out'), arch: 'x64', release: true })
  assert.equal(parseArguments([]).releaseDirectory, path.resolve('release'))
  // 不带目录、直接写选项：选项不能被当成目录名。
  assert.equal(parseArguments(['--arch', 'x64']).releaseDirectory, path.resolve('release'))
  assert.throws(() => parseArguments(['release', '--arch', 'ia32']), /只接受 x64 或 arm64/)
})
