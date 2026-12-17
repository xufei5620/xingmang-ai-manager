// 临时：用谷歌眼下最新的 agy 核 0.2.27 写的那份设置还管不管用（设置文件接网关、四行菜单、编排器、内置生图）。
// 只连本机假网关，不碰中转。核完就删（docs/COLLABORATION.md「一次性探测工作流」）。
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildAntigravityModelMenu, type AntigravityGatewayEnvironment } from '../electron/antigravity-gateway'
import { antigravityConfigFilePath, planAntigravityConfigWrite } from '../electron/antigravity-config-file'
import { groupModels, startFakeGateway, summarize } from './fake-gateway'

const port = 18080
const agy = process.argv[2]
const work = path.join(os.tmpdir(), 'agy-latest-work')

function run(executable: string, argv: string[], timeoutMs: number): Promise<{ code: unknown, out: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {}
    for (const [name, value] of Object.entries(process.env)) {
      if (!/^(AGY_|GEMINI_|GOOGLE_)/i.test(name)) env[name] = value
    }
    execFile(executable, argv, { cwd: work, env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? error.signal ?? 'error') : 0, out: `${String(stdout)}\n${String(stderr)}` })
    })
  })
}

function head(text: string, lines: number, width = 220): string {
  return text.split(/\r?\n/).filter((line) => line.trim()).slice(0, lines).map((line) => line.slice(0, width)).join('\n')
}

function section(title: string): void {
  console.log(`\n================ ${title} ================`)
}

async function main(): Promise<void> {
  fs.mkdirSync(work, { recursive: true })
  const fake = startFakeGateway(port, path.join(os.tmpdir(), 'agy-latest-requests.jsonl'))
  const menu = buildAntigravityModelMenu(groupModels)
  const environment: AntigravityGatewayEnvironment = {
    AGY_LLM_GATEWAY_URL: `http://127.0.0.1:${port}`,
    AGY_LLM_GATEWAY_API_KEY: 'probe-fake-key-12345678',
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
    AGY_LLM_GATEWAY_MODELS: menu.join(','),
  }
  const configPath = antigravityConfigFilePath(os.homedir(), process.platform)
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const content = planAntigravityConfigWrite(null, environment)
  if (!content) throw new Error('nothing to write')
  fs.writeFileSync(configPath, content)
  console.log('menu written by 0.2.27 code:', menu.join(', '))
  console.log('config.json written by 0.2.27 code:\n' + content.replace(/probe-fake-key-12345678/g, '<fake>'))

  section('agy --version / --help')
  console.log(head((await run(agy, ['--version'], 30_000)).out, 5))
  const help = await run(agy, ['--help'], 30_000)
  console.log(head(help.out, 80))

  section('agy models')
  fake.setTag('models')
  const models = await run(agy, ['models'], 60_000)
  console.log(`exit ${String(models.code)}\n${head(models.out, 40)}`)
  console.log(`  requests: ${summarize(fake.records, 'models')}`)

  section('chat: agy -p pong (default model)')
  fake.setTag('chat')
  const chat = await run(agy, ['-p', 'Reply with the single word pong', '--print-timeout', '90s'], 120_000)
  console.log(`exit ${String(chat.code)}: ${head(chat.out, 6)}`)
  console.log(`  requests: ${summarize(fake.records, 'chat')}`)

  for (const model of ['gemini-4-carbon', 'gemini-pro-orchestrator']) {
    section(`chat with --model ${model}`)
    fake.setTag(`model-${model}`)
    const picked = await run(agy, ['-p', 'Reply with the single word pong', '--model', model, '--print-timeout', '90s'], 120_000)
    console.log(`exit ${String(picked.code)}: ${head(picked.out, 6)}`)
    console.log(`  requests: ${summarize(fake.records, `model-${model}`)}`)
  }

  section('built-in image generation')
  fake.setTag('image')
  const image = await run(agy, ['-p', '用内置生图生成一张红苹果的图片', '--dangerously-skip-permissions', '--print-timeout', '150s', '--output-format', 'stream-json'], 200_000)
  console.log(`exit ${String(image.code)}`)
  const interesting = image.out.split(/\r?\n/).filter((line) => /generate_image|image|error|Error|no image/i.test(line)).map((line) => line.slice(0, 400))
  console.log(interesting.slice(0, 25).join('\n'))
  console.log(`  requests: ${summarize(fake.records, 'image')}`)

  section('config.json after the runs (does agy rewrite it?)')
  console.log(fs.readFileSync(configPath, 'utf8').replace(/probe-fake-key-12345678/g, '<fake>').slice(0, 2000))

  section('every request')
  for (const record of fake.records) console.log(JSON.stringify(record))
  fake.close()
}

main().then(() => setTimeout(() => process.exit(0), 500), (error: unknown) => {
  console.error('probe failed', error)
  process.exit(1)
})
