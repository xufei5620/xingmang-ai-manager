//! Edit a verified account only. A request owns the Session while the shared
//! account job runner serializes work and rejects late generations.
use super::*;
use xingmang_account_core::AccountId;
use xingmang_account_service::personal::{
    Device, PasswordChange, Problem, validate_display_name, validate_password_change,
};

mod form;
mod reply;
#[cfg(test)]
mod tests;
mod work;

pub(super) use form::{DISPLAY_NAME_MAX, Form, trim_display_name};
pub(super) use work::{Completion, Job};
use work::{Request, Target};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Action {
    Open,
    Security,
    Back,
    Password,
    SaveName,
    ChangePassword,
    ReloadProfile,
    FillExample,
    RefreshDevices,
    Remove(Choice),
    Confirm(Choice),
    Discard,
}

/// A row number is meaningful only in the list produced by this generation.
/// The server's device identifier remains private to the account service.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) struct Choice {
    pub(super) generation: u64,
    pub(super) index: Option<usize>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Dialog {
    Discard,
    Remove(Choice),
}

#[derive(Default)]
pub(super) enum Devices {
    #[default]
    Idle,
    Ready(Vec<Device>),
    Failed(Problem),
}

impl Devices {
    fn target(&self, choice: Choice, generation: u64) -> Option<Target> {
        if choice.generation != generation {
            return None;
        }
        let Self::Ready(devices) = self else {
            return None;
        };
        match choice.index {
            Some(index) => devices
                .get(index)
                .filter(|row| !row.current)
                .cloned()
                .map(Target::One),
            None => devices
                .iter()
                .any(|row| !row.current)
                .then_some(Target::Others),
        }
    }
}

#[derive(Default)]
pub(super) struct State {
    owner: Option<AccountId>,
    pub(super) form: Form,
    pub(super) dialog: Option<Dialog>,
    pub(super) devices: Devices,
    pub(super) loading: Option<&'static str>,
    listeners: Vec<Subscription>,
}

impl State {
    pub(super) fn exit(&mut self) {
        *self = Self::default();
    }

    fn back(&mut self) -> bool {
        if matches!(self.form, Form::Password(_)) {
            self.dialog = None;
            self.form = Form::Security;
            self.listeners.clear();
            false
        } else {
            self.exit();
            true
        }
    }
}

impl Panel {
    /// Closing the window, changing pages and Back share the same discard
    /// prompt. Only its explicit destructive button may dispose of the draft.
    pub(super) fn guard_personal_exit(&mut self, cx: &mut Context<Desk>) -> bool {
        if self.page != Screen::Personal {
            return false;
        }
        if self.busy || self.personal.dialog == Some(Dialog::Discard) {
            return true;
        }
        if !self.personal.form.dirty(cx) {
            return false;
        }
        self.notice = None;
        self.personal.dialog = Some(Dialog::Discard);
        cx.notify();
        true
    }

    fn personal_back(&mut self) {
        if self.personal.back() {
            self.page = Screen::Profile;
        }
        self.notice = None;
    }

    fn expire_personal(&mut self, message: &'static str, w: &mut Window, cx: &mut Context<Desk>) {
        self.session = None;
        self.flow.sign_out();
        self.reset_form(Screen::Login, w, cx);
        self.notice = Some(message);
    }

    fn personal_command(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) -> Result<Option<Request>, Problem> {
        use self::Action::*;
        if let Some(dialog) = self.personal.dialog {
            match (dialog, action) {
                (_, Back) => {
                    self.personal.dialog = None;
                    if self.editable() {
                        self.personal.form.focus(w, cx);
                    }
                }
                (Dialog::Discard, Discard) => self.personal_back(),
                (Dialog::Remove(expected), Confirm(choice))
                    if expected == choice && self.realm == Realm::Xingmang =>
                {
                    self.personal.dialog = None;
                    let target = self
                        .personal
                        .devices
                        .target(choice, self.generation)
                        .ok_or(Failure::Stale)?;
                    return Ok(Some(Request::Remove(target)));
                }
                _ => {}
            }
            return Ok(None);
        }
        if action == Back {
            if !self.guard_personal_exit(cx) {
                self.personal_back();
            }
            return Ok(None);
        }
        if action == FillExample && !self.online && !self.editable() {
            self.personal.form.example(w, cx);
            return Ok(None);
        }
        let job = match (&self.personal.form, action) {
            (Form::Display { reload: None, .. }, SaveName) => {
                Request::Display(self.personal.form.name(cx)?)
            }
            (
                Form::Display {
                    reload: Some(_), ..
                },
                ReloadProfile,
            ) => Request::Reload,
            (Form::Security, Password) => {
                self.personal
                    .edit(Form::password(self.realm, w, cx), self.editable(), w, cx);
                return Ok(None);
            }
            (Form::Password(_), ChangePassword) => {
                let fields = self.personal.form.credentials(self.realm, cx)?;
                // Replace the entities and their undo buffers before dispatch.
                self.personal
                    .edit(Form::password(self.realm, w, cx), false, w, cx);
                Request::Password(fields)
            }
            (Form::Security, RefreshDevices) if self.realm == Realm::Xingmang => Request::Devices,
            (Form::Security, Remove(choice)) if self.realm == Realm::Xingmang => {
                if self
                    .personal
                    .devices
                    .target(choice, self.generation)
                    .is_some()
                {
                    self.personal.dialog = Some(Dialog::Remove(choice));
                }
                return Ok(None);
            }
            _ => return Ok(None),
        };
        Ok(Some(job))
    }
}

impl Desk {
    pub(super) fn personal_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        if a.busy || a.closing || a.ask || a.personal.loading.is_some() {
            return Ok(());
        }
        let opening = matches!(action, Action::Open | Action::Security);
        if !matches!(
            (a.page, opening),
            (Screen::Profile, true) | (Screen::Personal, false)
        ) {
            return Ok(());
        }
        let Some(session) = a
            .session
            .as_ref()
            .filter(|session| !session.expired() && session.profile().account.realm() == a.realm)
        else {
            a.expire_personal(Failure::SessionLost.message(), w, cx);
            self.sync_after_account_switch(w, cx);
            return Ok(());
        };
        let owner = session.profile().account;
        let request = if opening {
            let draft = (action == Action::Open).then(|| Form::display(session, w, cx));
            a.personal.exit();
            a.personal.owner = Some(owner);
            a.page = Screen::Personal;
            if let Some(form) = draft {
                a.personal.edit(form, a.editable(), w, cx);
                return Ok(());
            }
            if a.realm == Realm::Legacy {
                return Ok(());
            }
            Request::Devices
        } else {
            if a.personal.owner != Some(owner) {
                a.personal.exit();
                a.page = Screen::Profile;
                return Err(Failure::Stale);
            }
            match a.personal_command(action, w, cx) {
                Ok(Some(job)) => job,
                Ok(None) => return Ok(()),
                Err(reason) => {
                    a.notice = Some(reason.message());
                    return Ok(());
                }
            }
        };
        let session = a.session.take().ok_or(Failure::SessionLost)?;
        a.personal.loading = Some(request.label());
        if matches!(request, Request::Devices | Request::Remove(_)) {
            // An old row may never be actionable again after a reload starts.
            a.personal.devices = Devices::Idle;
        }
        self.run_account(
            jobs::Job::Personal(Box::new(Job { session, request })),
            w,
            cx,
        );
        Ok(())
    }
}
