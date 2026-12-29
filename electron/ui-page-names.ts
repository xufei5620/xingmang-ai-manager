// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).
import type { ActiveProviderId } from './catalog'
import type { PackageUi } from './package-ui'

/** 连接没通时该怎么办，按毛病分。 */
export type ConnectionRemedy = 'retry' | 'login' | 'plan' | 'limit' | 'topup'

/** 主进程给客户的话里提到的页和按钮。1.0 和经典界面叫法不一样，都从这里取，不在各处判断现在是哪个界面。 */
export interface UiPageNames {
  /** 找回工具配置备份的地方。 */
  readonly backups: string
  /** 改关窗口时怎么办的地方。 */
  readonly closeBehavior: string
  /** 改写进三家工具说明文件那段话的地方。 */
  readonly standingInstructions: string
  /** 版本更新那一页上，把下好的新版本装上的按钮。 */
  readonly restartToUpdate: string
  /** 自动下载完成后，弹窗里同一个动作的按钮。 */
  readonly installPromptAction: string
  /** 托盘里同一个动作还带版本号。 */
  trayRestartToUpdate(version: string): string
  /** 同一颗按钮，要交给系统安装窗口装的时候（Linux）。 */
  readonly openInstaller: string
  /** 同一颗按钮，上次没装上的时候（Linux）。 */
  readonly retryInstaller: string
  /** 看余额、充值的地方。 */
  readonly topup: string
  readonly orders: string
  /** 装、更新、重装工具的地方，后面接要做的事。 */
  readonly tools: string
  readonly updateTools: string
  readonly installGrokAlone: string
  /** 换成星芒装的那一份。 */
  readonly installOurs: string
  readonly installGit: string
  readonly retryGit: string
  readonly installNode: string
  /** 查这台电脑哪里不对的地方。 */
  readonly checks: string
  readonly openChecks: string
  /** 换账号来源以后自检没做完时。1.0 那一页查网络和配置，不会拿密钥试连。 */
  readonly checkAgain: string
  /** 命令窗口里的工具退出以后，想接着用怎么办。 */
  readonly resume: string
  /** 命令窗口进不去项目文件夹时，换一个文件夹。 */
  readonly changeFolder: string
  /** 终端和系统提示不知道来自哪张卡片，写清每种工具的按钮。 */
  readonly openAgain: string
  /** 同上，Codex 桌面端那一颗。 */
  readonly openCodexDesktopAgain: string
  /** 检测没做完，说不准装没装。点安装、点打开都会说这句，两处按钮不同名，所以 1.0 不点按钮的名。 */
  readonly codexDesktopDetectionUnfinished: string
  /** 装着，却读不到是哪一版。 */
  readonly codexDesktopVersionUnreadable: string
  /** 等到启动结果后，提示如何用开始菜单区分两种情况。 */
  codexDesktopLaunchHelp(menuName: string): string
  /** Codex 桌面端这一版打不开，先用命令行版。 */
  readonly useCodexCli: string
  /** Grok 不是星芒装的，卸掉以后回来装的那颗按钮（Mac）。1.0 说这句时那张卡已经是没装成，上面是「重试」。 */
  readonly installButton: string
  /** 没装成以后再装一次，前面接“请…后”“再”。1.0 没装成时那颗按钮叫「重试」。 */
  readonly installAgain: string
  /** 同上，前面接“请”“请稍后”。 */
  readonly installOnceMore: string
  /** 在单独的窗口里卸完以后，1.0 回到主窗口自动检测，经典版需要点击「重新检测」。 */
  readonly afterUninstall: string
  /** 那个窗口里没卸成。1.0 再点一次「卸载」会重新看一遍，已经卸掉的当场就变。 */
  readonly uninstallAgain: string
  /** 星芒装不了，要客户自己去下。 */
  readonly officialDownload: string
  /** 新版本自动装不上，要自己装一次。 */
  readonly updateByHand: string
  /** 新版本没通过核对，不能装。 */
  readonly updateRejected: string
  /** 这台电脑的星芒不会自动更新。 */
  readonly updateUnavailable: string
  /** 说不清是哪一类毛病时的下一步。 */
  readonly retryOrReport: string
  /** 把工具换回官方账号，前面接“请关闭 X 后再次”。 */
  readonly switchToOfficial: string
  /** 客户自己改过的设置跟当前账号冲突，星芒没动。 */
  readonly ownSettingsConflict: string
  readonly joinPromo: string
  readonly viewPromo: string
  /** 粘进来的是打码的那串时，去哪里复制完整的。 */
  readonly copyFullKey: string
  /** 密钥有额度上限、停用、到期时的下一步。1.0 能启用密钥，改不了上限。 */
  readonly keys: {
    readonly raiseToolLimit: string
    readonly raiseLimit: string
    readonly enable: string
    readonly enableOnWebsite: string
    readonly confirmReplacement: string
    /** 工具里那把密钥到期了，点哪颗按钮会问要不要换。1.0 里 Codex、Claude Code 的“在星芒里用”是去首页对话，不会问。 */
    readonly replaceExpired: Readonly<Record<ActiveProviderId, string>>
    readonly resetUnreadableLimit: string
    readonly resetBeforeRevoke: string
  }
  /** 查电脑的那一页上，每一项自己的下一步。经典界面每一行有按钮，1.0 只写字。 */
  readonly checkItems: {
    readonly recheck: string
    readonly report: string
    readonly updateNode: string
    readonly systemNetwork: string
    readonly systemProxy: string
    /** 线路固定在哪一条，`line` 是“线路1”“线路2”。 */
    fixedLine(line: string): string
    readonly automaticLine: string
  }
  /** 工具的配置读不懂时怎么重新来过。`rebuildable`：换账号来源时星芒会不会先备份再重建它。 */
  resetConfig(tool: string, rebuildable: boolean): string
  /** 连接没通时的下一步。经典界面的检查页每一种各有说法，由调用处给；1.0 只在换账号来源没成时说，能做的就这几样。 */
  connectionStep(remedy: ConnectionRemedy, classic: string): string
}

