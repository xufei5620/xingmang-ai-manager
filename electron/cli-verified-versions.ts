// Zero Node dependency, same as catalog.ts and relay-sites.ts -- the advice
// this module builds is carried into the renderer through ipc-contract.ts's
// type re-exports (I6). Pulling in any node:* module here would make Vite try
// to bundle it for the browser.
//
// 为什么存在这份名单(N1):本产品把四个 CLI 的 base URL 全部指向自家中转,
// 而这些 CLI 每周发版,针对第三方 base URL 的回归是反复出现的——Claude Code
// 官方 changelog 里就有两次「指向网关时每个请求都 400」。用户一更新就整条
// 链路不可用,他的感受是「星芒坏了」,客服也看不出他装的是哪个版本。
// 所以安装与更新默认装这里的推荐版本,而不是永远装 latest。
import type { ProviderId } from './catalog'
import { isNewerVersion } from './versions'

export interface VerifiedCliRelease {
  /** 精确版本号,必须是 npm 上真实存在的版本。 */
  version: string
  /** 验证日期 YYYY-MM-DD,写进文档与 PR,方便判断名单有多旧。 */
  verifiedAt: string
  /**
   * 验证过的中转站点 id(relay-sites.ts 的 RelaySite.id)。双站点是有意做成
   * 用户无感的,所以这个维度只存在于数据与文档里,永远不出现在界面文案上。
   * 空数组 = 尚未在任何站点实测,只是按上游 changelog 推断。
   */
  verifiedSites: readonly string[]
  /** 中文备注,说明为什么选它。 */
  note: string
  /**
   * 给客户看的一句话:换到这一版,他会碰到的哪个现象好了。note 是写给开发的
   * (npm、网关、400 满篇),小白看不出这次更新和自己有没有关系,怕「更新完
   * 更糟」就一直不点——推荐版本专门修掉的那些「每次提问都失败」他们就一直碰到。
   * 只写客户碰得到的现象,不写技术词、站点名;可以不填,不填界面就只写版本号。
   */
  userNote?: string
}

export interface BlockedCliVersionRange {
  /** 首个受影响版本(含)。 */
  introduced: string
  /** 首个修复版本(不含);null = 上游尚未修复。 */
  fixed: string | null
  /** 中文原因,直接展示给用户:只写客户碰得到的现象,不写状态码、中转这类词。 */
  reason: string
  /**
   * 只影响这些站点时列出站点 id;缺省 = 所有站点。绝大多数上游回归打的是
   * 「第三方 base URL」这一整类,与站点无关,所以缺省才是常态。
   */
  sites?: readonly string[]
}

export interface CliVersionCompatibility {
  /** 推荐安装的版本;null = 该工具还没有名单,安装继续走 latest(旧行为)。 */
  recommended: VerifiedCliRelease | null
  blocked: readonly BlockedCliVersionRange[]
}

/**
 * 维护说明见 docs/CLI-VERIFIED-VERSIONS.md。首版只维护 Claude Code,
 * 2026-09-21 扩到 Codex 与 Gemini —— 扩它们的直接原因是 Codex 0.155.0
 * 那次回归:那两天点过「更新」的客户装到的就是它,而名单管不到 Codex。
 * 2026-09-30 扩到 Grok:它两周发了十几版,而接当前账号的几项配置(出图地址、型号
 * 名单、标题用的型号)都挂在它的配置键名上,哪一版改了键名,Key 就会悄悄发去 xAI 官方。
 * Grok 在 Windows 上装 xAI 签名的原生包,以 xAI stable 为上限(resolveGrokInstallVersion),先从星芒存储桶下;
 * macOS 与 Linux 只问 npm(2026-10-14 起 Mac 不再先问 x.ai)。
 */
