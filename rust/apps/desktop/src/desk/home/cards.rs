use super::*;

fn description(tool: Tool) -> (&'static str, &'static str) {
    match tool {
        Tool::Claude => ("Anthropic · 命令行工具", "命令行编程助手"),
        Tool::ClaudeDesktop => (
            "Anthropic · 桌面应用",
            "在桌面应用里与 Claude 对话和处理文档",
        ),
        Tool::Codex => ("OpenAI · 命令行工具", "命令行编程助手"),
        Tool::CodexDesktop => ("OpenAI · 桌面应用", "与 Codex CLI 共用配置"),
        Tool::AntigravityCli => ("Google · 命令行工具", "命令行编程助手"),
        Tool::AntigravityDesktop => ("Google · 桌面应用", "在桌面应用中处理编程任务"),
        Tool::Grok => ("xAI · 命令行工具", "在终端中读取项目、修改代码"),
        Tool::WorkBuddy => (
            "腾讯 · 桌面应用",
            "请自行安装 WorkBuddy，安装后点击「重新检测」",
        ),
    }
}

fn grid_size(width: f32) -> (usize, f32) {
    let columns = ((width + 12.) / 232.).floor().max(1.) as usize;
    (
        columns,
        (width - (columns - 1) as f32 * 12.) / columns as f32,
    )
}

