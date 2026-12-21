//! Only synthetic clients enter this module. Anonymous login, profile edits
//! and online logout keep their existing paths.
use super::*;

fn sample_login(id: AccountId) -> Result<(Client, &'static str), Failure> {
    match id.user_id() {
        71 => Ok((Client::sample(id.realm()), SAMPLE_EMAIL)),
        72 => Ok((
            Client::sample_alternate(id.realm()),
            "preview2@example.test",
        )),
        _ => Err(Failure::UnknownAccount),
    }
}

impl State {
    pub(super) fn remove(
        &mut self,
        flow: &mut LoginFlow,
        ticket: Ticket,
        id: AccountId,
    ) -> Result<(), Failure> {
        if flow.active() == Some(id) {
            return Err(Failure::Busy);
        }
        let mut removed = None;
        self.flow
            .commit_with(flow, ticket, |step| {
                if step != SwitchAction::Remove(ticket, id) {
                    return Err(Failure::Stale);
                }
                let index = self
                    .saved
                    .iter()
                    .position(|row| row.id == id)
                    .ok_or(Failure::UnknownAccount)?;
                removed = self.saved.remove(index).session;
                Ok(())
            })
            .map(|_| ())?;
        // Only the displaced handle may be closed. In particular a delayed
        // removal must never look up a new login by account number.
        if let Some(session) = removed {
            let _ = session.sign_out();
        }
        self.cancel();
        Ok(())
    }

    pub(super) fn login(
        &mut self,
        ticket: Ticket,
        id: AccountId,
        alias: Alias,
        now: u64,
    ) -> Result<(SwitchAction, Option<Session>), Failure> {
        let (client, identifier) = sample_login(id)?;
        let input = LoginInput {
            identifier,
            selected: Some(id.realm()),
            has_password: true,
            agreed: true,
            remember: false,
        };
        let SwitchAction::Login(LoginAction::SubmitLogin(request, realm)) =
            self.flow.login(ticket, input, |_| alias)?
        else {
            return Err(Failure::Stale);
        };
        if realm != client.realm() {
            return Err(Failure::WrongRealm);
        }
        let reply = client.login(identifier, "sample-only", true);
        let meta = reply
            .as_ref()
            .map(|login| match login {
                Login::Verified(s) => LoginReply::Accepted(s.profile().account),
                Login::Factor(_) => LoginReply::SecondFactor,
            })
            .map_err(|e| *e);
        let next = self.flow.login_reply(request, meta, now)?;
        let session = match reply? {
            Login::Verified(session) => Some(session),
            Login::Factor(step) => {
                self.factor = Some(step);
                None
            }
        };
        Ok((next, session))
    }

    pub(super) fn verify(
        &mut self,
        ticket: Ticket,
        now: u64,
    ) -> Result<(SwitchAction, Option<Session>), Failure> {
        let mut step = self.factor.take().ok_or(Failure::FactorExpired)?;
        let code = FactorCode::parse("123456", false)?;
        let SwitchAction::Login(LoginAction::SubmitFactor(request)) =
            self.flow.submit_factor(ticket, &code, now)?
        else {
            return Err(Failure::Stale);
        };
        let reply = step.verify("123456", false);
        let meta = reply.as_ref().map(|s| s.profile().account).map_err(|e| *e);
        let next = self.flow.factor_reply(request, meta, now)?;
        Ok((next, Some(reply?)))
    }
}

impl Panel {
    fn expired_saved(&mut self, id: AccountId) -> Result<(), Failure> {
        let row = self
            .switcher
            .saved
            .iter_mut()
            .find(|s| s.id == id)
            .ok_or(Failure::UnknownAccount)?;
        if let Some(session) = row.session.take() {
            let _ = session.sign_out();
        }
        self.switcher.cancel();
        self.notice = Some("目标账号的登录已失效，仍在使用原账号。请重新登录该账号。");
        Ok(())
    }

