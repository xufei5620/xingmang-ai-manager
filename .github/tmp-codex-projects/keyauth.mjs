// 临时：照星芒的写法写一份用密钥的配置（假密钥、本机假地址），核完就删
import fs from 'node:fs'
import path from 'node:path'
const [home] = process.argv.slice(2)
fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'probe-not-a-real-key' }, null, 2))
fs.writeFileSync(path.join(home, 'config.toml'), [
  'model_provider = "XingmangAI"',
  'model = "gpt-5.5"',
  '',
  '[model_providers.XingmangAI]',
  'name = "XingmangAI"',
  'base_url = "http://127.0.0.1:18080/v1"',
  'wire_api = "responses"',
  'requires_openai_auth = true',
  '',
].join('\n'))
console.log('AUTH key written')
