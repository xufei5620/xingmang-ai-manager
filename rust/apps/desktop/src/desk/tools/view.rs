use super::theme::{ButtonKind, LayoutSize, Tone, ToolsTheme};
use super::*;

const DESKTOP_TOOLS: [Tool; 4] = [
    Tool::CodexDesktop,
    Tool::ClaudeDesktop,
    Tool::AntigravityDesktop,
    Tool::WorkBuddy,
];
const COLUMN_GAP: f32 = 14.0;

fn inner_content_width(width: f32) -> (f32, f32) {
    let pad = match LayoutSize::from_width(width) {
        LayoutSize::Compact => 12.,
        LayoutSize::Medium => 14.,
        LayoutSize::Wide => 16.,
    };
    (pad, (width - pad * 2.0).max(240.0))
}

fn card_column_widths(inner_width: f32) -> Option<(f32, f32)> {
    if !LayoutSize::two_columns(inner_width) {
        return None;
    }
    let left = (inner_width * 0.46).max(380.0);
    let right = inner_width - left - COLUMN_GAP;
    Some((left, right))
}

fn page_shell(theme: ToolsTheme, pad: f32) -> Div {
    stack()
        .w_full()
        .min_w_0()
        .p(px(pad))
        .rounded(px(14.))
        .bg(rgb(theme.surface))
        .text_color(rgb(theme.text))
}

fn line_picker(
    label: &'static str,
    value: Line,
    current: Line,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Stateful<Div> {
    let active = value == current;
    theme
        .segment(
            theme.action(
                ("profile-line", value as usize),
                move |desk, _, c| {
                    if desk.nav.page() == Page::Manage
                        && !desk.manager.busy()
                        && !desk.manager.confirming()
                        && !desk.composing(c)
                        && !desk.drawer
                        && desk.command.active.is_none()
                    {
                        desk.manager.line = value;
                        desk.manager.status = None;
                        c.notify();
                    }
                },
                cx,
            ),
            active,
        )
        .flex_1()
        .min_w(px(64.))
        .child(label)
}

fn profile_file(t: Tool, international: bool) -> &'static str {
    match t {
        Tool::Claude => "claude / settings.json",
        Tool::ClaudeDesktop => "claude-desktop / Claude-3p 与归属记录",
        Tool::Codex | Tool::CodexDesktop => "codex / config.toml + auth.json",
        Tool::Grok => "grok / config.toml",
        Tool::AntigravityCli | Tool::AntigravityDesktop => "antigravity / config.json",
        Tool::WorkBuddy if international => "workbuddy-ai / models.json",
        Tool::WorkBuddy => "workbuddy / models.json",
    }
}

fn profile_hint(summary: Option<Summary>) -> (&'static str, Tone) {
    match summary {
        Some(s) if s.has_main && s.has_backup => ("已有配置和备份", Tone::Ok),
        Some(s) if s.has_main => ("已有配置", Tone::Info),
        Some(s) if s.has_backup => ("空配置，有备份", Tone::Warn),
        Some(_) => ("尚未写入", Tone::Neutral),
        None => ("待检查", Tone::Neutral),
    }
}

fn tile_status(tested: bool, installable: bool) -> (&'static str, Tone) {
    if tested {
        ("本次复检通过", Tone::Ok)
    } else if installable {
        ("可独立试装", Tone::Info)
    } else {
        ("可试用配置", Tone::Neutral)
    }
}

fn stage_label(stage: Stage, local: bool) -> &'static str {
    match stage {
        Stage::Preparing => "准备安装",
        Stage::Downloading(..) => "正在下载安装包",
        Stage::Copying(_) if local => "正在读取本地安装包",
        Stage::Copying(_) => "正在从官方源下载",
        Stage::NodeRuntime => "正在准备独立 Node.js 环境",
        Stage::NpmReference => "正在核对 npm 官方依赖",
        Stage::NpmResolve(distribution::Origin::Mirror) => "正在核对镜像依赖",
        Stage::NpmResolve(_) => "正在核对官方源依赖",
        Stage::NpmVerify => "正在核对包内容和签名",
        Stage::NpmOffline => "正在从本次缓存离线安装",
        Stage::NpmStage => "正在检查离线安装的版本",
        Stage::Extracting => "正在展开安装文件",
        Stage::Checking if cfg!(target_os = "linux") => "正在核对文件摘要和架构",
        Stage::Checking => "正在核对文件和签名",
        Stage::Activating => "正在切换预览版本",
        Stage::Testing => "正在复检程序版本",
        Stage::Reverting => "正在回到之前的状态",
    }
}

impl Desk {
    pub(in crate::desk) fn manage_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let theme = ToolsTheme::new(self.light);
        let (page_pad, inner_width) = inner_content_width(width);
        let size = LayoutSize::from_width(inner_width);
        let m = &self.manager;
        let t = m.tool;
        let locked = m.busy() || m.confirming();

        if let Some(
            choice @ (Pending::Runtime(_)
            | Pending::RuntimeResult(_)
            | Pending::Location(_)
            | Pending::Starter(_)),
        ) = &m.pending
        {
            return page_shell(theme, page_pad)
                .gap(px(size.section_gap()))
                .child(self.tool_confirmation(choice, inner_width, theme, cx));
        }
        // Keep native system actions separate from the isolated CLI banner.
        if let Some(job) = &m.active
            && matches!(
                job.status,
                Activity::Runtime | Activity::AddDesktop | Activity::OpenDesktop
            )
        {
            return page_shell(theme, page_pad).child(self.tool_progress(
                job,
                inner_width,
                theme,
                cx,
            ));
        }
        if let Some(choice @ (Pending::AddDesktop(_) | Pending::OpenDesktop(_))) = &m.pending {
            return page_shell(theme, page_pad).child(self.tool_confirmation(
                choice,
                inner_width,
                theme,
                cx,
            ));
        }

        let cli_tools: Vec<Tool> = TOOLS_MANAGED
            .iter()
            .copied()
            .filter(|tool| self.tools.contains(tool))
            .collect();
        let tile_cols = LayoutSize::tile_columns(inner_width, cli_tools.len());
        let tile_rows =
            stack()
                .w_full()
                .min_w_0()
                .gap(px(10.))
                .children(cli_tools.chunks(tile_cols).map(|chunk| {
                    let mut line = row().w_full().min_w_0().gap(px(10.));
                    for &tool in chunk {
                        line = line.child(self.cli_tool_tile(
                            tool,
                            tool == t,
                            locked,
                            size,
                            theme,
                            cx,
                        ));
                    }
                    for _ in chunk.len()..tile_cols {
                        line = line.child(div().flex_1().min_w_0());
                    }
                    line
                }));

