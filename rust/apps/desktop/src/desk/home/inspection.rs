use super::*;
use xingmang_tool_planner::{Step, StepKind};

// Only count the entries offered on this platform. A file found in a common
// location is not proof of a valid install or a working connection.
fn summary(evidence: impl Iterator<Item = Evidence>) -> String {
    let mut found = 0;
    let mut missing = 0;
    let mut unknown = 0;
    for value in evidence {
        match value {
            Evidence::Found => found += 1,
            Evidence::NotDetected => missing += 1,
            Evidence::Unconfirmed => unknown += 1,
        }
    }
    format!("发现 {found} 个入口 · 未检测到 {missing} 项 · 未确认 {unknown} 项")
}

// A manifest is useful to identify an existing copy, but never grants
// install, launch or removal privileges. Suppress stale details on refresh.
fn hint_label(source: &str, version: Option<&str>) -> String {
    match version {
        Some(version) => format!("{source} · 清单版本 {version}"),
        None => source.to_owned(),
    }
}

fn suggested_tool(tools: &[Tool]) -> Option<Tool> {
    [Tool::CodexDesktop, Tool::Codex]
        .into_iter()
        .find(|tool| tools.contains(tool))
        .or_else(|| tools.first().copied())
}

impl HomeStyle {
    fn inspection_panel(self) -> Div {
        stack()
            .min_w_0()
            .rounded(px(13.))
            .bg(rgb(self.panel()))
            .border_1()
            .border_color(rgb(self.line()))
    }

    fn inspection_action(self, view: Stateful<Div>) -> Stateful<Div> {
        view.role(Role::Button)
            .text_color(rgb(self.detail()))
            .text_size(px(13.))
            .hover(move |s| {
                s.bg(rgb(self.pick(0xf4f2ef, 0x292b33)))
                    .text_color(rgb(self.text()))
            })
            .focus_visible(move |s| {
                s.bg(rgb(self.pick(0xf6edda, 0x383126)))
                    .text_color(rgb(self.accent()))
            })
    }

    fn inspection_link(
        self,
        id: impl Into<ElementId>,
        target: Target,
        cx: &Context<Desk>,
    ) -> Stateful<Div> {
        self.inspection_action(bare_action(id, move |s, w, c| s.run(target, w, c), cx))
    }

    fn evidence_label(self, sign: Option<Evidence>, scanning: bool) -> Div {
        let (caption, color) = if scanning {
            ("检查中", self.detail())
        } else {
            let color = match sign {
                Some(Evidence::Found) => self.pick(0x11683e, 0x78e3b3),
                Some(Evidence::Unconfirmed) => self.accent(),
                _ => self.muted(),
            };
            (sign.map_or("未检查", Evidence::label), color)
        };
        row()
            .flex_shrink_0()
            .gap(px(6.))
            .child(dot(color, 5.))
            .child(self.note(caption).text_color(rgb(color)))
    }
}

impl Desk {
    pub(in crate::desk) fn inspect(&self, width: f32, cx: &Context<Self>) -> Div {
        let theme = HomeStyle(self.light);
        let Some(os) = planner::current_platform() else {
            return stack().child(theme.note("此平台暂不支持工具检测"));
        };
        let arch = std::env::consts::ARCH;
        let name = match os {
            Platform::Windows => "Windows",
            Platform::Mac => "macOS",
            Platform::Linux => "Linux",
        };
        let cpu = match arch {
            "aarch64" => "ARM64",
            "x86_64" => "x64",
            other => other,
        };
        let steps = planner::plan(os, arch, &self.selected);
        let side_by_side = width >= 720.;
        let tools_width = if side_by_side {
            (width - 16.) * 0.52
        } else {
            width
        };
        let tools = self
            .inspection_tools(tools_width, theme, cx)
            .w(px(tools_width));
        let details = stack()
            .gap(px(16.))
            .min_w_0()
            .when(side_by_side, |v| v.flex_1())
            .child(self.inspection_runtimes(&steps, theme))
            .child(self.inspection_plan(&steps, theme, cx));
        let layout = if side_by_side {
            row().items_start()
        } else {
            stack()
        };
        stack()
            .gap(px(16.))
            .text_color(rgb(theme.text()))
            .child(
                row()
                    .flex_wrap()
                    .justify_between()
                    .gap(px(10.))
                    .child(
                        row()
                            .gap(px(12.))
                            .child(theme.title("检查", 22.))
                            .child(theme.note(format!("{name} · {cpu}"))),
                    )
                    .child(
                        row()
                            .gap(px(8.))
                            .flex_wrap()
                            .when(self.scan.is_some() && !self.scanning(), |d| {
                                d.child(
                                    theme
                                        .button(
                                            theme.inspection_link(
                                                "inspect-help",
                                                Target::Page(Page::Help),
                                                cx,
                                            ),
                                            true,
                                        )
                                        .child(glyph(I::MessagesSquare, 15.))
                                        .child("反馈与客服"),
                                )
                            })
                            .child(self.scan_button(theme, cx)),
                    ),
            )
            .child(self.inspection_summary(theme))
            .child(layout.gap(px(16.)).child(tools).child(details))
    }

