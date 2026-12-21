//! An account belongs to this workbench window. Live calls require an explicit
//! build option. The UI harness always chooses the memory-only transport.
use super::*;
use std::time::{Duration, Instant};
use xingmang_account_core::{
    Alias, FactorCode, Failure, LoginAction, LoginFlow, LoginInput, LoginReply, MailAction,
    MailFlow, MailPurpose, Package, Realm, RegistrationAction, RegistrationError, RegistrationFlow,
    RegistrationInput, RegistrationPolicy, RegistrationStatus, SpellingCheck, Storage, Ticket,
    normalize_email,
};
use xingmang_account_service::{
    Balance, Client, Legal, Login, Profile, SecondStep, Session, Signup,
};
use zeroize::Zeroizing;

mod actions;
mod billing;
pub(super) use billing::{Action as BillingAction, wallet};
pub(in crate::desk) mod checkout;
mod document;
pub(in crate::desk) mod invite;
mod jobs;
mod keys;
pub(super) use keys::Action as KeysAction;
pub(in crate::desk) mod orders;
mod personal;
pub(in crate::desk) mod plans;
pub(in crate::desk) mod prices;
#[cfg(feature = "ui-tests")]
pub(super) mod probe;
mod receipt;
pub(in crate::desk) mod recovery;
pub(in crate::desk) mod switcher;
pub(in crate::desk) mod tasks;
pub(in crate::desk) mod topup;
mod view;
mod wallet;
use jobs::Job;
use wallet::WalletTab;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Screen {
    Login,
    Register,
    Recovery,
    Factor,
    Profile,
    Invite,
    Wallet,
    Personal,
    Switcher,
    Billing,
    Keys,
    Legal(Legal),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Do {
    Login,
    Register,
    OpenLogin,
    OpenRegister,
    Recovery(recovery::Action),
    Personal(personal::Action),
    Switch(switcher::Action),
    SendCode,
    ReloadPolicy,
    Agree,
    Confirm,
    Decline,
    Backup,
    Verify,
    Logout,
    Legal(Legal),
    DocPage(usize),
    Return,
    Refresh,
    RetryDoc,
    Billing(billing::Action),
    Prices(prices::Action),
    Tasks(tasks::Action),
    Wallet,
    WalletBack,
    Invite(invite::Action),
    Topup(topup::Action),
    Plans(plans::Action),
    Orders(orders::Action),
    Checkout(checkout::Action),
    Keys(keys::Action),
    CopyRequest,
}

const SAMPLE_EMAIL: &str = "preview@example.test";
type Secret = Zeroizing<String>;

struct Fields {
    login: Entity<InputState>,
    password: Entity<InputState>,
    email: Entity<InputState>,
    username: Entity<InputState>,
    code: Entity<InputState>,
    invite: Entity<InputState>,
    factor: Entity<InputState>,
    _listeners: Vec<Subscription>,
}

impl Fields {
    fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let mut field = |secret, limit: usize| {
            cx.new(|c| {
                InputState::new(w, c)
                    .masked(secret)
                    .validate(move |s, _| s.len() <= limit && !s.chars().any(char::is_control))
            })
        };
        let login = field(false, 1024);
        let password = field(true, 16 * 1024);
        let email = field(false, 1024);
        let username = field(false, 256);
        let code = field(true, 256);
        let invite = field(false, 1024);
        let factor = field(true, 2048);
        let mut listeners = Vec::new();
        for input in [
            &login, &password, &email, &username, &code, &invite, &factor,
        ] {
            listeners.push(cx.subscribe_in(input, w, |desk, changed, event, w, cx| {
                let a = &mut desk.account;
                if a.busy
                    || a.ask
                    || !a.editable()
                    || desk.nav.page() != Page::Account
                    || changed.read(cx).is_composing()
                    || desk.command.active.is_some()
                {
                    return;
                }
                match event {
                    InputEvent::PressEnter { .. } => {
                        let cmd = match a.page {
                            Screen::Login => Do::Login,
                            Screen::Register => Do::Register,
                            Screen::Factor => Do::Verify,
                            _ => return,
                        };
                        desk.account_do(cmd, w, cx);
                    }
                    InputEvent::Change => {
                        a.notice = None;
                        if *changed == a.fields.email {
                            a.email_rev = a.email_rev.wrapping_add(1);
                            let address = changed.read(cx).value();
                            if let Some(name) = a.signup.username_for_email(&address) {
                                a.fields.username.update(cx, |f, c| f.set_value(name, w, c));
                            }
                        } else if *changed == a.fields.username {
                            a.signup.username_edited(&changed.read(cx).value());
                        } else if *changed == a.fields.login {
                            a.login_rev = a.login_rev.wrapping_add(1);
                        }
                        cx.notify();
                    }
                    _ => {}
                }
            }));
        }
        Self {
            login,
            password,
            email,
            username,
            code,
            invite,
            factor,
            _listeners: listeners,
        }
    }

    fn inputs(&self) -> [&Entity<InputState>; 7] {
        [
            &self.login,
            &self.password,
            &self.email,
            &self.username,
            &self.code,
            &self.invite,
            &self.factor,
        ]
    }
}

