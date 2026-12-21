use super::*;

impl Desk {
    pub(in crate::desk::account) fn invite_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        if a.closing || a.busy || self.nav.page() != Page::Account {
            return Ok(());
        }
        if action == Action::Open {
            if a.page == Screen::Profile {
                a.page = Screen::Invite;
                self.read_invites(w, cx);
            }
            return Ok(());
        }
        if a.page != Screen::Invite || a.invite.composing(cx) {
            return Ok(());
        }
        if action == Action::Back {
            if !a.invite.dismiss() {
                a.invite.exit();
                a.page = Screen::Profile;
            }
            return Ok(());
        }
        let Some(owner) = a.profile().map(|p| p.account) else {
            self.invite_session_lost(w, cx);
            return Ok(());
        };
        let state = &mut a.invite;
        if state.pending.is_some() {
            return Ok(());
        }
        let current = state.stamp(a.generation);
        match action {
            Action::Refresh if !state.nested() => self.read_invites(w, cx),
            Action::Cancel(id) if id == current => {
                state.dismiss();
            }
            Action::CopyCode(_) | Action::CopyLink(_) => {
                if let Some(text) = state
                    .copy_value(owner, a.generation, action)
                    .map(str::to_owned)
                {
                    #[cfg(not(any(feature = "ui-tests", test)))]
                    cx.write_to_clipboard(ClipboardItem::new_string(text));
                    #[cfg(any(feature = "ui-tests", test))]
                    {
                        state.copied = Some(text);
                    }
                    state.message = Some((
                        true,
                        if matches!(action, Action::CopyCode(_)) {
                            "邀请码已复制。"
                        } else {
                            "邀请链接已复制。"
                        }
                        .into(),
                    ));
                }
            }
            Action::Transfer(id)
                if id == current && !state.nested() && state.practice(a.online) =>
            {
                state.begin(owner, w, cx);
            }
            Action::FillMax(id) if id == current && !a.online && state.practice(a.online) => {
                if let (Some(input), Some(page)) = (state.input(), state.page(owner))
                    && !page.whole_only()
                    && page.can_transfer()
                {
                    let max = page.available.clone();
                    input.update(cx, |f, c| f.set_value(max, w, c));
                    state.advance();
                }
            }
            Action::Confirm(id) if id == current && state.nested() && state.practice(a.online) => {
                let Some(page) = state.page(owner) else {
                    return Ok(());
                };
                let amount = state.amount(page, cx);
                match state.submit(owner, a.online, &amount) {
                    Ok(true) => {
                        // Only the memory-backed wallet reaches this branch. Refresh the
                        // profile and its derived overview, even if the rebate reread failed.
                        let session = a.session.as_mut().ok_or(Failure::SessionLost)?;
                        if let Err(problem) = session.refresh_profile() {
                            if session.expired() || problem == Failure::SessionLost {
                                self.invite_session_lost(w, cx);
                                return Ok(());
                            }
                            a.invite.message = Some((
                                false,
                                "模拟转入成功，账号余额暂未更新，请回到个人中心刷新。".into(),
                            ));
                        }
                        a.profile_stamp = Arc::new(());
                        a.reset_usage();
                        self.wallet_changed(w, cx);
                    }
                    Ok(false) => {}
                    Err(Problem::Service(Failure::SessionLost)) => self.invite_session_lost(w, cx),
                    Err(problem) => state.fail(problem),
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn read_invites(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let a = &mut self.account;
        a.invite.exit();
        let Some(owner) = a.profile().map(|p| p.account) else {
            self.invite_session_lost(w, cx);
            return;
        };
        let service = match a
            .session
            .as_ref()
            .ok_or(Failure::SessionLost)
            .and_then(Session::invites)
        {
            Ok(service)
                if service.account() == owner
                    && service.current()
                    && service.practice() != a.online =>
            {
                service
            }
            Err(Failure::SessionLost) => {
                self.invite_session_lost(w, cx);
                return;
            }
            Err(error) => {
                a.invite.fail(Problem::Service(error));
                return;
            }
            Ok(_) => {
                a.invite.fail(Problem::Service(Failure::Stale));
                return;
            }
        };
        let ticket = Arc::new(());
        let generation = a.generation;
        a.invite.service = Some(service.clone());
        a.invite.pending = Some(ticket.clone());
        if a.online {
            cx.spawn_in(w, async move |this, cx| {
                let result = cx
                    .background_executor()
                    .spawn(async move { service.load() })
                    .await;
                let _ = this.update_in(cx, |desk, w, c| {
                    desk.finish_invites(generation, ticket, result, w, c);
                });
            })
            .detach();
        } else {
            self.finish_invites(generation, ticket, service.load(), w, cx);
        }
    }

    fn finish_invites(
        &mut self,
        generation: u64,
        ticket: Arc<()>,
        result: Result<InvitePage, Problem>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let a = &mut self.account;
        // Reject stale failures as well as stale data. A superseded 401 may
        // never close the new login, even for the same numeric user id.
        if a.page != Screen::Invite
            || self.nav.page() != Page::Account
            || a.closing
            || generation != a.generation
            || !a.invite.awaiting(&ticket)
        {
            return;
        }
        let Some(owner) = a.profile().map(|p| p.account) else {
            self.invite_session_lost(w, cx);
            return;
        };
        a.invite.pending = None;
        match result {
            Err(Problem::Service(Failure::SessionLost)) => self.invite_session_lost(w, cx),
            Err(problem) => a.invite.fail(problem),
            Ok(page) => a.invite.replace(owner, page),
        }
        cx.notify();
    }

    fn invite_session_lost(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let a = &mut self.account;
        a.invite.exit();
        a.session = None;
        a.flow.sign_out();
        a.reset_form(Screen::Login, w, cx);
        a.notice = Some(Failure::SessionLost.message());
        self.sync_after_account_switch(w, cx);
        cx.notify();
    }
}

impl State {
    pub(super) fn awaiting(&self, ticket: &Arc<()>) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|pending| Arc::ptr_eq(pending, ticket))
    }

    pub(super) fn replace(&mut self, owner: AccountId, page: InvitePage) {
        self.advance();
        self.data = Some(page);
        if self.page(owner).is_none() {
            self.fail(Problem::Service(Failure::Stale));
        }
    }

    fn fail(&mut self, problem: Problem) {
        if matches!(
            problem,
            Problem::Unconfirmed | Problem::Service(Failure::Stale)
        ) {
            self.dismiss();
            self.data = None;
        }
        self.message = Some((false, problem.message().into()));
    }

    // The same canonical amount is used for the heading, one-use review and
    // receipt. Never send the raw text to a second, independent converter.
    pub(super) fn submit(
        &mut self,
        owner: AccountId,
        online: bool,
        amount: &str,
    ) -> Result<bool, Problem> {
        if online || !self.practice(online) || !self.nested() {
            return Ok(false);
        }
        let stale = Problem::Service(Failure::Stale);
        let page = self.page(owner).filter(|p| p.can_transfer()).ok_or(stale)?;
        if page.whole_only() != matches!(self.draft, Some(Draft::Whole)) {
            return Err(stale);
        }
        let service = self.service.as_ref().ok_or(stale)?;
        let review = service.review(page, amount)?;
        if review.amount() != page.title_amount(amount) {
            return Err(stale);
        }
        let receipt = review.amount().to_owned();
        let result = service.confirm(review);
        self.dismiss();
        self.data = None;
        match result? {
            Outcome::Changed(page) => {
                self.replace(owner, page);
                if self.data.is_some() {
                    self.message = Some((false, "可转返利已更新，请核对金额后重新确认。".into()));
                }
                Ok(false)
            }
            Outcome::Transferred(latest) => {
                if let Some(page) = latest {
                    self.replace(owner, page);
                }
                self.message = Some(if self.data.is_some() {
                    (
                        true,
                        format!("{} 已转入练习账号余额。", view::money(&receipt)),
                    )
                } else {
                    (
                        false,
                        "模拟转入成功，剩余返利暂未更新。请刷新查看，勿重复转入。".into(),
                    )
                });
                Ok(true)
            }
        }
    }
}
