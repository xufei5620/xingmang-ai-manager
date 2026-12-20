use super::*;
use std::path::Path;

pub(super) enum Job {
    List(Query),
    Groups,
    Show(Key),
    Limits,
    Create(NewKey),
    Edit(Box<(Key, Changes)>),
    SetLimit(Arc<ToolLimit>, Limit),
    Enable(Key),
    Review(Key),
    Revoke(Box<RevokeReview>),
    Retry(Box<Replacement>, bool),
}

pub(super) enum Ready {
    List(KeyPage, Result<Vec<Replacement>, Problem>),
    Review(Box<RevokeReview>),
    Revoked(Box<RevokeResult>),
    Groups(Vec<String>),
    Show(Revealed),
    Limits(Vec<ToolLimit>),
    Saved(&'static str),
}

impl Job {
    fn writes(&self) -> bool {
        matches!(
            self,
            Self::Create(_)
                | Self::Edit(_)
                | Self::SetLimit(..)
                | Self::Enable(_)
                | Self::Revoke(_)
                | Self::Retry(..)
        )
    }

    fn perform(
        self,
        manager: &KeyManager,
        root: Option<&Path>,
        generation: u64,
    ) -> Result<Ready, Problem> {
        let message = match self {
            Self::List(query) => {
                let read = |q: &Query| match root {
                    Some(path) => manager.list_for_tools(q, path, generation),
                    None => manager.list(q),
                };
                let mut page = read(&query)?;
                // A key may have been renamed or removed since the last page.
                let last = page.total.div_ceil(page.page_size).max(1);
                if page.page > last {
                    page = read(&query.page(last))?;
                }
                let replacements = manager.replacements(root, generation);
                if matches!(replacements, Err(Problem::Service(Failure::SessionLost))) {
                    return Err(Problem::Service(Failure::SessionLost));
                }
                return Ok(Ready::List(page, replacements));
            }
            Self::Review(key) => {
                return manager
                    .review_revoke(root, generation, &key)
                    .map(|r| Ready::Review(Box::new(r)));
            }
            Self::Revoke(review) => {
                return manager
                    .revoke(*review)
                    .map(|result| Ready::Revoked(Box::new(result)));
            }
            Self::Retry(item, approve) => {
                return manager
                    .retry_replacement(&item, approve)
                    .map(|result| Ready::Revoked(Box::new(result)));
            }
            Self::Groups => return manager.refresh_groups().map(Ready::Groups),
            Self::Limits => return manager.tool_limits(root, generation).map(Ready::Limits),
            Self::Show(key) => return manager.reveal(&key).map(Ready::Show),
            Self::Create(input) => {
                manager.create(&input)?;
                "密钥已创建。可在「安装与配置」中选择已有密钥和型号。"
            }
            Self::Edit(edit) => {
                manager.edit(&edit.0, &edit.1)?;
                "密钥已保存。"
            }
            Self::SetLimit(tool, limit) => {
                manager.set_tool_limit(root, generation, &tool, limit)?;
                "工具额度已更新。"
            }
            Self::Enable(key) => match manager.enable(&key)? {
                EnableResult::Enabled => "密钥已启用。",
                EnableResult::AlreadyEnabled => "密钥已经启用，无需重复操作。",
            },
        };
        Ok(Ready::Saved(message))
    }
}

impl State {
    fn revoked(&mut self, result: RevokeResult) -> &'static str {
        match result {
            RevokeResult::Removed => "密钥已撤销。",
            RevokeResult::Replaced(tool) => {
                self.replacements.retain(|entry| entry.tool() != tool);
                "密钥已撤销，工具已换用新密钥。"
            }
            RevokeResult::Pending(item) => {
                let text = item.message();
                self.replacements
                    .retain(|entry| entry.tool() != item.tool());
                self.replacements.push(item);
                text
            }
        }
    }
}

