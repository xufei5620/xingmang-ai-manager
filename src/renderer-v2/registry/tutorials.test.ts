import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { gitLinuxInstallCommand } from '../../../electron/git-runtime';
import { accountTabs, feedbackTabs, macDesktopTutorialTopic, macRuntimeTutorialTopic, settingsGroups, settingsItemLabel, settingsItems, updateFailureLabels, updateLabels, updatesTutorialTopic } from './business';
import { videoStudioAspectNames, videoStudioClipSoundNames, videoStudioTransitionNames } from '../features/video-studio/project';
import { linuxUpdateDiskCleanupSteps, macKeychainTutorialTitle, tutorialTopics, tutorialTopicsFor, updateDiskCleanupDetail, updateDiskCleanupDetailFor, updateDiskCleanupSteps, updateDiskCleanupStepsFor, updateDiskCleanupTitle, type TutorialStep, type TutorialTopic } from './tutorials';
import { pageRegistry } from './pages';

function step(topicId: string, action: string): TutorialStep {
  const found = tutorialTopics.find((topic) => topic.id === topicId)?.steps.find((entry) => entry.action === action);
  if (!found) throw new Error(`missing tutorial step ${topicId} / ${action}`);
  return found;
}

// 「在哪里」写的是用户要去的分页；按钮若只跳页，就会停在默认分页或上次看的那页。
// 充值的那一步写的是侧栏「充值」（v4 把充值放到了侧栏），它打开的是充值订阅。
const sectionsByPage = {
  account: [...accountTabs.filter((tab) => tab.value !== 'overview'), { value: 'recharge', label: '侧栏「充值」' }],
  settings: settingsGroups.filter((group) => group.value !== 'appearance'),
  feedback: feedbackTabs.filter((tab) => tab.value !== 'form'),
} as const;

// 设置的 section 可以是一行：比的是那一行所在的组，「在哪里」写的是组名。
function settingsGroupOf(section: string | undefined): string | undefined {
  return settingsItems.find((item) => item.id === section)?.group ?? section;
}

function sectionNamedIn(entry: TutorialStep): string | undefined {
  if (entry.page !== 'account' && entry.page !== 'settings' && entry.page !== 'feedback') return undefined;
  const where = entry.where ?? '';
  const named = sectionsByPage[entry.page]
    .map((section) => ({ value: section.value, position: where.indexOf(section.label) }))
    .filter((section) => section.position >= 0)
    .sort((left, right) => left.position - right.position);
  return named[0]?.value;
}

describe('tutorial step targets', () => {
  it('lands the account chapter actions on the tab each step describes (Q48)', () => {
    expect(step('account', '打开个人中心').section).toBeUndefined();
    expect(step('account', '查看账号与密钥').section).toBe('keys');
    expect(step('account', '打开个人中心办理充值').section).toBe('recharge');
    expect(step('account', '查看用量与调用明细').section).toBe('usage');
  });

  it('lands the privacy step on the privacy settings group', () => {
    expect(step('safety', '查看隐私数据设置')).toMatchObject({ page: 'settings', section: 'privacy' });
  });

  it('lands the backup and update steps on their rows in settings', () => {
    expect(step(updatesTutorialTopic, '打开备份迁移')).toMatchObject({ page: 'settings', section: 'backups' });
    expect(step(updatesTutorialTopic, '打开版本更新')).toMatchObject({ page: 'settings', section: 'version' });
  });

  it('only names sections that exist on the target page', () => {
    for (const topic of tutorialTopics) for (const entry of topic.steps) {
      if (entry.section === undefined) continue;
      const known: readonly string[] = entry.page === 'account' ? accountTabs.map((tab) => tab.value)
        : entry.page === 'settings' ? [...settingsGroups.map((group) => group.value), ...settingsItems.map((item) => item.id)]
        : entry.page === 'feedback' ? feedbackTabs.map((tab) => tab.value) : [];
      expect(known, `${topic.id} / ${entry.action}`).toContain(entry.section);
    }
  });

  // 「安装卸载」页拆掉了（第 10 批）：教程不再教人去那一页，按钮也不再落到那个已经只是别名的页面上。
  it('never sends a step to the retired install page or tells the customer to look for it', () => {
    for (const topic of tutorialTopics) for (const entry of topic.steps) {
      expect(entry.page, `${topic.id} / ${entry.action}`).not.toBe('maintenance');
    }
    expect(JSON.stringify(tutorialTopics)).not.toContain('安装卸载');
    expect(JSON.stringify(tutorialTopics)).not.toContain('「更多」');
    expect(step('messages', '查看安装与更新结果')).toMatchObject({ page: 'feedback', section: 'log' });
  });

  it('declares a section whenever the step location names a non-default tab of its page', () => {
    for (const topic of tutorialTopics) for (const entry of topic.steps) {
      const landed = entry.page === 'settings' ? settingsGroupOf(entry.section) : entry.section;
      expect(landed, `${topic.id} / ${entry.action}`).toBe(sectionNamedIn(entry));
    }
  });
});