export const cliVerifiedVersions: Record<ProviderId, CliVersionCompatibility> = {
  claude: {
    recommended: {
      version: '2.1.347',
      verifiedAt: '2026-12-15',
      verifiedSites: ['solov'],
      note: '当前 npm latest(2026-12-14 发布;12-15 合并前 latest 从 2.1.346 走到 2.1.347,同一个 PR 改钉);2.1.347 逐条读过,和接中转有关的:中转回 403(比如余额不够)时不再叫人 /login,只显示中转原话(沙箱交互里 2.1.346 在前面加「Please run /login」,-p 加「Failed to authenticate.」);网关回说不清原因的 400 时只原样重发一次、再关掉可选功能重发,一直 400 时每个型号从 6 次减到 4 次,报出的中转原话和退出码不变;TLS 不再信任没标成 CA 的根证书和中间证书(沙箱里这种根 2.1.347 报 INVALID_PURPOSE,Node 本来就同样拒,v1 老根和正常的根照常连上,所以只会在 npm 本来也连不上的电脑上出现);自定义地址等第一段回复的时限改成整 5 分钟;Windows 上装着 Astrill VPN 时启动崩溃、文件夹在看不见的资源管理器窗口里打开这两处修好;Mac 上 2.1.346 带来的沙箱命令启动慢修好(要写通配 Read 拒绝规则才碰得到,我们不写);两条 breaking 碰不到我们:设了 CLAUDE_CONFIG_DIR 就不读 ~/.claude 的说明(星芒打开工具时本来就去掉这个变量)、Bash allow 规则不再管 xargs 跑的命令(我们用 bypassPermissions、不写 allow);其余是 VS Code 面板、自建 runner、Bedrock / Vertex / Foundry、插件与 mod;沙箱(2.1.346 一起重跑当对照,除上面几处外逐项相同):-p hi 拿到回复、只带 Authorization,请求体字段、请求头名与 beta 头一样,12 个工具含工具搜索与 1 个延迟占位,假接口对工具搜索回 400 时试三次、第四次不带它(21 个工具)照常回复,只拒 context_management 时两版都去掉它重发一次拿到回复,一直回 503 时两版都发 12 次(主型号 1 次、备用型号 11 次)后报出原话,haiku 别名仍发 claude-haiku-5-5,主型号回 503 时换到备用型号,prompt 钩子放行、拦下、结构化输出被 400 拒三种结果一样,换一把密钥后 -p --continue 照常接着聊,-p /context 两版分母都是 400k,tmux 交互五屏除信任文件夹那屏多一句「Files here can run code and change settings without asking.」外相同,plugin list --json(含 --available)字段一样;install.cjs、包里文件列表与 2.1.346 逐字相同;2026-12-15 cli-relay-probe 用 Claude 分组的巡检 Key 在 solov(xm.solov.cc)上真跑 2.1.347 通过,结构化输出也收,solov-api 按 11-09 的决定不测。此前 2.1.346(2026-12-11 发布,12-13 改钉过、没合;#2237 原先钉的 2.1.337 也没合):2.1.339～2.1.346 逐条读过(npm 上没有 2.1.338、2.1.342～2.1.344),和接中转有关的:经网关的请求在 metadata.user_id 那段 JSON 里多一项 cc_entrypoint(2.1.346,-p 时是 sdk-cli,CLAUDE_CODE_ATTRIBUTION_HEADER=0 可去掉,其余三项不变)、网关有自己型号名时接着聊丢思考和提示缓存修好(2.1.346)、经 ANTHROPIC_BASE_URL 接着聊换成别的型号 ID 修好(2.1.345)、子代理状态行经代理省 token(2.1.345)、新加 customHeadersHelper(2.1.341,我们不用)、接着聊别的账号的对话前在终端先问(2.1.339)、-p 接着聊别的账号或密钥的对话前停下(2.1.341,逐步放开;星芒自己不起 -p 也不接着聊)、Windows 上 Bash 的反斜杠改成跟 Git Bash 一样(2.1.340,随包技能里没有连写两个反斜杠的命令,我们也不装 PreToolUse 钩子)、npm 在 Node 18/20 上装成 2.1.197 修好(2.1.345,我们钉具体版本、随包 Node 24);其余是 Bedrock / Vertex / Foundry、企业网关与自建 runner、VS Code 面板、插件与 mod;-p /context 的分母从 1m 改成自动压缩窗口 400k:窗口本身 2.1.334 起就是 400k(经第三方地址时默认开,/autocompact 两版都写 auto 400k),已经超过 400k 的对话两版都提到 1m 不压,一路涨到 1m 附近两版都压,行为没变,只是显示;沙箱(2.1.337 一起重跑当对照,逐项相同,只差交互里随机的结束语和一处提示的大小写):-p hi 拿到回复、只带 Authorization,请求体字段、请求头名与 beta 头一样,12 个工具含工具搜索与 1 个延迟占位,假接口对工具搜索回 400 时试三次、第四次不带它(21 个工具)照常回复,对每个请求都回 400 时两版都发 6 次后报出中转原话、退出码 1,一直回 503 时两版一样重试,haiku 别名仍发 claude-haiku-5-5,主型号回 503 时换到备用型号,prompt 钩子放行、拦下、结构化输出被 400 拒三种结果一样,换一把密钥后 -p --continue 和交互 --continue 都照常接着聊、没有出现换账号的提示,tmux 交互(选配色、安全须知、信任文件夹、主界面、答一句)逐屏相同,plugin list --json(含 --available)字段一样;install.cjs、包里文件列表与 2.1.337 逐字相同;2026-12-13 cli-relay-probe 用 Claude 分组的巡检 Key 在 solov(xm.solov.cc)上真跑 2.1.346 通过,结构化输出也收,solov-api 按 11-09 的决定不测。此前 2.1.337(12-07 巡检钉过、没合):2.1.334～2.1.337 逐条读过,和接中转有关的:网关把出错改写成不认识的 400 / 422 时先原样重发一次、再去掉之前的思考重发(2.1.334)、型号不接受关思考时去掉这项重发(2.1.334)、网关型号名单里 display_name 为 null 时 /model 不再整列为空(2.1.335)、/model 不再列已退役型号(正在用的除外,2.1.336,我们写的是具体型号)、2.1.333 起 --allowedTools / --tools 写旧工具名就拒启的回归修好(2.1.337,我们不传这两个参数)、-p 在 auto 模式核不了时以出错结束(2.1.337,我们用 bypassPermissions);其余是企业管理控制台、Bedrock / Agent Platform / Foundry、VS Code 面板、插件与 mod 的改动;沙箱(2.1.333 一起重跑当对照,逐项相同,只差交互里随机的结束语):-p hi 拿到回复、只带 Authorization,请求体字段、请求头名与 beta 头一样,12 个工具含工具搜索与 1 个延迟占位,假接口对工具搜索回 400 时试三次、第四次不带它(21 个工具)照常回复,假接口对每个请求都回 400 时两版都发 6 次后报出中转原话、退出码 1,haiku 别名仍发 claude-haiku-5-5,/context 仍是 1M,主型号回 503 时换到备用型号,tmux 交互(选配色、安全须知、信任文件夹、主界面、答一句)逐屏相同,plugin list --json(含 --available)两版逐字相同;install.cjs、包里文件列表与 2.1.333 逐字相同;2026-12-07 cli-relay-probe 用 Claude 分组的巡检 Key 在 solov(xm.solov.cc)上真跑 2.1.337 通过(结构化输出那一项报「没测出」,本地核过钩子日志写法没变,见文档)。此前 2.1.333:有的代理后面流式回复以解压错误收尾、网关回 400 时把图片或 PDF 整个请求原样引回来会卡住这两处修好,另加网关 429 的 spend_limit_reached 错误码,2026-12-01 在 solov 上实测通过;此前 2.1.331～2.1.332 逐条读过,没有一条写成网关回归,补了几处:代理或网关截断、弄坏压缩响应时这一轮用一句话结束,不再报 ZlibError(2.1.332),新加 CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION 可要求不压缩(2.1.331)、代理限请求大小时长对话与 /compact 一直 413 能恢复(2.1.332)、--model default 与 Default 选项在该型号不可用时退到旧一档(2.1.332,我们写的是具体型号,不受影响);Bedrock / Agent Platform / Foundry 的别名改动、Claude Desktop 的 Code 标签页忽略非 claude 开头型号都不涉及命令行;沙箱本地假接口(2.1.330 一起重跑当对照,逐项相同):-p hi 拿到回复、只带 Authorization,请求体字段与 beta 头一样,假接口对工具搜索回 400 时试三次后重发一次不带它的请求照常回复,haiku 别名仍发 claude-haiku-5-5,claude-fable-5-1 原样发出,/context 仍是 1M,主型号回 503 时换到备用型号,交互首屏(信任提示、主界面、答一句)逐字相同;install.cjs 与 2.1.330 逐字相同;2026-11-30 cli-relay-probe 用 Claude 分组的巡检 Key 在 solov(xm.solov.cc)上真跑通过,结构化输出也收,solov-api 按 11-09 的决定不测',
      userNote: '已改善网络不稳定时长对话无法继续的问题，回复中断时的提示也更清楚',
    },
    blocked: [
      {
        introduced: '2.1.265',
        fixed: '2.1.268',
        reason: '该版本每次提问均会失败，请更换为推荐版本',
      },
      {
        introduced: '2.1.275',
        fixed: '2.1.277',
        reason: '该版本每次提问均会失败，请更换为推荐版本',
      },
      {
        introduced: '2.1.304',
        fixed: '2.1.305',
        reason: '该版本在部分情况下每次提问均会失败，请更换为推荐版本',
      },
    ],
  },
  codex: {
    recommended: {
      version: '0.177.4',
      verifiedAt: '2026-12-14',
      verifiedSites: ['solov'],
      note: '当前 npm latest(2026-12-12 发布),是 0.177.3 的补丁版,只多一个提交(#67501):输入框预测建议不再沿用上一轮的访问资格、去掉 thread/sample 与请求前的那道核对,改的是 ChatGPT 登录的桌面端那一路;随包型号名单 rust-v0.177.4 与 rust-v0.177.3 逐字相同(sha256 46a084eb… 不变),openai_models.rs 没动,只换 tag 与提交号;没有一条改自定义 model_providers 的 base_url / wire_api / requires_openai_auth / auth.json 的读法;沙箱本地假接口(0.177.3 一起重跑当对照):debug models 两版都是 15 个型号、逐字相同,exec 与 --no-daemon exec 用 gpt-6.2-sol、gpt-6.1-sol 拿到回复,请求头名、x-codex-exclude 两个头的值、请求体字段两版相同;app-server 走到 turn/completed;手机遥控的 collaborationMode 回显与 turn/start additionalContext 在 gpt-6.2-sol、gpt-5.5 上照旧;tmux 第一屏相同;2026-12-14 cli-relay-probe 在 solov(xm.solov.cc)上默认型号、gpt-6.3-astra「持续」与 Max 档都真跑通过,网页搜索也接得住,solov-api 按 11-09 的决定不测',
      userNote: '新增 GPT-6.3 Astra 型号，可选用「持续」推理强度处理长时间运行的任务',
    },
    blocked: [
      {
        introduced: '0.155.0',
        fixed: '0.155.1',
        reason: '该版本提问时经常被拒绝，请更换为推荐版本',
      },
    ],
  },
  grok: {
    recommended: {
      version: '1.0.112',
      verifiedAt: '2026-12-14',
      verifiedSites: [],
      note: '当前 npm latest 与 xAI stable;没有可读的变更记录(程序里的更新记录从 x.ai 取,沙箱连不上),本地假接口上与 1.0.92 对照重核出图地址、型号名单、标题型号、视频工具关着、钩子、装插件 --trust 与扩展页用到的 plugin / mcp 命令,逐条相同,主链路冒烟两版发出去的请求一样;npm 安装脚本新多一个 gork 别名(~/.grok/bin/gork),星芒 Linux / macOS 的安装校验照常通过,卸载时它会留下;Windows 包在 xAI 公开下载目录里两种芯片都有(storage.googleapis.com 那份,沙箱能下),windows-latest 上实跑钩子四种电脑都照常写出提醒事件;星芒存储桶里没有这一版时照旧从 xAI 下载',
      userNote: '已更新至官方最新稳定版，出图、生成标题仍使用当前账号',
    },
    blocked: [],
  },
  gemini: {
    recommended: {
      version: '0.62.0',
      verifiedAt: '2026-10-05',
      verifiedSites: [],
      note: '当前 npm latest;0.61.0 起不再把名字以 flash 结尾的自选型号换成 gemini-3.5-flash,但会把恰好叫 gemini-3.5-flash / gemini-3-flash / gemini-3.1-flash-lite 的型号改发成 3.8-flash / 3.5-flash-lite;0.62.0 的 DEFAULT_MODEL_CONFIGS 与出网改名函数和 0.61.0 逐字相同',
      userNote: '自己选的型号不会再被悄悄换成别的，菜单里新出的几个型号也照样走当前账号',
    },
    blocked: [],
  },
}

