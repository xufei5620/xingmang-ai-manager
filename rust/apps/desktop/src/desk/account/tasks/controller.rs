use super::*;

impl Desk {
    pub(in crate::desk::account) fn tasks_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        if a.realm != Realm::Xingmang || a.page != Screen::Billing || !a.billing.can_open_panel() {
            return Ok(());
        }
        let Some(owner) = a.profile().map(|p| p.account) else {
            self.tasks_session_lost(w, cx);
            return Ok(());
        };
        let state = &mut a.tasks;
        if state.data.as_ref().is_some_and(|d| d.owner != owner) {
            *state = State::default();
        }
        if action == Action::Open {
            if state.active {
                return Ok(());
            }
            a.prices.exit();
            state.active = true;
        } else if !state.active {
            return Ok(());
        }
        if action == Action::Close {
            state.dismiss();
            return Ok(());
        }
        if state.pending.is_some() {
            return Ok(());
        }

        if state.detail.is_some() {
            // Never carry the URL in a queued UI action. Resolve it again in
            // the currently selected row, with the same login and record id.
            if let Some(value) = state.copy_value(owner, action) {
                cx.write_to_clipboard(ClipboardItem::new_string(value.to_owned()));
                a.notice = Some(if matches!(action, Action::CopyResult(_)) {
                    "已复制结果链接。"
                } else {
                    "已复制任务编号。"
                });
            }
            return Ok(());
        }

        let mut query = state.query(owner);
        match action {
            Action::Open => {}
            Action::Retry => {
                let Some((failed, _)) = &state.failed else {
                    return Ok(());
                };
                query = failed.clone();
            }
            Action::Apply => {
                let Some(form) = &state.editor else {
                    return Ok(());
                };
                query.filters = form.read(cx);
                query.page = 1;
            }
            Action::Reset if state.loaded(owner).is_some() => {
                query.filters = Filters::default();
                query.page = 1;
            }
            Action::Status(index) => {
                if let Some(form) = &mut state.editor {
                    form.choose_status(index);
                }
                return Ok(());
            }
            _ if state.nested() || state.failed.is_some() => return Ok(()),
            Action::QuickStatus(index) => {
                let Some(&(status, _)) = editor::STATUSES.get(index) else {
                    return Ok(());
                };
                if state.loaded(owner).is_none() || status == query.filters.status {
                    return Ok(());
                }
                query.filters.status = status.to_owned();
                query.page = 1;
            }
            Action::Refresh => {}
            Action::Filters if state.loaded(owner).is_some() => {
                state.editor = Some(editor::Editor::new(query.filters, w, cx));
                return Ok(());
            }
            Action::Detail(id) => {
                if state
                    .loaded(owner)
                    .is_some_and(|d| d.tasks.iter().any(|t| t.id == id))
                {
                    state.detail = Some(id);
                }
                return Ok(());
            }
            Action::Page(_) | Action::Size(_) => {
                let Some(next) = state.page_action(owner, action) else {
                    return Ok(());
                };
                query = next;
            }
            _ => return Ok(()),
        }
        let result = a
            .session
            .as_ref()
            .ok_or(Failure::SessionLost)
            .and_then(Session::generation_tasks);
        let (handle, reader) = match result {
            Ok(read) => read,
            Err(Failure::SessionLost) => {
                self.tasks_session_lost(w, cx);
                return Ok(());
            }
            Err(error) => {
                a.notice = state.accept(query, owner, Err(error));
                return Ok(());
            }
        };
        let ticket = Arc::new(());
        let generation = a.generation;
        state.failed = None;
        state.pending = Some(Pending {
            ticket: ticket.clone(),
            _handle: handle,
            query: query.clone(),
        });
        let read = move || reader.list(query.filters, query.page, query.size);
        if a.online {
            cx.spawn_in(w, async move |this, cx| {
                let result = cx.background_executor().spawn(async move { read() }).await;
                let _ = this.update_in(cx, |s, w, c| {
                    s.finish_tasks(generation, ticket, result, w, c);
                });
            })
            .detach();
        } else {
            self.finish_tasks(generation, ticket, read(), w, cx);
        }
        Ok(())
    }

    pub(super) fn finish_tasks(
        &mut self,
        generation: u64,
        ticket: Arc<()>,
        result: Result<TaskPage, Failure>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let a = &mut self.account;
        if self.nav.page() != Page::Account
            || a.page != Screen::Billing
            || a.realm != Realm::Xingmang
            || !a.tasks.active
            || a.generation != generation
            || !a
                .tasks
                .pending
                .as_ref()
                .is_some_and(|pending| Arc::ptr_eq(&pending.ticket, &ticket))
        {
            return;
        }
        let Some(pending) = a.tasks.pending.take() else {
            return;
        };
        let owner = a.profile().map(|p| p.account);
        if let Some(owner) = owner
            && !matches!(&result, Err(Failure::SessionLost))
        {
            a.notice = a.tasks.accept(pending.query, owner, result);
        } else {
            self.tasks_session_lost(w, cx);
        }
        self.scrolls[Page::Account as usize].scroll_to_item(0);
        cx.notify();
    }

    fn tasks_session_lost(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let a = &mut self.account;
        a.session = None;
        a.flow.sign_out();
        a.reset_form(Screen::Login, w, cx);
        a.notice = Some(Failure::SessionLost.message());
        self.sync_after_account_switch(w, cx);
    }
}