pub(super) struct Panel {
    pub(super) page: Screen,
    previous: Screen,
    client: Client,
    online: bool,
    #[cfg(feature = "ui-tests")]
    probe_inputs: bool,
    expiry_timer: Option<Task<()>>,
    realm: Realm,
    fields: Fields,
    recovery: recovery::State,
    personal: personal::State,
    switcher: switcher::State,
    pub(super) agreed: bool,
    pub(super) ask: bool,
    consent: Option<Ticket>,
    backup: bool,
    pub(super) busy: bool,
    closing: bool,
    pub(super) notice: Option<&'static str>,
    policy: Option<RegistrationPolicy>,
    document: Vec<String>,
    doc_page: usize,
    started: Instant,
    mail: MailFlow,
    spelling: SpellingCheck,
    flow: LoginFlow,
    signup: RegistrationFlow,
    session: Option<Session>,
    // This marker only identifies a workbench login. It never grants
    // permission to use a credential, and survives a profile refresh.
    identity: Option<(xingmang_account_service::ProfileWatch, Arc<()>)>,
    step: Option<SecondStep>,
    login_rev: u64,
    email_rev: u64,
    generation: u64,
    profile_stamp: Arc<()>,
    billing: billing::Billing,
    prices: prices::State,
    tasks: tasks::State,
    wallet_tab: WalletTab,
    invite: invite::State,
    topup: topup::State,
    plans: plans::State,
    orders: orders::State,
    checkout: checkout::State,
    keys: keys::State,
}

