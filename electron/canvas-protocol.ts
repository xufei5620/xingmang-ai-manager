import fs from 'node:fs'
import path from 'node:path'
import { readBoundedFile } from './bounded-file'
import { assertNoReparseComponents } from './safe-local-data'
import {
  isAllowedAppNavigationUrl,
  isTrustedIpcSenderUrl,
  resolvePackagedApplicationFile,
  type ApplicationUrlPolicy,
} from './security'

// Mirrors xingmang://'s packaged-app protocol (main.ts) but points at the
// vendored infinite-canvas build instead of dist/. Kept as its own scheme
// (not a path under xingmang://) so the canvas window's protocol policy can
// be constructed independently of the main window's -- the two must never
// share a rendererRoot, or a traversal bug in one would expose the other.
export const canvasProtocolScheme = 'xingmang-canvas'
export const canvasPackagedBaseUrl = `${canvasProtocolScheme}://app/`
export const canvasContentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: xingmang-asset:",
  "media-src 'self' blob: xingmang-asset:",
  'connect-src xingmang-asset:',
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
].join('; ')

// Upper bound for a single packaged canvas asset served via xingmang-canvas://.
// Large enough for bundled runtimes (e.g. OpenCV JS) while bounding main-process
// memory per request.
export const maximumCanvasProtocolAssetBytes = 32 * 1024 * 1024

const canvasProtocolMimeTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
}

export function canvasSecurityResponseHeaders(
  input: Record<string, string[] | undefined> = {},
): Record<string, string[]> {
  const headers = Object.fromEntries(Object.entries(input)
    .filter(([name, value]) => {
      if (value === undefined) return false
      const lower = name.toLowerCase()
      return lower !== 'content-security-policy' && lower !== 'x-content-type-options'
    })) as Record<string, string[]>
  headers['Content-Security-Policy'] = [canvasContentSecurityPolicy]
  headers['X-Content-Type-Options'] = ['nosniff']
  return headers
}

export function canvasProtocolMimeType(filePath: string): string {
  const lastSlash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  const baseName = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath
  const dotIndex = baseName.lastIndexOf('.')
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) return 'application/octet-stream'
  const extension = baseName.slice(dotIndex).toLowerCase()
  return canvasProtocolMimeTypes[extension] ?? 'application/octet-stream'
}

export function createCanvasProtocolHeaders(contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [name, values] of Object.entries(canvasSecurityResponseHeaders())) {
    if (values.length > 0) headers[name] = values.join(', ')
  }
  const resolvedType = contentType?.trim()
  headers['Content-Type'] = resolvedType ? resolvedType : 'application/octet-stream'
  return headers
}

function isFileRequestPath(pathname: string): boolean {
  const lastSegment = pathname.split('/').filter(Boolean).pop() ?? ''
  const dotIndex = lastSegment.lastIndexOf('.')
  // A dot that is neither the first nor the last character of the segment
  // reads as a real extension (index.html, index-Bw0XXWX0.js). Dotfiles
  // (".env") and trailing dots don't occur in this build's asset names, so
  // treating them as "not a file" and falling through to the SPA index is
  // the safer default.
  return dotIndex > 0 && dotIndex < lastSegment.length - 1
}

/**
 * Resolves a xingmang-canvas:// request to an absolute file inside the
 * packaged canvas dist directory.
 *
 * All traversal/root-containment/scheme-confusion checks are delegated to
 * resolvePackagedApplicationFile (security.ts), which already backs the main
 * window's xingmang:// protocol -- this function adds exactly one thing on
 * top: infinite-canvas uses createBrowserRouter (real History API routes),
 * so a request for a path with no recognizable file extension is a
 * client-side route, not a missing asset, and must resolve to index.html
 * instead of failing the load. The fallback is produced by re-resolving the
 * literal string 'index.html' through the very same trusted function, never
 * by hand-assembling a path, so it carries identical guarantees.
 */
export function resolveCanvasProtocolFile(
  rawUrl: string,
  policy: ApplicationUrlPolicy,
): string | null {
  const directHit = resolvePackagedApplicationFile(rawUrl, policy)
  if (!directHit) return null

  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(rawUrl).pathname)
  } catch {
    // resolvePackagedApplicationFile above already parsed rawUrl successfully
    // to produce directHit, so this branch is unreachable in practice; keep
    // the literal hit rather than fail a request we already validated.
    return directHit
  }
  if (isFileRequestPath(pathname)) return directHit
  if (!policy.packagedBaseUrl) return null
  return resolvePackagedApplicationFile(new URL('index.html', policy.packagedBaseUrl).href, policy)
}

function splitAsarArchivePath(filePath: string): { archivePath: string; innerPath: string } | null {
  const resolved = path.resolve(filePath)
  const parsed = path.parse(resolved)
  const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (/\.asar$/i.test(segments[index])) {
      return {
        archivePath: path.join(parsed.root, ...segments.slice(0, index + 1)),
        innerPath: segments.slice(index + 1).join('/'),
      }
    }
  }
  return null
}

