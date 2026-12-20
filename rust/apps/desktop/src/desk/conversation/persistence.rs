use super::*;

impl Desk {
    pub(super) fn load_chat(&mut self, previous: bool, w: &mut Window, cx: &mut Context<Self>) {
        let Some(account) = self.conversation.account_id() else {
            return;
        };
        let state = &mut self.conversation;
        if state.loading || (state.writer.is_some() && !state.can_reload()) {
            return;
        }
        if state.workers != 0 {
            state.waiting = true;
            return;
        }
        state.waiting = false;
        let Some(root) = self.manager.state_directory() else {
            state.save_error = Some("无法确定聊天记录的保存位置，请检查本地工作台目录。".into());
            return;
        };
        let archive = Archive::new(root, account);
        state.archive = Some(archive.clone());
        state.save_error = None;
        state.loading = true;
        // During an explicit reload the existing workspace is hidden, but
        // retained until the replacement has passed all ownership checks.
        state.save_timer = None;
        state.pick = None;
        state.confirmation = None;
        let stamp = state.stamp.clone();
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { archive.load(previous) })
                .await;
            let _ = this.update_in(cx, |desk, w, c| {
                if !desk.chat_current(&stamp) {
                    return;
                }
                let state = &mut desk.conversation;
                state.loading = false;
                match result {
                    Ok((mut workspace, writer)) => {
                        workspace.set_page_active(state.visible);
                        state.workspace = Some(workspace);
                        state.previous = previous;
                        state.writer = writer;
                        state.turns.clear();
                        state.invalid_draft = false;
                        state.dirty = false;
                        state.discard_armed = false;
                        desk.reset_chat_inputs(w, c);
                        desk.sync_chat_inputs(w, c);
                        if !previous && desk.conversation.visible {
                            desk.refresh_chat_models(false, w, c);
                        }
                    }
                    Err(error) => state.save_error = Some(error),
                }
                c.notify();
            });
        })
        .detach();
    }

    pub(super) fn schedule_chat_save(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let state = &mut self.conversation;
        if state.writer.is_none() {
            return;
        }
        state.dirty = true;
        state.discard_armed = false;
        let stamp = state.stamp.clone();
        state.save_timer = Some(cx.spawn_in(w, async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(420))
                .await;
            let _ = this.update_in(cx, |desk, w, c| {
                if desk.chat_current(&stamp) {
                    desk.flush_chat(false, w, c);
                    c.notify();
                }
            });
        }));
    }

    pub(super) fn save_chat(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.conversation.writer.is_some() {
            self.conversation.dirty = true;
            self.conversation.discard_armed = false;
            self.flush_chat(false, w, cx);
        }
    }

    pub(super) fn flush_chat(&mut self, retry: bool, w: &mut Window, cx: &mut Context<Self>) {
        let state = &mut self.conversation;
        state.save_timer = None;
        if state.loading || !state.dirty || (state.save_error.is_some() && !retry) {
            return;
        }
        let (Some(workspace), Some(writer)) = (&state.workspace, state.writer.clone()) else {
            return;
        };
        state.save_error = None;
        state.dirty = false;
        if !writer.queue(workspace, retry) {
            // A worker coalesces its pending jobs; its completion also reports
            // a failed save that is still in transit to the main thread.
            return;
        }
        state.workers += 1;
        let stamp = state.stamp.clone();
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { writer.run() })
                .await;
            let _ = this.update_in(cx, |desk, w, c| {
                desk.conversation.workers -= 1;
                if desk.conversation.workers == 0
                    && desk.notice == Some("正在保存聊天记录，请稍后再关闭。")
                {
                    desk.notice = None;
                }
                if let Err(error) = result {
                    if desk.chat_current(&stamp) {
                        let state = &mut desk.conversation;
                        state.dirty = true;
                        state.save_error = Some(error);
                        state.discard_armed = false;
                    } else {
                        desk.notice = Some("上个账号的聊天更改未能保存，原有记录已保留。");
                    }
                }
                if desk.conversation.waiting && desk.conversation.workers == 0 {
                    desk.load_chat(false, w, c);
                }
                c.notify();
            });
        })
        .detach();
    }
}
