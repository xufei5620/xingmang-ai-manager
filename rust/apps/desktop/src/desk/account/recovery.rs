//! The signed-out recovery form owns only this window's current attempt.
//! Public mail and reset tickets belong to account-core, while live login
//! continuations belong to account-service. Never start a request on entry.
use super::*;
use xingmang_account_core::{
    Confirmation, RecoveryStep, ResetError, normalize_login_identifier, recovery_email,
    validate_new_password,
};
use xingmang_account_service::recovery::{
    Error, Outcome, RECOVERY_ORIGIN, RecoveryMail, TemporaryPassword,
};

mod input;
mod reply;
mod work;
pub(super) use work::{Completion, Job};

#[cfg(test)]
mod tests;

// Pinned to renderer-v2/features/auth/state.ts and the relay site external URL list.
// Never use a pasted URL, mail address or selected relay line as the target.
pub(super) const LEGACY_WEBSITE: &str = "https://api.solov.cc";

pub(super) fn legacy_website(realm: Realm, online: bool) -> Option<&'static str> {
    (cfg!(all(
        feature = "online-account",
        feature = "legacy-account",
        not(any(test, feature = "ui-tests"))
    )) && realm == Realm::Legacy
        && online)
        .then_some(LEGACY_WEBSITE)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Action {
    Open,
    VisitLegacy,
    Send,
    Reset,
    Choose,
    UseTemporary,
    Reveal,
    Copy,
    LoginTemporary,
    Continue,
    Backup,
    Verify,
    EditEmail,
    RequestExit,
    Discard,
    Back,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Stage {
    Website,
    Email,
    Code,
    Password,
    Temporary,
    SignedIn,
    Factor,
    ConfirmExit,
}

impl Stage {
    fn entry(realm: Realm) -> Self {
        match realm {
            Realm::Legacy => Self::Website,
            Realm::Xingmang => Self::Email,
        }
    }

    fn permits(self, realm: Realm, action: Action) -> bool {
        use self::Action::*;
        if realm == Realm::Legacy {
            return self == Self::Website && matches!(action, VisitLegacy | Back);
        }
        match self {
            Self::Website => false,
            Self::Email => matches!(action, Send | Back),
            Self::Code => matches!(action, Send | Reset | EditEmail | Back),
            // Reset already invalidated the old password. Do not throw away the
            // only remaining sign-in option when the user presses Escape.
            Self::Password => matches!(action, Choose | UseTemporary | RequestExit),
            Self::Temporary => matches!(action, LoginTemporary | Reveal | Copy | RequestExit),
            Self::SignedIn => matches!(action, Continue | Reveal | Copy | Back),
            Self::Factor => matches!(action, Verify | Backup | Back),
            Self::ConfirmExit => matches!(action, Discard | Back),
        }
    }
}

pub(super) struct State {
    pub(super) stage: Stage,
    pub(super) email: Entity<InputState>,
    pub(super) token: Entity<InputState>,
    pub(super) password: Entity<InputState>,
    pub(super) confirm: Entity<InputState>,
    pub(super) factor: Entity<InputState>,
    pub(super) display: Option<Entity<InputState>>,
    pub(super) backup: bool,
    listeners: Vec<Subscription>,
    address: Secret,
    mail: Option<RecoveryMail>,
    temp: Option<TemporaryPassword>,
    signed_in: Option<Session>,
    factor_from: Stage,
    exit_from: Option<Stage>,
    timer: Option<Task<()>>,
}

impl State {
    pub(super) fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let mut s = Self {
            stage: Stage::Email,
            email: input::editor(false, 1024, "", "注册时绑定的邮箱", w, cx),
            token: input::editor(true, 8192, "", "邮件里的重置码或完整链接", w, cx),
            password: input::editor(true, 256, "", "新密码，8 至 20 位", w, cx),
            confirm: input::editor(true, 256, "", "再次输入新密码", w, cx),
            factor: input::editor(true, 2048, "", "6 位数字", w, cx),
            display: None,
            backup: false,
            listeners: Vec::new(),
            address: Secret::default(),
            mail: None,
            temp: None,
            signed_in: None,
            factor_from: Stage::Password,
            exit_from: None,
            timer: None,
        };
        s.subscribe(w, cx);
        s
    }

    pub(super) fn address(&self) -> &str {
        &self.address
    }

    fn edit_address(&mut self, w: &mut Window, cx: &mut Context<Desk>) {
        self.discard_edits(w, cx);
        self.stage = Stage::Email;
        self.mail = None;
        self.email = input::editor(false, 1024, &self.address, "注册时绑定的邮箱", w, cx);
        self.subscribe(w, cx);
    }
}

