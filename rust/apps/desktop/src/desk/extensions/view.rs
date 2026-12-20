use super::*;
mod content;

#[derive(Clone, Copy)]
struct Colors(bool);

impl Colors {
    fn pick(self, light: u32, dark: u32) -> u32 {
        if self.0 { light } else { dark }
    }

    fn text(self) -> u32 {
        self.pick(0x0d1f3a, 0xecedf0)
    }

    fn muted(self) -> u32 {
        self.pick(0x52637a, 0xa9afba)
    }

    fn panel(self) -> u32 {
        self.pick(0xffffff, 0x16181e)
    }

    fn line(self) -> u32 {
        self.pick(0xe4e6eb, 0x30313a)
    }

    fn gold(self) -> u32 {
        self.pick(0x80591b, 0xeacf98)
    }

    fn soft(self) -> u32 {
        self.pick(0xf6edda, 0x383126)
    }

    fn note(self, text: impl IntoElement) -> Div {
        small(text)
            .text_color(rgb(self.muted()))
            .line_height(px(18.))
    }

    fn box_view(self) -> Div {
        stack()
            .w_full()
            .min_w_0()
            .gap(px(10.))
            .p(px(14.))
            .rounded(px(12.))
            .border_1()
            .border_color(rgb(self.line()))
            .bg(rgb(self.panel()))
    }

    fn button(self, view: Stateful<Div>, selected: bool) -> Stateful<Div> {
        view.text_size(px(13.))
            .h(px(32.))
            .px(px(10.))
            .gap(px(6.))
            .border_1()
            .border_color(rgb(if selected { self.soft() } else { self.line() }))
            .bg(rgb(if selected { self.soft() } else { self.panel() }))
            .text_color(rgb(if selected { self.gold() } else { self.text() }))
            .hover(move |s| {
                s.bg(rgb(self.pick(0xf1eee9, 0x292b33)))
                    .text_color(rgb(self.text()))
            })
            .focus_visible(move |s| {
                s.bg(rgb(self.soft()))
                    .text_color(rgb(self.gold()))
                    .border_color(rgb(self.pick(0xb8862f, 0xe3c285)))
            })
    }
}

