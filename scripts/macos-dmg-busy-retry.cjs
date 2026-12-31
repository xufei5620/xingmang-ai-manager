// 打 Mac 安装包时，映像刚写完要弹出，系统里有别的程序（多半是安全扫描）还占着它，整次构建就红：
// `Unable to detach device cleanly: hdiutil: couldn't eject "disk2" - Resource busy`。
// 这里只在这一种失败时，等一会儿再打一次那一个映像，最多再两次；别的失败照旧当场红。
//
// Where this sits. dmg-builder 26.15.3 (out/dmgUtil.js, customizeDmg) starts
// the bundled dmgbuild once through builder-util's exec, after the application
// was signed and before anything reads the image. dmgbuild 75c8a6c
// (core.py, build_dmg) tries `hdiutil detach` five times over about twenty
// seconds, then detaches by force and raises. It has not converted the image by
// then, so there is no DMG yet and the signed application on disk is untouched:
// running that one command again rebuilds the image and nothing else. Running
// electron-builder again would sign everything a second time.
//
// Nothing here looks at, skips or answers for a check. The image that comes out
// of a later attempt goes through the same conversion, mount and signature
// checks as any other (verify-macos-free-artifacts.cjs).
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const PRELOAD_PATH = path.join(__dirname, 'macos-dmg-busy-retry-preload.cjs')
const HOLDERS_SCRIPT_PATH = path.join(__dirname, 'macos-dmgbuild-holders.py')
const HDIUTIL_PATH = '/usr/bin/hdiutil'
const VOLUMES_ROOT = '/Volumes'
// Two more attempts. The second image of the same build waits on dmg-builder's
// own lock meanwhile, which gives up after about eight minutes; three attempts
// of a minute and a half plus these waits stay well inside that.
const RETRY_DELAYS_MS = [15_000, 30_000]
const MAX_PROGRAM_NAME_LENGTH = 64

// The exact failure and nothing near it: dmgbuild's own sentence, carrying
// hdiutil's refusal within the few lines hdiutil prints. A detach that fails for
// another reason, or "Resource busy" from another step, does not match.
const BUSY_DETACH_FAILURE = /Unable to detach device cleanly: (?:[^\n]*\n){0,3}?[^\n]*hdiutil: couldn't (?:eject|unmount) "(disk\d+(?:s\d+)*)" - Resource busy/
const HOLDERS_LINE = /XINGMANG_DMG_HOLDERS (\{[^\n\r\x1b]*\})/g

function errorText(error) {
  return typeof error?.message === 'string' ? error.message : ''
}

function isBusyDetachFailure(error) {
  return BUSY_DETACH_FAILURE.test(errorText(error))
}

// Only names leave this function. A value that is not a bare program name (a
// path, a control character) is dropped rather than cleaned up.
function parseHolderPrograms(text) {
  const programs = new Set()
  for (const [, payload] of String(text || '').matchAll(HOLDERS_LINE)) {
    let report
    try {
      report = JSON.parse(payload)
    } catch {
      continue
    }
    if (!Array.isArray(report?.programs)) continue
    for (const name of report.programs) {
      if (typeof name === 'string' && name.length <= MAX_PROGRAM_NAME_LENGTH && /^[^\p{Cc}/\\]+$/u.test(name)) {
        programs.add(name)
      }
    }
  }
  return [...programs].sort()
}

// dmg-builder calls dmgbuild as `-s <settings> <volume name> <image>`. A call of
// any other shape is passed on untouched.
function parseDmgbuildCall(file, args) {
  if (typeof file !== 'string' || path.basename(file) !== 'dmgbuild') return null
  if (!Array.isArray(args) || args.length !== 4 || args[0] !== '-s') return null
  const [, , volumeName, imagePath] = args
  if (typeof volumeName !== 'string' || !volumeName || /[/\0]/.test(volumeName)) return null
  if (typeof imagePath !== 'string' || !path.isAbsolute(imagePath) || !imagePath.endsWith('.dmg')) return null
  return { volumeName, imagePath }
}