fn password_error(password: &str, confirm: &str) -> Option<&'static str> {
    let confirmation = if confirm.is_empty() {
        Confirmation::Empty
    } else if password == confirm {
        Confirmation::Matches
    } else {
        Confirmation::Different
    };
    validate_new_password(password.encode_utf16().count(), confirmation)
        .first()
        .map(|e| e.message())
}

impl Panel {
    /// The window, the welcome button and navigation can all request an exit.
    /// A repeated request never counts as consent to discard a password.
    pub(super) fn guard_recovery_exit(&mut self, cx: &mut Context<Desk>) -> bool {
        if self.recovery.temp.is_none() || self.realm != Realm::Xingmang {
            return false;
        }
        if matches!(self.page, Screen::Legal(_)) && self.previous == Screen::Recovery {
            self.page = Screen::Recovery;
            self.clear_document();
        }
        if self.page != Screen::Recovery {
            return false;
        }
        if self.recovery.stage != Stage::ConfirmExit {
            self.recovery.exit_from = Some(self.recovery.stage);
            self.recovery.display = None;
            self.recovery.stage = Stage::ConfirmExit;
            self.notice = None;
            cx.notify();
        }
        true
    }

    pub(super) fn recovery_countdown(&self) -> u64 {
        self.mail.remaining(MailPurpose::Recovery, self.now())
    }

    fn watch_recovery(&mut self, w: &mut Window, cx: &mut Context<Desk>) {
        if self.recovery_countdown() == 0 {
            return;
        }
        // Replace the handle on resend. Dropping the form cancels paint ticks,
        // while MailFlow keeps the actual monotonic deadline across reopen.
        self.recovery.timer = Some(cx.spawn_in(w, async move |this, c| {
            loop {
                c.background_executor().timer(Duration::from_secs(1)).await;
                let tick = this.update_in(c, |desk, _, cx| {
                    let a = &desk.account;
                    if a.page != Screen::Recovery || desk.nav.page() != Page::Account {
                        return false;
                    }
                    cx.notify();
                    a.recovery_countdown() > 0
                });
                if !matches!(tick, Ok(true)) {
                    break;
                }
            }
        }));
    }

    fn open_recovery(&mut self, w: &mut Window, cx: &mut Context<Desk>) {
        let agreed = self.agreed;
        let address = if self.realm == Realm::Xingmang {
            recovery_email(&self.field(&self.fields.login, SAMPLE_EMAIL, cx))
        } else {
            None
        };
        self.reset_form(Screen::Recovery, w, cx);
        self.recovery.stage = Stage::entry(self.realm);
        self.agreed = agreed;
        if let Some(address) = address
            && self.editable()
        {
            self.recovery.email = input::editor(false, 1024, &address, "注册时绑定的邮箱", w, cx);
            self.recovery.subscribe(w, cx);
        }
        self.watch_recovery(w, cx);
    }

    fn return_to_login(
        &mut self,
        password: Option<Secret>,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) {
        let address = if self.recovery.stage == Stage::Email {
            recovery_email(&self.field(&self.recovery.email, SAMPLE_EMAIL, cx)).unwrap_or_default()
        } else {
            std::mem::take(&mut *self.recovery.address)
        };
        let agreed = self.agreed;
        self.reset_form(Screen::Login, w, cx);
        self.agreed = agreed;
        if self.editable() {
            self.fields
                .login
                .update(cx, |f, c| f.set_value(address, w, c));
            if let Some(mut password) = password {
                self.fields
                    .password
                    .update(cx, |f, c| f.set_value(std::mem::take(&mut *password), w, c));
            }
        }
    }

