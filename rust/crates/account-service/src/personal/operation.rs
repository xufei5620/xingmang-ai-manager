use crate::{AccountId, Body, Failure, Realm};
use std::borrow::Cow;

pub(super) enum Action<'a> {
    Name(Body),
    LegacyPassword(Body),
    List,
    One(&'a str),
    Others,
}

pub(crate) struct Operation<'a> {
    pub(super) action: Action<'a>,
    #[cfg(any(test, feature = "sample"))]
    pub(super) practice: &'a super::practice::Practice,
}

impl Operation<'_> {
    pub(crate) fn path(
        &self,
        realm: Realm,
        account: AccountId,
    ) -> Result<Cow<'static, str>, Failure> {
        if realm != account.realm() {
            return Err(Failure::WrongRealm);
        }
        use Action::*;
        use Realm::*;
        if let Name(body) | LegacyPassword(body) = &self.action
            && (body.is_empty() || body.len() > 8192)
        {
            return Err(Failure::InvalidIdentifier);
        }
        Ok(Cow::Borrowed(match (realm, &self.action) {
            (Xingmang, Name(_)) => "/api/user/self",
            (Legacy, Name(_)) => "/api/v1/user",
            (Legacy, LegacyPassword(_)) => "/api/v1/user/password",
            (Xingmang, List) => "/api/user/sessions",
            (Xingmang, Others) => "/api/user/sessions/revoke-others",
            (Xingmang, One(id)) if super::device::valid_id(id) => {
                return Ok(Cow::Owned(format!("/api/user/sessions/{id}")));
            }
            (Xingmang, One(_)) => return Err(Failure::InvalidIdentifier),
            _ => return Err(Failure::WrongRealm),
        }))
    }

    #[cfg(feature = "https")]
    pub(crate) fn method(&self) -> reqwest::Method {
        use Action::*;
        match self.action {
            Name(_) | LegacyPassword(_) => reqwest::Method::PUT,
            List => reqwest::Method::GET,
            One(_) => reqwest::Method::DELETE,
            Others => reqwest::Method::POST,
        }
    }

    #[cfg(feature = "https")]
    pub(crate) fn body(self) -> Option<Body> {
        match self.action {
            Action::Name(body) | Action::LegacyPassword(body) => Some(body),
            _ => None,
        }
    }
}
