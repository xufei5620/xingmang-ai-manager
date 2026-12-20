use super::*;
use xingmang_account_service::Legal;

impl Colors {
    pub(super) fn button(self, view: Stateful<Div>, title: &'static str, icon: I) -> Stateful<Div> {
        self.interactive(view)
            .aria_label(title)
            .h(px(32.))
            .px(px(11.))
            .gap(px(6.))
            .justify_center()
            .border_1()
            .border_color(rgb(self.pick(0xd6dae1, 0x41454d)))
            .bg(rgb(self.panel()))
            .child(glyph(icon, 14.))
            .child(title)
    }

    fn theme_card(self, light: bool, cx: &Context<Desk>) -> Stateful<Div> {
        let selected = self.0 == light;
        let name = if light { "浅色" } else { "深色" };
        let preview = row()
            .w_full()
            .h(px(68.))
            .rounded(px(8.))
            .overflow_hidden()
            .border_1()
            .border_color(rgba(0x7f7f7f40))
            .bg(rgb(if light { 0xfbf9f6 } else { NIGHT }))
            .child(div().w(relative(0.26)).h_full().bg(rgba(0x7f7f7f2e)))
            .child(
                stack()
                    .h_full()
                    .w(relative(0.74))
                    .pt(px(16.))
                    .gap(px(8.))
                    .child(
                        div()
                            .ml(relative(0.11))
                            .w(relative(0.73))
                            .rounded(px(4.))
                            .h(px(8.))
                            .bg(rgba(0xd6aa62d9)),
                    )
                    .child(
                        div()
                            .ml(relative(0.11))
                            .w(relative(0.43))
                            .rounded(px(4.))
                            .h(px(8.))
                            .bg(rgba(0x7f7f7f66)),
                    ),
            );
        self.interactive(interactive(
            ("settings-theme", light as usize),
            move |s, w, c| {
                if s.light != light {
                    s.toggle_theme(w, c);
                    c.notify();
                }
            },
            cx,
        ))
        .aria_label(if selected {
            format!("{name}，已选择")
        } else {
            name.to_owned()
        })
        .flex_1()
        .min_w_0()
        .flex_col()
        .items_start()
        .p(px(8.))
        .rounded(px(12.))
        .border_1()
        .border_color(rgb(if selected { self.accent() } else { self.line() }))
        .when(selected, |d| d.bg(rgb(self.soft())))
        .child(preview)
        .child(
            row()
                .gap(px(8.))
                .px(px(2.))
                .pb(px(2.))
                .child(
                    row()
                        .size(px(16.))
                        .rounded(px(8.))
                        .border_1()
                        .border_color(rgb(if selected {
                            self.accent()
                        } else {
                            self.detail()
                        }))
                        .justify_center()
                        .when(selected, |d| d.child(dot(self.accent(), 8.))),
                )
                .child(name),
        )
    }

    fn appearance_switch(self, paused: bool, cx: &Context<Desk>) -> Stateful<Div> {
        self.interactive(interactive(
            "settings-motion",
            |s, w, c| {
                s.paused = !s.paused;
                s.save_appearance(local_state::Change::Animation, w, c);
                c.notify();
            },
            cx,
        ))
        .aria_label(if paused {
            "减少动画，已开启"
        } else {
            "减少动画，已关闭"
        })
        .px(px(4.))
        .h(px(32.))
        .child(self.note(if paused { "已开启" } else { "已关闭" }))
        .child(
            row()
                .w(px(38.))
                .h(px(22.))
                .px(px(3.))
                .rounded(px(11.))
                .bg(rgb(if paused {
                    self.accent()
                } else {
                    self.pick(0x8794a6, 0x565e6d)
                }))
                .when(paused, |d| d.justify_end())
                .child(dot(0xffffff, 16.)),
        )
    }

    fn shortcuts(self) -> Div {
        let back = if cfg!(target_os = "macos") {
            "⌘ ["
        } else {
            "Alt ←"
        };
        stack().gap(px(8.)).children(
            [
                ("搜索页面和操作", HOTKEY),
                ("返回上一页", back),
                ("搜索设置或记录", "/"),
                ("收起菜单或退出输入框", "Esc"),
            ]
            .into_iter()
            .map(|(name, keys)| {
                row()
                    .gap(px(8.))
                    .child(self.note(name).min_w_0().flex_1())
                    .child(
                        self.note(keys)
                            .px(px(8.))
                            .py(px(2.))
                            .rounded(px(5.))
                            .flex_shrink_0()
                            .border_1()
                            .border_color(rgb(self.line())),
                    )
            }),
        )
    }
}

