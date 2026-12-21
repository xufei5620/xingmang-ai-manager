use super::{SwitchAction, SwitchFlow, SwitchRequest};
use crate::{AccountId, Alias, FactorCode, Failure, LoginAction, LoginInput, LoginReply, Ticket};

impl SwitchFlow {
    pub fn login(
        &mut self,
        ticket: Ticket,
        mut input: LoginInput<'_>,
        intern: impl FnOnce(&str) -> Alias,
    ) -> Result<SwitchAction, Failure> {
        let pending = self.current(ticket)?;
        let SwitchAction::EnterLogin(_, realm) = pending.step else {
            return Err(Failure::Stale);
        };
        // A stored alias may once have belonged to the other site's login.
        // The request has already selected a site, including in compatibility mode.
        if input.selected.is_some_and(|selected| selected != realm) {
            return Err(Failure::WrongRealm);
        }
        input.selected = Some(realm);
        let action = pending.candidate.begin(input, intern)?;
        pending.step = SwitchAction::Login(action);
        Ok(pending.step)
    }

    pub fn consent(&mut self, ticket: Ticket, agreed: bool) -> Result<SwitchAction, Failure> {
        let pending = self.current(ticket)?;
        let action = pending.candidate.consent(ticket, agreed)?;
        if action == LoginAction::Cancelled {
            return self.cancel();
        }
        pending.step = SwitchAction::Login(action);
        Ok(pending.step)
    }

    pub fn login_reply(
        &mut self,
        ticket: Ticket,
        reply: Result<LoginReply, Failure>,
        now_ms: u64,
    ) -> Result<SwitchAction, Failure> {
        let pending = self.current(ticket)?;
        if !matches!(
            pending.step,
            SwitchAction::Login(LoginAction::SubmitLogin(..))
        ) {
            return Err(Failure::Stale);
        }
        if let Ok(LoginReply::Accepted(account)) = reply {
            pending.fresh = Some((ticket, account));
        }
        let result = pending.candidate.login_reply(ticket, reply, now_ms);
        self.advance_login(result)
    }

    pub fn factor_prompt(&self) -> Option<Ticket> {
        self.pending.as_ref()?.candidate.factor_prompt()
    }

    pub fn submit_factor(
        &mut self,
        ticket: Ticket,
        code: &FactorCode<'_>,
        now_ms: u64,
    ) -> Result<SwitchAction, Failure> {
        let pending = self.current(ticket)?;
        if pending.candidate.factor_prompt() != Some(ticket) {
            return Err(Failure::Stale);
        }
        let result = pending.candidate.submit_factor(ticket, code, now_ms);
        self.advance_login(result)
    }

    pub fn factor_reply(
        &mut self,
        ticket: Ticket,
        reply: Result<AccountId, Failure>,
        now_ms: u64,
    ) -> Result<SwitchAction, Failure> {
        let pending = self.current(ticket)?;
        if !matches!(
            pending.step,
            SwitchAction::Login(LoginAction::SubmitFactor(_))
        ) {
            return Err(Failure::Stale);
        }
        if let Ok(account) = reply {
            pending.fresh = Some((ticket, account));
        }
        let result = pending.candidate.factor_reply(ticket, reply, now_ms);
        self.advance_login(result)
    }

    fn advance_login(
        &mut self,
        result: Result<LoginAction, Failure>,
    ) -> Result<SwitchAction, Failure> {
        let mut pending = self.pending.take().ok_or(Failure::Stale)?;
        let action = match result {
            Ok(LoginAction::CheckSession(_, account)) if matches!(pending.request, SwitchRequest::Relogin(target) if account != target) =>
            {
                self.discard(pending);
                return Err(Failure::SessionLost);
            }
            Ok(action) => action,
            Err(error) => {
                // LoginFlow rotates the prompt on retryable factor failures.
                // A successful but expired response must still be disposed.
                if let Some(prompt) = pending.candidate.factor_prompt() {
                    pending.step = SwitchAction::Login(LoginAction::AskFactor(prompt));
                    self.pending = Some(pending);
                } else {
                    self.discard(pending);
                }
                return Err(error);
            }
        };
        let step = SwitchAction::Login(action);
        pending.step = step;
        self.pending = Some(pending);
        Ok(step)
    }

    /// Use None only for an absent or definitively expired identity. Send
    /// transport errors to session_failed so they never mark a login expired.
    pub fn session_reply(
        &mut self,
        ticket: Ticket,
        live: Option<AccountId>,
    ) -> Result<SwitchAction, Failure> {
        let pending = self.current(ticket)?;
        match pending.candidate.session_reply(ticket, live) {
            Ok(LoginAction::Authenticated { account, remember }) => {
                pending.remember = remember;
                pending.step = SwitchAction::Persist(Ticket::next(), account);
                Ok(pending.step)
            }
            Err(error) => self.session_failed(ticket, error),
            _ => Err(Failure::Stale),
        }
    }

    pub fn session_failed(
        &mut self,
        ticket: Ticket,
        error: Failure,
    ) -> Result<SwitchAction, Failure> {
        let pending = self.current(ticket)?;
        if !matches!(
            pending.step,
            SwitchAction::Login(LoginAction::CheckSession(..))
        ) {
            return Err(Failure::Stale);
        }
        let request = pending.request;
        let _ = self.cancel()?;
        if let SwitchRequest::Switch(account) = request
            && error == Failure::SessionLost
        {
            self.expired = Some(account);
            return Ok(SwitchAction::Expired(account));
        }
        Err(error)
    }
}