impl Desk {
    pub(super) fn home_tools(
        &self,
        width: f32,
        installed: &[Tool],
        remaining: &[Tool],
        theme: HomeStyle,
        cx: &Context<Self>,
    ) -> Div {
        let summary = if self.scanning() {
            "正在检测本机工具…".to_owned()
        } else if self.scan.is_none() && installed.is_empty() {
            "待检测".to_owned()
        } else {
            format!("已安装 {} 个", installed.len())
        };
        let tools = stack().gap(px(10.)).flex_shrink_0().child(
            row()
                .gap(px(12.))
                .child(theme.title("工具", 15.))
                .child(theme.note(summary)),
        );
        let group = |title: &'static str, entries: &[Tool], verified: bool| {
            stack()
                .gap(px(8.))
                .child(
                    theme
                        .note(title)
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(theme.detail())),
                )
                .child(self.home_grid(width, entries, verified, !verified, theme, cx))
        };
        if !installed.is_empty() && !remaining.is_empty() {
            tools.child(
                stack()
                    .gap(px(16.))
                    .child(group("已安装", installed, true))
                    .child(group("更多可安装工具", remaining, false)),
            )
        } else {
            tools.child(self.home_grid(width, &self.tools, !installed.is_empty(), true, theme, cx))
        }
    }

    fn home_grid(
        &self,
        width: f32,
        entries: &[Tool],
        installed: bool,
        help: bool,
        theme: HomeStyle,
        cx: &Context<Self>,
    ) -> Div {
        let (columns, card_width) = grid_size(width);
        let count = entries.len() + usize::from(help);
        stack()
            .gap(px(12.))
            .children((0..count).step_by(columns).map(|start| {
                div()
                    .flex()
                    .gap(px(12.))
                    .children((start..(start + columns).min(count)).map(|i| {
                        match entries.get(i) {
                            Some(&tool) => self
                                .home_tool_card(tool, installed, theme, cx)
                                .w(px(card_width)),
                            None => div().flex().w(px(card_width)).child(
                                theme
                                    .subtle(home_click("home-request-tool", HomeAction::Help, cx))
                                    .w_full()
                                    .min_h(px(150.))
                                    .flex_col()
                                    .justify_center()
                                    .gap(px(5.))
                                    .border_1()
                                    .border_dashed()
                                    .rounded(px(8.))
                                    .border_color(rgb(theme.pick(0xd3d8df, 0x393e47)))
                                    .child(glyph(I::Plus, 18.))
                                    .child(theme.title("没有找到需要的工具？", 13.).mt(px(4.)))
                                    .child(theme.note("查看如何在其他软件中使用")),
                            ),
                        }
                    }))
            }))
    }

    fn home_tool_card(
        &self,
        tool: Tool,
        installed: bool,
        theme: HomeStyle,
        cx: &Context<Self>,
    ) -> Div {
        let (vendor, blurb) = description(tool);
        let blurb = if installed && tool == Tool::WorkBuddy {
            "查看本机 WorkBuddy 配置"
        } else {
            blurb
        };
        let evidence = self.evidence(tool);
        let primary = Primary::for_tool(
            tool,
            installed,
            evidence,
            self.home_cli_online(tool),
            self.home_cli_trial(tool),
        );
        let status = if installed {
            "已安装"
        } else if self.scanning() {
            "检测中"
        } else {
            evidence.map_or("未检测", |item| item.label())
        };
        let badge = theme
            .note(status)
            .min_w_0()
            .truncate()
            .when(installed, |d| {
                d.text_color(rgb(theme.accent()))
                    .px(px(9.))
                    .py(px(6.))
                    .rounded(px(7.))
                    .border_1()
                    .border_color(rgb(theme.pick(0xe7cb9d, 0x554429)))
                    .bg(rgb(theme.pick(0xf9f1e4, 0x30291e)))
            });
        let main = theme
            .button(
                primary.control(("home-tool-main", tool as usize), tool, cx),
                true,
            )
            .when(primary == Primary::Install, |d| {
                d.child(glyph(I::Download, 15.))
            })
            .child(primary.caption());
        let more = theme
            .subtle(home_click(
                ("home-tool-more", tool as usize),
                HomeAction::More(tool),
                cx,
            ))
            .size(px(28.))
            .justify_center()
            .aria_label(format!("{} 更多操作", tool.title()))
            .tooltip(move |w, c| Tooltip::new(format!("{} 更多操作", tool.title())).build(w, c))
            .child(glyph(I::Ellipsis, 16.));
        stack()
            .min_w_0()
            .min_h(px(150.))
            .flex_shrink_0()
            .rounded(px(8.))
            .border_1()
            .border_color(rgb(theme.line()))
            .px(px(14.))
            .pt(px(14.))
            .pb(px(12.))
            .gap(px(10.))
            .when(installed, |d| {
                d.bg(rgb(theme.panel())).shadow(vec![
                    BoxShadow::new(
                        px(0.),
                        px(2.),
                        rgba(theme.pick(0x0d1f3a0d, 0x00000026)).into(),
                    )
                    .blur_radius(px(6.)),
                ])
            })
            .hover(|s| s.border_color(rgb(theme.pick(0xced4db, 0x4d505b))))
            .child(
                row()
                    .gap(px(11.))
                    .child(theme.logo(tool, 40.).when(!installed, |d| d.opacity(0.72)))
                    .child(
                        stack()
                            .min_w_0()
                            .flex_1()
                            .gap(px(1.))
                            .child(
                                theme
                                    .title(tool.title(), 14.5)
                                    .truncate()
                                    .when(!installed, |d| d.text_color(rgb(theme.detail()))),
                            )
                            .child(theme.note(vendor).truncate()),
                    ),
            )
            .child(
                theme
                    .note(blurb)
                    .text_color(rgb(theme.detail()))
                    .min_h(px(38.))
                    .flex_1(),
            )
            .child(
                row()
                    .min_w_0()
                    .pt(px(10.))
                    .border_t_1()
                    .border_color(rgb(theme.line()))
                    .child(badge)
                    .child(gap())
                    .child(main)
                    .child(more),
            )
    }

    pub(super) fn home_wells(&self, width: f32, theme: HomeStyle, cx: &Context<Self>) -> Div {
        let well = || {
            stack()
                .min_w_0()
                .flex_1()
                .rounded(px(8.))
                .border_1()
                .border_color(rgb(theme.line()))
                .bg(rgb(theme.pick(0xf2f1ee, 0x1e2027)))
                .px(px(20.))
                .pt(px(16.))
                .pb(px(12.))
                .gap(px(8.))
        };
        let environment = well()
            .child(
                row()
                    .child(theme.title("运行环境", 14.))
                    .child(gap())
                    .child(theme.more(
                        go("home-full-check", Target::Page(Page::Inspect), cx),
                        "全面检查",
                    )),
            )
            .children([Runtime::Node, Runtime::Git, Runtime::Python].map(|r| {
                let found = self.scan.as_ref().map(|s| s.runtime(r));
                let npm_missing = r == Runtime::Node
                    && found == Some(Evidence::Found)
                    && self
                        .scan
                        .as_ref()
                        .is_some_and(|s| s.runtime(Runtime::Npm) == Evidence::NotDetected);
                let label = if self.scanning() {
                    "检测中"
                } else if npm_missing {
                    "已发现入口，未检测到 npm"
                } else {
                    found.map_or("未检测", |status| status.label())
                };
                let title = if r == Runtime::Python && found != Some(Evidence::Found) {
                    "Python（可选）"
                } else {
                    r.title()
                };
                row()
                    .gap(px(9.))
                    .min_h(px(30.))
                    .text_size(px(13.))
                    .child(dot(theme.muted(), 5.))
                    .child(title)
                    .child(gap())
                    .child(theme.note(label).truncate())
            }));
        let suggestions = well().child(theme.title("推荐功能", 14.)).children(
            [
                (I::Settings, "安装与配置工具", Target::Page(Page::Manage)),
                (
                    I::MessagesSquare,
                    "查看最近的对话记录",
                    Target::Page(Page::History),
                ),
                (I::BookOpen, "查看上手教程", Target::Page(Page::Guide)),
            ]
            .into_iter()
            .enumerate()
            .map(|(index, (icon, label, target))| {
                theme
                    .subtle(go(("home-suggestion", index), target, cx))
                    .gap(px(9.))
                    .min_h(px(30.))
                    .text_size(px(13.))
                    .child(glyph(icon, 16.))
                    .child(label)
                    .child(gap())
                    .child(glyph(I::ArrowRight, 15.))
            }),
        );
        div()
            .flex()
            .gap(px(14.))
            .when(width < 574., |d| d.flex_col())
            .child(environment)
            .child(suggestions)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grid_preserves_the_minimum_width_at_column_breakpoints() {
        for (width, count) in [
            (451., 1),
            (452., 2),
            (683., 2),
            (684., 3),
            (915., 3),
            (916., 4),
            (1000., 4),
        ] {
            let (n, card) = grid_size(width);
            assert_eq!(n, count);
            assert!(card >= 220.);
            assert!((card * n as f32 + 12. * (n - 1) as f32 - width).abs() < 0.001);
        }
    }

    #[test]
    fn an_entry_is_not_a_confirmed_installation() {
        let found = Some(Evidence::Found);
        for tool in TOOLS {
            let action = Primary::for_tool(tool, false, found, true, true);
            assert!(matches!(action, Primary::Verify | Primary::Detect));
        }
        assert_eq!(
            Primary::for_tool(Tool::WorkBuddy, false, None, false, false),
            Primary::Detect
        );
        assert_eq!(
            Primary::for_tool(Tool::WorkBuddy, true, found, false, false),
            Primary::Configure
        );
        assert_eq!(
            Primary::for_tool(Tool::Codex, true, found, false, false),
            Primary::Configure
        );
        for tool in [Tool::CodexDesktop, Tool::ClaudeDesktop] {
            assert_eq!(
                Primary::for_tool(tool, true, found, false, false),
                if tools::desktop_open::supported(tool) {
                    Primary::OpenDesktop
                } else {
                    Primary::Configure
                }
            );
        }
        assert_eq!(
            Primary::for_tool(Tool::Codex, true, found, false, true),
            Primary::Trial
        );
        assert_eq!(
            Primary::for_tool(Tool::Codex, true, found, true, false),
            Primary::Open
        );
    }
}
