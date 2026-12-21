//! Read-only order history and authenticated reconciliation. History rows are
//! display data. Only status() is used by the payment monitor for settlement.
use crate::{
    AccountId, Call, Failure, Realm, Session, checkout, commerce, installation::Installation,
};
use std::sync::{Arc, Weak};
use zeroize::Zeroizing;

mod decode;
mod display;
mod operation;
#[cfg(any(test, feature = "sample"))]
mod practice;
#[cfg(test)]
mod tests;

pub use crate::checkout::{OrderStatus as Status, Purpose as Kind};
pub(crate) use operation::Operation;
#[cfg(any(test, feature = "sample"))]
pub(crate) use practice::{State, sample, sample_subscription, sample_topup};

#[derive(Clone)]
pub struct Orders {
    permit: Arc<Installation>,
    active: Weak<()>,
}

#[derive(Clone)]
pub struct Page {
    pub owner: AccountId,
    pub keyword: String,
    pub page: u64,
    pub page_size: u64,
    pub total: u64,
    pub orders: Vec<Order>,
    active: Weak<()>,
}

#[derive(Clone)]
pub struct Order {
    pub owner: AccountId,
    pub id: u64,
    pub trade_no: String,
    pub kind: Kind,
    pub status: Status,
    pub amount: f64,
    pub money: f64,
    /// The payment amount may use a different currency than the credited tier.
    pub currency: Option<String>,
    pub payment_method: String,
    pub payment_provider: String,
    pub created_at: Option<i64>,
    pub completed_at: Option<i64>,
    active: Weak<()>,
}

fn belongs_to(session: &Session, owner: AccountId, active: &Weak<()>) -> bool {
    session.profile.account == owner
        && !session.expired()
        && session
            .active
            .as_ref()
            .is_some_and(|id| active.ptr_eq(&Arc::downgrade(id)))
}

impl Page {
    pub fn current(&self, session: &Session) -> bool {
        belongs_to(session, self.owner, &self.active)
    }
}

impl Order {
    pub fn current(&self, session: &Session) -> bool {
        belongs_to(session, self.owner, &self.active)
    }
}

impl Session {
    /// The worker must never keep the session alive while a read is in flight.
    pub fn orders(&self) -> Result<Orders, Failure> {
        Ok(Orders {
            permit: Arc::new(self.installation()?),
            active: Arc::downgrade(self.active.as_ref().ok_or(Failure::SessionLost)?),
        })
    }
}

impl Orders {
    pub fn account(&self) -> AccountId {
        self.permit.account()
    }

    pub fn current(&self) -> bool {
        self.permit.current()
    }

    pub(crate) fn matches(&self, account: AccountId, active: &Weak<()>) -> bool {
        self.account() == account && self.active.ptr_eq(active) && self.current()
    }

    fn read<T>(
        &self,
        op: Operation<'_>,
        decode: impl FnOnce(&[u8], &str) -> Result<T, Failure>,
    ) -> Result<T, Failure> {
        let auth = self.permit.authorized()?;
        let raw = Zeroizing::new(commerce::request(&self.permit, Call::Orders(&auth, op))?);
        let result = decode(raw.as_bytes(), &auth.token);
        self.permit.authorized()?;
        result
    }

    pub fn list(&self, keyword: &str, page: u64, page_size: u64) -> Result<Page, Failure> {
        if keyword.encode_utf16().take(129).count() > 128 {
            return Err(Failure::InvalidIdentifier);
        }
        let keyword = keyword.trim();
        let account = self.account();
        let op = Operation::List {
            account,
            keyword,
            page,
            page_size,
            #[cfg(any(test, feature = "sample"))]
            practice: Some(self.permit.provisioning.orders()),
        };
        self.read(op, |body, token| {
            let (total, orders) = decode::page(body, token, self, page, page_size)?;
            Ok(Page {
                owner: account,
                keyword: keyword.to_owned(),
                page,
                page_size,
                total,
                orders,
                active: self.active.clone(),
            })
        })
    }

    /// Both history endpoints can yield approximate matches. A detail view
    /// must never silently select the first, newest or closest order instead.
    pub fn detail(&self, trade_no: &str) -> Result<Option<Order>, Failure> {
        if !checkout::valid_trade_no(trade_no) {
            return Err(Failure::InvalidIdentifier);
        }
        let found = self
            .list(trade_no, 1, 20)?
            .orders
            .into_iter()
            .find(|order| order.trade_no == trade_no);
        self.permit.authorized()?;
        Ok(found)
    }

    /// Only the historical backend can reconcile an order by number. Never
    /// infer settlement from its history endpoint, even when verify fails.
    pub fn status(&self, trade_no: &str) -> Result<Status, Failure> {
        let account = self.account();
        match account.realm() {
            Realm::Xingmang => Ok(self
                .detail(trade_no)?
                .map_or(Status::Unknown, |row| row.status)),
            Realm::Legacy => self.read(
                Operation::Verify {
                    account,
                    trade_no,
                    #[cfg(any(test, feature = "sample"))]
                    practice: Some(self.permit.provisioning.orders()),
                },
                |body, _| decode::verified(body, account, trade_no),
            ),
        }
    }
}
