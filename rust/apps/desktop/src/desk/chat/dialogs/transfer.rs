use super::*;

fn eligible(kind: Transfer, ws: &Workspace) -> bool {
    match kind {
        Transfer::Import => ws.busy_count() == 0,
        Transfer::Export(id) => {
            let active = ws.active();
            active.id == id && !active.is_busy() && !active.messages.is_empty()
        }
    }
}

impl Desk {
    pub(in crate::desk::chat) fn can_transfer(&self, kind: Transfer) -> bool {
        let state = &self.conversation;
        !state.offline()
            && !state.read_only()
            && !state.transferring()
            && state.workspace().is_some_and(|ws| eligible(kind, ws))
    }

    fn confirm_transfer(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(Sheet::Transfer(kind)) = self.chat.sheet else {
            return;
        };
        if !self.can_transfer(kind) {
            self.close_sheet(w, cx);
            return;
        }
        self.chat.drawer = false;
        self.close_sheet(w, cx);
        let action = match kind {
            Transfer::Import => Action::Import,
            Transfer::Export(id) => Action::Export(id),
        };
        self.chat_action(action, w, cx);
    }

    pub(super) fn confirm_import_sheet(
        &self,
        report: xingmang_records::conversations::ImportReport,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let changed = report.added + report.updated + report.phrases_added > 0;
        let title = if changed {
            "确认导入旧版记录？"
        } else {
            "没有可导入的新内容"
        };
        let conversations = format!(
            "对话将新增 {} 段，更新 {} 段，跳过 {} 段。",
            report.added, report.updated, report.skipped
        );
        let phrases = format!(
            "常用语将新增 {} 条，已有 {} 条，跳过 {} 条。",
            report.phrases_added, report.phrases_existing, report.phrases_skipped
        );
        let actions = row()
            .justify_end()
            .gap(px(8.))
            .child(Self::cancel_button(p, cx));
        let body = stack()
            .gap(px(11.))
            .w_full()
            .child(heading(title))
            .child(p.note(conversations))
            .child(p.note(phrases));
        if !changed {
            return body.child(actions);
        }
        let confirm = p.primary().action(
            "chat-confirm-import",
            "确认导入",
            move |s, w, c| {
                if s.conversation.import_preview() != Some(report) {
                    return;
                }
                s.chat_action(Action::ConfirmImport, w, c);
                if s.conversation.transfer_notice().is_some() {
                    s.chat.search.update(c, |f, c| f.set_value("", w, c));
                    s.chat.list.scroll_to_item(0);
                }
                s.focus_composer(w, c);
            },
            cx,
        );
        let summary =
            "相同的对话会接上新消息，内容不同的版本会分别保留。确认后会合并到当前账号的本机记录。";
        body.child(
            p.note(summary)
                .text_color(rgb(p.warn))
                .p(px(10.))
                .bg(rgb(p.soft))
                .rounded(px(8.)),
        )
        .child(actions.child(confirm.child("确认导入")))
    }

    pub(super) fn transfer_sheet(&self, kind: Transfer, p: Palette, cx: &Context<Self>) -> Div {
        let (title, note, privacy, proceed) = match kind {
            Transfer::Import => (
                "导入旧版聊天记录",
                "选择旧版 JSON 文件（最多 64 MiB），预览后再决定是否合并。可导入消息、思考过程、提示词、对话参数、草稿、文本附件和常用语，不含图片、视频和软件设置。",
                "旧版文件不区分账号。请只选择自己信任的记录，确认导入后会保存在当前账号下。",
                "选择文件",
            ),
            Transfer::Export(_) => (
                "导出当前对话文本",
                "另存为 TXT 文件，包含标题、正文、时间、消息状态和附件名。草稿、系统提示词、思考过程和附件全文不会写入。",
                "正文和附件名仍可能包含私人信息。请选择安全的位置，分享前请先检查内容。",
                "选择保存位置",
            ),
        };
        stack()
            .w_full()
            .gap(px(11.))
            .child(heading(title))
            .when(matches!(kind, Transfer::Export(_)), |v| {
                v.when_some(self.conversation.workspace(), |v, ws| {
                    v.child(
                        div()
                            .truncate()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(sidebar::title(&ws.active().title)),
                    )
                })
            })
            .child(p.note(note))
            .child(
                p.note(privacy)
                    .text_color(rgb(p.warn))
                    .p(px(10.))
                    .bg(rgb(p.soft))
                    .rounded(px(8.)),
            )
            .child(
                row()
                    .justify_end()
                    .gap(px(8.))
                    .child(Self::cancel_button(p, cx))
                    .when(self.can_transfer(kind), |r| {
                        r.child(
                            p.primary()
                                .action(
                                    "chat-transfer-confirm",
                                    proceed,
                                    Self::confirm_transfer,
                                    cx,
                                )
                                .child(proceed),
                        )
                    }),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn import_waits_for_every_thread_and_export_requires_the_selected_transcript() {
        let mut ws = Workspace::new("local:example", 0).unwrap();
        ws.set_draft("内容", 1).unwrap();
        let id = ws.active().id;
        assert!(!eligible(Transfer::Export(id), &ws));
        let request = ws.begin_reply(2).unwrap();
        assert!(!eligible(Transfer::Export(id), &ws));
        ws.new_chat(3).unwrap();
        assert!(!eligible(Transfer::Import, &ws));
        ws.finish_reply(&request, "已结束", 4).unwrap();
        assert!(eligible(Transfer::Import, &ws));
        assert!(!eligible(Transfer::Export(id), &ws));
        ws.select(id).unwrap();
        assert!(eligible(Transfer::Export(id), &ws));
    }
}