        let header = ToolsTheme::wrap_row(8.)
            .child(
                row()
                    .flex_wrap()
                    .items_center()
                    .gap(px(8.))
                    .child(theme.page_title("命令行工具"))
                    .child(theme.badge("独立预览区", Tone::Ok)),
            )
            .child(gap())
            .child(
                row()
                    .flex_wrap()
                    .items_center()
                    .gap(px(6.))
                    .when(
                        !locked && runtime::Review::current(m.order).is_some(),
                        |r| {
                            r.child(theme.control(
                                "runtime-review",
                                Self::request_runtime,
                                Some(I::Box),
                                "运行环境",
                                ButtonKind::Secondary,
                                cx,
                            ))
                        },
                    )
                    .when(!locked, |r| {
                        r.child(theme.control(
                            "tool-notes",
                            |s, w, c| s.work_on_tool(Work::OpenNotes, w, c),
                            Some(I::FileText),
                            "长期嘱咐",
                            ButtonKind::Secondary,
                            cx,
                        ))
                    })
                    .child(theme.control(
                        "tool-path",
                        |s, _, c| {
                            if let Some(p) = &s.manager.root {
                                c.write_to_clipboard(ClipboardItem::new_string(
                                    p.to_string_lossy().into_owned(),
                                ));
                                s.notice = Some("已复制独立预览目录路径");
                            } else {
                                s.notice = Some(ROOT_ERROR);
                            }
                            c.notify();
                        },
                        Some(I::Copy),
                        "复制目录路径",
                        ButtonKind::Ghost,
                        cx,
                    )),
            );

        let mut page = page_shell(theme, page_pad)
            .gap(px(size.section_gap()))
            .child(header)
            .child(tile_rows);

        if let Some(job) = &m.active {
            return page.child(self.tool_progress(job, inner_width, theme, cx));
        }
        if let Some(choice) = &m.pending {
            return page.child(self.tool_confirmation(choice, inner_width, theme, cx));
        }
        if self.tools.contains(&Tool::WorkBuddy) {
            page = page.child(self.other_profiles(theme, cx));
        }
        if let Some((message, warning)) = m.status {
            let tone = if warning { Tone::Warn } else { Tone::Ok };
            let (fg, _, _) = theme.tone_colors(tone);
            let icon = if warning {
                I::CircleAlert
            } else {
                I::CircleCheck
            };
            let close = theme
                .action(
                    "tool-result-close",
                    |s, _, c| {
                        s.manager.status = None;
                        c.notify()
                    },
                    cx,
                )
                .aria_label("收起工具结果")
                .size(px(26.))
                .justify_center()
                .rounded(px(6.))
                .text_color(rgb(fg))
                .child(glyph(I::Close, 15.));
            page = page.child(theme.banner(icon, tone, message).child(close));
        }

        let cards = if let Some((left, right)) = card_column_widths(inner_width) {
            let download = self.package_card(left, theme, cx);
            let preferences = self.profile_card(right, theme, cx);
            row()
                .w_full()
                .min_w_0()
                .items_start()
                .gap(px(COLUMN_GAP))
                .child(download.w(px(left)).flex_shrink_0())
                .child(preferences.flex_1().min_w_0())
        } else {
            stack()
                .w_full()
                .min_w_0()
                .gap(px(12.))
                .child(self.package_card(inner_width, theme, cx))
                .child(self.profile_card(inner_width, theme, cx))
        };