describe('mac keychain prompt help', () => {
  it('explains the keychain password prompt next to the toolbox update step', () => {
    const extra = step('safety', '打开版本更新').extra ?? [];
    const entry = extra.find((item) => item.title === macKeychainTutorialTitle);
    expect(entry?.detail).toContain('xingmang-ai-manager Safe Storage');
    expect(entry?.detail).toContain('始终允许');
    expect(tutorialTopics.find((topic) => topic.id === 'safety')?.keywords).toContain('钥匙串');
  });

  it('tells a full-disk user where to clean up next to the toolbox update step', () => {
    const extra = step(updatesTutorialTopic, '打开版本更新').extra ?? [];
    const entry = extra.find((item) => item.title === updateDiskCleanupTitle);
    expect(entry?.detail).toBe(updateDiskCleanupDetail);
    expect(updateDiskCleanupDetail).toContain('系统设置 → 通用 → 储存空间');
    expect(updateDiskCleanupDetail).toContain('设置 → 系统 → 存储');
  });
});

// 第二十一批 6：教程曾经还在教手动四步更新、一个永远按不动的加速模式开关。
// 这里把教程里的按钮名钉在界面真正用的那份文案上，改了界面忘改教程会红。
describe('tutorial wording that follows the current app', () => {
  it('describes automatic updates with the labels the settings and update page use', () => {
    const update = step('safety', '打开版本更新');
    const text = JSON.stringify(update);
    expect(update.detail).toContain('自动安装');
    expect(text).toContain(`「${settingsGroups.find((group) => group.value === 'about')?.label}」`);
    expect(text).toContain(`「${settingsItemLabel('auto-update')}」`);
    expect(text).toContain(`「${updateFailureLabels.install.retry}」`);
    expect(update.expected).toContain(`「${updateLabels['not-available']}」`);
    expect(text).toContain('「回退到更新前的 v…」');
    expect(text).not.toContain('区分两种更新入口');
  });

  // 0.2.22 起下好会跳框问装不装（update-install-prompt.ts 的两颗按钮），不再是「不打断你」悄悄等关软件。
  it('describes the install prompt that pops up once the update is downloaded', () => {
    const update = step('safety', '打开版本更新');
    expect(update.detail).toContain('「现在安装」');
    expect(update.detail).toContain('「稍后再说」');
    expect(update.detail).not.toContain('不打断');
  });

  // #1399 起聊天只选厂商和模型，分组由星芒挑；教程不能再叫客户去找已经没有的「分组」按钮。
  it('never asks the chat reader to pick a group', () => {
    const chat = tutorialTopics.find((topic) => topic.id === 'chat');
    const text = JSON.stringify(chat?.steps);
    expect(text).not.toMatch(/选好分组|「分组」|选可用分组|换用可用分组|分组和模型已选中/);
    expect(text).toContain('「刷新模型」');
  });

  // 网络加速 2026-10-30 下线（yoyo 回「下线改」）：哪个系统的教程都不再有这一章。落到加速卡上的那一步写不出来了：
  // TutorialSettingsRow 里没有 acceleration，写了是编译错。
  it('teaches network acceleration on no system now that it is retired', () => {
    for (const os of ['win', 'mac', 'linux'] as const) {
      const topics = tutorialTopicsFor(os);
      expect(topics.map((topic) => topic.id)).not.toContain('acceleration');
      expect(JSON.stringify(topics)).not.toMatch(/网络加速|开启加速|停止加速|加速线路|免费时长/);
    }
  });

  // Gemini CLI 已下线（yoyo 2026-10-14）：教程不再教它，搜索词里也不再收它，免得搜出来一章讲不到它的教程。
  it('never teaches or indexes the retired Gemini CLI', () => {
    expect(JSON.stringify(tutorialTopics)).not.toContain('Gemini CLI');
    for (const topic of tutorialTopics) expect(topic.keywords).not.toContain('Gemini');
    expect(JSON.stringify(tutorialTopicsFor('linux'))).not.toContain('Gemini CLI');
  });

  // 视频剪辑一章（清单第 11 项）：每个按钮都落到视频剪辑页；下拉里的选项名取自页面用的那份，页面按钮名由 VideoStudioPage.test.tsx 核对。
  it('teaches the video studio on its own page with the choices the page offers', () => {
    const video = tutorialTopics.find((topic) => topic.id === 'video');
    expect(video?.category).toBe('tools');
    for (const entry of video?.steps ?? []) expect(entry.page, entry.action).toBe('video');
    const text = JSON.stringify(video);
    expect(text).toContain('已提交至服务端的片段仍可能继续生成并计费。');
    for (const name of [videoStudioTransitionNames.fade, ...Object.values(videoStudioClipSoundNames), ...Object.values(videoStudioAspectNames).map((label) => label.split(' ')[0])]) expect(text).toContain(name);
    for (const os of ['win', 'mac', 'linux'] as const) expect(tutorialTopicsFor(os).map((topic) => topic.id)).toContain('video');
  });

  // Fable 第二轮 Q5：Claude Code 2.1.318 起不再自己往编辑器里装插件，客户得知道要自己装、装完不用登录。
  // 画布「更多操作」里「导出项目（含素材）」只在宿主接了网页便携包导出时才出现，桌面画布没接，
  // 客户只看得到「导出工作流」；它导出的文件里只内嵌图片，视频和音频不带（canvas-project-package.ts）。
  it('names the canvas export entry the desktop canvas menu actually shows', () => {
    const canvasApp = readFileSync(new URL('../../../canvas-v2/src/App.tsx', import.meta.url), 'utf8');
    const canvasPreload = readFileSync(new URL('../../../electron/canvas-preload.ts', import.meta.url), 'utf8');
    const text = JSON.stringify(tutorialTopics.find((topic) => topic.id === 'canvas'));
    expect(canvasApp).toContain('>导出工作流</button>');
    expect(canvasPreload).not.toContain('previewProjectExport');
    expect(text).toContain('「更多操作」中选择「导出工作流」，图片将一并导出');
    expect(text).not.toContain('导出项目（含素材）');
  });

  it('tells editor users to install the extension themselves and to save the Claude Code config again if it still asks to sign in', () => {
    const editor = tutorialTopics.find((topic) => topic.id === 'editor');
    expect(editor?.category).toBe('tools');
    expect(editor?.title).toBe('在 VS Code 或 Cursor 里用 Claude Code');
    const text = JSON.stringify(editor);
    expect(text).toContain('不再自动向编辑器安装插件');
    expect(text).toContain('确认发布者为 Anthropic');
    // 第 4 步的按钮名照首页卡片「…」菜单和配置弹窗上的字写。
    expect(step('editor', '回首页重新保存 Claude Code 配置').bullets).toContain('返回星芒首页，在 Claude Code 卡片的「…」中点击「配置…」，再点击「保存配置」。');
    for (const entry of editor?.steps ?? []) expect(entry.page, entry.action).toBe('home');
  });

  it('lands every phone remote step on the remote page in the sidebar', () => {
    const remote = tutorialTopics.find((topic) => topic.id === 'phone-remote');
    expect(remote?.title).toBe('用手机遥控 Codex');
    for (const entry of remote?.steps ?? []) {
      expect(entry, entry.action).toMatchObject({ page: 'remote' });
      expect(entry, entry.action).not.toHaveProperty('section');
      expect(entry.where, entry.action).toContain(`左侧栏 › ${pageRegistry.find((page) => page.id === 'remote')?.label}`);
    }
    expect(JSON.stringify(remote)).toContain('长期使用建议选择飞书');
  });

  it('teaches the Claude Code rewind and warns that terminal commands cannot be undone', () => {
    const undo = tutorialTopics.find((topic) => topic.id === 'undo');
    expect(undo?.category).toBe('trouble');
    const text = JSON.stringify(undo);
    for (const words of ['连按两次 Esc', '/rewind', 'Restore code and conversation', '无法恢复', '复制到其他位置']) expect(text).toContain(words);
  });

  it('offers the editor, phone remote and undo chapters on every system', () => {
    for (const os of ['win', 'mac', 'linux'] as const) {
      const ids = tutorialTopicsFor(os).map((topic) => topic.id);
      for (const id of ['editor', 'phone-remote', 'undo']) expect(ids, `${os} / ${id}`).toContain(id);
    }
  });

  it('keeps npm and the bare word CLI out of what customers read', () => {
    // keywords only feed the search box, so customers who type「npm」or「CLI」still land on the right chapter.
    const visible = JSON.stringify(tutorialTopics.map(({ keywords: _keywords, ...topic }) => topic));
    expect(visible).not.toMatch(/npm|PATH|TOML/i);
    expect(visible.replace(/(Codex|Grok) CLI/g, '')).not.toMatch(/CLI/);
  });

  it('tells Mac users where to find Terminal before asking them to paste a command', () => {
    const homebrew = tutorialTopics.find((topic) => topic.id === macRuntimeTutorialTopic)?.steps.find((entry) => entry.where === 'Mac 终端 → 安装命令');
    expect(homebrew?.bullets?.[0]).toContain('Command + 空格');
  });

  // Codex 的中文开关每次启动时才拿，只有从星芒打开的那一下拿得到；先问从哪打开，再教「启用中文界面」。
  it('asks where Codex was opened from before sending an English desktop app to the locale check', () => {
    const entry = step('trouble', '回首页检查 Codex 打开结果').extra?.find((item) => item.title === '可以打开，但仍为英文界面？');
    expect(entry?.detail).toMatch(/^中文界面仅在从星芒打开 Codex 时生效。/);
    expect(entry?.detail).toContain('（Mac 上名为 ChatGPT）');
    expect(entry?.detail).toContain('的星芒图标 ›「已安装的工具」›「Codex 桌面端」');
    expect(entry?.detail.indexOf('从星芒首页点击「打开」')).toBeLessThan(entry?.detail.indexOf('「启用中文界面」') ?? -1);
  });

  // 桌面端的「聊天」「工作」要 ChatGPT 账号，用密钥发会报这句英文；客户拿原话搜得到，并被引到「Codex」那一栏。
  it('explains the desktop chat and work submit error and sends key users to Codex', () => {
    const entry = step('trouble', '回首页打开 Codex');
    expect(entry.detail).toContain('Work browser access requires an authenticated account');
    expect(entry.title).toContain('提交消息时出错');
    expect(entry.bullets?.[0]).toContain('切换为「Codex」');
    expect(entry.extra?.[0].detail).toContain('「…」›「配置…」中选择「ChatGPT 账号」');
    expect(step('start', '回首页打开 Codex').bullets?.[0]).toContain('切换为「Codex」');
    expect(step('launch', '返回首页打开桌面端').bullets?.[0]).toContain('切换为「Codex」');
  });

  // WSL 里敲 claude、codex 读的是 WSL 自己家目录下的配置，星芒写的在 Windows 这一侧（D76）；Linux 版不提 Windows。
  it('tells Windows users that the tools typed inside WSL need their own setup', () => {
    const wsl = '星芒仅管理 Windows 系统中的工具；请在 Windows 的终端中打开 AI 工具，WSL 中的工具需单独配置。';
    expect(step('messages', '查看余额与额度').bullets).toContain(wsl);
    expect(JSON.stringify(tutorialTopicsFor('linux'))).not.toContain('WSL');
  });
});