    fn scan_button(&self, theme: HomeStyle, cx: &Context<Self>) -> Stateful<Div> {
        let label = if self.scanning() {
            "正在检查…"
        } else if self.scan.is_some() {
            "重新检查"
        } else {
            "开始检查"
        };
        let ink = theme.pick(0xffffff, 0x211808);
        let button = if self.scanning() {
            row().id("detect-entries").flex_shrink_0().opacity(0.65)
        } else {
            bare_action("detect-entries", |s, w, c| s.run(Target::Detect, w, c), cx)
                .role(Role::Button)
                .hover(move |s| s.bg(rgb(theme.pick(0x304c75, 0xf3d89e))))
                .focus_visible(move |s| s.border_color(rgb(theme.focus())))
        };
        theme
            .button(button, true)
            .bg(linear_gradient(
                180.,
                linear_color_stop(rgb(theme.pick(0x223e68, 0xf0d6a6)), 0.),
                linear_color_stop(rgb(theme.pick(0x0d1f3a, 0xd4ae6d)), 1.),
            ))
            .border_color(rgb(theme.pick(0x263f61, 0xdebd80)))
            .text_color(rgb(ink))
            .font_weight(FontWeight::SEMIBOLD)
            .child(glyph(I::RefreshCw, 15.))
            .child(label)
    }

    fn inspection_summary(&self, theme: HomeStyle) -> Div {
        let (icon, title) = if self.scanning() {
            (I::RefreshCw, "正在检查本机工具和运行环境…".into())
        } else if let Some(scan) = &self.scan {
            let tools = self.tools.iter().map(|&tool| scan.tool(tool));
            let runtimes = RUNTIMES.into_iter().map(|r| scan.runtime(r));
            let count = summary(tools.chain(runtimes));
            let label = if scan.is_cached() {
                format!("上次检测 · {count}")
            } else {
                count
            };
            (I::ScanLine, label)
        } else {
            (I::ScanLine, "尚未检查本机工具和运行环境".into())
        };
        theme
            .inspection_panel()
            .flex_row()
            .items_center()
            .p(px(16.))
            .gap(px(14.))
            .child(theme.entry_icon(icon, 40.))
            .child(
                stack()
                    .min_w_0()
                    .flex_1()
                    .gap(px(3.))
                    .child(theme.title(title, 15.))
                    .child(
                        theme
                            .note("只查找常见安装位置，不运行程序。版本、签名和配置需另行核对。")
                            .text_color(rgb(theme.detail())),
                    ),
            )
    }