        page.child(cards)
            .children(self.first_card(cx))
            .child(theme.banner(
                I::ShieldCheck,
                Tone::Neutral,
                "预览区与原工具分开保存。不会修改系统 PATH、全局 Node.js 或原有账号配置。",
            ))
    }

    fn cli_tool_tile(
        &self,
        tool: Tool,
        selected: bool,
        locked: bool,
        size: LayoutSize,
        theme: ToolsTheme,
        cx: &Context<Self>,
    ) -> Div {
        let tested = self.manager.finished.iter().any(|(item, _)| *item == tool);
        let installable = distribution::package(tool).is_ok();
        let (status_label, status_tone) = tile_status(tested, installable);
        let (status_fg, _, _) = theme.tone_colors(status_tone);
        let name = if tool == Tool::AntigravityCli {
            "Antigravity"
        } else {
            tool.title()
        };
        let logo_size = if size.is_compact() { 30. } else { 34. };
        let core = row()
            .w_full()
            .min_w_0()
            .gap(px(10.))
            .child(theme.tool_logo(tool, logo_size))
            .child(
                stack()
                    .flex_1()
                    .min_w_0()
                    .gap(px(2.))
                    .child(
                        div()
                            .truncate()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_size(px(14.))
                            .line_height(px(19.))
                            .text_color(rgb(theme.text))
                            .child(name),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_size(px(11.5))
                            .line_height(px(16.))
                            .text_color(rgb(if tested { status_fg } else { theme.muted }))
                            .child(status_label),
                    ),
            )
            .child(
                glyph(if selected { I::CircleCheck } else { I::Circle }, 15.)
                    .flex_shrink_0()
                    .text_color(rgb(if selected { theme.gold } else { theme.muted })),
            );

        let bg = if selected { theme.active } else { theme.panel };
        let border = if selected { theme.gold } else { theme.line };
        let hover_bg = if selected { theme.active } else { theme.hover };
        let hover_border = if selected { theme.gold } else { theme.border };

        if locked {
            return row()
                .flex_1()
                .min_w_0()
                .min_h(px(66.))
                .px(px(12.))
                .py(px(10.))
                .rounded(px(11.))
                .border_1()
                .border_color(rgb(border))
                .bg(rgb(bg))
                .opacity(0.75)
                .child(core);
        }

        div().flex_1().min_w_0().child(
            theme
                .action(
                    ("managed-tool", tool as usize),
                    move |s, w, c| s.choose_manager_tool(tool, w, c),
                    cx,
                )
                .aria_label(tool.title())
                .aria_selected(selected)
                .w_full()
                .min_w_0()
                .min_h(px(66.))
                .px(px(12.))
                .py(px(10.))
                .rounded(px(11.))
                .border_1()
                .border_color(rgb(border))
                .bg(rgb(bg))
                .shadow(theme.card_shadow())
                .hover(move |s| {
                    s.bg(rgb(hover_bg))
                        .border_color(rgb(hover_border))
                        .text_color(rgb(theme.text))
                })
                .focus_visible(move |s| {
                    s.bg(rgb(hover_bg))
                        .border_color(rgb(theme.focus))
                        .shadow(theme.focus_ring())
                })
                .child(core),
        )
    }

    fn other_profiles(&self, theme: ToolsTheme, cx: &Context<Self>) -> Div {
        let mut pills = row().flex_1().min_w_0().flex_wrap().gap(px(6.));
        for tool in DESKTOP_TOOLS {
            if self.tools.contains(&tool) {
                let active = self.manager.tool == tool;
                let label = if tool == Tool::AntigravityDesktop {
                    "Antigravity 桌面端"
                } else {
                    tool.title()
                };
                let bg = if active { theme.active } else { theme.panel };
                let border = if active {
                    theme.accent_border
                } else {
                    theme.line
                };
                let hover_bg = if active { theme.active } else { theme.hover };
                pills = pills.child(
                    theme
                        .action(
                            ("desktop-profile", tool as usize),
                            move |s, w, c| s.choose_manager_tool(tool, w, c),
                            cx,
                        )
                        .aria_label(label)
                        .aria_selected(active)
                        .h(px(30.))
                        .px(px(10.))
                        .gap(px(6.))
                        .rounded(px(8.))
                        .border_1()
                        .border_color(rgb(border))
                        .bg(rgb(bg))
                        .text_size(px(12.5))
                        .font_weight(if active {
                            FontWeight::SEMIBOLD
                        } else {
                            FontWeight::MEDIUM
                        })
                        .text_color(rgb(if active { theme.accent } else { theme.text }))
                        .hover(move |s| {
                            s.bg(rgb(hover_bg))
                                .border_color(rgb(if active { theme.gold } else { theme.border }))
                                .text_color(rgb(if active { theme.accent } else { theme.text }))
                        })
                        .focus_visible(move |s| {
                            s.bg(rgb(hover_bg))
                                .border_color(rgb(theme.focus))
                                .shadow(theme.focus_ring())
                        })
                        .child(theme.tool_logo(tool, 18.))
                        .child(label),
                );
            }
        }
        theme.subcard().py(px(9.)).px(px(12.)).child(
            ToolsTheme::wrap_row(8.)
                .child(
                    row()
                        .gap(px(6.))
                        .flex_shrink_0()
                        .child(glyph(I::Monitor, 14.).text_color(rgb(theme.detail)))
                        .child(
                            theme
                                .detail_text("桌面工具")
                                .font_weight(FontWeight::MEDIUM),
                        ),
                )
                .child(pills),
        )
    }

    fn linked_desktop(&self, width: f32, theme: ToolsTheme, cx: &Context<Self>) -> Option<Div> {
        let tool = self.manager.tool;
        if let Some(plan) = desktop::current(tool) {
            let info = self
                .manager
                .desktop_version
                .as_ref()
                .filter(|(t, _)| *t == tool)
                .map(|(_, info)| info);
            let receipt = self
                .manager
                .verified
                .as_ref()
                .filter(|(t, _)| *t == tool)
                .map(|(_, r)| r);
            let local = self
                .manager
                .installed_desktop
                .as_ref()
                .filter(|(t, _)| *t == tool)
                .map(|(_, r)| r);
            return Some(
                desktop_card::render(tool, &plan, info, local, receipt, theme, cx)
                    .child(theme.divider())
                    .child(first_install::action(self.add_mode(), width, theme, cx))
                    .children(self.codex_preferences(theme, cx))
                    .children(self.uninstall_help(theme, cx)),
            );
        }
        if tool != Tool::WorkBuddy {
            return None;
        }
        let editions = theme
            .segment_group()
            .children([("国内版", false), ("海外版", true)].map(|(title, intl)| {
                let active = self.manager.international == intl;
                theme
                    .segment(
                        theme.action(
                            ("wb-edition", intl as usize),
                            move |s, w, c| {
                                if s.manager.composing(c) {
                                    return;
                                }
                                let checked = s.manager.buddy.take();
                                s.manager.leave(w, c);
                                s.manager.buddy = checked;
                                s.manager.international = intl;
                                s.manager.summary = None;
                                s.manager.status = None;
                                c.notify();
                            },
                            cx,
                        ),
                        active,
                    )
                    .child(title)
            }));

        let mut card = theme
            .card_for(width)
            .child(theme.section_header(I::Monitor, "桌面配置", Some(("仅配置", Tone::Info))))
            .child(
                row()
                    .gap(px(10.))
                    .child(theme.tool_logo(tool, 30.))
                    .child(theme.title(tool.title())),
            )
            .child(theme.detail_text(
                "可分别配置 WorkBuddy 国内版和海外版。两版都使用 Chat Completions，需自行安装客户端。",
            ))
            .child(row().flex_wrap().gap(px(8.)).child(editions));

        if cfg!(any(windows, target_os = "macos")) {
            card = card.child(theme.divider()).child(buddy_card::render(
                self.manager.buddy.as_deref(),
                self.manager.international,
                width,
                theme,
                cx,
            ));
        }
        Some(card.children(self.uninstall_help(theme, cx)))
    }

    fn sources_label(&self, pkg: &distribution::Package) -> &'static str {
        match self.manager.tool {
            _ if pkg.npm_sources => match self.manager.order {
                Order::Auto => "自动选择 · 镜像 / npm",
                Order::MirrorFirst => "国内镜像 → npm",
                Order::OfficialFirst => "npm → 国内镜像",
            },
            Tool::Grok if self.account.connected() => "星芒 → xAI / Google",
            Tool::Grok => "xAI → Google",
            Tool::AntigravityCli if self.account.connected() => "星芒 → Google",
            Tool::AntigravityCli => "Google",
            _ => "独立配置",
        }
    }

    fn package_card(&self, width: f32, theme: ToolsTheme, cx: &Context<Self>) -> Div {
        if let Some(card) = self.linked_desktop(width, theme, cx) {
            return card;
        }
        let t = self.manager.tool;
        let m = &self.manager;
        let (channel_tag, channel_tone) = if m.channel == Channel::Recommended {
            ("推荐版本", Tone::Ok)
        } else {
            ("其他已验证版本", Tone::Info)
        };
        let mut card = theme.card_for(width).child(theme.section_header(
            I::Download,
            "试装程序",
            Some((channel_tag, channel_tone)),
        ));
        match distribution::package_for(t, self.manager.channel) {
            Ok(pkg) => {
                let hints = [
                    (
                        I::CloudDownload,
                        "下载顺序",
                        self.sources_label(&pkg).to_owned(),
                    ),
                    (
                        I::Box,
                        "程序包",
                        format!("{:.1} MiB", pkg.bytes as f64 / 1048576.),
                    ),
                    (
                        I::BadgeCheck,
                        "安装校验",
                        if cfg!(target_os = "linux") {
                            "摘要、架构和版本"
                        } else {
                            "摘要、发布者和版本"
                        }
                        .into(),
                    ),
                ];
                let version_row = ToolsTheme::wrap_row(8.)
                    .child(theme.tool_logo(t, 30.))
                    .child(theme.title(t.title()))
                    .child(theme.badge(format!("v{}", pkg.version), Tone::Ok))
                    .child(gap())
                    .when(
                        distribution::package_for(t, Channel::Alternate).is_ok(),
                        |d| {
                            d.child(
                                theme
                                    .control(
                                        "version-choice",
                                        |s, _, c| {
                                            if s.manager.composing(c) {
                                                return;
                                            }
                                            let m = &mut s.manager;
                                            m.channel = if m.channel == Channel::Recommended {
                                                Channel::Alternate
                                            } else {
                                                Channel::Recommended
                                            };
                                            m.status = None;
                                            m.last_source = None;
                                            c.notify();
                                        },
                                        Some(I::RefreshCw),
                                        if m.channel == Channel::Recommended {
                                            "其他版本"
                                        } else {
                                            "用推荐版"
                                        },
                                        ButtonKind::Link,
                                        cx,
                                    )
                                    .aria_label("切换已验证的安装版本"),
                            )
                        },
                    );

                let meta_box = theme
                    .subcard()
                    .gap(px(6.))
                    .children(hints.into_iter().map(|(icon, key, val)| {
                        ToolsTheme::wrap_row(8.)
                            .child(
                                row()
                                    .gap(px(6.))
                                    .flex_shrink_0()
                                    .child(glyph(icon, 14.).text_color(rgb(theme.muted)))
                                    .child(theme.note(key)),
                            )
                            .child(gap())
                            .child(
                                div()
                                    .min_w_0()
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(rgb(theme.text))
                                    .child(val),
                            )
                    }))
                    .child(theme.divider())
                    .child(
                        ToolsTheme::wrap_row(8.)
                            .when(pkg.managed_npm, |d| {
                                d.child(
                                    theme
                                        .control(
                                            "npm-mode",
                                            |s, _, c| {
                                                if !s.manager.busy()
                                                    && !s.manager.composing(c)
                                                    && !s.manager.confirming()
                                                {
                                                    s.manager.managed_npm = !s.manager.managed_npm;
                                                    s.manager.status = None;
                                                    c.notify();
                                                }
                                            },
                                            None,
                                            if m.managed_npm {
                                                "托管 npm 安装 ↻"
                                            } else {
                                                "独立包安装 ↻"
                                            },
                                            ButtonKind::Link,
                                            cx,
                                        )
                                        .aria_label("切换独立包安装和托管 npm 安装"),
                                )
                            })
                            .when(!pkg.managed_npm, |d| {
                                d.child(theme.note("也可选择同版本本地包"))
                            })
                            .child(gap())
                            .when(pkg.npm_sources, |d| {
                                d.child(
                                    theme
                                        .control(
                                            "source-choice",
                                            |s, w, c| {
                                                if s.nav.page() == Page::Manage
                                                    && s.set_download_order(
                                                        s.manager.order.next(),
                                                        w,
                                                        c,
                                                    )
                                                {
                                                    s.manager.status = None;
                                                }
                                            },
                                            None,
                                            format!("下载源 · {} ↻", m.order.label()),
                                            ButtonKind::Link,
                                            cx,
                                        )
                                        .aria_label("切换下载源顺序"),
                                )
                            }),
                    )
                    .child(
                        theme.code_box().py(px(6.)).px(px(10.)).child(
                            div()
                                .w_full()
                                .min_w_0()
                                .text_size(px(12.))
                                .line_height(px(17.))
                                .text_color(rgb(theme.info))
                                .child(pkg.archive),
                        ),
                    );

                let install_actions = ToolsTheme::wrap_row(8.)
                    .child(theme.control(
                        "cli-download",
                        Self::request_official,
                        Some(I::ArrowDownToLine),
                        "下载安装",
                        ButtonKind::Primary,
                        cx,
                    ))
                    .child(theme.control(
                        "cli-pick",
                        Self::pick_tool_archive,
                        Some(I::FolderOpen),
                        "选择安装包",
                        ButtonKind::Secondary,
                        cx,
                    ));

                let maintain_actions = ToolsTheme::wrap_row(8.)
                    .child(theme.control(
                        "cli-recheck",
                        |s, w, c| s.work_on_tool(Work::Check, w, c),
                        Some(I::RefreshCw),
                        "复检已装版本",
                        ButtonKind::Link,
                        cx,
                    ))
                    .child(gap())
                    .child(theme.control(
                        "cli-remove",
                        |s, w, c| s.work_on_tool(Work::ReviewRemoval, w, c),
                        Some(I::Trash),
                        "移除预览程序",
                        ButtonKind::Ghost,
                        cx,
                    ));

                card = card
                    .child(version_row)
                    .child(meta_box)
                    .child(install_actions)
                    .child(maintain_actions)
                    .when(m.default_mode() != ProfileMode::Original, |d| {
                        d.child(
                            theme.subcard().py(px(10.)).child(
                                ToolsTheme::wrap_row(8.)
                                    .child(theme.control(
                                        "cli-launch",
                                        Self::request_cli,
                                        Some(I::ArrowRight),
                                        if m.running_cli() {
                                            "终端运行中"
                                        } else if self.account.connected() {
                                            "打开终端"
                                        } else {
                                            "本机试运行"
                                        },
                                        ButtonKind::Secondary,
                                        cx,
                                    ))
                                    .child(
                                        theme
                                            .note(if self.account.connected() {
                                                "选择项目后确认打开"
                                            } else {
                                                "用本机模拟回答检查配置"
                                            })
                                            .flex_1()
                                            .min_w_0(),
                                    ),
                            ),
                        )
                    });

                if let Some((from, to)) = m.reversion
                    && let Some(action) = revert::action(t, from, to, theme, cx)
                {
                    card = card.child(theme.divider()).child(action);
                }
                card = card.child(theme.divider()).child(cli_update::render(
                    m.cli_version.as_ref().filter(|r| r.tool == t),
                    theme,
                    cx,
                ));
                if let Some(origin) = m.last_source {
                    card = card.child(row().flex_wrap().child(
                        theme.badge(format!("本次安装来源 · {}", origin.label()), Tone::Ok),
                    ));
                }
            }
            Err(e) => {
                card = card.child(theme.banner(I::Info, Tone::Neutral, e));
            }
        }
        card
    }

    fn profile_card(&self, width: f32, theme: ToolsTheme, cx: &Context<Self>) -> Div {
        let m = &self.manager;
        let t = m.tool;
        if m.mode == ProfileMode::Original {
            let message = if matches!(t, Tool::AntigravityCli | Tool::AntigravityDesktop) {
                "上次操作已撤回 Antigravity 共用的预览网关。请在工具内自行登录 Google。"
            } else {
                "上次操作已恢复原配置或默认设置。是否已登录，请到对应工具中查看。"
            };
            return theme
                .card_for(width)
                .child(theme.section_header(
                    I::SlidersHorizontal,
                    "配置来源",
                    Some(("已撤回", Tone::Warn)),
                ))
                .child(theme.banner(I::Info, Tone::Info, message))
                .child(theme.note(
                    "本次使用期间，重新安装不会自动关联。要接回中转，请先选择来源，再预览并确认新的设置。",
                ))
                .child(
                    ToolsTheme::wrap_row(8.)
                        .child(theme.control(
                            "profile-source",
                            Self::open_sources,
                            Some(I::SlidersHorizontal),
                            "切换来源",
                            ButtonKind::Primary,
                            cx,
                        ))
                        .child(theme.control(
                            "profile-restore",
                            |s, w, c| s.work_on_tool(Work::Undo, w, c),
                            Some(I::RotateCcw),
                            "恢复配置",
                            ButtonKind::Secondary,
                            cx,
                        )),
                )
                .child(theme.path_preview(profile_file(t, m.international)));
        }

        let online = self.account.connected() && TOOLS_MANAGED.contains(&t);
        let from_account = online && !m.mode.manual();
        let verify_manual =
            self.account.connected() && picker::supported(t) && m.mode == ProfileMode::Manual;
        let deep = m.mode.platform();
        let standard = profiles::default_model(t).unwrap_or("按工具默认");
        let site = if deep.is_some() {
            profiles::deepseek::BASE_URL
        } else {
            profiles::endpoint(t, realm(), m.line).unwrap_or("尚未支持")
        };
        let zone = if realm() == Realm::Legacy {
            "历史账号"
        } else {
            "星芒账号"
        };
        let (hint, hint_tone) = profile_hint(m.summary);

        let header = theme
            .section_header(I::SlidersHorizontal, "试用配置", Some((hint, hint_tone)))
            .child(
                theme
                    .button(
                        theme.action("profile-source", Self::open_sources, cx),
                        None,
                        row()
                            .gap(px(4.))
                            .child("切换来源")
                            .child(glyph(I::ArrowRight, 13.)),
                        ButtonKind::Link,
                    )
                    .aria_label("选择账号和密钥来源"),
            );

        let route_section = theme
            .subcard()
            .gap(px(8.))
            .child(
                ToolsTheme::wrap_row(8.)
                    .child(
                        theme
                            .detail_text(if deep.is_some() {
                                "DeepSeek 开放平台"
                            } else {
                                zone
                            })
                            .font_weight(FontWeight::MEDIUM),
                    )
                    .child(gap())
                    .when(deep.is_some(), |d| {
                        d.child(theme.badge("独立配置", Tone::Neutral))
                    })
                    .when(deep.is_none() && realm() == Realm::Legacy, |d| {
                        d.child(theme.badge("跟随历史账号线路", Tone::Neutral))
                    })
                    .when(deep.is_none() && realm() != Realm::Legacy, |d| {
                        d.child(
                            theme
                                .segment_group()
                                .child(line_picker("线路 1", Line::Primary, m.line, theme, cx))
                                .child(line_picker("线路 2", Line::Direct, m.line, theme, cx)),
                        )
                    }),
            )
            .child(
                theme.code_box().py(px(6.)).px(px(10.)).child(
                    div()
                        .w_full()
                        .min_w_0()
                        .text_size(px(12.))
                        .line_height(px(17.))
                        .text_color(rgb(theme.info))
                        .child(site),
                ),
            );

        let key_header = ToolsTheme::wrap_row(8.)
            .child(
                row()
                    .gap(px(7.))
                    .flex_shrink_0()
                    .child(glyph(I::KeyRound, 15.).text_color(rgb(theme.detail)))
                    .child(theme.title(if deep.is_some() {
                        "独立密钥"
                    } else if m.mode.manual() {
                        "手动密钥"
                    } else if online {
                        "当前账号自动准备"
                    } else if self.account.connected() {
                        "请手动填写"
                    } else {
                        "练习用示例密钥"
                    })),
            )
            .child(gap())
            .when(matches!(t, Tool::Codex | Tool::CodexDesktop), |r| {
                let btn = theme
                    .control(
                        "deepseek-mode",
                        |s, w, c| {
                            let mode = if s.manager.mode.platform().is_some() {
                                ProfileMode::Manual
                            } else {
                                ProfileMode::DeepSeek(profiles::deepseek::DEFAULT_MODEL)
                            };
                            s.select_profile_mode(mode, w, c)
                        },
                        None,
                        if deep.is_some() {
                            "星芒密钥"
                        } else {
                            "DeepSeek"
                        },
                        ButtonKind::Link,
                        cx,
                    )
                    .aria_label("切换 Codex 的 DeepSeek 开放平台配置")
                    .when(deep.is_some(), |d| d.text_color(rgb(theme.accent)));
                r.child(btn)
            })
            .child(theme.control(
                "toggle-manual",
                |s, w, c| {
                    let mode = if s.manager.mode.manual() {
                        ProfileMode::Account
                    } else {
                        ProfileMode::Manual
                    };
                    s.select_profile_mode(mode, w, c);
                },
                None,
                if m.mode.manual() {
                    if online {
                        "用当前账号"
                    } else if self.account.connected() {
                        "收起"
                    } else {
                        "用示例"
                    }
                } else {
                    "手动填写"
                },
                ButtonKind::Link,
                cx,
            ));

        let mut card = theme
            .card_for(width)
            .child(header)
            .child(route_section)
            .child(key_header);

        if m.mode.manual() {
            card = card
                .child(theme.input_field(
                    if deep.is_some() {
                        "DeepSeek 密钥"
                    } else {
                        "手动密钥"
                    },
                    &m.fields.key,
                ))
                .child(theme.banner(
                    I::TriangleAlert,
                    Tone::Warn,
                    "工具会将密钥以明文写入配置及备份。请仅使用专门的测试密钥。",
                ));
        } else {
            card = card.child(theme.note(if online {
                "自动匹配分组，复用或签发工具密钥，核对可用型号。"
            } else if self.account.connected() {
                "此客户端目前仅支持手动配置。"
            } else {
                "可直接练习保存和恢复，示例密钥不能用于真实请求。"
            }));
        }

        if let Some(current) = deep {
            let variants = theme.segment_group().children(
                profiles::deepseek::MODELS
                    .into_iter()
                    .enumerate()
                    .map(|(i, model)| {
                        let selected = current == model;
                        theme
                            .segment(
                                theme.action(
                                    ("deepseek-variant", i),
                                    move |s, w, c| {
                                        s.select_profile_mode(ProfileMode::DeepSeek(model), w, c)
                                    },
                                    cx,
                                ),
                                selected,
                            )
                            .child(model)
                    }),
            );
            card = card
                .child(row().flex_wrap().gap(px(8.)).child(variants))
                .child(theme.note(if self.account.connected() {
                    "由 DeepSeek 单独计费。验证和确认保存时会向 api.deepseek.com 查询型号。"
                } else {
                    "由 DeepSeek 单独计费。这里是离线演练，保存时不联系平台。"
                }))
                .child(
                    ToolsTheme::wrap_row(8.)
                        .child(theme.control(
                            "verify-platform",
                            Self::check_platform,
                            Some(I::ShieldCheck),
                            if self.account.connected() {
                                "验证密钥"
                            } else {
                                "演练验证"
                            },
                            ButtonKind::Link,
                            cx,
                        ))
                        .when(!self.account.connected(), |r| {
                            r.child(theme.control(
                                "platform-example",
                                |s, w, c| {
                                    if !s.manager.composing(c)
                                        && s.manager.mode.platform().is_some()
                                        && !s.account.connected()
                                    {
                                        s.manager.fields.key.update(c, |f, c| {
                                            f.set_value(
                                                format!("sk-{}", "trial-only-".repeat(3)),
                                                w,
                                                c,
                                            )
                                        });
                                        s.manager.status = None;
                                        c.notify();
                                    }
                                },
                                None,
                                "填入示例",
                                ButtonKind::Link,
                                cx,
                            ))
                        })
                        .when(self.account.connected(), |r| {
                            r.child(theme.note("已配置此来源时可留空沿用原密钥"))
                        }),
                );
        } else if verify_manual {
            card = card.child(theme.note("先向上方站点查询可用型号。确认写入时会重新检查。"));
        } else if from_account {
            card = card
                .child(theme.note("仅更新空白配置或本次登录已核对的配置，明文保存在预览目录。"));
        } else {
            card = card
                .child(theme.input_field(
                    if matches!(t, Tool::AntigravityCli | Tool::AntigravityDesktop)
                        && m.mode.manual()
                    {
                        "可用模型"
                    } else {
                        "模型（可选）"
                    },
                    &m.fields.model,
                ))
                .child(theme.note(
                    if matches!(t, Tool::AntigravityCli | Tool::AntigravityDesktop)
                        && m.mode.manual()
                    {
                        "手动配置时请填写 Gemini 分组已开通的型号。".to_owned()
                    } else {
                        format!("新配置默认使用 {standard}，未核对账号权限。")
                    },
                ));
        }

        if picker::supported(t) && deep.is_none() && !verify_manual {
            card = card.child(
                ToolsTheme::wrap_row(8.)
                    .child(theme.control(
                        "picker-start",
                        Self::open_choices,
                        Some(I::ListFilter),
                        if m.mode.manual() {
                            "检测可用型号"
                        } else {
                            "选择已有密钥和型号"
                        },
                        ButtonKind::Link,
                        cx,
                    ))
                    .when(m.mode.manual() && !self.account.connected(), |d| {
                        d.child(theme.note("练习请填 preview-manual"))
                    }),
            );
        }

        card.child(
            ToolsTheme::wrap_row(8.)
                .child(theme.control(
                    "profile-review",
                    Self::preview_profile,
                    Some(I::Settings2),
                    if verify_manual {
                        "检测可用型号"
                    } else if from_account {
                        "关联当前账号"
                    } else {
                        "预览变更"
                    },
                    ButtonKind::Primary,
                    cx,
                ))
                .child(theme.control(
                    "profile-restore",
                    |s, w, c| s.work_on_tool(Work::Undo, w, c),
                    Some(I::RotateCcw),
                    "恢复配置",
                    ButtonKind::Secondary,
                    cx,
                )),
        )
        .child(theme.divider())
        .child(
            ToolsTheme::wrap_row(8.)
                .child(theme.note(profile_file(t, m.international)).min_w_0())
                .when(
                    !online && TOOLS_MANAGED.contains(&t) && !m.mode.manual(),
                    |r| {
                        r.child(theme.control(
                            "associate-preview",
                            Self::request_association,
                            None,
                            "关联示例账号",
                            ButtonKind::Link,
                            cx,
                        ))
                    },
                )
                .child(gap())
                .child(theme.control(
                    "profile-refresh",
                    |s, w, c| s.work_on_tool(Work::Inspect, w, c),
                    Some(I::RefreshCw),
                    "检查",
                    ButtonKind::Link,
                    cx,
                )),
        )
        .when(profiles::official::supported(t), |d| {
            d.child(
                ToolsTheme::wrap_row(8.)
                    .child(theme.control(
                        "source-official",
                        |s, w, c| s.work_on_tool(Work::PreviewOfficial, w, c),
                        None,
                        "切回官方或原配置",
                        ButtonKind::Link,
                        cx,
                    ))
                    .child(theme.note("先检查，再确认")),
            )
        })
    }

    fn tool_confirmation(
        &self,
        choice: &Pending,
        width: f32,
        theme: ToolsTheme,
        cx: &Context<Self>,
    ) -> Div {
        let m = &self.manager;
        let t = m.tool;
        let (label, detail, note, button) = match choice {
            Pending::Runtime(review) => return self.runtime_review(*review, width, theme, cx),
            Pending::RuntimeResult(report) => {
                return runtime_view::result(report, width, theme, cx);
            }
            Pending::CodexLocale(review) => review.copy(),
            Pending::OpenDesktop(review) => review.copy(),
            Pending::AddDesktop(confirm) => {
                return first_install::confirm(confirm.tool, &confirm.verified, width, theme, cx);
            }
            Pending::CheckPackage(requested) => {
                let info = m
                    .desktop_version
                    .as_ref()
                    .filter(|(x, _)| x == requested)
                    .map(|(_, info)| info);
                return package_check::confirm(*requested, info, width, theme, cx);
            }
            Pending::Source => {
                return source_menu::render(t, m.mode, self.account.connected(), width, theme, cx);
            }
            Pending::Location(query) => {
                return location::render(t, query.probe(), width, theme, cx);
            }
            Pending::Starter(starter) => {
                return location::confirm(t, starter.uses_documents(), width, theme, cx);
            }
            Pending::Launch(review) => return review.render(t, width, theme, cx),
            Pending::Answer(result) => return launch::answer(t, result, width, theme, cx),
            Pending::Notes(form) => return form.render(width, theme, cx),
            Pending::NoteReview(plan) => return instructions::preview(plan, width, theme, cx),
            Pending::NoteResults(results) => {
                return instructions::results(results, width, theme, cx);
            }
            Pending::Picker(dialog) => return dialog.render(t, width, theme, cx),
            Pending::Return(plan) => {
                let detail = if plan.shared_gateway() {
                    "只撤回两张卡共用的预览网关和型号。不会改动系统环境或登录 Google。"
                } else if plan.restores_login() {
                    "恢复保存的官方登录文件，登录是否仍有效需在工具中确认。"
                } else if plan.has_snapshot() {
                    "还原接入前保存的配置。当时使用的是其他服务时，也会恢复为当时的来源。"
                } else {
                    "没有接入前的快照。将撤回已识别的中转设置，保留其他可兼容内容。"
                };
                (
                    "切回官方或原配置",
                    format!("{}   ·   {detail}", t.title()),
                    "当前配置会保存为上一份备份，包含密钥的文件以明文存放。不会向中转发送请求，也不会替你登录官方账号。",
                    "确认切换",
                )
            }
            Pending::Choose(item) => {
                let label = if item.menu.before().has_main {
                    "更新预览配置"
                } else {
                    "新建预览配置"
                };
                let site = profiles::endpoint(t, realm(), item.menu.line()).unwrap_or_default();
                let source = item
                    .menu
                    .chosen()
                    .map(|s| format!("{} · {} · {}", s.name(), s.group(), s.masked()))
                    .unwrap_or_else(|| "手动密钥".to_string());
                (
                    label,
                    format!(
                        "{}   ·   {}   ·   {site}   ·   {source}",
                        t.title(),
                        item.id
                    ),
                    "再次核对型号后，原文件将成为上一份备份。配置和备份含明文。切换工具的密钥不会新建或删除账号密钥。",
                    "确认写入",
                )
            }
            Pending::Install(source) => {
                let Ok(pkg) = distribution::package_for(t, self.manager.channel) else {
                    return theme.card_for(width).child(theme.banner(
                        I::CircleAlert,
                        Tone::Warn,
                        "未找到对应的安装包。",
                    ));
                };
                let managed = source.is_none() && m.managed_npm && pkg.managed_npm;
                let text = if let Some(path) = source {
                    format!(
                        "读取本地文件 {}",
                        path.file_name().unwrap_or_default().to_string_lossy()
                    )
                } else if managed {
                    format!(
                        "{} · 临时 Node 24 + npm 11 · 离线安装",
                        self.sources_label(&pkg)
                    )
                } else {
                    format!(
                        "从 {} 下载约 {:.1} MiB",
                        self.sources_label(&pkg),
                        pkg.bytes as f64 / 1048576.
                    )
                };
                (
                    "确认试装",
                    format!(
                        "{} {}   ·   {text}   ·   预留 {} MiB",
                        t.title(),
                        pkg.version,
                        pkg.required_bytes.div_ceil(1048576) + if managed { 3072 } else { 0 }
                    ),
                    if m.associate_on_install() && self.account.connected() {
                        "将复用或新建账号密钥，核对型号并明文保存。仅更新空白或本次登录已核对的配置。"
                    } else if m.associate_on_install() {
                        "仅安装到独立目录。空白或本次登录已核对的配置会同步示例账号，示例密钥不能调用模型。"
                    } else {
                        "仅安装到独立目录，核对程序来源与版本。原有配置会保留。"
                    },
                    if m.associate_on_install() && self.account.connected() {
                        "安装并关联"
                    } else {
                        "确认安装"
                    },
                )
            }
            Pending::Associate(job) => (
                "确认关联账号",
                format!(
                    "{}   ·   {}",
                    t.title(),
                    profiles::endpoint(t, realm(), job.line).unwrap_or("当前站点")
                ),
                if job.online {
                    "仅更新空白或本次登录已确认的配置。可复用或新建工具密钥并明文保存。仅换线时保留密钥和型号。"
                } else {
                    "使用模拟账号检查分组和型号，更新空白或本次登录已核对的配置。不会请求真实账号或调用模型。"
                },
                "确认关联",
            ),
            Pending::Revert(from, to) => return revert::confirm(t, *from, *to, theme, cx),
            Pending::Switch(job) => {
                let Some((old, new)) = job
                    .previous
                    .and_then(|ch| distribution::package_for(t, ch).ok())
                    .zip(distribution::package_for(t, job.channel).ok())
                else {
                    return theme.card_for(width).child(theme.banner(
                        I::CircleAlert,
                        Tone::Warn,
                        "请重新检查当前版本。",
                    ));
                };
                (
                    "切换已安装版本",
                    format!("{}   ·   {} → {}", t.title(), old.version, new.version),
                    if job.auto {
                        "将保留程序原副本，并按刚才确认的账号方式关联配置。"
                    } else {
                        "将保留程序原副本，已有配置和备份不变。"
                    },
                    "确认切换",
                )
            }
            Pending::Remove(item) => (
                "移除预览程序",
                format!(
                    "{}   ·   {}   ·   {} 个文件",
                    item.tool().title(),
                    item.version(),
                    item.file_count()
                ),
                "仅移除当前核对过的预览版本，保留配置、备份和其他版本。原有软件不受影响。",
                "确认移除",
            ),
            Pending::Write(item) => {
                let label = if item.before().has_main {
                    "更新预览配置"
                } else {
                    "新建预览配置"
                };
                let kind = if m.mode.platform().is_some() {
                    "DeepSeek 密钥"
                } else if m.mode.manual() {
                    "手动密钥"
                } else {
                    "无效的示例密钥"
                };
                let site = if m.mode.platform().is_some() {
                    profiles::deepseek::BASE_URL
                } else {
                    profiles::endpoint(t, realm(), m.line).unwrap_or_default()
                };
                (
                    label,
                    format!(
                        "{}   ·   {kind}   ·   {site}   ·   {}",
                        t.title(),
                        item.model_label()
                    ),
                    "当前状态会保存为一份备份。配置和备份使用工具要求的明文格式，已有的上一份备份会被替换。",
                    if m.mode.platform().is_some() && self.account.connected() {
                        "验证并写入"
                    } else {
                        "确认写入"
                    },
                )
            }
            Pending::Restore(_) => (
                "确认恢复配置",
                format!("{}   ·   恢复前会先保存当前状态", t.title()),
                "将用上一次的内容替换预览区的当前文件。如果当时没有配置，恢复后文件也将不存在。",
                "确认恢复",
            ),
        };

        let destructive = matches!(choice, Pending::Remove(_));
        let notice_tone = if matches!(choice, Pending::Remove(_) | Pending::Return(_)) {
            Tone::Warn
        } else {
            Tone::Info
        };
        let confirm_kind = if destructive {
            ButtonKind::Danger
        } else {
            ButtonKind::Primary
        };

        let details = stack()
            .gap(px(10.))
            .child(theme.subcard().child(theme.body(detail)))
            .when(
                matches!(
                    choice,
                    Pending::Return(_)
                        | Pending::Choose(_)
                        | Pending::Write(_)
                        | Pending::Restore(_)
                ),
                |d| d.child(theme.path_preview(profile_file(t, m.international))),
            )
            .child(theme.banner(
                if notice_tone == Tone::Warn {
                    I::TriangleAlert
                } else {
                    I::Info
                },
                notice_tone,
                note,
            ));

        theme
            .card_for(width)
            .child(
                ToolsTheme::wrap_row(8.)
                    .child(theme.heading(label))
                    .child(theme.badge(t.title(), Tone::Info)),
            )
            .child(details)
            .child(theme.divider())
            .child(
                ToolsTheme::wrap_row(9.)
                    .child(theme.control(
                        "tool-confirm",
                        Self::approve_tool,
                        Some(I::Check),
                        button,
                        confirm_kind,
                        cx,
                    ))
                    .child(theme.control(
                        "tool-dismiss",
                        Self::dismiss_tool,
                        Some(I::X),
                        "取消",
                        ButtonKind::Secondary,
                        cx,
                    )),
            )
    }

    fn tool_progress(
        &self,
        job: &Active,
        width: f32,
        theme: ToolsTheme,
        cx: &Context<Self>,
    ) -> Div {
        let stage = job.progress.lock().map(|s| *s).unwrap_or(Stage::Preparing);
        let caption = match job.status {
            Activity::Runtime => return runtime_view::progress(job, width, theme, cx),
            Activity::Backups => "正在处理预览区配置备份",
            Activity::CodexLocale => "正在核对 Codex 桌面端语言偏好",
            Activity::Package | Activity::AddDesktop => {
                let progress = job
                    .package
                    .lock()
                    .map(|s| *s)
                    .unwrap_or(official::Stage::CheckingVersion);
                if job.status == Activity::AddDesktop {
                    return first_install::progress(
                        self.manager.tool,
                        progress,
                        job.handoff.sealed(),
                        job.cancel.load(Ordering::Acquire),
                        width,
                        theme,
                        cx,
                    );
                }
                return package_check::progress(
                    self.manager.tool,
                    progress,
                    job.cancel.load(Ordering::Acquire),
                    width,
                    theme,
                    cx,
                );
            }
            Activity::LocalDesktop => "正在核对所选应用的本机安装信息",
            Activity::OpenDesktop => "正在复检应用并请求系统打开",
            Activity::DesktopVersion => "正在查询厂商公布的版本",
            Activity::Query => "核对密钥和可用型号",
            Activity::Pick => "等待选择文件或项目",
            Activity::Launch => {
                if self.account.connected() {
                    "核对账号与配置，准备终端"
                } else {
                    "正在用本机模拟服务试运行"
                }
            }
            Activity::Associate => "复检程序、核对分组与可用型号",
            Activity::Install => stage_label(stage, job.local),
            Activity::Check if cfg!(target_os = "linux") => "复检文件摘要、架构和版本",
            Activity::Check => "复检程序文件、签名和版本",
            Activity::RemovePreview => "核对要移除的文件",
            Activity::Remove => "正在移除已确认的程序",
            Activity::Project => "核对工具、账号和项目范围",
            Activity::CreateProject => "正在新建项目文件夹",
            Activity::Preview => "读取预览配置",
            Activity::Commit => "正在更新配置和备份",
            Activity::Inspect => "核对预览目录",
        };
        let t = self.manager.tool;
        let cancelling = job.cancel.load(Ordering::Relaxed);
        let badge_tone = if cancelling || stage == Stage::Reverting {
            Tone::Warn
        } else {
            Tone::Info
        };
        let mut card = theme.card_for(width).child(
            ToolsTheme::wrap_row(10.)
                .child(theme.tool_logo(t, 28.))
                .child(theme.heading(t.title()))
                .child(theme.badge(if cancelling { "正在取消" } else { caption }, badge_tone)),
        );
        if job.status == Activity::Install {
            let total = distribution::package_for(t, self.manager.channel)
                .ok()
                .map(|p| p.bytes);
            card = card.child(progress::render(stage, job.local, total, cancelling, theme));
        }
        if matches!(
            job.status,
            Activity::DesktopVersion
                | Activity::CodexLocale
                | Activity::LocalDesktop
                | Activity::OpenDesktop
                | Activity::Query
                | Activity::Project
                | Activity::Launch
                | Activity::Install
                | Activity::Check
                | Activity::RemovePreview
                | Activity::Associate
        ) && !cancelling
            && !matches!(stage, Stage::Activating | Stage::Testing | Stage::Reverting)
        {
            card = card.child(ToolsTheme::wrap_row(8.).child(theme.control(
                "cli-cancel",
                |s, _, c| {
                    if let Some(j) = &s.manager.active {
                        j.cancel.store(true, Ordering::Relaxed);
                    }
                    c.notify();
                },
                Some(I::X),
                if job.status == Activity::OpenDesktop {
                    "取消复检"
                } else {
                    "取消操作"
                },
                ButtonKind::Secondary,
                cx,
            )));
        }
        if job.status == Activity::OpenDesktop {
            card = card.child(theme.note("交给系统后无法撤回打开请求。"));
        }
        card
    }
}

