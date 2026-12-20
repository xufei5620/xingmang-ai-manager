use super::*;

fn local_days(now: &jiff::Zoned) -> Option<LocalDays> {
    // Local calendar boundaries can be 23 or 25 hours apart.
    let start = |date: jiff::civil::Date| {
        date.to_zoned(now.time_zone().clone())
            .ok()
            .map(|z| z.timestamp().as_millisecond())
    };
    let today = now.date();
    LocalDays::new(start(today)?, start(today.yesterday().ok()?)?).ok()
}

fn today() -> LocalDays {
    let now = jiff::Zoned::now();
    local_days(&now).unwrap_or_else(|| {
        let midnight = now.timestamp().as_millisecond().div_euclid(86_400_000) * 86_400_000;
        LocalDays::new(midnight, midnight - 86_400_000).expect("ordered UTC midnights")
    })
}

pub(super) fn title(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Desk {
    pub(super) fn chat_header(&self, p: Palette, l: Layout, cx: &Context<Self>) -> Div {
        let active = self.conversation.workspace().map(Workspace::active);
        let name = active.map_or_else(|| "对话".to_owned(), |item| title(&item.title));
        let saved = self
            .conversation
            .workspace()
            .and_then(|ws| ws.find(ws.active().id))
            .filter(|_| !self.conversation.read_only());
        let toggle = if l.docked {
            I::PanelLeftClose
        } else {
            I::PanelLeftOpen
        };
        let toggle_text = if l.docked {
            "收起对话列表"
        } else {
            "查看对话列表"
        };
        row()
            .w_full()
            .flex_shrink_0()
            .h(px(if l.short { 42. } else { 50. }))
            .gap(px(4.))
            .px(px(12.))
            .border_b_1()
            .border_color(rgb(p.line))
            .child(
                p.action("chat-back", "返回创作", Desk::leave_chat, cx)
                    .child(glyph(I::ArrowLeft, 15.))
                    .when(l.pane >= 460., |v| v.child("创作")),
            )
            .child(p.icon(
                "chat-list-toggle",
                toggle,
                toggle_text,
                move |s, w, c| {
                    if l.narrow {
                        s.chat.drawer = true;
                        w.focus(&s.chat.search.read(c).focus_handle(c), c);
                    } else {
                        s.chat.collapsed = !s.chat.collapsed;
                        w.focus(&s.focus, c);
                    }
                    c.notify();
                },
                cx,
            ))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .pl(px(3.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(name),
            )
            .when_some(saved, |v, chat| {
                let id = chat.id;
                v.child(p.icon(
                    "chat-manage",
                    I::Ellipsis,
                    "对话操作",
                    move |s, w, c| s.show_sheet(Sheet::Manage(id), w, c),
                    cx,
                ))
            })
            .when(self.conversation.offline(), |v| {
                v.child(
                    p.note("本地练习")
                        .flex_shrink_0()
                        .px(px(8.))
                        .py(px(3.))
                        .rounded(px(6.))
                        .bg(rgb(p.soft))
                        .text_color(rgb(p.accent)),
                )
            })
            .when(
                !l.docked && active.is_some() && !self.conversation.read_only(),
                |v| {
                    v.child(p.icon(
                        "chat-new",
                        I::Plus,
                        "新建对话",
                        |s, w, c| s.select_chat(None, w, c),
                        cx,
                    ))
                },
            )
    }

    pub(super) fn drawer_view(&self, p: Palette, l: Layout, cx: &Context<Self>) -> Div {
        // Only the drawer participates in tab navigation while it is open.
        div()
            .flex()
            .size_full()
            .min_h_0()
            .bg(rgb(p.bg))
            .child(self.conversation_list(p, l, cx))
            .child(
                p.action(
                    "chat-drawer-backdrop",
                    "关闭对话列表",
                    Self::close_drawer,
                    cx,
                )
                .flex_1()
                .h_full()
                .rounded(px(0.))
                .bg(rgba(0x0d1f3a22))
                .child(glyph(I::ChevronLeft, 18.)),
            )
    }

    fn close_drawer(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.chat.drawer = false;
        self.focus_composer(w, cx);
        cx.notify();
    }

    pub(super) fn conversation_list(&self, p: Palette, l: Layout, cx: &Context<Self>) -> Div {
        let ws = self.conversation.workspace();
        let writable = ws.is_some() && !self.conversation.read_only();
        let query = self.chat.search.read(cx).value();
        let groups = ws
            .map(|ws| ws.creation_list(&[], &[], CreationFilter::Chat, &query, today()))
            .unwrap_or_default();
        let mut list = stack()
            .id("chat-threads")
            .min_h_0()
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(&self.chat.list)
            .px(px(9.))
            .pb(px(10.))
            .gap(px(3.));
        if groups.is_empty() {
            let note = if query.trim().is_empty() {
                "发送第一条消息后，对话会出现在这里。"
            } else {
                "没有找到匹配的对话。"
            };
            list = list.child(p.note(note).px(px(8.)).pt(px(18.)));
        }
        for group in groups {
            list = list.child(
                p.note(group.label)
                    .flex_shrink_0()
                    .px(px(8.))
                    .pt(px(9.))
                    .pb(px(2.)),
            );
            for item in group.rows {
                let CreationRow::Chat(chat) = item else {
                    continue;
                };
                let id = chat.id;
                let selected = Some(id) == self.chat.active;
                let has_draft = !chat.draft.trim().is_empty()
                    || !chat.draft_files.is_empty()
                    || !chat.draft_images.is_empty();
                let mut detail = if chat.is_busy() {
                    "正在回复…".into()
                } else {
                    format!("{} 条消息", chat.messages.len())
                };
                if has_draft {
                    detail.push_str("  ·  草稿");
                }
                let label = title(&chat.title);
                let select = p
                    .action(
                        ("chat-select", id as usize),
                        "打开对话",
                        move |s, w, c| s.select_chat(Some(id), w, c),
                        cx,
                    )
                    .aria_label(format!("打开对话，{label}"))
                    .h(px(52.))
                    .flex_1()
                    .min_w_0()
                    .justify_start()
                    .gap(px(7.))
                    .child(
                        glyph(
                            if chat.pinned {
                                I::Notebook
                            } else {
                                I::MessageSquare
                            },
                            15.,
                        )
                        .text_color(rgb(if selected {
                            p.accent
                        } else {
                            p.muted
                        })),
                    )
                    .child(
                        stack()
                            .flex_1()
                            .min_w_0()
                            .gap(px(2.))
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(13.))
                                    .text_color(rgb(p.text))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(label),
                            )
                            .child(
                                p.note(detail)
                                    .truncate()
                                    .when(chat.is_busy(), |n| n.text_color(rgb(p.accent))),
                            ),
                    );
                list = list.child(
                    row()
                        .min_w_0()
                        .w_full()
                        .flex_shrink_0()
                        .rounded(px(9.))
                        .when(selected, |v| {
                            v.bg(rgb(p.panel)).border_1().border_color(rgb(p.user_line))
                        })
                        .child(select)
                        .when(writable, |v| {
                            v.child(p.icon(
                                ("chat-more", id as usize),
                                I::Ellipsis,
                                "对话操作",
                                move |s, w, c| s.show_sheet(Sheet::Manage(id), w, c),
                                cx,
                            ))
                        }),
                );
            }
        }
        stack()
            .w(px(l.side))
            .h_full()
            .min_h_0()
            .flex_shrink_0()
            .bg(rgb(p.rail))
            .border_r_1()
            .border_color(rgb(p.line))
            .gap(px(5.))
            .child(
                stack()
                    .flex_shrink_0()
                    .p(px(12.))
                    .pb(px(4.))
                    .gap(px(10.))
                    .child(
                        row()
                            .gap(px(5.))
                            .child(div().font_weight(FontWeight::SEMIBOLD).child("对话"))
                            .child(gap())
                            .when(writable, |v| {
                                v.child(
                                    p.primary()
                                        .action(
                                            "chat-new",
                                            "新建对话",
                                            |s, w, c| s.select_chat(None, w, c),
                                            cx,
                                        )
                                        .child(glyph(I::Plus, 14.))
                                        .child("新建"),
                                )
                            })
                            .when(self.chat.drawer, |v| {
                                v.child(p.icon(
                                    "chat-drawer-close",
                                    I::X,
                                    "关闭列表",
                                    Self::close_drawer,
                                    cx,
                                ))
                            }),
                    )
                    .child(p.input(&self.chat.search, "搜索对话标题、消息和附件名")),
            )
            .child(list)
            .when(writable, |v| {
                let clear = ws.is_some_and(Workspace::can_clear_all);
                let import = self.can_transfer(Transfer::Import);
                v.when(clear || import, |v| {
                    v.child(
                        row()
                            .p(px(8.))
                            .gap(px(4.))
                            .flex_wrap()
                            .flex_shrink_0()
                            .when(import, |r| {
                                r.child(
                                    p.action(
                                        "chat-import",
                                        "导入旧版聊天记录",
                                        |s, w, c| {
                                            s.show_sheet(Sheet::Transfer(Transfer::Import), w, c);
                                        },
                                        cx,
                                    )
                                    .child(glyph(I::Import, 14.))
                                    .child("导入旧版…"),
                                )
                            })
                            .when(clear, |r| {
                                r.child(
                                    p.action(
                                        "chat-delete-all",
                                        "清空全部对话",
                                        |s, w, c| s.ask_delete(DeleteTarget::All, w, c),
                                        cx,
                                    )
                                    .child(glyph(I::Trash, 14.))
                                    .child("清空全部…"),
                                )
                            }),
                    )
                })
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn conversations_use_local_dates_even_after_spring_forward() {
        let now: jiff::Zoned = "2026-03-09T09:00-04:00[America/New_York]".parse().unwrap();
        let before: jiff::Zoned = "2026-03-07T23:30-05:00[America/New_York]".parse().unwrap();
        let time = before.timestamp().as_millisecond();
        let mut ws = Workspace::new("local:practice", time).unwrap();
        ws.set_draft("第一行\n第二行", time).unwrap();
        ws.new_chat(time).unwrap();
        let rows = ws.creation_list(
            &[],
            &[],
            CreationFilter::Chat,
            "",
            local_days(&now).unwrap(),
        );
        assert_eq!(rows[0].label, "更早");
        assert_eq!(title(&ws.conversations()[0].title), "第一行 第二行");
    }
}
