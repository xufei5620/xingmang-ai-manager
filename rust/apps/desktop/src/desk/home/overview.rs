use super::*;
use crate::desk::home_values::HomeDisplay;
use xingmang_records::{Record, Tool as RecordTool};

fn source_tool(record: RecordTool) -> Tool {
    match record {
        RecordTool::Claude => Tool::Claude,
        RecordTool::Codex => Tool::Codex,
        RecordTool::Grok => Tool::Grok,
    }
}

fn featured(installed: &[Tool], recent: impl Iterator<Item = Tool>, recommended: Tool) -> Tool {
    for tool in recent {
        if installed.contains(&tool) {
            return tool;
        }
        if tool == Tool::Codex && installed.contains(&Tool::CodexDesktop) {
            return Tool::CodexDesktop;
        }
    }
    installed.first().copied().unwrap_or(recommended)
}

fn shortcut(tool: Tool) -> Option<String> {
    let n = match tool {
        Tool::Claude => 1,
        Tool::Codex => 2,
        Tool::CodexDesktop => 3,
        Tool::Grok if cfg!(target_os = "linux") => 3,
        Tool::Grok => 4,
        _ => return None,
    };
    Some(if cfg!(target_os = "macos") {
        format!("⌘{n}")
    } else {
        format!("Ctrl {n}")
    })
}

impl Desk {
    pub(super) fn home_heading(
        &self,
        display: &HomeDisplay,
        count: usize,
        theme: HomeStyle,
        cx: &Context<Self>,
    ) -> Div {
        let greeting = if display.name.trim().is_empty() {
            self.home_greeting().to_string()
        } else {
            format!("{}，{}", self.home_greeting(), display.name)
        };
        let lead = if self.scanning() {
            "正在检测本机工具和运行环境…".to_string()
        } else if self.local.scans.showing_cache() {
            "显示上次检测的入口，请重新检测以核对当前状态。".into()
        } else if count > 0 {
            format!("已安装 {count} 个工具，可在下方查看配置。")
        } else if self.scan.is_none() {
            "选择下方工具安装，或重新检测本机已有工具。".into()
        } else if self
            .tools
            .iter()
            .any(|&t| self.evidence(t) == Some(Evidence::Found))
        {
            "发现本机工具入口，请在下方卡片中核对。".into()
        } else if self
            .tools
            .iter()
            .any(|&t| self.evidence(t) == Some(Evidence::Unconfirmed))
        {
            "部分工具尚未确认，请重新检测。".into()
        } else {
            "暂未检测到工具，请从下方选择。".into()
        };
        row()
            .items_start()
            .gap(px(8.))
            .pb(px(20.))
            .flex_shrink_0()
            .child(
                stack()
                    .min_w_0()
                    .flex_1()
                    .gap(px(4.))
                    .child(
                        theme
                            .title(greeting, 22.)
                            .line_height(px(28.))
                            .font_weight(FontWeight::BOLD)
                            .truncate(),
                    )
                    .child(
                        theme
                            .note(lead)
                            .text_color(rgb(theme.detail()))
                            .text_size(px(14.))
                            .line_height(px(21.))
                            .truncate(),
                    ),
            )
            .child(
                theme
                    .button(home_click("home-guide", HomeAction::Guide, cx), false)
                    .mt(px(4.))
                    .child("新手引导"),
            )
            .child(
                theme
                    .button(go("home-detect", Target::Detect, cx), false)
                    .mt(px(4.))
                    .when(self.scanning(), |d| d.opacity(0.65))
                    .child(glyph(I::RefreshCw, 16.))
                    .child(if self.scanning() {
                        "正在检测"
                    } else {
                        "重新检测"
                    }),
            )
    }

