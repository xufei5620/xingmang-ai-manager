use super::*;

mod options;
mod transfer;
pub(super) use options::Options;

fn valid_title(name: &str) -> bool {
    !name.trim().is_empty()
        && !name.chars().any(char::is_control)
        && name.trim().encode_utf16().count() <= 40
}

fn delete_copy(target: DeleteTarget, ws: Option<&Workspace>) -> (&'static str, String) {
    match target {
        DeleteTarget::All => (
            "清空全部对话？",
            "所有对话和草稿都会删除，无法撤销。".into(),
        ),
        DeleteTarget::Clear(_) => (
            "清空消息？",
            "将删除当前对话中的全部消息并重置标题，无法撤销。".into(),
        ),
        DeleteTarget::Conversation(id) => {
            let name = ws
                .and_then(|ws| ws.find(id))
                .map(|chat| sidebar::title(&chat.title))
                .unwrap_or_default();
            (
                "删除这段对话？",
                format!("将删除「{name}」和其中的草稿，无法撤销。"),
            )
        }
        DeleteTarget::Message { .. } => (
            "删除消息？",
            "将删除这条消息及之后的所有消息，无法撤销。".into(),
        ),
    }
}

impl Desk {
    pub(super) fn ask_delete(
        &mut self,
        target: DeleteTarget,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.update_chat_draft(w, cx) || self.conversation.read_only() {
            return;
        }
        self.chat.sheet = None;
        self.chat_action(Action::Delete(target), w, cx);
        w.focus(&self.focus, cx);
        cx.notify();
    }

    fn start_rename(&mut self, id: u64, w: &mut Window, cx: &mut Context<Self>) {
        let Some(chat) = self.conversation.workspace().and_then(|ws| ws.find(id)) else {
            return;
        };
        let name = sidebar::title(&chat.title);
        let field = cx.new(|c| {
            InputState::new(w, c)
                .default_value(name)
                .placeholder("输入新标题")
                .validate(|value, _| {
                    value.encode_utf16().count() <= 40 && !value.chars().any(char::is_control)
                })
        });
        self.chat.sheet = Some(Sheet::Rename(id, field.clone()));
        w.focus(&field.read(cx).focus_handle(cx), cx);
        field.update(cx, |f, c| f.select_all(w, c));
        cx.notify();
    }

    pub(super) fn rename_chat(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(Sheet::Rename(id, field)) = &self.chat.sheet else {
            return;
        };
        let name = field.read(cx).value();
        if !valid_title(&name) || field.read(cx).is_composing() {
            return;
        }
        self.chat_action(Action::Rename(*id, name.trim().to_owned()), w, cx);
        self.close_sheet(w, cx);
    }

