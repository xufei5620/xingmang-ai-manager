import type { WindowOs } from '../features/app/window-os';

// 「设置 › 版本更新」里「磁盘空间不够」那条提示的「查看清理方法」展开的就是这段。只讲点哪里、删什么，不出现
// 缓存、临时目录这类词；删之前先看清楚是什么，别让客户把项目文件清掉。
export const updateDiskCleanupTitle = '磁盘空间不足导致无法下载更新？';
// 清理步骤单独导出：「必须更新」那层门里也用它，但门里进不了「设置 › 版本更新」，收尾那句换成门自己的按钮。
export const updateDiskCleanupSteps = 'Windows：打开「设置 → 系统 → 存储」，点击「临时文件」，勾选「回收站」「临时文件」「Windows 更新清理」后点击「删除文件」；再将「下载」「桌面」中不需要的大文件移至其他磁盘或 U 盘。Mac：点击左上角苹果标志 →「系统设置 → 通用 → 储存空间」，按建议清理并清空废纸篓。请勿删除项目文件夹。';
// 清理完以后会怎样：三个系统说法相同，接在各自的步骤后面。
const updateDiskCleanupFollowUp = '清理出空间后，如已开启「自动下载更新」，将自动下载；如未开启，请前往「设置 › 版本更新」点击「下载更新」。';
export const updateDiskCleanupDetail = `${updateDiskCleanupSteps}${updateDiskCleanupFollowUp}`;
// Linux 各家桌面的设置页不一样，只说每台都有的「文件」和回收站。
export const linuxUpdateDiskCleanupSteps = '打开「文件」（文件管理器），清空「回收站」，再删除「下载」「桌面」中不需要的大文件，或移至 U 盘。请勿删除项目文件夹。';

export function updateDiskCleanupStepsFor(os: WindowOs): string {
  return os === 'linux' ? linuxUpdateDiskCleanupSteps : updateDiskCleanupSteps;
}

// 版本更新卡「查看清理方法」展开的整段：Linux 版不能给 Windows / Mac 的设置路径（Linux 首发随 0.2.27）。
export function updateDiskCleanupDetailFor(os: WindowOs): string {
  return `${updateDiskCleanupStepsFor(os)}${updateDiskCleanupFollowUp}`;
}
