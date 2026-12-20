use super::{Action, Problem, Result, Session, receipt};
use crate::{
    Failure, Profile, Realm, encode,
    recovery::{self, Change},
};
use serde::Serialize;
use std::{
    sync::Arc,
    thread,
    time::{Duration, Instant},
};
use xingmang_account_core::{AccountId, Remember, normalize_login_identifier};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[must_use]
pub enum PasswordChange {
    /// The current device has a freshly verified login. Other devices must
    /// sign in again.
    Renewed,
    /// The server committed the change, but this login is no longer usable.
    SignInAgain,
}

pub fn validate_password_change(
    realm: Realm,
    original: &str,
    new: &str,
    confirm: &str,
) -> Result<()> {
    if !(1..=256).contains(&original.encode_utf16().count()) {
        return Err(Problem::Original);
    }
    let allowed = match realm {
        Realm::Xingmang => 8..=20,
        Realm::Legacy => 6..=256,
    };
    if !allowed.contains(&new.encode_utf16().count()) {
        return Err(Problem::PasswordLength(realm));
    }
    if new != confirm {
        return Err(Problem::Mismatch);
    }
    Ok(())
}

/// Only for an existing protected record. The host must apply the result
/// against the same stored revision, and clear that revision if replacing it
/// fails. This lookup neither receives nor returns a password. A session-only
/// host must never create a record from a successful change.
pub fn remembered_password_action(
    profile: &Profile,
    stored_realm: Realm,
    stored_identifier: &str,
    lookup_owner: impl FnOnce(&str) -> Option<AccountId>,
    outcome: Result<PasswordChange>,
) -> Remember {
    if profile.account.realm() != stored_realm {
        return Remember::LeaveUnchanged;
    }
    let Ok(identifier) = normalize_login_identifier(stored_identifier) else {
        return Remember::LeaveUnchanged;
    };
    let direct = match stored_realm {
        Realm::Xingmang => Some(profile.name.as_str()),
        Realm::Legacy => profile.email.as_deref(),
    }
    .and_then(|value| normalize_login_identifier(value).ok());
    let matches = match lookup_owner(&identifier) {
        Some(owner) => owner == profile.account,
        None => direct.as_ref() == Some(&identifier),
    };
    if !matches {
        return Remember::LeaveUnchanged;
    }
    match outcome {
        Ok(_) => Remember::Save,
        Err(Problem::PasswordUnconfirmed) => Remember::Clear,
        Err(_) => Remember::LeaveUnchanged,
    }
}

impl Session {
    // The account window owns Session exclusively for this operation and
    // pauses new reads. Detached workers hold only Weak references between
    // calls. Wait for any credential already borrowed by an earlier call;
    // never infer that the login expired just because a worker was slow.
    fn wait_for_personal_readers(&self) -> Result<()> {
        let auth = self.auth.as_ref().ok_or(Failure::SessionLost)?;
        let deadline = Instant::now() + Duration::from_secs(10);
        while Arc::strong_count(auth) > 1 {
            if Instant::now() >= deadline {
                return Err(Failure::Busy.into());
            }
            thread::sleep(Duration::from_millis(10));
        }
        Ok(())
    }

    /// Only an explicit signed-in action. Account recovery has a separate
    /// entry point and never borrows this login or the remembered password.
    pub fn change_password(
        &mut self,
        original: &str,
        new: &str,
        confirm: &str,
    ) -> Result<PasswordChange> {
        let realm = self.personal_auth()?.account.realm();
        validate_password_change(realm, original, new, confirm)?;
        self.wait_for_personal_readers()?;
        let auth = self.personal_auth()?;
        let rotation = match realm {
            Realm::Xingmang => match recovery::change_signed_in(&self.owner, auth, original, new) {
                Change::Confirmed(bearer) => Ok(bearer),
                Change::Refused(Failure::Credentials) => Err(Problem::IncorrectPassword),
                Change::Refused(Failure::Unknown) => Err(Problem::Refused),
                Change::Refused(e) => Err(e.into()),
                Change::Unconfirmed => Err(Problem::PasswordUnconfirmed),
            },
            Realm::Legacy => self.change_legacy_password(original, new).map(|()| None),
        };
        match rotation {
            Err(e @ (Problem::PasswordUnconfirmed | Problem::Service(Failure::SessionLost))) => {
                self.retire_login();
                Err(e)
            }
            Err(e) => Err(e),
            Ok(next) => {
                // Never submit a second change or pretend a confirmed change
                // failed just because the new token could not be verified.
                self.forget_devices();
                #[cfg(any(test, feature = "sample"))]
                self.personal.practice.password_changed();
                if let Some(next) = next
                    && next.account == self.profile.account
                    && let Ok((profile, display)) = self.owner.get_personal_profile(&next)
                {
                    // A detached worker might still own the old Bearer. Its
                    // result must not become visible in the renewed login.
                    self.active = Some(Arc::new(()));
                    self.auth = Some(Arc::new(next));
                    self.profile = profile;
                    self.personal.display = display;
                    #[cfg(any(test, feature = "sample"))]
                    self.apply_personal_example();
                    return Ok(PasswordChange::Renewed);
                }
                self.retire_login();
                Ok(PasswordChange::SignInAgain)
            }
        }
    }

    fn change_legacy_password(&self, original: &str, new: &str) -> Result<()> {
        #[derive(Serialize)]
        struct Change<'a> {
            old_password: &'a str,
            new_password: &'a str,
        }
        let body = encode(&Change {
            old_password: original,
            new_password: new,
        })?;
        self.personal_call(Action::LegacyPassword(body))
            .and_then(|r| receipt(Realm::Legacy, &r, true).map(|_| ()))
            .map_err(|e| match e {
                Problem::Unconfirmed => Problem::PasswordUnconfirmed,
                other => other,
            })
    }
}
