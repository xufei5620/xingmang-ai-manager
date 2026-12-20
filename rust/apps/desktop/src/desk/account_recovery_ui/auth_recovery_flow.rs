//! Pure Rust 2024 state machine for account recovery & auth UI transitions (sanitized enums/booleans only).
//! Mirrors `src/renderer-v2/features/auth/AuthFlow.tsx`, `AuthFlow.test.tsx`, `state.ts`, `package-accounts.ts`, `electron/package-site.ts`.
macro_rules! val { ($($i:item)*) => { $(#[derive(Debug, Clone, Copy, PartialEq, Eq)] $i)* }; }
val! {
    pub enum PackageSite { Xm, Api } pub enum AccountSite { Solov, SolovApi } pub enum AuthMode { Login, Register, Recovery }
    pub enum Screen { Login, Register, OfficialRecovery, RecoveryEmail, RecoveryToken, RecoveryChooseNew, RecoveryTempReady, RecoveryTempSignedIn }
    pub enum TwoFactorInput { Totp, Backup } pub enum SecretKind { Login, Temp, New } pub enum RememberOp { Skip, Clear, Save(SecretKind) }
    pub enum AuthFailureKind { Credentials, Code, Taken, Offline, Unreachable, Network, Support, Keychain, Wait, Final, Unknown }
    pub enum Notice { Busy, UseTempHint, TempSignedIn, TempLogin, UnconfirmedPassword, SessionLost, WelcomeBack, PasswordReset, TempAuthenticated }
    pub struct LiveSession { pub authenticated: bool, pub same_account: bool, pub site: Option<AccountSite> }
    pub enum LoginOutcome { Ok, TwoFactor, CredentialsFailed, OtherFailed { browser_auth: bool } } pub enum TwoFactorOutcome { Ok, InvalidCode, Expired }
    enum LoginFlow { Password, RecoverySetNew, RecoveryTemp, ProbeNew { signed_in: bool } } enum Pending { Login(LoginFlow), TwoFactor(LoginFlow), ChangePassword, ContinueTemp, VerifySession(SecretKind, Notice) }
    pub enum Event { ChangeMode(AuthMode), Close, SetRemember(bool), Submit, ResetSent, ResetVerified, ShowTempPassword, SwitchTwoFactor, LoginResult(LoginOutcome), TwoFactorResult(TwoFactorOutcome), ChangePasswordOk, ChangePasswordFailed { kind: AuthFailureKind, live: Option<LiveSession> }, SessionChecked(Option<LiveSession>) }
    pub enum Effect { None, OpenOfficialSite, CallLogin(SecretKind), CallTwoFactor(TwoFactorInput), CallChangePassword, CheckSession, Authenticated { notice: Notice, remember: RememberOp }, Closed }
    pub struct AuthFlowState { pub site: AccountSite, pub screen: Screen, pub remember: bool, pub session_only: bool, pub browser_auth: bool, pub prefill: Option<SecretKind>, pub notice: Option<Notice>, two_factor: Option<(TwoFactorInput, LoginFlow)>, pending: Option<Pending> }
}
pub const fn account_site_for(pkg: PackageSite) -> AccountSite {
    match pkg {
        PackageSite::Xm => AccountSite::Solov,
        PackageSite::Api => AccountSite::SolovApi,
    }
}
pub const fn password_change_outcome_unknown(k: AuthFailureKind) -> bool {
    matches!(
        k,
        AuthFailureKind::Offline
            | AuthFailureKind::Unreachable
            | AuthFailureKind::Network
            | AuthFailureKind::Unknown
    )
}
pub const fn session_matches_login(live: Option<LiveSession>, expected: AccountSite) -> bool {
    matches!(live, Some(s) if s.authenticated && s.same_account && matches!((s.site, expected), (None | Some(AccountSite::Solov), AccountSite::Solov) | (Some(AccountSite::SolovApi), AccountSite::SolovApi)))
}
impl AuthFlowState {
    pub const fn new(pkg: PackageSite, initial: AuthMode, session_only: bool) -> Self {
        let site = account_site_for(pkg);
        Self {
            site,
            screen: Self::screen_for(site, initial),
            remember: false,
            session_only,
            browser_auth: false,
            prefill: None,
            notice: None,
            two_factor: None,
            pending: None,
        }
    }
    const fn screen_for(site: AccountSite, mode: AuthMode) -> Screen {
        match (mode, site) {
            (AuthMode::Register, AccountSite::Solov) => Screen::Register,
            (AuthMode::Recovery, AccountSite::Solov) => Screen::RecoveryEmail,
            (AuthMode::Recovery, AccountSite::SolovApi) => Screen::OfficialRecovery,
            _ => Screen::Login,
        }
    }
    pub const fn busy(&self) -> bool {
        self.pending.is_some()
    }
    pub const fn two_factor_input(&self) -> Option<TwoFactorInput> {
        match self.two_factor {
            Some((i, _)) => Some(i),
            None => None,
        }
    }
    fn leave_2fa(&mut self) {
        self.two_factor = None;
        if self.screen == Screen::Login {
            self.prefill = None;
        }
    }
    fn return_to_login(&mut self, secret: SecretKind, notice: Option<Notice>) {
        self.pending = None;
        self.two_factor = None;
        self.screen = Screen::Login;
        self.prefill = Some(secret);
        self.notice = notice;
    }
    fn start_login(&mut self, flow: LoginFlow, sec: SecretKind) -> Effect {
        self.notice = None;
        self.browser_auth = false;
        self.pending = Some(Pending::Login(flow));
        Effect::CallLogin(sec)
    }
    fn verify(&mut self, s: SecretKind, n: Notice) -> Effect {
        self.pending = Some(Pending::VerifySession(s, n));
        Effect::CheckSession
    }
    fn finish_login(&mut self, flow: LoginFlow) -> Effect {
        match flow {
            LoginFlow::RecoverySetNew => {
                self.pending = Some(Pending::ChangePassword);
                Effect::CallChangePassword
            }
            LoginFlow::Password => self.verify(SecretKind::Login, Notice::WelcomeBack),
            LoginFlow::RecoveryTemp => self.verify(SecretKind::Temp, Notice::TempAuthenticated),
            LoginFlow::ProbeNew { .. } => self.verify(SecretKind::New, Notice::PasswordReset),
        }
    }
    fn complete(&mut self, secret: SecretKind, notice: Notice) -> Effect {
        let remember = if self.session_only {
            RememberOp::Skip
        } else if self.remember {
            RememberOp::Save(secret)
        } else {
            RememberOp::Clear
        };
        self.pending = None;
        self.two_factor = None;
        self.prefill = None;
        self.notice = Some(notice);
        if matches!(
            self.screen,
            Screen::RecoveryChooseNew | Screen::RecoveryTempReady | Screen::RecoveryTempSignedIn
        ) {
            self.screen = Screen::RecoveryEmail;
        }
        Effect::Authenticated { notice, remember }
    }
    pub fn apply(&mut self, event: Event) -> Effect {
        use {
            Effect as Fx, Event as Ev, LoginFlow as F, LoginOutcome as Lo, Notice as N,
            Pending as P, Screen as S, SecretKind as Sk,
        };
        let solov = self.site == AccountSite::Solov;
        match (event, self.pending) {
            (Ev::Close, Some(_)) => {
                if self.two_factor.is_none() {
                    self.notice = Some(N::Busy);
                }
                Fx::None
            }
            (Ev::SetRemember(v), None) => {
                self.remember = v;
                Fx::None
            }
            (Ev::ChangeMode(m), None) if m != AuthMode::Register || solov => {
                self.screen = Self::screen_for(self.site, m);
                self.two_factor = None;
                self.browser_auth = false;
                self.notice = None;
                self.prefill = None;
                if m == AuthMode::Register {
                    self.remember = false;
                }
                Fx::None
            }
            (Ev::Close, None) if self.two_factor.is_some() => {
                self.leave_2fa();
                self.notice = None;
                Fx::None
            }
            (Ev::Close | Ev::Submit, None)
                if self.two_factor.is_none() && self.screen == S::RecoveryTempSignedIn =>
            {
                self.pending = Some(P::ContinueTemp);
                Fx::CheckSession
            }
            (Ev::Close, None) => {
                self.leave_2fa();
                self.prefill = None;
                self.notice = None;
                if matches!(self.screen, S::RecoveryChooseNew | S::RecoveryTempReady) {
                    self.screen = S::RecoveryEmail;
                }
                Fx::Closed
            }
            (Ev::ResetSent, None)
                if self.two_factor.is_none() && self.screen == S::RecoveryEmail =>
            {
                self.screen = S::RecoveryToken;
                Fx::None
            }
            (Ev::ResetVerified, None)
                if self.two_factor.is_none() && self.screen == S::RecoveryToken =>
            {
                self.screen = S::RecoveryChooseNew;
                Fx::None
            }
            (Ev::ShowTempPassword, None)
                if self.two_factor.is_none() && self.screen == S::RecoveryChooseNew =>
            {
                self.screen = S::RecoveryTempReady;
                self.notice = Some(N::UseTempHint);
                Fx::None
            }
            (Ev::SwitchTwoFactor, None) => {
                if let Some((i, f)) = self.two_factor {
                    self.two_factor = Some((
                        if i == TwoFactorInput::Totp {
                            TwoFactorInput::Backup
                        } else {
                            TwoFactorInput::Totp
                        },
                        f,
                    ));
                }
                Fx::None
            }
            (Ev::Submit, None) => match (self.two_factor, self.screen) {
                (Some((i, f)), _) => {
                    self.pending = Some(P::TwoFactor(f));
                    Fx::CallTwoFactor(i)
                }
                (None, S::OfficialRecovery) => Fx::OpenOfficialSite,
                (None, S::Login) => self.start_login(F::Password, Sk::Login),
                (None, S::RecoveryChooseNew) => self.start_login(F::RecoverySetNew, Sk::Temp),
                (None, S::RecoveryTempReady) => self.start_login(F::RecoveryTemp, Sk::Temp),
                _ => Fx::None,
            },
            (Ev::LoginResult(Lo::Ok), Some(P::Login(f))) => self.finish_login(f),
            (Ev::LoginResult(Lo::TwoFactor), Some(P::Login(f))) if solov => {
                self.pending = None;
                self.two_factor = Some((TwoFactorInput::Totp, f));
                Fx::None
            }
            (Ev::LoginResult(Lo::CredentialsFailed), Some(P::Login(F::ProbeNew { signed_in }))) => {
                self.pending = None;
                self.leave_2fa();
                self.screen = if signed_in {
                    S::RecoveryTempSignedIn
                } else {
                    S::RecoveryTempReady
                };
                self.notice = Some(if signed_in {
                    N::TempSignedIn
                } else {
                    N::TempLogin
                });
                Fx::None
            }
            (Ev::LoginResult(other), Some(P::Login(f))) => {
                self.pending = None;
                self.browser_auth = matches!(
                    other,
                    Lo::TwoFactor | Lo::OtherFailed { browser_auth: true }
                );
                match f {
                    F::Password => {}
                    F::RecoverySetNew => {
                        self.screen = S::RecoveryTempReady;
                        self.notice = Some(N::TempLogin);
                    }
                    F::RecoveryTemp => self.return_to_login(Sk::Temp, None),
                    F::ProbeNew { .. } => {
                        self.return_to_login(Sk::New, Some(N::UnconfirmedPassword))
                    }
                }
                Fx::None
            }
            (Ev::TwoFactorResult(TwoFactorOutcome::InvalidCode), Some(P::TwoFactor(_))) => {
                self.pending = None;
                Fx::None
            }
            (Ev::TwoFactorResult(TwoFactorOutcome::Expired), Some(P::TwoFactor(_))) => {
                self.pending = None;
                self.leave_2fa();
                Fx::None
            }
            (Ev::TwoFactorResult(TwoFactorOutcome::Ok), Some(P::TwoFactor(f))) => {
                self.finish_login(f)
            }
            (Ev::ChangePasswordOk, Some(P::ChangePassword)) => {
                self.verify(Sk::New, N::PasswordReset)
            }
            (Ev::ChangePasswordFailed { kind, live }, Some(P::ChangePassword)) => {
                let signed_in = session_matches_login(live, self.site);
                if signed_in && !password_change_outcome_unknown(kind) {
                    self.pending = None;
                    self.leave_2fa();
                    self.screen = S::RecoveryTempSignedIn;
                    self.notice = Some(N::TempSignedIn);
                    Fx::None
                } else {
                    self.pending = Some(P::Login(F::ProbeNew { signed_in }));
                    Fx::CallLogin(Sk::New)
                }
            }
            (Ev::SessionChecked(live), Some(P::ContinueTemp))
                if !session_matches_login(live, self.site) =>
            {
                self.pending = None;
                self.screen = S::RecoveryTempReady;
                self.notice = Some(N::TempLogin);
                Fx::None
            }
            (Ev::SessionChecked(_), Some(P::ContinueTemp)) => {
                self.complete(Sk::Temp, N::TempAuthenticated)
            }
            (Ev::SessionChecked(live), Some(P::VerifySession(sec, _)))
                if !session_matches_login(live, self.site) =>
            {
                self.return_to_login(sec, Some(N::SessionLost));
                Fx::None
            }
            (Ev::SessionChecked(_), Some(P::VerifySession(sec, n))) => self.complete(sec, n),
            _ => Fx::None,
        }
    }
}
#[cfg(test)]
mod tests {
    use super::{
        AuthFailureKind as Fk, Effect as Fx, Event as Ev, LoginOutcome as Lo, Notice as N,
        RememberOp as R, Screen as S, SecretKind as Sk, *,
    };
    const OK: Option<LiveSession> = Some(LiveSession {
        authenticated: true,
        same_account: true,
        site: Some(AccountSite::Solov),
    });
    fn run(s: &mut AuthFlowState, evs: &[Ev]) -> Fx {
        evs.iter().fold(Fx::None, |_, &e| s.apply(e))
    }
    fn step3(rem: bool) -> AuthFlowState {
        let mut s = AuthFlowState::new(PackageSite::Xm, AuthMode::Recovery, false);
        run(
            &mut s,
            &[Ev::ResetSent, Ev::ResetVerified, Ev::SetRemember(rem)],
        );
        s
    }
    fn at_change(rem: bool) -> AuthFlowState {
        let mut s = step3(rem);
        assert_eq!(
            run(&mut s, &[Ev::Submit, Ev::LoginResult(Lo::Ok)]),
            Fx::CallChangePassword
        );
        s
    }
    fn chg_fail(
        rem: bool,
        kind: Fk,
        live: Option<LiveSession>,
        rest: &[Ev],
    ) -> (AuthFlowState, Fx) {
        let mut s = at_change(rem);
        let fx = s.apply(Ev::ChangePasswordFailed { kind, live });
        let out = if rest.is_empty() {
            fx
        } else {
            run(&mut s, rest)
        };
        (s, out)
    }
    #[test]
    fn site_guards_and_predicates() {
        let mut api = AuthFlowState::new(PackageSite::Api, AuthMode::Register, true);
        assert_eq!(
            (
                api.screen,
                run(
                    &mut api,
                    &[
                        Ev::ChangeMode(AuthMode::Register),
                        Ev::Submit,
                        Ev::LoginResult(Lo::TwoFactor)
                    ]
                ),
                api.two_factor_input(),
                api.browser_auth
            ),
            (S::Login, Fx::None, None, true)
        );
        assert_eq!(
            (
                run(&mut api, &[Ev::ChangeMode(AuthMode::Recovery), Ev::Submit]),
                api.apply(Ev::Close)
            ),
            (Fx::OpenOfficialSite, Fx::Closed)
        );
        let mut xm = AuthFlowState::new(PackageSite::Xm, AuthMode::Login, false);
        run(
            &mut xm,
            &[Ev::SetRemember(true), Ev::ChangeMode(AuthMode::Register)],
        );
        assert_eq!((xm.screen, xm.remember), (S::Register, false));
        assert!(session_matches_login(
            Some(LiveSession {
                authenticated: true,
                same_account: true,
                site: None
            }),
            AccountSite::Solov
        ));
        for (l, site) in [
            (
                Some(LiveSession {
                    authenticated: true,
                    same_account: true,
                    site: None,
                }),
                AccountSite::SolovApi,
            ),
            (
                Some(LiveSession {
                    authenticated: true,
                    same_account: false,
                    site: Some(AccountSite::Solov),
                }),
                AccountSite::Solov,
            ),
            (
                Some(LiveSession {
                    authenticated: false,
                    same_account: true,
                    site: Some(AccountSite::Solov),
                }),
                AccountSite::Solov,
            ),
            (None, AccountSite::Solov),
        ] {
            assert!(!session_matches_login(l, site));
        }
        for k in [Fk::Offline, Fk::Unreachable, Fk::Network, Fk::Unknown] {
            assert!(password_change_outcome_unknown(k));
        }
        for k in [
            Fk::Credentials,
            Fk::Code,
            Fk::Taken,
            Fk::Support,
            Fk::Keychain,
            Fk::Wait,
            Fk::Final,
        ] {
            assert!(!password_change_outcome_unknown(k));
        }
    }
    #[test]
    fn recovery_success_temp_login_and_two_factor() {
        let mut s = at_change(true);
        assert_eq!(
            (
                run(&mut s, &[Ev::ChangePasswordOk, Ev::SessionChecked(OK)]),
                s.busy()
            ),
            (
                Fx::Authenticated {
                    notice: N::PasswordReset,
                    remember: R::Save(Sk::New)
                },
                false
            )
        );
        let mut lost = at_change(false);
        assert_eq!(
            (
                run(&mut lost, &[Ev::ChangePasswordOk, Ev::SessionChecked(None)]),
                lost.screen,
                lost.prefill,
                lost.notice
            ),
            (Fx::None, S::Login, Some(Sk::New), Some(N::SessionLost))
        );
        let mut t = step3(false);
        t.apply(Ev::ShowTempPassword);
        assert_eq!(
            (
                t.screen,
                t.notice,
                run(
                    &mut t,
                    &[Ev::Submit, Ev::LoginResult(Lo::Ok), Ev::SessionChecked(OK)]
                )
            ),
            (
                S::RecoveryTempReady,
                Some(N::UseTempHint),
                Fx::Authenticated {
                    notice: N::TempAuthenticated,
                    remember: R::Clear
                }
            )
        );
        let mut f = step3(true);
        run(
            &mut f,
            &[Ev::Submit, Ev::LoginResult(Lo::CredentialsFailed)],
        );
        assert_eq!(
            (f.screen, f.notice),
            (S::RecoveryTempReady, Some(N::TempLogin))
        );
        run(
            &mut f,
            &[Ev::Submit, Ev::LoginResult(Lo::CredentialsFailed)],
        );
        assert_eq!(
            (f.screen, f.prefill, f.notice),
            (S::Login, Some(Sk::Temp), None)
        );
        let mut l = AuthFlowState::new(PackageSite::Xm, AuthMode::Login, true);
        l.apply(Ev::Submit);
        assert_eq!(
            (l.busy(), l.apply(Ev::Close), l.notice),
            (true, Fx::None, Some(N::Busy))
        );
        assert_eq!(
            run(
                &mut l,
                &[
                    Ev::LoginResult(Lo::TwoFactor),
                    Ev::SwitchTwoFactor,
                    Ev::Submit
                ]
            ),
            Fx::CallTwoFactor(TwoFactorInput::Backup)
        );
        assert_eq!(
            (
                l.apply(Ev::Close),
                l.apply(Ev::TwoFactorResult(TwoFactorOutcome::InvalidCode)),
                l.two_factor_input()
            ),
            (Fx::None, Fx::None, Some(TwoFactorInput::Backup))
        );
        run(
            &mut l,
            &[Ev::Submit, Ev::TwoFactorResult(TwoFactorOutcome::Expired)],
        );
        assert_eq!((l.two_factor_input(), l.screen), (None, S::Login));
        assert_eq!(
            run(
                &mut l,
                &[
                    Ev::Submit,
                    Ev::LoginResult(Lo::TwoFactor),
                    Ev::Submit,
                    Ev::TwoFactorResult(TwoFactorOutcome::Ok),
                    Ev::SessionChecked(OK)
                ]
            ),
            Fx::Authenticated {
                notice: N::WelcomeBack,
                remember: R::Skip
            }
        );
        let mut r = step3(false);
        run(&mut r, &[Ev::Submit, Ev::LoginResult(Lo::TwoFactor)]);
        assert_eq!(
            (r.apply(Ev::Close), r.two_factor_input(), r.screen),
            (Fx::None, None, S::RecoveryChooseNew)
        );
        assert_eq!(
            run(
                &mut r,
                &[
                    Ev::Submit,
                    Ev::LoginResult(Lo::TwoFactor),
                    Ev::Submit,
                    Ev::TwoFactorResult(TwoFactorOutcome::Ok)
                ]
            ),
            Fx::CallChangePassword
        );
        let mut tt = step3(false);
        tt.session_only = true;
        assert_eq!(
            run(
                &mut tt,
                &[
                    Ev::ShowTempPassword,
                    Ev::Submit,
                    Ev::LoginResult(Lo::TwoFactor),
                    Ev::Submit,
                    Ev::TwoFactorResult(TwoFactorOutcome::Ok),
                    Ev::SessionChecked(OK)
                ]
            ),
            Fx::Authenticated {
                notice: N::TempAuthenticated,
                remember: R::Skip
            }
        );
    }
    #[test]
    fn change_password_refusal_probe_and_uncertain() {
        let (mut refu, fx) = chg_fail(false, Fk::Wait, OK, &[]);
        assert_eq!(
            (
                fx,
                refu.screen,
                refu.notice,
                refu.apply(Ev::Close),
                refu.apply(Ev::SessionChecked(None)),
                refu.screen,
                refu.notice,
                refu.busy()
            ),
            (
                Fx::None,
                S::RecoveryTempSignedIn,
                Some(N::TempSignedIn),
                Fx::CheckSession,
                Fx::None,
                S::RecoveryTempReady,
                Some(N::TempLogin),
                false
            )
        );
        let (_, keep) = chg_fail(
            false,
            Fk::Unknown,
            OK,
            &[
                Ev::LoginResult(Lo::CredentialsFailed),
                Ev::Submit,
                Ev::SessionChecked(OK),
            ],
        );
        assert_eq!(
            keep,
            Fx::Authenticated {
                notice: N::TempAuthenticated,
                remember: R::Clear
            }
        );
        let (mut ok, fx) = chg_fail(true, Fk::Unknown, None, &[]);
        assert_eq!(
            (
                fx,
                run(&mut ok, &[Ev::LoginResult(Lo::Ok), Ev::SessionChecked(OK)])
            ),
            (
                Fx::CallLogin(Sk::New),
                Fx::Authenticated {
                    notice: N::PasswordReset,
                    remember: R::Save(Sk::New)
                }
            )
        );
        let (_, p2) = chg_fail(
            false,
            Fk::Unreachable,
            OK,
            &[
                Ev::LoginResult(Lo::TwoFactor),
                Ev::Submit,
                Ev::TwoFactorResult(TwoFactorOutcome::Ok),
                Ev::SessionChecked(OK),
            ],
        );
        assert_eq!(
            p2,
            Fx::Authenticated {
                notice: N::PasswordReset,
                remember: R::Clear
            }
        );
        let (unc, _) = chg_fail(
            true,
            Fk::Offline,
            OK,
            &[Ev::LoginResult(Lo::OtherFailed {
                browser_auth: false,
            })],
        );
        assert_eq!(
            (unc.screen, unc.prefill, unc.notice),
            (S::Login, Some(Sk::New), Some(N::UnconfirmedPassword))
        );
        let (drop, _) = chg_fail(
            false,
            Fk::Wait,
            None,
            &[Ev::LoginResult(Lo::CredentialsFailed)],
        );
        assert_eq!(
            (drop.screen, drop.notice),
            (S::RecoveryTempReady, Some(N::TempLogin))
        );
    }
}