impl Desk {
    fn extension_search(&self, width: f32, colors: Colors, cx: &Context<Self>) -> Div {
        let state = &self.extensions;
        let input = Styled::h(
            Input::new(&state.input)
                .aria_label(if state.skills {
                    "搜索技能"
                } else {
                    "搜索插件"
                })
                .cleanable(true)
                .prefix(glyph(I::Search, 16.)),
            px(35.),
        )
        .w_full()
        .rounded(px(8.))
        .font_family(FONT)
        .text_size(px(14.));
        let filters = row()
            .gap(px(4.))
            .flex_wrap()
            .child(colors.note("适用于").mr(px(3.)))
            .children(
                std::iter::once(None)
                    .chain(Family::ALL.map(Some))
                    .enumerate()
                    .map(|(i, family)| {
                        colors
                            .button(
                                interactive(
                                    ("ext-filter", i),
                                    move |s, _, c| {
                                        s.extensions.filter = family;
                                        s.extensions_top();
                                        c.notify();
                                    },
                                    cx,
                                ),
                                family == state.filter,
                            )
                            .child(family.map_or("全部", Family::label))
                    }),
            );
        let mut tools = row().flex_wrap().gap(px(8.));
        if state.busy {
            tools = tools.child(colors.note("正在读取清单…"));
        } else {
            tools = tools.child(
                colors
                    .button(interactive("ext-read", Self::pick_extensions, cx), false)
                    .child(glyph(I::FolderOpen, 15.))
                    .child(if state.inventory.loaded.is_empty() {
                        "打开清单"
                    } else {
                        "更换清单"
                    }),
            );
            if !state.inventory.loaded.is_empty() {
                tools = tools.child(
                    colors
                        .button(
                            interactive(
                                "ext-clear",
                                |s, _, c| {
                                    if !s.extensions.busy {
                                        s.extensions.replace(Inventory::catalog());
                                        s.extensions_top();
                                        c.notify();
                                    }
                                },
                                cx,
                            ),
                            false,
                        )
                        .child("关闭清单"),
                );
            }
        }
        let title = stack()
            .gap(px(4.))
            .child(heading(if state.skills { "技能" } else { "插件" }).text_size(px(23.)))
            .child(colors.note(if state.skills {
                "为 AI 提供特定任务的操作说明，各工具通用。"
            } else {
                "了解插件和外接工具，查看各工具的安装清单。"
            }));
        let search = div()
            .min_w_0()
            .when(width >= 650., |d| d.flex_1())
            .when(width < 650., |d| d.w_full())
            .child(input);
        let toolbar = if width >= 650. { row() } else { stack() };
        stack()
            .gap(px(15.))
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(title)
                    .child(gap())
                    .child(tools),
            )
            .child(toolbar.gap(px(13.)).child(search).child(filters))
    }

    fn extension_nav(&self, colors: Colors, cx: &Context<Self>) -> Div {
        let state = &self.extensions;
        let mut nav = row().flex_wrap().gap(px(6.));
        for category in [true, false] {
            if !category && (state.skills || state.detail.is_some()) {
                break;
            }
            let current = if category { state.skills } else { state.custom };
            let labels = if category {
                ["插件", "技能"]
            } else {
                ["推荐", "自己加的"]
            };
            let handles = if category {
                &state.categories
            } else {
                &state.tabs
            };
            let activate = if category {
                Self::switch_extensions
            } else {
                Self::extension_tab
            };
            let mut buttons = row().gap(px(4.));
            for (i, label) in labels.into_iter().enumerate() {
                let selected = current == (i == 1);
                let button = interactive(
                    (if category { "ext-category" } else { "ext-tab" }, i),
                    move |s, w, c| activate(s, i == 1, w, c),
                    cx,
                )
                .track_focus(&handles[i])
                .tab_stop(selected)
                .on_key_down(cx.listener(move |s, e: &KeyDownEvent, w, c| {
                    if e.keystroke.modifiers == Modifiers::default()
                        && let Some(next) = next_tab(current, &e.keystroke.key)
                    {
                        activate(s, next, w, c);
                        c.stop_propagation();
                    }
                }));
                buttons = buttons.child(
                    colors
                        .button(button, selected)
                        .when(category, |d| {
                            d.child(glyph(if i == 0 { I::Puzzle } else { I::Sparkles }, 15.))
                        })
                        .child(label),
                );
            }
            nav = nav.child(buttons);
            if category && !state.skills && state.detail.is_none() {
                nav = nav.child(split().mx(px(5.)).bg(rgb(colors.line())));
            }
        }
        nav
    }

    fn extension_manifest(&self, width: f32, colors: Colors, cx: &Context<Self>) -> Div {
        let state = &self.extensions;
        let providers = state
            .inventory
            .loaded
            .iter()
            .map(|f| f.label())
            .collect::<Vec<_>>();
        let count = state
            .inventory
            .entries
            .iter()
            .filter(|e| state.listed(e))
            .count();
        let mut label = if providers.is_empty() {
            "尚未读取安装清单".into()
        } else {
            format!("{} · 清单中已安装 {count} 项", providers.join("、"))
        };
        if !providers.is_empty() && state.inventory.partial {
            label.push_str("（部分）");
        }
        let mut header = row()
            .flex_wrap()
            .gap(px(8.))
            .child(self.extension_nav(colors, cx))
            .child(gap())
            .child(colors.note(label));
        if state.detail.is_none() {
            header = header.child(
                colors
                    .button(
                        interactive(
                            "ext-help",
                            |s, _, c| {
                                s.extensions.format_help = !s.extensions.format_help;
                                c.notify();
                            },
                            cx,
                        ),
                        state.format_help,
                    )
                    .child("清单格式"),
            );
        }
        let mut panel = colors.box_view().child(header);
        if state.format_help && state.detail.is_none() {
            panel = panel.child(colors.note("选择本地 *.extensions.json 文件。每个工具一份，每份最多 256 项、1 MiB。工具名可用 claude、codex 或 grok。"))
                .child(colors.note(r#"示例  {"provider":"codex","items":[{"kind":"skill","name":"文档整理","installed":true,"scope":"user"}]}"#))
                .child(colors.note("插件和外接工具用 plugin、mcp 和对应的 id。请勿放入密钥或账号信息。清单只在本窗口查看，不会运行、安装或更改任何工具。"));
        }
        if count > 0 {
            panel = panel.child(self.extension_installed(width, colors, count, cx));
        } else if !providers.is_empty() && !state.inventory.partial {
            panel = panel.child(colors.note(if state.skills {
                "清单中暂无已安装技能。"
            } else {
                "清单中暂无已安装插件或外接工具。"
            }));
        }
        panel
    }

    pub(in crate::desk) fn extensions_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let colors = Colors(self.light);
        let state = &self.extensions;
        let mut root = stack()
            .gap(px(17.))
            .min_w_0()
            .text_color(rgb(colors.text()))
            .bg(rgb(colors.pick(0xfbf9f6, 0x101116)));
        if let Some(entry) = state
            .detail
            .and_then(|index| state.inventory.entries.get(index))
        {
            return root
                .child(self.extension_manifest(width, colors, cx))
                .child(self.extension_information(entry, colors, cx));
        }
        root = root.child(self.extension_search(width, colors, cx));
        if let Some(message) = state.error {
            root = root.child(
                row()
                    .gap(px(10.))
                    .p(px(9.))
                    .rounded(px(8.))
                    .bg(rgb(colors.soft()))
                    .child(glyph(I::TriangleAlert, 16.).text_color(rgb(colors.gold())))
                    .child(colors.note(message).flex_1().min_w_0())
                    .child(
                        colors
                            .button(
                                interactive(
                                    "ext-dismiss",
                                    |s, _, c| {
                                        s.extensions.error = None;
                                        c.notify();
                                    },
                                    cx,
                                ),
                                false,
                            )
                            .aria_label("关闭提示")
                            .child(glyph(I::Close, 14.)),
                    ),
            );
        }
        root.child(self.extension_manifest(width, colors, cx))
            .child(self.extension_list(width, colors, cx))
    }
}
