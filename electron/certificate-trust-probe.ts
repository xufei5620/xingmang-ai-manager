/**
 * 检查页「安全证书」一项：这台电脑有没有被换过网页证书，星芒替工具开的
 * 「也信任这台电脑的证书」那扇门开没开、没开是因为什么（system-certificate-trust.ts）。
 *
 * 「星芒 AI 网络」一项走 Chromium，本来就信这台电脑的证书库，公司证书下永远是绿的，
 * 看不出工具那一侧的情况。所以这里用电脑上跑工具的那个 Node.js 起两次 `node -e`，
 * 只做 TLS 握手连当前账号的状态地址：一次只用 Node 自带的根证书，一次带上
 * NODE_USE_SYSTEM_CA=1，两次结果一对就知道是哪种情况。
 */
import { nodeReadsSystemCertificates, systemCertificateTrustVariable } from './system-certificate-trust'
import { uiPageNames } from './ui-page-names'

/** 一次握手的结果：连上了、证书不认、别的原因（连不上、超时、认不出输出）。 */
export type NodeTlsOutcome = 'ok' | 'cert' | 'other'

export interface NodeTlsProbeResult {
  outcome: NodeTlsOutcome
  /** 脚本自己报的 process.version；认不出输出时为 null。 */
  version: string | null
}

export type CertificateTrustVerdict =
  | 'direct'
  | 'systemTrusted'
  | 'outdatedNode'
  | 'untrusted'
  | 'elevated'
  | 'unknown'

/** 脚本里自己的握手时限；外层 runCommand 的时限要比它宽一点，好让脚本先报出 other。 */
export const nodeTlsProbeTimeoutMs = 5_000

/**
 * Chain-of-trust failures an intercepting root produces. Name mismatches and
 * expired certificates are deliberately absent: trusting the operating
 * system's store cannot fix either, so they must not be read as "a company
 * certificate the switch would cure".
 */
const certificateErrorCodes = [
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_UNTRUSTED',
]

/**
 * The script only ever prints one fixed marker plus process.version, never an
 * upstream error message or certificate field, so nothing from the network
 * reaches the report. Host and port arrive as argv, not interpolated into the
 * source. It only completes a handshake: no request line, no headers, no Key,
 * and a TLS socket cannot be redirected anywhere else. `require('tls')` without
 * the `node:` prefix and no optional catch binding keep it parseable by the
 * old Node versions this check exists to diagnose.
 */
export function buildNodeTlsProbeScript(): string {
  return [
    "var tls=require('tls'),net=require('net')",
    'var host=process.argv[1],port=Number(process.argv[2])',
    `var certCodes=${JSON.stringify(certificateErrorCodes)}`,
    'var done=false,socket=null',
    'function finish(marker){if(done)return;done=true;process.stdout.write(marker+" "+process.version+"\\n");try{if(socket)socket.destroy()}catch(e){}process.exit(0)}',
    'try{socket=tls.connect({host:host,port:port,servername:net.isIP(host)?undefined:host},function(){finish(socket.authorized?"ok":"cert")})}catch(e){finish("other")}',
    `if(socket){socket.setTimeout(${nodeTlsProbeTimeoutMs},function(){finish("other")});socket.on("error",function(e){finish(e&&certCodes.indexOf(e.code)>=0?"cert":"other")})}`,
  ].join(';')
}

/** 只认脚本自己那一行；其余任何输出（Node 的警告、被改过的 node）一律当 other。 */
export function parseNodeTlsProbeOutput(stdout: string): NodeTlsProbeResult {
  const match = stdout.trim().split(/\r?\n/)[0]?.match(/^(ok|cert|other) (v\d+\.\d+\.\d+)$/)
  if (!match) return { outcome: 'other', version: null }
  return { outcome: match[1] as NodeTlsOutcome, version: match[2] }
}

/**
 * 两次握手用的环境。只用自带根证书的那次要把这个开关（任何大小写）去掉；带开关的
 * 那次强制为 1——要问的是「开了它能不能连」，不是用户自己设了什么。
 */
export function nodeTlsProbeEnvironment(env: NodeJS.ProcessEnv, useSystemRoots: boolean): NodeJS.ProcessEnv {
  const key = systemCertificateTrustVariable.toLowerCase()
  const result: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    if (name.toLowerCase() !== key) result[name] = value
  }
  if (useSystemRoots) result[systemCertificateTrustVariable] = '1'
  return result
}

export function certificateTrustVerdict(input: {
  defaultRoots: NodeTlsOutcome
  systemRoots: NodeTlsOutcome
  nodeVersion: string | null | undefined
}): Exclude<CertificateTrustVerdict, 'elevated'> {
  if (input.defaultRoots === 'ok') return 'direct'
  if (input.defaultRoots === 'cert' && input.systemRoots === 'ok') return 'systemTrusted'
  if (input.defaultRoots === 'cert' && input.systemRoots === 'cert') {
    return nodeReadsSystemCertificates(input.nodeVersion) === false ? 'outdatedNode' : 'untrusted'
  }
  // 连不上、超时这类跟证书无关的失败，这一项判断不了，交给「星芒 AI 网络」那一项去说。
  return 'unknown'
}

export const certificateTrustSummaries: Readonly<Record<CertificateTrustVerdict, string>> = {
  direct: '工具使用自带的证书即可连接星芒服务，本机未更换网页证书。',
  systemTrusted: '本机安装了公司或安全软件的证书。星芒已让安装工具的过程和从星芒打开的工具信任该证书，可正常使用。',
  get outdatedNode() { return `本机安装了公司或安全软件的证书，但电脑上的 Node.js 版本过旧，无法识别该证书。${uiPageNames().checkItems.updateNode}。` },
  untrusted: '连接星芒时收到的证书并非星芒的证书，通常是网络中有设备在拦截（常见于运营商、公司或学校网络）。请更换网络（如手机热点）后重新检查；如使用公司或学校网络，请联系网络管理员。',
  elevated: '星芒当前以管理员身份运行，此时不允许工具信任电脑上另行安装的证书。请关闭星芒后直接双击正常打开。',
  unknown: '本次未能直接连接星芒服务，无法判断证书情况。如工具使用正常，无需处理。',
}

/** 同一次检查里「星芒 AI 网络」也失败时，不重复怪罪证书，先让用户看网络那一项。 */
export const certificateTrustNetworkFailedSummary = '工具连接星芒服务时证书不匹配，请先查看上方「星芒 AI 网络」一项。'