// 已装版本可能是 "2.1.277 (Claude Code)" 这样的整行输出,也可能是一句
// 无法解析的错误文案。isNewerVersion 对解析不出来的输入两个方向都返回
// false,所以「同版本」必须先确认它真的含版本号,否则一行乱码会被判成
// 「正在用推荐版本」。
function containsComparableVersion(value: string | null): value is string {
  return typeof value === 'string' && /\bv?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/.test(value)
}

function appliesToSite(range: BlockedCliVersionRange, siteId: string | null | undefined): boolean {
  if (!range.sites) return true
  return typeof siteId === 'string' && range.sites.includes(siteId)
}

/** 判断 version 是否落在 [introduced, fixed) 区间内。 */
export function versionInBlockedRange(version: string, range: BlockedCliVersionRange): boolean {
  if (isNewerVersion(version, range.introduced)) return false
  if (!range.fixed) return true
  return isNewerVersion(version, range.fixed)
}

/** 已装版本命中的第一个不兼容区间;没有命中返回 null。不抛错。 */
export function findBlockedCliVersion(
  provider: ProviderId,
  version: string | null,
  siteId?: string | null,
  list: Record<ProviderId, CliVersionCompatibility> = cliVerifiedVersions,
): BlockedCliVersionRange | null {
  if (!containsComparableVersion(version)) return null
  for (const range of list[provider].blocked) {
    if (!appliesToSite(range, siteId)) continue
    if (versionInBlockedRange(version, range)) return range
  }
  return null
}

