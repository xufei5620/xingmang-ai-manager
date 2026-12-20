//! Self-service recovery is available only to the primary account site.
//! The host owns MailFlow tickets and cooldowns. Each call below starts with
//! a user action. There is no automatic replay of mail, reset or password writes.
use crate::{Client, Login, SecondStep, Session, now, transport::Call};
use xingmang_account_core::{AccountId, Failure, Realm, RecoveryError, normalize_login_identifier};
use zeroize::{Zeroize, Zeroizing};

mod input;
mod protocol;
pub(crate) use protocol::{Change, Operation, change as change_signed_in};

#[cfg(test)]
mod tests;

pub const RECOVERY_ORIGIN: &str = "https://xm.solov.cc";
type Secret = Zeroizing<String>;

/// Only the provider's public mail receipt creates this continuation. It
/// proves neither that the inbox exists nor that a message was delivered.
pub struct RecoveryMail {
    owner: Client,
    address: Option<Secret>,
}

/// No Clone, Debug or serialization. Move this into the job and then back to
/// the same recovery form. Discard it on cancellation or a stale completion.
pub struct TemporaryPassword {
    owner: Client,
    address: Secret,
    temporary: Secret,
    pending: Option<(SecondStep, Option<Secret>)>,
    login_password: Option<Secret>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Input(RecoveryError),
    Service(Failure),
    Rejected,
    Unconfirmed,
}

impl Error {
    pub fn message(self) -> &'static str {
        match self {
            Self::Input(input) => input.message(),
            Self::Service(reason) => reason.message(),
            Self::Rejected => "重置码无效或已过期，请检查最新的重置邮件",
            Self::Unconfirmed => "未能确认重置结果，请重新获取重置邮件",
        }
    }

    /// For MailFlow::reset_reply. Display message() on the form instead.
    pub fn failure(self) -> Failure {
        match self {
            Self::Service(reason) => reason,
            Self::Input(_) | Self::Rejected => Failure::InvalidIdentifier,
            Self::Unconfirmed => Failure::Unknown,
        }
    }
}

/// Refused preserves the temporary password and may leave a verified session.
/// Unconfirmed and ChangedSignInAgain provide no session. Neither outcome
/// permits storing a new password or automatically trying another login.
pub enum Outcome {
    Factor,
    Temporary(Session),
    Changed(Session),
    Refused {
        session: Option<Session>,
        reason: Failure,
    },
    Unconfirmed,
    ChangedSignInAgain,
}

impl Client {
    pub fn send_recovery_email(&self, email: &str) -> Result<RecoveryMail, Failure> {
        if self.realm() != Realm::Xingmang {
            return Err(Failure::WebsiteRequired);
        }
        let address = input::address(email)?;
        protocol::mail(self.request(Call::Recovery(Operation::Mail(&address)))?)?;
        Ok(RecoveryMail {
            owner: self.clone(),
            address: Some(address),
        })
    }
}

impl RecoveryMail {
    /// The original address, line and client are bound to this mail request.
    /// A successful or ambiguous reset consumes it, even if the reply omitted
    /// the generated password. Only a definite refusal permits another try.
    pub fn reset(&mut self, text: &str) -> Result<TemporaryPassword, Error> {
        let address = self
            .address
            .as_ref()
            .ok_or(Error::Service(Failure::Stale))?;
        let token = input::token(text).map_err(Error::Input)?;
        let result = protocol::reset(&self.owner, address, &token);
        if matches!(result, Err(Error::Unconfirmed)) {
            self.address = None;
        }
        let temporary = result?;
        Ok(TemporaryPassword {
            owner: self.owner.clone(),
            address: self.address.take().ok_or(Error::Service(Failure::Stale))?,
            temporary,
            pending: None,
            login_password: None,
        })
    }
}

impl TemporaryPassword {
    /// Only for the dedicated reveal/copy control, never the account snapshot.
    pub fn reveal(&self) -> &str {
        &self.temporary
    }