impl Desk {
    pub(super) fn run_keys(&mut self, job: Job, w: &mut Window, cx: &mut Context<Self>) {
        let root = self.manager.state_directory();
        let a = &mut self.account;
        let state = &mut a.keys;
        let Some(manager) = state.manager.clone() else {
            return;
        };
        state.hide();
        if let Job::List(query) = &job {
            state.page = None;
            state.query = query.clone();
        }
        // Keep the installation generation intact. A list navigation must not
        // invalidate a tool's association. The ticket belongs to this read only.
        let ticket = Arc::new(());
        state.pending = Some(ticket.clone());
        let generation = a.generation;
        a.busy = job.writes();
        cx.notify();
        if !a.online && root.is_none() {
            self.finish_keys(
                ticket,
                generation,
                job.perform(&manager, None, generation),
                w,
                cx,
            );
            return;
        }
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { job.perform(&manager, root.as_deref(), generation) })
                .await;
            let _ = this.update_in(cx, |desk, w, c| {
                desk.finish_keys(ticket, generation, result, w, c)
            });
        })
        .detach();
    }

    fn refresh_keys_after_write(
        &mut self,
        message: &'static str,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let state = &mut self.account.keys;
        let mut query = state.query.clone();
        if matches!(&state.mode, Mode::Editor(f) if f.key.is_none() && f.tool.is_none()) {
            query = query.search("");
            if let Some(search) = &state.search {
                search.update(cx, |f, c| f.set_value("", w, c));
            }
        }
        state.mode = Mode::List;
        self.account.notice = Some(message);
        self.run_keys(Job::List(query), w, cx);
    }

    fn finish_keys(
        &mut self,
        ticket: Arc<()>,
        generation: u64,
        result: Result<Ready, Problem>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let a = &mut self.account;
        if self.nav.page() != Page::Account
            || a.page != Screen::Keys
            || a.generation != generation
            || !a
                .keys
                .pending
                .as_ref()
                .is_some_and(|active| Arc::ptr_eq(active, &ticket))
        {
            return;
        }
        a.keys.pending = None;
        a.busy = false;
        if a.profile().is_none() || matches!(result, Err(Problem::Service(Failure::SessionLost))) {
            self.keys_expired(w, cx);
            return;
        }
        if a.profile().map(|p| p.account) != a.keys.owner {
            a.keys.exit();
            a.page = Screen::Profile;
            a.notice = Some(Failure::Stale.message());
            cx.notify();
            return;
        }
        let state = &mut a.keys;
        match result {
            Ok(Ready::Review(review)) => {
                state.mode = Mode::Revoke(Some(review));
            }
            Ok(Ready::List(page, replacements)) => {
                match replacements {
                    Ok(rows) => {
                        state.replacement_error = None;
                        state.replacements = rows;
                    }
                    Err(e) => state.replacement_error = Some(e),
                }
                state.query.page = page.page;
                state.page = Some(page);
            }
            Ok(Ready::Groups(groups)) => {
                if let Mode::Editor(form) = &mut state.mode {
                    form.apply_groups(groups);
                }
            }
            Ok(Ready::Show(value)) => {
                if let Some(text) = value.expose()
                    && state.row(value.id()).is_some()
                {
                    // Never put a secret on the ordinary clipboard. Like the
                    // temporary-password field, this control permits manual copy.
                    let input = cx.new(|c| {
                        let mut field = InputState::new(w, c);
                        field.set_value(text.to_owned(), w, c);
                        field.validate(|_, _| false)
                    });
                    state.shown = Some(Shown { value, input });
                }
            }
            Ok(Ready::Limits(rows)) => {
                state.mode = Mode::Tools(rows.into_iter().map(Arc::new).collect());
            }
            Ok(Ready::Saved(message)) => self.refresh_keys_after_write(message, w, cx),
            Ok(Ready::Revoked(result)) => {
                let message = state.revoked(*result);
                self.refresh_keys_after_write(message, w, cx);
            }
            Err(error) => {
                if matches!(state.mode, Mode::Revoke(None) | Mode::Expired(_))
                    || matches!(error, Problem::Unconfirmed | Problem::ExpiryUnconfirmed)
                {
                    // Suppress a second submission until the user re-reads the list.
                    state.mode = Mode::List;
                    state.page = None;
                }
                a.notice = Some(error.message());
                self.scrolls[Page::Account as usize].scroll_to_item(0);
            }
        }
        cx.notify();
    }
}