    fn confirm_candidate(
        &mut self,
        intent: Intent,
        ticket: Ticket,
    ) -> Result<Option<(Ticket, Option<Session>)>, Failure> {
        let now = self.now();
        let owner = intent.owner();
        let (check, fresh) = match intent {
            Intent::Remove(id) => {
                self.switcher.remove(&mut self.flow, ticket, id)?;
                self.notice = Some("已移除本次保存的示例账号，当前账号保持不变。");
                return Ok(None);
            }
            Intent::Switch(_) | Intent::Expire(_) => (ticket, None),
            Intent::Add(_) | Intent::Relogin(_) => {
                let (action, session) = if matches!(self.switcher.stage, Stage::Factor(..)) {
                    self.switcher.verify(ticket, now)?
                } else {
                    self.login_rev = self.login_rev.wrapping_add(1);
                    self.switcher
                        .login(ticket, owner, self.login_alias(), now)?
                };
                match action {
                    SwitchAction::Login(LoginAction::AskFactor(t)) if session.is_none() => {
                        self.switcher.stage = Stage::Factor(intent, t);
                        return Ok(None);
                    }
                    SwitchAction::Login(LoginAction::CheckSession(t, target))
                        if target == owner && session.is_some() =>
                    {
                        (t, session)
                    }
                    _ => return Err(Failure::SessionLost),
                }
            }
        };
        let live = match intent {
            Intent::Expire(_) => None,
            Intent::Switch(_) => {
                let saved = self
                    .switcher
                    .saved
                    .iter_mut()
                    .find(|row| row.id == owner)
                    .and_then(|row| row.session.as_mut())
                    .ok_or(Failure::UnknownAccount)?;
                // A failed check must never refresh or sign out the active session.
                if checked_id(saved) == Some(owner) {
                    match saved.refresh_profile() {
                        Ok(()) => checked_id(saved),
                        Err(Failure::SessionLost | Failure::Restricted) => None,
                        Err(e) => return Err(e),
                    }
                } else {
                    None
                }
            }
            _ => fresh.as_ref().and_then(checked_id),
        };
        match self.switcher.flow.session_reply(check, live)? {
            SwitchAction::Expired(id) if id == owner => {
                self.expired_saved(id)?;
                Ok(None)
            }
            SwitchAction::Persist(save, id) if id == owner && live == Some(owner) => {
                Ok(Some((save, fresh)))
            }
            _ => Err(Failure::SessionLost),
        }
    }

    fn promote_sample(
        &mut self,
        ticket: Ticket,
        target: AccountId,
        fresh: Option<Session>,
    ) -> Result<(), Failure> {
        let scope = self.checked_switch()?;
        let state = &mut self.switcher;
        let mut previous = None;
        // Check both identities and the pending ticket before moving either
        // handle. A failed commit cannot rotate or drop the active session.
        let published = state.flow.commit_with(&mut self.flow, ticket, |step| {
            if step != SwitchAction::Persist(ticket, target) || scope.account == target {
                return Err(Failure::Stale);
            }
            let active = self.session.as_mut().ok_or(Failure::SessionLost)?;
            let next = fresh
                .or_else(|| {
                    state
                        .saved
                        .iter_mut()
                        .find(|s| s.id == target)?
                        .session
                        .take()
                })
                .ok_or(Failure::UnknownAccount)?;
            previous = Some(std::mem::replace(active, next));
            Ok(())
        })?;
        if !matches!(published, SwitchAction::Switched { account, .. } if account == target) {
            return Err(Failure::Stale);
        }
        let mut previous = previous.ok_or(Failure::SessionLost)?;
        state.discard(target);
        // Retaining the Session must not keep old tool or profile capabilities
        // alive. Failure to retire the old epoch leaves a relogin-only row.
        state.saved.push(Saved {
            id: scope.account,
            name: display_name(&previous).to_owned(),
            session: previous.renew_sample_watch().ok().map(|()| previous),
        });
        Ok(())
    }
}

impl Desk {
    pub(super) fn confirm_switch(
        &mut self,
        intent: Intent,
        ticket: Ticket,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        let Some((save, fresh)) = a.confirm_candidate(intent, ticket)? else {
            return Ok(());
        };
        a.promote_sample(save, intent.owner(), fresh)?;
        let selection = a.switcher.selection.take().ok_or(Failure::Stale)?;
        let session = a.session.take().ok_or(Failure::SessionLost)?;
        let installed = a.install_personal_session(session, w, cx);
        self.sync_after_account_switch(w, cx);
        installed?;

        let a = &mut self.account;
        let scope = a.switch_scope()?;
        let host = a.switcher.host.as_mut().ok_or(Failure::Stale)?;
        host.switch_to(scope);
        let report = selection.finish(scope, host);
        a.switcher.open(scope);
        a.switcher.report = Some((scope, report));
        a.page = Screen::Switcher;
        Ok(())
    }
}