    pub(super) fn home_overview(
        &self,
        width: f32,
        installed: &[Tool],
        data: &HomeDisplay,
        theme: HomeStyle,
        cx: &Context<Self>,
    ) -> Div {
        let vertical = width < 650.;
        let balance_width = if vertical {
            width
        } else {
            ((width - 14.) / 2.7).max(262.)
        };
        let tool_width = if vertical {
            width
        } else {
            width - 14. - balance_width
        };
        let recommended = if self.tools.contains(&Tool::CodexDesktop) {
            Tool::CodexDesktop
        } else {
            Tool::Codex
        };
        let records = self.history.recent();
        let sources = records
            .iter()
            .filter(|_| !self.history.examples())
            .map(|record| source_tool(record.tool));
        let tool = featured(installed, sources, recommended);
        let installed = installed.contains(&tool);
        let action = Primary::for_tool(
            tool,
            installed,
            self.evidence(tool),
            self.home_cli_online(tool),
            self.home_cli_trial(tool),
        );
        let hero = theme
            .spotlight()
            .w(px(tool_width))
            .child(self.hero_tool(tool, action, tool_width, theme, cx))
            .child(theme.divider())
            .child(recent(&data.recent, records, theme, cx));
        div()
            .flex()
            .gap(px(14.))
            .flex_shrink_0()
            .when(vertical, |d| d.flex_col())
            .child(hero)
            .child(wallet(data, theme, cx).w(px(balance_width)))
    }

    fn hero_tool(
        &self,
        tool: Tool,
        action: Primary,
        width: f32,
        theme: HomeStyle,
        cx: &Context<Self>,
    ) -> Div {
        let detail = match action {
            Primary::Install if self.scan.is_none() => "安装后可在此管理工具",
            Primary::Install => "未检测到安装。安装后可在此管理工具",
            Primary::Configure => "已安装 · 查看工具配置",
            Primary::Verify => "发现本机入口，请先核对安装信息",
            Primary::Detect => "未能确认安装状态，请重新检测",
            Primary::Open => "已安装 · 可选择项目文件夹",
            Primary::OpenDesktop => "已安装 · 核对版本后打开",
            Primary::Trial => "已安装 · 可在本机试运行",
        };
        let caption = if action == Primary::Detect {
            action.caption().to_string()
        } else {
            format!("{} {}", action.caption(), tool.title())
        };
        let key = shortcut(tool)
            .filter(|_| width >= 410. && matches!(action, Primary::Open | Primary::Trial));
        let primary = theme
            .button(action.control("home-main", tool, cx), false)
            .bg(linear_gradient(
                180.,
                linear_color_stop(rgb(theme.pick(0x223e68, 0xf0d6a6)), 0.),
                linear_color_stop(rgb(theme.pick(0x0d1f3a, 0xd4ae6d)), 1.),
            ))
            .border_color(rgb(theme.pick(0x263f61, 0xdebd80)))
            .text_color(rgb(theme.pick(0xffffff, 0x211808)))
            .font_weight(FontWeight::SEMIBOLD)
            .text_size(px(14.))
            .shadow(vec![
                BoxShadow::new(px(0.), px(3.), rgba(0x0d1f3a38).into()).blur_radius(px(9.)),
            ])
            .child(glyph(action.icon(), 16.))
            .child(caption)
            .children(key.map(|key| {
                div()
                    .rounded(px(4.))
                    .border_1()
                    .border_color(rgba(0xffffff44))
                    .text_size(px(12.))
                    .line_height(px(16.))
                    .bg(rgba(0xffffff26))
                    .px(px(6.))
                    .child(key)
            }));
        row()
            .items_start()
            .gap(px(16.))
            .pt(px(20.))
            .px(px(20.))
            .pb(px(16.))
            .child(theme.logo(tool, 52.))
            .child(
                stack()
                    .flex_1()
                    .min_w_0()
                    .gap(px(2.))
                    .child(
                        theme
                            .title(tool.title(), 18.)
                            .line_height(px(23.))
                            .truncate(),
                    )
                    .child(
                        theme
                            .note(detail)
                            .text_color(rgb(theme.detail()))
                            .text_size(px(13.))
                            .line_height(px(20.))
                            .truncate(),
                    )
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(8.))
                            .mt(px(12.))
                            .child(primary)
                            .when(action == Primary::Open, |d| {
                                d.child(
                                    theme
                                        .button(
                                            home_click("home-folder", HomeAction::Folder(tool), cx),
                                            false,
                                        )
                                        .child(glyph(I::FolderOpen, 17.))
                                        .child("选择其他文件夹…"),
                                )
                            }),
                    ),
            )
    }
}