// The launcher next to the toolset is `python/bin/python3 -m dmgbuild` with
// PYTHONPATH set. Running the same interpreter on the holders script gives the
// same dmgbuild a listener for its own events; without either file the launcher
// runs as before and only the program names are missing from the log.
function resolveDmgbuildCommand(file, args, execOptions, fileExists = fs.existsSync) {
  const toolsetRoot = path.dirname(file)
  const python = path.join(toolsetRoot, 'python', 'bin', 'python3')
  if (!fileExists(python) || !fileExists(HOLDERS_SCRIPT_PATH)) return { file, args, execOptions }
  return {
    file: python,
    args: [HOLDERS_SCRIPT_PATH, ...args],
    execOptions: {
      ...execOptions,
      env: { ...(execOptions?.env || process.env), PYTHONPATH: path.join(toolsetRoot, 'python', 'lib') },
    },
  }
}

// dmgbuild writes `.temp<random><image name>` beside the image and converts it
// into place at the end. Neither may survive a failed attempt: a leftover must
// not be mistaken for the image the next attempt was supposed to make.
function unfinishedImages(imagePath) {
  const directory = path.dirname(imagePath)
  const imageName = path.basename(imagePath)
  return fs.readdirSync(directory).filter((name) => name === imageName
    || (name.startsWith('.temp') && name.endsWith(imageName) && name.length > '.temp'.length + imageName.length))
    .map(name => path.join(directory, name))
}

// Keep the same identity across both hdiutil calls and cleanup. The volume can
// disappear by itself during the wait, or while detach is returning.
function imageIdentity(file) {
  try {
    const stat = fs.lstatSync(file, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n) return null
    return [stat.dev, stat.ino, stat.birthtimeNs].join('\0')
  } catch {
    return null
  }
}

function isOriginalImage({ file, identity }) {
  return identity !== null && imageIdentity(file) === identity
}

// A volume name can be reused while dmgbuild is waiting. Bind the disk in
// the actual error to one new image in this attempt's output directory and
// re-read the mapping immediately before detaching the device, never the name.
async function mountedImage(exec, mountPoint, device, candidates) {
  if (candidates.length !== 1) return null
  const { parse } = createRequire(require.resolve('app-builder-lib'))('plist')
  // builder-util overrides maxBuffer. Bound the plist before parsing it and
  // never print the inventory of other mounted disks, even in debug mode.
  const info = await exec(HDIUTIL_PATH, ['info', '-plist'], { timeout: 10_000 }, false)
  if (Buffer.byteLength(info) > 4 * 1024 * 1024) return null
  const { images } = parse(info)
  const matches = images.filter(image => image['system-entities'].some(entry =>
    entry['mount-point'] === mountPoint || entry['dev-entry'] === device))
  if (matches.length !== 1) return null
  const [image] = matches
  const entries = image['system-entities']
  const mounts = entries.filter(entry => entry['mount-point'])
  if (mounts.length !== 1 || mounts[0]['mount-point'] !== mountPoint
    || !entries.some(entry => entry['dev-entry'] === device)) return null
  const slice = mounts[0]['dev-entry']
  if (slice !== device && !new RegExp('^' + device + '(?:s[0-9]+)+$').test(slice)) return null
  const candidate = candidates[0]
  if (image['image-path'] !== candidate.file || !isOriginalImage(candidate)) return null
  return slice
}

function defaultWait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function defaultWriteLine(line) {
  process.stdout.write(`[macOS DMG] ${line}\n`)
}