#[cfg(test)]
mod tests {
    use super::{
        COLUMN_GAP, LayoutSize, Summary, Tone, Tool, card_column_widths, inner_content_width,
        profile_file, profile_hint, tile_status,
    };

    #[test]
    fn inner_width_adapts_across_compact_standard_and_wide_windows() {
        let (pad_narrow, inner_narrow) = inner_content_width(668.0);
        assert_eq!(pad_narrow, 12.0);
        assert_eq!(inner_narrow, 644.0);
        assert_eq!(card_column_widths(inner_narrow), None);
        assert_eq!(LayoutSize::tile_columns(inner_narrow, 4), 2);

        let (pad_medium, inner_medium) = inner_content_width(844.0);
        assert_eq!(pad_medium, 14.0);
        assert_eq!(inner_medium, 816.0);
        assert_eq!(card_column_widths(inner_medium), None);
        assert_eq!(LayoutSize::tile_columns(inner_medium, 4), 2);
        let (pad_wide, inner_wide) = inner_content_width(1000.0);
        assert_eq!(pad_wide, 16.0);
        assert_eq!(inner_wide, 968.0);
        let (left, right) = card_column_widths(inner_wide).expect("wide uses two columns");
        assert!((left + COLUMN_GAP + right - inner_wide).abs() < 1e-3);
        assert!(LayoutSize::from_width(left).is_compact());
        assert!(LayoutSize::from_width(right).is_compact());
        assert_eq!(LayoutSize::tile_columns(inner_wide, 4), 4);

        let (_, min_inner) = inner_content_width(100.0);
        assert_eq!(min_inner, 240.0);
    }

