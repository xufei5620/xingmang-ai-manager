//! Offline practice uses ordinary checked sessions. A saved row can only
//! select a session, never authorize a request or stand in for a login.
use super::*;
use xingmang_account_core::{
    AccountId,
    switching::{SwitchAction, SwitchFlow, SwitchRequest},
};
use xingmang_cli_config::{
    post_install::Scope,
    switch_sync::{Host, Report, SampleHost, Selection},
};

mod login;
#[cfg(feature = "ui-tests")]
mod probe;
#[cfg(feature = "ui-tests")]
pub(super) use probe::exercise;
#[cfg(test)]
mod tests;
mod view;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(in crate::desk) struct Revision {
    generation: u64,
    step: u64,
}

impl Revision {
    fn advance(&mut self) {
        self.step = self.step.wrapping_add(1);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Action {
    Open,
    Back,
    Toggle(Revision, Tool),
    Choose(Revision, Intent),
    Confirm(Revision),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Intent {
    Add(AccountId),
    Switch(AccountId),
    Relogin(AccountId),
    Remove(AccountId),
    Expire(AccountId),
}

impl Intent {
    fn owner(self) -> AccountId {
        match self {
            Self::Add(id)
            | Self::Switch(id)
            | Self::Relogin(id)
            | Self::Remove(id)
            | Self::Expire(id) => id,
        }
    }

    fn request(self) -> SwitchRequest {
        match self {
            Self::Add(id) => SwitchRequest::Add(id.realm()),
            Self::Switch(id) | Self::Expire(id) => SwitchRequest::Switch(id),
            Self::Relogin(id) => SwitchRequest::Relogin(id),
            Self::Remove(id) => SwitchRequest::Remove(id),
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Stage {
    #[default]
    List,
    Paid(Intent, Ticket),
    Waiting(Intent, Ticket),
    Review(Intent, Ticket),
    Factor(Intent, Ticket),
}

struct Saved {
    id: AccountId,
    name: String,
    session: Option<Session>,
}

#[derive(Default)]
pub(super) struct State {
    saved: Vec<Saved>,
    flow: SwitchFlow,
    stage: Stage,
    revision: Revision,
    operation: Option<Ticket>,
    factor: Option<SecondStep>,
    host: Option<SampleHost>,
    selection: Option<Selection>,
    report: Option<(Scope, Report)>,
}

fn checked_id(session: &Session) -> Option<AccountId> {
    session.watch_profile()?.current()
}

fn display_name(session: &Session) -> &str {
    session
        .display_name()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&session.profile().name)
}

impl State {
    fn cancel(&mut self) {
        self.revision.advance();
        // No detached login exists in the sample path. Its owned handles
        // are dropped locally, so cleanup requests cannot outlive this view.
        let _ = self.flow.cancel();
        while self.flow.take_cleanup().is_some() {}
        self.flow = SwitchFlow::default();
        self.operation = None;
        self.factor = None;
        self.stage = Stage::List;
    }

    pub(super) fn dismiss(&mut self) {
        self.cancel();
        self.selection = None;
    }

    fn open(&mut self, scope: Scope) {
        self.dismiss();
        self.revision.generation = scope.generation;
        if self
            .report
            .as_ref()
            .is_some_and(|(owner, _)| *owner != scope)
        {
            self.report = None;
        }
        if self.host.as_ref().and_then(Host::scope) != Some(scope) {
            self.host = Some(SampleHost::new(scope));
        }
        self.selection = self.host.as_ref().and_then(Selection::inspect);
    }

    fn additional(&self, active: AccountId) -> Option<AccountId> {
        [71, 72]
            .into_iter()
            .filter_map(|id| AccountId::new(active.realm(), id))
            .find(|id| *id != active && self.saved.iter().all(|entry| entry.id != *id))
    }

    fn allows(&self, active: AccountId, intent: Intent) -> bool {
        let id = intent.owner();
        if id.realm() != active.realm() || id == active {
            return false;
        }
        if matches!(intent, Intent::Add(_)) {
            return self.additional(active) == Some(id);
        }
        let Some(entry) = self.saved.iter().find(|entry| entry.id == id) else {
            return false;
        };
        match intent {
            Intent::Switch(_) | Intent::Expire(_) => entry.session.is_some(),
            Intent::Relogin(_) => entry.session.is_none(),
            Intent::Remove(_) => true,
            Intent::Add(_) => false,
        }
    }

    fn discard(&mut self, id: AccountId) {
        if let Some(index) = self.saved.iter().position(|entry| entry.id == id)
            && let Some(session) = self.saved.remove(index).session
        {
            let _ = session.sign_out();
        }
    }
}

impl Panel {
    fn switch_scope(&self) -> Result<Scope, Failure> {
        if self.online {
            return Err(Failure::Offline);
        }
        let account = self.flow.active().ok_or(Failure::SessionLost)?;
        if account.realm() != self.realm
            || self.session.as_ref().and_then(checked_id) != Some(account)
            || self
                .identity
                .as_ref()
                .and_then(|(watch, _)| watch.current())
                != Some(account)
        {
            return Err(Failure::SessionLost);
        }
        Ok(Scope {
            account,
            generation: self.generation,
        })
    }

    fn checked_switch(&self) -> Result<Scope, Failure> {
        let scope = self.switch_scope()?;
        if self.page != Screen::Switcher
            || self.switcher.host.as_ref().and_then(Host::scope) != Some(scope)
            || self.switcher.selection.as_ref().map(Selection::scope) != Some(scope)
        {
            return Err(Failure::Stale);
        }
        Ok(scope)
    }
}

impl Desk {
    pub(super) fn close_switcher(&mut self) {
        self.account.switcher.dismiss();
        self.account.page = Screen::Profile;
        self.account.notice = None;
    }

    pub(super) fn switch_do(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        if action == Action::Open && a.page == Screen::Profile {
            if !a.online {
                let scope = a.switch_scope()?;
                a.switcher.open(scope);
            }
            a.page = Screen::Switcher;
            return Ok(());
        }
        if a.page != Screen::Switcher {
            return Err(Failure::Stale);
        }
        if action == Action::Back {
            if a.switcher.stage == Stage::List {
                self.close_switcher();
            } else {
                a.switcher.cancel();
            }
            return Ok(());
        }

        let scope = a.checked_switch()?;
        let state = &mut a.switcher;
        // The identity plus the per-view revision protects stale confirmations
        // after a cancel, another selection, or a switch away and back.
        match action {
            Action::Toggle(rev, tool) if rev == state.revision && state.stage == Stage::List => {
                let selection = state.selection.as_mut().ok_or(Failure::Stale)?;
                if !selection
                    .candidates()
                    .iter()
                    .any(|row| row.tool == tool && row.eligible())
                    || !selection.toggle(tool)
                {
                    return Err(Failure::Stale);
                }
                state.revision.advance();
                return Ok(());
            }
            Action::Choose(rev, intent)
                if rev == state.revision
                    && state.stage == Stage::List
                    && state.allows(scope.account, intent) => {}
            Action::Confirm(rev)
                if rev == state.revision
                    && !matches!(state.stage, Stage::List | Stage::Waiting(..)) => {}
            _ => return Err(Failure::Stale),
        }
        state.revision.advance();
        let result = self.switch_step(action, w, cx);
        if result.is_err() {
            self.account.switcher.cancel();
        }
        result
    }
}

impl Desk {
    fn switch_conflict(&self) -> bool {
        self.manager.busy() || self.manager.confirming() || self.account.keys.loading()
    }

    fn switch_step(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let conflict = self.switch_conflict();
        let image_work = self.switch_has_image_work();
        let a = &mut self.account;
        let now = a.now();
        let state = &mut a.switcher;
        let (intent, next) = match (state.stage, action) {
            (Stage::List, Action::Choose(_, intent)) => {
                if conflict {
                    state.operation = Some(state.flow.start_operation()?);
                }
                let paid = image_work && !matches!(intent, Intent::Remove(_) | Intent::Expire(_));
                (
                    intent,
                    state.flow.begin(&a.flow, intent.request(), paid, now)?,
                )
            }
            (Stage::Paid(intent, ticket), Action::Confirm(_)) => {
                (intent, state.flow.confirm(ticket, true, now)?)
            }
            (Stage::Review(intent, ticket) | Stage::Factor(intent, ticket), Action::Confirm(_)) => {
                if state.flow.ticket() != Some(ticket) {
                    return Err(Failure::Stale);
                }
                if conflict {
                    return Err(Failure::Busy);
                }
                return self.confirm_switch(intent, ticket, w, cx);
            }
            _ => return Err(Failure::Stale),
        };
        self.switch_prompt(intent, next, w, cx)
    }

    fn switch_prompt(
        &mut self,
        intent: Intent,
        next: SwitchAction,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let state = &mut self.account.switcher;
        state.stage = match next {
            SwitchAction::ConfirmPaid(ticket) => Stage::Paid(intent, ticket),
            SwitchAction::Wait(ticket) => Stage::Waiting(intent, ticket),
            SwitchAction::EnterLogin(ticket, realm) if intent.owner().realm() == realm => {
                Stage::Review(intent, ticket)
            }
            SwitchAction::Login(LoginAction::CheckSession(ticket, owner))
            | SwitchAction::Remove(ticket, owner)
                if intent.owner() == owner =>
            {
                Stage::Review(intent, ticket)
            }
            _ => return Err(Failure::Stale),
        };
        if let Stage::Waiting(_, ticket) = state.stage {
            // Waiting must not block navigation or Escape. On re-entry the
            // old ticket cannot advance a new attempt, even for the same id.
            cx.spawn_in(w, async move |this, cx| {
                loop {
                    cx.background_executor()
                        .timer(Duration::from_millis(150))
                        .await;
                    let waiting = this.update_in(cx, |desk, w, cx| {
                        if desk.account.page != Screen::Switcher
                            || desk.account.switcher.stage != Stage::Waiting(intent, ticket)
                        {
                            return false;
                        }
                        match desk.poll_switch(ticket) {
                            Ok(SwitchAction::Wait(_)) => return true,
                            Ok(step) => {
                                if let Err(error) = desk.switch_prompt(intent, step, w, cx) {
                                    desk.account.switcher.cancel();
                                    desk.account.notice = Some(error.message());
                                }
                            }
                            Err(error) => {
                                desk.account.switcher.cancel();
                                desk.account.notice = Some(if error == Failure::Timeout {
                                    "等待工具操作超时，仍在使用原账号。请稍后再试。"
                                } else {
                                    error.message()
                                });
                            }
                        }
                        cx.notify();
                        false
                    });
                    if !matches!(waiting, Ok(true)) {
                        break;
                    }
                }
            })
            .detach();
        }
        Ok(())
    }

    fn poll_switch(&mut self, ticket: Ticket) -> Result<SwitchAction, Failure> {
        self.account.checked_switch()?;
        let now = self.account.now();
        let conflict = self.switch_conflict();
        let state = &mut self.account.switcher;
        if !conflict && let Some(operation) = state.operation.take() {
            state.flow.finish_operation(operation)?;
        }
        state.flow.poll(ticket, now)
    }
}