describe('linux tutorials', () => {
  const linux = tutorialTopicsFor('linux');
  const visible = JSON.stringify(linux.map(({ keywords: _keywords, ...topic }) => topic));

  it('gives Windows and macOS exactly the tutorials they had', () => {
    expect(tutorialTopicsFor('win')).toBe(tutorialTopics);
    expect(tutorialTopicsFor('mac')).toBe(tutorialTopics);
    expect(updateDiskCleanupStepsFor('win')).toBe(updateDiskCleanupSteps);
    expect(updateDiskCleanupStepsFor('mac')).toBe(updateDiskCleanupSteps);
  });

  it('switches accounts on Linux in the same four steps without the Claude Desktop lines or an empty bullet', () => {
    const switching = linux.find((topic) => topic.id === 'switch-account');
    const original = tutorialTopics.find((topic) => topic.id === 'switch-account');
    expect(switching?.steps.map((entry) => entry.where)).toEqual(['星芒首页 › 工具卡片左下角', '星芒首页 › 卡片左下角的小标签，或右下角 … › 改用当前账号 / 切回官方账号', 'Claude Code / Codex 窗口', 'Claude Code / Codex 窗口']);
    expect(switching?.steps.map((entry) => entry.bullets?.length)).toEqual(original?.steps.map((entry) => (entry.bullets?.length ?? 0) - (entry.bullets?.filter((bullet) => bullet.startsWith('Claude Desktop')).length ?? 0)));
    expect(switching?.steps[2].detail).toBe('已打开的工具仍使用旧账号，需关闭后重新打开才会切换。');
  });

  it('drops the Codex desktop and Mac-only chapters and keeps everything else in order', () => {
    const ids = linux.map((topic) => topic.id);
    const hidden = ['install', 'config', 'launch', macRuntimeTutorialTopic, macDesktopTutorialTopic];
    expect(ids).toEqual(tutorialTopics.map((topic) => topic.id).filter((id) => !hidden.includes(id)));
    expect(ids[0]).toBe('start');
  });

  it('never points a Linux reader at Windows, a Mac, the desktop app or game acceleration', () => {
    expect(visible).not.toMatch(/Windows|Mac|桌面端|Homebrew|访达|PowerShell|开始菜单|废纸篓|网络加速|C 盘|钥匙串|Claude Desktop/);
    expect(visible).not.toMatch(/npm|PATH|TOML/i);
    expect(visible.replace(/(Codex|Grok) CLI/g, '')).not.toMatch(/CLI/);
  });

  it('walks a Linux beginner through Codex CLI in the same four steps', () => {
    const start = linux[0];
    expect(start.title).toBe(tutorialTopics[0].title);
    expect(start.steps.map((entry) => entry.title)).toEqual(['登录星芒账号', '安装 Codex CLI', '确认显示「当前账号」', '打开 Codex 并发送第一条消息']);
    expect(start.steps[0]).toBe(tutorialTopics[0].steps[0]);
    expect(start.reminders).toEqual(tutorialTopics[0].reminders);
    expect(JSON.stringify(start)).toContain('无需输入开机密码');
  });

  it('describes the Linux self-update the way the update page and quit prompt do', () => {
    const updates = linux.find((topic) => topic.id === updatesTutorialTopic);
    const self = updates?.steps.find((entry) => entry.page === 'settings' && entry.section === 'version');
    const text = JSON.stringify(self);
    expect(text).toContain('「安装新版本」');
    expect(text).toContain('输入开机密码');
    expect(text).toContain('从应用菜单重新打开');
    expect(text).toContain(linuxUpdateDiskCleanupSteps);
    expect(text).toContain('「回退到更新前的 v…」');
    expect(updates?.steps.length).toBe(tutorialTopics.find((topic) => topic.id === updatesTutorialTopic)?.steps.length);
    expect(updateDiskCleanupStepsFor('linux')).toBe(linuxUpdateDiskCleanupSteps);
  });

  it('gives the version card the Linux cleanup steps on Linux and the old text on Windows and macOS', () => {
    expect(updateDiskCleanupDetailFor('win')).toBe(updateDiskCleanupDetail);
    expect(updateDiskCleanupDetailFor('mac')).toBe(updateDiskCleanupDetail);
    const detail = updateDiskCleanupDetailFor('linux');
    expect(detail.startsWith(linuxUpdateDiskCleanupSteps)).toBe(true);
    expect(detail.slice(linuxUpdateDiskCleanupSteps.length)).toBe(updateDiskCleanupDetail.slice(updateDiskCleanupSteps.length));
    expect(detail).not.toMatch(/Windows|Mac|废纸篓|储存空间|设置 → 系统/);
    const updates = linux.find((topic) => topic.id === updatesTutorialTopic);
    const entry = updates?.steps.flatMap((item) => item.extra ?? []).find((item) => item.title === updateDiskCleanupTitle);
    expect(entry?.detail).toBe(detail);
  });

  it('gives the Git command instead of the Windows button in the command-line chapter', () => {
    const cli = JSON.stringify(linux.find((topic) => topic.id === 'cli'));
    expect(cli).toContain(gitLinuxInstallCommand);
    expect(cli).toContain('已安装该工具？');
  });
});