impl HomeStyle {
    fn spotlight(self) -> Div {
        stack()
            .min_w_0()
            .min_h(px(262.))
            .rounded(px(8.))
            .border_1()
            .border_color(rgb(self.pick(0xe5d8c1, 0x443c2d)))
            .bg(linear_gradient(
                150.,
                linear_color_stop(rgb(self.pick(0xf9f1e5, 0x24211d)), 0.),
                linear_color_stop(rgb(self.panel()), 0.37),
            ))
            .shadow(vec![
                BoxShadow::new(
                    px(0.),
                    px(2.),
                    rgba(self.pick(0x30231012, 0x00000038)).into(),
                )
                .blur_radius(px(4.)),
                BoxShadow::new(
                    px(0.),
                    px(14.),
                    rgba(self.pick(0x30231031, 0x00000065)).into(),
                )
                .blur_radius(px(26.))
                .spread_radius(px(-10.)),
            ])
    }
}

fn recent(
    items: &[(String, String)],
    records: &[Record],
    theme: HomeStyle,
    cx: &Context<Desk>,
) -> Div {
    stack()
        .px(px(18.))
        .pt(px(12.))
        .pb(px(14.))
        .gap(px(7.))
        .flex_1()
        .min_h(px(46. + (41. * items.len().min(3) as f32).max(81.)))
        .min_w_0()
        .child(
            row()
                .px(px(2.))
                .child(theme.note("最近对话"))
                .child(gap())
                .child(theme.more(
                    go("home-all-records", Target::Page(Page::History), cx),
                    "全部记录",
                )),
        )
        .when(items.is_empty(), |d| {
            d.child(
                row()
                    .flex_1()
                    .min_h(px(74.))
                    .gap(px(12.))
                    .px(px(16.))
                    .rounded(px(6.))
                    .border_1()
                    .border_dashed()
                    .border_color(rgb(theme.pick(0xd5d9e0, 0x393d45)))
                    .bg(rgb(theme.pick(0xf9fafb, 0x191b22)))
                    .child(
                        row()
                            .flex_shrink_0()
                            .size(px(32.))
                            .rounded(px(6.))
                            .justify_center()
                            .bg(rgb(theme.panel()))
                            .border_1()
                            .border_color(rgb(theme.line()))
                            .child(glyph(I::MessageSquare, 15.).text_color(rgb(theme.accent()))),
                    )
                    .child(
                        theme
                            .note("在「全部记录」中打开对话备份，最近的记录将显示在此处。")
                            .min_w_0()
                            .flex_1()
                            .line_height(px(20.))
                            .text_size(px(13.)),
                    ),
            )
        })
        .children(items.iter().take(3).enumerate().map(|(n, (title, when))| {
            theme
                .subtle(home_click(("home-recent", n), HomeAction::Recent(n), cx))
                .w_full()
                .h(px(34.))
                .px(px(6.))
                .gap(px(10.))
                .text_size(px(13.))
                .children(
                    records
                        .get(n)
                        .map(|record| branding::tool_icon(source_tool(record.tool), 18., !theme.0)),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_color(rgb(theme.text()))
                        .truncate()
                        .child(title.clone()),
                )
                .child(theme.note(when.clone()).truncate())
                .child(glyph(I::ChevronRight, 13.))
        }))
}