    fn manage_sheet(&self, id: u64, p: Palette, cx: &Context<Self>) -> Div {
        let Some(chat) = self.conversation.workspace().and_then(|ws| ws.find(id)) else {
            return p.note("未找到这段对话，请关闭后重新选择。");
        };
        let pinned = chat.pinned;
        let pin = if pinned { "取消置顶" } else { "置顶" };
        stack()
            .gap(px(11.))
            .w_full()
            .child(heading(sidebar::title(&chat.title)))
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(
                        p.action(
                            "chat-rename",
                            "重命名",
                            move |s, w, c| s.start_rename(id, w, c),
                            cx,
                        )
                        .bg(rgb(p.rail))
                        .child(glyph(I::Pen, 14.))
                        .child("重命名"),
                    )
                    .child(
                        p.action(
                            "chat-pin",
                            pin,
                            move |s, w, c| {
                                s.chat_action(Action::Pin(id, !pinned), w, c);
                                s.close_sheet(w, c);
                            },
                            cx,
                        )
                        .bg(rgb(p.rail))
                        .child(glyph(I::Notebook, 14.))
                        .child(pin),
                    )
                    .when(self.can_transfer(Transfer::Export(id)), |r| {
                        r.child(
                            p.action(
                                "chat-export",
                                "导出对话文本",
                                move |s, w, c| {
                                    s.show_sheet(Sheet::Transfer(Transfer::Export(id)), w, c);
                                },
                                cx,
                            )
                            .bg(rgb(p.rail))
                            .child(glyph(I::Download, 14.))
                            .child("导出文本…"),
                        )
                    }),
            )
            .when(chat.is_busy(), |v| {
                v.child(p.note("回复结束或停止后可删除。"))
            })
            .when(!chat.is_busy(), |v| {
                v.child(
                    row()
                        .flex_wrap()
                        .gap(px(8.))
                        .when(!chat.messages.is_empty(), |r| {
                            r.child(
                                p.action(
                                    "chat-clear",
                                    "清空消息",
                                    move |s, w, c| s.ask_delete(DeleteTarget::Clear(id), w, c),
                                    cx,
                                )
                                .text_color(rgb(p.bad))
                                .child("清空消息…"),
                            )
                        })
                        .child(
                            p.action(
                                "chat-delete",
                                "删除对话",
                                move |s, w, c| s.ask_delete(DeleteTarget::Conversation(id), w, c),
                                cx,
                            )
                            .text_color(rgb(p.bad))
                            .child(glyph(I::Trash, 14.))
                            .child("删除对话…"),
                        ),
                )
            })
    }

    fn cancel_button(p: Palette, cx: &Context<Self>) -> Stateful<Div> {
        p.action("chat-cancel", "取消", Self::close_sheet, cx)
            .bg(rgb(p.rail))
            .child("取消")
    }

    fn retry_chat(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if let Some(Sheet::Retry(id, last)) = self.chat.sheet
            && self.conversation.can_retry_reply()
            && self.conversation.workspace().is_some_and(|ws| {
                let chat = ws.active();
                id == chat.id && chat.messages.last().is_some_and(|m| m.id == last)
            })
        {
            self.chat_action(Action::Retry, w, cx);
            self.chat.scroll.scroll_to_bottom();
        }
        self.close_sheet(w, cx);
    }

    fn phrase_sheet(&self, p: Palette, cx: &Context<Self>) -> Div {
        let Some(ws) = self.conversation.workspace() else {
            return p.note("请重新打开对话。");
        };
        let draft = ws.active().draft.trim();
        let length = draft.encode_utf16().count();
        let hint = if length > MAX_PHRASE_LENGTH {
            "草稿超过 2000 字，缩短后可保存为常用语。"
        } else {
            "点击常用语可将文字追加到草稿中。"
        };
        stack()
            .gap(px(11.))
            .w_full()
            .child(heading("常用语"))
            .child(p.note(hint))
            .when((1..=MAX_PHRASE_LENGTH).contains(&length), |v| {
                v.child(
                    row().child(
                        p.primary()
                            .action(
                                "chat-phrase-save",
                                "保存当前草稿为常用语",
                                |s, w, c| {
                                    let Some(ws) = s.conversation.workspace() else {
                                        return;
                                    };
                                    let text = ws.active().draft.trim().to_owned();
                                    if text.encode_utf16().count() <= MAX_PHRASE_LENGTH {
                                        s.chat_action(Action::SavePhrase(text), w, c);
                                    }
                                },
                                cx,
                            )
                            .child(glyph(I::Plus, 14.))
                            .child("保存当前草稿"),
                    ),
                )
            })
            .when(ws.phrases().is_empty(), |v| {
                v.child(p.note("还没有常用语。先在输入框中写下想保留的文字。"))
            })
            .children(ws.phrases().iter().enumerate().map(|(i, phrase)| {
                let room = if draft.is_empty() {
                    0
                } else {
                    ws.active().draft.trim_end().encode_utf16().count() + 1
                };
                let fits = room + phrase.encode_utf16().count() <= MAX_PROMPT;
                let text = sidebar::title(phrase);
                let item = row().gap(px(5.)).w_full().flex_shrink_0().min_w_0();
                let item = if fits {
                    item.child(
                        p.action(
                            ("chat-phrase-use", i),
                            "使用常用语",
                            move |s, w, c| {
                                s.chat_action(Action::UsePhrase(i), w, c);
                                s.close_sheet(w, c);
                            },
                            cx,
                        )
                        .justify_start()
                        .min_w_0()
                        .flex_1()
                        .bg(rgb(p.rail))
                        .child(div().min_w_0().truncate().child(text)),
                    )
                } else {
                    item.child(
                        p.note(format!("草稿空间不足  ·  {text}"))
                            .min_w_0()
                            .flex_1()
                            .truncate(),
                    )
                };
                item.child(p.icon(
                    ("chat-phrase-remove", i),
                    I::Trash,
                    "删除常用语",
                    move |s, w, c| {
                        s.show_sheet(Sheet::RemovePhrase(i), w, c);
                    },
                    cx,
                ))
            }))
    }

    pub(super) fn sheet_view(&self, p: Palette, l: Layout, cx: &Context<Self>) -> Stateful<Div> {
        let body = if let Some(report) = self.conversation.import_preview() {
            self.confirm_import_sheet(report, p, cx)
        } else if let Some(target) = self.conversation.delete_target() {
            let (question, note) = delete_copy(target, self.conversation.workspace());
            stack()
                .gap(px(14.))
                .child(heading(question))
                .child(p.note(note))
                .child(
                    row()
                        .justify_end()
                        .gap(px(9.))
                        .child(Self::cancel_button(p, cx))
                        .child(
                            p.danger()
                                .action(
                                    "chat-confirm-delete",
                                    "确认删除",
                                    move |s, w, c| {
                                        if s.conversation.delete_target() == Some(target) {
                                            s.chat_action(Action::ConfirmDelete, w, c);
                                            s.chat.drawer = false;
                                            s.focus_composer(w, c);
                                        }
                                    },
                                    cx,
                                )
                                .child("确认删除"),
                        ),
                )
        } else {
            match &self.chat.sheet {
                Some(Sheet::Transfer(kind)) => self.transfer_sheet(*kind, p, cx),
                Some(Sheet::Manage(id)) => self.manage_sheet(*id, p, cx),
                Some(Sheet::Rename(_, field)) => stack()
                    .gap(px(12.))
                    .child(heading("重命名对话"))
                    .child(p.input(field, "对话标题"))
                    .child(p.note("请输入 1 到 40 个字符，按 Enter 保存。"))
                    .child(
                        row()
                            .justify_end()
                            .gap(px(9.))
                            .child(Self::cancel_button(p, cx))
                            .child(
                                p.primary().action(
                                    "chat-rename-save",
                                    "保存标题",
                                    Self::rename_chat,
                                    cx,
                                )
                                .child("保存"),
                            ),
                    ),
                Some(Sheet::Retry(..)) => {
                    let copy = if self.conversation.offline() {
                        "将重新播放本地示例，并替换上一次回复。"
                    } else {
                        "上次请求可能仍在服务端处理。重试会发起新的付费请求，并替换上一次回复。"
                    };
                    stack()
                        .gap(px(12.))
                        .child(heading("重试上次回复？"))
                        .child(p.note(copy))
                        .child(
                            row()
                                .justify_end()
                                .gap(px(9.))
                                .child(Self::cancel_button(p, cx))
                                .child(
                                    p.primary().action(
                                        "chat-confirm-retry",
                                        "确认重试",
                                        Self::retry_chat,
                                        cx,
                                    )
                                    .child("确认重试"),
                                ),
                        )
                }
                Some(Sheet::Reload) => stack().gap(px(12.))
                    .child(heading("重新读取当前记录？"))
                    .child(p.note("读取成功后，尚未保存的本机修改将被放弃，无法撤销。如果读取失败，仍会保留当前内容。"))
                    .child(row().justify_end().gap(px(9.)).child(Self::cancel_button(p,cx))
                        .child(p.danger().action("chat-confirm-reload","重新读取",|s,w,c| {
                            if matches!(s.chat.sheet,Some(Sheet::Reload)) && s.conversation.can_reload() {
                                s.chat_action(Action::Reload,w,c);
                            }
                            s.close_sheet(w,c);
                        },cx).child("重新读取"))),
                Some(Sheet::Phrases) => self.phrase_sheet(p, cx),
                Some(Sheet::RemovePhrase(i)) => {
                    let index = *i;
                    stack()
                        .gap(px(12.))
                        .child(heading("删除这条常用语？"))
                        .child(p.note("已输入的草稿会保留。"))
                        .child(
                            row()
                                .justify_end()
                                .gap(px(9.))
                                .child(Self::cancel_button(p, cx))
                                .child(
                                    p.danger().action(
                                        "chat-confirm-phrase-delete",
                                        "确认删除常用语",
                                        move |s, w, c| {
                                            s.chat_action(Action::RemovePhrase(index), w, c);
                                            s.show_sheet(Sheet::Phrases, w, c);
                                        },
                                        cx,
                                    )
                                    .child("确认删除"),
                                ),
                        )
                }
                Some(Sheet::Models) => self.models_sheet(p, cx),
                Some(Sheet::Options(form)) => form.view(p, cx),
                None => div(),
            }
        };
        // A separate focus tree keeps Enter/Tab out of controls behind the sheet.
        stack()
            .id("chat-sheet")
            .size_full()
            .min_h_0()
            .items_center()
            .overflow_y_scroll()
            .py(px(if l.short { 12. } else { 36. }))
            .child(
                stack()
                    .w(px((l.width - 28.).min(500.)))
                    .flex_shrink_0()
                    .gap(px(6.))
                    .pb(px(18.))
                    .px(px(18.))
                    .pt(px(8.))
                    .rounded(px(14.))
                    .bg(rgb(p.panel))
                    .border_1()
                    .border_color(rgb(p.line))
                    .child(row().justify_end().child(p.icon(
                        "chat-sheet-close",
                        I::X,
                        "关闭",
                        Self::close_sheet,
                        cx,
                    )))
                    .child(body)
                    .when_some(self.conversation.error(), |v, e| {
                        v.child(p.note(e.to_owned()).text_color(rgb(p.bad)))
                    }),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn titles_cannot_be_empty_or_silently_truncate_surrogate_pairs() {
        assert!(!valid_title("  "));
        assert!(!valid_title("下一\n行"));
        assert!(valid_title(&"🌙".repeat(20)));
        assert!(!valid_title(&"🌙".repeat(21)));
    }
    #[test]
    fn irreversible_action_names_the_actual_deletion_scope() {
        let mut ws = Workspace::new("local:preview", 0).unwrap();
        ws.set_draft("要删除的对话", 1).unwrap();
        ws.new_chat(2).unwrap();
        assert!(
            delete_copy(DeleteTarget::Conversation(1), Some(&ws))
                .1
                .contains("要删除的对话")
        );
        assert!(
            delete_copy(
                DeleteTarget::Message {
                    conversation_id: 1,
                    message_id: 3
                },
                Some(&ws)
            )
            .1
            .contains("之后")
        );
        assert!(delete_copy(DeleteTarget::All, Some(&ws)).1.contains("草稿"));
    }
}
