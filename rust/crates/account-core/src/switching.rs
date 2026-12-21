//! One coordinator per host login context. Keep the current LoginFlow and its
//! live session installed throughout the transition. Only a successful local
//! commit can publish a replacement. Session objects and all I/O stay outside.
//!
//! Register conflicting work with start_operation/finish_operation, including
//! on error. While busy, route login responses only through this coordinator.
//! Drain take_cleanup after every step (including errors and cancellation).
//! Never use an account number to look up a session to end after promotion.

mod auth;
mod commit;
#[cfg(test)]
mod tests;

use crate::{
    AccountId, Failure, LoginAction, LoginFlow, Realm, Remember, Ticket, is_email,
    normalize_login_account, normalize_login_identifier,
};
use std::collections::VecDeque;

const DRAIN_TIMEOUT_MS: u64 = 30_000;

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum SwitchRequest {
    Switch(AccountId),
    Add(Realm),
    Relogin(AccountId),
    Remove(AccountId),
    SignOut,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
#[must_use]
pub enum SwitchAction {
    /// Only explicit acceptance permits starting the drain, even if the
    /// potentially billed work finished while the prompt was visible.
    ConfirmPaid(Ticket),
    Wait(Ticket),
    EnterLogin(Ticket, Realm),
    Login(LoginAction),
    /// Write the verified candidate and active pointer atomically. When
    /// replacing a login, retain the old session handle until commit.
    Persist(Ticket, AccountId),
    /// Report success only if this specific inactive record was removed.
    Remove(Ticket, AccountId),
    /// Remove the local session and active pointer before any remote sign-out.
    SignOut(Ticket, AccountId),
    /// Only this action permits applying the remember choice and syncing tools.
    Switched {
        account: AccountId,
        remember: Remember,
    },
    Removed(AccountId),
    SignedOut(AccountId),
    Expired(AccountId),
    Cancelled,
}

impl SwitchAction {
    pub fn ticket(self) -> Option<Ticket> {
        use LoginAction::*;
        match self {
            Self::ConfirmPaid(t)
            | Self::Wait(t)
            | Self::EnterLogin(t, _)
            | Self::Persist(t, _)
            | Self::Remove(t, _)
            | Self::SignOut(t, _)
            | Self::Login(
                AskConsent(t)
                | SubmitLogin(t, _)
                | AskFactor(t)
                | SubmitFactor(t)
                | CheckSession(t, _),
            ) => Some(t),
            Self::Login(Authenticated { .. } | Cancelled)
            | Self::Switched { .. }
            | Self::Removed(_)
            | Self::SignedOut(_)
            | Self::Expired(_)
            | Self::Cancelled => None,
        }
    }
}

/// Best-effort, one-way instructions. The ticket identifies an exact host
/// handle, including when a fresh login has the same account as the old one.
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
#[must_use]
pub enum SessionCleanup {
    /// If an abandoned login or factor request eventually succeeds, dispose
    /// of that request's new session. A saved restore must never be revoked.
    Abandoned(Ticket),
    /// A fresh, uncommitted session from this password or factor request.
    Candidate(Ticket, AccountId),
    /// The displaced session captured by the host before this local write.
    Replaced(Ticket, AccountId),
    Removed(Ticket, AccountId),
    SignedOut(Ticket, AccountId),
}

struct Transition {
    request: SwitchRequest,
    source: AccountId,
    revision: Ticket,
    candidate: LoginFlow,
    step: SwitchAction,
    deadline_ms: u64,
    fresh: Option<(Ticket, AccountId)>,
    remember: Remember,
}

#[derive(Default)]
pub struct SwitchFlow {
    pending: Option<Transition>,
    operations: Vec<Ticket>,
    expired: Option<AccountId>,
    cleanup: VecDeque<SessionCleanup>,
}

/// A legacy display name is not necessarily the email required for login.
/// This helper returns form text to the host, never storing it in the flow.
pub fn relogin_identifier(realm: Realm, display: &str) -> String {
    if normalize_login_identifier(display).is_err() {
        return String::new();
    }
    let text = normalize_login_account(display);
    if realm == Realm::Legacy && !is_email(&text) {
        return String::new();
    }
    text
}

impl SwitchFlow {
    pub fn busy(&self) -> bool {
        self.pending.is_some()
    }

    pub fn ticket(&self) -> Option<Ticket> {
        self.pending.as_ref()?.step.ticket()
    }

    pub fn expired(&self) -> Option<AccountId> {
        self.expired
    }

    pub fn take_cleanup(&mut self) -> Option<SessionCleanup> {
        self.cleanup.pop_front()
    }

    pub fn start_operation(&mut self) -> Result<Ticket, Failure> {
        if self.busy() {
            return Err(Failure::Busy);
        }
        let job = Ticket::next();
        self.operations.push(job);
        Ok(job)
    }

    pub fn finish_operation(&mut self, job: Ticket) -> Result<(), Failure> {
        let index = self
            .operations
            .iter()
            .position(|&t| t == job)
            .ok_or(Failure::Stale)?;
        self.operations.swap_remove(index);
        Ok(())
    }

    pub fn begin(
        &mut self,
        flow: &LoginFlow,
        request: SwitchRequest,
        has_paid_task: bool,
        now_ms: u64,
    ) -> Result<SwitchAction, Failure> {
        if self.busy() {
            return Err(Failure::Busy);
        }
        let source = flow.active().ok_or(Failure::SessionLost)?;
        let realm = match request {
            SwitchRequest::Add(realm) => realm,
            SwitchRequest::Switch(id) | SwitchRequest::Relogin(id) | SwitchRequest::Remove(id) => {
                id.realm()
            }
            SwitchRequest::SignOut => source.realm(),
        };
        let candidate = flow.candidate(realm)?;
        match request {
            SwitchRequest::Remove(id) if id == source => return Err(Failure::Busy),
            SwitchRequest::Switch(id) if id == source => return Ok(SwitchAction::Cancelled),
            SwitchRequest::Switch(id) | SwitchRequest::Relogin(id) | SwitchRequest::Remove(id)
                if !candidate.visible_accounts().any(|a| a == id) =>
            {
                return Err(Failure::UnknownAccount);
            }
            _ => {}
        }
        let step = SwitchAction::ConfirmPaid(Ticket::next());
        self.pending = Some(Transition {
            request,
            source,
            revision: flow.revision,
            candidate,
            step,
            deadline_ms: 0,
            fresh: None,
            remember: Remember::LeaveUnchanged,
        });
        if has_paid_task && !matches!(request, SwitchRequest::Remove(_)) {
            return Ok(step);
        }
        self.drain(now_ms)
    }

    pub fn confirm(
        &mut self,
        ticket: Ticket,
        agreed: bool,
        now_ms: u64,
    ) -> Result<SwitchAction, Failure> {
        if self.current(ticket)?.step != SwitchAction::ConfirmPaid(ticket) {
            return Err(Failure::Stale);
        }
        if !agreed {
            return self.cancel();
        }
        self.drain(now_ms)
    }

    fn drain(&mut self, now_ms: u64) -> Result<SwitchAction, Failure> {
        if self.operations.is_empty() {
            return self.proceed();
        }
        let pending = self.pending.as_mut().ok_or(Failure::Stale)?;
        pending.deadline_ms = now_ms.saturating_add(DRAIN_TIMEOUT_MS);
        pending.step = SwitchAction::Wait(Ticket::next());
        Ok(pending.step)
    }

    /// Poll on job completion and at the deadline, using a monotonic clock.
    /// A timeout never authorizes a login, even if the last job just ended.
    pub fn poll(&mut self, ticket: Ticket, now_ms: u64) -> Result<SwitchAction, Failure> {
        let pending = self.current(ticket)?;
        if pending.step != SwitchAction::Wait(ticket) {
            return Err(Failure::Stale);
        }
        if now_ms >= pending.deadline_ms {
            self.pending = None;
            return Err(Failure::Timeout);
        }
        if !self.operations.is_empty() {
            return Ok(SwitchAction::Wait(ticket));
        }
        self.proceed()
    }

    fn proceed(&mut self) -> Result<SwitchAction, Failure> {
        let mut pending = self.pending.take().ok_or(Failure::Stale)?;
        let step = match pending.request {
            SwitchRequest::Switch(id) => SwitchAction::Login(pending.candidate.begin_saved(id)?),
            SwitchRequest::Add(realm) => SwitchAction::EnterLogin(Ticket::next(), realm),
            SwitchRequest::Relogin(id) => SwitchAction::EnterLogin(Ticket::next(), id.realm()),
            SwitchRequest::Remove(id) => SwitchAction::Remove(Ticket::next(), id),
            SwitchRequest::SignOut => SwitchAction::SignOut(Ticket::next(), pending.source),
        };
        pending.step = step;
        self.pending = Some(pending);
        Ok(step)
    }

    fn current(&mut self, ticket: Ticket) -> Result<&mut Transition, Failure> {
        self.pending
            .as_mut()
            .filter(|p| p.step.ticket() == Some(ticket))
            .ok_or(Failure::Stale)
    }

    /// Cancel only before starting a local write. Once dispatched, finish
    /// the write with commit, even if its originating window has closed.
    pub fn cancel_ticket(&mut self, ticket: Ticket) -> Result<SwitchAction, Failure> {
        self.current(ticket)?;
        self.cancel()
    }

    pub fn cancel(&mut self) -> Result<SwitchAction, Failure> {
        let pending = self.pending.take().ok_or(Failure::Stale)?;
        if let SwitchAction::Login(
            LoginAction::SubmitLogin(ticket, _) | LoginAction::SubmitFactor(ticket),
        ) = pending.step
        {
            self.cleanup.push_back(SessionCleanup::Abandoned(ticket));
        }
        self.discard(pending);
        Ok(SwitchAction::Cancelled)
    }

    fn discard(&mut self, pending: Transition) {
        if let Some((ticket, account)) = pending.fresh {
            self.cleanup
                .push_back(SessionCleanup::Candidate(ticket, account));
        }
    }
}