fn wallet(data: &HomeDisplay, theme: HomeStyle, cx: &Context<Desk>) -> Div {
    theme
        .spotlight()
        .pt(px(18.))
        .px(px(20.))
        .pb(px(16.))
        .child(
            row()
                .child(theme.title("账号余额", 14.))
                .child(gap())
                .child(theme.more(
                    home_click("home-billing", HomeAction::Billing, cx),
                    "用量账单",
                )),
        )
        .child(
            row()
                .mt(px(8.))
                .gap(px(8.))
                .child(
                    theme
                        .title(data.balance.clone().unwrap_or_else(|| "—".into()), 30.)
                        .min_w_0()
                        .line_height(px(35.))
                        .text_color(rgb(theme.pick(0x0d1f3a, 0xf3dfb4)))
                        .truncate(),
                )
                .child(
                    theme
                        .subtle(home_click(
                            "home-refresh-wallet",
                            HomeAction::RefreshWallet,
                            cx,
                        ))
                        .aria_label("刷新余额")
                        .size(px(24.))
                        .justify_center()
                        .tooltip(|w, c| Tooltip::new("刷新余额").build(w, c))
                        .child(glyph(I::RefreshCw, 14.)),
                )
                .child(gap())
                .child(
                    theme
                        .button(home_click("home-recharge", HomeAction::TopUp, cx), true)
                        .child("充值"),
                ),
        )
        .child(
            theme
                .note(data.estimate.clone().unwrap_or_else(|| {
                    if data.balance.is_some() {
                        "近期用量尚未加载".into()
                    } else {
                        "余额尚未加载".into()
                    }
                }))
                .mt(px(4.))
                .mb(px(12.))
                .truncate()
                .when(data.estimate.is_some(), |d| {
                    d.text_color(rgb(theme.pick(0x11683e, 0x78e3b3)))
                }),
        )
        .child(theme.divider())
        .child(week(data, theme))
}

fn week(data: &HomeDisplay, theme: HomeStyle) -> Div {
    let mut head = row()
        .mt(px(12.))
        .child(theme.note("近 7 天花费"))
        .child(gap());
    let Some(values) = data
        .weekly
        .filter(|v| v.iter().all(|n| n.is_finite() && *n >= 0.))
    else {
        return stack().flex_1().child(head).child(
            row()
                .flex_1()
                .justify_center()
                .child(theme.note("用量数据尚未加载")),
        );
    };
    if let Some(total) = &data.weekly_total {
        head = head.child(
            theme
                .note(total.clone())
                .text_color(rgb(theme.detail()))
                .font_weight(FontWeight::SEMIBOLD),
        );
    }
    let labels = ["6天前", "5天前", "4天前", "3天前", "前天", "昨天", "今天"];
    let weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    let bars =
        row()
            .items_end()
            .flex_1()
            .min_h(px(88.))
            .children(values.into_iter().enumerate().map(|(i, n)| {
                let today = i == 6;
                let color = if today { theme.accent() } else { theme.muted() };
                let label = if today {
                    "今天"
                } else {
                    data.weekday
                        .map_or(labels[i], |day| weekdays[(usize::from(day) + i + 1) % 7])
                };
                // These are ratios to the 7-day peak. Only the billing service knows the currency amounts.
                let height = (47. * n.clamp(0., 1.)).max(2.);
                let cost = data.weekly_costs.as_ref().map(|costs| costs[i].clone());
                let hint = cost
                    .as_ref()
                    .map_or_else(|| label.to_string(), |amount| format!("{label}  {amount}"));
                stack()
                    .id(("home-week", i))
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .tooltip(move |w, c| Tooltip::new(hint.clone()).build(w, c))
                    .children(cost.filter(|_| today).map(|amount| {
                        theme
                            .note(amount)
                            .text_size(px(11.))
                            .text_color(rgb(color))
                            .truncate()
                    }))
                    .child(
                        div()
                            .rounded_t(px(4.))
                            .w(relative(0.46))
                            .max_w(px(16.))
                            .h(px(height))
                            .bg(rgb(if today {
                                theme.focus()
                            } else {
                                theme.pick(0xd1d6de, 0x444954)
                            })),
                    )
                    .child(theme.divider())
                    .child(
                        theme
                            .note(label)
                            .mt(px(5.))
                            .text_size(px(11.))
                            .line_height(px(14.))
                            .text_color(rgb(color)),
                    )
            }));
    stack().flex_1().child(head).child(bars)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn featured_tool_only_follows_records_with_an_installed_target() {
        use Tool::*;
        let records = || [Grok, Codex, Claude].into_iter();
        assert_eq!(featured(&[], records(), CodexDesktop), CodexDesktop);
        assert_eq!(featured(&[], records(), Codex), Codex);
        assert_eq!(
            featured(&[Claude, CodexDesktop], records(), CodexDesktop),
            CodexDesktop
        );
        assert_eq!(
            featured(&[Claude, Codex, CodexDesktop], records(), CodexDesktop),
            Codex
        );
        assert_eq!(
            featured(&[Claude, Codex], std::iter::empty(), CodexDesktop),
            Claude
        );
    }
}