    fn inspection_tools(&self, width: f32, theme: HomeStyle, cx: &Context<Self>) -> Div {
        let compact = width < 340.;
        let list = theme
            .inspection_panel()
            .p(px(6.))
            .gap(px(2.))
            .children(self.tools.iter().map(|&tool| {
                let selected = self.selected.contains(&tool);
                let hint = self
                    .scan
                    .as_ref()
                    .filter(|scan| !self.scanning() && scan.tool(tool) == Evidence::Found)
                    .and_then(|scan| scan.tool_hint(tool))
                    .map(|hint| hint_label(hint.source().label(), hint.version()));
                let name = tool.title();
                let label = match hint.as_deref() {
                    Some(details) => format!("查看 {name} 的准备步骤，{details}"),
                    None => format!("查看 {name} 的准备步骤"),
                };
                let toggle = bare_action(
                    ("inspect-tool", tool as usize),
                    move |s, _, c| {
                        if s.selected.contains(&tool) {
                            s.selected.retain(|&t| t != tool);
                        } else {
                            s.selected.push(tool);
                        }
                        c.notify();
                    },
                    cx,
                );
                let toggle = theme
                    .inspection_action(toggle)
                    .role(Role::CheckBox)
                    .aria_toggled(if selected {
                        Toggled::True
                    } else {
                        Toggled::False
                    })
                    .aria_label(label)
                    .when_some(hint.clone(), |button, details| {
                        button.tooltip(move |w, c| Tooltip::new(details.clone()).build(w, c))
                    })
                    .flex_1()
                    .min_w_0()
                    .px(px(if compact { 5. } else { 9. }))
                    .min_h(px(43.))
                    .gap(px(8.))
                    .text_color(rgb(theme.text()))
                    .when(selected, |v| v.bg(rgb(theme.pick(0xfbf4e5, 0x322d25))))
                    .child(
                        glyph(if selected { I::CircleCheck } else { I::Circle }, 16.).text_color(
                            rgb(if selected {
                                theme.accent()
                            } else {
                                theme.muted()
                            }),
                        ),
                    )
                    .when(!compact, |v| {
                        v.child(branding::tool_icon(tool, 18., !self.light))
                    })
                    .child(
                        stack()
                            .flex_1()
                            .min_w_0()
                            .py(px(4.))
                            .child(div().child(name))
                            .when_some(hint, |column, details| {
                                column.child(theme.note(details).truncate().w_full())
                            }),
                    )
                    .child(theme.evidence_label(self.evidence(tool), self.scanning()));
                let manage = theme
                    .inspection_link(("inspect-manage", tool as usize), Target::Manage(tool), cx)
                    .aria_label(format!("{} 安装与配置", tool.title()))
                    .h(px(30.))
                    .min_w(px(30.))
                    .gap(px(2.))
                    .justify_center()
                    .when(width >= 380., |v| {
                        v.px(px(6.)).text_size(px(12.)).child("管理")
                    })
                    .child(glyph(I::ChevronRight, 16.))
                    .tooltip(|w, c| Tooltip::new("安装与配置").build(w, c));
                row().gap(px(3.)).child(toggle).child(manage)
            }));
        stack()
            .gap(px(8.))
            .child(
                row()
                    .gap(px(8.))
                    .min_h(px(24.))
                    .child(theme.title("工具入口", 14.))
                    .child(theme.note(format!("已选 {} 项", self.selected.len())))
                    .child(gap())
                    .when(!self.selected.is_empty(), |v| {
                        v.child(
                            theme
                                .inspection_action(bare_action(
                                    "inspect-clear",
                                    |s, _, c| {
                                        s.selected.clear();
                                        c.notify();
                                    },
                                    cx,
                                ))
                                .px(px(6.))
                                .h(px(24.))
                                .text_size(px(12.))
                                .child("清空选择"),
                        )
                    }),
            )
            .child(list)
    }

