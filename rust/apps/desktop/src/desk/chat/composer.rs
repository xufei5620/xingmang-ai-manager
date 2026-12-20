use super::*;

impl Desk {
    pub(super) fn chat_status(&self, p: Palette, cx: &Context<Self>) -> Div {
        let session = &self.conversation;
        let error = session.error();
        stack()
            .min_h_0()
            .min_w_0()
            .gap(px(6.))
            .items_center()
            .justify_center()
            .when(session.workspace().is_none(), |v| {
                v.flex_1()
                    .p(px(20.))
                    .child(glyph(I::MessagesSquare, 25.).text_color(rgb(p.accent)))
                    .child(p.note(session.status()))
            })
            .when_some(error, |v, error| {
                v.child(
                    div()
                        .id("chat-error")
                        .w_full()
                        .max_h(px(56.))
                        .overflow_y_scroll()
                        .rounded(px(8.))
                        .bg(rgb(p.error_bg))
                        .px(px(10.))
                        .py(px(5.))
                        .text_size(px(12.))
                        .text_color(rgb(p.bad))
                        .child(error.to_owned()),
                )
            })
            .when(session.can_retry() || session.can_read_previous(), |v| {
                v.child(
                    row()
                        .flex_shrink_0()
                        .gap(px(5.))
                        .flex_wrap()
                        .when(session.can_retry(), |r| {
                            r.child(
                                p.action(
                                    "chat-retry-save",
                                    "重试读写记录",
                                    |s, w, c| s.chat_action(Action::RetrySave, w, c),
                                    cx,
                                )
                                .child(glyph(I::RefreshCw, 14.))
                                .child("重试读写记录"),
                            )
                        })
                        .when(session.can_reload(), |r| {
                            r.child(
                                p.action(
                                    "chat-reload",
                                    "重新读取当前记录",
                                    |s, w, c| s.show_sheet(Sheet::Reload, w, c),
                                    cx,
                                )
                                .child("重新读取当前记录…"),
                            )
                        })
                        .when(session.can_read_previous(), |r| {
                            r.child(
                                p.action(
                                    "chat-previous",
                                    "只读查看上一份记录",
                                    |s, w, c| s.chat_action(Action::ReadPrevious, w, c),
                                    cx,
                                )
                                .child("只读查看上一份记录"),
                            )
                        }),
                )
            })
    }

    fn attachment_bar(&self, chat: &Conversation, p: Palette, cx: &Context<Self>) -> Stateful<Div> {
        row()
            .id("chat-attachments")
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .gap(px(5.))
            .overflow_x_scroll()
            .children(chat.draft_files.iter().enumerate().map(|(i, file)| {
                let name = if file.truncated {
                    format!("{}（节选）", file.name)
                } else {
                    file.name.clone()
                };
                row()
                    .min_w_0()
                    .max_w(px(204.))
                    .flex_shrink_0()
                    .rounded(px(7.))
                    .pl(px(7.))
                    .gap(px(5.))
                    .bg(rgb(p.soft))
                    .child(glyph(I::FileText, 14.).text_color(rgb(p.accent)))
                    .child(p.note(name).min_w_0().truncate())
                    .child(
                        p.icon(
                            ("chat-remove-file", i),
                            I::X,
                            "移除附件",
                            move |s, w, c| {
                                s.chat_action(Action::RemoveFile(i), w, c);
                                s.focus_composer(w, c);
                            },
                            cx,
                        )
                        .aria_label(format!("移除附件 {}", file.name)),
                    )
            }))
    }

