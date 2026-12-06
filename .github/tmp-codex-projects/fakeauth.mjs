// 临时：写一份假的 ChatGPT 登录（假令牌，签名是假的，只在临时机器上），核完就删
import fs from 'node:fs'
import path from 'node:path'
const [home] = process.argv.slice(2)
function b64(o) { return Buffer.from(JSON.stringify(o)).toString('base64url') }
const now = Math.floor(Date.now() / 1000)
const auth = { chatgpt_plan_type: 'plus', chatgpt_user_id: 'user-probe0000000000000001', chatgpt_account_id: '00000000-0000-4000-8000-000000000001', user_id: 'user-probe0000000000000001' }
const claims = { email: 'probe@example.invalid', email_verified: true, exp: now + 86400 * 30, iat: now, 'https://api.openai.com/auth': auth, 'https://api.openai.com/profile': { email: 'probe@example.invalid', email_verified: true } }
const jwt = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.${Buffer.from('probe-signature').toString('base64url')}`
fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: jwt, access_token: jwt, refresh_token: 'probe-refresh', account_id: auth.chatgpt_account_id }, last_refresh: new Date().toISOString() }, null, 2))
fs.writeFileSync(path.join(home, 'config.toml'), '')
console.log('AUTH chatgpt(fake) written')