const classicReplaceExpired = '请点击「打开」，确认更换新密钥'

const newChecks = '「帮助与客服」的「检测修复」'
const newRestartToUpdate = '重启更新'

const newConnectionSteps: Readonly<Record<ConnectionRemedy, string>> = {
  retry: '请稍后重试，如仍失败，请联系客服',
  login: '请重新登录账号后重试，如仍失败，请联系客服',
  plan: '请在「设置 › 订阅套餐」中确认套餐仍在有效期内，如仍失败，请联系客服',
  limit: '请联系客服',
  topup: '请在「设置 › 余额充值」中查看余额，充值后即可继续使用',
}

const pageNames: Readonly<Record<PackageUi, UiPageNames>> = {
  classic: {
    backups: '「设置 › 备份迁移」',
    closeBehavior: '「设置 › 启动关闭」',
    standingInstructions: '「设置 › 工具管理」',
    restartToUpdate: '重启并安装',
    installPromptAction: '现在安装',
    trayRestartToUpdate: (version) => `重启并安装新版本 ${version}`.trimEnd(),
    openInstaller: '安装新版本',
    retryInstaller: '安装新版本',
    topup: '个人中心',
    orders: '我的订单',
    tools: '在首页',
    updateTools: '请返回星芒首页逐个更新',
    installGrokAlone: '从首页单独安装 Grok CLI',
    installOurs: '在首页点击「使用星芒安装」',
    installGit: '请点击首页「运行环境」中的「安装 Git」',
    retryGit: '在首页「运行环境」中点击「安装 Git」重试',
    installNode: '在管理工具首页的「运行环境」中完成安装后',
    checks: '「检查」页',
    openChecks: '点击「检查」',
    checkAgain: '在检查页重新检测',
    resume: '如需继续对话，请返回星芒点击「继续对话」',
    changeFolder: '请返回星芒重新选择文件夹',
    openAgain: '点击「打开」',
    openCodexDesktopAgain: '点击「重试」',
    codexDesktopDetectionUnfinished: 'Codex 桌面端检测未完成，请重新检测后再试',
    codexDesktopVersionUnreadable: '已检测到 Codex 桌面端，但无法读取已安装的版本，请点击「重新检测」后重试',
    codexDesktopLaunchHelp: (name) => '请关闭所有 Codex 窗口后点击「重试」。'
      + `如需确认是否为 Codex 自身问题，可在开始菜单中搜索「${name}」并直接打开：`
      + '如同样无法打开，则为 Codex 当前版本的问题，可等待微软商店更新，或先使用 Codex CLI；'
      + '如开始菜单中可以打开而星芒中无法打开，请联系客服。',
    useCodexCli: '请点击「改用 Codex CLI」',
    installButton: '「使用星芒安装」',
    installAgain: '点击「安装」',
    installOnceMore: '再次点击「安装」',
    afterUninstall: '返回星芒点击「重新检测」',
    uninstallAgain: '返回星芒点击「重新检测」',
    officialDownload: '请点击「前往官网下载」',
    updateByHand: '请点击「打开下载页」下载新版本安装包，安装后打开即可',
    updateRejected: '请前往官网下载新版安装包',
    updateUnavailable: '请前往下载页下载新版本安装包，安装后打开即可；如需协助，请联系客服',
    retryOrReport: '请点击「重试」；如仍失败，请在「反馈与客服」中将报告发送给客服',
    switchToOfficial: '点击「切回官方账号」',
    ownSettingsConflict: '请点「打开配置文件夹」核对后重新检测，或联系客服',
    joinPromo: '请返回星芒首页，点击「前往充值」参与',
    viewPromo: '请返回星芒首页查看',
    copyFullKey: '请到「密钥」页点复制按钮，复制完整的那串',
    keys: {
      raiseToolLimit: '请在「个人中心 › 密钥管理」的「每个工具的额度上限」中调高后重试',
      raiseLimit: '请在「个人中心 › 密钥管理」中调高上限后重试',
      enable: '请在「个人中心 › 密钥管理」中找到该密钥并点击「启用」，或将其撤销后重试',
      enableOnWebsite: '请在历史账号官网的「API 密钥」中点击「启用」（如已到期，请点击「编辑」延后过期时间），或在「个人中心 › 密钥管理」中将其撤销后重试',
      confirmReplacement: '请前往「个人中心 › 密钥」确认更换',
      replaceExpired: { claude: classicReplaceExpired, codex: classicReplaceExpired, grok: classicReplaceExpired },
      resetUnreadableLimit: '请前往「个人中心 › 密钥管理」确认其额度，再点击「重新写入密钥」完成更换',
      resetBeforeRevoke: '请前往「个人中心 › 密钥管理」确认各工具的额度，点击「重新写入密钥」后再返回撤销',
    },
    checkItems: {
      recheck: '点击「重新检查」',
      report: '请在「反馈与客服」页导出报告并发送给客服',
      updateNode: '请点击「前往处理」更新至新版本',
      systemNetwork: '点击「打开网络设置」',
      systemProxy: '点击「打开系统代理设置」',
      fixedLine: (line) => `「只用${line}」`,
      automaticLine: '请点击「前往处理」改为「自动」',
    },
    resetConfig: (tool) => `请在首页 ${tool} 卡片的「…」中点击「配置…」，选择「当前账号」，展开最下方的「高级」并点击「重置为初始状态」：将先备份原文件（可在「设置 › 备份迁移」中找回），再重新生成。`,
    connectionStep: (_remedy, classic) => classic,
  },
  '1.0': {
    backups: '「设置 › 数据隐私」的「查看备份」',
    closeBehavior: '「设置 › 通用设置」',
    standingInstructions: '「设置 › 对话偏好」的「自定义指令」',
    restartToUpdate: newRestartToUpdate,
    installPromptAction: newRestartToUpdate,
    trayRestartToUpdate: (version) => version ? `${newRestartToUpdate}到 ${version}` : newRestartToUpdate,
    openInstaller: newRestartToUpdate,
    retryInstaller: '重新安装',
    topup: '「设置 › 余额充值」',
    orders: '订单发票',
    tools: '在「AI 智能体」中',
    updateTools: '请返回星芒，在「AI 智能体」中逐个更新',
    installGrokAlone: '在「AI 智能体」中单独安装 Grok',
    installOurs: '在「AI 智能体」中点击「安装」',
    installGit: `请在${newChecks}中安装 Git`,
    retryGit: `在${newChecks}中重新安装`,
    installNode: `在星芒${newChecks}中安装 Node.js 后`,
    checks: newChecks,
    openChecks: `打开${newChecks}`,
    checkAgain: `到${newChecks}中检查网络和配置`,
    resume: '如需继续使用，请返回星芒重新打开',
    changeFolder: '请返回星芒，在「设置 › 对话偏好」中更改「工作文件夹」',
    openAgain: '点击 Codex、Claude Code 的「打开原版」或 Grok 的「打开」',
    openCodexDesktopAgain: '点击「打开原版」',
    codexDesktopDetectionUnfinished: 'Codex 桌面端检测未完成，请重试',
    codexDesktopVersionUnreadable: '已检测到 Codex 桌面端，但无法读取已安装的版本，请点击「重试」',
    codexDesktopLaunchHelp: (name) => '关闭 Codex 后点击「打开原版」。'
      + `仍失败，请在开始菜单搜索「${name}」打开。能打开请联系客服，打不开可用「AI 智能体」里「命令行」的 Codex，等商店更新。`,
    useCodexCli: '可先打开「AI 智能体」，使用「命令行」的 Codex',
    installButton: '「重试」',
    installAgain: '点击「重试」',
    installOnceMore: '点击「重试」',
    afterUninstall: '返回星芒后会自动检查是否已卸载',
    uninstallAgain: '返回星芒再次点击「卸载」',
    officialDownload: '请从该软件的官网下载',
    updateByHand: '请联系客服获取新版本安装包',
    updateRejected: '请联系客服获取新版本安装包',
    updateUnavailable: '请联系客服获取新版本安装包，安装后打开即可',
    retryOrReport: '请重试；如仍失败，请在「帮助与客服」中联系客服',
    switchToOfficial: '将「账号来源」选为「官方账号」',
    ownSettingsConflict: '请联系客服',
    joinPromo: '请返回星芒查看',
    viewPromo: '请返回星芒查看',
    copyFullKey: '请在「设置 › API Key」中点击该密钥的「…」（更多），再点击「复制」',
    keys: {
      raiseToolLimit: '请前往「设置 › API Key」，选择该工具的「改额度」调高额度后重试',
      raiseLimit: '请前往「设置 › API Key」，选择「改额度」调高额度后重试',
      enable: '请在「设置 › API Key」中找到该密钥并点击「启用」，如仍失败，请联系客服',
      enableOnWebsite: '请在历史账号官网的「API 密钥」中点击「启用」（如已到期，请点击「编辑」延后过期时间）后重试',
      // 换账号来源没成才说这句：那时已经退回原来的来源，再打开工具也不会问要不要换。
      confirmReplacement: '请联系客服',
      replaceExpired: {
        claude: '请在「AI 智能体」中点击 Claude Code 的「…」（管理），再点击「在终端中打开」，确认更换新密钥',
        codex: '请在「AI 智能体」中点击 Codex 的「…」（管理），再点击「在终端中打开」（仅安装桌面端时，点击 Codex 桌面端的「打开原版」），确认更换新密钥',
        grok: '请在「AI 智能体」中点击 Grok 的「打开」，确认更换新密钥',
      },
      resetUnreadableLimit: '请联系客服',
      resetBeforeRevoke: '请联系客服',
    },
    checkItems: {
      recheck: '点击「重新检测」',
      report: '请在「帮助与客服」中联系客服',
      // 装着旧版时那一页的 Node.js 一项算正常，没有“修复”可点。
      updateNode: '请联系客服更新 Node.js',
      systemNetwork: '打开系统的网络设置',
      systemProxy: '在系统设置中',
      fixedLine: (line) => `「${line.replace(/(\d)$/, ' $1')}」`,
      automaticLine: '请在「设置 › 网络设置」中将「线路」改为「自动」',
    },
    // 1.0 没有“重置为初始状态”。选回星芒账号时，读不了的配置会先备份再重建（ipc/handlers/config.ts 的
    // writeAccountConfig）；它认不出来的那几种照样写不进去，只能还原以前的备份。
    resetConfig: (tool, rebuildable) => rebuildable
      ? `请在「AI 智能体」中打开 ${tool}，将「账号来源」选为星芒账号：将先备份原文件（可在「设置 › 数据隐私」的「查看备份」中找回），再重新生成。`
      : '请在「设置 › 数据隐私」的「查看备份」中还原出错前的备份；如没有可用的备份，请联系客服。',
    connectionStep: (remedy) => newConnectionSteps[remedy],
  },
}

let activeUi: PackageUi = 'classic'

/** 这次启动开的是哪个界面。只在 desktop-entry 里、main 载入之前定一次。 */
export function setPageNamesUi(ui: PackageUi): void {
  activeUi = ui
}

export function uiPageNames(): UiPageNames {
  return pageNames[activeUi]
}

/** 回到智能体页时知道是哪张卡，只留那一颗按钮。 */
export function withLaunchButton(message: string, toolId: string): string {
  if (activeUi !== '1.0') return message
  const original = toolId === 'codex' || toolId === 'codex-desktop' || toolId === 'claude'
  return message.replace(uiPageNames().openAgain, original ? '点击「打开原版」' : '点击「打开」')
}