function normalizedArchiveIdentity(value: string): string {
  const resolved = (process.platform === 'win32' ? path.win32 : path).resolve(value).replace(/[\\/]$/, '')
  if (process.platform === 'win32') return resolved.toLowerCase()
  if (process.platform === 'darwin') {
    for (const [alias, target] of [
      ['/var', '/private/var'],
      ['/tmp', '/private/tmp'],
      ['/etc', '/private/etc'],
    ] as const) {
      if (resolved === alias || resolved.startsWith(`${alias}${path.sep}`)) {
        return `${target}${resolved.slice(alias.length)}`
      }
    }
  }
  return resolved
}

// Packaged builds keep dist-canvas inside app.asar. Electron's patched fs
// assigns a fresh synthetic inode on every stat inside an asar archive, so
// inode-matching readers (readBoundedFile) would falsely reject valid packaged
// files. Verify the real .asar archive on disk via original-fs first, then
// read the immutable member inside the integrity-validated archive.
async function readAsarCanvasAssetFile(
  filePath: string,
  maximumBytes: number,
): Promise<Buffer | null> {
  if (!process.versions.electron) return null
  const split = splitAsarArchivePath(filePath)
  if (!split) return null
  const originalFs = require('original-fs') as typeof fs
  let archiveStats: fs.BigIntStats
  try {
    archiveStats = await originalFs.promises.lstat(split.archivePath, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  // A plain directory whose name happens to end in ".asar" is not an archive;
  // fall back to strict on-disk reparse/single-link checks.
  if (archiveStats.isDirectory() && !archiveStats.isSymbolicLink()) return null
  if (!archiveStats.isFile() || archiveStats.isSymbolicLink() || archiveStats.nlink !== 1n) {
    throw new Error('画布资源归档必须是单链接普通文件')
  }
  assertNoReparseComponents(path.dirname(split.archivePath), '画布资源')
  const canonicalArchive = await originalFs.promises.realpath(split.archivePath)
  if (normalizedArchiveIdentity(canonicalArchive) !== normalizedArchiveIdentity(split.archivePath)) {
    throw new Error('画布资源归档不能经过符号链接或目录联接')
  }
  const memberStats = await fs.promises.lstat(filePath)
  if (!memberStats.isFile() || memberStats.isSymbolicLink()) {
    throw new Error('画布资源必须是普通文件')
  }
  if (memberStats.size > maximumBytes) {
    throw new Error('画布资源超过安全大小上限')
  }
  const bytes = await fs.promises.readFile(filePath)
  if (bytes.byteLength > maximumBytes) {
    throw new Error('画布资源超过安全大小上限')
  }
  return bytes
}

async function readCanvasProtocolAssetFile(
  filePath: string,
  maximumBytes: number,
): Promise<Buffer> {
  const fromAsar = await readAsarCanvasAssetFile(filePath, maximumBytes)
  if (fromAsar !== null) return fromAsar
  assertNoReparseComponents(filePath, '画布资源')
  return readBoundedFile(filePath, maximumBytes, '画布资源')
}

function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export interface CanvasProtocolHandlerDependencies {
  readFile?: (filePath: string, maximumBytes: number) => Promise<Buffer>
  maximumBytes?: number
}

/**
 * Builds the standard Electron protocol.handle callback for xingmang-canvas://.
 *
 * Unlike protocol.registerFileProtocol + webRequest.onHeadersReceived (which
 * Electron only applies to document responses and misses dedicated/module Web
 * Workers), returning Fetch Responses directly here guarantees every HTML
 * document, ES module, Web Worker script, SPA fallback, and error reply carries
 * the canvas CSP and nosniff headers at the protocol layer.
 */
export function createCanvasProtocolHandler(
  policy: ApplicationUrlPolicy,
  deps: CanvasProtocolHandlerDependencies = {},
): (request: Request) => Promise<Response> {
  const readFile = deps.readFile ?? readCanvasProtocolAssetFile
  const maximumBytes = deps.maximumBytes ?? maximumCanvasProtocolAssetBytes

  return async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response(null, {
        status: 405,
        headers: {
          ...createCanvasProtocolHeaders('text/plain; charset=utf-8'),
          Allow: 'GET, HEAD',
        },
      })
    }

    if (request.signal?.aborted) {
      return new Response(null, {
        status: 404,
        headers: createCanvasProtocolHeaders('text/plain; charset=utf-8'),
      })
    }

    const target = resolveCanvasProtocolFile(request.url, policy)
    if (!target) {
      return new Response(null, {
        status: 403,
        headers: createCanvasProtocolHeaders('text/plain; charset=utf-8'),
      })
    }

    try {
      const bytes = await readFile(target, maximumBytes)
      if (request.signal?.aborted) {
        return new Response(null, {
          status: 404,
          headers: createCanvasProtocolHeaders('text/plain; charset=utf-8'),
        })
      }
      if (bytes.byteLength > maximumBytes) {
        return new Response(null, {
          status: 403,
          headers: createCanvasProtocolHeaders('text/plain; charset=utf-8'),
        })
      }
      const headers = {
        ...createCanvasProtocolHeaders(canvasProtocolMimeType(target)),
        'Content-Length': String(bytes.byteLength),
      }
      return new Response(method === 'HEAD' ? null : bytes, { status: 200, headers })
    } catch (error) {
      return new Response(null, {
        status: isMissingFileError(error) ? 404 : 403,
        headers: createCanvasProtocolHeaders('text/plain; charset=utf-8'),
      })
    }
  }
}

export { isAllowedAppNavigationUrl, isTrustedIpcSenderUrl, type ApplicationUrlPolicy }