    fn inspection_runtimes(&self, steps: &[Step], theme: HomeStyle) -> Div {
        let requires_node = steps.iter().any(|step| step.kind == StepKind::NodeRuntime);
        let scan = self.scan.as_ref().filter(|_| !self.scanning());
        let missing_npm = scan.is_some_and(|s| {
            s.runtime(Runtime::Node) == Evidence::Found
                && s.runtime(Runtime::Npm) == Evidence::NotDetected
        });
        let list = theme
            .inspection_panel()
            .px(px(14.))
            .py(px(6.))
            .children(RUNTIMES.map(|r| {
                let title = match r {
                    Runtime::Npm => "Node.js 安装组件",
                    Runtime::Python => "Python（可选）",
                    _ => r.title(),
                };
                row()
                    .min_h(px(34.))
                    .gap(px(8.))
                    .text_size(px(13.))
                    .child(div().flex_1().min_w_0().child(title))
                    .child(theme.evidence_label(scan.map(|s| s.runtime(r)), self.scanning()))
            }))
            .when(!steps.is_empty(), |d| {
                d.child(theme.divider()).child(
                    theme
                        .note(if requires_node {
                            "所选工具需要 Node.js 和 npm。"
                        } else {
                            "所选工具无需安装 Node.js。"
                        })
                        .py(px(6.)),
                )
            })
            .when(missing_npm, |d| {
                d.child(
                    theme
                        .note("发现 Node.js 入口，未检测到配套的 npm。")
                        .py(px(5.))
                        .text_color(rgb(theme.accent())),
                )
            });
        stack()
            .gap(px(8.))
            .child(theme.title("运行环境", 14.).line_height(px(24.)))
            .child(list)
    }

    fn inspection_plan(&self, steps: &[Step], theme: HomeStyle, cx: &Context<Self>) -> Div {
        let mut panel = theme.inspection_panel().p(px(14.)).gap(px(12.));
        if steps.is_empty() {
            panel = panel.child(theme.note("勾选工具，查看所需的运行环境和准备步骤。"));
            if let Some(tool) = suggested_tool(&self.tools) {
                panel = panel.child(
                    theme
                        .inspection_link("recommend", Target::Tool(tool), cx)
                        .gap(px(6.))
                        .child(glyph(I::CirclePlus, 15.))
                        .child(format!("选择 {}", tool.title())),
                );
            }
        } else {
            panel = panel.children(steps.iter().enumerate().map(|(i, step)| {
                row()
                    .items_start()
                    .gap(px(9.))
                    .child(
                        theme
                            .note(format!("{:02}", i + 1))
                            .text_color(rgb(theme.accent())),
                    )
                    .child(
                        stack()
                            .flex_1()
                            .min_w_0()
                            .gap(px(3.))
                            .child(theme.title(step.title, 13.))
                            .child(theme.note(step.detail)),
                    )
            }));
        }
        let destination = match self.selected.as_slice() {
            [tool] => Target::Manage(*tool),
            _ => Target::Page(Page::Manage),
        };
        stack()
            .gap(px(8.))
            .child(
                row()
                    .gap(px(8.))
                    .child(theme.title("准备步骤", 14.))
                    .child(theme.note("只读")),
            )
            .child(
                panel.child(theme.divider()).child(
                    theme
                        .button(
                            theme.inspection_link("manage-from-check", destination, cx),
                            true,
                        )
                        .child(glyph(I::Wrench, 15.))
                        .child("安装与配置"),
                ),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggestion_only_points_to_available_tools() {
        assert_eq!(suggested_tool(&[]), None);
        assert_eq!(
            suggested_tool(&[Tool::Claude, Tool::Codex]),
            Some(Tool::Codex)
        );
        assert_eq!(
            suggested_tool(&[Tool::Codex, Tool::CodexDesktop]),
            Some(Tool::CodexDesktop)
        );
    }

    #[test]
    fn inspection_distinguishes_package_metadata_from_verified_versions() {
        assert_eq!(
            hint_label("npm 包", Some("1.2.3-beta.1")),
            "npm 包 · 清单版本 1.2.3-beta.1"
        );
        assert_eq!(hint_label("命令搜索路径", None), "命令搜索路径");
    }

    #[test]
    fn summary_keeps_inconclusive_and_absent_entries_separate() {
        let signs = [
            Evidence::Unconfirmed,
            Evidence::Found,
            Evidence::NotDetected,
            Evidence::Unconfirmed,
        ];
        assert_eq!(
            summary(signs.into_iter()),
            "发现 1 个入口 · 未检测到 1 项 · 未确认 2 项"
        );
    }
}