function createDmgbuildRetryExec(originalExec, dependencies = {}) {
  const fileExists = dependencies.fileExists || fs.existsSync
  const wait = dependencies.wait || defaultWait
  const writeLine = dependencies.writeLine || defaultWriteLine
  const volumesRoot = dependencies.volumesRoot || VOLUMES_ROOT

  // A volume of the failed attempt that is still mounted would push the next one
  // to "<name> 1", and dmgbuild records where the volume was mounted in the
  // window background it writes. Get it out of the way or do not try again.
  async function releaseMountedVolume(mountPoint, device, candidates, slice) {
    if (!slice || await mountedImage(originalExec, mountPoint, device, candidates).catch(() => null) !== slice) return false
    try {
      await originalExec(HDIUTIL_PATH, ['detach', '-force', device])
    } catch {
      // The check below is what decides.
    }
    return !fileExists(mountPoint)
  }

  async function buildImage(call, file, args, execOptions, rest) {
    const command = resolveDmgbuildCommand(file, args, execOptions, fileExists)
    const imageName = path.basename(call.imagePath)
    const mountPoint = path.join(volumesRoot, call.volumeName)
    let failures = 0
    while (true) {
      // Never claim a pre-existing volume or leftover from an earlier build.
      const mountedBefore = fileExists(mountPoint)
      const existing = new Set(unfinishedImages(call.imagePath))
      try {
        return await originalExec(command.file, command.args, command.execOptions, ...rest)
      } catch (error) {
        if (!isBusyDetachFailure(error)) throw error
        failures += 1
        const programs = parseHolderPrograms(errorText(error))
        const holders = programs.length > 0 ? `占着它的程序：${programs.join('、')}` : '没查到占着它的程序'
        writeLine(`${imageName} 第 ${failures} 次弹出映像时被占用，${holders}`)
        const candidates = unfinishedImages(call.imagePath).filter(file => !existing.has(file))
          .map(file => ({ file, identity: imageIdentity(file) }))
        const device = '/dev/' + BUSY_DETACH_FAILURE.exec(errorText(error))[1]
        const mounted = !mountedBefore && fileExists(mountPoint)
        const slice = mounted ? await mountedImage(originalExec, mountPoint, device, candidates).catch(() => null) : null
        if (mounted && !slice) {
          writeLine(`${imageName} 无法核对安装盘的归属，不再重打`)
          throw error
        }
        const discard = () => {
          // One invocation can leave the destination and one temporary image.
          // Reject an ambiguous set before removing any of it.
          if (candidates.filter(({ file }) => file !== call.imagePath).length > 1
            || candidates.some(({ identity }) => identity === null)) {
            throw new Error(`${imageName} 打到一半的映像删不掉，不再重打`, { cause: error })
          }
          for (const candidate of candidates) {
            if (!isOriginalImage(candidate)) {
              writeLine(`${imageName} 无法核对临时映像的归属，不再重打`)
              throw error
            }
            try {
              fs.unlinkSync(candidate.file)
            } catch {
              throw new Error(`${imageName} 打到一半的映像删不掉，不再重打`, { cause: error })
            }
          }
        }
        if (!mounted) discard()
        if (failures > RETRY_DELAYS_MS.length) {
          writeLine(`${imageName} 重打 ${RETRY_DELAYS_MS.length} 次还是被占用，这次构建停在这里`)
          throw error
        }
        const delay = RETRY_DELAYS_MS[failures - 1]
        writeLine(`${imageName} 等 ${delay / 1000} 秒后只重打这一个映像，应用不重新签名`)
        await wait(delay)
        if (!mountedBefore && fileExists(mountPoint)
          && !(await releaseMountedVolume(mountPoint, device, candidates, slice))) {
          writeLine(`${imageName} 上一次的映像还挂着，不再重打`)
          throw error
        }
        if (mounted) discard()
      }
    }
  }

  return function exec(file, args, execOptions, ...rest) {
    const call = parseDmgbuildCall(file, args)
    if (!call) return originalExec(file, args, execOptions, ...rest)
    return buildImage(call, file, args, execOptions, rest)
  }
}

/** Loads the very builder-util instance dmg-builder calls, wherever npm put it. */
function loadDmgBuilderUtil() {
  return createRequire(require.resolve('dmg-builder'))('builder-util')
}

/**
 * Wraps builder-util's exec in this process. dmg-builder reads the property at
 * call time, which macos-dmg-busy-retry.test.cjs pins against the installed
 * version by driving its real customizeDmg.
 */
function installDmgBusyRetry(builderUtil = loadDmgBuilderUtil(), dependencies = {}) {
  const originalExec = builderUtil.exec
  if (typeof originalExec !== 'function') throw new Error('electron-builder 的命令入口变了，打映像的重试接不上')
  builderUtil.exec = createDmgbuildRetryExec(originalExec, dependencies)
  return function uninstall() {
    builderUtil.exec = originalExec
  }
}

module.exports = {
  HOLDERS_SCRIPT_PATH,
  PRELOAD_PATH,
  RETRY_DELAYS_MS,
  createDmgbuildRetryExec,
  installDmgBusyRetry,
  isBusyDetachFailure,
  loadDmgBuilderUtil,
  parseHolderPrograms,
}