    /// A host with a credential store can clear the matching record after
    /// reset. It must compare the store revision on write. No password needs
    /// to be read to decide ownership, and missing or conflicting hints fail closed.
    pub fn matches_remembered(
        &self,
        realm: Realm,
        identifier: &str,
        hint: impl Fn(&str) -> Option<AccountId>,
    ) -> bool {
        if realm != self.owner.realm() {
            return false;
        }
        let Ok(id) = normalize_login_identifier(identifier) else {
            return false;
        };
        if id == *self.address {
            return true;
        }
        hint(&self.address).is_some_and(|owner| owner.realm() == realm && hint(&id) == Some(owner))
    }

    /// None signs in with the temporary password only. A user-selected
    /// replacement is validated before login and held only through this attempt.
    pub fn login(
        &mut self,
        chosen: Option<(&str, &str)>,
        agreed: bool,
    ) -> Result<Outcome, Failure> {
        if self.temporary.is_empty() {
            return Err(Failure::Stale);
        }
        if self.factor_pending() {
            return Err(Failure::Busy);
        }
        self.pending = None;
        let chosen = chosen
            .map(|(pass, confirm)| input::chosen(pass, confirm))
            .transpose()?;
        match self.owner.login(&self.address, &self.temporary, agreed)? {
            Login::Verified(session) => self.finish(session, chosen),
            Login::Factor(step) => {
                self.pending = Some((step, chosen));
                Ok(Outcome::Factor)
            }
        }
    }

    pub fn factor_pending(&self) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|(step, _)| !step.expired())
    }

    /// Returning from two-factor verification must invalidate both the
    /// challenge and the proposed password but keep the mail-issued one.
    pub fn cancel_factor(&mut self) {
        self.pending = None;
    }

    pub fn verify(&mut self, code: &str, backup: bool) -> Result<Outcome, Failure> {
        let (mut step, chosen) = self.pending.take().ok_or(Failure::FactorExpired)?;
        match step.verify(code, backup) {
            Ok(session) => self.finish(session, chosen),
            Err(reason) => {
                if !step.expired() {
                    self.pending = Some((step, chosen));
                }
                Err(reason)
            }
        }
    }

    /// Take the candidate once to prefill a manual login, never for storage.
    pub fn take_login_password(&mut self) -> Option<Zeroizing<String>> {
        self.login_password.take()
    }

    fn matches(&self, session: &Session) -> bool {
        !session.expired()
            && session.profile().account.realm() == self.owner.realm()
            && input::same_address(&self.address, session.profile().email.as_deref())
    }

    fn finish(&mut self, mut session: Session, chosen: Option<Secret>) -> Result<Outcome, Failure> {
        // Login/SecondStep already verified the user ID through /self. Also
        // require the returned account to own the address used for recovery.
        if !self.matches(&session) {
            session.sign_out();
            return Err(Failure::SessionLost);
        }
        let Some(chosen) = chosen else {
            self.temporary.zeroize();
            return Ok(Outcome::Temporary(session));
        };
        let auth = session.auth.as_deref().ok_or(Failure::SessionLost)?;
        let result = protocol::change(&self.owner, auth, &self.temporary, &chosen);
        if let Change::Refused(reason) = result {
            let live = session.refresh_profile().is_ok() && self.matches(&session);
            let session = if live {
                Some(session)
            } else {
                session.sign_out();
                None
            };
            return Ok(Outcome::Refused { session, reason });
        }
        self.temporary.zeroize();
        let outcome = match result {
            Change::Confirmed(rotation) => {
                if let Some(bearer) = rotation {
                    session.auth = Some(std::sync::Arc::new(bearer));
                }
                if session.refresh_profile().is_ok() && self.matches(&session) {
                    return Ok(Outcome::Changed(session));
                }
                Outcome::ChangedSignInAgain
            }
            Change::Unconfirmed => Outcome::Unconfirmed,
            Change::Refused(_) => unreachable!(),
        };
        session.sign_out();
        self.login_password = Some(chosen);
        Ok(outcome)
    }
}

#[cfg(any(feature = "sample", test))]
pub(crate) use protocol::sample;
