use super::*;

mod blocks;

pub(super) const PAGE: usize = 16;
// GPUI measures every shaped line on a scroll surface. Bound the work per frame
// even for a 4 MiB response, without changing the stored or copied text.
const PART_BYTES: usize = 8 * 1024;

fn part(text: &str, page: Option<usize>, live: bool) -> (&str, usize, usize) {
    let total = text.len().div_ceil(PART_BYTES).max(1);
    let page = page
        .unwrap_or(if live { total - 1 } else { 0 })
        .min(total - 1);
    let from = text.floor_char_boundary(page * PART_BYTES);
    let to = text.floor_char_boundary(((page + 1) * PART_BYTES).min(text.len()));
    (&text[from..to], page, total)
}

fn status_text(status: Status) -> Option<&'static str> {
    match status {
        Status::Pending => Some("等待回复…"),
        Status::Streaming => Some("正在回复…"),
        Status::Canceled => Some("已停止，保留已收到的内容"),
        Status::Error => Some("回复未完成"),
        Status::Complete => None,
    }
}

impl Desk {
    fn copy_chat_message(&mut self, target: CopyTarget, w: &mut Window, cx: &mut Context<Self>) {
        let id = match target {
            CopyTarget::Message(id) | CopyTarget::Code(id, ..) => id,
        };
        let Some(message) = self
            .conversation
            .workspace()
            .and_then(|ws| ws.active().messages.iter().find(|m| m.id == id))
        else {
            return;
        };
        if message.text.is_empty() || cfg!(any(test, feature = "ui-tests")) {
            return;
        }
        let Some(content) = (match target {
            CopyTarget::Message(_) => Some(message.text.as_str()),
            CopyTarget::Code(_, start, end) => message.text.get(start..end),
        }) else {
            return;
        };
        cx.write_to_clipboard(ClipboardItem::new_string(content.to_owned()));
        self.chat.copied = Some(target);
        self.chat.flash = Some(cx.spawn_in(w, async move |this, cx| {
            cx.background_executor()
                .timer(std::time::Duration::from_millis(1500))
                .await;
            let _ = this.update_in(cx, |s, _, c| {
                s.chat.copied = None;
                c.notify();
            });
        }));
        cx.notify();
    }