    #[test]
    fn profile_files_and_summary_hints_cover_all_tools_and_states() {
        assert_eq!(profile_file(Tool::Claude, false), "claude / settings.json");
        assert_eq!(
            profile_file(Tool::Codex, false),
            profile_file(Tool::CodexDesktop, false)
        );
        assert_eq!(
            profile_file(Tool::AntigravityCli, false),
            profile_file(Tool::AntigravityDesktop, false)
        );
        assert_ne!(
            profile_file(Tool::WorkBuddy, false),
            profile_file(Tool::WorkBuddy, true)
        );
        assert_eq!(profile_hint(None), ("待检查", Tone::Neutral));
        assert_eq!(
            profile_hint(Some(Summary {
                has_main: true,
                has_auth: false,
                has_backup: true,
            })),
            ("已有配置和备份", Tone::Ok)
        );
        assert_eq!(
            profile_hint(Some(Summary {
                has_main: true,
                has_auth: false,
                has_backup: false,
            })),
            ("已有配置", Tone::Info)
        );
        assert_eq!(
            profile_hint(Some(Summary {
                has_main: false,
                has_auth: false,
                has_backup: true,
            })),
            ("空配置，有备份", Tone::Warn)
        );
        assert_eq!(tile_status(true, true), ("本次复检通过", Tone::Ok));
        assert_eq!(tile_status(false, true), ("可独立试装", Tone::Info));
        assert_eq!(tile_status(false, false), ("可试用配置", Tone::Neutral));
    }
}