export interface CliInstallVersionOptions {
  /** 调用方点名的版本(回滚按钮),优先级最高。 */
  requested?: string | null
  /** 用户在设置里打开了「总是安装最新版」。 */
  alwaysLatest?: boolean
  list?: Record<ProviderId, CliVersionCompatibility>
}

export interface CliInstallVersionChoice {
  /** 传给 npm 的版本,'latest' 表示不钉版本。 */
  version: string
  /** requested = 用户点名;recommended = 名单;latest = 没有名单或用户选择跟随最新。 */
  source: 'requested' | 'recommended' | 'latest'
}

/**
 * 决定这次安装装哪个版本。缺省(用户没点名、没开「总是最新」)走名单里的推荐
 * 版本——这是 N1 有意做的默认行为变更;名单为空的工具行为与从前一致。
 */
export function resolveCliInstallVersion(
  provider: ProviderId,
  options: CliInstallVersionOptions = {},
): CliInstallVersionChoice {
  const list = options.list ?? cliVerifiedVersions
  const requested = typeof options.requested === 'string' ? options.requested.trim() : ''
  if (requested) return { version: requested, source: 'requested' }
  if (options.alwaysLatest) return { version: 'latest', source: 'latest' }
  const recommended = list[provider].recommended
  return recommended
    ? { version: recommended.version, source: 'recommended' }
    : { version: 'latest', source: 'latest' }
}

