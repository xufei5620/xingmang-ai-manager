//! 教程注册表、平台/站点筛选与跳转目标映射（对照 `tutorials.ts` / `pages.ts` / `business.ts` / `package-site.ts` / `install-result.ts`）。
macro_rules! def_enums { ($($n:ident { $($v:tt)* })*) => { $(#[derive(Debug, Clone, Copy, PartialEq, Eq)] pub enum $n { $($v)* })* }; }
def_enums! {
    WindowOs { Win, Mac, Linux }  PackageSite { Xm, Api }  FeedbackTab { Form, Log }
    Category { Start, Tools, Account, Trouble }  InstallTarget { Claude, Codex, Grok, CodexDesktop, Node, Python }
    AccountTab { Overview, Recharge, Usage, Keys, Security, Invite }
    SettingsSection { Appearance, Startup, Tools, Network, Notifications, Backup, Privacy, About, Backups, Version }
    PlainPage { Home, Chat, Sessions, Canvas, Video, Remote, Health, Extensions, Featured, Mcp, Skills, Plugins, Tutorial, Maintenance, Backups, Updates, Acceleration }
    StepTarget { Account(Option<AccountTab>), Settings(Option<SettingsSection>), Feedback(Option<FeedbackTab>), Page(PlainPage) }
    ResolvedTarget { Page(PlainPage), CreateVideo, CanvasWindow, Extensions(Option<&'static str>), Account(AccountTab), Settings { group: Option<SettingsSection>, row: Option<SettingsSection> }, Feedback(Option<FeedbackTab>) }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TutorialStep {
    pub target: StepTarget,
    pub note: &'static str,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TutorialTopic {
    pub id: &'static str,
    pub title: &'static str,
    pub category: Category,
    pub minutes: u8,
    pub has_reminders: bool,
    pub keywords: Vec<&'static str>,
    pub steps: Vec<TutorialStep>,
}
pub const TUTORIAL_CATEGORIES: &[(Option<Category>, &str, &str)] = &[
    (None, "all", "全部"),
    (Some(Category::Start), "start", "入门"),
    (Some(Category::Tools), "tools", "工具"),
    (Some(Category::Account), "account", "账号与费用"),
    (Some(Category::Trouble), "trouble", "出问题时"),
];
pub const LINUX_HIDDEN_TOPICS: &[&str] = &[
    "install",
    "config",
    "launch",
    "runtime-mac",
    "mac-desktop-apps",
];
pub const fn account_site_for(site: Option<PackageSite>) -> &'static str {
    match site {
        Some(PackageSite::Api) => "solov-api",
        _ => "solov",
    }
}
pub const fn settings_group_of(sec: SettingsSection) -> SettingsSection {
    match sec {
        SettingsSection::Backups => SettingsSection::Backup,
        SettingsSection::Version => SettingsSection::About,
        g => g,
    }
}
pub const fn install_guide_topic(id: InstallTarget, os: Option<WindowOs>) -> &'static str {
    match (id, os) {
        (InstallTarget::CodexDesktop, Some(WindowOs::Mac)) => "mac-desktop-apps",
        (InstallTarget::CodexDesktop, _) => "install",
        (InstallTarget::Node | InstallTarget::Python, Some(WindowOs::Mac)) => "runtime-mac",
        _ => "cli",
    }
}
pub fn filter_by_category(
    topics: &[TutorialTopic],
    filter: Option<Category>,
) -> Vec<&TutorialTopic> {
    topics
        .iter()
        .filter(|t| filter.is_none_or(|c| t.category == c))
        .collect()
}
pub fn resolve_step_target(target: StepTarget) -> Option<ResolvedTarget> {
    use {PlainPage as P, ResolvedTarget as R, SettingsSection as S, StepTarget as T};
    let settings = |sec: Option<S>| R::Settings {
        group: sec.map(settings_group_of),
        row: sec.filter(|s| matches!(s, S::Backups | S::Version)),
    };
    match target {
        T::Account(tab) => Some(R::Account(tab.unwrap_or(AccountTab::Overview))),
        T::Settings(sec) => Some(settings(sec)),
        T::Feedback(tab) => Some(R::Feedback(tab)),
        T::Page(P::Acceleration) => None,
        T::Page(P::Canvas) => Some(R::CanvasWindow),
        T::Page(P::Video) => Some(R::CreateVideo),
        T::Page(P::Maintenance) => Some(R::Page(P::Home)),
        T::Page(p @ (P::Featured | P::Mcp | P::Plugins | P::Skills)) => {
            Some(R::Extensions(Some(if p == P::Skills {
                "skills"
            } else {
                "plugins"
            })))
        }
        T::Page(P::Extensions) => Some(R::Extensions(None)),
        T::Page(p @ (P::Backups | P::Updates)) => Some(settings(Some(if p == P::Backups {
            S::Backups
        } else {
            S::Version
        }))),
        T::Page(p) => Some(R::Page(p)),
    }
}
pub fn base_catalog() -> Vec<TutorialTopic> {
    use {
        AccountTab as A, Category as C, FeedbackTab as F, PlainPage as P, SettingsSection as S,
        StepTarget as T,
    };
    let (st, sn, p) = (
        |target| TutorialStep { target, note: "" },
        |target, note| TutorialStep { target, note },
        |page| TutorialStep {
            target: T::Page(page),
            note: "",
        },
    );
    let row = |id,
               title,
               category,
               minutes,
               has_reminders,
               kws: &[&'static str],
               steps: &[TutorialStep]| TutorialTopic {
        id,
        title,
        category,
        minutes,
        has_reminders,
        keywords: kws.to_vec(),
        steps: steps.to_vec(),
    };
    vec![
        row(
            "start",
            "首次使用？请按以下 4 步操作",
            C::Start,
            5,
            true,
            &["新手", "Codex", "桌面端", "图形界面"],
            &[
                sn(T::Account(None), "登录星芒账号"),
                sn(T::Page(P::Home), "安装 Codex 桌面端"),
                p(P::Home),
                p(P::Home),
            ],
        ),
        row(
            "install",
            "Codex 桌面端怎么安装？",
            C::Start,
            4,
            false,
            &["Codex", "桌面端", "Windows", "Mac"],
            &[p(P::Home); 4],
        ),
        row(
            "config",
            "Codex 怎么连接账号、换模型？",
            C::Start,
            4,
            false,
            &["Codex", "桌面端", "配置", "模型"],
            &[p(P::Home); 4],
        ),
        row(
            "switch-account",
            "官方账号和当前账号怎么切换？",
            C::Account,
            2,
            false,
            &["切换", "官方账号", "当前账号", "Claude Desktop"],
            &[
                p(P::Home),
                sn(T::Page(P::Home), "（例如更换过星芒账号）"),
                p(P::Home),
                p(P::Health),
            ],
        ),
        row(
            "launch",
            "打开 Codex 后，怎么开始用？",
            C::Start,
            4,
            false,
            &["Codex", "桌面端", "打开", "文件夹"],
            &[p(P::Home); 4],
        ),
        row(
            "account",
            "账号、充值与额度",
            C::Account,
            4,
            false,
            &["个人中心", "登录", "注册", "余额", "充值"],
            &[
                st(T::Account(None)),
                st(T::Account(Some(A::Keys))),
                st(T::Account(Some(A::Recharge))),
                st(T::Account(Some(A::Usage))),
            ],
        ),
        row(
            "chat",
            "直接聊天与生成图片",
            C::Start,
            3,
            false,
            &["聊天", "问答", "图片", "模型"],
            &[p(P::Chat); 4],
        ),
        row(
            "sessions",
            "记录",
            C::Start,
            3,
            false,
            &["记录", "会话", "历史", "继续对话"],
            &[p(P::Sessions); 4],
        ),
        row(
            "canvas",
            "画布：从项目到生成结果",
            C::Tools,
            5,
            false,
            &["画布", "节点", "工作流", "项目"],
            &[p(P::Canvas); 4],
        ),
        row(
            "video",
            "视频剪辑：一句话生成短视频",
            C::Tools,
            5,
            false,
            &["视频", "剪辑", "分镜", "字幕"],
            &[p(P::Video); 4],
        ),
        row(
            "cli",
            "进阶：安装与使用命令行工具",
            C::Tools,
            5,
            false,
            &["CLI", "命令行", "Claude Code", "Codex CLI", "Git"],
            &[p(P::Home), p(P::Home), p(P::Home), p(P::Sessions)],
        ),
        row(
            "editor",
            "在 VS Code 或 Cursor 里用 Claude Code",
            C::Tools,
            3,
            false,
            &["VS Code", "Cursor", "编辑器", "Claude Code"],
            &[p(P::Home); 4],
        ),
        row(
            "mcp",
            "连接浏览器和文件夹",
            C::Tools,
            4,
            false,
            &["MCP", "浏览器", "外接工具", "插件"],
            &[p(P::Mcp), p(P::Mcp), p(P::Mcp), p(P::Home)],
        ),
        row(
            "skills",
            "技能",
            C::Tools,
            4,
            false,
            &["技能", "Skill", "导入", "全局"],
            &[p(P::Skills); 4],
        ),
        row(
            "plugins",
            "官方插件和插件市场",
            C::Tools,
            4,
            false,
            &["插件", "plugin", "市场", "官方市场"],
            &[p(P::Plugins); 4],
        ),
        row(
            "phone-remote",
            "用手机遥控 Codex",
            C::Tools,
            4,
            false,
            &["手机", "遥控", "飞书", "微信"],
            &[p(P::Remote); 4],
        ),
        row(
            "safety",
            "备份、更新与数据",
            C::Trouble,
            3,
            false,
            &["备份", "更新", "Mac", "钥匙串", "始终允许", "C 盘"],
            &[
                st(T::Settings(Some(S::Backups))),
                sn(T::Settings(Some(S::Version)), "现在安装"),
                st(T::Settings(Some(S::Privacy))),
            ],
        ),
        row(
            "runtime-mac",
            "Mac 上准备 Node.js 和 Python",
            C::Tools,
            4,
            false,
            &["Mac", "Node.js", "Python", "Homebrew"],
            &[p(P::Home), p(P::Home), p(P::Home), p(P::Home), p(P::Health)],
        ),
        row(
            "mac-desktop-apps",
            "Mac 上装桌面端",
            C::Tools,
            4,
            false,
            &["Mac", "Codex", "Claude Desktop", "桌面端"],
            &[p(P::Home); 4],
        ),
        row(
            "undo",
            "AI 修改出错，如何撤回？",
            C::Trouble,
            2,
            false,
            &["撤回", "rewind", "undo", "Esc"],
            &[p(P::Home); 3],
        ),
        row(
            "messages",
            "出现此提示怎么办",
            C::Trouble,
            4,
            false,
            &["报错", "提示", "登录过期", "余额", "日志"],
            &[
                st(T::Feedback(Some(F::Log))),
                p(P::Health),
                st(T::Account(None)),
                p(P::Home),
                st(T::Feedback(None)),
            ],
        ),
        row(
            "trouble",
            "出问题怎么办",
            C::Trouble,
            4,
            false,
            &["Codex", "桌面端", "报错", "检查", "反馈"],
            &[
                p(P::Home),
                p(P::Home),
                p(P::Home),
                p(P::Health),
                st(T::Feedback(None)),
            ],
        ),
    ]
}
pub fn tutorial_topics_for(os: WindowOs, site: Option<PackageSite>) -> Vec<TutorialTopic> {
    let (home, api) = (
        StepTarget::Page(PlainPage::Home),
        account_site_for(site) == "solov-api",
    );
    base_catalog()
        .into_iter()
        .filter_map(|mut t| {
            if os == WindowOs::Linux && LINUX_HIDDEN_TOPICS.contains(&t.id) {
                return None;
            }
            match (os, t.id) {
                (WindowOs::Linux, "start") => {
                    t.keywords = vec!["新手", "入门", "Codex", "Codex CLI", "命令行", "终端"];
                    t.steps[1].note = "安装 Codex CLI";
                }
                (WindowOs::Linux, "switch-account") => t.steps[1].note = "",
                (WindowOs::Linux, "cli") => t.steps[0].note = "sudo apt install -y git",
                (WindowOs::Linux, "safety") => {
                    t.keywords
                        .retain(|k| !matches!(*k, "Mac" | "钥匙串" | "始终允许" | "C 盘"));
                    t.keywords.extend(["安装窗口", "应用菜单"]);
                    t.steps[1].note = "安装新版本";
                }
                (WindowOs::Linux, "trouble") => {
                    t.keywords.retain(|&k| k != "桌面端");
                    t.steps.retain(|s| s.target != home);
                    t.steps.insert(
                        0,
                        TutorialStep {
                            target: home,
                            note: "点击「打开」后未看到终端窗口",
                        },
                    );
                }
                _ => {}
            }
            if api {
                t.keywords.retain(|&k| k != "注册");
                for s in &mut t.steps {
                    s.note = match s.note {
                        "登录星芒账号" => "登录历史账号",
                        "（例如更换过星芒账号）" => "（例如更换过账号）",
                        other => other,
                    };
                }
            }
            Some(t)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{
        AccountTab as A, Category as C, FeedbackTab as F, InstallTarget as I, PlainPage as P,
        ResolvedTarget as R, SettingsSection as S, StepTarget as T, *,
    };
    fn find<'a>(list: &'a [TutorialTopic], id: &str) -> &'a TutorialTopic {
        list.iter().find(|t| t.id == id).unwrap()
    }
    fn targets(t: &TutorialTopic) -> Vec<ResolvedTarget> {
        t.steps
            .iter()
            .map(|s| resolve_step_target(s.target).unwrap())
            .collect()
    }
    #[test]
    fn catalog_and_target_mapping() {
        let (win, alias) = (tutorial_topics_for(WindowOs::Win, None), |p| {
            resolve_step_target(T::Page(p))
        });
        assert_eq!(
            win.iter().map(|t| t.id).collect::<Vec<_>>(),
            [
                "start",
                "install",
                "config",
                "switch-account",
                "launch",
                "account",
                "chat",
                "sessions",
                "canvas",
                "video",
                "cli",
                "editor",
                "mcp",
                "skills",
                "plugins",
                "phone-remote",
                "safety",
                "runtime-mac",
                "mac-desktop-apps",
                "undo",
                "messages",
                "trouble"
            ]
        );
        assert_eq!(
            (
                TUTORIAL_CATEGORIES.len(),
                win.iter().map(|t| t.steps.len()).sum::<usize>(),
                &win
            ),
            (
                5,
                89,
                &tutorial_topics_for(WindowOs::Mac, Some(PackageSite::Xm))
            )
        );
        assert_eq!(
            [
                None,
                Some(C::Start),
                Some(C::Tools),
                Some(C::Account),
                Some(C::Trouble)
            ]
            .map(|c| filter_by_category(&win, c).len()),
            [22, 6, 10, 2, 4]
        );
        assert!(win.iter().all(|t| {
            t.id != "acceleration"
                && !t.keywords.contains(&"Gemini")
                && t.steps
                    .iter()
                    .all(|s| !matches!(s.target, T::Page(P::Maintenance | P::Acceleration)))
        }));
        assert_eq!(
            targets(find(&win, "account")),
            [
                R::Account(A::Overview),
                R::Account(A::Keys),
                R::Account(A::Recharge),
                R::Account(A::Usage)
            ]
        );
        assert_eq!(
            targets(find(&win, "safety")),
            [
                R::Settings {
                    group: Some(S::Backup),
                    row: Some(S::Backups)
                },
                R::Settings {
                    group: Some(S::About),
                    row: Some(S::Version)
                },
                R::Settings {
                    group: Some(S::Privacy),
                    row: None
                }
            ]
        );
        assert_eq!(
            (
                targets(find(&win, "messages"))[0],
                targets(find(&win, "messages"))[4]
            ),
            (R::Feedback(Some(F::Log)), R::Feedback(None))
        );
        assert_eq!(
            [P::Mcp, P::Plugins, P::Featured].map(alias),
            [Some(R::Extensions(Some("plugins"))); 3]
        );
        assert_eq!(
            [P::Skills, P::Extensions, P::Video, P::Canvas].map(alias),
            [
                Some(R::Extensions(Some("skills"))),
                Some(R::Extensions(None)),
                Some(R::CreateVideo),
                Some(R::CanvasWindow)
            ]
        );
        assert_eq!(
            [P::Maintenance, P::Backups, P::Updates, P::Acceleration].map(alias),
            [
                Some(R::Page(P::Home)),
                Some(R::Settings {
                    group: Some(S::Backup),
                    row: Some(S::Backups)
                }),
                Some(R::Settings {
                    group: Some(S::About),
                    row: Some(S::Version)
                }),
                None
            ]
        );
        assert_eq!(
            [
                (I::CodexDesktop, Some(WindowOs::Mac)),
                (I::CodexDesktop, Some(WindowOs::Win)),
                (I::Node, Some(WindowOs::Mac)),
                (I::Python, None),
                (I::Claude, Some(WindowOs::Mac)),
                (I::Codex, Some(WindowOs::Win)),
                (I::Grok, Some(WindowOs::Linux))
            ]
            .map(|(i, o)| find(&win, install_guide_topic(i, o)).title),
            [
                "Mac 上装桌面端",
                "Codex 桌面端怎么安装？",
                "Mac 上准备 Node.js 和 Python",
                "进阶：安装与使用命令行工具",
                "进阶：安装与使用命令行工具",
                "进阶：安装与使用命令行工具",
                "进阶：安装与使用命令行工具"
            ]
        );
    }
    #[test]
    fn linux_and_history_site_filtering() {
        let (win, linux) = (
            tutorial_topics_for(WindowOs::Win, None),
            tutorial_topics_for(WindowOs::Linux, None),
        );
        assert_eq!(
            (
                linux.iter().map(|t| t.id).collect::<Vec<_>>(),
                linux.len(),
                linux.iter().map(|t| t.steps.len()).sum::<usize>()
            ),
            (
                win.iter()
                    .map(|t| t.id)
                    .filter(|id| !LINUX_HIDDEN_TOPICS.contains(id))
                    .collect::<Vec<_>>(),
                17,
                66
            )
        );
        assert_eq!(
            (
                linux[0].id,
                linux[0].has_reminders,
                linux[0].steps[1].note,
                find(&linux, "cli").steps[0].note
            ),
            ("start", true, "安装 Codex CLI", "sudo apt install -y git")
        );
        assert_eq!(
            (
                targets(find(&linux, "trouble")),
                find(&linux, "safety").steps.len()
            ),
            (
                vec![R::Page(P::Home), R::Page(P::Health), R::Feedback(None)],
                3
            )
        );
        assert!(
            find(&linux, "safety").keywords.contains(&"安装窗口")
                && !find(&linux, "safety").keywords.contains(&"钥匙串")
                && !find(&linux, "trouble").keywords.contains(&"桌面端")
                && ["video", "editor", "phone-remote", "undo"]
                    .iter()
                    .all(|id| linux.iter().any(|t| t.id == *id))
        );
        let (api_win, api_linux) = (
            tutorial_topics_for(WindowOs::Win, Some(PackageSite::Api)),
            tutorial_topics_for(WindowOs::Linux, Some(PackageSite::Api)),
        );
        assert_eq!(
            (
                account_site_for(None),
                account_site_for(Some(PackageSite::Xm)),
                account_site_for(Some(PackageSite::Api)),
                api_win == tutorial_topics_for(WindowOs::Mac, Some(PackageSite::Api)),
                api_win != api_linux
            ),
            ("solov", "solov", "solov-api", true, true)
        );
        for (base, api) in [(&win, &api_win), (&linux, &api_linux)] {
            assert_eq!(
                (
                    api[0].steps[0].note,
                    api.iter().map(|t| (t.id, targets(t))).collect::<Vec<_>>()
                ),
                (
                    "登录历史账号",
                    base.iter().map(|t| (t.id, targets(t))).collect::<Vec<_>>()
                )
            );
            assert!(api.iter().all(|t| !t.keywords.contains(&"注册")
                && t.steps.iter().all(|s| !s.note.contains("星芒账号"))));
        }
        let diff = |a: &[TutorialTopic], b: &[TutorialTopic]| -> Vec<String> {
            a.iter()
                .zip(b)
                .flat_map(|(x, y)| {
                    x.steps
                        .iter()
                        .zip(&y.steps)
                        .enumerate()
                        .filter(|(_, (u, v))| u != v)
                        .map(move |(i, _)| format!("{}:{i}", x.id))
                })
                .collect()
        };
        assert_eq!(
            (
                diff(&win, &api_win),
                diff(&linux, &api_linux),
                find(&api_win, "switch-account").steps[1].note
            ),
            (
                vec!["start:0".into(), "switch-account:1".into()],
                vec!["start:0".into()],
                "（例如更换过账号）"
            )
        );
    }
}