    pub(super) fn composer(
        &self,
        ws: &Workspace,
        p: Palette,
        l: Layout,
        cx: &Context<Self>,
    ) -> Div {
        let session = &self.conversation;
        let chat = ws.active();
        let compact = l.short;
        let footer = stack()
            .w_full()
            .flex_shrink_0()
            .items_center()
            .pb(px(if compact { 7. } else { 13. }))
            .pt(px(3.));
        let mut content = stack().w(px(l.composer())).gap(px(6.)).min_w_0();
        if session.error().is_some() || session.can_retry() || session.can_read_previous() {
            content = content.child(self.chat_status(p, cx));
        }
        if session.transferring() {
            content = content.child(
                p.note("正在处理对话文件，请稍候。")
                    .text_color(rgb(p.accent)),
            );
        } else if let Some(note) = session.transfer_notice() {
            content = content.child(p.note(note.to_owned()).text_color(rgb(p.accent)));
        }
        if session.read_only() {
            return footer.child(content.child(p.note("仅供查看和复制，未改动原记录。")));
        }
        let local = session.offline();
        let overflow = self.chat.input.read(cx).value().len() > MAX_DRAFT_BYTES;
        let warning = if overflow {
            Some("内容超过 4 MB，尚未保存草稿。请缩短后再切换对话。".to_owned())
        } else {
            chat.draft_length_error()
        };
        let can_send = !overflow && warning.is_none() && session.can_send();
        let hint = if local { None } else { session.model_hint() };
        if let Some(warning) = &warning {
            content = content.child(p.note(warning.clone()).text_color(rgb(p.bad)));
        } else if let Some(hint) = hint {
            content = content.child(p.note(hint).text_color(rgb(p.warn)));
        } else if !chat.is_busy() && chat.should_show_length_notice() {
            content = content.child(
                row()
                    .w_full()
                    .gap(px(5.))
                    .child(
                        p.note("对话较长，可带着草稿继续。")
                            .flex_1()
                            .min_w_0()
                            .text_color(rgb(p.warn)),
                    )
                    .child(
                        p.action(
                            "chat-continue",
                            "带草稿到新对话",
                            |s, w, c| {
                                if s.update_chat_draft(w, c) {
                                    s.chat_action(Action::Continue, w, c);
                                    s.focus_composer(w, c);
                                }
                            },
                            cx,
                        )
                        .child("新对话"),
                    )
                    .child(p.icon(
                        "chat-dismiss-length",
                        I::X,
                        "关闭长对话提醒",
                        |s, w, c| s.chat_action(Action::DismissLength, w, c),
                        cx,
                    )),
            );
        }
        let field = Styled::max_h(
            Textarea::new(&self.chat.input).aria_label("消息内容"),
            px(if compact { 94. } else { 122. }),
        )
        .w_full()
        .font_family(FONT)
        .text_size(px(14.))
        .text_color(rgb(p.text))
        .bg(rgb(p.input))
        .rounded(px(8.));
        let toolbar = row()
            .flex_shrink_0()
            .gap(px(3.))
            .min_w_0()
            .w_full()
            .when(chat.draft_files.len() < MAX_FILES && !overflow, |r| {
                let title = if local {
                    "示例附件"
                } else {
                    "添加文本附件"
                };
                r.child(
                    p.action(
                        "chat-attach",
                        title,
                        |s, w, c| {
                            if s.update_chat_draft(w, c) {
                                s.chat_action(Action::Attach, w, c);
                            }
                        },
                        cx,
                    )
                    .tooltip(move |w, c| {
                        Tooltip::new(if local {
                            "添加示例附件，不读取本机文件"
                        } else {
                            "最多 3 份文本文件，每份读取前 256 KiB，过长时只保留节选"
                        })
                        .build(w, c)
                    })
                    .child(glyph(I::FilePlus, 15.))
                    .when(l.pane > 510. || local, |v| {
                        v.child(if local { "示例附件" } else { "附件" })
                    }),
                )
            })
            .child(
                p.action(
                    "chat-phrases",
                    "常用语",
                    |s, w, c| s.show_sheet(Sheet::Phrases, w, c),
                    cx,
                )
                .tooltip(|w, c| Tooltip::new("常用语").build(w, c))
                .child(glyph(I::Notebook, 15.))
                .when(l.pane > 510., |v| v.child("常用语")),
            )
            .when(!local && !chat.is_busy(), |r| {
                let name = if chat.model.is_empty() {
                    "选择模型".to_owned()
                } else {
                    chat.model.clone()
                };
                r.child(
                    p.action(
                        "chat-model",
                        "选择模型",
                        |s, w, c| s.show_sheet(Sheet::Models, w, c),
                        cx,
                    )
                    .flex_shrink_1()
                    .min_w_0()
                    .max_w(px(230.))
                    .child(div().min_w_0().truncate().child(name))
                    .child(glyph(I::ChevronDown, 13.)),
                )
                .child(p.icon(
                    "chat-options",
                    I::SlidersHorizontal,
                    "对话参数",
                    Self::show_options,
                    cx,
                ))
            })
            .child(gap())
            .when(
                l.pane >= 560. && chat.draft_length() >= MAX_PROMPT * 8 / 10,
                |r| {
                    r.child(
                        p.note(format!("{} / {MAX_PROMPT}", chat.draft_length()))
                            .flex_shrink_0()
                            .pr(px(6.)),
                    )
                },
            );
        let toolbar = if chat.is_busy() {
            toolbar.child(
                p.danger()
                    .action(
                        "chat-stop",
                        "停止回复",
                        |s, w, c| {
                            s.chat_action(Action::Stop, w, c);
                            s.focus_composer(w, c);
                        },
                        cx,
                    )
                    .child(glyph(I::Square, 13.))
                    .child("停止"),
            )
        } else if can_send {
            toolbar.child(
                p.primary()
                    .action("chat-send", "发送消息", Self::send_chat, cx)
                    .child(glyph(I::ArrowUpRight, 15.))
                    .child("发送"),
            )
        } else {
            toolbar.child(
                row()
                    .h(px(30.))
                    .px(px(13.))
                    .gap(px(5.))
                    .flex_shrink_0()
                    .rounded(px(8.))
                    .bg(rgb(p.hover))
                    .text_color(rgb(p.muted))
                    .text_size(px(12.5))
                    .child(glyph(I::ArrowUpRight, 15.))
                    .child("发送"),
            )
        };
        let editor = stack()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .gap(px(4.))
            .p(px(if compact { 6. } else { 9. }))
            .rounded(px(14.))
            .bg(rgb(p.input))
            .border_1()
            .border_color(rgb(if warning.is_some() {
                p.bad
            } else if !chat.draft.is_empty() {
                p.user_line
            } else {
                p.border
            }))
            .hover(move |s| s.border_color(rgb(p.focus)))
            // Textarea emits PressEnter, then propagates the submit action.
            // Consume the latter so the platform cannot insert another newline
            // into a rejected prompt or the next draft. Shift+Enter is handled
            // by the editor itself. Never take over the IME's confirmation.
            .on_action(cx.listener(|s, key: &gpui_component::input::Enter, w, c| {
                let input = s.chat.input.read(c);
                if accepts_enter(input.is_composing(), key.shift, key.secondary)
                    && input.focus_handle(c).is_focused(w)
                {
                    c.stop_propagation();
                } else {
                    c.propagate();
                }
            }))
            .when(!chat.draft_files.is_empty(), |v| {
                v.child(self.attachment_bar(chat, p, cx))
            })
            .child(field)
            .child(toolbar);
        let status = if !local && !chat.group.is_empty() {
            format!("{}  ·  当前分组 {}", session.status(), chat.group)
        } else {
            session.status().to_owned()
        };
        footer.child(
            content
                .child(editor)
                .child(p.note(status).truncate().text_center()),
        )
    }
}
