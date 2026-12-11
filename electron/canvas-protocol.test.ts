import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser } from '@playwright/test'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  canvasContentSecurityPolicy,
  canvasPackagedBaseUrl,
  canvasProtocolMimeType,
  canvasProtocolScheme,
  canvasSecurityResponseHeaders,
  createCanvasProtocolHandler,
  createCanvasProtocolHeaders,
  resolveCanvasProtocolFile,
  type ApplicationUrlPolicy,
} from './canvas-protocol'
import { canCreateSymbolicLink } from './symlink-capability.test-support'

const policy: ApplicationUrlPolicy = {
  rendererRoot: 'C:\\Program Files\\XingMang API\\resources\\app\\dist-canvas',
  packagedBaseUrl: canvasPackagedBaseUrl,
}

const temporaryDirectories: string[] = []

function temporaryDirectory(prefix = 'xingmang-canvas-protocol-'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function expectCanvasSecurityHeaders(response: Response): void {
  expect(response.headers.get('content-security-policy')).toBe(canvasContentSecurityPolicy)
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect(response.headers.get('content-type')).toBeTruthy()
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('canvasProtocolScheme / canvasPackagedBaseUrl', () => {
  it('uses a distinct scheme from the main app protocol', () => {
    expect(canvasProtocolScheme).toBe('xingmang-canvas')
    expect(canvasPackagedBaseUrl).toBe('xingmang-canvas://app/')
  })

  it('forces the canvas CSP with worker-src self and deduplicates security response headers', () => {
    const headers = canvasSecurityResponseHeaders({
      'content-security-policy': ['default-src *'],
      'x-content-type-options': ['invalid'],
      'Cache-Control': ['no-store'],
    })
    expect(headers['Content-Security-Policy']).toEqual([canvasContentSecurityPolicy])
    expect(headers['X-Content-Type-Options']).toEqual(['nosniff'])
    expect(headers['Cache-Control']).toEqual(['no-store'])
    expect(Object.keys(headers).filter((name) => name.toLowerCase() === 'content-security-policy')).toHaveLength(1)
    expect(Object.keys(headers).filter((name) => name.toLowerCase() === 'x-content-type-options')).toHaveLength(1)
    expect(canvasContentSecurityPolicy).toContain("script-src 'self'")
    expect(canvasContentSecurityPolicy).toContain("worker-src 'self'")
    expect(canvasContentSecurityPolicy).toContain('connect-src xingmang-asset:')
    expect(canvasContentSecurityPolicy).not.toContain('wasm-unsafe-eval')
    expect(canvasContentSecurityPolicy).not.toContain('unsafe-eval')
  })
})

describe('canvasProtocolMimeType / createCanvasProtocolHeaders', () => {
  it('maps every documented static asset extension accurately and falls back to octet-stream', () => {
    const cases: Array<[string, string]> = [
      ['dist-canvas/index.html', 'text/html; charset=utf-8'],
      ['C:\\app\\dist-canvas\\assets\\worker.JS', 'text/javascript; charset=utf-8'],
      ['dist-canvas/assets/module-worker.mjs', 'text/javascript; charset=utf-8'],
      ['dist-canvas/assets/index.css', 'text/css; charset=utf-8'],
      ['dist-canvas/icons/logo.svg', 'image/svg+xml'],
      ['dist-canvas/images/preview.png', 'image/png'],
      ['dist-canvas/images/photo.jpg', 'image/jpeg'],
      ['dist-canvas/images/photo.JPEG', 'image/jpeg'],
      ['dist-canvas/images/hero.webp', 'image/webp'],
      ['dist-canvas/images/anim.gif', 'image/gif'],
      ['dist-canvas/favicon.ico', 'image/x-icon'],
      ['dist-canvas/manifest.json', 'application/json; charset=utf-8'],
      ['dist-canvas/fonts/ui.woff', 'font/woff'],
      ['dist-canvas/fonts/ui.woff2', 'font/woff2'],
      ['dist-canvas/fonts/ui.ttf', 'font/ttf'],
      ['dist-canvas/robots.txt', 'text/plain; charset=utf-8'],
      ['dist-canvas/assets/runtime.wasm', 'application/octet-stream'],
      ['dist-canvas/assets/data.bin', 'application/octet-stream'],
      ['dist-canvas/.env', 'application/octet-stream'],
      ['dist-canvas/noext', 'application/octet-stream'],
      ['dist-canvas/trailing.', 'application/octet-stream'],
    ]
    for (const [filePath, expected] of cases) {
      expect(canvasProtocolMimeType(filePath), filePath).toBe(expected)
    }
  })

  it('flattens security headers with Content-Type for Fetch Response construction', () => {
    const defaultHeaders = createCanvasProtocolHeaders()
    expect(defaultHeaders).toEqual({
      'Content-Security-Policy': canvasContentSecurityPolicy,
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': 'application/octet-stream',
    })

    const jsHeaders = createCanvasProtocolHeaders('text/javascript; charset=utf-8')
    const fetchHeaders = new Headers(jsHeaders)
    expect(fetchHeaders.get('content-security-policy')).toBe(canvasContentSecurityPolicy)
    expect(fetchHeaders.get('x-content-type-options')).toBe('nosniff')
    expect(fetchHeaders.get('content-type')).toBe('text/javascript; charset=utf-8')
  })
})

describe('resolveCanvasProtocolFile', () => {
  it('resolves the root request to index.html', () => {
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/', policy)).toBe(
      'C:\\Program Files\\XingMang API\\resources\\app\\dist-canvas\\index.html',
    )
  })

  it('resolves a real asset path literally', () => {
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/assets/index-Bw0XXWX0.js', policy)).toBe(
      'C:\\Program Files\\XingMang API\\resources\\app\\dist-canvas\\assets\\index-Bw0XXWX0.js',
    )
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/icons/claude.svg', policy)).toBe(
      'C:\\Program Files\\XingMang API\\resources\\app\\dist-canvas\\icons\\claude.svg',
    )
  })

  it('falls back to index.html for an extensionless client-side route (SPA catch-all)', () => {
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/canvas/project/abc123', policy)).toBe(
      'C:\\Program Files\\XingMang API\\resources\\app\\dist-canvas\\index.html',
    )
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/settings', policy)).toBe(
      'C:\\Program Files\\XingMang API\\resources\\app\\dist-canvas\\index.html',
    )
  })

  it('does not treat a dotfile-style or trailing-dot segment as a real asset', () => {
    // Neither shape occurs in this build's actual asset names; both should
    // fall through to the SPA index rather than be served as a literal file.
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/.well-known', policy)).toBe(
      'C:\\Program Files\\XingMang API\\resources\\app\\dist-canvas\\index.html',
    )
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/weird.', policy)).toBe(
      'C:\\Program Files\\XingMang API\\resources\\app\\dist-canvas\\index.html',
    )
  })

  it('can never escape the packaged root via %2e%2e (WHATWG URL path normalization has no "above root" to escape to)', () => {
    // Unlike a file:// URL -- where /dist/%2e%2e/secret.txt has real path
    // segments (Program Files/.../dist) for ".." to legitimately pop past,
    // landing outside rendererRoot -- an authority-rooted custom scheme's
    // path can never go negative: new URL() itself collapses a leading (or
    // deeply repeated) "%2e%2e" down to at most the root, per the WHATWG URL
    // Standard's double-dot-segment handling. Confirmed empirically:
    // `new URL('xingmang-canvas://app/%2e%2e/secret.txt').pathname === '/secret.txt'`.
    // The request still resolves to a real, in-bounds path -- just not the
    // attacker's intended one -- so this is a "cannot escape root" guarantee,
    // not a "request is rejected" one.
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/%2e%2e/secret.txt', policy)).toBe(
      'C:\\Program Files\\XingMang API\\resources\\app\\dist-canvas\\secret.txt',
    )
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/assets/%2e%2e/%2e%2e/%2e%2e/secret.txt', policy)).toBe(
      'C:\\Program Files\\XingMang API\\resources\\app\\dist-canvas\\secret.txt',
    )
  })

  it('rejects encoded path-separator smuggling (%2f, %5c) the same way the main protocol does', () => {
    // These stay literally "%2f"/"%5c" in target.pathname (the URL parser
    // does not decode them, since neither is a real separator for this
    // scheme), so resolvePackagedApplicationFile's explicit /%2f|%5c/i guard
    // rejects them outright rather than letting a later decodeURIComponent
    // manufacture path structure the URL parser never saw.
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/assets%2fsecret.js', policy)).toBeNull()
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/%5c%5cserver/share', policy)).toBeNull()
  })

  it('rejects a mismatched scheme or host (cannot be redirected at the main app protocol, or vice versa)', () => {
    expect(resolveCanvasProtocolFile('xingmang://app/index.html', policy)).toBeNull()
    expect(resolveCanvasProtocolFile('xingmang-canvas://other/index.html', policy)).toBeNull()
    expect(resolveCanvasProtocolFile('https://xingmang-canvas/app/index.html', policy)).toBeNull()
  })

  it('rejects credentials embedded in the request URL', () => {
    expect(resolveCanvasProtocolFile('xingmang-canvas://user@app/index.html', policy)).toBeNull()
  })

  it('rejects malformed URLs outright', () => {
    expect(resolveCanvasProtocolFile('', policy)).toBeNull()
    expect(resolveCanvasProtocolFile('not a url', policy)).toBeNull()
  })

  it('returns null when the policy carries no packagedBaseUrl at all', () => {
    expect(resolveCanvasProtocolFile('xingmang-canvas://app/route', { rendererRoot: policy.rendererRoot })).toBeNull()
  })
})