impl Panel {
    pub(super) fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let realm = if cfg!(feature = "legacy-account") {
            Realm::Legacy
        } else {
            Realm::Xingmang
        };
        #[cfg(all(feature = "online-account", not(any(feature = "ui-tests", test))))]
        let client = Client::connected(realm, xingmang_route_policy::Line::preferred(realm));
        #[cfg(not(all(feature = "online-account", not(any(feature = "ui-tests", test)))))]
        let client = Client::sample(realm);
        let online = cfg!(all(
            feature = "online-account",
            not(any(feature = "ui-tests", test))
        ));
        let package = Package::Bound(realm);
        Self {
            #[cfg(feature = "ui-tests")]
            probe_inputs: false,
            expiry_timer: None,
            realm,
            client,
            online,
            fields: Fields::new(w, cx),
            recovery: recovery::State::new(w, cx),
            personal: personal::State::default(),
            switcher: switcher::State::default(),
            page: Screen::Login,
            previous: Screen::Login,
            agreed: false,
            ask: false,
            consent: None,
            backup: false,
            busy: false,
            closing: false,
            notice: None,
            policy: None,
            document: Vec::new(),
            doc_page: 0,
            started: Instant::now(),
            mail: MailFlow::new(package),
            spelling: SpellingCheck::default(),
            flow: LoginFlow::new(package, Storage::SessionOnly),
            signup: RegistrationFlow::new(package),
            session: None,
            identity: None,
            step: None,
            login_rev: 0,
            email_rev: 0,
            generation: 0,
            profile_stamp: Arc::new(()),
            billing: billing::Billing::default(),
            prices: Default::default(),
            tasks: Default::default(),
            wallet_tab: Default::default(),
            invite: Default::default(),
            topup: Default::default(),
            plans: Default::default(),
            orders: Default::default(),
            checkout: Default::default(),
            keys: keys::State::default(),
        }
    }

    fn editable(&self) -> bool {
        #[cfg(feature = "ui-tests")]
        {
            self.probe_inputs
        }
        #[cfg(not(feature = "ui-tests"))]
        {
            self.online
        }
    }
    pub(super) fn composing(&self, cx: &App) -> bool {
        self.billing.composing(cx)
            || self.prices.composing(cx)
            || self.tasks.composing(cx)
            || (self.page == Screen::Invite && self.invite.composing(cx))
            || (self.page == Screen::Wallet && self.wallet_composing(cx))
            || self.keys.composing(cx)
            || self.personal.composing(cx)
            || (self.page == Screen::Recovery && self.recovery.composing(cx))
            || (self.editable()
                && self
                    .fields
                    .inputs()
                    .iter()
                    .any(|f| f.read(cx).is_composing()))
    }
    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.billing.editing(w, cx)
            || self.prices.editing(w, cx)
            || self.tasks.editing(w, cx)
            || (self.page == Screen::Invite && self.invite.editing(w, cx))
            || (self.page == Screen::Wallet && self.wallet_editing(w, cx))
            || self.keys.editing(w, cx)
            || self.personal.editing(w, cx)
            || (self.page == Screen::Recovery && self.recovery.editing(w, cx))
            || (self.editable()
                && self
                    .fields
                    .inputs()
                    .iter()
                    .any(|f| f.read(cx).focus_handle(cx).is_focused(w)))
    }
    fn now(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }
    pub(super) fn countdown(&self) -> u64 {
        self.mail.remaining(MailPurpose::Registration, self.now())
    }
    pub(super) fn installation(
        &self,
    ) -> Option<(
        xingmang_account_service::installation::Installation,
        u64,
        bool,
    )> {
        let session = self.session.as_ref()?;
        if self.busy {
            return None;
        }
        Some((session.installation().ok()?, self.generation, self.online))
    }

    pub(super) fn profile_stamp(&self) -> std::sync::Weak<()> {
        Arc::downgrade(&self.profile_stamp)
    }
    pub(super) fn tool_client(&self) -> Client {
        self.client.clone()
    }

    pub(super) fn set_idle_line(&mut self, line: xingmang_route_policy::Line) -> bool {
        if self.busy
            || self.session.is_some()
            || self.step.is_some()
            || self.page != Screen::Login
            || self.ask
            || self.closing
        {
            return false;
        }
        #[cfg(all(feature = "online-account", not(any(feature = "ui-tests", test))))]
        {
            self.client = Client::connected(self.realm, line);
        }
        #[cfg(not(all(feature = "online-account", not(any(feature = "ui-tests", test)))))]
        {
            self.client = Client::sample_on_line(self.realm, line);
        }
        true
    }

    pub(super) fn chat_service(&self) -> Option<xingmang_account_service::chat::Chat> {
        if !self.connected() || self.closing || self.busy {
            return None;
        }
        self.session.as_ref()?.chat().ok()
    }

    pub(super) fn connected(&self) -> bool {
        self.online
    }

    pub(super) fn announcement_session(&self) -> Option<&Session> {
        self.session
            .as_ref()
            .filter(|s| !self.closing && !s.expired())
    }

    pub(super) fn reset_invite(&mut self) {
        self.invite.exit();
    }

    pub(super) fn profile(&self) -> Option<&Profile> {
        self.session
            .as_ref()
            .filter(|s| !s.expired())
            .map(Session::profile)
    }
    fn field(&self, input: &Entity<InputState>, example: &str, cx: &App) -> String {
        if self.editable() {
            input.read(cx).value().to_string()
        } else {
            example.to_owned()
        }
    }
    fn pass(&self, cx: &App) -> Secret {
        Secret::new(self.field(&self.fields.password, "sample-only", cx))
    }

    fn clear_document(&mut self) {
        self.previous = Screen::Login;
        self.document.clear();
        self.doc_page = 0;
    }

    fn check_document_session(
        &mut self,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) -> Result<(), Failure> {
        if self.previous == Screen::Profile && self.profile().is_none() {
            // A document can finish after expiry, before the timer wakes up.
            self.session = None;
            self.flow.sign_out();
            self.reset_form(Screen::Login, w, cx);
            return Err(Failure::SessionLost);
        }
        Ok(())
    }

    fn close_document(&mut self, leaving: bool, w: &mut Window, cx: &mut Context<Desk>) {
        if let Err(error) = self.check_document_session(w, cx) {
            self.notice = Some(error.message());
        } else if let Some(page) = document::return_page(self.previous, leaving) {
            self.page = page;
            self.clear_document();
            self.notice = None;
        } else {
            // Leaving an anonymous form must also discard its input undo buffers.
            self.reset_form(Screen::Login, w, cx);
        }
    }

    fn reset_usage(&mut self) {
        self.billing = billing::Billing::default();
        self.prices = Default::default();
        self.tasks = Default::default();
    }

    fn reset_form(&mut self, page: Screen, w: &mut Window, cx: &mut Context<Desk>) {
        // New input entities also discard their undo buffers. A set_value("")
        // alone must not leave a previous user's secret recoverable via Undo.
        self.fields = Fields::new(w, cx);
        self.recovery = recovery::State::new(w, cx);
        self.personal.exit();
        if page == Screen::Login {
            self.switcher = switcher::State::default();
            self.flow = LoginFlow::new(Package::Bound(self.realm), Storage::SessionOnly);
        } else {
            self.switcher.dismiss();
        }
        self.mail.restart_recovery();
        self.page = page;
        self.generation = self.generation.wrapping_add(1);
        self.profile_stamp = Arc::new(());
        self.expiry_timer = None;
        self.identity = None;
        self.reset_usage();
        self.reset_wallet();
        self.reset_invite();
        self.keys = keys::State::default();
        self.step = None;
        self.backup = false;
        self.ask = false;
        self.agreed = false;
        self.consent = None;
        self.notice = None;
        self.policy = None;
        self.clear_document();
        self.spelling = SpellingCheck::default();
        self.flow.cancel();
        self.signup = RegistrationFlow::new(Package::Bound(self.realm));
        self.login_rev = self.login_rev.wrapping_add(1);
        self.email_rev = self.email_rev.wrapping_add(1);
    }

    fn email_alias(&self) -> Alias {
        Alias(self.email_rev)
    }
    fn login_alias(&self) -> Alias {
        Alias(self.login_rev)
    }
}

