import { uiPageNames } from './ui-page-names'

// 终端里的 AI 工具退出后打给用户看的两行中文（Windows、macOS 与 Linux 共用一份）。
// 各家 CLI 的退出码含义不一，非零只说「可能是意外退出」，不下结论。
export const cliExitHintLines = {
  get normal() { return ['AI 工具已退出。', `${uiPageNames().resume}；此窗口可直接关闭。`] },
  get unexpected() { return ['AI 工具可能已意外退出。', `请返回星芒${uiPageNames().openChecks}；如需联系客服，请暂时保留此窗口。`] },
} as const

// macOS 上终端进不去或读不出项目文件夹时，替掉系统那句英文「Operation not permitted」。
// 「文稿」「桌面」「下载」受系统保护，读取授权是给「终端」的，不是给星芒的；用户点过
// 「不允许」之后系统不再问，只能去系统设置里打开（推测，没在真机上复现报错原文）。
export const macosFolderAccessHintLines = {
  get unreachable() {
    return [
      '无法进入该文件夹：文件夹可能已被移动或删除，也可能是 Mac 未允许「终端」访问。',
      `如文件夹仍存在，请打开「系统设置 → 隐私与安全性 → 文件和文件夹」，在「终端」下开启项目所在的位置（「文稿」「桌面」或「下载」）；如文件夹已不存在，${uiPageNames().changeFolder}。`,
    ]
  },
  get unreadable() {
    return [
      '无法读取该文件夹中的文件：Mac 未允许「终端」访问。',
      `请打开「系统设置 → 隐私与安全性 → 文件和文件夹」，在「终端」下开启项目所在的位置（「文稿」「桌面」或「下载」），再返回星芒${uiPageNames().openAgain}。`,
    ]
  },
} as const

// Linux 的命令窗口在启动脚本跑完时会跟着关掉（各家终端默认如此），上面那两行一闪就没了，
// 所以最后停一下，等用户按回车再关。不像 Windows 那样留一个命令提示符：小白会往里打中文。
export const cliCloseWindowPrompt = '按回车键关闭此窗口。'

// Linux 上命令窗口进不去项目文件夹时（被移走、删掉，或当前账号没权限），替掉 sh 那句英文。
// 载入时就照正在用的界面定下来，同 account-key-quota.ts。
export const linuxFolderAccessHintLines = [
  '无法进入该文件夹：文件夹可能已被移动或删除，也可能是当前系统用户没有访问权限。',
  `${uiPageNames().changeFolder}，再${uiPageNames().openAgain}。`,
] as const