describe('createCanvasProtocolHandler', () => {
  function fixtureDist(): {
    parent: string
    distRoot: string
    handler: (request: Request) => Promise<Response>
  } {
    const parent = temporaryDirectory()
    const distRoot = path.join(parent, 'dist-canvas')
    fs.mkdirSync(path.join(distRoot, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(distRoot, 'index.html'), '<!doctype html><div id="root">Canvas</div>', 'utf8')
    fs.writeFileSync(path.join(distRoot, 'assets', 'compose-worker.js'), 'self.postMessage("ok")', 'utf8')
    fs.writeFileSync(path.join(distRoot, 'assets', 'module-worker.mjs'), 'export const ready = true', 'utf8')
    fs.writeFileSync(path.join(parent, 'outside-secret.txt'), 'TOP_SECRET_OUTSIDE', 'utf8')
    const handler = createCanvasProtocolHandler({
      rendererRoot: distRoot,
      packagedBaseUrl: canvasPackagedBaseUrl,
    })
    return { parent, distRoot, handler }
  }

  it('serves HTML, Worker JS/MJS, HEAD, and SPA fallback routes with mandatory protocol-level CSP headers', async () => {
    const { handler } = fixtureDist()

    const htmlResponse = await handler(new Request('xingmang-canvas://app/'))
    expect(htmlResponse.status).toBe(200)
    expectCanvasSecurityHeaders(htmlResponse)
    expect(htmlResponse.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await htmlResponse.text()).toBe('<!doctype html><div id="root">Canvas</div>')

    const workerResponse = await handler(new Request('xingmang-canvas://app/assets/compose-worker.js'))
    expect(workerResponse.status).toBe(200)
    expectCanvasSecurityHeaders(workerResponse)
    expect(workerResponse.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(workerResponse.headers.get('content-length')).toBe(String(Buffer.byteLength('self.postMessage("ok")')))
    expect(await workerResponse.text()).toBe('self.postMessage("ok")')

    const moduleWorkerResponse = await handler(new Request('xingmang-canvas://app/assets/module-worker.mjs'))
    expect(moduleWorkerResponse.status).toBe(200)
    expectCanvasSecurityHeaders(moduleWorkerResponse)
    expect(moduleWorkerResponse.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(await moduleWorkerResponse.text()).toBe('export const ready = true')

    const headResponse = await handler(new Request('xingmang-canvas://app/assets/compose-worker.js', { method: 'HEAD' }))
    expect(headResponse.status).toBe(200)
    expectCanvasSecurityHeaders(headResponse)
    expect(headResponse.headers.get('content-length')).toBe(String(Buffer.byteLength('self.postMessage("ok")')))
    expect(await headResponse.text()).toBe('')

    const spaResponse = await handler(new Request('xingmang-canvas://app/projects/abc123'))
    expect(spaResponse.status).toBe(200)
    expectCanvasSecurityHeaders(spaResponse)
    expect(spaResponse.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await spaResponse.text()).toBe('<!doctype html><div id="root">Canvas</div>')
  })

  it('rejects non-GET/HEAD methods with 405, Allow header, and security headers', async () => {
    const { handler } = fixtureDist()
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const response = await handler(new Request('xingmang-canvas://app/index.html', { method }))
      expect(response.status, method).toBe(405)
      expect(response.headers.get('allow')).toBe('GET, HEAD')
      expectCanvasSecurityHeaders(response)
      expect(await response.text()).toBe('')
    }
  })

  it('blocks traversal attempts, wrong origins, and missing assets while still attaching security headers', async () => {
    const { handler } = fixtureDist()

    for (const badUrl of [
      'xingmang-canvas://app/..%2foutside-secret.txt',
      'xingmang-canvas://app/%5c..%5coutside-secret.txt',
      'xingmang-canvas://app/assets%2fcompose-worker.js',
      'xingmang-canvas://other/index.html',
      'xingmang://app/index.html',
    ]) {
      const response = await handler(new Request(badUrl))
      expect(response.status, badUrl).toBe(403)
      expectCanvasSecurityHeaders(response)
      expect(await response.text()).toBe('')
    }

    // Fetch's Request constructor itself rejects embedded credentials and
    // malformed URLs; verify the handler still fails closed with security
    // headers if a synthetic Request-like input reaches it.
    for (const badUrl of ['xingmang-canvas://user@app/index.html', '', 'not a url']) {
      const response = await handler({ url: badUrl, method: 'GET' } as Request)
      expect(response.status, badUrl || '(empty)').toBe(403)
      expectCanvasSecurityHeaders(response)
      expect(await response.text()).toBe('')
    }

    for (const normalizedUrl of [
      'xingmang-canvas://app/../outside-secret.txt',
      'xingmang-canvas://app/%2e%2e/outside-secret.txt',
      'xingmang-canvas://app/assets/missing-worker.js',
    ]) {
      const response = await handler(new Request(normalizedUrl))
      expect(response.status, normalizedUrl).toBe(404)
      expectCanvasSecurityHeaders(response)
      expect(await response.text()).toBe('')
    }
  })

  it('rejects directory junctions, hard links, and directories with 403 and security headers', async () => {
    const { parent, distRoot, handler } = fixtureDist()

    const outsideDir = path.join(parent, 'outside-dir')
    fs.mkdirSync(outsideDir)
    fs.writeFileSync(path.join(outsideDir, 'leaked.js'), 'console.log("leaked")', 'utf8')
    fs.symlinkSync(outsideDir, path.join(distRoot, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')

    const junctionResponse = await handler(new Request('xingmang-canvas://app/linked/leaked.js'))
    expect(junctionResponse.status).toBe(403)
    expectCanvasSecurityHeaders(junctionResponse)
    expect(await junctionResponse.text()).toBe('')

    const hardLinkPath = path.join(distRoot, 'assets', 'hard-link.js')
    fs.linkSync(path.join(parent, 'outside-secret.txt'), hardLinkPath)
    const hardLinkResponse = await handler(new Request('xingmang-canvas://app/assets/hard-link.js'))
    expect(hardLinkResponse.status).toBe(403)
    expectCanvasSecurityHeaders(hardLinkResponse)
    expect(await hardLinkResponse.text()).toBe('')

    const directoryWithDot = path.join(distRoot, 'assets', 'dir.js')
    fs.mkdirSync(directoryWithDot)
    const dirResponse = await handler(new Request('xingmang-canvas://app/assets/dir.js'))
    expect(dirResponse.status).toBe(403)
    expectCanvasSecurityHeaders(dirResponse)
    expect(await dirResponse.text()).toBe('')
  })

  it.runIf(canCreateSymbolicLink)('rejects file symbolic links inside dist-canvas with 403 and security headers', async () => {
    const { parent, distRoot, handler } = fixtureDist()
    const symlinkFile = path.join(distRoot, 'assets', 'evil-link.js')
    fs.symlinkSync(path.join(parent, 'outside-secret.txt'), symlinkFile, 'file')

    const response = await handler(new Request('xingmang-canvas://app/assets/evil-link.js'))
    expect(response.status).toBe(403)
    expectCanvasSecurityHeaders(response)
    expect(await response.text()).toBe('')
  })

  it('rejects oversized assets and aborted requests while preserving security headers', async () => {
    const { distRoot } = fixtureDist()
    const boundedHandler = createCanvasProtocolHandler(
      { rendererRoot: distRoot, packagedBaseUrl: canvasPackagedBaseUrl },
      { maximumBytes: 8 },
    )
    const oversized = await boundedHandler(new Request('xingmang-canvas://app/assets/compose-worker.js'))
    expect(oversized.status).toBe(403)
    expectCanvasSecurityHeaders(oversized)
    expect(await oversized.text()).toBe('')

    const controller = new AbortController()
    controller.abort()
    const aborted = await boundedHandler(new Request('xingmang-canvas://app/index.html', { signal: controller.signal }))
    expect(aborted.status).toBe(404)
    expectCanvasSecurityHeaders(aborted)
  })
})

describe('canvas protocol CSP enforcement in real Chromium Web Workers', () => {
  let appServer: http.Server
  let externalServer: http.Server
  let browser: Browser
  let appOrigin = ''
  let externalOrigin = ''
  let externalHits = 0

  beforeAll(async () => {
    externalServer = http.createServer((_request, response) => {
      externalHits += 1
      response.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      })
      response.end('EXTERNAL_REACHED')
    })
    await new Promise<void>((resolve) => externalServer.listen(0, '127.0.0.1', resolve))
    const externalAddress = externalServer.address()
    if (!externalAddress || typeof externalAddress === 'string') throw new Error('External fixture port unavailable')
    externalOrigin = `http://127.0.0.1:${externalAddress.port}`

    const workerBody = `
      const violations = [];
      self.addEventListener('securitypolicyviolation', (event) => {
        violations.push({
          effectiveDirective: event.effectiveDirective,
          blockedURI: event.blockedURI,
        });
      });

      function probeXhr(url) {
        return new Promise((resolve) => {
          try {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', url, true);
            xhr.onload = () => resolve({ blocked: false, status: xhr.status });
            xhr.onerror = () => resolve({ blocked: true, status: xhr.status });
            xhr.onabort = () => resolve({ blocked: true, status: xhr.status });
            xhr.send();
          } catch (error) {
            resolve({ blocked: true, thrown: String(error) });
          }
        });
      }

      async function probeFetch(url) {
        try {
          const response = await fetch(url);
          return { blocked: false, status: response.status };
        } catch (error) {
          return { blocked: true, error: String(error) };
        }
      }

      self.addEventListener('message', async (event) => {
        const externalUrl = event.data.externalUrl;
        const httpsFetch = await probeFetch('https://example.invalid/exfil');
        const externalFetch = await probeFetch(externalUrl);
        const httpsXhr = await probeXhr('https://example.invalid/xhr-exfil');
        const externalXhr = await probeXhr(externalUrl);
        await new Promise((resolve) => setTimeout(resolve, 60));
        self.postMessage({
          started: true,
          httpsFetch,
          externalFetch,
          httpsXhr,
          externalXhr,
          violations,
        });
      });
    `

    const appScript = `
      const pageViolations = [];
      window.addEventListener('securitypolicyviolation', (event) => {
        pageViolations.push({
          effectiveDirective: event.effectiveDirective,
          blockedURI: event.blockedURI,
        });
      });

      function runWorker(scriptPath, options, externalUrl) {
        return new Promise((resolve, reject) => {
          const worker = new Worker(scriptPath, options);
          worker.addEventListener('message', (event) => {
            worker.terminate();
            resolve(event.data);
          });
          worker.addEventListener('error', (event) => {
            worker.terminate();
            reject(new Error(event.message || 'worker error'));
          });
          worker.postMessage({ externalUrl });
        });
      }

      function probeBlobWorker() {
        return new Promise((resolve) => {
          const blob = new Blob(['self.postMessage("blob-started")'], { type: 'text/javascript' });
          const blobUrl = URL.createObjectURL(blob);
          let settled = false;
          const finish = (result) => {
            if (settled) return;
            settled = true;
            URL.revokeObjectURL(blobUrl);
            resolve(result);
          };
          try {
            const worker = new Worker(blobUrl);
            worker.addEventListener('message', () => {
              worker.terminate();
              finish({ blocked: false });
            });
            worker.addEventListener('error', () => {
              worker.terminate();
              finish({ blocked: true, reason: 'error-event' });
            });
            setTimeout(() => {
              worker.terminate();
              finish({ blocked: true, reason: 'no-start' });
            }, 300);
          } catch (error) {
            finish({ blocked: true, reason: String(error) });
          }
        });
      }

      window.runCanvasWorkerCspProbe = async (externalUrl) => {
        const classic = await runWorker('/worker.js', undefined, externalUrl);
        const moduleWorker = await runWorker('/module-worker.mjs', { type: 'module' }, externalUrl);
        const blobWorker = await probeBlobWorker();
        await new Promise((resolve) => setTimeout(resolve, 60));
        return { classic, moduleWorker, blobWorker, pageViolations };
      };
    `

    // Deliberately omit any HTML <meta http-equiv="Content-Security-Policy"> tag:
    // enforcement must come strictly from createCanvasProtocolHeaders() response headers.
    const responses: Record<string, { filePath: string; body: string }> = {
      '/': {
        filePath: 'index.html',
        body: '<!doctype html><html lang="zh-CN"><body><div id="root">Canvas CSP Probe</div><script src="/app.js"></script></body></html>',
      },
      '/app.js': { filePath: 'app.js', body: appScript },
      '/worker.js': { filePath: 'worker.js', body: workerBody },
      '/module-worker.mjs': { filePath: 'module-worker.mjs', body: workerBody },
    }

    appServer = http.createServer((request, response) => {
      const entry = responses[request.url ?? '/']
      if (!entry) {
        response.writeHead(404, createCanvasProtocolHeaders('text/plain; charset=utf-8'))
        response.end()
        return
      }
      response.writeHead(200, createCanvasProtocolHeaders(canvasProtocolMimeType(entry.filePath)))
      response.end(entry.body)
    })
    await new Promise<void>((resolve) => appServer.listen(0, '127.0.0.1', resolve))
    const appAddress = appServer.address()
    if (!appAddress || typeof appAddress === 'string') throw new Error('App fixture port unavailable')
    appOrigin = `http://127.0.0.1:${appAddress.port}`

    browser = await chromium.launch({
      executablePath: process.env.XINGMANG_E2E_CHROMIUM || undefined,
    })
  }, 30_000)

  afterAll(async () => {
    await browser?.close()
    await new Promise<void>((resolve) => appServer ? appServer.close(() => resolve()) : resolve())
    await new Promise<void>((resolve) => externalServer ? externalServer.close(() => resolve()) : resolve())
  })

  it('blocks https:// and external-origin fetch/XMLHttpRequest inside classic and module Workers via response-header CSP alone', async () => {
    externalHits = 0
    const context = await browser.newContext()
    try {
      const page = await context.newPage()
      const consoleErrors: string[] = []
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text())
      })

      await page.goto(`${appOrigin}/`)
      const probe = await page.evaluate(async (externalUrl: string) => {
        const runner = Reflect.get(window, 'runCanvasWorkerCspProbe') as (url: string) => Promise<{
          classic: {
            started: boolean
            httpsFetch: { blocked: boolean }
            externalFetch: { blocked: boolean }
            httpsXhr: { blocked: boolean }
            externalXhr: { blocked: boolean }
            violations: Array<{ effectiveDirective: string; blockedURI: string }>
          }
          moduleWorker: {
            started: boolean
            httpsFetch: { blocked: boolean }
            externalFetch: { blocked: boolean }
            httpsXhr: { blocked: boolean }
            externalXhr: { blocked: boolean }
            violations: Array<{ effectiveDirective: string; blockedURI: string }>
          }
          blobWorker: { blocked: boolean }
          pageViolations: Array<{ effectiveDirective: string; blockedURI: string }>
        }>
        return runner(externalUrl)
      }, `${externalOrigin}/ping`)

      for (const workerResult of [probe.classic, probe.moduleWorker]) {
        expect(workerResult.started).toBe(true)
        expect(workerResult.httpsFetch.blocked).toBe(true)
        expect(workerResult.externalFetch.blocked).toBe(true)
        expect(workerResult.httpsXhr.blocked).toBe(true)
        expect(workerResult.externalXhr.blocked).toBe(true)
      }

      expect(probe.blobWorker.blocked).toBe(true)
      expect(externalHits).toBe(0)

      const allConnectViolations = [
        ...probe.classic.violations,
        ...probe.moduleWorker.violations,
      ].filter((item) => item.effectiveDirective === 'connect-src')
      const combinedLogs = consoleErrors.join('\n')
      expect(
        allConnectViolations.some((item) => item.blockedURI.startsWith('https://example.invalid/'))
        || combinedLogs.includes('https://example.invalid/'),
      ).toBe(true)
      expect(
        allConnectViolations.some((item) => item.blockedURI.startsWith(externalOrigin))
        || combinedLogs.includes(externalOrigin),
      ).toBe(true)
      expect(
        probe.pageViolations.some((item) => item.effectiveDirective === 'worker-src')
        || combinedLogs.includes("worker-src 'self'"),
      ).toBe(true)
    } finally {
      await context.close()
    }
  }, 30_000)
})