impl Desk {
    pub(super) fn settings_entry(&self, entry: Entry, width: f32, cx: &Context<Self>) -> Div {
        let colors = Colors(self.light);
        let cell = stack()
            .min_w_0()
            .px(px(if width < 420. { 13. } else { 18. }))
            .py(px(14.));
        let title = label(entry.label());
        let link = |page: Page, caption: &'static str| {
            colors.button(
                go(("settings-open", entry as usize), Target::Page(page), cx),
                caption,
                I::ArrowUpRight,
            )
        };
        let mut buttons = row().flex_wrap().gap(px(8.)).flex_shrink_0();
        let mut has_control = true;
        let detail = match entry {
            Entry::Theme => {
                return cell.gap(px(12.)).child(title).child(
                    row()
                        .w_full()
                        .max_w(px(600.))
                        .gap(px(10.))
                        .child(colors.theme_card(true, cx))
                        .child(colors.theme_card(false, cx)),
                );
            }
            Entry::Motion => {
                buttons = buttons.child(colors.appearance_switch(self.paused, cx));
                "暂停欢迎页的动态效果。"
            }
            Entry::Reset => {
                if self.light && !self.paused {
                    buttons = buttons.child(colors.note("已是默认外观"));
                } else {
                    buttons = buttons.child(colors.button(
                        interactive(
                            "settings-restore-appearance",
                            |s, w, c| {
                                s.paused = false;
                                s.light = true;
                                s.save_appearance(local_state::Change::ResetColorsAndMotion, w, c);
                                c.notify();
                            },
                            cx,
                        ),
                        "恢复默认",
                        I::RotateCcw,
                    ));
                }
                "切换到浅色主题并重新开启动画。"
            }
            Entry::Launch => {
                has_control = false;
                "预览版不会修改系统的开机启动项。"
            }
            Entry::Close => {
                has_control = false;
                "关闭工作台前，请先完成正在进行的安装、终端任务和导出。"
            }
            Entry::StartupCheck => {
                buttons = buttons.child(link(Page::Inspect, "前往检查页"));
                "启动时不自动扫描本机。需要时可手动检查。"
            }
            Entry::Manage => {
                buttons = buttons.child(link(Page::Manage, "管理工具"));
                "选择工具，查看安装方式、版本和配置。"
            }
            Entry::Instructions => {
                buttons = buttons.child(link(Page::Manage, "前往配置"));
                "在「安装与配置」中打开「长期嘱咐」，为命令行工具添加常用要求。"
            }
            Entry::Routes | Entry::Download => {
                return self.network_control(cell, entry, width, cx);
            }
            Entry::Diagnostics => {
                buttons = buttons.child(link(Page::Inspect, "前往检查页"));
                "核对本机工具和运行环境。检查页暂不测试线上连接。"
            }
            Entry::Desktop => {
                has_control = false;
                "本次预览在工作台内显示进度和提示，不发送系统通知。"
            }
            Entry::Activity => {
                let (message, target) = if self.manager.busy() {
                    ("正在处理工具操作。", Some(Page::Manage))
                } else if self.scanning() {
                    ("正在检查本机工具。", Some(Page::Inspect))
                } else if self.history.writing {
                    ("正在导出对话记录。", Some(Page::History))
                } else {
                    ("当前没有正在进行的工具操作、环境检查或记录导出。", None)
                };
                if let Some(page) = target {
                    buttons = buttons.child(link(page, "查看进度"));
                } else {
                    has_control = false;
                }
                message
            }
            Entry::Backups => return self.backup_panel(width, cx),
            Entry::Records => {
                buttons = buttons.child(link(Page::History, "前往记录"));
                "打开已有的对话备份，或导出已载入的对话。"
            }
            Entry::Account => {
                buttons = buttons.child(link(Page::Account, "前往个人中心"));
                "查看账号状态与用量。"
            }
            Entry::Documents => {
                for (kind, name, id) in [
                    (Legal::Terms, "用户协议", "settings-terms"),
                    (Legal::Privacy, "隐私政策", "settings-privacy"),
                ] {
                    buttons = buttons.child(colors.button(
                        interactive(
                            id,
                            move |s, w, c| {
                                if s.nav.page() == Page::Settings
                                    && !s.composing(c)
                                    && !s.drawer
                                    && s.command.active.is_none()
                                {
                                    s.visit(Page::Account, w, c);
                                    s.account_do(account::Do::Legal(kind), w, c);
                                }
                            },
                            cx,
                        ),
                        name,
                        I::BookOpen,
                    ));
                }
                ""
            }
            Entry::Version => {
                buttons = buttons.child(colors.note(concat!("v", env!("CARGO_PKG_VERSION"))));
                "星芒 AI 管理工具 · 本地预览版，暂不提供自动更新。"
            }
            Entry::Shortcuts => return cell.gap(px(11.)).child(title).child(colors.shortcuts()),
            Entry::Guide => {
                buttons = buttons.child(link(Page::Guide, "查看教程"));
                "了解工具准备、对话记录和画布的基本操作。"
            }
            Entry::Help => {
                buttons = buttons.child(link(Page::Help, "前往反馈"));
                "查看检查摘要、整理问题或联系客户支持。"
            }
        };
        let vertical = width < 385. || (entry == Entry::Documents && width < 465.);
        let copy = stack()
            .gap(px(3.))
            .min_w_0()
            .when(!vertical, |d| d.flex_1())
            .child(title)
            .when(!detail.is_empty(), |d| d.child(colors.note(detail)));
        cell.gap(px(12.))
            .when(!vertical, |d| d.flex_row().items_center())
            .child(copy)
            .when(has_control, |d| d.child(buttons))
    }
}