    fn paragraph(
        &self,
        msg: &ChatMessage,
        reasoning: bool,
        text: &str,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let id = msg.id;
        let key = (id, reasoning);
        let (slice, page, total) = part(
            text,
            self.chat.pages.get(&key).copied(),
            matches!(msg.status, Status::Streaming | Status::Pending),
        );
        if !reasoning
            && msg.role == Speaker::Assistant
            && total == 1
            && msg.status == Status::Complete
        {
            return blocks::render(self, msg, p, cx);
        }
        let pager = |edge: &'static str| {
            let tag = id as usize * 4 + 2 * (edge == "bottom") as usize + reasoning as usize;
            row()
                .flex_shrink_0()
                .gap(px(7.))
                .justify_center()
                .when(page > 0, |v| {
                    v.child(
                        p.action(
                            ("chat-prev-part", tag),
                            "上一段",
                            move |s, _, c| {
                                s.chat.pages.insert(key, page - 1);
                                c.notify();
                            },
                            cx,
                        )
                        .child(glyph(I::ChevronLeft, 13.))
                        .child("上一段"),
                    )
                })
                .child(p.note(format!("第 {} / {total} 段", page + 1)))
                .when(page + 1 < total, |v| {
                    v.child(
                        p.action(
                            ("chat-next-part", tag),
                            "下一段",
                            move |s, _, c| {
                                s.chat.pages.insert(key, page + 1);
                                c.notify();
                            },
                            cx,
                        )
                        .child("下一段")
                        .child(glyph(I::ChevronRight, 13.)),
                    )
                })
        };
        stack()
            .min_w_0()
            .max_w_full()
            .gap(px(4.))
            .when(total > 1, |v| v.child(pager("top")))
            .child(
                div()
                    .min_w_0()
                    .max_w_full()
                    .text_size(px(if reasoning { 13. } else { 14. }))
                    .line_height(px(if reasoning { 21. } else { 23. }))
                    .text_color(rgb(if reasoning { p.detail } else { p.text }))
                    .child(slice.to_owned()),
            )
            .when(total > 1, |v| v.child(pager("bottom")))
    }

    fn message_view(
        &self,
        chat: &Conversation,
        msg: &ChatMessage,
        p: Palette,
        l: Layout,
        cx: &Context<Self>,
    ) -> Div {
        let user = msg.role == Speaker::User;
        let local = self.conversation.offline();
        let name = if user {
            "我"
        } else if local {
            "本地练习"
        } else {
            "AI 回复"
        };
        let id = msg.id;
        let chat_id = chat.id;
        let generating = matches!(msg.status, Status::Pending | Status::Streaming);
        let retry = !user
            && chat.messages.last().is_some_and(|m| m.id == id)
            && !self.conversation.read_only()
            && self.conversation.can_retry_reply();
        let reasoning = (!msg.reasoning.is_empty()).then_some(msg.reasoning.as_str());
        let expanded = self.chat.reasoning.contains(&id);
        let bubble_width = if user {
            l.messages() * if l.pane < 560. { 0.86 } else { 0.78 }
        } else {
            l.messages()
        };
        let top = row()
            .gap(px(7.))
            .flex_wrap()
            .min_w_0()
            .child(
                glyph(
                    if user {
                        I::CircleUserRound
                    } else if local {
                        I::MessagesSquare
                    } else {
                        I::Sparkles
                    },
                    15.,
                )
                .text_color(rgb(p.accent)),
            )
            .child(
                p.note(name)
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(p.detail)),
            )
            .when_some(status_text(msg.status), |r, status| {
                r.child(
                    p.note(status)
                        .text_color(rgb(if generating { p.accent } else { p.warn })),
                )
            });
        let text = stack()
            .min_w_0()
            .max_w(px(bubble_width))
            .when(!user, |v| v.w_full())
            .gap(px(6.))
            .px(px(13.))
            .py(px(10.))
            .rounded(px(13.))
            .border_1()
            .border_color(rgb(if user { p.user_line } else { p.line }))
            .bg(rgb(if user { p.user } else { p.panel }))
            .child(top)
            .children(msg.files.iter().map(|file| {
                row()
                    .gap(px(5.))
                    .child(glyph(I::FileText, 14.).text_color(rgb(p.accent)))
                    .child(
                        p.note(if file.truncated {
                            format!("{}（节选）", file.name)
                        } else {
                            file.name.clone()
                        })
                        .min_w_0()
                        .truncate(),
                    )
            }))
            .when_some(reasoning, |v, reason| {
                v.child(
                    row().child(
                        p.action(
                            ("chat-thoughts", id as usize),
                            "展开或收起思考过程",
                            move |s, _, c| {
                                if !s.chat.reasoning.remove(&id) {
                                    s.chat.reasoning.insert(id);
                                }
                                c.notify();
                            },
                            cx,
                        )
                        .child(glyph(
                            if expanded {
                                I::ChevronDown
                            } else {
                                I::ChevronRight
                            },
                            14.,
                        ))
                        .child(if expanded {
                            "收起思考过程"
                        } else {
                            "查看思考过程"
                        }),
                    ),
                )
                .when(expanded, |d| {
                    d.child(
                        self.paragraph(msg, true, reason, p, cx)
                            .border_l_1()
                            .border_color(rgb(p.border))
                            .pl(px(10.)),
                    )
                })
            })
            .when(!msg.text.is_empty(), |v| {
                v.child(self.paragraph(msg, false, &msg.text, p, cx))
            });
        let actions = row()
            .gap(px(2.))
            .flex_wrap()
            .when(!msg.text.is_empty(), |v| {
                let copied = self.chat.copied == Some(CopyTarget::Message(id));
                v.child(
                    p.action(
                        ("chat-copy", id as usize),
                        "复制整条消息",
                        move |s, w, c| s.copy_chat_message(CopyTarget::Message(id), w, c),
                        cx,
                    )
                    .child(glyph(if copied { I::Check } else { I::Copy }, 13.))
                    .child(if copied { "已复制" } else { "复制" }),
                )
            })
            .when(retry, |v| {
                v.child(
                    p.action(
                        "chat-retry",
                        "重试上次回复",
                        move |s, w, c| s.show_sheet(Sheet::Retry(chat_id, id), w, c),
                        cx,
                    )
                    .child(glyph(I::RotateCcw, 13.))
                    .child("重试"),
                )
            })
            .when(!chat.is_busy() && !self.conversation.read_only(), |v| {
                v.child(p.icon(
                    ("chat-remove-message", id as usize),
                    I::Trash,
                    "删除此条及后续消息",
                    move |s, w, c| {
                        s.ask_delete(
                            DeleteTarget::Message {
                                conversation_id: chat_id,
                                message_id: id,
                            },
                            w,
                            c,
                        )
                    },
                    cx,
                ))
            });
        stack()
            .min_w_0()
            .w_full()
            .flex_shrink_0()
            .when(user, |v| v.items_end())
            .when(!user, |v| v.items_start())
            .child(text)
            .child(actions)
    }

    fn start_conversation(
        &self,
        chat: &Conversation,
        p: Palette,
        l: Layout,
        cx: &Context<Self>,
    ) -> Div {
        let local = self.conversation.offline();
        let prompt = if local {
            "试一试本地对话"
        } else {
            "今天想聊些什么？"
        };
        let note = if local {
            "回复是本地示例，不联网，不扣费。"
        } else {
            "选择模型后发送，费用按当前分组计算。"
        };
        stack()
            .items_center()
            .justify_center()
            .w_full()
            .flex_shrink_0()
            .pt(px(if l.short { 7. } else { 48. }))
            .gap(px(if l.short { 7. } else { 12. }))
            .child(branding::logo(if l.short { 32. } else { 43. }, !p.light))
            .child(heading(prompt))
            .child(p.note(note).text_center())
            .when(
                chat.draft.trim().is_empty() && !self.conversation.read_only(),
                |v| {
                    let examples = if local {
                        ["试试分段回复", "写一条多行消息"]
                    } else {
                        ["帮我整理会议纪要", "为一篇文章列提纲"]
                    };
                    v.child(
                        row()
                            .flex_wrap()
                            .justify_center()
                            .gap(px(7.))
                            .pt(px(3.))
                            .children(examples.into_iter().enumerate().map(|(i, label)| {
                                let value = if local && i == 1 {
                                    "今天的练习\n第一步，写下想法。\n第二步，试试停止和重试。"
                                } else {
                                    label
                                };
                                p.action(
                                    ("chat-example", i),
                                    label,
                                    move |s, w, c| {
                                        if s.chat.input.read(c).value().trim().is_empty() {
                                            s.chat_action(Action::Draft(value.to_owned()), w, c);
                                            s.sync_chat_inputs(w, c);
                                            s.focus_composer(w, c);
                                        }
                                    },
                                    cx,
                                )
                                .bg(rgb(p.panel))
                                .border_1()
                                .border_color(rgb(p.line))
                                .child(glyph(I::FilePen, 14.))
                                .child(label)
                            })),
                    )
                },
            )
    }

    pub(super) fn message_list(
        &self,
        ws: &Workspace,
        p: Palette,
        l: Layout,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let chat = ws.active();
        let scroll = &self.chat.scroll;
        let near_bottom = scroll.max_offset().y + scroll.offset().y < px(28.);
        if near_bottom && !chat.messages.is_empty() {
            scroll.scroll_to_bottom();
        }
        let start = chat.messages.len().saturating_sub(self.chat.shown);
        let content = stack()
            .w(px(l.messages()))
            .min_w_0()
            .flex_shrink_0()
            .gap(px(if l.short { 8. } else { 14. }))
            .pt(px(12.))
            .pb(px(7.))
            .when(start > 0, |v| {
                v.child(
                    row().justify_center().child(
                        p.action(
                            "chat-older",
                            "显示更早的消息",
                            |s, _, c| {
                                s.chat.shown = s.chat.shown.saturating_add(PAGE);
                                s.chat.scroll.scroll_to_item(0);
                                c.notify();
                            },
                            cx,
                        )
                        .child(format!("显示更早的消息（还有 {start} 条）")),
                    ),
                )
            })
            .when(chat.messages.is_empty(), |v| {
                v.child(self.start_conversation(chat, p, l, cx))
            })
            .children(
                chat.messages[start..]
                    .iter()
                    .map(|msg| self.message_view(chat, msg, p, l, cx)),
            );
        let list = stack()
            .id("chat-messages-scroll")
            .aria_label("消息记录")
            .min_h_0()
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(scroll)
            .items_center()
            .child(content);
        stack()
            .id("chat-transcript")
            .w_full()
            .min_h_0()
            .flex_1()
            .relative()
            .child(list)
            .when(!near_bottom && !chat.messages.is_empty(), |v| {
                v.child(
                    div().absolute().bottom(px(7.)).right(px(l.pad)).child(
                        p.primary()
                            .action(
                                "chat-end",
                                "回到最新消息",
                                |s, _, c| {
                                    s.chat.scroll.scroll_to_bottom();
                                    c.notify();
                                },
                                cx,
                            )
                            .child(glyph(I::ChevronDown, 13.))
                            .child("最新消息"),
                    ),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_multilingual_text_and_unbroken_lines_round_trip_across_pages() {
        let source = format!(
            "{}🌙\n{}末尾",
            "x".repeat(PART_BYTES - 1),
            "树".repeat(13_000)
        );
        let (_, _, total) = part(&source, None, false);
        let joined = (0..total)
            .map(|i| part(&source, Some(i), false).0)
            .collect::<String>();
        assert_eq!(joined, source);
        assert!(part(&source, None, true).0.ends_with("末尾"));
        assert_eq!(part(&source, Some(usize::MAX), false).1, total - 1);
        assert_eq!(part("", None, true), ("", 0, 1));
    }
}