    fn recovery_job(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) -> Result<Option<Job>, Failure> {
        use self::Action::*;
        let stage = self.recovery.stage;
        let job = match action {
            Send => {
                let address = if stage == Stage::Code {
                    self.recovery.address.clone()
                } else {
                    Secret::new(normalize_email(&self.field(
                        &self.recovery.email,
                        SAMPLE_EMAIL,
                        cx,
                    )))
                };
                match self.mail.begin_recovery(self.realm, &address, self.now())? {
                    MailAction::Send(ticket) => Job::Mail(ticket, address),
                    MailAction::CoolingDown(_) => {
                        self.notice = Some("请等待倒计时结束后再发送重置邮件。");
                        return Ok(None);
                    }
                    MailAction::CheckSpelling => return Err(Failure::InvalidRecoveryEmail),
                }
            }
            Reset => {
                let RecoveryStep::Code(delivery) = self.mail.recovery_step() else {
                    return Err(Failure::Stale);
                };
                let token = Secret::new(self.field(&self.recovery.token, "sample-reset", cx));
                let ticket = match self.mail.begin_reset(delivery, &token, RECOVERY_ORIGIN) {
                    Ok(ticket) => ticket,
                    Err(ResetError::Failure(e)) => return Err(e),
                    Err(ResetError::Input(e)) => {
                        self.notice = Some(e.message());
                        return Ok(None);
                    }
                };
                let mail = self.recovery.mail.take().ok_or(Failure::Stale)?;
                self.recovery.discard_edits(w, cx);
                Job::Reset(ticket, mail, token)
            }
            Choose | LoginTemporary => {
                let chosen = if action == Choose {
                    let password =
                        Secret::new(self.field(&self.recovery.password, "preview-new", cx));
                    let confirmation =
                        Secret::new(self.field(&self.recovery.confirm, "preview-new", cx));
                    if let Some(message) = password_error(&password, &confirmation) {
                        self.notice = Some(message);
                        return Ok(None);
                    }
                    Some((password, confirmation))
                } else {
                    None
                };
                if !self.agreed {
                    self.notice = Some("登录前请先阅读并同意用户协议和隐私政策。");
                    return Ok(None);
                }
                self.recovery.factor_from = stage;
                self.recovery.backup = false;
                self.recovery.discard_edits(w, cx);
                let temp = self.recovery.temp.take().ok_or(Failure::Stale)?;
                Job::Login(temp, chosen, self.agreed)
            }
            Verify => {
                let backup = self.recovery.backup;
                let code = Secret::new(self.field(
                    &self.recovery.factor,
                    if backup { "sample-backup" } else { "123456" },
                    cx,
                ));
                let temp = self.recovery.temp.as_ref().ok_or(Failure::Stale)?;
                if !temp.factor_pending() {
                    self.leave_recovery_factor(w, cx);
                    return Err(Failure::FactorExpired);
                }
                FactorCode::parse(&code, backup)?;
                self.recovery.discard_edits(w, cx);
                let temp = self.recovery.temp.take().ok_or(Failure::Stale)?;
                Job::Verify(temp, code, backup)
            }
            Continue | Back if stage == Stage::SignedIn => {
                self.recovery.display = None;
                Job::Continue(self.recovery.signed_in.take().ok_or(Failure::Stale)?)
            }
            _ => return Ok(None),
        };
        Ok(Some(job))
    }

    fn leave_recovery_factor(&mut self, w: &mut Window, cx: &mut Context<Desk>) {
        if let Some(temp) = &mut self.recovery.temp {
            temp.cancel_factor();
        }
        self.recovery.backup = false;
        self.recovery.discard_edits(w, cx);
        self.recovery.stage = self.recovery.factor_from;
    }
}

impl Desk {
    pub(super) fn recovery_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        if a.busy || a.ask || a.session.is_some() {
            return Ok(());
        }
        if action == Action::Open && a.page == Screen::Login {
            a.open_recovery(w, cx);
            self.focus_recovery_input(w, cx);
            return Ok(());
        }
        if a.page != Screen::Recovery || !a.recovery.stage.permits(a.realm, action) {
            return Ok(());
        }
        match action {
            Action::VisitLegacy => {
                if let Some(website) = legacy_website(a.realm, a.online) {
                    cx.open_url(website);
                }
                return Ok(());
            }
            Action::RequestExit => {
                a.guard_recovery_exit(cx);
                return Ok(());
            }
            Action::Discard => {
                let pending = a.recovery.signed_in.take();
                a.reset_form(Screen::Login, w, cx);
                if let Some(session) = pending {
                    self.run_account(jobs::Job::Logout(session), w, cx);
                }
                return Ok(());
            }
            Action::Back if a.recovery.stage == Stage::ConfirmExit => {
                a.recovery.stage = a.recovery.exit_from.take().ok_or(Failure::Stale)?;
            }
            Action::EditEmail => {
                a.mail.restart_recovery();
                a.recovery.edit_address(w, cx);
            }
            Action::Back if a.recovery.stage == Stage::Factor => a.leave_recovery_factor(w, cx),
            Action::Back if a.recovery.stage != Stage::SignedIn => a.return_to_login(None, w, cx),
            Action::UseTemporary => {
                a.recovery.discard_edits(w, cx);
                a.recovery.stage = Stage::Temporary;
            }
            Action::Reveal | Action::Copy => {
                let select = action == Action::Copy;
                a.recovery.show(select, w, cx)?;
                if select {
                    a.notice = Some("临时密码已选中，请手动复制。使用后请清空剪贴板。");
                }
                return Ok(());
            }
            Action::Backup => {
                a.recovery.backup = !a.recovery.backup;
                a.recovery.discard_edits(w, cx);
            }
            _ => {
                if let Some(job) = a.recovery_job(action, w, cx)? {
                    self.run_account(jobs::Job::Recovery(Box::new(job)), w, cx);
                    return Ok(());
                }
            }
        }
        self.focus_recovery_input(w, cx);
        Ok(())
    }
}
