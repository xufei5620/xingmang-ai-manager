use super::I;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Group {
    Appearance,
    Startup,
    Tools,
    Network,
    Notifications,
    Backup,
    Privacy,
    About,
}

impl Group {
    pub const ALL: [Self; 8] = [
        Self::Appearance,
        Self::Startup,
        Self::Tools,
        Self::Network,
        Self::Notifications,
        Self::Backup,
        Self::Privacy,
        Self::About,
    ];

    pub fn navigate(self, key: &str, columns: usize) -> Option<Self> {
        let index = self as usize;
        let count = Self::ALL.len();
        let next = match key {
            "home" => 0,
            "end" => count - 1,
            "up" => (index + count - columns) % count,
            "down" => (index + columns) % count,
            "left" if columns > 1 => (index + count - 1) % count,
            "right" if columns > 1 => (index + 1) % count,
            _ => return None,
        };
        Some(Self::ALL[next])
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Appearance => "外观显示",
            Self::Startup => "启动关闭",
            Self::Tools => "工具管理",
            Self::Network => "网络连接",
            Self::Notifications => "消息通知",
            Self::Backup => "备份迁移",
            Self::Privacy => "隐私数据",
            Self::About => "版本更新",
        }
    }

    pub fn icon(self) -> I {
        match self {
            Self::Appearance => I::Palette,
            Self::Startup => I::Play,
            Self::Tools => I::SquareTerminal,
            Self::Network => I::Link,
            Self::Notifications => I::MessageSquare,
            Self::Backup => I::FileClock,
            Self::Privacy => I::ShieldCheck,
            Self::About => I::RefreshCw,
        }
    }

    pub fn entries(self) -> &'static [Entry] {
        use Entry::*;
        match self {
            Self::Appearance => &[Theme, Motion, Reset],
            Self::Startup => &[Launch, Close, StartupCheck],
            Self::Tools => &[Manage, Instructions],
            Self::Network => &[Routes, Download, Diagnostics],
            Self::Notifications => &[Desktop, Activity],
            Self::Backup => &[Backups, Records],
            Self::Privacy => &[Account, Documents],
            Self::About => &[Version, Shortcuts, Guide, Help],
        }
    }

    pub fn guide_target(key: &str) -> Option<Self> {
        match key {
            "backups" => Some(Self::Backup),
            "version" => Some(Self::About),
            "privacy" => Some(Self::Privacy),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Entry {
    Theme,
    Motion,
    Reset,
    Launch,
    Close,
    StartupCheck,
    Manage,
    Instructions,
    Routes,
    Diagnostics,
    Desktop,
    Activity,
    Backups,
    Records,
    Account,
    Documents,
    Version,
    Shortcuts,
    Guide,
    Help,
    Download,
}

impl Entry {
    pub fn label(self) -> &'static str {
        match self {
            Self::Theme => "主题",
            Self::Motion => "减少动画",
            Self::Reset => "恢复默认外观",
            Self::Launch => "开机自动启动",
            Self::Close => "点击关闭按钮时",
            Self::StartupCheck => "启动时检查环境",
            Self::Manage => "安装与配置",
            Self::Instructions => "给 AI 的长期嘱咐",
            Self::Routes => match super::tools::realm() {
                xingmang_route_policy::Realm::Xingmang => "星芒账号线路",
                xingmang_route_policy::Realm::Legacy => "历史账号线路",
            },
            Self::Download => "下载来源",
            Self::Diagnostics => "环境检查",
            Self::Desktop => "桌面通知",
            Self::Activity => "当前活动",
            Self::Backups => "工具配置备份",
            Self::Records => "对话记录",
            Self::Account => "个人中心",
            Self::Documents => "用户协议与隐私政策",
            Self::Version => "当前版本",
            Self::Shortcuts => "快捷键",
            Self::Guide => "上手教程",
            Self::Help => "帮助与反馈",
        }
    }

    fn keywords(self) -> &'static str {
        match self {
            Self::Theme => "颜色 配色 皮肤 深色 夜间 暗色 浅色 白色 黑金 晨曦 theme dark light",
            Self::Motion => "欢迎页 动态效果 动效 暂停 motion",
            Self::Reset => "重置 恢复 浅色 默认 动画",
            Self::Launch => "开机 自启 自动启动",
            Self::Close => "关闭窗口 退出 托盘 后台",
            Self::StartupCheck => "检测 启动检查",
            Self::Manage => "命令行 终端 下载 安装位置 CLI Claude Code Codex Grok",
            Self::Instructions => "全局说明 记住 提示词 规矩 CLAUDE.md AGENTS.md",
            Self::Routes => "连接线路 中转线路 自动 线路1 线路2 直连 换线路 切换",
            Self::Download => "安装来源 下载源 镜像 下载慢 国内镜像 官方源 自动判断 npm",
            Self::Diagnostics => "网络检查 环境检测 本机 诊断 连不上",
            Self::Desktop => "消息提示 系统通知 提醒",
            Self::Activity => "进度 任务 安装 提醒",
            Self::Backups => "配置 立即备份 恢复 还原 找回配置",
            Self::Records => "聊天记录 导入 导出 JSON JSONL",
            Self::Account => "用户 账号 账户 登录 余额",
            Self::Documents => "条款 服务协议 隐私声明",
            Self::Version => "版本号 检查更新 自动更新 升级",
            Self::Shortcuts => "键盘 搜索 返回 Ctrl",
            Self::Guide => "新手 教程 指南 常见问题",
            Self::Help => "帮助中心 留言 反馈 客服 检查摘要",
        }
    }

    pub fn matches(self, group: Group, query: &str) -> bool {
        if query.is_empty() {
            return true;
        }
        let text =
            format!("{} {} {}", group.label(), self.label(), self.keywords()).to_ascii_lowercase();
        query
            .split_whitespace()
            .all(|word| text.contains(&word.to_ascii_lowercase()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hits(query: &str) -> Vec<Entry> {
        Group::ALL
            .into_iter()
            .flat_map(|group| {
                group
                    .entries()
                    .iter()
                    .copied()
                    .filter(move |entry| entry.matches(group, query))
            })
            .collect()
    }

    #[test]
    fn keyboard_navigation_wraps_and_respects_the_visible_columns() {
        assert_eq!(Group::Appearance.navigate("up", 1), Some(Group::About));
        assert_eq!(
            Group::Appearance.navigate("down", 4),
            Some(Group::Notifications)
        );
        assert_eq!(
            Group::Notifications.navigate("left", 4),
            Some(Group::Network)
        );
        assert_eq!(Group::About.navigate("home", 2), Some(Group::Appearance));
        assert_eq!(Group::About.navigate("k", 4), None);
        for (i, group) in Group::ALL.into_iter().enumerate() {
            assert_eq!(i, group as usize);
        }
    }

    #[test]
    fn search_combines_group_and_item_words_in_any_order() {
        assert_eq!(hits("  还原  备份 "), [Entry::Backups]);
        assert_eq!(hits("工具管理 AGENTS.md"), [Entry::Instructions]);
        assert_eq!(hits("jsonl 迁移"), [Entry::Records]);
        assert_eq!(hits("协议"), [Entry::Documents]);
        assert_eq!(hits("网络 安装来源"), [Entry::Download]);
        assert_eq!(hits("下载 官方源"), [Entry::Download]);
        assert_eq!(hits("连接线路"), [Entry::Routes]);
        assert_eq!(hits("中转 线路2"), [Entry::Routes]);
        assert!(hits("主题 账号").is_empty());
    }

    #[test]
    fn tutorials_open_the_section_containing_the_requested_control() {
        for (key, first) in [
            ("backups", Entry::Backups),
            ("version", Entry::Version),
            ("privacy", Entry::Account),
        ] {
            assert_eq!(Group::guide_target(key).unwrap().entries()[0], first);
        }
        assert_eq!(Group::guide_target("unsupported"), None);
    }

    #[test]
    fn each_control_occurs_once_in_search() {
        let entries = hits("");
        for (pos, item) in entries.iter().enumerate() {
            assert!(
                !entries[..pos].contains(item),
                "{item:?} has a duplicate control ID"
            );
            assert!(hits(item.label()).contains(item));
        }
    }
}
