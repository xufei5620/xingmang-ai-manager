use super::{AccountId, Failure, Invites, Realm, Transfer, amount::SAFE_MAX};
use std::borrow::Cow;

pub(crate) struct Operation<'a> {
    pub(super) service: &'a Invites,
    pub(super) transfer: Option<Transfer>,
}

impl<'a> Operation<'a> {
    pub(super) fn new(service: &'a Invites, transfer: Option<Transfer>) -> Result<Self, Failure> {
        let op = Self { service, transfer };
        let account = service.account();
        op.path(account.realm(), account)?;
        Ok(op)
    }

    pub(crate) fn path(&self, realm: Realm, auth: AccountId) -> Result<Cow<'static, str>, Failure> {
        if self.service.account() != auth || realm != auth.realm() {
            return Err(Failure::WrongRealm);
        }
        self.service.permit.authorized()?;
        // The connected preview is read-only. Even a misplaced desktop
        // confirmation cannot send a real transfer in this build.
        if self.transfer.is_some() && self.service.permit.owner.wire.online() {
            return Err(Failure::Restricted);
        }
        Ok(Cow::Borrowed(match (realm, self.transfer) {
            (Realm::Xingmang, None) => "/api/user/self",
            (Realm::Legacy, None) => "/api/v1/user/aff",
            (Realm::Xingmang, Some(Transfer::Quota(1..=SAFE_MAX))) => "/api/user/aff_transfer",
            (Realm::Legacy, Some(Transfer::Legacy)) => "/api/v1/user/aff/transfer",
            (Realm::Xingmang, Some(Transfer::Quota(_))) => return Err(Failure::InvalidIdentifier),
            _ => return Err(Failure::WrongRealm),
        }))
    }

    #[cfg(feature = "https")]
    pub(crate) fn method(&self) -> reqwest::Method {
        if self.transfer.is_some() {
            reqwest::Method::POST
        } else {
            reqwest::Method::GET
        }
    }

    #[cfg(any(feature = "https", test))]
    pub(crate) fn body(self) -> Option<crate::Body> {
        let bytes = match self.transfer? {
            Transfer::Quota(units) => format!(r#"{{"quota":{units}}}"#).into_bytes(),
            Transfer::Legacy => b"{}".to_vec(),
        };
        Some(crate::Body::new(bytes))
    }
}
