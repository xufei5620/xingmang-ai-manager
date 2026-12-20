use super::timeline::{self, Activity, Section};
use super::*;

#[derive(Clone, Copy)]
struct Colors(bool);

impl Colors {
    fn pick(self, light: u32, dark: u32) -> u32 {
        if self.0 { light } else { dark }
    }
    fn text(self) -> u32 {
        self.pick(0x0d1f3a, 0xecedf0)
    }
    fn detail(self) -> u32 {
        self.pick(0x46566e, 0xa9afba)
    }
    fn muted(self) -> u32 {
        self.pick(0x5c6a80, 0x9a9fab)
    }
    fn card(self) -> u32 {
        self.pick(0xffffff, 0x16181e)
    }
    fn line(self) -> u32 {
        self.pick(0xe7e9ee, 0x2b2d35)
    }
    fn soft(self) -> u32 {
        self.pick(0xf8efdf, 0x383126)
    }
    fn gold(self) -> u32 {
        self.pick(0x80591b, 0xeacf98)
    }
    fn accent(self) -> u32 {
        self.pick(0xb8862f, 0xe3c285)
    }
    fn note(self, text: impl IntoElement) -> Div {
        small(text)
            .text_color(rgb(self.detail()))
            .line_height(px(18.))
    }
    fn box_view(self) -> Div {
        stack()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .rounded(px(11.))
            .border_1()
            .border_color(rgb(self.line()))
            .bg(rgb(self.card()))
    }
    fn tag(self, text: impl IntoElement) -> Div {
        self.note(text)
            .flex_shrink_0()
            .rounded(px(7.))
            .px(px(8.))
            .py(px(2.))
            .bg(rgb(self.soft()))
            .text_color(rgb(self.gold()))
    }
    fn action(self, base: Stateful<Div>) -> Stateful<Div> {
        base.role(gpui::Role::Button)
            .text_size(px(13.))
            .text_color(rgb(self.text()))
            .hover(move |s| {
                s.bg(rgb(self.pick(0xf4f1ea, 0x292b33)))
                    .text_color(rgb(self.text()))
            })
            .focus_visible(move |s| s.bg(rgb(self.soft())).text_color(rgb(self.gold())))
    }
    fn button(self, base: Stateful<Div>, icon: I, caption: &'static str) -> Stateful<Div> {
        self.action(base)
            .aria_label(caption)
            .justify_center()
            .gap(px(6.))
            .h(px(35.))
            .px(px(12.))
            .rounded(px(7.))
            .border_1()
            .border_color(rgb(self.pick(0xc8cdd7, 0x41444c)))
            .bg(rgb(self.card()))
            .child(glyph(icon, 16.))
            .child(caption)
    }
    fn timeline_header(self, section: Section, count: usize) -> Div {
        let old = section == Section::Older;
        let subdued = self.pick(0xf0f1f4, 0x252731);
        row()
            .gap(px(8.))
            .pt(px(11.))
            .pb(px(7.))
            .px(px(14.))
            .border_b_1()
            .border_color(rgb(self.line()))
            .child(
                row()
                    .size(px(13.))
                    .rounded(px(7.))
                    .justify_center()
                    .bg(rgb(if old { subdued } else { self.soft() }))
                    .child(dot(if old { self.muted() } else { self.accent() }, 7.)),
            )
            .child(
                div()
                    .text_size(px(13.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(section.label()),
            )
            .child(
                self.note(format!("{count} 条"))
                    .rounded(px(10.))
                    .px(px(7.))
                    .bg(rgb(subdued)),
            )
            .child(div().h(px(1.)).flex_1().bg(linear_gradient(
                90.,
                linear_color_stop(rgb(self.pick(0xdedfe5, 0x383b44)), 0.),
                linear_color_stop(rgb(self.card()), 1.),
            )))
    }
}

fn source_icon(tool: Source, size: f32, colors: Colors) -> Div {
    let tool = match tool {
        Source::Codex => Tool::Codex,
        Source::Claude => Tool::Claude,
        Source::Grok => Tool::Grok,
    };
    branding::tool_icon(tool, size, !colors.0)
}

fn title(record: &Record) -> &str {
    if record.title.trim().is_empty() {
        "未命名对话"
    } else {
        &record.title
    }
}

fn columns(colors: Colors, wide: bool) -> Div {
    row()
        .gap(px(14.))
        .px(px(16.))
        .h(px(36.))
        .border_b_1()
        .border_color(rgb(colors.line()))
        .child(colors.note("标题").flex_1().min_w_0())
        .child(colors.note("工具").w(px(116.)))
        .when(wide, |d| {
            d.child(colors.note("项目文件夹").w(relative(0.22)))
        })
        .child(colors.note("最后活动").w(px(118.)))
}

impl Desk {
    fn history_item(
        &self,
        index: usize,
        when: Activity,
        wide: bool,
        colors: Colors,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let record = &self.history.items[index];
        let epoch = self.history.generation;
        let folder = record.project.as_deref().unwrap_or("未记录文件夹");
        let mut meta = Vec::new();
        if !wide {
            meta.push(folder.to_owned());
        }
        if let Some(model) = &record.model {
            meta.push(model.clone());
        }
        meta.push(if record.truncated {
            format!("已预览 {} 条消息", record.messages.len())
        } else {
            format!("{} 条消息", record.messages.len())
        });
        let label = title(record).to_owned();
        let hint = format!("{label}\n{folder}\n最后活动  {}", when.full);
        colors
            .action(bare_action(
                ("record", index),
                move |s, w, c| {
                    if s.history.generation == epoch {
                        s.show_record(index, w, c)
                    }
                },
                cx,
            ))
            .aria_label(format!("查看对话「{label}」"))
            .tooltip(move |w, c| Tooltip::new(hint.clone()).build(w, c))
            .w_full()
            .gap(px(14.))
            .px(px(16.))
            .py(px(10.))
            .rounded(px(0.))
            .border_b_1()
            .border_color(rgb(colors.line()))
            .child(
                stack()
                    .min_w_0()
                    .flex_1()
                    .gap(px(4.))
                    .child(
                        row()
                            .gap(px(5.))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(14.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(label),
                            )
                            .child(glyph(I::ChevronRight, 13.).text_color(rgb(colors.muted()))),
                    )
                    .child(colors.note(meta.join(" · ")).truncate()),
            )
            .child(
                row()
                    .w(px(116.))
                    .gap(px(7.))
                    .child(source_icon(record.tool, 18., colors))
                    .child(record.tool.label()),
            )
            .when(wide, |d| {
                d.child(colors.note(folder.to_owned()).w(relative(0.22)).truncate())
            })
            .child(colors.note(when.compact).w(px(118.)).truncate())
    }

    fn history_table(&self, width: f32, colors: Colors, cx: &Context<Self>) -> Div {
        let h = &self.history;
        let now = timeline::local_now();
        let sections = timeline::groups(&h.items, &h.visible.positions, now.as_ref());
        let wide = width >= 680.;
        let mut table = colors
            .box_view()
            .overflow_hidden()
            .child(columns(colors, wide));
        for group in sections {
            table = table
                .child(colors.timeline_header(group.section, group.entries.len()))
                .children(
                    group
                        .entries
                        .into_iter()
                        .map(|(index, when)| self.history_item(index, when, wide, colors, cx)),
                );
        }
        table
    }

    fn history_filters(&self, width: f32, colors: Colors, cx: &Context<Self>) -> Div {
        let h = &self.history;
        let input = Styled::h(
            Input::new(&h.input)
                .aria_label("搜索记录")
                .cleanable(true)
                .prefix(glyph(I::Search, 16.).text_color(rgb(colors.muted()))),
            px(36.),
        )
        .w_full()
        .rounded(px(8.))
        .font_family(FONT)
        .text_size(px(13.))
        .bg(rgb(colors.card()))
        .text_color(rgb(colors.text()))
        .border_color(rgb(colors.line()));
        let search = row()
            .flex_1()
            .min_w_0()
            .gap(px(10.))
            .child(div().min_w_0().flex_1().child(input))
            .child(
                colors
                    .action(bare_action(
                        "record-body",
                        |s, _, c| {
                            s.history.body = !s.history.body;
                            s.filter_changed(c)
                        },
                        cx,
                    ))
                    .px(px(6.))
                    .h(px(33.))
                    .gap(px(6.))
                    .child(
                        glyph(if h.body { I::CircleCheck } else { I::Circle }, 16.).text_color(
                            rgb(if h.body {
                                colors.gold()
                            } else {
                                colors.muted()
                            }),
                        ),
                    )
                    .child("同时搜索对话内容"),
            );
        let tabs = row().gap(px(5.)).flex_wrap().children(
            std::iter::once(None)
                .chain(Source::ALL.map(Some))
                .enumerate()
                .map(|(i, tool)| {
                    let count = h
                        .items
                        .iter()
                        .filter(|r| tool.is_none_or(|t| r.tool == t))
                        .count();
                    let name = tool.map_or("全部", |v| v.label());
                    colors
                        .action(bare_action(
                            ("source", i),
                            move |s, _, c| {
                                s.history.filter = tool;
                                s.filter_changed(c)
                            },
                            cx,
                        ))
                        .h(px(32.))
                        .px(px(9.))
                        .gap(px(5.))
                        .when(h.filter == tool, |d| {
                            d.bg(rgb(colors.soft())).text_color(rgb(colors.gold()))
                        })
                        .children(tool.map(|source| source_icon(source, 16., colors)))
                        .child(name)
                        .child(colors.note(count.to_string()))
                }),
        );
        if width < 850. {
            stack()
                .gap(px(8.))
                .child(tabs)
                .child(search.flex_none().w_full())
        } else {
            row().gap(px(14.)).child(tabs).child(search)
        }
    }

    fn history_pages(&self, colors: Colors, cx: &Context<Self>) -> Div {
        let items = &self.history.visible;
        let epoch = self.history.generation;
        let mut actions = row()
            .gap(px(10.))
            .justify_center()
            .child(colors.note(format!("共 {} 条", items.total)));
        for (id, index, caption, icon) in [
            (
                "earlier",
                items.index.checked_sub(1),
                "上一页",
                I::ChevronLeft,
            ),
            (
                "later",
                items.index.checked_add(1),
                "下一页",
                I::ChevronRight,
            ),
        ] {
            if let Some(i) = index.filter(|&i| i < items.pages) {
                actions = actions.child(colors.button(
                    bare_action(
                        id,
                        move |s, _, c| {
                            if s.history.generation == epoch {
                                s.history.refresh(i, c);
                                s.history_top();
                                c.notify();
                            }
                        },
                        cx,
                    ),
                    icon,
                    caption,
                ));
            }
        }
        actions.child(colors.note(format!("{} / {}", items.index + 1, items.pages)))
    }

    pub(in crate::desk) fn records(&self, width: f32, cx: &Context<Self>) -> Div {
        let h = &self.history;
        let colors = Colors(self.light);
        let root = stack()
            .gap(px(14.))
            .text_color(rgb(colors.text()))
            .bg(rgb(colors.pick(0xfbf9f6, 0x101116)));
        if let Some(r) = h.open.and_then(|i| h.items.get(i)) {
            return root.child(self.record_view(r, colors, cx));
        }
        let pick = if h.busy {
            "读取中…"
        } else if h.items.is_empty() {
            "选择备份"
        } else {
            "换一批备份"
        };
        let root = root
            .child(
                row()
                    .gap(px(10.))
                    .child(heading("记录").text_size(px(22.)))
                    .when(h.example, |d| d.child(colors.tag("内置示例")))
                    .child(gap())
                    .when(!h.items.is_empty(), |d| {
                        d.child(colors.button(
                            bare_action("clear-records", Self::clear_records, cx),
                            I::Close,
                            "清空预览",
                        ))
                    })
                    .child(
                        colors
                            .button(
                                bare_action("pick-records", Self::pick_records, cx),
                                I::FolderOpen,
                                pick,
                            )
                            .bg(rgb(colors.pick(0x11294a, 0xe3c285)))
                            .text_color(rgb(colors.pick(0xffffff, 0x241a0a)))
                            .when(h.busy, |d| d.opacity(0.65)),
                    ),
            )
            .child(colors.note(records::PRIVACY_NOTICE).text_size(px(13.)))
            .when_some(h.warning.clone(), |d, message| {
                d.child(colors.note(message).text_color(rgb(colors.gold())))
            });
        if h.items.is_empty() {
            return root.child(
                colors
                    .box_view()
                    .mt(px(10.))
                    .p(px(32.))
                    .gap(px(12.))
                    .items_center()
                    .child(glyph(I::MessagesSquare, 34.).text_color(rgb(colors.gold())))
                    .child(heading("从备份中查找对话"))
                    .child(
                        colors.note("选择 Codex、Claude Code 或 Grok CLI 的 JSONL 或 JSON 文件。"),
                    )
                    .child(colors.note("每次最多 128 份，单份不超过 8 MiB，总计不超过 64 MiB。"))
                    .child(colors.button(
                        bare_action("sample-records", Self::load_examples, cx),
                        I::BookOpen,
                        "先看三份示例",
                    )),
            );
        }
        root.child(self.history_filters(width, colors, cx))
            .when(h.body, |d| {
                d.child(colors.note("正文只搜索当前筛选下最近 100 份可见预览。"))
            })
            .when(h.example, |d| {
                d.child(colors.note("可以搜索「灯塔」，再比较勾选正文搜索前后的结果。"))
            })
            .when(h.visible.total == 0, |d| {
                d.child(
                    colors
                        .box_view()
                        .p(px(24.))
                        .items_center()
                        .child(colors.note("没有匹配的记录，试试更换工具或清空搜索。")),
                )
            })
            .when(h.visible.total > 0, |d| {
                d.child(self.history_table(width, colors, cx))
            })
            .when(h.visible.pages > 1, |d| {
                d.child(self.history_pages(colors, cx))
            })
    }

    fn record_view(&self, r: &Record, colors: Colors, cx: &Context<Self>) -> Div {
        let now = timeline::local_now();
        let updated = timeline::activity(r.updated_at.as_deref(), now.as_ref());
        let started = r
            .started_at
            .as_deref()
            .map(|raw| timeline::activity(Some(raw), now.as_ref()).full);
        let details = [
            (
                "项目文件夹",
                r.project.clone().unwrap_or_else(|| "未记录文件夹".into()),
            ),
            ("模型", r.model.clone().unwrap_or_else(|| "模型未知".into())),
            ("开始时间", started.unwrap_or_else(|| "时间未知".into())),
            ("最后活动", updated.full),
        ];
        let n = r.messages.len();
        let take = if self.history.expanded { n } else { n.min(2) };
        let caption = if self.history.writing {
            "正在导出…"
        } else {
            "导出 Markdown"
        };
        stack()
            .gap(px(14.))
            .child(
                row()
                    .gap(px(9.))
                    .child(colors.button(
                        bare_action(
                            "to-records",
                            |s, _, c| {
                                s.history.open = None;
                                s.history_top();
                                c.notify()
                            },
                            cx,
                        ),
                        I::ArrowLeft,
                        "返回列表",
                    ))
                    .child(gap())
                    .child(source_icon(r.tool, 18., colors))
                    .child(r.tool.label())
                    .when(self.history.example, |d| d.child(colors.tag("内置示例")))
                    .child(colors.button(
                        bare_action("record-export", Self::export_record, cx),
                        I::ArrowDownToLine,
                        caption,
                    )),
            )
            .when_some(
                self.history
                    .receipt
                    .as_ref()
                    .filter(|(id, _)| *id == r.source_id()),
                |d, (_, message)| {
                    d.child(colors.note(message.clone()).text_color(rgb(colors.gold())))
                },
            )
            .child(heading(title(r).to_owned()))
            .child(colors.box_view().px(px(16.)).py(px(2.)).children(
                details.into_iter().enumerate().map(|(i, (key, value))| {
                    row()
                        .gap(px(14.))
                        .min_h(px(36.))
                        .when(i > 0, |d| d.border_t_1().border_color(rgb(colors.line())))
                        .child(colors.note(key).w(px(78.)).flex_shrink_0())
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(13.))
                                .line_height(px(20.))
                                .child(value),
                        )
                }),
            ))
            .when(r.truncated, |d| {
                d.child(
                    colors
                        .note("内容较长，以下只显示部分消息或片段。")
                        .text_color(rgb(colors.gold())),
                )
            })
            .child(
                row()
                    .gap(px(8.))
                    .child(glyph(I::MessagesSquare, 15.))
                    .child(div().font_weight(FontWeight::SEMIBOLD).child("对话内容"))
                    .child(colors.note(format!("{n} 条消息"))),
            )
            .child(
                colors
                    .box_view()
                    .gap(px(14.))
                    .py(px(14.))
                    .px(px(16.))
                    .children(r.messages.iter().take(take).map(|message| {
                        let user = matches!(message.role, Role::User);
                        let tint = if user {
                            colors.pick(0x2b4f86, 0xaccaff)
                        } else {
                            colors.pick(0x126646, 0x78e3b3)
                        };
                        stack()
                            .gap(px(6.))
                            .child(
                                row().gap(px(6.)).pl(px(2.)).child(dot(tint, 6.)).child(
                                    colors
                                        .note(message.role.label())
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(rgb(tint)),
                                ),
                            )
                            .child(
                                div()
                                    .w_full()
                                    .p(px(12.))
                                    .rounded(px(9.))
                                    .bg(rgb(if user {
                                        colors.pick(0xf1f5fb, 0x1c2a40)
                                    } else {
                                        colors.pick(0xf8f7f3, 0x202129)
                                    }))
                                    .text_size(px(14.))
                                    .line_height(px(23.))
                                    .overflow_hidden()
                                    .child(message.text.clone()),
                            )
                    })),
            )
            .when(n > take, |d| {
                d.child(
                    colors
                        .action(bare_action(
                            "more-record",
                            |s, _, c| {
                                s.history.expanded = true;
                                c.notify()
                            },
                            cx,
                        ))
                        .h(px(38.))
                        .px(px(16.))
                        .justify_center()
                        .bg(rgb(colors.card()))
                        .border_1()
                        .border_color(rgb(colors.line()))
                        .child(format!("查看其余 {} 条消息", n - take)),
                )
            })
    }
}
