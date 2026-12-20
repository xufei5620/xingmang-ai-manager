//! The transport accepts only operations for the original, authenticated
//! account. A list filter is never a query parameter or a request body.
use super::{AccountId, Body, Failure, MAX_ID, Realm, State};
use crate::provision::Op;
use std::borrow::Cow;

pub(crate) enum Action {
    Common(Op),
    List(usize, usize),
    Read(u64),
    Revoke(u64),
    Update(u64, Body),
    Enable(Body),
}

pub(crate) struct Operation {
    pub(super) account: AccountId,
    pub(super) action: Action,
    #[cfg(any(test, feature = "sample"))]
    pub(super) practice: super::practice::Practice,
}

impl Operation {
    pub(crate) fn new(account: AccountId, action: Action, _state: &State) -> Self {
        Self {
            account,
            action,
            #[cfg(any(test, feature = "sample"))]
            practice: _state.practice.clone(),
        }
    }

    pub(crate) fn path(&self, realm: Realm, auth: AccountId) -> Result<Cow<'static, str>, Failure> {
        use Action::*;
        if self.account != auth || auth.realm() != realm {
            return Err(Failure::WrongRealm);
        }
        match &self.action {
            Common(op) => op.path(realm),
            List(page, size) if !(1..=1_000_000).contains(page) || !(1..=100).contains(size) => {
                Err(Failure::InvalidIdentifier)
            }
            List(..) => Op::Page(1).path(realm),
            Read(id) | Revoke(id) | Update(id, _) if !(1..=MAX_ID).contains(id) => {
                Err(Failure::InvalidIdentifier)
            }
            Update(_, b) | Enable(b) if b.is_empty() || b.len() > 64 * 1024 => {
                Err(Failure::InvalidIdentifier)
            }
            Read(id) | Revoke(id) if realm == Realm::Xingmang => {
                Ok(format!("/api/token/{id}").into())
            }
            Read(id) | Revoke(id) => Op::Detail(*id).path(realm),
            Update(id, _) if realm == Realm::Legacy => Op::Detail(*id).path(realm),
            Enable(_) if realm == Realm::Legacy => Err(Failure::WrongRealm),
            Update(..) | Enable(_) => Ok("/api/token/".into()),
        }
    }
    #[cfg(any(test, feature = "https"))]
    pub(crate) fn query(&self) -> Vec<(&'static str, String)> {
        match &self.action {
            Action::Common(op) => op.query(self.account.realm()),
            Action::List(page, size) => vec![
                (
                    if self.account.realm() == Realm::Legacy {
                        "page"
                    } else {
                        "p"
                    },
                    page.to_string(),
                ),
                ("page_size", size.to_string()),
            ],
            Action::Enable(_) => vec![("status_only", "true".to_owned())],
            _ => Vec::new(),
        }
    }
    #[cfg(feature = "https")]
    pub(crate) fn method(&self) -> reqwest::Method {
        match &self.action {
            Action::Common(op) => op.method(self.account.realm()),
            Action::Update(..) | Action::Enable(_) => reqwest::Method::PUT,
            Action::Revoke(_) => reqwest::Method::DELETE,
            Action::List(..) | Action::Read(_) => reqwest::Method::GET,
        }
    }
    #[cfg(feature = "https")]
    pub(crate) fn body(self) -> Option<Body> {
        match self.action {
            Action::Common(op) => op.body(),
            Action::Update(_, body) | Action::Enable(body) => Some(body),
            _ => None,
        }
    }
}