impl Desk {
    pub(crate) fn canvas_session(
        &self,
    ) -> Option<(xingmang_account_core::AccountId, std::sync::Weak<()>)> {
        if !self.account.connected() || self.account.closing {
            return None;
        }
        let (watch, marker) = self.account.identity.as_ref()?;
        Some((watch.current()?, Arc::downgrade(marker)))
    }

    pub(super) fn account_close(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.account.busy {
            self.notice = Some("账号操作完成后再关闭工作台");
            cx.notify();
            return false;
        }
        if self.account.guard_recovery_exit(cx) || self.account.guard_personal_exit(cx) {
            return false;
        }
        if self.account.session.is_some() && self.account.online {
            self.account.closing = true;
            self.start_logout(w, cx);
            return false;
        }
        true
    }

    pub(super) fn leave_account(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.account.busy {
            self.notice = Some("请等待本次账号操作完成");
            cx.notify();
            return false;
        }
        if self.account.guard_recovery_exit(cx) || self.account.guard_personal_exit(cx) {
            return false;
        }
        match self.account.page {
            Screen::Legal(_) => self.account.close_document(true, w, cx),
            Screen::Switcher => self.close_switcher(),
            Screen::Personal => {
                self.account.personal.exit();
                self.account.page = Screen::Profile;
                self.account.notice = None;
            }
            Screen::Keys => {
                self.account.keys.exit();
                self.account.page = Screen::Profile;
                self.account.notice = None;
            }
            Screen::Billing => {
                self.account.billing.exit();
                self.account.prices.exit();
                self.account.tasks.exit();
                self.account.page = Screen::Profile;
                self.account.notice = None;
            }
            Screen::Wallet => self.leave_wallet(w, cx),
            Screen::Invite => {
                self.account.reset_invite();
                self.account.page = Screen::Profile;
                self.account.notice = None;
            }
            Screen::Profile => {}
            _ => self.account.reset_form(Screen::Login, w, cx),
        }
        true
    }

    pub(super) fn account_back(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        let do_it = match self.account.page {
            Screen::Legal(_) => Do::Return,
            Screen::Wallet => self
                .account
                .checkout
                .close_action()
                .map_or(Do::WalletBack, Do::Checkout),
            Screen::Billing if self.account.prices.groups_open => {
                Do::Prices(prices::Action::Groups)
            }
            Screen::Billing => Do::Billing(billing::Action::Back),
            Screen::Invite => Do::Invite(invite::Action::Back),
            Screen::Keys => Do::Keys(keys::Action::Back),
            Screen::Personal => Do::Personal(personal::Action::Back),
            Screen::Switcher => Do::Switch(switcher::Action::Back),
            Screen::Recovery => Do::Recovery(recovery::Action::Back),
            _ if self.account.ask => Do::Decline,
            Screen::Register | Screen::Factor => Do::OpenLogin,
            _ => return false,
        };
        self.account_do(do_it, w, cx);
        true
    }
}
