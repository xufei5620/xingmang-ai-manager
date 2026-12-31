// 本机单独跑：node e2e/verify-app-1.0-login-loop.mjs [--rounds 次数] [--fast] [--tools 装着 codex、claude 的目录] [--out 输出目录]
// 真开编译好的 1.0 界面，对着假账号站来回退出、登录。主进程要是整个没了，写明第几遍、点「登录」后多久、退出代码和崩溃位置。
import fs from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'
import { summarizeMinidump } from './minidump-summary.mjs'
import { ensureDisplay, isDirectRun, missingBuildFile, prepareSandbox, signIn } from './verify-app-1.0.mjs'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function readDumps(directory) {
  const names = await fs.readdir(directory, { recursive: true }).catch(() => [])
  return await Promise.all(names.filter((name) => name.endsWith('.dmp')).map(async (name) => {
    try {
      return summarizeMinidump(await fs.readFile(path.join(directory, name)))
    } catch (error) {
      return { code: null, at: error.message, frames: [] }
    }
  }))
}

async function main() {
  const { values } = parseArgs({ options: { rounds: { type: 'string', default: '100' }, fast: { type: 'boolean', default: false }, tools: { type: 'string' }, out: { type: 'string', default: 'output/login-loop' } } })
  const rounds = Number(values.rounds)
  const out = path.resolve(process.cwd(), values.out)
  const dumps = path.join(out, 'dumps')
  await fs.mkdir(dumps, { recursive: true })
  const started = Date.now()
  const lost = []
  let round = 0
  while (round < rounds) {
    const { userData, env } = await prepareSandbox('light')
    env.XINGMANG_LOGIN_LOOP_DUMPS = dumps
    if (values.tools) {
      const tools = path.resolve(process.cwd(), values.tools)
      env.PATH = [process.platform === 'win32' ? tools : path.join(tools, 'bin'), env.PATH].join(path.delimiter)
    }
    const args = [path.join(projectRoot, 'e2e', 'login-loop-entry.cjs'), `--user-data-dir=${userData}`]
    if (process.platform === 'linux' && process.getuid?.() === 0) args.push('--no-sandbox')
    const application = await electron.launch({ cwd: projectRoot, args, env, timeout: 60_000 })
    let clickedAt = 0
    let step = '打开'
    let exit = null
    const gone = new Promise((resolve) => {
      application.process().once('exit', (code, signal) => {
        exit = { code, signal, step, sinceLogin: clickedAt ? Date.now() - clickedAt : null }
        resolve()
      })
    })
    const page = await application.firstWindow({ timeout: 60_000 })
    try {
      await signIn(page)
      for (; round < rounds; round += 1) {
        // 停留长短不一：刚进首页就退、对话工具读到一半、都读完了各轮到一些。
        await page.waitForTimeout(values.fast ? [100, 700][round % 2] : [200, 900, 2_500, 6_000][round % 4])
        step = '退出登录'
        await page.locator('.xm-account-row .account').click({ timeout: 20_000 })
        await page.getByRole('menuitem', { name: '退出登录' }).click({ timeout: 20_000 })
        const confirm = page.getByRole('dialog').getByRole('button', { name: '退出登录' })
        await Promise.race([
          page.getByRole('heading', { name: '登录星芒 AI' }).waitFor({ timeout: 30_000 }),
          confirm.waitFor({ timeout: 30_000 }).then(() => confirm.click()).catch(() => undefined),
        ])
        await page.getByRole('heading', { name: '登录星芒 AI' }).waitFor({ timeout: 30_000 })
        await page.waitForTimeout(values.fast ? 0 : [0, 1_500, 5_000][round % 3])
        step = '登录'
        clickedAt = Date.now()
        await signIn(page)
        step = '首页'
        if ((round + 1) % 10 === 0) console.log(`第 ${round + 1} 遍，窗口还在，已用 ${Math.round((Date.now() - started) / 1000)} 秒`)
      }
      await application.evaluate(({ app }) => app.exit(0)).catch(() => undefined)
      await Promise.race([gone, new Promise((resolve) => { setTimeout(resolve, 15_000).unref() })])
    } catch (error) {
      await Promise.race([gone, new Promise((resolve) => { setTimeout(resolve, 5_000).unref() })])
      if (!exit) {
        console.log(`第 ${round + 1} 遍，${step} 没走通，软件还开着：${String(error.message).split('\n')[0]}`)
        await page.screenshot({ path: path.join(out, `stuck-${round + 1}.png`) }).catch(() => undefined)
        application.process().kill()
      } else {
        const crashes = await readDumps(dumps)
        const entry = { round: round + 1, ...exit, code: exit.code === null ? null : `0x${(exit.code >>> 0).toString(16)}`, crashes }
        lost.push(entry)
        console.log(`第 ${round + 1} 遍，${exit.step} 时软件没了：${JSON.stringify(entry)}`)
        await fs.rename(dumps, path.join(out, `dumps-${round + 1}`)).catch(() => undefined)
        await fs.mkdir(dumps, { recursive: true })
      }
      round += 1
    }
  }
  console.log(`一共 ${rounds} 遍，软件没了 ${lost.length} 次，用了 ${Math.round((Date.now() - started) / 1000)} 秒`)
  await fs.writeFile(path.join(out, 'lost.json'), `${JSON.stringify(lost, null, 2)}\n`)
  if (lost.length) process.exitCode = 1
}

if (isDirectRun(import.meta.url)) {
  const missing = missingBuildFile()
  if (missing) {
    console.error(`没找到 ${missing}：先跑一次 npm run compile。`)
    process.exitCode = 2
  } else {
    ensureDisplay()
    await main()
  }
}