/** 渲染层展示用的版本建议。全部字段都可直接上屏,不含站点信息。 */
export interface CliVersionAdvice {
  recommendedVersion: string | null
  /** 已装版本落在不兼容区间时的中文说明;null = 没有已知问题。 */
  blockedReason: string | null
  /** 已装版本就是推荐版本。未安装或没有名单时为 false。 */
  onRecommended: boolean
  /**
   * 下一次安装/更新会被名单钉在 recommendedVersion 上(有名单且用户没开
   * 「总是安装最新版」)。开了开关的用户仍然要看到不兼容提示,但不该被
   * 一行「推荐 x.y.z」反复劝说,所以展示与「有没有更新」都看这个字段。
   */
  pinned: boolean
  /** 可以一键切到推荐版本。 */
  rollbackAvailable: boolean
  /**
   * 推荐版本比已装版本新——界面据此说「更新到」还是「回到」。两种情形都
   * 真实存在:撞上 blocked 区间的用户要往前走到修复版(Codex 0.155.0 →
   * 0.155.1),而跟着 npm latest 跑到推荐版本前面的用户才是真的退回来。
   * 界面原先一律写「回到」,前一种情形就把用户指反了方向。缺省(未安装、
   * 没名单、版本号读不出来)保持旧文案。
   */
  recommendedIsNewer?: boolean
  /**
   * 点「更新」会换到的推荐版本修了什么,给客户看的一句话(VerifiedCliRelease
   * 的 userNote)。只在推荐版本比已装的新、且更新确实会装它(pinned)时才带:
   * 跟随最新版的用户点更新装的是 npm latest,这句话说的就不是他要装的那一版。
   */
  recommendedNote?: string
}