describe('history package tutorials', () => {
  // 读屏和眼睛看到的字：搜索关键词不显示，另查。
  function visibleText(topics: readonly TutorialTopic[]): string {
    return JSON.stringify(topics.map(({ keywords: _keywords, ...topic }) => topic));
  }

  it('gives the Xingmang package, and a package not read yet, exactly the tutorials they had', () => {
    for (const os of ['win', 'mac', 'linux'] as const) {
      expect(tutorialTopicsFor(os, 'xm')).toBe(tutorialTopicsFor(os));
      expect(tutorialTopicsFor(os, undefined)).toBe(tutorialTopicsFor(os));
    }
    expect(tutorialTopics[0].steps[0].title).toBe('登录星芒账号');
    expect(tutorialTopics[0].steps[0].bullets).toContain('如无账号，请通过登录窗口中的注册入口注册。');
  });

  it.each(['win', 'mac', 'linux'] as const)('signs a %s history customer in with the history account and never offers to register', (os) => {
    const history = tutorialTopicsFor(os, 'api');
    const signIn = history[0].steps[0];
    expect(signIn.title).toBe('登录历史账号');
    expect(signIn.detail).toBe('使用您的历史账号登录。如左下角已显示账号名称，请直接查看第 2 步。');
    expect(signIn.bullets).toEqual(['点击左下角账号区域，输入注册邮箱和密码。']);
    expect({ page: signIn.page, action: signIn.action, illustration: signIn.illustration }).toEqual({ page: 'account', action: '打开个人中心', illustration: 'account' });
    const text = visibleText(history);
    expect(text).not.toContain('星芒账号');
    // 「注册邮箱」是历史账号登录框那一格的名字，不是叫人去注册。
    expect(text).not.toMatch(/注册(?!邮箱)/);
    expect(history.flatMap((topic) => topic.keywords)).not.toContain('注册');
  });

  it.each(['win', 'mac', 'linux'] as const)('keeps every %s chapter and step of the Xingmang package in the same order', (os) => {
    const shape = (topics: readonly TutorialTopic[]) => topics.map((topic) => [topic.id, topic.steps.map((entry) => [entry.page, entry.action])]);
    expect(shape(tutorialTopicsFor(os, 'api'))).toEqual(shape(tutorialTopicsFor(os)));
  });

  it('changes only the sign-in step and the account sentence in the switching chapter', () => {
    const history = tutorialTopicsFor('win', 'api');
    const changed = history.flatMap((topic, topicIndex) => topic.steps.flatMap((entry, stepIndex) => JSON.stringify(entry) === JSON.stringify(tutorialTopics[topicIndex].steps[stepIndex]) ? [] : [`${topic.id}:${stepIndex}`]));
    expect(changed).toEqual(['start:0', 'switch-account:1']);
    expect(JSON.stringify(history.find((topic) => topic.id === 'switch-account'))).toContain('（例如更换过账号）');
  });

  it('hands out the same list every time so the tutorial page and search keep their state', () => {
    expect(tutorialTopicsFor('win', 'api')).toBe(tutorialTopicsFor('mac', 'api'));
    expect(tutorialTopicsFor('linux', 'api')).toBe(tutorialTopicsFor('linux', 'api'));
    expect(tutorialTopicsFor('linux', 'api')).not.toBe(tutorialTopicsFor('win', 'api'));
  });
});
