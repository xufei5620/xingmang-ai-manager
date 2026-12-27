import type { PackageUi } from './package-ui'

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
  /** 同一颗按钮，要交给系统安装窗口装的时候（Linux）。 */
  readonly openInstaller: string
  /** 工具的配置读不懂时怎么重新来过。`rebuildable`：换账号来源时星芒会不会先备份再重建它。 */
  resetConfig(tool: string, rebuildable: boolean): string
}

const pageNames: Readonly<Record<PackageUi, UiPageNames>> = {
  classic: {
    backups: '「设置 › 备份迁移」',
    closeBehavior: '「设置 › 启动关闭」',
    standingInstructions: '「设置 › 工具管理」',
    restartToUpdate: '重启并安装',
    openInstaller: '安装新版本',
    resetConfig: (tool) => `请在首页 ${tool} 卡片的「…」中点击「配置…」，选择「当前账号」，展开最下方的「高级」并点击「重置为初始状态」：将先备份原文件（可在「设置 › 备份迁移」中找回），再重新生成。`,
  },
  '1.0': {
    backups: '「设置 › 数据隐私」的「查看备份」',
    closeBehavior: '「设置 › 通用设置」',
    standingInstructions: '「设置 › 对话偏好」的「自定义指令」',
    restartToUpdate: '重启更新',
    openInstaller: '重启更新',
    // 1.0 没有“重置为初始状态”。选回星芒账号时，读不了的配置会先备份再重建（ipc/handlers/config.ts 的
    // writeAccountConfig）；它认不出来的那几种照样写不进去，只能还原以前的备份。
    resetConfig: (tool, rebuildable) => rebuildable
      ? `请在「AI 智能体」中打开 ${tool}，将「账号来源」选为星芒账号：将先备份原文件（可在「设置 › 数据隐私」的「查看备份」中找回），再重新生成。`
      : '请在「设置 › 数据隐私」的「查看备份」中还原出错前的备份；如没有可用的备份，请联系客服。',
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