export function buildCliVersionAdvice(
  provider: ProviderId,
  installedVersion: string | null,
  options: {
    siteId?: string | null
    alwaysLatest?: boolean
    list?: Record<ProviderId, CliVersionCompatibility>
  } = {},
): CliVersionAdvice {
  const list = options.list ?? cliVerifiedVersions
  const release = list[provider].recommended
  const recommended = release?.version ?? null
  const blocked = findBlockedCliVersion(provider, installedVersion, options.siteId, list)
  const comparable = containsComparableVersion(installedVersion)
  const onRecommended = Boolean(
    recommended
    && comparable
    && !isNewerVersion(installedVersion, recommended)
    && !isNewerVersion(recommended, installedVersion),
  )
  const pinned = Boolean(recommended) && options.alwaysLatest !== true
  const recommendedIsNewer = Boolean(recommended && comparable && isNewerVersion(installedVersion, recommended))
  const recommendedNote = release?.userNote?.trim()
  return {
    recommendedVersion: recommended,
    blockedReason: blocked ? blocked.reason : null,
    onRecommended,
    pinned,
    // 跟随最新版的用户只在真的撞上不兼容版本时才被拉回推荐版本;否则这是
    // 他自己选的策略,不该在每一行挂一个回滚按钮。
    rollbackAvailable: Boolean(recommended && comparable && !onRecommended && (pinned || blocked)),
    ...(recommendedIsNewer ? { recommendedIsNewer: true } : {}),
    ...(recommendedIsNewer && pinned && recommendedNote ? { recommendedNote } : {}),
  }
}
